import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isRecord } from '@/module/utils/primitives/record'
import type { MessageEvent } from '@/types/message'

/** 撤回决策线：平台撤回窗口 120 秒，留 ≥10 秒给网络与程序时延，过线的消息不再尝试撤回 */
export const LOGIN_RECALL_DEADLINE_MS = 110_000

/** 扫码后等待手机确认或完成二次验证的时限 */
export const CONFIRM_TIMEOUT = 180_000

/** 中止哨兵：从回调里抛出它只为退出 watch() 的轮询循环，不代表登录失败，与 utils/amagi/soft-error.ts 那个 AmagiError 无关 */
export class LoginWatchStopped extends Error {}

/** 取回复消息的 id。回退到 `messageId` 不会扩大撤回范围：宿主 lib 与本机全部适配器的返回值里没有这个键，只有 QQBot-Web-Adapter 的前端页面 web/app.js 有 */
const getMessageId = (msg: unknown): unknown => {
  if (!isRecord(msg)) return undefined
  return msg.message_id || msg.messageId
}

/** 登记表里的一条消息；`sentAt` 用来判它是否还在撤回决策线内 */
interface SentMessage {
  id: unknown
  sentAt: number
}

/**
 * 登录过程中发出的消息，全部登记在这里，结束时统一撤回，避免二维码留在群里
 * @param e 消息事件
 * @param logTag 撤回失败那条 debug 日志的前缀，如 `[抖音登录]`
 */
export const createLoginMessageTracker = (
  e: Pick<MessageEvent, 'bot'> & Required<Pick<MessageEvent, 'reply'>>,
  logTag: string
) => {
  const messageIds: SentMessage[] = []

  /**
   * 撤回一条已从登记表摘下的消息
   * @param entry 登记时的 id 与发出时刻
   */
  const recallEntry = async (entry: SentMessage): Promise<void> => {
    // 过了决策线平台多半已不让撤，再试只会白等一次协议超时；收尾那条结论就是补发的状态说明
    if (Date.now() - entry.sentAt > LOGIN_RECALL_DEADLINE_MS) return
    try {
      await e.bot?.recallMsg?.(e, entry.id)
    } catch (error) {
      kkkLogger.debug(`${logTag} 撤回消息失败: ${getErrorMessage(error)}`)
    }
  }

  return {
    /**
     * 发送并登记一条消息
     * @param message 消息内容
     * @returns 登记的消息 id；回复里取不到 id 时为 undefined，这条消息也就不登记
     */
    async send (message: unknown): Promise<unknown> {
      const sent = await e.reply(message, true)
      const id = getMessageId(sent)
      if (id) messageIds.push({ id, sentAt: Date.now() })
      return id
    },

    /**
     * 撤回单条消息并从登记表里摘掉，之后的 `recallAll` 不会再碰它
     * @param id `send` 返回的消息 id；没登记过的 id 什么都不做
     */
    async recall (id: unknown): Promise<void> {
      const index = messageIds.findIndex(entry => entry.id === id)
      if (index === -1) return
      const [entry] = messageIds.splice(index, 1)
      if (entry) await recallEntry(entry)
    },

    /** 撤回目前登记的全部消息；已过撤回决策线的直接丢掉 */
    async recallAll (): Promise<void> {
      const pending = messageIds.splice(0, messageIds.length)
      await Promise.all(pending.map(recallEntry))
    }
  }
}

/**
 * 等扫码的窗口与海报上的时效整句，两者同源才不会出现「海报写 120 秒、110 秒就超时」
 * @param expiresInSec 会话给出的二维码剩余秒数；没给或不是正数时按撤回决策线算
 * @returns `ms` 交给定时器，`expiresHint` 原样交给 qrcodeImg 模板
 */
export const scanWindow = (expiresInSec: number): { ms: number, expiresHint: string } => {
  const ms = expiresInSec > 0 ? Math.min(expiresInSec * 1000, LOGIN_RECALL_DEADLINE_MS) : LOGIN_RECALL_DEADLINE_MS
  return { ms, expiresHint: `此二维码 ${Math.round(ms / 1000)} 秒内有效，请及时扫码登录。` }
}
