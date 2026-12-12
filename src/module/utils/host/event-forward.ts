import type { MessageBot, MessageEvent, MessageId } from '@/types/message'
import { registerDisposer } from '@/module/hot-reload/disposers'
import { isAccountId, resolveForwardAuthor } from '@/module/utils/config/app-config'
import Config from '@/module/utils/config/Config'
import { isRecord } from '@/module/utils/primitives/record'
import { getAdapterProfile } from './adapter-profile'

type ForwardEvent = Pick<MessageEvent, 'bot' | 'adapter_id' | 'adapter_name' | 'isGroup' | 'isPrivate' | 'is_private'> & {
  message_type?: string
  sub_type?: string
  group_id?: MessageId
  user_id?: MessageId
  self_id?: MessageId
  sender?: { user_id?: MessageId; nickname?: string }
  group?: unknown
  friend?: unknown
  reply?: unknown
}
type ForwardPreview = { title: string; preview: string[]; summary: string; prompt: string }
type ForwardResult = { kind: 'legacy'; message: unknown } | { kind: 'failed'; error: unknown } | { kind: 'confirmed' | 'unconfirmed' | 'skipped' }
type ForwardProtocol = 'onebot11' | 'milky'

let milkyPreviews = new WeakMap<MessageBot, Promise<boolean>>()
registerDisposer('event-forward:milky-previews', () => { milkyPreviews = new WeakMap() })

const supportsMilkyPreview = (bot: MessageBot): Promise<boolean> => {
  let pending = milkyPreviews.get(bot)
  if (!pending) {
    pending = Promise.resolve().then(async () => {
      const result = await bot.sendApi?.('get_impl_info', {})
      if (!isRecord(result) || result.status !== 'ok' || result.retcode !== 0 || !isRecord(result.data)) return false
      const version = result.data.milky_version
      const match = typeof version === 'string' && /^1\.(\d+)(?:\.\d+)?$/.exec(version)
      return !!match && Number(match[1]) >= 2
    }).catch(() => false)
    milkyPreviews.set(bot, pending)
  }
  return pending
}

const canConvertSegment = (segment: unknown, protocol: ForwardProtocol): boolean => {
  if (typeof segment === 'string') return segment.length > 0
  if (!isRecord(segment)) return false
  const data = protocol === 'onebot11' && isRecord(segment.data) ? segment.data : segment
  if (segment.type === 'text') return typeof data.text === 'string' && data.text.length > 0
  if (segment.type !== 'image' && segment.type !== 'video' && !(protocol === 'onebot11' && segment.type === 'file')) return false
  const file = protocol === 'milky' ? data.file || data.url : data.file
  return (typeof file === 'string' && file.length > 0) || Buffer.isBuffer(file)
}

const isForwardMessageId = (id: unknown): boolean => typeof id === 'number'
  ? Number.isSafeInteger(id) && id !== 0
  : typeof id === 'string' && id.trim() !== '' && id !== '0'

const icqqReceiptResult = (response: unknown): ForwardResult => {
  if (!isRecord(response)) return { kind: 'unconfirmed' }
  const { message_id: ids, data, error } = response
  if (isForwardMessageId(ids) || (Array.isArray(ids) && ids.some(isForwardMessageId)) ||
    (Array.isArray(data) && data.some(item => isRecord(item) && isForwardMessageId(item.message_id)))) return { kind: 'confirmed' }
  return Array.isArray(error) && error.length ? { kind: 'failed', error: response } : { kind: 'unconfirmed' }
}

const icqqBody = (messages: unknown[]): 'supported' | 'empty' | 'unsupported' => {
  let hasContent = false
  let hasEmpty = false
  for (const message of messages) {
    const parts = Array.isArray(message) ? message : [message]
    if (!parts.length) hasEmpty = true
    for (const part of parts) {
      const text = isRecord(part) && part.type === 'text' ? part.text : part
      if (typeof text === 'string') {
        if (text.length) hasContent = true
        else hasEmpty = true
      } else if (isRecord(part) && part.type === 'image' &&
        ((typeof part.file === 'string' && part.file.length > 0) || (Buffer.isBuffer(part.file) && part.file.length > 0))) {
        if (typeof part.file === 'string' && /^data:image\//i.test(part.file)) return 'unsupported'
        hasContent = true
      } else return 'unsupported'
    }
  }
  return !hasContent ? 'empty' : hasEmpty ? 'unsupported' : 'supported'
}

const receiptResult = (protocol: ForwardProtocol, response: unknown): ForwardResult => {
  if (response === false) return { kind: 'failed', error: response }
  if (!isRecord(response)) return { kind: 'unconfirmed' }
  const { status, retcode } = response
  if (status === 'failed' || response.ok === false || response.success === false ||
    (typeof retcode === 'number' && retcode !== 0 && !(protocol === 'onebot11' && retcode === 1))) {
    return { kind: 'failed', error: response }
  }
  if (status !== 'ok' || retcode !== 0) return { kind: 'unconfirmed' }
  const data = isRecord(response.data) ? response.data : undefined
  if (protocol === 'milky') {
    const sequence = data?.message_seq
    return { kind: typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence > 0 ? 'confirmed' : 'unconfirmed' }
  }
  return { kind: isForwardMessageId(data?.message_id ?? response.message_id) ? 'confirmed' : 'unconfirmed' }
}

export const sendEventForward = async (
  event: ForwardEvent, messages: unknown[], legacyTitle: string, preview: ForwardPreview, signal?: AbortSignal, deadlineAt?: number
): Promise<ForwardResult> => {
  const expired = () => signal?.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt)
  if (!messages.length || expired()) return { kind: 'skipped' }
  const bot = event.bot
  const adapter: unknown = bot?.adapter
  const { adapterProtocol: protocol, reportedProtocol, brand } = getAdapterProfile(event)
  const scene = event.message_type ?? (event.isGroup || event.group || event.group_id != null ? 'group' : event.isPrivate || event.is_private || event.friend ? 'private' : undefined)
  const group = scene === 'group'
  const friend = scene === 'private' && (protocol !== 'onebot11' || event.sub_type === undefined || event.sub_type === 'friend')
  const target = group ? event.group_id : event.user_id
  const author = resolveForwardAuthor(Config.app, event)
  const makeNodes = (sender: NonNullable<typeof author>) => messages.map(message => ({ ...sender, message }))
  if (isRecord(adapter) && adapter.name === 'ICQQ' && bot && 'sdk' in bot && isRecord(bot.sdk) &&
    author && isAccountId(target)) {
    const contact = group ? event.group : friend && (event.sub_type === undefined || event.sub_type === 'friend') ? event.friend : undefined
    if (isRecord(contact) && isRecord(contact.raw) && contact.raw.c === bot.sdk &&
      typeof contact.raw.makeForwardMsg === 'function' && typeof contact.sendMsg === 'function') {
      const body = icqqBody(messages)
      if (body === 'empty') return { kind: 'skipped' }
      if (body === 'supported') {
        if (expired()) return { kind: 'skipped' }
        const card: unknown = await contact.raw.makeForwardMsg(makeNodes(author))
        if (!isRecord(card) || typeof card.type !== 'string' || !card.type) return { kind: 'skipped' }
        const data = card.data
        if (card.type === 'json' && isRecord(data) && data.app === 'com.tencent.multimsg' && isRecord(data.meta)) {
          const detail = data.meta.detail
          if (isRecord(detail) && typeof detail.resid === 'string' && detail.resid && typeof detail.uniseq === 'string' && detail.uniseq) {
            detail.source = preview.title
            detail.news = preview.preview.map(text => ({ text }))
            detail.summary = preview.summary
            data.prompt = preview.prompt
            data.desc = preview.prompt
          }
        }
        if (expired()) return { kind: 'skipped' }
        const response: unknown = await contact.sendMsg(card)
        return expired() ? { kind: 'unconfirmed' } : icqqReceiptResult(response)
      }
    }
  }
  if (!bot || typeof bot.sendApi !== 'function' || !isRecord(adapter) || typeof adapter.makeForwardMsg !== 'function' ||
    (protocol !== 'milky' && protocol !== 'onebot11') || reportedProtocol !== protocol ||
    (!group && !friend) || !isAccountId(target) || !author ||
    !messages.every(message => Array.isArray(message)
      ? message.length > 0 && message.every(segment => canConvertSegment(segment, protocol))
      : canConvertSegment(message, protocol))) {
    const { default: common } = await import('@/runtime/common')
    if (expired()) return { kind: 'skipped' }
    const message = await common.makeForwardMsg(event, messages, legacyTitle)
    return expired() || !message || (Array.isArray(message) && !message.length) ? { kind: 'skipped' } : { kind: 'legacy', message }
  }
  if (expired()) return { kind: 'skipped' }
  const showPreview = protocol === 'milky' && await supportsMilkyPreview(bot)
  if (expired()) return { kind: 'skipped' }
  const converted: unknown = await adapter.makeForwardMsg(makeNodes(author))
  if (!Array.isArray(converted) || !converted.length || expired()) return { kind: 'skipped' }

  let action: string
  let params: Record<string, unknown>
  if (protocol === 'milky') {
    const [forward] = converted
    if (converted.length !== 1 || !isRecord(forward) || forward.type !== 'forward' || !isRecord(forward.data) ||
      !Array.isArray(forward.data.messages) || !forward.data.messages.length) return { kind: 'skipped' }
    const message = showPreview ? [{ ...forward, data: { ...forward.data, ...preview } }] : converted
    action = group ? 'send_group_message' : 'send_private_message'
    params = { [group ? 'group_id' : 'user_id']: Number(target), message }
  } else {
    const card = { source: preview.title, news: preview.preview.map(text => ({ text })), summary: preview.summary, prompt: preview.prompt }
    const [first] = converted
    const snowLuma = brand === 'snowluma' || /^\s*snowluma\s*$/i.test(bot.version?.app_name ?? '')
    if (!snowLuma && isRecord(first) && first.type === 'node' && isRecord(first.data) &&
      !('id' in first.data) && Array.isArray(first.data.content)) {
      converted[0] = { ...first, data: { ...first.data, ...card } }
    }
    action = group ? 'send_group_forward_msg' : 'send_private_forward_msg'
    params = { [group ? 'group_id' : 'user_id']: target, messages: converted, ...card }
  }
  if (expired()) return { kind: 'skipped' }
  try {
    const response = await bot.sendApi(action, params)
    return expired() ? { kind: 'unconfirmed' } : receiptResult(protocol, response)
  } catch (error) {
    if (expired() || (isRecord(error) && error.timeout !== undefined)) return { kind: 'unconfirmed' }
    throw error
  }
}
