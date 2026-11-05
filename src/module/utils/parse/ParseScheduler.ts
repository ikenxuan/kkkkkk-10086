import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  runWithRequestGuard
} from '@/module/utils/Network/request-guard'

export type ParseSchedulerState = 'queued' | 'running' | 'succeeded' | 'failed' | 'deduplicated'

export interface ParseSchedulerSnapshot {
  concurrency: number
  running: number
  queued: number
  pending: number
}

interface ParseSchedulerStateEventBase {
  fingerprint: string
  snapshot: ParseSchedulerSnapshot
}

export type ParseSchedulerStateEvent =
  | ParseSchedulerStateEventBase & {
    state: 'queued' | 'running' | 'deduplicated'
  }
  | ParseSchedulerStateEventBase & {
    state: 'succeeded'
    result: unknown
  }
  | ParseSchedulerStateEventBase & {
    state: 'failed'
    error: unknown
  }

export type ParseQueueCapacityScope = 'global' | 'owner'

export class ParseQueueCapacityError extends Error {
  readonly code = 'ERR_PARSE_QUEUE_CAPACITY'

  constructor (
    readonly scope: ParseQueueCapacityScope,
    readonly limit: number
  ) {
    super(`Parse queue ${scope} capacity of ${limit} was reached`)
    this.name = 'ParseQueueCapacityError'
  }
}

export interface ParseSchedulerOptions {
  /** 数字：构造期校验、不合法就抛；函数：每次派发读一次，不合法退回 2 —— 给要热生效的配置用 */
  concurrency?: number | (() => number)
  maxQueued?: number
  maxQueuedPerOwner?: number
  /** 每个运行中的解析任务的硬超时。 */
  timeoutMs?: number
  onState?: (event: ParseSchedulerStateEvent) => void
}

/**
 * 收到的 signal 是外层守卫的取消信号。参数可选着用是刻意放宽：零参 `() => ...` 调用点不用改。
 * 消费它的解析分支（图集 / 动态图片）会在超时后停下 ffmpeg 并丢弃晚到的结果，不消费的分支超时仍只是外层 Promise reject。
 */
export type ParseTask<T> = (signal: AbortSignal) => T | PromiseLike<T>

type PendingState = 'queued' | 'running'

interface PendingTask {
  fingerprint: string
  owner?: string
  task: ParseTask<unknown>
  promise: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
  state: PendingState
}

type StateEventPayload =
  | {
    fingerprint: string
    state: 'queued' | 'running' | 'deduplicated'
  }
  | {
    fingerprint: string
    state: 'succeeded'
    result: unknown
  }
  | {
    fingerprint: string
    state: 'failed'
    error: unknown
  }

const DEFAULT_CONCURRENCY = 2
const DEFAULT_MAX_QUEUED = 10
const DEFAULT_MAX_QUEUED_PER_OWNER = 3

type ParseOwner = string | number

const normalizeOwner = (owner: ParseOwner | undefined): string | undefined => {
  if (typeof owner === 'number') return Number.isFinite(owner) ? String(owner) : undefined
  if (typeof owner !== 'string') return undefined
  const normalized = owner.trim()
  return normalized === '' ? undefined : normalized
}

export class ParseScheduler {
  private readonly concurrency: number | (() => number)
  private readonly maxQueued: number
  private readonly maxQueuedPerOwner: number
  private readonly timeoutMs: number
  private readonly onState?: ParseSchedulerOptions['onState']
  private readonly queue: PendingTask[] = []
  private readonly pending = new Map<string, PendingTask>()
  private readonly queuedByOwner = new Map<string, number>()
  private running = 0

  constructor (options: ParseSchedulerOptions = {}) {
    const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
    if (typeof concurrency !== 'function' && (!Number.isInteger(concurrency) || concurrency < 1)) {
      throw new RangeError('concurrency must be a positive integer')
    }
    const maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED
    if (!Number.isInteger(maxQueued) || maxQueued < 0) {
      throw new RangeError('maxQueued must be a non-negative integer')
    }
    const maxQueuedPerOwner = options.maxQueuedPerOwner ?? DEFAULT_MAX_QUEUED_PER_OWNER
    if (!Number.isInteger(maxQueuedPerOwner) || maxQueuedPerOwner < 0) {
      throw new RangeError('maxQueuedPerOwner must be a non-negative integer')
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError('timeoutMs must be a finite number greater than zero')
    }

    this.concurrency = concurrency
    this.maxQueued = maxQueued
    this.maxQueuedPerOwner = maxQueuedPerOwner
    this.timeoutMs = timeoutMs
    this.onState = options.onState
  }

  /**
   * @param owner 只参与 queued 配额，不参与 fingerprint 去重。
   * @param onEnqueue 兼容现有调用；只在真的建了新任务时同步触发。
   */
  submit<T> (fingerprint: string, task: ParseTask<T>, owner?: ParseOwner): Promise<T>
  submit<T> (fingerprint: string, task: ParseTask<T>, onEnqueue?: () => void): Promise<T>
  submit<T> (
    fingerprint: string,
    task: ParseTask<T>,
    owner: ParseOwner | undefined,
    onEnqueue: () => void
  ): Promise<T>
  submit<T> (
    fingerprint: string,
    task: ParseTask<T>,
    ownerOrOnEnqueue?: ParseOwner | (() => void),
    onEnqueue?: () => void
  ): Promise<T> {
    const duplicate = this.pending.get(fingerprint)
    if (duplicate !== undefined) {
      this.emit({ fingerprint, state: 'deduplicated' })
      return duplicate.promise as Promise<T>
    }

    const owner = typeof ownerOrOnEnqueue === 'function' ? undefined : ownerOrOnEnqueue
    const enqueueCallback = typeof ownerOrOnEnqueue === 'function' ? ownerOrOnEnqueue : onEnqueue
    if (this.queue.length >= this.maxQueued) {
      return Promise.reject(new ParseQueueCapacityError('global', this.maxQueued))
    }
    const normalizedOwner = normalizeOwner(owner)
    if (normalizedOwner !== undefined && (this.queuedByOwner.get(normalizedOwner) ?? 0) >= this.maxQueuedPerOwner) {
      return Promise.reject(new ParseQueueCapacityError('owner', this.maxQueuedPerOwner))
    }

    let resolveTask!: (value: unknown) => void
    let rejectTask!: (reason?: unknown) => void
    const promise = new Promise<unknown>((resolve, reject) => {
      resolveTask = resolve
      rejectTask = reject
    })
    const pendingTask: PendingTask = {
      fingerprint,
      owner: normalizedOwner,
      task,
      promise,
      resolve: resolveTask,
      reject: rejectTask,
      state: 'queued'
    }

    this.pending.set(fingerprint, pendingTask)
    this.queue.push(pendingTask)
    if (normalizedOwner !== undefined) {
      this.queuedByOwner.set(normalizedOwner, (this.queuedByOwner.get(normalizedOwner) ?? 0) + 1)
    }
    this.emit({ fingerprint, state: 'queued' })
    try {
      enqueueCallback?.()
    } catch {
      // 见上面的 @param 说明。
    }
    this.drain()

    return promise as Promise<T>
  }

  getSnapshot (): ParseSchedulerSnapshot {
    return {
      concurrency: this.currentConcurrency(),
      running: this.running,
      queued: this.queue.length,
      pending: this.pending.size
    }
  }

  /**
   * 函数形态读的是用户手改的配置，不合法或取值抛错都退回默认值而不抛：抛了会让整条解析链在派发时炸掉。
   * @returns 这一刻生效的并发上限
   */
  private currentConcurrency (): number {
    if (typeof this.concurrency !== 'function') return this.concurrency
    try {
      const value = this.concurrency()
      return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_CONCURRENCY
    } catch {
      return DEFAULT_CONCURRENCY
    }
  }

  private drain (): void {
    const limit = this.currentConcurrency()
    while (this.running < limit) {
      const task = this.queue.shift()
      if (task === undefined) return
      this.start(task)
    }
  }

  private start (task: PendingTask): void {
    task.state = 'running'
    if (task.owner !== undefined) {
      const queued = (this.queuedByOwner.get(task.owner) ?? 1) - 1
      if (queued === 0) this.queuedByOwner.delete(task.owner)
      else this.queuedByOwner.set(task.owner, queued)
    }
    this.running += 1
    this.emit({ fingerprint: task.fingerprint, state: 'running' })

    Promise.resolve()
      .then(() => runWithRequestGuard(
        signal => task.task(signal),
        { timeoutMs: this.timeoutMs, maxRetries: 0 }
      ))
      .then(
        result => this.succeed(task, result),
        error => this.fail(task, error)
      )
  }

  private succeed (task: PendingTask, result: unknown): void {
    this.release(task)
    this.emit({
      fingerprint: task.fingerprint,
      state: 'succeeded',
      result
    })
    task.resolve(result)
    this.drain()
  }

  private fail (task: PendingTask, error: unknown): void {
    this.release(task)
    this.emit({
      fingerprint: task.fingerprint,
      state: 'failed',
      error
    })
    task.reject(error)
    this.drain()
  }

  private release (task: PendingTask): void {
    this.running -= 1
    if (this.pending.get(task.fingerprint) === task) {
      this.pending.delete(task.fingerprint)
    }
  }

  private emit (payload: StateEventPayload): void {
    if (this.onState === undefined) return

    try {
      this.onState({
        ...payload,
        snapshot: this.getSnapshot()
      } as ParseSchedulerStateEvent)
    } catch {
      // 诊断回调不能影响解析队列本身。
    }
  }
}
