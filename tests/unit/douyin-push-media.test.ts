/**
 * 抖音推送 `getdata()` 卡片之后那段的刻画测试：二次解析（视频下载 / 图集转发 / 文章跳过）、
 * 发卡门禁、已推标记与直播状态。
 *
 * 从 `DouYinpush.getdata()` 或强推命令驱动、不直接调 `parsePushMedia`：锁的是对外可见行为，
 * 内部方法怎么拆、怎么搬目录都不该让这些断言跟着改，否则它们就不再是重构的证据。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

import * as pushSend from '../../src/module/platform/common/push-send'
import type { getDouyinID } from '../../src/module/platform/douyin/getid'
import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'
import type { DouyinPushItem } from '../../src/types/config'
import { PluginContextDouble } from '../helpers/plugin-context'

const fallbackTempDri = vi.hoisted(() => ({ images: '', video: '' }))
const getCacheManagerMock = vi.hoisted(() => vi.fn())

const commonMock = vi.hoisted(() => ({
  tempDri: fallbackTempDri,
  count: (value: unknown) => String(value ?? 0),
  convertTimestampToDateTime: () => '2026-08-18 08:00:00',
  removeFile: vi.fn()
}))

const configMock = vi.hoisted(() => ({
  app: {},
  bilibili: { push: {} },
  pushlistParseFailed: () => false,
  update: vi.fn(),
  cookies: { douyin: 'sessionid=hoisted' },
  douyin: {
    autoResolution: false,
    liveImageMergeMode: undefined as 'continuous' | 'independent' | undefined,
    // 出厂默认，与 config/default_config/douyin.yaml 一致
    douyinCdnProbe: true as unknown,
    // 解析侧同名键，推送侧不该读到它们：读到任何一个，自动画质基准那一例都会从 1080p 落到 720p
    videoQuality: '540p',
    maxAutoVideoSize: 1,
    push: {
      switch: true,
      parsedynamic: true,
      pushVideoQuality: 'adapt',
      pushMaxAutoVideoSize: 0
    }
  },
  pushlist: { douyin: [] as DouyinPushItem[] },
  upload: { filelimit: 200 }
}))

/** 合并转发按 `Version.BotName` 分流，逐例改写它 */
const versionMock = vi.hoisted(() => ({ BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }))

/** 认得出来的请求头底子，断言靠它证明 `baseHeaders` 真被展开进去了 */
const baseHeadersMock = vi.hoisted(() => ({ 'User-Agent': 'test-ua' }))

const mocks = vi.hoisted(() => ({
  submitMedia: vi.fn<(platform: string, workKey: string, owner: string, task: () => Promise<unknown>) => Promise<unknown>>(),
  render: vi.fn(),
  downloadVideo: vi.fn(),
  getDouyinId: vi.fn<typeof getDouyinID>(),
  buildImages: vi.fn(),
  liveBatch: vi.fn(),
  fetchUserProfile: vi.fn(),
  fetchUserVideoList: vi.fn(),
  buildLivePayload: vi.fn(() => ({ live: 'payload' })),
  /** 非 Miao 分支的合并转发入口 */
  makeForwardMsg: vi.fn(),
  /** Miao 分支的合并转发入口 */
  botMakeForwardMsg: vi.fn(),
  shouldFilter: vi.fn(),
  addAwemeCache: vi.fn(),
  updateLiveStatus: vi.fn(),
  completeLivePushTarget: vi.fn(),
  fetchShortUrl: vi.fn()
}))

vi.mock('../../src/module/utils/host/Base', () => ({
  Base: class {
    e: unknown
    amagi = { douyin: { fetchUserProfile: mocks.fetchUserProfile, fetchUserVideoList: mocks.fetchUserVideoList } }

    constructor (event: unknown) {
      this.e = event
    }
  }
}))
vi.mock('../../src/module/utils/ErrorHandler/index', () => ({ wrapWithErrorHandler: (fn: unknown) => fn }))
vi.mock('../../src/module/utils/Network/index', () => ({ baseHeaders: baseHeadersMock }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.render }))
vi.mock('../../src/module/utils/host/Common', () => ({ default: commonMock }))
vi.mock('../../src/module/utils/parse/ParseCoordinator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/utils/parse/ParseCoordinator')>()),
  getSharedParseCoordinator: () => ({ submitMedia: mocks.submitMedia })
}))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadVideo: mocks.downloadVideo,
  downloadFile: vi.fn()
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn(async (url: string) => url) }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: versionMock }))

vi.mock('../../src/module/db/index', () => ({
  cleanOldDynamicCache: vi.fn(),
  getDouyinDB: async () => ({
    shouldFilter: mocks.shouldFilter,
    addAwemeCache: mocks.addAwemeCache,
    updateLiveStatus: mocks.updateLiveStatus,
    completeLivePushTarget: mocks.completeLivePushTarget,
    getLiveStatus: vi.fn(),
    hasHistory: vi.fn(),
    isAwemePushed: vi.fn(),
    syncConfigSubscriptions: vi.fn()
  })
}))

vi.mock('../../src/module/platform/douyin/getid', () => ({
  getDouyinID: mocks.getDouyinId
}))
vi.mock('../../src/module/platform/douyin/shared/work-images', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/douyin/shared/work-images')>()),
  buildDouyinWorkImageMessages: mocks.buildImages
}))

vi.mock('../../src/module/platform/douyin/shared/live', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/douyin/shared/live')>()),
  buildDouyinLivePayload: mocks.buildLivePayload
}))

// 上面的 work-images 替身若因模块搬家脱靶，真实现会经这里去下实况图；挡住免得打真网络
vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: mocks.liveBatch,
  buildLivePhotoTipMessage: vi.fn(async () => ({ type: 'text', text: '实况图提示' }))
}))

// 显式给出 fetchShortUrl：替身成 {} 时调用抛 TypeError 被吞成「回退」，签发路径等于没测
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: { fetchShortUrl: mocks.fetchShortUrl },
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: vi.fn() }
}))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/cache/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/utils/cache/runtime')>()),
  getCacheManager: getCacheManagerMock
}))
vi.mock('../../src/module/platform/bilibili/index', () => ({ Bilibilipush: vi.fn(), getBilibiliID: vi.fn() }))
vi.mock('../../src/module/platform/douyin/index', async () => ({
  DouYinpush: (await import('../../src/module/platform/douyin/push/push')).DouYinpush,
  getDouyinID: mocks.getDouyinId
}))

import { getHotReloadRuntime } from '../../src/module/hot-reload/index'
import { DouYinpush } from '../../src/module/platform/douyin/push/push'
import { beginMediaUse, currentMediaDirectories } from '../../src/module/utils/cache/media-scope'
import { CacheManager, createCacheLifecycle } from '../../src/module/utils/cache/workspace'
import { ParseCoordinator } from '../../src/module/utils/parse/ParseCoordinator'

Object.defineProperty(commonMock, 'tempDri', {
  get: () => currentMediaDirectories() ?? fallbackTempDri
})

const MB = 1024 * 1024
const URL_720 = 'https://v.example.com/720p.mp4'
const URL_1080 = 'https://v.example.com/1080p.mp4'
const URL_H264 = 'https://v.example.com/h264.mp4'

const bitRate = (definition: string, sizeMb: number, url: string) => ({
  format: 'mp4',
  video_extra: JSON.stringify({ definition }),
  play_addr: { data_size: sizeMb * MB, url_list: [url, `${url}?backup`] }
})

// 720p 故意排在下标 0：「取 [0]」和「按档位挑」才分得出来；1080p 的 150MB 卡在 filelimit 的 100 与 200 之间
const videoField = (bitRates: unknown[] = [bitRate('720p', 30, URL_720), bitRate('1080p', 150, URL_1080)]) => ({
  bit_rate: bitRates,
  play_addr: { uri: 'v-uri', url_list: ['https://v.example.com/play.mp4'] },
  play_addr_h264: { url_list: [URL_H264] }
})

const userInfo = {
  data: {
    user: {
      avatar_larger: { uri: 'avatar-uri' },
      unique_id: 'douyin-id',
      short_id: '',
      follower_count: 1,
      total_favorited: 2,
      following_count: 3,
      nickname: '博主'
    }
  }
}
const workDetail = (overrides: Record<string, unknown> = {}) => ({
  aweme_id: 'work-1',
  aweme_type: 0,
  share_url: 'https://www.douyin.com/video/work-1',
  desc: '作品描述',
  author: { sec_uid: 'sec-1', nickname: '博主' },
  statistics: { digg_count: 1, comment_count: 2, share_count: 3, collect_count: 4 },
  user_info: userInfo,
  video: videoField(),
  ...overrides
})

const defaultTargets = () => [{ groupId: 'group-1', botId: 'bot-1' }]

const workItem = (detail: Record<string, unknown>, targets = defaultTargets()) => ({
  remark: '博主',
  sec_uid: 'sec-1',
  create_time: Date.now(),
  targets,
  pushType: 'post',
  Detail_Data: detail,
  avatar_img: '',
  living: false
})

const images = [
  { url_list: ['https://p.example.com/1-0.jpg', 'https://p.example.com/1-1.jpg', 'https://p.example.com/1-2.jpg'] },
  { url_list: ['https://p.example.com/2-0.jpg', 'https://p.example.com/2-1.jpg', 'https://p.example.com/2-2.jpg'] }
]
const music = { title: '配乐', play_url: { url_list: ['https://m.example.com/bgm.mp3'] } }
const imageMessages = [{ type: 'image', url: 'https://p.example.com/1-2.jpg' }]

const imageWork = (overrides: Record<string, unknown> = {}) => workDetail({
  aweme_type: 68,
  share_url: 'https://www.douyin.com/note/work-1',
  images,
  music,
  video: undefined,
  ...overrides
})

// 故意带上 video 与 images：类型判定要靠 aweme_type 163 压过它们
const articleWork = () => workDetail({ aweme_type: 163, images })

const liveDetail = () => ({
  user_info: userInfo,
  room_data: { owner: { web_rid: 'web-rid-1' } },
  live_data: {
    data: {
      data: [{ title: '直播标题', owner: { web_rid: 'web-rid-1' } }],
      partition_road_map: { partition: { title: '分区' } }
    }
  },
  liveStatus: { liveStatus: 'open', isChanged: true, isliving: true }
})

const liveItem = (targets = defaultTargets()) => ({
  remark: '主播',
  sec_uid: 'sec-1',
  create_time: Date.now(),
  targets,
  pushType: 'live',
  Detail_Data: liveDetail(),
  avatar_img: '',
  living: true
})

const staticRule = (title: string) => ({ urlOrder: [2, 1, 0], skipWhenMissing: false, title })

const LIVE_TEMP = '/tmp/dy-live-1.mp4'

/** 模拟 work-images 中途落盘：先往 sink 里登记临时文件，再交给 `finish` 决定成功还是抛错 */
const sinkTempThen = (finish: () => unknown) =>
  mocks.buildImages.mockImplementation(async (_images: unknown, options: { tempFileSink: Array<{ filepath: string, totalBytes: number }> }) => {
    options.tempFileSink.push({ filepath: LIVE_TEMP, totalBytes: 1 })
    return finish()
  })

let sendMsg: Mock
let botAccount: { pickGroup: Mock, makeForwardMsg: Mock }
let hostLogger: Record<'debug' | 'error' | 'info' | 'warn' | 'mark', Mock>

/** `pickGroup` 必须每次返回同一个对象：`sendToGroup` 先拿它做真值判断再取一次发送 */
const installBot = (): void => {
  sendMsg = vi.fn(async () => ({ message_id: 'msg-1' }))
  const group = { sendMsg, makeForwardMsg: mocks.makeForwardMsg }
  botAccount = { pickGroup: vi.fn(() => group), makeForwardMsg: mocks.botMakeForwardMsg }
  vi.stubGlobal('Bot', { 'bot-1': botAccount, makeForwardMsg: vi.fn() })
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
  mocks.submitMedia.mockReset().mockImplementation((_platform, _key, _owner, task) => task())
  hostLogger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn(), mark: vi.fn() }
  vi.stubGlobal('logger', {
    ...hostLogger,
    blue: (value: unknown) => String(value),
    cyan: (value: unknown) => String(value),
    green: (value: unknown) => String(value),
    magenta: (value: unknown) => String(value),
    red: (value: unknown) => String(value),
    yellow: (value: unknown) => String(value)
  })
  installBot()

  versionMock.BotName = 'TRSS-Yunzai'
  configMock.app = { removeCache: false }
  configMock.pushlist.douyin = []
  // 与 hoisted 时的值不同：图集 headers 那一例靠它证明 Cookie 是调用时才取的
  configMock.cookies.douyin = 'sessionid=live-cookie'
  configMock.douyin.autoResolution = false
  configMock.douyin.liveImageMergeMode = undefined
  configMock.douyin.douyinCdnProbe = true
  configMock.douyin.push.parsedynamic = true
  configMock.douyin.push.pushVideoQuality = 'adapt'
  configMock.douyin.push.pushMaxAutoVideoSize = 0
  configMock.upload.filelimit = 200

  mocks.render.mockResolvedValue({ type: 'poster' })
  // 每次给新对象：renderPushCard 会就地改写返回值的 is_mp4
  mocks.getDouyinId.mockImplementation(async () => parseSucceeded({ type: 'one_work', is_mp4: true }))
  mocks.shouldFilter.mockResolvedValue(false)
  mocks.downloadVideo.mockResolvedValue(true)
  mocks.buildImages.mockResolvedValue({ messages: imageMessages, tempFiles: [], generatedLivePhoto: false })
  mocks.liveBatch.mockResolvedValue({ results: [], tempFiles: [], generatedLivePhoto: false })
  mocks.makeForwardMsg.mockImplementation((nodes: unknown[]) => ({ type: 'forward', nodes }))
  mocks.botMakeForwardMsg.mockImplementation(async (nodes: unknown[]) => ({ type: 'miao-forward', nodes }))
  // 默认签发失败，卡片二维码回退原链接；只有专门测短链的用例才改成成功
  mocks.fetchShortUrl.mockRejectedValue(new Error('短链签发失败'))
})

afterEach(() => {
  restoreRuntime()
})

const run = async (data: Record<string, unknown>) => await new DouYinpush().getdata(data as never)

const expectDownloadedFrom = (url: string): void => {
  expect(mocks.downloadVideo).toHaveBeenCalledExactlyOnceWith(
    undefined,
    expect.objectContaining({ video_url: url }),
    expect.anything()
  )
}
const runWork = async (detail: Record<string, unknown>, targets = defaultTargets()) =>
  await run({ 'post_work-1': workItem(detail, targets) })

describe('Q8 推送共享准入', () => {
  it.each([false, true])('图文与实况转发不进入视频共享准入（实况=%s）', async (livePhoto) => {
    if (livePhoto) mocks.buildImages.mockResolvedValueOnce({ messages: [{ type: 'video', file: 'live-photo.mp4' }], tempFiles: [], generatedLivePhoto: true })
    expect(await runWork(imageWork())).toBe(true)
    expect(mocks.submitMedia).not.toHaveBeenCalled()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.buildImages).toHaveBeenCalledTimes(1)
    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(mocks.addAwemeCache).toHaveBeenCalledTimes(1)
  })

  it('队满不创建二次媒体，卡片仍按原规则记账', async () => {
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
      platform: 'douyin',
      target: { type: 'work-id', value: `q8:full:douyin:${index}` },
      scope: { type: 'private', id: 'q8:full:douyin' },
      owner: `q8:full:douyin:${index}`
    }, hold))
    try {
      await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(2))
      jobs.push(...Array.from({ length: 10 }, (_, index) => coordinator.submit({
        platform: 'douyin',
        target: { type: 'work-id', value: `q8:queued:douyin:${index}` },
        scope: { type: 'private', id: 'q8:full:douyin' },
        owner: `q8:queued:douyin:${index}`
      }, hold)))
      expect(getSharedParseCoordinator()).toBe(coordinator)
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 2, running: 2, queued: 10 })
      mocks.submitMedia.mockImplementation((platform, key, owner, task) => coordinator.submitMedia(platform, key, owner, task))
      await runWork(workDetail())
      expect(mocks.submitMedia).toHaveBeenCalledTimes(1)
      expect(sendMsg).toHaveBeenCalledTimes(1)
      expect(mocks.downloadVideo).not.toHaveBeenCalled()
      expect(mocks.buildImages).not.toHaveBeenCalled()
      expect(mocks.addAwemeCache).toHaveBeenCalled()
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 2, running: 2, queued: 10 })
    } finally {
      pending.resolve()
      await Promise.all(jobs).finally(() => Object.assign(runtime, previous))
      mocks.submitMedia.mockImplementation((_platform, _key, _owner, task) => task())
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, queued: 0, pending: 0 })
    }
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
    mocks.downloadVideo.mockImplementation(async (_e, _options, upload) => botAccount.pickGroup(upload.activeOption.group_id).sendMsg({ type: 'video' }))
    const task = runWork(workDetail(), [{ botId: 'bot-1', groupId: 'group-1' }, { botId: 'bot-1', groupId: 'group-2' }])
    try {
      await vi.waitFor(() => expect(videos).toBe(1))
      expect(sendMsg).toHaveBeenCalledTimes(2)
      expect(mocks.submitMedia.mock.calls.map(call => call.slice(0, 3))).toEqual([['douyin', 'q8:push:douyin:post_work-1:bot-1:group-1', 'q8:push:douyin']])
      expect(scheduler.getSnapshot().running).toBe(1)
    } finally {
      pending.resolve({ message_id: 'sent' })
      await task
    }
    expect(videos).toBe(2)
    expect(mocks.submitMedia).toHaveBeenCalledTimes(2)
  })
})

describe('A2 真实普通文章订阅入口', () => {
  const feCover = 'https://mock.invalid/article/fe.png'
  const contentCover = 'https://mock.invalid/article/content.png'
  const bodyCover = 'https://mock.invalid/article/body.png'
  const secondBody = 'https://mock.invalid/article/body-2.png'
  const videoCover = 'https://mock.invalid/article/video.png'
  const bodyImages = [
    { markdown_url: bodyCover, ai_high_image_url: bodyCover, high_image_url: 'https://mock.invalid/article/body-high.png', origin_image_url: 'https://mock.invalid/article/body-origin.png', url_list: [bodyCover] },
    { markdown_url: secondBody, ai_high_image_url: secondBody, url_list: [secondBody] }
  ]
  const markdown = `图前文字\n\n![正文首图](${bodyCover})\n\n图间文字\n\n![正文第二图](${secondBody})\n\n图后文字`
  const feData = (head: unknown, imageList = bodyImages) => JSON.stringify({ head_poster_list: head, image_list: imageList })
  const content = (head?: unknown) => JSON.stringify({ head_poster_list: head, markdown })
  const cases = [
    { name: 'A2-T01/T10/T11 F、C、B、V 都在，文章优先且正文不变', fe: feData({ url_list: [feCover] }), text: content({ url_list: [contentCover] }), cover: feCover, body: bodyCover },
    { name: 'A2-T02 无 F 取 C', fe: feData(undefined), text: content({ url_list: [contentCover] }), cover: contentCover, body: bodyCover },
    { name: 'A2-T03 无 F/C 时独立头图留空，正文候选 B', fe: feData(undefined), text: content(), cover: '', body: bodyCover },
    { name: 'A2-T04 无 F/C/B 时不取 V，仍发摘要卡', fe: feData(undefined, []), text: content(), cover: '', body: '' },
    { name: 'A2-T05 fe_data 损坏仍取 C', fe: '{', text: content({ url_list: [contentCover] }), cover: contentCover, body: '' },
    { name: 'A2-T06 article_content 损坏仍取 F', fe: feData({ url_list: [feCover] }), text: '{', cover: feCover, body: bodyCover },
    { name: 'A2-T07 两处损坏不取 V，仍发摘要卡', fe: '{', text: '{', cover: '', body: '' },
    { name: 'A2-T08 F 首项为空继续选后项', fe: feData({ url_list: ['', feCover] }), text: content({ url_list: [contentCover] }), cover: feCover, body: bodyCover },
    { name: 'A2-T09 F 列表形状错误仍取 C', fe: feData({ url_list: feCover }), text: content({ url_list: [contentCover] }), cover: contentCover, body: bodyCover },
    { name: 'A2-T09 F 只有非字符串仍取 C', fe: feData({ url_list: [null, false, 1, {}] }), text: content({ url_list: [contentCover] }), cover: contentCover, body: bodyCover },
    { name: 'A2-T13 跳过 F 中 HEIF 后消费 JPEG 备选', fe: feData({ url_list: ['https://mock.invalid/article/head.png?format=heif', 'https://mock.invalid/article/backup.jpeg'] }), text: content({ url_list: [contentCover] }), cover: 'https://mock.invalid/article/backup.jpeg', body: bodyCover }
  ]

  it.each(cases)('$name', async testCase => {
    const detail = workDetail({
      aweme_type: 163,
      article_info: { article_title: '文章标题', fe_data: testCase.fe, article_content: testCase.text },
      video: { ...videoField(), cover: { url_list: [videoCover] } },
      images
    })
    const before = structuredClone(detail)
    expect(await runWork(detail)).toBe(true)

    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/dynamic', expect.objectContaining({
      image_url: testCase.cover,
      article_body_image_url: testCase.body,
      desc: '作品描述',
      dianzan: '1',
      pinglun: '2',
      share: '3',
      shouchang: '4',
      username: '博主',
      create_time: '2026-08-18 08:00:00',
      share_url: 'https://www.douyin.com/article/work-1',
      dynamicTYPE: '抖音作品列表推送'
    }))
    expect(detail).toEqual(before)
    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.buildImages).not.toHaveBeenCalled()
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.botMakeForwardMsg).not.toHaveBeenCalled()
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'AI 高清', first: { ai_high_image_url: bodyCover, high_image_url: 'high', origin_image_url: 'origin', markdown_url: 'markdown' }, expected: bodyCover },
    { name: '高清', first: { high_image_url: bodyCover, origin_image_url: 'origin', markdown_url: 'markdown' }, expected: bodyCover },
    { name: '原图', first: { origin_image_url: bodyCover, markdown_url: 'markdown' }, expected: bodyCover },
    { name: 'Markdown', first: { markdown_url: bodyCover }, expected: bodyCover },
    { name: '首项正规化后被丢弃', first: { ai_high_image_url: bodyCover }, expected: secondBody }
  ])('A2-06 正文首图取$name，不扫描后续图提高画质', async ({ first, expected }) => {
    const detail = workDetail({
      aweme_type: 163,
      article_info: { fe_data: JSON.stringify({ image_list: [first, bodyImages[1]] }), article_content: content() }
    })
    expect(await runWork(detail)).toBe(true)
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/dynamic', expect.objectContaining({
      image_url: '', article_body_image_url: expected
    }))
  })

  it('A2-10 渲染失败保留未推状态，不下载或发送附加图片', async () => {
    mocks.render.mockResolvedValue(false)
    expect(await runWork(workDetail({
      aweme_type: 163,
      article_info: { fe_data: feData(undefined, []), article_content: content() }
    }))).toBe(true)
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/dynamic', expect.objectContaining({
      image_url: '', article_body_image_url: ''
    }))
    expect(sendMsg).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.buildImages).not.toHaveBeenCalled()
  })

  it.each(['favorite', 'recommend'])('A2-T12 %s 文章保持通用 selector 的正文图来源', async pushType => {
    const item = {
      ...workItem(workDetail({
        aweme_type: 163,
        article_info: { fe_data: feData({ url_list: [feCover] }), article_content: content({ url_list: [contentCover] }) },
        source_user_info: userInfo
      })),
      pushType
    }
    expect(await run({ [`${pushType}_work-1`]: item })).toBe(true)
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith(`douyin/${pushType}-list`, expect.objectContaining({ image_url: bodyCover }))
    expect(mocks.render.mock.calls[0]?.[1]).not.toHaveProperty('article_body_image_url')
  })

  it.each([
    { name: '视频', detail: workDetail({ video: { ...videoField(), cover: { url_list: [videoCover] } } }), cover: videoCover },
    { name: '图集', detail: imageWork(), cover: 'https://p.example.com/1-2.jpg' }
  ])('A2-T12 $name 的普通推送不带文章字段', async ({ detail, cover }) => {
    expect(await runWork(detail)).toBe(true)
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/dynamic', expect.objectContaining({ image_url: cover }))
    expect(mocks.render.mock.calls[0]?.[1]).not.toHaveProperty('article_body_image_url')
  })
})

describe('视频作品的二次解析', () => {
  it('getid 未解析仍基于已有视频数据下载，发卡成功后照写标记', async () => {
    mocks.getDouyinId.mockResolvedValueOnce(parseUnresolved('无法识别推送分享链接'))

    expect(await runWork(workDetail())).toBe(true)

    expect(mocks.getDouyinId).toHaveBeenCalledExactlyOnceWith('https://www.douyin.com/video/work-1', false)
    expect(mocks.render).toHaveBeenCalledOnce()
    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expectDownloadedFrom(URL_720)
    expect(mocks.buildImages).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('autoResolution 关闭时下载 bit_rate[0] 的 url_list[0]', async () => {
    await runWork(workDetail())

    expectDownloadedFrom(URL_720)
  })

  it('下载请求逐项：时间戳文件名、desc 文件名、清空 Cookie 的请求头、候选与 resource 键', async () => {
    await runWork(workDetail())

    expect(mocks.downloadVideo).toHaveBeenCalledExactlyOnceWith(
      undefined,
      {
        video_url: URL_720,
        title: { timestampTitle: expect.stringMatching(/^tmp_\d+\.mp4$/), originTitle: '作品描述.mp4' },
        // douyinBaseHeaders 自带 ck，下载这一跳被显式覆盖成空串
        headers: { ...baseHeadersMock, Referer: URL_720, Cookie: '' },
        candidates: [URL_720, `${URL_720}?backup`],
        // 与解析侧同一格式，两条链路共用一本 CDN 地址簿
        resource: 'douyin:work-1:video',
        probeCdn: true
      },
      expect.anything()
    )
  })

  describe('douyinCdnProbe 开关', () => {
    it('开着时带 probeCdn: true', async () => {
      await runWork(workDetail())

      expect(mocks.downloadVideo.mock.calls[0]?.[1]).toMatchObject({ probeCdn: true })
    })

    it('关掉时带 probeCdn: false', async () => {
      configMock.douyin.douyinCdnProbe = false

      await runWork(workDetail())

      expect(mocks.downloadVideo.mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
    })

    it('键缺失时不测速 —— 默认值写在 yaml 里，读取侧只认布尔真值', async () => {
      configMock.douyin.douyinCdnProbe = undefined

      await runWork(workDetail())

      expect(mocks.downloadVideo.mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
    })

    // 读的是 `=== true`，所以 YAML 里被写成字符串 'true' 之类的脏值不会被当成开启
    it('只认布尔真值，字符串不算开', async () => {
      configMock.douyin.douyinCdnProbe = 'true'

      await runWork(workDetail())

      expect(mocks.downloadVideo.mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
    })
  })

  // 推送侧回退顺序是 firstBitRate → h264：主地址取自 bit_rate[0] 时，候选也必须从它来，拿 h264 凑会让主地址与备胎指向不同转码结果
  it('autoResolution 关闭时候选与主地址同源于 bit_rate[0]，不混进 h264', async () => {
    await runWork(workDetail())

    const [, options] = mocks.downloadVideo.mock.calls[0] as [unknown, { video_url: string, candidates: string[] }]
    expect(options.candidates).toEqual([URL_720, `${URL_720}?backup`])
    expect(options.candidates).not.toContain(URL_H264)
  })

  it('bit_rate 为空回退 h264 时，候选同样来自 h264', async () => {
    await runWork(workDetail({ video: videoField([]) }))

    expect(mocks.downloadVideo).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.objectContaining({ video_url: URL_H264, candidates: [URL_H264] }),
      expect.anything()
    )
  })

  it('autoResolution 开启时候选来自选中那一路，带 uri 时 snssdk 兜底垫在末位', async () => {
    configMock.douyin.autoResolution = true
    const picked = { ...bitRate('1080p', 150, URL_1080), play_addr: { data_size: 150 * MB, uri: 'v1080-uri', url_list: [URL_1080, `${URL_1080}?backup`] } }
    await runWork(workDetail({ video: videoField([bitRate('720p', 30, URL_720), picked]) }))

    const [, options] = mocks.downloadVideo.mock.calls[0] as [unknown, { video_url: string, candidates: string[] }]
    expect(options.video_url).toBe(URL_1080)
    expect(options.candidates).toEqual([URL_1080, `${URL_1080}?backup`, 'https://aweme.snssdk.com/aweme/v1/play/?video_id=v1080-uri'])
  })

  it('下载走主动发送，目标是当前 target 的 bot 与群', async () => {
    await runWork(workDetail())

    expect(mocks.downloadVideo.mock.calls[0]?.[2]).toEqual({ active: true, activeOption: { uin: 'bot-1', group_id: 'group-1' } })
  })

  it('卡片先于下载发出', async () => {
    await runWork(workDetail())

    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(sendMsg.mock.invocationCallOrder[0]).toBeLessThan(mocks.downloadVideo.mock.invocationCallOrder[0] ?? -Infinity)
  })

  it('下载完写已推标记并返回 true', async () => {
    expect(await runWork(workDetail())).toBe(true)

    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  it('autoResolution 关闭且 bit_rate 为空时回退 play_addr_h264', async () => {
    await runWork(workDetail({ video: videoField([]) }))

    expectDownloadedFrom(URL_H264)
  })

  describe('autoResolution 开启时三个推送侧键都真被读到', () => {
    const cases: Array<{ name: string, setup: () => void, url: string }> = [
      { name: '基准：filelimit 200 装得下 150MB 的 1080p', setup: () => {}, url: URL_1080 },
      { name: 'filelimit 100 装不下 1080p，落到 720p', setup: () => { configMock.upload.filelimit = 100 }, url: URL_720 },
      // 若 0 表示「不设限」就会选 1080p；落到 720p 说明它经 `|| 100` 回落成了 100
      { name: 'filelimit 0 回落到 100 而不是不设限', setup: () => { configMock.upload.filelimit = 0 }, url: URL_720 },
      { name: 'pushMaxAutoVideoSize 100 在 adapt 下收紧上限', setup: () => { configMock.douyin.push.pushMaxAutoVideoSize = 100 }, url: URL_720 },
      { name: 'pushVideoQuality 720p 固定档位', setup: () => { configMock.douyin.push.pushVideoQuality = '720p' }, url: URL_720 }
    ]
    for (const { name, setup, url } of cases) {
      it(name, async () => {
        configMock.douyin.autoResolution = true
        setup()

        await runWork(workDetail())

        expectDownloadedFrom(url)
      })
    }
  })

  it('autoResolution 开启且 bit_rate 为空：挑源抛错被吞成一条 error，不下载、照写标记', async () => {
    configMock.douyin.autoResolution = true

    expect(await runWork(workDetail({ video: videoField([]) }))).toBe(true)

    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(new Error('接口没有返回任何视频源'))
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  it('S05/S07 仅 ByteVC1 源时向 downloadVideo 第 3 参透传 forceH264: true，H.264 源不传', async () => {
    configMock.douyin.autoResolution = true
    const bytevc1Item = {
      format: 'mp4',
      gear_name: 'adapt_lowest_720_1',
      is_bytevc1: 1,
      video_extra: JSON.stringify({ definition: '720p' }),
      play_addr: { data_size: 10 * 1024 * 1024, url_list: ['https://v.example.com/push-bvc1.mp4'] }
    }

    expect(await runWork(workDetail({ video: videoField([bytevc1Item]) }))).toBe(true)
    expect(mocks.downloadVideo).toHaveBeenCalledTimes(1)
    expect(mocks.downloadVideo.mock.calls[0]?.[2]).toEqual({
      active: true,
      activeOption: { uin: 'bot-1', group_id: 'group-1' },
      forceH264: true
    })

    mocks.downloadVideo.mockClear()
    expect(await runWork(workDetail())).toBe(true)
    expect(mocks.downloadVideo.mock.calls[0]?.[2]).toEqual({
      active: true,
      activeOption: { uin: 'bot-1', group_id: 'group-1' }
    })
  })

  it('aweme_type 0 却没有 video 字段：取不到下载地址被吞，不下载', async () => {
    expect(await runWork(workDetail({ video: undefined }))).toBe(true)

    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(new Error('取不到可用的视频下载地址'))
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).toHaveBeenCalledOnce()
  })

  it('downloadVideo 抛错：一条 error，已推标记照写，返回 true', async () => {
    const failure = new Error('下载失败')
    mocks.downloadVideo.mockRejectedValueOnce(failure)

    expect(await runWork(workDetail())).toBe(true)

    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(failure)
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  it('短链签发成功：卡片 share_url 是短链，签发目标是播放直链', async () => {
    mocks.fetchShortUrl.mockResolvedValueOnce({ data: { data: 'https://v.douyin.com/short/' } })

    await runWork(workDetail())

    expect(mocks.fetchShortUrl).toHaveBeenCalledExactlyOnceWith({ target: 'https://aweme.snssdk.com/aweme/v1/play/?video_id=v-uri' }, { timeout: 5000 })
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/dynamic', expect.objectContaining({ share_url: 'https://v.douyin.com/short/' }))
  })

  it('parsedynamic 关闭时只发卡、不下载，已推标记照写', async () => {
    configMock.douyin.push.parsedynamic = false

    await runWork(workDetail())

    expect(sendMsg).toHaveBeenCalledOnce()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })
})

describe('发卡门禁与已推标记', () => {
  it('发卡 reject：不下载、不写标记，一条 error，返回 true', async () => {
    const failure = new Error('风控')
    sendMsg.mockRejectedValueOnce(failure)

    expect(await runWork(workDetail())).toBe(true)

    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(failure)
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
  })

  it('发卡返回值没有 message_id：不下载、不写标记', async () => {
    sendMsg.mockResolvedValueOnce({})

    expect(await runWork(workDetail())).toBe(true)

    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('被过滤：不识别、不出图、不发卡、不下载，已推标记照写', async () => {
    mocks.shouldFilter.mockResolvedValueOnce(true)
    const item = workItem(workDetail())

    await run({ 'post_work-1': item })

    expect(mocks.shouldFilter).toHaveBeenCalledExactlyOnceWith(item, [])
    expect(mocks.getDouyinId).not.toHaveBeenCalled()
    expect(mocks.render).not.toHaveBeenCalled()
    expect(sendMsg).not.toHaveBeenCalled()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  // 现状：sendToGroup 对 bot/群不存在返回 PUSH_HANDLED_WITHOUT_SEND，算已处理，所以二次解析照跑
  it('bot 不存在：兜底算已处理，照样下载并写标记', async () => {
    vi.stubGlobal('Bot', { makeForwardMsg: mocks.botMakeForwardMsg })

    expect(await runWork(workDetail())).toBe(true)

    expect(hostLogger.warn).toHaveBeenCalledExactlyOnceWith('botbot-1不存在或群group-1不存在')
    expectDownloadedFrom(URL_720)
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  it('两个 target 一成一败：只渲染一次，下载与标记只落在成功的那个群', async () => {
    sendMsg.mockResolvedValueOnce({ message_id: 'msg-1' }).mockRejectedValueOnce(new Error('风控'))

    await runWork(workDetail(), [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }])

    expect(mocks.render).toHaveBeenCalledOnce()
    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(mocks.downloadVideo).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.anything(),
      { active: true, activeOption: { uin: 'bot-1', group_id: 'group-1' } }
    )
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  it('同批第一条出图失败：它不发卡不写标记，第二条照常', async () => {
    mocks.render.mockResolvedValueOnce(false)

    await run({
      'post_work-1': workItem(workDetail()),
      'post_work-2': workItem(workDetail({ aweme_id: 'work-2' }))
    })

    expect(sendMsg).toHaveBeenCalledOnce()
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-2', 'sec-1', 'group-1', 'post')
  })

  it('同批第一条 getid 未解析不截断后续条目，两张卡都发出并写标记', async () => {
    mocks.getDouyinId.mockResolvedValueOnce(parseUnresolved('无法识别第一条推送链接'))

    expect(await run({
      'post_work-1': workItem(imageWork()),
      'post_work-2': workItem(imageWork({ aweme_id: 'work-2', share_url: 'https://www.douyin.com/note/work-2' }))
    })).toBe(true)

    expect(mocks.getDouyinId).toHaveBeenCalledTimes(2)
    expect(mocks.getDouyinId).toHaveBeenNthCalledWith(1, 'https://www.douyin.com/note/work-1', false)
    expect(mocks.getDouyinId).toHaveBeenNthCalledWith(2, 'https://www.douyin.com/note/work-2', false)
    expect(mocks.render).toHaveBeenCalledTimes(2)
    expect(sendMsg).toHaveBeenCalledTimes(3)
    expect(mocks.buildImages).toHaveBeenCalledTimes(1)
    expect(mocks.addAwemeCache.mock.calls).toEqual([
      ['work-1', 'sec-1', 'group-1', 'post'],
      ['work-2', 'sec-1', 'group-1', 'post']
    ])
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  // 与 B站逐条跳过不同：renderPushCard 里没有 try，一条识别失败会中止整批
  it('同批第一条 getDouyinID reject：整批中止并返回 false，第二条不发卡', async () => {
    const failure = new Error('识别失败')
    mocks.getDouyinId.mockRejectedValueOnce(failure)

    expect(await run({
      'post_work-1': workItem(workDetail()),
      'post_work-2': workItem(workDetail({ aweme_id: 'work-2' }))
    })).toBe(false)

    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith('获取抖音动态列表失败', failure)
    expect(mocks.getDouyinId).toHaveBeenCalledExactlyOnceWith('https://www.douyin.com/video/work-1', false)
    expect(mocks.render).not.toHaveBeenCalled()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.buildImages).not.toHaveBeenCalled()
    expect(sendMsg).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
  })
})

describe('图集作品的二次解析', () => {
  const imageHeaders = () => ({ ...baseHeadersMock, Referer: 'https://www.douyin.com', Cookie: configMock.cookies.douyin })

  it.each(['TRSS-Yunzai', 'Miao-Yunzai'].flatMap(host =>
    ['trigger', 'custom', 'manager'].map(mode => ({ host, mode }))
  ))('订阅制卡完成前不投递：抖音作品图片 $host $mode，甲群强推只到乙群', async ({ host, mode }) => {
    versionMock.BotName = host
    const miao = host === 'Miao-Yunzai'
    configMock.app = { forwardAuthorMode: mode, forwardAuthorAccount: '809', forwardAuthorNickname: '作品: 作者' }
    configMock.pushlist.douyin = [{ sec_uid: 'sec-1', short_id: 'dy-test', remark: '博主', switch: true, pushTypes: ['post'], group_id: ['603:202'] }]
    mocks.fetchUserProfile.mockResolvedValue(userInfo)
    mocks.fetchUserVideoList.mockResolvedValue({
      data: {
        aweme_list: [imageWork({
          create_time: Math.floor(Date.now() / 1000),
          music: undefined,
          images: [images[0], { ...images[1], clip_type: 5, video: { play_addr: { url_list: ['https://p.example.com/live.mp4'] } } }]
        })]
      }
    })
    const real = await vi.importActual<typeof import('../../src/module/platform/douyin/shared/work-images')>('../../src/module/platform/douyin/shared/work-images')
    mocks.buildImages.mockImplementation(real.buildDouyinWorkImageMessages)
    vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file, summary: '作品配图' }) })
    const image = { type: 'image', file: 'https://p.example.com/1-2.jpg', summary: '作品配图' }
    const video = { type: 'video', file: `file://${LIVE_TEMP}` }
    const tip = { type: 'text', text: '实况图提示' }
    mocks.liveBatch.mockResolvedValue({ results: [undefined, { messages: [video] }], tempFiles: [{ filepath: LIVE_TEMP, totalBytes: 1 }], generatedLivePhoto: true })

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
      return { type: 'json', data: { app: 'com.tencent.multimsg', meta: { detail: { news, resid: 'dy-603', uniseq: 'dy-202' } } } }
    })
    const sdk = { uin: 202 }
    const raw = { c: sdk, makeForwardMsg: pack }
    const group = { raw, sendMsg, makeForwardMsg: pack }
    const other = { sendMsg: vi.fn(), makeForwardMsg: pack }
    const bot = { uin: 202, sdk, adapter: { id: 'QQ', name: 'ICQQ' }, makeForwardMsg: pack, pickGroup: vi.fn((id: string) => id === '603' ? group : other) }
    const defaultBot = { 202: bot, makeForwardMsg: pack, pickGroup: vi.fn(() => other), sendMsg: vi.fn() }
    vi.stubGlobal('Bot', defaultBot)
    vi.stubGlobal('plugin', PluginContextDouble)
    const { kkkPush: PushApp } = await import('../../src/apps/push')
    const app = new PushApp()
    const event = { msg: '#抖音强制推送', group_id: 601, user_id: 901, isMaster: true, reply: vi.fn() }
    const work = app.forcePush(event)
    try {
      const receiver = await Promise.race([entered.promise, work.then(() => '任务已结束但未进入制卡')])
      if (miao) expect(receiver).toBe(bot)
      else expect([group, raw]).toContain(receiver)
      expect(sendMsg.mock.calls).toEqual([[{ type: 'poster' }]])
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      const scheduled = [app.task ?? []].flat().find(task => task.name === '抖音更新推送')
      if (!scheduled) throw new Error('抖音定时任务没有注册')
      await (scheduled.fnc as () => Promise<void>)()
      const busyReply = vi.fn()
      await app.forcePush({ ...event, reply: busyReply })
      expect(busyReply).toHaveBeenCalledExactlyOnceWith('上一轮抖音推送还没跑完，这次没有执行')
      release.resolve()
      expect(await work).toBe(true)
      const author = mode === 'custom' ? { user_id: 809, nickname: '作品: 作者' } : { user_id: 2854196310, nickname: 'Q群管家' }
      const messages = miao ? [image, video, tip] : ['作品图片', image, video, tip]
      expect(pack).toHaveBeenCalledOnce()
      expect(pack.mock.calls[0][0].map(node => ({ user_id: node.user_id, nickname: node.nickname, message: [node.message].flat() })))
        .toEqual(messages.map(part => ({ ...author, message: [part] })))
      const old = miao
        ? ['2854196310: 作品配图', '2854196310: [视频]', '2854196310: 实况图提示']
        : ['匿名消息: 作品图片', '匿名消息: 作品配图', '匿名消息: [视频]', '匿名消息: 实况图提示']
      expect(sendMsg.mock.calls).toEqual([[{ type: 'poster' }], [{
        type: 'json',
        data: {
          app: 'com.tencent.multimsg',
          meta: {
            detail: {
              news: old.map(text => ({ text })), resid: 'dy-603', uniseq: 'dy-202'
            }
          }
        }
      }]])
      expect(sendMsg.mock.calls[1][0]).not.toHaveProperty('then')
      expect(other.sendMsg).not.toHaveBeenCalled()
      expect(defaultBot.sendMsg).not.toHaveBeenCalled()
      expect(defaultBot.pickGroup).not.toHaveBeenCalled()
      expect(bot.pickGroup.mock.calls.every(([id]) => id === '603')).toBe(true)
      expect(event.reply).not.toHaveBeenCalled()
      expect(mocks.fetchUserVideoList).toHaveBeenCalledExactlyOnceWith({ sec_uid: 'sec-1', number: 15 }, {})
      expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', '603', 'post')
      expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith(LIVE_TEMP, true)
    } finally {
      release.resolve()
      await work
    }
  })

  it('getid 未解析仍发卡写标记，但不伪造 one_work 去构建图集', async () => {
    mocks.getDouyinId.mockResolvedValueOnce(parseUnresolved('无法识别推送图集链接'))

    expect(await runWork(imageWork())).toBe(true)

    expect(mocks.getDouyinId).toHaveBeenCalledExactlyOnceWith('https://www.douyin.com/note/work-1', false)
    expect(mocks.render).toHaveBeenCalledOnce()
    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
    expect(mocks.buildImages).not.toHaveBeenCalled()
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('buildDouyinWorkImageMessages 的实参整体', async () => {
    await runWork(imageWork())

    expect(mocks.buildImages).toHaveBeenCalledExactlyOnceWith(images, {
      staticRule: staticRule('作品描述'),
      liveFallbackRule: staticRule('作品描述'),
      headers: imageHeaders(),
      imageHeaders: imageHeaders(),
      mergeMode: 'independent',
      bgmMusic: music,
      tempFileSink: expect.any(Array)
    })
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
  })

  it('图集合成转发后作为第二条消息发出', async () => {
    await runWork(imageWork())

    expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(['作品图片', ...imageMessages].map(message => ({
      user_id: 2854196310, nickname: 'Q群管家', message
    })))
    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(sendMsg.mock.calls[0]?.[0]).toEqual({ type: 'poster' })
    expect(sendMsg.mock.calls[1]?.[0]).toBe(mocks.makeForwardMsg.mock.results[0]?.value)
  })

  it('desc 为空串时标题回落到「抖音作品图片」', async () => {
    await runWork(imageWork({ desc: '' }))

    expect(mocks.buildImages).toHaveBeenCalledExactlyOnceWith(images, expect.objectContaining({
      staticRule: staticRule('抖音作品图片'),
      liveFallbackRule: staticRule('抖音作品图片')
    }))
  })

  it('liveImageMergeMode 配了 continuous 时原样透传', async () => {
    configMock.douyin.liveImageMergeMode = 'continuous'

    await runWork(imageWork())

    expect(mocks.buildImages).toHaveBeenCalledExactlyOnceWith(images, expect.objectContaining({ mergeMode: 'continuous' }))
  })

  // 写成模块级常量会冻在 import 那一刻的 hoisted 值上
  it('请求头里的 Cookie 是调用时求值', async () => {
    await runWork(imageWork())

    const options = mocks.buildImages.mock.calls[0]?.[1] as { headers: { Cookie: string }, imageHeaders: { Cookie: string } }
    expect(options.headers.Cookie).toBe('sessionid=live-cookie')
    expect(options.imageHeaders.Cookie).toBe('sessionid=live-cookie')
  })

  it('getDouyinID 识别出的不是 one_work：不构建图集，只发卡', async () => {
    mocks.getDouyinId.mockImplementationOnce(async () => parseSucceeded({ type: 'user_dynamic', is_mp4: true }))

    await runWork(imageWork())

    expect(mocks.buildImages).not.toHaveBeenCalled()
    expect(sendMsg).toHaveBeenCalledOnce()
    expect(mocks.addAwemeCache).toHaveBeenCalledOnce()
    expect(mocks.getDouyinId).toHaveBeenCalledExactlyOnceWith('https://www.douyin.com/note/work-1', false)
  })

  it('一张图都没解析出来：warn 一条，只发卡', async () => {
    mocks.buildImages.mockResolvedValueOnce({ messages: [], tempFiles: [], generatedLivePhoto: false })

    await runWork(imageWork())

    expect(hostLogger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('没有可发送的图集内容'))
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(sendMsg).toHaveBeenCalledOnce()
  })

  it('转发消息没造出来：warn 一条，只发卡', async () => {
    mocks.makeForwardMsg.mockReturnValueOnce(undefined)

    await runWork(imageWork())

    expect(hostLogger.warn).toHaveBeenCalledExactlyOnceWith('botbot-1不存在或群group-1不存在')
    expect(sendMsg).toHaveBeenCalledOnce()
  })

  it.each(['拒绝', '无卡'])('作品图集构造%s：清理临时文件，同批下一条仍投递', async result => {
    const failure = new Error('作品图集制卡失败')
    if (result === '拒绝') mocks.makeForwardMsg.mockRejectedValueOnce(failure)
    else mocks.makeForwardMsg.mockResolvedValueOnce(null)
    const next = { type: 'forward', id: 'second-work' }
    mocks.makeForwardMsg.mockResolvedValueOnce(next)
    mocks.buildImages.mockImplementationOnce(async (_images, { tempFileSink }) => {
      tempFileSink.push({ filepath: LIVE_TEMP, totalBytes: 1 })
      return { messages: [{ type: 'video', file: `file://${LIVE_TEMP}` }], generatedLivePhoto: true, tempFiles: tempFileSink }
    })
    expect(await run({
      'post_work-1': workItem(imageWork()),
      'post_work-2': workItem(imageWork({ aweme_id: 'work-2', share_url: 'https://www.douyin.com/note/work-2' }))
    })).toBe(true)

    expect(sendMsg.mock.calls).toEqual([[{ type: 'poster' }], [{ type: 'poster' }], [next]])
    expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith(LIVE_TEMP, true)
    expect(mocks.addAwemeCache.mock.calls).toEqual([
      ['work-1', 'sec-1', 'group-1', 'post'], ['work-2', 'sec-1', 'group-1', 'post']
    ])
    if (result === '拒绝') expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(failure)
    else expect(hostLogger.warn).toHaveBeenCalledWith('botbot-1不存在或群group-1不存在')
  })

  it.each(['TRSS-Yunzai', 'Miao-Yunzai'])('%s 缺订阅机器人时不借默认机器人制卡或投递', async host => {
    versionMock.BotName = host
    const fallback = { makeForwardMsg: vi.fn(), pickGroup: vi.fn(() => ({ sendMsg })) }
    vi.stubGlobal('Bot', fallback)
    expect(await runWork(imageWork())).toBe(true)
    expect(mocks.buildImages).toHaveBeenCalledOnce()
    expect(fallback.makeForwardMsg).not.toHaveBeenCalled()
    expect(fallback.pickGroup).not.toHaveBeenCalled()
    expect(sendMsg).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  it('临时文件在转发发出之后恰好删一次', async () => {
    sinkTempThen(() => ({ messages: imageMessages, tempFiles: [], generatedLivePhoto: true }))

    await runWork(imageWork())

    expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith(LIVE_TEMP, true)
    expect(commonMock.removeFile.mock.invocationCallOrder[0]).toBeGreaterThan(sendMsg.mock.invocationCallOrder[1] ?? Infinity)
  })

  it('落盘后才抛错：照样删文件，一条 error，已推标记照写', async () => {
    const failure = new Error('合成失败')
    sinkTempThen(() => { throw failure })

    expect(await runWork(imageWork())).toBe(true)

    expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith(LIVE_TEMP, true)
    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(failure)
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  it('转发那次 sendMsg reject：照样删文件，error 恰好就是它，已推标记照写', async () => {
    const failure = new Error('转发失败')
    sinkTempThen(() => ({ messages: imageMessages, tempFiles: [], generatedLivePhoto: true }))
    sendMsg.mockResolvedValueOnce({ message_id: 'msg-1' }).mockRejectedValueOnce(failure)

    await runWork(imageWork())

    expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith(LIVE_TEMP, true)
    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(failure)
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  it('Miao 的作品图片不添标题，群收到订阅机器人打好的卡', async () => {
    versionMock.BotName = 'Miao-Yunzai'

    await runWork(imageWork())

    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.botMakeForwardMsg).toHaveBeenCalledExactlyOnceWith([{ user_id: 2854196310, nickname: 'Q群管家', message: imageMessages[0] }])
    expect(sendMsg.mock.calls[1]?.[0]).toBe(await mocks.botMakeForwardMsg.mock.results[0]?.value)
  })
})

describe('文章与直播', () => {
  it('文章作品只发卡：不下载、不建图集，已推标记照写', async () => {
    await runWork(articleWork())

    expect(sendMsg).toHaveBeenCalledOnce()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.buildImages).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
  })

  it('直播条目没有 share_url，识别用 live.douyin.com + web_rid', async () => {
    await run({ 'live_sec-1': liveItem() })

    expect(mocks.getDouyinId).toHaveBeenCalledExactlyOnceWith('https://live.douyin.com/web-rid-1', false)
  })

  it('直播出图走 douyin/live，发卡一次', async () => {
    await run({ 'live_sec-1': liveItem() })

    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/live', { live: 'payload' })
    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
  })

  it('直播 payload 的实参取自 user_info 与 live_data', async () => {
    await run({ 'live_sec-1': liveItem() })

    expect(mocks.buildLivePayload).toHaveBeenCalledExactlyOnceWith({
      anchor: userInfo.data.user,
      dynamicTYPE: '直播动态推送',
      liveItem: { title: '直播标题', owner: { web_rid: 'web-rid-1' } },
      partitionTitle: '分区',
      webRid: 'web-rid-1'
    })
  })

  it('直播发卡成功后完成对应群和 Bot，不写作品缓存', async () => {
    await run({ 'live_sec-1': liveItem() })

    expect(mocks.completeLivePushTarget).toHaveBeenCalledExactlyOnceWith('sec-1', { groupId: 'group-1', botId: 'bot-1' })
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
  })

  it('parsedynamic 开着也不对直播做二次解析', async () => {
    await run({ 'live_sec-1': liveItem() })

    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.buildImages).not.toHaveBeenCalled()
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
  })

  it('直播卡片不签发短链', async () => {
    await run({ 'live_sec-1': liveItem() })

    expect(mocks.render).toHaveBeenCalledOnce()
    expect(mocks.fetchShortUrl).not.toHaveBeenCalled()
  })

  it('直播条目不走过滤判定', async () => {
    await run({ 'live_sec-1': liveItem() })

    expect(mocks.shouldFilter).not.toHaveBeenCalled()
  })

  it('直播发卡 reject：不记直播状态', async () => {
    sendMsg.mockRejectedValueOnce(new Error('风控'))

    await run({ 'live_sec-1': liveItem() })

    expect(mocks.updateLiveStatus).not.toHaveBeenCalled()
    expect(mocks.completeLivePushTarget).not.toHaveBeenCalled()
  })

  it.each(['Bot', '群'])('S02 直播且%s不存在：sentinel 不虚构消息 ID，照常完成精确目标', async missing => {
    if (missing === 'Bot') vi.stubGlobal('Bot', { makeForwardMsg: mocks.botMakeForwardMsg })
    else botAccount.pickGroup.mockReturnValue(undefined)
    const delivery = vi.spyOn(pushSend, 'sendToGroup')
    try {
      await run({ 'live_sec-1': liveItem() })

      expect(delivery).toHaveBeenCalledExactlyOnceWith('bot-1', 'group-1', { type: 'poster' })
      await expect(delivery.mock.results[0]?.value).resolves.toBe(pushSend.PUSH_HANDLED_WITHOUT_SEND)
      expect(sendMsg).not.toHaveBeenCalled()
      expect(mocks.completeLivePushTarget).toHaveBeenCalledExactlyOnceWith('sec-1', { groupId: 'group-1', botId: 'bot-1' })
      expect(mocks.addAwemeCache).not.toHaveBeenCalled()
    } finally {
      delivery.mockRestore()
    }
  })

  it('S01 三个直播目标共用一张卡，各发一次，只完成有回执的目标', async () => {
    const targets = ['A', 'B', 'C'].map(groupId => ({ groupId, botId: 'bot-1' }))
    const sends = new Map(targets.map(target => [target.groupId, vi.fn().mockResolvedValue(target.groupId === 'B' ? {} : { message_id: '已送达' })]))
    botAccount.pickGroup.mockImplementation((groupId: string) => ({ sendMsg: sends.get(groupId) }))
    await run({ 'live_sec-1': liveItem(targets) })

    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/live', { live: 'payload' })
    for (const send of sends.values()) expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(mocks.completeLivePushTarget.mock.calls).toEqual([
      ['sec-1', { groupId: 'A', botId: 'bot-1' }], ['sec-1', { groupId: 'C', botId: 'bot-1' }]
    ])
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
  })

  it('S03 已送达后，即使附带的视频二次解析 reject，也不撤回完成或写作品缓存', async () => {
    const failure = new Error('二次下载失败')
    mocks.downloadVideo.mockRejectedValueOnce(failure)
    const item = liveItem()
    await run({ 'live_sec-1': { ...item, Detail_Data: { ...item.Detail_Data, video: videoField() } } })

    expect(sendMsg).toHaveBeenCalledOnce()
    expect(mocks.completeLivePushTarget).toHaveBeenCalledExactlyOnceWith('sec-1', { groupId: 'group-1', botId: 'bot-1' })
    expectDownloadedFrom(URL_720)
    expect(mocks.completeLivePushTarget.mock.invocationCallOrder[0]).toBeLessThan(mocks.downloadVideo.mock.invocationCallOrder[0] ?? -Infinity)
    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(failure)
    expect(mocks.updateLiveStatus).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
  })

  it('S04 成功送达但完成未提交：错误可见，当前轮不立即重发或写作品缓存', async () => {
    const failure = new Error('完成未提交')
    mocks.completeLivePushTarget.mockRejectedValueOnce(failure)
    expect(await run({ 'live_sec-1': liveItem() })).toBe(true)

    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(mocks.completeLivePushTarget).toHaveBeenCalledExactlyOnceWith('sec-1', { groupId: 'group-1', botId: 'bot-1' })
    expect(sendMsg.mock.invocationCallOrder[0]).toBeLessThan(mocks.completeLivePushTarget.mock.invocationCallOrder[0] ?? -Infinity)
    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(failure)
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
  })
})

describe('CE05 抖音推送受管缓存与热重载门禁 (HV10)', () => {
  let cacheRoot = ''
  let manager: CacheManager | undefined
  let workspaces: Array<Awaited<ReturnType<CacheManager['createWorkspace']>>> = []
  let releases: Array<Promise<void>> = []

  const setupManagedCache = async (onRelease?: () => Promise<void>) => {
    cacheRoot = await mkdtemp(join(tmpdir(), 'kkk-dy-ce05-'))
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

  it('CE05-T01 isVideo 与 isImage 在 removeCache=true 下逐作品逐 target 各分配独立工作区并在同一 scope 内完成下载发送与清理', async () => {
    await setupManagedCache()
    configMock.app = { removeCache: true }
    const groups = {
      'group-1': { sendMsg: vi.fn(async (_msg?: unknown) => ({ message_id: 'msg-g1' })), makeForwardMsg: mocks.makeForwardMsg },
      'group-2': { sendMsg: vi.fn(async (_msg?: unknown) => ({ message_id: 'msg-g2' })), makeForwardMsg: mocks.makeForwardMsg }
    }
    botAccount.pickGroup.mockImplementation((groupId: keyof typeof groups) => groups[groupId])

    const videoScopes: Array<string | undefined> = []
    mocks.downloadVideo.mockImplementation(async () => {
      const dirs = currentMediaDirectories()
      expect(commonMock.tempDri.video).toBe(dirs?.video)
      videoScopes.push(dirs?.video)
      return true
    })

    const targets = [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    expect(await run({
      'post_work-1': workItem(workDetail({ aweme_id: 'work-1' }), targets),
      'post_work-2': workItem(workDetail({ aweme_id: 'work-2' }), targets)
    })).toBe(true)
    await Promise.all(releases)

    expect(workspaces).toHaveLength(4)
    const videoWorkspaceDirs = workspaces.map(workspace => join(workspace.path, 'video'))
    expect(new Set(videoWorkspaceDirs).size).toBe(4)
    expect(videoScopes).toEqual(videoWorkspaceDirs)

    const imageStages: Array<{ stage: string, imagesDir: string | undefined }> = []
    mocks.buildImages.mockImplementation(async (_imgs: unknown, options: { tempFileSink: Array<{ filepath: string, totalBytes: number }> }) => {
      const dirs = currentMediaDirectories()
      expect(commonMock.tempDri.images).toBe(dirs?.images)
      imageStages.push({ stage: 'build', imagesDir: dirs?.images })
      options.tempFileSink.push({ filepath: join(commonMock.tempDri.images, 'live-0.mp4'), totalBytes: 1 })
      return { messages: imageMessages, tempFiles: [], generatedLivePhoto: true }
    })
    groups['group-1'].sendMsg.mockImplementation(async (msg: unknown) => {
      if ((msg as { type?: string })?.type === 'forward') {
        imageStages.push({ stage: 'send', imagesDir: currentMediaDirectories()?.images })
      }
      return { message_id: 'msg-g1' }
    })
    groups['group-2'].sendMsg.mockImplementation(async (msg: unknown) => {
      if ((msg as { type?: string })?.type === 'forward') {
        imageStages.push({ stage: 'send', imagesDir: currentMediaDirectories()?.images })
      }
      return { message_id: 'msg-g2' }
    })
    commonMock.removeFile.mockImplementation(async () => {
      imageStages.push({ stage: 'cleanup', imagesDir: currentMediaDirectories()?.images })
      return true
    })

    expect(await run({
      'post_img-1': workItem(imageWork({ aweme_id: 'img-1' }), targets),
      'post_img-2': workItem(imageWork({ aweme_id: 'img-2' }), targets)
    })).toBe(true)
    await Promise.all(releases)

    expect(workspaces).toHaveLength(8)
    const imageWorkspaceDirs = workspaces.slice(4).map(workspace => join(workspace.path, 'images'))
    expect(new Set(imageWorkspaceDirs).size).toBe(4)
    for (let index = 0; index < 4; index++) {
      const slice = imageStages.slice(index * 3, (index + 1) * 3)
      expect(slice.map(entry => entry.stage)).toEqual(['build', 'send', 'cleanup'])
      expect(slice.every(entry => entry.imagesDir === imageWorkspaceDirs[index])).toBe(true)
    }
  })

  it('CE05-T01 removeCache=false、parsedynamic=false 以及文章/无附带视频的直播推送均不分配受管工作区', async () => {
    await setupManagedCache()
    configMock.app = { removeCache: false }
    expect(await run({
      'post_work-1': workItem(workDetail({ aweme_id: 'work-1' })),
      'post_img-1': workItem(imageWork({ aweme_id: 'img-1' }))
    })).toBe(true)
    expect(getCacheManagerMock).not.toHaveBeenCalled()
    expect(workspaces).toHaveLength(0)

    configMock.app = { removeCache: true }
    configMock.douyin.push.parsedynamic = false
    expect(await run({
      'post_work-2': workItem(workDetail({ aweme_id: 'work-2' })),
      'post_img-2': workItem(imageWork({ aweme_id: 'img-2' }))
    })).toBe(true)
    expect(getCacheManagerMock).not.toHaveBeenCalled()
    expect(workspaces).toHaveLength(0)

    configMock.douyin.push.parsedynamic = true
    expect(await run({
      'post_article-1': workItem(articleWork()),
      'live_sec-1': liveItem()
    })).toBe(true)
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
    mocks.downloadVideo.mockImplementation(async () => {
      holdUse = beginMediaUse()
      return true
    })

    const nextTask = vi.fn(async () => 'next-done')
    const pushPromise = runWork(workDetail())
    try {
      await taskReturned.promise
      await Promise.resolve()
      await Promise.resolve()
      const nextPromise = coordinator.submitMedia('douyin', 'douyin:next', 'push:douyin:g2', nextTask)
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

  it('CE05-T03 多作品多 target 首张卡片送达后关闭准入：首卡写已推且零 error，未开工视频/图集零入队零下载零工作区，剩余群与后续作品停止', async () => {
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
    botAccount.pickGroup.mockImplementation((groupId: keyof typeof groups) => groups[groupId])

    const targets = [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    expect(await run({
      'post_work-1': workItem(workDetail({ aweme_id: 'work-1' }), targets),
      'post_img-2': workItem(imageWork({ aweme_id: 'img-2' }), targets)
    })).toBe(true)

    expect(mocks.render).toHaveBeenCalledTimes(1)
    expect(groups['group-1'].sendMsg).toHaveBeenCalledTimes(1)
    expect(groups['group-2'].sendMsg).not.toHaveBeenCalled()
    expect(mocks.submitMedia).not.toHaveBeenCalled()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.buildImages).not.toHaveBeenCalled()
    expect(workspaces).toHaveLength(0)
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('CE05-T03 视频 submitMedia 排队等槽期间关闭准入：获槽瞬间 HOT_RELOAD_ADMISSION_CLOSED 不被内层吞成 error，首卡写已推且后续群/跳过作品停止', async () => {
    await setupManagedCache()
    configMock.app = { removeCache: true }
    const coordinator = new ParseCoordinator({ concurrency: 1 })
    const blockerEntered = Promise.withResolvers<void>()
    const blockerGate = Promise.withResolvers<void>()
    const blocker = coordinator.submitMedia('douyin', 'douyin:blocker', 'push:douyin:blocker', async () => {
      blockerEntered.resolve()
      await blockerGate.promise
    })
    await blockerEntered.promise

    const enqueued = Promise.withResolvers<void>()
    mocks.submitMedia.mockImplementation((platform, workKey, owner, task) => {
      const pending = coordinator.submitMedia(platform, workKey, owner, task)
      enqueued.resolve()
      return pending
    })
    mocks.shouldFilter.mockImplementation(async (_item: unknown, extra?: { awemeId?: string }) => extra?.awemeId === 'work-skip')

    const groups = {
      'group-1': { sendMsg: vi.fn(async () => ({ message_id: 'msg-g1' })), makeForwardMsg: mocks.makeForwardMsg },
      'group-2': { sendMsg: vi.fn(async () => ({ message_id: 'msg-g2' })), makeForwardMsg: mocks.makeForwardMsg }
    }
    botAccount.pickGroup.mockImplementation((groupId: keyof typeof groups) => groups[groupId])

    const targets = [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    const pushPromise = run({
      'post_work-1': workItem(workDetail({ aweme_id: 'work-1' }), targets),
      'post_work-skip': workItem(workDetail({ aweme_id: 'work-skip' }), targets)
    })
    try {
      await enqueued.promise
      getHotReloadRuntime().admittingNewTasks = false
      blockerGate.resolve()
      await blocker
      expect(await pushPromise).toBe(true)

      expect(mocks.submitMedia).toHaveBeenCalledTimes(1)
      expect(mocks.downloadVideo).not.toHaveBeenCalled()
      expect(workspaces).toHaveLength(0)
      expect(groups['group-1'].sendMsg).toHaveBeenCalledTimes(1)
      expect(groups['group-2'].sendMsg).not.toHaveBeenCalled()
      expect(mocks.render).toHaveBeenCalledTimes(1)
      expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
      expect(hostLogger.error).not.toHaveBeenCalled()
    } finally {
      blockerGate.resolve()
      await Promise.allSettled([blocker, pushPromise])
    }
  })

  it('CE05-T03 图集卡片送达后关闭准入：零工作区零转发，连后续被过滤跳过（skip=true）作品也不再渲染或写已推', async () => {
    await setupManagedCache()
    configMock.app = { removeCache: true }
    mocks.shouldFilter.mockImplementation(async (_item: unknown, extra?: { awemeId?: string }) => extra?.awemeId === 'work-skip')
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
    botAccount.pickGroup.mockImplementation((groupId: keyof typeof groups) => groups[groupId])

    const targets = [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    expect(await run({
      'post_img-1': workItem(imageWork({ aweme_id: 'img-1' }), targets),
      'post_work-skip': workItem(workDetail({ aweme_id: 'work-skip' }), targets)
    })).toBe(true)

    expect(mocks.render).toHaveBeenCalledTimes(1)
    expect(groups['group-1'].sendMsg).toHaveBeenCalledTimes(1)
    expect(groups['group-2'].sendMsg).not.toHaveBeenCalled()
    expect(mocks.buildImages).not.toHaveBeenCalled()
    expect(workspaces).toHaveLength(0)
    expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('img-1', 'sec-1', 'group-1', 'post')
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('CE05-T04 HV10 已开工旧媒体期间关闭准入、换代并重开准入：旧媒体完成释放且首卡写已推，旧批次不复活；同代普通媒体报错照常继续', async () => {
    await setupManagedCache()
    configMock.app = { removeCache: true }
    const groups = {
      'group-1': { sendMsg: vi.fn(async () => ({ message_id: 'msg-g1' })), makeForwardMsg: mocks.makeForwardMsg },
      'group-2': { sendMsg: vi.fn(async () => ({ message_id: 'msg-g2' })), makeForwardMsg: mocks.makeForwardMsg }
    }
    botAccount.pickGroup.mockImplementation((groupId: keyof typeof groups) => groups[groupId])

    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    mocks.downloadVideo.mockImplementationOnce(async () => {
      entered.resolve()
      await gate.promise
      return true
    })

    const targets = [{ groupId: 'group-1', botId: 'bot-1' }, { groupId: 'group-2', botId: 'bot-1' }]
    const execution = run({
      'post_work-1': workItem(workDetail({ aweme_id: 'work-1' }), targets),
      'post_work-2': workItem(workDetail({ aweme_id: 'work-2' }), [{ groupId: 'group-1', botId: 'bot-1' }])
    })
    try {
      await entered.promise
      const runtime = getHotReloadRuntime()
      runtime.admittingNewTasks = false
      runtime.generation += 1
      runtime.admittingNewTasks = true
      gate.resolve()
      expect(await execution).toBe(true)
      await Promise.all(releases)

      expect(mocks.downloadVideo).toHaveBeenCalledTimes(1)
      expect(workspaces).toHaveLength(1)
      expect(releases).toHaveLength(1)
      expect(mocks.addAwemeCache).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', 'group-1', 'post')
      expect(groups['group-2'].sendMsg).not.toHaveBeenCalled()
      expect(mocks.render).toHaveBeenCalledTimes(1)
      expect(hostLogger.error).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await execution
    }

    // 对照：同代且准入开放时，普通媒体下载报错只记一条 error，后续群与后续作品照常处理
    vi.clearAllMocks()
    getCacheManagerMock.mockReturnValue(manager)
    mocks.render.mockResolvedValue({ type: 'poster' })
    mocks.getDouyinId.mockImplementation(async () => parseSucceeded({ type: 'one_work', is_mp4: true }))
    mocks.shouldFilter.mockResolvedValue(false)
    mocks.submitMedia.mockImplementation((_platform, _key, _owner, task) => task())
    mocks.fetchShortUrl.mockRejectedValue(new Error('短链签发失败'))
    const downloadFailure = new Error('抖音视频下载超时')
    mocks.downloadVideo
      .mockRejectedValueOnce(downloadFailure)
      .mockResolvedValue(true)

    expect(await run({
      'post_work-1': workItem(workDetail({ aweme_id: 'work-1' }), targets),
      'post_work-2': workItem(workDetail({ aweme_id: 'work-2' }), [{ groupId: 'group-1', botId: 'bot-1' }])
    })).toBe(true)
    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(downloadFailure)
    expect(mocks.render).toHaveBeenCalledTimes(2)
    expect(mocks.addAwemeCache).toHaveBeenCalledTimes(3)
  })
})
