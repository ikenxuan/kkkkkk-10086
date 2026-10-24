/**
 * 抖音与 B站 推送共用的发送兜底与批处理骨架。
 *
 * bot 或群不存在时要 warn 一条、并返回 `PUSH_HANDLED_WITHOUT_SEND` 让调用方当成已处理（否则 bot
 * 一上线就把攒下的历史卡片全补发一遍）；「何时写已推」的判据同样两边一致。这几处散着抄时
 * 漏掉任何一环都不会报错，只会在线上表现成刷屏或静默丢消息，所以收在这里只写一份。
 */
import { Version } from '@/module/utils/index'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isRecord } from '@/module/utils/primitives/record'
import common from '@/runtime/common'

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

/**
 * 两个分支的入参形状本来就不同：Miao-Yunzai 版自己把每条消息包成固定节点、拿整个数组，
 * 另一版走宿主 common 拿 bot 实例和标题，所以这里只做分发，不试图统一签名。
 *
 * @param botId 机器人账号
 * @param messages 转发节点内容
 * @param title 转发卡片标题，仅非 Miao-Yunzai 分支用得上
 * @returns 宿主构造出的转发消息
 */
export const makeGroupForwardMsg = (botId: string, messages: unknown[], title: string): unknown =>
  Version.BotName === 'Miao-Yunzai'
    ? Bot?.makeForwardMsg(messages.map(img => ({
      user_id: 2854196310,
      message: img
    })) as never)
    : common?.makeForwardMsg(Bot?.[botId], messages, title)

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
  for (const key in items) {
    const item = items[key]
    if (!item) continue
    const card = await hooks.render(key, item)
    if (!card) continue

    for (const target of item.targets) {
      const entry = { key, item, card, target }
      let delivered = card.skip
      try {
        if (!card.skip) {
          const status = await hooks.deliver(entry)
          delivered = isPushDelivered(status)
          await hooks.afterDeliver(entry, { delivered, status })
        }
      } catch (error) {
        kkkLogger.error(error)
      } finally {
        if (delivered) await hooks.markPushed(entry)
      }
    }
  }
}
