/**
 * 头像地址的取数口子：登录二维码的中心 logo、推送列表的群头像、统计海报的用户头像都从这里拿。
 * 取不到一律返回 undefined 交给调用方回落，一格装饰失败不得影响主流程。
 */
import type { MessageEvent } from '@/types/message'

import { isRecord } from './record'

// 只 Pick 两个字段：两个 login 的形参是各自的窄接口，要它们满足整份事件等于把 bot/reply 也绑上。
export type AvatarTriggerEvent = Pick<MessageEvent, 'user_id' | 'sender'>

/**
 * 纯数字 ID 才是 QQ 号。QQBot 的 openid 拼进去必然 404，而模板侧 `loadQRCodeAvatar`
 * 要等 5 秒超时，塞坏地址等于让二维码晚 5 秒发出去。判据与 `push-list.ts` / `user-ranking.ts` 一致。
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

/** 宿主 `pick*()` 返回对象上的头像方法。不是每个适配器都挂：Satori 与 QQBot 的群对象都没有 */
interface HostAvatarSource {
  /** 返回值形状各适配器不一，收窄交给 `hostAvatarUrl` */
  getAvatarUrl: () => unknown
}

const hasAvatarUrl = (target: unknown): target is HostAvatarSource =>
  isRecord(target) && typeof target.getAvatarUrl === 'function'

/**
 * 问宿主要一张头像地址。
 *
 * 只认同步返回的非空字符串。ComWeChat 的 `getAvatarUrl` 是 `async`（要先发一次 `getInfo` RPC），
 * GSUIDCore 直接返回适配器填的 `i.avatar`、没填就是 undefined —— 两种都算「宿主给不出」，
 * 由调用方回落，绝不在这里 await 一个协议请求。
 *
 * @param pick 取宿主对象的回调；`pick*` 链上任何一环抛了都只当拿不到
 * @returns 头像地址；宿主给不出时 undefined
 */
const hostAvatarUrl = (pick: () => unknown): string | undefined => {
  try {
    const target = pick()
    if (!hasAvatarUrl(target)) return undefined
    const url = target.getAvatarUrl()
    return typeof url === 'string' && url ? url : undefined
  } catch {
    return undefined
  }
}

/**
 * 宿主给出的群头像。
 *
 * `pickGroup` 必须带 strict：非 strict 版查不到群时会随机挑一个 Bot（宿主 fa0a404 的 `lib/bot.js:556-559`），
 * 拿回来的是另一个协议端按同一串群号合成的地址，看着正常实际打不开。
 *
 * @param groupId 群号
 * @returns 头像地址；宿主给不出时 undefined
 */
export const hostGroupAvatarUrl = (groupId: string): string | undefined =>
  hostAvatarUrl(() => (typeof Bot === 'undefined' ? undefined : Bot.pickGroup(groupId, true)))

/**
 * 宿主给出的群成员头像。
 *
 * 不用 `Bot.pickMember()`：它内部那次 `pickGroup` 不带 strict（宿主 fa0a404 的 `lib/bot.js:562-564`），
 * 群不在任何 Bot 上时会落到随机 Bot 再取成员，而 OneBotv11 的成员对象拿不到缓存头像就按
 * 用户号合成 qlogo 地址 —— QQBot 的 openid 走到那里会得到一个必然 404 却非空的链接，
 * 正好把调用方的兜底绕过去。所以先 strict 取群，再从群对象上取成员。
 *
 * @param groupId 群号
 * @param userId 用户号
 * @returns 头像地址；宿主给不出时 undefined
 */
export const hostMemberAvatarUrl = (groupId: string, userId: string): string | undefined =>
  hostAvatarUrl(() => {
    if (typeof Bot === 'undefined') return undefined
    const group = Bot.pickGroup(groupId, true)
    return group ? group.pickMember(userId) : undefined
  })
