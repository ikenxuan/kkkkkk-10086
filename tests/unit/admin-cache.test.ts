/**
 * `kkkAdmin` 的缓存清理：不再注册宿主自动清缓存 task、`#kkk删除缓存` 委托统一生产清扫入口并汇总回复。
 *
 * 旧目录清扫函数全部替身，受管工作区落在临时目录；`sweepStaleRenderDirs` 不替身会去扫宿主真实的 temp/html。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PluginPath, TempPath } from '@/dir'
import { getCacheManager, getCurrentCacheManager, getMediaScopeStorage, runProductionCacheSweep, startProductionCacheSweepScheduler } from '@/module/utils/cache/runtime'
import { getHotReloadRuntime, listDisposers, runDisposers } from '@/module/hot-reload/index'

import type { CommandEvent } from '../../src/types/message'

type SweepResult = { removed: number, skipped: number, failed: number, firstFailure?: { code: string, path: string } }
type RenderSweepResult = { removed: number, failed: number, firstFailure?: { code: string, path: string } }

const doubles = vi.hoisted(() => ({
  app: { removeCache: true },
  sweepDirectory: vi.fn(async (_dir: string, _options: { olderThanMs: number }): Promise<SweepResult> => ({ removed: 0, skipped: 0, failed: 0 })),
  sweepStaleRenderDirs: vi.fn(async (_maxAgeMs: number): Promise<RenderSweepResult> => ({ removed: 0, failed: 0 }))
}))

const MINUTE = 60 * 1000

vi.mock('../../src/module/utils/config/Config', () => ({
  default: new Proxy({}, { get: (_target, prop) => prop === 'app' ? doubles.app : {} })
}))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: vi.fn() }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
}))
vi.mock('../../src/module/utils/media/cache-sweep', () => ({ sweepDirectory: doubles.sweepDirectory }))
vi.mock('../../src/module/utils/react-template/registry', () => ({ sweepStaleRenderDirs: doubles.sweepStaleRenderDirs }))

/** Yunzai `plugin` 基类的最小替身：把构造参数原样挂到实例上 */
class PluginDouble {
  constructor (options: Record<string, unknown> = {}) {
    Object.assign(this, options)
  }
}

Object.assign(globalThis, { plugin: PluginDouble as unknown as typeof plugin })
globalThis.logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

const { kkkAdmin: KkkAdmin } = await import('../../src/apps/admin')

type AdminTask = { name: string, cron: string, log: boolean, fnc: () => Promise<void> }
const tasksOf = (instance: InstanceType<typeof KkkAdmin>) => (instance as unknown as { task: AdminTask[] }).task

const createEvent = () => {
  const reply = vi.fn(async (_message: unknown) => ({ message_id: 'x' }))
  return { event: { msg: '#kkk删除缓存', reply } as unknown as CommandEvent, reply }
}

const warnLines = (): string[] => vi.mocked(logger.warn).mock.calls.map(args => args.join(' '))

beforeEach(() => {
  doubles.app.removeCache = true
  doubles.sweepDirectory.mockReset().mockResolvedValue({ removed: 0, skipped: 0, failed: 0 })
  doubles.sweepStaleRenderDirs.mockReset().mockResolvedValue({ removed: 0, failed: 0 })
  vi.mocked(logger.warn).mockClear()
  vi.mocked(logger.error).mockClear()
  vi.mocked(logger.debug).mockClear()
})

describe('CE01 生产清扫与调度定义', () => {
  const cacheKey = Symbol.for('kkkkkk-10086.cache.lifecycle')
  const hotKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
  const globals = globalThis as Record<PropertyKey, unknown>
  let root: string
  let oldCache: unknown
  let oldHot: unknown
  beforeEach(async () => {
    oldCache = globals[cacheKey]
    oldHot = globals[hotKey]
    delete globals[cacheKey]
    delete globals[hotKey]
    root = await mkdtemp(join(tmpdir(), 'kkk-production-sweep-'))
  })
  afterEach(async () => {
    await runDisposers()
    vi.useRealTimers()
    vi.restoreAllMocks()
    if (oldCache === undefined) delete globals[cacheKey]
    else globals[cacheKey] = oldCache
    if (oldHot === undefined) delete globals[hotKey]
    else globals[hotKey] = oldHot
    await rm(root, { recursive: true, force: true })
  })

  it.each([
    { trigger: 'startup' as const, enabled: false, danmaku: undefined, html: 60 },
    { trigger: 'manual' as const, enabled: false, danmaku: 10, html: 60 },
    { trigger: 'periodic' as const, enabled: true, danmaku: 120, html: 60 },
    { trigger: 'periodic' as const, enabled: false, danmaku: undefined, html: undefined }
  ])('$trigger / legacy=$enabled 保持旧阈值，受管统计不受旧开关或预算影响', async ({ trigger, enabled, danmaku, html }) => {
    doubles.app.removeCache = false
    const manager = getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
    const managed = { scanned: 7, deleted: 2, bytes: 11, failed: 1 }
    const sweep = vi.spyOn(manager, 'sweep').mockResolvedValue(managed)
    doubles.sweepDirectory.mockResolvedValue({ removed: 700, skipped: 900, failed: 600 })
    doubles.sweepStaleRenderDirs.mockResolvedValue({ removed: 400, failed: 300 })
    const result = await runProductionCacheSweep(trigger, enabled)
    expect(sweep).toHaveBeenCalledTimes(1)
    expect(result.managed).toEqual(managed)
    expect(result.legacy).toEqual({ removed: (danmaku ? 700 : 0) + (html ? 400 : 0), skipped: danmaku ? 900 : 0, failed: (danmaku ? 600 : 0) + (html ? 300 : 0) })
    expect(doubles.sweepDirectory.mock.calls).toEqual(danmaku ? [[join(TempPath, basename(PluginPath), 'danmaku'), { olderThanMs: danmaku * MINUTE }]] : [])
    expect(doubles.sweepStaleRenderDirs.mock.calls).toEqual(html ? [[html * MINUTE]] : [])
  })

  it('没有当前manager、已关闭或partial_stopped显式失败，不懒建或返回零统计', async () => {
    const before = listDisposers()
    await expect(runProductionCacheSweep('manual')).rejects.toThrow('CACHE_CLOSED')
    expect(getCurrentCacheManager()).toBeUndefined()
    expect(globals[cacheKey]).toBeUndefined()
    expect(listDisposers()).toEqual(before)
    const manager = getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
    const sweep = vi.spyOn(manager, 'sweep')
    getHotReloadRuntime().switchPhase = 'partial_stopped'
    await expect(runProductionCacheSweep('manual')).rejects.toThrow('HOT_RELOAD_ADMISSION_CLOSED')
    getHotReloadRuntime().switchPhase = 'idle'
    getHotReloadRuntime().deactivated = true
    await expect(runProductionCacheSweep('manual')).rejects.toThrow('HOT_RELOAD_ADMISSION_CLOSED')
    expect(sweep).not.toHaveBeenCalled()
    getHotReloadRuntime().deactivated = false
    await runDisposers()
    await expect(runProductionCacheSweep('manual')).rejects.toThrow('CACHE_CLOSED')
    expect(doubles.sweepDirectory).not.toHaveBeenCalled()
  })

  it('旧扫描调用失败保留原错误，单项失败统计后仍继续HTML扫描', async () => {
    const manager = getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
    vi.spyOn(manager, 'sweep').mockResolvedValue({ scanned: 0, deleted: 0, bytes: 0, failed: 0 })
    const failure = new Error('旧扫描调用失败')
    doubles.sweepDirectory.mockRejectedValueOnce(failure)
    await expect(runProductionCacheSweep('manual')).rejects.toBe(failure)
    expect(doubles.sweepStaleRenderDirs).not.toHaveBeenCalled()
    doubles.sweepDirectory.mockResolvedValueOnce({ removed: 0, skipped: 0, failed: 1 })
    expect((await runProductionCacheSweep('manual')).legacy.failed).toBe(1)
    expect(doubles.sweepStaleRenderDirs).toHaveBeenCalledTimes(1)
  })

  it('媒体scope内创建的真实timer首次回调不携带媒体ALS', async () => {
    const manager = getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
    const firstSweep = Promise.withResolvers<unknown>()
    vi.spyOn(manager, 'sweep').mockImplementation(async () => {
      firstSweep.resolve(getMediaScopeStorage().getStore())
      return { scanned: 0, deleted: 0, bytes: 0, failed: 0 }
    })
    getMediaScopeStorage().run({ removeCache: false, manager: undefined, workspace: undefined, directories: undefined, uses: 0, ended: false }, () => {
      startProductionCacheSweepScheduler({ intervalMs: 1, legacyPeriodicEnabled: false })
    })
    expect(await firstSweep.promise).toBeUndefined()
  })

  it('调度器脱离媒体ALS，不因单轮失败停摆，重启不叠timer且disposer停止', async () => {
    vi.useFakeTimers()
    const manager = getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
    const stores: unknown[] = []
    let calls = 0
    vi.spyOn(manager, 'sweep').mockImplementation(async () => {
      stores.push(getMediaScopeStorage().getStore())
      if (++calls === 1) throw new Error('sweep失败')
      return { scanned: 0, deleted: 0, bytes: 0, failed: 0 }
    })
    const start = () => startProductionCacheSweepScheduler({ intervalMs: 100, legacyPeriodicEnabled: false })
    getMediaScopeStorage().run({ removeCache: false, manager: undefined, workspace: undefined, directories: undefined, uses: 0, ended: false }, start)
    start()
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(calls).toBe(2)
    expect(stores).toEqual([undefined, undefined])
    expect(logger.warn).toHaveBeenCalled()
    await runDisposers()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(200)
    expect(calls).toBe(2)
  })
})

describe('自动清缓存 task', () => {
  it('removeCache 为 true 与 false 时均不再声明宿主自动清缓存定时任务', () => {
    doubles.app.removeCache = true
    expect(tasksOf(new KkkAdmin())).toEqual([])

    doubles.app.removeCache = false
    expect(tasksOf(new KkkAdmin())).toEqual([])
  })
})

describe('#kkk删除缓存', () => {
  const cacheKey = Symbol.for('kkkkkk-10086.cache.lifecycle')
  const hotKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
  const globals = globalThis as Record<PropertyKey, unknown>
  let root: string
  let oldCache: unknown
  let oldHot: unknown

  beforeEach(async () => {
    oldCache = globals[cacheKey]
    oldHot = globals[hotKey]
    delete globals[cacheKey]
    delete globals[hotKey]
    root = await mkdtemp(join(tmpdir(), 'kkk-admin-deltemp-'))
  })

  afterEach(async () => {
    await runDisposers()
    vi.restoreAllMocks()
    if (oldCache === undefined) delete globals[cacheKey]
    else globals[cacheKey] = oldCache
    if (oldHot === undefined) delete globals[hotKey]
    else globals[hotKey] = oldHot
    await rm(root, { recursive: true, force: true })
  })

  it('受管与旧缓存均无清理项时（即使 managed.scanned > 0）回没有需要删除的缓存文件', async () => {
    const manager = getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
    const sweep = vi.spyOn(manager, 'sweep').mockResolvedValue({ scanned: 12, deleted: 0, bytes: 0, failed: 0 })
    doubles.sweepDirectory.mockResolvedValue({ removed: 0, skipped: 0, failed: 0 })
    doubles.sweepStaleRenderDirs.mockResolvedValue({ removed: 0, failed: 0 })
    const { event, reply } = createEvent()

    expect(await new KkkAdmin().deltemp(event)).toBe(true)

    expect(sweep).toHaveBeenCalledTimes(1)
    expect(doubles.sweepDirectory).toHaveBeenCalledWith(join(TempPath, basename(PluginPath), 'danmaku'), { olderThanMs: 10 * MINUTE })
    expect(doubles.sweepStaleRenderDirs).toHaveBeenCalledWith(60 * MINUTE)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('没有需要删除的缓存文件')
    expect(warnLines().some(line => line.includes('所有文件已删除'))).toBe(false)
  })

  it('分离汇总受管缓存工作区与旧缓存清理计数，不打所有文件已删除日志', async () => {
    const manager = getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
    vi.spyOn(manager, 'sweep').mockResolvedValue({ scanned: 5, deleted: 2, bytes: 1024, failed: 0 })
    doubles.sweepDirectory.mockResolvedValue({ removed: 3, skipped: 0, failed: 0 })
    doubles.sweepStaleRenderDirs.mockResolvedValue({ removed: 1, failed: 0 })
    const { event, reply } = createEvent()

    expect(await new KkkAdmin().deltemp(event)).toBe(true)

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('已清理受管缓存工作区 2 个、旧缓存 4 项')
    expect(warnLines().some(line => line.includes('所有文件已删除'))).toBe(false)
  })

  it('带待续扫标记、保留期内跳过数与合并失败数时单次完整回复', async () => {
    const manager = getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
    vi.spyOn(manager, 'sweep').mockResolvedValue({ scanned: 20, deleted: 1, bytes: 512, failed: 2, more: true })
    doubles.sweepDirectory.mockResolvedValue({ removed: 0, skipped: 3, failed: 1 })
    doubles.sweepStaleRenderDirs.mockResolvedValue({ removed: 2, failed: 1 })
    const { event, reply } = createEvent()

    expect(await new KkkAdmin().deltemp(event)).toBe(true)

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('已清理受管缓存工作区 1 个、旧缓存 2 项（仍有待续扫受管项），跳过 3 个 10 分钟内仍在使用的文件，4 项清理失败（详见日志）')
    expect(warnLines().some(line => line.includes('所有文件已删除'))).toBe(false)
  })

  it.each([
    {
      name: '无存活同代 CacheManager（CACHE_CLOSED）',
      setup: () => {}
    },
    {
      name: '热切换 partial_stopped 准入关闭',
      setup: () => {
        getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
        getHotReloadRuntime().switchPhase = 'partial_stopped'
      }
    },
    {
      name: '旧代 deactivated 准入关闭',
      setup: () => {
        getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
        getHotReloadRuntime().deactivated = true
      }
    },
    {
      name: '底层清扫抛错',
      setup: () => {
        const manager = getCacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
        vi.spyOn(manager, 'sweep').mockRejectedValue(new Error('sweep boom'))
      }
    }
  ])('$name 时记录 error、只回复一次失败提示且返回 true', async ({ setup }) => {
    setup()
    const { event, reply } = createEvent()

    expect(await new KkkAdmin().deltemp(event)).toBe(true)

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('缓存清理失败，请查看后台日志')
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith('删除文件时出错:', expect.any(Error))
    expect(warnLines().some(line => line.includes('所有文件已删除'))).toBe(false)
  })
})
