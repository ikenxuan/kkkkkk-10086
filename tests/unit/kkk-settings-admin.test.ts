/**
 * `kkkAdmin` 里 `#kkk设置` 两个 handler 的落盘与回复。
 *
 * `Config` 与 `Render` 全部替身：真 Config 的模块单例落在真实插件根，`modify` 会改写
 * 用户的 yaml。大部分用例只看「调没调 modify、带什么参数、回了什么」；
 * 「写入后读回」那组把替身接到建在临时目录上的 `new Cfg(root)`，走真的 YamlReader 落盘。
 */
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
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

vi.mock('../../src/module/utils/index', () => ({
  // 与真 Config 同形：方法是实例上的，`Config.app` 这类按文件名现读
  Config: new Proxy({ modify: doubles.modify, ModifyPro: doubles.modifyPro }, {
    get: (target, prop) => typeof prop === 'string' && !(prop in target) ? doubles.read(prop) : Reflect.get(target, prop)
  }),
  Render: doubles.render,
  Version: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' },
  Common: { tempDri: { images: '', video: '' } }
}))
// 缓存清理那几个模块不走上面的桶，直接引会把真 Common 与它的依赖链一起求值
vi.mock('../../src/module/utils/media/cache-sweep', () => ({ sweepDirectory: vi.fn() }))
vi.mock('../../src/module/utils/media/image-helper', () => ({ resolveImageSendMode: vi.fn(() => 'url') }))
vi.mock('../../src/module/utils/react-template/registry', () => ({ sweepStaleRenderDirs: vi.fn(async () => ({ removed: 0, failed: 0 })) }))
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
const { SETTING_COMMAND_REGEX } = await import('../../src/module/settings/command')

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
  it('一条 ConfigSetting 取代旧的开关 / 数值两条，app 名与权限不变', () => {
    const instance = app as unknown as { name: string, rule: Array<{ reg: unknown, fnc: string, permission: string }> }
    expect(instance.name).toBe('kkkkkk-10086-设置')
    expect(instance.rule.filter(rule => String(rule.reg).startsWith('/^#kkk设置')).map(rule => [rule.fnc, rule.permission])).toEqual([
      ['ConfigSetting', 'master'],
      ['index_Settings', 'master'],
      ['settingNotFound', 'master']
    ])
    expect(instance.rule[0]?.reg).toBe(SETTING_COMMAND_REGEX)
  })
})

describe('ConfigSetting', () => {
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
    ['#kkk设置渲染精度 120%', '已将「渲染精度」设为120%（总览图没能生成）']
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

describe('写入后读回', () => {
  it('每一项经 ConfigSetting 写进 yaml 后，磁盘、Config 与总览图读回的都是刚写的值', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kkkkkk-settings-roundtrip-'))
    try {
      // 用户目录照默认配置铺一份，等于刚装好插件、initCfg 第一次复制过去的样子
      await cp(join(process.cwd(), 'config', 'default_config'), join(root, 'config', 'default_config'), { recursive: true })
      await cp(join(process.cwd(), 'config', 'default_config'), join(root, 'config', 'config'), { recursive: true })
      const cfg = new Cfg(root)
      doubles.modify.mockImplementation((name, key, value) => cfg.modify(name, key, value))
      doubles.modifyPro.mockImplementation((name, value) => cfg.ModifyPro(name, value))
      doubles.read.mockImplementation(file => Reflect.get(cfg, file))

      for (const item of SETTING_ITEMS) {
        const { text, value } = nextValue(item, readPath(cfg.getDefOrConfig(item.file), item.key.split('.')))
        const { event, reply } = createEvent(`#kkk设置${item.name} ${text}`)
        await expect(app.ConfigSetting(event), item.name).resolves.toBe(true)
        // 回的是总览图，说明主键与同义旧键都写进去了，没走「没能写入」或「部分写入」
        expect(reply, item.name).toHaveBeenCalledExactlyOnceWith(['图片'])

        const disk: unknown = YAML.parse(await readFile(join(root, 'config', 'config', `${item.file}.yaml`), 'utf8'))
        for (const key of [item.key, ...item.mirrorKeys]) {
          expect(readPath(disk, key.split('.')), `${item.name} 磁盘 ${key}`).toEqual(value)
          expect(readPath(Reflect.get(cfg, item.file), key.split('.')), `${item.name} Config ${key}`).toEqual(value)
        }

        const row = lastPayload()?.groups.flatMap(group => group.items).find(candidate => candidate.name === item.name)
        expect(row?.changed, item.name).toBe(true)
        if (item.kind === 'switch') expect(row?.on, item.name).toBe(value)
        if (item.kind === 'number') expect(row?.value, item.name).toBe(`${String(value)}${item.unit ?? ''}`)
        if (item.kind === 'choice') {
          expect(row?.options?.filter(option => option.active).map(option => option.label), item.name).toEqual([text])
          expect(row?.unknownValue, item.name).toBeUndefined()
        }
      }
      await cfg.closeWatchers()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
