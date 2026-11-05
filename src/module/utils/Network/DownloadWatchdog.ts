/**
 * 低速看守：盯住「一直在动、但慢得没有意义」的下载。
 *
 * 和 `attemptDownloadStream` 里的 `stuckCheckInterval` 并存，两者盯的是两件事：
 * 那个判完全断流（`lastChunkTime > 30s`），而 B站 限速时数据一直在来
 * （实测稳定 0.1 MB/s，32MB 下 5 分半），`lastChunkTime` 每秒都在刷新、永远不响。
 * 断流是「连接死了」，低速是「连接活着但被掐着脖子」。
 *
 * 重启的代价是丢掉已建立的连接和（跨主机时）已下载的字节，所以宁可晚判不可误判，
 * 三个条件都满足才动手：过了宽限期（握手 + TTFB + 慢启动本来就慢）、按滑动累计
 * 持续低于地板速（单次采样撞上对端停顿就重启是把抖动当故障）、剩余量还值得重启
 * （见 {@link MIN_REMAINING_BYTES}）。
 *
 * 自己开采样定时器而不蹭进度回调：回调由字节到达驱动，速率越低回调越稀、判定越迟，
 * 正好在最需要判定时失灵。看守只接受「当前累计字节数」，由调用方用独立 `setInterval` 喂。
 */

import { formatSpeed, MB } from './units'

/** 和进度回调的节流窗口同宽，日志与判定用同一个尺度 */
export const SAMPLE_INTERVAL_MS = 2000

/**
 * 设在冷握手最坏情况之上（`platform/douyin/work-type.ts` 记过自己拼
 * `aweme.snssdk.com` 冷握手要 5.7 秒），才不会把「还在握手」当成「被限速」。
 */
export const DEFAULT_GRACE_MS = 8000

/**
 * 够长以排除对端短暂停顿，又不至于失去意义 ——
 * 20 秒在 0.1 MB/s 下只下了 2MB，此时重启还来得及。
 */
export const DEFAULT_SUSTAIN_MS = 20000

/** 慢盘实测的背压占比在 0.8 以上、慢节点叠上盘停在 0.78 以下，取中间留两侧余量；配置缺省或填错时回落到它 */
export const DEFAULT_BACKPRESSURE_SKIP_RATIO = 0.6

/**
 * 剩这么点就不重启了。就算真被限在 0.1 MB/s 也只剩 20 秒，而重启要重新握手、
 * 跨主机时还要丢掉已下的字节 —— 收尾阶段判定「慢」在算术上成立，动手却一定是亏的。
 */
export const MIN_REMAINING_BYTES = 2 * 1024 * 1024

/**
 * 地板速默认 1MB/s。
 *
 * 原来是 256KB/s，实测挡不住真实的限速：用户遇到的那次是先跑到 1.4MB/s、再被掐到
 * 0.07MB/s，均速要熬很久才跌破 256KB/s，而连接往往先被对端 ECONNRESET 掐断 ——
 * 于是这道判定一次都没响过。1MB/s 才是「还值得等下去」的下限。
 *
 * 抬高的代价有两道闸兜着：主动限速开着时地板速会被压到限速值的一半（见 `normalizeSlowGuard`）；
 * 重试预算用尽的那一次不再建看守（`download-pipeline.ts` 里的 `retryCount < maxRetries`）。
 * 后者是因为低速算节点失败、会换地址，换了地址就丢弃已下字节从 0 重来 —— 没有它，
 * 真实带宽长期低于地板速的线路**每次尝试都被判死、下载永远完不成**（收尾豁免只盖最后
 * {@link MIN_REMAINING_BYTES}，这种线路熬不到那里）。想连前几次尝试都别判只能靠配置：
 * `downloadSlowRestart: false` 关掉，或把 `downloadSlowFloor` 调到自己的真实带宽以下。
 *
 * 外部下载器那条路同样套这道门控。curl 刻意不设 `--max-time`，`--speed-limit` 是它唯一的
 * 卡死时限，所以末次尝试不撤成 0，而是留 1 B/s 持续 30 秒，与内建流的断流看守同一个窗口；
 * wget 末次给 0，断流交给它自己的 `--read-timeout`。
 */
export const DEFAULT_SLOW_FLOOR_BYTES = MB

export interface SlowSpeedGuardOptions {
  /** 地板速，字节/秒。低于它才开始累计 */
  floorBytesPerSecond: number
  /** 宽限期，毫秒 */
  graceMs?: number
  /** 持续低速多久才判定 */
  sustainMs?: number
  /** 剩余字节少于这个数就不再判定 */
  minRemainingBytes?: number
  /** 本格与窗口的背压占比都不低于它才跳过这一格，默认 DEFAULT_BACKPRESSURE_SKIP_RATIO；须在 (0, 1) 内，由调用方归一化（见 `normalizeSlowGuard`） */
  backpressureSkipRatio?: number
}

export interface SlowSpeedSample {
  /** 到目前为止已下载的总字节数（含断点续传的起始偏移） */
  downloadedBytes: number
  /**
   * 文件总字节数；未知时给 -1。不影响判定（直播流那种不知道总长的照样能被限速），
   * 只是没法做「快下完了」这条豁免。
   */
  totalBytes: number
  /** 采样时刻 */
  now: number
  /**
   * 这一格里写盘背压的累计毫秒数。本格与窗口的占比都够高（见 SlowSpeedGuardOptions.backpressureSkipRatio）时，
   * 这一格既不计速率也不累计时长：源侧被暂停，字节不动而网络可能很好。已累计的 `slowForMs` 不清，
   * 慢线路叠上慢盘时，慢的那部分仍要攒得到 `sustainMs`。
   */
  backpressureMs?: number
}

export interface SlowSpeedVerdict {
  /** 该重启了 */
  triggered: boolean
  /** 最近一次采样间隔内的速率 */
  bytesPerSecond: number
  /** 已经连续低速了多久，毫秒 */
  slowForMs: number
}

export interface SlowSpeedGuard {
  /** 喂一次采样，拿回判定结果 */
  sample: (input: SlowSpeedSample) => SlowSpeedVerdict
  /** 重启下载后重新计时 */
  reset: (now: number) => void
}

const NOT_TRIGGERED = (bytesPerSecond: number, slowForMs: number): SlowSpeedVerdict => ({
  triggered: false,
  bytesPerSecond,
  slowForMs
})

/**
 * 判定只**报告**，副作用（中断连接、记账、重试）都由调用方决定 ——
 * 这样它在单测里能被逐个采样驱动，不必真开一条 HTTP 连接。
 *
 * @param options 地板速与各个窗口
 */
export const createSlowSpeedGuard = (options: SlowSpeedGuardOptions): SlowSpeedGuard => {
  const floor = Math.max(0, Number(options.floorBytesPerSecond) || 0)
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS
  const sustainMs = options.sustainMs ?? DEFAULT_SUSTAIN_MS
  const minRemainingBytes = options.minRemainingBytes ?? MIN_REMAINING_BYTES
  const skipRatio = options.backpressureSkipRatio ?? DEFAULT_BACKPRESSURE_SKIP_RATIO
  // 分母取现有最密的采样方（ExternalDownloader 每秒一次），将来有人采得更密时窗口也不会跟着涨
  const recentLimit = Math.ceil(sustainMs / 1000) + 1

  let startedAt = -1
  let lastAt = -1
  let lastBytes = 0
  let slowForMs = 0
  /** 判定过一次就闭嘴，等 reset()。否则同一次低速会在每个采样点重复触发。 */
  let latched = false
  let recent: Array<{ elapsed: number, bpMs: number }> = []

  return {
    reset: (now: number): void => {
      startedAt = now
      lastAt = now
      lastBytes = 0
      slowForMs = 0
      latched = false
      recent = []
    },
    sample: ({ downloadedBytes, totalBytes, now, backpressureMs }: SlowSpeedSample): SlowSpeedVerdict => {
      // 地板速为 0 表示关掉看守
      if (floor <= 0 || latched) return NOT_TRIGGERED(0, slowForMs)

      if (startedAt < 0) {
        startedAt = now
        lastAt = now
        lastBytes = downloadedBytes
        return NOT_TRIGGERED(0, 0)
      }

      const elapsed = now - lastAt
      // 时间没走（同毫秒内两次采样、或时钟被回拨）时不产出速率：拿 0 当间隔会得到 Infinity 或 NaN，判定就失去意义了
      if (elapsed <= 0) return NOT_TRIGGERED(0, slowForMs)

      const delta = Math.max(0, downloadedBytes - lastBytes)
      const bytesPerSecond = delta / (elapsed / 1000)
      lastAt = now
      lastBytes = downloadedBytes

      const bpMs = Math.min(backpressureMs ?? 0, elapsed)
      recent.push({ elapsed, bpMs })
      let recentMs = recent.reduce((sum, entry) => sum + entry.elapsed, 0)
      // 先推后裁：裁掉头元素后仍够 sustainMs 才裁，窗口始终覆盖最近一整个持续判定窗口
      while (recent.length > 1 && (recentMs - recent[0]!.elapsed >= sustainMs || recent.length > recentLimit)) {
        recentMs -= recent.shift()!.elapsed
      }

      // 宽限期内只更新基线，不累计
      if (now - startedAt < graceMs) return NOT_TRIGGERED(bytesPerSecond, 0)

      const recentBpMs = recent.reduce((sum, entry) => sum + entry.bpMs, 0)
      // 跳格不清 slowForMs：慢线路叠上慢盘时，慢的那部分仍要攒得到 sustainMs
      if (bpMs / elapsed >= skipRatio && recentBpMs / recentMs >= skipRatio) return NOT_TRIGGERED(bytesPerSecond, slowForMs)

      if (bytesPerSecond >= floor) {
        slowForMs = 0
        return NOT_TRIGGERED(bytesPerSecond, 0)
      }

      slowForMs += elapsed
      if (slowForMs < sustainMs) return NOT_TRIGGERED(bytesPerSecond, slowForMs)

      // 收尾豁免：总量未知时（totalBytes <= 0）不豁免，因为算不出剩多少
      const remaining = totalBytes > 0 ? totalBytes - downloadedBytes : Number.POSITIVE_INFINITY
      if (remaining < minRemainingBytes) return NOT_TRIGGERED(bytesPerSecond, slowForMs)

      latched = true
      return { triggered: true, bytesPerSecond, slowForMs }
    }
  }
}

/**
 * 定时器归调用方而不放进守卫：守卫要能在单测里被逐个采样驱动。
 * `take()` 先补读一次，所以与采样定时器谁先触发无关。
 *
 * @param isBackpressured 此刻算不算写盘背压
 * @param pollMs 轮询间隔，毫秒
 * @returns `take()` 取走并清零上次取走以来的背压毫秒数；`stop()` 停止轮询
 */
export const watchBackpressure = (isBackpressured: () => boolean, pollMs = 200): { take: () => number, stop: () => void } => {
  let lastReadAt = Date.now()
  let accumulated = 0
  const read = (): void => {
    const now = Date.now()
    if (isBackpressured()) accumulated += now - lastReadAt
    lastReadAt = now
  }
  const timer = setInterval(read, pollMs)
  return {
    take: (): number => {
      read()
      const taken = accumulated
      accumulated = 0
      return taken
    },
    stop: (): void => clearInterval(timer)
  }
}

/** 低速中断专用的错误码。让上层能把「我们自己掐掉的」和别的取消区分开。 */
export const SLOW_DOWNLOAD_ABORT_CODE = 'KKK_DOWNLOAD_TOO_SLOW'

export const isSlowDownloadAbort = (error: unknown): boolean =>
  typeof error === 'object' && error !== null &&
  (Reflect.get(error, 'code') === SLOW_DOWNLOAD_ABORT_CODE ||
    Reflect.get(error, 'kkkSlowAbort') === true)

/**
 * 标记打两处是有意的：`abort()` 之后 axios 会把自己的 `ERR_CANCELED` 盖在 `code` 上，
 * `kkkSlowAbort` 这个自有字段才能穿过 `toAxiosError()`。
 *
 * @param bytesPerSecond 判定时观测到的速率
 * @param floorBytesPerSecond 当时的地板速
 */
export const createSlowDownloadError = (
  bytesPerSecond: number,
  floorBytesPerSecond: number
): Error & { code: string, kkkSlowAbort: true } => {
  // 走 formatSpeed 而不是自己换算成 KB：地板速现在默认 1MB/s，钉死 KB 会打出「1024KB/s」这种要用户自己换算的文案
  return Object.assign(
    new Error(`下载速度持续低于下限（${formatSpeed(bytesPerSecond)} < ${formatSpeed(floorBytesPerSecond)}）`),
    { code: SLOW_DOWNLOAD_ABORT_CODE, kkkSlowAbort: true as const }
  )
}
