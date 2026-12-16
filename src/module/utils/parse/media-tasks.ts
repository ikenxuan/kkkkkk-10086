import { DEFAULT_REQUEST_TIMEOUT_MS, RequestTimeoutError, runWithRequestGuard } from '@/module/utils/Network/request-guard'
import { beginMediaUse } from '@/module/utils/cache/media-scope'

import { PARSE_DISPATCH_HEADROOM_MS, beginTaskResponsibility, runWithProcessingBudget, withVideoWait, type ParseExecutionContext } from './ParseScheduler'

/**
 * 解析一个作品时各自独立跑的分支，谁先好谁先发，一条失败不影响其它。
 * `image` 与 `video` 不合并：小红书图文的实况图生成与临时文件清理和视频下载
 * 既不同数据源也不同清理责任，共用名字会让 onTaskFailure 的日志分不清。
 * union 保持封闭，任务名拼错要报错。
 */
export type MediaTaskName = 'poster' | 'video' | 'image' | 'comment' | 'audio'

// 超时时守卫会 abort 这个 signal；不往下传，ffmpeg 这类子进程就会在超时后继续跑完，与后续任务抢 CPU
export type MediaTask = ((signal: AbortSignal, deadlineAt: number) => Promise<void>) | StagedMediaTask

export interface PreparedMediaTask {
  send: (signal: AbortSignal, deadlineAt: number) => Promise<void>
  dispose?: () => void | Promise<void>
}

export interface StagedMediaTask {
  prepareTimeoutMs: number
  prepare: (signal: AbortSignal) => Promise<PreparedMediaTask>
}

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
 * 网络层负责下载断流与低速看守，实际视频下载和发送的等待不消耗处理预算。
 * 10 分钟留给体积探测、取数、合成、转码等应计处理。
 */
export const MAX_MEDIA_TASK_TIMEOUT_MS = 600_000

/**
 * 只给「本仓自己下载并发送整条视频」的支线用（快手、小红书）。
 * douyin / bilibili 的解析路径走 {@link PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS}，不吃这 10 分钟。
 */
export const VIDEO_DOWNLOAD_TIMEOUT_MS = MAX_MEDIA_TASK_TIMEOUT_MS

/**
 * douyin / bilibili 的取数、合流、烧录只给 180s，避免这些处理卡死后长期占额。
 * 实际视频下载与发送经 `withVideoWait` 排除等待，仍保留网络看守和原失败收口。
 */
export const PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS = 180_000

// 取自 `platform/common/live-photo.ts` 单个素材下载的 `timeout: 30000`；下载按 downloadConcurrency 并发摊到每张约 4s，余下留给串行的 ffmpeg
const LIVE_PHOTO_BUDGET_PER_IMAGE_MS = 30_000

/**
 * `每张 30s × 图数`，至少 60s。工作量线性于图数，固定魔数对一张图形同虚设、
 * 对三十张又不够。非有限值和负数按 0 算，脏数字只拿到下限、不会让守卫消失。
 */
export const livePhotoBatchTimeoutMs = (imageCount: number): number => {
  const count = Number.isFinite(imageCount) && imageCount > 0 ? Math.trunc(imageCount) : 0
  return Math.max(MIN_MEDIA_TASK_TIMEOUT_MS, count * LIVE_PHOTO_BUDGET_PER_IMAGE_MS)
}

export interface MediaTaskOptions {
  /** 函数任务默认 60s；阶段任务使用自己的准备与发送预算。 */
  timeoutMs?: number
  /** 按函数支线覆盖 `timeoutMs`，Infinity 只响应主动取消。 */
  taskTimeoutMs?: Partial<Record<MediaTaskName, number>>
  onTaskFailure?: (failure: MediaTaskFailure) => void
  context?: ParseExecutionContext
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
  audio?: MediaTask
}

const runMediaStage = async <T> (
  task: (signal: AbortSignal, deadlineAt: number) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
  video = false
): Promise<T> => {
  if (timeoutMs === Infinity) return await runWithProcessingBudget(task, timeoutMs, parentSignal)
  if (video) return await runWithProcessingBudget(task, timeoutMs, parentSignal, 'video')
  const deadlineAt = Date.now() + timeoutMs
  return await runWithRequestGuard(signal => Promise.resolve()
    .then(() => {
      signal.throwIfAborted()
      if (Date.now() >= deadlineAt) throw new RequestTimeoutError(timeoutMs)
      return task(signal, deadlineAt)
    })
    .finally(() => {
      signal.throwIfAborted()
      if (Date.now() >= deadlineAt) throw new RequestTimeoutError(timeoutMs)
    }), { timeoutMs, maxRetries: 0, signal: parentSignal })
}

const runStagedMediaTask = async (
  name: MediaTaskName,
  task: StagedMediaTask,
  options: MediaTaskOptions
): Promise<void> => {
  const endMediaUse = beginMediaUse()
  const release = beginTaskResponsibility()
  const endUse = (): void => {
    endMediaUse()
    release()
  }
  let prepared: PreparedMediaTask | undefined
  let preparePromise: Promise<PreparedMediaTask> | undefined
  let abandoned = false
  let disposed = false
  let sendPromise: Promise<void> | undefined
  let prepareDeadlineAt = 0
  const dispose = (): void => {
    if (!prepared || disposed) return
    disposed = true
    const resource = prepared
    Promise.resolve().then(() => resource.dispose?.()).catch(error => {
      try {
        options.onTaskFailure?.({ task: name, error })
      } catch {
        // 清理日志失败不能制造无人接收的拒绝。
      }
    }).then(endUse)
  }

  try {
    const resource = await runMediaStage((signal, deadlineAt) => {
      prepareDeadlineAt = deadlineAt
      preparePromise = task.prepare(signal)
      preparePromise.then(value => {
        prepared = value
        if (abandoned || signal.aborted || (name !== 'video' && Date.now() >= deadlineAt)) dispose()
      }, endUse)
      return preparePromise
    }, task.prepareTimeoutMs, options.context?.signal, name === 'video')
    options.context?.signal.throwIfAborted()
    if (name !== 'video' && Date.now() >= prepareDeadlineAt) throw new RequestTimeoutError(task.prepareTimeoutMs)
    if (name === 'video') {
      await withVideoWait(() => {
        sendPromise = resource.send(options.context?.signal ?? new AbortController().signal, Infinity)
        sendPromise.then(dispose, dispose)
        return sendPromise
      })
    } else {
      await runMediaStage((signal, deadlineAt) => {
        sendPromise = resource.send(signal, deadlineAt)
        sendPromise.then(dispose, dispose)
        return sendPromise
      }, DEFAULT_REQUEST_TIMEOUT_MS, options.context?.signal)
    }
  } finally {
    abandoned = true
    if (!sendPromise) {
      if (prepared) dispose()
      else if (!preparePromise) endUse()
    }
  }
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
  if (tasks.audio) entries.push(['audio', tasks.audio])

  if (entries.length > 0 && options.context?.registerDeadline) {
    const budget = Math.max(...entries.map(([name, task]) => typeof task === 'function'
      ? resolveMediaTaskTimeoutMs(name, options) ?? DEFAULT_REQUEST_TIMEOUT_MS
      : task.prepareTimeoutMs + DEFAULT_REQUEST_TIMEOUT_MS).filter(Number.isFinite))
    if (budget > 0) options.context.registerDeadline(Date.now() + budget + PARSE_DISPATCH_HEADROOM_MS)
  }

  const settled = await Promise.allSettled(entries.map(([name, task]) => typeof task === 'function'
    ? runMediaStage(async (signal, deadlineAt) => {
      const endUse = beginMediaUse()
      const release = beginTaskResponsibility()
      try {
        await task(signal, deadlineAt)
      } finally {
        endUse()
        release()
      }
    }, resolveMediaTaskTimeoutMs(name, options) ?? DEFAULT_REQUEST_TIMEOUT_MS, options.context?.signal, name === 'video')
    : runStagedMediaTask(name, task, options)))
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
