import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'

import type { KuaishouActionPayload } from '../../src/module/platform/kuaishou/parse/kuaishou'

/**
 * 跨平台请求头串用的回归面：`Base` 与 `baseHeaders` 用真实实现，其余一律替身。
 *
 * 别的单测把 `Base` 换成 `class { headers = {} }`、把 `baseHeaders` 换成 `{}`，每个实例天生一份
 * 干净对象，恰好绕开「实例头就是模块级共享对象、B站构造器往里原地写 Referer/Cookie」这条成因。
 * 凭据只用占位字面量，不读任何真实配置。
 */
const configMock = vi.hoisted(() => ({
  cookies: {} as Record<string, unknown>,
  app: {} as Record<string, unknown>,
  bilibili: {} as Record<string, unknown>,
  douyin: {} as Record<string, unknown>,
  kuaishou: {} as Record<string, unknown>,
  upload: {} as Record<string, unknown>,
  request: {} as Record<string, unknown>,
  pushlist: {} as Record<string, unknown>,
  /** content-guard 用它判「新键 sendContent 在不在用户配置里」，按平台名取同一份替身 */
  getConfig (name: string): unknown {
    return Reflect.get(this, name)
  }
}))

const spies = vi.hoisted(() => ({
  networkCalls: [] as Array<{ url?: string, headers?: unknown }>,
  getLongLink: vi.fn(),
  getHeaders: vi.fn(),
  getData: vi.fn(),
  downloadVideo: vi.fn(),
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
  processImageUrl: vi.fn(),
  mergeFile: vi.fn(),
  render: vi.fn(),
  buildDynamicImageMessages: vi.fn(),
  makeForwardMsg: vi.fn(),
  kuaishouComments: vi.fn(),
  fetchKuaishouWorkComments: vi.fn(),
  fetchKuaishouEmojiList: vi.fn(),
  douyinComments: vi.fn(),
  checkCk: vi.fn(),
  bilibiliApi: { fetchDynamicDetail: vi.fn(), fetchUserCard: vi.fn(), fetchComments: vi.fn(), fetchVideoInfo: vi.fn(), fetchVideoStreamUrl: vi.fn() },
  douyinApi: { parseWork: vi.fn(), fetchWorkComments: vi.fn(), fetchEmojiList: vi.fn(), fetchDanmakuList: vi.fn(), fetchUserProfile: vi.fn() }
}))

const stubs = vi.hoisted(() => ({
  /** 记下每次构造收到的 url 与 headers，三个取数方法转给可配置的 spy */
  Networks: class {
    url?: string
    constructor (options: { url?: string, headers?: unknown }) {
      this.url = options.url
      spies.networkCalls.push({ url: options.url, headers: options.headers })
    }

    getLongLink = spies.getLongLink
    getHeaders = spies.getHeaders
    getData = spies.getData
  },
  // 镜像 primitives/send-result.ts 的 wasMessageSent：非普通对象（含数组）不算；标量 message_id 看真假；message_id / data 数组非空算发出；带 error 算失败
  wasMessageSent: (status: unknown): boolean => {
    if (typeof status !== 'object' || status === null || Array.isArray(status)) return false
    const { message_id, data, error } = status as Record<string, unknown>
    if (typeof message_id === 'string' || typeof message_id === 'number') return Boolean(message_id)
    if (Array.isArray(message_id) && message_id.length > 0) return true
    if (Array.isArray(data) && data.length > 0) return true
    return error === undefined || error === null
  },
  common: {
    tempDri: { images: '', video: '', default: '' },
    useDarkTheme: () => false,
    count: (value: unknown) => String(value ?? 0),
    getCurrentTime: () => '2026-10-26 12:00:00',
    convertTimestampToDateTime: () => '2026-10-26 12:00:00',
    removeFile: vi.fn(async () => undefined),
    mkdir: vi.fn(),
    getVideoFileSize: vi.fn(async () => 1)
  },
  version: { BotName: 'TRSS-Yunzai', BotVersion: 'test-bot', version: 'test-plugin', pluginName: 'kkkkkk-10086', pluginPath: '' }
}))

// Base.ts 用原生 require 取 amagi，而 vitest worker 带 `--conditions development`，会解析到未发布的 src/index.ts 直接抛；只替 Base.ts 这一处，其余调用方（如 helpers/amagi-enums）照走真实 createRequire
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<{ createRequire: (from: string | URL) => NodeJS.Require }>()
  return {
    ...actual,
    createRequire: (from: string | URL): NodeJS.Require => {
      const real = actual.createRequire(from)
      if (!String(from).replace(/\\/g, '/').endsWith('/utils/host/Base.ts')) return real
      return Object.assign(
        (id: string): unknown => (id === '@ikenxuan/amagi' ? { bilibiliErrorCodeMap: {} } : real(id)),
        { resolve: real.resolve, cache: real.cache, main: real.main, extensions: real.extensions }
      ) as NodeJS.Require
    }
  }
})

// baseHeaders 必须是真实模块里那一个对象：Base.ts 从这里取，barrel 也从这里转出
vi.mock('../../src/module/utils/Network/index', async () => ({
  Networks: stubs.Networks,
  baseHeaders: (await import('../../src/module/utils/Network/user-agent')).baseHeaders
}))

vi.mock('../../src/module/utils/index', async () => {
  const { sanitizeFilename, sanitizeFilenameSegment } = await import('../../src/module/utils/media/filename')
  return {
    sanitizeFilename,
    sanitizeFilenameSegment,
    Base: (await import('../../src/module/utils/host/Base')).Base,
    baseHeaders: (await import('../../src/module/utils/Network/user-agent')).baseHeaders,
    Config: configMock,
    Common: stubs.common,
    Networks: stubs.Networks,
    Render: spies.render,
    UploadRecord: vi.fn(),
    Version: stubs.version,
    downloadFile: spies.downloadFile,
    downloadVideo: spies.downloadVideo,
    mergeFile: spies.mergeFile,
    processImageUrl: spies.processImageUrl,
    uploadFile: spies.uploadFile,
    wasMessageSent: stubs.wasMessageSent
  }
})

// 绝不 importOriginal 真 Config：initCfg 会改写用户 yaml
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: spies.render }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: stubs.version }))
vi.mock('../../src/module/utils/host/Common', () => ({ default: stubs.common }))
vi.mock('../../src/runtime/config', () => ({ default: { masterQQ: [], master: [] } }))
vi.mock('../../src/runtime/common', () => ({ default: { makeForwardMsg: spies.makeForwardMsg } }))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: spies.bilibiliApi,
  douyinFetcher: spies.douyinApi,
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/module/platform/bilibili/gen-params', () => ({ checkCk: spies.checkCk, genParams: vi.fn() }))
vi.mock('../../src/module/platform/bilibili/parse/comments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/bilibili/parse/comments')>()),
  bilibiliComments: vi.fn(() => [])
}))
vi.mock('../../src/module/platform/bilibili/shared/dynamic-images', () => ({
  buildDynamicImageMessages: spies.buildDynamicImageMessages
}))
vi.mock('../../src/module/platform/common/danmaku', () => ({ burnDanmaku: vi.fn() }))
vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn()
}))

vi.mock('../../src/module/platform/kuaishou/parse/comments', () => ({ default: spies.kuaishouComments }))
vi.mock('../../src/module/platform/kuaishou/parse/getdata', () => ({
  fetchKuaishouWorkComments: spies.fetchKuaishouWorkComments,
  fetchKuaishouEmojiList: spies.fetchKuaishouEmojiList
}))

vi.mock('../../src/module/platform/douyin/parse/danmaku', () => ({ burnDouyinDanmaku: vi.fn() }))
vi.mock('../../src/module/platform/douyin/parse/comments', () => ({ douyinComments: spies.douyinComments }))
// 限时表情补充包会真下 1.9MB zip；同模块的 Emoji() 是纯映射，保留真实实现
vi.mock('../../src/module/platform/douyin/parse/emoji-res', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/douyin/parse/emoji-res')>()),
  mergeDouyinEmojiList: <T> (base: readonly T[]): T[] => [...base],
  syncDouyinEmojiResourceOnce: vi.fn(async () => null)
}))
vi.mock('../../src/module/platform/douyin/work-type', () => ({
  getDouyinWorkCoverUrl: vi.fn(() => 'https://example.com/cover.jpg'),
  isDouyinArticle: vi.fn(() => false),
  isDouyinVideo: vi.fn(() => true),
  normalizeArticleImages: vi.fn(() => []),
  parseJsonSafely: vi.fn(() => ({}))
}))
vi.mock('@karinjs/md-html', () => ({ markdown: vi.fn((value: string) => value) }))

vi.stubGlobal('logger', {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  green: (value: unknown) => String(value),
  yellow: (value: unknown) => String(value)
})
vi.stubGlobal('segment', {
  image: vi.fn((url: string) => ({ type: 'image', url })),
  // Base.mkbutton 在 TRSS 下直接调它
  button: vi.fn(() => ({ type: 'button' }))
})

// 全局替身就位后再加载被测模块
const { baseHeaders } = await import('../../src/module/utils/Network/user-agent')
const { Base } = await import('../../src/module/utils/host/Base')
const utilsBarrel = await import('../../src/module/utils/index')
const networkBarrel = await import('../../src/module/utils/Network/index')
const { Bilibili } = await import('../../src/module/platform/bilibili/parse/bilibili')
const { parseDynamicInfo } = await import('../../src/module/platform/bilibili/parse/dynamic-parse')
const { default: KuaiShou } = await import('../../src/module/platform/kuaishou/parse/kuaishou')
const { DouYin } = await import('../../src/module/platform/douyin/parse/douyin')
const { getDouyinID } = await import('../../src/module/platform/douyin/getid')
const { getvideosize } = await import('../../src/module/platform/bilibili/shared/video-quality')
const { loadBilibiliArticle } = await import('../../src/module/platform/bilibili/shared/article-loader')

const { DynamicType } = loadRealAmagiEnums() as { DynamicType: { DRAW: string } }

const BILI_A = 'BILI_PLACEHOLDER_A'
const BILI_B = 'BILI_PLACEHOLDER_B'
const KS_VIDEO_URL = 'https://ks.example.com/video.mp4'
const DY_VIDEO_URL = 'https://dy.example.com/video.mp4'

/** 适配器汇报发送成功的形状，见 tests/unit/upload-send-result.test.ts */
const sentOk = () => ({ message_id: ['msg-1'], data: [{ id: 'msg-1' }], error: [] })
const createEvent = () => ({ reply: vi.fn(async () => sentOk()) })

/** 快手 H5 `photo/info`：没有 manifest，直链落到 mainMvUrls */
const kuaishouPayload: KuaishouActionPayload = {
  VideoData: {
    result: 1,
    photo: {
      photoId: '5214451755465881234',
      photoType: 'VIDEO',
      caption: '快手占位作品',
      viewCount: 1,
      likeCount: 1,
      headUrl: 'https://ks.example.com/avatar.png',
      mainMvUrls: [{ url: KS_VIDEO_URL }]
    }
  },
  photoId: '3x1'
}

/** 抖音作品详情：只有 play_addr_h264，autoResolution 关掉时就取它的 url_list[0] */
const douyinWork = {
  data: {
    aweme_detail: {
      aweme_id: '7000000000000000001',
      author: { nickname: 'tester', sec_uid: 'sec-1', avatar_thumb: { url_list: ['https://dy.example.com/a.jpg'] } },
      create_time: 1_700_000_000,
      desc: '抖音占位作品',
      preview_title: '抖音占位作品',
      share_url: 'https://www.douyin.com/video/7000000000000000001',
      statistics: { collect_count: 1, comment_count: 1, digg_count: 1, share_count: 1 },
      video: {
        duration: 10_000,
        cover: { url_list: ['https://dy.example.com/cover.jpg'] },
        play_addr: { uri: 'video-uri', url_list: [DY_VIDEO_URL] },
        play_addr_h264: { uri: 'video-uri', data_size: 1024, url_list: [DY_VIDEO_URL] }
      }
    }
  }
}

/** B站图文动态：取用户名片这一跳在 beforeEach 里设成失败，正文卡支线自己报错收场，只留图片支线 */
const drawDynamicDetail = () => ({
  data: {
    data: {
      item: {
        type: DynamicType.DRAW,
        id_str: '900000000000000001',
        modules: {
          module_author: { name: '占位UP', mid: 1, face: '', pub_time: '', pendant: { image: '' } },
          module_dynamic: { major: { opus: { pics: [{ url: 'https://i0.hdslb.com/a.jpg' }], summary: { text: '', rich_text_nodes: [] } } } },
          module_stat: { like: { count: 0 }, comment: { count: 0 }, forward: { count: 0 } }
        }
      }
    }
  }
})

/** B站单视频详情：只走简介文字支线，形状照 bilibili-one-video-media-tasks.test.ts 的 infoData */
const oneVideoInfo = {
  data: {
    data: {
      aid: 1,
      bvid: 'BV1placeholder',
      cid: 2,
      duration: 10,
      pages: [{ cid: 2, duration: 10 }],
      owner: { mid: 3, name: '占位UP', face: 'https://i0.hdslb.com/face.jpg' },
      pic: 'https://i0.hdslb.com/cover.jpg',
      title: 'B站占位视频',
      desc: '',
      stat: { coin: 0, like: 0, share: 0, view: 0, favorite: 0, danmaku: 0, reply: 0 }
    }
  }
}

/** 第一次调用 `downloadVideo` 时第 2 参里的 headers */
const downloadVideoHeaders = (): Record<string, unknown> | undefined =>
  (spies.downloadVideo.mock.calls[0]?.[1] as { headers?: Record<string, unknown> } | undefined)?.headers

beforeEach(() => {
  vi.clearAllMocks()
  spies.networkCalls.length = 0
  configMock.cookies = { bilibili: BILI_A, douyin: 'DY_PLACEHOLDER' }
  configMock.app = { parseTip: false, removeCache: true }
  // bilibiliTip 只开动态：B站侧的评论取数整条跳过
  configMock.bilibili = { bilibiliTip: ['dynamic'] }
  configMock.douyin = { sendContent: ['video'], douyinTip: [], autoResolution: false, burnDanmaku: false, commentImageCollection: false }
  configMock.kuaishou = {}
  configMock.upload = { filelimit: 100, imageSendMode: 'url' }

  spies.getLongLink.mockResolvedValue('https://www.douyin.com/video/7000000000000000001')
  spies.getHeaders.mockResolvedValue({ 'content-length': '1048576' })
  spies.downloadVideo.mockResolvedValue(true)
  spies.processImageUrl.mockResolvedValue('processed-image')
  spies.render.mockResolvedValue(['rendered'])
  spies.buildDynamicImageMessages.mockResolvedValue([])
  spies.makeForwardMsg.mockResolvedValue({ type: 'forward' })
  spies.kuaishouComments.mockReturnValue([])
  spies.fetchKuaishouWorkComments.mockResolvedValue({ result: 1, rootComments: [] })
  spies.fetchKuaishouEmojiList.mockResolvedValue({ data: { visionBaseEmoticons: { iconUrls: {} } } })
  spies.douyinComments.mockResolvedValue({ CommentsData: [], image_url: [] })
  spies.douyinApi.parseWork.mockResolvedValue(douyinWork)
  spies.douyinApi.fetchWorkComments.mockResolvedValue({ data: { comments: [] } })
  spies.douyinApi.fetchEmojiList.mockResolvedValue({ data: { emoji_list: [] } })
  spies.bilibiliApi.fetchDynamicDetail.mockResolvedValue(drawDynamicDetail())
  spies.bilibiliApi.fetchUserCard.mockRejectedValue(new Error('本文件不渲染正文卡'))
  spies.bilibiliApi.fetchVideoInfo.mockResolvedValue(oneVideoInfo)
  spies.bilibiliApi.fetchVideoStreamUrl.mockResolvedValue({ data: { data: { durl: [] } } })
  spies.checkCk.mockResolvedValue({ Status: '!isLogin', isVIP: false })
})

describe('替身自检', () => {
  it('barrel 与 Network/index 转出的 baseHeaders、Base 都是真实模块里的同一个', () => {
    expect(utilsBarrel.baseHeaders).toBe(baseHeaders)
    expect(networkBarrel.baseHeaders).toBe(baseHeaders)
    expect(utilsBarrel.Base).toBe(Base)
  })
})

describe('根因：实例头与模块级 baseHeaders 的身份', () => {
  it('I1 每个 Base 实例各有一份 baseHeaders 的拷贝', () => {
    const a = new Base()
    const b = new Base()
    expect(a.headers).not.toBe(b.headers)
    expect(a.headers).not.toBe(baseHeaders)
    expect(a.headers).toEqual(baseHeaders)
  })

  it('I2 baseHeaders 被冻结，下一个原地写入者在写入点就抛', () => {
    expect(Object.isFrozen(baseHeaders)).toBe(true)
  })

  it('I3 先构造快手、抖音再构造 B站，已存在的实例不被写入 B站凭据', () => {
    const kuaishou = new KuaiShou(createEvent() as never)
    const douyin = new DouYin(createEvent() as never, { type: 'one_work' } as never)
    const bilibili = new Bilibili(createEvent() as never)

    for (const headers of [baseHeaders, kuaishou.headers, douyin.headers]) {
      expect(headers).not.toHaveProperty('Referer')
      expect(headers).not.toHaveProperty('Cookie')
    }
    expect(bilibili.headers).toMatchObject({ Referer: 'https://www.bilibili.com/', Cookie: BILI_A })
  })

  it('I4 先构造 B站，之后新建的快手、抖音实例不带 B站凭据', () => {
    const bilibili = new Bilibili(createEvent() as never)
    const kuaishou = new KuaiShou(createEvent() as never)
    const douyin = new DouYin(createEvent() as never, { type: 'one_work' } as never)

    for (const headers of [baseHeaders, kuaishou.headers, douyin.headers]) {
      expect(headers).not.toHaveProperty('Referer')
      expect(headers).not.toHaveProperty('Cookie')
    }
    expect(bilibili.headers).toMatchObject({ Referer: 'https://www.bilibili.com/', Cookie: BILI_A })
  })

  it('I5 #B站登录 换了 ck 之后，新构造的 B站实例带的是新 ck', () => {
    const first = new Bilibili(createEvent() as never)
    configMock.cookies = { ...configMock.cookies, bilibili: BILI_B }
    const second = new Bilibili(createEvent() as never)

    expect(second.headers).toMatchObject({ Cookie: BILI_B })
    expect(first.headers).toMatchObject({ Cookie: BILI_A })
  })
})

describe('逐路径：同一模块代次里先构造过 B站之后', () => {
  // 构造即触发写入，不必解析成功；每条都自己先构造一次，单跑也成立
  beforeEach(() => {
    expect(new Bilibili(createEvent() as never).headers).toMatchObject({ Cookie: BILI_A })
  })

  it('P1 抖音短链展开不带 B站 Referer / Cookie', async () => {
    const result = await getDouyinID('https://v.douyin.com/abcdefg/')

    expect(result).toMatchObject({ outcome: 'succeeded', value: { type: 'one_work', aweme_id: '7000000000000000001' } })
    const headers = spies.networkCalls.find(call => call.url === 'https://v.douyin.com/abcdefg/')?.headers
    expect(headers).toBeDefined()
    expect(headers).not.toHaveProperty('Cookie')
    expect(headers).not.toHaveProperty('Referer')
  })

  it('P2 快手视频下载带快手防盗链头，Cookie 显式置空', async () => {
    await new KuaiShou(createEvent() as never).parse(kuaishouPayload)

    expect(spies.downloadVideo).toHaveBeenCalledOnce()
    expect(downloadVideoHeaders()).toMatchObject({ Referer: 'https://www.kuaishou.com/', Origin: 'https://www.kuaishou.com', Cookie: '' })
  })

  it('P3 快手评论卡探体积带快手 Referer，Cookie 显式置空', async () => {
    await new KuaiShou(createEvent() as never).parse(kuaishouPayload)

    const headers = spies.networkCalls.find(call => call.url === KS_VIDEO_URL)?.headers
    expect(headers).toMatchObject({ Referer: 'https://www.kuaishou.com/', Cookie: '' })
  })

  it('P4 抖音普通视频显式清空 Cookie，且不再多发一个 Cookies 头', async () => {
    const event = createEvent()
    await new DouYin(event as never, { type: 'one_work', aweme_id: '7000000000000000001' } as never)
      .parse({ type: 'one_work', aweme_id: '7000000000000000001' } as never)

    expect(spies.downloadVideo).toHaveBeenCalledOnce()
    const headers = downloadVideoHeaders()
    expect(headers).toMatchObject({ Cookie: '', Referer: DY_VIDEO_URL })
    expect(headers).not.toHaveProperty('Cookies')
  })

  it('P5 抖音评论原图收集不带 B站 Cookie', async () => {
    configMock.douyin = { ...configMock.douyin, sendContent: ['comment'], commentImageCollection: true }
    configMock.upload = { ...configMock.upload, imageSendMode: 'base64' }
    spies.douyinComments.mockResolvedValue({ CommentsData: [{ id: 1 }], image_url: ['https://dy.example.com/comment.jpg'] })
    await new DouYin(createEvent() as never, { type: 'one_work', aweme_id: '7000000000000000001' } as never)
      .parse({ type: 'one_work', aweme_id: '7000000000000000001' } as never)

    const call = spies.processImageUrl.mock.calls.find(args => args[0] === 'https://dy.example.com/comment.jpg')
    expect(call).toBeDefined()
    const headers = call?.[3] as Record<string, unknown> | undefined
    expect(headers?.Cookie).not.toBe(BILI_A)
    expect(headers).toMatchObject({ Referer: 'https://www.douyin.com/' })
  })

  it('P6 B站 durl 单文件下载显式带 B站 Referer、Cookie 置空，实例头里的 ck 留给 API', async () => {
    const instance = new Bilibili(createEvent() as never, { type: 'one_video' })
    instance.islogin = false
    instance.downloadfilename = 'bili-video'
    await instance.getvideo({
      infoData: { data: { bvid: 'BV1placeholder' } },
      playUrlData: { data: { data: { durl: [{ url: 'https://upos.example.com/full.mp4', backup_url: [] }] } } }
    } as never)

    expect(spies.downloadVideo).toHaveBeenCalledOnce()
    expect(downloadVideoHeaders()).toMatchObject({ Referer: 'https://www.bilibili.com/', Cookie: '' })
    expect(instance.headers).toMatchObject({ Cookie: BILI_A })
  })

  it('P7 B站登录态拿不到 dash 回落 durl 时同样显式带头、Cookie 置空', async () => {
    const instance = new Bilibili(createEvent() as never, { type: 'one_video' })
    instance.islogin = true
    instance.downloadfilename = 'bili-video'
    await instance.getvideo({
      infoData: { data: { bvid: 'BV1placeholder' } },
      playUrlData: { data: { data: { durl: [{ url: 'https://upos.example.com/full.mp4' }] } } }
    } as never)

    expect(spies.downloadVideo).toHaveBeenCalledOnce()
    expect(downloadVideoHeaders()).toMatchObject({ Referer: 'https://www.bilibili.com/', Cookie: '' })
  })

  it('P8 B站图文动态的实况图与普通图请求头都显式置空 Cookie', async () => {
    const instance = new Bilibili(createEvent() as never, { type: 'dynamic_info' })
    await parseDynamicInfo(instance, { type: 'dynamic_info', dynamic_id: '900000000000000001' } as never)

    expect(spies.buildDynamicImageMessages).toHaveBeenCalledOnce()
    const options = spies.buildDynamicImageMessages.mock.calls[0]?.[1] as Record<string, Record<string, unknown> | undefined> | undefined
    expect(options?.livePhotoHeaders).toMatchObject({ Referer: 'https://www.bilibili.com/', Cookie: '' })
    expect(options?.imageHeaders).toMatchObject({ Referer: 'https://www.bilibili.com/', Cookie: '' })
  })

  it('P9 B站烧弹幕前下单流同样带 B站 Referer、Cookie 置空', async () => {
    configMock.bilibili = { ...configMock.bilibili, burnDanmaku: true }
    // 下载失败就回落 downloadVideo，本条只看 downloadFile 这一跳
    spies.downloadFile.mockResolvedValue({ filepath: '' })
    const instance = new Bilibili(createEvent() as never, { type: 'one_video' })
    instance.islogin = false
    await instance.getvideo({
      infoData: { data: { bvid: 'BV1placeholder' } },
      playUrlData: { data: { data: { durl: [{ url: 'https://upos.example.com/full.mp4' }] } } },
      danmakuList: [{ text: '占位弹幕' }]
    } as never)

    expect(spies.downloadFile).toHaveBeenCalledOnce()
    const options = spies.downloadFile.mock.calls[0]?.[1] as { headers?: Record<string, unknown> } | undefined
    expect(options?.headers).toMatchObject({ Referer: 'https://www.bilibili.com/', Cookie: '' })
  })

  it('P10 B站视频简介里的封面图 Cookie 置空', async () => {
    configMock.bilibili = { bilibiliTip: ['info'], displayContent: ['cover'], videoInfoMode: 'text' }
    await new Bilibili(createEvent() as never, { type: 'one_video' }).parse({ type: 'one_video', bvid: 'BV1placeholder' } as never)

    const call = spies.processImageUrl.mock.calls.find(args => args[0] === oneVideoInfo.data.data.pic)
    expect(call).toBeDefined()
    expect(call?.[3]).toMatchObject({ Referer: 'https://www.bilibili.com/', Cookie: '' })
  })

  it('P11 B站上传前探流体积带视频页 Referer、Cookie 置空', async () => {
    await getvideosize('https://upos.example.com/v.m4s', 'https://upos.example.com/a.m4s', 'BV1placeholder')

    const probes = spies.networkCalls.filter(call => call.url?.startsWith('https://upos.example.com/'))
    expect(probes).toHaveLength(2)
    for (const probe of probes) {
      expect(probe.headers).toMatchObject({ Referer: 'https://api.bilibili.com/video/BV1placeholder', Cookie: '' })
    }
  })

  it('P12 B站专栏正文配图 Cookie 置空', async () => {
    await loadBilibiliArticle(
      { title: '占位专栏' } as never,
      { opus: { content: { paragraphs: [{ para_type: 2, pic: { pics: [{ url: 'https://i0.hdslb.com/article.jpg' }] } }] } } } as never,
      '1',
      undefined
    )

    const call = spies.processImageUrl.mock.calls.find(args => args[0] === 'https://i0.hdslb.com/article.jpg')
    expect(call).toBeDefined()
    expect(call?.[3]).toEqual({ Referer: 'https://www.bilibili.com/', Cookie: '' })
  })
})
