import type { EmojiId, MessageEvent, MessageId } from '@/types/message'
import Config from '@/module/utils/config/Config'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isRecord } from '@/module/utils/primitives/record'
import { getAdapterProfile, type Brand, type Protocol } from './adapter-profile'

const PLATFORM_EMOJI_IDS = {
  qq: { EYES: 424, PROCESSING: 366, SUCCESS: 389, ERROR: 379 },
  discord: { EYES: '👀', PROCESSING: '⏳', SUCCESS: '✅', ERROR: '❌' },
  other: { EYES: 128064, PROCESSING: 366, SUCCESS: 389, ERROR: 379 }
} as const

export type EmojiType = keyof typeof PLATFORM_EMOJI_IDS.qq
const EMOJI_TYPES: EmojiType[] = ['EYES', 'PROCESSING', 'SUCCESS', 'ERROR']

const getMessageId = (event?: MessageEvent): MessageId | undefined => {
  const message = event?.message
  const nestedId = !Array.isArray(message) && typeof message === 'object' && message !== null
    ? message.id ?? message.message_id
    : undefined
  return event?.message_id ?? nestedId
}

const hasId = (value: MessageId | undefined): value is MessageId =>
  typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')

const toInteger = (value: MessageId | undefined): number | undefined => {
  if (!hasId(value)) return undefined
  const result = Number(value)
  return Number.isSafeInteger(result) && result >= 0 ? result : undefined
}

const getReactionProfile = (event: MessageEvent) => {
  const { hostProtocol, reportedProtocol, brands, brand, identity } = getAdapterProfile(event)
  const protocol = hostProtocol ?? reportedProtocol ?? (brands.length ? 'onebot11' : 'other')
  return { protocol, brand, mapsSequence: identity.includes('milky') }
}

const getPlatform = (event?: MessageEvent): string => {
  const adapter = event?.bot?.adapter
  if (typeof adapter === 'string') return adapter
  return adapter?.platform || adapter?.name || event?.bot?.version?.app_name || 'other'
}

interface RawReactionRequest {
  action: string
  params: Record<string, unknown>
}

const buildOneBotRequests = (
  messageId: MessageId,
  groupId: number | undefined,
  emojiId: EmojiId,
  isSet: boolean,
  brand: Brand | undefined,
  version: NonNullable<MessageEvent['bot']>['version']
): RawReactionRequest[] => {
  const target = { message_id: messageId, emoji_id: String(emojiId) }
  const message = { action: 'set_msg_emoji_like', params: { ...target, set: isSet } }
  const unset = { action: 'unset_msg_emoji_like', params: target }
  const groupParams = { group_id: groupId, message_id: messageId, code: target.emoji_id, is_set: isSet, is_add: isSet }
  const group = groupId === undefined
    ? []
    : [{ action: 'set_group_reaction', params: groupParams }]
  if (isSet) return brand === 'snowluma' || brand === 'lagrange' ? [...group, message] : [message, ...group]
  if (brand === 'napcat') return [message, ...group, unset]
  if (brand === 'snowluma') return [...group, message, unset]
  if (brand === 'lagrange') return [...group, unset]
  if (brand === 'll' && version?.app_name === 'LLOneBot' && /^v?8\.3\.2$/.test(version.app_version ?? '')) {
    return [unset, ...group, message]
  }
  return [unset, ...group]
}

const isSuccessfulApiResponse = (response: unknown): boolean => {
  if (response === false) return false
  if (typeof response !== 'object' || response === null) return true

  const result = response as Record<string, unknown>
  if (result.success === false || result.ok === false) return false

  const status = typeof result.status === 'string' ? result.status.toLowerCase() : undefined
  if (status === 'failed' || status === 'failure' || status === 'error') return false

  if (result.retcode !== undefined) {
    const retcode = Number(result.retcode)
    if (Number.isFinite(retcode) && retcode !== 0 && retcode !== 1) return false
  }
  return true
}

export const getEmojiId = (event: MessageEvent | undefined, type: EmojiType): EmojiId => {
  const protocol = event && getReactionProfile(event).protocol
  if (protocol === 'onebot11' || protocol === 'milky') return PLATFORM_EMOJI_IDS.qq[type]
  if (protocol === 'discord') return PLATFORM_EMOJI_IDS.discord[type]
  const platform = getPlatform(event).toLowerCase()
  const group = platform.includes('discord')
    ? PLATFORM_EMOJI_IDS.discord
    : platform.includes('qq') || platform.includes('onebot') || platform.includes('lagrange') || platform.includes('napcat')
      ? PLATFORM_EMOJI_IDS.qq
      : PLATFORM_EMOJI_IDS.other
  return group[type] ?? PLATFORM_EMOJI_IDS.other[type]
}

const isUnsupportedReactionError = (error: unknown): boolean => {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message?: unknown }).message)
        : ''
  const reason = message.trim().replace(/[.!。！]$/, '')
  return /^(?:(?:setMsgReaction|(?:message|emoji) reactions?)\s+(?:(?:is|are)\s+)?)?(?:unsupported|not\s+(?:supported|implemented)|unimplemented)$/i.test(reason) ||
    /^(?:(?:setMsgReaction|表情回应(?:方法)?)\s*)?(?:不支持|未实现)$/i.test(reason) ||
    /^(?:(?:当前|该|此)?适配器)?(?:不支持|未实现)\s*(?:setMsgReaction|表情回应(?:方法)?)$/i.test(reason)
}

type ReactionResult = 'accepted' | 'rejected' | 'unknown'

const protocolReceipt = (response: unknown, protocol: Protocol): ReactionResult => {
  if (response === false) return 'rejected'
  if (!isRecord(response)) return 'unknown'
  const status = typeof response.status === 'string' ? response.status.toLowerCase() : undefined
  const rawCode = response.retcode
  const code = typeof rawCode === 'number' || (typeof rawCode === 'string' && rawCode.trim() !== '') ? Number(rawCode) : NaN
  if (protocol === 'milky' && code === -1) {
    return isRecord(response.data) && protocolReceipt(response.data, protocol) === 'rejected' ? 'rejected' : 'unknown'
  }
  if (response.success === false || response.ok === false || status === 'failed' || status === 'failure' || status === 'error') {
    return 'rejected'
  }
  if (code === 0 && (status === undefined || status === 'ok')) return 'accepted'
  if (protocol === 'onebot11' && status === 'async' && code === 1) return 'accepted'
  return Number.isSafeInteger(code) && code !== 0 && code !== 1 ? 'rejected' : 'unknown'
}

const exceptionResult = (error: unknown, protocol: Protocol, native: boolean): ReactionResult => {
  if (isRecord(error)) {
    if (error.timeout !== undefined) return 'unknown'
    if ('status' in error || 'retcode' in error || 'success' in error || 'ok' in error) return protocolReceipt(error, protocol)
    if ('error' in error) return protocolReceipt(error.error, protocol)
  }
  return native && isUnsupportedReactionError(error) ? 'rejected' : 'unknown'
}

const sendReaction = async (
  event: MessageEvent | undefined,
  emojiId: EmojiId,
  isSet: boolean,
  signal?: AbortSignal
): Promise<ReactionResult> => {
  const messageType: string | undefined = event?.message_type
  if (!Config.app.EmojiReply || !event || event.isPrivate || event.is_private || messageType === 'private') return 'rejected'
  try {
    const bot = event.bot
    const { protocol, brand, mapsSequence } = getReactionProfile(event)
    const messageId = getMessageId(event)
    const groupId = toInteger(event.group_id)
    let nativeId = messageId
    let requests: RawReactionRequest[] = []
    if (protocol === 'milky') {
      const sequence = toInteger(event.message_seq === undefined && mapsSequence ? messageId : event.message_seq)
      if (sequence === undefined || groupId === undefined) return 'rejected'
      if (sequence !== toInteger(messageId)) nativeId = undefined
      requests = [{
        action: 'send_group_message_reaction',
        params: { group_id: groupId, message_seq: sequence, reaction: String(emojiId), reaction_type: 'face', is_add: isSet }
      }]
    } else if (!hasId(messageId)) {
      return 'rejected'
    } else if (protocol === 'onebot11') {
      requests = buildOneBotRequests(messageId, groupId, emojiId, isSet, brand, bot?.version)
    }

    const contact = event.contact || event.group || event.friend
    const legacy = protocol !== 'onebot11' && protocol !== 'milky'
    let attemptedAction: unknown
    if (typeof bot?.setMsgReaction === 'function' && contact && hasId(nativeId)) {
      if (signal?.aborted) return 'unknown'
      let result: ReactionResult
      try {
        const response = await bot.setMsgReaction(contact, nativeId, emojiId, isSet)
        if (legacy) return isSuccessfulApiResponse(response) ? 'accepted' : 'rejected'
        result = response === undefined || response === true ? 'accepted' : protocolReceipt(response, protocol)
        if (isRecord(response)) attemptedAction = response.action
      } catch (error) {
        if (legacy) return 'rejected'
        result = exceptionResult(error, protocol, true)
        if (isRecord(error)) attemptedAction = error.action
      }
      if (result !== 'rejected') return result
    }

    if (typeof bot?.sendApi !== 'function') return 'rejected'
    for (const { action, params } of requests) {
      if (action === attemptedAction) continue
      if (signal?.aborted) return 'unknown'
      let result: ReactionResult
      try {
        result = protocolReceipt(await bot.sendApi(action, params), protocol)
      } catch (error) {
        result = exceptionResult(error, protocol, false)
        kkkLogger.debug(`[EmojiReaction] 设置表情回应失败（已忽略）: ${getErrorMessage(error)}`)
      }
      if (result !== 'rejected') return result
    }
    return 'rejected'
  } catch (error: unknown) {
    kkkLogger.debug(`[EmojiReaction] 设置表情回应失败（已忽略）: ${getErrorMessage(error)}`)
    return 'unknown'
  }
}

export const setEmojiReaction = async (
  event: MessageEvent | undefined,
  emojiId: EmojiId,
  isSet = true
): Promise<boolean> => (await sendReaction(event, emojiId, isSet)) === 'accepted'

export class EmojiReactionManager {
  readonly event: MessageEvent
  readonly emojiIds = new Set<EmojiId>()

  constructor (event: MessageEvent) {
    this.event = event
  }

  normalizeEmojiId (emojiId: EmojiId | EmojiType): EmojiId {
    return typeof emojiId === 'string' && isEmojiType(emojiId)
      ? getEmojiId(this.event, emojiId)
      : emojiId
  }

  private async apply (emojiId: EmojiId | EmojiType, isSet: boolean, signal?: AbortSignal): Promise<ReactionResult> {
    const actualEmojiId = this.normalizeEmojiId(emojiId)
    const result = await sendReaction(this.event, actualEmojiId, isSet, signal)
    if (signal?.aborted) return 'unknown'
    if (result === 'accepted') {
      if (isSet) this.emojiIds.add(actualEmojiId)
      else this.emojiIds.delete(actualEmojiId)
    }
    return result
  }

  async add (emojiId: EmojiId | EmojiType, signal?: AbortSignal): Promise<boolean> {
    return (await this.apply(emojiId, true, signal)) === 'accepted'
  }

  async remove (emojiId: EmojiId | EmojiType, signal?: AbortSignal): Promise<boolean> {
    return (await this.apply(emojiId, false, signal)) === 'accepted'
  }

  async replace (
    oldEmojiId: EmojiId | EmojiType,
    newEmojiId: EmojiId | EmojiType,
    delayMs = 2000,
    signal?: AbortSignal
  ): Promise<boolean> {
    const result = await this.apply(newEmojiId, true, signal)
    if (result !== 'unknown' && !signal?.aborted) {
      await new Promise(resolve => setTimeout(resolve, delayMs))
      if (!signal?.aborted) await this.remove(oldEmojiId, signal)
    }
    return result === 'accepted'
  }

  has (emojiId: EmojiId | EmojiType): boolean {
    return this.emojiIds.has(this.normalizeEmojiId(emojiId))
  }

  count (): number {
    return this.emojiIds.size
  }
}

function isEmojiType (value: string): value is EmojiType {
  return EMOJI_TYPES.includes(value as EmojiType)
}
