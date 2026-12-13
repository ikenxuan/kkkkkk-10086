/**
 * B站推送第二阶段那三条「二次解析 / 合并转发」链路的特征测试：视频（AV）、图文（DRAW）、专栏（ARTICLE）。
 *
 * 三条都长在 `runBilibiliDynamicPush` 的投递循环里，共用 `parsedynamic` / `parseDynamicTypes`
 * 双开关和同一道 `delivered` 送达门，所以合在一个文件里，省掉三份同样的 mock 基建。
 *
 * 一律从 `Bilibilipush.getdata()` 驱动、不直接 import `deliver`：锁的是对外可见行为，
 * 内部模块怎么拆、怎么搬目录都不该让这些断言跟着改，否则它们就不再是重构的证据。
 */
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'
import { PluginContextDouble } from '../helpers/plugin-context'
import type { AmagiFetchers } from '../../src/module/utils/primitives/types'
import type { BilibiliPushItem, UploadConfig } from '../../src/types/config'

/** 方法名取自生产代码用的同一份 fetcher 声明，上游改名会在 typecheck 报错而不是留个假绿替身 */
type BilibiliApiMethod = keyof AmagiFetchers['bilibili']

const fallbackTempDri = vi.hoisted(() => ({ images: '', video: '' }))
const getCacheManagerMock = vi.hoisted(() => vi.fn())

const commonMock = vi.hoisted(() => ({
  tempDri: fallbackTempDri,
  useDarkTheme: () => false,
  count: (value: unknown) => String(value ?? 0),
  convertTimestampToDateTime: () => '2026-08-18 08:00:00',
  getCurrentTime: () => '2026-08-18 08:01:00',
  removeFile: vi.fn()
}))

const configMock = vi.hoisted(() => ({
  pushlistParseFailed: () => false,
  update: vi.fn(),
  douyin: { push: {} },
  cookies: { bilibili: 'SESSDATA=test' },
  bilibili: {
    bilibiliCdnProbe: true as boolean | undefined,
    push: {
      switch: true,
      parsedynamic: true,
      parseDynamicTypes: undefined as string[] | undefined,
      pushVideoQuality: 80,
      pushMaxAutoVideoSize: 0
    }
  },
  pushlist: { bilibili: [] as BilibiliPushItem[] },
  app: {},
  upload: {
    usefilelimit: false,
    filelimit: 100,
    compress: false,
    groupfilevalue: 100
  } as UploadConfig
}))

/** 合并转发分支按 `Version.BotName` 分流，逐例改写它 */
const versionMock = vi.hoisted(() => ({ BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }))

const mocks = vi.hoisted(() => ({
  submitMedia: vi.fn<(platform: string, workKey: string, owner: string, task: () => Promise<unknown>) => Promise<unknown>>(),
  render: vi.fn(),
  shouldFilter: vi.fn(async (_item?: unknown, _extra?: { dynamicId?: string }) => false),
  addDynamicCache: vi.fn(),
  downloadFile: vi.fn(),
  mergeFile: vi.fn(),
  uploadFile: vi.fn(),
  /** 非 Miao 分支的合并转发入口 */
  makeForwardMsg: vi.fn(),
  /** Miao 分支的合并转发入口 */
  botMakeForwardMsg: vi.fn(),
  buildDynamicImageMessages: vi.fn(),
  liveBatch: vi.fn(),
  createForwardMessage: vi.fn(),
  loadArticle: vi.fn(),
  buildArticleCardPayload: vi.fn(),
  getBilibiliPayload: vi.fn(),
  getBilibiliDash: vi.fn(),
  dedupeBilibiliVideoStreams: vi.fn(),
  collectBilibiliStreamUrls: vi.fn(),
  pickBilibiliStreamUrl: vi.fn(),
  pickFirstBilibiliStreamUrl: vi.fn(),
  bilibiliProcessVideos: vi.fn(),
  getvideosize: vi.fn(),
  /** 阶段一 AV 的视频详情走模块级 fetcher（匿名取数），与阶段二的 io.amagi 不是同一个入口 */
  moduleFetchVideoInfo: vi.fn(),
  bilibiliApi: {
    fetchUserCard: vi.fn(),
    fetchUserDynamicList: vi.fn(),
    fetchEmojiList: vi.fn(),
    fetchVideoInfo: vi.fn(),
    fetchVideoStreamUrl: vi.fn(),
    fetchArticleInfo: vi.fn(),
    fetchArticleContent: vi.fn()
  } satisfies Partial<Record<BilibiliApiMethod, Mock>>
}))

vi.mock('../../src/module/utils/parse/ParseCoordinator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/utils/parse/ParseCoordinator')>()),
  getSharedParseCoordinator: () => ({ submitMedia: mocks.submitMedia })
}))
vi.mock('../../src/module/utils/host/Base', () => ({ Base: class { amagi = { bilibili: mocks.bilibiliApi } } }))
vi.mock('../../src/module/utils/ErrorHandler/index', () => ({ wrapWithErrorHandler: (fn: unknown) => fn }))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {}
}))
vi.mock('../../src/module/utils/host/Common', () => ({ default: commonMock }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.render }))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: mocks.downloadFile,
  uploadFile: mocks.uploadFile,
  readMessageId: (value: unknown): string | number | undefined => {
    const result = Array.isArray(value) ? value[0] : value
    const messageId = typeof result === 'object' && result !== null ? (result as { message_id?: unknown }).message_id : undefined
    const id = Array.isArray(messageId) ? messageId[0] : messageId
    return (typeof id === 'string' && id !== '') || typeof id === 'number' ? id : undefined
  }
}))
vi.mock('../../src/module/utils/media/ffmpeg', () => ({ mergeFile: mocks.mergeFile }))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn(async (url: string) => url) }))
vi.mock('../../src/module/utils/media/filename', () => ({ sanitizeFilenameSegment: (value: string) => value }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: versionMock }))

vi.mock('../../src/module/db/index', () => ({
  cleanOldDynamicCache: vi.fn(),
  getBilibiliDB: async () => ({
    isDynamicPushed: vi.fn(async () => false),
    syncConfigSubscriptions: vi.fn(),
    shouldFilter: mocks.shouldFilter,
    addDynamicCache: mocks.addDynamicCache
  })
}))

vi.mock('../../src/module/platform/bilibili/shared/dynamic-card', () => ({
  buildBilibiliAdditionalCard: vi.fn(),
  cover: vi.fn(() => []),
  generateDecorationCard: vi.fn(() => null),
  replacetext: vi.fn((text: string) => text)
}))

vi.mock('../../src/module/platform/bilibili/shared/stream', () => ({
  getBilibiliDash: mocks.getBilibiliDash,
  getBilibiliPayload: mocks.getBilibiliPayload,
  dedupeBilibiliVideoStreams: mocks.dedupeBilibiliVideoStreams,
  collectBilibiliStreamUrls: mocks.collectBilibiliStreamUrls,
  pickBilibiliStreamUrl: mocks.pickBilibiliStreamUrl,
  pickFirstBilibiliStreamUrl: mocks.pickFirstBilibiliStreamUrl
}))

vi.mock('../../src/module/platform/bilibili/shared/video-quality', () => ({
  bilibiliProcessVideos: mocks.bilibiliProcessVideos,
  getvideosize: mocks.getvideosize
}))

vi.mock('../../src/module/platform/bilibili/shared/dynamic-images', () => ({
  buildDynamicImageMessages: mocks.buildDynamicImageMessages
}))

// 上面的 dynamic-images 替身若因模块搬家脱靶，真实现会经这里去下实况图；挡住免得打真网络
vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: mocks.liveBatch,
  buildLivePhotoTipMessage: vi.fn(async () => ({ type: 'text', text: '实况图提示' }))
}))

vi.mock('../../src/module/platform/bilibili/shared/article-loader', () => ({
  loadBilibiliArticle: mocks.loadArticle,
  buildArticleCardPayload: mocks.buildArticleCardPayload
}))

vi.mock('../../src/module/platform/bilibili/shared/richtext-message', () => ({
  createBilibiliRichTextForwardMessage: mocks.createForwardMessage
}))

// 阶段一 AV 的 fetchVideoInfo 是唯一走模块级 fetcher 的取数，其余一律 this.amagi.bilibili
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: { fetchVideoInfo: mocks.moduleFetchVideoInfo },
  // 显式传 cookie 与缺省要分得出来：阶段一那一跳故意匿名取
  buildAmagiRequestConfig: vi.fn((cookie?: string) => (cookie === undefined ? {} : { cookie }))
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: vi.fn() }
}))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/cache/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/utils/cache/runtime')>()),
  getCacheManager: getCacheManagerMock
}))
vi.mock('../../src/module/platform/douyin/index', () => ({ DouYinpush: vi.fn(), getDouyinID: vi.fn() }))
vi.mock('../../src/module/platform/bilibili/index', async () => ({
  Bilibilipush: (await import('../../src/module/platform/bilibili/push/push')).Bilibilipush,
  getBilibiliID: vi.fn()
}))

import { getHotReloadRuntime } from '../../src/module/hot-reload/index'
import { Bilibilipush } from '../../src/module/platform/bilibili/push/push'
import { beginMediaUse, currentMediaDirectories } from '../../src/module/utils/cache/media-scope'
import { CacheManager, createCacheLifecycle } from '../../src/module/utils/cache/workspace'
import { ParseCoordinator } from '../../src/module/utils/parse/ParseCoordinator'

/** 合并产物要被真的 renameSync / statSync 处理，所以给 `Common.tempDri.video` 一个真目录，省掉打桩 node:fs */
const videoTempRoot = mkdtempSync(`${tmpdir()}/kkk-bili-push-`)
const videoTempDir = `${videoTempRoot}/`
fallbackTempDri.video = videoTempDir
Object.defineProperty(commonMock, 'tempDri', {
  get: () => currentMediaDirectories() ?? fallbackTempDri
})

afterAll(() => {
  rmSync(videoTempRoot, { recursive: true, force: true })
})

/** `bilibiliBaseHeaders`：推送侧普通图下载用它；配置里有 ck 也发空串，CDN 地址自带签名，带 Cookie 反而会被判风控 */
const apiHeaders = { Referer: 'https://api.bilibili.com/', Cookie: '' }
/** 视频 / 音频流下载：与 apiHeaders 同值，流地址同样自带鉴权参数 */
const streamHeaders = { Referer: 'https://api.bilibili.com/', Cookie: '' }
/** 实况图另走 www 域，与 apiHeaders 的 Referer 故意不同 */
const livePhotoHeaders = { Referer: 'https://www.bilibili.com/', Cookie: '' }

const userProfile = {
  data: {
    data: {
      card: {
        name: '测试UP',
        face: 'https://i.example.com/avatar.jpg',
        mid: 10086,
        attention: 12,
        vip: { status: 1, nickname_color: '#FB7299' }
      },
      follower: 34,
      like_num: 56
    }
  }
}

/** 阶段一取到的 bvid，下载用的 bvid 另有来路（见 STAGE2_BVID） */
const STAGE1_BVID = 'BV1Stage1xx'
/** 阶段二再取一次 fetchVideoInfo，文件名用的是这一次的 bvid */
const STAGE2_BVID = 'BV1Stage2xx'

const moduleAuthor = {
  mid: 10086,
  name: '测试UP',
  face: 'https://i.example.com/avatar.jpg',
  pendant: { image: 'https://i.example.com/frame.png' },
  pub_time: '刚刚',
  pub_ts: 1_723_900_000
}

const moduleStat = { like: { count: 8 }, comment: { count: 7 }, forward: { count: 6 } }

/** 一条待推送动态的外壳，`dynamic_type` 与 `Dynamic_Data` 由各链路自己填 */
const pushEntry = (dynamicType: string, dynamicData: Record<string, unknown>) => ({
  remark: '测试UP',
  host_mid: 10086,
  create_time: 1_723_900_000,
  targets: [{ groupId: 'group-1', botId: 'bot-1' }],
  avatar_img: 'https://i.example.com/avatar.jpg',
  dynamic_type: dynamicType,
  Dynamic_Data: dynamicData
})

const avDynamic = () => pushEntry('DYNAMIC_TYPE_AV', {
  id_str: 'dynamic-av-1',
  type: 'DYNAMIC_TYPE_AV',
  modules: {
    module_author: moduleAuthor,
    module_dynamic: {
      topic: null,
      desc: { text: '视频动态正文', rich_text_nodes: [] },
      major: {
        type: 'MAJOR_TYPE_ARCHIVE',
        archive: { bvid: STAGE1_BVID, duration_text: '03:21' }
      }
    },
    module_stat: moduleStat
  }
})

/** `fetchVideoInfo` 的响应；两个阶段各取一次，用不同 bvid 区分 */
const videoInfo = (bvid: string, overrides: Record<string, unknown> = {}) => ({
  data: {
    data: {
      aid: 114514,
      cid: 1919810,
      bvid,
      pic: 'https://i.example.com/cover.jpg',
      title: '视频标题',
      desc: '视频简介',
      desc_v2: [],
      ctime: 1_723_800_000,
      owner: { name: '测试UP', face: 'https://i.example.com/owner.jpg' },
      stat: { like: 1, reply: 2, share: 3, view: 4, coin: 5 },
      pages: [{}],
      ...overrides
    }
  }
})

const drawDynamic = (major: Record<string, unknown>) => pushEntry('DYNAMIC_TYPE_DRAW', {
  id_str: 'dynamic-draw-1',
  type: 'DYNAMIC_TYPE_DRAW',
  modules: {
    module_author: moduleAuthor,
    module_dynamic: {
      topic: null,
      desc: { text: '图文动态正文', rich_text_nodes: [] },
      major
    },
    module_stat: moduleStat
  }
})

const drawItems = [
  { src: 'https://i.example.com/a.jpg' },
  { src: 'https://i.example.com/b.jpg', live_url: 'https://i.example.com/b.mp4' }
]
const opusPics = [{ url: 'https://i.example.com/c.jpg' }]

const articleDynamic = (dynamicId: string, ridStr: string) => pushEntry('DYNAMIC_TYPE_ARTICLE', {
  id_str: dynamicId,
  type: 'DYNAMIC_TYPE_ARTICLE',
  basic: { rid_str: ridStr },
  modules: {
    module_author: moduleAuthor,
    module_dynamic: {
      topic: null,
      major: { type: 'MAJOR_TYPE_ARTICLE', article: { id: Number(ridStr), title: '动态中的标题' } }
    },
    module_stat: moduleStat
  }
})

/** `loadBilibiliArticle` 产出的合并转发节点，断言靠引用相等证明「转发的是它」 */
const articleForwardNodes = [{ type: 'text' as const, text: '专栏正文' }]

const loadedArticle = {
  articleData: { title: '专栏标题', banner_url: 'https://i.example.com/banner.jpg', words: 321 },
  title: '专栏标题',
  summary: '专栏摘要',
  shareUrl: 'https://www.bilibili.com/read/cv42',
  body: { version: 1, nodes: [] },
  forwardNodes: articleForwardNodes,
  categories: [],
  stats: {}
}

let sendMsg: Mock
let pickGroup: Mock

/** `pickGroup` 必须每次返回同一个对象：超限提示与图片转发都要先用它做真值判断再取一次发送 */
const installBot = (): void => {
  sendMsg = vi.fn(async () => ({ message_id: 'msg-1' }))
  const group = { sendMsg, makeForwardMsg: mocks.makeForwardMsg }
  pickGroup = vi.fn(() => group)
  vi.stubGlobal('Bot', {
    'bot-1': { pickGroup, makeForwardMsg: mocks.botMakeForwardMsg },
    makeForwardMsg: vi.fn()
  })
}

const hostLogger = (): Record<string, Mock> => (globalThis as unknown as { logger: Record<string, Mock> }).logger

/** 造一个 amagi 被打桩过的推送实例 */
const newPush = (): Bilibilipush => {
  const subject = new Bilibilipush()
  Object.assign(subject, { amagi: { bilibili: mocks.bilibiliApi }, headers: {} })
  return subject
}

type MergeOptions = {
  path: string
  path2?: string
  resultPath: string
  callback: (success: boolean, resultPath: string) => Promise<unknown>
}

/** 让 mergeFile 真落一个 `sizeInBytes` 字节的产物再回调，后面的 renameSync / statSync 就能走真实实现 */
const mergeWithRealResult = (sizeInBytes: number): void => {
  mocks.mergeFile.mockImplementation(async (_type: string, opt: MergeOptions) => {
    writeFileSync(opt.resultPath, Buffer.alloc(sizeInBytes))
    return await opt.callback(true, opt.resultPath)
  })
}

let restoreRuntime: () => void

beforeEach(() => {
  const runtime = getHotReloadRuntime()
  const previous = {
    admittingNewTasks: runtime.admittingNewTasks,
    deactivated: runtime.deactivated,
    switchPhase: runtime.switchPhase,
    generation: runtime.generation
  }
  restoreRuntime = () => {
    Object.assign(runtime, previous)
  }
  Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
  vi.clearAllMocks()
  getCacheManagerMock.mockReset().mockImplementation(() => {
    throw new Error('测试不得访问生产缓存')
  })
  mocks.shouldFilter.mockReset().mockResolvedValue(false)
  vi.stubGlobal('logger', {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    mark: vi.fn(),
    blue: (value: unknown) => String(value),
    cyan: (value: unknown) => String(value),
    green: (value: unknown) => String(value),
    magenta: (value: unknown) => String(value),
    red: (value: unknown) => String(value),
    yellow: (value: unknown) => String(value)
  })
  // 不给 reply：ICQQ 的 segment 就没有这个工厂，超限提示必须自己构造引用元素
  vi.stubGlobal('segment', {
    text: vi.fn((text: string) => ({ type: 'text', text })),
    image: vi.fn((url: string) => ({ type: 'image', url }))
  })
  installBot()
  mocks.submitMedia.mockReset().mockImplementation((_platform, _key, _owner, task) => task())

  versionMock.BotName = 'TRSS-Yunzai'
  configMock.app = { removeCache: false }
  configMock.pushlist.bilibili = []
  configMock.bilibili.bilibiliCdnProbe = true
  configMock.bilibili.push.parsedynamic = true
  configMock.bilibili.push.parseDynamicTypes = undefined
  configMock.bilibili.push.pushVideoQuality = 80
  configMock.bilibili.push.pushMaxAutoVideoSize = 0
  configMock.upload = { usefilelimit: false, filelimit: 100, compress: false, groupfilevalue: 100 }

  mocks.render.mockResolvedValue({ type: 'poster' })
  mocks.bilibiliApi.fetchUserCard.mockResolvedValue(userProfile)
  mocks.bilibiliApi.fetchEmojiList.mockResolvedValue({ data: { data: { packages: [] } } })
  mocks.moduleFetchVideoInfo.mockResolvedValue(videoInfo(STAGE1_BVID))
  mocks.bilibiliApi.fetchVideoInfo.mockResolvedValue(videoInfo(STAGE2_BVID))
  mocks.bilibiliApi.fetchVideoStreamUrl.mockResolvedValue({ playUrl: true })

  mocks.getBilibiliPayload.mockReturnValue({ accept_description: ['高清 1080P', '清晰480P'] })
  mocks.getBilibiliDash.mockReturnValue({
    video: [{ id: 80, base_url: 'https://cdn.example.com/v-raw.m4s' }],
    audio: [{ base_url: 'https://cdn.example.com/a.m4s' }]
  })
  mocks.dedupeBilibiliVideoStreams.mockImplementation((streams: unknown[]) => streams ?? [])
  // 默认原样透传 base_url；候选重排的用例自己改写
  mocks.collectBilibiliStreamUrls.mockImplementation((stream?: { base_url?: string }) => stream?.base_url ? [stream.base_url] : [])
  // 标记值而非真实挑选逻辑：断言要分得清探测地址来自 pick* 还是裸读 base_url
  mocks.pickBilibiliStreamUrl.mockReturnValue('picked-video')
  mocks.pickFirstBilibiliStreamUrl.mockReturnValue('picked-audio')
  mocks.bilibiliProcessVideos.mockResolvedValue({
    videoList: [{ id: 80, base_url: 'https://cdn.example.com/v-picked.m4s' }],
    accept_description: ['高清 1080P'],
    selectedQuality: '高清 1080P'
  })
  mocks.getvideosize.mockResolvedValue('12.34')
  mocks.downloadFile.mockImplementation(async (_url: string, opt: { title: string }) => ({
    filepath: videoTempDir + opt.title,
    totalBytes: 1
  }))
  mocks.mergeFile.mockResolvedValue(true)
  mocks.uploadFile.mockResolvedValue(true)

  mocks.buildDynamicImageMessages.mockResolvedValue([{ type: 'image', url: 'https://i.example.com/a.jpg' }])
  mocks.makeForwardMsg.mockImplementation((nodes: unknown[]) => ({ type: 'forward', nodes }))
  mocks.botMakeForwardMsg.mockImplementation(async (nodes: unknown[]) => ({ type: 'miao-forward', nodes }))

  mocks.loadArticle.mockResolvedValue(loadedArticle)
  mocks.buildArticleCardPayload.mockReturnValue({ card: 'article' })
  mocks.bilibiliApi.fetchArticleInfo.mockResolvedValue({ data: { data: { title: '专栏标题' } } })
  mocks.bilibiliApi.fetchArticleContent.mockResolvedValue({ data: { data: { id: 42, content: '<p>正文</p>' } } })
  mocks.createForwardMessage.mockImplementation(async (
    _nodes: unknown,
    options: { makeForwardMsg: (messages: unknown[], title: string) => Promise<unknown>, title: string }
  ) => ({
    type: 'article-forward',
    made: await options.makeForwardMsg(['seg-1'], options.title)
  }))
})

afterEach(() => {
  restoreRuntime()
})

describe('Q8 推送共享准入', () => {
  it('队满不下载或合并，卡片仍按原规则记账', async () => {
    const { getRuntime } = await import('@/module/hot-reload/runtime')
    const runtime = getRuntime()
    const previous = { admittingNewTasks: runtime.admittingNewTasks, deactivated: runtime.deactivated, switchPhase: runtime.switchPhase }
    Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
    const { getSharedParseCoordinator } = await vi.importActual<typeof import('../../src/module/utils/parse/ParseCoordinator')>('../../src/module/utils/parse/ParseCoordinator')
    const { parseSucceeded } = await import('../../src/module/utils/parse/parse-outcome')
    const coordinator = getSharedParseCoordinator()
    const pending = Promise.withResolvers<void>()
    const hold = vi.fn(async () => { await pending.promise; return parseSucceeded() })
    // 填队避开被测媒体入口，绕过准入的变异才能检验生产 IO。
    const jobs = [0, 1].map(index => coordinator.submit({
      platform: 'bilibili',
      target: { type: 'work-id', value: `q8:full:bilibili:${index}` },
      scope: { type: 'private', id: 'q8:full:bilibili' },
      owner: `q8:full:bilibili:${index}`
    }, hold))
    try {
      await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(2))
      jobs.push(...Array.from({ length: 10 }, (_, index) => coordinator.submit({
        platform: 'bilibili',
        target: { type: 'work-id', value: `q8:queued:bilibili:${index}` },
        scope: { type: 'private', id: 'q8:full:bilibili' },
        owner: `q8:queued:bilibili:${index}`
      }, hold)))
      expect(getSharedParseCoordinator()).toBe(coordinator)
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 2, running: 2, queued: 10 })
      mocks.submitMedia.mockImplementation((platform, key, owner, task) => coordinator.submitMedia(platform, key, owner, task))
      expect(await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)).toBe(true)
      expect(mocks.submitMedia).toHaveBeenCalledTimes(1)
      expect(sendMsg).toHaveBeenCalledTimes(1)
      expect(mocks.downloadFile).not.toHaveBeenCalled()
      expect(mocks.mergeFile).not.toHaveBeenCalled()
      expect(mocks.uploadFile).not.toHaveBeenCalled()
      expect(mocks.addDynamicCache).toHaveBeenCalledTimes(1)
      expect(hostLogger().error).toHaveBeenCalled()
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 2, running: 2, queued: 10 })
    } finally {
      pending.resolve()
      await Promise.all(jobs).finally(() => Object.assign(runtime, previous))
      mocks.submitMedia.mockImplementation((_platform, _key, _owner, task) => task())
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, queued: 0, pending: 0 })
    }
  })

  it.each(['DYNAMIC_TYPE_DRAW', 'DYNAMIC_TYPE_ARTICLE'])('%s 不进入视频共享准入', async (type) => {
    const item = type === 'DYNAMIC_TYPE_DRAW' ? drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } }) : articleDynamic('article-1', '42')
    expect(await newPush().getdata({ 'non-video': item } as never)).toBe(true)
    expect(mocks.submitMedia).not.toHaveBeenCalled()
    expect(mocks.downloadFile).not.toHaveBeenCalled()
    expect(mocks.addDynamicCache).toHaveBeenCalledTimes(1)
    if (type === 'DYNAMIC_TYPE_DRAW') expect(mocks.buildDynamicImageMessages).toHaveBeenCalledTimes(1)
    else expect(mocks.loadArticle).toHaveBeenCalledTimes(1)
  })

  it('大小拒绝先于准入，保留提示与卡片记账', async () => {
    configMock.upload.usefilelimit = true
    mocks.getvideosize.mockResolvedValue('101')
    expect(await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)).toBe(true)
    expect(mocks.submitMedia).not.toHaveBeenCalled()
    expect(mocks.downloadFile).not.toHaveBeenCalled()
    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(sendMsg.mock.calls[1]?.[0]).toEqual(expect.arrayContaining([expect.stringContaining('视频太大了')]))
    expect(mocks.addDynamicCache).toHaveBeenCalledTimes(1)
  })

  it('首目标实际视频 pending 时不启动次目标，准入键精确且只占一次', async () => {
    const { ParseScheduler } = await import('../../src/module/utils/parse/ParseScheduler')
    const scheduler = new ParseScheduler({ concurrency: 1 })
    mocks.submitMedia.mockImplementation((_platform, key, owner, task) => scheduler.submitMedia(key, task, owner))
    const pending = Promise.withResolvers<{ message_id: string }>()
    let videos = 0
    sendMsg.mockImplementation(async (message: unknown) => {
      if ((message as { type?: string }).type === 'video' && ++videos === 1) return pending.promise
      return { message_id: 'sent' }
    })
    mergeWithRealResult(1024)
    mocks.uploadFile.mockImplementation(async (_e, _file, _url, options) => pickGroup(options.activeOption.group_id).sendMsg({ type: 'video' }))
    const item = avDynamic()
    item.targets.push({ botId: 'bot-1', groupId: 'group-2' })
    const task = newPush().getdata({ 'dynamic-av-1': item } as never)
    try {
      await vi.waitFor(() => expect(videos).toBe(1))
      expect(sendMsg).toHaveBeenCalledTimes(2)
      expect(mocks.downloadFile).toHaveBeenCalledTimes(2)
      expect(mocks.submitMedia.mock.calls.map(call => call.slice(0, 3))).toEqual([['bilibili', 'q8:push:bilibili:dynamic-av-1:bot-1:group-1', 'q8:push:bilibili']])
      expect(scheduler.getSnapshot().running).toBe(1)
    } finally {
      pending.resolve({ message_id: 'sent' })
      await task
    }
    expect(await task).toBe(true)
    expect(videos).toBe(2)
    expect(mocks.submitMedia).toHaveBeenCalledTimes(2)
    expect(mocks.addDynamicCache).toHaveBeenCalledTimes(2)
  })

  it.each(['video', 'audio'])('%s 长下载不扣视频处理预算，顺序下载只占一次准入', async (stream) => {
    vi.useFakeTimers()
    const { runWithProcessingBudget, getVideoBudgetRemainingMs } = await import('../../src/module/utils/parse/ParseScheduler')
    mocks.submitMedia.mockImplementation((_platform, _key, _owner, task) => runWithProcessingBudget(task, 180_000, undefined, 'video'))
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<void>()
    const selected = stream === 'video' ? 1 : 2
    let downloads = 0
    mocks.downloadFile.mockImplementation(async (_url: string, options: { title: string }) => {
      if (++downloads === selected) {
        started.resolve()
        await pending.promise
      }
      return { filepath: videoTempDir + options.title, totalBytes: 1 }
    })
    let remainingAtMerge: number | undefined
    mocks.mergeFile.mockImplementation(async () => { remainingAtMerge = getVideoBudgetRemainingMs() })
    try {
      const task = newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)
      await started.promise
      await vi.advanceTimersByTimeAsync(200_000)
      pending.resolve()
      expect(await task).toBe(true)
      expect(remainingAtMerge).toBe(180_000)
      expect(mocks.downloadFile).toHaveBeenCalledTimes(2)
      expect(mocks.submitMedia).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('B站视频动态的二次解析', () => {
  it('取流与下载命名分别来自阶段一产物和阶段二那次 fetchVideoInfo', async () => {
    expect(await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)).toBe(true)

    // 阶段一匿名取详情（显式空 cookie），avid / cid 随后喂给取流接口
    expect(mocks.moduleFetchVideoInfo).toHaveBeenCalledExactlyOnceWith({ bvid: STAGE1_BVID }, { cookie: '' })
    expect(mocks.bilibiliApi.fetchVideoStreamUrl).toHaveBeenCalledExactlyOnceWith({ avid: 114514, cid: 1919810 }, {})
    expect(mocks.getBilibiliDash).toHaveBeenCalledExactlyOnceWith({ playUrl: true })
    // 阶段二再取一次详情，走实例默认配置而非匿名
    expect(mocks.bilibiliApi.fetchVideoInfo).toHaveBeenCalledExactlyOnceWith({ bvid: STAGE1_BVID }, {})

    expect(mocks.dedupeBilibiliVideoStreams).toHaveBeenCalledExactlyOnceWith([
      { id: 80, base_url: 'https://cdn.example.com/v-raw.m4s' }
    ])
    expect(mocks.bilibiliProcessVideos).toHaveBeenCalledExactlyOnceWith(
      {
        accept_description: ['高清 1080P', '清晰480P'],
        bvid: STAGE1_BVID,
        qn: 80,
        maxAutoVideoSize: 0
      },
      [{ id: 80, base_url: 'https://cdn.example.com/v-raw.m4s' }],
      'picked-audio'
    )
    // 探测地址走 pick*：裸 base_url 可能是代理下解析不了的 PCDN，探测失败会被记成 0 而绕过 filelimit
    expect(mocks.getvideosize).toHaveBeenCalledExactlyOnceWith('picked-video', 'picked-audio', STAGE1_BVID)
    expect(mocks.pickBilibiliStreamUrl).toHaveBeenCalledExactlyOnceWith({ id: 80, base_url: 'https://cdn.example.com/v-picked.m4s' })
    // 整个 audio 数组交给 pickFirst，由它逐路挑，而不是只看 [0]；只挑一次，否则 PCDN 告警会打两遍
    const dash = mocks.getBilibiliDash.mock.results[0]?.value as { audio: unknown[] }
    expect(mocks.pickFirstBilibiliStreamUrl).toHaveBeenCalledOnce()
    expect(mocks.pickFirstBilibiliStreamUrl.mock.calls[0]?.[0]).toBe(dash.audio)

    expect(mocks.downloadFile).toHaveBeenCalledTimes(2)
    // 候选与 resource 键的形状都对齐解析侧 downloadMergedStream：`bili:<bvid>:video` / `:audio`
    expect(mocks.downloadFile).toHaveBeenNthCalledWith(1, 'https://cdn.example.com/v-picked.m4s', {
      title: `Bil_V_${STAGE2_BVID}.mp4`,
      headers: streamHeaders,
      candidates: ['https://cdn.example.com/v-picked.m4s'],
      resource: `bili:${STAGE2_BVID}:video`,
      probeCdn: true
    })
    expect(mocks.downloadFile).toHaveBeenNthCalledWith(2, 'https://cdn.example.com/a.m4s', {
      title: `Bil_A_${STAGE2_BVID}.mp3`,
      headers: streamHeaders,
      candidates: ['https://cdn.example.com/a.m4s'],
      resource: `bili:${STAGE2_BVID}:audio`,
      probeCdn: true
    })

    expect(mocks.mergeFile).toHaveBeenCalledExactlyOnceWith('二合一（视频 + 音频）', {
      path: `${videoTempDir}Bil_V_${STAGE2_BVID}.mp4`,
      path2: `${videoTempDir}Bil_A_${STAGE2_BVID}.mp3`,
      resultPath: join(videoTempRoot, `Bil_Result_${STAGE2_BVID}.mp4`),
      callback: expect.any(Function)
    })
    // 默认的 mergeFile 替身不回调，上传只在回调里发生
    expect(mocks.uploadFile).not.toHaveBeenCalled()
    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
  })

  // 裸 base_url 可能就是本机解析不了的 PCDN；首位必须取候选清单的 [0]，整份清单交给下载层换地址
  it('下载首位取候选清单的首项而不是裸 base_url，整份清单一并传给下载层', async () => {
    const videoCandidates = ['https://upos-sz-mirrorcos.bilivideo.com/v.m4s', 'https://xy1x2x3x4xy.mcdn.bilivideo.cn:4483/v.m4s']
    const audioCandidates = ['https://upos-sz-mirrorcos.bilivideo.com/a.m4s', 'https://cdn.example.com/a.m4s']
    mocks.collectBilibiliStreamUrls.mockImplementation((stream?: { base_url?: string }) =>
      stream?.base_url === 'https://cdn.example.com/a.m4s' ? audioCandidates : videoCandidates
    )

    expect(await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)).toBe(true)

    // 入参是挑完画质后留下的那一路（v-picked）与原音频流，不是接口给的第一条
    expect(mocks.collectBilibiliStreamUrls).toHaveBeenCalledWith({ id: 80, base_url: 'https://cdn.example.com/v-picked.m4s' })
    expect(mocks.collectBilibiliStreamUrls).toHaveBeenCalledWith({ base_url: 'https://cdn.example.com/a.m4s' })
    expect(mocks.downloadFile).toHaveBeenNthCalledWith(1, videoCandidates[0], expect.objectContaining({ candidates: videoCandidates }))
    expect(mocks.downloadFile).toHaveBeenNthCalledWith(2, audioCandidates[0], expect.objectContaining({ candidates: audioCandidates }))
  })

  it('bilibiliCdnProbe 关掉时 probeCdn 传 false', async () => {
    configMock.bilibili.bilibiliCdnProbe = false

    await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)

    expect(mocks.downloadFile).toHaveBeenCalledTimes(2)
    expect(mocks.downloadFile).toHaveBeenNthCalledWith(1, expect.any(String), expect.objectContaining({ probeCdn: false }))
    expect(mocks.downloadFile).toHaveBeenNthCalledWith(2, expect.any(String), expect.objectContaining({ probeCdn: false }))
  })

  it('超出上传上限时发提示并整条放弃下载', async () => {
    configMock.upload = { usefilelimit: true, filelimit: 10, compress: false, groupfilevalue: 100 }

    expect(await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)).toBe(true)

    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(sendMsg.mock.calls[1]?.[0]).toEqual([
      '设定的最大上传大小为 10MB\n当前解析到的视频大小为 12.34MB\n视频太大了，还是去B站看吧~',
      { type: 'reply', id: 'msg-1' }
    ])
    expect(mocks.downloadFile).not.toHaveBeenCalled()
    // break 在阶段二那次 fetchVideoInfo 之前
    expect(mocks.bilibiliApi.fetchVideoInfo).not.toHaveBeenCalled()
    // 卡片已经送达，超限只放弃视频，已推标记照写
    expect(mocks.addDynamicCache).toHaveBeenCalledExactlyOnceWith('dynamic-av-1', 10086, 'group-1', 'DYNAMIC_TYPE_AV')
    expect(hostLogger().error).not.toHaveBeenCalled()
  })

  it.each([
    ['OneBot 数字 id 原样引用，不转成字符串', { message_id: 123 }, [{ type: 'reply', id: 123 }]],
    ['QQBot 数组 id 取首个', { message_id: ['qq-1'], data: [{ id: 'qq-1' }], error: [] }, [{ type: 'reply', id: 'qq-1' }]],
    ['QQBot 发出但没给 id：只发提示，不带引用', { message_id: [], data: [{ ok: true }], error: [] }, []]
  ])('超限提示引用卡片回执：%s', async (_label, receipt, quote) => {
    configMock.upload = { usefilelimit: true, filelimit: 10, compress: false, groupfilevalue: 100 }
    sendMsg.mockResolvedValueOnce(receipt)

    expect(await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)).toBe(true)

    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(sendMsg.mock.calls[1]?.[0]).toEqual([
      '设定的最大上传大小为 10MB\n当前解析到的视频大小为 12.34MB\n视频太大了，还是去B站看吧~',
      ...quote
    ])
    expect(hostLogger().error).not.toHaveBeenCalled()
  })

  it('开了压缩时即便超限也照常下载', async () => {
    configMock.upload = { usefilelimit: true, filelimit: 10, compress: true, groupfilevalue: 100 }

    await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)

    expect(sendMsg).toHaveBeenCalledTimes(1)
    expect(mocks.downloadFile).toHaveBeenCalledTimes(2)
  })

  it('番剧影视（阶段一带 redirect_url）只发卡片不下载', async () => {
    mocks.moduleFetchVideoInfo.mockResolvedValue(
      videoInfo(STAGE1_BVID, { redirect_url: 'https://www.bilibili.com/bangumi/play/ep1' })
    )

    expect(await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)).toBe(true)

    expect(mocks.bilibiliApi.fetchVideoStreamUrl).not.toHaveBeenCalled()
    expect(mocks.downloadFile).not.toHaveBeenCalled()
    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(mocks.addDynamicCache).toHaveBeenCalledExactlyOnceWith('dynamic-av-1', 10086, 'group-1', 'DYNAMIC_TYPE_AV')
  })

  it('总开关关闭时整条二次解析不执行', async () => {
    configMock.bilibili.push.parsedynamic = false

    await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)

    expect(mocks.bilibiliApi.fetchVideoStreamUrl).not.toHaveBeenCalled()
    expect(sendMsg).toHaveBeenCalledTimes(1)
  })

  it('parseDynamicTypes 不含 AV 时整条二次解析不执行', async () => {
    configMock.bilibili.push.parseDynamicTypes = ['DYNAMIC_TYPE_DRAW']

    await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)

    expect(mocks.bilibiliApi.fetchVideoStreamUrl).not.toHaveBeenCalled()
    expect(sendMsg).toHaveBeenCalledTimes(1)
  })

  it('合并失败时删掉两个分轨文件且不上传', async () => {
    mocks.mergeFile.mockImplementation(async (_type: string, opt: MergeOptions) =>
      await opt.callback(false, opt.resultPath))

    await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)

    expect(commonMock.removeFile.mock.calls).toEqual([
      [`${videoTempDir}Bil_V_${STAGE2_BVID}.mp4`, true],
      [`${videoTempDir}Bil_A_${STAGE2_BVID}.mp3`, true]
    ])
    expect(mocks.uploadFile).not.toHaveBeenCalled()
  })

  it('合并产物超过 groupfilevalue 时走群文件上传', async () => {
    configMock.upload = { usefilelimit: false, filelimit: 100, compress: false, groupfilevalue: 0.5 }
    mergeWithRealResult(1024 * 1024)

    await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)

    expect(mocks.uploadFile).toHaveBeenCalledExactlyOnceWith(
      {},
      { filepath: expect.stringContaining(join(videoTempRoot, 'tmp_')), totalBytes: 1, originTitle: '视频简介' },
      '',
      { useGroupFile: true, active: true, activeOption: { group_id: 'group-1', uin: 'bot-1' } }
    )
    // 合并成功也要删两个分轨，且在上传之前
    expect(commonMock.removeFile.mock.calls).toEqual([
      [`${videoTempDir}Bil_V_${STAGE2_BVID}.mp4`, true],
      [`${videoTempDir}Bil_A_${STAGE2_BVID}.mp3`, true]
    ])
    expect(commonMock.removeFile.mock.invocationCallOrder[1]).toBeLessThan(mocks.uploadFile.mock.invocationCallOrder[0] ?? -Infinity)
  })

  it.each([
    { groupfilevalue: undefined, totalBytes: 200, useGroupFile: false },
    { groupfilevalue: undefined, totalBytes: 1536, useGroupFile: false },
    { groupfilevalue: undefined, totalBytes: 1536.01, useGroupFile: true },
    { groupfilevalue: 0, totalBytes: 200, useGroupFile: false },
    { groupfilevalue: 0, totalBytes: 1536, useGroupFile: false },
    { groupfilevalue: 0, totalBytes: 1536.01, useGroupFile: true },
    { groupfilevalue: 100, totalBytes: 200, useGroupFile: true }
  ])('合并产物 $totalBytes MB、阈值 $groupfilevalue 时，强制文件标记为 $useGroupFile', async ({ groupfilevalue, totalBytes, useGroupFile }) => {
    configMock.upload = {
      usefilelimit: false,
      filelimit: 100,
      compress: false,
      usegroupfile: false,
      ...(groupfilevalue === undefined ? {} : { groupfilevalue })
    }
    mergeWithRealResult(1024)
    const realStatSync = fs.statSync
    const renameSpy = vi.spyOn(fs, 'renameSync')
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation((filepath, options) => {
      const stats = realStatSync(filepath, options)
      const destination = renameSpy.mock.calls.find(([source]) => source === join(videoTempRoot, `Bil_Result_${STAGE2_BVID}.mp4`))?.[1]
      // 只替换本例合并产物的体积，保留真实 Stats 和小文件，避免分配 GB 级缓冲区。
      if (filepath === destination && typeof stats?.size === 'number') stats.size = Math.ceil(totalBytes * 1024 * 1024)
      return stats
    })

    try {
      await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)

      expect(mocks.uploadFile).toHaveBeenCalledExactlyOnceWith(
        {},
        {
          filepath: expect.stringContaining(join(videoTempRoot, 'tmp_')),
          totalBytes,
          ...(useGroupFile ? { originTitle: '视频简介' } : {})
        },
        '',
        {
          ...(useGroupFile ? { useGroupFile: true } : {}),
          active: true,
          activeOption: { group_id: 'group-1', uin: 'bot-1' }
        }
      )
      expect(hostLogger().error).not.toHaveBeenCalled()
    } finally {
      statSpy.mockRestore()
      renameSpy.mockRestore()
    }
  })

  it('合并产物未超过 groupfilevalue 时走普通上传且不带 originTitle', async () => {
    configMock.upload = { usefilelimit: false, filelimit: 100, compress: false, groupfilevalue: 100 }
    mergeWithRealResult(1024 * 1024)

    await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)

    expect(mocks.uploadFile).toHaveBeenCalledExactlyOnceWith(
      {},
      { filepath: expect.stringContaining(join(videoTempRoot, 'tmp_')), totalBytes: 1 },
      '',
      { active: true, activeOption: { group_id: 'group-1', uin: 'bot-1' } }
    )
  })
})

describe('B站图文动态的二次解析', () => {
  /** `buildDynamicImageMessages` 这一次收到的实参 */
  const imageCallArgs = (): [Array<Record<string, unknown>>, {
    pickUrl: (item: { src?: string, url?: string }) => string | undefined
    livePhotoHeaders: Record<string, string>
    imageHeaders: Record<string, string>
    title: string
    tempFiles: Array<{ filepath?: string }>
  }] => mocks.buildDynamicImageMessages.mock.calls[0] as never

  it.each(['TRSS-Yunzai', 'Miao-Yunzai'].flatMap(host =>
    ['trigger', 'custom', 'manager'].map(mode => ({ host, mode }))
  ))('订阅制卡完成前不投递：B站动态图片 $host $mode，甲群强推只到乙群', async ({ host, mode }) => {
    versionMock.BotName = host
    const miao = host === 'Miao-Yunzai'
    configMock.app = { forwardAuthorMode: mode, forwardAuthorAccount: '809', forwardAuthorNickname: '动态: 作者' }
    configMock.pushlist.bilibili = [{ host_mid: 10086, remark: '测试UP', group_id: ['602:202'], switch: true, pushTypes: ['draw'] }]
    const real = await vi.importActual<typeof import('../../src/module/platform/bilibili/shared/dynamic-images')>('../../src/module/platform/bilibili/shared/dynamic-images')
    mocks.buildDynamicImageMessages.mockImplementation(real.buildDynamicImageMessages)
    const image = { type: 'image', file: drawItems[0].src, summary: '动态配图' }
    const video = { type: 'video', file: 'file:///tmp/bili-live.mp4' }
    const tip = { type: 'text', text: '实况图提示' }
    vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file, summary: '动态配图' }) })
    mocks.liveBatch.mockResolvedValue({ results: [undefined, { messages: [video] }], generatedLivePhoto: true, tempFiles: [{ filepath: '/tmp/bili-live.mp4' }] })

    const entered = Promise.withResolvers<unknown>()
    const release = Promise.withResolvers<void>()
    type Part = string | { type: string, summary?: string, text?: string }
    type ForwardNode = { user_id: number, nickname: string, message: Part | Part[], preview?: string }
    let builds = 0
    const pack = vi.fn(async function (this: unknown, nodes: ForwardNode[]) {
      entered.resolve(this)
      if (++builds === 1) await release.promise
      const news = nodes.slice(0, 4).map(node => {
        const brief = [node.message].flat().map(part => typeof part === 'string' ? part : part.type === 'video' ? '[视频]' : part.text ?? part.summary ?? '[图片]').join('')
        return { text: !miao && node.preview !== undefined ? node.preview : `${node.nickname}: ${brief.slice(0, 50)}` }
      })
      return { type: 'json', data: { app: 'com.tencent.multimsg', meta: { detail: { news, resid: 'bili-602', uniseq: 'bili-202' } } } }
    })
    const sdk = { uin: 202 }
    const raw = { c: sdk, makeForwardMsg: pack }
    const other = { makeForwardMsg: pack, sendMsg: vi.fn() }
    const group = { raw, makeForwardMsg: pack, sendMsg }
    const bot = { uin: 202, sdk, adapter: { id: 'QQ', name: 'ICQQ' }, makeForwardMsg: pack, pickGroup: vi.fn((id: string) => id === '602' ? group : other) }
    const defaultBot = { 202: bot, makeForwardMsg: pack, pickGroup: vi.fn(() => other), sendMsg: vi.fn() }
    vi.stubGlobal('Bot', defaultBot)
    vi.stubGlobal('plugin', PluginContextDouble)
    const { kkkPush: PushApp } = await import('../../src/apps/push')
    const app = new PushApp()
    const draw = drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } }).Dynamic_Data
    mocks.bilibiliApi.fetchUserDynamicList.mockResolvedValue({
      data: {
        data: {
          items: [{
            ...draw, modules: { ...(draw.modules as object), module_author: { ...moduleAuthor, pub_ts: Math.floor(Date.now() / 1000) } }
          }]
        }
      }
    })
    const event = { msg: '#B站强制推送', group_id: 601, user_id: 901, isMaster: true, reply: vi.fn() }
    const work = app.forcePush(event)
    try {
      const receiver = await Promise.race([entered.promise, work.then(() => '任务已结束但未进入制卡')])
      if (miao) expect(receiver).toBe(bot)
      else expect([group, raw]).toContain(receiver)
      expect(sendMsg.mock.calls).toEqual([[{ type: 'poster' }]])
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      const scheduled = [app.task ?? []].flat().find(task => task.name === '哔哩哔哩更新推送')
      if (!scheduled) throw new Error('B站定时任务没有注册')
      await (scheduled.fnc as () => Promise<void>)()
      const busyReply = vi.fn()
      await app.forcePush({ ...event, reply: busyReply })
      expect(busyReply).toHaveBeenCalledExactlyOnceWith('上一轮B站推送还没跑完，这次没有执行')
      release.resolve()
      expect(await work).toBe(true)
      const author = mode === 'custom' ? { user_id: 809, nickname: '动态: 作者' } : { user_id: 2854196310, nickname: 'Q群管家' }
      const messages = miao ? [image, video, tip] : ['动态图片', image, video, tip]
      expect(pack).toHaveBeenCalledOnce()
      expect(pack.mock.calls[0][0].map(node => ({ user_id: node.user_id, nickname: node.nickname, message: [node.message].flat() })))
        .toEqual(messages.map(part => ({ ...author, message: [part] })))
      const old = miao
        ? ['2854196310: 动态配图', '2854196310: [视频]', '2854196310: 实况图提示']
        : ['匿名消息: 动态图片', '匿名消息: 动态配图', '匿名消息: [视频]', '匿名消息: 实况图提示']
      expect(sendMsg.mock.calls).toEqual([[{ type: 'poster' }], [{
        type: 'json',
        data: {
          app: 'com.tencent.multimsg',
          meta: {
            detail: {
              news: old.map(text => ({ text })), resid: 'bili-602', uniseq: 'bili-202'
            }
          }
        }
      }]])
      expect(sendMsg.mock.calls[1][0]).not.toHaveProperty('then')
      expect(event.reply).not.toHaveBeenCalled()
      expect(other.sendMsg).not.toHaveBeenCalled()
      expect(defaultBot.sendMsg).not.toHaveBeenCalled()
      expect(defaultBot.pickGroup).not.toHaveBeenCalled()
      expect(bot.pickGroup.mock.calls.every(([id]) => id === '602')).toBe(true)
      expect(mocks.bilibiliApi.fetchUserDynamicList).toHaveBeenCalledExactlyOnceWith({ host_mid: 10086 }, {})
      expect(mocks.addDynamicCache).toHaveBeenCalledExactlyOnceWith('dynamic-draw-1', 10086, '602', 'DYNAMIC_TYPE_DRAW')
      expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith('/tmp/bili-live.mp4', true)
    } finally {
      release.resolve()
      await work
    }
  })

  it('图片取自 major.draw.items，实况图与普通图各走一套请求头', async () => {
    expect(await newPush().getdata({
      'dynamic-draw-1': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)).toBe(true)

    const [images, options] = imageCallArgs()
    expect(images).toEqual(drawItems)
    expect(options.title).toBe('测试UP')
    expect(options.imageHeaders).toEqual(apiHeaders)
    expect(options.livePhotoHeaders).toEqual(livePhotoHeaders)
    // 两套 Referer 故意不同，写成一样会让实况图下载被 api 域拒掉
    expect(options.livePhotoHeaders.Referer).not.toBe(options.imageHeaders.Referer)
    // 推送侧的取址顺序是 src ?? url，解析侧只认 url
    expect(options.pickUrl({ src: 'from-src', url: 'from-url' })).toBe('from-src')
    expect(options.pickUrl({ url: 'from-url' })).toBe('from-url')
  })

  it('没有 draw.items 时回退 major.opus.pics', async () => {
    await newPush().getdata({
      'dynamic-draw-1': drawDynamic({
        type: 'MAJOR_TYPE_OPUS',
        opus: { summary: { text: '图文正文', rich_text_nodes: [] }, pics: opusPics }
      })
    } as never)

    expect(imageCallArgs()[0]).toEqual(opusPics)
  })

  it.each(['拒绝', '无卡'])('动态图集构造%s：清理第一条临时文件，同批第二条仍投递', async result => {
    const failure = new Error('动态图集制卡失败')
    if (result === '拒绝') mocks.makeForwardMsg.mockRejectedValueOnce(failure)
    else mocks.makeForwardMsg.mockResolvedValueOnce(null)
    const next = { type: 'forward', id: 'second-draw' }
    mocks.makeForwardMsg.mockResolvedValueOnce(next)
    mocks.buildDynamicImageMessages.mockImplementationOnce(async (_images, { tempFiles }) => {
      tempFiles.push({ filepath: '/tmp/first-draw.mp4' })
      return [{ type: 'video', file: 'file:///tmp/first-draw.mp4' }]
    })
    const item = drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    await newPush().getdata({
      'dynamic-draw-1': item,
      'dynamic-draw-2': { ...item, Dynamic_Data: { ...item.Dynamic_Data, id_str: 'dynamic-draw-2' } }
    } as never)

    expect(sendMsg.mock.calls).toEqual([[{ type: 'poster' }], [{ type: 'poster' }], [next]])
    expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith('/tmp/first-draw.mp4', true)
    expect(mocks.addDynamicCache.mock.calls.map(([id]) => id)).toEqual(['dynamic-draw-1', 'dynamic-draw-2'])
    if (result === '拒绝') expect(hostLogger().error).toHaveBeenCalledExactlyOnceWith(failure)
    else expect(hostLogger().warn).toHaveBeenCalledWith('botbot-1不存在或群group-1不存在')
  })

  it('一张图都没解析出来时只告警，不发空的合并转发', async () => {
    mocks.buildDynamicImageMessages.mockResolvedValue([])

    expect(await newPush().getdata({
      'dynamic-draw-1': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)).toBe(true)

    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(hostLogger().warn.mock.calls.some(call => String(call[0]).includes('没有可发送的图片内容'))).toBe(true)
  })

  it.each(['TRSS-Yunzai', 'Miao-Yunzai'])('%s 缺少订阅群时不借默认机器人制卡或投递', async host => {
    versionMock.BotName = host
    const fallback = { pickGroup: vi.fn(() => ({ sendMsg })), makeForwardMsg: vi.fn() }
    pickGroup.mockReturnValue(undefined)
    vi.stubGlobal('Bot', { ...fallback, 'bot-1': { pickGroup, makeForwardMsg: mocks.botMakeForwardMsg } })
    const item = drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    await newPush().getdata({ 'dynamic-draw-1': item } as never)
    expect(pickGroup).toHaveBeenCalledWith('group-1')
    expect(fallback.makeForwardMsg).not.toHaveBeenCalled()
    expect(fallback.pickGroup).not.toHaveBeenCalled()
    expect(mocks.botMakeForwardMsg).not.toHaveBeenCalled()
    expect(sendMsg).not.toHaveBeenCalled()
  })

  it('图片发出去之后清掉实况图临时文件', async () => {
    mocks.buildDynamicImageMessages.mockImplementation(async (
      _images: unknown,
      options: { tempFiles: Array<{ filepath?: string }> }
    ) => {
      options.tempFiles.push({ filepath: '/tmp/live-1.mp4' }, {})
      return [{ type: 'video', file: 'file:///tmp/live-1.mp4' }]
    })

    await newPush().getdata({
      'dynamic-draw-1': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)

    expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith([
      { user_id: 2854196310, nickname: 'Q群管家', message: '动态图片' },
      { user_id: 2854196310, nickname: 'Q群管家', message: { type: 'video', file: 'file:///tmp/live-1.mp4' } }
    ])
    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(sendMsg.mock.calls[0]?.[0]).toEqual({ type: 'poster' })
    expect(sendMsg.mock.calls[1]?.[0]).toBe(mocks.makeForwardMsg.mock.results[0]?.value)
    // 没有 filepath 的条目要被跳过，不能拿 undefined 去删
    expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith('/tmp/live-1.mp4', true)
    // 清理必须晚于发送：实况图消息段只带 file:// 路径
    expect(commonMock.removeFile.mock.invocationCallOrder[0]).toBeGreaterThan(sendMsg.mock.invocationCallOrder[1] ?? Infinity)
  })

  it('合并转发发送抛错时照样清掉临时文件，卡片的已推标记不回退', async () => {
    mocks.buildDynamicImageMessages.mockImplementation(async (
      _images: unknown,
      options: { tempFiles: Array<{ filepath?: string }> }
    ) => {
      options.tempFiles.push({ filepath: '/tmp/live-2.mp4' })
      return [{ type: 'image', url: 'https://i.example.com/a.jpg' }]
    })
    const sendError = new Error('风控：消息发送失败')
    sendMsg
      .mockResolvedValueOnce({ message_id: 'msg-1' })
      .mockRejectedValueOnce(sendError)

    expect(await newPush().getdata({
      'dynamic-draw-1': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)).toBe(true)

    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith('/tmp/live-2.mp4', true)
    // 抛错被投递循环的 catch 吞成一条 error，没冲出去变成整批 false
    expect(hostLogger().error).toHaveBeenCalledExactlyOnceWith(sendError)
    expect(mocks.addDynamicCache).toHaveBeenCalledExactlyOnceWith('dynamic-draw-1', 10086, 'group-1', 'DYNAMIC_TYPE_DRAW')
  })

  it('Miao 的动态图片不添标题，群收到订阅机器人打好的卡', async () => {
    versionMock.BotName = 'Miao-Yunzai'

    await newPush().getdata({
      'dynamic-draw-1': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)

    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.botMakeForwardMsg).toHaveBeenCalledExactlyOnceWith([
      { user_id: 2854196310, nickname: 'Q群管家', message: { type: 'image', url: 'https://i.example.com/a.jpg' } }
    ])
    expect(sendMsg.mock.calls[1]?.[0]).toBe(await mocks.botMakeForwardMsg.mock.results[0]?.value)
  })
})

describe('B站专栏动态的合并转发', () => {
  it('合并转发用 article-loader 给的节点，且先于卡片发出', async () => {
    expect(await newPush().getdata({ 'dynamic-article-1': articleDynamic('dynamic-article-1', '42') } as never)).toBe(true)

    expect(mocks.bilibiliApi.fetchArticleInfo).toHaveBeenCalledExactlyOnceWith({ id: '42' }, {})
    expect(mocks.bilibiliApi.fetchArticleContent).toHaveBeenCalledExactlyOnceWith({ id: '42' }, {})

    expect(mocks.createForwardMessage).toHaveBeenCalledTimes(1)
    const [nodes, options] = mocks.createForwardMessage.mock.calls[0] as [
      unknown,
      { title: string, segmentFactory: { text: (value: string) => unknown, image: (url: string) => unknown } }
    ]
    expect(nodes).toBe(articleForwardNodes)
    expect(options.title).toBe('专栏内容')
    expect(options.segmentFactory.text('文字')).toEqual({ type: 'text', text: '文字' })
    expect(options.segmentFactory.image('https://i.example.com/body.jpg'))
      .toEqual({ type: 'image', url: 'https://i.example.com/body.jpg' })

    const expected = ['专栏内容', 'seg-1'].map(message => ({ user_id: 2854196310, nickname: 'Q群管家', message }))
    expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(expected)

    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(sendMsg.mock.calls[0]?.[0]).toEqual({
      type: 'article-forward',
      made: { type: 'forward', nodes: expected }
    })
    expect(sendMsg.mock.calls[1]?.[0]).toEqual({ type: 'poster' })
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('bilibili/dynamic/DYNAMIC_TYPE_ARTICLE', { card: 'article' })
  })

  it('Miao 的专栏不添标题，逐节点带署名', async () => {
    versionMock.BotName = 'Miao-Yunzai'

    await newPush().getdata({ 'dynamic-article-1': articleDynamic('dynamic-article-1', '42') } as never)

    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    const nodes = [{ user_id: 2854196310, nickname: 'Q群管家', message: 'seg-1' }]
    expect(mocks.botMakeForwardMsg).toHaveBeenCalledExactlyOnceWith(nodes)
    expect(sendMsg.mock.calls[0]?.[0]).toEqual({
      type: 'article-forward',
      made: { type: 'miao-forward', nodes }
    })
    expect(sendMsg.mock.calls[1]?.[0]).toEqual({ type: 'poster' })
  })

  it('合并转发为空时只发卡片', async () => {
    mocks.createForwardMessage.mockResolvedValue(null)

    await newPush().getdata({ 'dynamic-article-1': articleDynamic('dynamic-article-1', '42') } as never)

    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
  })

  it('阶段一取数抛错时只跳过本条，同批后面的动态照常推送', async () => {
    mocks.bilibiliApi.fetchArticleInfo.mockRejectedValueOnce(new Error('403 风控拦截'))

    expect(await newPush().getdata({
      'dynamic-article-1': articleDynamic('dynamic-article-1', '42'),
      'dynamic-article-2': articleDynamic('dynamic-article-2', '43')
    } as never)).toBe(true)

    expect(mocks.bilibiliApi.fetchArticleInfo).toHaveBeenNthCalledWith(2, { id: '43' }, {})
    expect(mocks.createForwardMessage).toHaveBeenCalledTimes(1)
    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(sendMsg.mock.calls[1]?.[0]).toEqual({ type: 'poster' })
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('bilibili/dynamic/DYNAMIC_TYPE_ARTICLE', { card: 'article' })
    // 跳过的那条也要落已推缓存，否则下一轮还会撞同一个坏专栏
    expect(mocks.addDynamicCache.mock.calls.map(call => call[0])).toEqual(['dynamic-article-1', 'dynamic-article-2'])
    expect(hostLogger().warn.mock.calls.some(call => String(call[0]).includes('跳过本次推送'))).toBe(true)
  })
})

describe('卡片送达门禁', () => {
  // 判据与抖音同一份：返回值里没有真值 message_id 就不算送达
  const undelivered: Array<[string, unknown]> = [
    ['没有 message_id', {}],
    ['宿主吞掉的发送异常', { error: [new Error('风控')] }],
    ['空消息', false]
  ]

  it.each(undelivered)('视频卡片未送达（%s）：不取流不下载，不写已推标记', async (_label, status) => {
    sendMsg.mockResolvedValueOnce(status)

    expect(await newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)).toBe(true)

    expect(sendMsg).toHaveBeenCalledTimes(1)
    expect(mocks.bilibiliApi.fetchVideoStreamUrl).not.toHaveBeenCalled()
    expect(mocks.downloadFile).not.toHaveBeenCalled()
    expect(mocks.addDynamicCache).not.toHaveBeenCalled()
    expect(hostLogger().error).not.toHaveBeenCalled()
  })

  it.each(undelivered)('图文卡片未送达（%s）：不建图集不转发，不写已推标记', async (_label, status) => {
    sendMsg.mockResolvedValueOnce(status)

    expect(await newPush().getdata({
      'dynamic-draw-1': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)).toBe(true)

    expect(sendMsg).toHaveBeenCalledTimes(1)
    expect(mocks.buildDynamicImageMessages).not.toHaveBeenCalled()
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.addDynamicCache).not.toHaveBeenCalled()
  })

  it('两个群一成一败：只渲染一次，图集转发与已推标记只落在送达的那个群', async () => {
    const groups = {
      'group-1': { sendMsg: vi.fn(async (_message: unknown) => ({})) },
      'group-2': { sendMsg: vi.fn(async (_message: unknown) => ({ message_id: 'msg-2' })), makeForwardMsg: mocks.makeForwardMsg }
    }
    vi.stubGlobal('Bot', {
      'bot-1': { pickGroup: (groupId: keyof typeof groups) => groups[groupId] },
      makeForwardMsg: mocks.botMakeForwardMsg
    })
    const item = {
      ...drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } }),
      targets: [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    }

    expect(await newPush().getdata({ 'dynamic-draw-1': item } as never)).toBe(true)

    expect(mocks.render).toHaveBeenCalledOnce()
    expect(groups['group-1'].sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(groups['group-2'].sendMsg).toHaveBeenCalledTimes(2)
    expect(groups['group-2'].sendMsg.mock.calls[1]?.[0]).toBe(mocks.makeForwardMsg.mock.results[0]?.value)
    expect(mocks.buildDynamicImageMessages).toHaveBeenCalledOnce()
    expect(mocks.addDynamicCache).toHaveBeenCalledExactlyOnceWith('dynamic-draw-1', 10086, 'group-2', 'DYNAMIC_TYPE_DRAW')
  })
})

describe('CE05 B站推送受管缓存与热重载门禁 (HV10)', () => {
  let cacheRoot = ''
  let manager: CacheManager | undefined
  let workspaces: Array<Awaited<ReturnType<CacheManager['createWorkspace']>>> = []
  let releases: Array<Promise<void>> = []

  const setupManagedCache = async (onRelease?: () => Promise<void>) => {
    cacheRoot = await mkdtemp(join(tmpdir(), 'kkk-bili-ce05-'))
    const instance = new CacheManager({
      htmlRoot: join(cacheRoot, 'html'),
      mediaRoot: join(cacheRoot, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 1,
      policy: { mediaTtlMs: 100, minAgeMs: 0 }
    })
    manager = instance
    workspaces = []
    releases = []
    const createWorkspace = instance.createWorkspace.bind(instance)
    vi.spyOn(instance, 'createWorkspace').mockImplementation(async kind => {
      const workspace = await createWorkspace(kind)
      workspaces.push(workspace)
      return {
        ...workspace,
        release: retainMs => {
          const pending = (onRelease ? onRelease().then(() => workspace.release(retainMs)) : workspace.release(retainMs))
          releases.push(pending)
          return pending
        }
      }
    })
    getCacheManagerMock.mockReturnValue(instance)
    return instance
  }

  afterEach(async () => {
    await Promise.allSettled(releases)
    await Promise.allSettled(workspaces.map(workspace => workspace.release()))
    if (manager) {
      await manager.close()
      manager = undefined
    }
    if (cacheRoot) {
      await rm(cacheRoot, { recursive: true, force: true })
      cacheRoot = ''
    }
    workspaces = []
    releases = []
  })

  it('CE05-T01 AV 与 DRAW 在 removeCache=true 下逐作品逐 target 各分配独立工作区并在同一 scope 内完成下载合并发送与清理', async () => {
    await setupManagedCache()
    configMock.app = { removeCache: true }
    const groups = {
      'group-1': { sendMsg: vi.fn(async (_msg?: unknown) => ({ message_id: 'msg-g1' })), makeForwardMsg: mocks.makeForwardMsg },
      'group-2': { sendMsg: vi.fn(async (_msg?: unknown) => ({ message_id: 'msg-g2' })), makeForwardMsg: mocks.makeForwardMsg }
    }
    vi.stubGlobal('Bot', {
      'bot-1': { pickGroup: (groupId: keyof typeof groups) => groups[groupId] },
      makeForwardMsg: mocks.botMakeForwardMsg
    })

    const avStageScopes: Array<{ stage: string, videoDir: string | undefined }> = []
    mocks.downloadFile.mockImplementation(async (_url: string, opt: { title: string }) => {
      const dirs = currentMediaDirectories()
      avStageScopes.push({ stage: 'download', videoDir: dirs?.video })
      const filepath = join(commonMock.tempDri.video, opt.title)
      writeFileSync(filepath, 'part')
      return { filepath, totalBytes: 4 }
    })
    mocks.mergeFile.mockImplementation(async (_type: string, opt: MergeOptions) => {
      avStageScopes.push({ stage: 'merge', videoDir: currentMediaDirectories()?.video })
      writeFileSync(opt.resultPath, Buffer.alloc(64))
      return await opt.callback(true, opt.resultPath)
    })
    commonMock.removeFile.mockImplementation(async () => {
      avStageScopes.push({ stage: 'remove', videoDir: currentMediaDirectories()?.video })
      return true
    })
    mocks.uploadFile.mockImplementation(async (_ctx: unknown, file: { filepath: string }) => {
      const dirs = currentMediaDirectories()
      avStageScopes.push({ stage: 'upload', videoDir: dirs?.video })
      expect(dirs?.video && file.filepath.startsWith(dirs.video)).toBe(true)
      return true
    })

    const targets = [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    const av1 = { ...avDynamic(), targets }
    const av2 = { ...avDynamic(), Dynamic_Data: { ...avDynamic().Dynamic_Data, id_str: 'dynamic-av-2' }, targets }
    expect(await newPush().getdata({ 'dynamic-av-1': av1, 'dynamic-av-2': av2 } as never)).toBe(true)
    await Promise.all(releases)

    expect(workspaces).toHaveLength(4)
    const avWorkspaceVideos = workspaces.map(workspace => join(workspace.path, 'video'))
    expect(new Set(avWorkspaceVideos).size).toBe(4)
    // 每个 target 依次经历 2 次 download、1 次 merge、2 次 remove、1 次 upload，共 6 步共享同一个受管 video 目录
    for (let index = 0; index < 4; index++) {
      const slice = avStageScopes.slice(index * 6, (index + 1) * 6)
      expect(slice.map(entry => entry.stage)).toEqual(['download', 'download', 'merge', 'remove', 'remove', 'upload'])
      expect(slice.every(entry => entry.videoDir === avWorkspaceVideos[index])).toBe(true)
    }

    const drawStageScopes: Array<{ stage: string, imagesDir: string | undefined }> = []
    mocks.buildDynamicImageMessages.mockImplementation(async (_images: unknown, options: { tempFiles: Array<{ filepath?: string }> }) => {
      const dirs = currentMediaDirectories()
      drawStageScopes.push({ stage: 'build', imagesDir: dirs?.images })
      options.tempFiles.push({ filepath: join(commonMock.tempDri.images, 'draw-0.jpg') })
      return [{ type: 'image', url: 'https://i.example.com/a.jpg' }]
    })
    groups['group-1'].sendMsg.mockImplementation(async (msg: unknown) => {
      if ((msg as { type?: string })?.type === 'forward') {
        drawStageScopes.push({ stage: 'send', imagesDir: currentMediaDirectories()?.images })
      }
      return { message_id: 'msg-g1' }
    })
    groups['group-2'].sendMsg.mockImplementation(async (msg: unknown) => {
      if ((msg as { type?: string })?.type === 'forward') {
        drawStageScopes.push({ stage: 'send', imagesDir: currentMediaDirectories()?.images })
      }
      return { message_id: 'msg-g2' }
    })
    commonMock.removeFile.mockImplementation(async () => {
      drawStageScopes.push({ stage: 'cleanup', imagesDir: currentMediaDirectories()?.images })
      return true
    })

    const drawBase = drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    const draw1 = { ...drawBase, targets }
    const draw2 = { ...drawBase, Dynamic_Data: { ...drawBase.Dynamic_Data, id_str: 'dynamic-draw-2' }, targets }
    expect(await newPush().getdata({ 'dynamic-draw-1': draw1, 'dynamic-draw-2': draw2 } as never)).toBe(true)
    await Promise.all(releases)

    expect(workspaces).toHaveLength(8)
    const drawWorkspaceImages = workspaces.slice(4).map(workspace => join(workspace.path, 'images'))
    expect(new Set(drawWorkspaceImages).size).toBe(4)
    for (let index = 0; index < 4; index++) {
      const slice = drawStageScopes.slice(index * 3, (index + 1) * 3)
      expect(slice.map(entry => entry.stage)).toEqual(['build', 'send', 'cleanup'])
      expect(slice.every(entry => entry.imagesDir === drawWorkspaceImages[index])).toBe(true)
    }
  })

  it('CE05-T01 removeCache=false、parsedynamic=false 以及文字/专栏/直播动态均不分配受管工作区', async () => {
    await setupManagedCache()
    mergeWithRealResult(32)
    configMock.app = { removeCache: false }
    expect(await newPush().getdata({
      'dynamic-av-1': avDynamic(),
      'dynamic-draw-1': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)).toBe(true)
    expect(getCacheManagerMock).not.toHaveBeenCalled()
    expect(workspaces).toHaveLength(0)

    configMock.app = { removeCache: true }
    configMock.bilibili.push.parsedynamic = false
    expect(await newPush().getdata({
      'dynamic-av-2': avDynamic(),
      'dynamic-draw-2': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)).toBe(true)
    expect(getCacheManagerMock).not.toHaveBeenCalled()
    expect(workspaces).toHaveLength(0)

    configMock.bilibili.push.parsedynamic = true
    mocks.loadArticle.mockResolvedValue(loadedArticle)
    mocks.buildArticleCardPayload.mockReturnValue({ articleCard: true })
    const wordEntry = pushEntry('DYNAMIC_TYPE_WORD', {
      id_str: 'dynamic-word-1',
      type: 'DYNAMIC_TYPE_WORD',
      modules: {
        module_author: moduleAuthor,
        module_dynamic: { topic: null, desc: { text: '纯文字', rich_text_nodes: [] } },
        module_stat: moduleStat
      }
    })
    const liveEntry = pushEntry('DYNAMIC_TYPE_LIVE_RCMD', {
      id_str: 'dynamic-live-1',
      type: 'DYNAMIC_TYPE_LIVE_RCMD',
      modules: {
        module_author: moduleAuthor,
        module_dynamic: {
          topic: null,
          major: {
            type: 'MAJOR_TYPE_LIVE_RCMD',
            live_rcmd: {
              content: JSON.stringify({
                live_play_info: {
                  room_id: 99,
                  title: '直播间',
                  cover: 'https://i.example.com/live.jpg',
                  area_name: '杂谈',
                  watched_show: { text_large: '100' },
                  live_start_time: 1_723_900_000
                }
              })
            }
          }
        },
        module_stat: moduleStat
      }
    })
    expect(await newPush().getdata({
      'dynamic-word-1': wordEntry,
      'dynamic-article-1': articleDynamic('dynamic-article-1', '42'),
      'dynamic-live-1': liveEntry
    } as never)).toBe(true)
    expect(getCacheManagerMock).not.toHaveBeenCalled()
    expect(workspaces).toHaveLength(0)
  })

  it('CE05-T02 视频分支在 beginMediaUse 未结束或 workspace.release 未 settle 前持续占用真实 ParseCoordinator 槽位', async () => {
    const releaseEntered = Promise.withResolvers<void>()
    const releaseGate = Promise.withResolvers<void>()
    await setupManagedCache(async () => {
      releaseEntered.resolve()
      await releaseGate.promise
    })
    configMock.app = { removeCache: true }
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const taskReturned = Promise.withResolvers<void>()
    mocks.submitMedia.mockImplementation((platform, workKey, owner, task) =>
      coordinator.submitMedia(platform, workKey, owner, async () => {
        try {
          return await task()
        } finally {
          taskReturned.resolve()
        }
      })
    )

    let holdUse: (() => void) | undefined
    mocks.downloadFile.mockImplementation(async (_url: string, opt: { title: string }) => {
      const filepath = join(commonMock.tempDri.video, opt.title)
      writeFileSync(filepath, 'part')
      return { filepath, totalBytes: 4 }
    })
    mergeWithRealResult(32)
    mocks.uploadFile.mockImplementation(async () => {
      holdUse = beginMediaUse()
      return true
    })

    const nextTask = vi.fn(async () => 'next-done')
    const pushPromise = newPush().getdata({ 'dynamic-av-1': avDynamic() } as never)
    try {
      await taskReturned.promise
      await Promise.resolve()
      await Promise.resolve()
      const nextPromise = coordinator.submitMedia('bilibili', 'bilibili:next', 'push:bilibili:g2', nextTask)
      expect(workspaces).toHaveLength(1)
      expect(releases).toHaveLength(0)
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      expect(nextTask).not.toHaveBeenCalled()

      holdUse?.()
      holdUse = undefined
      await releaseEntered.promise
      expect(releases).toHaveLength(1)
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      expect(nextTask).not.toHaveBeenCalled()

      releaseGate.resolve()
      expect(await pushPromise).toBe(true)
      expect(await nextPromise).toBe('next-done')
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, queued: 0 })
    } finally {
      holdUse?.()
      releaseGate.resolve()
      await pushPromise
    }
  })

  it('CE05-T03 多作品多 target 首张卡片送达后关闭准入：首卡写已推且零 error，未开工视频/图集零取流零下载零工作区，剩余群与后续作品停止', async () => {
    await setupManagedCache()
    configMock.app = { removeCache: true }
    const groups = {
      'group-1': {
        sendMsg: vi.fn(async () => {
          getHotReloadRuntime().admittingNewTasks = false
          return { message_id: 'msg-g1' }
        }),
        makeForwardMsg: mocks.makeForwardMsg
      },
      'group-2': {
        sendMsg: vi.fn(async () => ({ message_id: 'msg-g2' })),
        makeForwardMsg: mocks.makeForwardMsg
      }
    }
    vi.stubGlobal('Bot', {
      'bot-1': { pickGroup: (groupId: keyof typeof groups) => groups[groupId] },
      makeForwardMsg: mocks.botMakeForwardMsg
    })

    const targets = [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    const av1 = { ...avDynamic(), targets }
    const draw2 = {
      ...drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } }),
      Dynamic_Data: { ...drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } }).Dynamic_Data, id_str: 'dynamic-draw-2' },
      targets
    }

    expect(await newPush().getdata({ 'dynamic-av-1': av1, 'dynamic-draw-2': draw2 } as never)).toBe(true)

    expect(mocks.render).toHaveBeenCalledTimes(1)
    expect(groups['group-1'].sendMsg).toHaveBeenCalledTimes(1)
    expect(groups['group-2'].sendMsg).not.toHaveBeenCalled()
    expect(mocks.bilibiliApi.fetchVideoStreamUrl).not.toHaveBeenCalled()
    expect(mocks.downloadFile).not.toHaveBeenCalled()
    expect(mocks.buildDynamicImageMessages).not.toHaveBeenCalled()
    expect(workspaces).toHaveLength(0)
    expect(mocks.addDynamicCache).toHaveBeenCalledExactlyOnceWith('dynamic-av-1', 10086, 'group-1', 'DYNAMIC_TYPE_AV')
    expect(hostLogger().error).not.toHaveBeenCalled()
  })

  it('CE05-T03 图集卡片送达后关闭准入：零工作区零转发，连后续被过滤跳过（skip=true）作品也不再渲染或写已推', async () => {
    await setupManagedCache()
    configMock.app = { removeCache: true }
    mocks.shouldFilter.mockImplementation(async (_item: unknown, extra?: { dynamicId?: string }) => extra?.dynamicId === 'dynamic-av-skip')
    const groups = {
      'group-1': {
        sendMsg: vi.fn(async () => {
          getHotReloadRuntime().admittingNewTasks = false
          return { message_id: 'msg-g1' }
        }),
        makeForwardMsg: mocks.makeForwardMsg
      },
      'group-2': {
        sendMsg: vi.fn(async () => ({ message_id: 'msg-g2' })),
        makeForwardMsg: mocks.makeForwardMsg
      }
    }
    vi.stubGlobal('Bot', {
      'bot-1': { pickGroup: (groupId: keyof typeof groups) => groups[groupId] },
      makeForwardMsg: mocks.botMakeForwardMsg
    })

    const targets = [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    const draw1 = { ...drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } }), targets }
    const avSkip = {
      ...avDynamic(),
      Dynamic_Data: { ...avDynamic().Dynamic_Data, id_str: 'dynamic-av-skip' },
      targets
    }

    expect(await newPush().getdata({ 'dynamic-draw-1': draw1, 'dynamic-av-skip': avSkip } as never)).toBe(true)

    expect(mocks.render).toHaveBeenCalledTimes(1)
    expect(groups['group-1'].sendMsg).toHaveBeenCalledTimes(1)
    expect(groups['group-2'].sendMsg).not.toHaveBeenCalled()
    expect(mocks.buildDynamicImageMessages).not.toHaveBeenCalled()
    expect(workspaces).toHaveLength(0)
    expect(mocks.addDynamicCache).toHaveBeenCalledExactlyOnceWith('dynamic-draw-1', 10086, 'group-1', 'DYNAMIC_TYPE_DRAW')
    expect(hostLogger().error).not.toHaveBeenCalled()
  })

  it('CE05-T04 HV10 已开工旧媒体期间关闭准入、换代并重开准入：旧媒体完成释放且首卡写已推，旧批次不复活；同代普通媒体报错照常继续', async () => {
    await setupManagedCache()
    configMock.app = { removeCache: true }
    const groups = {
      'group-1': { sendMsg: vi.fn(async () => ({ message_id: 'msg-g1' })), makeForwardMsg: mocks.makeForwardMsg },
      'group-2': { sendMsg: vi.fn(async () => ({ message_id: 'msg-g2' })), makeForwardMsg: mocks.makeForwardMsg }
    }
    vi.stubGlobal('Bot', {
      'bot-1': { pickGroup: (groupId: keyof typeof groups) => groups[groupId] },
      makeForwardMsg: mocks.botMakeForwardMsg
    })
    mergeWithRealResult(32)

    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let pausedOnce = false
    mocks.downloadFile.mockImplementation(async (_url: string, opt: { title: string }) => {
      if (!pausedOnce) {
        pausedOnce = true
        entered.resolve()
        await gate.promise
      }
      const filepath = join(commonMock.tempDri.video, opt.title)
      writeFileSync(filepath, 'part')
      return { filepath, totalBytes: 4 }
    })

    const targets = [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    const av1 = { ...avDynamic(), targets }
    const av2 = { ...avDynamic(), Dynamic_Data: { ...avDynamic().Dynamic_Data, id_str: 'dynamic-av-2' }, targets: [{ groupId: 'group-1', botId: 'bot-1' }] }

    const execution = newPush().getdata({ 'dynamic-av-1': av1, 'dynamic-av-2': av2 } as never)
    try {
      await entered.promise
      const runtime = getHotReloadRuntime()
      runtime.admittingNewTasks = false
      runtime.generation += 1
      runtime.admittingNewTasks = true
      gate.resolve()
      expect(await execution).toBe(true)
      await Promise.all(releases)

      expect(mocks.uploadFile).toHaveBeenCalledTimes(1)
      expect(workspaces).toHaveLength(1)
      expect(releases).toHaveLength(1)
      expect(mocks.addDynamicCache).toHaveBeenCalledExactlyOnceWith('dynamic-av-1', 10086, 'group-1', 'DYNAMIC_TYPE_AV')
      expect(groups['group-2'].sendMsg).not.toHaveBeenCalled()
      expect(mocks.render).toHaveBeenCalledTimes(1)
      expect(hostLogger().error).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await execution
    }

    // 对照：同代且准入开放时，普通媒体下载报错只记一条 error，后续群与后续作品照常处理
    vi.clearAllMocks()
    getCacheManagerMock.mockReturnValue(manager)
    mocks.render.mockResolvedValue({ type: 'poster' })
    mocks.bilibiliApi.fetchUserCard.mockResolvedValue(userProfile)
    mocks.bilibiliApi.fetchEmojiList.mockResolvedValue({ data: { data: { packages: [] } } })
    mocks.moduleFetchVideoInfo.mockResolvedValue(videoInfo(STAGE1_BVID))
    mocks.bilibiliApi.fetchVideoInfo.mockResolvedValue(videoInfo(STAGE2_BVID))
    mocks.bilibiliApi.fetchVideoStreamUrl.mockResolvedValue({ playUrl: true })
    mocks.getBilibiliPayload.mockReturnValue({ accept_description: ['高清 1080P'] })
    mocks.getBilibiliDash.mockReturnValue({
      video: [{ id: 80, base_url: 'https://cdn.example.com/v-raw.m4s' }],
      audio: [{ base_url: 'https://cdn.example.com/a.m4s' }]
    })
    mocks.dedupeBilibiliVideoStreams.mockImplementation((streams: unknown[]) => streams ?? [])
    mocks.collectBilibiliStreamUrls.mockImplementation((stream?: { base_url?: string }) => stream?.base_url ? [stream.base_url] : [])
    mocks.pickBilibiliStreamUrl.mockReturnValue('picked-video')
    mocks.pickFirstBilibiliStreamUrl.mockReturnValue('picked-audio')
    mocks.bilibiliProcessVideos.mockResolvedValue({
      videoList: [{ id: 80, base_url: 'https://cdn.example.com/v-picked.m4s' }],
      accept_description: ['高清 1080P'],
      selectedQuality: '高清 1080P'
    })
    mocks.getvideosize.mockResolvedValue('12.34')
    mocks.submitMedia.mockImplementation((_platform, _key, _owner, task) => task())
    mergeWithRealResult(32)
    mocks.uploadFile.mockResolvedValue(true)

    const downloadFailure = new Error('阶段二下载超时')
    let callCount = 0
    mocks.downloadFile.mockImplementation(async (_url: string, opt: { title: string }) => {
      callCount += 1
      if (callCount === 1) throw downloadFailure
      const filepath = join(commonMock.tempDri.video, opt.title)
      writeFileSync(filepath, 'part')
      return { filepath, totalBytes: 4 }
    })

    expect(await newPush().getdata({ 'dynamic-av-1': av1, 'dynamic-av-2': av2 } as never)).toBe(true)
    expect(hostLogger().error).toHaveBeenCalledExactlyOnceWith(downloadFailure)
    expect(mocks.render).toHaveBeenCalledTimes(2)
    expect(mocks.addDynamicCache).toHaveBeenCalledTimes(3)
  })
})
