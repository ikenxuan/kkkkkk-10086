/**
 * Config 的 chokidar 监听跨代泄漏。
 *
 * `Config.ts` 末尾是模块级实例，热重载换代会让它整个重新求值、拿到一个 `watcher`
 * 表为空的新实例，`watch()` 里那个实例内去重守卫因此对跨代无效。旧代那套监听不撤
 * 就永远活着，而代次状态挂在 globalThis 上，泄漏是累积的：重载 N 次之后改一次配置
 * 文件会打 N+1 条 `[修改配置文件]`，改的是 pushlist 还会并发同步 N+1 次库。
 */
import fs from 'node:fs'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn()
} as unknown as typeof logger

/** 不去真监听文件系统：close() 有没有被调到、on() 登记的回调都从替身上读，真监听只会带来清理负担 */
const chokidarMock = vi.hoisted(() => {
  const created: Array<{ on: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn> }> = []
  return {
    created,
    watch: vi.fn((_file: string, _options?: unknown) => {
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
const { getDegradedConfigSnapshot, recordConfigParseFailure, resetConfigHealth } = await import('../../src/module/utils/config/config-health')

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

/**
 * 按 chokidar.watch 收到的路径找回替身 watcher，手动触发它登记的回调。
 * @param file 被监听的 yaml 绝对路径
 * @param event chokidar 事件名
 */
const emit = async (file: string, event: 'change' | 'add' | 'unlink'): Promise<void> => {
  const index = chokidarMock.watch.mock.calls.findIndex(([watched]) => watched === file)
  expect(index, `没有监听 ${file}`).toBeGreaterThanOrEqual(0)
  const handlers = (chokidarMock.created[index]?.on.mock.calls ?? []).filter(([name]) => name === event)
  expect(handlers.length).toBeGreaterThan(0)
  for (const [, handler] of handlers) await (handler as () => unknown)()
}

/**
 * @param root createConfigRoot 建出的插件根
 * @param type 配置来源目录
 * @param name 配置名
 * @returns 该 yaml 的绝对路径
 */
const yamlFile = (root: string, type: 'config' | 'default_config', name: string): string => join(root, 'config', type, `${name}.yaml`)

beforeEach(async () => {
  vi.clearAllMocks()
  chokidarMock.created.length = 0
  versionMock.pluginPath = await createConfigRoot()
})

afterEach(async () => {
  // 先撤 disposer 再删代次状态：漏挂的去抖定时器留到 2 秒后会去 import 真实宿主 loader
  await runDisposers()
  vi.restoreAllMocks()
  resetConfigHealth()
  vi.useRealTimers()
  vi.doUnmock('../../src/module/hot-reload/host-reload')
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

  // 换代后旧代 app 与锅巴还在读旧实例：重挂的监听没有 disposer，还会带着旧代回调和新代各排一次重建
  it('撤掉之后缓存不命中也不重挂监听，改盘照样读到新值、没改就命中缓存', async () => {
    const root = await createConfigRoot()
    const cfg = new Cfg(root).initCfg()
    cfg.getConfig('app')
    await cfg.closeWatchers()
    chokidarMock.watch.mockClear()

    delete cfg.config['config.app']
    await writeFile(yamlFile(root, 'config', 'app'), 'priority: 1\n')
    expect(cfg.getConfig('app')).toEqual({ priority: 1 })
    const cached = cfg.getConfig('app')
    expect(cfg.getConfig('app')).toBe(cached)

    await writeFile(yamlFile(root, 'config', 'app'), 'priority: 12345\n')
    expect(cfg.getConfig('app')).toEqual({ priority: 12345 })
    expect(chokidarMock.watch).not.toHaveBeenCalled()
  })

  it('撤掉之后才到的文件事件不回调、不动缓存', async () => {
    const root = await createConfigRoot()
    const spy = vi.fn()
    const cfg = new Cfg(root, { onUserConfigChange: spy }).initCfg()
    cfg.getConfig('app')
    await cfg.closeWatchers()

    await emit(yamlFile(root, 'config', 'app'), 'change')

    expect(spy).not.toHaveBeenCalled()
    expect(cfg.config['config.app']).toBeTypeOf('object')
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

describe('#4 条件保存不依赖 watcher 通知', () => {
  const expected = Object.freeze({ bilibili: 'SESSDATA=local-original', bilibiliRefreshToken: 'local-original-refresh' })
  const next = Object.freeze({ bilibili: 'SESSDATA=local-next', bilibiliRefreshToken: 'local-next-refresh' })
  const initialYaml = YAML.stringify({ ...expected, douyin: 'local-original-douyin' })

  it.each([
    { label: '只换 cookie', current: { bilibili: 'SESSDATA=local-later', bilibiliRefreshToken: 'local-original-refresh' } },
    { label: '只换令牌', current: { bilibili: 'SESSDATA=local-original', bilibiliRefreshToken: 'local-later-refresh' } },
    { label: '两键都换', current: { bilibili: 'SESSDATA=local-later', bilibiliRefreshToken: 'local-later-refresh' } },
    { label: '清 cookie', current: { bilibili: '', bilibiliRefreshToken: 'local-original-refresh' } },
    { label: '清令牌', current: { bilibili: 'SESSDATA=local-original', bilibiliRefreshToken: '' } }
  ])('A11 $label 未发事件时 getter 真陈旧，条件保存仍读盘拒写', async ({ current }) => {
    const root = versionMock.pluginPath
    const file = yamlFile(root, 'config', 'cookies')
    await writeFile(file, initialYaml)
    await writeFile(yamlFile(root, 'default_config', 'cookies'), initialYaml)
    const cfg = (await reloadConfigModule()).default
    const { default: YamlReader } = await import('@/module/utils/config/YamlReader')
    expect(cfg.cookies.bilibili).toBe(expected.bilibili)
    expect(cfg.bilibiliRefreshToken).toBe(expected.bilibiliRefreshToken)
    const cached = cfg.getConfig('cookies')
    const watched = [...chokidarMock.created]
    expect(chokidarMock.watch).toHaveBeenCalledWith(file, expect.anything())
    const latestYaml = YAML.stringify({ ...current, douyin: 'local-latest-douyin' })

    await writeFile(file, latestYaml)

    expect(cfg.cookies.bilibili).toBe(expected.bilibili)
    expect(cfg.bilibiliRefreshToken).toBe(expected.bilibiliRefreshToken)
    expect(cfg.getConfig('cookies')).toBe(cached)
    for (const watcher of watched) expect(watcher.close).not.toHaveBeenCalled()
    const parse = vi.spyOn(YamlReader.prototype, 'parseDocument')
    const write = vi.spyOn(YamlReader.prototype, 'write')
    const diskWrite = vi.spyOn(fs, 'writeFileSync')

    expect(cfg.saveBilibiliCredentialsIfCurrent(expected, next)).toBe('conflict')

    expect(parse).toHaveBeenCalledTimes(1)
    expect(write).not.toHaveBeenCalled()
    expect(diskWrite).not.toHaveBeenCalled()
    expect(cfg.getConfig('cookies')).toBe(cached)
    expect(cfg.cookies.bilibili).toBe(expected.bilibili)
    expect(cfg.bilibiliRefreshToken).toBe(expected.bilibiliRefreshToken)
    expect(await readFile(file)).toEqual(Buffer.from(latestYaml))
  })

  it('A12 不发事件只改其他平台、顶层键及注释，单次装载和写盘保留最新内容', async () => {
    const root = versionMock.pluginPath
    const file = yamlFile(root, 'config', 'cookies')
    await writeFile(file, initialYaml)
    await writeFile(yamlFile(root, 'default_config', 'cookies'), initialYaml)
    const cfg = (await reloadConfigModule()).default
    const { default: YamlReader } = await import('@/module/utils/config/YamlReader')
    expect(cfg.cookies.douyin).toBe('local-original-douyin')
    expect(cfg.bilibiliRefreshToken).toBe(expected.bilibiliRefreshToken)
    const cached = cfg.getConfig('cookies')
    const latestYaml = [
      '# 最新文件说明',
      'bilibili: SESSDATA=local-original # 最新 B站注释',
      'bilibiliRefreshToken: local-original-refresh',
      'douyin: local-latest-douyin # 最新其他平台注释',
      'localSetting:',
      '  labels: [local-latest]',
      '# 最新文件尾注释',
      ''
    ].join('\n')

    await writeFile(file, latestYaml)

    expect(cfg.cookies.douyin).toBe('local-original-douyin')
    expect(cfg.getConfig('cookies')).toBe(cached)
    const parse = vi.spyOn(YamlReader.prototype, 'parseDocument')
    const read = vi.spyOn(fs, 'readFileSync')
    const write = vi.spyOn(YamlReader.prototype, 'write')
    const diskWrite = vi.spyOn(fs, 'writeFileSync')

    expect(cfg.saveBilibiliCredentialsIfCurrent(expected, next)).toBe('written')

    expect(parse).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledExactlyOnceWith(file, 'utf8')
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.contexts[0]).toBe(parse.mock.contexts[0])
    expect(diskWrite).toHaveBeenCalledExactlyOnceWith(file, expect.any(String), 'utf8')
    expect(cfg.getConfig('cookies')).not.toBe(cached)
    const saved = await readFile(file, 'utf8')
    expect(YAML.parse(saved)).toEqual({
      ...next,
      douyin: 'local-latest-douyin',
      localSetting: { labels: ['local-latest'] }
    })
    for (const comment of ['# 最新文件说明', '# 最新 B站注释', '# 最新其他平台注释', '# 最新文件尾注释']) {
      expect(saved).toContain(comment)
    }
    expect(cfg.cookies.bilibili).toBe(next.bilibili)
    expect(cfg.bilibiliRefreshToken).toBe(next.bilibiliRefreshToken)
    expect(cfg.cookies.douyin).toBe('local-latest-douyin')
  })

  it.each([
    { label: '新实例更换两键', current: { bilibili: 'SESSDATA=local-later', bilibiliRefreshToken: 'local-later-refresh' }, result: 'conflict' },
    { label: '新实例保持两键有效值', current: expected, result: 'written' }
  ] as const)('A15 旧实例监听已撤，$label 后条件保存仍按磁盘判断且不重挂', async ({ current, result }) => {
    const root = versionMock.pluginPath
    const file = yamlFile(root, 'config', 'cookies')
    await writeFile(file, initialYaml)
    await writeFile(yamlFile(root, 'default_config', 'cookies'), initialYaml)
    const oldConfig = (await reloadConfigModule()).default
    expect(oldConfig.cookies.bilibili).toBe(expected.bilibili)
    expect(oldConfig.bilibiliRefreshToken).toBe(expected.bilibiliRefreshToken)
    const oldWatchers = [...chokidarMock.created]

    await runDisposers()

    for (const watcher of oldWatchers) expect(watcher.close).toHaveBeenCalledTimes(1)
    const newConfig = (await reloadConfigModule()).default
    expect(newConfig).not.toBe(oldConfig)
    expect(newConfig.ModifyPro('cookies', { ...current, douyin: 'local-new-instance' })).toBe(true)
    expect(newConfig.cookies.bilibili).toBe(current.bilibili)
    const before = await readFile(file)
    const newWatchers = chokidarMock.created.slice(oldWatchers.length)
    expect(newWatchers.length).toBeGreaterThan(0)
    const watchCount = chokidarMock.watch.mock.calls.length
    const write = vi.spyOn(fs, 'writeFileSync')

    expect(oldConfig.saveBilibiliCredentialsIfCurrent(expected, next)).toBe(result)

    expect(write).toHaveBeenCalledTimes(result === 'written' ? 1 : 0)
    const saved = await readFile(file)
    expect(YAML.parse(saved.toString('utf8'))).toEqual({
      ...(result === 'written' ? next : current),
      douyin: 'local-new-instance'
    })
    if (result === 'conflict') expect(saved).toEqual(before)
    expect(oldConfig.cookies.bilibili).toBe(result === 'written' ? next.bilibili : current.bilibili)
    expect(oldConfig.bilibiliRefreshToken).toBe(result === 'written' ? next.bilibiliRefreshToken : current.bilibiliRefreshToken)
    expect(chokidarMock.watch).toHaveBeenCalledTimes(watchCount)
    for (const watcher of oldWatchers) expect(watcher.close).toHaveBeenCalledTimes(1)
    for (const watcher of newWatchers) expect(watcher.close).not.toHaveBeenCalled()
  })
})

describe('用户配置变化的回调（onUserConfigChange）', () => {
  it('change 先重解析再回调，回调时缓存已是新值', async () => {
    const root = await createConfigRoot()
    const seen: unknown[] = []
    const cfg: InstanceType<typeof Cfg> = new Cfg(root, { onUserConfigChange: name => { seen.push(name, cfg.config['config.app']) } }).initCfg()
    cfg.getConfig('app')
    await writeFile(yamlFile(root, 'config', 'app'), 'priority: 123\n')

    await emit(yamlFile(root, 'config', 'app'), 'change')

    expect(seen).toEqual(['app', { priority: 123 }])
  })

  it('写坏照样回调并登记降级，删掉文件后回调且摘掉登记', async () => {
    const root = await createConfigRoot()
    const spy = vi.fn()
    const cfg = new Cfg(root, { onUserConfigChange: spy }).initCfg()
    cfg.getConfig('app')
    await writeFile(yamlFile(root, 'config', 'app'), 'priority: [\n')

    await emit(yamlFile(root, 'config', 'app'), 'change')

    expect(spy.mock.calls).toEqual([['app']])
    expect(getDegradedConfigSnapshot()).toEqual([expect.objectContaining({ file: 'app.yaml', directory: 'config' })])

    await rm(yamlFile(root, 'config', 'app'))
    await emit(yamlFile(root, 'config', 'app'), 'unlink')

    expect(spy.mock.calls).toEqual([['app'], ['app']])
    expect(getDegradedConfigSnapshot()).toEqual([])
  })

  it('default_config 的变化先重解析再回调', async () => {
    const root = await createConfigRoot()
    const seen: unknown[] = []
    const spy = vi.fn((name: string) => { seen.push(name, cfg.config['default_config.app']) })
    const cfg: InstanceType<typeof Cfg> = new Cfg(root, { onUserConfigChange: spy }).initCfg()
    // default_config 的监听只在读过之后才挂，先读再发事件才能测到回调链
    cfg.getdefSet('app')
    expect(chokidarMock.watch).toHaveBeenCalledWith(yamlFile(root, 'default_config', 'app'), expect.anything())
    await writeFile(yamlFile(root, 'default_config', 'app'), 'priority: 123\n')

    await emit(yamlFile(root, 'default_config', 'app'), 'change')

    expect(spy).toHaveBeenCalledWith('app')
    expect(seen).toEqual(['app', { priority: 123 }])
  })

  it('默认配置变坏后回调能读到本次降级登记', async () => {
    const root = await createConfigRoot()
    let seen: ReturnType<typeof getDegradedConfigSnapshot> = []
    const cfg = new Cfg(root, { onUserConfigChange: () => { seen = getDegradedConfigSnapshot() } }).initCfg()
    cfg.getdefSet('app')
    await writeFile(yamlFile(root, 'default_config', 'app'), 'priority: [\n')
    expect(getDegradedConfigSnapshot()).toEqual([])

    await emit(yamlFile(root, 'default_config', 'app'), 'change')

    expect(seen).toEqual([expect.objectContaining({ file: 'app.yaml', directory: 'default_config' })])
  })

  it('默认配置 unlink 不回调也不清降级登记', async () => {
    const root = await createConfigRoot()
    const spy = vi.fn()
    const cfg = new Cfg(root, { onUserConfigChange: spy }).initCfg()
    const file = yamlFile(root, 'default_config', 'app')
    await writeFile(file, 'priority: [\n')
    cfg.getdefSet('app')
    expect(getDegradedConfigSnapshot()).toEqual([expect.objectContaining({ file: 'app.yaml', directory: 'default_config' })])
    spy.mockClear()

    await rm(file)
    await emit(file, 'unlink')

    expect(spy).not.toHaveBeenCalled()
    expect(getDegradedConfigSnapshot()).toEqual([expect.objectContaining({ file: 'app.yaml', directory: 'default_config' })])
  })

  it('不传 options 的 Cfg 改配置不碰降级登记、也不排自动重建', async () => {
    vi.useFakeTimers()
    const root = await createConfigRoot()
    const cfg = new Cfg(root).initCfg()
    cfg.getConfig('app')
    recordConfigParseFailure(yamlFile(root, 'config', 'app'), new Error('预先登记'))
    const before = getDegradedConfigSnapshot()

    for (const event of ['change', 'add', 'unlink'] as const) await emit(yamlFile(root, 'config', 'app'), event)

    expect(getDegradedConfigSnapshot()).toEqual(before)
    expect(listDisposers()).not.toContain('hostReload:configRebuild')
  })

  it('模块单例把用户配置变化交给 scheduleConfigRebuild', async () => {
    const spy = vi.fn()
    vi.doMock('../../src/module/hot-reload/host-reload', async importOriginal => ({
      ...await importOriginal<typeof import('../../src/module/hot-reload/host-reload')>(),
      scheduleConfigRebuild: spy
    }))
    const config = (await reloadConfigModule()).default
    expect(config.app).toBeTypeOf('object')

    await emit(yamlFile(versionMock.pluginPath, 'config', 'app'), 'change')

    expect(spy.mock.calls).toEqual([['app']])
  })
})
