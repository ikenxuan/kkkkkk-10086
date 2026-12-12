import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { AxiosRequestConfig, AxiosResponse } from 'axios'
import type { FileInfo } from '@/types/platform'
import { clampConcurrency, tryAcquireDownloadSlots } from './DownloadBudget'
import {
  createSlowDownloadError,
  createSlowSpeedGuard,
  SAMPLE_INTERVAL_MS,
  watchBackpressure
} from './DownloadWatchdog'
import { getErrorCode } from '@/module/utils/primitives/error-message'
import { readErrorStatus } from './request-guard'
import { kkkLogger } from '@/module/utils/primitives/logger'

const MB = 1024 * 1024
export const MULTIPART_MIN_SIZE = 8 * MB

export interface ByteRange {
  start: number
  end: number
}

export interface ContentRange extends ByteRange {
  total: number
}

export interface ResourceValidator {
  name: 'etag' | 'last-modified'
  value: string
}

interface StreamResponse extends Pick<AxiosResponse<Readable>, 'status' | 'headers' | 'data'> {}

type StreamRequest = (config: AxiosRequestConfig) => Promise<StreamResponse>

interface ProbeOptions {
  request: StreamRequest
  headers?: AxiosRequestConfig['headers']
  signal?: AbortSignal
}

interface MultipartDownloadOptions {
  filepath: string
  request: StreamRequest
  headers: AxiosRequestConfig['headers']
  total: number
  validator: ResourceValidator | null
  /** 该平台桶的额度上限；分片只能在这个上限内、且要扣掉文件级已占的那一格 */
  concurrency: number
  /** 显式桶名，缺省时由 AsyncLocalStorage 的解析上下文决定 */
  bucket?: string
  maxRetries: number
  maxSpeed?: number
  /**
   * 低速中断的地板速，字节/秒。0 表示不判。
   *
   * 判的是**所有分片合起来**的速率，不是单个分片的：分片之间快慢不均是正常的
   * （对端给每条连接的带宽本来就不一样），用户感知到的只有总速率。
   */
  slowFloorBytesPerSecond?: number
  /** 持续低速多久才判定 */
  slowSustainMs?: number
  /** 写盘背压占比不低于它的格子不计入低速，不传用守卫默认值 */
  slowBackpressureSkipRatio?: number
  /** 合计进度停住这么久就掐掉全部分片，不传不装断流看守 */
  stallTimeoutMs?: number
  onProgress: (downloaded: number, total: number, isLive: boolean) => void
  /** 调用方的取消信号：联动内部 controller 掐掉所有分片，取消后分片不再重试，直接抛它的 reason */
  signal?: AbortSignal
}

export const parseContentRange = (value: unknown): ContentRange | null => {
  const match = String(value || '').match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i)
  if (!match?.[1] || !match[2] || !match[3]) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (![start, end, total].every(Number.isSafeInteger) || start > end || end >= total) return null
  return { start, end, total }
}

/**
 * 切分片区间。`concurrency` 是**已经和桶额度对齐过**的实际分片数，这里不再夹一次：
 * 抢不到额度时它就是 1，而旧的 clamp 会把 1 抬回 2，等于让「退化成单线程」失效。
 */
export const createRanges = (total: number, concurrency: number): ByteRange[] => {
  const requested = Math.trunc(Number(concurrency))
  const count = Math.max(1, Math.min(Number.isFinite(requested) ? requested : 1, total))
  const size = Math.ceil(total / count)
  return Array.from({ length: count }, (_, index) => {
    const start = index * size
    return { start, end: Math.min(total - 1, start + size - 1) }
  }).filter(range => range.start <= range.end)
}

const getValidator = (headers: AxiosResponse['headers']): ResourceValidator | null => {
  const etag = String(headers.etag || '')
  if (etag && !etag.startsWith('W/')) return { name: 'etag', value: etag }
  const modified = String(headers['last-modified'] || '')
  return modified ? { name: 'last-modified', value: modified } : null
}

const isRetryable = (error: unknown): boolean => {
  const status = readErrorStatus(error)
  return !status || status === 429 || status === 503 || status >= 500
}

class RateLimitStream extends Transform {
  private readonly bytesPerSecond: number
  private readonly startedAt = Date.now()
  private bytes = 0

  constructor (bytesPerSecond: number) {
    super()
    this.bytesPerSecond = bytesPerSecond
  }

  override _transform (
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null, data?: Buffer) => void
  ): void {
    this.bytes += chunk.length
    const expected = this.bytes / this.bytesPerSecond * 1000
    const wait = Math.max(0, expected - (Date.now() - this.startedAt))
    if (wait > 0) {
      setTimeout(() => callback(null, chunk), wait)
      return
    }
    callback(null, chunk)
  }
}

const publishFile = async (stagingPath: string, filepath: string): Promise<void> => {
  const backupPath = `${stagingPath}.previous`
  const exists = await fs.promises.access(filepath).then(() => true, () => false)
  if (exists) await fs.promises.rename(filepath, backupPath)
  try {
    await fs.promises.rename(stagingPath, filepath)
    if (exists) await fs.promises.rm(backupPath, { force: true })
  } catch (error: unknown) {
    if (exists) await fs.promises.rename(backupPath, filepath).catch(() => {})
    throw error
  }
}

export const probeRangeSupport = async (options: ProbeOptions): Promise<{
  total: number
  validator: ResourceValidator | null
}> => {
  const response = await options.request({
    headers: { ...options.headers, 'Accept-Encoding': 'identity', Range: 'bytes=0-0' },
    responseType: 'stream',
    signal: options.signal
  })
  const range = parseContentRange(response.headers['content-range'])
  response.data.destroy?.()
  if (response.status !== 206 || !range || range.start !== 0 || range.end !== 0) {
    throw createMultipartError('服务器不支持分片下载', 'MULTIPART_UNSUPPORTED')
  }
  return { total: range.total, validator: getValidator(response.headers) }
}

export const downloadMultipart = async (options: MultipartDownloadOptions): Promise<FileInfo> => {
  options.signal?.throwIfAborted()
  const budget = clampConcurrency(options.concurrency)
  // 文件级下载已占了这个桶一格额度，分片最多再要 budget - 1 格；用非阻塞的 tryAcquire 是因为分片排队等额度会互相等死（额度全被这些等着开分片的文件本身占着），一格都抢不到就只开一条 range 退化成单线程，那是正确的降级
  const shardSlots = tryAcquireDownloadSlots(budget - 1, { bucket: options.bucket })
  const concurrency = 1 + shardSlots.length
  const ranges = createRanges(options.total, concurrency)
  const stagingPath = path.join(
    path.dirname(options.filepath),
    `.${path.basename(options.filepath)}.${process.pid}-${randomUUID()}.part`
  )
  const controller = new AbortController()
  const progress = new Array<number>(ranges.length).fill(0)
  const writers = new Array<fs.WriteStream | undefined>(ranges.length)
  let lastPct = -1
  let lastProgressAt = Date.now()

  const downloadedSoFar = (): number => progress.reduce((sum, value) => sum + value, 0)

  // 整数百分点变化才往上报：这个回调每个分片每个 TCP 数据块都要走一次；比的是合计进度，所以分片重试把自己那格清零时百分点会回退，那一格照样重新报
  const updateProgress = (index: number, bytes: number): void => {
    lastProgressAt = Date.now()
    progress[index] = bytes
    const downloaded = downloadedSoFar()
    const pct = Math.floor(downloaded / Math.max(1, options.total) * 100)
    if (pct === lastPct) return
    lastPct = pct
    options.onProgress(downloaded, options.total, false)
  }

  // 这条路也得有低速看守：多线程命中时是直接 return 的，只在单线程那边判等于开了多线程就把「限速自动重下」整个关掉，而分片下载恰恰更容易撞上限速（同一个节点开几条连接本来就更招限）；判的是所有分片的合计速率，分片之间快慢不均是正常的，用户感知到的只有总速率
  const slowFloor = Math.round(options.slowFloorBytesPerSecond ?? 0)
  const slowGuard = slowFloor > 0
    ? createSlowSpeedGuard({ floorBytesPerSecond: slowFloor, sustainMs: options.slowSustainMs, backpressureSkipRatio: options.slowBackpressureSkipRatio })
    : undefined
  let slowAbort: Error | undefined
  let slowCheckInterval: NodeJS.Timeout | undefined
  let backpressure: ReturnType<typeof watchBackpressure> | undefined
  if (slowGuard) {
    slowGuard.reset(Date.now())
    // 任一分片排不空写缓冲就说明共用的盘此刻是瓶颈：下完的 writer 恒为 false、退避中的没有 writer，用 every 永远不成立
    const meter = watchBackpressure(() => writers.some(writer => writer?.writableNeedDrain))
    backpressure = meter
    slowCheckInterval = setInterval(() => {
      // 分片重试会把自己那格清零（`progress[index] = 0`）让合计值往回跳，看守拿 `Math.max(0, delta)` 收下界，那一跳只会得到一次 0 速率采样，而判定要连续低速满 sustainMs 才动手
      const verdict = slowGuard.sample({
        downloadedBytes: downloadedSoFar(),
        totalBytes: options.total,
        now: Date.now(),
        backpressureMs: meter.take()
      })
      if (!verdict.triggered) return
      slowAbort = createSlowDownloadError(verdict.bytesPerSecond, slowFloor)
      kkkLogger.warn(`[下载] ${slowAbort.message}，掐掉分片下载重来并换一个地址`)
      controller.abort()
      if (slowCheckInterval) clearInterval(slowCheckInterval)
    }, SAMPLE_INTERVAL_MS)
  }

  let stallCheckInterval: NodeJS.Timeout | undefined
  const stallTimeoutMs = options.stallTimeoutMs
  // 分片请求不设超时，收尾豁免又会挡住低速看守，最后一片断流时只有这道看守能掐
  if (stallTimeoutMs) {
    stallCheckInterval = setInterval(() => {
      if (Date.now() - lastProgressAt <= stallTimeoutMs) return
      controller.abort()
      if (stallCheckInterval) clearInterval(stallCheckInterval)
    }, 5000)
  }

  const stopWatching = (): void => {
    if (slowCheckInterval) clearInterval(slowCheckInterval)
    if (stallCheckInterval) clearInterval(stallCheckInterval)
    backpressure?.stop()
  }
  controller.signal.addEventListener('abort', stopWatching, { once: true })
  const parts: Promise<void>[] = []
  let terminalFailure: { error: unknown } | undefined
  const downloadPart = async (range: ByteRange, index: number): Promise<void> => {
    for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
      progress[index] = 0
      let response: StreamResponse | undefined
      let responseClosed: Promise<void> | undefined
      let writer: fs.WriteStream | undefined
      let writerClosed: Promise<void> | undefined
      try {
        options.signal?.throwIfAborted()
        controller.signal.throwIfAborted()
        response = await options.request({
          headers: {
            ...options.headers,
            'Accept-Encoding': 'identity',
            Range: `bytes=${range.start}-${range.end}`
          },
          responseType: 'stream',
          signal: controller.signal
        })
        const source = response.data
        const onResponseError = (): void => {}
        source.on('error', onResponseError)
        source.once('close', () => source.off('error', onResponseError))
        responseClosed = source.closed
          ? Promise.resolve()
          : new Promise<void>(resolve => source.once('close', resolve))
        options.signal?.throwIfAborted()
        controller.signal.throwIfAborted()
        const actual = parseContentRange(response.headers['content-range'])
        if (
          response.status !== 206 || !actual || actual.start !== range.start ||
          actual.end !== range.end || actual.total !== options.total
        ) {
          throw createMultipartError('分片 Content-Range 校验失败', 'MULTIPART_INVALID_RANGE')
        }
        if (options.validator && String(response.headers[options.validator.name] || '') !== options.validator.value) {
          throw createMultipartError('下载资源在分片期间发生变化', 'MULTIPART_RESOURCE_CHANGED')
        }

        writer = fs.createWriteStream(stagingPath, {
          flags: 'r+',
          start: range.start,
          autoClose: true,
          // 看守按写盘背压的时长占比判盘慢，缓冲形状要与单流一致（两侧各 1MB），16KB 时慢盘占比落在阈值附近
          highWaterMark: MB
        })
        writerClosed = new Promise<void>(resolve => writer?.once('close', resolve))
        writers[index] = writer
        let received = 0
        const counter = new Transform({
          // 看守按写盘背压的时长占比判盘慢，缓冲形状要与单流一致（两侧各 1MB），16KB 时慢盘占比落在阈值附近
          highWaterMark: MB,
          transform (chunk: Buffer, _encoding, callback): void {
            received += chunk.length
            updateProgress(index, received)
            callback(null, chunk)
          }
        })
        if (options.maxSpeed && options.maxSpeed > 0) {
          await pipeline(response.data, new RateLimitStream(options.maxSpeed / concurrency), counter, writer)
        } else {
          await pipeline(response.data, counter, writer)
        }
        if (received !== range.end - range.start + 1) {
          throw createMultipartError(`分片长度校验失败: ${received}`, 'MULTIPART_INVALID_LENGTH')
        }
        return
      } catch (error: unknown) {
        // 取消后 axios 抛的 ERR_CANCELED 没有状态码，isRetryable 会判它可重试，于是退避后拿同一个已取消的 controller 一直试到 maxRetries
        if (options.signal?.aborted) throw options.signal.reason
        if (controller.signal.aborted) throw error
        const structural = (getErrorCode(error) ?? '').startsWith('MULTIPART_')
        if (structural || !isRetryable(error) || attempt >= options.maxRetries) {
          terminalFailure = { error }
          controller.abort()
          throw error
        }
      } finally {
        response?.data.destroy()
        writer?.destroy()
        await Promise.all([responseClosed, writerClosed])
        writers[index] = undefined
      }
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(3000, 500 * 2 ** attempt)))
    }
  }

  const onCallerAbort = (): void => controller.abort()
  options.signal?.addEventListener('abort', onCallerAbort, { once: true })
  try {
    await fs.promises.mkdir(path.dirname(options.filepath), { recursive: true })
    const staging = await fs.promises.open(stagingPath, 'w')
    try {
      await staging.truncate(options.total)
    } catch (error: unknown) {
      await staging.close().catch(() => {})
      throw error
    }
    await staging.close()
    // listener 这时已经挂上，但建临时文件那几步不看 controller，期间取消了也照样走完，所以发分片请求前仍要显式判一次
    options.signal?.throwIfAborted()
    parts.push(...ranges.map(downloadPart))
    await Promise.all(parts)
    options.signal?.throwIfAborted()
    controller.signal.throwIfAborted()
    const stats = await fs.promises.stat(stagingPath)
    if (stats.size !== options.total) throw new Error('多线程下载临时文件大小不匹配')
    await publishFile(stagingPath, options.filepath)
    options.onProgress(options.total, options.total, false)
    return { filepath: options.filepath, totalBytes: options.total }
  } catch (error: unknown) {
    const failure = terminalFailure ? terminalFailure.error : slowAbort ?? error
    controller.abort()
    await Promise.allSettled(parts)
    await fs.promises.rm(stagingPath, { force: true }).catch(() => {})
    // 我们自己掐的要抛自己那份错误：`abort()` 之后每个分片抛的都是 axios 的 ERR_CANCELED，直接往上扔上层就分不出是低速掐的还是别的取消，于是 Networks 那边既不记地址簿也不换地址
    throw failure
  } finally {
    options.signal?.removeEventListener('abort', onCallerAbort)
    controller.signal.removeEventListener('abort', stopWatching)
    stopWatching()
    for (const slot of shardSlots) slot.release()
  }
}

function createMultipartError (message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
