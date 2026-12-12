import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'
import { PluginPath, TempPath } from '@/dir'
import { DEFAULT_DANMAKU_TEMP_DIR } from '@/module/platform/douyin/parse/danmaku-ass'
import Config from '@/module/utils/config/Config'
import { resolveCacheConfig } from '@/module/utils/config/app-config'
import * as legacySweep from '@/module/utils/media/cache-sweep'

import { beginMediaUse, currentMediaDirectories, currentMediaCacheManager, currentRemoveCacheSnapshot, resolveEffectiveRemoveCache, withMediaScope, withMediaTaskScope } from '@/module/utils/cache/media-scope'
import { getCacheManager, getCurrentCacheManager, getMediaScopeStorage, resolveProductionCacheOptions, runProductionCacheSweep } from '@/module/utils/cache/runtime'
import { CacheManager, createCacheLifecycle } from '@/module/utils/cache/workspace'
import Common from '@/module/utils/host/Common'
import { runMediaTasks } from '@/module/utils/parse/media-tasks'
import { ParseScheduler } from '@/module/utils/parse/ParseScheduler'
import { getHotReloadRuntime, listDisposers, runDisposers } from '@/module/hot-reload/index'

vi.mock('@/dir', async importOriginal => {
  const actual = await importOriginal<typeof import('@/dir')>()
  const { mkdtempSync } = await import('node:fs')
  return { ...actual, TempPath: mkdtempSync(join(tmpdir(), 'kkk-production-cache-')) }
})
vi.mock('@/module/utils/react-template/registry', () => ({
  renderReactTemplate: vi.fn(),
  sweepStaleRenderDirs: vi.fn(async () => ({ removed: 0, failed: 0 }))
}))

afterAll(async () => { await disk.rm(TempPath, { recursive: true, force: true }) })

const io = vi.hoisted(() => ({
  mkdir: undefined as ((path: string) => Promise<void> | void) | undefined,
  releaseFailure: false,
  releaseFailures: 0,
  writes: 0
}))

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      io.writes++
      await io.mkdir?.(String(args[0]))
      return actual.mkdir(...args)
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (io.releaseFailure && String(args[1]).endsWith('.kkk-cache.json')) {
        io.releaseFailures++
        throw new Error('metadata IO失败')
      }
      return actual.rename(...args)
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      if (io.releaseFailure && String(args[0]).includes('.leases')) {
        io.releaseFailures++
        throw new Error('lease IO失败')
      }
      return actual.unlink(...args)
    }
  }
})
const consumerMocks = vi.hoisted(() => ({
  downloadStream: async (_options: Record<string, unknown>): Promise<unknown> => ({ filepath: '', totalBytes: 0 }),
  getData: async (_options: Record<string, unknown>): Promise<unknown> => true,
  downloadFile: async (..._args: unknown[]): Promise<unknown> => ({ filepath: '', totalBytes: 0 }),
  uploadFile: async (..._args: unknown[]): Promise<unknown> => true,
  mergeFile: async (..._args: unknown[]): Promise<unknown> => undefined,
  processImageUrl: async (..._args: unknown[]): Promise<string> => 'file://mock.jpg',
  fetchNoteDetail: async (..._args: unknown[]): Promise<unknown> => ({ items: [] })
}))

interface MockConfigSectionMap {
  app: Record<string, unknown>
  request: Record<string, unknown>
  bilibili: Record<string, unknown>
  douyin: Record<string, unknown>
  xiaohongshu: Record<string, unknown>
  cookies: Record<string, unknown>
  upload: Record<string, unknown>
}
interface MockConfigStore extends MockConfigSectionMap {
  getConfig: (name: string) => Record<string, unknown>
}
const mockConfig = vi.hoisted((): MockConfigStore => {
  const store: MockConfigStore = {
    app: {},
    request: {},
    bilibili: {},
    douyin: {},
    xiaohongshu: {},
    cookies: {},
    upload: {},
    getConfig (name: string) {
      if (name === 'getConfig') return {}
      return Object.hasOwn(store, name) ? store[name as keyof MockConfigSectionMap] : {}
    }
  }
  return store
})

vi.mock('@/module/utils/config/Config', () => ({ default: mockConfig, resolveProxy: () => false }))
vi.mock('@/module/utils/diagnostics/Version', () => ({ default: { pluginName: 'kkk', BotName: 'TRSS-Yunzai' } }))
vi.mock('@/module/utils/Network/index', () => ({
  Networks: class {
    options: Record<string, unknown>
    constructor (options: Record<string, unknown> = {}) { this.options = options }
    async downloadStream () { return await consumerMocks.downloadStream(this.options) }
    async getData () { return await consumerMocks.getData(this.options) }
  },
  baseHeaders: {}
}))
vi.mock('@/runtime/config', () => ({ default: {} }))
vi.mock('@/runtime/common', () => ({ default: { makeForwardMsg: vi.fn(async (_e: unknown, msg: unknown) => msg) } }))
vi.mock('@/runtime/puppeteer', () => ({ default: {} }))
vi.mock('@/module/utils/amagi/amagi-client', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  const fetcher = (actual.xiaohongshuFetcher ?? {}) as Record<string, unknown>
  return {
    ...actual,
    xiaohongshuFetcher: {
      ...fetcher,
      fetchNoteDetail: (...args: unknown[]) => consumerMocks.fetchNoteDetail(...args),
      fetchNoteComments: vi.fn(async () => ({ comments: [] })),
      fetchEmojiList: vi.fn(async () => ({ emoji: { tabs: [] } }))
    }
  }
})
vi.mock('@/module/utils/host/upload', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    downloadFile: (...args: unknown[]) => consumerMocks.downloadFile(...args),
    uploadFile: (...args: unknown[]) => consumerMocks.uploadFile(...args)
  }
})
vi.mock('@/module/utils/media/ffmpeg', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    mergeFile: (...args: unknown[]) => consumerMocks.mergeFile(...args)
  }
})
vi.mock('@/module/utils/media/image-helper', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    processImageUrl: (...args: unknown[]) => consumerMocks.processImageUrl(...args)
  }
})
vi.mock('@/module/utils/media/UploadRecord', () => ({
  default: vi.fn(async () => ({ type: 'record', file: 'mock.amr' }))
}))

const disk = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const cacheKey = Symbol.for('kkkkkk-10086.cache.lifecycle')
const hotKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
const globals = globalThis as Record<PropertyKey, unknown>

const fixture = async (runtime = false) => {
  const previousCache = globals[cacheKey]
  const previousHot = globals[hotKey]
  delete globals[cacheKey]
  delete globals[hotKey]
  const root = await disk.mkdtemp(join(tmpdir(), 'kkk-media-scopes-'))
  const clock = { now: 1000 }
  const lifecycle = createCacheLifecycle()
  const options = {
    htmlRoot: join(root, 'html'),
    mediaRoot: join(root, 'media'),
    now: () => clock.now,
    policy: { mediaTtlMs: 100, minAgeMs: 0 }
  }
  const manager = runtime ? getCacheManager(options) : new CacheManager({ ...options, lifecycle, generation: 0 })
  const state = runtime ? (globals[cacheKey] as { lifecycle: typeof lifecycle }).lifecycle : lifecycle
  const managers = [manager]
  const workspaces: Array<Awaited<ReturnType<CacheManager['createWorkspace']>>> = []
  const releases: Promise<void>[] = []
  const releaseCalls: Array<{ path: string, retainMs?: number }> = []
  const released = Promise.withResolvers<void>()
  const track = (instance: CacheManager) => {
    const create = instance.createWorkspace.bind(instance)
    vi.spyOn(instance, 'createWorkspace').mockImplementation(async kind => {
      const workspace = await create(kind)
      workspaces.push(workspace)
      return {
        ...workspace,
        release: retainMs => {
          releaseCalls.push({ path: workspace.path, retainMs })
          const pending = workspace.release(retainMs)
          releases.push(pending)
          pending.then(released.resolve, released.reject)
          return pending
        }
      }
    })
  }
  track(manager)
  const next = () => {
    const instance = getCacheManager(options)
    managers.push(instance)
    track(instance)
    return instance
  }
  const identity = async (workspace: string) => {
    const metadata = JSON.parse(await disk.readFile(join(workspace, '.kkk-cache.json'), 'utf8'))
    const control = join(dirname(workspace), '.kkkkkk-10086-control', metadata.workspaceNonce)
    const owner = JSON.parse(await disk.readFile(join(control, 'owner.json'), 'utf8'))
    const stat = await disk.lstat(workspace, { bigint: true })
    expect(owner).toMatchObject({ phase: 'ready', originalName: basename(workspace), workspaceNonce: metadata.workspaceNonce, dev: stat.dev.toString(), ino: stat.ino.toString() })
    expect(metadata).toMatchObject({ dev: owner.dev, ino: owner.ino })
    return { metadata, owner, control, tomb: join(dirname(workspace), owner.tombName) }
  }
  const active = async (workspace: string, count = 1) => {
    const info = await identity(workspace)
    const leases = await disk.readdir(join(workspace, '.leases'))
    let live = 0
    for (const name of leases) {
      const lease = JSON.parse(await disk.readFile(join(workspace, '.leases', name), 'utf8'))
      expect(lease.workspaceNonce).toBe(info.owner.workspaceNonce)
      const record = state.responsibilities.get(lease.nonce)
      if (record && 'state' in record && record.state === 'active') live++
      else {
        if (record) expect(record).toHaveProperty('state', 'ended')
        expect(JSON.parse(await disk.readFile(join(info.control, 'done', name), 'utf8'))).toMatchObject({ leaseNonce: lease.nonce, endedAt: expect.any(Number) })
      }
    }
    expect(live).toBe(count)
    return info
  }
  const gone = async (instance = manager) => {
    await Promise.all(releases)
    const paths = await Promise.all(workspaces.map(async workspace => ({ original: workspace.path, ...await identity(workspace.path) })))
    for (let round = 0; round < 8; round++) await instance.sweep()
    for (const item of paths) {
      for (const target of [item.original, item.tomb, item.control]) {
        await expect(disk.access(target)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    }
    expect(state.responsibilities.size).toBe(0)
  }
  const close = async () => {
    io.mkdir = undefined
    io.releaseFailure = false
    await Promise.allSettled(workspaces.map(workspace => workspace.release()))
    await Promise.allSettled(releases)
    for (const instance of managers) await instance.close()
    if (previousCache === undefined) delete globals[cacheKey]
    else globals[cacheKey] = previousCache
    if (previousHot === undefined) delete globals[hotKey]
    else globals[hotKey] = previousHot
    await disk.rm(root, { recursive: true, force: true })
  }
  return { root, clock, manager, state, options, workspaces, releaseCalls, releases, released, next, identity, active, gone, close }
}

describe('CE01 CE02 CE07 生产边界', () => {
  it('CE01 纯根不建目录或disposer，同根复用，查询不创建且关闭换代即失效', async () => {
    const test = await fixture()
    try {
      const before = listDisposers()
      expect(getCurrentCacheManager()).toBeUndefined()
      expect(globals[cacheKey]).toBeUndefined()
      const options = resolveProductionCacheOptions(Config.app)
      expect(options).toEqual({
        mediaRoot: join(TempPath, basename(PluginPath), 'cache-workspace', 'media'),
        htmlRoot: join(TempPath, basename(PluginPath), 'cache-workspace', 'html'),
        policy: resolveCacheConfig(Config.app).policy
      })
      expect(listDisposers()).toEqual(before)
      await expect(disk.access(options.mediaRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      const manager = getCacheManager(options)
      expect(getCacheManager(options)).toBe(manager)
      expect(getCurrentCacheManager()).toBe(manager)
      expect(() => getCacheManager({ ...options, mediaRoot: join(TempPath, 'other') })).toThrow('CACHE_ROOTS_CHANGED')
      getHotReloadRuntime().generation++
      const registered = listDisposers()
      expect(getCurrentCacheManager()).toBeUndefined()
      expect(listDisposers()).toEqual(registered)
      getHotReloadRuntime().generation--
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      const close = manager.close.bind(manager)
      vi.spyOn(manager, 'close').mockImplementation(async () => { entered.resolve(); await gate.promise; await close() })
      const closing = runDisposers()
      await entered.promise
      expect(getCurrentCacheManager()).toBeUndefined()
      gate.resolve()
      await closing
      expect(getCurrentCacheManager()).toBeUndefined()
      expect(listDisposers()).toEqual([])
    } finally {
      await runDisposers()
      await test.close()
    }
  })

  it.each([true, false])('CE02 %s 快照不跟全局翻转，false嵌套遮断父scope', async removeCache => {
    const test = await fixture()
    const previous = Config.app.removeCache
    getHotReloadRuntime().admittingNewTasks = true
    try {
      Config.app.removeCache = removeCache
      await withMediaTaskScope({ removeCache, manager: test.manager }, async () => {
        Config.app.removeCache = !removeCache
        expect(currentRemoveCacheSnapshot()).toBe(removeCache)
        expect(resolveEffectiveRemoveCache()).toBe(removeCache)
        expect(currentMediaCacheManager()).toBe(removeCache ? test.manager : undefined)
        const parent = currentMediaDirectories()
        expect(Boolean(parent)).toBe(removeCache)
        await withMediaTaskScope({ removeCache: false }, async () => {
          expect(currentRemoveCacheSnapshot()).toBe(false)
          expect(currentMediaDirectories()).toBeUndefined()
          expect(currentMediaCacheManager()).toBeUndefined()
          beginMediaUse()()
        })
        expect(currentRemoveCacheSnapshot()).toBe(removeCache)
        expect(currentMediaDirectories()).toBe(parent)
        await withMediaScope(undefined, async () => {
          expect(currentRemoveCacheSnapshot()).toBeUndefined()
          expect(currentMediaDirectories()).toBeUndefined()
        })
      })
      expect(test.manager.createWorkspace).toHaveBeenCalledTimes(removeCache ? 1 : 0)
      expect(currentRemoveCacheSnapshot()).toBeUndefined()
      expect(resolveEffectiveRemoveCache()).toBe(!removeCache)
      await Promise.all(test.releases)
    } finally {
      Config.app.removeCache = previous
      await test.close()
    }
  })

  it.each([true, false])('CE02 准入关闭时%s零业务零工作区，显式旁路参数独立生效', async removeCache => {
    const test = await fixture()
    const operation = vi.fn(async () => 'value')
    try {
      await expect(withMediaTaskScope({ removeCache, manager: test.manager }, operation)).rejects.toMatchObject({ code: 'HOT_RELOAD_ADMISSION_CLOSED' })
      expect(operation).not.toHaveBeenCalled()
      expect(test.manager.createWorkspace).not.toHaveBeenCalled()
      getHotReloadRuntime().admittingNewTasks = true
      getHotReloadRuntime().deactivated = true
      await expect(withMediaTaskScope({ removeCache, manager: test.manager }, operation)).rejects.toMatchObject({ code: 'HOT_RELOAD_ADMISSION_CLOSED' })
      expect(operation).not.toHaveBeenCalled()
      expect(test.manager.createWorkspace).not.toHaveBeenCalled()
      expect(await withMediaTaskScope({ removeCache, manager: test.manager, requireAdmission: false }, operation)).toBe('value')
      await Promise.all(test.releases)
    } finally { await test.close() }
  })

  it('CE02 未传manager时复用生产根同代实例', async () => {
    const test = await fixture()
    getHotReloadRuntime().admittingNewTasks = true
    try {
      await withMediaTaskScope({ removeCache: true }, async () => {
        expect(currentMediaCacheManager()).toBe(getCacheManager(resolveProductionCacheOptions(Config.app)))
        expect(currentMediaDirectories()?.video.startsWith(resolveProductionCacheOptions().mediaRoot)).toBe(true)
      })
    } finally {
      await runDisposers()
      await test.close()
    }
  })

  it.each(['create', 'mkdir', 'mkdir-release'])('CE02 Q8 %s失败保留原错误并归还调度责任', async mode => {
    const test = await fixture()
    getHotReloadRuntime().admittingNewTasks = true
    const failure = new Error('原始失败')
    const operation = vi.fn(async () => {})
    if (mode === 'create') vi.mocked(test.manager.createWorkspace).mockRejectedValueOnce(failure)
    else {
      if (mode === 'mkdir-release') {
        const workspace = await test.manager.createWorkspace('media')
        vi.mocked(test.manager.createWorkspace).mockResolvedValueOnce({ ...workspace, release: async () => { throw new Error('清理失败') } })
      }
      io.mkdir = () => { throw failure }
    }
    const scheduler = new ParseScheduler({ concurrency: 1 })
    try {
      await expect(scheduler.submit('failure', () => withMediaTaskScope({ removeCache: true, manager: test.manager }, operation))).rejects.toBe(failure)
      expect(operation).not.toHaveBeenCalled()
      expect(await scheduler.submitMedia('next', async () => 'next')).toBe('next')
    } finally { await test.close() }
  })

  it.each([false, true])('CE02 Q8 release失败=%s，最后消费者结束仍等实际release收尾', async failRelease => {
    const test = await fixture()
    getHotReloadRuntime().admittingNewTasks = true
    const workspace = await test.manager.createWorkspace('media')
    const gate = Promise.withResolvers<void>()
    const releasing = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const originalRelease = workspace.release
    const release = vi.fn(async () => {
      releasing.resolve()
      await gate.promise
      await originalRelease()
      if (failRelease) throw new Error('release失败')
    })
    vi.mocked(test.manager.createWorkspace).mockResolvedValue({ ...workspace, release })
    const scheduler = new ParseScheduler({ concurrency: 1 })
    let endUse = () => {}
    const task = scheduler.submit('owner', () => withMediaTaskScope({ removeCache: true, manager: test.manager }, async () => {
      endUse = beginMediaUse()
      entered.resolve()
      return 'done'
    }))
    const nextOperation = vi.fn(async () => 'next')
    try {
      await entered.promise
      const next = scheduler.submitMedia('next', nextOperation)
      await test.manager.close()
      expect(release).not.toHaveBeenCalled()
      endUse()
      endUse()
      await releasing.promise
      expect(release).toHaveBeenCalledTimes(1)
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      expect(nextOperation).not.toHaveBeenCalled()
      gate.resolve()
      expect(await next).toBe('next')
      expect(await task).toBe('done')
    } finally {
      endUse()
      gate.resolve()
      await task
      await test.close()
    }
  })

  it('CE01 HV01 旧扫描暂停后新scope活文件不入扫描，活动scope投影有反例', async () => {
    const root = join(TempPath, basename(PluginPath), 'danmaku')
    expect(root).toBe(DEFAULT_DANMAKU_TEMP_DIR)
    const test = await fixture(true)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    await disk.mkdir(root, { recursive: true })
    await disk.writeFile(join(root, 'old.ass'), 'old')
    await disk.utimes(join(root, 'old.ass'), 0, 0)
    const sweep = legacySweep.sweepDirectory
    const paused = vi.spyOn(legacySweep, 'sweepDirectory').mockImplementation(async (dir, options) => {
      expect(dir).toBe(root)
      entered.resolve()
      await resume.promise
      return await sweep(dir, options)
    })
    const scanning = runProductionCacheSweep('manual')
    try {
      await entered.promise
      await withMediaScope(test.manager, async () => {
        const file = join(Common.tempDri.video, 'active.mp4')
        await disk.writeFile(file, 'active')
        await disk.utimes(file, 0, 0)
        resume.resolve()
        expect((await scanning).legacy.removed).toBe(1)
        expect(await disk.readFile(file, 'utf8')).toBe('active')
        expect(Common.tempDri.video).not.toBe(join(TempPath, 'kkk', 'kkkdownload', 'video'))
        expect((await sweep(Common.tempDri.video, { olderThanMs: 0 })).removed).toBe(1)
      })
    } finally {
      resume.resolve()
      await scanning
      paused.mockRestore()
      await test.close()
    }
  })

  it('CE07 受管文件force也不unlink，责任结束前sweep保留且查询不懒建', async () => {
    const test = await fixture(true)
    try {
      await withMediaScope(test.manager, async () => {
        const file = join(Common.tempDri.video, 'active.mp4')
        await disk.writeFile(file, 'active')
        expect(await Common.removeFile(file, true)).toBe(true)
        expect(await Common.removeFile(file)).toBe(true)
        test.clock.now += 1000
        await test.manager.sweep()
        expect(await disk.readFile(file, 'utf8')).toBe('active')
      })
      await Promise.all(test.releases)
      await runDisposers()
      const before = listDisposers()
      const file = join(test.root, 'ordinary.mp4')
      await disk.writeFile(file, 'ordinary')
      await Common.removeFile(file, true)
      expect(getCurrentCacheManager()).toBeUndefined()
      expect(listDisposers()).toEqual(before)
    } finally { await test.close() }
  })

  it.each([true, false])('CE07 普通删除和预览默认值遵守%s快照，force仍生效', async removeCache => {
    const test = await fixture()
    const previous = Config.app.removeCache
    getHotReloadRuntime().admittingNewTasks = true
    const file = join(Common.tempDri.video, `snapshot-${removeCache}.mp4`)
    await disk.mkdir(dirname(file), { recursive: true })
    await disk.writeFile(file, 'ordinary')
    try {
      await withMediaTaskScope({ removeCache, manager: test.manager }, async () => {
        Config.app.removeCache = !removeCache
        expect(Common.registerVideoPreview(file)?.removeCache).toBe(removeCache)
        expect(await Common.removeFile(file)).toBe(true)
        if (removeCache) await expect(disk.access(file)).rejects.toMatchObject({ code: 'ENOENT' })
        else {
          expect(await disk.readFile(file, 'utf8')).toBe('ordinary')
          expect(await Common.removeFile(file, true)).toBe(true)
          await expect(disk.access(file)).rejects.toMatchObject({ code: 'ENOENT' })
        }
      })
    } finally {
      Config.app.removeCache = previous
      await test.close()
    }
  })
})

describe('媒体 scope 与核心交接', () => {
  it.each(['normal', 'mkdir', 'create'])('Q8：分配超时后的%s收尾完成前不释放调度槽', async mode => {
    const test = await fixture()
    const workspace = await test.manager.createWorkspace('media')
    const allocation = Promise.withResolvers<typeof workspace>()
    const cleanup = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const failure = new Error('scope failed')
    const originalRelease = workspace.release.bind(workspace)
    const release = vi.fn(async (retainMs?: number) => {
      await cleanup.promise
      await originalRelease(retainMs)
    })
    vi.mocked(test.manager.createWorkspace).mockImplementation(async () => {
      entered.resolve()
      return await allocation.promise
    })
    if (mode === 'mkdir') io.mkdir = () => { throw failure }
    vi.useFakeTimers()
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100 })
    const execution = scheduler.submit('allocating-scope', () => withMediaScope(test.manager, async () => 'done'))
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      const next = scheduler.submitMedia('after-scope', async () => 'next')
      await vi.advanceTimersByTimeAsync(100)
      expect((await observed).code).toBe('ERR_REQUEST_TIMEOUT')
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1, pending: 1 })
      vi.useRealTimers()
      if (mode === 'create') allocation.reject(failure)
      else allocation.resolve({ ...workspace, release })
      if (mode !== 'create') {
        await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))
        expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
        expect(release.mock.calls[0]).toEqual(mode === 'mkdir' ? [0] : [])
      }
      cleanup.resolve()
      expect(await next).toBe('next')
    } finally {
      vi.useRealTimers()
      allocation.resolve(workspace)
      cleanup.resolve()
      await test.close()
    }
  })

  it('T02 核心拒绝创建保留原错误，业务不进入', async () => {
    const test = await fixture()
    const failure = new Error('创建拒绝')
    vi.mocked(test.manager.createWorkspace).mockRejectedValueOnce(failure)
    const operation = vi.fn(async () => {})
    try {
      await expect(withMediaScope(test.manager, operation)).rejects.toBe(failure)
      expect(operation).not.toHaveBeenCalled()
      expect(test.state.responsibilities.size).toBe(0)
      await expect(disk.access(test.options.mediaRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await test.close()
    }
  })

  it('T02 第二个子目录失败仅release(0)，保留mkdir原错误', async () => {
    const test = await fixture()
    const failure = new Error('images目录拒绝')
    const operation = vi.fn(async () => {})
    io.mkdir = pathname => { if (basename(pathname) === 'images') throw failure }
    try {
      await expect(withMediaScope(test.manager, operation)).rejects.toBe(failure)
      expect(operation).not.toHaveBeenCalled()
      expect(test.releaseCalls).toEqual([{ path: test.workspaces[0]?.path, retainMs: 0 }])
      const workspace = test.workspaces[0]!.path
      expect((await disk.stat(join(workspace, 'video'))).isDirectory()).toBe(true)
      await expect(disk.access(join(workspace, 'images'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await test.identity(workspace)).metadata).toMatchObject({ lastEndedAt: 1000, expiresAt: 1000 })
      io.mkdir = undefined
      test.clock.now++
      await test.gone()
    } finally {
      await test.close()
    }
  })

  it('T02 分配期间父取消，目录交付后原取消检查阻止业务IO', async () => {
    const test = await fixture()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const controller = new AbortController()
    const reason = new Error('分配期间取消')
    const write = vi.fn(async () => {})
    io.mkdir = async pathname => {
      if (basename(pathname) === 'images') {
        entered.resolve()
        await gate.promise
      }
    }
    const execution = withMediaScope(test.manager, async () => {
      controller.signal.throwIfAborted()
      await write()
    })
    const observed = execution.catch(error => error)
    try {
      await entered.promise
      controller.abort(reason)
      gate.resolve()
      expect(await observed).toBe(reason)
      expect(write).not.toHaveBeenCalled()
      await test.released.promise
      expect(test.releaseCalls).toHaveLength(1)
      test.clock.now += 101
      await test.gone()
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, observed])
      await test.close()
    }
  })

  it('T04 undefined遮断父scope，父目录恢复且结束后拒绝误用', async () => {
    const test = await fixture()
    const traditional = Common.tempDri
    let staleRead: (() => void) | undefined
    let file = ''
    try {
      expect(currentMediaDirectories()).toBeUndefined()
      beginMediaUse()()
      const result = await withMediaScope(test.manager, async () => {
        const parent = Common.tempDri
        file = join(parent.video, 'video.mp4')
        await disk.writeFile(file, '父任务')
        await test.active(dirname(parent.video))
        const detached = await withMediaScope(undefined, async () => {
          await Promise.resolve()
          expect(currentMediaDirectories()).toBeUndefined()
          expect(Common.tempDri).toEqual(traditional)
          beginMediaUse()()
          return '存档'
        })
        expect(detached).toBe('存档')
        expect(Common.tempDri).toEqual(parent)
        expect(test.workspaces).toHaveLength(1)
        const storage = getMediaScopeStorage()
        const scope = storage.getStore()
        staleRead = () => storage.run(scope, () => {
          expect(() => currentMediaDirectories()).toThrow('MEDIA_SCOPE_ENDED')
          expect(() => beginMediaUse()).toThrow('MEDIA_SCOPE_ENDED')
        })
        return '父任务结果'
      })
      expect(result).toBe('父任务结果')
      await test.released.promise
      staleRead!()
      expect(await disk.readFile(file, 'utf8')).toBe('父任务')
      test.clock.now += 99
      await test.manager.sweep()
      expect(await disk.readFile(file, 'utf8')).toBe('父任务')
      test.clock.now += 2
      await test.gone()
    } finally {
      await test.close()
    }
  })

  it('T09 同scope共享源及派生文件，A结束不释放B，结束函数幂等', async () => {
    const test = await fixture()
    let endFirst = () => {}
    let endSecond = () => {}
    let workspace = ''
    let source = ''
    let derived = ''
    try {
      await withMediaScope(test.manager, async () => {
        workspace = dirname(currentMediaDirectories()!.video)
        source = join(workspace, 'video', 'video.mp4')
        derived = join(workspace, 'video', 'compressed.mp4')
        await disk.writeFile(source, '源')
        await disk.writeFile(derived, '产物')
        endFirst = beginMediaUse()
        endSecond = beginMediaUse()
      })
      endFirst()
      endFirst()
      test.clock.now += 1000
      await test.manager.sweep()
      await test.active(workspace)
      expect(await disk.readFile(source, 'utf8')).toBe('源')
      expect(await disk.readFile(derived, 'utf8')).toBe('产物')
      expect(test.releaseCalls).toHaveLength(0)
      endSecond()
      endSecond()
      await test.released.promise
      expect(test.releaseCalls).toHaveLength(1)
      expect((await test.identity(workspace)).metadata).toMatchObject({ lastEndedAt: 2000, expiresAt: 2100 })
      test.clock.now = 2099
      await test.manager.sweep()
      expect(await disk.readFile(derived, 'utf8')).toBe('产物')
      test.clock.now = 2101
      await test.gone()
    } finally {
      endFirst()
      endSecond()
      await test.close()
    }
  })

  it('T09 跨scope先retain再交接，源和产物各保留，旧同名回收不碰新对象', async () => {
    const test = await fixture()
    let endOwner = () => {}
    let source = ''
    let derived = ''
    let replacement = ''
    let releaseSource = async () => {}
    let releaseDerived = async () => {}
    let endReplacement = () => {}
    try {
      await withMediaScope(test.manager, async () => {
        source = join(currentMediaDirectories()!.video, 'video.mp4')
        derived = join(currentMediaDirectories()!.video, 'motion.mp4')
        await disk.writeFile(source, '旧源')
        await disk.writeFile(derived, '旧产物')
        endOwner = beginMediaUse()
      })
      await withMediaScope(test.manager, async () => {
        replacement = join(currentMediaDirectories()!.video, 'video.mp4')
        await disk.writeFile(replacement, '新源')
        expect(test.manager.isManaged(source)).toBe(true)
        releaseSource = await test.manager.retainFile(source)
        releaseDerived = await test.manager.retainFile(derived)
        await test.active(dirname(dirname(source)), 3)
        endReplacement = beginMediaUse()
        endOwner()
      })
      await test.released.promise
      test.clock.now += 1000
      await test.manager.sweep()
      await test.active(dirname(dirname(source)), 2)
      expect(await disk.readFile(source, 'utf8')).toBe('旧源')
      expect(await disk.readFile(derived, 'utf8')).toBe('旧产物')
      expect(await disk.readFile(replacement, 'utf8')).toBe('新源')
      const oldInfo = await test.identity(dirname(dirname(source)))
      const newInfo = await test.active(dirname(dirname(replacement)))
      expect(oldInfo.owner.workspaceNonce).not.toBe(newInfo.owner.workspaceNonce)
      await releaseSource()
      await releaseDerived()
      expect((await test.identity(dirname(dirname(source)))).metadata).toMatchObject({ lastEndedAt: 2000, expiresAt: 2100 })
      test.clock.now = 2099
      await test.manager.sweep()
      expect(await disk.readFile(source, 'utf8')).toBe('旧源')
      test.clock.now = 2101
      for (let round = 0; round < 8; round++) await test.manager.sweep()
      for (const target of [dirname(dirname(source)), oldInfo.tomb, oldInfo.control]) {
        await expect(disk.access(target)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      expect(await disk.readFile(replacement, 'utf8')).toBe('新源')
      await test.active(dirname(dirname(replacement)))
      test.workspaces.shift()
      endReplacement()
      await Promise.all(test.releases)
      test.clock.now += 101
      await test.gone()
    } finally {
      endOwner()
      endReplacement()
      await Promise.allSettled([releaseSource(), releaseDerived()])
      await test.close()
    }
  })

  it('T10 换代共享ALS，旧消费者结束后由同lifecycle恢复IO失败且endedAt不后移', async () => {
    const test = await fixture(true)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const tailRead = Promise.withResolvers<void>()
    const endGate = Promise.withResolvers<void>()
    let oldFile = ''
    let newFile = ''
    let readCurrentDirectories = () => Common.tempDri
    const execution = withMediaScope(test.manager, async () => {
      oldFile = join(Common.tempDri.video, 'video.mp4')
      await disk.writeFile(oldFile, '旧代')
      entered.resolve()
      await resume.promise
      expect(Common.tempDri.video).toBe(dirname(oldFile))
      expect(readCurrentDirectories().video).toBe(dirname(oldFile))
      tailRead.resolve()
      await endGate.promise
    })
    try {
      await entered.promise
      const shared = globals[cacheKey]
      await runDisposers()
      const hotRuntime = globals[hotKey] as { generation: number }
      hotRuntime.generation++
      vi.resetModules()
      const newCommon = await import('@/module/utils/host/Common')
      const newRuntime = await import('@/module/utils/cache/runtime')
      const oldRuntime = await import('@/module/utils/cache/media-scope')
      expect(oldRuntime.currentMediaDirectories()).toBeUndefined()
      readCurrentDirectories = () => newCommon.default.tempDri
      const next = test.next()
      expect(next).not.toBe(test.manager)
      expect(newRuntime.getCacheManager(test.options)).toBe(next)
      expect(globals[cacheKey]).toBe(shared)
      resume.resolve()
      await Promise.race([tailRead.promise, execution])
      await withMediaScope(next, async () => {
        newFile = join(Common.tempDri.video, 'video.mp4')
        expect(dirname(newFile)).not.toBe(dirname(oldFile))
        await disk.writeFile(newFile, '新代')
      })
      await Promise.all(test.releases)
      test.clock.now = 2000
      await next.sweep()
      expect(await disk.readFile(oldFile, 'utf8')).toBe('旧代')
      await test.active(dirname(dirname(oldFile)))
      const ended = [...test.state.responsibilities.values()].find(record => record.workspace.owner.originalName === basename(dirname(dirname(oldFile))))
      const oldInfo = await test.identity(dirname(dirname(oldFile)))
      expect(ended).toMatchObject({ state: 'active' })
      io.releaseFailures = 0
      io.releaseFailure = true
      endGate.resolve()
      await execution
      await Promise.all(test.releases)
      expect(ended).toMatchObject({ state: 'ended', endedAt: 2000, retainMs: 100 })
      const proofs = await disk.readdir(join(oldInfo.control, 'done'))
      expect(proofs).toHaveLength(1)
      expect(JSON.parse(await disk.readFile(join(oldInfo.control, 'done', proofs[0]!), 'utf8'))).toMatchObject({ endedAt: 2000, retainMs: 100 })
      await next.sweep()
      expect(io.releaseFailures).toBeGreaterThan(0)
      expect(await disk.readFile(oldFile, 'utf8')).toBe('旧代')
      io.releaseFailure = false
      test.clock.now = 2099
      await next.sweep()
      expect((await test.identity(dirname(dirname(oldFile)))).metadata).toMatchObject({ lastEndedAt: 2000, expiresAt: 2100 })
      expect(await disk.readFile(oldFile, 'utf8')).toBe('旧代')
      expect(ended).toMatchObject({ endedAt: 2000 })
      test.clock.now = 2101
      test.workspaces.splice(1, 1)
      await test.gone(next)
      await expect(disk.access(newFile)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      resume.resolve()
      endGate.resolve()
      await Promise.allSettled([execution])
      await test.close()
    }
  })

  it('T11 普通责任槽满时在业务IO前背压，归还占用后可准入', async () => {
    const test = await fixture()
    const seed = await test.manager.createWorkspace('media')
    const seedRecord = [...test.state.responsibilities.values()][0]!
    const ids = Array.from({ length: 1919 }, (_, index) => `scope-capacity-${index}`)
    for (const id of ids) test.state.responsibilities.set(id, { ...seedRecord, id })
    const operation = vi.fn(async () => {})
    const writesBefore = io.writes
    try {
      await expect(withMediaScope(test.manager, operation)).rejects.toMatchObject({ code: 'CACHE_BACKPRESSURE' })
      expect(operation).not.toHaveBeenCalled()
      expect(io.writes).toBe(writesBefore)
      expect(test.workspaces).toHaveLength(1)
      for (const id of ids) test.state.responsibilities.delete(id)
      await seed.release()
      await withMediaScope(test.manager, operation)
      expect(operation).toHaveBeenCalledTimes(1)
      await Promise.all(test.releases)
      test.clock.now += 101
      await test.gone()
    } finally {
      for (const id of ids) test.state.responsibilities.delete(id)
      await test.close()
    }
  })

  it('T12 导入与无scope执行无目录、timer或清扫，原错误与成功结果保持', async () => {
    const test = await fixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const writesBefore = io.writes
    const sweep = vi.spyOn(CacheManager.prototype, 'sweep')
    const failure = new Error('原业务错误')
    try {
      vi.resetModules()
      const scope = await import('@/module/utils/cache/media-scope')
      const runtime = await import('@/module/utils/cache/runtime')
      const common = await import('@/module/utils/host/Common')
      const tasks = await import('@/module/utils/parse/media-tasks')
      expect(runtime.getCacheManager).toBeTypeOf('function')
      expect(common.default.tempDri).toEqual(Common.tempDri)
      expect(scope.currentMediaDirectories()).toBeUndefined()
      await expect(scope.withMediaScope(undefined, async () => { throw failure })).rejects.toBe(failure)
      await expect(tasks.runMediaTasks({ video: async () => {} })).resolves.toEqual({ succeeded: ['video'], failures: [] })
      await expect(runMediaTasks({})).resolves.toEqual({ succeeded: [], failures: [] })
      expect(io.writes).toBe(writesBefore)
      expect(vi.getTimerCount()).toBe(0)
      expect(sweep).not.toHaveBeenCalled()
      expect(test.state.responsibilities.size).toBe(0)
      await expect(disk.access(test.options.mediaRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      sweep.mockRestore()
      vi.useRealTimers()
      await test.close()
    }
  })
})

describe('CE02-T05 / HV06 五平台解析消费者双向 removeCache 快照', () => {
  const createConsumerHarness = async () => {
    const [
      commonMod,
      scopeMod,
      workspaceMod,
      schedulerMod
    ] = await Promise.all([
      import('@/module/utils/host/Common'),
      import('@/module/utils/cache/media-scope'),
      import('@/module/utils/cache/workspace'),
      import('@/module/utils/parse/ParseScheduler')
    ])
    const activeConfig = mockConfig
    const activeCommon = commonMod.default
    const root = await disk.mkdtemp(join(tmpdir(), 'kkk-ce02-consumers-'))
    const manager = new workspaceMod.CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle: workspaceMod.createCacheLifecycle(),
      generation: 0
    })
    const scheduler = new schedulerMod.ParseScheduler({ concurrency: 1 })
    await disk.mkdir(activeCommon.tempDri.video, { recursive: true })
    await disk.mkdir(activeCommon.tempDri.images, { recursive: true })

    const previousSegment = globals.segment
    globals.segment = {
      image: (file: string) => ({ type: 'image', file }),
      text: (text: string) => ({ type: 'text', text }),
      video: (file: string) => ({ type: 'video', file }),
      record: (file: string) => ({ type: 'record', file })
    }

    const resetMocks = () => {
      consumerMocks.downloadStream = async () => ({ filepath: '', totalBytes: 0 })
      consumerMocks.getData = async () => Buffer.from('stub')
      consumerMocks.downloadFile = async () => ({ filepath: '', totalBytes: 0 })
      consumerMocks.uploadFile = async () => true
      consumerMocks.mergeFile = async () => undefined
      consumerMocks.processImageUrl = async () => 'file://mock.jpg'
      consumerMocks.fetchNoteDetail = async () => ({ items: [] })
    }
    resetMocks()

    return {
      root,
      Config: activeConfig,
      Common: activeCommon,
      withMediaTaskScope: scopeMod.withMediaTaskScope,
      manager,
      scheduler,
      close: async () => {
        resetMocks()
        if (previousSegment === undefined) delete globals.segment
        else globals.segment = previousSegment
        await manager.close()
        await disk.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      }
    }
  }

  it.each([
    [true, false],
    [false, true]
  ] as const)('HV06 Bilibili.downloadMergedStream 在 %s → %s 单运行槽切换下锁定开工快照', async (initial, flipped) => {
    const harness = await createConsumerHarness()
    const { Bilibili } = await import('@/module/platform/bilibili/parse/bilibili')
    try {
      harness.Config.bilibili = { burnDanmaku: false }
      harness.Config.app.removeCache = initial

      const uploadedNames: Record<string, string> = {}
      const aEntered = Promise.withResolvers<void>()
      const aResume = Promise.withResolvers<void>()
      let callSeq = 0

      consumerMocks.downloadFile = async () => {
        const file = join(harness.Common.tempDri.video, `stream_${++callSeq}.m4s`)
        await disk.writeFile(file, 'part')
        return { filepath: file, totalBytes: 4 }
      }
      consumerMocks.mergeFile = async (_label: unknown, opts: unknown) => {
        const mergeOpts = opts as { resultPath: string, callback: (ok: boolean, resultPath: string) => Promise<boolean> }
        await disk.writeFile(mergeOpts.resultPath, 'merged')
        if (!uploadedNames.A_entered) {
          uploadedNames.A_entered = '1'
          aEntered.resolve()
          await aResume.promise
        }
        await mergeOpts.callback(true, mergeOpts.resultPath)
      }
      consumerMocks.uploadFile = async (_e: unknown, file: unknown) => {
        const filepath = (file as { filepath: string }).filepath
        const tag = uploadedNames.A ? 'B' : 'A'
        uploadedNames[tag] = basename(filepath)
        await disk.rm(filepath, { force: true })
        return true
      }

      const runMergeJob = async (archiveBase: string) => {
        const instance = new Bilibili(
          { reply: vi.fn(async () => ({ message_id: '1' })) } as never,
          { type: 'one_video', USER: { STATUS: 'isLogin' } }
        )
        instance.downloadfilename = archiveBase
        const ok = await instance.getvideo({
          infoData: { data: { bvid: 'BV1test' } } as never,
          playUrlData: {
            data: {
              dash: {
                video: [{ id: 80, base_url: 'https://example.com/v.m4s' }],
                audio: [{ id: 30280, base_url: 'https://example.com/a.m4s' }]
              }
            }
          } as never,
          danmakuList: []
        })
        expect(ok).toBe(true)
      }

      const taskA = harness.scheduler.submit('bili-merge-a', async () =>
        await harness.withMediaTaskScope({
          removeCache: Boolean(harness.Config.app.removeCache),
          manager: harness.manager,
          requireAdmission: false
        }, async () => await runMergeJob('archive_bili_a'))
      )

      await aEntered.promise
      harness.Config.app.removeCache = flipped

      const taskB = harness.scheduler.submit('bili-merge-b', async () =>
        await harness.withMediaTaskScope({
          removeCache: Boolean(harness.Config.app.removeCache),
          manager: harness.manager,
          requireAdmission: false
        }, async () => await runMergeJob('archive_bili_b'))
      )

      expect(harness.scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      aResume.resolve()
      await Promise.all([taskA, taskB])

      if (initial) expect(uploadedNames.A).toMatch(/^tmp_\d+_[0-9a-f-]+\.mp4$/)
      else expect(uploadedNames.A).toBe('archive_bili_a.mp4')

      if (flipped) expect(uploadedNames.B).toMatch(/^tmp_\d+_[0-9a-f-]+\.mp4$/)
      else expect(uploadedNames.B).toBe('archive_bili_b.mp4')
    } finally {
      await harness.close()
    }
  })

  it.each([
    [true, false],
    [false, true]
  ] as const)('HV06 Bilibili parseDrawDynamic 与 parseArticleDynamic 在 %s → %s 单运行槽切换下锁定开工快照', async (initial, flipped) => {
    const harness = await createConsumerHarness()
    const { parseDynamicInfo } = await import('@/module/platform/bilibili/parse/dynamic-parse')
    const removeSpy = vi.spyOn(harness.Common, 'removeFile')
    try {
      harness.Config.bilibili = { bilibiliTip: ['dynamic'], dynamicContent: [] }

      const runVariant = async (kind: 'draw' | 'article') => {
        harness.Config.app.removeCache = initial
        const removed = new Set<string>()
        removeSpy.mockImplementation(async (filepath: string) => {
          removed.add(filepath)
          await disk.rm(filepath, { force: true })
          return true
        })

        const aEntered = Promise.withResolvers<void>()
        const aResume = Promise.withResolvers<void>()
        const recordedFiles: string[] = []
        let firstCall = true

        consumerMocks.processImageUrl = async (_url: unknown, _title: unknown, _idx: unknown, _headers: unknown, context: unknown) => {
          const imgCtx = context as { onTempFile?: (filepath: string) => void } | undefined
          if (firstCall) {
            firstCall = false
            aEntered.resolve()
            await aResume.promise
          }
          const file = join(harness.root, `${kind}_${recordedFiles.length}.jpg`)
          await disk.writeFile(file, 'img')
          recordedFiles.push(file)
          imgCtx?.onTempFile?.(file)
          throw new Error(`abort-${kind}-before-transfer`)
        }

        const makeDynamicCtx = () => {
          let item: Record<string, unknown>
          if (kind === 'draw') {
            item = {
              id_str: '10001',
              type: 'DYNAMIC_TYPE_DRAW',
              modules: {
                module_author: { mid: 1, name: 'UP', face: '', pub_time: '刚刚', pub_ts: 1700000000, pendant: { image: '' } },
                module_dynamic: {
                  major: {
                    opus: {
                      pics: [{ url: 'https://example.com/draw.jpg' }],
                      summary: { text: '图文', rich_text_nodes: [] }
                    }
                  }
                },
                module_stat: { like: { count: 1 }, comment: { count: 0 }, forward: { count: 0 } }
              }
            }
          } else {
            item = {
              id_str: '10002',
              type: 'DYNAMIC_TYPE_ARTICLE',
              basic: { rid_str: '888' },
              modules: {
                module_author: { mid: 1, name: 'UP', face: '', pub_time: '刚刚', pub_ts: 1700000000, pendant: { image: '' } },
                module_dynamic: {
                  major: {
                    article: { title: '专栏标题', covers: [] }
                  }
                },
                module_stat: { like: { count: 1 }, comment: { count: 0 }, forward: { count: 0 } }
              }
            }
          }
          return {
            e: { reply: vi.fn(async () => ({ message_id: '1' })), bot: {} },
            amagi: {
              bilibili: {
                fetchDynamicDetail: vi.fn(async () => ({
                  data: {
                    data: {
                      item
                    }
                  }
                })),
                fetchUserCard: vi.fn(async () => ({
                  data: {
                    data: {
                      card: { mid: 1, name: 'UP', face: '', attention: 1 },
                      follower: 1,
                      like_num: 1
                    }
                  }
                })),
                fetchArticleInfo: vi.fn(async () => ({
                  data: { data: { title: '专栏标题', summary: '摘要', categories: [], stats: {} } }
                })),
                fetchArticleContent: vi.fn(async () => ({
                  data: {
                    data: {
                      opus: {
                        content: {
                          paragraphs: [{ para_type: 2, pic: { pics: [{ url: 'https://example.com/article.jpg' }] } }]
                        }
                      }
                    }
                  }
                })),
                fetchComments: vi.fn(async () => ({ data: { replies: [] } }))
              }
            }
          }
        }

        const taskA = harness.scheduler.submit(`bili-${kind}-a`, async () =>
          await harness.withMediaTaskScope({
            removeCache: Boolean(harness.Config.app.removeCache),
            manager: harness.manager,
            requireAdmission: false
          }, async () => await parseDynamicInfo(makeDynamicCtx() as never, { type: 'dynamic_info', dynamic_id: '10001' } as never))
        )

        await aEntered.promise
        harness.Config.app.removeCache = flipped

        const taskB = harness.scheduler.submit(`bili-${kind}-b`, async () =>
          await harness.withMediaTaskScope({
            removeCache: Boolean(harness.Config.app.removeCache),
            manager: harness.manager,
            requireAdmission: false
          }, async () => await parseDynamicInfo(makeDynamicCtx() as never, { type: 'dynamic_info', dynamic_id: '10002' } as never))
        )

        expect(harness.scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
        aResume.resolve()
        await Promise.all([taskA, taskB])

        expect(recordedFiles).toHaveLength(2)
        expect(removed.has(recordedFiles[0]!)).toBe(initial)
        expect(removed.has(recordedFiles[1]!)).toBe(flipped)
      }

      await runVariant('draw')
      await runVariant('article')
    } finally {
      removeSpy.mockRestore()
      await harness.close()
    }
  })

  it.each([
    [true, false],
    [false, true]
  ] as const)('HV06 buildLivePhotoMessagesBatch 中止分支在 %s → %s 单运行槽切换下锁定开工快照', async (initial, flipped) => {
    const harness = await createConsumerHarness()
    const { buildLivePhotoMessagesBatch } = await import('@/module/platform/common/live-photo')
    const removeSpy = vi.spyOn(harness.Common, 'removeFile')
    try {
      harness.Config.app.removeCache = initial
      const removed = new Set<string>()
      removeSpy.mockImplementation(async (filepath: string) => {
        removed.add(filepath)
        await disk.rm(filepath, { force: true })
        return true
      })

      const controllerA = new AbortController()
      const controllerB = new AbortController()
      const reasonA = new Error('live-photo-abort-a')
      const reasonB = new Error('live-photo-abort-b')
      const filesByTag: Record<'A' | 'B', string[]> = { A: [], B: [] }
      const aDownloadsReady = Promise.withResolvers<void>()
      const bDownloadsReady = Promise.withResolvers<void>()

      consumerMocks.downloadStream = async options => {
        const filepath = String(options.filepath)
        const signal = options.signal as AbortSignal
        const tag: 'A' | 'B' = filepath.includes('liveA') ? 'A' : 'B'
        await disk.mkdir(dirname(filepath), { recursive: true })
        await disk.writeFile(filepath, 'live-source')
        filesByTag[tag].push(filepath)
        if (tag === 'A' && filesByTag.A.length === 2) aDownloadsReady.resolve()
        if (tag === 'B' && filesByTag.B.length === 2) bDownloadsReady.resolve()
        return await new Promise((_resolve, reject) => {
          const onAbort = () => reject(signal.reason ?? new Error('aborted'))
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        })
      }

      const taskA = harness.scheduler.submit('live-a', async () =>
        await harness.withMediaTaskScope({
          removeCache: Boolean(harness.Config.app.removeCache),
          manager: harness.manager,
          requireAdmission: false
        }, async () => await buildLivePhotoMessagesBatch([
          { staticUrl: 'https://example.com/a.jpg', liveVideoUrl: 'https://example.com/a.mp4' }
        ], {
          platform: 'liveA',
          itemTimeoutMs: { download: 60_000, compose: 60_000 },
          signal: controllerA.signal
        }))
      )

      await aDownloadsReady.promise
      harness.Config.app.removeCache = flipped

      const taskB = harness.scheduler.submit('live-b', async () =>
        await harness.withMediaTaskScope({
          removeCache: Boolean(harness.Config.app.removeCache),
          manager: harness.manager,
          requireAdmission: false
        }, async () => await buildLivePhotoMessagesBatch([
          { staticUrl: 'https://example.com/b.jpg', liveVideoUrl: 'https://example.com/b.mp4' }
        ], {
          platform: 'liveB',
          itemTimeoutMs: { download: 60_000, compose: 60_000 },
          signal: controllerB.signal
        }))
      )

      expect(harness.scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      controllerA.abort(reasonA)
      await expect(taskA).rejects.toBe(reasonA)

      await bDownloadsReady.promise
      controllerB.abort(reasonB)
      await expect(taskB).rejects.toBe(reasonB)

      expect(filesByTag.A).toHaveLength(2)
      expect(filesByTag.B).toHaveLength(2)
      for (const file of filesByTag.A) expect(removed.has(file)).toBe(initial)
      for (const file of filesByTag.B) expect(removed.has(file)).toBe(flipped)
    } finally {
      removeSpy.mockRestore()
      await harness.close()
    }
  })

  it.each([
    [true, false],
    [false, true]
  ] as const)('HV06 Douyin runDouyinOneWork 图集/合辑/BGM/封面分支在 %s → %s 单运行槽切换下锁定开工快照', async (initial, flipped) => {
    const harness = await createConsumerHarness()
    const { runDouyinOneWork } = await import('@/module/platform/douyin/parse/one-work')
    const removeSpy = vi.spyOn(harness.Common, 'removeFile')
    try {
      const runDouyinMode = async (isSlides: boolean) => {
        harness.Config.douyin = {
          sendContent: isSlides ? ['image'] : ['info', 'image', 'music'],
          douyinTip: ['视频', '图集', '背景音乐'],
          videoInfoMode: 'text',
          displayContent: ['cover', 'title']
        }
        harness.Config.app.removeCache = initial
        const removed = new Set<string>()
        removeSpy.mockImplementation(async (filepath: string) => {
          removed.add(filepath)
          await disk.rm(filepath, { force: true })
          return true
        })

        const aEntered = Promise.withResolvers<void>()
        const aResume = Promise.withResolvers<void>()
        const tempByJob: Record<'A' | 'B', string[]> = { A: [], B: [] }
        const archiveDirs: Record<'A' | 'B', string> = { A: '', B: '' }
        consumerMocks.getData = async () => Buffer.from('douyin-archive')
        consumerMocks.processImageUrl = async (_url: unknown, title: unknown, _idx: unknown, _headers: unknown, context: unknown) => {
          const imgCtx = context as { onTempFile?: (filepath: string) => void } | undefined
          const tag: 'A' | 'B' = String(title).includes('作品A') ? 'A' : 'B'
          const file = join(harness.root, `dy_${isSlides ? 'slides' : 'gallery'}_${tag}_${tempByJob[tag].length}.jpg`)
          await disk.writeFile(file, 'dy-img')
          tempByJob[tag].push(file)
          imgCtx?.onTempFile?.(file)
          return file
        }

        const executeOneWork = async (tag: 'A' | 'B', gate: boolean) => {
          const title = `作品${tag}_${isSlides ? '合辑' : '图集'}`
          archiveDirs[tag] = join(harness.Common.tempDri.images, title)
          const confirmed = { poster: false, image: false, comment: false, audio: false }
          await runDouyinOneWork({ type: 'one_work', aweme_id: `aweme_${tag}`, is_mp4: false } as never, {
            amagi: {
              douyin: {
                parseWork: async () => {
                  if (gate) {
                    aEntered.resolve()
                    await aResume.promise
                  }
                  return {
                    data: {
                      aweme_detail: {
                        aweme_id: `aweme_${tag}`,
                        aweme_type: 2,
                        is_slides: isSlides,
                        desc: title,
                        preview_title: title,
                        author: { nickname: '作者' },
                        statistics: {},
                        images: [{
                          clip_type: 2,
                          url_list: [
                            `https://example.com/${tag}_0.jpg`,
                            `https://example.com/${tag}_1.jpg`,
                            `https://example.com/${tag}_2.jpg`
                          ]
                        }],
                        music: isSlides ? undefined : { play_url: { uri: `https://example.com/${tag}.mp3`, url_list: [`https://example.com/${tag}.mp3`] } }
                      }
                    }
                  }
                },
                fetchEmojiList: async () => ({ emoji_list: [] })
              }
            } as never,
            e: { reply: vi.fn(async () => ({ message_id: '1' })), bot: {} } as never,
            headers: {},
            flags: {
              is_mp4: false,
              is_slides: false,
              hasProcessedLiveImage: false,
              forceBurnDanmaku: false
            },
            send: vi.fn(async () => ({ message_id: '1' })),
            sendMedia: vi.fn(async (_task, _signal, _msg) => {
              confirmed.poster = true
              confirmed.image = true
              confirmed.audio = true
              return { message_id: '1' }
            }),
            confirmed,
            countOutput: vi.fn(),
            readOutputCount: vi.fn(() => 1),
            finish: vi.fn(() => ({ kind: 'resolved', value: undefined }) as never)
          })
        }

        const taskA = harness.scheduler.submit(`dy-${isSlides ? 'slides' : 'gallery'}-a`, async () =>
          await harness.withMediaTaskScope({
            removeCache: Boolean(harness.Config.app.removeCache),
            manager: harness.manager,
            requireAdmission: false
          }, async () => await executeOneWork('A', true))
        )

        await aEntered.promise
        harness.Config.app.removeCache = flipped

        const taskB = harness.scheduler.submit(`dy-${isSlides ? 'slides' : 'gallery'}-b`, async () =>
          await harness.withMediaTaskScope({
            removeCache: Boolean(harness.Config.app.removeCache),
            manager: harness.manager,
            requireAdmission: false
          }, async () => await executeOneWork('B', false))
        )

        expect(harness.scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
        aResume.resolve()
        await Promise.all([taskA, taskB])

        expect(tempByJob.A.length).toBeGreaterThan(0)
        expect(tempByJob.B.length).toBeGreaterThan(0)
        for (const file of tempByJob.A) expect(removed.has(file)).toBe(initial)
        for (const file of tempByJob.B) expect(removed.has(file)).toBe(flipped)

        if (!isSlides) {
          const checkExists = async (target: string) => await disk.access(target).then(() => true, () => false)
          expect(await checkExists(join(archiveDirs.A, '1.png'))).toBe(!initial)
          expect(await checkExists(join(archiveDirs.A, 'BGM.mp3'))).toBe(!initial)
          expect(await checkExists(join(archiveDirs.B, '1.png'))).toBe(!flipped)
          expect(await checkExists(join(archiveDirs.B, 'BGM.mp3'))).toBe(!flipped)
          await disk.rm(archiveDirs.A, { recursive: true, force: true })
          await disk.rm(archiveDirs.B, { recursive: true, force: true })
        }
      }

      await runDouyinMode(false)
      await runDouyinMode(true)
    } finally {
      removeSpy.mockRestore()
      await harness.close()
    }
  })

  it.each([
    [true, false],
    [false, true]
  ] as const)('HV06 Xiaohongshu.parse 图集支线在 %s → %s 单运行槽切换下锁定开工快照', async (initial, flipped) => {
    const harness = await createConsumerHarness()
    const { Xiaohongshu } = await import('@/module/platform/xiaohongshu/parse/xiaohongshu')
    const removeSpy = vi.spyOn(harness.Common, 'removeFile')
    try {
      harness.Config.cookies = { xiaohongshu: 'xhs_ck=1' }
      harness.Config.xiaohongshu = { sendContent: ['image'] }
      harness.Config.app.removeCache = initial

      const removed = new Set<string>()
      removeSpy.mockImplementation(async (filepath: string) => {
        removed.add(filepath)
        await disk.rm(filepath, { force: true })
        return true
      })

      const aEntered = Promise.withResolvers<void>()
      const aResume = Promise.withResolvers<void>()
      const tempByNote: Record<string, string> = {}

      consumerMocks.fetchNoteDetail = async (params: unknown) => {
        const noteId = (params as { note_id: string }).note_id
        if (noteId === 'note_a') {
          aEntered.resolve()
          await aResume.promise
        }
        return {
          data: {
            data: {
              items: [{
                id: noteId,
                note_card: {
                  note_id: noteId,
                  title: noteId,
                  desc: '',
                  user: { nickname: '小红书作者' },
                  interact_info: {},
                  image_list: [{ url_default: `https://example.com/${noteId}.jpg` }]
                }
              }]
            }
          }
        }
      }
      consumerMocks.processImageUrl = async (_url: unknown, title: unknown, _idx: unknown, _headers: unknown, context: unknown) => {
        const imgCtx = context as { onTempFile?: (filepath: string) => void } | undefined
        const noteId = String(title)
        const file = join(harness.root, `xhs_${noteId}.jpg`)
        await disk.writeFile(file, 'xhs-img')
        tempByNote[noteId] = file
        imgCtx?.onTempFile?.(file)
        return file
      }

      const makeEvent = () => ({ reply: vi.fn(async () => ({ message_id: '1' })), bot: {} })

      const taskA = harness.scheduler.submit('xhs-a', async () =>
        await harness.withMediaTaskScope({
          removeCache: Boolean(harness.Config.app.removeCache),
          manager: harness.manager,
          requireAdmission: false
        }, async () => await new Xiaohongshu(makeEvent() as never).parse({ type: 'note', note_id: 'note_a', xsec_token: 'tok' } as never))
      )

      await aEntered.promise
      harness.Config.app.removeCache = flipped

      const taskB = harness.scheduler.submit('xhs-b', async () =>
        await harness.withMediaTaskScope({
          removeCache: Boolean(harness.Config.app.removeCache),
          manager: harness.manager,
          requireAdmission: false
        }, async () => await new Xiaohongshu(makeEvent() as never).parse({ type: 'note', note_id: 'note_b', xsec_token: 'tok' } as never))
      )

      expect(harness.scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      aResume.resolve()
      await Promise.all([taskA, taskB])

      expect(removed.has(tempByNote.note_a!)).toBe(initial)
      expect(removed.has(tempByNote.note_b!)).toBe(flipped)
    } finally {
      removeSpy.mockRestore()
      await harness.close()
    }
  })

  it.each([
    [true, false],
    [false, true]
  ] as const)('CE02 / CE07 image-helper.ts:38,86,128 在 %s → %s 切换下锁定开工快照、受管跳过旧 timer 且未受管走 HT04 身份保护', async (initial, flipped) => {
    const harness = await createConsumerHarness()
    const actualImageHelper = await vi.importActual<typeof import('@/module/utils/media/image-helper')>('@/module/utils/media/image-helper')
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const TEN_MINUTES = 10 * 60 * 1000
    try {
      harness.Config.upload = { imageSendMode: 'file' }
      const sourceImg = join(harness.root, 'origin-input.jpg')
      await disk.writeFile(sourceImg, 'raw-image-payload')

      // 验证 :38 命名、:128 onTempFile 与 :86 scheduleImageDelete 受管跳过旧 timer
      harness.Config.app.removeCache = initial
      const aEntered = Promise.withResolvers<void>()
      const aResume = Promise.withResolvers<void>()
      const tempCallbacks: Record<'A' | 'B', string[]> = { A: [], B: [] }
      const outputs: Record<'A' | 'B', { withCallback: string, withoutCallback: string }> = {
        A: { withCallback: '', withoutCallback: '' },
        B: { withCallback: '', withoutCallback: '' }
      }

      const runImageJob = async (tag: 'A' | 'B', snap: boolean, pause?: { entered: PromiseWithResolvers<void>, resume: PromiseWithResolvers<void> }) =>
        await harness.scheduler.submit(`img-${tag}`, async () =>
          await harness.withMediaTaskScope({
            removeCache: snap,
            manager: harness.manager,
            requireAdmission: false
          }, async () => {
            if (pause) {
              pause.entered.resolve()
              await pause.resume.promise
            }
            const withCb = await actualImageHelper.processImageUrl(sourceImg, `图集${tag}`, 0, {}, {
              signal: new AbortController().signal,
              onTempFile: filepath => { tempCallbacks[tag].push(filepath) }
            })
            const withoutCb = await actualImageHelper.processImageUrl(sourceImg, `无回调${tag}`, 1)
            outputs[tag] = {
              withCallback: withCb.replace(/^file:\/\//, ''),
              withoutCallback: withoutCb.replace(/^file:\/\//, '')
            }
          })
        )

      const taskA = runImageJob('A', Boolean(harness.Config.app.removeCache), { entered: aEntered, resume: aResume })
      await aEntered.promise
      harness.Config.app.removeCache = flipped
      const taskB = runImageJob('B', Boolean(harness.Config.app.removeCache))
      expect(harness.scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      aResume.resolve()
      await Promise.all([taskA, taskB])

      const assertSnapshot = (tag: 'A' | 'B', expectedRemoveCache: boolean) => {
        const { withCallback, withoutCallback } = outputs[tag]
        if (expectedRemoveCache) {
          expect(basename(withCallback)).toMatch(/^tmp_\d+_[0-9a-f-]+_0\.jpg$/)
          expect(basename(withoutCallback)).toMatch(/^tmp_\d+_[0-9a-f-]+_1\.jpg$/)
          expect(harness.manager.isManaged(withCallback)).toBe(true)
          expect(harness.manager.isManaged(withoutCallback)).toBe(true)
          expect(tempCallbacks[tag]).toEqual([withCallback])
        } else {
          expect(basename(withCallback)).toBe(`图集${tag}_0.jpg`)
          expect(basename(withoutCallback)).toBe(`无回调${tag}_1.jpg`)
          expect(harness.manager.isManaged(withCallback)).toBe(false)
          expect(harness.manager.isManaged(withoutCallback)).toBe(false)
          expect(tempCallbacks[tag]).toEqual([])
        }
      }
      assertSnapshot('A', initial)
      assertSnapshot('B', flipped)

      // 受管路径与快照 false 路径均不应挂任何 10 分钟传统 setTimeout
      expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === TEN_MINUTES)).toHaveLength(0)

      // 验证未受管路径在快照 true（即使全局 Config.app.removeCache 已翻为 false）下仍按快照挂 10 分钟 HT04 身份保护 timer
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const removeSpy = vi.spyOn(harness.Common, 'removeFile')
      try {
        harness.Config.app.removeCache = false
        const unmanagedImages = await disk.mkdtemp(join(tmpdir(), 'kkk-image-unmanaged-'))
        const tempDirectories = harness.Common.tempDri
        const tempDriSpy = vi.spyOn(harness.Common, 'tempDri', 'get').mockReturnValue({ ...tempDirectories, images: unmanagedImages })
        try {
          let unmanagedImg = ''
          await harness.withMediaTaskScope({ removeCache: true, manager: harness.manager, requireAdmission: false }, async () => {
            const uri = await actualImageHelper.processImageUrl(sourceImg, '未受管快照真', 2)
            unmanagedImg = uri.replace(/^file:\/\//, '')
          })
          expect(basename(unmanagedImg)).toMatch(/^tmp_\d+_[0-9a-f-]+_2\.jpg$/)
          expect(vi.getTimerCount()).toBe(1)

          // 推进传统 timer 并核对 HT04 6 字段身份
          await vi.advanceTimersByTimeAsync(TEN_MINUTES)
          expect(removeSpy).toHaveBeenCalledWith(
            unmanagedImg,
            true,
            expect.objectContaining({
              dev: expect.any(BigInt),
              ino: expect.any(BigInt),
              birthtimeNs: expect.any(BigInt),
              ctimeNs: expect.any(BigInt),
              mtimeNs: expect.any(BigInt),
              size: expect.any(BigInt)
            })
          )

          harness.Config.app.removeCache = true
          const noScopeUri = await actualImageHelper.processImageUrl(sourceImg, '未受管无scope真', 3)
          const noScopeImg = noScopeUri.replace(/^file:\/\//, '')
          expect(basename(noScopeImg)).toMatch(/^tmp_\d+_[0-9a-f-]+_3\.jpg$/)
          expect(vi.getTimerCount()).toBe(1)
          await vi.advanceTimersByTimeAsync(TEN_MINUTES)
          expect(removeSpy).toHaveBeenNthCalledWith(
            2,
            noScopeImg,
            true,
            expect.objectContaining({
              dev: expect.any(BigInt),
              ino: expect.any(BigInt),
              birthtimeNs: expect.any(BigInt),
              ctimeNs: expect.any(BigInt),
              mtimeNs: expect.any(BigInt),
              size: expect.any(BigInt)
            })
          )
        } finally {
          tempDriSpy.mockRestore()
          await disk.rm(unmanagedImages, { recursive: true, force: true })
        }
      } finally {
        removeSpy.mockRestore()
        vi.useRealTimers()
      }
    } finally {
      setTimeoutSpy.mockRestore()
      await harness.close()
    }
  })

  it.each([
    [true, false],
    [false, true]
  ] as const)('CE02 / CE07 upload.ts:229,280,400 在 %s → %s 切换下锁定开工快照并透传预览 manager', async (initial, flipped) => {
    const harness = await createConsumerHarness()
    const [actualUpload, { getCurrentCacheManager }] = await Promise.all([
      vi.importActual<typeof import('@/module/utils/host/upload')>('@/module/utils/host/upload'),
      import('@/module/utils/cache/runtime')
    ])
    const previewSpy = vi.spyOn(harness.Common, 'registerVideoPreview')
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const TEN_MINUTES = 10 * 60 * 1000
    const prevLogger = globals.logger
    globals.logger = {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      mark: vi.fn(),
      warn: vi.fn(),
      hex: () => (s: string) => s,
      yellow: (s: string) => s
    }
    try {
      harness.Config.upload = { sendbase64: false, usegroupfile: false, compress: false }
      const downloadedByTag: Record<'A' | 'B', string> = { A: '', B: '' }
      consumerMocks.downloadStream = async options => {
        const filepath = String(options.filepath)
        await disk.mkdir(dirname(filepath), { recursive: true })
        await disk.writeFile(filepath, 'video-payload')
        const tag: 'A' | 'B' = filepath.includes('视频A') || filepath.includes('tsA') ? 'A' : 'B'
        downloadedByTag[tag] = filepath
        return { filepath, totalBytes: 1024 }
      }

      harness.Config.app.removeCache = initial
      const aEntered = Promise.withResolvers<void>()
      const aResume = Promise.withResolvers<void>()

      const makeEvent = () => ({
        isGroup: false,
        bot: { adapter: { id: 'QQ', name: 'OneBotv11' }, version: { app_name: 'NapCat' } },
        friend: {},
        reply: vi.fn(async () => ({ message_id: 'ok' }))
      })

      const runVideoJob = async (tag: 'A' | 'B', snap: boolean, pause?: { entered: PromiseWithResolvers<void>, resume: PromiseWithResolvers<void> }) =>
        await harness.scheduler.submit(`vid-${tag}`, async () =>
          await harness.withMediaTaskScope({
            removeCache: snap,
            manager: harness.manager,
            requireAdmission: false
          }, async () => {
            if (pause) {
              pause.entered.resolve()
              await pause.resume.promise
            }
            return await actualUpload.downloadVideo(makeEvent() as never, {
              video_url: `https://example.com/${tag}.mp4`,
              title: {
                timestampTitle: `ts${tag}.mp4`,
                originTitle: `视频${tag}.mp4`
              }
            })
          })
        )

      const taskA = runVideoJob('A', Boolean(harness.Config.app.removeCache), { entered: aEntered, resume: aResume })
      await aEntered.promise
      harness.Config.app.removeCache = flipped
      const taskB = runVideoJob('B', Boolean(harness.Config.app.removeCache))
      expect(harness.scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      aResume.resolve()
      expect(await Promise.all([taskA, taskB])).toEqual([true, true])

      const assertVideoSnapshot = (tag: 'A' | 'B', expectedRemoveCache: boolean) => {
        const filepath = downloadedByTag[tag]
        expect(filepath).toBeTruthy()
        if (expectedRemoveCache) {
          expect(basename(filepath)).toMatch(new RegExp(`^ts${tag}_[0-9a-f-]+\\.mp4$`))
          expect(harness.manager.isManaged(filepath)).toBe(true)
          expect(previewSpy).toHaveBeenCalledWith(filepath, true, undefined, harness.manager)
        } else {
          expect(basename(filepath)).toBe(`视频${tag}.mp4`)
          expect(harness.manager.isManaged(filepath)).toBe(false)
          const fallbackManager = getCurrentCacheManager()
          if (fallbackManager !== undefined) {
            expect(previewSpy).toHaveBeenCalledWith(filepath, false, undefined, fallbackManager)
          } else {
            expect(previewSpy).toHaveBeenCalledWith(filepath, false)
          }
        }
      }
      assertVideoSnapshot('A', initial)
      assertVideoSnapshot('B', flipped)
      expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === TEN_MINUTES)).toHaveLength(0)
    } finally {
      if (prevLogger === undefined) delete globals.logger
      else globals.logger = prevLogger
      previewSpy.mockRestore()
      setTimeoutSpy.mockRestore()
      await harness.close()
    }
  })

  it('CE07 同 scope 跨代释放与无存活 manager 时 Common.removeFile 离线受管识别且绝不懒建生产 CacheManager', async () => {
    const previousCache = globals[cacheKey]
    const previousHot = globals[hotKey]
    const prevLogger = globals.logger
    const prevSegment = globals.segment
    delete globals[cacheKey]
    delete globals[hotKey]
    globals.logger = {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      mark: vi.fn(),
      warn: vi.fn(),
      hex: () => (s: string) => s,
      yellow: (s: string) => s
    }
    globals.segment = {
      video: (file: string) => ({ type: 'video', file }),
      file: (file: string) => ({ type: 'file', file })
    }
    const actualUpload = await vi.importActual<typeof import('@/module/utils/host/upload')>('@/module/utils/host/upload')
    const root = await disk.mkdtemp(join(tmpdir(), 'kkk-ce07-no-lazy-'))
    const clock = { now: 5_000 }
    const lifecycle = createCacheLifecycle()
    const gen0 = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle,
      generation: 0,
      now: () => clock.now,
      policy: { mediaTtlMs: 500, minAgeMs: 0 }
    })

    try {
      mockConfig.app = { removeCache: true, APIServer: false }
      mockConfig.upload = { sendbase64: false, usegroupfile: false, compress: false }

      let workspacePath = ''
      let managedVideo = ''
      await withMediaScope(gen0, async () => {
        const dirs = currentMediaDirectories()!
        workspacePath = dirname(dirs.video)
        managedVideo = join(dirs.video, 'same-scope-after-close.mp4')
        await disk.writeFile(managedVideo, 'video-data')
        await gen0.close()
        expect(getCurrentCacheManager()).toBeUndefined()

        const ok = await actualUpload.uploadFile({
          isGroup: false,
          bot: { adapter: { id: 'QQ', name: 'OneBotv11' }, version: { app_name: 'NapCat' } },
          friend: {},
          reply: vi.fn(async () => ({ message_id: '1' }))
        } as never, { filepath: managedVideo, totalBytes: 1 }, '')
        expect(ok).toBe(true)
        expect(getCurrentCacheManager()).toBeUndefined()
      })

      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      // 无任何存活 manager 且脱离媒体 scope 时，Common.removeFile 识别离线受管文件不删盘，且绝不懒建生产 manager
      expect(getCurrentCacheManager()).toBeUndefined()
      expect(await Common.removeFile(managedVideo, true)).toBe(true)
      expect(await disk.readFile(managedVideo, 'utf8')).toBe('video-data')
      expect(getCurrentCacheManager()).toBeUndefined()
      expect(listDisposers()).not.toContain('cache-manager')

      // 普通临时文件正常删除，仍不懒建生产 manager
      const plainTmp = join(root, 'plain-legacy.mp4')
      await disk.writeFile(plainTmp, 'legacy')
      expect(await Common.removeFile(plainTmp, true)).toBe(true)
      await expect(disk.stat(plainTmp)).rejects.toThrow()
      expect(getCurrentCacheManager()).toBeUndefined()
      expect(listDisposers()).not.toContain('cache-manager')

      // 新代 manager 在 TTL 到期后正常回收上述已完成工作区
      const gen1 = new CacheManager({
        htmlRoot: join(root, 'html'),
        mediaRoot: join(root, 'media'),
        lifecycle,
        generation: 1,
        now: () => clock.now,
        policy: { mediaTtlMs: 500, minAgeMs: 0 }
      })
      clock.now += 1_000
      await gen1.sweep()
      await expect(disk.stat(workspacePath)).rejects.toThrow()
      await gen1.close()
    } finally {
      if (prevLogger === undefined) delete globals.logger
      else globals.logger = prevLogger
      if (prevSegment === undefined) delete globals.segment
      else globals.segment = prevSegment
      if (previousCache === undefined) delete globals[cacheKey]
      else globals[cacheKey] = previousCache
      if (previousHot === undefined) delete globals[hotKey]
      else globals[hotKey] = previousHot
      await disk.rm(root, { recursive: true, force: true })
    }
  })
})
