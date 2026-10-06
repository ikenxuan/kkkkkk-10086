import { DEFAULT_REQUEST_TIMEOUT_MS, runWithRequestGuard } from './RequestGuard'

/**
 * 解析一个作品时各自独立跑的分支，谁先好谁先发，一条失败不影响其它。
 * `image` 与 `video` 不合并：小红书图文的实况图生成与临时文件清理和视频下载
 * 既不同数据源也不同清理责任，共用名字会让 onTaskFailure 的日志分不清。
 * union 保持封闭，任务名拼错要报错。
 */
export type MediaTaskName = 'poster' | 'video' | 'image' | 'comment'

// 超时时守卫会 abort 这个 signal；不往下传，ffmpeg 这类子进程就会在超时后继续跑完，与后续任务抢 CPU
type MediaTask = (signal: AbortSignal) => Promise<void>

export interface MediaTaskFailure {
  task: MediaTaskName
  error: unknown
}

export interface MediaTaskResult {
  succeeded: MediaTaskName[]
  failures: MediaTaskFailure[]
}

// 「放宽」的计算一律 clamp 到它以上：放宽只准变松，不准把某条支线卡得比默认更紧
export const MIN_MEDIA_TASK_TIMEOUT_MS = DEFAULT_REQUEST_TIMEOUT_MS

/**
 * 视频字节流给 axios 的是 `timeout: 0`（`Network/download-pipeline.ts`），
 * 且 `filelimit` 默认 1536MB，60s 装不下慢线路上的下载 + 上传；
 * 10 分钟只为拦「socket 还活着但一个字节都不再来」的卡死。
 */
export const MAX_MEDIA_TASK_TIMEOUT_MS = 600_000

/**
 * 只给「本仓自己下载并发送整条视频」的支线用（快手、小红书）。
 * 不要加到 douyin / bilibili：那两家正靠 60s 默认值拦卡死的上传。
 */
export const VIDEO_DOWNLOAD_TIMEOUT_MS = MAX_MEDIA_TASK_TIMEOUT_MS

// 取自 `platform/common/livePhoto.ts` 单个素材下载的 `timeout: 30000`；下载按 downloadConcurrency 并发摊到每张约 4s，余下留给串行的 ffmpeg
const LIVE_PHOTO_BUDGET_PER_IMAGE_MS = 30_000

/**
 * `每张 30s × 图数`，clamp 到 [60s, 10min]。工作量线性于图数，固定魔数对一张图形同虚设、
 * 对三十张又不够。非有限值和负数按 0 算，脏数字只拿到下限、不会让守卫消失。
 */
export const livePhotoBatchTimeoutMs = (imageCount: number): number => {
  const count = Number.isFinite(imageCount) && imageCount > 0 ? Math.trunc(imageCount) : 0
  return Math.min(
    MAX_MEDIA_TASK_TIMEOUT_MS,
    Math.max(MIN_MEDIA_TASK_TIMEOUT_MS, count * LIVE_PHOTO_BUDGET_PER_IMAGE_MS)
  )
}

export interface MediaTaskOptions {
  /** 不传则 `runWithRequestGuard` 退到 60s 默认值，douyin / bilibili 靠的就是这个 */
  timeoutMs?: number
  /** 按支线覆盖 `timeoutMs`，实现「评论卡 60s、视频下载 10 分钟」的混搭 */
  taskTimeoutMs?: Partial<Record<MediaTaskName, number>>
  onTaskFailure?: (failure: MediaTaskFailure) => void
}

// 单独导出是为了让「不传超时的调用点仍拿默认值」能被直接钉住，而不是靠假定时器侧面观察
export const resolveMediaTaskTimeoutMs = (
  task: MediaTaskName,
  options: MediaTaskOptions = {}
): number | undefined => options.taskTimeoutMs?.[task] ?? options.timeoutMs

export interface MediaTasks {
  poster?: MediaTask
  video?: MediaTask
  image?: MediaTask
  comment?: MediaTask
}

export const runMediaTasks = async (
  tasks: MediaTasks,
  options: MediaTaskOptions = {}
): Promise<MediaTaskResult> => {
  // 收集顺序 = 失败上报顺序；`image` 插在中间是为了保持 poster/video/comment 的相对顺序，已有用例读的就是它
  const entries: Array<[MediaTaskName, MediaTask]> = []
  if (tasks.poster) entries.push(['poster', tasks.poster])
  if (tasks.video) entries.push(['video', tasks.video])
  if (tasks.image) entries.push(['image', tasks.image])
  if (tasks.comment) entries.push(['comment', tasks.comment])

  const settled = await Promise.allSettled(
    entries.map(([name, task]) => runWithRequestGuard(
      signal => Promise.resolve().then(() => task(signal)),
      { timeoutMs: resolveMediaTaskTimeoutMs(name, options), maxRetries: 0 }
    ))
  )
  const result: MediaTaskResult = {
    succeeded: [],
    failures: []
  }

  settled.forEach((taskResult, index) => {
    const entry = entries[index]
    if (!entry) throw new Error('Media task result has no matching task')
    const task = entry[0]
    if (taskResult.status === 'fulfilled') {
      result.succeeded.push(task)
      return
    }

    const failure = { task, error: taskResult.reason }
    result.failures.push(failure)
    options.onTaskFailure?.(failure)
  })

  if (entries.length > 0 && result.failures.length === entries.length) {
    throw new AggregateError(
      result.failures.map(failure => failure.error),
      'All enabled media tasks failed'
    )
  }

  return result
}
