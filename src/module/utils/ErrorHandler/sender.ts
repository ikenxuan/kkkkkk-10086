import type { MessageEvent, MessageId } from '@/types/message'
import type { Platform } from '@/types/platform'
import Config from '@/module/utils/config/Config'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { statBotId } from '@/module/utils/host/master-message'
import { wasMessageSent } from '@/module/utils/primitives/send-result'
import type { ErrorHandlerContext } from './types'
import { kkkLogger } from '@/module/utils/primitives/logger'

/**
 * 找这次报错该挂在哪个 Bot 上。
 *
 * 定时推送没有事件对象，只按事件取会一路返回 undefined，主人一张卡都收不到；
 * 那种场景下 botId 只能从 `Config.pushlist` 推 —— 推送本来就是在那些群上跑的，
 * 群号写成 `群号:botId`，`statBotId` 取的就是冒号后半段。
 *
 * 不往 `ctx.event` 注入东西：事件一旦成真，那些 `Boolean(event)` 才 match 的策略
 * （B站风控验证券）就会被带上，而推送路径拿不到它们要的上下文。
 *
 * @param event 触发事件；定时推送为 undefined
 * @param platform 业务所属平台，只有推送路径用得上
 * @returns 目标 Bot 的账号；两条路都取不到时为 undefined
 */
const getBotId = (event?: MessageEvent, platform?: Platform): MessageId | undefined => {
  const fromEvent = (event?.self_id || event?.bot?.uin || event?.bot?.self_id) as MessageId | undefined
  if (fromEvent) return fromEvent
  if (platform !== 'douyin' && platform !== 'bilibili') return undefined

  const botId = statBotId(Config.pushlist)[platform].botId
  return botId || undefined
}

/**
 * 主人列表必须按 Bot 取，不能用全局那份扁平表。
 *
 * TRSS 的 `cfg.master` 是 `{ "botUin": ["masterId"] }`，而 `cfg.masterQQ` 不带 Bot 归属。
 * 先读 masterQQ 会把 ICQQ 的 QQ 号配到 QQBot 的 self_id 上 —— QQBot 的 user_id 是 openid，
 * `POST /v2/users/<QQ号>/messages` 会返回 11255「请求的资源不存在(用户/群已注销)」，
 * 而在那之前错误卡片已经渲染好、并被适配器走 markdown 上传到图床了，
 * 等于每次报错白烧一次 puppeteer 渲染加一次图床上传，最后消息还是发不出去。
 *
 * 规则：`cfg.master` 有内容时以它为准，当前 Bot 没登记主人就不发私聊
 * （与 Base.ts 在 TRSS 上委托 `Bot.sendMasterMsg` 的行为一致，那边本来就只认这张表）；
 * 只填了 masterQQ 的宿主（Miao-Yunzai）不受影响。
 *
 * @param botId 目标 Bot 的账号；取不到时退回不带归属的扁平表
 */
const getMasterList = async (botId?: MessageId): Promise<string[]> => {
  const { default: cfg } = await import('@/runtime/config')
  const master = cfg.master
  if (master && !Array.isArray(master) && Object.keys(master).length > 0) {
    const scoped = master[String(botId)]
    return Array.isArray(scoped) ? scoped.map(String).filter(Boolean) : []
  }
  // 判「非空」而不是「是数组」：空数组也是数组，写成 isArray 会让第一条抢先返回 [] 把后面的兜底全挡住（用例「master 真是数组时也能用」正是踩在这上面）
  if (Array.isArray(cfg.masterQQ) && cfg.masterQQ.length > 0) {
    return cfg.masterQQ.map(String).filter(Boolean)
  }
  if (Array.isArray(master) && master.length > 0) {
    return master.map(String).filter(Boolean)
  }
  return []
}

/**
 * 找「这次该私聊哪个主人」：目标 Bot 与它主人表里的第一个人。
 *
 * 不读 `errorLogSendTo`：那份配置管的是错误卡片发给谁，风控验证码不论它怎么配都只发第一个主人。
 * @param event 触发事件；定时推送为 undefined
 * @param platform 业务所属平台，只有推送路径用得上
 * @returns 取不到 Bot 或该 Bot 没登记主人时为 undefined
 */
export const resolveFirstMaster = async (event?: MessageEvent, platform?: Platform): Promise<{ botId: MessageId, master: string } | undefined> => {
  const botId = getBotId(event, platform)
  const master = (await getMasterList(botId))[0]
  if (!master || !botId) return undefined
  return { botId, master }
}

/**
 * 私聊一个人。发送异常不在这里接，由调用方各自记日志。
 * @param botId 发送用的 Bot
 * @param userId 收件人
 * @param message 消息
 * @returns 真送达时为 true，判据是 {@link wasMessageSent}
 */
export const sendPrivate = async (botId: MessageId, userId: string, message: unknown): Promise<boolean> => {
  const bot = botId ? Bot?.[botId] : undefined
  const friend = bot?.pickFriend?.(userId)
  if (!friend?.sendMsg) return false

  // 宿主把发送异常吞成 `{ error: [err] }` 返回而不是抛出，只看「没抛」会把 QQBot 私聊失败算成已送达，兜底就不会触发
  return wasMessageSent(await friend.sendMsg(message as Parameters<typeof friend.sendMsg>[0]))
}

/**
 * 各个 `sendErrorToXxx` 前置条件之或。用来在 handler 里决定要不要起 puppeteer ——
 * 没人收的时候那张图纯属白烧：渲染要几秒，而且适配器还会顺手把它上传一次图床。
 *
 * @param ctx 错误上下文
 * @returns 至少有一个投递目标可用时为 true
 */
export const hasErrorReportTarget = async (ctx: ErrorHandlerContext): Promise<boolean> => {
  const sendTo = Config.app.errorLogSendTo
  if (!sendTo?.length) return false

  // 触发者永远兜得住（主人表按 Bot 取不到人时 handleBusinessError 会把卡片退回给他），所以不要求 sendTo 里显式有 'trigger' —— 那样默认配置（只有 master）碰上「这个 Bot 没在宿主 other.yaml 登记」就一张卡都不渲，用户只剩一行「处理失败」
  if (ctx.event?.reply) return true

  const botId = getBotId(ctx.event, ctx.options.platform)
  if (!botId) return false
  const masters = await getMasterList(botId)
  if (masters.length === 0) return false

  return sendTo.includes('master') || sendTo.includes('allMasters')
}

/** 真的把消息回给触发者。两个出口共用，差别只在前置条件 */
const replyToTrigger = async (ctx: ErrorHandlerContext, message: unknown): Promise<boolean> => {
  if (!ctx.event?.reply) return false
  try {
    // 与 sendPrivate 同理：e.reply 失败也是返回 { error } 而不是抛出
    return wasMessageSent(await ctx.event.reply(message))
  } catch (error: unknown) {
    kkkLogger.error(`[ErrorHandler] 发送错误消息给触发者失败: ${getErrorMessage(error)}`)
    return false
  }
}

/**
 * 返回「触发者到底收到没有」：调用方靠它决定还要不要补那条 `处理失败：...` 纯文字 ——
 * 给 void 会让卡片已经发到触发者眼前了、调用方还是照发一遍文字，
 * 同一个错误在同一个会话里出现两次。
 */
export const sendErrorToTrigger = async (ctx: ErrorHandlerContext, message: unknown): Promise<boolean> => {
  if (!Config.app.errorLogSendTo?.includes('trigger')) return false
  return await replyToTrigger(ctx, message)
}

/**
 * 兜底出口：一个收件人都没落地时，把卡片退回给**还没试过**的触发者。
 *
 * 前置条件与 `sendErrorToTrigger` 互补：`errorLogSendTo` 里有 `trigger` 时，正式出口已经向他发过一次，
 * 再发同一张卡基本救不回来（QQBot 适配器单次发送内部已试满四轮），只会多一次图床上传和一条失败日志，
 * 所以直接让 handler 补「处理失败」文字。没配 `trigger` 时这条会常态生效：QQBot 的 self_id 不在宿主主人表里，
 * `getMasterList` 返回空表。私聊群聊一视同仁，堆栈里的绝对路径由 scrubStackPaths 压掉。
 */
export const sendErrorToTriggerAsFallback = async (ctx: ErrorHandlerContext, message: unknown): Promise<boolean> => {
  if (Config.app.errorLogSendTo?.includes('trigger')) return false
  return await replyToTrigger(ctx, message)
}

export const sendErrorToMaster = async (ctx: ErrorHandlerContext, message: unknown): Promise<boolean> => {
  if (!Config.app.errorLogSendTo?.includes('master')) return false
  // 两项都勾时让给 allMasters：它遍历的整张表里本来就有 [0]，否则第一个主人会收到两张一模一样的卡
  if (Config.app.errorLogSendTo.includes('allMasters')) return false

  const target = await resolveFirstMaster(ctx.event, ctx.options.platform)
  if (!target) return false

  try {
    return await sendPrivate(target.botId, target.master, message)
  } catch (error: unknown) {
    kkkLogger.error(`[ErrorHandler] 发送错误消息给主人失败: ${getErrorMessage(error)}`)
    return false
  }
}

export const sendErrorToAllMasters = async (ctx: ErrorHandlerContext, message: unknown): Promise<boolean> => {
  if (!Config.app.errorLogSendTo?.includes('allMasters')) return false

  const botId = getBotId(ctx.event, ctx.options.platform)
  if (!botId) return false

  let delivered = false
  for (const master of new Set(await getMasterList(botId))) {
    try {
      if (await sendPrivate(botId, master, message)) delivered = true
    } catch (error: unknown) {
      kkkLogger.error(`[ErrorHandler] 发送错误消息给主人 ${master} 失败: ${getErrorMessage(error)}`)
    }
  }
  return delivered
}
