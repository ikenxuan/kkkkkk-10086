import { afterEach, describe, expect, it, vi } from 'vitest'
import { listDisposers } from '../../src/module/hot-reload/disposers'
import { getRuntime } from '../../src/module/hot-reload/runtime'

const bootstrapMocks = vi.hoisted(() => {
  let resolveDirectoryCreation = (): void => {}
  let directoryCreation = Promise.resolve()
  // 每个用例一份未决的目录创建，上一个用例 resolve 过的 promise 不能带进下一个
  const resetDirectoryCreation = (): void => {
    directoryCreation = new Promise<void>(resolve => {
      resolveDirectoryCreation = resolve
    })
  }
  resetDirectoryCreation()
  return {
    apiServer: false,
    order: [] as string[],
    mkdir: vi.fn(() => directoryCreation),
    loadApps: vi.fn(async () => ({ apps: {}, loadedFiles: [], failedFiles: [] })),
    initAllDatabases: vi.fn(async () => {}),
    installHostLoaderPatch: vi.fn(async () => ({ installed: false, restore: () => 'noop' as const })),
    restoreLivePreviewQueue: vi.fn(() => {
      bootstrapMocks.order.push('livePreview')
      return new Promise<number>(() => {})
    }),
    startPluginServer: vi.fn(() => {
      bootstrapMocks.order.push('server')
    }),
    stopPluginServer: vi.fn(async () => false),
    getCacheManager: vi.fn(() => ({ id: 'task3-cache-manager' })),
    resolveProductionCacheOptions: vi.fn((app: unknown) => ({ app })),
    startProductionCacheSweepScheduler: vi.fn(() => {
      bootstrapMocks.order.push('cacheScheduler')
    }),
    runProductionCacheSweep: vi.fn(async () => {
      bootstrapMocks.order.push('startupSweep')
    }),
    resolveDirectoryCreation: () => resolveDirectoryCreation(),
    resetDirectoryCreation
  }
})

vi.mock('../../src/runtime/onebot-video', () => ({
  installOneBotVideoBridge: () => () => {}
}))

vi.mock('../../src/module/hot-reload/host-reload', () => ({
  recordCommandShapeBaseline: vi.fn(),
  reloadHostPlugin: vi.fn()
}))

vi.mock('../../src/module/loader/host-loader-patch', () => ({
  installHostLoaderPatch: bootstrapMocks.installHostLoaderPatch
}))

vi.mock('../../src/module/loader/index', () => ({
  loadApps: bootstrapMocks.loadApps
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: {
      images: '/tmp/kkkkkk-images/',
      video: '/tmp/kkkkkk-video/'
    },
    mkdir: bootstrapMocks.mkdir
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    get app () {
      return { APIServer: bootstrapMocks.apiServer }
    }
  }
}))

vi.mock('../../src/module/utils/cache/runtime', () => ({
  getCacheManager: bootstrapMocks.getCacheManager,
  resolveProductionCacheOptions: bootstrapMocks.resolveProductionCacheOptions,
  startProductionCacheSweepScheduler: bootstrapMocks.startProductionCacheSweepScheduler,
  runProductionCacheSweep: bootstrapMocks.runProductionCacheSweep
}))

vi.mock('../../src/module/utils/config/app-config', () => ({
  resolveCacheConfig: vi.fn(() => ({ sweepMinutes: 5 }))
}))

vi.mock('../../src/module/db/index', () => ({
  initAllDatabases: bootstrapMocks.initAllDatabases
}))

// 只为挡掉 db / FFmpeg 那条重依赖链，顺序断言在 tests/contracts/bootstrap.test.ts 里
vi.mock('../../src/module/platform/live/preview', () => ({
  restoreLivePreviewQueue: bootstrapMocks.restoreLivePreviewQueue
}))

vi.mock('../../src/module/server/index', () => ({
  startPluginServer: bootstrapMocks.startPluginServer,
  stopPluginServer: bootstrapMocks.stopPluginServer
}))

describe('Task 3 bootstrap ordering', () => {
  afterEach(() => {
    const runtime = getRuntime()
    runtime.switchPhase = 'idle'
    runtime.admittingNewTasks = false
    runtime.deactivated = false
    runtime.deactivationReason = undefined
    runtime.nativeUnloadPending = false
    runtime.stagedActivation = undefined
    runtime.generation = 0
    runtime.lastUnloadedGeneration = -1
    runtime.disposers.clear()
    bootstrapMocks.apiServer = false
    bootstrapMocks.order.length = 0
    vi.resetModules()
    vi.clearAllMocks()
    bootstrapMocks.installHostLoaderPatch.mockImplementation(async () => ({
      installed: false,
      restore: () => 'noop' as const
    }))
    bootstrapMocks.resetDirectoryCreation()
  })

  it('continues to load apps when loader patch diagnostics throw', async () => {
    const logError = vi.fn()
    globalThis.logger = {
      info: vi.fn(),
      error: logError,
      warn: vi.fn(() => { throw new Error('warn failed') }),
      red: (value: string) => value
    } as never
    bootstrapMocks.installHostLoaderPatch.mockImplementationOnce(async () => {
      logger.warn('unsupported host loader')
      return { installed: false, restore: () => 'noop' as const }
    })

    const entryPromise = import('../../src/index')
    bootstrapMocks.resolveDirectoryCreation()
    await entryPromise

    expect(bootstrapMocks.installHostLoaderPatch).toHaveBeenCalledOnce()
    expect(bootstrapMocks.loadApps).toHaveBeenCalledOnce()
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('宿主 loader 补丁'),
      expect.objectContaining({ message: 'warn failed' })
    )
  })

  it('waits for temporary directories before scanning apps', async () => {
    globalThis.logger = {
      info: vi.fn(),
      error: vi.fn(),
      red: (value: string) => value
    } as never

    const entryPromise = import('../../src/index')

    await vi.waitFor(() => {
      expect(bootstrapMocks.initAllDatabases).toHaveBeenCalledOnce()
      expect(bootstrapMocks.mkdir).toHaveBeenCalledTimes(2)
    })
    expect(bootstrapMocks.loadApps).not.toHaveBeenCalled()

    bootstrapMocks.resolveDirectoryCreation()
    await entryPromise

    expect(bootstrapMocks.loadApps).toHaveBeenCalledOnce()
  })

  it('exports a staged startup entry point and completes livePreview before server and disposer registration before activate resolves', async () => {
    globalThis.logger = {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      red: (value: string) => value
    } as never
    const runtime = getRuntime()
    runtime.generation = 1
    runtime.switchPhase = 'staging_new'
    bootstrapMocks.apiServer = true

    const entryPromise = import('../../src/index')
    bootstrapMocks.resolveDirectoryCreation()
    const entry = await entryPromise

    expect(entry.stagePlugin).toBeTypeOf('function')
    expect(bootstrapMocks.order).toEqual([])
    expect(listDisposers()).not.toContain('pluginServer')

    runtime.switchPhase = 'activating'
    await runtime.stagedActivation?.activate()

    expect(bootstrapMocks.order).toEqual(['livePreview', 'server', 'cacheScheduler', 'startupSweep'])
    expect(listDisposers()).toContain('pluginServer')
  })
})
