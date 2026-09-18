import { isRecord } from '@/module/utils/record'
import type { AmagiPlatform } from './userAgent'

/**
 * 软错误路径专用：把「本该抛、但业务上属于正常拒绝」的 amagi 失败归一成可判定形状，方便调用点降级。
 * 硬失败不走这里，仍原样抛，见 {@link softFetch}。
 */
export class AmagiError extends Error {
  /** 平台业务码，例如 B站 的 12061 */
  readonly code: number
  /** 失败响应里的业务数据（通常是 amagi 归一化后的 rawData） */
  readonly data: unknown
  /** amagi 的结构化错误对象，透传给错误卡片 / riskControl 复核 */
  readonly rawError: unknown

  constructor (code: number, message: string, data?: unknown, rawError?: unknown) {
    super(message)
    this.name = 'AmagiError'
    this.code = code
    this.data = data
    this.rawError = rawError
  }
}

/**
 * 「业务上的正常拒绝」白名单，按平台分。只收有一手依据（amagi 源码、上游 karin-plugin-kkk、官方文档）的码：错放行会把真故障吞成静默无反应。
 * 只有 B站 有码：amagi 6.5.0 仅在 B站 路径把业务码透传到 `Result.code`（dist/default/index.cjs:1465），其余三平台失败恒为 500，无法按码区分。
 */
export const SOFT_ERROR_CODES = {
  /**
   * 12061 UP 主已关闭评论区（依据：上游 amagiClient.ts:126/129、bilibili.ts:228）；12002 评论区已关闭（bilibili-API-collect docs/comment/list.md，wbi/main 正是 amagi 取评论的接口）。
   * 故意不收：12009 是调用方参数错；-404 已在 amagi 错误码表且会吞掉「视频已删除」；12022/12035/12051/12052/12053/12078/12015 只见于写操作接口。
   */
  bilibili: [12061, 12002],

  /** 空：amagi 6.5.0 不透传抖音 `status_code`（dist/default/index.cjs:4169，失败恒为 500），等透传后再加 */
  douyin: [],

  /** 空：amagi 6.5.0 不透传快手码（dist/default/index.cjs:6860，恒 500），且快手 GraphQL 本身无数字业务码，`kuaishouAPIErrorCode` 只有两个故障串 */
  kuaishou: [],

  /** 空：amagi 6.5.0 不透传小红书码（dist/default/index.cjs:7246，恒 500），且 `xiaohongshuAPIErrorCode` 枚举五个全是故障 */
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
 * 从失败的返回值或抛出对象里取业务码：顶层 `code` > `error.code` > `rawError.code`（按 amagi `createErrorResponse` 核对）。
 * 与 `bilibili/riskControl.ts` 的 `getFailureCode` 有意平行：那边认风控枚举的字符串码，两者失败面不同，不合并。
 * @param value 失败的 `Result`、抛出的错误对象，或任意值
 * @returns 归一成数字的业务码；取不到时 undefined
 */
export const readAmagiFailureCode = (value: unknown): number | undefined => {
  if (!isRecord(value)) return undefined

  const nested = isRecord(value.error) ? value.error.code : undefined
  const raw = isRecord(value.rawError) ? value.rawError.code : undefined
  const code = value.code ?? nested ?? raw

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
  const message = error instanceof Error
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
