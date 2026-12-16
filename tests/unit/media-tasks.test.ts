import { describe, expect, it, vi } from 'vitest'

import { readFileSync } from 'node:fs'
import { access, lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { currentMediaDirectories, withMediaScope } from '@/module/utils/cache/media-scope'
import { CacheManager, createCacheLifecycle } from '@/module/utils/cache/workspace'

import { DEFAULT_REQUEST_TIMEOUT_MS, RequestTimeoutError } from '../../src/module/utils/Network/request-guard'
import {
  livePhotoBatchTimeoutMs,
  MAX_MEDIA_TASK_TIMEOUT_MS,
  MIN_MEDIA_TASK_TIMEOUT_MS,
  PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS,
  resolveMediaTaskTimeoutMs,
  runMediaTasks,
  VIDEO_DOWNLOAD_TIMEOUT_MS,
  type MediaTaskFailure,
  type PreparedMediaTask
} from '../../src/module/utils/parse/media-tasks'
import { DEFAULT_PARSE_TIMEOUT_MS } from '../../src/module/utils/parse/ParseCoordinator'
import { ParseScheduler, withVideoWait, getVideoBudgetRemainingMs } from '../../src/module/utils/parse/ParseScheduler'

describe('Q8 媒体预算与责任', () => {
  it('评论等待超过默认时限与外层处理预算，视频和海报仍按各自预算超时', async () => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ timeoutMs: 100_000 })
    const execution = scheduler.submit('slow-comment', signal => runMediaTasks({
      poster: async () => await new Promise(resolve => setTimeout(resolve, 61_000)),
      video: async () => await new Promise(resolve => setTimeout(resolve, 110_000)),
      comment: async (signal, deadlineAt) => {
        await new Promise(resolve => setTimeout(resolve, 120_000))
        signal.throwIfAborted()
        expect(deadlineAt).toBe(Infinity)
      }
    }, { context: { signal }, taskTimeoutMs: { video: 105_000, comment: Infinity } })).catch(error => error)
    try {
      await vi.advanceTimersByTimeAsync(110_000)
      expect(scheduler.getSnapshot().pending).toBe(1)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await execution).toMatchObject({
        succeeded: ['comment'],
        failures: [
          { task: 'poster', error: { timeoutMs: 60_000 } },
          { task: 'video', error: { timeoutMs: 105_000 } }
        ]
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('只开评论时等待不占登记预算，评论返回后外层恢复计时', async () => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ timeoutMs: 100_000, allowDeadlineRegistration: true })
    const execution = scheduler.submit('comment-only', async (signal, registerDeadline) => {
      await runMediaTasks({
        comment: async () => { await new Promise(resolve => setTimeout(resolve, 240_000)) }
      }, { context: { signal, registerDeadline }, taskTimeoutMs: { comment: Infinity } })
      await new Promise(resolve => setTimeout(resolve, 130_000))
    }).catch(error => error)
    try {
      await vi.advanceTimersByTimeAsync(240_000)
      expect(scheduler.getSnapshot().pending).toBe(1)
      await vi.advanceTimersByTimeAsync(130_000)
      expect(await execution).toBeInstanceOf(RequestTimeoutError)
    } finally {
      vi.useRealTimers()
    }
  })

  it('评论响应外部取消，底层任务结束前保留调度槽位', async () => {
    const scheduler = new ParseScheduler({ concurrency: 1 })
    const controller = new AbortController()
    const entered = createDeferred<void>()
    const send = createDeferred<void>()
    const execution = scheduler.submit('cancel-comment', () => runMediaTasks({
      comment: async () => { entered.resolve(); await send.promise }
    }, { context: { signal: controller.signal }, taskTimeoutMs: { comment: Infinity } }))
    try {
      await entered.promise
      controller.abort(new Error('取消评论'))
      await expect(execution).rejects.toMatchObject({ errors: [expect.any(Error)] })
      expect(scheduler.getSnapshot().running).toBe(1)
    } finally {
      send.resolve()
    }
    await expect.poll(() => scheduler.getSnapshot().running).toBe(0)
  })

  it('视频等待暂停所属预算，兄弟评论仍按60秒独立超时', async () => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ timeoutMs: 100_000 })
    const entered = createDeferred<void>()
    const download = createDeferred<void>()
    const remaining: Array<number | undefined> = []
    const execution = scheduler.submit('video-comment', signal => runMediaTasks({
      video: async () => {
        entered.resolve()
        await new Promise(resolve => setTimeout(resolve, 20_000))
        remaining.push(getVideoBudgetRemainingMs())
        await withVideoWait(() => download.promise)
        remaining.push(getVideoBudgetRemainingMs())
        await new Promise(resolve => setTimeout(resolve, 79_000))
        remaining.push(getVideoBudgetRemainingMs())
      },
      comment: async signal => await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }, { context: { signal }, taskTimeoutMs: { video: 100_000 } }))
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(170_000)
      expect(scheduler.getSnapshot().pending).toBe(1)
      download.resolve()
      await vi.advanceTimersByTimeAsync(79_000)
      const result = await observed
      expect(result.succeeded).toEqual(['video'])
      expect(result.failures).toMatchObject([{ task: 'comment', error: { code: 'ERR_REQUEST_TIMEOUT' } }])
      expect(remaining).toEqual([80_000, 80_000, 1_000])
    } finally {
      download.resolve()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it('阶段式视频发送超过60秒仍等待，真实dispose完成前保留槽位', async () => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100 })
    const entered = createDeferred<void>()
    const send = createDeferred<void>()
    const cleanup = createDeferred<void>()
    const dispose = vi.fn(() => cleanup.promise)
    const execution = scheduler.submit('staged-video', signal => runMediaTasks({
      video: {
        prepareTimeoutMs: 100,
        prepare: async () => ({ send: async () => { entered.resolve(); await send.promise }, dispose })
      }
    }, { context: { signal } }))
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      const next = scheduler.submitMedia('after-cleanup', async () => 'next')
      await vi.advanceTimersByTimeAsync(150_000)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1, pending: 2 })
      send.resolve()
      expect((await observed).succeeded).toEqual(['video'])
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      cleanup.resolve()
      expect(await next).toBe('next')
    } finally {
      send.resolve()
      cleanup.resolve()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
  })

  it('函数媒体超时后，未返回的真实Promise继续持有槽位', async () => {
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100 })
    const entered = createDeferred<void>()
    const actual = createDeferred<void>()
    const execution = scheduler.submit('late-media', signal => runMediaTasks({
      image: async () => { entered.resolve(); await actual.promise }
    }, { context: { signal }, timeoutMs: 100 }))
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      const next = scheduler.submitMedia('next-media', async () => 'next')
      await vi.advanceTimersByTimeAsync(100)
      expect((await observed).code).toBe('ERR_REQUEST_TIMEOUT')
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1, pending: 1 })
      actual.resolve()
      expect(await next).toBe('next')
    } finally {
      actual.resolve()
      await vi.advanceTimersByTimeAsync(0)
      vi.useRealTimers()
    }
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

const mediaFixture = async () => {
  const cacheKey = Symbol.for('kkkkkk-10086.cache.lifecycle')
  const hotKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
  const globals = globalThis as Record<PropertyKey, unknown>
  const previousCache = globals[cacheKey]
  const previousHot = globals[hotKey]
  const root = await mkdtemp(join(tmpdir(), 'kkk-media-task-scope-'))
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
  const released = createDeferred<void>()
  const releases: Promise<void>[] = []
  const release = vi.fn()
  const create = manager.createWorkspace.bind(manager)
  vi.spyOn(manager, 'createWorkspace').mockImplementation(async kind => {
    const workspace = await create(kind)
    return {
      ...workspace,
      release: retainMs => {
        release(retainMs)
        const pending = workspace.release(retainMs)
        releases.push(pending)
        pending.then(() => released.resolve(), released.reject)
        return pending
      }
    }
  })
  const active = async (file: string) => {
    expect(await readFile(file, 'utf8')).toBe('真实媒体')
    const workspace = dirname(dirname(file))
    const metadata = JSON.parse(await readFile(join(workspace, '.kkk-cache.json'), 'utf8'))
    const control = join(dirname(workspace), '.kkkkkk-10086-control', metadata.workspaceNonce)
    const owner = JSON.parse(await readFile(join(control, 'owner.json'), 'utf8'))
    const stat = await lstat(workspace, { bigint: true })
    expect(owner).toMatchObject({ phase: 'ready', workspaceNonce: metadata.workspaceNonce, originalName: basename(workspace), dev: stat.dev.toString(), ino: stat.ino.toString() })
    expect(metadata).toMatchObject({ dev: owner.dev, ino: owner.ino })
    const leases = await readdir(join(workspace, '.leases'))
    expect(leases).toHaveLength(1)
    const lease = JSON.parse(await readFile(join(workspace, '.leases', leases[0]!), 'utf8'))
    expect(lease.workspaceNonce).toBe(owner.workspaceNonce)
    expect(lifecycle.responsibilities.get(lease.nonce)).toMatchObject({ state: 'active' })
    expect(release).not.toHaveBeenCalled()
  }
  const collected = async (file: string) => {
    await released.promise
    expect(release).toHaveBeenCalledExactlyOnceWith(undefined)
    const workspace = dirname(dirname(file))
    const metadata = JSON.parse(await readFile(join(workspace, '.kkk-cache.json'), 'utf8'))
    const owner = JSON.parse(await readFile(join(dirname(workspace), '.kkkkkk-10086-control', metadata.workspaceNonce, 'owner.json'), 'utf8'))
    expect(metadata).toMatchObject({ lastEndedAt: clock.now, expiresAt: clock.now + 100 })
    clock.now += 99
    await manager.sweep()
    expect(await readFile(file, 'utf8')).toBe('真实媒体')
    clock.now += 2
    for (let round = 0; round < 8; round++) await manager.sweep()
    await expect(access(workspace)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(join(dirname(workspace), owner.tombName))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(join(dirname(workspace), '.kkkkkk-10086-control', metadata.workspaceNonce))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(lifecycle.responsibilities.size).toBe(0)
  }
  const close = async () => {
    await Promise.allSettled(releases)
    await manager.close()
    if (previousCache === undefined) delete globals[cacheKey]
    else globals[cacheKey] = previousCache
    if (previousHot === undefined) delete globals[hotKey]
    else globals[hotKey] = previousHot
    await rm(root, { recursive: true, force: true })
  }
  return { manager, clock, released, release, active, collected, close }
}

describe('媒体 scope 真实尾部', () => {
  it.each([false, true])('T06 prepare超时后仍保护文件，迟到拒绝=%s', async reject => {
    const fixture = await mediaFixture()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const entered = createDeferred<void>()
    const prepareGate = createDeferred<void>()
    const disposeGate = createDeferred<void>()
    const disposing = createDeferred<void>()
    let file = ''
    let raw: Promise<PreparedMediaTask> | undefined
    let cleanup: Promise<void> | undefined
    const failure = new Error('迟到准备失败')
    const send = vi.fn(async () => {})
    const dispose = vi.fn(() => {
      cleanup = (async () => {
        disposing.resolve()
        await disposeGate.promise
        expect(currentMediaDirectories()?.video).toBe(dirname(file))
      })()
      return cleanup
    })
    const execution = withMediaScope(fixture.manager, () => runMediaTasks({
      image: {
        prepareTimeoutMs: 50,
        prepare: () => {
          raw = (async () => {
            file = join(currentMediaDirectories()!.video, 'video.mp4')
            await writeFile(file, '真实媒体')
            entered.resolve()
            await prepareGate.promise
            if (reject) throw failure
            await writeFile(file, '真实媒体')
            return { send, dispose }
          })()
          return raw
        }
      }
    }))
    const observed = execution.catch(error => error)
    try {
      await Promise.race([entered.promise, observed])
      await vi.advanceTimersByTimeAsync(50)
      expect(await observed).toMatchObject({ errors: [expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT' })] })
      fixture.clock.now += 1000
      await fixture.manager.sweep()
      await fixture.active(file)
      prepareGate.resolve()
      if (reject) {
        await expect(raw).rejects.toBe(failure)
        expect(dispose).not.toHaveBeenCalled()
      } else {
        await disposing.promise
        fixture.clock.now += 1000
        await fixture.manager.sweep()
        await fixture.active(file)
        expect(dispose).toHaveBeenCalledTimes(1)
        disposeGate.resolve()
      }
      expect(send).not.toHaveBeenCalled()
      await fixture.collected(file)
    } finally {
      prepareGate.resolve()
      disposeGate.resolve()
      await Promise.allSettled([raw, execution, observed])
      await Promise.allSettled([cleanup])
      await fixture.close()
      vi.useRealTimers()
    }
  })

  it.each([
    { reject: false, failWrite: false },
    { reject: true, failWrite: false },
    { reject: false, failWrite: true }
  ])('T07 根闭包先返回，prepare到send连续计责，发送拒绝=$reject，首次写入拒绝=$failWrite', async ({ reject, failWrite }) => {
    const fixture = await mediaFixture()
    const close = vi.spyOn(fixture.manager, 'close')
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const writing = createDeferred<void>()
    const writeGate = createDeferred<void>()
    const preparing = createDeferred<void>()
    const prepareGate = createDeferred<void>()
    const sending = createDeferred<void>()
    const sendGate = createDeferred<void>()
    const disposing = createDeferred<void>()
    const disposeGate = createDeferred<void>()
    let file = ''
    let runner: Promise<unknown> | undefined
    let preparingTask: Promise<PreparedMediaTask> | undefined
    let sendingTask: Promise<void> | undefined
    let cleanup: Promise<void> | undefined
    let caught: unknown
    const writeFailure = new Error('首次写入失败')
    const write = vi.fn(writeFile)
    if (failWrite) {
      write.mockImplementationOnce(() => {
        writing.resolve()
        return writeGate.promise
      })
    }
    const dispose = vi.fn(() => {
      cleanup = (async () => {
        disposing.resolve()
        await disposeGate.promise
      })()
      return cleanup
    })
    const execution = withMediaScope(fixture.manager, async () => {
      runner = runMediaTasks({
        video: {
          prepareTimeoutMs: 100,
          prepare: () => {
            preparingTask = (async () => {
              file = join(currentMediaDirectories()!.video, 'video.mp4')
              await write(file, '真实媒体')
              preparing.resolve()
              await prepareGate.promise
              return {
                send: () => {
                  sendingTask = (async () => {
                    expect(fixture.release).not.toHaveBeenCalled()
                    await fixture.active(file)
                    sending.resolve()
                    await sendGate.promise
                    if (reject) throw new Error('迟到发送失败')
                  })()
                  return sendingTask
                },
                dispose
              }
            })()
            preparingTask.catch(preparing.reject)
            return preparingTask
          }
        }
      }).catch(error => {
        preparing.reject(error)
        return error
      })
      await preparing.promise
      return '根任务完成'
    })
    try {
      if (failWrite) {
        await Promise.race([writing.promise, execution])
        writeGate.reject(writeFailure)
      }
      expect(await execution).toBe('根任务完成')
      await fixture.active(file)
      prepareGate.resolve()
      await Promise.race([sending.promise, runner!])
      expect(fixture.release).not.toHaveBeenCalled()
      const runnerSettled = vi.fn()
      runner!.then(runnerSettled, runnerSettled)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runnerSettled).not.toHaveBeenCalled()
      fixture.clock.now += 1000
      await fixture.manager.sweep()
      await fixture.active(file)
      sendGate.resolve()
      await disposing.promise
      expect(await runner).toMatchObject(reject
        ? { name: 'AggregateError', errors: [expect.objectContaining({ message: '迟到发送失败' })] }
        : { succeeded: ['video'], failures: [] })
      await fixture.active(file)
      expect(dispose).toHaveBeenCalledTimes(1)
      disposeGate.resolve()
      await fixture.collected(file)
    } catch (error) {
      if (!failWrite) throw error
      caught = error
    } finally {
      writeGate.resolve()
      prepareGate.resolve()
      sendGate.resolve()
      disposeGate.resolve()
      await Promise.allSettled([execution, runner])
      await Promise.allSettled([preparingTask, sendingTask])
      await Promise.allSettled([cleanup])
      try {
        await fixture.close()
      } finally {
        vi.useRealTimers()
      }
    }
    if (failWrite) {
      expect(caught).toBe(writeFailure)
      await expect(execution).rejects.toBe(writeFailure)
      await expect(preparingTask).rejects.toBe(writeFailure)
      expect(await runner).toMatchObject({ errors: [writeFailure] })
      expect(write).toHaveBeenCalledExactlyOnceWith(file, '真实媒体')
      await expect(writeGate.promise).rejects.toBe(writeFailure)
      expect(sendingTask).toBeUndefined()
      expect(cleanup).toBeUndefined()
      expect(dispose).not.toHaveBeenCalled()
      await expect(Promise.all([prepareGate.promise, sendGate.promise, disposeGate.promise])).resolves.toEqual([undefined, undefined, undefined])
      expect(close).toHaveBeenCalledTimes(1)
      await expect(close.mock.results[0]!.value).resolves.toBeUndefined()
      expect(vi.isFakeTimers()).toBe(false)
    }
  })

  it.each([
    { failed: false, logging: '成功' },
    { failed: false, logging: '抛错' },
    { failed: false, logging: '缺省' },
    { failed: true, logging: '成功' }
  ])('T08 dispose异步拒绝保持业务结果 failed=$failed logging=$logging', async ({ failed, logging }) => {
    const fixture = await mediaFixture()
    const disposeGate = createDeferred<void>()
    const disposing = createDeferred<void>()
    const businessError = new Error('发送失败')
    const cleanupError = new Error('清理失败')
    let file = ''
    let cleanup: Promise<void> | undefined
    const onTaskFailure = vi.fn((failure: MediaTaskFailure) => {
      if (failure.error === cleanupError && logging === '抛错') throw new Error('日志失败')
    })
    const dispose = vi.fn(() => {
      cleanup = (async () => {
        disposing.resolve()
        await disposeGate.promise
        throw cleanupError
      })()
      return cleanup
    })
    const execution = withMediaScope(fixture.manager, () => runMediaTasks({
      image: {
        prepareTimeoutMs: 60_000,
        prepare: async () => {
          file = join(currentMediaDirectories()!.video, 'video.mp4')
          await writeFile(file, '真实媒体')
          return { send: async () => { if (failed) throw businessError }, dispose }
        }
      }
    }, { onTaskFailure: logging === '缺省' ? undefined : onTaskFailure }))
    const observed = execution.catch(error => error)
    try {
      const result = await observed
      if (failed) expect(result.errors[0]).toBe(businessError)
      else expect(result).toEqual({ succeeded: ['image'], failures: [] })
      await disposing.promise
      fixture.clock.now += 1000
      await fixture.manager.sweep()
      await fixture.active(file)
      disposeGate.resolve()
      await fixture.collected(file)
      expect(dispose).toHaveBeenCalledTimes(1)
      if (logging !== '缺省') expect(onTaskFailure).toHaveBeenCalledWith({ task: 'image', error: cleanupError })
      expect(await observed).toBe(result)
    } finally {
      disposeGate.resolve()
      await Promise.allSettled([execution, observed])
      await Promise.allSettled([cleanup])
      await fixture.close()
    }
  })

  it.each(['函数同步抛错', '准备同步抛错', '准备拒绝', '发送同步抛错', '父取消', '交接取消', '无dispose'] as const)(
    'T05/T06 收口分支：%s', async mode => {
      const fixture = await mediaFixture()
      const controller = new AbortController()
      const failure = new Error(mode)
      const prepare = vi.fn()
      const send = vi.fn()
      const dispose = vi.fn()
      let file = ''
      const execution = withMediaScope(fixture.manager, async () => {
        file = join(currentMediaDirectories()!.video, 'video.mp4')
        await writeFile(file, '真实媒体')
        if (mode === '父取消') controller.abort(failure)
        const video = {
          prepareTimeoutMs: 60_000,
          prepare: () => {
            prepare()
            if (mode === '准备同步抛错') throw failure
            if (mode === '准备拒绝') return Promise.reject(failure)
            if (mode === '交接取消') controller.abort(failure)
            return Promise.resolve({
              send: () => {
                send()
                if (mode === '发送同步抛错') throw failure
                return Promise.resolve()
              },
              dispose: mode === '无dispose' ? undefined : dispose
            })
          }
        }
        return runMediaTasks({
          video: mode === '函数同步抛错' ? () => { throw failure } : video
        }, { context: { signal: controller.signal } })
      })
      const observed = execution.catch(error => error)
      try {
        const result = await observed
        if (mode === '无dispose') expect(result).toEqual({ succeeded: ['video'], failures: [] })
        else expect(result.errors[0]).toBe(failure)
        await fixture.collected(file)
        expect(prepare).toHaveBeenCalledTimes(mode === '父取消' || mode === '函数同步抛错' ? 0 : 1)
        expect(send).toHaveBeenCalledTimes(mode === '发送同步抛错' || mode === '无dispose' ? 1 : 0)
        expect(dispose).toHaveBeenCalledTimes(mode === '发送同步抛错' || mode === '交接取消' ? 1 : 0)
      } finally {
        await Promise.allSettled([execution, observed])
        await fixture.close()
      }
    }
  )

  it.each([
    { reject: false, rootEarly: false },
    { reject: true, rootEarly: false },
    { reject: false, rootEarly: true }
  ])('T05 函数守卫返回后原任务仍保护文件，迟到拒绝=$reject 根先返回=$rootEarly', async ({ reject, rootEarly }) => {
    const fixture = await mediaFixture()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const entered = createDeferred<void>()
    const gate = createDeferred<void>()
    const failure = new Error('迟到任务失败')
    let file = ''
    let raw: Promise<void> | undefined
    let runner: Promise<unknown> | undefined
    const execution = withMediaScope(fixture.manager, async () => {
      runner = runMediaTasks({
        video: () => {
          raw = (async () => {
            file = join(currentMediaDirectories()!.video, 'video.mp4')
            await writeFile(file, '真实媒体')
            entered.resolve()
            await gate.promise
            expect(currentMediaDirectories()?.video).toBe(dirname(file))
            if (reject) throw failure
          })()
          return raw
        }
      }, { timeoutMs: 50 }).catch(error => error)
      if (rootEarly) return '根先返回'
      return runner
    })
    const observed = execution.then(() => runner, error => error)
    try {
      await Promise.race([entered.promise, observed])
      if (rootEarly) expect(await execution).toBe('根先返回')
      await vi.advanceTimersByTimeAsync(50)
      expect(await observed).toMatchObject({ errors: [expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT' })] })
      fixture.clock.now += 1000
      await fixture.manager.sweep()
      await fixture.active(file)
      gate.resolve()
      if (reject) await expect(raw).rejects.toBe(failure)
      else await raw
      await fixture.collected(file)
    } finally {
      gate.resolve()
      await Promise.allSettled([raw, execution, observed])
      await fixture.close()
      vi.useRealTimers()
    }
  })
})

describe('runMediaTasks', () => {
  it('函数型评论任务收到从开始时计算的绝对截止', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1000)
      const comment = vi.fn<(signal: AbortSignal, deadlineAt: number) => Promise<void>>().mockResolvedValue(undefined)
      await runMediaTasks({ comment }, { taskTimeoutMs: { comment: 3500 } })
      expect(comment).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), 4500)
    } finally {
      vi.useRealTimers()
    }
  })

  it('S4-T08 独立 audio 排在原四条支线之后且执行一次', async () => {
    const order: string[] = []
    const task = (name: string) => async () => { order.push(name) }
    const result = await runMediaTasks({
      audio: task('audio'),
      comment: task('comment'),
      image: task('image'),
      video: task('video'),
      poster: task('poster')
    })
    expect(order).toEqual(['poster', 'video', 'image', 'comment', 'audio'])
    expect(result.succeeded).toEqual(order)
  })

  it('starts poster and video before either task settles', async () => {
    const posterGate = createDeferred<void>()
    const videoGate = createDeferred<void>()
    const starts: string[] = []

    const execution = runMediaTasks({
      poster: async () => {
        starts.push('poster')
        await posterGate.promise
      },
      video: async () => {
        starts.push('video')
        await videoGate.promise
      }
    })

    await flushMicrotasks()
    expect(starts).toEqual(['poster', 'video'])

    posterGate.resolve()
    videoGate.resolve()
    await expect(execution).resolves.toEqual({
      succeeded: ['poster', 'video'],
      failures: []
    })
  })

  it('times out a permanently pending branch without blocking its parallel peer', async () => {
    vi.useFakeTimers()
    const posterGate = createDeferred<void>()
    const videoGate = createDeferred<void>()
    const starts: string[] = []
    const failures: MediaTaskFailure[] = []
    let videoFinished = false
    let executionSettled = false

    const execution = runMediaTasks({
      poster: async () => {
        starts.push('poster')
        await posterGate.promise
      },
      video: async () => {
        starts.push('video')
        await videoGate.promise
        videoFinished = true
      }
    }, {
      timeoutMs: 50,
      onTaskFailure: failure => failures.push(failure)
    })
    const settleObserver = execution.then(
      () => { executionSettled = true },
      () => { executionSettled = true }
    )

    try {
      await flushMicrotasks()
      expect(starts).toEqual(['poster', 'video'])

      videoGate.resolve()
      await flushMicrotasks()
      expect(videoFinished).toBe(true)
      expect(executionSettled).toBe(false)

      await vi.advanceTimersByTimeAsync(50)
      await flushMicrotasks()

      expect(executionSettled).toBe(true)
      const result = await execution
      expect(result.succeeded).toEqual(['video'])
      expect(result.failures).toEqual([{
        task: 'poster',
        error: expect.objectContaining({
          name: 'RequestTimeoutError',
          code: 'ERR_REQUEST_TIMEOUT',
          timeoutMs: 50
        })
      }])
      expect(failures).toEqual(result.failures)
    } finally {
      posterGate.resolve()
      videoGate.resolve()
      await Promise.allSettled([execution, settleObserver])
      vi.useRealTimers()
    }
  })

  /**
   * 超时守卫 abort 的那个 signal 必须真的落到支线手里。
   * 不往下传的话超时只是「外层不等了」，ffmpeg 这类子进程照旧编完
   * —— 用户那条合辑日志里子进程在超时后又跑了 70 分钟，就是这么来的。
   */
  it('hands each branch an AbortSignal that aborts with the timeout error', async () => {
    vi.useFakeTimers()
    const posterGate = createDeferred<void>()
    const signals: AbortSignal[] = []
    let abortReason: unknown

    const execution = runMediaTasks({
      poster: async signal => {
        signals.push(signal)
        signal.addEventListener('abort', () => { abortReason = signal.reason })
        await posterGate.promise
      }
    }, { timeoutMs: 50 })
    const settleObserver = execution.then(() => undefined, () => undefined)

    try {
      await flushMicrotasks()
      expect(signals).toHaveLength(1)
      expect(signals[0]?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(50)
      await flushMicrotasks()

      expect(signals[0]?.aborted).toBe(true)
      // reason 是守卫那个 RequestTimeoutError，子进程被杀后的错误里才看得出超时
      expect(abortReason).toMatchObject({
        name: 'RequestTimeoutError',
        code: 'ERR_REQUEST_TIMEOUT',
        timeoutMs: 50
      })
    } finally {
      posterGate.resolve()
      await Promise.allSettled([execution, settleObserver])
      vi.useRealTimers()
    }
  })

  it.each([
    ['poster', 'video'],
    ['video', 'poster']
  ] as const)('lets %s fail without cancelling %s', async (failedTask, successfulTask) => {
    const successfulGate = createDeferred<void>()
    const failure = new Error(`${failedTask} failed`)
    const failures: MediaTaskFailure[] = []
    let successfulTaskFinished = false

    const execution = runMediaTasks({
      poster: async () => {
        if (failedTask === 'poster') throw failure
        await successfulGate.promise
        successfulTaskFinished = true
      },
      video: async () => {
        if (failedTask === 'video') throw failure
        await successfulGate.promise
        successfulTaskFinished = true
      }
    }, {
      onTaskFailure: taskFailure => failures.push(taskFailure)
    })

    await flushMicrotasks()
    expect(successfulTaskFinished).toBe(false)

    successfulGate.resolve()
    await expect(execution).resolves.toEqual({
      succeeded: [successfulTask],
      failures: [{ task: failedTask, error: failure }]
    })
    expect(successfulTaskFinished).toBe(true)
    expect(failures).toEqual([{ task: failedTask, error: failure }])
  })

  it('reports every failure and rejects when all enabled tasks fail', async () => {
    const posterError = new Error('poster failed')
    const videoError = new Error('video failed')
    const failures: MediaTaskFailure[] = []

    const execution = runMediaTasks({
      poster: async () => { throw posterError },
      video: async () => { throw videoError }
    }, {
      onTaskFailure: taskFailure => failures.push(taskFailure)
    })

    await expect(execution).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [posterError, videoError]
    })
    expect(failures).toEqual([
      { task: 'poster', error: posterError },
      { task: 'video', error: videoError }
    ])
  })

  /**
   * `image` 是小红书图文笔记那条分支（图片循环 + 实况图生成）。它和 `video` 并列，
   * 收集顺序钉在 video 之后、comment 之前：两条正文媒体分支挨在一起，
   * 而 poster/video/comment 三者的相对顺序跟加 `image` 之前完全一致。
   */
  it('runs the image branch alongside its peers and keeps the documented collection order', async () => {
    const gate = createDeferred<void>()
    const starts: string[] = []

    const execution = runMediaTasks({
      // 故意打乱字面量的书写顺序：收集顺序由 runMediaTasks 定，不该跟着对象字面量漂。
      comment: async () => {
        starts.push('comment')
        await gate.promise
      },
      image: async () => {
        starts.push('image')
        await gate.promise
      },
      poster: async () => {
        starts.push('poster')
        await gate.promise
      },
      video: async () => {
        starts.push('video')
        await gate.promise
      }
    })

    await flushMicrotasks()
    expect(starts).toEqual(['poster', 'video', 'image', 'comment'])

    gate.resolve()
    await expect(execution).resolves.toEqual({
      succeeded: ['poster', 'video', 'image', 'comment'],
      failures: []
    })
  })

  it('reports an image failure under its own task name without cancelling its peers', async () => {
    const imageError = new Error('image failed')
    const failures: MediaTaskFailure[] = []
    let posterFinished = false

    const execution = runMediaTasks({
      poster: async () => { posterFinished = true },
      image: async () => { throw imageError }
    }, {
      onTaskFailure: taskFailure => failures.push(taskFailure)
    })

    await expect(execution).resolves.toEqual({
      succeeded: ['poster'],
      failures: [{ task: 'image', error: imageError }]
    })
    expect(posterFinished).toBe(true)
    expect(failures).toEqual([{ task: 'image', error: imageError }])
  })
})

/**
 * 按支线单独放宽超时。
 *
 * 这一组的存在理由：小红书的整批实况图生成和快手/小红书的视频下载，工作量本身就
 * 远超 60s（实况图每张一次 30s 上限的下载 + 串行 ffmpeg；视频字节流那条路
 * axios 拿的是 `timeout: 0`，压根没有壁钟上限）。而 douyin / bilibili 的视频支线
 * 恰恰**要**那 60s 兜底去拦卡死的上传 —— 所以放宽必须是逐支线的，不能是全局的。
 */
describe('resolveMediaTaskTimeoutMs', () => {
  // 最容易回归的一条：douyin / bilibili 的调用点什么超时都不传，必须继续拿默认值。
  it('leaves every branch on the guard default when the caller passes no timeout', () => {
    for (const task of ['poster', 'video', 'image', 'comment'] as const) {
      expect(resolveMediaTaskTimeoutMs(task, {})).toBeUndefined()
      expect(resolveMediaTaskTimeoutMs(task)).toBeUndefined()
    }
  })

  it('only widens the branches named in taskTimeoutMs, leaving their peers on the default', () => {
    const options = { taskTimeoutMs: { image: 300_000, video: VIDEO_DOWNLOAD_TIMEOUT_MS } }

    expect(resolveMediaTaskTimeoutMs('image', options)).toBe(300_000)
    expect(resolveMediaTaskTimeoutMs('video', options)).toBe(VIDEO_DOWNLOAD_TIMEOUT_MS)
    // 卡片支线没被列出来 -> 继续吃 60s 的默认兜底
    expect(resolveMediaTaskTimeoutMs('poster', options)).toBeUndefined()
    expect(resolveMediaTaskTimeoutMs('comment', options)).toBeUndefined()
  })

  it('lets a per-branch value win over the global timeoutMs', () => {
    const options = { timeoutMs: 5_000, taskTimeoutMs: { video: 90_000 } }

    expect(resolveMediaTaskTimeoutMs('video', options)).toBe(90_000)
    expect(resolveMediaTaskTimeoutMs('comment', options)).toBe(5_000)
  })

  /**
   * 行为层面钉一遍：不传超时的调用点仍然在 60s 上被释放，而被放宽的邻居不受影响。
   * 上面那条只验解析函数，这条验它真的接到了 runWithRequestGuard 上。
   */
  it('times out an un-widened branch at the guard default while its widened peer keeps running', async () => {
    vi.useFakeTimers()
    const posterGate = createDeferred<void>()
    const videoGate = createDeferred<void>()
    const failures: MediaTaskFailure[] = []
    let videoFinished = false
    let executionSettled = false

    const execution = runMediaTasks({
      video: async () => {
        await videoGate.promise
        videoFinished = true
      },
      poster: async () => { await posterGate.promise }
    }, {
      taskTimeoutMs: { video: VIDEO_DOWNLOAD_TIMEOUT_MS },
      onTaskFailure: failure => failures.push(failure)
    })
    const settleObserver = execution.then(
      () => { executionSettled = true },
      () => { executionSettled = true }
    )

    try {
      // 走过默认的 60s，再多走 2 分钟：没被放宽的 poster 早该被 guard 释放，
      // 而 video 的预算是 10 分钟，此刻必须还活着。
      await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS + 120_000)
      await flushMicrotasks()
      // 收集是在 allSettled 之后做的，所以此刻还没有人被上报 —— video 还挂着
      expect(executionSettled).toBe(false)
      expect(videoFinished).toBe(false)

      videoGate.resolve()
      const result = await execution

      // video 撑过了 3 分钟没被砍，说明它拿到的是放宽后的值而不是默认值；
      // 要是放宽没生效，两条都会超时、runMediaTasks 会抛 AggregateError。
      expect(videoFinished).toBe(true)
      expect(result.succeeded).toEqual(['video'])
      expect(result.failures).toEqual([{
        task: 'poster',
        error: expect.objectContaining({
          name: 'RequestTimeoutError',
          code: 'ERR_REQUEST_TIMEOUT',
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS
        })
      }])
      expect(failures).toEqual(result.failures)
    } finally {
      posterGate.resolve()
      videoGate.resolve()
      await Promise.allSettled([execution, settleObserver])
      vi.useRealTimers()
    }
  })

  /**
   * 解析路径只许按支线放宽，且视频支线只能拿那个具名常量。源码级钉死比行为级便宜也更直接。
   *
   * 这条原来是「整个文件里不许出现 timeout_?ms」的一刀切，那是因为当时两个调用点
   * 一个覆盖都没有。三个调用点现在都按支线放宽了，判据因此收紧到它真正保护的东西上：
   *
   * - 全局 `timeoutMs` 会连带放宽海报和其他平台的评论。只有抖音单作品评论不限整支时长。
   * - `taskTimeoutMs` 里出现的支线名必须和白名单**逐字相等**，多一个少一个都报。
   * - 视频支线拿到的是 `PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS`，不是随手写的数字：180s 是
   *   「低速看守三次判定跑完还有时间把文件下完」推出来的，改数字要连推导一起改。
   */
  it.each([
    ['douyin/parse/one-work.ts', ['image', 'comment', 'video'], 'PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS'],
    ['bilibili/parse/bilibili.ts', ['video'], 'PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS'],
    ['bilibili/parse/dynamic-parse.ts', ['image'], null]
  ] as const)('widens only the whitelisted branches of %s', (file, allowedOverrides, videoTimeout) => {
    const source = readFileSync(new URL(`../../src/module/platform/${file}`, import.meta.url), 'utf8')

    // 先确认真读到了那个调用点，别让文件改名把这条变成空断言
    expect(source).toContain('runMediaTasks(')
    expect(source).not.toMatch(/(?<!task)timeoutMs:/)

    const overrides = [...source.matchAll(/taskTimeoutMs:\s*\{([^}]*)\}/g)]
      .flatMap(([, body]) => [...body.matchAll(/\b(poster|video|image|comment)\s*:/g)].map(([, name]) => name))
    expect(overrides).toEqual([...allowedOverrides])
    if (file === 'douyin/parse/one-work.ts') expect(source).toMatch(/\bcomment:\s*Infinity\b/)

    if (videoTimeout) {
      expect(source).toMatch(new RegExp(`\\bvideo:\\s*${videoTimeout}\\b`))
    }
  })
})

describe('livePhotoBatchTimeoutMs', () => {
  it('S1-T01：图集按实际张数给预算，视频与默认解析预算保持原值', () => {
    expect(livePhotoBatchTimeoutMs(99)).toBe(2_970_000)
    expect(livePhotoBatchTimeoutMs(20)).toBe(600_000)
    expect(livePhotoBatchTimeoutMs(1)).toBe(60_000)
    expect(PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS).toBe(180_000)
    expect(VIDEO_DOWNLOAD_TIMEOUT_MS).toBe(600_000)
    expect(MAX_MEDIA_TASK_TIMEOUT_MS).toBe(600_000)
    expect(DEFAULT_PARSE_TIMEOUT_MS).toBe(720_000)
  })

  it('never drops below the guard default, however few images the note has', () => {
    // 0/1/2 张都落到下限：图少不该让守卫比今天更紧
    expect(livePhotoBatchTimeoutMs(0)).toBe(MIN_MEDIA_TASK_TIMEOUT_MS)
    expect(livePhotoBatchTimeoutMs(1)).toBe(MIN_MEDIA_TASK_TIMEOUT_MS)
    expect(livePhotoBatchTimeoutMs(2)).toBe(MIN_MEDIA_TASK_TIMEOUT_MS)
    expect(MIN_MEDIA_TASK_TIMEOUT_MS).toBe(DEFAULT_REQUEST_TIMEOUT_MS)
  })

  it('scales linearly with the image count between the two bounds', () => {
    // 每张 30s：3 张 90s、9 张 270s，都还没碰到上限
    expect(livePhotoBatchTimeoutMs(3)).toBe(90_000)
    expect(livePhotoBatchTimeoutMs(9)).toBe(270_000)
    expect(livePhotoBatchTimeoutMs(18)).toBe(540_000)
  })

  it('keeps scaling above twenty images', () => {
    expect(livePhotoBatchTimeoutMs(20)).toBe(MAX_MEDIA_TASK_TIMEOUT_MS)
    expect(livePhotoBatchTimeoutMs(500)).toBe(15_000_000)
  })

  it('treats a dirty image count as zero rather than dropping the guard', () => {
    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(livePhotoBatchTimeoutMs(value)).toBe(MIN_MEDIA_TASK_TIMEOUT_MS)
    }
  })

  it('keeps the minimum and per-image budget across the whole plausible range', () => {
    for (let count = 0; count <= 60; count++) {
      const timeout = livePhotoBatchTimeoutMs(count)
      expect(timeout).toBeGreaterThanOrEqual(MIN_MEDIA_TASK_TIMEOUT_MS)
      expect(timeout).toBe(Math.max(60_000, count * 30_000))
    }
  })

  it('S1-T01：小数张数向下取整', () => {
    expect(livePhotoBatchTimeoutMs(3.9)).toBe(90_000)
  })
})

describe('S1 媒体阶段', () => {
  it('S1-T02/T09：准备接近截止后，发送仍有完整60000ms及固定绝对截止', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const prepareEntered = createDeferred<void>()
    const sendEntered = createDeferred<void>()
    const prepareGate = createDeferred<PreparedMediaTask>()
    const sendGate = createDeferred<void>()
    const disposed = createDeferred<void>()
    const dispose = vi.fn(() => { disposed.resolve() })
    let sendSignal: AbortSignal | undefined
    let sendDeadline: number | undefined
    const send = vi.fn((signal: AbortSignal, deadlineAt: number) => {
      sendSignal = signal
      sendDeadline = deadlineAt
      sendEntered.resolve()
      return sendGate.promise
    })
    const resource = { send, dispose }
    const execution = runMediaTasks({
      image: {
        prepareTimeoutMs: 90_000,
        prepare: () => {
          prepareEntered.resolve()
          return prepareGate.promise
        }
      }
    }, { timeoutMs: 1, taskTimeoutMs: { image: 1 } })
    const observed = execution.catch(error => error)
    try {
      await prepareEntered.promise
      await vi.advanceTimersByTimeAsync(89_999)
      prepareGate.resolve(resource)
      await Promise.race([sendEntered.promise, observed])
      expect(send).toHaveBeenCalledTimes(1)
      expect(sendDeadline).toBe(149_999)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(sendSignal?.aborted).toBe(false)
      expect(dispose).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(await observed).toMatchObject({
        errors: [expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 60_000 })]
      })
      expect(sendSignal?.aborted).toBe(true)
      expect(dispose).not.toHaveBeenCalled()
      sendGate.resolve()
      await disposed.promise
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      prepareGate.resolve(resource)
      sendGate.resolve()
      await Promise.allSettled([prepareGate.promise, sendGate.promise, execution, observed])
      vi.useRealTimers()
    }
  })

  it('S1-T02/T03/T04：准备超时不拦兄弟发送，迟到资源只清理一次', async () => {
    vi.useFakeTimers()
    const entered = createDeferred<void>()
    const gate = createDeferred<PreparedMediaTask>()
    const disposed = createDeferred<void>()
    const dispose = vi.fn(() => { disposed.resolve() })
    const send = vi.fn(async () => {})
    const peerSend = vi.fn(async () => {})
    let peerSignal: AbortSignal | undefined
    const resource = { send, dispose }
    const execution = runMediaTasks({
      image: {
        prepareTimeoutMs: 50,
        prepare: () => {
          entered.resolve()
          return gate.promise
        }
      },
      comment: {
        prepareTimeoutMs: 50,
        prepare: async () => ({
          send: async signal => {
            peerSignal = signal
            await peerSend()
          }
        })
      }
    })
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(50)
      const result = await execution
      expect(result.succeeded).toEqual(['comment'])
      expect(result.failures).toEqual([{
        task: 'image',
        error: expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT' })
      }])
      expect(peerSend).toHaveBeenCalledTimes(1)
      expect(peerSignal?.aborted).toBe(false)
      expect(send).not.toHaveBeenCalled()
      expect(dispose).not.toHaveBeenCalled()
      gate.resolve(resource)
      await disposed.promise
      expect(send).not.toHaveBeenCalled()
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      gate.resolve(resource)
      await Promise.allSettled([gate.promise, execution])
      vi.useRealTimers()
    }
  })

  it('S1-T03：prepare迟到拒绝时仅由prepare清理部分资源', async () => {
    vi.useFakeTimers()
    const entered = createDeferred<void>()
    const gate = createDeferred<PreparedMediaTask>()
    const internalCleanup = vi.fn()
    const send = vi.fn(async () => {})
    const dispose = vi.fn()
    const rawPrepare = gate.promise.finally(internalCleanup)
    const failure = new Error('prepare failed')
    const execution = runMediaTasks({
      image: {
        prepareTimeoutMs: 50,
        prepare: () => {
          entered.resolve()
          return rawPrepare
        }
      }
    })
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(50)
      expect(await observed).toMatchObject({ name: 'AggregateError' })
      expect(internalCleanup).not.toHaveBeenCalled()
      gate.reject(failure)
      await expect(rawPrepare).rejects.toBe(failure)
      expect(internalCleanup).toHaveBeenCalledTimes(1)
      expect(send).not.toHaveBeenCalled()
      expect(dispose).not.toHaveBeenCalled()
    } finally {
      gate.resolve({ send, dispose })
      await Promise.allSettled([rawPrepare, execution, observed])
      vi.useRealTimers()
    }
  })

  it('S1-T03：准备完成后交接前父取消，只清理而不发送', async () => {
    const parent = new AbortController()
    const entered = createDeferred<void>()
    const gate = createDeferred<PreparedMediaTask>()
    const disposed = createDeferred<void>()
    const send = vi.fn(async () => {})
    const dispose = vi.fn(() => { disposed.resolve() })
    const resource = { send, dispose }
    const reason = new Error('parent cancelled')
    const execution = runMediaTasks({
      image: {
        prepareTimeoutMs: 60_000,
        prepare: () => {
          entered.resolve()
          return gate.promise
        }
      }
    }, { context: { signal: parent.signal } })
    const observed = execution.catch(error => error)
    let cancelAtHandoff: Promise<void> | undefined
    try {
      await entered.promise
      cancelAtHandoff = gate.promise.then(() => { parent.abort(reason) })
      gate.resolve(resource)
      expect(await observed).toMatchObject({ errors: [reason] })
      await disposed.promise
      expect(send).not.toHaveBeenCalled()
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      gate.resolve(resource)
      await Promise.allSettled([gate.promise, execution, observed, cancelAtHandoff])
    }
  })

  it.each([
    { timeout: false, reject: false },
    { timeout: false, reject: true },
    { timeout: true, reject: false },
    { timeout: true, reject: true }
  ])('S1-T03：send timeout=$timeout reject=$reject 真正settle后才dispose', async ({ timeout, reject }) => {
    vi.useFakeTimers()
    const entered = createDeferred<void>()
    const gate = createDeferred<void>()
    const disposed = createDeferred<void>()
    const dispose = vi.fn(() => { disposed.resolve() })
    const sendError = new Error('send failed')
    const execution = runMediaTasks({
      image: {
        prepareTimeoutMs: 60_000,
        prepare: async () => ({
          send: () => {
            entered.resolve()
            return gate.promise
          },
          dispose
        })
      }
    })
    const observed = execution.catch(error => error)
    try {
      await Promise.race([entered.promise, observed])
      expect(dispose).not.toHaveBeenCalled()
      if (timeout) {
        await vi.advanceTimersByTimeAsync(60_000)
        expect(await observed).toMatchObject({
          errors: [expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT' })]
        })
        expect(dispose).not.toHaveBeenCalled()
      }
      if (reject) gate.reject(sendError)
      else gate.resolve()
      await disposed.promise
      expect(dispose).toHaveBeenCalledTimes(1)
      if (timeout) {
        expect(await observed).toMatchObject({
          errors: [expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT' })]
        })
      } else if (reject) {
        expect(await observed).toMatchObject({ errors: [sendError] })
      } else {
        expect(await execution).toEqual({ succeeded: ['image'], failures: [] })
      }
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      gate.resolve()
      await Promise.allSettled([gate.promise, execution, observed])
      vi.useRealTimers()
    }
  })

  it('S1-T04：父取消传到所有启用支线，准备支线停止交接', async () => {
    const parent = new AbortController()
    const reason = new Error('stop all')
    const legacyGate = createDeferred<void>()
    const prepareGate = createDeferred<PreparedMediaTask>()
    const sendGate = createDeferred<void>()
    const entered = [createDeferred<void>(), createDeferred<void>(), createDeferred<void>()]
    const signals: AbortSignal[] = []
    const imageSend = vi.fn(async () => {})
    const execution = runMediaTasks({
      video: signal => {
        signals.push(signal)
        entered[0].resolve()
        return legacyGate.promise
      },
      image: {
        prepareTimeoutMs: 60_000,
        prepare: signal => {
          signals.push(signal)
          entered[1].resolve()
          return prepareGate.promise
        }
      },
      poster: {
        prepareTimeoutMs: 60_000,
        prepare: async () => ({
          send: signal => {
            signals.push(signal)
            entered[2].resolve()
            return sendGate.promise
          }
        })
      }
    }, { context: { signal: parent.signal } })
    const observed = execution.catch(error => error)
    try {
      await Promise.all(entered.map(entry => entry.promise))
      parent.abort(reason)
      expect(await observed).toMatchObject({ errors: [reason, reason, reason] })
      expect(signals).toHaveLength(3)
      expect(signals.every(signal => signal.aborted && signal.reason === reason)).toBe(true)
      prepareGate.resolve({ send: imageSend })
      await prepareGate.promise
      expect(imageSend).not.toHaveBeenCalled()
    } finally {
      legacyGate.resolve()
      prepareGate.resolve({ send: imageSend })
      sendGate.resolve()
      await Promise.allSettled([legacyGate.promise, prepareGate.promise, sendGate.promise, execution, observed])
    }
  })

  it('S1-T04：父信号已取消时不调用旧任务或prepare', async () => {
    const parent = new AbortController()
    const reason = new Error('already cancelled')
    parent.abort(reason)
    const legacy = vi.fn(async () => {})
    const prepare = vi.fn(async () => ({ send: vi.fn(async () => {}) }))
    await expect(runMediaTasks({
      video: legacy,
      image: { prepareTimeoutMs: 60_000, prepare }
    }, { context: { signal: parent.signal } })).rejects.toMatchObject({ errors: [reason, reason] })
    expect(legacy).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })

  it('S1-T08：混合任务启动前只登记一次最大完整预算加120000', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(12_345)
    const order: string[] = []
    const registerDeadline = vi.fn(() => {
      order.push('register')
      return false
    })
    const context = { signal: new AbortController().signal, registerDeadline }
    const result = await runMediaTasks({
      video: async () => { order.push('video') },
      poster: {
        prepareTimeoutMs: 60_000,
        prepare: async () => {
          order.push('poster')
          return { send: async () => {} }
        }
      },
      image: {
        prepareTimeoutMs: 2_970_000,
        prepare: async () => {
          order.push('image')
          return { send: async () => {} }
        }
      }
    }, { context, taskTimeoutMs: { video: 180_000 } })
    try {
      expect(result.succeeded).toEqual(['poster', 'video', 'image'])
      expect(order[0]).toBe('register')
      expect(registerDeadline).toHaveBeenCalledExactlyOnceWith(3_162_345)
      await runMediaTasks({}, { context })
      expect(registerDeadline).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    [undefined, undefined, 180_000],
    [90_000, undefined, 210_000],
    [90_000, 180_000, 300_000]
  ])('S1-T08：普通任务按最终期限登记 timeout=%s override=%s', async (timeoutMs, videoTimeout, budget) => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const registerDeadline = vi.fn(() => true)
    try {
      await runMediaTasks({ video: async () => {} }, {
        timeoutMs,
        taskTimeoutMs: { video: videoTimeout },
        context: { signal: new AbortController().signal, registerDeadline }
      })
      expect(registerDeadline).toHaveBeenCalledExactlyOnceWith(budget)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { stage: 'prepare', reject: false },
    { stage: 'send', reject: false },
    { stage: 'prepare', reject: true },
    { stage: 'send', reject: true }
  ])('S1-T09：$stage到期但timer未派发时不能继续或记成功，reject=$reject', async ({ stage, reject }) => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const entered = createDeferred<void>()
    const prepareGate = createDeferred<PreparedMediaTask>()
    const sendGate = createDeferred<void>()
    const disposed = createDeferred<void>()
    const dispose = vi.fn(() => { disposed.resolve() })
    const send = vi.fn(() => {
      entered.resolve()
      return sendGate.promise
    })
    const resource = { send, dispose }
    const execution = runMediaTasks({
      image: {
        prepareTimeoutMs: 60_000,
        prepare: () => {
          if (stage === 'prepare') entered.resolve()
          return stage === 'prepare' ? prepareGate.promise : Promise.resolve(resource)
        }
      }
    })
    const observed = execution.catch(error => error)
    try {
      await Promise.race([entered.promise, observed])
      vi.setSystemTime(60_000)
      if (reject && stage === 'prepare') prepareGate.reject(new Error('late prepare rejection'))
      else prepareGate.resolve(resource)
      if (reject && stage === 'send') sendGate.reject(new Error('late send rejection'))
      else sendGate.resolve()
      expect(await observed).toMatchObject({
        errors: [expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT' })]
      })
      if (!(reject && stage === 'prepare')) await disposed.promise
      expect(send).toHaveBeenCalledTimes(stage === 'prepare' ? 0 : 1)
      expect(dispose).toHaveBeenCalledTimes(reject && stage === 'prepare' ? 0 : 1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      prepareGate.resolve(resource)
      sendGate.resolve()
      await Promise.allSettled([prepareGate.promise, sendGate.promise, execution, observed])
      vi.useRealTimers()
    }
  })

  it.each(['日志成功', '日志抛错', '无日志'] as const)('S1-T09：dispose拒绝不改业务结果且拒绝被接住：%s', async logging => {
    const cleanupGate = createDeferred<void>()
    const disposed = createDeferred<void>()
    const failure = new Error('cleanup failed')
    const onTaskFailure = vi.fn(() => {
      disposed.resolve()
      if (logging === '日志抛错') throw new Error('logging failed')
    })
    const dispose = vi.fn(() => cleanupGate.promise)
    const execution = runMediaTasks({
      image: {
        prepareTimeoutMs: 60_000,
        prepare: async () => ({ send: async () => {}, dispose })
      }
    }, { onTaskFailure: logging === '无日志' ? undefined : onTaskFailure })
    try {
      const result = await execution
      expect(result).toEqual({ succeeded: ['image'], failures: [] })
      expect(dispose).toHaveBeenCalledTimes(1)
      cleanupGate.reject(failure)
      if (logging !== '无日志') {
        await disposed.promise
        expect(onTaskFailure).toHaveBeenCalledExactlyOnceWith({ task: 'image', error: failure })
      }
      expect(await execution).toBe(result)
    } finally {
      cleanupGate.resolve()
      await Promise.allSettled([cleanupGate.promise, execution])
    }
  })
})
