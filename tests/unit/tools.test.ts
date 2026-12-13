import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getRuntime as getHotReloadRuntime } from '@/module/hot-reload/runtime'
import { currentMediaDirectories, currentRemoveCacheSnapshot } from '@/module/utils/cache/media-scope'
import * as cacheRuntime from '@/module/utils/cache/runtime'
import { CacheManager, createCacheLifecycle } from '@/module/utils/cache/workspace'

import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'
import { PluginContextDouble, dispatchWithContext, resetPluginContexts } from '../helpers/plugin-context'
import type { ParseWorkType } from '../../src/types/database'
import type { getBilibiliID, BilibiliIdData } from '../../src/module/platform/bilibili/getid'
import type { getDouyinID } from '../../src/module/platform/douyin/getid'
import type { GetKuaishouID } from '../../src/module/platform/kuaishou/getid'
import type { getXiaohongshuID } from '../../src/module/platform/xiaohongshu/getid'
import type HostCommon from '../../src/module/utils/host/Common'
import type { resolveCardTitle } from '../../src/module/platform/bilibili/parse/card-search'
import type { readBilibiliMiniappTitle } from '../../src/module/utils/host/qq-card'
import type { EpisodeEntry } from '../../src/module/platform/common/episode-selection'

const getKuaishouIDMock = vi.hoisted(() => vi.fn<typeof GetKuaishouID>())
const getKuaishouDataMock = vi.hoisted(() => vi.fn())
const kuaishouActionMock = vi.hoisted(() => vi.fn())
const getBilibiliIDMock = vi.hoisted(() => vi.fn<typeof getBilibiliID>())
const bilibiliResourcesMock = vi.hoisted(() => vi.fn())
const getStatisticsDBMock = vi.hoisted(() => vi.fn())
const getDouyinIDMock = vi.hoisted(() => vi.fn<typeof getDouyinID>())
const douyinResourcesMock = vi.hoisted(() => vi.fn())
const getXiaohongshuIDMock = vi.hoisted(() => vi.fn<typeof getXiaohongshuID>())
const xiaohongshuResourcesMock = vi.hoisted(() => vi.fn())
const recordParseMock = vi.hoisted(() => vi.fn())
const recordMediaMetricsMock = vi.hoisted(() => vi.fn())
const reactionStates = vi.hoisted(() => new Map<string, string[]>())
const downloadVideoMock = vi.hoisted(() => vi.fn())
const getReplyMessageMock = vi.hoisted(() => vi.fn<typeof HostCommon.getReplyMessage>())
const hasQuoteSignalMock = vi.hoisted(() => vi.fn<typeof HostCommon.hasQuoteSignal>())
const qrScanMock = vi.hoisted(() => vi.fn<(imageData: Uint8Array) => Promise<string | null>>())
const imageFetchMock = vi.hoisted(() => vi.fn<() => Promise<Buffer>>())
const resolveCardTitleMock = vi.hoisted(() => vi.fn<typeof resolveCardTitle>())
const readTitleMock = vi.hoisted(() => vi.fn<typeof readBilibiliMiniappTitle>())
const fetchMusicInfoMock = vi.hoisted(() => vi.fn())
const uploadRecordMock = vi.hoisted(() => vi.fn())

/**
 * 四个平台解析器实例暴露给统计埋点的 `workType`。
 *
 * 下面的工厂只在模块被首次替身化时求值一次，直接把值写进返回对象的话用例里再也改不动它，
 * 所以统一走 getter 从这个容器实时读。
 */
const workTypeRefs = vi.hoisted(() => ({
  douyin: undefined as ParseWorkType | undefined,
  bilibili: undefined as ParseWorkType | undefined,
  kuaishou: undefined as ParseWorkType | undefined,
  xiaohongshu: undefined as ParseWorkType | undefined
}))

const config = vi.hoisted(() => ({
  app: { videoTool: true, defaulttool: false, priority: 500, removeCache: false },
  douyin: { switch: true, douyintool: true, sendHDrecord: false },
  bilibili: { switch: true, bilibilitool: true },
  kuaishou: { switch: true, kuaishoutool: true },
  xiaohongshu: { switch: true },
  cookies: { douyin: '' }
}))

/**
 * 录制流水线的替身。挡掉它有两个理由：真实模块的依赖链（FFmpeg / Base / bilibili 取流）
 * 会绕过下面那个 utils barrel 替身去要真的 Config（那要读宿主 lib/config），
 * 而本文件要断言的是 `recordLive` **怎么派发** —— 平台判对没判对、URL 抽没抽干净。
 */
const recordLiveRoomMock = vi.hoisted(() => vi.fn())

vi.mock('../../src/module/platform/live/record', () => ({
  recordLiveRoom: recordLiveRoomMock
}))

vi.mock('../../src/module/utils/host/emoji-reaction', () => ({
  EmojiReactionManager: class {
    event: { message_id?: string }

    constructor (event: { message_id?: string }) {
      this.event = event
    }
  }
}))

vi.mock('../../src/module/utils/parse/parse-reaction-adapter', () => ({
  createEmojiParseReactionPort: (manager: { event: { message_id?: string } }) => ({
    setState: (state: string) => {
      const key = manager.event.message_id || 'unknown'
      const states = reactionStates.get(key) || []
      states.push(state)
      reactionStates.set(key, states)
    }
  })
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: { getReplyMessage: getReplyMessageMock, hasQuoteSignal: hasQuoteSignalMock }
}))
vi.mock('../../src/module/utils/media/UploadRecord', () => ({ default: uploadRecordMock }))
vi.mock('../../src/module/utils/ErrorHandler/index', () => ({ wrapWithErrorHandler: (fn: () => unknown) => async () => await fn() }))
vi.mock('../../src/module/utils/host/upload', () => ({ downloadVideo: downloadVideoMock }))

// 链接识别（supported-links）直接引 Config 模块，不走上面那个 barrel 替身；
// 不挡住它就会去读宿主的真实配置，平台开关一关本文件的用例全体失联。
vi.mock('../../src/module/utils/config/Config', () => ({ default: config }))

// 只有「#解析」带图那组用的真 Common 会走到这两个：它直接引这两处，不经上面的 barrel 替身
vi.mock('@ikenxuan/qrcode', () => ({ scan: qrScanMock }))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: vi.fn(function () { return { getData: imageFetchMock } })
}))

vi.mock('../../src/module/db/index', () => ({
  getStatisticsDB: getStatisticsDBMock,
  PRIVATE_GROUP_ID: 'private'
}))

vi.mock('../../src/module/platform/kuaishou/index', () => ({
  // vitest 4 把 `new` 转发给 vi.fn 的实现，而箭头函数天生不可构造。
  // src 里这三个都是 `new Xxx(...)` 调用，所以实现必须写成普通函数。
  KuaiShou: vi.fn(function () {
    return { parse: kuaishouActionMock, get workType () { return workTypeRefs.kuaishou } }
  }),
  GetKuaishouID: getKuaishouIDMock,
  KuaishouData: vi.fn(function () { return { GetData: getKuaishouDataMock } })
}))

vi.mock('../../src/module/platform/bilibili/index', () => ({
  Bilibili: vi.fn(function () {
    return { parse: bilibiliResourcesMock, get workType () { return workTypeRefs.bilibili } }
  }),
  getBilibiliID: getBilibiliIDMock
}))

vi.mock('../../src/module/platform/douyin/index', () => ({
  DouYin: vi.fn(function () {
    return { parse: douyinResourcesMock, get workType () { return workTypeRefs.douyin } }
  }),
  getDouyinID: getDouyinIDMock
}))

// 任何方法都返回 undefined，与旧的 `getDouyinData: vi.fn()` 同义：这些用例不该走到取数
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: new Proxy({ fetchMusicInfo: fetchMusicInfoMock }, {
    get: (target, prop) => (prop in target ? target[prop as keyof typeof target] : vi.fn())
  }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

// 卡片兜底只证 tools 这一层怎么接结果；搜索与读卡片各有自己的单测
vi.mock('../../src/module/platform/bilibili/parse/card-search', () => ({ resolveCardTitle: resolveCardTitleMock }))
vi.mock('../../src/module/utils/host/qq-card', () => ({ readBilibiliMiniappTitle: readTitleMock }))

vi.mock('../../src/module/platform/xiaohongshu/index', () => ({
  Xiaohongshu: vi.fn(function () {
    return { parse: xiaohongshuResourcesMock, get workType () { return workTypeRefs.xiaohongshu } }
  }),
  getXiaohongshuID: getXiaohongshuIDMock
}))

Object.assign(globalThis, { plugin: PluginContextDouble as unknown as typeof plugin })
globalThis.logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  mark: vi.fn()
} as unknown as typeof logger

const { kkkTools: ToolsApp } = await import('../../src/apps/tools')
const { default: hostCommon } = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
const { createEpisodeSession, endEpisodeSession, episodeSelectionOwner, episodeSelectionScope, getEpisodeSession } = await import('../../src/module/platform/common/episode-selection')
const { ParseCoordinator } = await import('../../src/module/utils/parse/ParseCoordinator')
const parserConstructors = {
  douyin: (await import('../../src/module/platform/douyin/index')).DouYin,
  bilibili: (await import('../../src/module/platform/bilibili/index')).Bilibili,
  kuaishou: (await import('../../src/module/platform/kuaishou/index')).KuaiShou,
  xiaohongshu: (await import('../../src/module/platform/xiaohongshu/index')).Xiaohongshu
}

const createEvent = (userId: string, groupId = 'group-1') => ({
  msg: 'https://v.kuaishou.com/abc',
  user_id: userId,
  group_id: groupId,
  self_id: 'bot',
  reply: vi.fn()
})

/** 照宿主的派发形状挂上 `e`：setContext 存的、conKey 读的都是 `this.e` */
const createApp = (event: ReturnType<typeof createEvent>): InstanceType<typeof ToolsApp> =>
  Object.assign(new ToolsApp(), { e: event })

/** 按 fnc 取出注册的规则；顺序也是契约的一部分，所以连下标一起给出来 */
const findRule = (fnc: string): { reg: RegExp, fnc: string, index: number } => {
  const rules = (new ToolsApp() as unknown as { rule: Array<{ reg: RegExp, fnc: string }> }).rule
  const index = rules.findIndex(item => item.fnc === fnc)
  if (index < 0) throw new Error(`未注册 ${fnc} 规则`)
  return { ...rules[index]!, index }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

const createDeferred = <T>(): Deferred<T> => {
  let resolveDeferred!: (value: T) => void
  const promise = new Promise<T>(resolve => {
    resolveDeferred = resolve
  })
  return { promise, resolve: resolveDeferred }
}

let restoreRuntime: () => void
beforeEach(() => {
  const runtime = getHotReloadRuntime()
  const previous = { admittingNewTasks: runtime.admittingNewTasks, deactivated: runtime.deactivated, switchPhase: runtime.switchPhase }
  restoreRuntime = () => Object.assign(runtime, previous)
  Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
  vi.useFakeTimers()
  for (const constructor of Object.values(parserConstructors)) vi.mocked(constructor).mockClear()
  getKuaishouIDMock.mockReset()
  getKuaishouDataMock.mockReset()
  kuaishouActionMock.mockReset()
  getBilibiliIDMock.mockReset()
  bilibiliResourcesMock.mockReset()
  getStatisticsDBMock.mockReset()
  getStatisticsDBMock.mockResolvedValue({
    recordParse: recordParseMock,
    recordMediaMetrics: recordMediaMetricsMock
  })
  getKuaishouIDMock.mockResolvedValue(parseSucceeded({ type: 'one_work', photoId: 'photo-1', P: '快手' }))
  getKuaishouDataMock.mockResolvedValue({ VideoData: {}, CommentData: {}, EmojiData: {} })
  kuaishouActionMock.mockResolvedValue(parseSucceeded())
  getBilibiliIDMock.mockResolvedValue(parseSucceeded({ type: 'one_video', bvid: 'BV1234567890' }))
  bilibiliResourcesMock.mockResolvedValue(parseSucceeded())
  getDouyinIDMock.mockReset()
  douyinResourcesMock.mockReset()
  getDouyinIDMock.mockResolvedValue(parseSucceeded({ type: 'live_room_detail', room_id: '26139686' }))
  douyinResourcesMock.mockResolvedValue(parseSucceeded())
  getXiaohongshuIDMock.mockReset()
  xiaohongshuResourcesMock.mockReset()
  getXiaohongshuIDMock.mockResolvedValue(parseSucceeded({ type: 'note', note_id: 'note-1' }))
  xiaohongshuResourcesMock.mockResolvedValue(parseSucceeded())
  recordParseMock.mockReset()
  recordMediaMetricsMock.mockReset()
  downloadVideoMock.mockReset()
  workTypeRefs.douyin = undefined
  workTypeRefs.bilibili = undefined
  workTypeRefs.kuaishou = undefined
  workTypeRefs.xiaohongshu = undefined
  recordLiveRoomMock.mockReset()
  recordLiveRoomMock.mockResolvedValue(true)
  resolveCardTitleMock.mockReset()
  readTitleMock.mockReset()
  fetchMusicInfoMock.mockReset()
  uploadRecordMock.mockReset()
})

afterEach(() => {
  restoreRuntime()
  reactionStates.clear()
  resetPluginContexts()
  vi.useRealTimers()
})

describe('kkkTools kuaishou dispatch', () => {
  it('passes the matched URL string to GetKuaishouID', async () => {
    const event = createEvent('user-1')

    await new ToolsApp()._kuaishou(event)

    expect(getKuaishouIDMock).toHaveBeenCalledWith('https://v.kuaishou.com/abc')
    expect(getKuaishouIDMock.mock.calls[0]?.[0]).not.toEqual(expect.any(Array))
    expect(kuaishouActionMock).toHaveBeenCalledTimes(1)
    expect(parserConstructors.kuaishou).toHaveBeenCalledExactlyOnceWith(event, { type: 'one_work', photoId: 'photo-1', P: '快手' })
    expect(getKuaishouDataMock).toHaveBeenCalledExactlyOnceWith({ photoId: 'photo-1' })
  })
})

describe('kkkTools getid 未解析边界', () => {
  const cases = [
    { platform: 'douyin', url: 'https://www.douyin.com/user/aaa', getid: getDouyinIDMock, handler: '_douyin' },
    { platform: 'bilibili', url: 'https://www.bilibili.com/bangumi/play/ep1001', getid: getBilibiliIDMock, handler: '_bilibili' },
    { platform: 'kuaishou', url: 'https://v.kuaishou.com/abc', getid: getKuaishouIDMock, handler: '_kuaishou' },
    { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/abc123', getid: getXiaohongshuIDMock, handler: '_xiaohongshu' }
  ] as const

  it.each(cases)('$platform 未解析时原样交还结果，不构造解析器、不记成功或创建选集', async ({ platform, url, getid, handler }) => {
    const unresolved = parseUnresolved('getid 无法识别链接')
    getid.mockResolvedValueOnce(unresolved)
    const event = { ...createEvent(`unresolved-${platform}`), msg: url }
    const app = createApp(event)

    await expect(app[handler](event)).resolves.toBe(unresolved)

    expect(getid).toHaveBeenCalledExactlyOnceWith(url)
    for (const constructor of Object.values(parserConstructors)) expect(constructor).not.toHaveBeenCalled()
    expect(getKuaishouDataMock).not.toHaveBeenCalled()
    expect(kuaishouActionMock).not.toHaveBeenCalled()
    expect(bilibiliResourcesMock).not.toHaveBeenCalled()
    expect(douyinResourcesMock).not.toHaveBeenCalled()
    expect(xiaohongshuResourcesMock).not.toHaveBeenCalled()
    expect(recordParseMock).not.toHaveBeenCalled()
    expect(app.getContext('kkkSelection')).toBeUndefined()
    expect(event.reply).not.toHaveBeenCalled()
  })
})

/**
 * 选集由宿主 setContext 接续，待选用户的下一条消息交给 `kkkSelection`；未命中上下文仍可走普通规则。
 * dispatchWithContext 对照宿主 fa0a404 的 `loader.js:253-266`；它返回 undefined 也可能是 handler
 * 没有返回值，不能仅凭这个值认定未命中上下文。
 */
describe('kkkTools episode selection state', () => {
  // createEvent 的默认正文是快手链接，而 `_bilibili` 现在按平台严格抽链接：
  // 抽不出B站链接就直接判 unresolved，上下文根本不会设。
  const BILIBILI_LINK = 'https://www.bilibili.com/video/BV1234567890'
  const BANGUMI: BilibiliIdData = { type: 'bangumi_video_info', isEpid: true, realid: 'ep1001' }
  /** 展示顺序最新在前，共 45 集 = 3 页 */
  const EPISODES: EpisodeEntry[] = Array.from({ length: 45 }, (_, index) => ({ episode: 45 - index, target: String(1045 - index) }))
  type SelectionEvent = ReturnType<typeof createEvent>

  /** 会话用真模块建，scope 与发起人都从事件算，与 handler 的比对同源 */
  const createSelectionSession = (
    event: SelectionEvent,
    options: { mode?: 'text' | 'button', platform?: 'bilibili' | 'douyin-mix', episodes?: EpisodeEntry[], title?: string, forceBurnDanmaku?: boolean } = {}
  ) => {
    const renderPage = vi.fn(async (page: number): Promise<unknown[] | false> => [`poster-${page}`])
    const compose = vi.fn((poster: unknown[]) => poster)
    const session = createEpisodeSession({
      scope: episodeSelectionScope(event),
      platform: options.platform ?? 'bilibili',
      title: options.title ?? '测试番剧',
      mode: options.mode ?? 'text',
      ownerId: episodeSelectionOwner(event),
      forceBurnDanmaku: options.forceBurnDanmaku ?? false,
      episodes: options.episodes ?? EPISODES,
      renderPage,
      compose
    })
    return { session, renderPage, compose }
  }

  /** 走 `_bilibili` 首解析：登记槽与番剧来源，parse 替身返回真会话 */
  const primeEpisodeSelection = async (event: SelectionEvent, options: { mode?: 'text' | 'button', forceBurnDanmaku?: boolean } = {}) => {
    getBilibiliIDMock.mockResolvedValue(parseSucceeded(BANGUMI))
    const created = createSelectionSession(event, options)
    bilibiliResourcesMock.mockResolvedValueOnce(parseSucceeded(created.session))
    await createApp(event)._bilibili(event)
    return created
  }

  /** QQBot-Plugin adapter/message.js:125-153 的回调形状；`callback: false` 是 toCallback=false 时的普通群消息 */
  const createButtonEvent = (openid: string, text: string, options: { group?: string, callback?: boolean } = {}): SelectionEvent => {
    const event = {
      ...createEvent(`bot:${openid}`, `bot:${options.group ?? 'group-a'}`),
      msg: text,
      message: [{ type: 'text', text }],
      raw_message: text,
      message_type: 'group',
      isGroup: true,
      ...(options.callback === false ? {} : { sub_type: 'callback' })
    }
    return event
  }

  /** 翻页要撤回上一张：给事件挂一个 `group.recallMsg` 替身 */
  const withGroup = <T extends SelectionEvent>(event: T) => {
    const recallMsg = vi.fn(async () => true)
    return { event: Object.assign(event, { group: { recallMsg } as never }), recallMsg }
  }

  it('番剧解析后选「#第3集」走到 parse，文字会话选中即 finish', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner)
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)

    const pick = { ...createEvent('owner'), msg: '#第3集' }
    await expect(dispatchWithContext(ToolsApp, pick)).resolves.toBe(true)

    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(2)
    expect(bilibiliResourcesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...BANGUMI, Episode: '3' }),
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
    expect(bilibiliResourcesMock.mock.calls[0]?.[0]).toEqual(BANGUMI)
    expect(bilibiliResourcesMock.mock.calls[1]?.[0]).not.toHaveProperty('outcome')
    expect(getBilibiliIDMock).toHaveBeenCalledTimes(1)
    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
  })

  it('选完第2集文字会话就结束，再发「第3集」没有上下文、parse 不再调', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner)
    bilibiliResourcesMock.mockClear()

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '第2集' })).resolves.toBe(true)
    vi.advanceTimersByTime(30_000)
    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '第3集' })).resolves.toBeUndefined()

    expect(bilibiliResourcesMock.mock.calls.map(call => (call[0] as { Episode: string }).Episode)).toEqual(['2'])
    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
  })

  it('上下文按 user 分键：同群别人发「第N集」没有上下文，不会拿到别人的番剧', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner)

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('other-user'), msg: '#第2集' })).resolves.toBeUndefined()
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)
  })

  it('同一个人在别的群说话：返回 continue 且不 finish，待选集留着', async () => {
    const owner = { ...createEvent('owner', 'group-1'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner)

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner', 'group-2'), msg: '#第2集' })).resolves.toBe('continue')

    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)
  })

  it('不是选集格式的消息放行给后面的插件，待选集不取消；纯数字算集号', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner)

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '这部好看吗' })).resolves.toBe('continue')
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)

    // 番剧待选时纯数字就是集号；抖音主页的序号走另一份待选集，不会撞
    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '2' })).resolves.toBe(true)
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(2)
    expect(bilibiliResourcesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ Episode: '2' }),
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
  })

  it('非番剧的B站解析不设上下文', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await createApp(owner)._bilibili(owner)

    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '#第2集' })).resolves.toBeUndefined()
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
  })

  it('超时静默：120 秒后上下文自动清掉且不回「操作超时」', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner)

    vi.advanceTimersByTime(119_999)
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)
    vi.advanceTimersByTime(1)

    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
    expect(owner.reply).not.toHaveBeenCalled()
  })

  it('热重载后 WeakMap 为空而宿主上下文还在：finish 掉并放行', async () => {
    // 直接往宿主 stateArr 塞一份本模块没登记过的上下文，模拟旧模块实例留下的孤儿
    const stale = { ...createEvent('owner'), msg: BILIBILI_LINK }
    createApp(stale).setContext('kkkSelection', false, 60, '')

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '#第2集' })).resolves.toBe('continue')

    expect(createApp(stale).getContext('kkkSelection')).toBeUndefined()
    expect(bilibiliResourcesMock).not.toHaveBeenCalled()
  })

  it('登记：首解析只按 user 设一次 120 秒静默上下文，不记统计', async () => {
    const setContext = vi.spyOn(PluginContextDouble.prototype, 'setContext')
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner)

    expect(setContext).toHaveBeenCalledExactlyOnceWith('kkkSelection', false, 120, '')
    expect(createApp(owner).getContext('kkkSelection', true)).toBeUndefined()
    expect(recordParseMock).not.toHaveBeenCalled()
    setContext.mockRestore()
  })

  it('登记那一刻把会话续满：建会话 30 秒后才登记，再过 100 秒发「第3集」仍选中', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    getBilibiliIDMock.mockResolvedValue(parseSucceeded(BANGUMI))
    const { session } = createSelectionSession(owner)
    bilibiliResourcesMock.mockResolvedValueOnce(parseSucceeded(session))
    vi.advanceTimersByTime(30_000)
    await createApp(owner)._bilibili(owner)
    vi.advanceTimersByTime(100_000)

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '第3集' })).resolves.toBe(true)
    expect(bilibiliResourcesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ Episode: '3' }),
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
  })

  it('会话 scope 与登记者不符（同群同一人、另一个 Bot 拿到共享结果）：不登记槽', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    getBilibiliIDMock.mockResolvedValue(parseSucceeded(BANGUMI))
    const { session } = createSelectionSession(owner)
    bilibiliResourcesMock.mockResolvedValueOnce(parseSucceeded(session))
    const viaOtherBot = { ...owner, self_id: 'bot-2' }
    await createApp(viaOtherBot)._bilibili(viaOtherBot)

    expect(createApp(viaOtherBot).getContext('kkkSelection')).toBeUndefined()
    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
  })

  it('发起人点按钮选集：选中第 3 集、记一次统计、槽不 finish，再点第 5 集静默', async () => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner, { mode: 'button' })
    bilibiliResourcesMock.mockClear()
    const submit = vi.spyOn(ParseCoordinator.prototype, 'submit')

    const click = createButtonEvent('owner', `#kkk选集 ${session.token} 3`)
    await expect(dispatchWithContext(ToolsApp, click)).resolves.toBe(true)

    expect(bilibiliResourcesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...BANGUMI, Episode: '3' }),
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
    const target = submit.mock.calls.at(-1)?.[0].target
    expect(target?.type).toBe('work-id')
    expect(target?.type === 'work-id' ? target.value.split('|').at(-1) : undefined).toBe('3')
    expect(recordParseMock).toHaveBeenCalledExactlyOnceWith('bot:group-a', 'bot:owner', 'bilibili', expect.any(Object))
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)

    const again = createButtonEvent('owner', `#kkk选集 ${session.token} 5`)
    await expect(dispatchWithContext(ToolsApp, again)).resolves.toBe(true)
    expect(again.reply).not.toHaveBeenCalled()
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    submit.mockRestore()
  })

  it('旁人手输按钮命令：自己有槽时回「只对发起人生效」并 @ 他，没槽时宿主根本不派', async () => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner, { mode: 'button' })
    bilibiliResourcesMock.mockClear()

    const strangerWithoutSlot = createButtonEvent('stranger', `#kkk选集 ${session.token} 3`)
    await expect(dispatchWithContext(ToolsApp, strangerWithoutSlot)).resolves.toBeUndefined()

    // 给旁人登记一份抖音主页待选，让他的消息能进 kkkSelection
    const strangerHome = { ...createButtonEvent('stranger', 'https://www.douyin.com/user/aaa', { callback: false }), msg: 'https://www.douyin.com/user/aaa' }
    getDouyinIDMock.mockResolvedValue(parseSucceeded({ type: 'user_dynamic', sec_uid: 'aaa' }))
    douyinResourcesMock.mockResolvedValueOnce(parseSucceeded({ type: 'douyin_user_selection', timeoutSeconds: 30, videos: [{ aweme_id: '111' }] }))
    await createApp(strangerHome)._douyin(strangerHome)
    douyinResourcesMock.mockClear()

    const click = createButtonEvent('stranger', `#kkk选集 ${session.token} 3`)
    await expect(dispatchWithContext(ToolsApp, click)).resolves.toBe(true)

    expect(click.reply).toHaveBeenCalledExactlyOnceWith('这次选集只对发起人生效，请自己发送原链接', false, { at: true })
    expect(bilibiliResourcesMock).not.toHaveBeenCalled()
    expect(douyinResourcesMock).not.toHaveBeenCalled()
    expect(getEpisodeSession(session.token, session.scope)).toBe(session)
  })
  it('按钮路径先于群号比较：槽换成群 B 的会话后，回群 A 点旧海报仍选中', async () => {
    const inA = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session: first } = await primeEpisodeSelection(inA, { mode: 'button' })
    const inB = { ...createButtonEvent('owner', BILIBILI_LINK, { group: 'group-b', callback: false }), msg: BILIBILI_LINK }
    await primeEpisodeSelection(inB, { mode: 'button' })
    expect(createApp(inA).getContext('kkkSelection')).toBe(inB)
    bilibiliResourcesMock.mockClear()

    await expect(dispatchWithContext(ToolsApp, createButtonEvent('owner', `#kkk选集 ${first.token} 3`))).resolves.toBe(true)

    expect(bilibiliResourcesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ Episode: '3' }),
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
    expect(getEpisodeSession(first.token, first.scope)).toBeUndefined()
  })

  it('过期点击静默：未知 token、已结束、已过期、别的群的 token 都吞掉且不回话', async () => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session: expiring } = await primeEpisodeSelection(owner, { mode: 'button' })
    const { session: ended } = createSelectionSession(owner, { mode: 'button' })
    endEpisodeSession(ended.token, ended.scope)
    vi.advanceTimersByTime(60_000)
    // 槽续到 180 秒，会话 expiring 仍在 120 秒过期，两者才分得开
    await primeEpisodeSelection(owner, { mode: 'button' })
    const { session: otherGroup } = createSelectionSession(createButtonEvent('owner', BILIBILI_LINK, { group: 'group-b' }), { mode: 'button' })
    vi.advanceTimersByTime(60_000)
    expect(getEpisodeSession(otherGroup.token, otherGroup.scope)).toBe(otherGroup)
    bilibiliResourcesMock.mockClear()

    for (const token of ['zzzzzzzz', ended.token, expiring.token, otherGroup.token]) {
      const click = createButtonEvent('owner', `#kkk选集 ${token} 3`)
      await expect(dispatchWithContext(ToolsApp, click)).resolves.toBe(true)
      expect(click.reply).not.toHaveBeenCalled()
    }
    expect(bilibiliResourcesMock).not.toHaveBeenCalled()
  })

  it('按钮动作为空或格式不对：回两句提示、吞掉消息', async () => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner, { mode: 'button' })
    bilibiliResourcesMock.mockClear()

    const empty = createButtonEvent('owner', `#kkk选集 ${session.token}`)
    await expect(dispatchWithContext(ToolsApp, empty)).resolves.toBe(true)
    expect(empty.reply).toHaveBeenCalledExactlyOnceWith('请点击下方按钮，或点击「跳转到第x页」输入页码')

    const malformed = createButtonEvent('owner', `#kkk选集 ${session.token} abc`)
    await expect(dispatchWithContext(ToolsApp, malformed)).resolves.toBe(true)
    expect(malformed.reply).toHaveBeenCalledExactlyOnceWith('集数或页码格式不正确，请重新选择')
    expect(bilibiliResourcesMock).not.toHaveBeenCalled()
  })

  it('文字会话里发起人发新链接：结束会话、清海报、finish 并放行；之后发「#第3集」不再算选集', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner)
    await session.buildReply(1)
    expect(session.posters.size).toBe(1)
    bilibiliResourcesMock.mockClear()

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: BILIBILI_LINK })).resolves.toBe('continue')

    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
    expect(session.ended).toBe(true)
    expect(session.posters.size).toBe(0)
    // pendingSelections 的条目也删了：把原事件重新塞回宿主槽，处理器认不出它、按孤儿 finish 掉
    createApp(owner).setContext('kkkSelection', false, 120, '')
    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '#第3集' })).resolves.toBe('continue')
    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
    expect(bilibiliResourcesMock).not.toHaveBeenCalled()
  })

  it('文字会话里发起人发「#第3集」算选集，不当成新命令放行', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner)
    bilibiliResourcesMock.mockClear()

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '#第3集' })).resolves.toBe(true)
    expect(bilibiliResourcesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ Episode: '3' }),
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
  })

  it('按钮会话里发起人发新链接：放行，槽与会话都不动，随后点按钮仍选中', async () => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner, { mode: 'button' })
    bilibiliResourcesMock.mockClear()

    const link = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    await expect(dispatchWithContext(ToolsApp, link)).resolves.toBe('continue')
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)
    expect(session.ended).toBe(false)

    await expect(dispatchWithContext(ToolsApp, createButtonEvent('owner', `#kkk选集 ${session.token} 3`))).resolves.toBe(true)
    expect(bilibiliResourcesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ Episode: '3' }),
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
  })
  it.each([
    { mode: 'text', resultName: 'false', result: false },
    { mode: 'text', resultName: 'error', result: { error: [new Error('send failed')] } },
    { mode: 'text', resultName: 'undefined', result: undefined },
    { mode: 'button', resultName: 'false', result: false },
    { mode: 'button', resultName: 'error', result: { error: [new Error('send failed')] } },
    { mode: 'button', resultName: 'undefined', result: undefined }
  ] as const)('$mode 翻页返回 $resultName：保留旧图、页码、槽和原期限，到期不延长', async ({ mode, result }) => {
    vi.setSystemTime(1_000)
    const owner = mode === 'button'
      ? createButtonEvent('owner', BILIBILI_LINK, { callback: false })
      : { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session, renderPage } = await primeEpisodeSelection(owner, { mode })
    session.recordMessage(['m1'], Date.now())
    const previous = session.lastMessage
    const expiresAt = session.expiresAt
    const slot = createApp(owner).getContext('kkkSelection')
    const recordMessage = vi.spyOn(session, 'recordMessage')
    vi.advanceTimersByTime(30_000)

    const { event: next, recallMsg } = withGroup(mode === 'button'
      ? createButtonEvent('owner', `#kkk选集 ${session.token} page:2`)
      : { ...createEvent('owner'), msg: '下一页' })
    next.reply.mockResolvedValueOnce(result)
    reactionStates.clear()
    await expect(dispatchWithContext(ToolsApp, next)).resolves.toBe(true)

    expect(renderPage).toHaveBeenCalledExactlyOnceWith(2)
    expect(next.reply).toHaveBeenCalledExactlyOnceWith(['poster-2'])
    expect.soft(recallMsg).not.toHaveBeenCalled()
    expect.soft(recordMessage).not.toHaveBeenCalled()
    expect.soft(session.lastMessage).toBe(previous)
    expect.soft(session.page).toBe(1)
    expect.soft(session.expiresAt).toBe(expiresAt)
    expect.soft(createApp(owner).getContext('kkkSelection')).toBe(slot)
    expect.soft(session.busy).toBe(false)
    expect.soft([...reactionStates.values()]).toEqual(mode === 'text' ? [['queued', 'processing', 'failed']] : [])

    vi.advanceTimersByTime(expiresAt - Date.now() + 1)
    expect.soft(getEpisodeSession(session.token, session.scope)).toBeUndefined()
    expect.soft(createApp(owner).getContext('kkkSelection')).toBeUndefined()
  })

  it('翻页发送 reject：保留旧图、页码、原期限和槽，记错误并释放 busy', async () => {
    vi.setSystemTime(1_000)
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session, renderPage } = await primeEpisodeSelection(owner)
    session.recordMessage(['m1'], Date.now())
    const previous = session.lastMessage
    const expiresAt = session.expiresAt
    const slot = createApp(owner).getContext('kkkSelection')
    const recordMessage = vi.spyOn(session, 'recordMessage')
    vi.advanceTimersByTime(30_000)
    const { event: next, recallMsg } = withGroup({ ...createEvent('owner'), msg: '下一页' })
    const error = new Error('send failed')
    next.reply.mockRejectedValueOnce(error)
    vi.mocked(logger.error).mockClear()

    await expect(dispatchWithContext(ToolsApp, next)).resolves.toBe(true)

    expect(renderPage).toHaveBeenCalledExactlyOnceWith(2)
    expect(next.reply).toHaveBeenCalledExactlyOnceWith(['poster-2'])
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('[选集] 翻页失败', error)
    expect(recallMsg).not.toHaveBeenCalled()
    expect(recordMessage).not.toHaveBeenCalled()
    expect(session.lastMessage).toBe(previous)
    expect(session.page).toBe(1)
    expect(session.expiresAt).toBe(expiresAt)
    expect(createApp(owner).getContext('kkkSelection')).toBe(slot)
    expect(session.busy).toBe(false)
  })

  it('文字「下一页」：只为第 2 页渲染一次、撤回上一张、发起人的槽续期', async () => {
    vi.setSystemTime(1_000)
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session, renderPage } = await primeEpisodeSelection(owner)
    session.recordMessage(['m1', 'm2'], Date.now())
    const expiresAt = session.expiresAt
    vi.advanceTimersByTime(30_000)

    const { event: next, recallMsg } = withGroup({ ...createEvent('owner'), msg: '下一页' })
    next.reply.mockResolvedValueOnce({ message_id: 'm3' })
    await expect(dispatchWithContext(ToolsApp, next)).resolves.toBe(true)

    expect(renderPage).toHaveBeenCalledExactlyOnceWith(2)
    expect(next.reply).toHaveBeenCalledExactlyOnceWith(['poster-2'])
    expect(recallMsg.mock.calls).toEqual([['m1'], ['m2']])
    expect(session.lastMessage).toEqual({ ids: ['m3'], sentAt: Date.now() })
    expect(session.page).toBe(2)
    expect(session.expiresAt).toBe(expiresAt + 30_000)
    expect(session.busy).toBe(false)
    vi.advanceTimersByTime(100_000)
    expect(createApp(owner).getContext('kkkSelection')).toBe(next)
    expect(getEpisodeSession(session.token, session.scope)).toBe(session)
  })

  it('按钮 page:2：只为第 2 页渲染一次、撤回上一张、槽换到这次点击', async () => {
    vi.setSystemTime(1_000)
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session, renderPage } = await primeEpisodeSelection(owner, { mode: 'button' })
    session.recordMessage(['m1'], Date.now())
    const expiresAt = session.expiresAt
    vi.advanceTimersByTime(30_000)

    const { event: click, recallMsg } = withGroup(createButtonEvent('owner', `#kkk选集 ${session.token} page:2`))
    click.reply.mockResolvedValueOnce({ message_id: 'm2' })
    await expect(dispatchWithContext(ToolsApp, click)).resolves.toBe(true)

    expect(renderPage).toHaveBeenCalledExactlyOnceWith(2)
    expect(click.reply).toHaveBeenCalledTimes(1)
    expect(recallMsg).toHaveBeenCalledExactlyOnceWith('m1')
    expect(session.lastMessage).toEqual({ ids: ['m2'], sentAt: Date.now() })
    expect(session.page).toBe(2)
    expect(session.expiresAt).toBe(expiresAt + 30_000)
    expect(session.busy).toBe(false)
    expect(createApp(owner).getContext('kkkSelection')).toBe(click)
  })

  it('翻页返回无 ID 的成功对象：撤旧图、记录空 ID，页码和当前槽续期', async () => {
    vi.setSystemTime(1_000)
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner)
    session.recordMessage(['m1'], Date.now())
    const expiresAt = session.expiresAt
    vi.advanceTimersByTime(30_000)
    const { event: next, recallMsg } = withGroup({ ...createEvent('owner'), msg: '下一页' })
    next.reply.mockResolvedValueOnce({})
    reactionStates.clear()

    await expect(dispatchWithContext(ToolsApp, next)).resolves.toBe(true)

    expect(next.reply).toHaveBeenCalledExactlyOnceWith(['poster-2'])
    expect(recallMsg).toHaveBeenCalledExactlyOnceWith('m1')
    expect(session.lastMessage).toEqual({ ids: [], sentAt: 0 })
    expect([...reactionStates.values()]).toEqual([['queued', 'processing', 'succeeded']])
    expect(session.page).toBe(2)
    expect(session.expiresAt).toBe(expiresAt + 30_000)
    expect(session.busy).toBe(false)
    expect(createApp(owner).getContext('kkkSelection')).toBe(next)
    vi.advanceTimersByTime(expiresAt - Date.now() + 1)
    expect(getEpisodeSession(session.token, session.scope)).toBe(session)
    expect(createApp(owner).getContext('kkkSelection')).toBe(next)
  })

  it('同群两份按钮会话、槽指向 B：在 A 的旧海报上点 page:2 不重登 B 的槽、不续 B 的期', async () => {
    const firstLink = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session: a } = await primeEpisodeSelection(firstLink, { mode: 'button' })
    vi.advanceTimersByTime(10_000)
    const secondLink = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session: b } = await primeEpisodeSelection(secondLink, { mode: 'button' })
    expect(createApp(firstLink).getContext('kkkSelection')).toBe(secondLink)
    vi.advanceTimersByTime(10_000)
    const bExpiresAt = b.expiresAt

    const aExpiresAt = a.expiresAt
    const click = createButtonEvent('owner', `#kkk选集 ${a.token} page:2`)
    click.reply.mockResolvedValueOnce({ message_id: 'a-page-2' })
    await expect(dispatchWithContext(ToolsApp, click)).resolves.toBe(true)

    expect(a.page).toBe(2)
    expect(a.expiresAt).toBe(aExpiresAt + 20_000)
    expect(b.expiresAt).toBe(bExpiresAt)
    expect(createApp(firstLink).getContext('kkkSelection')).toBe(secondLink)
  })

  it('同群两份按钮会话、槽指向 B：A 翻页失败不撤旧、不提交，也不延长 B 的槽', async () => {
    vi.setSystemTime(1_000)
    const firstLink = createButtonEvent('owner', BILIBILI_LINK, { callback: false })
    const { session: a } = await primeEpisodeSelection(firstLink, { mode: 'button' })
    a.recordMessage(['m1'], Date.now())
    const previous = a.lastMessage
    const aExpiresAt = a.expiresAt
    const recordMessage = vi.spyOn(a, 'recordMessage')
    vi.advanceTimersByTime(10_000)
    const secondLink = createButtonEvent('owner', BILIBILI_LINK, { callback: false })
    const { session: b } = await primeEpisodeSelection(secondLink, { mode: 'button' })
    const bExpiresAt = b.expiresAt
    const slot = createApp(secondLink).getContext('kkkSelection')
    expect(slot).toBe(secondLink)
    vi.advanceTimersByTime(20_000)

    const { event: click, recallMsg } = withGroup(createButtonEvent('owner', `#kkk选集 ${a.token} page:2`))
    click.reply.mockResolvedValueOnce(false)
    await expect(dispatchWithContext(ToolsApp, click)).resolves.toBe(true)

    expect(click.reply).toHaveBeenCalledExactlyOnceWith(['poster-2'])
    expect.soft(recallMsg).not.toHaveBeenCalled()
    expect.soft(recordMessage).not.toHaveBeenCalled()
    expect.soft(a.lastMessage).toBe(previous)
    expect.soft(a.page).toBe(1)
    expect.soft(a.expiresAt).toBe(aExpiresAt)
    expect.soft(a.busy).toBe(false)
    expect.soft(b.page).toBe(1)
    expect.soft(b.expiresAt).toBe(bExpiresAt)
    expect.soft(createApp(secondLink).getContext('kkkSelection')).toBe(slot)

    vi.advanceTimersByTime(bExpiresAt - Date.now() + 1)
    expect.soft(getEpisodeSession(a.token, a.scope)).toBeUndefined()
    expect.soft(getEpisodeSession(b.token, b.scope)).toBeUndefined()
    expect.soft(createApp(secondLink).getContext('kkkSelection')).toBeUndefined()
  })

  it('翻页发送成功但撤回 reject：继续撤下一条，仍提交新图、页码和续期', async () => {
    vi.setSystemTime(1_000)
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner)
    session.recordMessage(['m1', 'm2'], Date.now())
    const expiresAt = session.expiresAt
    vi.advanceTimersByTime(30_000)
    const { event: next, recallMsg } = withGroup({ ...createEvent('owner'), msg: '下一页' })
    const error = new Error('recall failed')
    next.reply.mockResolvedValueOnce({ message_id: 'm3' })
    recallMsg.mockRejectedValueOnce(error)
    vi.mocked(logger.debug).mockClear()

    await expect(dispatchWithContext(ToolsApp, next)).resolves.toBe(true)

    expect(next.reply).toHaveBeenCalledExactlyOnceWith(['poster-2'])
    expect(recallMsg).toHaveBeenCalledTimes(2)
    expect(recallMsg).toHaveBeenNthCalledWith(1, 'm1')
    expect(recallMsg).toHaveBeenNthCalledWith(2, 'm2')
    expect(logger.debug).toHaveBeenCalledExactlyOnceWith('[选集] 撤回上一张海报失败: Error: recall failed')
    expect(session.lastMessage).toEqual({ ids: ['m3'], sentAt: Date.now() })
    expect(session.page).toBe(2)
    expect(session.expiresAt).toBe(expiresAt + 30_000)
    expect(createApp(owner).getContext('kkkSelection')).toBe(next)
    expect(session.busy).toBe(false)
  })

  it('撤回决策线：上一张发出 110 001 ms 不撤回，110 000 ms 撤回', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner)
    session.recordMessage(['late'], Date.now())
    vi.advanceTimersByTime(110_001)
    const { event: first, recallMsg: lateRecall } = withGroup({ ...createEvent('owner'), msg: '下一页' })
    first.reply.mockResolvedValueOnce({ message_id: 'page-2' })
    await dispatchWithContext(ToolsApp, first)
    expect(lateRecall).not.toHaveBeenCalled()

    session.recordMessage(['onTime'], Date.now())
    vi.advanceTimersByTime(110_000)
    const { event: second, recallMsg: onTimeRecall } = withGroup({ ...createEvent('owner'), msg: '上一页' })
    second.reply.mockResolvedValueOnce({ message_id: 'page-1' })
    await dispatchWithContext(ToolsApp, second)
    expect(onTimeRecall).toHaveBeenCalledExactlyOnceWith('onTime')
  })

  it('页码越界：文字「第9页」与按钮 page:9 都回范围提示，不续期', async () => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session, renderPage } = await primeEpisodeSelection(owner, { mode: 'button' })
    vi.advanceTimersByTime(60_000)

    const text = { ...createButtonEvent('owner', '第9页', { callback: false }), msg: '第9页' }
    await expect(dispatchWithContext(ToolsApp, text)).resolves.toBe(true)
    const click = createButtonEvent('owner', `#kkk选集 ${session.token} page:9`)
    await expect(dispatchWithContext(ToolsApp, click)).resolves.toBe(true)

    expect(text.reply).toHaveBeenCalledExactlyOnceWith('页码超出范围，请发送 1-3 之间的页码')
    expect(click.reply).toHaveBeenCalledExactlyOnceWith('页码超出范围，请发送 1-3 之间的页码')
    expect(renderPage).not.toHaveBeenCalled()
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)
    vi.advanceTimersByTime(60_000)
    expect(getEpisodeSession(session.token, session.scope)).toBeUndefined()
    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
  })

  it('翻页渲染中再发「下一页」：吞掉，只渲染一次', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session, renderPage } = await primeEpisodeSelection(owner)
    const called = createDeferred<void>()
    const gate = createDeferred<unknown[]>()
    renderPage.mockImplementationOnce(async () => {
      called.resolve()
      return await gate.promise
    })

    const { event: next } = withGroup({ ...createEvent('owner'), msg: '下一页' })
    next.reply.mockResolvedValueOnce({ message_id: 'page-2' })
    const flipping = dispatchWithContext(ToolsApp, next)
    try {
      await Promise.race([called.promise, flipping])
      expect(session.busy).toBe(true)
      await expect(dispatchWithContext(ToolsApp, withGroup({ ...createEvent('owner'), msg: '下一页' }).event)).resolves.toBe(true)
      gate.resolve(['poster-2'])
      await expect(flipping).resolves.toBe(true)

      expect(renderPage).toHaveBeenCalledTimes(1)
      expect(session.page).toBe(2)
    } finally {
      called.resolve()
      gate.resolve(['poster-2'])
      await flipping
      renderPage.mockReset()
      next.reply.mockReset()
    }
  })

  it('翻页等待期间会话被选掉：页码不变、不续期', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session, renderPage } = await primeEpisodeSelection(owner)
    const called = createDeferred<void>()
    const gate = createDeferred<unknown[]>()
    renderPage.mockImplementationOnce(async () => {
      called.resolve()
      return await gate.promise
    })

    const { event: next } = withGroup({ ...createEvent('owner'), msg: '下一页' })
    next.reply.mockResolvedValueOnce({ message_id: 'page-2' })
    const flipping = dispatchWithContext(ToolsApp, next)
    try {
      await Promise.race([called.promise, flipping])
      expect(renderPage).toHaveBeenCalledExactlyOnceWith(2)
      expect(next.reply).not.toHaveBeenCalled()
      await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '第3集' })).resolves.toBe(true)
      gate.resolve(['poster-2'])
      await expect(flipping).resolves.toBe(true)

      expect(session.page).toBe(1)
      expect(session.posters.size).toBe(0)
      expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
    } finally {
      called.resolve()
      gate.resolve(['poster-2'])
      await flipping
      renderPage.mockReset()
      next.reply.mockReset()
    }
  })

  it.each([
    { resultName: '成功', result: { message_id: 'm2' }, recalls: 1 },
    { resultName: '失败', result: false, recalls: 0 }
  ])('reply 等待期间会话被选掉，随后发送$resultName：不提交、不续期、不重登', async ({ result, recalls }) => {
    vi.setSystemTime(1_000)
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session, renderPage } = await primeEpisodeSelection(owner)
    session.recordMessage(['m1'], Date.now())
    const previous = session.lastMessage
    const expiresAt = session.expiresAt
    const recordMessage = vi.spyOn(session, 'recordMessage')
    vi.advanceTimersByTime(30_000)
    const { event: next, recallMsg } = withGroup({ ...createEvent('owner'), msg: '下一页' })
    const called = createDeferred<void>()
    const gate = createDeferred<unknown>()
    next.reply.mockImplementationOnce(async () => {
      called.resolve()
      return await gate.promise
    })

    const flipping = dispatchWithContext(ToolsApp, next)
    try {
      await Promise.race([called.promise, flipping])
      expect(next.reply).toHaveBeenCalledExactlyOnceWith(['poster-2'])
      expect(renderPage).toHaveBeenCalledExactlyOnceWith(2)
      expect(session.busy).toBe(true)
      expect(recallMsg).not.toHaveBeenCalled()
      await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '第3集' })).resolves.toBe(true)
      expect(session.ended).toBe(true)
      expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
      expect(recallMsg).not.toHaveBeenCalled()

      gate.resolve(result)
      await expect(flipping).resolves.toBe(true)

      expect.soft(recallMsg).toHaveBeenCalledTimes(recalls)
      if (recalls) expect(recallMsg).toHaveBeenCalledExactlyOnceWith('m1')
      expect.soft(recordMessage).not.toHaveBeenCalled()
      expect.soft(session.lastMessage).toBe(previous)
      expect.soft(session.page).toBe(1)
      expect.soft(session.expiresAt).toBe(expiresAt)
      expect.soft(session.busy).toBe(false)
      expect.soft(getEpisodeSession(session.token, session.scope)).toBeUndefined()
      expect.soft(createApp(owner).getContext('kkkSelection')).toBeUndefined()
    } finally {
      called.resolve()
      gate.resolve(result)
      await flipping
      next.reply.mockReset()
    }
  })

  it('翻页时渲染抛错：记一条 error、busy 复位、吞掉消息', async () => {
    vi.setSystemTime(1_000)
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session, renderPage } = await primeEpisodeSelection(owner)
    session.recordMessage(['m1'], Date.now())
    const previous = session.lastMessage
    const expiresAt = session.expiresAt
    const slot = createApp(owner).getContext('kkkSelection')
    const recordMessage = vi.spyOn(session, 'recordMessage')
    vi.advanceTimersByTime(30_000)
    const { event: next, recallMsg } = withGroup({ ...createEvent('owner'), msg: '下一页' })
    renderPage.mockRejectedValueOnce(new Error('截图失败'))
    vi.mocked(logger.error).mockClear()

    await expect(dispatchWithContext(ToolsApp, next)).resolves.toBe(true)

    expect(vi.mocked(logger.error).mock.calls.filter(call => call[0] === '[选集] 翻页失败')).toHaveLength(1)
    expect(renderPage).toHaveBeenCalledExactlyOnceWith(2)
    expect(next.reply).not.toHaveBeenCalled()
    expect(recallMsg).not.toHaveBeenCalled()
    expect(recordMessage).not.toHaveBeenCalled()
    expect(session.lastMessage).toBe(previous)
    expect(session.expiresAt).toBe(expiresAt)
    expect(createApp(owner).getContext('kkkSelection')).toBe(slot)
    expect(session.busy).toBe(false)
    expect(session.page).toBe(1)
  })
  it('「第99集」回不在剧集里、不 finish；「哈哈」放行、不 finish', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner)
    bilibiliResourcesMock.mockClear()

    const missing = { ...createEvent('owner'), msg: '第99集' }
    await expect(dispatchWithContext(ToolsApp, missing)).resolves.toBe(true)
    expect(missing.reply).toHaveBeenCalledExactlyOnceWith('第99集不在可解析的剧集里，请重新选择')
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '哈哈' })).resolves.toBe('continue')
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)
    expect(bilibiliResourcesMock).not.toHaveBeenCalled()
  })

  it('文字路径的发起人比对：槽是发起人的、this.e 换成同群旁人的「第3集」→ continue，会话不动', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner)
    bilibiliResourcesMock.mockClear()
    const bystander = { ...createEvent('bystander'), msg: '第3集' }

    // 正常派发按 user 分键走不到这里，所以直接调 handler
    await expect(createApp(bystander).kkkSelection(owner as never)).resolves.toBe('continue')

    expect(bystander.reply).not.toHaveBeenCalled()
    expect(bilibiliResourcesMock).not.toHaveBeenCalled()
    expect(getEpisodeSession(session.token, session.scope)).toBe(session)
  })

  it('toCallback=false：按钮数据作为普通群消息发来，与回调形态一样选中；没槽的人发同一串宿主不派', async () => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner, { mode: 'button' })
    bilibiliResourcesMock.mockClear()

    const stranger = createButtonEvent('stranger', `#kkk选集 ${session.token} 3`, { callback: false })
    await expect(dispatchWithContext(ToolsApp, stranger)).resolves.toBeUndefined()
    await expect(dispatchWithContext(ToolsApp, createButtonEvent('owner', `#kkk选集 ${session.token} 3`, { callback: false }))).resolves.toBe(true)

    expect(bilibiliResourcesMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ Episode: '3' }),
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
  })

  it('点到没登记番剧来源的会话：吞掉、记一条 debug、不解析', async () => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner, { mode: 'button' })
    const { session: orphan } = createSelectionSession(owner, { mode: 'button' })
    bilibiliResourcesMock.mockClear()
    vi.mocked(logger.debug).mockClear()

    await expect(dispatchWithContext(ToolsApp, createButtonEvent('owner', `#kkk选集 ${orphan.token} 3`))).resolves.toBe(true)

    expect(vi.mocked(logger.debug).mock.calls.filter(call => String(call[0]).includes('没有登记番剧来源'))).toHaveLength(1)
    expect(bilibiliResourcesMock).not.toHaveBeenCalled()
  })

  it('抖音合集选中：先回带 label 的进度，再按 aweme_id 解析；没有 label 用会话标题', async () => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner, { mode: 'button' })
    const { session: labelled } = createSelectionSession(owner, {
      mode: 'button',
      platform: 'douyin-mix',
      episodes: [{ episode: 3, target: 'aweme-3', label: '  第 3 集\n标题 ' }]
    })
    const { session: bare } = createSelectionSession(owner, {
      mode: 'button',
      platform: 'douyin-mix',
      title: '合集标题',
      episodes: [{ episode: 2, target: 'aweme-2' }]
    })
    douyinResourcesMock.mockClear()

    const first = createButtonEvent('owner', `#kkk选集 ${labelled.token} 3`)
    await expect(dispatchWithContext(ToolsApp, first)).resolves.toBe(true)
    expect(first.reply).toHaveBeenCalledWith('收到请求，第3集\n第 3 集 标题\n正在解析中')
    expect(douyinResourcesMock).toHaveBeenLastCalledWith(
      { type: 'one_work', aweme_id: 'aweme-3' },
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )

    const second = createButtonEvent('owner', `#kkk选集 ${bare.token} 2`)
    await expect(dispatchWithContext(ToolsApp, second)).resolves.toBe(true)
    expect(second.reply).toHaveBeenCalledWith('收到请求，第2集\n合集标题\n正在解析中')
    expect(douyinResourcesMock).toHaveBeenLastCalledWith(
      { type: 'one_work', aweme_id: 'aweme-2' },
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
  })

  it('抖音合集首解析：按 user 设一次 120 秒静默上下文、不记统计；发「第3集」走 one_work 并记一次统计', async () => {
    const setContext = vi.spyOn(PluginContextDouble.prototype, 'setContext')
    // 直接调 _douyin 而不经 dispatchLinks：协调器那条路会在 submit 外再登记一次上下文
    const owner = { ...createEvent('owner'), msg: 'https://www.douyin.com/collection/7620377442435205166' }
    const { session } = createSelectionSession(owner, { platform: 'douyin-mix', title: '测试合集' })
    getDouyinIDMock.mockResolvedValueOnce(parseSucceeded({ type: 'mix_work', mix_id: '7620377442435205166' }))
    douyinResourcesMock.mockResolvedValueOnce(parseSucceeded(session))
    await createApp(owner)._douyin(owner)

    expect(setContext).toHaveBeenCalledExactlyOnceWith('kkkSelection', false, 120, '')
    expect(recordParseMock).not.toHaveBeenCalled()
    setContext.mockRestore()

    const pick = { ...createEvent('owner'), msg: '第3集' }
    await expect(dispatchWithContext(ToolsApp, pick)).resolves.toBe(true)
    expect(pick.reply).toHaveBeenCalledWith('收到请求，第3集\n测试合集\n正在解析中')
    expect(douyinResourcesMock).toHaveBeenLastCalledWith(
      { type: 'one_work', aweme_id: '1003' },
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
    expect(recordParseMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    [true, [false, true]],
    [false, [false, false]]
  ] as const)('番剧会话 forceBurnDanmaku=%s：B站解析器构造序列的烧弹幕标记是 %j', async (burn, expected) => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner, { forceBurnDanmaku: burn })

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '第3集' })).resolves.toBe(true)

    expect(vi.mocked(parserConstructors.bilibili).mock.calls.map(call => call[2]?.forceBurnDanmaku)).toEqual(expected)
  })

  it.each([
    [true, [true]],
    [false, [false]]
  ] as const)('抖音合集会话 forceBurnDanmaku=%s：抖音解析器构造序列的烧弹幕标记是 %j', async (burn, expected) => {
    const owner = { ...createButtonEvent('owner', BILIBILI_LINK, { callback: false }), msg: BILIBILI_LINK }
    await primeEpisodeSelection(owner, { mode: 'button' })
    const { session } = createSelectionSession(owner, { mode: 'button', platform: 'douyin-mix', forceBurnDanmaku: burn })

    await expect(dispatchWithContext(ToolsApp, createButtonEvent('owner', `#kkk选集 ${session.token} 3`))).resolves.toBe(true)

    expect(douyinResourcesMock).toHaveBeenLastCalledWith(
      { type: 'one_work', aweme_id: '1003' },
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
    expect(vi.mocked(parserConstructors.douyin).mock.calls.map(call => call[2]?.forceBurnDanmaku)).toEqual(expected)
  })

  it.each([
    ['bilibili', 'text', 'B站解析未开启'],
    ['bilibili', 'button', 'B站解析未开启'],
    ['douyin-mix', 'text', '抖音解析未开启'],
    ['douyin-mix', 'button', '抖音解析未开启']
  ] as const)('%s 会话 %s 路径选集时平台开关已关：回「%s」、不解析、会话结束', async (platform, mode, expected) => {
    const link = platform === 'bilibili' ? BILIBILI_LINK : 'https://www.douyin.com/collection/7620377442435205166'
    const owner = mode === 'button'
      ? { ...createButtonEvent('owner', link, { callback: false }), msg: link }
      : { ...createEvent('owner'), msg: link }
    let session
    if (platform === 'bilibili') {
      session = (await primeEpisodeSelection(owner, { mode })).session
    } else {
      session = createSelectionSession(owner, { mode, platform, title: '测试合集' }).session
      getDouyinIDMock.mockResolvedValueOnce(parseSucceeded({ type: 'mix_work', mix_id: '7620377442435205166' }))
      douyinResourcesMock.mockResolvedValueOnce(parseSucceeded(session))
      await createApp(owner)._douyin(owner)
    }
    bilibiliResourcesMock.mockClear()
    douyinResourcesMock.mockClear()
    const switchKey = platform === 'bilibili' ? 'bilibili' : 'douyin'
    config[switchKey].switch = false
    try {
      const pick = mode === 'button'
        ? createButtonEvent('owner', `#kkk选集 ${session.token} 3`)
        : { ...createEvent('owner'), msg: '第3集' }
      await expect(dispatchWithContext(ToolsApp, pick)).resolves.toBe(true)

      expect(pick.reply).toHaveBeenCalledExactlyOnceWith(expected)
      expect(bilibiliResourcesMock).not.toHaveBeenCalled()
      expect(douyinResourcesMock).not.toHaveBeenCalled()
      expect(getEpisodeSession(session.token, session.scope)).toBeUndefined()
      expect(createApp(owner).getContext('kkkSelection')).toBe(mode === 'button' ? owner : undefined)
    } finally {
      config[switchKey].switch = true
    }
  })

  it('平台开关已关时选不存在的集号：照上游先回集号不在，会话留着', async () => {
    const owner = { ...createEvent('owner'), msg: BILIBILI_LINK }
    const { session } = await primeEpisodeSelection(owner)
    bilibiliResourcesMock.mockClear()
    config.bilibili.switch = false
    try {
      const pick = { ...createEvent('owner'), msg: '第99集' }
      await expect(dispatchWithContext(ToolsApp, pick)).resolves.toBe(true)

      expect(pick.reply).toHaveBeenCalledExactlyOnceWith('第99集不在可解析的剧集里，请重新选择')
      expect(bilibiliResourcesMock).not.toHaveBeenCalled()
      expect(getEpisodeSession(session.token, session.scope)).toBe(session)
    } finally {
      config.bilibili.switch = true
    }
  })
})

describe('kkkTools douyin work selection', () => {
  const HOME_LINK = 'https://www.douyin.com/user/aaa'
  const primeSelection = async (owner: ReturnType<typeof createEvent>, awemeIds: string[], options?: { forceBurnDanmaku?: boolean }): Promise<void> => {
    getDouyinIDMock.mockResolvedValue(parseSucceeded({ type: 'user_dynamic', sec_uid: 'aaa' }))
    douyinResourcesMock.mockResolvedValueOnce(parseSucceeded({
      type: 'douyin_user_selection',
      timeoutSeconds: 30,
      videos: awemeIds.map(aweme_id => ({ aweme_id }))
    }))
    await createApp(owner)._douyin(owner, options)
  }

  it('回序号命中：finish 上下文并按真实 aweme_id 解析', async () => {
    const owner = { ...createEvent('owner'), msg: HOME_LINK }
    await primeSelection(owner, ['111', '222'])
    douyinResourcesMock.mockClear()

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '#2' })).resolves.toBe(true)

    expect(douyinResourcesMock).toHaveBeenCalledWith(
      { type: 'one_work', aweme_id: '222' },
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
  })

  it('序号越界：回提示、吞掉消息、待选集留着', async () => {
    const owner = { ...createEvent('owner'), msg: HOME_LINK }
    await primeSelection(owner, ['111', '222'])
    douyinResourcesMock.mockClear()
    const pick = { ...createEvent('owner'), msg: '5' }

    await expect(dispatchWithContext(ToolsApp, pick)).resolves.toBe(true)

    expect(pick.reply).toHaveBeenCalledWith('请输入 1~2 之间的序号')
    expect(douyinResourcesMock).not.toHaveBeenCalled()
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)
  })

  it('超时按 parse 给的秒数静默清掉', async () => {
    const owner = { ...createEvent('owner'), msg: HOME_LINK }
    await primeSelection(owner, ['111'])

    vi.advanceTimersByTime(30_000)

    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()
    expect(owner.reply).not.toHaveBeenCalled()
    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '1' })).resolves.toBeUndefined()
  })

  it.each([
    ['#弹幕解析 首解析', { forceBurnDanmaku: true }, [true, true]],
    ['不传 options', undefined, [false, false]]
  ] as const)('%s：回 #2 时抖音解析器构造序列的烧弹幕标记照首解析', async (_name, options, expected) => {
    const owner = { ...createEvent('owner'), msg: HOME_LINK }
    await primeSelection(owner, ['111', '222'], options)

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('owner'), msg: '#2' })).resolves.toBe(true)

    expect(douyinResourcesMock).toHaveBeenLastCalledWith(
      { type: 'one_work', aweme_id: '222' },
      { signal: expect.any(AbortSignal), registerDeadline: expect.any(Function) }
    )
    expect(vi.mocked(parserConstructors.douyin).mock.calls.map(call => call[2]?.forceBurnDanmaku)).toEqual(expected)
  })
})

/**
 * 真实样本链接的回归。
 *
 * 网关正则、URL 抽取正则、ID 提取三段都在同一条链路上，任一段漏掉直播间链接的形状
 * 都会表现成「发了链接机器人不吭声」，而单测只看其中一段是查不出来的。
 */
describe('kkkTools 直播间链接样本', () => {
  // 路由正则改成从注册表生成后已是「host 出现在正文里就命中」，子域一概不问，
  // 所以这里不再是当年那条子域枚举（www|v|jx|jingxuan|m|live）的回归。
  // 留着两条子域样本是因为 tools-routing 的注册表循环只跑裸 host 与 `www.`：
  // 实测把正则收紧成 `^https?://(?:www\.)?host/` 时那 8 条循环用例一条都不报，
  // 而 live. / v. 这两条会报。reflow 那条已被循环覆盖（webcast.amemv.com 本身就是注册 host），故删去。
  it('抖音网关放行任意子域的直播间长链与短链', () => {
    const { reg } = findRule('douyin')

    expect(reg.test('https://live.douyin.com/26139686')).toBe(true)
    // 短链本来就能过网关，断点在重定向解析之后
    expect(reg.test('https://v.douyin.com/McTw78sT5g0/')).toBe(true)
  })

  it('抖音直播间长链带 query 时仍能抽出 URL 交给 ID 解析器', async () => {
    const event = { ...createEvent('user-live'), msg: '快来看 https://live.douyin.com/26139686?unique_k=2333 复制打开抖音' }

    await new ToolsApp()._douyin(event)

    expect(getDouyinIDMock).toHaveBeenCalledWith('https://live.douyin.com/26139686?unique_k=2333')
    expect(douyinResourcesMock).toHaveBeenCalledTimes(1)
  })

  it('B站网关放行直播间链接，且清洗后保留完整地址', async () => {
    expect(findRule('bilibili').reg.test('https://live.bilibili.com/26139686?unique_k=2333')).toBe(true)

    const event = { ...createEvent('user-bili'), msg: '看直播 https://live.bilibili.com/26139686?unique_k=2333 来呀' }
    await new ToolsApp()._bilibili(event)

    expect(getBilibiliIDMock).toHaveBeenCalledWith('https://live.bilibili.com/26139686?unique_k=2333')
  })
})

/**
 * `#kkk录直播` 的正文含平台链接，平台正则又不锚定；录直播规则要排在平台规则前，避免先按普通链接处理。
 * 宿主 fa0a404 的 `lib/plugins/loader.js:300-320` 按 `rule[]` 顺序试匹配，handler 返回 false 时仍继续派发。
 */
describe('kkkTools 录直播规则', () => {
  it('规则排在所有平台规则之前，否则命令会被平台链接规则先吃掉', () => {
    const record = findRule('recordLive')

    expect(record.index).toBe(0)
    expect(record.index).toBeLessThan(findRule('douyin').index)
    expect(record.index).toBeLessThan(findRule('bilibili').index)
  })

  it('带不带 # 都认，井号后不留空格也认', () => {
    const { reg } = findRule('recordLive')

    expect(reg.test('#kkk录直播 https://live.douyin.com/26139686')).toBe(true)
    expect(reg.test('kkk录直播 https://live.bilibili.com/1017')).toBe(true)
    expect(reg.test('#kkk录直播https://live.douyin.com/26139686')).toBe(true)
  })

  it('只吃行首：正文里带这几个字的别家命令不会被截走', () => {
    const { reg } = findRule('recordLive')

    // 少了 `^` 的后果不是「多解析一次」，而是别的插件的命令被本 app 抢走并回错话
    expect(reg.test('帮我 #kkk录直播 一下')).toBe(false)
    expect(reg.test('这个功能叫 kkk录直播')).toBe(false)
  })

  it('关键字后紧跟汉字的更长命令不算本命令', () => {
    const { reg } = findRule('recordLive')

    // `prefix` 那条规则就是在这个形状上真实翻过车（`#kkk解析` 吃掉 `#kkk解析统计`）
    expect(reg.test('#kkk录直播列表')).toBe(false)
    expect(reg.test('#kkk录直播设置')).toBe(false)
  })

  it('裸链接不会被本规则截走，仍然走平台解析', () => {
    expect(findRule('recordLive').reg.test('https://live.douyin.com/26139686')).toBe(false)
    expect(findRule('douyin').reg.test('https://live.douyin.com/26139686')).toBe(true)
  })
})

describe('kkkTools 录直播派发', () => {
  it('抖音直播间链接按 douyin 平台录，URL 已剥掉末尾标点', async () => {
    const event = { ...createEvent('user-rec'), msg: '#kkk录直播 https://live.douyin.com/26139686。' }

    await expect(new ToolsApp().recordLive(event)).resolves.toBe(true)

    expect(recordLiveRoomMock).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'user-rec' }),
      'douyin',
      'https://live.douyin.com/26139686'
    )
  })

  it('B站直播间链接按 bilibili 平台录', async () => {
    const event = { ...createEvent('user-rec'), msg: '#kkk录直播 https://live.bilibili.com/1017' }

    await new ToolsApp().recordLive(event)

    expect(recordLiveRoomMock).toHaveBeenCalledWith(
      expect.anything(),
      'bilibili',
      'https://live.bilibili.com/1017'
    )
  })

  it('总开关关掉时照常认出 B站直播间：录直播是显式命令，只看平台开关', async () => {
    config.app.videoTool = false
    try {
      const event = { ...createEvent('user-rec'), msg: '#kkk录直播 https://live.bilibili.com/1017' }

      await expect(new ToolsApp().recordLive(event)).resolves.toBe(true)

      expect(recordLiveRoomMock).toHaveBeenCalledWith(
        expect.anything(),
        'bilibili',
        'https://live.bilibili.com/1017'
      )
      expect(event.reply).not.toHaveBeenCalled()
    } finally {
      config.app.videoTool = true
    }
  })

  it('没带链接时明确要链接，不进队列', async () => {
    const event = { ...createEvent('user-rec'), msg: '#kkk录直播' }

    await expect(new ToolsApp().recordLive(event)).resolves.toBe(true)

    expect(event.reply).toHaveBeenCalledWith('要在 #kkk录直播 后面带上抖音或B站的直播间链接')
    expect(recordLiveRoomMock).not.toHaveBeenCalled()
  })

  it.each([
    ['快手', 'https://v.kuaishou.com/abc'],
    ['非平台域名', 'https://example.com/live/1']
  ])('%s 链接一律拒掉：能触发规则但录不了的必须说清楚', async (_label, url) => {
    const event = { ...createEvent('user-rec'), msg: `#kkk录直播 ${url}` }

    await expect(new ToolsApp().recordLive(event)).resolves.toBe(true)

    expect(event.reply).toHaveBeenCalledWith('只能录抖音和B站的直播间，且对应平台的解析开关要开着')
    expect(recordLiveRoomMock).not.toHaveBeenCalled()
  })

  it('录制没成也返回 true —— 返回 false 在宿主那边是「继续往后派」', async () => {
    recordLiveRoomMock.mockResolvedValue(false)
    const event = { ...createEvent('user-rec'), msg: '#kkk录直播 https://live.douyin.com/26139686' }

    await expect(new ToolsApp().recordLive(event)).resolves.toBe(true)
    expect(recordLiveRoomMock).toHaveBeenCalledTimes(1)
  })
})

/**
 * 解析统计埋点。
 *
 * 判据一律落在 `recordParse` 的调用次数与入参上：埋点整段包在 try/catch 里，
 * 只断言「没抛错」连替身漏导出都发现不了。
 */
describe('kkkTools 解析统计埋点', () => {
  const DOUYIN_WORK_LINK = 'https://www.douyin.com/video/7112233445566778899'
  const DOUYIN_HOME_LINK = 'https://www.douyin.com/user/aaa'
  const BILIBILI_LINK = 'https://www.bilibili.com/video/BV1234567890'
  const XIAOHONGSHU_LINK = 'https://www.xiaohongshu.com/explore/abc123'
  const RAW_PLAY_LINK = 'https://aweme.snssdk.com/aweme/v1/play/?video_id=raw-1'

  // 冻住的假时钟上 `Date.now() - startedAt` 恒为 0，startedAt 挪到 parse 之后也照样是 0；
  // 让 parse 替身自己推进时钟，durationMs 才真的钉住了计时起点。
  const parseAfter = (elapsedMs: number, value?: unknown) => async () => {
    vi.advanceTimersByTime(elapsedMs)
    return parseSucceeded(value)
  }

  /** recordParse 的第 4 个参数就是 options，键在不在是「NaN 守卫」那条的判据 */
  const recordedOptions = (index = 0): Record<string, unknown> => recordParseMock.mock.calls[index]?.[3]

  beforeEach(() => {
    getStatisticsDBMock.mockResolvedValue({
      recordParse: recordParseMock,
      recordMediaMetrics: recordMediaMetricsMock
    })
  })

  it('抖音正常分支记一次，workType 取自解析器实例', async () => {
    workTypeRefs.douyin = 'video'
    getDouyinIDMock.mockResolvedValue(parseSucceeded({ type: 'one_work', aweme_id: '7112233445566778899' }))
    douyinResourcesMock.mockImplementation(parseAfter(1234))
    const event = { ...createEvent('user-dy'), msg: DOUYIN_WORK_LINK }

    await new ToolsApp()._douyin(event)

    expect(recordParseMock).toHaveBeenCalledTimes(1)
    expect(recordParseMock).toHaveBeenCalledWith(
      'group-1', 'user-dy', 'douyin', { workType: 'video', durationMs: 1234 }
    )
  })

  it('成功计时包含 getid 的短链还原耗时，解析器只收到原始作品值', async () => {
    getDouyinIDMock.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(800)
      return parseSucceeded({ type: 'one_work', aweme_id: '7112233445566778899' })
    })
    douyinResourcesMock.mockImplementation(parseAfter(200))
    const event = { ...createEvent('user-getid-time'), msg: DOUYIN_WORK_LINK }

    await new ToolsApp()._douyin(event)

    expect(getDouyinIDMock).toHaveBeenCalledExactlyOnceWith(DOUYIN_WORK_LINK)
    expect(douyinResourcesMock).toHaveBeenCalledExactlyOnceWith({ type: 'one_work', aweme_id: '7112233445566778899' }, undefined)
    expect(recordParseMock).toHaveBeenCalledExactlyOnceWith(
      'group-1', 'user-getid-time', 'douyin', { workType: undefined, durationMs: 1000 }
    )
  })

  it('B站解析记一次', async () => {
    workTypeRefs.bilibili = 'bangumi'
    bilibiliResourcesMock.mockImplementation(parseAfter(2222))
    const event = { ...createEvent('user-bili'), msg: BILIBILI_LINK }

    await new ToolsApp()._bilibili(event)

    expect(recordParseMock).toHaveBeenCalledTimes(1)
    expect(recordParseMock).toHaveBeenCalledWith(
      'group-1', 'user-bili', 'bilibili', { workType: 'bangumi', durationMs: 2222 }
    )
  })

  it('快手解析记一次', async () => {
    workTypeRefs.kuaishou = 'video'
    kuaishouActionMock.mockImplementation(parseAfter(333))
    const event = createEvent('user-ks')

    await new ToolsApp()._kuaishou(event)

    expect(recordParseMock).toHaveBeenCalledTimes(1)
    expect(recordParseMock).toHaveBeenCalledWith(
      'group-1', 'user-ks', 'kuaishou', { workType: 'video', durationMs: 333 }
    )
  })

  it('小红书解析记一次', async () => {
    workTypeRefs.xiaohongshu = 'gallery'
    xiaohongshuResourcesMock.mockImplementation(parseAfter(444))
    const event = { ...createEvent('user-xhs'), msg: XIAOHONGSHU_LINK }

    await new ToolsApp()._xiaohongshu(event)

    expect(recordParseMock).toHaveBeenCalledTimes(1)
    expect(recordParseMock).toHaveBeenCalledWith(
      'group-1', 'user-xhs', 'xiaohongshu', { workType: 'gallery', durationMs: 444 }
    )
  })

  it('主页待选集分支也记一次：卡片已经发出去了，不能等用户选完才算解析', async () => {
    workTypeRefs.douyin = 'dynamic'
    getDouyinIDMock.mockResolvedValue(parseSucceeded({ type: 'user_dynamic', sec_uid: 'aaa' }))
    douyinResourcesMock.mockImplementation(parseAfter(555, {
      type: 'douyin_user_selection',
      timeoutSeconds: 30,
      videos: [{ aweme_id: '111' }, { aweme_id: '222' }]
    }))
    const owner = { ...createEvent('owner'), msg: DOUYIN_HOME_LINK }

    await createApp(owner)._douyin(owner)

    expect(recordParseMock).toHaveBeenCalledTimes(1)
    expect(recordParseMock).toHaveBeenCalledWith(
      'group-1', 'owner', 'douyin', { workType: 'dynamic', durationMs: 555 }
    )
  })

  it('抖音直链没有解析器实例可读，workType 硬写成 video', async () => {
    downloadVideoMock.mockImplementation(async () => { vi.advanceTimersByTime(4321) })
    const event = { ...createEvent('user-raw'), msg: RAW_PLAY_LINK }

    await expect(new ToolsApp().douyin(event)).resolves.toBe(true)

    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    expect(recordParseMock).toHaveBeenCalledTimes(1)
    expect(recordParseMock).toHaveBeenCalledWith(
      'group-1', 'user-raw', 'douyin', { workType: 'video', durationMs: 4321 }
    )
  })

  it('算出来的耗时是 NaN 时整个键都不写，解析次数照记', async () => {
    workTypeRefs.kuaishou = 'video'
    // `_kuaishou` 的第一次 Date.now() 就是 startedAt，NaN 减出来还是 NaN
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(NaN)
    const event = createEvent('user-ks')

    await new ToolsApp()._kuaishou(event)
    nowSpy.mockRestore()

    expect(recordParseMock).toHaveBeenCalledTimes(1)
    expect(recordedOptions()).not.toHaveProperty('durationMs')
    expect(recordedOptions()).toStrictEqual({ workType: 'video' })
  })

  it('取不到 workType 也照记一次：形态维度落空，但总次数要累计', async () => {
    kuaishouActionMock.mockImplementation(parseAfter(900))
    const event = createEvent('user-ks')

    await new ToolsApp()._kuaishou(event)

    expect(recordParseMock).toHaveBeenCalledTimes(1)
    expect(recordedOptions()).toStrictEqual({ workType: undefined, durationMs: 900 })
  })

  it('没解析出内容就不记：那一条既没发卡片也不该进统计', async () => {
    kuaishouActionMock.mockResolvedValue({ outcome: 'unresolved', reason: '快手作品状态不支持解析: 2' })
    const event = createEvent('user-ks')

    await new ToolsApp()._kuaishou(event)

    expect(recordParseMock).not.toHaveBeenCalled()
  })
})

/**
 * 纯图消息到不了 imageQrCode：宿主 dealEvent 把图片段放进 `e.img`、不拼进 `e.msg`。
 * 想扫自己刚发的图，就得带上 `#解析` 走 prefix，图在字前、字在图前都由真的 getReplyMessage 从当前消息里扫出来。
 */
describe('kkkTools「#解析」带图', () => {
  const QR_LINK = 'https://www.bilibili.com/video/BV1xx411c7mD'
  const IMAGE_URL = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=qr-image'
  const IMAGE_BYTES = Buffer.from('qr-image-bytes')
  // 照 OneBotv11 适配器 parseMsg 摊平后的形状：data 已经铺到段上，file 是协议端给的文件名而不是本机路径
  const imageSegment = { type: 'image', file: 'C0FFEE0123456789.jpg', url: IMAGE_URL }

  beforeEach(() => {
    getReplyMessageMock.mockClear()
    hasQuoteSignalMock.mockClear()
    qrScanMock.mockClear()
    imageFetchMock.mockClear()
    getReplyMessageMock.mockImplementation(async event => await hostCommon.getReplyMessage(event))
    hasQuoteSignalMock.mockImplementation(event => hostCommon.hasQuoteSignal(event))
    imageFetchMock.mockResolvedValue(IMAGE_BYTES)
    qrScanMock.mockResolvedValue(QR_LINK)
  })

  afterEach(() => {
    getReplyMessageMock.mockReset()
    hasQuoteSignalMock.mockReset()
    imageFetchMock.mockReset()
    qrScanMock.mockReset()
  })

  it('图在前：扫出二维码里的链接并交给对应平台解析', async () => {
    const event = { ...createEvent('user-qr'), msg: '#解析', message: [imageSegment, { type: 'text', text: '#解析' }] }

    await expect(createApp(event).prefix(event)).resolves.toBe(true)

    expect(qrScanMock).toHaveBeenCalledExactlyOnceWith(IMAGE_BYTES)
    expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(QR_LINK)
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('字在前：文字里没有链接就接着扫后面的图', async () => {
    const event = { ...createEvent('user-qr2'), msg: '#解析', message: [{ type: 'text', text: '#解析' }, imageSegment] }

    await expect(createApp(event).prefix(event)).resolves.toBe(true)

    expect(qrScanMock).toHaveBeenCalledExactlyOnceWith(IMAGE_BYTES)
    expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(QR_LINK)
    expect(event.reply).not.toHaveBeenCalled()
  })

  describe('imageQrCode 只认引用信号', () => {
    it('没有任何引用信号：不取引用，直接交还宿主', async () => {
      const event = { ...createEvent('user-s8'), msg: '' }

      await expect(createApp(event).imageQrCode(event)).resolves.toBe(false)

      expect(getReplyMessageMock).not.toHaveBeenCalled()
    })

    it('没引用、图片段排在空白文字前：不扫图，交还宿主', async () => {
      const event = { ...createEvent('user-s9'), msg: '', message: [imageSegment, { type: 'text', text: ' ' }] }

      await expect(createApp(event).imageQrCode(event)).resolves.toBe(false)

      expect(getReplyMessageMock).not.toHaveBeenCalled()
      expect(qrScanMock).not.toHaveBeenCalled()
      expect(imageFetchMock).not.toHaveBeenCalled()
    })

    it('当前消息只有空白、二维码在被引用的消息里：照旧扫出链接并派发', async () => {
      // 本文件不 mock Version、也没有全局 Bot，resolveBotAdapter 落到 ICQQ，走 getChatHistory
      const event = {
        ...createEvent('user-s9b'),
        msg: '',
        message: [{ type: 'text', text: ' ' }],
        isGroup: true,
        source: { user_id: 1, time: 1, seq: 1, rand: 1, message: '' },
        group: { getChatHistory: async () => [{ message: [imageSegment] }] } as never
      }

      await expect(createApp(event).imageQrCode(event)).resolves.toBe(true)

      expect(getBilibiliIDMock).toHaveBeenCalledWith(QR_LINK)
    })
  })
})

/**
 * QQBot 上的 B站小程序卡片没有 jump_url，只能按标题反查。
 * 读卡片与搜索都替身掉：`readTitleMock` 回什么就当事件上读到了什么卡片，这里只证 tools 怎么接 `resolveCardTitle` 的结论。
 */
describe('kkkTools B站卡片兜底', () => {
  const CARD_TITLE = '示例视频标题甲'
  const CARD_TEXT = '[卡片消息] 小程序\n摘要: 示例视频标题甲\nsource: 哔哩哔哩'
  const MATCHED_BVID = 'BV1xx411c7mD'
  const CANDIDATES = [
    { bvid: 'BV1xx411c7mA', title: '示例视频标题甲', author: '示例UP主甲' },
    { bvid: 'BV1xx411c7mB', title: '示例视频标题甲', author: '示例UP主乙' }
  ]
  const NOT_FOUND = '没找到可解析的链接，请引用一条含链接的消息后再发送「#解析」'
  const videoUrl = (bvid: string): string => `https://www.bilibili.com/video/${bvid}`
  /** 宿主私聊事件不挂 group_id；留着它会被 kkkSelection 的跨群判断拿去比对 */
  const privateEvent = (userId: string, msg: string) => ({ msg, user_id: userId, self_id: 'bot', isPrivate: true, isGroup: false, reply: vi.fn() })
  const groupEvent = (userId: string, msg: string) => ({ ...createEvent(userId), msg, isGroup: true, isPrivate: false })
  const appFor = (event: object): InstanceType<typeof ToolsApp> => Object.assign(new ToolsApp(), { e: event })

  beforeEach(() => {
    getReplyMessageMock.mockReset()
    hasQuoteSignalMock.mockReset()
    getReplyMessageMock.mockResolvedValue('引用的正文里没有链接')
    hasQuoteSignalMock.mockReturnValue(true)
    readTitleMock.mockReturnValue({ title: CARD_TITLE, from: 'msg_elements' })
    resolveCardTitleMock.mockResolvedValue({ kind: 'matched', bvid: MATCHED_BVID })
  })

  afterEach(() => {
    getReplyMessageMock.mockReset()
    hasQuoteSignalMock.mockReset()
  })

  it('T1 #解析 引用的卡片标题唯一命中：按 BV 链接走B站解析，不回「没找到」', async () => {
    const event = { ...createEvent('card-t1'), msg: '#解析' }

    await expect(createApp(event).prefix(event)).resolves.toBe(true)

    expect(resolveCardTitleMock).toHaveBeenCalledExactlyOnceWith(CARD_TITLE)
    expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(videoUrl(MATCHED_BVID))
    expect(event.reply).not.toHaveBeenCalled()
  })

  it.each([['#弹幕解析', true], ['#解析', false]] as const)('T1b %s：唯一命中与候选选中两条路都把 forceBurnDanmaku=%s 带到B站解析器', async (command, burn) => {
    const direct = { ...createEvent('card-t1b-direct'), msg: command }
    await createApp(direct).prefix(direct)

    resolveCardTitleMock.mockResolvedValueOnce({ kind: 'candidates', items: CANDIDATES })
    const owner = { ...createEvent('card-t1b-pick'), msg: command }
    await createApp(owner).prefix(owner)
    await expect(dispatchWithContext(ToolsApp, { ...createEvent('card-t1b-pick'), msg: '2' })).resolves.toBe(true)

    expect(getBilibiliIDMock.mock.calls.map(call => call[0])).toEqual([videoUrl(MATCHED_BVID), videoUrl(CANDIDATES[1]!.bvid)])
    expect(vi.mocked(parserConstructors.bilibili).mock.calls.map(call => call[2]?.forceBurnDanmaku)).toEqual([burn, burn])
  })

  it('T2 读不到卡片：照旧回「没找到可解析的链接…」', async () => {
    readTitleMock.mockReturnValue(undefined)
    const event = { ...createEvent('card-t2'), msg: '#解析' }

    await expect(createApp(event).prefix(event)).resolves.toBe(true)

    expect(resolveCardTitleMock).not.toHaveBeenCalled()
    expect(event.reply).toHaveBeenCalledExactlyOnceWith(NOT_FOUND)
  })

  it('T3 多个候选：回序号列表，同一人回「2」解析第 2 条并结束选集，再回「1」不再进选集', async () => {
    resolveCardTitleMock.mockResolvedValue({ kind: 'candidates', items: CANDIDATES })
    const owner = { ...createEvent('card-t3'), msg: '#解析' }

    await createApp(owner).prefix(owner)

    const listing = String(owner.reply.mock.calls[0]?.[0])
    expect(listing).toContain('1. 示例视频标题甲（示例UP主甲）')
    expect(listing).toContain('2. 示例视频标题甲（示例UP主乙）')
    expect(getBilibiliIDMock).not.toHaveBeenCalled()

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('card-t3'), msg: '2' })).resolves.toBe(true)
    expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(videoUrl(CANDIDATES[1]!.bvid))
    expect(createApp(owner).getContext('kkkSelection')).toBeUndefined()

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('card-t3'), msg: '1' })).resolves.toBeUndefined()
    expect(getBilibiliIDMock).toHaveBeenCalledTimes(1)
  })

  it('T3b 只认发起人：同群别人回序号静默交还宿主，发起人的候选留着照常能选', async () => {
    resolveCardTitleMock.mockResolvedValue({ kind: 'candidates', items: CANDIDATES })
    const owner = groupEvent('card-owner', '#解析')
    await createApp(owner).prefix(owner)

    const other = groupEvent('other-user', '2')
    await expect(dispatchWithContext(ToolsApp, other)).resolves.toBeUndefined()
    expect(getBilibiliIDMock).not.toHaveBeenCalled()
    expect(other.reply).not.toHaveBeenCalled()
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)

    await expect(dispatchWithContext(ToolsApp, groupEvent('card-owner', '2'))).resolves.toBe(true)
    expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(videoUrl(CANDIDATES[1]!.bvid))
  })

  it('T3c 候选提示：群聊要 @我 且只认发起人，私聊两句都不带，都写明 120 秒', async () => {
    resolveCardTitleMock.mockResolvedValue({ kind: 'candidates', items: CANDIDATES })
    const inGroup = groupEvent('card-t3c-group', '#解析')
    const inPrivate = privateEvent('card-t3c-private', '#解析')

    await appFor(inGroup).prefix(inGroup)
    await appFor(inPrivate).prefix(inPrivate)

    const groupText = String(inGroup.reply.mock.calls[0]?.[0])
    const privateText = String(inPrivate.reply.mock.calls[0]?.[0])
    expect(groupText).toContain('@我')
    expect(groupText).toContain('仅发起人可操作')
    expect(privateText).not.toContain('@我')
    expect(privateText).not.toContain('仅发起人可操作')
    expect(groupText).toContain('120 秒内')
    expect(privateText).toContain('120 秒内')
  })

  it('T3e 私聊回序号：按所选 BV 解析，统计记私聊占位群号', async () => {
    resolveCardTitleMock.mockResolvedValue({ kind: 'candidates', items: CANDIDATES })
    const owner = privateEvent('card-t3e', '#解析')
    await appFor(owner).prefix(owner)

    await expect(dispatchWithContext(ToolsApp, privateEvent('card-t3e', '2'))).resolves.toBe(true)
    expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(videoUrl(CANDIDATES[1]!.bvid))
    expect(recordParseMock).toHaveBeenCalledWith('private', 'card-t3e', 'bilibili', expect.anything())
  })

  it('T3d 候选只有 1 条：不说「多个」，回「1」照样解析；多条时仍说「找到多个」', async () => {
    resolveCardTitleMock.mockResolvedValueOnce({ kind: 'candidates', items: [CANDIDATES[0]!] })
    const single = { ...createEvent('card-t3d-single'), msg: '#解析' }
    await createApp(single).prefix(single)

    const singleText = String(single.reply.mock.calls[0]?.[0])
    expect(singleText).toContain(`B站卡片「${CARD_TITLE}」可能是这个视频，120 秒内回复序号选择：`)
    expect(singleText).not.toContain('多个')
    expect(singleText).toContain('1. 示例视频标题甲（示例UP主甲）')
    await expect(dispatchWithContext(ToolsApp, { ...createEvent('card-t3d-single'), msg: '1' })).resolves.toBe(true)
    expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(videoUrl(CANDIDATES[0]!.bvid))

    resolveCardTitleMock.mockResolvedValueOnce({ kind: 'candidates', items: CANDIDATES })
    const multiple = { ...createEvent('card-t3d-multiple'), msg: '#解析' }
    await createApp(multiple).prefix(multiple)

    expect(String(multiple.reply.mock.calls[0]?.[0])).toContain(`B站卡片「${CARD_TITLE}」找到多个可能的视频，120 秒内回复序号选择：`)
  })

  it('T4 候选里序号越界：回提示、吞掉消息、候选留着', async () => {
    resolveCardTitleMock.mockResolvedValue({ kind: 'candidates', items: CANDIDATES })
    const owner = { ...createEvent('card-t4'), msg: '#解析' }
    await createApp(owner).prefix(owner)
    const pick = { ...createEvent('card-t4'), msg: '9' }

    await expect(dispatchWithContext(ToolsApp, pick)).resolves.toBe(true)

    expect(pick.reply).toHaveBeenCalledExactlyOnceWith('请输入 1~2 之间的序号')
    expect(getBilibiliIDMock).not.toHaveBeenCalled()
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)
  })

  it('T5 候选里发的不是序号：continue 放行，候选留着', async () => {
    resolveCardTitleMock.mockResolvedValue({ kind: 'candidates', items: CANDIDATES })
    const owner = { ...createEvent('card-t5'), msg: '#解析' }
    await createApp(owner).prefix(owner)

    await expect(dispatchWithContext(ToolsApp, { ...createEvent('card-t5'), msg: '哈哈' })).resolves.toBe('continue')

    expect(getBilibiliIDMock).not.toHaveBeenCalled()
    expect(createApp(owner).getContext('kkkSelection')).toBe(owner)
  })

  describe('T6 私聊直接发卡片（qqbotBiliCard）', () => {
    it('私聊 + 读到卡片：按标题反查并解析', async () => {
      const event = privateEvent('card-t6', CARD_TEXT)

      await expect(appFor(event).qqbotBiliCard(event)).resolves.toBe(true)

      expect(resolveCardTitleMock).toHaveBeenCalledExactlyOnceWith(CARD_TITLE)
      expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(videoUrl(MATCHED_BVID))
    })

    it.each([
      ['群聊 + 读到卡片', () => groupEvent('card-t6-group', CARD_TEXT), true],
      ['私聊 + 读不到卡片', () => privateEvent('card-t6-none', CARD_TEXT), false]
    ] as const)('%s：交还宿主，不搜不回', async (_label, build, hasCard) => {
      if (!hasCard) readTitleMock.mockReturnValue(undefined)
      const event = build()

      await expect(appFor(event).qqbotBiliCard(event)).resolves.toBe(false)

      expect(resolveCardTitleMock).not.toHaveBeenCalled()
      expect(event.reply).not.toHaveBeenCalled()
    })

    it('私聊 + 读到卡片，但总开关运行时被关掉：交还宿主，不搜不回', async () => {
      config.app.videoTool = false
      try {
        const event = privateEvent('card-t6-off', CARD_TEXT)

        await expect(appFor(event).qqbotBiliCard(event)).resolves.toBe(false)

        expect(resolveCardTitleMock).not.toHaveBeenCalled()
        expect(event.reply).not.toHaveBeenCalled()
      } finally {
        config.app.videoTool = true
      }
    })
  })

  it('T7 B站平台开关关着：不搜，#解析 照旧回「没找到…」', async () => {
    config.bilibili.switch = false
    try {
      const event = { ...createEvent('card-t7'), msg: '#解析' }

      await expect(createApp(event).prefix(event)).resolves.toBe(true)

      expect(resolveCardTitleMock).not.toHaveBeenCalled()
      expect(event.reply).toHaveBeenCalledExactlyOnceWith(NOT_FOUND)
    } finally {
      config.bilibili.switch = true
    }
  })

  it('T7b 总开关关着、B站平台开关开着：#解析 是显式命令，卡片兜底照常搜', async () => {
    config.app.videoTool = false
    try {
      const event = { ...createEvent('card-t7b'), msg: '#解析' }

      await expect(createApp(event).prefix(event)).resolves.toBe(true)

      expect(resolveCardTitleMock).toHaveBeenCalledExactlyOnceWith(CARD_TITLE)
      expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(videoUrl(MATCHED_BVID))
    } finally {
      config.app.videoTool = true
    }
  })

  it('T7c 总开关关着、只引用卡片不打字（imageQrCode）：首行闸门交还宿主，不搜', async () => {
    getReplyMessageMock.mockResolvedValue(CARD_TEXT)
    config.app.videoTool = false
    try {
      const event = { ...createEvent('card-t7c'), msg: '' }

      await expect(createApp(event).imageQrCode(event)).resolves.toBe(false)

      expect(resolveCardTitleMock).not.toHaveBeenCalled()
    } finally {
      config.app.videoTool = true
    }
  })

  it('T8 没配 B站 ck：提示去 #B站登录', async () => {
    resolveCardTitleMock.mockResolvedValue({ kind: 'no-cookie' })
    const event = { ...createEvent('card-t8'), msg: '#解析' }

    await expect(createApp(event).prefix(event)).resolves.toBe(true)

    expect(String(event.reply.mock.calls[0]?.[0])).toContain('#B站登录')
    expect(getBilibiliIDMock).not.toHaveBeenCalled()
  })

  it.each([
    ['none', CARD_TITLE, '风控'],
    ['throttled', '太频繁', '风控'],
    ['risk', '风控', '搜索失败'],
    ['failed', '搜索失败', '风控']
  ] as const)('%s：只回一句（含「%s」不含「%s」），不解析、不留选集', async (kind, expected, unexpected) => {
    resolveCardTitleMock.mockResolvedValue({ kind })
    const event = { ...createEvent(`card-${kind}`), msg: '#解析' }

    await expect(createApp(event).prefix(event)).resolves.toBe(true)

    expect(event.reply).toHaveBeenCalledTimes(1)
    expect(event.reply).not.toHaveBeenCalledWith(NOT_FOUND)
    const text = String(event.reply.mock.calls[0]?.[0])
    expect(text).toContain(expected)
    expect(text).not.toContain(unexpected)
    expect(getBilibiliIDMock).not.toHaveBeenCalled()
    expect(createApp(event).getContext('kkkSelection')).toBeUndefined()
  })

  it('T9 只引用卡片不打字（imageQrCode）：引用正文没链接时按卡片标题解析', async () => {
    getReplyMessageMock.mockResolvedValue(CARD_TEXT)
    const event = { ...createEvent('card-t9'), msg: '' }

    await expect(createApp(event).imageQrCode(event)).resolves.toBe(true)

    expect(resolveCardTitleMock).toHaveBeenCalledExactlyOnceWith(CARD_TITLE)
    expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(videoUrl(MATCHED_BVID))
  })

  it('T10 引用正文本身有链接：只解析链接，不反查卡片', async () => {
    getReplyMessageMock.mockResolvedValue(`看这个 ${videoUrl('BV1xx411c7mZ')}`)
    const event = { ...createEvent('card-t10'), msg: '#解析' }

    await expect(createApp(event).prefix(event)).resolves.toBe(true)

    expect(getBilibiliIDMock).toHaveBeenCalledExactlyOnceWith(videoUrl('BV1xx411c7mZ'))
    expect(resolveCardTitleMock).not.toHaveBeenCalled()
  })
})

describe('CE06 独立 BGM 媒体作用域与准入', () => {
  interface TrackedWorkspace {
    path: string
    readonly released: boolean
    releaseSettled: Promise<void>
  }

  const validMusicPayload = {
    data: {
      music_info: {
        title: '测试BGM',
        play_url: { uri: 'https://example.com/bgm.mp3' }
      }
    }
  }

  let tempRoot = ''
  let manager: CacheManager
  let getCacheManagerSpy: { mockRestore: () => void } | undefined
  let trackedWorkspaces: TrackedWorkspace[] = []

  beforeEach(async () => {
    vi.useRealTimers()
    vi.mocked(globalThis.logger.error).mockClear()
    config.app.removeCache = false
    trackedWorkspaces = []
    tempRoot = await mkdtemp(join(tmpdir(), 'kkk-tools-ce06-'))
    manager = new CacheManager({
      htmlRoot: join(tempRoot, 'html'),
      mediaRoot: join(tempRoot, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: getHotReloadRuntime().generation,
      policy: { mediaTtlMs: 0, minAgeMs: 0 }
    })
    const originalCreateWorkspace = manager.createWorkspace.bind(manager)
    vi.spyOn(manager, 'createWorkspace').mockImplementation(async kind => {
      const workspace = await originalCreateWorkspace(kind)
      const originalRelease = workspace.release
      let released = false
      let resolveSettled!: () => void
      const releaseSettled = new Promise<void>(resolve => {
        resolveSettled = resolve
      })
      trackedWorkspaces.push({
        path: workspace.path,
        get released () { return released },
        releaseSettled
      })
      return {
        ...workspace,
        release: async (retainMs?: number) => {
          released = true
          try {
            await originalRelease(retainMs)
          } finally {
            resolveSettled()
          }
        }
      }
    })
    getCacheManagerSpy = vi.spyOn(cacheRuntime, 'getCacheManager').mockReturnValue(manager)
  })

  afterEach(async () => {
    await Promise.allSettled(trackedWorkspaces.map(item => item.releaseSettled))
    await manager.close()
    getCacheManagerSpy?.mockRestore()
    config.app.removeCache = false
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  })

  it('CE06-T01 removeCache=true 覆盖 fetchMusicInfo、UploadRecord 与外层 e.reply(record)，返回后才释放且中途改配置不影响在途快照', async () => {
    config.app.removeCache = true
    const recordSegment = { type: 'record', file: 'protobuf://ce06-bgm' }
    const observedDirs: Array<string | undefined> = []
    const observedSnapshots: Array<boolean | undefined> = []
    const releasedStates: boolean[] = []

    fetchMusicInfoMock.mockImplementation(async () => {
      observedDirs.push(currentMediaDirectories()?.video)
      observedSnapshots.push(currentRemoveCacheSnapshot())
      releasedStates.push(trackedWorkspaces[0]?.released ?? true)
      config.app.removeCache = false
      return validMusicPayload
    })

    uploadRecordMock.mockImplementation(async () => {
      observedDirs.push(currentMediaDirectories()?.video)
      observedSnapshots.push(currentRemoveCacheSnapshot())
      releasedStates.push(trackedWorkspaces[0]?.released ?? true)
      return recordSegment
    })

    const event = { ...createEvent('ce06-bgm-on'), msg: '#BGM7123456789' }
    event.reply.mockImplementation(async (payload: unknown) => {
      if (payload === recordSegment) {
        observedDirs.push(currentMediaDirectories()?.video)
        observedSnapshots.push(currentRemoveCacheSnapshot())
        releasedStates.push(trackedWorkspaces[0]?.released ?? true)
      }
      return { message_id: 'msg-bgm-1' }
    })

    await expect(createApp(event).uploadRecord(event)).resolves.toBe(true)

    expect(manager.createWorkspace).toHaveBeenCalledExactlyOnceWith('media')
    expect(observedDirs).toHaveLength(3)
    const managedVideoDir = observedDirs[0]
    expect(managedVideoDir).toBeTruthy()
    expect(managedVideoDir?.startsWith(join(tempRoot, 'media'))).toBe(true)
    expect(observedDirs).toEqual([managedVideoDir, managedVideoDir, managedVideoDir])
    expect(observedSnapshots).toEqual([true, true, true])
    expect(releasedStates).toEqual([false, false, false])

    await trackedWorkspaces[0]!.releaseSettled
    expect(trackedWorkspaces[0]?.released).toBe(true)
  })

  it('CE06-T01b removeCache=false 下 currentMediaDirectories() 为 undefined 且不调用 createWorkspace', async () => {
    config.app.removeCache = false
    const recordSegment = { type: 'record', file: 'protobuf://ce06-bgm-off' }
    const observedDirs: Array<string | undefined> = []
    const observedSnapshots: Array<boolean | undefined> = []

    fetchMusicInfoMock.mockImplementation(async () => {
      observedDirs.push(currentMediaDirectories()?.video)
      observedSnapshots.push(currentRemoveCacheSnapshot())
      return validMusicPayload
    })
    uploadRecordMock.mockImplementation(async () => {
      observedDirs.push(currentMediaDirectories()?.video)
      observedSnapshots.push(currentRemoveCacheSnapshot())
      return recordSegment
    })

    const event = { ...createEvent('ce06-bgm-off'), msg: '#BGM7123456789' }
    event.reply.mockImplementation(async (payload: unknown) => {
      if (payload === recordSegment) {
        observedDirs.push(currentMediaDirectories()?.video)
        observedSnapshots.push(currentRemoveCacheSnapshot())
      }
      return { message_id: 'msg-bgm-2' }
    })

    await expect(createApp(event).uploadRecord(event)).resolves.toBe(true)

    expect(manager.createWorkspace).not.toHaveBeenCalled()
    expect(observedDirs).toEqual([undefined, undefined, undefined])
    expect(observedSnapshots).toEqual([false, false, false])
  })

  it('CE06-T02 准入关闭时有效 #BGM 静默返回 false 且零业务调用；无效 #BGM 在进 scope 前回复未找到有效的音乐ID', async () => {
    config.app.removeCache = true
    getHotReloadRuntime().admittingNewTasks = false

    const validEvent = { ...createEvent('ce06-bgm-closed'), msg: '#BGM7123456789' }
    await expect(createApp(validEvent).uploadRecord(validEvent)).resolves.toBe(false)

    expect(fetchMusicInfoMock).not.toHaveBeenCalled()
    expect(uploadRecordMock).not.toHaveBeenCalled()
    expect(manager.createWorkspace).not.toHaveBeenCalled()
    expect(validEvent.reply).not.toHaveBeenCalled()
    expect(globalThis.logger.error).not.toHaveBeenCalled()

    const invalidEvent = { ...createEvent('ce06-bgm-invalid'), msg: '#BGM' }
    await expect(createApp(invalidEvent).uploadRecord(invalidEvent)).resolves.toBe(false)

    expect(invalidEvent.reply).toHaveBeenCalledExactlyOnceWith('未找到有效的音乐ID')
    expect(manager.createWorkspace).not.toHaveBeenCalled()
    expect(fetchMusicInfoMock).not.toHaveBeenCalled()
    expect(uploadRecordMock).not.toHaveBeenCalled()
  })

  it('CE06-T02b 准入开启时普通业务异常仍打错误日志并回复处理音乐时发生错误', async () => {
    config.app.removeCache = true
    fetchMusicInfoMock.mockRejectedValueOnce(new Error('network boom'))

    const event = { ...createEvent('ce06-bgm-err'), msg: '#BGM7123456789' }
    await expect(createApp(event).uploadRecord(event)).resolves.toBe(false)

    expect(globalThis.logger.error).toHaveBeenCalledTimes(1)
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('处理音乐时发生错误，请稍后重试')
  })
})
