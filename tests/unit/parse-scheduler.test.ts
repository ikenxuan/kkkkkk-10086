import { describe, expect, it, vi } from 'vitest'

import {
  ParseQueueCapacityError,
  ParseScheduler,
  beginTaskResponsibility,
  withVideoWait,
  type ParseSchedulerStateEvent
} from '../../src/module/utils/parse/ParseScheduler'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

const createDeferred = <T>(): Deferred<T> => {
  let resolveDeferred!: Deferred<T>['resolve']
  let rejectDeferred!: Deferred<T>['reject']
  const promise = new Promise<T>((resolve, reject) => {
    resolveDeferred = resolve
    rejectDeferred = reject
  })

  return {
    promise,
    resolve: resolveDeferred,
    reject: rejectDeferred
  }
}

const waitForCondition = async (condition: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return
    await Promise.resolve()
  }

  throw new Error('condition was not met')
}

describe('ParseScheduler', () => {
  it('Q8：总预算已取消后，迟到的视频等待不再启动实际作业', async () => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ timeoutMs: 100 })
    const entered = createDeferred<void>()
    const trigger = createDeferred<void>()
    const finished = createDeferred<unknown>()
    const operation = vi.fn(async () => 'video')
    const execution = scheduler.submit('late-video-wait', async () => {
      entered.resolve()
      await trigger.promise
      try {
        return await withVideoWait(operation)
      } catch (error) {
        finished.resolve(error)
        throw error
      } finally {
        finished.resolve(undefined)
      }
    })
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(100)
      const failure = await observed
      trigger.resolve()
      expect(await finished.promise).toBe(failure)
      expect(operation).not.toHaveBeenCalled()
    } finally {
      trigger.resolve()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it('Q8：新代等待与责任接口继承旧代真实任务令牌及预算', async () => {
    vi.resetModules()
    const nextGeneration = await import('../../src/module/utils/parse/ParseScheduler')
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100 })
    const entered = createDeferred<void>()
    const download = createDeferred<void>()
    let release = () => {}
    const execution = scheduler.submit('cross-generation-scope', async () => {
      entered.resolve()
      await nextGeneration.withVideoWait(() => download.promise)
      release = nextGeneration.beginTaskResponsibility()
      return 'done'
    })
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(1_000)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, pending: 1 })
      download.resolve()
      expect(await observed).toBe('done')
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, pending: 0 })
      const outside = beginTaskResponsibility()
      outside()
      outside()
      expect(scheduler.getSnapshot().running).toBe(1)
      release()
      release()
      expect(scheduler.getSnapshot().running).toBe(0)
    } finally {
      download.resolve()
      release()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it('Q8：100秒预算排除150秒视频等待，20加79加1秒触发边界', async () => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100_000 })
    const entered = createDeferred<void>()
    const download = createDeferred<void>()
    const tail = createDeferred<void>()
    const execution = scheduler.submit('paused-budget', async () => {
      entered.resolve()
      await new Promise(resolve => setTimeout(resolve, 20_000))
      await withVideoWait(() => download.promise)
      await tail.promise
    })
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(20_000)
      await vi.advanceTimersByTimeAsync(150_000)
      expect(scheduler.getSnapshot().pending).toBe(1)
      download.resolve()
      await vi.advanceTimersByTimeAsync(79_000)
      expect(scheduler.getSnapshot().pending).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, pending: 0 })
      expect((await observed).code).toBe('ERR_REQUEST_TIMEOUT')
    } finally {
      download.resolve()
      tail.resolve()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it.each([false, true])('Q8：交叠等待按并集恢复，逆序退出=%s', async reverse => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ timeoutMs: 100_000 })
    const entered = createDeferred<void>()
    const left = createDeferred<void>()
    const right = createDeferred<void>()
    const tail = createDeferred<void>()
    const execution = scheduler.submit('overlap', async () => {
      entered.resolve()
      await new Promise(resolve => setTimeout(resolve, 10_000))
      const first = withVideoWait(() => left.promise)
      await new Promise(resolve => setTimeout(resolve, 20_000))
      const second = withVideoWait(() => right.promise)
      await Promise.all([first, second])
      await tail.promise
    })
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(50_000)
      ;(reverse ? right : left).resolve()
      await vi.advanceTimersByTimeAsync(20_000)
      ;(reverse ? left : right).resolve()
      await vi.advanceTimersByTimeAsync(89_000)
      expect(scheduler.getSnapshot().pending).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect((await observed).code).toBe('ERR_REQUEST_TIMEOUT')
    } finally {
      left.resolve()
      right.resolve()
      tail.resolve()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it.each(['reject', 'throw'])('Q8：视频等待%s仍退出排除并保留原错误', async mode => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ timeoutMs: 100_000 })
    const entered = createDeferred<void>()
    const pause = createDeferred<void>()
    const handled = createDeferred<void>()
    const tail = createDeferred<void>()
    const error = new Error('video failed')
    const execution = scheduler.submit('wait-error', async () => {
      entered.resolve()
      await new Promise(resolve => setTimeout(resolve, 20_000))
      await expect(withVideoWait(() => {
        if (mode === 'throw') throw error
        return pause.promise
      })).rejects.toBe(error)
      handled.resolve()
      await tail.promise
    })
    const observed = execution.catch(reason => reason)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(20_000)
      if (mode === 'reject') {
        await vi.advanceTimersByTimeAsync(150_000)
        expect(scheduler.getSnapshot().pending).toBe(1)
        pause.reject(error)
      }
      await handled.promise
      await vi.advanceTimersByTimeAsync(79_000)
      expect(scheduler.getSnapshot().pending).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(scheduler.getSnapshot().running).toBe(0)
      expect((await observed).code).toBe('ERR_REQUEST_TIMEOUT')
    } finally {
      pause.resolve()
      tail.resolve()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it('Q8：逻辑超时摘指纹但真实责任完成前不复用槽，释放幂等', async () => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100 })
    const entered = createDeferred<void>()
    const tail = createDeferred<void>()
    let release = () => {}
    const execution = scheduler.submit('responsible', async () => {
      release = beginTaskResponsibility()
      entered.resolve()
      await tail.promise
    })
    const observed = execution.catch(error => error)
    const next = vi.fn(async () => 'next')
    try {
      await entered.promise
      const queued = scheduler.submitMedia('media-next', next, 'q8:push:douyin')
      await vi.advanceTimersByTimeAsync(100)
      expect((await observed).code).toBe('ERR_REQUEST_TIMEOUT')
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, pending: 1, queued: 1 })
      expect(next).not.toHaveBeenCalled()
      release()
      release()
      expect(await queued).toBe('next')
      expect(scheduler.getSnapshot().running).toBe(0)
    } finally {
      release()
      tail.resolve()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it('Q8：直接媒体不建总截止，与解析共用满队去重和容量', async () => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100, maxQueued: 1 })
    const entered = createDeferred<void>()
    const gate = createDeferred<string>()
    const execution = scheduler.submitMedia('media-running', async () => {
      entered.resolve()
      return await gate.promise
    }, 'q8:push:douyin')
    try {
      await entered.promise
      const queued = scheduler.submit('parse-queued', async () => 'parse')
      expect(scheduler.submit('parse-queued', async () => 'duplicate')).toBe(queued)
      await expect(scheduler.submitMedia('full', async () => 'no')).rejects.toMatchObject({ scope: 'global' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(scheduler.getSnapshot().running).toBe(1)
      gate.resolve('media')
      expect(await execution).toBe('media')
      expect(await queued).toBe('parse')
    } finally {
      gate.resolve('media')
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it('S1-T06：拒绝非法值与重复登记，较短未来值消耗机会但不缩短期限', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    const entered = createDeferred<void>()
    const gate = createDeferred<void>()
    let registerDeadline: (deadlineAt: number) => boolean = () => false
    const scheduler = new ParseScheduler({ timeoutMs: 100, allowDeadlineRegistration: true })
    const execution = scheduler.submit('short-registration', (_signal, register) => {
      registerDeadline = register ?? (() => false)
      entered.resolve()
      return gate.promise
    })
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      for (const invalid of [Number.NaN, Infinity, -Infinity, 999, 1_000]) {
        expect(registerDeadline(invalid)).toBe(false)
      }
      expect(registerDeadline(1_050)).toBe(true)
      expect(registerDeadline(2_000)).toBe(false)
      await vi.advanceTimersByTimeAsync(99)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, pending: 1 })
      await vi.advanceTimersByTimeAsync(1)
      expect(await observed).toMatchObject({ code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 100 })
      expect(registerDeadline(2_000)).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      gate.resolve()
      await Promise.allSettled([gate.promise, execution, observed])
      vi.useRealTimers()
    }
  })

  it('S1-T06：绝对时间已到但timer尚未执行，登记仍失败并取消任务', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const entered = createDeferred<void>()
    const gate = createDeferred<void>()
    let signal: AbortSignal | undefined
    let registerDeadline: (deadlineAt: number) => boolean = () => false
    const scheduler = new ParseScheduler({ timeoutMs: 50, allowDeadlineRegistration: true })
    const execution = scheduler.submit('expired-registration', (received, register) => {
      signal = received
      registerDeadline = register ?? (() => false)
      entered.resolve()
      return gate.promise
    })
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      vi.setSystemTime(50)
      expect(registerDeadline(1_000)).toBe(false)
      expect(await observed).toMatchObject({ code: 'ERR_REQUEST_TIMEOUT' })
      expect(signal?.aborted).toBe(true)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, pending: 0 })
    } finally {
      gate.resolve()
      await Promise.allSettled([gate.promise, execution, observed])
      vi.useRealTimers()
    }
  })

  it.each([
    { outcome: 'resolve', allowDeadlineRegistration: true },
    { outcome: 'reject', allowDeadlineRegistration: true },
    { outcome: 'resolve', allowDeadlineRegistration: false },
    { outcome: 'reject', allowDeadlineRegistration: false }
  ])('S1-T06：任务$outcome时先检查绝对截止，迟到结算只释放一次，登记=$allowDeadlineRegistration', async ({ outcome, allowDeadlineRegistration }) => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const entered = createDeferred<void>()
    const gate = createDeferred<void>()
    const events: ParseSchedulerStateEvent[] = []
    let signal: AbortSignal | undefined
    const scheduler = new ParseScheduler({
      timeoutMs: 50,
      allowDeadlineRegistration,
      onState: event => events.push(event)
    })
    const execution = scheduler.submit('expired-result', received => {
      signal = received
      entered.resolve()
      return gate.promise
    })
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      vi.setSystemTime(50)
      if (outcome === 'resolve') gate.resolve()
      else gate.reject(new Error('late rejection'))
      expect(await observed).toMatchObject({ code: 'ERR_REQUEST_TIMEOUT' })
      if (allowDeadlineRegistration) expect(signal?.aborted).toBe(true)
      expect(events.map(event => event.state)).toEqual(['queued', 'running', 'failed'])
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, pending: 0 })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      gate.resolve()
      await Promise.allSettled([gate.promise, execution, observed])
      vi.useRealTimers()
    }
  })

  it.each(['resolve', 'reject'] as const)('S1-T06：任务%s终态后不能登记或再次启动', async outcome => {
    const entered = createDeferred<void>()
    const gate = createDeferred<string>()
    let registerDeadline: (deadlineAt: number) => boolean = () => false
    const scheduler = new ParseScheduler({ allowDeadlineRegistration: true })
    const failure = new Error('task failure')
    const task = vi.fn((_signal: AbortSignal, register?: (deadlineAt: number) => boolean) => {
      registerDeadline = register ?? (() => false)
      entered.resolve()
      return gate.promise
    })
    const execution = scheduler.submit('terminal-registration', task)
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      if (outcome === 'resolve') gate.resolve('done')
      else gate.reject(failure)
      expect(await observed).toBe(outcome === 'resolve' ? 'done' : failure)
      expect(registerDeadline(Date.now() + 100_000)).toBe(false)
      expect(task).toHaveBeenCalledTimes(1)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, pending: 0 })
    } finally {
      gate.resolve('cleanup')
      await Promise.allSettled([gate.promise, execution, observed])
    }
  })

  it('S1-T06：排队时间不占运行期限', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const firstEntered = createDeferred<void>()
    const secondEntered = createDeferred<void>()
    const firstGate = createDeferred<void>()
    const secondGate = createDeferred<void>()
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 50, allowDeadlineRegistration: true })
    const first = scheduler.submit('first-deadline', () => {
      firstEntered.resolve()
      return firstGate.promise
    })
    const second = scheduler.submit('queued-deadline', () => {
      secondEntered.resolve()
      return secondGate.promise
    })
    const observed = second.catch(error => error)
    try {
      await firstEntered.promise
      await vi.advanceTimersByTimeAsync(49)
      firstGate.resolve()
      await first
      await secondEntered.promise
      await vi.advanceTimersByTimeAsync(49)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 0, pending: 1 })
      await vi.advanceTimersByTimeAsync(1)
      expect(await observed).toMatchObject({ code: 'ERR_REQUEST_TIMEOUT' })
    } finally {
      firstGate.resolve()
      secondGate.resolve()
      await Promise.allSettled([firstGate.promise, secondGate.promise, first, second, observed])
      vi.useRealTimers()
    }
  })

  it.each(['resolve', 'reject'] as const)('S1-T05：前置耗时后登记长截止，跨原期限仍占一个并发位，迟到%s不改终态', async outcome => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const entered = createDeferred<void>()
    const gate = createDeferred<string>()
    const events: ParseSchedulerStateEvent[] = []
    let registerDeadline: ((deadlineAt: number) => boolean) | undefined
    let signal: AbortSignal | undefined
    const options = { concurrency: 1, timeoutMs: 720_000, allowDeadlineRegistration: true }
    const scheduler = new ParseScheduler({ ...options, onState: event => events.push(event) })
    const task = vi.fn((received: AbortSignal, register?: (deadlineAt: number) => boolean) => {
      signal = received
      registerDeadline = register
      entered.resolve()
      return gate.promise
    })
    const execution = scheduler.submit('long-work', task)
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(100_000)
      const accepted = registerDeadline?.(1_000_000)
      await vi.advanceTimersByTimeAsync(620_000)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, pending: 1 })
      expect(accepted).toBe(true)
      expect(scheduler.submit('long-work', () => 'duplicate')).toBe(execution)
      expect(task).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(279_999)
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await observed).toMatchObject({ code: 'ERR_REQUEST_TIMEOUT' })
      expect(signal?.aborted).toBe(true)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, pending: 0 })
      if (outcome === 'resolve') gate.resolve('late')
      else gate.reject(new Error('late task rejection'))
      await Promise.allSettled([gate.promise])
      await vi.advanceTimersByTimeAsync(0)
      expect(events.filter(event => event.state === 'failed')).toHaveLength(1)
      expect(events.filter(event => event.state === 'succeeded')).toHaveLength(0)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, pending: 0 })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      gate.resolve('cleanup')
      await Promise.allSettled([gate.promise, execution, observed])
      vi.useRealTimers()
    }
  })

  it('enforces bounded concurrency and starts queued tasks in FIFO order', async () => {
    const scheduler = new ParseScheduler({ concurrency: 2 })
    const firstGate = createDeferred<string>()
    const secondGate = createDeferred<string>()
    const thirdGate = createDeferred<string>()
    const fourthGate = createDeferred<string>()
    const starts: string[] = []
    let running = 0
    let maxRunning = 0

    const submit = (fingerprint: string, gate: Deferred<string>): Promise<string> => (
      scheduler.submit(fingerprint, async () => {
        starts.push(fingerprint)
        running += 1
        maxRunning = Math.max(maxRunning, running)
        try {
          return await gate.promise
        } finally {
          running -= 1
        }
      })
    )

    const first = submit('first', firstGate)
    const second = submit('second', secondGate)
    const third = submit('third', thirdGate)
    const fourth = submit('fourth', fourthGate)

    await waitForCondition(() => starts.length === 2)
    expect(scheduler.getSnapshot()).toEqual({
      concurrency: 2,
      running: 2,
      queued: 2,
      pending: 4
    })

    secondGate.resolve('second-result')
    await expect(second).resolves.toBe('second-result')
    await waitForCondition(() => starts.length === 3)
    expect(starts).toEqual(['first', 'second', 'third'])

    firstGate.resolve('first-result')
    await expect(first).resolves.toBe('first-result')
    await waitForCondition(() => starts.length === 4)
    expect(starts).toEqual(['first', 'second', 'third', 'fourth'])

    thirdGate.resolve('third-result')
    fourthGate.resolve('fourth-result')
    await expect(Promise.all([third, fourth])).resolves.toEqual([
      'third-result',
      'fourth-result'
    ])

    expect(maxRunning).toBe(2)
    expect(scheduler.getSnapshot()).toEqual({
      concurrency: 2,
      running: 0,
      queued: 0,
      pending: 0
    })
  })

  it('times out a permanently pending task and releases its slot for queued work', async () => {
    vi.useFakeTimers()
    const stuckGate = createDeferred<void>()
    const starts: string[] = []
    const scheduler = new ParseScheduler({
      concurrency: 1,
      timeoutMs: 50
    })
    const stuck = scheduler.submit('stuck-link', async () => {
      starts.push('stuck-link')
      await stuckGate.promise
    })
    const next = scheduler.submit('next-link', () => {
      starts.push('next-link')
      return 'next-result'
    })
    const stuckAssertion = expect(stuck).rejects.toMatchObject({
      name: 'RequestTimeoutError',
      code: 'ERR_REQUEST_TIMEOUT',
      timeoutMs: 50
    })

    try {
      await waitForCondition(() => starts.length === 1)
      expect(starts).toEqual(['stuck-link'])

      await vi.advanceTimersByTimeAsync(50)
      await waitForCondition(() => starts.length === 2)

      expect(starts).toEqual(['stuck-link', 'next-link'])
      await stuckAssertion
      await expect(next).resolves.toBe('next-result')
      expect(scheduler.getSnapshot()).toMatchObject({
        running: 0,
        queued: 0,
        pending: 0
      })
    } finally {
      stuckGate.resolve()
      await Promise.allSettled([stuck, next])
      vi.useRealTimers()
    }
  })

  it('deduplicates queued and running fingerprints onto the exact same promise', async () => {
    const events: ParseSchedulerStateEvent[] = []
    const scheduler = new ParseScheduler({
      concurrency: 1,
      onState: event => events.push(event)
    })
    const blockerGate = createDeferred<void>()
    const parseGate = createDeferred<string>()
    let executions = 0

    const blocker = scheduler.submit('blocker', () => blockerGate.promise)
    const original = scheduler.submit('same-link', async () => {
      executions += 1
      return await parseGate.promise
    })
    const queuedDuplicate = scheduler.submit('same-link', () => 'must-not-run')

    expect(queuedDuplicate).toBe(original)
    expect(events
      .filter(event => event.fingerprint === 'same-link')
      .map(event => event.state)
    ).toEqual(['queued', 'deduplicated'])

    blockerGate.resolve()
    await blocker
    await waitForCondition(() => executions === 1)

    expect(executions).toBe(1)
    const runningDuplicate = scheduler.submit('same-link', () => 'must-not-run')
    expect(runningDuplicate).toBe(original)

    parseGate.resolve('shared-result')
    await expect(Promise.all([
      original,
      queuedDuplicate,
      runningDuplicate
    ])).resolves.toEqual([
      'shared-result',
      'shared-result',
      'shared-result'
    ])

    expect(events
      .filter(event => event.fingerprint === 'same-link')
      .map(event => event.state)
    ).toEqual([
      'queued',
      'deduplicated',
      'running',
      'deduplicated',
      'succeeded'
    ])
    expect(events).toContainEqual(expect.objectContaining({
      fingerprint: 'same-link',
      state: 'succeeded',
      result: 'shared-result'
    }))

    const afterCleanup = scheduler.submit('same-link', () => {
      executions += 1
      return 'fresh-result'
    })

    expect(afterCleanup).not.toBe(original)
    await expect(afterCleanup).resolves.toBe('fresh-result')
    expect(executions).toBe(2)
  })

  it('continues with the next queued task after a task fails', async () => {
    const events: ParseSchedulerStateEvent[] = []
    const scheduler = new ParseScheduler({
      concurrency: 1,
      onState: event => events.push(event)
    })
    const starts: string[] = []
    const failure = new Error('parse failed')

    const failed = scheduler.submit('failed-link', () => {
      starts.push('failed-link')
      throw failure
    })
    const failedAssertion = expect(failed).rejects.toBe(failure)
    const succeeded = scheduler.submit('next-link', () => {
      starts.push('next-link')
      return 'ok'
    })

    await failedAssertion
    await expect(succeeded).resolves.toBe('ok')

    expect(starts).toEqual(['failed-link', 'next-link'])
    expect(events).toContainEqual(expect.objectContaining({
      fingerprint: 'failed-link',
      state: 'failed',
      error: failure
    }))
    expect(events).toContainEqual(expect.objectContaining({
      fingerprint: 'next-link',
      state: 'succeeded',
      result: 'ok'
    }))
    expect(scheduler.getSnapshot()).toMatchObject({
      running: 0,
      queued: 0,
      pending: 0
    })
  })

  it('rejects invalid concurrency limits', () => {
    expect(() => new ParseScheduler({ concurrency: 0 })).toThrow(RangeError)
    expect(() => new ParseScheduler({ concurrency: 1.5 })).toThrow(RangeError)
  })

  it('函数形态每次派发都重读上限：调高后，下一个任务结束时按新上限补满', async () => {
    let limit = 1
    const scheduler = new ParseScheduler({ concurrency: () => limit })
    const gates = [createDeferred<string>(), createDeferred<string>(), createDeferred<string>()]
    const starts: number[] = []
    const tasks = gates.map((gate, index) => scheduler.submit(`hot-${index}`, async () => {
      starts.push(index)
      return await gate.promise
    }))

    try {
      await waitForCondition(() => starts.length === 1)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 2 })

      limit = 3
      gates[0].resolve('first')
      await expect(tasks[0]).resolves.toBe('first')
      // succeed 里的 drain 同步补位，await 回来时已经补完；只在构造期读一次上限的话这里只补一个
      expect(scheduler.getSnapshot().running).toBe(2)
      expect(scheduler.getSnapshot().queued).toBe(0)
      await waitForCondition(() => starts.length === 3)
      expect(starts).toEqual([0, 1, 2])
    } finally {
      for (const gate of gates) gate.resolve('cleanup')
      await Promise.allSettled(tasks)
    }
  })

  // 'x' 模拟 JS 侧或 yaml 读出来的非数字；先落到 unknown 再单层断言，免得写成双重断言
  const nonNumber: unknown = 'x'
  it.each<[string, () => number]>([
    ['0', () => 0],
    ['NaN', () => Number.NaN],
    ['字符串 x', () => nonNumber as number],
    ['抛错', () => { throw new Error('config read failed') }]
  ])('函数形态返回 %s 时按默认并发 2 跑，不抛', async (_label, concurrency) => {
    const scheduler = new ParseScheduler({ concurrency })
    const gates = [createDeferred<string>(), createDeferred<string>(), createDeferred<string>()]
    const tasks: Array<Promise<string>> = []

    try {
      expect(() => {
        gates.forEach((gate, index) => tasks.push(scheduler.submit(`fallback-${index}`, () => gate.promise)))
      }).not.toThrow()
      expect(scheduler.getSnapshot()).toEqual({ concurrency: 2, running: 2, queued: 1, pending: 3 })

      gates.forEach((gate, index) => gate.resolve(`ok-${index}`))
      await expect(Promise.all(tasks)).resolves.toEqual(['ok-0', 'ok-1', 'ok-2'])
    } finally {
      for (const gate of gates) gate.resolve('cleanup')
      await Promise.allSettled(tasks)
    }
  })

  it('getSnapshot 报的是函数此刻的值，不是构造期的', () => {
    let limit = 4
    const scheduler = new ParseScheduler({ concurrency: () => limit })
    expect(scheduler.getSnapshot().concurrency).toBe(4)

    limit = 1
    expect(scheduler.getSnapshot().concurrency).toBe(1)

    limit = 0
    expect(scheduler.getSnapshot().concurrency).toBe(2)
  })

  it('limits only queued work to the default global capacity', async () => {
    const scheduler = new ParseScheduler({ concurrency: 1 })
    const runningGate = createDeferred<void>()
    const running = scheduler.submit('running', () => runningGate.promise)
    const tracked: Array<Promise<unknown>> = [running]

    try {
      await waitForCondition(() => scheduler.getSnapshot().running === 1)
      const queued = Array.from({ length: 10 }, (_, index) => (
        scheduler.submit(`queued-${index}`, () => index)
      ))
      tracked.push(...queued)
      const rejected = scheduler.submit('over-global-limit', () => 'must-not-run')

      await expect(rejected).rejects.toMatchObject({
        name: 'ParseQueueCapacityError',
        code: 'ERR_PARSE_QUEUE_CAPACITY',
        scope: 'global',
        limit: 10
      })
      expect(scheduler.getSnapshot()).toEqual({
        concurrency: 1,
        running: 1,
        queued: 10,
        pending: 11
      })

      runningGate.resolve()
      await expect(running).resolves.toBeUndefined()
      await expect(Promise.all(queued)).resolves.toEqual(
        Array.from({ length: 10 }, (_, index) => index)
      )
    } finally {
      runningGate.resolve()
      await Promise.allSettled(tracked)
    }
  })

  it('limits queued work per normalized owner without counting running work', async () => {
    const scheduler = new ParseScheduler({ concurrency: 1 })
    const runningGate = createDeferred<void>()
    const running = scheduler.submit('running', () => runningGate.promise, 'owner-a')
    const tracked: Array<Promise<unknown>> = [running]

    try {
      await waitForCondition(() => scheduler.getSnapshot().running === 1)
      const ownerA = Array.from({ length: 3 }, (_, index) => (
        scheduler.submit(`owner-a-${index}`, () => index, 'owner-a')
      ))
      const ownerARejected = scheduler.submit('owner-a-over-limit', () => -1, 'owner-a')
      const ownerB = scheduler.submit('owner-b', () => 'b', 'owner-b')
      const ownerMissing = scheduler.submit('owner-missing', () => 'missing')
      const ownerEmpty = scheduler.submit('owner-empty', () => 'empty', '')
      tracked.push(...ownerA, ownerARejected, ownerB, ownerMissing, ownerEmpty)

      await expect(ownerARejected).rejects.toMatchObject({
        name: 'ParseQueueCapacityError',
        code: 'ERR_PARSE_QUEUE_CAPACITY',
        scope: 'owner',
        limit: 3
      })
      expect(scheduler.getSnapshot()).toEqual({
        concurrency: 1,
        running: 1,
        queued: 6,
        pending: 7
      })

      runningGate.resolve()
      await expect(running).resolves.toBeUndefined()
      await expect(Promise.all([...ownerA, ownerB, ownerMissing, ownerEmpty])).resolves.toEqual([
        0, 1, 2, 'b', 'missing', 'empty'
      ])
    } finally {
      runningGate.resolve()
      await Promise.allSettled(tracked)
    }
  })

  it('does not enable owner capacity for missing or blank owners', async () => {
    const scheduler = new ParseScheduler({ concurrency: 1, maxQueuedPerOwner: 0 })
    const gate = createDeferred<void>()
    const running = scheduler.submit('running', () => gate.promise)
    running.catch(() => {})

    try {
      await waitForCondition(() => scheduler.getSnapshot().running === 1)
      const missingOwner = scheduler.submit('missing-owner', () => 'missing')
      const blankOwner = scheduler.submit('blank-owner', () => 'blank', '   ')
      const realOwner = scheduler.submit('real-owner', () => 'must-not-run', 'owner')

      await expect(realOwner).rejects.toMatchObject({ scope: 'owner', limit: 0 })
      gate.resolve()
      await expect(running).resolves.toBeUndefined()
      await expect(Promise.all([missingOwner, blankOwner])).resolves.toEqual(['missing', 'blank'])
    } finally {
      gate.resolve()
      await Promise.allSettled([running])
    }
  })

  it('deduplicates before capacity checks and does not include owner in the fingerprint', async () => {
    const scheduler = new ParseScheduler({ concurrency: 1 })
    const runningGate = createDeferred<void>()
    const running = scheduler.submit('running', () => runningGate.promise)
    const tracked: Array<Promise<unknown>> = [running]

    try {
      await waitForCondition(() => scheduler.getSnapshot().running === 1)
      const original = scheduler.submit('shared', () => 'shared-result', 'owner-a')
      const queued = Array.from({ length: 9 }, (_, index) => (
        scheduler.submit(`queued-${index}`, () => index)
      ))
      const duplicate = scheduler.submit('shared', () => 'must-not-run', 'owner-b')
      tracked.push(original, duplicate, ...queued)

      expect(duplicate).toBe(original)
      expect(scheduler.getSnapshot()).toEqual({
        concurrency: 1,
        running: 1,
        queued: 10,
        pending: 11
      })

      runningGate.resolve()
      await expect(running).resolves.toBeUndefined()
      await expect(Promise.all([original, duplicate, ...queued])).resolves.toEqual([
        'shared-result', 'shared-result', ...Array.from({ length: 9 }, (_, index) => index)
      ])
    } finally {
      runningGate.resolve()
      await Promise.allSettled(tracked)
    }
  })

  it('decrements owner queued count as soon as work shifts to running', async () => {
    const scheduler = new ParseScheduler({ concurrency: 1 })
    const firstGate = createDeferred<void>()
    const secondGate = createDeferred<void>()
    const first = scheduler.submit('first', () => firstGate.promise)
    const second = scheduler.submit('second', () => secondGate.promise, 42)
    const waiting = [0, 1].map(index => scheduler.submit(`waiting-${index}`, () => index, '42'))
    const tracked: Array<Promise<unknown>> = [first, second, ...waiting]

    try {
      await waitForCondition(() => scheduler.getSnapshot().running === 1)
      firstGate.resolve()
      await expect(first).resolves.toBeUndefined()
      await waitForCondition(() => scheduler.getSnapshot().running === 1 && scheduler.getSnapshot().queued === 2)

      const replacement = scheduler.submit('replacement', () => 'replacement', 42)
      tracked.push(replacement)
      expect(scheduler.getSnapshot()).toEqual({
        concurrency: 1,
        running: 1,
        queued: 3,
        pending: 4
      })

      secondGate.resolve()
      await expect(second).resolves.toBeUndefined()
      await expect(Promise.all([...waiting, replacement])).resolves.toEqual([0, 1, 'replacement'])
    } finally {
      firstGate.resolve()
      secondGate.resolve()
      await Promise.allSettled(tracked)
    }
  })

  it('returns a typed capacity error instance', async () => {
    const scheduler = new ParseScheduler({ concurrency: 1, maxQueued: 1 })
    const gate = createDeferred<void>()
    const running = scheduler.submit('running', () => gate.promise)
    const tracked: Array<Promise<unknown>> = [running]

    try {
      await waitForCondition(() => scheduler.getSnapshot().running === 1)
      const queued = scheduler.submit('queued', () => undefined)
      const rejected = scheduler.submit('rejected', () => undefined)
      tracked.push(queued, rejected)

      await expect(rejected).rejects.toBeInstanceOf(ParseQueueCapacityError)
      gate.resolve()
      await Promise.all([running, queued])
    } finally {
      gate.resolve()
      await Promise.allSettled(tracked)
    }
  })

  it('rejects invalid queue limits', () => {
    expect(() => new ParseScheduler({ maxQueued: -1 })).toThrow(RangeError)
    expect(() => new ParseScheduler({ maxQueuedPerOwner: 1.5 })).toThrow(RangeError)
  })

  it('把 guard 的取消信号交到任务手里，超时后任务侧看得见 aborted', async () => {
    vi.useFakeTimers()
    const stuckGate = createDeferred<void>()
    let observed: AbortSignal | undefined
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 50 })
    const stuck = scheduler.submit('stuck-link', async signal => {
      observed = signal
      await stuckGate.promise
    })
    const stuckAssertion = expect(stuck).rejects.toMatchObject({
      code: 'ERR_REQUEST_TIMEOUT'
    })

    try {
      await waitForCondition(() => observed !== undefined)
      // 任务一开始就该拿到一个还没触发的信号，而不是 undefined。
      expect(observed).toBeInstanceOf(AbortSignal)
      expect(observed?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(50)
      await stuckAssertion

      // 超时不只是让外面的 Promise reject：任务侧必须真的被通知到，
      // 否则它会带着连接和内存一路跑到底。
      expect(observed?.aborted).toBe(true)
    } finally {
      stuckGate.resolve()
      await Promise.allSettled([stuck])
      vi.useRealTimers()
    }
  })
})
