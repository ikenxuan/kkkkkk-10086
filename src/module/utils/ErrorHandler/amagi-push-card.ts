import { registerDisposer } from '@/module/hot-reload'
import { AmagiError, readAmagiFailureCode } from '@/module/utils/amagi/soft-error'
import { sendMasterMessage } from '@/module/utils/host/master-message'
import { Render } from '@/module/utils/render/Render'
import Version from '@/module/utils/diagnostics/Version'
import { getAdapterInfo } from './adapter'
import { getActiveLogEntries } from './log-context'
import { collectAmagiDetail, collectApiDiagnostics, collectRawBody, isPlatformWideFailureCode, scrubStackPaths } from './diagnostics'
import { buildContextLogEntries, buildEventContextLogEntries } from './render'
import { getBuildMetadata, formatBuildTime } from '@/module/tooling/build-metadata'
import type { MessageEvent } from '@/types/message'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { isRecord } from '@/module/utils/primitives/record'
import type { ApiErrorRecord, BaseEvent } from '@/module/utils/primitives/types'
import { kkkLogger } from '@/module/utils/primitives/logger'

/**
 * amagi 的业务错误只带结构化字段，没有 JS 调用栈。
 * 直接把 `stack` 留空会让错误卡片的堆栈区渲染成空盒子，
 * 因此在代理里现场抓取真实调用栈作为兜底。
 */
const captureLiveStack = (name: string, message: string): string => {
  const holder: { stack?: string } = {}
  Error.captureStackTrace?.(holder, captureLiveStack)
  const frames = (holder.stack ?? new Error(message).stack ?? '')
    .split('\n')
    .filter(line => /^\s+at\s/.test(line))
  if (frames.length === 0) return ''
  return scrubStackPaths([`${name}: ${message}`, ...frames].join('\n'))
}

/**
 * 把推送配置里的 `群号:机器人账号` 拆成目标列表。
 *
 * 两个平台各自的解析在 push/fetch.ts 里（douyin 丢掉缺 botId 的项、bilibili 留成空串），
 * 这里只为错误卡片服务，所以两者都保留、由调用方自己判空 —— 群号能显示就显示，
 * 哪怕这条配置漏了机器人账号。
 */
const parsePushTargets = (groupWithBot: string[]): Array<{ groupId: string, botId: string }> =>
  groupWithBot
    .map(entry => {
      const [groupId = '', botId = ''] = String(entry).split(':')
      return { groupId: groupId.trim(), botId: botId.trim() }
    })
    .filter(target => target.groupId)

/**
 * 定时推送时的适配器信息。
 *
 * 没有事件对象，所以按推送配置里的机器人账号主动去 `Bot[botId]` 取 —— 这个 bot 对象
 * 和事件里的 `event.bot` 是同一个（宿主 lib/bot.js 用 Proxy 暴露 `Bot`，事件上的 `bot`
 * 就是 `this.bots[self_id]`），因此 `getAdapterInfo` 不用改就能吃。
 *
 * 取不到（bot 离线、或配置里写了个已经不存在的账号）时返回 undefined，让卡片照旧
 * 不显示适配器区，而不是印一堆 unknown。
 */
const getPushAdapterInfo = (targets: Array<{ botId: string }>): ReturnType<typeof getAdapterInfo> => {
  for (const { botId } of targets) {
    if (!botId) continue
    const bot = typeof Bot === 'undefined' ? undefined : Bot[botId]
    if (!bot) continue
    const info = getAdapterInfo({ bot } as MessageEvent)
    if (info) return info
  }
  return undefined
}

const buildApiErrorImage = async (
  platform: 'bilibili' | 'douyin',
  method: string,
  err: ApiErrorRecord,
  event?: BaseEvent,
  pushContext?: { groupWithBot: string[] }
): Promise<unknown> => {
  const error = isRecord(err.error) ? err.error : isRecord(err.data) ? err.data : {}
  // 事件形状比 BaseEvent 宽；适配器与群/用户信息只做只读取值。
  const messageEvent = event as MessageEvent | undefined
  // 群/用户两行的场景判定与业务错误卡片共用 render.ts 那一套，两处口径必须一致：不能给它们补 `|| 'private'` / `|| 'unknown'` 占位，接口错误卡片走的正是定时推送、压根没有触发者，印出「群: private」「用户: unknown」看着像解析出错。定时推送事件为空但推送配置里有群号，走 `buildContextLogEntries(groupId, undefined)` 只补群号那行，用户那行必须继续缺（不变量由 tests/unit/error-handler.test.ts 钉着）
  const pushTargets = pushContext ? parsePushTargets(pushContext.groupWithBot) : []
  const contextEntries = messageEvent
    ? buildEventContextLogEntries(messageEvent)
    : pushTargets.flatMap(target => buildContextLogEntries(target.groupId, undefined))

  // v7 的结构化错误没有 name / errorCode / errorDescription：`error.code` 是 amagi 自己的字符串码（`RISK_CONTROL` 这类），当标题比笼统的 'APIError' 具体
  const name = String(error.name || error.code || 'APIError')
  const message = String(error.message || err?.message || 'API 请求失败')
  const buildMetadata = getBuildMetadata()

  try {
    return await Render('other/handlerError', {
      type: 'business_error',
      platform,
      method,
      timestamp: new Date().toISOString(),
      frameworkVersion: Version.BotVersion,
      pluginVersion: Version.version,
      // 只认事件里的原文：v7 的结构化错误不带 requestUrl，唯一还有请求地址的 `meta.trace` 刻意不渲染（URL 带签名参数）
      triggerCommand: messageEvent?.msg ?? '',
      error: {
        name,
        message,
        stack: String(error.stack || '') || captureLiveStack(name, message),
        businessName: method,
        diagnostics: collectApiDiagnostics(platform, method, err),
        rawBody: collectRawBody(err)
      },
      amagi: collectAmagiDetail(err, platform, method),
      logs: [
        ...getActiveLogEntries().filter(entry => entry.level !== 'TRAC').reverse(),
        ...contextEntries
      ],
      buildTime: buildMetadata?.buildTime ? formatBuildTime(buildMetadata.buildTime) : undefined,
      commitHash: buildMetadata?.shortCommitHash || buildMetadata?.commitHash,
      adapterInfo: messageEvent ? getAdapterInfo(messageEvent) : getPushAdapterInfo(pushTargets)
    })
  } catch (renderError: unknown) {
    // 和 ErrorHandler/render.ts 的 renderErrorReport 对齐：渲染失败必须退化成文本。定时推送这条路径上 sendMasterMessage 是唯一的投递通道，让异常冒出去等于整个报错静默消失，只在宿主控制台留一行调度器日志
    const reason = getErrorMessage(renderError)
    kkkLogger.warn(`[Base] 接口错误图片渲染失败，使用文本回退: ${reason}`)
    return [
      `KKK接口调用出错: ${method}`,
      `错误: ${name}: ${message}`,
      `平台: ${platform}`,
      // 文字回退跟卡片共用同一套场景判定：渲染挂了的时候这条是唯一的信息载体，不该比卡片多出「群: private」这种占位行，空串由 filter(Boolean) 丢掉
      ...contextEntries.map(entry => entry.message),
      `插件: ${Version.pluginName}@${Version.version}`
    ].filter(Boolean).join('\n')
  }
}

/** amagi 失败对象整理成 {@link buildApiErrorImage} 吃的形状 */
const toApiErrorRecord = (error: AmagiError): ApiErrorRecord => ({
  code: error.code,
  message: error.message,
  data: error.data,
  // rawError 是 v7 的结构化错误契约（kind / code / platform.code / http.status / issues 都在里面），buildApiErrorImage 优先读 err.error，诊断区的字段全靠它
  error: error.rawError,
  // 整份信封也要带上：requestId / endpoint / attempts / 耗时只在 `envelope.meta` 上，不传这一条推送路径的诊断区就少五行
  envelope: error.envelope
})

/**
 * B站公共错误码：推送路径只有这些码才给主人出卡，网络抖动与接口专属码不刷卡。
 * 冻结自 amagi 6.6.0 的 `bilibiliErrorCodeMap` 键（v7 已删表、并进 `bilibiliJudge`，只特判 -412/-101/-404）。
 */
const BILIBILI_GLOBAL_ERROR_CODES: ReadonlySet<number> = new Set([
  -1, -2, -3, -4, -101, -102, -103, -104, -105, -106, -107, -108, -110, -111, -112, -113, -114, -115,
  -304, -307, -352, -400, -401, -403, -404, -405, -409, -412, -500, -503, -504, -509,
  -616, -617, -625, -626, -628, -629, -632, -643, -650, -652, -658, -662, -688, -689, -701, -799, -8888,
  100000, 100003
])

/** 同一个去重键一小时内只出一张推送错误卡：推送每轮都会重撞同一个坏订阅 */
const PUSH_ERROR_CARD_COOLDOWN_MS = 60 * 60 * 1000

/** 去重键 → 出卡起始时戳；占位与冷却共用，随合格错误淘汰并在换代时清空。 */
const pushErrorCardSentAt = new Map<string, number>()
registerDisposer('base:pushErrorCardSentAt', () => pushErrorCardSentAt.clear())

/**
 * 推送错误卡片的去重键。
 *
 * 出口级风控码与 B站 -101 按「平台×码」：所有订阅一起中招，按订阅分会一轮刷 N 张。其余按「订阅×码」，
 * 订阅身份取 `args[0]` 的原始类型字段（`sec_uid` / `host_mid` / `id` 这类）：`groupWithBot` 只有群号，
 * 多个博主推同一组群很常见。`args[1]` 是带 Cookie 的请求配置，绝不进键。
 * @param platform 平台名
 * @param code 业务码；取不到时落占位，不能因此绕过去重
 * @param pushContext 当前订阅的 `群号:机器人账号`
 * @param params fetcher 的第一个参数
 * @returns 去重键
 */
const pushErrorCardKey = (
  platform: 'bilibili' | 'douyin',
  code: number | undefined,
  pushContext: { groupWithBot: string[] } | undefined,
  params: unknown
): string => {
  if (code !== undefined && isPlatformWideFailureCode(platform, code)) return `平台:${platform}:${code}`
  const groups = pushContext?.groupWithBot.toSorted().join(',') || '-'
  const identity = Object.entries(isRecord(params) ? params : {})
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number')
    .map(([name, value]) => `${name}=${String(value)}`)
    .toSorted()
    .join('&') || '-'
  return `订阅:${platform}:${groups}:${identity}:${code ?? '-'}`
}

/**
 * `amagiClient` 只负责把失败信封抛成 {@link AmagiError}，卡片留在这里 —— 因为渲染要用
 * 每实例的 `self.e`（发给谁）和 `self.pushContext`（印不印群号），两者都进不了模块级单例。
 *
 * 事件为空时走 `sendMasterMessage`：它只吃一个平台名，渲染与投递都不需要事件对象。
 * ErrorHandler 那条路在推送场景下虽然也能推出 botId（`getBotId` 会回落 pushlist），
 * 但推送循环把 amagi 的失败都 catch 在单条订阅上，根本到不了 `wrapWithErrorHandler`。
 */
export const wrapFetcherWithErrorCard = <T extends object> (
  fetcher: T,
  platform: 'bilibili' | 'douyin',
  self: { e: BaseEvent | undefined, pushContext: { groupWithBot: string[] } | undefined },
  fallbackEvent: BaseEvent | undefined
): T =>
    new Proxy(fetcher, {
      get: (target, prop) => {
        const value: unknown = Reflect.get(target, prop)
        if (typeof value !== 'function') return value

        return async (...args: unknown[]): Promise<unknown> => {
          try {
            return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
          } catch (error: unknown) {
            if (!(error instanceof AmagiError)) throw error

            // 渲染、路由判断、投递必须用同一个事件：子类会在构造后重新赋值 this.e，判空只读构造参数就会出现「按新事件渲染、却按旧事件投递」——卡片内容对，但发错了地方
            const event = self.e ?? fallbackEvent

            // 有事件时一律原样上抛，卡片交给 ErrorHandler 出：在这里自己渲一张再 `event.reply` 会让同一个失败被上报两次（这张只有接口信封、无采集日志，wrapWithErrorHandler 那张主动私聊给主人、带日志与真实堆栈，而私聊里主人就是触发者），诊断字段不会因此丢失——collectApiDiagnostics 在 ErrorHandler 里，renderErrorReport 自己从 AmagiError 上取
            if (Object.keys(event ?? {}).length !== 0) throw error

            // 只剩定时推送那条路：推送循环把单条订阅的失败都吞在自己那层，卡片只能在这里出，sendMasterMessage 是它唯一的投递口
            const code = readAmagiFailureCode(error)
            if (platform === 'bilibili') {
              // 只有 B站公共错误码才值得给主人推一张卡：网络抖动和接口专属码不刷卡
              if (code === undefined || !BILIBILI_GLOBAL_ERROR_CODES.has(code)) throw error
            }

            const key = pushErrorCardKey(platform, code, self.pushContext, args[0])
            const now = Date.now()
            for (const [expiredKey, timestamp] of pushErrorCardSentAt) {
              if (now - timestamp >= PUSH_ERROR_CARD_COOLDOWN_MS) {
                pushErrorCardSentAt.delete(expiredKey)
              }
            }
            const sentAt = pushErrorCardSentAt.get(key)
            if (sentAt !== undefined && now - sentAt < PUSH_ERROR_CARD_COOLDOWN_MS) throw error
            // 先占位再 await：专栏推送用 Promise.all 并发取数，同键的两个失败都会在出卡完成前走到这里
            pushErrorCardSentAt.set(key, now)
            try {
              const img = await buildApiErrorImage(platform, String(prop), toApiErrorRecord(error), event, self.pushContext)
              await sendMasterMessage(platform, img)
            } catch (cardError: unknown) {
              // 卡没发出去就不占冷却，下一次照常出
              pushErrorCardSentAt.delete(key)
              throw cardError
            }
            throw error
          }
        }
      }
    })
