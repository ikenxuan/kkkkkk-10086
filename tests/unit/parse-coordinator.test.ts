import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { MAX_MEDIA_TASK_TIMEOUT_MS } from '../../src/module/utils/parse/media-tasks'
import {
  acquireDownloadSlot,
  getCurrentDownloadBucket,
  resetDownloadBudget,
  setDownloadBudgetLimitResolver
} from '../../src/module/utils/Network/DownloadBudget'
import {
  DEFAULT_PARSE_TIMEOUT_MS,
  ParseCoordinator,
  createParseFingerprint,
  type ParseJobIdentity,
  type ParseReactionPort,
  type ParseReactionState
} from '../../src/module/utils/parse/ParseCoordinator'
import {
  isParseSucceeded,
  isParseUnresolved,
  parseSucceeded,
  parseUnresolved,
  type ParseAttempt,
  type ParseSucceeded
} from '../../src/module/utils/parse/parse-outcome'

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

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

const workIdentity = (
  workId: string,
  scope: ParseJobIdentity['scope'] = { type: 'group', id: '10001' }
): ParseJobIdentity => ({
  platform: 'douyin',
  target: { type: 'work-id', value: workId },
  scope
})

const createReactionRecorder = (): {
  port: ParseReactionPort
  states: ParseReactionState[]
} => {
  const states: ParseReactionState[] = []
  return {
    port: {
      setState: state => {
        states.push(state)
      }
    },
    states
  }
}

describe('parse outcome', () => {
  it('accepts only explicit succeeded and unresolved markers', () => {
    expect(parseSucceeded()).toEqual({ outcome: 'succeeded', value: undefined })
    expect(parseSucceeded('parsed')).toEqual({ outcome: 'succeeded', value: 'parsed' })
    expect(parseUnresolved('not found')).toEqual({ outcome: 'unresolved', reason: 'not found' })

    expect(isParseSucceeded(parseSucceeded('parsed'))).toBe(true)
    expect(isParseUnresolved(parseUnresolved('not found'))).toBe(true)
    for (const value of [true, undefined, {}, { outcome: 'succeeded' }, { outcome: 'unresolved' }]) {
      expect(isParseSucceeded(value)).toBe(false)
      expect(isParseUnresolved(value)).toBe(false)
    }
  })

  it('keeps the value key on the bare form so isParseSucceeded still matches it', () => {
    const bare = parseSucceeded()
    expect(Object.hasOwn(bare, 'value')).toBe(true)
    expect(isParseSucceeded(bare)).toBe(true)

    const payload = { id: 'note-1' }
    expect(parseSucceeded(payload).value).toBe(payload)
  })

  it('infers a precise value type per overload instead of T | undefined', () => {
    const payload = { id: 'note-1' }
    expectTypeOf(parseSucceeded(payload)).toEqualTypeOf<ParseSucceeded<typeof payload>>()
    expectTypeOf(parseSucceeded(payload).value).not.toEqualTypeOf<typeof payload | undefined>()
    expectTypeOf(parseSucceeded()).toEqualTypeOf<ParseSucceeded<void>>()

    const attempt: ParseAttempt<typeof payload> = parseSucceeded(payload)
    expect(attempt.outcome).toBe('succeeded')
  })
})

describe('createParseFingerprint', () => {
  it('normalizes platform, URL syntax, query order, fragments, and scope IDs', () => {
    const first = createParseFingerprint({
      platform: ' DouYin ',
      target: {
        type: 'url',
        value: 'HTTPS://WWW.DOUYIN.COM:443/video/123?z=9&a=1#share'
      },
      scope: { type: 'group', id: ' 10001 ' }
    })
    const second = createParseFingerprint({
      platform: 'douyin',
      target: {
        type: 'url',
        value: 'https://www.douyin.com/video/123?a=1&z=9'
      },
      scope: { type: 'group', id: 10001 }
    })

    expect(first).toBe(second)
    expect(first).toMatch(/^parse:v1:/)
  })

  it('trims work IDs but preserves meaningful case and isolates scope and target kinds', () => {
    const base = createParseFingerprint({
      platform: ' BILIBILI ',
      target: { type: 'work-id', value: ' BV1AbC ' },
      scope: { type: 'private', id: '42' }
    })

    expect(base).toBe(createParseFingerprint({
      platform: 'bilibili',
      target: { type: 'work-id', value: 'BV1AbC' },
      scope: { type: 'private', id: 42 }
    }))
    expect(base).not.toBe(createParseFingerprint({
      platform: 'bilibili',
      target: { type: 'work-id', value: 'bv1abc' },
      scope: { type: 'private', id: 42 }
    }))
    expect(base).not.toBe(createParseFingerprint({
      platform: 'bilibili',
      target: { type: 'url', value: 'https://example.com/BV1AbC' },
      scope: { type: 'private', id: 42 }
    }))
    expect(base).not.toBe(createParseFingerprint({
      platform: 'bilibili',
      target: { type: 'work-id', value: 'BV1AbC' },
      scope: { type: 'group', id: 42 }
    }))
  })

  it('ignores admission owner when creating a fingerprint', () => {
    const base = workIdentity('same-work')

    expect(createParseFingerprint({ ...base, owner: 'user-a' })).toBe(
      createParseFingerprint({ ...base, owner: 'user-b' })
    )
  })

  it('rejects empty identity components and non-HTTP URL targets', () => {
    expect(() => createParseFingerprint({
      platform: ' ',
      target: { type: 'work-id', value: '123' },
      scope: { type: 'group', id: '1' }
    })).toThrow(TypeError)
    expect(() => createParseFingerprint({
      platform: 'douyin',
      target: { type: 'work-id', value: ' ' },
      scope: { type: 'group', id: '1' }
    })).toThrow(TypeError)
    expect(() => createParseFingerprint({
      platform: 'douyin',
      target: { type: 'url', value: 'file:///tmp/video' },
      scope: { type: 'group', id: '1' }
    })).toThrow(TypeError)
    expect(() => createParseFingerprint({
      platform: 'douyin',
      target: { type: 'work-id', value: '123' },
      scope: { type: 'private', id: ' ' }
    })).toThrow(TypeError)
  })
})

describe('ParseCoordinator', () => {
  it('deduplicates the same fingerprint across different admission owners', async () => {
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const gate = createDeferred<string>()
    const winnerReaction = createReactionRecorder()
    const duplicateReaction = createReactionRecorder()
    const identity = workIdentity('owner-neutral')
    const winnerTask = vi.fn(async () => parseSucceeded(await gate.promise))
    const duplicateTask = vi.fn(() => parseSucceeded('must-not-run'))

    const winner = coordinator.submit({ ...identity, owner: 'user-a' }, winnerTask, winnerReaction.port)
    await flushMicrotasks()
    const duplicate = coordinator.submit({ ...identity, owner: 'user-b' }, duplicateTask, duplicateReaction.port)

    try {
      expect(duplicate).toBe(winner)
      expect(winnerTask).toHaveBeenCalledTimes(1)
      expect(duplicateTask).not.toHaveBeenCalled()
      expect(winnerReaction.states).toEqual(['queued', 'processing'])
      expect(duplicateReaction.states).toEqual([])
    } finally {
      gate.resolve('parsed')
      await Promise.allSettled([winner, duplicate])
    }

    expect(winnerReaction.states).toEqual(['queued', 'processing', 'succeeded'])
    expect(duplicateReaction.states).toEqual([])
  })

  it.each<[string, unknown]>([
    ['true', true],
    ['undefined', undefined],
    ['an unmarked object', { parsed: true }]
  ])('marks an ordinary %s resolution as failed', async (_label, value) => {
    const coordinator = new ParseCoordinator()
    const reaction = createReactionRecorder()

    await expect(coordinator.submit(
      workIdentity(`ordinary-${String(_label)}`),
      // 故意越过静态契约：这条守的是运行期对非显式 outcome 的拒绝
      () => value as ParseAttempt<unknown>,
      reaction.port
    )).rejects.toBeInstanceOf(TypeError)
    expect(reaction.states).toEqual(['queued', 'processing', 'failed'])
  })

  it('unwraps an explicit success marker and reports succeeded', async () => {
    const coordinator = new ParseCoordinator()
    const reaction = createReactionRecorder()

    await expect(coordinator.submit(
      workIdentity('explicit-success'),
      () => parseSucceeded('parsed'),
      reaction.port
    )).resolves.toBe('parsed')
    expect(reaction.states).toEqual(['queued', 'processing', 'succeeded'])
  })

  it('turns an explicit unresolved marker into the existing unresolved signal', async () => {
    const coordinator = new ParseCoordinator()
    const reaction = createReactionRecorder()

    await expect(coordinator.submit(
      workIdentity('explicit-unresolved'),
      () => parseUnresolved('no supported content'),
      reaction.port
    )).rejects.toMatchObject({
      name: 'ParseUnresolvedSignal',
      unresolved: parseUnresolved('no supported content')
    })
    expect(reaction.states).toEqual(['queued', 'processing', 'failed'])
  })

  it('shares the exact result promise and lets only the winning submission react', async () => {
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const gate = createDeferred<string>()
    const winnerReaction = createReactionRecorder()
    const duplicateReaction = createReactionRecorder()
    const winnerTask = vi.fn(async () => parseSucceeded(await gate.promise))
    const duplicateTask = vi.fn(() => parseSucceeded('must-not-run'))
    const identity = workIdentity('7345')

    const winner = coordinator.submit(identity, winnerTask, winnerReaction.port)
    await flushMicrotasks()
    const duplicate = coordinator.submit(identity, duplicateTask, duplicateReaction.port)

    try {
      expect(duplicate).toBe(winner)
      expect(winnerTask).toHaveBeenCalledTimes(1)
      expect(duplicateTask).not.toHaveBeenCalled()
      expect(winnerReaction.states).toEqual(['queued', 'processing'])
      expect(duplicateReaction.states).toEqual([])

      gate.resolve('parsed')
      await expect(Promise.all([winner, duplicate])).resolves.toEqual([
        'parsed',
        'parsed'
      ])
    } finally {
      gate.resolve('parsed')
      await Promise.allSettled([winner, duplicate])
    }

    expect(winnerReaction.states).toEqual(['queued', 'processing', 'succeeded'])
    expect(duplicateReaction.states).toEqual([])
  })

  it('deduplicates while queued without emitting a second queued or processing reaction', async () => {
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const blockerGate = createDeferred<void>()
    const parseGate = createDeferred<string>()
    const winnerReaction = createReactionRecorder()
    const duplicateReaction = createReactionRecorder()
    const blocker = coordinator.submit(workIdentity('blocker'), async () => parseSucceeded(await blockerGate.promise))
    const identity = workIdentity('queued-work')
    const winner = coordinator.submit(identity, async () => parseSucceeded(await parseGate.promise), winnerReaction.port)
    const duplicate = coordinator.submit(identity, () => parseSucceeded('must-not-run'), duplicateReaction.port)

    try {
      expect(duplicate).toBe(winner)
      // 并发位被 blocker 占着，任务闭包还没跑：这一格反馈只能来自入队钩子。
      expect(winnerReaction.states).toEqual(['queued'])
      expect(duplicateReaction.states).toEqual([])

      blockerGate.resolve()
      await blocker
      await flushMicrotasks()
      expect(winnerReaction.states).toEqual(['queued', 'processing'])

      parseGate.resolve('ok')
      await expect(winner).resolves.toBe('ok')
    } finally {
      blockerGate.resolve()
      parseGate.resolve('ok')
      await Promise.allSettled([blocker, winner, duplicate])
    }

    expect(winnerReaction.states).toEqual(['queued', 'processing', 'succeeded'])
    expect(duplicateReaction.states).toEqual([])
  })

  it('marks only the winner as failed and preserves the original task error', async () => {
    const coordinator = new ParseCoordinator()
    const reaction = createReactionRecorder()
    const failure = new Error('parse failed')

    const result = coordinator.submit(
      workIdentity('broken'),
      () => { throw failure },
      reaction.port
    )

    await expect(result).rejects.toBe(failure)
    expect(reaction.states).toEqual(['queued', 'processing', 'failed'])
  })

  it('silently isolates synchronous and asynchronous reaction failures from tasks and locks', async () => {
    const coordinator = new ParseCoordinator()
    let executions = 0
    const brokenReaction: ParseReactionPort = {
      setState: state => {
        // queued 是同步抛的那一格：它在调度器的入队钩子里，抛出去会让 submit 自己炸，
        // 任务已经进队列却没人拿得到它的 promise。
        if (state === 'queued' || state === 'processing') throw new Error('sync reaction failure')
        return Promise.reject(new Error('async reaction failure'))
      }
    }
    const identity = workIdentity('reaction-failure')

    await expect(coordinator.submit(identity, () => {
      executions += 1
      return parseSucceeded('first')
    }, brokenReaction)).resolves.toBe('first')
    await flushMicrotasks()

    await expect(coordinator.submit(identity, () => {
      executions += 1
      return parseSucceeded('second')
    }, brokenReaction)).resolves.toBe('second')
    await flushMicrotasks()

    expect(executions).toBe(2)
    expect(coordinator.getSnapshot()).toMatchObject({
      running: 0,
      queued: 0,
      pending: 0
    })
  })

  it('exposes only the four public scheduler counters', async () => {
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const gate = createDeferred<void>()
    const running = coordinator.submit(workIdentity('snapshot-running'), async () => parseSucceeded(await gate.promise))
    const queued = coordinator.submit(workIdentity('snapshot-queued'), () => parseSucceeded())

    try {
      await flushMicrotasks()
      expect(coordinator.getSnapshot()).toEqual({
        concurrency: 1,
        running: 1,
        queued: 1,
        pending: 2
      })
    } finally {
      gate.resolve()
      await Promise.allSettled([running, queued])
    }
  })

  it('works without a reaction port and delegates bounded FIFO scheduling', async () => {
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const firstGate = createDeferred<string>()
    const starts: string[] = []

    const first = coordinator.submit(workIdentity('first'), async () => {
      starts.push('first')
      return parseSucceeded(await firstGate.promise)
    })
    const second = coordinator.submit(workIdentity('second'), () => {
      starts.push('second')
      return parseSucceeded('second-result')
    })

    try {
      await flushMicrotasks()
      expect(starts).toEqual(['first'])
      expect(coordinator.getSnapshot()).toMatchObject({
        concurrency: 1,
        running: 1,
        queued: 1,
        pending: 2
      })

      firstGate.resolve('first-result')
      await expect(first).resolves.toBe('first-result')
      await expect(second).resolves.toBe('second-result')
    } finally {
      firstGate.resolve('first-result')
      await Promise.allSettled([first, second])
    }

    expect(starts).toEqual(['first', 'second'])
  })
})

describe('ParseCoordinator 解析预算', () => {
  it('默认预算严格大于最重的内层支线预算，两者不会赛跑', () => {
    // 这条钉的是关系而不是数字：外层守卫的职责是「内层所有支线都放弃之后才收尾」，
    // 一旦它小于等于 MAX_MEDIA_TASK_TIMEOUT_MS，外层就可能先炸，视频下载那 10 分钟
    // 预算永远用不到 —— 那正是这次要修的缺陷。
    expect(DEFAULT_PARSE_TIMEOUT_MS).toBeGreaterThan(MAX_MEDIA_TASK_TIMEOUT_MS)
  })

  it('内层支线跑满 10 分钟时外层还没放手', async () => {
    vi.useFakeTimers()
    const gate = createDeferred<string>()
    let settled = false
    // 不传 timeoutMs，走的就是线上 tools.ts 那个构造形状。
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const parse = coordinator.submit(workIdentity('slow-video'), async () => parseSucceeded(await gate.promise))
    parse.then(() => { settled = true }, () => { settled = true })

    try {
      await flushMicrotasks()

      // 走到视频下载支线自己的上限那一刻：内层刚好要放弃，外层必须还活着，
      // 否则用户看到的是「表情翻 ERROR，视频随后照样发出来」。
      await vi.advanceTimersByTimeAsync(MAX_MEDIA_TASK_TIMEOUT_MS)
      await flushMicrotasks()

      expect(settled).toBe(false)
    } finally {
      gate.resolve('done')
      await Promise.allSettled([parse])
      vi.useRealTimers()
    }
  })

  it('把取消信号从 guard 一路透传到 submit 的调用方', async () => {
    vi.useFakeTimers()
    const stuckGate = createDeferred<string>()
    let observed: AbortSignal | undefined
    const coordinator = new ParseCoordinator({ concurrency: 1, timeoutMs: 50 })
    const parse = coordinator.submit(workIdentity('stuck-work'), async signal => {
      observed = signal
      return parseSucceeded(await stuckGate.promise)
    })
    const assertion = expect(parse).rejects.toMatchObject({
      code: 'ERR_REQUEST_TIMEOUT'
    })

    try {
      await flushMicrotasks()
      expect(observed).toBeInstanceOf(AbortSignal)
      expect(observed?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(50)
      await flushMicrotasks()

      expect(observed?.aborted).toBe(true)
      await assertion
    } finally {
      stuckGate.resolve('late')
      await Promise.allSettled([parse])
      vi.useRealTimers()
    }
  })
})

describe('ParseCoordinator 下载桶上下文', () => {
  it('把 identity.platform 铺成下载桶，跨调度延迟与 await 都不丢', async () => {
    resetDownloadBudget()
    setDownloadBudgetLimitResolver(() => 4)
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const firstGate = createDeferred<string>()

    const observe = async (): Promise<{ inherited: string | undefined, slot: string }> => {
      await new Promise(resolve => setTimeout(resolve, 1))
      const slot = await acquireDownloadSlot()
      slot.release()
      return { inherited: getCurrentDownloadBucket(), slot: slot.bucket }
    }

    // 并发 1：第二个任务一定被排队、延后到另一个 tick 才启动。
    // 上下文如果套在 submit 外面，它就会落到 default 桶。
    const first = coordinator.submit(
      { platform: 'douyin', target: { type: 'work-id', value: 'first' }, scope: { type: 'group', id: '10001' } },
      async () => {
        await firstGate.promise
        return parseSucceeded(await observe())
      }
    )
    const second = coordinator.submit(
      { platform: 'bilibili', target: { type: 'work-id', value: 'second' }, scope: { type: 'group', id: '10001' } },
      async () => parseSucceeded(await observe())
    )

    try {
      await flushMicrotasks()
      firstGate.resolve('go')

      await expect(first).resolves.toEqual({ inherited: 'douyin', slot: 'douyin' })
      await expect(second).resolves.toEqual({ inherited: 'bilibili', slot: 'bilibili' })
      // 上下文只在任务内部有效，不该泄漏到协调器外面
      expect(getCurrentDownloadBucket()).toBeUndefined()
    } finally {
      firstGate.resolve('go')
      await Promise.allSettled([first, second])
      resetDownloadBudget()
    }
  })
})
