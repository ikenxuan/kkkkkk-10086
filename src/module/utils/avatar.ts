/**
 * 触发者头像地址，唯一消费方是登录二维码的中心 logo。
 * 取不到返回 undefined，模板侧退化成普通二维码，失败不得影响登录流程。
 */
import type { MessageEvent } from '@/types/message'

// 只 Pick 两个字段：两个 login 的形参是各自的窄接口，要它们满足整份事件等于把 bot/reply 也绑上。
export type AvatarTriggerEvent = Pick<MessageEvent, 'user_id' | 'sender'>

/**
 * 纯数字 ID 才是 QQ 号。QQBot 的 openid 拼进去必然 404，而模板侧 `loadQRCodeAvatar`
 * 要等 5 秒超时，塞坏地址等于让二维码晚 5 秒发出去。判据与 `pushList.ts` / `userRanking.ts` 一致。
 */
export const qqUserAvatarUrl = (userId: string): string | undefined =>
  /^\d{5,}$/.test(userId) ? `https://q1.qlogo.cn/g?b=qq&nk=${userId}&s=640` : undefined

/**
 * 不读 `sender` 上的头像字段（`@types/trss-yunzai` 没声明），也不走 RPC
 * （一格装饰不值一次协议请求 + 超时兜底）。字段次序照 `ErrorHandler/render.ts` 的 `resolveUserId`。
 *
 * @param event 触发登录的消息事件；主动推送没有事件对象，所以允许缺省
 * @returns 头像地址；取不到时 undefined
 */
export const resolveTriggerAvatarUrl = (event?: AvatarTriggerEvent): string | undefined =>
  // `?? ''` 是为了别把字面量 "undefined" 交给正则
  qqUserAvatarUrl(String(event?.user_id ?? event?.sender?.user_id ?? ''))
