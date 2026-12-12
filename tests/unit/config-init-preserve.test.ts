/**
 * `initCfg()` 只准往用户配置里补键，不准重写它。
 *
 * 原实现是「合并出结果 → `copyFileSync(default → user)` → 逐键 `modify()` 回写」，
 * 触发条件宽到「任何一个标量值和 default 不一样」—— 填过 cookie、关过一个开关就中。
 * 键值能被回写恢复，但用户自己写的注释已经被 default 的注释整体替换掉了。
 * 真实环境里 `config/config/cookies.yaml` 的注释已经和 default 逐行一致。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveCacheConfig } from '../../src/module/utils/config/app-config'

/** 不去真监听文件系统：本文件只关心写盘结果，真监听只会留下待清理的句柄 */
const chokidarMock = vi.hoisted(() => ({
  watch: vi.fn(() => ({ on: vi.fn(), close: vi.fn(async () => undefined) }))
}))

vi.mock('chokidar', () => ({
  default: { watch: chokidarMock.watch },
  watch: chokidarMock.watch
}))

vi.mock('../../src/module/db/index', () => ({
  getDouyinDB: async () => ({ syncConfigSubscriptions: vi.fn() }),
  getBilibiliDB: async () => ({ syncConfigSubscriptions: vi.fn() })
}))

const { Cfg } = await import('../../src/module/utils/config/Config')

const temporaryDirectories: string[] = []

/**
 * 建一个只含指定 yaml 的插件根。
 *
 * 不复用 `tests/fixtures/config`：本文件要逐字节比对文件内容，fixture 里多出来的
 * 文件会让「哪个文件被谁改了」不可判。
 *
 * `Config.ts` 的模块级单例是 `new Cfg()` 不带参数、落到真实插件根（运行中的 bot 在读），
 * 所以用例一律 `new Cfg(root)`，绝不碰模块默认导出。
 *
 * @param files 文件名 → { user, def }，`user` 省略表示用户目录里没有这个文件
 * @returns 临时插件根路径
 */
const createRoot = async (
  files: Record<string, { user?: string, def: string }>
): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'kkkkkk-init-preserve-'))
  temporaryDirectories.push(root)
  await mkdir(join(root, 'config', 'config'), { recursive: true })
  await mkdir(join(root, 'config', 'default_config'), { recursive: true })
  for (const [name, { user, def }] of Object.entries(files)) {
    await writeFile(join(root, 'config', 'default_config', name), def, 'utf8')
    if (user !== undefined) await writeFile(join(root, 'config', 'config', name), user, 'utf8')
  }
  return root
}

const readUser = async (root: string, name: string): Promise<string> =>
  readFile(join(root, 'config', 'config', name), 'utf8')

beforeEach(() => {
  vi.clearAllMocks()
  globalThis.logger = {
    warn: vi.fn(),
    error: vi.fn(),
    mark: vi.fn(),
    info: vi.fn(),
    debug: vi.fn()
  } as never
})

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(temporaryDirectories.splice(0).map(async directory => rm(directory, { recursive: true, force: true })))
})

describe('initCfg 补键不重写', () => {
  it('补上新键，同时留住用户的注释、改过的值和 default 已经没有的键', async () => {
    const userYaml = [
      '# 我自己记的：这台机器上 priority 必须比别的插件低',
      'priority: 900',
      '# 关掉视频工具，群里太吵',
      'videoTool: false',
      'myOwnKey: 留着不许删',
      ''
    ].join('\n')
    const defaultYaml = [
      'priority: 800',
      'videoTool: true',
      '# 是否发送弹幕（新增）',
      'danmaku: false',
      ''
    ].join('\n')
    const root = await createRoot({ 'app.yaml': { user: userYaml, def: defaultYaml } })

    new Cfg(root).initCfg()

    const written = await readUser(root, 'app.yaml')
    // ① 用户注释还在，逐字节
    expect(written).toContain('# 我自己记的：这台机器上 priority 必须比别的插件低')
    expect(written).toContain('# 关掉视频工具，群里太吵')
    // default 的注释没有被搬进来盖掉用户那份
    expect(written.startsWith('# 我自己记的')).toBe(true)

    const parsed = YAML.parse(written) as Record<string, unknown>
    // ② 用户改过的值还在
    expect(parsed.priority).toBe(900)
    expect(parsed.videoTool).toBe(false)
    // ③ 新键补上了，并且带着 default 里那个键的说明注释
    expect(parsed.danmaku).toBe(false)
    expect(written).toContain('# 是否发送弹幕（新增）')
    // ④ default 里没有而用户有的键保留：删了就是无声的数据丢失
    expect(parsed.myOwnKey).toBe('留着不许删')
  })

  it('一个键都不缺时文件一个字节都不动', async () => {
    // 改过标量值就重写是原实现的触发条件，这里正是那个场景
    const userYaml = [
      '# 用户注释',
      'priority: 900',
      'videoTool: false',
      ''
    ].join('\n')
    const defaultYaml = [
      '# default 注释，不该出现在用户文件里',
      'priority: 800',
      'videoTool: true',
      ''
    ].join('\n')
    const root = await createRoot({ 'app.yaml': { user: userYaml, def: defaultYaml } })

    new Cfg(root).initCfg()

    expect(await readUser(root, 'app.yaml')).toBe(userYaml)
  })

  it('填了凭据的 cookies.yaml 不会被 default 覆盖', async () => {
    // 真实环境里正是这个文件先被改掉的：它的注释已和 default 逐行一致
    const userYaml = [
      '# 我的 B站 ck，2026-01 过期记得换',
      'bilibili: SESSDATA=abc%2Cdef; bili_jct=xyz',
      'douyin: ""',
      ''
    ].join('\n')
    const defaultYaml = 'bilibili: ""\ndouyin: ""\n'
    const root = await createRoot({ 'cookies.yaml': { user: userYaml, def: defaultYaml } })

    new Cfg(root).initCfg()

    expect(await readUser(root, 'cookies.yaml')).toBe(userYaml)
  })

  it('嵌套结构里只补缺的那一层，同层已有的键连注释一起留住', async () => {
    const userYaml = [
      'proxy:',
      '  # 公司网段才需要开',
      '  switch: true',
      '  host: 10.0.0.1',
      ''
    ].join('\n')
    const defaultYaml = [
      'proxy:',
      '  switch: false',
      '  host: ""',
      '  # 代理端口（新增）',
      '  port: 7890',
      ''
    ].join('\n')
    const root = await createRoot({ 'request.yaml': { user: userYaml, def: defaultYaml } })

    new Cfg(root).initCfg()

    const written = await readUser(root, 'request.yaml')
    const proxy = (YAML.parse(written) as { proxy: Record<string, unknown> }).proxy

    expect(written).toContain('# 公司网段才需要开')
    expect(proxy.switch).toBe(true)
    expect(proxy.host).toBe('10.0.0.1')
    expect(proxy.port).toBe(7890)
    expect(written).toContain('# 代理端口（新增）')
  })

  it('用户 yaml 解析失败时只监听不写，坏文件原样留着', async () => {
    const malformed = 'broken: [yaml\n'
    const root = await createRoot({ 'app.yaml': { user: malformed, def: 'priority: 800\ndanmaku: false\n' } })

    new Cfg(root).initCfg()

    expect(await readUser(root, 'app.yaml')).toBe(malformed)
  })

  it('用户文件不存在时照旧整份复制 default 过去', async () => {
    const defaultYaml = '# 首次生成\npriority: 800\n'
    const root = await createRoot({ 'app.yaml': { def: defaultYaml } })

    new Cfg(root).initCfg()

    expect(await readUser(root, 'app.yaml')).toBe(defaultYaml)
  })
})

describe('W1 署名配置补键与重启', () => {
  it.each([
    { name: '新装', user: undefined, fakeForward: false },
    { name: '无旧键', user: 'videotool: false\n', fakeForward: false },
    { name: '旧开关关闭', user: 'fakeForward: false\n', fakeForward: false },
    { name: '旧开关开启', user: '# 保留旧选择\nfakeForward: true\n', fakeForward: true }
  ])('$name 只补三个空串，重启不把有效模式写回', async ({ user, fakeForward }) => {
    const def = await readFile(join(process.cwd(), 'config', 'default_config', 'app.yaml'), 'utf8')
    const root = await createRoot({ 'app.yaml': { user, def } })
    const expected = { fakeForward, forwardAuthorMode: '', forwardAuthorAccount: '', forwardAuthorNickname: '' }
    const first = new Cfg(root).initCfg()
    let written: string
    try {
      written = await readUser(root, 'app.yaml')
      expect.soft(YAML.parse(written)).toMatchObject(expected)
      expect.soft(first.app).toMatchObject(expected)
      if (user) expect(written).toContain(user.trimEnd())
    } finally {
      await first.closeWatchers()
    }
    const reopened = new Cfg(root).initCfg()
    try {
      expect(reopened.app).toMatchObject(expected)
      expect(await readUser(root, 'app.yaml')).toBe(written)
    } finally {
      await reopened.closeWatchers()
    }
  })

  it('明确的自定义和带引号的十进制账号经补键、重启仍是原值', async () => {
    const def = await readFile(join(process.cwd(), 'config', 'default_config', 'app.yaml'), 'utf8')
    const user = 'fakeForward: true\nforwardAuthorMode: custom\nforwardAuthorAccount: "000123"\nforwardAuthorNickname: 临时昵称\n'
    const root = await createRoot({ 'app.yaml': { user, def } })
    const expected = { fakeForward: true, forwardAuthorMode: 'custom', forwardAuthorAccount: '000123', forwardAuthorNickname: '临时昵称' }
    for (let startup = 0; startup < 2; startup++) {
      const cfg = new Cfg(root).initCfg()
      try {
        expect(cfg.app).toMatchObject(expected)
        expect(YAML.parse(await readUser(root, 'app.yaml'))).toMatchObject(expected)
      } finally {
        await cfg.closeWatchers()
      }
    }
  })
})

describe('T03 缓存配置补键与读取分工', () => {
  const expectedCache = {
    orphanHours: 24,
    legacyHours: 168,
    mediaMinutes: 10,
    maxFiles: 1000,
    maxSizeMB: 256,
    sweepMinutes: 30,
    debugHours: 24,
    debugMaxFiles: 50,
    debugMaxSizeMB: 64
  }
  const expectedPolicy = {
    orphanTtlMs: 86400000,
    legacyTtlMs: 604800000,
    mediaTtlMs: 600000,
    maxFiles: 1000,
    maxBytes: 268435456,
    debugTtlMs: 86400000,
    debugMaxFiles: 50,
    debugMaxBytes: 67108864
  }

  it('旧 app 缺整段时补齐九键并保留原设置', async () => {
    const def = await readFile(join(process.cwd(), 'config', 'default_config', 'app.yaml'), 'utf8')
    const root = await createRoot({ 'app.yaml': { user: '# 本机设置\nremoveCache: false\nlocalSetting: 留下\n', def } })
    const cfg = new Cfg(root)
    try {
      cfg.initCfg()
      const written = await readUser(root, 'app.yaml')
      expect(YAML.parse(written)).toMatchObject({ removeCache: false, localSetting: '留下', cache: expectedCache })
      expect(written).toContain('# 本机设置')
      expect(resolveCacheConfig(cfg.app)).toEqual({ policy: expectedPolicy, sweepMinutes: 30 })
      cfg.initCfg()
      expect(await readUser(root, 'app.yaml')).toBe(written)
    } finally {
      await cfg.closeWatchers()
    }
  })

  it('部分 map 只补缺叶子，保留非法原值、未知键、注释且再次初始化字节不变', async () => {
    const def = await readFile(join(process.cwd(), 'config', 'default_config', 'app.yaml'), 'utf8')
    const user = '# 本机设置\nremoveCache: false\nlocalSetting: 留下\ncache:\n  # 这里自己调过\n  mediaMinutes: 25\n  maxFiles: 错值\n  ownField: 留下\n'
    const root = await createRoot({ 'app.yaml': { user, def } })
    const cfg = new Cfg(root)
    try {
      cfg.initCfg()
      const written = await readUser(root, 'app.yaml')
      expect(YAML.parse(written)).toMatchObject({
        removeCache: false,
        localSetting: '留下',
        cache: { ...expectedCache, mediaMinutes: 25, maxFiles: '错值', ownField: '留下' }
      })
      expect(written).toContain('# 本机设置')
      expect(written).toContain('# 这里自己调过')
      expect(resolveCacheConfig(cfg.app)).toEqual({ policy: { ...expectedPolicy, mediaTtlMs: 1500000 }, sweepMinutes: 30 })
      expect(await readUser(root, 'app.yaml')).toBe(written)
      cfg.initCfg()
      expect(await readUser(root, 'app.yaml')).toBe(written)
    } finally {
      await cfg.closeWatchers()
    }
  })

  it('cache:null 保持原值，策略使用默认值且不回写', async () => {
    const def = await readFile(join(process.cwd(), 'config', 'default_config', 'app.yaml'), 'utf8')
    const root = await createRoot({ 'app.yaml': { user: '# 不填缓存段\nremoveCache: false\ncache: null\n', def } })
    const cfg = new Cfg(root)
    try {
      cfg.initCfg()
      const written = await readUser(root, 'app.yaml')
      expect(YAML.parse(written)).toMatchObject({ removeCache: false, cache: null })
      expect(written).toContain('# 不填缓存段')
      expect(resolveCacheConfig(cfg.app)).toEqual({ policy: expectedPolicy, sweepMinutes: 30 })
      expect(await readUser(root, 'app.yaml')).toBe(written)
    } finally {
      await cfg.closeWatchers()
    }
  })

  it('未 init 的读取仍是浅合并，策略独立补齐其余字段且磁盘不变', async () => {
    const def = await readFile(join(process.cwd(), 'config', 'default_config', 'app.yaml'), 'utf8')
    const user = 'removeCache: false\ncache:\n  mediaMinutes: 25\n'
    const root = await createRoot({ 'app.yaml': { user, def } })
    const cfg = new Cfg(root)
    try {
      const loaded = cfg.app
      expect(loaded.cache).toEqual({ mediaMinutes: 25 })
      expect(resolveCacheConfig(loaded)).toEqual({ policy: { ...expectedPolicy, mediaTtlMs: 1500000 }, sweepMinutes: 30 })
      expect(loaded.cache).toEqual({ mediaMinutes: 25 })
      expect(await readUser(root, 'app.yaml')).toBe(user)
    } finally {
      await cfg.closeWatchers()
    }
  })
})
