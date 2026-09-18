import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { inspect } from 'node:util'
import type {
  AmagiEventMap,
  BilibiliFetcher,
  DouyinFetcher,
  KuaishouFetcher,
  Result,
  XiaohongshuFetcher
} from '@ikenxuan/amagi'
import type { ProxyAuth } from '@/types/config'
import { registerDisposer } from '@/module/hot-reload/index'
import { AmagiError } from '@/module/platform/common/softError'
import { buildSharedUserAgentHeader } from '@/module/platform/common/userAgent'
import Config from '@/module/utils/Config'
import { isRecord } from '@/module/utils/record'
import { kkkLogger } from './logger'

// 重导出而非本地新定义：`AmagiError` 定义第二份会让 riskControl / softFetch 的 `instanceof` 跨模块失效
export { AmagiError, softFetch } from '@/module/platform/common/softError'

/** 本文件所有日志的上下文；`[amagi]` 以前是每条手写的字面量前缀 */
const amagiLogger = kkkLogger.child('amagi')

/** amagi 的 Result 信封：`success`(boolean) / `code` / `message` 三键同时在 */
const isResultEnvelope = (value: unknown): value is Result<unknown> =>
  isRecord(value) &&
  typeof value.success === 'boolean' &&
  'code' in value &&
  'message' in value

/**
 * 这里只抛不渲染错误卡片：推送路径没有事件对象，ErrorHandler 兜底走 `getBotId(ctx.event)` 发不出去，
 * 而 `sendMasterMessage` 从 `Config.pushlist` 推 botId，卡片必须留在调用侧。
 *
 * -352 到达时只记信封的键名（值里有 cookie 指纹）。放这里而不是 riskControl：
 * 那个策略的 `match` 要求 voucher 非空，而实测 -352 响应体只有 `{code, message, ttl}`，
 * 「取不到 voucher」才是常态，写在里面等于永远不执行。
 */
const logRiskControlShape = (result: Extract<Result<unknown>, { success: false }>): void => {
  if (result.code !== -352) return
  try {
    const keysOf = (value: unknown): string =>
      isRecord(value) ? Object.keys(value).join(',') || '(空对象)' : String(value)
    amagiLogger.warn(
      `-352 风控信封形状: data={${keysOf(result.data)}} error={${keysOf(result.error)}}`
    )
  } catch {
    // 单测 / 加载早期没有 logger，留证不能把错误本身带崩
  }
}

const toAmagiError = (result: Extract<Result<unknown>, { success: false }>): AmagiError => {
  logRiskControlShape(result)
  const rawError: unknown = result.error
  const amagiMessage = isRecord(rawError) && typeof rawError.amagiMessage === 'string'
    ? rawError.amagiMessage
    : ''

  // 上游把 util.inspect(..., { colors: true }) 塞进 message，ANSI 转义在错误卡片 HTML 里是乱码，只放人读的那句
  return new AmagiError(result.code, result.message || amagiMessage || '请求失败', result.data, rawError)
}

/**
 * 递归代理所有嵌套对象的方法，把 `success !== true` 的信封统一抛成 {@link AmagiError}；
 * 非信封返回值原样透传。
 */
export const wrapAmagiClient = <T extends object> (client: T): T => {
  const createProxy = (target: object): object =>
    new Proxy(target, {
      get: (obj, prop) => {
        const value: unknown = (obj as Record<string | symbol, unknown>)[prop]

        if (isRecord(value)) return createProxy(value)

        if (typeof value === 'function') {
          return async (...args: unknown[]): Promise<unknown> => {
            // apply 到原始 target 而不是代理，避免方法内部的 this 调用被二次包装
            const result: unknown = await (value as (...a: unknown[]) => unknown).apply(obj, args)
            if (!isResultEnvelope(result) || result.success === true) return result
            throw toAmagiError(result)
          }
        }

        return value
      }
    })

  return createProxy(client) as T
}

/**
 * `auth` 写 `ProxyAuth` 而不是 `unknown`：amagi 的 `RequestConfig` 是 `Omit<AxiosRequestConfig, …>`，
 * `unknown` 过不了 `AxiosProxyConfig.auth` 的赋值检查。
 */
export interface AmagiRequestConfig {
  timeout: number
  headers: Record<string, string>
  proxy: false | {
    host: string
    port: number
    protocol: string
    auth: ProxyAuth
  }
}

// 每次调用现算、不做模块级快照，所以不需要上游那套 reloadConfig / configSignature 重绑
export const buildAmagiRequestConfig = (): AmagiRequestConfig => ({
  timeout: Config.request?.timeout || 15000,
  // 不透传 Config 的 UA：本机可能锁着 Chrome/125 而 amagi 内置 bilibili 是 142，
  // 透传会把 UA 和 Sec-Ch-Ua 一起降级，那正是 B站 -352 看的信号
  headers: { ...buildSharedUserAgentHeader() },
  proxy: Config.request?.proxy?.switch
    ? { host: Config.request.proxy.host, port: Number(Config.request.proxy.port), protocol: Config.request.proxy.protocol, auth: Config.request.proxy.auth }
    : false
})

/** 本插件订阅的 amagi 事件 */
type BridgedEvent = 'api:error' | 'log:info' | 'log:warn' | 'log:error' | 'log:debug' | 'log:mark'

interface AmagiModule {
  bilibiliFetcher: BilibiliFetcher
  douyinFetcher: DouyinFetcher
  kuaishouFetcher: KuaishouFetcher
  xiaohongshuFetcher: XiaohongshuFetcher
  /** 抖音二次验证方式判定。纯函数，不在 fetcher 接口上 */
  isSmsCodeVerifyWay: (typeof import('@ikenxuan/amagi'))['isSmsCodeVerifyWay']
  /** 老版本 amagi 没有导出它，缺了也不该让取数失败 */
  amagiEvents?: {
    on: <K extends BridgedEvent> (event: K, listener: (data: AmagiEventMap[K]) => void) => unknown
    /** 同样写成可选：老版本的 emitter 上可能只有 `on`，那就退化成摘不掉 */
    off?: <K extends BridgedEvent> (event: K, listener: (data: AmagiEventMap[K]) => void) => unknown
  }
}

/** amagi 的事件总线；`node_modules` 不参与换代，所以跨代是同一个实例 */
type AmagiEmitter = NonNullable<AmagiModule['amagiEvents']>

const require = createRequire(import.meta.url)
let amagiModule: AmagiModule | undefined
/** 同一个 emitter 不装两遍监听器，否则每次失败记两行 */
const bridgedEmitters = new WeakSet<object>()

/** 本代装出去的桥，跟着模块换代重置；换代时按它逐条摘 */
const activeBridges: Array<{ events: AmagiEmitter, detach: Array<() => void> }> = []

/** amagi 的 `log:*` 事件到本插件日志级别的映射；amagi 没有 trace / fatal */
const LOG_EVENT_LEVELS = [
  ['log:debug', 'debug'],
  ['log:info', 'info'],
  ['log:mark', 'mark'],
  ['log:warn', 'warn'],
  ['log:error', 'error']
] as const

/**
 * 转发 `log:*` 的 `args` 时单条的字符上限。
 *
 * `LogEventData.args` 可能是整个响应体，而 `log-context` 的环形缓冲是**丢最旧的**
 * （`log-context.ts:78`）：一条超大日志会把离故障最近的几行全挤掉。这里先压到
 * 采集预算（64KB）的零头，够看清是哪次请求、又不至于冲垮采集窗口。
 */
const AMAGI_ARGS_MAX_CHARS = 500

/** 同理，只取前几项，剩下的记成条数 */
const AMAGI_ARGS_MAX_ITEMS = 3

/**
 * 把 amagi 事件的附加参数压成一行。
 * @param args 事件里的附加参数
 * @returns 压缩后的单行文本；没有参数时是空串
 */
const summarizeAmagiArgs = (args: unknown[] | undefined): string => {
  if (!args?.length) return ''
  const shown = args.slice(0, AMAGI_ARGS_MAX_ITEMS).map(value => {
    // inspect 带深度 / 长度上限，circular 和巨型数组都不会先膨胀成大字符串再被截断
    const text = typeof value === 'string'
      ? value
      : inspect(value, { depth: 1, maxArrayLength: 5, maxStringLength: AMAGI_ARGS_MAX_CHARS, breakLength: Infinity })
    return text.length > AMAGI_ARGS_MAX_CHARS
      ? `${text.slice(0, AMAGI_ARGS_MAX_CHARS)}…(已截断)`
      : text
  })
  const omitted = args.length - shown.length
  return `${shown.join(' ')}${omitted > 0 ? ` …(另有 ${omitted} 项)` : ''}`
}

/**
 * 抖音失败信封的 `code` 恒为 500，真实业务码只在 `api:error` 事件的 `errorCode` 上出现一次，
 * 没人订阅就永久丢失；`log:*` 五条同理 —— amagi 内部的日志全走事件总线，不订阅等于插件侧全瞎。
 * emitter 必须从 {@link loadAmagiModule} 拿：静态 `import` 走 `index.mjs`，
 * 那是另一个 emitter 实例。导出只为让单测能喂假 module（vitest 下 require 会命中
 * `development` 条件解析到未发布的 `src/index.ts`）。
 */
export const ensureAmagiEventBridge = (module: AmagiModule): void => {
  const events = module.amagiEvents
  if (!events || bridgedEmitters.has(events)) return
  bridgedEmitters.add(events)

  // 摘的必须是装上去的那个函数对象，所以每个 handler 先落成命名 const；
  // 重新写一遍同样的箭头函数 `off` 不掉
  const detach: Array<() => void> = []

  const onApiError = (data: AmagiEventMap['api:error']): void => {
    try {
      // 抖音只有「HTTP 通了且回了 JSON」时 errorCode 才是真业务码，网络错误 / ck 失效 / 内容过滤时是 undefined
      amagiLogger.warn(
        `api:error ${String(data.platform)}/${String(data.methodType)} errorCode=${String(data.errorCode ?? '无')} message=${String(data.errorMessage ?? '')}`
      )
    } catch {
      // 留证不能替换业务错误
    }
  }
  events.on('api:error', onApiError)
  detach.push(() => events.off?.('api:error', onApiError))

  for (const [event, level] of LOG_EVENT_LEVELS) {
    // 级别按订阅的事件名定，不看 data.level：老版本 amagi 少某几条 log:* 时，
    // `on` 只是挂个永不触发的监听器，不会抛
    const onLog = (data: AmagiEventMap['log:info']): void => {
      try {
        const extra = summarizeAmagiArgs(data.args)
        amagiLogger[level](`${String(data.message ?? '')}${extra ? ` ${extra}` : ''}`)
      } catch {
        // 留证不能替换业务错误
      }
    }
    events.on(event, onLog)
    detach.push(() => events.off?.(event, onLog))
  }

  activeBridges.push({ events, detach })
}

/**
 * emitter 活在 `node_modules` 里、不跟着换代，而 `bridgedEmitters` 是模块级的：
 * 换代后守卫是个空 WeakSet，同一个 emitter 会再被装一遍 —— 每重载一次同一条 amagi
 * 日志就多记一行，旧代的 `amagiLogger` 闭包也永不释放。
 *
 * 只摘自己装的那几条，绝不 `removeAllListeners()`：那是共享实例，amagi 自己和别的插件也挂着监听器。
 * `bridgedEmitters.delete` 是为了不换代就 dispose 的场合（换代拿到的本就是新 WeakSet）。
 * 老版本 amagi 的 emitter 上没有 `off` 时退化成摘不掉，重载后仍会重复记行，插件侧无解。
 */
registerDisposer('amagi:eventBridge', () => {
  for (const { events, detach } of activeBridges.splice(0)) {
    for (const off of detach) off()
    bridgedEmitters.delete(events)
  }
})

/** amagi 的 package exports 在 Vite 下解析失败，走 CommonJS 兜底 */
const loadAmagiModule = (): AmagiModule => {
  amagiModule ??= require('@ikenxuan/amagi') as AmagiModule
  ensureAmagiEventBridge(amagiModule)
  return amagiModule
}

/**
 * 三个枚举都按成员名读，而 `require(...) as ...` 是断言不是校验：上游改名后运行时拿到 `undefined`，
 * 对应类型的动态从推送里静默消失，拦它的是 `tests/contracts/amagi-enums.test.ts`。
 * 成员逐个列出而不只写索引签名：`noUncheckedIndexedAccess` 下索引签名会让每个比较点都是 `string | undefined`。
 */
export interface AmagiEnumRuntime {
  bilibiliApiUrls: {
    getBangumiStream: (params: { cid: number, ep_id: string }) => string
  }
  DynamicType: {
    AV: string
    DRAW: string
    WORD: string
    LIVE_RCMD: string
    FORWARD: string
    ARTICLE: string
    [key: string]: string
  }
  MajorType: {
    DRAW: string
    OPUS: string
    LIVE_RCMD: string
    [key: string]: string
  }
  AdditionalType: {
    COMMON: string
    RESERVE: string
    UGC: string
    VOTE: string
    [key: string]: string
  }
}

/**
 * Vite / vitest 下直接 require 会命中 `development` 条件抛错，于是从稳定导出的 `axios` 子路径反推 CJS 产物。
 * 两级都不成就让它抛，刻意不写手写兜底副本：副本没有编译期约束，上游改名后会安静地抹掉动态。
 */
export const loadAmagiEnums = (): AmagiEnumRuntime => {
  try {
    return require('@ikenxuan/amagi') as AmagiEnumRuntime
  } catch {
    const axiosEntry = require.resolve('@ikenxuan/amagi/axios')
    return require(resolve(axiosEntry, '../../default/index.cjs')) as AmagiEnumRuntime
  }
}

// 首次属性访问才 require amagi，否则任何引它的测试都会拖上 amagi 整份 dist
const lazyFetcher = <T extends object> (create: () => T): T => {
  let resolved: T | undefined
  const inner = (): Record<string | symbol, unknown> => {
    resolved ??= create()
    return resolved as Record<string | symbol, unknown>
  }

  return new Proxy({} as T, {
    get: (_target, prop) => inner()[prop],
    has: (_target, prop) => prop in inner()
  })
}

export const bilibiliFetcher = lazyFetcher(() => wrapAmagiClient(loadAmagiModule().bilibiliFetcher))

export const douyinFetcher = lazyFetcher(() => wrapAmagiClient(loadAmagiModule().douyinFetcher))

export const kuaishouFetcher = lazyFetcher(() => wrapAmagiClient(loadAmagiModule().kuaishouFetcher))

export const xiaohongshuFetcher = lazyFetcher(() => wrapAmagiClient(loadAmagiModule().xiaohongshuFetcher))

/**
 * amagi 的四条免鉴权抖音接口（ikenxuan/amagi#188）。临时结构类型：PR 还没进正式版本号，
 * `DouyinFetcher` 里没有这四个方法。正式发版后连 {@link douyinGuest} 一起删掉、改回直接点 `douyinFetcher`。
 */
export interface DouyinGuestFetcher {
  fetchGuestUserInfo: (options: { unique_id: string }, cookie?: string, requestConfig?: AmagiRequestConfig) => Promise<unknown>
  fetchGuestMusicInfo: (options: { music_id: string }, cookie?: string, requestConfig?: AmagiRequestConfig) => Promise<unknown>
  fetchGuestMusicAwemeList: (options: { music_id: string, number?: number, cursor?: number }, cookie?: string, requestConfig?: AmagiRequestConfig) => Promise<unknown>
  fetchEmojiResourceMeta: (options?: Record<string, never>, cookie?: string, requestConfig?: AmagiRequestConfig) => Promise<unknown>
}

/**
 * 装的 amagi 没有该接口时给 `undefined`：`lazyFetcher` 是裸透传 Proxy，方法不存在就是 `undefined(...)`。
 * @param method 方法名
 */
export const douyinGuest = <K extends keyof DouyinGuestFetcher> (method: K): DouyinGuestFetcher[K] | undefined => {
  const fetcher = douyinFetcher as unknown as Partial<DouyinGuestFetcher>
  return typeof fetcher[method] === 'function' ? fetcher[method] : undefined
}

/**
 * 不让调用点直接 `import { isSmsCodeVerifyWay } from '@ikenxuan/amagi'`：那会让单测在 Vite 解析阶段就失败，
 * `vi.mock` 来不及生效。走这里沿用 `loadAmagiModule` 的 CommonJS 兜底且首次调用才 require。
 * @param verifyWay 服务端下发的 verify_way
 */
export const isSmsCodeVerifyWay = (verifyWay: string): boolean =>
  loadAmagiModule().isSmsCodeVerifyWay(verifyWay)
