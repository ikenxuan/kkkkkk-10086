/**
 * `kkkAdmin` 里 `#kkk设置` 两个 handler 的落盘与回复。
 *
 * `Config` 与 `Render` 全部替身：真 Config 的模块单例落在真实插件根，`modify` 会改写
 * 用户的 yaml。大部分用例只看「调没调 modify、带什么参数、回了什么」；
 * 「写入后读回」那组把替身接到建在临时目录上的 `new Cfg(root)`，走真的 YamlReader 落盘。
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'
import YAML from 'yaml'

import type { SettingsData } from '../../ktr/template/other/settings/components/types'
import { SETTING_ITEMS } from '../../src/module/settings/catalog'
import { Cfg } from '../../src/module/utils/config/Config'
import { readPath } from '../../src/module/utils/primitives/record'
import type { ConfigName } from '../../src/types/config'
import type { CommandEvent } from '../../src/types/message'

const doubles = vi.hoisted(() => {
  const fixed: Record<string, unknown> = {
    app: { removeCache: false, renderScale: 100 },
    douyin: { switch: true, push: { switch: false } },
    bilibili: {},
    kuaishou: {},
    xiaohongshu: {},
    upload: {},
    request: {}
  }
  return {
    modify: vi.fn<(name: ConfigName, key: string, value: unknown) => boolean>(() => true),
    modifyPro: vi.fn<(name: ConfigName, value: Record<string, unknown>) => boolean>(() => true),
    // `Config.<文件>` 走这里，读回那组改接到真 Cfg 上
    read: vi.fn((file: string): unknown => fixed[file]),
    // 截图失败时真 Render 返回 false（render/Render.ts 的 captureImages）
    render: vi.fn(async (_route: string, _data: unknown): Promise<string[] | false> => ['图片'])
  }
})

// 不起真监听：读回靠的是 modify 自己删缓存，chokidar 的异步 change 事件只会让结论看运气
vi.mock('chokidar', () => {
  const watch = vi.fn(() => ({ on: vi.fn(), close: vi.fn(async () => undefined) }))
  return { default: { watch }, watch }
})

vi.mock('../../src/module/utils/config/Config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/module/utils/config/Config')>()
  return {
    ...actual,
    default: new Proxy({ modify: doubles.modify, ModifyPro: doubles.modifyPro }, {
      get: (target, prop) => typeof prop === 'string' && !(prop in target) ? doubles.read(prop) : Reflect.get(target, prop)
    })
  }
})
vi.mock('../../src/module/utils/render/Render', () => ({ Render: doubles.render }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
}))
vi.mock('../../src/module/utils/host/Common', () => ({ default: { tempDri: { images: '', video: '' } } }))
vi.mock('../../src/module/utils/media/image-helper', () => ({ resolveImageSendMode: vi.fn(() => 'url') }))
vi.mock('../../src/module/platform/douyin/parse/danmaku-ass', () => ({ DEFAULT_DANMAKU_TEMP_DIR: '' }))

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

// 替身装好之后再导入：admin.ts 在模块求值时就会继承 `plugin`
const { kkkAdmin: KkkAdmin } = await import('../../src/apps/admin')
const { parseSettingCommand, SETTING_COMMAND_REGEX, SETTING_FALLBACK_REGEX } = await import('../../src/module/settings/command')

const app = new KkkAdmin()

const createEvent = (msg: string) => {
  const reply = vi.fn(async (_message: unknown) => ({ message_id: 'x' }))
  return { event: { msg, reply } as unknown as CommandEvent, reply }
}

/** 最近一次 Render 收到的 payload */
const lastPayload = () => doubles.render.mock.calls.at(-1)?.[1] as SettingsData | undefined

beforeEach(() => {
  doubles.modify.mockReset().mockReturnValue(true)
  doubles.modifyPro.mockReset().mockReturnValue(true)
  doubles.read.mockReset()
  doubles.render.mockClear()
})

describe('rule[]', () => {
  it('一条 ConfigSetting 取代旧的开关 / 数值两条，app 名与权限不变', async () => {
    doubles.read.mockImplementation(() => ({ loginPerm: 'all', push: { permission: 'all' } }))
    const instance = new KkkAdmin() as unknown as { name: string, rule: Array<{ reg: string | RegExp, fnc: string, permission: string }> }
    expect(instance.name).toBe('kkkkkk-10086-设置')
    expect(instance.rule.filter(rule => String(rule.reg).startsWith('/^#kkk设置')).map(rule => [rule.fnc, rule.permission])).toEqual([
      ['ConfigSetting', 'master'],
      ['index_Settings', 'master'],
      ['settingNotFound', 'master']
    ])
    expect(instance.rule[0]?.reg).toBe(SETTING_COMMAND_REGEX)
    expect(instance.rule.find(rule => rule.fnc === 'settingNotFound')?.reg).toBe(SETTING_FALLBACK_REGEX)
    const message = '#kkk设置转发节点署名 触发命令者'
    const authorRules = instance.rule.filter(rule => new RegExp(rule.reg).test(message))
    expect(authorRules.map(rule => [rule.fnc, rule.permission])).toEqual([['ConfigSetting', 'master']])
    for (const isMaster of [false, true]) {
      const { event, reply } = createEvent(message)
      Object.assign(event, { isMaster })
      if (authorRules.some(rule => rule.permission !== 'master' || isMaster)) await app.ConfigSetting(event)
      if (isMaster) {
        expect(doubles.modify.mock.calls).toEqual([['app', 'forwardAuthorMode', 'trigger']])
        expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
      } else {
        expect(doubles.modify).not.toHaveBeenCalled()
        expect(doubles.modifyPro).not.toHaveBeenCalled()
        expect(doubles.render).not.toHaveBeenCalled()
      }
    }
  })
})

describe('ConfigSetting', () => {
  it.each([
    ['缓存孤儿时限', 1, 720, '小时'],
    ['缓存历史时限', 1, 2160, '小时'],
    ['媒体保留时长', 1, 1440, '分钟'],
    ['缓存文件上限', 10, 100000, '个'],
    ['缓存容量上限', 16, 10240, 'MB'],
    ['缓存清扫间隔', 1, 1440, '分钟'],
    ['调试保留时长', 1, 168, '小时'],
    ['调试文件上限', 1, 1000, '个'],
    ['调试容量上限', 1, 1024, 'MB']
  ] as const)('T06 %s 的非法输入不写配置、不出图', async (name, min, max, unit) => {
    for (const text of ['', 'abc', `${min}.5${unit}`, `${min - 1}${unit}`, `${max + 1}${unit}`, `${min}秒`]) {
      const { event, reply } = createEvent(`#kkk设置${name} ${text}`)
      await expect(app.ConfigSetting(event)).resolves.toBe(true)
      expect(reply).toHaveBeenCalledTimes(1)
      expect(doubles.modify).not.toHaveBeenCalled()
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      expect(doubles.render).not.toHaveBeenCalled()
    }
  })

  it('T06 缓存合法值写入失败只发一次失败回执', async () => {
    doubles.modify.mockReturnValue(false)
    const { event, reply } = createEvent('#kkk设置媒体保留时长 25分钟')
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.modify.mock.calls).toEqual([['app', 'cache.mediaMinutes', 25]])
    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(doubles.render).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith('「媒体保留时长」没能写入 config/config/app.yaml，这个文件可能有语法错误，修好后再试')
  })

  it.each([
    ['#kkk设置渲染精度9999', '「渲染精度」超出范围，可填 50-200 %'],
    ['#kkk设置渲染精度abc', '「渲染精度」要填整数，范围 50-200 %'],
    ['#kkk设置渲染主题开启', '「渲染主题」可选：根据时间自动切换 / 浅色 / 深色 / 智能场景（根据封面）'],
    ['#kkk设置抖音推送打开', '「抖音推送」只能设为 开启 / 关闭']
  ])('非法值 %s 只回提示、不写配置、不出图', async (message, hint) => {
    const { event, reply } = createEvent(message)
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.modify).not.toHaveBeenCalled()
    expect(doubles.render).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith(hint)
  })

  it('推送提示里那句命令写到 push.switch 并回总览图', async () => {
    const { event, reply } = createEvent('#kkk设置抖音推送开启')
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.modify.mock.calls).toEqual([['douyin', 'push.switch', true]])
    expect(doubles.render).toHaveBeenCalledOnce()
    expect(doubles.render.mock.calls[0]?.[0]).toBe('other/settings')
    expect(lastPayload()?.changed).toEqual({ name: '抖音推送', display: '开启', needsRestart: false })
    expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
  })

  it('B站那句同理', async () => {
    const { event } = createEvent('#kkk设置B站推送开启')
    await app.ConfigSetting(event)
    expect(doubles.modify.mock.calls).toEqual([['bilibili', 'push.switch', true]])
  })

  it('有同义旧键的项新旧两个键都写', async () => {
    const { event } = createEvent('#kkk设置抖音评论数量 8条')
    await app.ConfigSetting(event)
    expect(doubles.modify.mock.calls).toEqual([['douyin', 'numcomment', 8], ['douyin', 'numcomments', 8]])
  })

  it('单选写的是落盘值不是标签', async () => {
    const { event } = createEvent('#kkk设置渲染主题深色')
    await app.ConfigSetting(event)
    expect(doubles.modify.mock.calls).toEqual([['app', 'Theme', 2]])
  })

  it('写失败不出图、不再写同义键，回一句失败', async () => {
    doubles.modify.mockReturnValue(false)
    const { event, reply } = createEvent('#kkk设置抖音解析开关关闭')
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.modify.mock.calls).toEqual([['douyin', 'switch', false]])
    expect(doubles.render).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith('「抖音解析开关」没能写入 config/config/douyin.yaml，这个文件可能有语法错误，修好后再试')
  })

  it('小数主键写失败不补写、不出成功图', async () => {
    doubles.modify.mockReturnValueOnce(false)
    const { event, reply } = createEvent('#kkk设置封面边缘压色 0.333')
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.modify.mock.calls).toEqual([['app', 'ambientCover.overlayEdgeOpacity', 0.333]])
    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(doubles.render).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith('「封面边缘压色」没能写入 config/config/app.yaml，这个文件可能有语法错误，修好后再试')
  })

  it('主键写进去、同义旧键没写进去时如实回「部分写入」，不出图', async () => {
    doubles.modify.mockImplementation((_name, key) => key !== 'numcomments')
    const { event, reply } = createEvent('#kkk设置抖音评论数量 8条')
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.modify.mock.calls).toEqual([['douyin', 'numcomment', 8], ['douyin', 'numcomments', 8]])
    expect(doubles.render).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith('「抖音评论数量」已设为8条，但旧键 numcomments 没能写入 config/config/douyin.yaml，再发一次这条命令补上')
  })

  it.each(['__proto__', 'constructor', 'toString', 'valueOf'])('原型链上的键 %s 只回提示、不写配置', async word => {
    const { event, reply } = createEvent(`#kkk设置抖音推送${word}`)
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.modify).not.toHaveBeenCalled()
    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(doubles.render).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith('「抖音推送」只能设为 开启 / 关闭')
  })

  it.each([
    ['#kkk设置视频拦截阈值2GB', '「视频拦截阈值」单位是 MB，只填数字'],
    ['#kkk设置渲染等待时间3分钟', '「渲染等待时间」要填整数，范围 0-300 秒']
  ])('单位不对 %s 只回提示、不写配置', async (message, hint) => {
    const { event, reply } = createEvent(message)
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.modify).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith(hint)
  })

  it.each([
    ['#kkk设置视频发送方式Base64', 'base64'],
    ['#kkk设置视频发送方式文件', 'file']
  ])('%s 走 ModifyPro 让 sendbase64 跟着同步', async (message, value) => {
    const { event, reply } = createEvent(message)
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.modifyPro.mock.calls).toEqual([['app', { videoSendMode: value }]])
    expect(doubles.modify).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
  })

  it('视频发送方式写失败时回同一句失败', async () => {
    doubles.modifyPro.mockReturnValue(false)
    const { event, reply } = createEvent('#kkk设置视频发送方式URL')
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.render).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith('「视频发送方式」没能写入 config/config/upload.yaml，这个文件可能有语法错误，修好后再试')
  })

  it.each([
    ['#kkk设置放出API服务开启', '已将「放出API服务」设为开启，这一项要重启 Bot 才生效（总览图没能生成）'],
    ['#kkk设置渲染精度 120%', '已将「渲染精度」设为120%（总览图没能生成）'],
    ['#kkk设置转发节点署名 Q群管家（默认）', '已将「转发节点署名」设为Q群管家（默认）（总览图没能生成）']
  ])('截图失败（Render 返回 false）时 %s 退回纯文本回执', async (message, text) => {
    doubles.render.mockResolvedValueOnce(false)
    const { event, reply } = createEvent(message)
    await expect(app.ConfigSetting(event)).resolves.toBe(true)
    expect(doubles.render).toHaveBeenCalledOnce()
    expect(reply).toHaveBeenCalledExactlyOnceWith(text)
  })

  it('整条命令不归它时交还宿主', async () => {
    const { event, reply } = createEvent('#kkk设置推送机器人 123')
    await expect(app.ConfigSetting(event)).resolves.toBe(false)
    expect(reply).not.toHaveBeenCalled()
  })
})

describe('index_Settings', () => {
  it('只发 #kkk设置 时出总览图，不带高亮', async () => {
    const { event, reply } = createEvent('#kkk设置')
    await expect(app.index_Settings(event)).resolves.toBe(true)
    expect(doubles.modify).not.toHaveBeenCalled()
    expect(doubles.render.mock.calls[0]?.[0]).toBe('other/settings')
    expect(lastPayload()?.changed).toBeUndefined()
    expect(lastPayload()?.groups.flatMap(group => group.items).some(item => item.changed)).toBe(false)
    expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
  })

  it('截图失败（Render 返回 false）时退回纯文本', async () => {
    doubles.render.mockResolvedValueOnce(false)
    const { event, reply } = createEvent('#kkk设置')
    await expect(app.index_Settings(event)).resolves.toBe(true)
    expect(reply).toHaveBeenCalledExactlyOnceWith('设置总览图没能生成。改单项发 #kkk设置<项><值>，完整配置在锅巴面板里看')
  })
})

/**
 * 给一项挑一个与当前值不同的合法值，返回命令里写的值文本与期望落盘的值。
 *
 * @param item 可设置项
 * @param current 默认配置里的当前值
 * @returns 值文本与落盘值
 */
const nextValue = (item: (typeof SETTING_ITEMS)[number], current: unknown): { text: string, value: unknown } => {
  if (item.kind === 'switch') return current === true ? { text: '关闭', value: false } : { text: '开启', value: true }
  if (item.kind === 'number') {
    const value = current === item.min ? item.max : item.min
    return { text: String(value), value }
  }
  const option = item.options?.find(candidate => candidate.value !== current)
  return { text: option?.label ?? '', value: option?.value }
}

const withTempSettings = async (run: (cfg: Cfg, userDir: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), 'kkkkkk-settings-'))
  const cfg = new Cfg(root)
  try {
    const defaults = join(process.cwd(), 'config', 'default_config')
    const userDir = join(root, 'config', 'config')
    await cp(defaults, join(root, 'config', 'default_config'), { recursive: true })
    await cp(defaults, userDir, { recursive: true })
    doubles.modify.mockImplementation((name, key, value) => cfg.modify(name, key, value))
    doubles.modifyPro.mockImplementation((name, value) => cfg.ModifyPro(name, value))
    doubles.read.mockImplementation(file => Reflect.get(cfg, file))
    await run(cfg, userDir)
  } finally {
    await cfg.closeWatchers()
    await rm(root, { recursive: true, force: true })
  }
}

describe('写入后读回', () => {
  it('W4 继承旧 true 后明确选同一项，旧键改为 false 再重开仍是触发命令者', async () => {
    await withTempSettings(async (cfg, userDir) => {
      const path = join(userDir, 'app.yaml')
      const source = 'fakeForward: true\n'
      await writeFile(path, source, 'utf8')
      const overview = async () => {
        const { event, reply } = createEvent('#kkk设置')
        await expect(app.index_Settings(event)).resolves.toBe(true)
        expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
        expect(lastPayload()?.changed).toBeUndefined()
        const row = lastPayload()?.groups.flatMap(group => group.items).find(item => item.name === '转发节点署名')
        expect(row?.options?.filter(option => option.active).map(option => option.label)).toEqual(['触发命令者'])
      }
      await overview()
      expect(await readFile(path, 'utf8')).toBe(source)
      const { event, reply } = createEvent('#kkk设置转发节点署名 触发命令者')
      await expect(app.ConfigSetting(event)).resolves.toBe(true)
      expect(doubles.modify.mock.calls).toEqual([['app', 'forwardAuthorMode', 'trigger']])
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      expect(YAML.parse(await readFile(path, 'utf8'))).toEqual({ fakeForward: true, forwardAuthorMode: 'trigger' })
      expect(lastPayload()?.changed).toEqual({ name: '转发节点署名', display: '触发命令者', needsRestart: false })
      expect(lastPayload()?.groups.flatMap(group => group.items).filter(row => row.changed).map(row => row.name)).toEqual(['转发节点署名'])
      expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])

      expect(cfg.modify('app', 'fakeForward', false)).toBe(true)
      const reopened = new Cfg(cfg.pluginRoot)
      try {
        reopened.initCfg()
        expect(reopened.app).toMatchObject({ fakeForward: false, forwardAuthorMode: 'trigger' })
        doubles.read.mockImplementation(file => Reflect.get(reopened, file))
        await overview()
      } finally {
        await reopened.closeWatchers()
      }
    })
  })

  it.each([
    ['账号', '42x', '测试署名乙'],
    ['昵称', '42', '  ']
  ])('W4 自定义%s无效时指出字段和填写位置，不写入、不渲染', async (field, account, nickname) => {
    await withTempSettings(async (_cfg, userDir) => {
      const path = join(userDir, 'app.yaml')
      const source = YAML.stringify({ forwardAuthorMode: 'manager', forwardAuthorAccount: account, forwardAuthorNickname: nickname })
      await writeFile(path, source, 'utf8')
      const { event, reply } = createEvent('#kkk设置转发节点署名 自定义')
      await expect(app.ConfigSetting(event)).resolves.toBe(true)
      expect(reply).toHaveBeenCalledTimes(1)
      const hint = String(reply.mock.calls[0]?.[0])
      expect(hint).toMatch(new RegExp(`${field}(?:必须|不能|无效|不合法)`))
      expect(hint).toMatch(/锅巴\s*→\s*基础配置\s*→\s*转发节点署名/)
      expect(hint).toContain('forwardAuthorAccount')
      expect(hint).toContain('forwardAuthorNickname')
      expect(doubles.modify).not.toHaveBeenCalled()
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      expect(doubles.render).not.toHaveBeenCalled()
      expect(await readFile(path, 'utf8')).toBe(source)
    })
  })

  it('W4 已有有效资料时只写自定义模式，成功图只标出署名一行', async () => {
    await withTempSettings(async (cfg, userDir) => {
      const path = join(userDir, 'app.yaml')
      const stored = { fakeForward: true, forwardAuthorMode: 'manager', forwardAuthorAccount: '0042', forwardAuthorNickname: '测试署名乙' }
      await writeFile(path, YAML.stringify(stored), 'utf8')
      const { event, reply } = createEvent('#kkk设置转发节点署名 custom')
      await expect(app.ConfigSetting(event)).resolves.toBe(true)
      expect(doubles.modify.mock.calls).toEqual([['app', 'forwardAuthorMode', 'custom']])
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      expect(YAML.parse(await readFile(path, 'utf8'))).toEqual({ ...stored, forwardAuthorMode: 'custom' })
      expect(cfg.app.forwardAuthorMode).toBe('custom')
      expect(doubles.render).toHaveBeenCalledExactlyOnceWith('other/settings', expect.anything())
      const payload = lastPayload()
      expect(payload?.changed).toEqual({ name: '转发节点署名', display: '自定义', needsRestart: false })
      const changed = payload?.groups.flatMap(group => group.items).filter(row => row.changed)
      expect(changed?.map(row => row.name)).toEqual(['转发节点署名'])
      expect(changed?.[0]?.options?.filter(option => option.active).map(option => option.label)).toEqual(['自定义'])
      expect(changed?.[0]?.description).not.toContain('本次发送用 Q群管家')
      expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
    })
  })

  it('三个封面叶子和六项权限各写一次，磁盘、getter 与实际回执一致', async () => {
    await withTempSettings(async (cfg, userDir) => {
      const appPath = join(userDir, 'app.yaml')
      await writeFile(appPath, 'ambientCover:\n  coverOpacity: 0.41\n  overlayEdgeOpacity: 0.52\n  overlayMiddleOpacity: 0.63\n  custom: 保留 # 本机封面选项\n', 'utf8')
      for (const file of ['douyin', 'bilibili']) {
        await writeFile(join(userDir, `${file}.yaml`), `loginPerm: master\npush:\n  permission: master\n  switch: false\n  custom: ${file} # 本机推送选项\n`, 'utf8')
      }
      for (const [message, file, key, name, value, display] of [
        ['#kkk设置封面氛围强度 ０．３７', 'app', 'ambientCover.coverOpacity', '封面氛围强度', 0.37, '0.37'],
        ['#kkk设置封面边缘压色 0.333', 'app', 'ambientCover.overlayEdgeOpacity', '封面边缘压色', 0.333, '0.333'],
        ['#kkk设置封面中部压色 0.0000001', 'app', 'ambientCover.overlayMiddleOpacity', '封面中部压色', 0.0000001, /^(?:0\.0000001|1e-7)$/],
        ['#kkk设置抖音扫码登录权限 管理员', 'douyin', 'loginPerm', '抖音扫码登录权限', 'admin', '管理员'],
        ['#kkk设置B站扫码登录权限 group.admin', 'bilibili', 'loginPerm', 'B站扫码登录权限', 'group.admin', '群管理员'],
        ['#kkk设置快手扫码登录权限 群主', 'kuaishou', 'loginPerm', '快手扫码登录权限', 'group.owner', '群主'],
        ['#kkk设置小红书扫码登录权限 所有人', 'xiaohongshu', 'loginPerm', '小红书扫码登录权限', 'all', '所有人'],
        ['#kkk设置抖音推送设置权限 群管理员', 'douyin', 'push.permission', '抖音推送设置权限', 'group.admin', '群管理员'],
        ['#kkk设置B站推送设置权限 group.owner', 'bilibili', 'push.permission', 'B站推送设置权限', 'group.owner', '群主'],
        ['#kkk设置封面中部压色 0.000001', 'app', 'ambientCover.overlayMiddleOpacity', '封面中部压色', 0.000001, '0.000001'],
        ['#kkk设置封面中部压色 0.00000012', 'app', 'ambientCover.overlayMiddleOpacity', '封面中部压色', 0.00000012, /^(?:0\.00000012|1\.2e-7)$/]
      ] as const) {
        const otherPath = key === 'push.permission' ? join(userDir, file === 'douyin' ? 'bilibili.yaml' : 'douyin.yaml') : undefined
        const otherBefore = otherPath ? await readFile(otherPath, 'utf8') : undefined
        doubles.modify.mockClear()
        doubles.render.mockClear()
        const { event, reply } = createEvent(message)
        await expect(app.ConfigSetting(event), message).resolves.toBe(true)
        expect(doubles.modify.mock.calls, message).toEqual([[file, key, value]])
        expect(doubles.modifyPro).not.toHaveBeenCalled()
        expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
        const written = await readFile(join(userDir, `${file}.yaml`), 'utf8')
        const disk: unknown = YAML.parse(written)
        expect(readPath(disk, key.split('.')), message).toBe(value)
        expect(readPath(cfg[file], key.split('.')), message).toBe(value)
        if (key.includes('.')) expect(readPath(disk, [key])).toBeUndefined()
        if (key === 'ambientCover.coverOpacity') {
          expect(disk).toEqual({ ambientCover: { coverOpacity: 0.37, overlayEdgeOpacity: 0.52, overlayMiddleOpacity: 0.63, custom: '保留' } })
          expect(written).toContain('custom: 保留 # 本机封面选项')
        }
        if (otherPath) {
          expect(readPath(disk, ['push'])).toEqual({ permission: value, switch: false, custom: file })
          expect(written).toContain(`custom: ${file} # 本机推送选项`)
          expect(await readFile(otherPath, 'utf8')).toBe(otherBefore)
        }

        const payload = lastPayload()
        expect(doubles.render).toHaveBeenCalledExactlyOnceWith('other/settings', expect.anything())
        const changedRows = payload?.groups.flatMap(group => group.items).filter(row => row.changed)
        expect(changedRows?.map(row => row.name)).toEqual([name])
        const row = changedRows?.[0]
        const expectedDisplay = typeof display === 'string' ? display : expect.stringMatching(display)
        expect(payload?.changed).toEqual({ name, display: expectedDisplay, needsRestart: false })
        if (typeof value === 'number') {
          expect(row?.value).toEqual(expectedDisplay)
          expect(payload?.changed?.display).toBe(row?.value)
          const expectedCommand = key === 'ambientCover.coverOpacity' ? '#kkk设置封面氛围强度 0.37' : message
          expect(row?.command).toBe(expectedCommand)
          expect(parseSettingCommand(row?.command ?? '')).toMatchObject({ status: 'ok', item: { file, key }, value })
        } else {
          expect(row?.options?.filter(option => option.active).map(option => option.label)).toEqual([display])
          expect(row?.unknownValue).toBeUndefined()
        }
      }
    })
  })

  it('非法小数、错单位或整数项带小数点只回一次提示，临时 YAML 原文不变', async () => {
    await withTempSettings(async (_cfg, userDir) => {
      const path = join(userDir, 'app.yaml')
      const before = await readFile(path, 'utf8')
      for (const input of ['-0.01', '1.01', '1.0000000000000001', '', '不是数字', 'NaN', 'Infinity', '1e-7', '37%', '0.37%', '0.37％']) {
        const { event, reply } = createEvent(`#kkk设置封面氛围强度 ${input}`)
        await expect(app.ConfigSetting(event)).resolves.toBe(true)
        expect(reply).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('封面氛围强度'))
        const hint = String(reply.mock.calls[0]?.[0])
        if (input === '1.0000000000000001') expect(hint).toContain('超出范围')
        if (input.normalize('NFKC').endsWith('%')) {
          expect(hint).toMatch(/0\s*[-–—~～至到]\s*1/)
          expect(hint).toContain('数字')
          expect(hint).toMatch(/不带单位|不加单位|不要带单位|无需单位/)
          expect(hint).not.toContain('整数')
        }
      }
      for (const input of ['100.0', '1.5']) {
        const { event, reply } = createEvent(`#kkk设置渲染精度 ${input}`)
        await expect(app.ConfigSetting(event)).resolves.toBe(true)
        expect(reply).toHaveBeenCalledExactlyOnceWith('「渲染精度」要填整数，范围 50-200 %')
      }
      expect(doubles.modify).not.toHaveBeenCalled()
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      expect(doubles.render).not.toHaveBeenCalled()
      expect(await readFile(path, 'utf8')).toBe(before)
    })
  })

  it('总览显示六项旧 owner 为群主，拒绝把 owner 当作新输入，两步都不写盘', async () => {
    await withTempSettings(async (cfg, userDir) => {
      const source = 'loginPerm: owner # 旧登录权限\npush:\n  permission: owner # 旧推送权限\n'
      const platforms = ['douyin', 'bilibili', 'kuaishou', 'xiaohongshu'] as const
      for (const file of platforms) await writeFile(join(userDir, `${file}.yaml`), source, 'utf8')
      const overview = createEvent('#kkk设置')
      await expect(app.index_Settings(overview.event)).resolves.toBe(true)
      expect(overview.reply).toHaveBeenCalledExactlyOnceWith(['图片'])
      const payload = lastPayload()
      expect(payload?.changed).toBeUndefined()
      expect(doubles.render).toHaveBeenCalledOnce()
      for (const file of platforms) expect(await readFile(join(userDir, `${file}.yaml`), 'utf8')).toBe(source)
      for (const [file, name, key] of [
        ['douyin', '抖音扫码登录权限', 'loginPerm'], ['bilibili', 'B站扫码登录权限', 'loginPerm'],
        ['kuaishou', '快手扫码登录权限', 'loginPerm'], ['xiaohongshu', '小红书扫码登录权限', 'loginPerm'],
        ['douyin', '抖音推送设置权限', 'push.permission'], ['bilibili', 'B站推送设置权限', 'push.permission']
      ] as const) {
        const row = payload?.groups.flatMap(group => group.items).find(candidate => candidate.name === name)
        expect(row?.options?.filter(option => option.active).map(option => option.label)).toEqual(['群主'])
        expect(row?.unknownValue).toBeUndefined()
        const { event, reply } = createEvent(`#kkk设置${name} owner`)
        await expect(app.ConfigSetting(event)).resolves.toBe(true)
        expect(reply).toHaveBeenCalledExactlyOnceWith(`「${name}」可选：所有人 / 管理员 / 主人 / 群主 / 群管理员`)
        expect(readPath(cfg[file], key.split('.'))).toBe('owner')
        expect(await readFile(join(userDir, `${file}.yaml`), 'utf8')).toBe(source)
      }
      expect(doubles.render).toHaveBeenCalledOnce()
      expect(doubles.modify).not.toHaveBeenCalled()
      expect(doubles.modifyPro).not.toHaveBeenCalled()
    })
  })

  it('合法小数已写入但截图失败，保留落盘值，只回一次纯文本', async () => {
    await withTempSettings(async (cfg, userDir) => {
      doubles.render.mockResolvedValueOnce(false)
      const { event, reply } = createEvent('#kkk设置封面氛围强度 0.37')
      await expect(app.ConfigSetting(event)).resolves.toBe(true)
      expect(doubles.modify.mock.calls).toEqual([['app', 'ambientCover.coverOpacity', 0.37]])
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      expect(doubles.render).toHaveBeenCalledOnce()
      expect(reply).toHaveBeenCalledExactlyOnceWith('已将「封面氛围强度」设为0.37（总览图没能生成）')
      const disk: unknown = YAML.parse(await readFile(join(userDir, 'app.yaml'), 'utf8'))
      expect(readPath(disk, ['ambientCover', 'coverOpacity'])).toBe(0.37)
      expect(readPath(cfg.app, ['ambientCover', 'coverOpacity'])).toBe(0.37)
    })
  })

  it('T06 每一项经 ConfigSetting 写进 yaml 后，磁盘、Config 与总览图读回的都是刚写的值', async () => {
    await withTempSettings(async (cfg, userDir) => {
      for (const item of SETTING_ITEMS) {
        doubles.modify.mockClear()
        doubles.modifyPro.mockClear()
        const { text, value } = nextValue(item, readPath(cfg.getDefOrConfig(item.file), item.key.split('.')))
        const { event, reply } = createEvent(`#kkk设置${item.name} ${text}`)
        await expect(app.ConfigSetting(event), item.name).resolves.toBe(true)
        // 回的是总览图，说明主键与同义旧键都写进去了，没走「没能写入」或「部分写入」
        expect(reply, item.name).toHaveBeenCalledExactlyOnceWith(['图片'])
        if (item.file !== 'upload' || item.key !== 'videoSendMode') {
          expect(doubles.modify.mock.calls, item.name).toEqual([item.key, ...item.mirrorKeys].map(key => [item.file, key, value]))
          expect(doubles.modifyPro, item.name).not.toHaveBeenCalled()
        }

        const disk: unknown = YAML.parse(await readFile(join(userDir, `${item.file}.yaml`), 'utf8'))
        for (const key of [item.key, ...item.mirrorKeys]) {
          expect(readPath(disk, key.split('.')), `${item.name} 磁盘 ${key}`).toEqual(value)
          expect(readPath(Reflect.get(cfg, item.file), key.split('.')), `${item.name} Config ${key}`).toEqual(value)
        }

        const row = lastPayload()?.groups.flatMap(group => group.items).find(candidate => candidate.name === item.name)
        expect(row?.changed, item.name).toBe(true)
        expect(lastPayload()?.groups.flatMap(group => group.items).filter(candidate => candidate.changed).map(candidate => candidate.name)).toEqual([item.name])
        if (item.kind === 'switch') expect(row?.on, item.name).toBe(value)
        if (item.kind === 'number') expect(row?.value, item.name).toBe(`${String(value)}${item.unit ?? ''}`)
        if (item.kind === 'choice') {
          expect(row?.options?.filter(option => option.active).map(option => option.label), item.name).toEqual([text])
          expect(row?.unknownValue, item.name).toBeUndefined()
        }
        const nextChoice = item.key === 'forwardAuthorMode' ? 'manager' : item.options?.find(option => option.value !== value)?.value
        const sampleValue = item.kind === 'switch' ? !value : item.kind === 'number' ? value : nextChoice
        expect(parseSettingCommand(row?.command ?? ''), item.name).toMatchObject({
          status: 'ok', item: { file: item.file, key: item.key }, value: sampleValue
        })
      }
    })
  })

  it('T06 单项写入嵌套叶子，保留兄弟字段、开关、自定义项和注释', async () => {
    await withTempSettings(async (cfg, userDir) => {
      const userPath = join(userDir, 'app.yaml')
      await writeFile(userPath, '# 本机配置\nremoveCache: false\nvideoTool: false\nvideotool: true\nownSetting: 保留\ncache:\n  # 同层自定义值\n  mediaMinutes: 10\n  maxFiles: 77\n  ownField: 保留\n', 'utf8')
      const { event, reply } = createEvent('#kkk设置媒体保留时长 25分钟')
      await expect(app.ConfigSetting(event)).resolves.toBe(true)
      expect(doubles.modify.mock.calls).toEqual([['app', 'cache.mediaMinutes', 25]])
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      const written = await readFile(userPath, 'utf8')
      const disk: unknown = YAML.parse(written)
      expect(disk).toEqual({
        removeCache: false,
        videoTool: false,
        videotool: true,
        ownSetting: '保留',
        cache: { mediaMinutes: 25, maxFiles: 77, ownField: '保留' }
      })
      expect(written).toContain('# 本机配置')
      expect(written).toContain('# 同层自定义值')
      expect(readPath(disk, ['cache.mediaMinutes'])).toBeUndefined()
      expect(cfg.app.cache).toEqual({ mediaMinutes: 25, maxFiles: 77, ownField: '保留' })
      expect(lastPayload()?.changed).toEqual({ name: '媒体保留时长', display: '25分钟', needsRestart: false })
      expect(lastPayload()?.groups.flatMap(group => group.items).filter(row => row.changed).map(row => row.name)).toEqual(['媒体保留时长'])
      expect(doubles.render).toHaveBeenCalledOnce()
      expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
    })
  })

  it('常规23项 整数的两端都能落盘，越界、小数或错单位保留当前值', async () => {
    await withTempSettings(async (cfg, userDir) => {
      for (const [file, key, name, min, max, unit] of [
        ['app', 'multiPageHeight', '分页高度', 1000, 50000, 'px'],
        ['douyin', 'subCommentLimit', '抖音楼中楼条数', 0, 100, '条'],
        ['upload', 'downloadMaxSpeed', '下载速度限制', 1, 1024, 'MB/s'],
        ['upload', 'downloadMinSpeed', '最低下载速度', 1, 1024, 'MB/s'],
        ['douyin', 'danmakuOpacity', '抖音弹幕不透明度', 0, 100, '%'],
        ['bilibili', 'danmakuOpacity', 'B站弹幕不透明度', 0, 100, '%']
      ] as const) {
        const path = join(userDir, `${file}.yaml`)
        for (const value of [max, min]) {
          doubles.modify.mockClear()
          const { event, reply } = createEvent(`#kkk设置${name} ${value}${unit}`)
          await expect(app.ConfigSetting(event)).resolves.toBe(true)
          expect(doubles.modify.mock.calls).toEqual([[file, key, value]])
          const disk: unknown = YAML.parse(await readFile(path, 'utf8'))
          expect(readPath(disk, [key])).toBe(value)
          expect(readPath(cfg.getDefOrConfig(file), [key])).toBe(value)
          if (key === 'downloadMinSpeed') {
            expect(cfg.upload.downloadMaxSpeed).toBe(1)
            expect(readPath(disk, ['downloadMaxSpeed'])).toBe(1)
          }
          expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
        }
        const before = await readFile(path, 'utf8')
        doubles.modify.mockClear()
        doubles.render.mockClear()
        for (const input of [`${min - 1}${unit}`, `${max + 1}${unit}`, `${min}.5${unit}`, `${max}秒`]) {
          const { event, reply } = createEvent(`#kkk设置${name} ${input}`)
          await expect(app.ConfigSetting(event)).resolves.toBe(true)
          expect(reply).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`「${name}」`))
        }
        expect(doubles.modify).not.toHaveBeenCalled()
        expect(doubles.modifyPro).not.toHaveBeenCalled()
        expect(doubles.render).not.toHaveBeenCalled()
        expect(await readFile(path, 'utf8')).toBe(before)
        expect(readPath(cfg.getDefOrConfig(file), [key])).toBe(min)
      }
    })
  })

  it('常规23项 N09 只改 push.shareType，兄弟值、自定义项与注释留在原处', async () => {
    await withTempSettings(async (cfg, userDir) => {
      const path = join(userDir, 'douyin.yaml')
      await writeFile(path, 'push:\n  switch: false\n  log: true\n  # 本机推送选项\n  custom: 保留\n  shareType: web\n', 'utf8')
      const { event, reply } = createEvent('#kkk设置抖音推送二维码类型 download')
      await expect(app.ConfigSetting(event)).resolves.toBe(true)
      expect(doubles.modify.mock.calls).toEqual([['douyin', 'push.shareType', 'download']])
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      const written = await readFile(path, 'utf8')
      const push = { switch: false, log: true, custom: '保留', shareType: 'download' }
      expect(YAML.parse(written)).toEqual({ push })
      expect(cfg.douyin.push).toMatchObject(push)
      expect(written).toMatch(/# 本机推送选项\r?\n\s+custom: 保留/)
      expect(lastPayload()?.changed).toEqual({ name: '抖音推送二维码类型', display: '视频下载直链', needsRestart: false })
      const changed = lastPayload()?.groups.flatMap(group => group.items).filter(row => row.changed)
      expect(changed?.map(row => row.name)).toEqual(['抖音推送二维码类型'])
      expect(changed?.[0]?.options?.filter(option => option.active).map(option => option.label)).toEqual(['视频下载直链'])
      expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
    })
  })

  it('常规23项 B站弹幕面积存数值0.25，回执显示25%、示例为50%，错候选不改值', async () => {
    await withTempSettings(async (cfg, userDir) => {
      const path = join(userDir, 'bilibili.yaml')
      const { event, reply } = createEvent('#kkk设置B站弹幕显示区域 25%')
      await expect(app.ConfigSetting(event)).resolves.toBe(true)
      expect(doubles.modify.mock.calls).toEqual([['bilibili', 'danmakuArea', 0.25]])
      expect(reply).toHaveBeenCalledExactlyOnceWith(['图片'])
      const before = await readFile(path, 'utf8')
      expect(readPath(YAML.parse(before), ['danmakuArea'])).toBe(0.25)
      expect(cfg.bilibili.danmakuArea).toBe(0.25)
      expect(lastPayload()?.changed).toEqual({ name: 'B站弹幕显示区域', display: '25%', needsRestart: false })
      const changed = lastPayload()?.groups.flatMap(group => group.items).filter(row => row.changed)
      expect(changed?.map(row => row.name)).toEqual(['B站弹幕显示区域'])
      expect(changed?.[0]?.options?.filter(option => option.active).map(option => option.label)).toEqual(['25%'])
      expect(changed?.[0]?.command).toBe('#kkk设置B站弹幕显示区域 50%')
      doubles.modify.mockClear()
      doubles.render.mockClear()
      const invalid = createEvent('#kkk设置B站弹幕显示区域 30%')
      await expect(app.ConfigSetting(invalid.event)).resolves.toBe(true)
      expect(invalid.reply).toHaveBeenCalledExactlyOnceWith('「B站弹幕显示区域」可选：25% / 50% / 75% / 100%')
      expect(doubles.modify).not.toHaveBeenCalled()
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      expect(doubles.render).not.toHaveBeenCalled()
      expect(await readFile(path, 'utf8')).toBe(before)
      expect(cfg.bilibili.danmakuArea).toBe(0.25)
    })
  })
})
