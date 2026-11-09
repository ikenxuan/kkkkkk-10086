/**
 * B站推送第二阶段那三条「二次解析 / 合并转发」链路的特征测试：视频（AV）、图文（DRAW）、专栏（ARTICLE）。
 *
 * 三条都长在 `runBilibiliDynamicPush` 的投递循环里，共用 `parsedynamic` / `parseDynamicTypes`
 * 双开关和同一道 `delivered` 送达门，所以合在一个文件里，省掉三份同样的 mock 基建。
 *
 * 一律从 `Bilibilipush.getdata()` 驱动、不直接 import `deliver`：锁的是对外可见行为，
 * 内部模块怎么拆、怎么搬目录都不该让这些断言跟着改，否则它们就不再是重构的证据。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'
import type { AmagiFetchers } from '../../src/module/utils/primitives/types'

/** 方法名取自生产代码用的同一份 fetcher 声明，上游改名会在 typecheck 报错而不是留个假绿替身 */
type BilibiliApiMethod = keyof AmagiFetchers['bilibili']

const commonMock = vi.hoisted(() => ({
  tempDri: { images: '', video: '' },
  useDarkTheme: () => false,
  count: (value: unknown) => String(value ?? 0),
  convertTimestampToDateTime: () => '2026-08-18 08:00:00',
  getCurrentTime: () => '2026-08-18 08:01:00',
  removeFile: vi.fn()
}))

const configMock = vi.hoisted(() => ({
  cookies: { bilibili: 'SESSDATA=test' },
  bilibili: {
    bilibiliCdnProbe: true as boolean | undefined,
    push: {
      parsedynamic: true,
      parseDynamicTypes: undefined as string[] | undefined,
      pushVideoQuality: 80,
      pushMaxAutoVideoSize: 0
    }
  },
  pushlist: { bilibili: [] },
  app: {},
  upload: {
    usefilelimit: false,
    filelimit: 100,
    compress: false,
    groupfilevalue: 100
  }
}))

/** 合并转发分支按 `Version.BotName` 分流，逐例改写它 */
const versionMock = vi.hoisted(() => ({ BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }))

const mocks = vi.hoisted(() => ({
  render: vi.fn(),
  addDynamicCache: vi.fn(),
  downloadFile: vi.fn(),
  mergeFile: vi.fn(),
  uploadFile: vi.fn(),
  /** 非 Miao 分支的合并转发入口 */
  makeForwardMsg: vi.fn(),
  /** Miao 分支的合并转发入口 */
  botMakeForwardMsg: vi.fn(),
  buildDynamicImageMessages: vi.fn(),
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
    fetchEmojiList: vi.fn(),
    fetchVideoInfo: vi.fn(),
    fetchVideoStreamUrl: vi.fn(),
    fetchArticleInfo: vi.fn(),
    fetchArticleContent: vi.fn()
  } satisfies Partial<Record<BilibiliApiMethod, Mock>>
}))

vi.mock('../../src/module/utils/index', () => ({
  Base: class {},
  baseHeaders: {},
  Common: commonMock,
  Config: configMock,
  Networks: class {},
  Render: mocks.render,
  downloadFile: mocks.downloadFile,
  mergeFile: mocks.mergeFile,
  uploadFile: mocks.uploadFile,
  processImageUrl: vi.fn(),
  // 镜像 host/upload.ts 的 readMessageId（真实语义由 upload-send-result.test.ts 直接测）；漏掉它，超限提示那条会在 runPushBatch 的 catch 里静默变成一条 error
  readMessageId: (value: unknown): string | number | undefined => {
    const result = Array.isArray(value) ? value[0] : value
    const messageId = typeof result === 'object' && result !== null ? (result as { message_id?: unknown }).message_id : undefined
    const id = Array.isArray(messageId) ? messageId[0] : messageId
    return (typeof id === 'string' && id !== '') || typeof id === 'number' ? id : undefined
  },
  sanitizeFilenameSegment: (value: string) => value,
  Version: versionMock
}))

vi.mock('../../src/module/db/index', () => ({
  cleanOldDynamicCache: vi.fn(),
  getBilibiliDB: async () => ({
    shouldFilter: vi.fn(async () => false),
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
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn()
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
  default: { makeForwardMsg: mocks.makeForwardMsg }
}))

import { Bilibilipush } from '../../src/module/platform/bilibili/push/push'

/** 合并产物要被真的 renameSync / statSync 处理，所以给 `Common.tempDri.video` 一个真目录，省掉打桩 node:fs */
const videoTempRoot = mkdtempSync(`${tmpdir()}/kkk-bili-push-`)
const videoTempDir = `${videoTempRoot}/`
commonMock.tempDri.video = videoTempDir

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
  const group = { sendMsg }
  pickGroup = vi.fn(() => group)
  vi.stubGlobal('Bot', {
    'bot-1': { pickGroup },
    makeForwardMsg: mocks.botMakeForwardMsg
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

beforeEach(() => {
  vi.clearAllMocks()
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

  versionMock.BotName = 'TRSS-Yunzai'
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
  // 同步替身对应宿主 common.makeForwardMsg 的 Bot 兜底分支（TRSS-Yunzai d94cb7f8，lib/common/common.js:48-56；lib/bot.js:661-663），不把它假定为 Promise
  mocks.makeForwardMsg.mockImplementation((_bot: unknown, messages: unknown[], title: string) => ({
    type: 'forward',
    messages,
    title
  }))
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

  it('一张图都没解析出来时只告警，不发空的合并转发', async () => {
    mocks.buildDynamicImageMessages.mockResolvedValue([])

    expect(await newPush().getdata({
      'dynamic-draw-1': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)).toBe(true)

    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(sendMsg).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(hostLogger().warn.mock.calls.some(call => String(call[0]).includes('没有可发送的图片内容'))).toBe(true)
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

    expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pickGroup: expect.any(Function) }),
      [{ type: 'video', file: 'file:///tmp/live-1.mp4' }],
      '动态图片'
    )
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

  it('Miao-Yunzai 下改走 Bot.makeForwardMsg 并自己包节点', async () => {
    versionMock.BotName = 'Miao-Yunzai'

    await newPush().getdata({
      'dynamic-draw-1': drawDynamic({ type: 'MAJOR_TYPE_DRAW', draw: { items: drawItems } })
    } as never)

    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.botMakeForwardMsg).toHaveBeenCalledExactlyOnceWith([
      { user_id: 2854196310, message: { type: 'image', url: 'https://i.example.com/a.jpg' } }
    ])
    // 现状：这里不 await，Bot.makeForwardMsg 返回什么就原样交给 sendMsg（专栏那条会 await）
    expect(sendMsg.mock.calls[1]?.[0]).toBe(mocks.botMakeForwardMsg.mock.results[0]?.value)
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

    expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pickGroup: expect.any(Function) }),
      ['seg-1'],
      '专栏内容'
    )

    expect(sendMsg).toHaveBeenCalledTimes(2)
    expect(sendMsg.mock.calls[0]?.[0]).toEqual({
      type: 'article-forward',
      made: { type: 'forward', messages: ['seg-1'], title: '专栏内容' }
    })
    expect(sendMsg.mock.calls[1]?.[0]).toEqual({ type: 'poster' })
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('bilibili/dynamic/DYNAMIC_TYPE_ARTICLE', { card: 'article' })
  })

  it('Miao-Yunzai 下改走 Bot.makeForwardMsg 并自己包节点', async () => {
    versionMock.BotName = 'Miao-Yunzai'

    await newPush().getdata({ 'dynamic-article-1': articleDynamic('dynamic-article-1', '42') } as never)

    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.botMakeForwardMsg).toHaveBeenCalledExactlyOnceWith([{ user_id: 2854196310, message: 'seg-1' }])
    expect(sendMsg.mock.calls[0]?.[0]).toEqual({
      type: 'article-forward',
      made: { type: 'miao-forward', nodes: [{ user_id: 2854196310, message: 'seg-1' }] }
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
      'group-2': { sendMsg: vi.fn(async (_message: unknown) => ({ message_id: 'msg-2' })) }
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
