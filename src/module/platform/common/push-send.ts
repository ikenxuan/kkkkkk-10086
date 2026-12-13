/**
 * 抖音与 B站 推送共用的发送兜底与批处理骨架。
 *
 * bot 或群不存在时要 warn 一条、并返回 `PUSH_HANDLED_WITHOUT_SEND` 让调用方当成已处理（否则 bot
 * 一上线就把攒下的历史卡片全补发一遍）；「何时写已推」的判据同样两边一致。这几处散着抄时
 * 漏掉任何一环都不会报错，只会在线上表现成刷屏或静默丢消息，所以收在这里只写一份。
 */
import { currentGeneration, isNewTaskAdmitted } from '@/module/hot-reload/index'
import { resolveForwardAuthor } from '@/module/utils/config/app-config'
import Config from '@/module/utils/config/Config'
import Version from '@/module/utils/diagnostics/Version'
import { getErrorCode } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isRecord, readPath } from '@/module/utils/primitives/record'

/**
 * 「已处理但没有发出消息」的投递结果：bot/群不存在、或者这条本来就没有卡片要发。
 *
 * 不用假的 `{ message_id: '1' }`：它会被当成真回执，二次解析里的超限提示拿它拼引用元素，
 * 引用的是一条根本不存在的消息。
 */
export const PUSH_HANDLED_WITHOUT_SEND = Symbol('kkk.push.handledWithoutSend')

/**
 * @param status 投递钩子的原样返回值
 * @returns 宿主回执带真值 `message_id`，或者是 `PUSH_HANDLED_WITHOUT_SEND` 时为 true
 */
export const isPushDelivered = (status: unknown): boolean =>
  status === PUSH_HANDLED_WITHOUT_SEND || (isRecord(status) && Boolean(status.message_id))

/**
 * @param botId 机器人账号
 * @param groupId 目标群号
 * @param message 要发送的消息
 * @returns 宿主 `sendMsg` 的原样返回值；bot/群不存在时返回 `PUSH_HANDLED_WITHOUT_SEND`
 */
export const sendToGroup = async (botId: string, groupId: string, message: unknown): Promise<unknown> =>
  Bot?.[botId]?.pickGroup(groupId)
    ? await Bot[botId].pickGroup(groupId).sendMsg(message as never)
    : (kkkLogger.warn(`bot${botId}不存在或群${groupId}不存在`), PUSH_HANDLED_WITHOUT_SEND)

const restoreForwardNews = (card: unknown, nickname: string, oldName: string): void => {
  if (!isRecord(card) || card.type !== 'json' || !isRecord(card.data) || card.data.app !== 'com.tencent.multimsg') return
  const news = readPath(card.data, ['meta', 'detail', 'news'])
  if (!Array.isArray(news)) return
  const prefix = `${nickname}: `
  for (const line of news.slice(0, 4)) {
    if (isRecord(line) && typeof line.text === 'string' && line.text.startsWith(prefix)) {
      line.text = `${oldName}: ${line.text.slice(prefix.length)}`
    }
  }
}

const icqqSingleBrief = (message: unknown): string | undefined => {
  const part: unknown = Array.isArray(message) && message.length === 1 ? message[0] : message
  if (typeof part === 'string') return part
  if (!isRecord(part)) return undefined
  if (part.type === 'text' && typeof part.text === 'string') return part.text
  if (part.type === 'image') {
    if (!part.summary) return '[图片]'
    if (typeof part.summary === 'string') return part.summary
  }
  if (part.type === 'video') return '[视频]'
  return undefined
}

/**
 * Miao 在订阅机器人上打包正文；TRSS 的标题也是节点，协议转换由目标群的适配器负责。
 *
 * @param botId 机器人账号
 * @param groupId 订阅目标群号
 * @param messages 转发节点内容
 * @param title 转发卡片标题，仅非 Miao-Yunzai 分支用得上
 * @returns 可投递的转发消息；缺少目标或没有卡片时返回空值
 */
export const makeGroupForwardMsg = async (botId: string, groupId: string, messages: unknown[], title: string): Promise<unknown> => {
  const bot = Bot?.[botId]
  const group: unknown = bot?.pickGroup(groupId)
  if (!bot || !isRecord(group) || !messages.length) return undefined

  const author = resolveForwardAuthor(Config.app)
  const nodes = messages.map(message => ({ ...author, message }))
  let card: unknown
  if (Version.BotName === 'Miao-Yunzai') {
    card = await bot.makeForwardMsg?.(nodes as never)
    restoreForwardNews(card, author.nickname, '2854196310')
  } else {
    if (title) nodes.unshift({ ...author, message: title })
    const adapter: unknown = bot.adapter
    const envelope = { type: 'node', data: nodes }
    let needsSdkBrief = false
    if (isRecord(adapter) && adapter.name === 'ICQQ') {
      for (const node of nodes.slice(0, 4)) {
        const brief = icqqSingleBrief(node.message)
        if (brief === undefined) {
          needsSdkBrief = true
          break
        }
        Object.assign(node, { preview: `匿名消息: ${brief.slice(0, 50)}` })
      }
      if (needsSdkBrief) {
        const raw = group.raw
        if (!isRecord(raw) || !bot.sdk || raw.c !== bot.sdk || typeof raw.makeForwardMsg !== 'function' ||
          typeof adapter.makeMsg !== 'function') return undefined
        const batches: unknown = await adapter.makeMsg(botId, raw, envelope)
        const batch: unknown = Array.isArray(batches) ? batches[0] : undefined
        if (!Array.isArray(batch) || !batch.length) return undefined
        card = await raw.makeForwardMsg(batch)
        restoreForwardNews(card, author.nickname, '匿名消息')
      }
    }
    if (!needsSdkBrief) card = typeof group.makeForwardMsg === 'function' ? await group.makeForwardMsg(nodes) : envelope
  }
  return Array.isArray(card) && !card.length ? undefined : card
}

/** 一条推送要投递到的群与机器人账号 */
export interface PushBatchTarget {
  groupId: string
  botId: string
}

/** 一张卡片投给一个群时交给各钩子的上下文 */
export interface PushBatchEntry<Item, Card> {
  key: string
  item: Item
  card: Card
  target: PushBatchTarget
}

/** 平台各自的渲染、投递、二次解析与已推落库 */
export interface PushBatchHooks<Item extends { targets: readonly PushBatchTarget[] }, Card extends { skip: boolean }> {
  /**
   * 每条只渲染一次，所有目标群共用同一张卡。
   *
   * @param key 条目键（作品/动态 ID）
   * @param item 待推送条目
   * @returns 渲染产物；`null` 表示本条渲染失败，不投递也不写已推，留给下一轮重试。抛错会中止整批
   */
  render: (key: string, item: Item) => Promise<Card | null>
  /**
   * @param entry 本次投递的上下文
   * @returns 宿主 `sendMsg` 的原样返回值或 `PUSH_HANDLED_WITHOUT_SEND`，按 `isPushDelivered` 判送达
   */
  deliver: (entry: PushBatchEntry<Item, Card>) => Promise<unknown>
  /**
   * 只对没被跳过的卡、在 `deliver` 正常返回后调用（没送达也调），要按送达与否设门就看 `delivered`。
   *
   * @param entry 本次投递的上下文
   * @param outcome `delivered` 是否送达，`status` 是 `deliver` 的原样返回值
   * @returns 抛错只记日志，不影响已推标记
   */
  afterDeliver: (entry: PushBatchEntry<Item, Card>, outcome: { delivered: boolean, status: unknown }) => Promise<void>
  /**
   * @param entry 本次投递的上下文
   * @returns 抛错不接，会中止整批
   */
  markPushed: (entry: PushBatchEntry<Item, Card>) => Promise<unknown>
}

/**
 * 推送批处理：逐条渲染一次，再逐个目标群投递、二次解析、写已推。
 *
 * 只有确实送达（或被过滤跳过）才写已推标记：无条件写会在发送抛错（风控、网络抖动、图片上传
 * 失败、消息过长）时把这条永久吞掉，而 bot/群不存在已由 `PUSH_HANDLED_WITHOUT_SEND` 兜底成已处理。
 * 二次解析失败不改变它 —— 卡片已经出去了，重发只会让群里看到两遍。
 *
 * @param items 待推送条目，键是作品/动态 ID
 * @param hooks 平台各自的渲染、投递、二次解析与已推落库
 * @returns 整批跑完时 resolve；`render` 或 `markPushed` 抛错时 reject
 */
export const runPushBatch = async <Item extends { targets: readonly PushBatchTarget[] }, Card extends { skip: boolean }>(
  items: Record<string, Item>,
  hooks: PushBatchHooks<Item, Card>
): Promise<void> => {
  const batchGeneration = currentGeneration()
  for (const key in items) {
    const item = items[key]
    if (!item) continue
    if (!isNewTaskAdmitted() || currentGeneration() !== batchGeneration) return
    const card = await hooks.render(key, item)
    if (!card) continue

    for (const target of item.targets) {
      if (!isNewTaskAdmitted() || currentGeneration() !== batchGeneration) return
      const entry = { key, item, card, target }
      let delivered = card.skip
      try {
        if (!card.skip) {
          const status = await hooks.deliver(entry)
          delivered = isPushDelivered(status)
          await hooks.afterDeliver(entry, { delivered, status })
        }
      } catch (error) {
        if (getErrorCode(error) === 'HOT_RELOAD_ADMISSION_CLOSED') return
        kkkLogger.error(error)
      } finally {
        if (delivered) await hooks.markPushed(entry)
      }
    }
  }
}
