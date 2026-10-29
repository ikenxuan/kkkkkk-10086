import type { AxiosRequestConfig } from 'axios'
import { bilibiliFetcher, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import { AmagiError, readAmagiFailureCode } from '@/module/utils/amagi/soft-error'
import { baseHeaders } from '@/module/utils/Network/index'
import { sendMasterMessage } from './master-message'
import { Render } from '@/module/utils/render/Render'
import Version from '@/module/utils/diagnostics/Version'
import { getAdapterInfo, resolveBotAdapter } from '@/module/utils/ErrorHandler/adapter'
import { getActiveLogEntries } from '@/module/utils/ErrorHandler/log-context'
import { collectAmagiDetail, collectApiDiagnostics, collectRawBody, isPlatformWideFailureCode, scrubStackPaths } from '@/module/utils/ErrorHandler/diagnostics'
import { buildContextLogEntries, buildEventContextLogEntries } from '@/module/utils/ErrorHandler/render'
import { getBuildMetadata, formatBuildTime } from '@/module/tooling/build-metadata'
import type { MessageEvent } from '@/types/message'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { isRecord } from '@/module/utils/primitives/record'
import type { AmagiDependencies, AmagiFetchers, ApiErrorRecord, BaseEvent } from '@/module/utils/primitives/types'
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

/** 去重键 → 出卡时戳。只存内存：重启与热重载换代都清零，没有定时器或句柄，不用登记 disposer */
const pushErrorCardSentAt = new Map<string, number>()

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
const wrapFetcherWithErrorCard = <T extends object> (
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
            const sentAt = pushErrorCardSentAt.get(key)
            const now = Date.now()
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

/**
 * 上传文件选项
 * @typedef uploadFileOptions
 * @property [useGroupFile] 是否使用群文件上传
 * @property [message_id] 消息ID，如果有，则将使用该消息ID制作回复元素
 * @property [active] 是否为主动消息
 * @property [activeOption] 主动消息参数
 * @property activeOption.uin 机器人账号
 * @property activeOption.group_id 群号
 * @property [forceLocal] 是否强制下载到本地后发送
 */

/**
 * 文件名选项
 * @typedef title
 * @property [originTitle] 文件名：自定义
 * @property [timestampTitle] 文件名：tmp + 时间戳
 */

/**
 * 下载文件选项
 * @typedef downloadFileOptions
 * @property video_url 视频链接
 * @property title 文件名
 * @property [filetype] 下载文件类型，默认为'.mp4'
 * @property [headers] 自定义请求头，将使用该请求头下载文件
 * @property [isLiveStream] 是否为直播流
 * @property [liveStreamMaxSize] 直播流最大下载大小(字节)
 * @property [liveStreamMaxDurationMs] 直播流最长抓取时长(毫秒)
 */

/**
 * 文件信息
 * @typedef fileInfo
 * @property filepath 视频文件的绝对路径
 * @property totalBytes 视频文件大小
 * @property [originTitle] 文件名：自定义
 * @property [timestampTitle] 文件名：tmp + 时间戳
 */

/**
 * 下载文件配置选项
 * @typedef downLoadFileOptions
 * @property title 文件名
 * @property [headers] 用于下载文件的请求头
 * @property [isLiveStream] 是否为直播流
 * @property [liveStreamMaxSize] 直播流最大下载大小(字节)
 * @property [liveStreamMaxDurationMs] 直播流最长抓取时长(毫秒)
 * @default {}
 */

export class Base {
  /** 子类会在构造后重新赋值，故不可设为 readonly */
  e: BaseEvent | undefined
  /**
   * 当前正在处理的推送订阅。
   *
   * 定时推送没有事件对象，于是接口错误卡片既拿不到适配器信息、也拿不到目标群号
   * —— 卡片上只剩「哪个接口挂了」，看不出是哪个 bot 往哪个群推的时候挂的。
   * 这两样其实都在推送配置里（`group_id` 的元素形如 `群号:机器人账号`），
   * 但 `buildApiErrorImage` 是从 amagi 的 Proxy 里调的，那里只有 `event`，
   * 够不到订阅项。所以由 push 侧在进入每个订阅时写这里，Proxy 再读回去。
   *
   * 存原始的 `群号:机器人账号` 字符串数组而不是解析结果：两个平台的解析口径
   * 不一致（douyin 会丢掉缺 botId 的项，bilibili 保留成空串），在这里统一解析
   * 才不会把那点差异也一起带进错误卡片。
   */
  pushContext: { groupWithBot: string[] } | undefined
  /** 每个实例一份 `baseHeaders` 的拷贝，子类往里写本平台的 Referer/Cookie 不会串到别的平台 */
  headers: AxiosRequestConfig['headers']
  /**
   * 只暴露 bilibili / douyin 两个包过错误卡片的 fetcher：只有这两个平台的失败要出卡片，
   * 快手/小红书的调用点直接 import `utils/amagi/amagi-client` 的裸 fetcher，不经这里。
   */
  amagi: AmagiFetchers

  constructor (e?: BaseEvent, overrides: Partial<AmagiDependencies> = {}) {
    this.e = e
    this.headers = { ...baseHeaders }
    const bilibili = overrides.bilibiliFetcher ?? bilibiliFetcher
    const douyin = overrides.douyinFetcher ?? douyinFetcher

    // 捕获实例本身：错误卡包装的 Proxy handler 里 `this` 不是 Base 实例；只读构造参数 `e` 又会漏掉「子类构造后重新赋值 this.e」的情况（见 this.e 的注释），所以错误上报时以 self.e 为准、退回构造参数
    const self = this

    this.amagi = {
      bilibili: wrapFetcherWithErrorCard(bilibili, 'bilibili', self, e),
      douyin: wrapFetcherWithErrorCard(douyin, 'douyin', self, e)
    }
  }

  /**
   * @returns 返回适配器名称，如 'ICQQ', 'LagrangeCore', 'QQBot', 'OneBotv11' 等
   */
  get botadapter (): string {
    return resolveBotAdapter(this.e)
  }

  /**
   * @param forwardmsg - 转发消息内容
   * @returns 处理后的消息或null
   */
  resultMsg (forwardmsg: unknown): unknown {
    if (Version.BotName === 'Miao-Yunzai') {
      return this.botadapter === 'OneBotv11' ? null : forwardmsg
    }

    if (Version.BotName === 'TRSS-Yunzai') {
      const supportedAdapters = ['ICQQ', 'LagrangeCore', 'QQBot', 'OneBotv11']
      return supportedAdapters.includes(this.botadapter) ? forwardmsg : null
    }

    return forwardmsg
  }

  /**
   * @param msg 消息
   * @param btns 按钮数组
   * @returns
   */
  mkMsg (msg: unknown[] | unknown, btns: unknown[] = []): unknown[] {
    const messages: unknown[] = Array.isArray(msg) ? msg : [msg]
    if (btns.length > 0) {
      const buttonResult = this.mkbutton(btns)
      if (buttonResult) return [...messages, buttonResult]
      return messages
    }
    return messages.flat(Infinity)
  }

  /**
   * TRSS 的 `segment.button(...data)` 每个实参是一行，所以多行键盘要展开传。
   * @param btn - 按钮数组；元素是数组时每个元素算一行，否则整个数组是一行
   * @returns 返回按钮对象或null
   */
  // cSpell:ignore mkbutton
  mkbutton (btn: unknown[]): unknown | null {
    if (['Miao-Yunzai', 'yunzai'].includes(Version.BotName)) {
      if (this.botadapter === 'QQBot' && this.e?.bot?.config?.markdown?.type !== 0) {
        const createButton = Reflect.get(Bot ?? {}, 'Button') as unknown
        return typeof createButton === 'function' ? Reflect.apply(createButton, Bot, [btn]) : null
      }
      return null
    }

    if (Version.BotName === 'TRSS-Yunzai') {
      return Array.isArray(btn[0]) ? segment.button(...btn) : segment.button(btn)
    }

    return null
  }
}
