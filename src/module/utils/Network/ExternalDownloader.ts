// 用系统 curl/wget 替代内建 axios 下载：curl --speed-limit 是原生低速中断、wget 无等价物由本模块轮询 fs.stat 盯体积；默认不开（工具不一定存在，auto 探不到静默回落）；进度同样靠轮询而非解析 stderr；一律 execFile + 参数数组防注入。
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { AxiosProxyConfig, AxiosRequestConfig } from 'axios'
import type { FileInfo } from '@/types/platform'
import { createSlowDownloadError, createSlowSpeedGuard } from './DownloadWatchdog'
import { isRecord } from '@/module/utils/primitives/record'
import { kkkLogger } from '@/module/utils/primitives/logger'

const execFileAsync = promisify(execFile)

/** 可选的下载工具。`builtin` 是内建的 axios 流式下载。 */
export type DownloadToolName = 'builtin' | 'curl' | 'wget' | 'auto'

/** `auto` 解析之后的结果。 */
export type ExternalToolName = 'curl' | 'wget'

/** 探测缓存。同一个进程里不重复 spawn 去问「你在不在」。 */
const availability = new Map<ExternalToolName, boolean>()

/** 比进度回调的 2 秒节流窗口密一档，免得回调总在等采样。 */
const PROGRESS_POLL_MS = 1000

/** curl 用 28 同时表示「操作超时」和「低速中断」，分不开；对调用方都是该换地址重试。 */
const CURL_EXIT_TIMEOUT = 28

/** 配合 `--fail` 时，4xx/5xx 走这个。 */
const CURL_EXIT_HTTP_ERROR = 22

/** wget 的服务器返回错误退出码（含 4xx/5xx）。 */
const WGET_EXIT_SERVER_ERROR = 8

/** wget 的网络失败退出码。 */
const WGET_EXIT_NETWORK_FAILURE = 4

export interface ExternalDownloadOptions {
  /** 下载地址 */
  url: string
  /** 落盘路径 */
  filepath: string
  /** 要带上的请求头 */
  headers?: AxiosRequestConfig['headers']
  /** `false` 表示不走代理 */
  proxy?: AxiosProxyConfig | false
  /** 只管建连阶段 */
  connectTimeoutMs?: number
  /** 低速中断：连续 `slowSustainMs` 毫秒低于这个字节/秒就中断，0 不启用。curl 交给 `--speed-limit`，wget 由本模块轮询体积盯。 */
  slowFloorBytesPerSecond?: number
  /** 低速判定的持续窗口，毫秒 */
  slowSustainMs?: number
  /** 限速，字节/秒。0 表示不限 */
  maxSpeedBytesPerSecond?: number
  /** 文件总字节数（调用方 Range 探测的产物），未知给 -1 或不填；供进度回调报总量、wget 低速看守做「快下完就别掐」豁免。 */
  totalBytes?: number
  /** 目标文件已存在时接着下 */
  resume?: boolean
  /** 签名和内建下载一致 */
  onProgress?: (downloadedBytes: number, totalBytes: number, isLiveStream: boolean) => void
  /** 外部取消信号 */
  signal?: AbortSignal
}

/** 外部工具失败时抛出的错误，带上足够的信息让上层决定要不要换地址。 */
export interface ExternalDownloadError extends Error {
  code: string
  /** 工具的退出码 */
  exitCode: number | null
  /** 从工具输出里解析出的 HTTP 状态码，解析不到时 undefined */
  status?: number
  /** 是不是低速/超时中断 */
  slow: boolean
  /** stderr 的尾部，用于日志 */
  stderr: string
}

/**
 * 结果缓存在进程内。用 `--version` 而不是 which/where：后者在各平台行为和退出码都不一样。
 * @param tool 工具名
 */
export const isToolAvailable = async (tool: ExternalToolName): Promise<boolean> => {
  const cached = availability.get(tool)
  if (cached !== undefined) return cached
  const found = await execFileAsync(tool, ['--version'], { timeout: 5000, windowsHide: true })
    .then(() => true)
    .catch(() => false)
  availability.set(tool, found)
  return found
}

/**
 * `auto` 优先 curl（有 `--speed-limit`）；都不可用返回 `builtin` 静默回落，用户装没装 curl 不该决定解析成败。
 * @param configured 配置里的值
 */
export const resolveDownloadTool = async (
  configured: unknown
): Promise<ExternalToolName | 'builtin'> => {
  const wanted = typeof configured === 'string' ? configured.trim().toLowerCase() : 'builtin'
  if (wanted === 'curl' || wanted === 'wget') {
    if (await isToolAvailable(wanted)) return wanted
    kkkLogger.warn(`[下载] 配置指定用 ${wanted} 下载，但系统上找不到它，本次回落内建下载`)
    return 'builtin'
  }
  if (wanted === 'auto') {
    if (await isToolAvailable('curl')) return 'curl'
    if (await isToolAvailable('wget')) return 'wget'
    kkkLogger.debug('[下载] 自动挡没探测到 curl / wget，使用内建下载')
    return 'builtin'
  }
  return 'builtin'
}

/** 请求头拍平成 `Name: value` 数组。数组值按 HTTP 语义拆成多行同名头。 */
const flattenHeaders = (headers: AxiosRequestConfig['headers']): string[] => {
  if (!isRecord(headers)) return []
  const lines: string[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue
    // 空 Cookie 是本仓库「这次别带 ck」的表达（见 bilibili 的 streamHeaders），传给 curl 反而会发一个空头
    if (value === '') continue
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === undefined || item === null || item === '') continue
      lines.push(`${name}: ${String(item)}`)
    }
  }
  return lines
}

const formatProxy = (proxy: AxiosProxyConfig | false | undefined): string | null => {
  if (!proxy || !proxy.host) return null
  const protocol = proxy.protocol || 'http'
  const auth = proxy.auth?.username
    ? `${encodeURIComponent(proxy.auth.username)}:${encodeURIComponent(proxy.auth.password ?? '')}@`
    : ''
  return `${protocol}://${auth}${proxy.host}${proxy.port ? `:${proxy.port}` : ''}`
}

const buildCurlArgs = (options: ExternalDownloadOptions, resume: boolean): string[] => {
  const args = [
    '--location',
    // --fail 让 4xx/5xx 以退出码 22 结束，否则错误页会被写进目标文件（「下载成功但文件是一段 HTML」）
    '--fail',
    '--silent',
    '--show-error',
    '--max-redirs', '5',
    // 内建下载也发 identity，保持一致两条路下出来的字节数才可比
    '--header', 'Accept-Encoding: identity',
    '--output', options.filepath
  ]

  const connectTimeout = Math.max(1, Math.round((options.connectTimeoutMs ?? 30000) / 1000))
  args.push('--connect-timeout', String(connectTimeout))

  // 刻意不设 --max-time：那是整次传输上限，会拦腰砍断慢网络上的大文件；「慢到没意义」交给 --speed-limit 判速率
  const floor = Math.round(options.slowFloorBytesPerSecond ?? 0)
  if (floor > 0) {
    const sustain = Math.max(1, Math.round((options.slowSustainMs ?? 20000) / 1000))
    args.push('--speed-limit', String(floor), '--speed-time', String(sustain))
  }

  const maxSpeed = Math.round(options.maxSpeedBytesPerSecond ?? 0)
  if (maxSpeed > 0) args.push('--limit-rate', String(maxSpeed))

  if (resume) args.push('--continue-at', '-')

  for (const header of flattenHeaders(options.headers)) args.push('--header', header)

  const proxy = formatProxy(options.proxy)
  if (proxy) args.push('--proxy', proxy)

  args.push('--', options.url)
  return args
}

const buildWgetArgs = (options: ExternalDownloadOptions, resume: boolean): string[] => {
  const args = [
    '--quiet',
    '--max-redirect', '5',
    '--tries', '1',
    '--header', 'Accept-Encoding: identity',
    '--output-document', options.filepath
  ]

  const connectTimeout = Math.max(1, Math.round((options.connectTimeoutMs ?? 30000) / 1000))
  args.push('--connect-timeout', String(connectTimeout))
  // wget 只有「多久没读到东西」的超时，限速时数据一直在来，拿它当低速看守是错的；这里只兜断流，低速判定在 Node 侧
  args.push('--read-timeout', '60')

  const maxSpeed = Math.round(options.maxSpeedBytesPerSecond ?? 0)
  if (maxSpeed > 0) args.push(`--limit-rate=${maxSpeed}`)

  if (resume) args.push('--continue')

  for (const header of flattenHeaders(options.headers)) args.push('--header', header)

  const proxy = formatProxy(options.proxy)
  if (proxy) {
    args.push('--execute', 'use_proxy=yes')
    args.push('--execute', `http_proxy=${proxy}`)
    args.push('--execute', `https_proxy=${proxy}`)
  }

  args.push('--', options.url)
  return args
}

// curl `--fail` 的文案是 `curl: (22) The requested URL returned error: 403`，wget 是 `ERROR 403: Forbidden.`；捞不到由退出码决定性质
const parseStatus = (stderr: string): number | undefined => {
  const match = stderr.match(/(?:returned error:?|ERROR)\s+(\d{3})/i)
  const status = match?.[1] ? Number(match[1]) : Number.NaN
  return Number.isFinite(status) ? status : undefined
}

const createError = (
  tool: ExternalToolName,
  exitCode: number | null,
  stderr: string
): ExternalDownloadError => {
  const status = parseStatus(stderr)
  const slow = tool === 'curl'
    ? exitCode === CURL_EXIT_TIMEOUT
    : exitCode === WGET_EXIT_NETWORK_FAILURE
  const detail = stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300)
  const error = new Error(
    `${tool} 下载失败（退出码 ${exitCode ?? '未知'}${status ? `, HTTP ${status}` : ''}）${detail ? `: ${detail}` : ''}`
  )
  return Object.assign(error, {
    code: slow ? 'KKK_EXTERNAL_DOWNLOAD_SLOW' : 'KKK_EXTERNAL_DOWNLOAD_FAILED',
    exitCode,
    status,
    slow,
    stderr: detail
  })
}

/**
 * 该不该换 CDN 地址。口径与 `CdnRegistry.classifyCdnFailure` 对齐：能确证是节点问题才换，拿不到状态码时只有低速/网络失败算。
 * @param error 外部下载抛出的错误
 */
export const isRetryableExternalFailure = (error: unknown): boolean => {
  if (!isRecord(error)) return false
  if (error.slow === true) return true
  const status = typeof error.status === 'number' ? error.status : undefined
  if (status !== undefined) return status === 401 || status === 403 || status === 404 || status === 410
  const exitCode = typeof error.exitCode === 'number' ? error.exitCode : undefined
  return exitCode === CURL_EXIT_HTTP_ERROR || exitCode === WGET_EXIT_SERVER_ERROR
}

/**
 * 成功返回落盘路径与 `fs.stat` 量出的实际字节数，失败抛 {@link ExternalDownloadError}。
 * @param tool 用哪个工具
 * @param options 下载参数
 */
export const downloadWithTool = async (
  tool: ExternalToolName,
  options: ExternalDownloadOptions
): Promise<FileInfo> => {
  await fs.promises.mkdir(path.dirname(options.filepath), { recursive: true })

  const resume = Boolean(options.resume) && await fs.promises.access(options.filepath).then(() => true, () => false)
  const args = tool === 'curl' ? buildCurlArgs(options, resume) : buildWgetArgs(options, resume)

  kkkLogger.debug(`[下载] 调用 ${tool} 下载${resume ? '（断点续传）' : ''}: ${options.url}`)

  return await new Promise<FileInfo>((resolve, reject) => {
    const child = spawn(tool, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    let settled = false
    let spawnError: Error | undefined
    let poller: NodeJS.Timeout | undefined
    // 低速看守掐掉子进程时留下的错误：SIGTERM 后 wget 以「被信号打断」的非零码退出，光看退出码说不出是我们掐的
    let slowAbort: (Error & { slow: true }) | undefined

    const cleanup = (): void => {
      if (poller) clearInterval(poller)
      options.signal?.removeEventListener('abort', onAbort)
      child.off('error', onError)
    }

    function onAbort (): void {
      // SIGTERM 而不是 SIGKILL：让工具把已写的字节 flush 到盘，下次重试才能真的断点续传
      child.kill('SIGTERM')
    }

    function onError (error: Error): void {
      if (settled || spawnError) return
      // spawn 本身失败（ENOENT 之类）说明工具其实不可用，打掉探测缓存让后续重新探测并回落内建
      availability.delete(tool)
      spawnError = Object.assign(error, { code: 'KKK_EXTERNAL_DOWNLOAD_SPAWN_FAILED', exitCode: null, slow: false, stderr })
    }

    child.on('error', onError)
    child.once('close', (exitCode: number | null) => {
      if (settled) return
      settled = true
      cleanup()
      if (spawnError) {
        reject(spawnError)
        return
      }
      // 自己掐的要认领自己那份错误，且必须放在退出码判定之前：掐掉之后退出码一定非零
      if (slowAbort) {
        reject(slowAbort)
        return
      }
      if (exitCode !== 0) {
        reject(createError(tool, exitCode, stderr))
        return
      }
      fs.promises.stat(options.filepath).then(
        stats => {
          if (stats.size <= 0) {
            reject(createError(tool, exitCode, `${stderr}\n目标文件为空`))
            return
          }
          options.onProgress?.(stats.size, stats.size, false)
          resolve({ filepath: options.filepath, totalBytes: stats.size })
        },
        (error: unknown) => reject(error)
      )
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      // 只留尾部：某些失败下 curl 会刷很多行，无上限地攒会把内存和日志都撑坏
      stderr = (stderr + chunk.toString()).slice(-4096)
    })

    // 只有 wget 这条路要低速看守（curl 的 --speed-limit 判到了自己退出）；不盯的话选了 wget 就等于把限速重下整个关掉
    const floor = Math.round(options.slowFloorBytesPerSecond ?? 0)
    const slowGuard = tool === 'wget' && floor > 0
      ? createSlowSpeedGuard({ floorBytesPerSecond: floor, sustainMs: options.slowSustainMs })
      : undefined
    slowGuard?.reset(Date.now())

    // 采样和进度共用这一次 stat
    if (options.onProgress || slowGuard) {
      poller = setInterval(() => {
        fs.promises.stat(options.filepath).then(
          stats => {
            const total = options.totalBytes !== undefined && options.totalBytes > 0 ? options.totalBytes : -1
            options.onProgress?.(stats.size, total, false)
            if (!slowGuard) return
            const verdict = slowGuard.sample({ downloadedBytes: stats.size, totalBytes: total, now: Date.now() })
            if (!verdict.triggered) return
            slowAbort = Object.assign(
              createSlowDownloadError(verdict.bytesPerSecond, floor),
              // 补上 ExternalDownloadError 的形状，让 isRetryableExternalFailure 对两个工具读同一个 `slow`
              { exitCode: null, slow: true as const, stderr: '' }
            )
            kkkLogger.warn(`[下载] ${slowAbort.message}，掐掉 wget 重来并换一个地址`)
            child.kill('SIGTERM')
          },
          () => {}
        )
      }, PROGRESS_POLL_MS)
    }

    if (options.signal) {
      if (options.signal.aborted) {
        child.kill('SIGTERM')
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
  })
}

/** 测试用。 */
export const resetToolAvailability = (): void => {
  availability.clear()
}

/** 覆盖工具探测结果。测试用，免得单测依赖跑测机器上装没装 curl。 */
export const setToolAvailability = (tool: ExternalToolName, available: boolean): void => {
  availability.set(tool, available)
}
