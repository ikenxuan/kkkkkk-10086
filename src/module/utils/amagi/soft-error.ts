import { AsyncLocalStorage } from 'node:async_hooks'
import type { AmagiError as AmagiErrorContract, AmagiFailure, AmagiMeta } from '@ikenxuan/amagi'

import { isRecord } from '@/module/utils/primitives/record'
import type { AmagiPlatform } from './amagi-user-agent'

/**
 * amagi v7 的失败信封，`meta` 放宽成可选。
 *
 * 包里的 `AmagiFailure.meta` 是必填，但 {@link AmagiError} 还要接 `toAmagiError` 为残缺信封
 * 合成出来的最小契约 —— 那条路上 `requestId` / `clientId` 压根不存在，编一个假的比缺着更糟。
 */
export type AmagiFailureEnvelope = Omit<AmagiFailure, 'meta'> & { meta?: Partial<AmagiMeta> }

/**
 * v6 时代的数字业务码：平台原始码优先，取不到退到 HTTP 状态。
 *
 * v7 把业务码挪进了 `error.platform.code` 且允许是字符串，而 `riskControl` 的风控码表与
 * {@link SOFT_ERROR_CODES} 的白名单全是数字键 —— 少了这层归一，两张表会同时静默失配。
 *
 * @param error v7 的结构化错误对象
 * @returns 数字业务码；平台码与 HTTP 状态都没有时为 0
 */
const legacyCode = (error: AmagiErrorContract): number => {
  const platformCode = error.platform?.code
  if (typeof platformCode === 'number') return platformCode
  if (typeof platformCode === 'string' && platformCode.trim() !== '' && Number.isFinite(Number(platformCode))) {
    return Number(platformCode)
  }
  return error.http?.status ?? 0
}

/**
 * 人读的失败描述：`[大类/码] 平台原文 (端点 平台码 HTTP requestId attempts)`。
 *
 * 不直接拿 `error.message` 当 `Error.message`：平台原文只说「被拒了」，而排障要的「哪个端点、
 * 打了几次、哪个 requestId」只在 `meta` 上。错误卡片渲染不出来时的纯文本兜底
 * （`sendMasterMessage`）只有 message 这一个载体，括号里那串是它唯一的来源。
 *
 * @param envelope 失败信封
 * @returns 带上下文的一行描述
 */
const describeFailure = (envelope: AmagiFailureEnvelope): string => {
  const { error, meta } = envelope
  const facts = [
    meta?.endpoint,
    error.platform?.code === undefined ? undefined : `平台码 ${error.platform.code}`,
    error.http?.status === undefined ? undefined : `HTTP ${error.http.status}`,
    meta?.requestId === undefined ? undefined : `requestId=${meta.requestId}`,
    meta?.attempts === undefined ? undefined : `attempts=${meta.attempts}`
  ].filter((part): part is string => typeof part === 'string' && part !== '')

  return `[${error.kind}/${error.code}] ${error.message}${facts.length > 0 ? ` (${facts.join(' ')})` : ''}`
}

/**
 * 软错误路径专用：把「本该抛、但业务上属于正常拒绝」的 amagi 失败归一成可判定形状，方便调用点降级。
 * 硬失败不走这里，仍原样抛，见 {@link softFetch}。
 */
export class AmagiError extends Error {
  /** v6 时代的数字业务码，例如 B站 的 12061。风控码表与软错误白名单都按它查 */
  readonly code: number
  /**
   * 原始响应体。**只有 `createClient({ debug: true })` 且这次确实拿到了响应时才有**，
   * 也是 B站 `-352` 的 `v_voucher` 唯一还可能出现的位置（见 `bilibili/riskVoucher.ts`）。
   */
  readonly data: unknown
  /** v7 的结构化错误对象，透传给错误卡片 / riskControl 复核 */
  readonly rawError: AmagiErrorContract
  /** 跨平台统一的错误大类，调用方唯一需要 `switch` 的判别键 */
  readonly kind: AmagiErrorContract['kind']
  /** amagi 自己的字符串错误码，稳定可埋点，与平台业务码无关 */
  readonly amagiCode: AmagiErrorContract['code']
  /** 面向人的失败原因，取平台原文优先；带端点与 requestId 的那句在 `message` 上 */
  readonly reason: string
  /** amagi 判这次失败值不值得重试 */
  readonly retryable: boolean
  /** 真实发生的 HTTP 状态；请求没发出去（DNS 失败、本地校验不过）时没有 */
  readonly httpStatus?: number
  /** `kind === 'validation'` 时的字段级错误 */
  readonly issues?: AmagiErrorContract['issues']
  /** 整份失败信封。`meta` 上的 requestId / endpoint / attempts 由错误卡片渲染 */
  readonly envelope: AmagiFailureEnvelope

  constructor (envelope: AmagiFailureEnvelope) {
    const error = envelope.error
    super(describeFailure(envelope))
    this.name = 'AmagiError'
    this.code = legacyCode(error)
    this.data = error.raw
    this.rawError = error
    this.kind = error.kind
    this.amagiCode = error.code
    this.reason = error.message
    this.retryable = error.retryable
    this.httpStatus = error.http?.status
    this.issues = error.issues
    this.envelope = envelope
  }
}

/**
 * 带风控挑战（`rawError.challenge.url`）的失败交给谁处理。
 * @param failure 首次失败
 * @param probe 用同一方法、同一参数重放一次：已放行为 true，仍被风控拦为 false，其它失败直接抛
 * @returns 已放行时为 true，调用方据此再重放一次取正常结果
 */
export type RiskChallengeHandler = (failure: AmagiError, probe: () => Promise<boolean>) => Promise<boolean>

const riskChallengeStorage = new AsyncLocalStorage<RiskChallengeHandler | undefined>()

/**
 * 在 `fn` 的异步链里装上风控挑战处理器；传 undefined 表示这条链撞风控直接抛，不等验证。
 *
 * 钩子放这里而不放 amagi-client：ErrorHandler 只引 soft-error，改引 amagi-client 会把 fetcher、`amagi:eventBridge` 与真实 Config 拖进它的静态图。
 * @param handler 处理器；undefined 会盖住外层装的那个
 * @param fn 在这个上下文里执行的函数
 * @returns `fn` 的返回值
 */
export const runWithRiskChallengeHandler = <T> (handler: RiskChallengeHandler | undefined, fn: () => T): T =>
  riskChallengeStorage.run(handler, fn)

/**
 * 读当前异步链上的风控挑战处理器。
 * @returns 处理器；不在 {@link runWithRiskChallengeHandler} 里时为 undefined
 */
export const currentRiskChallengeHandler = (): RiskChallengeHandler | undefined => riskChallengeStorage.getStore()

/**
 * 「业务上的正常拒绝」白名单，按平台分。只收有一手依据（amagi 源码、上游 karin-plugin-kkk、官方文档）的码：错放行会把真故障吞成静默无反应。
 * 只有 B站 有码：v7 的 `error.platform.code` 四个平台都透传了，但另外三家的码表还没有一手依据能划出「哪些属于正常业务拒绝」，宁可空着也不猜。
 */
export const SOFT_ERROR_CODES = {
  /**
   * 12061 UP 主已关闭评论区（依据：上游 amagiClient.ts:126/129、bilibili.ts:228）；12002 评论区已关闭（bilibili-API-collect docs/comment/list.md，wbi/main 正是 amagi 取评论的接口）。
   * 故意不收：12009 是调用方参数错；-404 在 amagi 错误码表里是笼统的「啥都木有」，放行它会把「稿件不存在」一并吞掉；12022/12035/12051/12052/12053/12078/12015 只见于写操作接口。
   */
  bilibili: [12061, 12002],

  /** 空：抖音的 `status_code` 没有公开码表，分不出哪些是正常拒绝 */
  douyin: [],

  /** 空：快手 H5 接口本身无数字业务码，`kuaishouAPIErrorCode` 只有两个故障串 */
  kuaishou: [],

  /** 空：`xiaohongshuAPIErrorCode` 枚举全是故障，没有「正常拒绝」这一类 */
  xiaohongshu: []
} as const satisfies Record<AmagiPlatform, readonly number[]>

/** 软化后返回给调用方的失败结果，形状对齐 amagi 的 `ErrorResult` */
export interface SoftFailureResult {
  success: false
  code: number
  message: string
  data: unknown
  error: unknown
  /** amagi 自身的失败 `Result` 没有这个字段，调用点靠它区分「白名单放行」与「原样失败」 */
  soft: true
}

/**
 * 从失败的返回值或抛出对象里取数字业务码：顶层 `code` > `error.platform.code` > `error.code` > `rawError.code`。
 *
 * 前两级是活的：{@link AmagiError} 与 {@link SoftFailureResult} 都把码放顶层，而没经过
 * 封装层的 v7 裸信封只有 `error.platform.code`。后两级只服务 v6 形状与鸭子类型入参 ——
 * v7 的 `error.code` / `rawError.code` 是 `'RISK_CONTROL'` 这类字符串枚举，`Number()` 得 NaN 后被下面挡掉。
 * 与 `bilibili/riskControl.ts` 的 `getFailureCode` 有意平行：那边认风控枚举的字符串码，两者失败面不同，不合并。
 * @param value 失败的信封、抛出的错误对象，或任意值
 * @returns 归一成数字的业务码；取不到时 undefined
 */
export const readAmagiFailureCode = (value: unknown): number | undefined => {
  if (!isRecord(value)) return undefined

  const inner = isRecord(value.error) ? value.error : undefined
  const platform = isRecord(inner?.platform) ? inner.platform : undefined
  const raw = isRecord(value.rawError) ? value.rawError.code : undefined
  const code = value.code ?? platform?.code ?? inner?.code ?? raw

  // 枚举里的码是字符串字面量（例如 CSRF_ERROR = '-111'），响应里的是数字，两种都归一
  const numeric = typeof code === 'string' ? Number(code) : code
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return undefined
  return numeric
}

/**
 * 判断 {@link softFetch} 软化后的返回值是不是白名单内的业务拒绝
 * @param value {@link softFetch} 软化后的返回值，或任意值
 * @param allowedCodes 该平台的白名单，取自 {@link SOFT_ERROR_CODES}
 * @returns 是白名单内的业务拒绝时为 true
 */
export const isSoftFailure = (value: unknown, allowedCodes: readonly number[]): boolean => {
  if (!isRecord(value) || value.success !== false) return false
  const code = readAmagiFailureCode(value)
  return code !== undefined && allowedCodes.includes(code)
}

const toSoftFailureResult = (code: number, error: unknown): SoftFailureResult => {
  const record = isRecord(error) ? error : undefined
  // AmagiError 走 reason 而不是 message：后者带着端点与 requestId，而这里对齐的是 amagi 信封的 `message`（等价于 `error.message`）
  const message = error instanceof AmagiError
    ? error.reason
    : error instanceof Error
      ? error.message
      : typeof record?.message === 'string' ? record.message : '业务拒绝'

  return {
    success: false,
    code,
    message,
    data: record?.data,
    error: record?.error ?? record?.rawError ?? record?.amagiError ?? error,
    soft: true
  }
}

/**
 * 在 amagi wrapper 边界放行白名单内的业务拒绝（转成 {@link SoftFailureResult}），其余原样抛：
 * 不改 `RequestTimeoutError`/`AbortError` 的身份（RequestGuard 重试判定依赖它），也不把硬失败转成 {@link AmagiError}（riskControl / Base.ts 按鸭子类型读 `code`/`rawError`/`amagiError`）。
 * @param fn 真正发请求的 thunk，通常是 `() => this.amagi.<平台>.fetchXxx(...)`
 * @param allowedCodes 该平台的白名单，取自 {@link SOFT_ERROR_CODES}
 */
export const softFetch = async <T> (
  fn: () => Promise<T>,
  allowedCodes: readonly number[]
): Promise<T | SoftFailureResult> => {
  try {
    return await fn()
  } catch (error: unknown) {
    const code = readAmagiFailureCode(error)
    if (code === undefined || !allowedCodes.includes(code)) throw error
    return toSoftFailureResult(code, error)
  }
}
