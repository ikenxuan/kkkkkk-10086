import { isRecord } from '@/module/utils/primitives/record'
/** 初次尝试之外的重试次数，2 即总共尝试 3 次。 */
export const DEFAULT_REQUEST_MAX_RETRIES = 2

/** 按单次尝试计，不是整个请求的总时长。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

const DEFAULT_BACKOFF_BASE_MS = 250
const DEFAULT_BACKOFF_MAX_MS = 5_000

const RETRYABLE_NETWORK_CODES = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETRESET',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ESOCKETTIMEDOUT',
  'ETIMEDOUT',
  'ERR_NETWORK',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET'
])

export type GuardedRequestTask<T> = (signal: AbortSignal) => T | PromiseLike<T>

/** `retryNumber` 从 1 开始：第一次重试传 1。 */
export type RequestBackoff = (retryNumber: number, error: unknown) => number

/** 可注入的 sleep；guard 会让它和取消信号赛跑，所以一个不响应取消的实现也卡不住调用方。 */
export type RequestSleep = (delayMs: number, signal: AbortSignal) => void | PromiseLike<void>

export interface RequestGuardOptions {
  /** 每次尝试的硬超时。 */
  timeoutMs?: number
  /** 初次尝试之外的重试次数。 */
  maxRetries?: number
  /** 调用方自己持有的取消信号，可选 */
  signal?: AbortSignal
  /** 算出重试前要等多久 */
  backoff?: RequestBackoff
  /** 执行等待，主要是给测试和调度器注入用 */
  sleep?: RequestSleep
}

/** 单次尝试超时，不是整个请求超时。 */
export class RequestTimeoutError extends Error {
  readonly code = 'ERR_REQUEST_TIMEOUT'
  readonly timeoutMs: number

  constructor (timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`)
    this.name = 'RequestTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

/**
 * 从各种错误形状里取 HTTP 状态码。axios 风格（`error.response.status`）与裸 `status` 都认。
 *
 * 裸 `status` 优先：外部下载器（`Networks`、分片下载）抛的错只带这一个字段，
 * 只认 `response.status` 的实现会把它们一律当成「没有状态码」。
 *
 * @param error 捕获到的错误
 * @returns 取到的状态码；认不出形状时为 undefined
 */
export const readErrorStatus = (error: unknown): number | undefined => {
  if (!isRecord(error)) return undefined
  if (typeof error.status === 'number') return error.status
  if (isRecord(error.response) && typeof error.response.status === 'number') return error.response.status
  return undefined
}

/** HTTP 4xx 优先级高于网络类错误码，格式错误／鉴权失败／业务拒绝这些不会被重试放大。 */
export const isRetryableRequestError = (error: unknown): boolean => {
  if (error instanceof RequestTimeoutError) return true

  const status = readErrorStatus(error)
  if (status === 408 || status === 429 || (status !== undefined && status >= 500 && status < 600)) return true
  if (status !== undefined && status >= 400 && status < 500) return false

  if (!isRecord(error)) return false

  const code = typeof error.code === 'string' ? error.code.toUpperCase() : ''
  if (RETRYABLE_NETWORK_CODES.has(code)) return true

  const name = typeof error.name === 'string' ? error.name : ''
  if (name === 'TimeoutError' || name === 'NetworkError') return true

  const cause = error.cause
  return cause !== undefined && cause !== error && isRetryableRequestError(cause)
}

/** 单次尝试硬超时 + 保守重试；controller／timer 状态全在函数局部，并发的 guard 互不干扰。 */
export async function runWithRequestGuard<T> (
  task: GuardedRequestTask<T>,
  options: RequestGuardOptions = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const maxRetries = options.maxRetries ?? DEFAULT_REQUEST_MAX_RETRIES
  validateOptions(timeoutMs, maxRetries)

  const backoff = options.backoff ?? defaultBackoff
  const sleep = options.sleep ?? defaultSleep
  throwIfExternallyAborted(options.signal)

  for (let attempt = 0; ; attempt++) {
    try {
      return await runAttempt(task, timeoutMs, options.signal)
    } catch (error: unknown) {
      // 调用方的取消优先级高于超时／网络错误。
      throwIfExternallyAborted(options.signal)

      if (attempt >= maxRetries || !isRetryableRequestError(error)) throw error

      const retryNumber = attempt + 1
      const delayMs = backoff(retryNumber, error)
      if (!Number.isFinite(delayMs) || delayMs < 0) {
        throw new RangeError('RequestGuard backoff must return a finite, non-negative delay')
      }
      await sleepWithCancellation(delayMs, sleep, options.signal)
    }
  }
}

const runAttempt = async <T> (
  task: GuardedRequestTask<T>,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined
): Promise<T> => {
  throwIfExternallyAborted(externalSignal)

  const controller = new AbortController()
  let terminalCause: 'timeout' | 'external' | undefined
  let timeoutError: RequestTimeoutError | undefined
  let externalReason: unknown
  let removeExternalListener = (): void => {}

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    const timeoutId = setTimeout(() => {
      if (terminalCause !== undefined) return
      terminalCause = 'timeout'
      timeoutError = new RequestTimeoutError(timeoutMs)
      controller.abort(timeoutError)
      reject(timeoutError)
    }, timeoutMs)

    removeExternalListener = (): void => {
      clearTimeout(timeoutId)
    }
  })

  let externalAbortPromise: Promise<never> | undefined
  if (externalSignal) {
    externalAbortPromise = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => {
        if (terminalCause !== undefined) return
        terminalCause = 'external'
        externalReason = getAbortReason(externalSignal)
        controller.abort(externalReason)
        reject(externalReason)
      }

      const clearTimeoutOnly = removeExternalListener
      removeExternalListener = (): void => {
        clearTimeoutOnly()
        externalSignal.removeEventListener('abort', onAbort)
      }

      if (externalSignal.aborted) onAbort()
      else externalSignal.addEventListener('abort', onAbort, { once: true })
    })
  }

  let taskPromise: Promise<T>
  try {
    taskPromise = Promise.resolve(task(controller.signal))
  } catch (error: unknown) {
    taskPromise = Promise.reject(error)
  }

  const normalizedTaskPromise = taskPromise.catch((error: unknown) => {
    if (terminalCause === 'timeout') throw timeoutError
    if (terminalCause === 'external') throw externalReason
    throw error
  })

  try {
    return await Promise.race([
      normalizedTaskPromise,
      timeoutPromise,
      ...(externalAbortPromise ? [externalAbortPromise] : [])
    ])
  } finally {
    removeExternalListener()
  }
}

const sleepWithCancellation = async (
  delayMs: number,
  sleep: RequestSleep,
  externalSignal: AbortSignal | undefined
): Promise<void> => {
  throwIfExternallyAborted(externalSignal)

  const controller = new AbortController()
  let externallyAborted = false
  let externalReason: unknown
  let removeExternalListener = (): void => {}
  let externalAbortPromise: Promise<never> | undefined

  if (externalSignal) {
    externalAbortPromise = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => {
        if (externallyAborted) return
        externallyAborted = true
        externalReason = getAbortReason(externalSignal)
        controller.abort(externalReason)
        reject(externalReason)
      }

      removeExternalListener = (): void => {
        externalSignal.removeEventListener('abort', onAbort)
      }

      if (externalSignal.aborted) onAbort()
      else externalSignal.addEventListener('abort', onAbort, { once: true })
    })
  }

  let sleepPromise: Promise<void>
  try {
    sleepPromise = Promise.resolve(sleep(delayMs, controller.signal))
  } catch (error: unknown) {
    sleepPromise = Promise.reject(error)
  }

  const normalizedSleepPromise = sleepPromise.catch((error: unknown) => {
    if (externallyAborted) throw externalReason
    throw error
  })

  try {
    await Promise.race([
      normalizedSleepPromise,
      ...(externalAbortPromise ? [externalAbortPromise] : [])
    ])
  } finally {
    removeExternalListener()
  }
}

const defaultBackoff: RequestBackoff = (retryNumber) =>
  Math.min(DEFAULT_BACKOFF_MAX_MS, DEFAULT_BACKOFF_BASE_MS * 2 ** (retryNumber - 1))

const defaultSleep: RequestSleep = async (delayMs, signal) => {
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(getAbortReason(signal))
      return
    }

    const onAbort = (): void => {
      clearTimeout(timeoutId)
      reject(getAbortReason(signal))
    }
    const timeoutId = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const validateOptions = (timeoutMs: number, maxRetries: number): void => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('RequestGuard timeoutMs must be a finite number greater than zero')
  }
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError('RequestGuard maxRetries must be a non-negative safe integer')
  }
}

const throwIfExternallyAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw getAbortReason(signal)
}

const getAbortReason = (signal: AbortSignal): unknown => {
  if (signal.reason !== undefined) return signal.reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}
