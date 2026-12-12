import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { access, lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { getRuntime as getHotReloadRuntime } from '@/module/hot-reload/runtime'
import { currentMediaDirectories, currentRemoveCacheSnapshot, withMediaScope } from '@/module/utils/cache/media-scope'
import * as cacheRuntime from '@/module/utils/cache/runtime'
import { ParseScheduler } from '@/module/utils/parse/ParseScheduler'
import { CacheManager, createCacheLifecycle } from '@/module/utils/cache/workspace'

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
  getSharedParseCoordinator,
  bindSharedParseConcurrency,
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

const { config } = vi.hoisted(() => {
  let removeCache = false
  return { config: { app: { get removeCache () { return removeCache }, set removeCache (value: boolean) { removeCache = value } } } }
})
vi.mock('@/module/utils/config/Config', () => ({ default: config }))

let restoreRuntime: () => void
beforeEach(() => {
  const runtime = getHotReloadRuntime()
  const previous = { admittingNewTasks: runtime.admittingNewTasks, deactivated: runtime.deactivated, switchPhase: runtime.switchPhase }
  restoreRuntime = () => Object.assign(runtime, previous)
  Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
  config.app.removeCache = false
})
afterEach(() => {
  vi.restoreAllMocks()
  restoreRuntime()
})

describe('Q8 共享媒体准入', () => {
  it('换代复用真实共享账本，旧入口查询不覆盖新C，下调不撤销运行项', async () => {
    bindSharedParseConcurrency(() => 2)
    const shared = getSharedParseCoordinator()
    const first = createDeferred<string>()
    const second = createDeferred<string>()
    const started: string[] = []
    const a = shared.submitMedia('douyin', 'q8:push:test:a', 'q8:push:douyin', async () => {
      started.push('a')
      return await first.promise
    })
    const b = shared.submitMedia('bilibili', 'q8:push:test:b', 'q8:push:bilibili', async () => {
      started.push('b')
      return await second.promise
    })
    await vi.waitFor(() => expect(started).toEqual(['a', 'b']))
    vi.resetModules()
    const nextGeneration = await import('../../src/module/utils/parse/ParseCoordinator')
    expect(nextGeneration.getSharedParseCoordinator()).toBe(shared)
    nextGeneration.bindSharedParseConcurrency(() => 1)
    expect(getSharedParseCoordinator().getSnapshot()).toMatchObject({ concurrency: 1, running: 2 })
    const next = vi.fn(async () => 'c')
    const c = nextGeneration.getSharedParseCoordinator().submitMedia('douyin', 'q8:push:test:c', 'q8:push:douyin', next)
    first.resolve('a')
    expect(await a).toBe('a')
    expect(next).not.toHaveBeenCalled()
    second.resolve('b')
    expect(await b).toBe('b')
    expect(await c).toBe('c')
    bindSharedParseConcurrency(() => 2)
  })

  it('媒体作业保留原错误、下载桶及owner/global先后，满队先去重', async () => {
    const coordinator = new ParseCoordinator({ concurrency: 1, timeoutMs: 10 })
    const gate = createDeferred<void>()
    const entered = createDeferred<void>()
    const active = coordinator.submitMedia('douyin', 'q8:push:active', 'active', async () => {
      expect(getCurrentDownloadBucket()).toBe('douyin')
      entered.resolve()
      await gate.promise
    })
    await entered.promise
    const queue: Promise<unknown>[] = []
    for (let index = 0; index < 10; index++) {
      queue.push(coordinator.submitMedia('douyin', `q8:push:queued:${index}`, `owner:${Math.floor(index / 3)}`, async () => index))
      if (index === 2) {
        await expect(coordinator.submitMedia('douyin', 'q8:push:owner-full', 'owner:0', async () => 'no')).rejects.toMatchObject({ scope: 'owner', limit: 3 })
      }
    }
    expect(coordinator.submitMedia('douyin', 'q8:push:queued:0', 'owner:0', async () => 'wrong')).toBe(queue[0])
    await expect(coordinator.submitMedia('douyin', 'q8:push:full', 'owner:0', async () => 'no')).rejects.toMatchObject({ scope: 'global', limit: 10 })
    gate.resolve()
    await active
    await Promise.all(queue)
    const failure = new Error('media failure')
    await expect(coordinator.submitMedia('douyin', 'q8:push:error', 'owner', async () => { throw failure })).rejects.toBe(failure)
  })
})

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
  it('T01 媒体scope只在获准回调建立，排队去重不分配，同任务重试目录不变', async () => {
    const cacheKey = Symbol.for('kkkkkk-10086.cache.lifecycle')
    const hotKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
    const globals = globalThis as Record<PropertyKey, unknown>
    const previousCache = globals[cacheKey]
    const previousHot = globals[hotKey]
    const root = await mkdtemp(join(tmpdir(), 'kkk-coordinator-scope-'))
    const lifecycle = createCacheLifecycle()
    const clock = { now: 1000 }
    const manager = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle,
      generation: 0,
      now: () => clock.now,
      policy: { mediaTtlMs: 100, minAgeMs: 0 }
    })
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const blockerGate = createDeferred<void>()
    const started = createDeferred<void>()
    const releaseGate = createDeferred<void>()
    const allocations: string[] = []
    const releases: Promise<void>[] = []
    const files: string[] = []
    const identities: Array<{ nonce: string, control: string, tomb: string }> = []
    const create = manager.createWorkspace.bind(manager)
    vi.spyOn(manager, 'createWorkspace').mockImplementation(async kind => {
      const workspace = await create(kind)
      allocations.push(workspace.path)
      return {
        ...workspace,
        release: retainMs => {
          const release = workspace.release(retainMs)
          releases.push(release)
          return release
        }
      }
    })
    const blocker = coordinator.submit(workIdentity('scope-blocker'), async () => {
      started.resolve()
      await blockerGate.promise
      return parseSucceeded()
    })
    const operation = vi.fn((value: string) => withMediaScope(manager, async () => {
      const directory = currentMediaDirectories()!.video
      const workspace = dirname(directory)
      const metadata = JSON.parse(await readFile(join(workspace, '.kkk-cache.json'), 'utf8'))
      const control = join(dirname(workspace), '.kkkkkk-10086-control', metadata.workspaceNonce)
      const owner = JSON.parse(await readFile(join(control, 'owner.json'), 'utf8'))
      const stat = await lstat(workspace, { bigint: true })
      expect(owner).toMatchObject({ phase: 'ready', originalName: basename(workspace), workspaceNonce: metadata.workspaceNonce, dev: stat.dev.toString(), ino: stat.ino.toString() })
      expect(metadata).toMatchObject({ dev: owner.dev, ino: owner.ino })
      identities.push({ nonce: metadata.workspaceNonce, control, tomb: join(dirname(workspace), owner.tombName) })
      const leases = await readdir(join(workspace, '.leases'))
      expect(leases).toHaveLength(1)
      const lease = JSON.parse(await readFile(join(workspace, '.leases', leases[0]!), 'utf8'))
      expect(lease.workspaceNonce).toBe(metadata.workspaceNonce)
      expect(lifecycle.responsibilities.get(lease.nonce)).toMatchObject({ state: 'active' })
      const file = join(directory, 'video.mp4')
      files.push(file)
      await writeFile(file, `${value}-第一次`)
      expect(currentMediaDirectories()!.video).toBe(directory)
      await writeFile(join(currentMediaDirectories()!.video, 'video.mp4'), value)
      expect(await readFile(file, 'utf8')).toBe(value)
      await releaseGate.promise
      return parseSucceeded(value)
    }))
    const identity = workIdentity('scope-first')
    const first = coordinator.submit(identity, () => operation('第一项'))
    const duplicateTask = vi.fn(() => operation('不该执行'))
    const duplicate = coordinator.submit(identity, duplicateTask)
    const second = coordinator.submit(workIdentity('scope-second'), () => operation('第二项'))
    try {
      await started.promise
      expect(duplicate).toBe(first)
      expect(operation).not.toHaveBeenCalled()
      expect(allocations).toEqual([])
      await expect(access(join(root, 'media'))).rejects.toMatchObject({ code: 'ENOENT' })
      blockerGate.resolve()
      releaseGate.resolve()
      await expect(first).resolves.toBe('第一项')
      await expect(second).resolves.toBe('第二项')
      expect(duplicateTask).not.toHaveBeenCalled()
      expect(operation).toHaveBeenCalledTimes(2)
      expect(allocations).toHaveLength(2)
      expect(allocations[0]).not.toBe(allocations[1])
      expect(identities[0]?.nonce).not.toBe(identities[1]?.nonce)
      await Promise.all(releases)
      clock.now = 1099
      await manager.sweep()
      expect(await Promise.all(files.map(file => readFile(file, 'utf8')))).toEqual(['第一项', '第二项'])
      clock.now = 1101
      for (let round = 0; round < 8; round++) await manager.sweep()
      for (const target of [...allocations, ...identities.flatMap(item => [item.control, item.tomb])]) {
        await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      expect(lifecycle.responsibilities.size).toBe(0)
    } finally {
      blockerGate.resolve()
      releaseGate.resolve()
      await Promise.allSettled([blocker, first, duplicate, second])
      await Promise.allSettled(releases)
      await manager.close()
      if (previousCache === undefined) delete globals[cacheKey]
      else globals[cacheKey] = previousCache
      if (previousHot === undefined) delete globals[hotKey]
      else globals[hotKey] = previousHot
      await rm(root, { recursive: true, force: true })
    }
  })

  it('T02 分配期间耗尽原deadline，交付后取消检查不再开工', async () => {
    const cacheKey = Symbol.for('kkkkkk-10086.cache.lifecycle')
    const hotKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
    const globals = globalThis as Record<PropertyKey, unknown>
    const previousCache = globals[cacheKey]
    const previousHot = globals[hotKey]
    const root = await mkdtemp(join(tmpdir(), 'kkk-coordinator-allocation-'))
    const manager = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 0,
      now: () => 1000,
      policy: { mediaTtlMs: 0, minAgeMs: 0 }
    })
    const allocated = createDeferred<void>()
    const allocationGate = createDeferred<void>()
    const released = createDeferred<void>()
    const create = manager.createWorkspace.bind(manager)
    let workspacePath = ''
    vi.spyOn(manager, 'createWorkspace').mockImplementation(async kind => {
      const workspace = await create(kind)
      workspacePath = workspace.path
      allocated.resolve()
      await allocationGate.promise
      return {
        ...workspace,
        release: retainMs => {
          const pending = workspace.release(retainMs)
          pending.then(() => released.resolve(), released.reject)
          return pending
        }
      }
    })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const coordinator = new ParseCoordinator({ concurrency: 1, timeoutMs: 50 })
    const business = vi.fn(async () => parseSucceeded())
    let raw: Promise<ParseSucceeded<void>> | undefined
    let signal: AbortSignal | undefined
    const execution = coordinator.submit(workIdentity('allocation-timeout'), received => {
      signal = received
      raw = withMediaScope(manager, async () => {
        received.throwIfAborted()
        return business()
      })
      return raw
    })
    const observed = execution.catch(error => error)
    try {
      await allocated.promise
      await vi.advanceTimersByTimeAsync(49)
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const failure = await observed
      expect(failure).toMatchObject({ code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 50 })
      allocationGate.resolve()
      await expect(raw).rejects.toBe(signal?.reason)
      expect(business).not.toHaveBeenCalled()
      await released.promise
      const metadata = JSON.parse(await readFile(join(workspacePath, '.kkk-cache.json'), 'utf8'))
      const control = join(dirname(workspacePath), '.kkkkkk-10086-control', metadata.workspaceNonce)
      const owner = JSON.parse(await readFile(join(control, 'owner.json'), 'utf8'))
      for (let round = 0; round < 8; round++) await manager.sweep()
      for (const target of [workspacePath, control, join(dirname(workspacePath), owner.tombName)]) {
        await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally {
      allocationGate.resolve()
      await Promise.allSettled([raw, execution, observed])
      await manager.close()
      if (previousCache === undefined) delete globals[cacheKey]
      else globals[cacheKey] = previousCache
      if (previousHot === undefined) delete globals[hotKey]
      else globals[hotKey] = previousHot
      vi.useRealTimers()
      await rm(root, { recursive: true, force: true })
    }
  })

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
  it.each([
    { timeoutMs: undefined, accepted: true },
    { timeoutMs: 720_000, accepted: false }
  ])('S1-T07：默认可登记，显式同值期限仍为硬截止 timeout=$timeoutMs', async ({ timeoutMs, accepted }) => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const entered = createDeferred<void>()
    const gate = createDeferred<string>()
    const underlying = gate.promise.then(value => parseSucceeded(value))
    const coordinator = new ParseCoordinator({ concurrency: 1, timeoutMs })
    const reaction = createReactionRecorder()
    const duplicate = createReactionRecorder()
    let registered: boolean | undefined
    let signal: AbortSignal | undefined
    const task = vi.fn((received: AbortSignal, register?: (deadlineAt: number) => boolean) => {
      signal = received
      registered = register?.(1_000_000)
      entered.resolve()
      return underlying
    })
    const identity = workIdentity('explicit-deadline')
    const execution = coordinator.submit(identity, task, reaction.port)
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      expect(registered).toBe(accepted)
      expect(coordinator.submit(identity, () => parseSucceeded('duplicate'), duplicate.port)).toBe(execution)
      await vi.advanceTimersByTimeAsync(720_000)
      if (accepted) {
        expect(coordinator.getSnapshot()).toMatchObject({ running: 1, pending: 1 })
        expect(signal?.aborted).toBe(false)
        expect([...reaction.states]).toEqual(['queued', 'processing'])
        await vi.advanceTimersByTimeAsync(280_000)
      }
      expect(await observed).toMatchObject({
        name: 'RequestTimeoutError',
        timeoutMs: accepted ? 1_000_000 : 720_000
      })
      expect(signal?.aborted).toBe(true)
      expect([...reaction.states]).toEqual(['queued', 'processing', 'failed'])
      gate.resolve('late success')
      await underlying
      await vi.advanceTimersByTimeAsync(0)
      expect([...reaction.states]).toEqual(['queued', 'processing', 'failed'])
      expect(duplicate.states).toEqual([])
      expect(task).toHaveBeenCalledTimes(1)
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, pending: 0 })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      gate.resolve('cleanup')
      await Promise.allSettled([underlying, execution, observed])
      vi.useRealTimers()
    }
  })

  it.each(['零参', '单参'] as const)('S1-T07：默认未登记的%s任务在720000截止，只给首提交者一次失败', async (arity) => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const entered = createDeferred<void>()
    const gate = createDeferred<string>()
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const winner = createReactionRecorder()
    const duplicate = createReactionRecorder()
    const identity = workIdentity(`deadline-${arity}`)
    let signal: AbortSignal | undefined
    const underlying = gate.promise.then(value => parseSucceeded(value))
    let task: (received: AbortSignal) => typeof underlying = () => {
      entered.resolve()
      return underlying
    }
    if (arity === '单参') {
      task = received => {
        signal = received
        entered.resolve()
        return underlying
      }
    }
    const execution = coordinator.submit(identity, task, winner.port)
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      expect(coordinator.submit(identity, () => parseSucceeded('duplicate'), duplicate.port)).toBe(execution)
      await vi.advanceTimersByTimeAsync(719_999)
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, pending: 1 })
      expect(winner.states).toEqual(['queued', 'processing'])
      await vi.advanceTimersByTimeAsync(1)
      expect(await observed).toMatchObject({ name: 'RequestTimeoutError', timeoutMs: 720_000 })
      if (arity === '单参') expect(signal?.aborted).toBe(true)
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, pending: 0 })
      expect([...winner.states]).toEqual(['queued', 'processing', 'failed'])
      gate.resolve('late')
      await underlying
      await vi.advanceTimersByTimeAsync(0)
      expect([...winner.states]).toEqual(['queued', 'processing', 'failed'])
      expect(duplicate.states).toEqual([])
    } finally {
      gate.resolve('cleanup')
      await Promise.allSettled([underlying, execution, observed])
      vi.useRealTimers()
    }
  })

  it('S1-T07：容量拒绝保持原错误且不发送排队、处理中或终态表情', async () => {
    const gate = createDeferred<void>()
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const running = coordinator.submit(workIdentity('capacity-running'), async () => parseSucceeded(await gate.promise))
    const queued = Array.from({ length: 3 }, (_, index) => coordinator.submit(
      { ...workIdentity(`capacity-${index}`), owner: 'same-owner' },
      () => parseSucceeded()
    ))
    const reaction = createReactionRecorder()
    const rejected = coordinator.submit(
      { ...workIdentity('capacity-rejected'), owner: 'same-owner' },
      () => parseSucceeded(),
      reaction.port
    )
    try {
      await expect(rejected).rejects.toMatchObject({ code: 'ERR_PARSE_QUEUE_CAPACITY', scope: 'owner', limit: 3 })
      expect(reaction.states).toEqual([])
    } finally {
      gate.resolve()
      await Promise.allSettled([gate.promise, running, ...queued, rejected])
    }
  })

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

describe('CE03 获槽媒体scope', () => {
  let root: string
  let manager: CacheManager
  let lifecycle: ReturnType<typeof createCacheLifecycle>

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kkk-coordinator-ce03-'))
    lifecycle = createCacheLifecycle()
    manager = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle,
      generation: getHotReloadRuntime().generation,
      policy: { mediaTtlMs: 0, minAgeMs: 0 }
    })
    vi.spyOn(cacheRuntime, 'getCacheManager').mockReturnValue(manager)
    vi.spyOn(manager, 'createWorkspace')
  })

  afterEach(async () => {
    await vi.waitFor(() => expect(lifecycle.responsibilities.size).toBe(0))
    manager.close()
    await rm(root, { recursive: true, force: true })
  })

  it.each([true, false])('B2A-T01 获槽取快照：%s切换后旧任务不变，新任务取新值', async initial => {
    config.app.removeCache = initial
    const readSnapshot = vi.spyOn(config.app, 'removeCache', 'get')
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const started = createDeferred<void>()
    const gate = createDeferred<void>()
    const snapshots: Array<boolean | undefined> = []
    const directories: Array<string | undefined> = []
    const a = coordinator.submit(workIdentity('ce03-snapshot-a'), async () => {
      snapshots.push(currentRemoveCacheSnapshot())
      directories.push(currentMediaDirectories()?.video)
      started.resolve()
      await gate.promise
      snapshots.push(currentRemoveCacheSnapshot())
      return parseSucceeded('a')
    })
    let b: Promise<string> | undefined
    const task = vi.fn(async () => {
      snapshots.push(currentRemoveCacheSnapshot())
      directories.push(currentMediaDirectories()?.video)
      return parseSucceeded('b')
    })
    try {
      await Promise.race([started.promise, a])
      expect(readSnapshot).toHaveBeenCalledTimes(1)
      config.app.removeCache = !initial
      readSnapshot.mockClear()
      b = coordinator.submit(workIdentity('ce03-snapshot-b'), task)
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      expect(task).not.toHaveBeenCalled()
      expect(readSnapshot).not.toHaveBeenCalled()
      expect(cacheRuntime.getCacheManager).toHaveBeenCalledTimes(initial ? 1 : 0)
      expect(manager.createWorkspace).toHaveBeenCalledTimes(initial ? 1 : 0)
      gate.resolve()
      await expect(a).resolves.toBe('a')
      await expect(b).resolves.toBe('b')
      expect(snapshots).toEqual([initial, initial, !initial])
      expect(directories[initial ? 0 : 1]).toContain(root)
      expect(directories[initial ? 1 : 0]).toBeUndefined()
      expect(readSnapshot).toHaveBeenCalledTimes(1)
      expect(cacheRuntime.getCacheManager).toHaveBeenCalledTimes(1)
      expect(manager.createWorkspace).toHaveBeenCalledTimes(1)
    } finally {
      gate.resolve()
      await Promise.allSettled([a, b])
      await vi.waitFor(() => expect(coordinator.getSnapshot().running).toBe(0))
    }
  })

  it('B2A-T02 已取消signal在入scope前拒绝（执行边界spy，不是真实排队取消）', async () => {
    config.app.removeCache = true
    const controller = new AbortController()
    const reason = new Error('cancelled before scope')
    controller.abort(reason)
    vi.spyOn(ParseScheduler.prototype, 'submit').mockImplementation(async (_key, operation) => await operation(controller.signal))
    const task = vi.fn(async () => parseSucceeded())
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    await expect(coordinator.submit(workIdentity('ce03-pre-cancel'), task)).rejects.toBe(reason)
    expect(task).not.toHaveBeenCalled()
    expect(cacheRuntime.getCacheManager).not.toHaveBeenCalled()
    expect(manager.createWorkspace).not.toHaveBeenCalled()
    await expect(access(join(root, 'media'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('B2A-T04 透传获槽边界的原signal和registerDeadline', async () => {
    const signal = new AbortController().signal
    const registerDeadline = vi.fn(() => true)
    vi.spyOn(ParseScheduler.prototype, 'submit').mockImplementation(async (_key, operation) => await operation(signal, registerDeadline))
    const task = vi.fn(async (received: AbortSignal, register?: (deadline: number) => boolean) => {
      expect(received).toBe(signal)
      expect(register).toBe(registerDeadline)
      expect(register?.(12345)).toBe(true)
      return parseSucceeded('done')
    })
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    await expect(coordinator.submit(workIdentity('ce03-context'), task)).resolves.toBe('done')
    expect(task).toHaveBeenCalledTimes(1)
    expect(registerDeadline).toHaveBeenCalledExactlyOnceWith(12345)
    expect(cacheRuntime.getCacheManager).not.toHaveBeenCalled()
    expect(manager.createWorkspace).not.toHaveBeenCalled()
  })

  it('B2A-T04 分配耗尽原deadline，交付工作区只清理，不执行task', async () => {
    config.app.removeCache = true
    const allocationGate = createDeferred<void>()
    const allocated = createDeferred<void>()
    const released = createDeferred<void>()
    const create = CacheManager.prototype.createWorkspace.bind(manager)
    let workspacePath = ''
    vi.mocked(manager.createWorkspace).mockImplementation(async kind => {
      const workspace = await create(kind)
      workspacePath = workspace.path
      allocated.resolve()
      await allocationGate.promise
      return {
        ...workspace,
        release: retainMs => {
          const pending = workspace.release(retainMs)
          pending.then(() => released.resolve(), released.reject)
          return pending
        }
      }
    })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const coordinator = new ParseCoordinator({ concurrency: 1, timeoutMs: 50 })
    const task = vi.fn(async () => parseSucceeded())
    const execution = coordinator.submit(workIdentity('ce03-allocation-timeout'), task)
    const result = execution.then(() => ({ code: 'unexpected-success' }), (error: unknown) => error)
    try {
      await Promise.race([allocated.promise, execution])
      expect(manager.createWorkspace).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(50)
      await expect(result).resolves.toMatchObject({ code: 'ERR_REQUEST_TIMEOUT' })
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, pending: 0 })
      expect(lifecycle.responsibilities.size).toBe(1)
      expect(task).not.toHaveBeenCalled()
      allocationGate.resolve()
      await released.promise
      vi.useRealTimers()
      await vi.waitFor(() => expect(coordinator.getSnapshot().running).toBe(0))
      expect(task).not.toHaveBeenCalled()
      expect(lifecycle.responsibilities.size).toBe(0)
      expect(await readdir(join(workspacePath, '.leases'))).toEqual([])
      await manager.sweep()
      await expect(access(workspacePath)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      allocationGate.resolve()
      await Promise.allSettled([execution, released.promise])
      vi.useRealTimers()
      await vi.waitFor(() => expect(coordinator.getSnapshot().running).toBe(0))
    }
  })

  it('B2A-T05 真实release完成前保持责任与槽位，manager关闭不提前还槽', async () => {
    config.app.removeCache = true
    const gate = createDeferred<void>()
    const releasing = createDeferred<void>()
    const released = createDeferred<void>()
    const create = CacheManager.prototype.createWorkspace.bind(manager)
    let workspacePath = ''
    vi.mocked(manager.createWorkspace).mockImplementation(async kind => {
      const workspace = await create(kind)
      workspacePath = workspace.path
      return {
        ...workspace,
        release: async retainMs => {
          releasing.resolve()
          await gate.promise
          await workspace.release(retainMs)
          released.resolve()
        }
      }
    })
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const a = coordinator.submit(workIdentity('ce03-release-a'), async () => parseSucceeded('a'))
    const task = vi.fn(async () => parseSucceeded('b'))
    const b = coordinator.submit(workIdentity('ce03-release-b'), task)
    const duplicate = coordinator.submit(workIdentity('ce03-release-b'), task)
    try {
      expect(duplicate).toBe(b)
      await expect(a).resolves.toBe('a')
      await releasing.promise
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, queued: 1, pending: 1 })
      expect(task).not.toHaveBeenCalled()
      expect(manager.createWorkspace).toHaveBeenCalledTimes(1)
      expect(lifecycle.responsibilities.size).toBe(1)
      await expect(access(workspacePath)).resolves.toBeUndefined()
      config.app.removeCache = false
      manager.close()
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      gate.resolve()
      await released.promise
      await expect(b).resolves.toBe('b')
      expect(task).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(coordinator.getSnapshot()).toMatchObject({ running: 0, queued: 0, pending: 0 }))
      expect(lifecycle.responsibilities.size).toBe(0)
      const leases = await readdir(join(workspacePath, '.leases'))
      expect(leases).toHaveLength(1)
      const lease = JSON.parse(await readFile(join(workspacePath, '.leases', leases[0]!), 'utf8'))
      const proof = JSON.parse(await readFile(join(dirname(workspacePath), '.kkkkkk-10086-control', lease.workspaceNonce, 'done', leases[0]!), 'utf8'))
      expect(proof).toMatchObject({ nonce: lease.nonce, workspaceNonce: lease.workspaceNonce })
      await expect(access(workspacePath)).resolves.toBeUndefined()
    } finally {
      config.app.removeCache = false
      gate.resolve()
      await Promise.allSettled([a, b])
      await vi.waitFor(() => expect(coordinator.getSnapshot().running).toBe(0))
    }
  })

  it.each([true, false])('B2A-T03 排队后关闭准入，removeCache=%s不分配也不开工', async removeCache => {
    config.app.removeCache = removeCache
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const started = createDeferred<void>()
    const gate = createDeferred<void>()
    const a = coordinator.submit(workIdentity('ce03-admission-a'), async () => {
      started.resolve()
      await gate.promise
      return parseSucceeded('a')
    })
    let b: Promise<void> | undefined
    const task = vi.fn(async () => parseSucceeded())
    try {
      await Promise.race([started.promise, a])
      b = coordinator.submit(workIdentity('ce03-admission-b'), task)
      const result = b.then(() => ({ code: 'unexpected-success' }), (error: unknown) => error)
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      vi.mocked(cacheRuntime.getCacheManager).mockClear()
      vi.mocked(manager.createWorkspace).mockClear()
      getHotReloadRuntime().admittingNewTasks = false
      gate.resolve()
      await expect(a).resolves.toBe('a')
      await expect(result).resolves.toMatchObject({ code: 'HOT_RELOAD_ADMISSION_CLOSED' })
      expect(task).not.toHaveBeenCalled()
      expect(cacheRuntime.getCacheManager).not.toHaveBeenCalled()
      expect(manager.createWorkspace).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(coordinator.getSnapshot().running).toBe(0))
      expect(lifecycle.responsibilities.size).toBe(0)
    } finally {
      gate.resolve()
      await Promise.allSettled([a, b])
      await vi.waitFor(() => expect(coordinator.getSnapshot().running).toBe(0))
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
