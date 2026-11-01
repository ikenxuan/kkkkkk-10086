import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { inspect } from 'node:util'
import type {
  AmagiError as AmagiErrorContract,
  AmagiMeta,
  SuccessBilibiliFetcher,
  SuccessDouyinFetcher,
  SuccessKuaishouFetcher,
  SuccessXiaohongshuFetcher
} from '@ikenxuan/amagi'
import type { ResolvedProxy } from '@/types/config'
import { registerDisposer } from '@/module/hot-reload/index'
import { AmagiError, currentRiskChallengeHandler } from './soft-error'
import type { AmagiFailureEnvelope } from './soft-error'
import { buildSharedUserAgentHeader } from './amagi-user-agent'
import Config, { resolveProxy } from '@/module/utils/config/Config'
import { isRecord } from '@/module/utils/primitives/record'
import { kkkLogger } from '@/module/utils/primitives/logger'

// 重导出而非本地新定义：`AmagiError` 定义第二份会让 riskControl / softFetch 的 `instanceof` 跨模块失效
export { AmagiError, softFetch } from './soft-error'

/** 本文件所有日志的上下文，统一出 `[amagi]` 前缀 */
const amagiLogger = kkkLogger.child('amagi')

/**
 * 放宽的失败信封：`success` 只要求是 boolean，`error` 允许缺。
 *
 * 不直接用包里的 `AmagiFailure`：{@link isResultEnvelope} 是运行时守卫，面对的是任意返回值 ——
 * 要求 `error` 非空会让残缺信封被当成成功值原样透传，上层 try/catch 全部失效，且零编译错误。
 */
interface LooseFailureEnvelope {
  success: boolean
  message?: unknown
  /** v6 的平台业务码；v7 顶层没有这个键 */
  code?: unknown
  /** v6 的业务数据；v7 的失败信封运行时没有这个键 */
  data?: unknown
  /** v7 的结构化错误对象，业务码在 `platform.code`、HTTP 状态在 `http.status` */
  error?: unknown
  meta?: Partial<AmagiMeta>
}

/**
 * 不能要求顶层有 `code`：v7 的失败信封顶层只有 `{ success, message, data, error, meta }`，
 * 要求它会让 v7 的失败被当成功值原样透传、上层 try/catch 全部失效，且零编译错误。
 */
const isResultEnvelope = (value: unknown): value is LooseFailureEnvelope =>
  isRecord(value) &&
  typeof value.success === 'boolean' &&
  'message' in value

/** v7 失败信封里的 `error`。三个必填键齐了才算，少一个就得合成 —— 否则 `AmagiError` 的字段全是 undefined */
const isErrorContract = (value: unknown): value is AmagiErrorContract =>
  isRecord(value) &&
  typeof value.kind === 'string' &&
  typeof value.code === 'string' &&
  typeof value.message === 'string' &&
  typeof value.retryable === 'boolean'

/**
 * 把放宽的信封补成 v7 的失败信封。
 *
 * `error` 缺失或不成形时合成一份最小契约而不是放行：业务码按「顶层 `code` > 残缺 `error.platform.code`」
 * 装进 `platform.code`、`error.http.status` 装进 `http.status`、顶层文案装进 `message`，
 * `kind` / `code` 一律落到 unknown 这一档 —— 猜一个具体大类比承认不知道更糟。
 * 原来那个不成形的 `error` 进 `cause`（v7 规定它只用于日志），v6 的 `data` 进 `raw`，
 * 这样 `riskVoucher` 的 `data.*` 路径对老形状仍然成立。
 *
 * @param result 放宽的失败信封
 * @returns 可以直接喂给 `AmagiError` 的失败信封
 */
const toFailureEnvelope = (result: LooseFailureEnvelope): AmagiFailureEnvelope => {
  const message = typeof result.message === 'string' ? result.message : ''

  if (isErrorContract(result.error)) {
    return { success: false, error: result.error, message: message || result.error.message, meta: result.meta }
  }

  const legacy = isRecord(result.error) ? result.error : undefined
  const amagiMessage = typeof legacy?.amagiMessage === 'string' ? legacy.amagiMessage : ''
  // 残缺的 error 也要捞码：这里落空成 0 会让软错误白名单与 -352 风控判定同时静默失配，而四套 typecheck 全绿
  const legacyPlatform = isRecord(legacy?.platform) ? legacy?.platform : undefined
  const platformCode = result.code ?? legacyPlatform?.code
  const legacyHttp = isRecord(legacy?.http) ? legacy?.http : undefined
  const httpStatus = typeof legacyHttp?.status === 'number' ? legacyHttp.status : undefined

  return {
    success: false,
    error: {
      kind: 'unknown',
      code: 'UNKNOWN_ERROR',
      // 上游把 util.inspect(..., { colors: true }) 塞进 message，ANSI 转义在错误卡片 HTML 里是乱码，只放人读的那句
      message: message || amagiMessage || '请求失败',
      retryable: false,
      ...(platformCode === undefined ? {} : { platform: { code: asPlatformCode(platformCode) } }),
      ...(httpStatus === undefined ? {} : { http: { status: httpStatus } }),
      raw: result.data,
      cause: legacy
    },
    message: message || amagiMessage || '请求失败',
    meta: result.meta
  }
}

/** v7 的 `platform.code` 只收 string | number，其余（对象、布尔）一律按字符串记，别让它偷偷变成 NaN */
const asPlatformCode = (value: unknown): string | number =>
  typeof value === 'number' || typeof value === 'string' ? value : String(value)

/**
 * 这里只抛不渲染错误卡片：推送循环把单条订阅的 amagi 失败都吞在自己那层，卡片出不来；
 * 而 `sendMasterMessage` 从 `Config.pushlist` 推 botId，卡片必须留在调用侧。
 *
 * -352 到达时只记形状、一个值都不记（`error.raw` 在 `debug: true` 下带 cookie 指纹）。放这里而不是
 * riskControl：那个策略的 `match` 要求 voucher 非空，而实测 -352 响应体只有 `{code, message, ttl}`，
 * 「取不到 voucher」才是常态，写在里面等于永远不执行。
 */
const logRiskControlShape = (error: AmagiError): void => {
  if (error.code !== -352) return
  try {
    amagiLogger.warn(
      `-352 风控信封形状: error={${shapeOf(error.rawError)}} error.raw={${shapeOf(error.data)}} challenge={${shapeOf(error.rawError.challenge)}}`
    )
  } catch {
    // 单测 / 加载早期没有 logger，留证不能把错误本身带崩
  }
}

/** 只描述形状：键名或类型名。标量一律不落地 —— 反爬页会把整页 HTML 塞进 `error.raw` */
const shapeOf = (value: unknown): string => {
  if (value === undefined) return '(无)'
  if (Array.isArray(value)) return `(数组 ${value.length} 项)`
  if (!isRecord(value)) return `(${typeof value})`
  return Object.keys(value).join(',') || '(空对象)'
}

const toAmagiError = (result: LooseFailureEnvelope): AmagiError => {
  const error = new AmagiError(toFailureEnvelope(result))
  logRiskControlShape(error)
  return error
}

/**
 * 递归代理所有嵌套对象的方法，把 `success !== true` 的信封统一抛成 {@link AmagiError}；
 * 非信封返回值原样透传。
 *
 * 返回类型留 `T`、由调用点收窄成 `Success*Fetcher`：amagi 的 fetcher 方法是泛型的
 * （`<TData = DataOf<D>>(…) => Promise<AmagiResult<TData>>`），映射类型里 `infer` 会把它
 * 塌成默认实参的非泛型签名，和包里的泛型签名就不兼容了。
 */
export const wrapAmagiClient = <T extends object> (client: T): T => {
  const createProxy = (target: object): object =>
    new Proxy(target, {
      get: (obj, prop) => {
        const value: unknown = (obj as Record<string | symbol, unknown>)[prop]

        if (isRecord(value)) return createProxy(value)

        if (typeof value === 'function') {
          return async (...args: unknown[]): Promise<unknown> => {
            // apply 到原始 target 而不是代理，避免方法内部的 this 调用被二次包装；风控探针与放行后的重放走同一个 call
            const call = (): unknown => (value as (...a: unknown[]) => unknown).apply(obj, args)
            const result: unknown = await call()
            if (!isResultEnvelope(result) || result.success === true) return result
            const failure = toAmagiError(result)
            const handler = currentRiskChallengeHandler()
            if (!failure.rawError.challenge?.url || !handler) throw failure

            const probe = async (): Promise<boolean> => {
              const replayed = await call()
              if (!isResultEnvelope(replayed) || replayed.success === true) return true
              const probeFailure = toAmagiError(replayed)
              if (probeFailure.rawError.challenge?.url) return false
              throw probeFailure
            }
            if (!await handler(failure, probe)) throw failure

            // 照上游再重放一次而不复用 probe 那次的结果：放行一次共 3 次请求
            const replayed = await call()
            if (!isResultEnvelope(replayed) || replayed.success === true) return replayed
            throw toAmagiError(replayed)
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
  proxy: ResolvedProxy
}

/**
 * 每次调用现算；实例构造时会把它快照进去，所以 {@link currentClient} 把它算进签名，配置一变就重建实例。
 *
 * `cookie` 是「这一次调用换个身份」的唯一入口：amagi 取 `headers.get('cookie') ?? boundCookie`，
 * 空串不是 nullish，所以传 `''` 真能把实例绑着的 cookie 顶成匿名（代价是会发出一个空
 * `Cookie:` 头，静态 fetcher 传 `''` 是一个头都不发）。
 * @param cookie 覆盖实例绑定 cookie 的 per-call 值；不传就用实例那份
 * @returns 本次调用的请求配置
 */
export const buildAmagiRequestConfig = (cookie?: string): AmagiRequestConfig => ({
  timeout: Config.request?.timeout || 15000,
  // 不透传 Config 的 UA：本机可能锁着 Chrome/125 而 amagi 内置 bilibili 是 142，透传会把 UA 和 Sec-Ch-Ua 一起降级，那正是 B站 -352 看的信号
  headers: { ...buildSharedUserAgentHeader(), ...cookie === undefined ? {} : { Cookie: cookie } },
  proxy: resolveProxy(Config.request?.proxy)
})

interface AmagiModule {
  /** v7 才有的客户端工厂；装的是 v6 时运行时取到 `undefined` */
  createClient: (typeof import('@ikenxuan/amagi'))['createClient']
}

const require = createRequire(import.meta.url)
let amagiModule: AmagiModule | undefined

/** 老版本 amagi 没有 `./axios` 子路径，解析失败是持久状态：记下来既不再重试，也不把 warn 刷成每次请求一行 */
let amagiAxiosUnavailable = false

/**
 * amagi 的 `getWbiKeys` 是一处裸调 axios（`dist/default/index.mjs:10150`），不 spread 调用方的
 * requestConfig，`proxy: undefined` 于是让 axios 去读 `HTTP_PROXY` / `ALL_PROXY` 环境变量，
 * 也会继承别的插件改过的 `axios.defaults.proxy`。拿到代理后 `https-proxy-agent@5` 探测不出上游协议、
 * 退回 `http:`，请求当场 `ERR_INVALID_PROTOCOL`；wbi 签名是 B 站接口的公共前置，这一条挂就是 B 站全线挂。
 *
 * 每次调用都取 {@link buildAmagiRequestConfig} 的 proxy 现算现写，不缓存也不比签名：钉死一次的话，
 * 用户中途开关代理就会让裸调的 `getWbiKeys` 和普通 fetcher 走上相反的链路。proxy 表达式只此一份，
 * 抄第二份两条链的口径迟早漂移。
 * 必须走 `@ikenxuan/amagi/axios` 子路径：本仓的 `axios` 是 `@karinjs/axios` 别名，跟 amagi 内部那份不是同一个实例。
 * 重新求值只是把同一个键再钉一遍、累加不了，所以不登记 disposer。
 */
const syncAmagiProxyDefaults = (): void => {
  if (amagiAxiosUnavailable) return

  try {
    const amagiAxios = require('@ikenxuan/amagi/axios') as { defaults: Record<string, unknown> }
    amagiAxios.defaults.proxy = buildAmagiRequestConfig().proxy
  } catch (error) {
    amagiAxiosUnavailable = true
    amagiLogger.warn(`钉 amagi 的 axios 代理默认值失败，B站接口可能被代理环境变量劫持：${String(error)}`)
  }
}

/** amagi 的 package exports 在 Vite 下解析失败，走 CommonJS 兜底 */
const loadAmagiModule = (): AmagiModule => {
  amagiModule ??= require('@ikenxuan/amagi') as AmagiModule
  syncAmagiProxyDefaults()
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

/** v7 的客户端实例；包里没有具名类型可导，只能从工厂的返回类型上取 */
export type AmagiClient = ReturnType<AmagiModule['createClient']>

/**
 * 事件桥只认「有 `on`、可能有 `off`」这一点，不要求整个客户端实例。
 *
 * 两个签名从实例类型上取而不是手写：手写的只要和包里差一点，`on('api:error', …)` 的负载
 * 就退化成任意形状，日志里读错字段也没人报错。`off` 写成可选 —— 单测的假总线、老版本的
 * 总线都可能没有它，那就退化成摘不掉。
 */
interface AmagiBridgeTarget {
  events: {
    on: AmagiClient['events']['on']
    off?: AmagiClient['events']['off']
  }
}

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
 * `LogEvent.args` 可能是整个响应体，而 `log-context` 的环形缓冲是**丢最旧的**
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

/** 同一座桥不装两遍，否则每条 amagi 日志记两行；身份按 client 实例认 —— v7 的总线是实例私有的，一实例一条 */
const bridgedClients = new WeakSet<object>()

/** 本代装出去的桥；换代时按它逐条摘 */
const activeBridges: Array<{ client: object, detach: Array<() => void> }> = []

/**
 * 把一个客户端实例的事件总线接到插件日志上。
 *
 * 不接等于插件侧全瞎：amagi 内部的日志全走总线，而「是哪次调用、发了几次请求」这些定位信息
 * 只在 `api:error` 的 `meta` 上出现一次，没人订阅就永久丢失。
 *
 * 总线只从 {@link currentClient} 建好的实例上取，绝不静态 `import` 包里的全局 `amagiEvents`
 * —— 那是另一条总线，实例 fetcher 的事件一条都不会发到它上面。导出只为让单测能喂假总线。
 * @param client 带事件总线的客户端实例
 */
export const ensureAmagiEventBridge = (client: AmagiBridgeTarget): void => {
  if (bridgedClients.has(client)) return
  bridgedClients.add(client)

  const events = client.events
  // 摘的必须是装上去的那个函数对象，所以每个 handler 先落成命名 const；重新写一遍同样的箭头函数 `off` 不掉
  const detach: Array<() => void> = []

  const onApiError = (payload: { meta: AmagiMeta, error: AmagiErrorContract }): void => {
    try {
      // 只记诊断字段：`error.raw`（debug 开着，反爬页整页 HTML 都在里面）与 `meta.trace`（每条 URL 都带签名参数）一律不进日志
      amagiLogger.warn(
        `api:error ${payload.meta.endpoint} requestId=${payload.meta.requestId} attempts=${String(payload.meta.attempts)} kind=${payload.error.kind} code=${String(payload.error.platform?.code ?? payload.error.code)} ${payload.error.message}`
      )
    } catch {
      // 留证不能替换业务错误
    }
  }
  events.on('api:error', onApiError)
  detach.push(() => events.off?.('api:error', onApiError))

  for (const [event, level] of LOG_EVENT_LEVELS) {
    // 级别按订阅的事件名定、不看 payload.level：amagi 的 `log:info` / `log:debug` 眼下没有 emit 点，`on` 只是挂个永不触发的监听器
    const onLog = (payload: { message: string, args?: unknown[] }): void => {
      try {
        const extra = summarizeAmagiArgs(payload.args)
        amagiLogger[level](`${payload.message}${extra ? ` ${extra}` : ''}`)
      } catch {
        // 留证不能替换业务错误
      }
    }
    events.on(event, onLog)
    detach.push(() => events.off?.(event, onLog))
  }

  activeBridges.push({ client, detach })
}

/** 四个平台的 fetcher。取 v7 的 `Success*Fetcher`：{@link wrapAmagiClient} 把失败信封抛成 `AmagiError`，到调用点只剩成功分支 */
interface PlatformFetchers {
  bilibili: SuccessBilibiliFetcher
  douyin: SuccessDouyinFetcher
  kuaishou: SuccessKuaishouFetcher
  xiaohongshu: SuccessXiaohongshuFetcher
}

interface CachedClient {
  /** `[cookies, request]` 的快照签名 */
  signature: string
  client: AmagiClient
  /** 四个 `wrapAmagiClient` 代理只在建实例时包一次，不随属性访问重建 */
  fetchers: PlatformFetchers
}

let cached: CachedClient | undefined

/**
 * 取当前配置对应的客户端实例，配置变了就重建。
 *
 * `cookies` 与 `request` 都是**构造期快照**（`dist` 里的 `makeClientCtx`）、没有 setter，
 * 所以登录写完新 cookie 只能换实例而不是换参数。`request` 也得进签名：`sec-ch-ua` 是从构造期
 * 的 UA 派生的，之后每次调用传的 UA 不会让它重算，而 UA 与 Sec-Ch-Ua 矛盾正是 B站 -352 在看的信号。
 * @returns 当前配置对应的缓存条目
 */
const currentClient = (): CachedClient => {
  const amagi = loadAmagiModule()
  // 展开成新对象：`Config.cookies` 是 getter，把本体递进去等于让 amagi 持有插件配置的引用
  const cookies = { ...Config.cookies }
  const request = buildAmagiRequestConfig()
  const signature = JSON.stringify([cookies, request])
  if (cached?.signature === signature) return cached

  const previous = cached
  // debug 必须开：风控要的 `v_voucher` 只能从 `error.raw` 里捞，而 raw 只有 debug 下才填（见 riskVoucher.ts）
  const client = amagi.createClient({ cookies, request, debug: true })
  if (previous) {
    // 旧实例的桥只从名单里撤走、不摘监听：在飞的调用还要留证，而总线是实例私有的、跟着实例一起被回收
    const stale = activeBridges.findIndex(bridge => bridge.client === previous.client)
    if (stale !== -1) activeBridges.splice(stale, 1)
  }
  ensureAmagiEventBridge(client)

  cached = {
    signature,
    client,
    // 断言断在整层 fetcher 而非单个方法：失败信封已由代理抛成 AmagiError，键名仍逐个核对，上游改名照样编译期报错
    fetchers: {
      bilibili: wrapAmagiClient(client.bilibili.fetcher) as SuccessBilibiliFetcher,
      douyin: wrapAmagiClient(client.douyin.fetcher) as SuccessDouyinFetcher,
      kuaishou: wrapAmagiClient(client.kuaishou.fetcher) as SuccessKuaishouFetcher,
      xiaohongshu: wrapAmagiClient(client.xiaohongshu.fetcher) as SuccessXiaohongshuFetcher
    }
  }
  return cached
}

/**
 * 把一个平台的 fetcher 包成「每次属性访问现取」的代理。
 *
 * 必须每次现取、不能一次性解引用：`Base` 的构造函数把 `bilibiliFetcher` 与 `douyinFetcher` 的引用**复制进**
 * 实例，配置变了去重绑一个 `let` 够不着那份拷贝，调用点会一直打在旧实例上。
 * 顺带也保住了惰性 —— 首次属性访问才 require amagi，否则任何引它的测试都会拖上整份 dist。
 * @param platform 平台名
 * @returns 透传到当前实例对应 fetcher 的代理
 */
const lazyFetcher = <K extends keyof PlatformFetchers> (platform: K): PlatformFetchers[K] =>
  new Proxy({}, {
    get: (_target, prop) => Reflect.get(currentClient().fetchers[platform], prop),
    has: (_target, prop) => prop in currentClient().fetchers[platform]
  }) as PlatformFetchers[K]

export const bilibiliFetcher = lazyFetcher('bilibili')

export const douyinFetcher = lazyFetcher('douyin')

export const kuaishouFetcher = lazyFetcher('kuaishou')

export const xiaohongshuFetcher = lazyFetcher('xiaohongshu')

/**
 * 取当前的 v7 客户端实例，实例级请求配置与 cookie 都来自当前 {@link Config}。
 *
 * **不过 {@link wrapAmagiClient}**：它把函数值一律包成 `async`，会让同步返回 `LoginSession` 的
 * `login.qrcode()` 变成 `Promise<LoginSession>`、`.watch()` 变成 `undefined`，而代理是 `as T` 断回去的，
 * 零编译错误、只在运行时炸。登录这条路也必须走这里 —— 另建一个实例就是另一条事件总线，
 * `session:*` 发在谁身上全看监听器挂在哪个实例。
 *
 * @returns 当前配置对应的客户端实例
 */
export const getAmagiClient = (): AmagiClient => currentClient().client

/**
 * 换代重载时摘掉本代装的监听器并丢掉缓存实例。
 *
 * 只摘自己装的那几条，绝不 `removeAllListeners()`：总线虽是实例私有的，amagi 自己也往上挂监听器。
 * `cached` 一起清空，新一代才会按它自己的 `Config` 重建实例，而不是继续用旧代闭包里的那个。
 */
registerDisposer('amagi:eventBridge', () => {
  for (const { client, detach } of activeBridges.splice(0)) {
    for (const off of detach) off()
    bridgedClients.delete(client)
  }
  cached = undefined
})
