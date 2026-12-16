/**
 * 主入口契约测试。
 *
 * `src/index.ts` 是 Yunzai 载入插件的唯一入口，它的启动顺序是行为契约的一部分：
 * 数据库必须先就绪（app 构造时就会读表），临时目录必须先建好（下载路径依赖它），
 * 之后才能扫描 app；API 服务是可选的，关闭时连模块都不该被导入——否则
 * express / puppeteer 这些重依赖会被无谓地加载进内存。
 *
 * `tests/unit/task3-bootstrap.test.ts` 用「卡住目录创建」的方式验证 apps 一定排在
 * 目录之后，这里补的是完整顺序、可选 server 的两种分支，以及单个 app 载入失败时
 * 的日志行为。
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostLoaderPatchResult } from '../../src/module/loader/host-loader-patch'
import { listDisposers } from '../../src/module/hot-reload/disposers'
import { getRuntime } from '../../src/module/hot-reload/runtime'

interface FailedFile {
  file: string
  error: unknown
}

const state = vi.hoisted(() => ({
  /** Config.app.APIServer 的当前取值，每个用例自己设定 */
  apiServer: false,
  /** server 模块是否被求值过——比「startPluginServer 有没有被调用」更严格 */
  serverModuleLoaded: false,
  /** loadApps 要返回的失败清单 */
  failedFiles: [] as FailedFile[],
  /** 启动步骤的实际发生顺序 */
  calls: [] as string[],
  /** 含缓存管理器与清扫调度的两段式生命周期顺序 */
  lifecycleCalls: [] as string[],
  /** 直播预览模块求值期抛错，模拟它闭包里的原生依赖加载失败 */
  livePreviewImportFails: false,
  /** server 模块求值期抛错 */
  serverImportFails: false,
  apps: { admin: class {} } as Record<string, new () => object>,
  manager: { id: 'cache-manager' },
  cacheOptions: undefined as unknown,
  schedulerOptions: undefined as unknown,
  serverOptions: undefined as unknown,
  loaderPatchResult: { installed: false, restore: () => 'noop' as const } as HostLoaderPatchResult,
  livePreviewModuleLoaded: false,
  events: [] as string[]
}))

const spies = vi.hoisted(() => ({
  initAllDatabases: vi.fn(),
  mkdir: vi.fn(),
  installHostLoaderPatch: vi.fn(),
  loadApps: vi.fn(),
  startPluginServer: vi.fn(),
  stopPluginServer: vi.fn(async () => false),
  restoreLivePreviewQueue: vi.fn(),
  recordCommandShapeBaseline: vi.fn(),
  getCacheManager: vi.fn((options: unknown) => {
    state.lifecycleCalls.push('cacheManager')
    state.cacheOptions = options
    return state.manager
  }),
  resolveProductionCacheOptions: vi.fn((app: unknown) => ({ app })),
  startProductionCacheSweepScheduler: vi.fn((options: unknown) => {
    state.lifecycleCalls.push('cacheScheduler')
    state.schedulerOptions = options
  }),
  runProductionCacheSweep: vi.fn((trigger: string) => {
    state.lifecycleCalls.push(`sweep:${trigger}`)
    return Promise.resolve()
  })
}))

vi.mock('../../src/runtime/onebot-video', () => ({
  installOneBotVideoBridge: () => () => {}
}))

vi.mock('../../src/module/hot-reload/host-reload', () => ({
  recordCommandShapeBaseline: spies.recordCommandShapeBaseline,
  reloadHostPlugin: vi.fn()
}))

vi.mock('../../src/module/db/index', () => ({
  initAllDatabases: spies.initAllDatabases.mockImplementation(async () => {
    state.calls.push('database')
  })
}))

vi.mock('../../src/module/utils/cache/runtime', () => ({
  getCacheManager: spies.getCacheManager,
  resolveProductionCacheOptions: spies.resolveProductionCacheOptions,
  startProductionCacheSweepScheduler: spies.startProductionCacheSweepScheduler,
  runProductionCacheSweep: spies.runProductionCacheSweep
}))

vi.mock('../../src/module/utils/config/app-config', () => ({
  resolveCacheConfig: vi.fn(() => ({ sweepMinutes: 5 }))
}))

// 真实实现会 import 宿主 E:\Yunzai\lib\plugins\loader.js（连带 puppeteer），这里替身化才 hermetic；
// 它必须排在 apps 之前，否则 apps 已在分发路径上时冷却还没放开
vi.mock('../../src/module/loader/host-loader-patch', () => ({
  installHostLoaderPatch: spies.installHostLoaderPatch.mockImplementation(async () => {
    state.calls.push('loaderPatch')
    return state.loaderPatchResult
  })
}))

// resetModules 之后 vitest 仍复用工厂上次的返回值，要让开关生效得在用例里 vi.doMock 重新登记同一个工厂
const factories = vi.hoisted(() => ({
  livePreview: () => {
    state.livePreviewModuleLoaded = true
    if (state.livePreviewImportFails) throw new Error('sharp gone')
    return {
      restoreLivePreviewQueue: spies.restoreLivePreviewQueue.mockImplementation(async () => {
        state.calls.push('livePreview')
        state.lifecycleCalls.push('livePreview')
        return 0
      })
    }
  },
  server: () => {
    if (state.serverImportFails) throw new Error('sharp gone')
    // 工厂只在模块第一次被真正导入时求值，因此这里可以当作“是否导入过”的探针
    state.serverModuleLoaded = true
    return {
      startPluginServer: spies.startPluginServer.mockImplementation((options?: unknown) => {
        state.serverOptions = options
        state.calls.push('server')
        state.lifecycleCalls.push('server')
      }),
      // 入口把它登记成热重载的 disposer，mock 漏了这个导出会让整条 bootstrap 断在解构上
      stopPluginServer: spies.stopPluginServer
    }
  }
}))

/*
  直播预览的重启恢复。这个替身不只是为了挡掉 db / FFmpeg 那条重依赖链，
  也是顺序断言的一部分：恢复出来的项会立刻录制并**主动**发消息，而主动发消息要
  `Bot[self_id]` 已经就位，所以它必须排在 apps 之后。
*/
vi.mock('../../src/module/platform/live/preview', factories.livePreview)

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { images: '/tmp/kkk-images/', video: '/tmp/kkk-video/' },
    mkdir: spies.mkdir.mockImplementation(async () => {
      state.calls.push('directory')
    })
  }
}))

vi.mock('../../src/module/loader/index', () => ({
  loadApps: spies.loadApps.mockImplementation(async () => {
    state.calls.push('apps')
    return { apps: state.apps, loadedFiles: [], failedFiles: state.failedFiles }
  })
}))

vi.mock('../../src/module/server/index', factories.server)

vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    get app () {
      return { APIServer: state.apiServer }
    }
  }
}))

const loggerSpies = {
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  mark: vi.fn()
}
globalThis.logger = loggerSpies as unknown as typeof logger

describe('plugin bootstrap', () => {
  let originalGeneration: number

  beforeEach(() => {
    const runtime = getRuntime()
    originalGeneration = runtime.generation
    runtime.generation = 0
    runtime.lastUnloadedGeneration = -1
    runtime.switchPhase = 'idle'
    runtime.admittingNewTasks = false
    runtime.deactivated = false
    runtime.deactivationReason = undefined
    runtime.nativeUnloadPending = false
    runtime.stagedActivation = undefined
    vi.resetModules()
    vi.clearAllMocks()
    vi.doMock('../../src/module/platform/live/preview', factories.livePreview)
    vi.doMock('../../src/module/server/index', factories.server)
    state.apps = { admin: class {} }
    state.livePreviewModuleLoaded = false
    state.events = []
    spies.recordCommandShapeBaseline.mockImplementation(() => { state.events.push('baseline') })
    loggerSpies.error.mockImplementation((message: unknown) => { state.events.push(String(message)) })
    state.apiServer = false
    state.serverModuleLoaded = false
    state.failedFiles = []
    state.calls.length = 0
    state.lifecycleCalls.length = 0
    state.cacheOptions = undefined
    state.schedulerOptions = undefined
    state.serverOptions = undefined
    state.loaderPatchResult = { installed: false, restore: () => 'noop' }
    state.livePreviewImportFails = false
    state.serverImportFails = false
    runtime.disposers.clear()
  })

  afterEach(() => {
    const runtime = getRuntime()
    runtime.generation = originalGeneration
    runtime.lastUnloadedGeneration = -1
    runtime.switchPhase = 'idle'
    runtime.admittingNewTasks = false
    runtime.deactivated = false
    runtime.deactivationReason = undefined
    runtime.nativeUnloadPending = false
    runtime.stagedActivation = undefined
  })

  it('第0代同时记录导入与导出校验错误，仍按顺序启动正常 app 和 API', async () => {
    state.apiServer = true
    const importError = new SyntaxError('import failed')
    const exportError = new Error('bad.js must export exactly one named plugin constructor')
    state.failedFiles = [{ file: 'broken.js', error: importError }, { file: 'bad.js', error: exportError }]

    const result = await import('../../src/index')

    expect(result.apps).toBe(state.apps)
    expect(loggerSpies.error).toHaveBeenNthCalledWith(1, '载入插件错误：broken.js', importError)
    expect(loggerSpies.error).toHaveBeenNthCalledWith(2, '载入插件错误：bad.js', exportError)
    expect(spies.recordCommandShapeBaseline).toHaveBeenCalledWith(state.apps)
    expect(state.calls).toEqual(['database', 'directory', 'directory', 'loaderPatch', 'apps', 'livePreview', 'server'])
  })

  it.each([
    { generation: 1, empty: false },
    { generation: 7, empty: false },
    { generation: 3, empty: true }
  ])('第 $generation 代失败清单非空时先记全部错误再拒绝（空 apps=$empty）', async ({ generation, empty }) => {
    getRuntime().generation = generation
    state.apiServer = true
    if (empty) state.apps = {}
    const original = new Error('import failed')
    const nonError = { cause: 'invalid export' }
    state.failedFiles = [
      { file: 'broken.js', error: original },
      { file: 'invalid.js', error: nonError },
      { file: 'primitive.js', error: null }
    ]
    const outcome = await import('../../src/index').then(
      entry => ({ entry, error: undefined }),
      (error: unknown) => {
        state.events.push('rejected')
        return { entry: undefined, error }
      }
    )

    expect.soft(outcome.entry, '非首代失败入口不得正常完成').toBeUndefined()
    expect.soft(outcome.error).toBeInstanceOf(AggregateError)
    if (outcome.error instanceof AggregateError) {
      expect(outcome.error.message).toContain('broken.js')
      expect(outcome.error.message).toContain('invalid.js')
      expect(outcome.error.message).toContain('primitive.js')
      expect(outcome.error.errors).toHaveLength(3)
      expect(outcome.error.errors[0]).toBe(original)
      expect(outcome.error.errors[1]).toBe(nonError)
      expect(outcome.error.errors[2]).toBe(null)
    }
    expect.soft(state.events).toEqual([
      '载入插件错误：broken.js', '载入插件错误：invalid.js', '载入插件错误：primitive.js', 'rejected'
    ])
    state.failedFiles.forEach(({ file, error }, index) => {
      expect(loggerSpies.error).toHaveBeenNthCalledWith(index + 1, `载入插件错误：${file}`, error)
    })
    expect.soft(spies.recordCommandShapeBaseline).not.toHaveBeenCalled()
    expect.soft(state.livePreviewModuleLoaded).toBe(false)
    expect.soft(spies.restoreLivePreviewQueue).not.toHaveBeenCalled()
    expect.soft(state.serverModuleLoaded).toBe(false)
    expect.soft(spies.startPluginServer).not.toHaveBeenCalled()
    expect.soft(loggerSpies.info).not.toHaveBeenCalledWith(`kkkkkk-10086 已重载（第 ${generation} 代）`)
  })

  it.each([false, true])('非首代完整入口允许合法删 app（空集合=%s），不提前宣布宿主成功', async empty => {
    getRuntime().generation = 2
    state.apiServer = true
    if (empty) state.apps = {}

    const result = await import('../../src/index')

    expect(result.apps).toBe(state.apps)
    expect(Object.keys(result).sort()).toEqual(['apps', 'stagePlugin'])
    expect(spies.recordCommandShapeBaseline).toHaveBeenCalledWith(state.apps)
    expect(spies.restoreLivePreviewQueue).toHaveBeenCalledTimes(1)
    expect(spies.startPluginServer).toHaveBeenCalledTimes(1)
    expect(loggerSpies.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 2 代）')
  })

  it('initialises the database, then the directories, then the loader patch, then the apps', async () => {
    await import('../../src/index')

    expect(state.calls).toEqual(['database', 'directory', 'directory', 'loaderPatch', 'apps', 'livePreview'])
  })

  it('exports the apps map the loader produced', async () => {
    const entry = await import('../../src/index')

    expect(Object.keys(entry.apps)).toEqual(['admin'])
  })

  it('does not even import the server module when APIServer is off', async () => {
    await import('../../src/index')

    expect(state.serverModuleLoaded).toBe(false)
    expect(spies.startPluginServer).not.toHaveBeenCalled()
    expect(listDisposers()).not.toContain('pluginServer')
  })

  it('starts the API server last when APIServer is on', async () => {
    state.apiServer = true

    await import('../../src/index')

    expect(state.serverModuleLoaded).toBe(true)
    expect(state.calls).toEqual(['database', 'directory', 'directory', 'loaderPatch', 'apps', 'livePreview', 'server'])
    expect(listDisposers()).toContain('pluginServer')
    const entry = getRuntime().disposers.get('pluginServer')
    expect(entry).toBeDefined()
    await entry?.dispose()
    expect(spies.stopPluginServer).toHaveBeenCalledTimes(1)
  })

  it('logs each failed app instead of aborting the whole startup', async () => {
    const error = new Error('boom')
    state.failedFiles = [{ file: 'broken.js', error }]

    await import('../../src/index')

    // 一个 app 坏掉不能拖垮整个插件，只记日志
    expect(loggerSpies.error).toHaveBeenCalledWith('载入插件错误：broken.js', error)
    expect(state.calls).toContain('apps')
  })

  it('keeps the loaded apps when the live preview module fails to import', async () => {
    state.livePreviewImportFails = true
    vi.doMock('../../src/module/platform/live/preview', factories.livePreview)

    const entry = await import('../../src/index')

    expect(Object.keys(entry.apps)).toEqual(['admin'])
    expect(loggerSpies.error.mock.calls.some(call => String(call[0]).includes('[直播预览]'))).toBe(true)
    expect(state.calls).not.toContain('livePreview')
  })

  it('keeps the loaded apps when the API server module fails to import', async () => {
    state.apiServer = true
    state.serverImportFails = true
    vi.doMock('../../src/module/server/index', factories.server)

    const entry = await import('../../src/index')

    expect(Object.keys(entry.apps)).toEqual(['admin'])
    expect(loggerSpies.error.mock.calls.some(call => String(call[0]).includes('[API 服务]'))).toBe(true)
    expect(state.calls).not.toContain('server')
    expect(spies.startPluginServer).not.toHaveBeenCalled()
  })

  it('分支 A：控制器在途切换阶段只执行准备段不自激活，activate 按序完成且同代幂等', async () => {
    const runtime = getRuntime()
    runtime.generation = 1
    runtime.switchPhase = 'staging_new'
    state.apiServer = true
    state.loaderPatchResult = { installed: true, restore: () => 'restored' }

    const entry = await import('../../src/index')

    expect(entry.apps).toBe(state.apps)
    expect(typeof entry.stagePlugin).toBe('function')
    expect(state.calls).toEqual(['database', 'directory', 'directory', 'loaderPatch', 'apps'])
    expect(state.lifecycleCalls).toEqual(['cacheManager'])
    expect(runtime.admittingNewTasks).toBe(false)
    expect(state.livePreviewModuleLoaded).toBe(false)
    expect(state.serverModuleLoaded).toBe(false)
    expect(spies.startProductionCacheSweepScheduler).not.toHaveBeenCalled()
    expect(spies.runProductionCacheSweep).not.toHaveBeenCalled()
    expect(listDisposers()).toContain('hostLoaderPatch')
    expect(listDisposers()).not.toContain('pluginServer')
    expect(runtime.stagedActivation?.generation).toBe(1)

    runtime.switchPhase = 'activating'
    await runtime.stagedActivation?.activate()

    expect(runtime.admittingNewTasks).toBe(true)
    expect(runtime.deactivated).toBe(false)
    expect(runtime.deactivationReason).toBeUndefined()
    expect(state.calls).toEqual(['database', 'directory', 'directory', 'loaderPatch', 'apps', 'livePreview', 'server'])
    expect(state.lifecycleCalls).toEqual(['cacheManager', 'livePreview', 'server', 'cacheScheduler', 'sweep:startup'])
    expect(listDisposers()).toContain('pluginServer')
    expect(state.serverOptions).toMatchObject({
      previewCacheManager: state.manager,
      isPreviewAdmitted: expect.any(Function)
    })
    const serverOpts = state.serverOptions as { isPreviewAdmitted: () => boolean }
    expect(serverOpts.isPreviewAdmitted()).toBe(true)

    await runtime.stagedActivation?.activate()
    expect(spies.restoreLivePreviewQueue).toHaveBeenCalledTimes(1)
    expect(spies.startPluginServer).toHaveBeenCalledTimes(1)
    expect(spies.startProductionCacheSweepScheduler).toHaveBeenCalledTimes(1)
    expect(spies.runProductionCacheSweep).toHaveBeenCalledTimes(1)
  })

  it('分支 B：JiuLi 原生单 key 重载在途只准备不自激活；跳板不可修补时转入 partial_stopped', async () => {
    const runtime = getRuntime()
    runtime.generation = 1
    runtime.nativeUnloadPending = true
    state.apiServer = true
    state.loaderPatchResult = {
      installed: true,
      isJiuLi: true,
      changePluginInstalled: true,
      restore: () => 'restored'
    }

    await import('../../src/index')

    expect(runtime.switchPhase).toBe('idle')
    expect(runtime.admittingNewTasks).toBe(false)
    expect(state.serverModuleLoaded).toBe(false)
    expect(runtime.stagedActivation?.generation).toBe(1)

    vi.resetModules()
    vi.clearAllMocks()
    vi.doMock('../../src/module/platform/live/preview', factories.livePreview)
    vi.doMock('../../src/module/server/index', factories.server)
    state.calls.length = 0
    state.lifecycleCalls.length = 0
    runtime.disposers.clear()
    runtime.generation = 2
    runtime.switchPhase = 'idle'
    runtime.admittingNewTasks = false
    runtime.deactivated = false
    runtime.nativeUnloadPending = true
    state.loaderPatchResult = {
      installed: false,
      isJiuLi: true,
      changePluginInstalled: false,
      restore: () => 'noop'
    }

    await import('../../src/index')

    expect(runtime.switchPhase).toBe('partial_stopped')
    expect(runtime.deactivated).toBe(true)
    expect(runtime.admittingNewTasks).toBe(false)
    expect(runtime.nativeUnloadPending).toBe(false)
    expect(runtime.deactivationReason).toBeTruthy()
    await runtime.stagedActivation?.activate()
    expect(spies.startPluginServer).not.toHaveBeenCalled()
    expect(spies.restoreLivePreviewQueue).not.toHaveBeenCalled()
  })

  describe('JiuLi 冷启动上线确认', () => {
    let bot: EventEmitter
    const complete = vi.fn(() => true)

    beforeEach(() => {
      bot = new EventEmitter()
      complete.mockReturnValue(true)
      vi.stubGlobal('Bot', bot)
      state.loaderPatchResult = {
        installed: true,
        isJiuLi: true,
        changePluginInstalled: true,
        isRegistrationComplete: complete,
        restore: () => 'restored'
      }
    })

    afterEach(() => { vi.unstubAllGlobals() })

    it('已注册的普通规则在上线前被拦截，全注册后只激活一次', async () => {
      const { getPluginConstructor, wrapAppClass } = await vi.importActual<typeof import('../../src/module/loader/index')>('../../src/module/loader/index')
      class Admin {
        rule = [{ fnc: 'run' }]
        run () { return true }
      }
      const App = wrapAppClass(getPluginConstructor({ Admin }, 'admin.js'))
      state.apps = { admin: App }
      state.apiServer = true
      const { apps } = await import('../../src/index')
      const instance = Reflect.construct(App, [])
      if (!(instance instanceof Admin)) throw new Error('包装后的实例未保留 Admin 原型')
      expect(instance.run()).toBe(false)
      expect(complete).not.toHaveBeenCalled()
      bot.emit('online', bot)
      bot.emit('online', bot)
      expect(complete).toHaveBeenCalledExactlyOnceWith(apps)
      expect(bot.listenerCount('online')).toBe(0)
      await vi.waitFor(() => expect(spies.runProductionCacheSweep).toHaveBeenCalledOnce())
      expect(instance.run()).toBe(true)
      expect(spies.startPluginServer).toHaveBeenCalledOnce()
      expect(spies.restoreLivePreviewQueue).toHaveBeenCalledOnce()
    })

    it.each(['入口导入前已上线', '注册未完成时上线'])('%s，迟到注册后首条指令即可执行', async timing => {
      const { getPluginConstructor, wrapAppClass } = await vi.importActual<typeof import('../../src/module/loader/index')>('../../src/module/loader/index')
      class LateApp {
        rule = [{ fnc: 'run' }]
        run () { return true }
      }
      const App = wrapAppClass(getPluginConstructor({ LateApp }, 'late.js'))
      state.apps = { late: App }
      const stat = { online: timing === '入口导入前已上线' ? 2 : 1 }
      Object.assign(bot, { stat })
      let registered = false
      complete.mockImplementation(() => registered)
      await import('../../src/index')
      const instance = Reflect.construct(App, [])
      if (!(instance instanceof LateApp)) throw new Error('包装后的实例未保留 LateApp 原型')
      if (stat.online === 1) {
        stat.online = 2
        bot.emit('online', bot)
      }
      expect(instance.run()).toBe(false)
      expect(getRuntime().admittingNewTasks).toBe(false)
      registered = true
      expect(instance.run()).toBe(true)
      expect(bot.listenerCount('online')).toBe(0)
      expect(instance.run()).toBe(true)
      await vi.waitFor(() => expect(spies.restoreLivePreviewQueue).toHaveBeenCalledOnce())
    })

    it.each([false, true])('定时任务先于指令触发时复核迟到注册，已卸载=%s', async unloaded => {
      const { getPluginConstructor, wrapAppClass } = await vi.importActual<typeof import('../../src/module/loader/index')>('../../src/module/loader/index')
      const run = vi.fn(() => 'ran')
      class ScheduledApp {
        task = { fnc: run }
      }
      const App = wrapAppClass(getPluginConstructor({ ScheduledApp }, 'scheduled.js'))
      state.apps = { scheduled: App }
      await import('../../src/index')
      const instance = Reflect.construct(App, [])
      if (!(instance instanceof ScheduledApp)) throw new Error('包装后的实例未保留 ScheduledApp 原型')
      complete.mockReturnValueOnce(false)
      bot.emit('online', bot)
      if (unloaded) await getRuntime().disposers.get('jiuLiOnline')?.dispose()
      expect(instance.task.fnc()).toBe(unloaded ? undefined : 'ran')
      expect(run).toHaveBeenCalledTimes(unloaded ? 0 : 1)
      expect(getRuntime().stagedActivation?.retryColdStart).toBeUndefined()
      if (!unloaded) await vi.waitFor(() => expect(spies.restoreLivePreviewQueue).toHaveBeenCalledOnce())
    })

    it('卸载时移除还未触发的监听', async () => {
      await import('../../src/index')
      expect(bot.listenerCount('online')).toBe(1)
      await getRuntime().disposers.get('jiuLiOnline')?.dispose()
      expect(bot.listenerCount('online')).toBe(0)
    })

    it.each(['缺跳板', '加载失败', '缺事件能力', '非初代'])('%s 时不挂监听', async reason => {
      if (reason === '缺跳板') state.loaderPatchResult = { ...state.loaderPatchResult, changePluginInstalled: false }
      if (reason === '加载失败') state.failedFiles = [{ file: 'broken.js', error: new Error() }]
      if (reason === '缺事件能力') vi.stubGlobal('Bot', { once: bot.once.bind(bot) })
      if (reason === '非初代') getRuntime().generation = 1
      await import('../../src/index')
      expect(bot.listenerCount('online')).toBe(0)
      expect(getRuntime().deactivated).toBe(true)
    })

    it.each([
      { generation: 1 }, { lastUnloadedGeneration: 0 }, { nativeUnloadPending: true },
      { switchPhase: 'partial_stopped' }, { switchPhase: 'activating' }, { registered: false }
    ])('上线时 %j 继续停用', async condition => {
      await import('../../src/index')
      const runtime = getRuntime()
      if ('registered' in condition) complete.mockReturnValueOnce(false)
      else Object.assign(runtime, condition)
      bot.emit('online', bot)
      expect(runtime.admittingNewTasks).toBe(false)
      expect(runtime.deactivated).toBe(true)
      expect(bot.listenerCount('online')).toBe(0)
    })

    it('激活失败时关闭业务并进入 partial_stopped', async () => {
      spies.startProductionCacheSweepScheduler.mockImplementationOnce(() => { throw new Error('scheduler failed') })
      await import('../../src/index')
      bot.emit('online', bot)
      const runtime = getRuntime()
      await vi.waitFor(() => expect(runtime.switchPhase).toBe('partial_stopped'))
      expect(runtime.admittingNewTasks).toBe(false)
      expect(runtime.deactivated).toBe(true)
    })
  })

  it('分支 C：JiuLi 第 0 代冷启动只准备并进入停用态，不自激活且保留刚登记的 disposers', async () => {
    const restorePatch = vi.fn(() => 'restored' as const)
    state.apiServer = true
    state.loaderPatchResult = {
      installed: true,
      isJiuLi: true,
      changePluginInstalled: true,
      restore: restorePatch
    }

    await import('../../src/index')

    const runtime = getRuntime()
    expect(runtime.admittingNewTasks).toBe(false)
    expect(runtime.deactivated).toBe(true)
    expect(runtime.deactivationReason).toBeTruthy()
    expect(state.livePreviewModuleLoaded).toBe(false)
    expect(state.serverModuleLoaded).toBe(false)
    expect(spies.startProductionCacheSweepScheduler).not.toHaveBeenCalled()
    expect(spies.runProductionCacheSweep).not.toHaveBeenCalled()
    expect(restorePatch).not.toHaveBeenCalled()
    expect(listDisposers()).toContain('hostLoaderPatch')
    expect(listDisposers()).toContain('oneBotVideoBridge')
  })
})
