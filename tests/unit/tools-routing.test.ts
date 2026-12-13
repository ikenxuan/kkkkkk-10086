import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { getBilibiliID, BilibiliIdData } from '../../src/module/platform/bilibili/getid'
import type { getDouyinID } from '../../src/module/platform/douyin/getid'
import type { GetKuaishouID } from '../../src/module/platform/kuaishou/getid'
import type { getXiaohongshuID } from '../../src/module/platform/xiaohongshu/getid'
import { SUPPORTED_PLATFORM_REGISTRY } from '../../src/module/platform/supported-links'
import { getRuntime as getHotReloadRuntime } from '../../src/module/hot-reload/runtime'
import { parseSucceeded, parseUnresolved, type ParseAttempt } from '../../src/module/utils/parse/parse-outcome'
import { PluginContextDouble, dispatchWithContext, resetPluginContexts } from '../helpers/plugin-context'

const doubles = vi.hoisted(() => ({
  getKuaishouID: vi.fn<typeof GetKuaishouID>(),
  getBilibiliID: vi.fn<typeof getBilibiliID>(),
  getDouyinID: vi.fn<typeof getDouyinID>(),
  getXiaohongshuID: vi.fn<typeof getXiaohongshuID>(),
  recordParse: vi.fn(),
  bilibiliResources: vi.fn(),
  bilibiliAction: vi.fn(),
  kuaishouEvents: vi.fn(),
  kuaishouGetData: vi.fn(),
  kuaishouAction: vi.fn(),
  getReplyMessage: vi.fn(),
  hasQuoteSignal: vi.fn()
}))

const configMock = vi.hoisted(() => ({
  app: { videoTool: true, videotool: true, defaulttool: false, priority: 500 },
  douyin: { switch: true, cookies: '', sendHDrecord: false },
  bilibili: { switch: true },
  kuaishou: { switch: true },
  xiaohongshu: { switch: true },
  cookies: { douyin: '' }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: { getReplyMessage: doubles.getReplyMessage, hasQuoteSignal: doubles.hasQuoteSignal }
}))
vi.mock('../../src/module/utils/media/UploadRecord', () => ({ default: vi.fn() }))
vi.mock('../../src/module/utils/ErrorHandler/index', () => ({ wrapWithErrorHandler: (fn: (event: unknown) => unknown) => fn }))
vi.mock('../../src/module/utils/host/upload', () => ({ downloadVideo: vi.fn() }))
vi.mock('../../src/module/utils/Network/index', () => ({ baseHeaders: {} }))

vi.mock('../../src/module/db/index', () => ({
  getStatisticsDB: vi.fn().mockResolvedValue({ recordParse: doubles.recordParse, recordMediaMetrics: vi.fn() })
}))
// 录制流水线整个挡掉：它的真实依赖链里有 FFmpeg / Base / bilibili 取流，
// 而那几个又要真的 Config（读宿主 lib/config），本文件只关心路由，不需要它们。
vi.mock('../../src/module/platform/live/record', () => ({ recordLiveRoom: vi.fn() }))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: new Proxy({}, { get: () => vi.fn() }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))
vi.mock('../../src/module/platform/douyin/index', () => ({
  DouYin: class {},
  getDouyinID: doubles.getDouyinID.mockResolvedValue(parseUnresolved('路由替身未提供抖音解析结果'))
}))
vi.mock('../../src/module/platform/xiaohongshu/index', () => ({
  Xiaohongshu: class {},
  getXiaohongshuID: doubles.getXiaohongshuID.mockResolvedValue(parseUnresolved('路由替身未提供小红书解析结果'))
}))
vi.mock('../../src/module/platform/kuaishou/index', () => ({
  GetKuaishouID: doubles.getKuaishouID,
  KuaishouData: class {
    async GetData (payload: unknown): Promise<unknown> {
      return await doubles.kuaishouGetData(payload)
    }
  },
  KuaiShou: class {
    constructor (event: unknown) {
      doubles.kuaishouEvents(event)
    }

    async parse (payload: unknown): Promise<ParseAttempt<unknown>> {
      return (await doubles.kuaishouAction(payload)) ?? parseSucceeded()
    }
  }
}))
vi.mock('../../src/module/platform/bilibili/index', () => ({
  getBilibiliID: doubles.getBilibiliID,
  Bilibili: class {
    constructor (event: unknown, data: unknown, options?: unknown) {
      doubles.bilibiliResources('constructor', event, data, options)
    }

    async parse (data: unknown): Promise<ParseAttempt<unknown>> {
      doubles.bilibiliResources('resources', data)
      return (await doubles.bilibiliAction(data)) ?? parseSucceeded()
    }
  }
}))

Object.assign(globalThis, { plugin: PluginContextDouble as unknown as typeof plugin })
globalThis.logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

const { kkkTools: KkkTools } = await import('../../src/apps/tools')
const { createEpisodeSession, episodeSelectionOwner, episodeSelectionScope } = await import('../../src/module/platform/common/episode-selection')

const KUAISHOU_LINK = 'https://v.kuaishou.com/AbC123'
const BILIBILI_LINK = 'https://www.bilibili.com/video/BV1xx411c7mD'
const DOUYIN_LINK = 'https://v.douyin.com/Dy123'

const warnMock = (): ReturnType<typeof vi.fn> => globalThis.logger.warn as unknown as ReturnType<typeof vi.fn>

const createDeferred = <T>(): { promise: Promise<T>, resolve: (value: T) => void } => {
  let resolveDeferred!: (value: T) => void
  const promise = new Promise<T>(resolve => {
    resolveDeferred = resolve
  })
  return { promise, resolve: resolveDeferred }
}

let restoreRuntime: (() => void) | undefined

beforeEach(() => {
  const runtime = getHotReloadRuntime()
  const previous = {
    admittingNewTasks: runtime.admittingNewTasks,
    deactivated: runtime.deactivated,
    switchPhase: runtime.switchPhase
  }
  restoreRuntime = () => Object.assign(runtime, previous)
  Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
})

afterEach(() => {
  restoreRuntime?.()
  restoreRuntime = undefined
  resetPluginContexts()
})

describe('tools 平台路由回归', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    doubles.kuaishouAction.mockReset()
    doubles.getReplyMessage.mockReset()
    doubles.bilibiliAction.mockReset()
    doubles.kuaishouGetData.mockResolvedValue({ VideoData: {}, CommentData: {}, EmojiData: {} })
    doubles.getKuaishouID.mockResolvedValue(parseSucceeded({ type: 'one_work', photoId: 'photo-1', P: '快手' }))
    doubles.getBilibiliID.mockResolvedValue(parseSucceeded({ type: 'one_video', bvid: 'BV1xx411c7mD' }))
  })

  it('引用里没有可解析链接时给一句提示，而不是静默认为处理成功', async () => {
    // 回归：这里原来无条件 return true，于是 QQBot 上引用解析失效了很久，
    // 表现成「机器人没反应」而不是报错
    doubles.getReplyMessage.mockResolvedValue('#解析')
    const app = new KkkTools()
    const event = { msg: '#解析', group_id: 100, user_id: 200, reply: vi.fn() }

    await expect(app.prefix(event)).resolves.toBe(true)

    expect(event.reply).toHaveBeenCalledWith(expect.stringContaining('没找到可解析的链接'))
  })

  it('引用里有链接时不发那句提示', async () => {
    doubles.getReplyMessage.mockResolvedValue(KUAISHOU_LINK)
    const app = new KkkTools()
    const event = { msg: '#解析', group_id: 100, user_id: 200, reply: vi.fn() }

    await app.prefix(event)

    expect(doubles.getKuaishouID).toHaveBeenCalledWith(KUAISHOU_LINK)
    expect(event.reply).not.toHaveBeenCalledWith(expect.stringContaining('没找到可解析的链接'))
  })

  it('把消息中的单个快手 URL 字符串交给 ID 解析器', async () => {
    const app = new KkkTools()
    const event = {
      msg: `看看这个 ${KUAISHOU_LINK} 复制打开`,
      group_id: 100,
      user_id: 200,
      reply: vi.fn()
    }

    await app._kuaishou(event)

    expect(doubles.getKuaishouID).toHaveBeenCalledWith(KUAISHOU_LINK)
  })

  it('番剧解析后按用户留下宿主上下文，下一条「第N集」用它选择剧集', async () => {
    const bangumi: BilibiliIdData = { type: 'bangumi_video_info', isEpid: true, realid: 'ep1001' }
    doubles.getBilibiliID.mockResolvedValue(parseSucceeded(bangumi))
    const parseEvent = {
      msg: 'https://www.bilibili.com/bangumi/play/ep1001',
      group_id: 100,
      user_id: 200,
      self_id: 'bot',
      reply: vi.fn()
    }
    // 首解析返回真会话（scope 与发起人从事件算）：_bilibili 只有拿到 EpisodeSession 才登记上下文
    doubles.bilibiliAction.mockResolvedValueOnce(parseSucceeded(createEpisodeSession({
      scope: episodeSelectionScope(parseEvent),
      platform: 'bilibili',
      title: '测试番剧',
      mode: 'text',
      ownerId: episodeSelectionOwner(parseEvent),
      forceBurnDanmaku: false,
      episodes: Array.from({ length: 12 }, (_, index) => ({ episode: 12 - index, target: String(1012 - index) })),
      renderPage: async page => [`poster-${page}`],
      compose: poster => poster
    })))
    await Object.assign(new KkkTools(), { e: parseEvent })._bilibili(parseEvent)
    doubles.bilibiliResources.mockClear()

    await expect(dispatchWithContext(KkkTools, { ...parseEvent, msg: '#第12集' })).resolves.toBe(true)

    expect(doubles.bilibiliResources).toHaveBeenNthCalledWith(
      1,
      'constructor',
      expect.objectContaining({ group_id: 100, user_id: 200 }),
      { ...bangumi, Episode: '12' },
      { forceBurnDanmaku: false }
    )
    expect(doubles.bilibiliResources).toHaveBeenNthCalledWith(
      2,
      'resources',
      { ...bangumi, Episode: '12' }
    )
  })

  /**
   * BGM 规则必须锚在行首。
   *
   * 「默认解析」开启时本 app 的 priority 是 -Infinity，比所有插件先拿到消息；
   * 而 uploadRecord 不认的输入不会 `return false` 交还派发权，会直接回一句
   * 「获取音乐数据失败」。所以少了 `^`，别的插件里任何带 `BGM<数字>` 的命令
   * 都会被这里截走并收到那句报错。
   */
  it('BGM 规则只吃行首，不截走正文里带 BGM 编号的别家命令', () => {
    const app = new KkkTools() as unknown as { rule: Array<{ reg: RegExp, fnc: string }> }
    const bgmRule = app.rule.find(item => item.fnc === 'uploadRecord')

    expect(bgmRule).toBeDefined()
    expect(bgmRule!.reg.test('#BGM123')).toBe(true)
    expect(bgmRule!.reg.test('BGM123')).toBe(true)
    expect(bgmRule!.reg.test('#别家命令 BGM123')).toBe(false)
    expect(bgmRule!.reg.test('这首歌的 BGM123 是什么')).toBe(false)
  })
})

describe('tools 链接派发', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    doubles.kuaishouAction.mockReset()
    doubles.getReplyMessage.mockReset()
    doubles.hasQuoteSignal.mockReset()
    doubles.bilibiliAction.mockReset()
    doubles.kuaishouGetData.mockResolvedValue({ VideoData: {}, CommentData: {}, EmojiData: {} })
    doubles.getKuaishouID.mockResolvedValue(parseSucceeded({ type: 'one_work', photoId: 'photo-1', P: '快手' }))
    doubles.getBilibiliID.mockResolvedValue(parseSucceeded({ type: 'one_video', bvid: 'BV1xx411c7mD' }))
  })

  it('一条消息里的多平台链接各自提交，前一个卡住也不挡后一个', async () => {
    const gate = createDeferred<ParseAttempt<unknown>>()
    doubles.kuaishouAction.mockImplementation(async () => await gate.promise)
    const app = new KkkTools()
    const event = { msg: `先看 ${KUAISHOU_LINK} 再看 ${BILIBILI_LINK}`, group_id: 100, user_id: 200, reply: vi.fn() }

    const dispatched = app.kuaishou(event)
    try {
      await vi.waitFor(() => expect(doubles.kuaishouAction).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(doubles.getBilibiliID).toHaveBeenCalledWith(BILIBILI_LINK))
      expect(doubles.getKuaishouID).toHaveBeenCalledWith(KUAISHOU_LINK)
    } finally {
      gate.resolve(parseSucceeded())
    }

    await expect(dispatched).resolves.toBe(true)
    expect(doubles.bilibiliResources).toHaveBeenCalledWith('resources', { type: 'one_video', bvid: 'BV1xx411c7mD' })
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('第一个链接抛错不影响后面的链接照常解析', async () => {
    doubles.getKuaishouID.mockRejectedValue(new Error('快手挂了'))
    const app = new KkkTools()
    const event = { msg: `${KUAISHOU_LINK} ${BILIBILI_LINK}`, group_id: 100, user_id: 200, reply: vi.fn() }

    await expect(app.kuaishou(event)).resolves.toBe(true)

    expect(doubles.getBilibiliID).toHaveBeenCalledWith(BILIBILI_LINK)
    expect(doubles.bilibiliResources).toHaveBeenCalledWith('resources', { type: 'one_video', bvid: 'BV1xx411c7mD' })
  })

  it('平台处理器拿到的是只改了 msg 的事件视图，原事件的 msg / 原型 / reply 一律不动', async () => {
    const reply = vi.fn()
    const proto = { adapter: 'onebot' }
    const event = Object.create(proto, {
      msg: { get: () => `前文 ${KUAISHOU_LINK} 后文`, enumerable: true, configurable: true },
      group_id: { value: 100, enumerable: true },
      user_id: { value: 200, enumerable: true },
      reply: { value: reply, enumerable: true }
    })
    const descriptorBefore = Object.getOwnPropertyDescriptor(event, 'msg')
    const app = new KkkTools()

    await expect(app.kuaishou(event)).resolves.toBe(true)

    const seen = doubles.kuaishouEvents.mock.calls[0]?.[0] as Record<string, unknown>
    expect(seen.msg).toBe(KUAISHOU_LINK)
    expect(Object.getPrototypeOf(seen)).toBe(event)
    expect(Object.keys(seen)).toEqual(['msg'])
    expect(seen.reply).toBe(reply)
    expect(seen.group_id).toBe(100)
    expect(event.msg).toBe(`前文 ${KUAISHOU_LINK} 后文`)
    expect(Object.getOwnPropertyDescriptor(event, 'msg')).toEqual(descriptorBefore)
    expect(Object.getPrototypeOf(event)).toBe(proto)
  })

  it('平台层没解析出内容时只记一条 warn，不回复用户', async () => {
    doubles.kuaishouAction.mockResolvedValue(parseUnresolved('快手作品没有可发送的媒体'))
    const app = new KkkTools()
    const event = { msg: KUAISHOU_LINK, group_id: 100, user_id: 200, reply: vi.fn() }

    await expect(app.kuaishou(event)).resolves.toBe(true)

    const warn = warnMock()
    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0]?.[0])
    expect(message).toContain('kuaishou')
    expect(message).toContain(KUAISHOU_LINK)
    expect(message).toContain('快手作品没有可发送的媒体')
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('快手链接取不到作品 ID 时同样只有一条 warn', async () => {
    doubles.getKuaishouID.mockResolvedValue(parseUnresolved(`快手链接里取不到作品ID: ${KUAISHOU_LINK}`))
    const app = new KkkTools()
    const event = { msg: KUAISHOU_LINK, group_id: 100, user_id: 200, reply: vi.fn() }

    await expect(app.kuaishou(event)).resolves.toBe(true)

    const warn = warnMock()
    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0]?.[0])
    expect(message).toContain('kuaishou')
    expect(message).toContain(KUAISHOU_LINK)
    expect(message).toContain(`快手链接里取不到作品ID: ${KUAISHOU_LINK}`)
    expect(doubles.getKuaishouID).toHaveBeenCalledExactlyOnceWith(KUAISHOU_LINK)
    expect(doubles.kuaishouEvents).not.toHaveBeenCalled()
    expect(doubles.kuaishouGetData).not.toHaveBeenCalled()
    expect(doubles.kuaishouAction).not.toHaveBeenCalled()
    expect(doubles.recordParse).not.toHaveBeenCalled()
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('快手 getid 未解析不会阻止后续B站链接，成功统计只记后者', async () => {
    doubles.getKuaishouID.mockResolvedValueOnce(parseUnresolved(`快手链接里取不到作品ID: ${KUAISHOU_LINK}`))
    const event = { msg: `${KUAISHOU_LINK} ${BILIBILI_LINK}`, group_id: 100, user_id: 201, self_id: 'bot', reply: vi.fn() }
    const app = Object.assign(new KkkTools(), { e: event })

    await expect(app.kuaishou(event)).resolves.toBe(true)

    expect(doubles.getKuaishouID).toHaveBeenCalledExactlyOnceWith(KUAISHOU_LINK)
    expect(doubles.kuaishouEvents).not.toHaveBeenCalled()
    expect(doubles.kuaishouGetData).not.toHaveBeenCalled()
    expect(doubles.kuaishouAction).not.toHaveBeenCalled()
    expect(doubles.getBilibiliID).toHaveBeenCalledExactlyOnceWith(BILIBILI_LINK)
    expect(doubles.bilibiliResources).toHaveBeenCalledTimes(2)
    expect(doubles.bilibiliResources).toHaveBeenCalledWith('resources', { type: 'one_video', bvid: 'BV1xx411c7mD' })
    expect(doubles.recordParse).toHaveBeenCalledExactlyOnceWith('100', '201', 'bilibili', expect.any(Object))
    expect(warnMock()).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`快手链接里取不到作品ID: ${KUAISHOU_LINK}`))
    expect(app.getContext('kkkSelection')).toBeUndefined()
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('B站 getid 未解析不创建番剧选集，后续快手链接仍取作品并解析', async () => {
    const url = 'https://www.bilibili.com/bangumi/play/ep1001'
    const reason = '无法识别的B站链接，getid 判为 type: undefined（原始链接见 [B站链接] 那条 warn）'
    doubles.getBilibiliID.mockResolvedValueOnce(parseUnresolved(reason))
    const event = { msg: `${url} ${KUAISHOU_LINK}`, group_id: 100, user_id: 202, self_id: 'bot', reply: vi.fn() }
    const app = Object.assign(new KkkTools(), { e: event })

    await expect(app.bilibili(event)).resolves.toBe(true)

    expect(doubles.getBilibiliID).toHaveBeenCalledExactlyOnceWith(url)
    expect(doubles.bilibiliResources).not.toHaveBeenCalled()
    expect(doubles.getKuaishouID).toHaveBeenCalledExactlyOnceWith(KUAISHOU_LINK)
    expect(doubles.kuaishouGetData).toHaveBeenCalledExactlyOnceWith({ photoId: 'photo-1' })
    expect(doubles.kuaishouAction).toHaveBeenCalledTimes(1)
    expect(doubles.recordParse).toHaveBeenCalledExactlyOnceWith('100', '202', 'kuaishou', expect.any(Object))
    expect(warnMock()).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason))
    expect(app.getContext('kkkSelection')).toBeUndefined()
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('规则命中但平台当前已关闭时静默放行：不解析、不 warn、不回复', async () => {
    configMock.kuaishou.switch = false
    try {
      const app = new KkkTools()
      const event = { msg: KUAISHOU_LINK, group_id: 100, user_id: 200, reply: vi.fn() }

      await expect(app.kuaishou(event)).resolves.toBe(false)

      expect(doubles.getKuaishouID).not.toHaveBeenCalled()
      expect(warnMock()).not.toHaveBeenCalled()
      expect(event.reply).not.toHaveBeenCalled()
    } finally {
      configMock.kuaishou.switch = true
    }
  })

  it('总开关运行时关掉后，加载期注册的自动识别规则与二维码路由立即静默放行', async () => {
    const app = new KkkTools()
    configMock.app.videoTool = false
    configMock.app.videotool = false
    doubles.hasQuoteSignal.mockReturnValue(true)
    try {
      const reply = vi.fn()
      await expect(app.kuaishou({ msg: KUAISHOU_LINK, group_id: 100, user_id: 200, reply })).resolves.toBe(false)
      await expect(app.douyin({ msg: DOUYIN_LINK, group_id: 100, user_id: 200, reply })).resolves.toBe(false)
      await expect(app.bilibili({ msg: BILIBILI_LINK, group_id: 100, user_id: 200, reply })).resolves.toBe(false)
      await expect(app.xiaohongshu({ msg: 'https://www.xiaohongshu.com/explore/66aa', group_id: 100, user_id: 200, reply })).resolves.toBe(false)
      await expect(app.imageQrCode({ msg: '[图片]', group_id: 100, user_id: 200, reply })).resolves.toBe(false)

      expect(doubles.getKuaishouID).not.toHaveBeenCalled()
      expect(doubles.getDouyinID).not.toHaveBeenCalled()
      expect(doubles.getBilibiliID).not.toHaveBeenCalled()
      expect(doubles.getReplyMessage).not.toHaveBeenCalled()
      expect(reply).not.toHaveBeenCalled()
    } finally {
      configMock.app.videoTool = true
      configMock.app.videotool = true
    }
  })

  it('#解析 把引用里的每条链接都派发，且不改写原事件的 msg', async () => {
    doubles.getReplyMessage.mockImplementation(async (event: { msg?: string }) => {
      // 真实的 getReplyMessage 会把引用正文写回它收到的事件
      event.msg = `${KUAISHOU_LINK} ${BILIBILI_LINK}`
      return event.msg
    })
    const app = new KkkTools()
    const event = { msg: '#解析', group_id: 100, user_id: 200, reply: vi.fn() }

    await expect(app.prefix(event)).resolves.toBe(true)

    expect(event.msg).toBe('#解析')
    expect(doubles.getKuaishouID).toHaveBeenCalledWith(KUAISHOU_LINK)
    expect(doubles.getBilibiliID).toHaveBeenCalledWith(BILIBILI_LINK)
    expect(doubles.kuaishouEvents.mock.calls[0]?.[0]).toHaveProperty('msg', KUAISHOU_LINK)
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('#弹幕解析 通过选项传烧弹幕标记，平台看到的 msg 就是链接本身', async () => {
    doubles.getReplyMessage.mockResolvedValue(BILIBILI_LINK)
    const app = new KkkTools()
    const event = { msg: '#弹幕解析', group_id: 100, user_id: 200, reply: vi.fn() }

    await expect(app.prefix(event)).resolves.toBe(true)

    expect(event.msg).toBe('#弹幕解析')
    expect(doubles.bilibiliResources).toHaveBeenCalledWith(
      'constructor',
      expect.objectContaining({ msg: BILIBILI_LINK }),
      { type: 'one_video', bvid: 'BV1xx411c7mD' },
      { forceBurnDanmaku: true }
    )
  })

  it('总开关关掉时 #解析 + 抖音链接照常派发给抖音：总开关只关自动识别', async () => {
    configMock.app.videoTool = false
    configMock.app.videotool = false
    try {
      doubles.getReplyMessage.mockResolvedValue(`#解析 ${DOUYIN_LINK}`)
      const app = new KkkTools()
      const event = { msg: `#解析 ${DOUYIN_LINK}`, group_id: 100, user_id: 200, reply: vi.fn() }

      await expect(app.prefix(event)).resolves.toBe(true)

      expect(doubles.getDouyinID).toHaveBeenCalledExactlyOnceWith(DOUYIN_LINK)
      expect(event.reply).not.toHaveBeenCalledWith(expect.stringContaining('没找到可解析的链接'))
    } finally {
      configMock.app.videoTool = true
      configMock.app.videotool = true
    }
  })

  it('总开关和抖音开关都关时 #解析 + 抖音链接不派发，走「没找到可解析的链接」那条', async () => {
    configMock.app.videoTool = false
    configMock.app.videotool = false
    configMock.douyin.switch = false
    try {
      doubles.getReplyMessage.mockResolvedValue(`#解析 ${DOUYIN_LINK}`)
      const app = new KkkTools()
      const event = { msg: `#解析 ${DOUYIN_LINK}`, group_id: 100, user_id: 200, reply: vi.fn() }

      await expect(app.prefix(event)).resolves.toBe(true)

      expect(doubles.getDouyinID).not.toHaveBeenCalled()
      expect(event.reply).toHaveBeenCalledWith(expect.stringContaining('没找到可解析的链接'))
    } finally {
      configMock.app.videoTool = true
      configMock.app.videotool = true
      configMock.douyin.switch = true
    }
  })

  it('二维码识别出链接就派发且不改写 msg；识别不出或与正文相同就交还宿主', async () => {
    doubles.hasQuoteSignal.mockReturnValue(true)
    const app = new KkkTools()
    const event = { msg: '', group_id: 100, user_id: 200, reply: vi.fn() }

    doubles.getReplyMessage.mockResolvedValueOnce(KUAISHOU_LINK)
    await expect(app.imageQrCode(event)).resolves.toBe(true)
    expect(event.msg).toBe('')
    expect(doubles.getKuaishouID).toHaveBeenCalledWith(KUAISHOU_LINK)

    doubles.getReplyMessage.mockResolvedValueOnce('')
    await expect(app.imageQrCode(event)).resolves.toBe(false)
    doubles.getReplyMessage.mockResolvedValueOnce('[图片]')
    await expect(app.imageQrCode({ ...event, msg: '[图片]' })).resolves.toBe(false)
    expect(doubles.getKuaishouID).toHaveBeenCalledTimes(1)
  })

  it('没有引用信号就交还宿主，不取引用', async () => {
    doubles.hasQuoteSignal.mockReturnValue(false)
    const app = new KkkTools()
    const event = { msg: '', group_id: 100, user_id: 200, reply: vi.fn() }

    await expect(app.imageQrCode(event)).resolves.toBe(false)
    expect(doubles.getReplyMessage).not.toHaveBeenCalled()
    expect(doubles.getKuaishouID).not.toHaveBeenCalled()
  })
})

type RuleCarrier = { rule: Array<{ reg: RegExp, fnc: string }> }

const PLATFORM_FNCS: readonly string[] = ['douyin', 'bilibili', 'kuaishou', 'xiaohongshu']

/**
 * 宿主按 `rule[]` 的数组顺序逐条 `reg.test(e.msg)`（TRSS-Yunzai d94cb7f8，lib/plugins/loader.js:299-305）。
 * 这里只测平台规则的命中顺序；宿主 handler 返回 false 后还会续派（同版本 :319-320），首个正则命中不等于最终处理者。
 */
const routePlatform = (rules: RuleCarrier['rule'], text: string): string | null =>
  rules.find(item => PLATFORM_FNCS.includes(item.fnc) && item.reg.test(text))?.fnc ?? null

const rulesOf = (app: unknown): RuleCarrier['rule'] => (app as RuleCarrier).rule

describe('tools 路由与注册表同一口径', () => {
  it.each([
    ['kuaishou', 'https://www.kuaishou.com/short-video/abc123'],
    ['kuaishou', 'www.kuaishou.com/short-video/abc123'],
    ['kuaishou', 'https://kuaishou.com/short-video/abc123'],
    ['douyin', 'https://aweme.snssdk.com/share/video/123'],
    ['douyin', 'https://douyin.com/user/MS4wLjAB'],
    ['douyin', 'https://iesdouyin.com/share/video/123']
  ])('放行抽取器认得的 %s 目标 %s', (platform, text) => {
    expect(routePlatform(rulesOf(new KkkTools()), text)).toBe(platform)
  })

  it('注册表里每个 host 都自动出现在对应平台的路由里', () => {
    const rules = rulesOf(new KkkTools())

    for (const item of SUPPORTED_PLATFORM_REGISTRY) {
      for (const host of item.hosts) {
        expect(routePlatform(rules, `https://${host}/share/abc123`), host).toBe(item.platform)
        expect(routePlatform(rules, `https://www.${host}/share/abc123`), `www.${host}`).toBe(item.platform)
      }
    }
  })

  it('t.bilibili.com 靠 bilibili.com 的后缀匹配覆盖，不必单列', () => {
    expect(routePlatform(rulesOf(new KkkTools()), 'https://t.bilibili.com/939919191919')).toBe('bilibili')
  })

  it.each([
    'BV1xx411c7mD',
    'av123'
  ])('用户直接发的工作号 %s 仍然放行', text => {
    expect(routePlatform(rulesOf(new KkkTools()), text)).toBe('bilibili')
  })

  it('快手分享文案（两个「快手」夹着内容、整条没有 URL）仍然放行', () => {
    expect(routePlatform(rulesOf(new KkkTools()), '快手 看看这个作品 快手')).toBe('kuaishou')
  })

  it('多行的快手链接也放行：分享文案常常带换行', () => {
    expect(routePlatform(rulesOf(new KkkTools()), '看这个\nhttps://v.kuaishou.com/AbC123\n复制打开')).toBe('kuaishou')
  })

  it.each([
    'bilibiliXcom',
    'b23Xtv',
    'bili2233Xcn'
  ])('点号没转义才会命中的 %s 不放行', text => {
    expect(routePlatform(rulesOf(new KkkTools()), text)).toBe(null)
  })

  it('普通聊天不进解析入口', () => {
    const rules = rulesOf(new KkkTools())

    expect(routePlatform(rules, '今天天气不错')).toBe(null)
    expect(routePlatform(rules, 'https://example.com/video/123')).toBe(null)
  })

  it('注册表带着非 host 的路由形状，删掉就是功能回归', () => {
    const hints = Object.fromEntries(
      SUPPORTED_PLATFORM_REGISTRY.map(item => [item.platform, (item.routeHints ?? []).map(hint => hint.source)])
    )

    expect(hints.bilibili).toEqual(['^BV[1-9a-zA-Z]{10}$', '^av\\d+$'])
    expect(hints.kuaishou).toEqual(['快手[\\s\\S]*快手'])
    expect(hints.douyin).toEqual([])
    expect(hints.xiaohongshu).toEqual([])
  })

  it('路由正则不带 g 标志：带了 lastIndex 会让宿主逐条 test 时隔次漏判', () => {
    for (const rule of rulesOf(new KkkTools())) {
      expect(rule.reg.global, String(rule.fnc)).toBe(false)
    }
  })
})

/** 换一份刚求值的模块再构造：守「重启后读到新开关」这条路，与下面不 reset 的同代两次构造互为对照 */
const freshRules = async (): Promise<RuleCarrier['rule']> => {
  vi.resetModules()
  const { kkkTools: FreshTools } = await import('../../src/apps/tools')
  return rulesOf(new FreshTools())
}

describe('tools 平台开关语义', () => {
  it('关掉的平台不出现在规则里，其余平台照旧', async () => {
    configMock.kuaishou.switch = false
    try {
      const rules = await freshRules()

      expect(rules.filter(item => PLATFORM_FNCS.includes(item.fnc)).map(item => item.fnc))
        .toEqual(['douyin', 'bilibili', 'xiaohongshu'])
    } finally {
      configMock.kuaishou.switch = true
    }
  })

  it('总开关关掉时一条平台规则都不注册', async () => {
    configMock.app.videoTool = false
    configMock.app.videotool = false
    try {
      const rules = await freshRules()

      expect(rules.filter(item => PLATFORM_FNCS.includes(item.fnc))).toEqual([])
      expect(rules.map(item => item.fnc)).toEqual([
        'recordLive',
        'prefix',
        'uploadRecord'
      ])
    } finally {
      configMock.app.videoTool = true
      configMock.app.videotool = true
    }
  })

  // 自动重建命令表只重跑构造函数、不重新求值模块；先在开着时构造一次，惰性缓存才会在翻开关前就被填上
  it.each(['douyin', 'bilibili', 'kuaishou', 'xiaohongshu'] as const)('不 resetModules，同一份模块翻 %s 开关前后各构造一次，平台规则跟着变', platform => {
    const platformConfigs: Record<typeof platform, { switch: boolean }> = configMock
    const original = platformConfigs[platform]
    try {
      const platformsOf = (): string[] => rulesOf(new KkkTools()).filter(item => PLATFORM_FNCS.includes(item.fnc)).map(item => item.fnc)

      platformConfigs[platform] = { ...original, switch: true }
      expect(platformsOf()).toContain(platform)

      // 换整个对象而不就地改字段：生产里每读一次 Config.xxx 都是新拷贝，就地改的话把平台配置对象提到模块顶层也照样通过
      platformConfigs[platform] = { ...original, switch: false }
      expect(platformsOf()).toEqual(PLATFORM_FNCS.filter(fnc => fnc !== platform))
    } finally {
      platformConfigs[platform] = original
    }
  })

  it('不 resetModules，同一份模块翻「默认解析」与 priority 后再构造，priority 跟着变', () => {
    const original = configMock.app
    try {
      // 换整个对象：priority 若在模块顶层算好，这里仍会读到加载时的 500
      configMock.app = { ...original, defaulttool: true }
      expect(new KkkTools().priority).toBe(-Infinity)

      configMock.app = { ...original, defaulttool: false, priority: 123 }
      expect(new KkkTools().priority).toBe(123)
    } finally {
      configMock.app = original
    }
  })

  it('不 resetModules，同一份模块关掉总开关后再构造，一条平台规则都不注册', () => {
    const original = configMock.app
    try {
      expect(rulesOf(new KkkTools()).map(item => item.fnc)).toContain('imageQrCode')

      // 换整个对象而不就地改字段：生产里每读一次 Config.app 都是新拷贝，就地改的话把它提到模块顶层也照样通过
      configMock.app = { ...original, videoTool: false, videotool: false }
      const rules = rulesOf(new KkkTools())

      expect(rules.filter(item => PLATFORM_FNCS.includes(item.fnc))).toEqual([])
      expect(rules.map(item => item.fnc)).toEqual(['recordLive', 'prefix', 'uploadRecord'])
    } finally {
      configMock.app = original
    }
  })
})
