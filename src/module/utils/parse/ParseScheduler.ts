import { AsyncLocalStorage } from 'node:async_hooks'
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  RequestTimeoutError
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
  /** 每个运行中任务的初始应计预算；未启用登记时不接受工作量扩展。 */
  timeoutMs?: number
  allowDeadlineRegistration?: boolean
  onState?: (event: ParseSchedulerStateEvent) => void
}

export interface ParseExecutionContext {
  signal: AbortSignal
  registerDeadline?: (deadlineAt: number) => boolean
}

/**
 * 收到的 signal 是外层守卫的取消信号。参数可选着用是刻意放宽：零参 `() => ...` 调用点不用改。
 * 消费它的解析分支（图集 / 动态图片）会在超时后停下 ffmpeg 并丢弃晚到的结果，不消费的分支超时仍只是外层 Promise reject。
 */
export type ParseTask<T> = (signal: AbortSignal, registerDeadline?: (deadlineAt: number) => boolean) => T | PromiseLike<T>

type PendingState = 'queued' | 'running'

interface PendingTask {
  fingerprint: string
  owner?: string
  task: ParseTask<unknown>
  directMedia: boolean
  responsibility?: TaskResponsibility
  logicalSettled: boolean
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

// 下载支线可合法跑满 MAX_MEDIA_TASK_TIMEOUT_MS，之后还有上传/发送/清理；这只是余量不是第二个业务预算，留太多会让死掉的解析长期占并发位
export const PARSE_DISPATCH_HEADROOM_MS = 120_000

type ParseOwner = string | number

const normalizeOwner = (owner: ParseOwner | undefined): string | undefined => {
  if (typeof owner === 'number') return Number.isFinite(owner) ? String(owner) : undefined
  if (typeof owner !== 'string') return undefined
  const normalized = owner.trim()
  return normalized === '' ? undefined : normalized
}

class ProcessingBudget {
  readonly controller = new AbortController()
  private consumed = 0
  private resumedAt = Date.now()
  private exclusions = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private ended = false

  constructor (private duration: number) {
    this.arm()
  }

  remaining (): number {
    return Math.max(0, this.duration - this.consumed - (this.exclusions === 0 ? Date.now() - this.resumedAt : 0))
  }

  check (): void {
    if (!this.ended && this.remaining() === 0) this.controller.abort(new RequestTimeoutError(this.duration))
    this.controller.signal.throwIfAborted()
  }

  extend (remaining: number): boolean {
    if (this.ended) return false
    if (remaining > this.remaining()) {
      this.duration += remaining - this.remaining()
      if (this.exclusions === 0) this.arm()
    }
    return true
  }

  exclude (): () => void {
    this.controller.signal.throwIfAborted()
    if (this.ended) return () => {}
    this.check()
    if (this.exclusions++ === 0) {
      this.consumed += Date.now() - this.resumedAt
      clearTimeout(this.timer)
    }
    return () => {
      if (this.ended || --this.exclusions > 0) return
      this.resumedAt = Date.now()
      this.arm()
    }
  }

  run<T> (operation: () => T | PromiseLike<T>, parentSignal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const signal = this.controller.signal
      const parentAbort = (): void => this.controller.abort(parentSignal?.reason)
      const finish = (): void => {
        this.ended = true
        clearTimeout(this.timer)
        signal.removeEventListener('abort', abort)
        parentSignal?.removeEventListener('abort', parentAbort)
      }
      const abort = (): void => {
        finish()
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      parentSignal?.addEventListener('abort', parentAbort, { once: true })
      if (parentSignal?.aborted) parentAbort()
      Promise.resolve().then(() => {
        this.check()
        return operation()
      }).then(value => {
        if (this.ended) return
        this.check()
        finish()
        resolve(value)
      }).catch(error => {
        if (this.ended) return
        try {
          this.check()
        } catch (expired) {
          error = expired
        }
        finish()
        reject(error)
      })
    })
  }

  private arm (): void {
    clearTimeout(this.timer)
    if (this.duration === Infinity) return
    this.timer = setTimeout(() => this.controller.abort(new RequestTimeoutError(this.duration)), this.remaining())
  }
}

interface TaskResponsibility {
  count: number
  releaseSlot: () => void
}

interface TaskScope {
  task?: TaskResponsibility
  totalBudget?: ProcessingBudget
  videoBudget?: ProcessingBudget
}

// 旧代下载完成后仍须找到同一任务令牌和预算，存储不能随模块换代重建。
const TASK_SCOPE_KEY = Symbol.for('kkkkkk-10086.parse.task-scope')
const globalStore = globalThis as typeof globalThis & { [TASK_SCOPE_KEY]?: AsyncLocalStorage<TaskScope> }
const taskStorage = globalStore[TASK_SCOPE_KEY] ??= new AsyncLocalStorage<TaskScope>()

export const beginTaskResponsibility = (): () => void => {
  const task = taskStorage.getStore()?.task
  if (!task) return () => {}
  task.count++
  let released = false
  return () => {
    if (released) return
    released = true
    task.count--
    task.releaseSlot()
  }
}

export const withVideoWait = async <T> (operation: () => T | PromiseLike<T>): Promise<T> => {
  const scope = taskStorage.getStore()
  const release = beginTaskResponsibility()
  const resumes: Array<() => void> = []
  try {
    if (scope?.totalBudget) resumes.push(scope.totalBudget.exclude())
    if (scope?.videoBudget && scope.videoBudget !== scope.totalBudget) resumes.push(scope.videoBudget.exclude())
    return await operation()
  } finally {
    for (const resume of resumes) resume()
    release()
  }
}

export const getVideoBudgetRemainingMs = (): number | undefined => taskStorage.getStore()?.videoBudget?.remaining()

export const runWithProcessingBudget = <T> (
  operation: (signal: AbortSignal, deadlineAt: number) => T | PromiseLike<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
  kind: 'total' | 'video' | 'independent' = 'independent'
): Promise<T> => {
  const budget = new ProcessingBudget(timeoutMs)
  const current = taskStorage.getStore()
  const scope: TaskScope = kind === 'total'
    ? { ...current, totalBudget: budget }
    : { ...current, videoBudget: kind === 'video' ? budget : undefined }
  const resume = timeoutMs === Infinity ? current?.totalBudget?.exclude() : undefined
  return taskStorage.run(scope, () => budget.run(() => operation(budget.controller.signal, Date.now() + budget.remaining()), parentSignal)).finally(resume)
}

export class ParseScheduler {
  private readonly concurrency: number | (() => number)
  private readonly maxQueued: number
  private readonly maxQueuedPerOwner: number
  private readonly timeoutMs: number
  private readonly allowDeadlineRegistration: boolean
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
    this.allowDeadlineRegistration = options.allowDeadlineRegistration ?? false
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
    return this.enqueue(fingerprint, task, false, ownerOrOnEnqueue, onEnqueue)
  }

  submitMedia<T> (fingerprint: string, task: () => T | PromiseLike<T>, owner?: ParseOwner): Promise<T> {
    return this.enqueue(fingerprint, task, true, owner)
  }

  private enqueue<T> (
    fingerprint: string,
    task: ParseTask<T>,
    directMedia: boolean,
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
      directMedia,
      logicalSettled: false,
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

    const responsibility: TaskResponsibility = {
      count: 0,
      releaseSlot: () => {
        if (!task.logicalSettled || responsibility.count > 0 || released) return
        released = true
        this.running -= 1
        this.drain()
      }
    }
    let released = false
    task.responsibility = responsibility
    taskStorage.run({ task: responsibility }, () => {
      Promise.resolve()
        .then(() => task.directMedia ? task.task(new AbortController().signal) : this.runWithDeadline(task.task))
        .then(
          result => this.succeed(task, result),
          error => this.fail(task, error)
        )
    })
  }

  private runWithDeadline (task: ParseTask<unknown>): Promise<unknown> {
    let registered = false
    return runWithProcessingBudget(signal => {
      const budget = taskStorage.getStore()!.totalBudget!
      const registerDeadline = (deadlineAt: number): boolean => {
        if (signal.aborted) return false
        try {
          budget.check()
        } catch {
          return false
        }
        const now = Date.now()
        if (!this.allowDeadlineRegistration || registered || !Number.isFinite(deadlineAt) || deadlineAt <= now) return false
        if (!budget.extend(deadlineAt - now)) return false
        registered = true
        return true
      }
      return task(signal, registerDeadline)
    }, this.timeoutMs, undefined, 'total')
  }

  private succeed (task: PendingTask, result: unknown): void {
    this.release(task)
    this.emit({
      fingerprint: task.fingerprint,
      state: 'succeeded',
      result
    })
    task.resolve(result)
    task.responsibility?.releaseSlot()
  }

  private fail (task: PendingTask, error: unknown): void {
    this.release(task)
    this.emit({
      fingerprint: task.fingerprint,
      state: 'failed',
      error
    })
    task.reject(error)
    task.responsibility?.releaseSlot()
  }

  private release (task: PendingTask): void {
    task.logicalSettled = true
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
