/**
 * 抖音推送 `getdata()` 卡片之后那段的刻画测试：二次解析（视频下载 / 图集转发 / 文章跳过）、
 * 发卡门禁、已推标记与直播状态。
 *
 * 一律从 `DouYinpush.getdata()` 驱动、不直接调 `parsePushMedia`：锁的是对外可见行为，
 * 内部方法怎么拆、怎么搬目录都不该让这些断言跟着改，否则它们就不再是重构的证据。
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

import type { getDouyinID } from '../../src/module/platform/douyin/getid'
import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'

const commonMock = vi.hoisted(() => ({
  tempDri: { images: '', video: '' },
  count: (value: unknown) => String(value ?? 0),
  convertTimestampToDateTime: () => '2026-08-18 08:00:00',
  removeFile: vi.fn()
}))

const configMock = vi.hoisted(() => ({
  app: {},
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
      parsedynamic: true,
      pushVideoQuality: 'adapt',
      pushMaxAutoVideoSize: 0
    }
  },
  pushlist: { douyin: [] },
  upload: { filelimit: 200 }
}))

/** 合并转发按 `Version.BotName` 分流，逐例改写它 */
const versionMock = vi.hoisted(() => ({ BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }))

/** 认得出来的请求头底子，断言靠它证明 `baseHeaders` 真被展开进去了 */
const baseHeadersMock = vi.hoisted(() => ({ 'User-Agent': 'test-ua' }))

const mocks = vi.hoisted(() => ({
  render: vi.fn(),
  downloadVideo: vi.fn(),
  getDouyinId: vi.fn<typeof getDouyinID>(),
  buildImages: vi.fn(),
  buildLivePayload: vi.fn(() => ({ live: 'payload' })),
  /** 非 Miao 分支的合并转发入口 */
  makeForwardMsg: vi.fn(),
  /** Miao 分支的合并转发入口 */
  botMakeForwardMsg: vi.fn(),
  shouldFilter: vi.fn(),
  addAwemeCache: vi.fn(),
  updateLiveStatus: vi.fn(),
  fetchShortUrl: vi.fn()
}))

vi.mock('../../src/module/utils/index', () => ({
  Base: class {
    e: unknown

    constructor (event: unknown) {
      this.e = event
    }
  },
  baseHeaders: baseHeadersMock,
  Render: mocks.render,
  Config: configMock,
  Common: commonMock,
  downloadVideo: mocks.downloadVideo,
  downloadFile: vi.fn(),
  processImageUrl: vi.fn(),
  Version: versionMock
}))

vi.mock('../../src/module/db/index', () => ({
  cleanOldDynamicCache: vi.fn(),
  getDouyinDB: async () => ({
    shouldFilter: mocks.shouldFilter,
    addAwemeCache: mocks.addAwemeCache,
    updateLiveStatus: mocks.updateLiveStatus,
    getLiveStatus: vi.fn(),
    hasHistory: vi.fn(),
    isAwemePushed: vi.fn(),
    syncConfigSubscriptions: vi.fn()
  })
}))

vi.mock('../../src/module/platform/douyin/getid', () => ({
  getDouyinID: mocks.getDouyinId
}))
vi.mock('../../src/module/platform/douyin/shared/work-images', () => ({
  buildDouyinWorkImageMessages: mocks.buildImages
}))

vi.mock('../../src/module/platform/douyin/shared/live', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/douyin/shared/live')>()),
  buildDouyinLivePayload: mocks.buildLivePayload
}))

// 上面的 work-images 替身若因模块搬家脱靶，真实现会经这里去下实况图；挡住免得打真网络
vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn()
}))

// 显式给出 fetchShortUrl：替身成 {} 时调用抛 TypeError 被吞成「回退」，签发路径等于没测
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: { fetchShortUrl: mocks.fetchShortUrl },
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: mocks.makeForwardMsg }
}))

import { DouYinpush } from '../../src/module/platform/douyin/push/push'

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
let botAccount: { pickGroup: Mock }
let hostLogger: Record<'debug' | 'error' | 'info' | 'warn' | 'mark', Mock>

/** `pickGroup` 必须每次返回同一个对象：`sendToGroup` 先拿它做真值判断再取一次发送 */
const installBot = (): void => {
  sendMsg = vi.fn(async () => ({ message_id: 'msg-1' }))
  const group = { sendMsg }
  botAccount = { pickGroup: vi.fn(() => group) }
  vi.stubGlobal('Bot', { 'bot-1': botAccount, makeForwardMsg: mocks.botMakeForwardMsg })
}

beforeEach(() => {
  vi.clearAllMocks()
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
  // 同步替身对应宿主 common.makeForwardMsg 的 Bot 兜底分支（TRSS-Yunzai d94cb7f8，lib/common/common.js:48-56；lib/bot.js:661-663），不把它假定为 Promise
  mocks.makeForwardMsg.mockImplementation((_bot: unknown, messages: unknown[], title: string) => ({
    type: 'forward',
    messages,
    title
  }))
  mocks.botMakeForwardMsg.mockImplementation(async (nodes: unknown[]) => ({ type: 'miao-forward', nodes }))
  // 默认签发失败，卡片二维码回退原链接；只有专门测短链的用例才改成成功
  mocks.fetchShortUrl.mockRejectedValue(new Error('短链签发失败'))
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

    expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(botAccount, imageMessages, '作品图片')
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

  it('Miao-Yunzai 下改走 Bot.makeForwardMsg 并自己包节点', async () => {
    versionMock.BotName = 'Miao-Yunzai'

    await runWork(imageWork())

    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.botMakeForwardMsg).toHaveBeenCalledExactlyOnceWith([{ user_id: 2854196310, message: imageMessages[0] }])
    // 现状：这里不 await，Bot.makeForwardMsg 返回什么就原样交给 sendMsg
    expect(sendMsg.mock.calls[1]?.[0]).toBe(mocks.botMakeForwardMsg.mock.results[0]?.value)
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

  // 直播没有 aweme_id，去重只靠 updateLiveStatus
  it('直播发卡成功后记直播状态，不写作品缓存', async () => {
    await run({ 'live_sec-1': liveItem() })

    expect(mocks.updateLiveStatus).toHaveBeenCalledExactlyOnceWith('sec-1', true)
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
  })

  it('直播且 bot 不存在：兜底算已处理，照记直播状态', async () => {
    vi.stubGlobal('Bot', { makeForwardMsg: mocks.botMakeForwardMsg })

    await run({ 'live_sec-1': liveItem() })

    expect(mocks.updateLiveStatus).toHaveBeenCalledExactlyOnceWith('sec-1', true)
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
  })
})
