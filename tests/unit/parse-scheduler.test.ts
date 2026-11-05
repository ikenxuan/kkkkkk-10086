import { describe, expect, it, vi } from 'vitest'

import {
  ParseQueueCapacityError,
  ParseScheduler,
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
