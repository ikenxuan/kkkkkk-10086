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
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
  /** 直播预览模块求值期抛错，模拟它闭包里的 sharp 等原生依赖加载失败 */
  livePreviewImportFails: false,
  /** server 模块求值期抛错 */
  serverImportFails: false
}))

const spies = vi.hoisted(() => ({
  initAllDatabases: vi.fn(),
  mkdir: vi.fn(),
  installHostLoaderPatch: vi.fn(),
  loadApps: vi.fn(),
  startPluginServer: vi.fn(),
  stopPluginServer: vi.fn(async () => false),
  restoreLivePreviewQueue: vi.fn()
}))

vi.mock('../../src/module/db/index', () => ({
  initAllDatabases: spies.initAllDatabases.mockImplementation(async () => {
    state.calls.push('database')
  })
}))

// 真实实现会 import 宿主 E:\Yunzai\lib\plugins\loader.js（连带 puppeteer），这里替身化才 hermetic；
// 它必须排在 apps 之前，否则 apps 已在分发路径上时冷却还没放开
vi.mock('../../src/module/loader/host-loader-patch', () => ({
  installHostLoaderPatch: spies.installHostLoaderPatch.mockImplementation(async () => {
    state.calls.push('loaderPatch')
    return { installed: false, restore: () => 'noop' }
  })
}))

// resetModules 之后 vitest 仍复用工厂上次的返回值，要让开关生效得在用例里 vi.doMock 重新登记同一个工厂
const factories = vi.hoisted(() => ({
  livePreview: () => {
    if (state.livePreviewImportFails) throw new Error('sharp gone')
    return {
      restoreLivePreviewQueue: spies.restoreLivePreviewQueue.mockImplementation(async () => {
        state.calls.push('livePreview')
        return 0
      })
    }
  },
  server: () => {
    if (state.serverImportFails) throw new Error('sharp gone')
    // 工厂只在模块第一次被真正导入时求值，因此这里可以当作“是否导入过”的探针
    state.serverModuleLoaded = true
    return {
      startPluginServer: spies.startPluginServer.mockImplementation(() => {
        state.calls.push('server')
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
    return { apps: { admin: class {} }, loadedFiles: [], failedFiles: state.failedFiles }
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
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    state.apiServer = false
    state.serverModuleLoaded = false
    state.failedFiles = []
    state.calls.length = 0
    state.livePreviewImportFails = false
    state.serverImportFails = false
    getRuntime().disposers.clear()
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
})
