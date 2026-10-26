/**
 * `kkkAdmin` 里 `#kkk设置` 两个 handler 的落盘与回复。
 *
 * `Config` 与 `Render` 全部替身：真 Config 求值时就去读宿主 lib/config，`modify` 会改写
 * 用户的 yaml。这里只看「调没调 modify、带什么参数、回了什么」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CommandEvent } from '../../src/types/message'

const doubles = vi.hoisted(() => ({
  modify: vi.fn<(name: string, key: string, value: unknown) => boolean>(() => true),
  modifyPro: vi.fn<(name: string, value: Record<string, unknown>) => boolean>(() => true),
  // 截图失败时真 Render 返回 false（render/Render.ts 的 captureImages）
  render: vi.fn(async (_route: string, _data: unknown): Promise<string[] | false> => ['图片'])
}))

vi.mock('../../src/module/utils/index', () => ({
  Config: {
    modify: doubles.modify,
    ModifyPro: doubles.modifyPro,
    app: { removeCache: false, renderScale: 100 },
    douyin: { switch: true, push: { switch: false } },
    bilibili: {},
    kuaishou: {},
    xiaohongshu: {},
    upload: {},
    request: {}
  },
  Render: doubles.render,
  Version: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' },
  Common: { tempDri: { images: '', video: '' } }
}))
vi.mock('../../src/module/platform/bilibili/login', () => ({ bilibiliLogin: vi.fn() }))
vi.mock('../../src/module/platform/douyin/login', () => ({ dylogin: vi.fn() }))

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
const lastPayload = () => doubles.render.mock.calls.at(-1)?.[1] as {
  changed?: { name: string, display: string, needsRestart: boolean }
  groups: Array<{ items: Array<{ name: string, changed?: boolean }> }>
} | undefined

beforeEach(() => {
  doubles.modify.mockReset().mockReturnValue(true)
  doubles.modifyPro.mockReset().mockReturnValue(true)
  doubles.render.mockClear()
})

describe('rule[]', () => {
  it('一条 ConfigSetting 取代旧的开关 / 数值两条，app 名与权限不变', () => {
    const instance = app as unknown as { name: string, rule: Array<{ reg: unknown, fnc: string, permission: string }> }
    expect(instance.name).toBe('kkkkkk-10086-设置')
    expect(instance.rule.filter(rule => String(rule.reg).startsWith('/^#kkk设置')).map(rule => [rule.fnc, rule.permission])).toEqual([
      ['ConfigSetting', 'master'],
      ['index_Settings', 'master']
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
    expect(lastPayload()?.changed).toEqual({ name: '抖音推送', display: '开启', needsRestart: true })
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
    ['#kkk设置视频拦截阈值2GB', '「视频拦截阈值」要填整数，范围 5-114514 MB'],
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
    ['#kkk设置抖音推送开启', '已将「抖音推送」设为开启，这一项要重启 Bot 才生效（总览图没能生成）'],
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
