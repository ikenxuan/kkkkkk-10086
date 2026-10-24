/**
 * Config 的 chokidar 监听跨代泄漏。
 *
 * `Config.ts` 末尾是模块级实例，热重载换代会让它整个重新求值、拿到一个 `watcher`
 * 表为空的新实例，`watch()` 里那个实例内去重守卫因此对跨代无效。旧代那套监听不撤
 * 就永远活着，而代次状态挂在 globalThis 上，泄漏是累积的：重载 N 次之后改一次配置
 * 文件会打 N+1 条 `[修改配置文件]`，改的是 pushlist 还会并发同步 N+1 次库。
 */
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn()
} as unknown as typeof logger

/** 不去真监听文件系统：本文件只关心 close() 有没有被调到，真监听只会带来清理负担 */
const chokidarMock = vi.hoisted(() => {
  const created: Array<{ close: ReturnType<typeof vi.fn> }> = []
  return {
    created,
    watch: vi.fn(() => {
      const watcher = { on: vi.fn(), close: vi.fn(async () => undefined) }
      created.push(watcher)
      return watcher
    })
  }
})

vi.mock('chokidar', () => ({
  default: { watch: chokidarMock.watch },
  watch: chokidarMock.watch
}))

/**
 * 模块级实例是 `new Cfg()` 不带参数，默认落到 `Version.pluginPath` —— 真实插件根。
 * 那条路上 `initCfg()` 会 copyFileSync + modify 写用户实际配置（运行中的 bot 在读），
 * 所以这里把插件根改指到临时目录。`pluginPath` 在 `new Cfg()` 那一刻才求值，
 * 用例里先赋值再碰实例就够，不需要在 hoisted 作用域里碰 fs。
 */
const versionMock = vi.hoisted(() => ({ pluginPath: '', pluginName: 'kkkkkk-10086' }))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: versionMock }))

vi.mock('../../src/module/db/index', () => ({
  getDouyinDB: async () => ({ syncConfigSubscriptions: vi.fn() }),
  getBilibiliDB: async () => ({ syncConfigSubscriptions: vi.fn() })
}))

const { Cfg } = await import('../../src/module/utils/config/Config')
const { listDisposers, runDisposers } = await import('../../src/module/hot-reload/index')

const fixtureRoot = join(process.cwd(), 'tests', 'fixtures', 'config')
const temporaryDirectories: string[] = []
const runtimeKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')

const createConfigRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'kkkkkk-watcher-disposal-'))
  temporaryDirectories.push(root)
  await cp(fixtureRoot, join(root, 'config'), { recursive: true })
  return root
}

/**
 * 换代等于换一张模块缓存表，`resetModules` 是最接近的替身：Config.ts 会重新求值，
 * 拿到一个新的模块级实例并重新登记 disposer。
 *
 * 不用 `import('...?kkk=N')` 那种带 query 的写法 —— 后缀是变量时 vite 无法静态分析，
 * 直接抛 `Unknown variable dynamic import`。
 * @returns 重新求值后的 Config 模块导出
 */
const reloadConfigModule = async (): Promise<typeof import('../../src/module/utils/config/Config')> => {
  vi.resetModules()
  return await import('../../src/module/utils/config/Config')
}

beforeEach(async () => {
  vi.clearAllMocks()
  chokidarMock.created.length = 0
  versionMock.pluginPath = await createConfigRoot()
})

afterEach(async () => {
  // 跨代状态挂 globalThis，不清会把本文件登记的 disposer 串给别的用例
  delete (globalThis as Record<PropertyKey, unknown>)[runtimeKey]
  await Promise.all(temporaryDirectories.splice(0).map(async directory => rm(directory, { recursive: true, force: true })))
})

describe('Config 监听的撤销路径', () => {
  it('模块级登记了 config:watchers', async () => {
    await reloadConfigModule()
    expect(listDisposers()).toContain('config:watchers')
  })

  it('closeWatchers 关掉全部监听并清空登记表', async () => {
    const cfg = new Cfg(await createConfigRoot()).initCfg()
    cfg.getConfig('app')
    cfg.getdefSet('douyin')

    const watchers = Object.values(cfg.watcher)
    expect(watchers.length).toBeGreaterThan(0)

    await cfg.closeWatchers()

    for (const watcher of watchers) expect(watcher.close).toHaveBeenCalledTimes(1)
    expect(Object.keys(cfg.watcher)).toEqual([])
  })

  it('撤销两次不会对已关闭的 watcher 二次 close()', async () => {
    const cfg = new Cfg(await createConfigRoot()).initCfg()
    cfg.getConfig('app')

    const watchers = Object.values(cfg.watcher)
    expect(watchers.length).toBeGreaterThan(0)

    await cfg.closeWatchers()
    await cfg.closeWatchers()

    for (const watcher of watchers) expect(watcher.close).toHaveBeenCalledTimes(1)
  })

  it('跑 disposer 撤掉模块级实例那套监听', async () => {
    const config = (await reloadConfigModule()).default
    // 读一下才会建出实例并装监听
    expect(config.app).toBeTypeOf('object')
    expect(chokidarMock.created.length).toBeGreaterThan(0)

    const result = await runDisposers()

    expect(result.failed).toBe(0)
    for (const watcher of chokidarMock.created) expect(watcher.close).toHaveBeenCalledTimes(1)
  })

  it('实例没建出来时撤销是空操作，不会为了关监听先把监听装起来', async () => {
    await reloadConfigModule()
    chokidarMock.watch.mockClear()

    const result = await runDisposers()

    expect(result.failed).toBe(0)
    expect(chokidarMock.watch).not.toHaveBeenCalled()
  })
})
