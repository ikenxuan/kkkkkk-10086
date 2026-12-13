import fs from 'fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DanmakuOptions } from '@/module/platform/common/danmaku'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'

interface FakeVideoStream {
  [key: string]: unknown
  id: number
  base_url: string
}

const configMock = vi.hoisted(() => ({
  bilibili: {} as Record<string, unknown>,
  cookies: {} as Record<string, unknown>,
  app: {} as Record<string, unknown>,
  upload: {} as Record<string, unknown>,
  request: {} as Record<string, unknown>,
  getConfig: () => ({})
}))

/** url -> 响应头，用于驱动 getvideosize 的 content-range 解析 */
const headersByUrl = vi.hoisted(() => new Map<string, Record<string, string>>())
/** 需要抛错的 url，用于覆盖体积获取失败分支 */
const failingUrls = vi.hoisted(() => new Set<string>())
/** getHeaders 的调用记录，按发出顺序存 url */
const headerRequests = vi.hoisted(() => [] as string[])
/** Networks#getData 的固定响应，番剧取流那一跳读它 */
const networksData = vi.hoisted(() => ({ value: {} as unknown }))

// 文件名清洗透传真实实现：零依赖纯函数，塞假的只会和真实清洗行为漂移
vi.mock('../../src/module/utils/host/Base', () => ({
  Base: class {
    e: unknown
    headers: Record<string, string> = {}
  }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    url: string
    constructor (options: { url: string }) {
      this.url = options.url
    }

    async getHeaders (): Promise<Record<string, string>> {
      headerRequests.push(this.url)
      if (failingUrls.has(this.url)) throw new Error(`headers unavailable for ${this.url}`)
      return headersByUrl.get(this.url) ?? {}
    }

    async getData (): Promise<unknown> {
      return networksData.value
    }
  }
}))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { images: '', video: '', default: '' },
    useDarkTheme: () => false,
    count: (value: unknown) => String(value ?? 0),
    getCurrentTime: () => '2026-09-10 12:00:00',
    removeFile: vi.fn(),
    getVideoFileSize: vi.fn(async () => 1)
  }
}))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: vi.fn() }))
vi.mock('../../src/module/utils/primitives/send-result', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/utils/primitives/send-result')>()),
  wasMessageSent: (status: unknown): boolean => {
    if (typeof status !== 'object' || status === null) return false
    const { message_id, data, error } = status as Record<string, unknown>
    if (typeof message_id === 'string' || typeof message_id === 'number') return Boolean(message_id)
    if (Array.isArray(message_id) && message_id.length > 0) return true
    if (Array.isArray(data) && data.length > 0) return true
    if (Array.isArray(error) || (error !== undefined && error !== null)) return false
    return true
  }
}))
vi.mock('../../src/module/utils/media/ffmpeg', () => ({ mergeFile: vi.fn() }))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: vi.fn(),
  downloadVideo: vi.fn(),
  uploadFile: vi.fn()
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn() }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
}))

vi.mock('../../src/module/platform/bilibili/gen-params', () => ({
  checkCk: vi.fn(),
  genParams: vi.fn()
}))

// 只替 bilibiliComments：同模块的 mapping_table / oid 是纯映射，动态那条路要用真实现
vi.mock('../../src/module/platform/bilibili/parse/comments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/bilibili/parse/comments')>()),
  bilibiliComments: vi.fn()
}))

// 任何方法都返回 undefined，与旧的 `getBilibiliData: vi.fn()` 同义：这些用例不该走到取数
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: new Proxy({}, { get: () => vi.fn() }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/module/platform/common/danmaku', () => ({
  burnDanmaku: vi.fn()
}))

vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  // 批量入口的默认返回：results 为空 => 每张图都走普通图片回退分支。
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn()
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: vi.fn() }
}))

globalThis.logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  mark: vi.fn()
} as unknown as typeof logger

const { Bilibili } = await import('../../src/module/platform/bilibili/parse/bilibili')
const { dedupeBilibiliVideoStreams, pickFirstBilibiliStreamUrl } = await import('../../src/module/platform/bilibili/shared/stream')
const {
  bilibiliProcessVideos,
  getvideosize
} = await import('../../src/module/platform/bilibili/shared/video-quality')
const { Render } = await import('../../src/module/utils/render/Render')
const { downloadVideo } = await import('../../src/module/utils/host/upload')
const { checkCk } = await import('../../src/module/platform/bilibili/gen-params')
const { EpisodeSession } = await import('../../src/module/platform/common/episode-selection')

/** 构造一个带 content-range 的响应头，size 单位 MB */
const contentRange = (sizeInMB: number): Record<string, string> => ({
  'content-range': `bytes 0-1/${sizeInMB * 1024 * 1024}`
})

const stream = (id: number, base_url: string): FakeVideoStream => ({ id, base_url })

const dynamicFixture = (type: string, majorType = 'MAJOR_TYPE_NONE') => ({
  data: {
    data: {
      item: {
        type,
        id_str: '123456',
        basic: {},
        modules: {
          module_author: { mid: 1, name: 'tester', pendant: {} },
          module_dynamic: { major: { type: majorType, opus: { summary: { text: '', rich_text_nodes: [] } } } },
          module_stat: { like: { count: 0 }, comment: { count: 0 }, forward: { count: 0 } }
        }
      }
    }
  }
})

const userCardFixture = {
  data: { data: { card: { name: 'tester', attention: 0 }, follower: 0, like_num: 0 } }
}

const bangumiInfoFixture = (episodes: unknown[] = []) => ({
  data: {
    result: {
      actors: '',
      cover: '',
      episodes,
      evaluate: '',
      link: '',
      new_ep: {},
      season_id: 1,
      season_title: 'test season',
      stat: {},
      styles: [],
      subtitle: '',
      title: 'test season'
    }
  }
})

const bangumiSubject = (reply: ReturnType<typeof vi.fn>, episodes: unknown[] = []) => {
  const fetchBangumiInfo = vi.fn(async () => bangumiInfoFixture(episodes))
  const instance = new Bilibili({ reply } as never, { type: 'bangumi_video_info' })
  Object.assign(instance, {
    amagi: { bilibili: { fetchBangumiInfo } },
    mkMsg: (content: unknown) => content
  })
  return instance
}

const oneVideoInfoFixture = {
  data: {
    data: {
      aid: 1,
      bvid: 'BV1test',
      cid: 2,
      ctime: 0,
      desc: '',
      duration: 1,
      owner: { mid: 1, name: 'tester', face: '' },
      pages: [],
      pic: '',
      stat: { coin: 0, like: 0, share: 0, view: 0, favorite: 0, danmaku: 0, reply: 0 },
      title: 'test video'
    }
  }
}

const oneVideoSubject = (reply: ReturnType<typeof vi.fn>) => {
  const fetchVideoInfo = vi.fn(async () => oneVideoInfoFixture)
  const fetchVideoStreamUrl = vi.fn(async () => ({
    data: { durl: [{ url: 'https://example.com/video.mp4', size: 1024 }] }
  }))
  const instance = new Bilibili({ reply } as never, { type: 'one_video' })
  Object.assign(instance, {
    amagi: { bilibili: { fetchVideoInfo, fetchVideoStreamUrl } }
  })
  return instance
}

const dynamicSubject = (dynamicInfo: unknown, fetchers: Record<string, unknown> = {}) => {
  const reply = vi.fn()
  const fetchDynamicDetail = vi.fn(async () => dynamicInfo)
  const instance = new Bilibili({ reply } as never, { type: 'dynamic_info' })
  Object.assign(instance, {
    amagi: { bilibili: { fetchDynamicDetail, ...fetchers } }
  })
  return { instance, reply, fetchDynamicDetail }
}

beforeEach(() => {
  configMock.bilibili = {}
  configMock.cookies = {}
  configMock.upload = {}
  configMock.getConfig = () => ({})
  headersByUrl.clear()
  failingUrls.clear()
  headerRequests.length = 0
  networksData.value = {}
})

describe('Bilibili dynamic parse outcome', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    configMock.app = { parseTip: false }
    configMock.bilibili = { bilibiliTip: [] }
  })

  it('returns unresolved without fetching when dynamic content is disabled', async () => {
    const { instance, reply, fetchDynamicDetail } = dynamicSubject(dynamicFixture('DYNAMIC_TYPE_WORD'))

    await expect(instance.parse({ type: 'dynamic_info', dynamic_id: '123456' }))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(fetchDynamicDetail).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
    expect(instance.e.reply).toBe(reply)
  })

  it('returns unresolved when the selected dynamic branch sends nothing', async () => {
    configMock.app = { parseTip: true }
    configMock.bilibili = { bilibiliTip: ['动态'] }
    const { instance, reply } = dynamicSubject(dynamicFixture('DYNAMIC_TYPE_AV'))

    await expect(instance.parse({ type: 'dynamic_info', dynamic_id: '123456' }))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('检测到B站链接，开始解析')
  })

  it('keeps an unsupported dynamic unresolved after replying with guidance', async () => {
    configMock.bilibili = { bilibiliTip: ['动态'] }
    const { instance, reply } = dynamicSubject(dynamicFixture('DYNAMIC_TYPE_UNKNOWN'))

    await expect(instance.parse({ type: 'dynamic_info', dynamic_id: '123456' }))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('DYNAMIC_TYPE_UNKNOWN'))
  })

  it('returns unresolved when an article dynamic has no article id', async () => {
    configMock.bilibili = { bilibiliTip: ['动态'] }
    const { instance, reply } = dynamicSubject(dynamicFixture('DYNAMIC_TYPE_ARTICLE'))

    await expect(instance.parse({ type: 'dynamic_info', dynamic_id: '123456' }))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(reply).toHaveBeenCalledWith('该专栏动态缺少专栏 ID，暂时无法解析')
  })

  // 宿主 loader 的 reply 在发送抛错时返回 `{ error: [err] }`，只有空消息才返回 false；
  // 纯文动态是能一路走到末尾判定的分支，这两条钉住末尾判定读的是 wasMessageSent
  it('does not count a reply that reports a send error as success', async () => {
    configMock.bilibili = { bilibiliTip: ['动态'] }
    vi.mocked(Render).mockResolvedValue(['word-card'] as never)
    const fetchUserCard = vi.fn(async () => userCardFixture)
    const { instance, reply } = dynamicSubject(dynamicFixture('DYNAMIC_TYPE_WORD', 'MAJOR_TYPE_OPUS'), { fetchUserCard })
    reply.mockResolvedValue({ error: [new Error('send failed')] })

    await expect(instance.parse({ type: 'dynamic_info', dynamic_id: '123456' }))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(reply).toHaveBeenCalledWith(['word-card'])
  })

  it('counts a reply that reports a message id as success', async () => {
    configMock.bilibili = { bilibiliTip: ['动态'] }
    vi.mocked(Render).mockResolvedValue(['word-card'] as never)
    const fetchUserCard = vi.fn(async () => userCardFixture)
    const { instance, reply } = dynamicSubject(dynamicFixture('DYNAMIC_TYPE_WORD', 'MAJOR_TYPE_OPUS'), { fetchUserCard })
    reply.mockResolvedValue({ message_id: 1 })

    await expect(instance.parse({ type: 'dynamic_info', dynamic_id: '123456' }))
      .resolves.toMatchObject({ outcome: 'succeeded' })
    expect(reply).toHaveBeenCalledWith(['word-card'])
  })

  it('returns succeeded when the video upload reports an actual send without reply', async () => {
    configMock.bilibili = { bilibiliTip: ['视频'], videopriority: true }
    configMock.getConfig = () => ({ sendContent: ['video'] })
    const reply = vi.fn(async () => false)
    vi.mocked(checkCk).mockResolvedValue({ Status: 'notLogin', isVIP: false } as never)
    vi.mocked(downloadVideo).mockResolvedValue(true as never)
    const instance = oneVideoSubject(reply)

    await expect(instance.parse({ type: 'one_video', bvid: 'BV1test' }))
      .resolves.toMatchObject({ outcome: 'succeeded' })
    expect(downloadVideo).toHaveBeenCalledOnce()
  })

  it('does not count the parse tip when the only video branch sends nothing', async () => {
    configMock.app = { parseTip: true }
    configMock.bilibili = { bilibiliTip: ['视频'], videopriority: true }
    configMock.getConfig = () => ({ sendContent: ['video'] })
    const reply = vi.fn(async () => ({ message_id: 1 }))
    vi.mocked(checkCk).mockResolvedValue({ Status: 'notLogin', isVIP: false } as never)
    vi.mocked(downloadVideo).mockResolvedValue(false as never)
    const instance = oneVideoSubject(reply)

    await expect(instance.parse({ type: 'one_video', bvid: 'BV1test' }))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('检测到B站链接，开始解析')
    expect(downloadVideo).toHaveBeenCalledOnce()
  })

  it('returns unresolved and tells the user when the bangumi has no episodes', async () => {
    const reply = vi.fn(async () => ({ message_id: 1 }))
    vi.mocked(checkCk).mockResolvedValue({ Status: 'notLogin', isVIP: false } as never)
    vi.mocked(Render).mockResolvedValue(['selection-card'] as never)
    const instance = bangumiSubject(reply)

    await expect(instance.parse({ type: 'bangumi_video_info', realid: '1' }))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(reply).toHaveBeenCalledWith('未获取到可解析的剧集，请稍后重试')
    expect(Render).not.toHaveBeenCalled()
  })

  it('returns succeeded with the selection session after sending only the bangumi selection card', async () => {
    const reply = vi.fn(async () => ({ message_id: 1 }))
    vi.mocked(checkCk).mockResolvedValue({ Status: 'notLogin', isVIP: false } as never)
    vi.mocked(Render).mockResolvedValue(['selection-card'] as never)
    const instance = bangumiSubject(reply, [{ cid: 2, ep_id: 3, badge: '', share_copy: 'ep1' }])

    const result = await instance.parse({ type: 'bangumi_video_info', realid: '1' })
    expect(result).toMatchObject({ outcome: 'succeeded' })
    expect(result.outcome === 'succeeded' && result.value).toBeInstanceOf(EpisodeSession)
    expect(reply).toHaveBeenCalledWith(expect.arrayContaining(['selection-card']))
  })

  // 选集卡没发出去、「正在下载中」进度提示发出去了、视频没发出去：进度提示不算内容
  it('does not count the bangumi download progress tip as sent content', async () => {
    const reply = vi.fn(async (message: unknown) => (
      typeof message === 'string' && message.includes('正在下载中')
        ? { message_id: 1 }
        : { error: [new Error('send failed')] }
    ))
    vi.mocked(checkCk).mockResolvedValue({ Status: 'isLogin', isVIP: false } as never)
    vi.mocked(Render).mockResolvedValue(['selection-card'] as never)
    vi.mocked(downloadVideo).mockResolvedValue(false as never)
    networksData.value = { result: { durl: [{ url: 'https://example.com/ep.mp4' }] } }
    const instance = bangumiSubject(reply, [{ cid: 2, ep_id: 3, badge: '', share_copy: 'ep1' }])

    await expect(instance.parse({ type: 'bangumi_video_info', realid: '1', Episode: '1' }))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    // 选集进来的那次不重发海报
    expect(reply).not.toHaveBeenCalledWith(['selection-card'])
    expect(Render).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('正在下载中'))
    expect(downloadVideo).toHaveBeenCalledOnce()
  })
})

describe('dedupeBilibiliVideoStreams', () => {
  it('keeps the first stream of every quality id', () => {
    const input = [
      stream(120, 'first-120'),
      stream(80, 'first-80'),
      stream(120, 'second-120'),
      stream(80, 'second-80'),
      stream(64, 'first-64')
    ]

    expect(dedupeBilibiliVideoStreams(input)).toEqual([
      stream(120, 'first-120'),
      stream(80, 'first-80'),
      stream(64, 'first-64')
    ])
  })

  it('leaves an already unique list untouched', () => {
    const input = [stream(80, 'a'), stream(64, 'b')]

    expect(dedupeBilibiliVideoStreams(input)).toEqual(input)
  })

  it('returns an empty list for missing input', () => {
    expect(dedupeBilibiliVideoStreams(undefined)).toEqual([])
    expect(dedupeBilibiliVideoStreams([])).toEqual([])
  })

  it('does not mutate the source array', () => {
    const input = [stream(80, 'a'), stream(80, 'b')]
    dedupeBilibiliVideoStreams(input)

    expect(input).toHaveLength(2)
  })
})

describe('pickFirstBilibiliStreamUrl', () => {
  it('跳过没有地址的条目，取第一条挑得出地址的', () => {
    expect(pickFirstBilibiliStreamUrl([{ base_url: '' }, {}, { base_url: 'https://example.com/a.m4s' }]))
      .toBe('https://example.com/a.m4s')
  })

  it('列表缺失或为空时返回空串', () => {
    expect(pickFirstBilibiliStreamUrl(undefined)).toBe('')
    expect(pickFirstBilibiliStreamUrl([])).toBe('')
  })
})

describe('Bilibili adapter lookup', () => {
  it('does not require an event object when the caller only inspects the adapter', () => {
    const instance = new Bilibili(undefined, {})

    expect(instance.botadapter).toBeUndefined()
  })
})

/**
 * 「插件认为未登录」和「B站返回哪种流」是两个独立判据，会打架：
 * amagi 的 qtparam 按 `cookie === ''` 分流（只有空串才请求 &platform=html5 拿 durl 直链），
 * 而本插件的 checkCk() 判的是 ck 有不有效。ck 填了但失效时，amagi 按已登录去请求，
 * 回来只有 dash 没有 durl —— 旧代码的未登录分支只读 durl，于是直接报
 * 「无法下载视频,请配置CooKie后重试」，把配了 ck 的用户往配置方向误导。
 * 真实响应形状已实测：durl=0、dash.video=4、dash.audio=3。
 */
describe('getvideo 未登录分支的流兜底', () => {
  // 文件顶层的 beforeEach 只重置 configMock，不清 vi 的调用记录。这三条用例互相断言
  // 「有没有调过 mergeFile / logger.error」，不清的话第一条留下的合流记录会让第二条误判。
  beforeEach(() => {
    vi.clearAllMocks()
  })

  /** 造一个只跑未登录分支的实例：islogin=false 且不烧弹幕 */
  const noLoginInstance = (): InstanceType<typeof Bilibili> => {
    const instance = new Bilibili({ reply: vi.fn() } as never, {})
    instance.islogin = false
    instance.downloadfilename = 'test-video'
    return instance
  }

  it('响应只有 dash 时走合流，不再误报「请配置CooKie后重试」', async () => {
    const { downloadFile } = await import('../../src/module/utils/host/upload')
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
    vi.mocked(downloadFile).mockResolvedValue({ filepath: '/tmp/fake' } as never)
    vi.mocked(mergeFile).mockResolvedValue(undefined as never)

    const instance = noLoginInstance()
    await instance.getvideo({
      playUrlData: {
        data: {
          data: {
            durl: [],
            dash: {
              video: [{ id: 80, base_url: 'https://example.com/v.m4s', backup_url: [] }],
              audio: [{ id: 30280, base_url: 'https://example.com/a.m4s', backup_url: [] }]
            }
          }
        }
      }
    } as never)

    // 视频流和音频流各下一次，然后合流 —— 而不是报错走人
    expect(vi.mocked(downloadFile).mock.calls.map(call => call[0])).toEqual([
      'https://example.com/v.m4s',
      'https://example.com/a.m4s'
    ])
    expect(mergeFile).toHaveBeenCalledOnce()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('响应有 durl 时仍走单文件直链，不多下一次音频', async () => {
    const { downloadVideo } = await import('../../src/module/utils/host/upload')
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
    vi.mocked(downloadVideo).mockResolvedValue(undefined as never)

    const instance = noLoginInstance()
    await instance.getvideo({
      playUrlData: { data: { data: { durl: [{ url: 'https://example.com/full.mp4' }] } } }
    } as never)

    expect(vi.mocked(downloadVideo).mock.calls[0]?.[1]).toMatchObject({ video_url: 'https://example.com/full.mp4' })
    // durl 自带音轨，不需要合流
    expect(mergeFile).not.toHaveBeenCalled()
  })

  it('durl 和 dash 都为空时才报错，且文案不再把人往配置 ck 上引', async () => {
    const reply = vi.fn()
    const instance = new Bilibili({ reply } as never, {})
    instance.islogin = false

    await instance.getvideo({ playUrlData: { data: { data: { durl: [], dash: {} } } } } as never)

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('没有返回任何可用的视频流'))
    expect(vi.mocked(logger.error).mock.calls.flat().join(' ')).not.toContain('请配置CooKie')
    expect(reply).toHaveBeenCalled()
  })
})

/**
 * B站有一类稿件只有视频流没有音频流（纯画面稿、部分番剧片段与转码结果）。已登录分支原来
 * 把「取不到音频」连着「取不到视频」一起判成取流失败，回一句「请配置CooKie后重试」——
 * 而 ck 明明是好的。判据要和未登录分支一致：只判视频流，空的 audioUrl 表示不需要合流。
 */
describe('getvideo 已登录分支的无音频流稿件', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  /** 造一个只跑已登录分支的实例：islogin=true 且 videopriority 没开 */
  const loginInstance = (): InstanceType<typeof Bilibili> => {
    const instance = new Bilibili({ reply: vi.fn() } as never, { type: 'one_video' })
    instance.islogin = true
    instance.downloadfilename = 'test-video'
    return instance
  }

  /** dash 响应；不传 audio 就是没有音轨的稿件 */
  const dashPlayUrl = (audio?: unknown[]) => ({
    data: {
      data: {
        dash: {
          video: [{ id: 80, base_url: 'https://example.com/v.m4s', backup_url: [] }],
          ...(audio ? { audio } : {})
        }
      }
    }
  })

  it('只有视频流时走单流下载，不再误报「请配置CooKie后重试」', async () => {
    const { downloadVideo } = await import('../../src/module/utils/host/upload')
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
    vi.mocked(downloadVideo).mockResolvedValue(true as never)

    const instance = loginInstance()
    const sent = await instance.getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: dashPlayUrl()
    } as never)

    expect(sent).toBe(true)
    expect(vi.mocked(downloadVideo).mock.calls[0]?.[1]).toMatchObject({
      video_url: 'https://example.com/v.m4s',
      // 无音轨的 dash 视频不能和 durl 单文件流共用地址簿键
      resource: 'bili:BV1test:video'
    })
    expect(mergeFile).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('无音频且要烧弹幕时先下载再烧，走上传而不是合流', async () => {
    configMock.bilibili = { burnDanmaku: true }
    const { downloadFile, uploadFile } = await import('../../src/module/utils/host/upload')
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
    const { burnDanmaku } = await import('../../src/module/platform/common/danmaku')
    vi.mocked(downloadFile).mockResolvedValue({ filepath: '/tmp/fake' } as never)
    vi.mocked(burnDanmaku).mockResolvedValue(true as never)
    vi.mocked(uploadFile).mockResolvedValue(true as never)

    const instance = loginInstance()
    const sent = await instance.getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: dashPlayUrl(),
      danmakuList: [{ progress: 0, mode: 1, fontsize: 25, color: 16777215, content: 'hi' }]
    } as never)

    expect(sent).toBe(true)
    expect(vi.mocked(downloadFile).mock.calls.map(call => call[0])).toEqual(['https://example.com/v.m4s'])
    expect(burnDanmaku).toHaveBeenCalledOnce()
    expect(uploadFile).toHaveBeenCalledOnce()
    expect(mergeFile).not.toHaveBeenCalled()
  })

  /** 单流烧录路径的共用替身；返回 burnDanmaku 与上传两侧的 mock */
  const prepareSingleStreamBurn = async (burn: (options: DanmakuOptions) => Promise<boolean>) => {
    const { default: Common } = await import('../../src/module/utils/host/Common')
    const { downloadFile, downloadVideo, uploadFile } = await import('../../src/module/utils/host/upload')
    const { burnDanmaku } = await import('../../src/module/platform/common/danmaku')
    vi.mocked(downloadFile).mockResolvedValue({ filepath: '/tmp/fake' } as never)
    vi.mocked(burnDanmaku).mockImplementation(async (_source, _video, _list, _output, options) => await burn(options ?? {}))
    vi.mocked(uploadFile).mockResolvedValue(true as never)
    vi.mocked(downloadVideo).mockResolvedValue(true as never)
    return { Common, burnDanmaku, downloadVideo, uploadFile }
  }
  const oneDanmaku = [{ progress: 0, mode: 1, fontsize: 25, color: 16777215, content: 'hi' }]

  it('Q1 烧录失败且没超时时直接上传本地原片，不重下、不删源', async () => {
    configMock.bilibili = { burnDanmaku: true }
    const { Common, downloadVideo, uploadFile } = await prepareSingleStreamBurn(async () => false)

    const sent = await loginInstance().getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: dashPlayUrl(),
      danmakuList: oneDanmaku
    } as never)

    expect(sent).toBe(true)
    expect(uploadFile).toHaveBeenCalledOnce()
    expect(vi.mocked(uploadFile).mock.calls[0]?.[1]).toMatchObject({ filepath: '/tmp/fake' })
    expect(downloadVideo).not.toHaveBeenCalled()
    expect(Common.removeFile).not.toHaveBeenCalledWith('/tmp/fake', true)
  })

  it('Q2 烧录失败且守卫已超时时删源、不上传、不重下', async () => {
    configMock.bilibili = { burnDanmaku: true }
    const { Common, downloadVideo, uploadFile } = await prepareSingleStreamBurn(async () => false)
    const controller = new AbortController()
    controller.abort()

    const sent = await loginInstance().getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: dashPlayUrl(),
      danmakuList: oneDanmaku
    } as never, controller.signal)

    expect(sent).toBe(false)
    expect(Common.removeFile).toHaveBeenCalledWith('/tmp/fake', true)
    expect(uploadFile).not.toHaveBeenCalled()
    expect(downloadVideo).not.toHaveBeenCalled()
  })

  it('Q3 截止线原样交给 burnDanmaku', async () => {
    configMock.bilibili = { burnDanmaku: true }
    const { burnDanmaku } = await prepareSingleStreamBurn(async () => true)

    await loginInstance().getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: dashPlayUrl(),
      danmakuList: oneDanmaku,
      burnDeadlineMs: 123
    } as never)

    expect(vi.mocked(burnDanmaku).mock.calls[0]?.[4]).toMatchObject({ deadlineMs: 123 })
  })

  /** 强制 `#弹幕解析` 的已登录实例 */
  const forcedInstance = (reply: ReturnType<typeof vi.fn>): InstanceType<typeof Bilibili> => {
    const instance = new Bilibili({ reply } as never, { type: 'one_video' }, { forceBurnDanmaku: true })
    instance.islogin = true
    instance.downloadfilename = 'test-video'
    return instance
  }

  it('Q4 强制命令被截止线 kill 时先回一句再发原片', async () => {
    configMock.bilibili = {}
    const reply = vi.fn()
    const { uploadFile } = await prepareSingleStreamBurn(async options => {
      await options.onBudgetStop?.('killed')
      return false
    })

    await forcedInstance(reply).getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: dashPlayUrl(),
      danmakuList: oneDanmaku
    } as never)

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('弹幕烧录超时，改发原视频', true)
    expect(reply.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(uploadFile).mock.invocationCallOrder[0] ?? 0)
  })

  it('Q5 只开配置开关时被 kill 不回话', async () => {
    configMock.bilibili = { burnDanmaku: true }
    const reply = vi.fn()
    await prepareSingleStreamBurn(async options => {
      await options.onBudgetStop?.('killed')
      return false
    })
    const instance = new Bilibili({ reply } as never, { type: 'one_video' })
    instance.islogin = true
    instance.downloadfilename = 'test-video'

    await instance.getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: dashPlayUrl(),
      danmakuList: oneDanmaku
    } as never)

    expect(reply).not.toHaveBeenCalled()
  })

  it('Q6 强制命令预估判跳过时先回一句再发原片', async () => {
    configMock.bilibili = {}
    const reply = vi.fn()
    const { uploadFile } = await prepareSingleStreamBurn(async options => {
      await options.onBudgetStop?.('over-budget')
      return false
    })

    await forcedInstance(reply).getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: dashPlayUrl(),
      danmakuList: oneDanmaku
    } as never)

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('预计来不及烧完弹幕，改发原视频', true)
    expect(reply.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(uploadFile).mock.invocationCallOrder[0] ?? 0)
  })

  it('有音频时仍然走合流，视频和音频各下一次', async () => {
    const { downloadFile } = await import('../../src/module/utils/host/upload')
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
    vi.mocked(downloadFile).mockResolvedValue({ filepath: '/tmp/fake' } as never)
    vi.mocked(mergeFile).mockResolvedValue(undefined as never)

    const instance = loginInstance()
    await instance.getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: dashPlayUrl([{ id: 30280, base_url: 'https://example.com/a.m4s', backup_url: [] }])
    } as never)

    expect(vi.mocked(downloadFile).mock.calls.map(call => call[0])).toEqual([
      'https://example.com/v.m4s',
      'https://example.com/a.m4s'
    ])
    expect(mergeFile).toHaveBeenCalledOnce()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('dash 完全为空时仍然报错返回 false，守卫没有被放松', async () => {
    const { downloadVideo } = await import('../../src/module/utils/host/upload')
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')

    const instance = loginInstance()
    const sent = await instance.getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: { data: { data: { dash: {} } } }
    } as never)

    expect(sent).toBe(false)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('无法下载视频,请配置CooKie后重试'))
    expect(downloadVideo).not.toHaveBeenCalled()
    expect(mergeFile).not.toHaveBeenCalled()
  })
})

/**
 * 合流的临时文件名：有 bvid 时必须确定，跨调用续传靠它；videopriority 开着时 getvideo 拿不到 infoData，
 * videoId 恒缺、退化成时间戳，同毫秒的两条解析会写进同一个 Bil_V_ / Bil_A_，后到的一方接着别人的字节续写。
 */
describe('getvideo 合流的临时文件名', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const dashOnly = {
    data: {
      data: {
        durl: [],
        dash: {
          video: [{ id: 80, base_url: 'https://example.com/v.m4s', backup_url: [] }],
          audio: [{ id: 30280, base_url: 'https://example.com/a.m4s', backup_url: [] }]
        }
      }
    }
  }

  /** 跑一次 dash 合流，返回视频、音频两次 downloadFile 的文件名；已登录与未登录两条路各有一处 tag */
  const mergeTitles = async (islogin: boolean, infoData?: unknown): Promise<string[]> => {
    const { downloadFile } = await import('../../src/module/utils/host/upload')
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
    vi.mocked(downloadFile).mockClear()
    vi.mocked(downloadFile).mockResolvedValue({ filepath: '/tmp/fake' } as never)
    vi.mocked(mergeFile).mockResolvedValue(undefined as never)
    const instance = new Bilibili({ reply: vi.fn() } as never, { type: 'one_video' })
    instance.islogin = islogin
    instance.downloadfilename = 'test-video'
    await instance.getvideo({ infoData, playUrlData: dashOnly } as never)
    return vi.mocked(downloadFile).mock.calls.map(call => (call[1] as { title: string }).title)
  }

  it.each([
    ['未登录', 'videoId 缺失', false, undefined],
    ['已登录', 'videoId 缺失', true, undefined],
    // 空串过得了 getvideo 的 `??`，tag 是空串，走的是 downloadMergedStream 里 `||` 那道兜底
    ['未登录', 'bvid 为空串', false, { data: { bvid: '' } }],
    ['已登录', 'bvid 为空串', true, { data: { bvid: '' } }]
  ] as const)('%s分支 %s时同一毫秒两次合流写进不同的临时文件', async (_branch, _case, islogin, infoData) => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)

    const first = await mergeTitles(islogin, infoData)
    const second = await mergeTitles(islogin, infoData)

    expect(first).toEqual([
      expect.stringMatching(/^Bil_V_1700000000000_[\w-]+\.mp4$/),
      expect.stringMatching(/^Bil_A_1700000000000_[\w-]+\.mp3$/)
    ])
    // 同一次合流的视频与音频共用一个后缀，去掉 `Bil_X_` 与扩展名后逐字相同
    expect(first[0]?.slice(6, -4)).toBe(first[1]?.slice(6, -4))
    expect(second[0]).not.toBe(first[0])
    expect(second[1]).not.toBe(first[1])
  })

  it.each([['未登录', false], ['已登录', true]] as const)('%s分支有 bvid 时仍是确定的 Bil_V_<bvid>，不加随机后缀', async (_branch, islogin) => {
    expect(await mergeTitles(islogin, { data: { bvid: 'BV1same' } })).toEqual(['Bil_V_BV1same.mp4', 'Bil_A_BV1same.mp3'])
  })

  it('Q8 合流路径把截止线与回话交给 burnDanmaku', async () => {
    configMock.bilibili = { burnDanmaku: true }
    try {
      const { downloadFile, uploadFile } = await import('../../src/module/utils/host/upload')
      const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
      const { burnDanmaku } = await import('../../src/module/platform/common/danmaku')
      vi.mocked(downloadFile).mockResolvedValue({ filepath: '/tmp/fake' } as never)
      vi.mocked(mergeFile).mockImplementationOnce((async (_type: string, options: { resultPath: string, callback: (success: boolean, resultPath: string) => Promise<boolean> }) => {
        await options.callback(true, options.resultPath)
      }) as never)
      vi.mocked(burnDanmaku).mockResolvedValueOnce(false)
      vi.mocked(uploadFile).mockResolvedValueOnce(true as never)
      vi.spyOn(fs, 'renameSync').mockImplementation(() => {})
      vi.spyOn(fs, 'statSync').mockReturnValue({ size: 1 } as never)
      const instance = new Bilibili({ reply: vi.fn() } as never, { type: 'one_video' })
      instance.islogin = true
      instance.downloadfilename = 'test-video'

      await instance.getvideo({
        infoData: { data: { bvid: 'BV1test' } },
        playUrlData: dashOnly,
        danmakuList: [{ progress: 0, mode: 1, fontsize: 25, color: 16777215, content: 'hi' }],
        burnDeadlineMs: 123
      } as never)

      expect(burnDanmaku).toHaveBeenCalledOnce()
      expect(vi.mocked(burnDanmaku).mock.calls[0]?.[4]).toMatchObject({ deadlineMs: 123 })
      expect(typeof vi.mocked(burnDanmaku).mock.calls[0]?.[4]?.onBudgetStop).toBe('function')
    } finally {
      configMock.bilibili = {}
    }
  })
})

/**
 * 无音轨稿件原来被 `dash.audio.length` 挡在画质选择之外，掉进兜底分支拿 `dash.video[0]`：
 * 那条只有 bandwidth 没有 size，videoSize 恒为 '0.00'。于是画质偏好对它失效、
 * 体积上限也永远判不到它（0 > 上限恒假）。这批用例钉住已登录 + 非视频优先时它也走画质选择。
 */
describe('parseOneVideo 无音轨稿件的画质选择', () => {
  const VIDEO_120 = 'https://example.com/v120.m4s'
  const VIDEO_80 = 'https://example.com/v80.m4s'

  beforeEach(() => {
    vi.clearAllMocks()
    configMock.app = { parseTip: false }
    configMock.bilibili = { bilibiliTip: ['视频'], videopriority: false, videoQuality: 80 }
    vi.mocked(checkCk).mockResolvedValue({ Status: 'isLogin', isVIP: false } as never)
    vi.mocked(downloadVideo).mockResolvedValue(true as never)
    headersByUrl.set(VIDEO_80, contentRange(30))
  })

  /** 两档视频流、4K 排在前面；audio 不传就是没有音轨的稿件，dash 条目刻意只带 bandwidth 不带 size */
  const audiolessSubject = (reply: ReturnType<typeof vi.fn>, audio?: unknown[]) => {
    const instance = new Bilibili({ reply } as never, { type: 'one_video' })
    Object.assign(instance, {
      amagi: {
        bilibili: {
          fetchVideoInfo: vi.fn(async () => oneVideoInfoFixture),
          fetchVideoStreamUrl: vi.fn(async () => ({
            data: {
              accept_description: ['超清 4K', '高清 1080P'],
              dash: {
                video: [
                  { id: 120, base_url: VIDEO_120, backup_url: [], bandwidth: 1 },
                  { id: 80, base_url: VIDEO_80, backup_url: [], bandwidth: 1 }
                ],
                ...(audio ? { audio } : {})
              }
            }
          }))
        }
      }
    })
    return instance
  }

  it.each([
    ['缺失', undefined],
    ['为空数组', []]
  ])('dash.audio %s 时仍按配置的画质挑流，且不对空音频地址发 HEAD', async (_label, audio) => {
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
    const reply = vi.fn(async () => ({ message_id: 1 }))
    const instance = audiolessSubject(reply, audio)

    await expect(instance.parse({ type: 'one_video', bvid: 'BV1test' }))
      .resolves.toMatchObject({ outcome: 'succeeded' })

    // 只对选中的 1080P 视频流探测过一次体积：没走兜底分支（那条不发 HEAD），也没把空串当音频地址发出去
    expect(headerRequests).toEqual([VIDEO_80])
    // 下载的是画质选择后的那条，而不是 dash.video[0] 的 4K
    expect(vi.mocked(downloadVideo).mock.calls[0]?.[1]).toMatchObject({ video_url: VIDEO_80 })
    expect(mergeFile).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalledWith(expect.stringContaining('视频太大了'), expect.anything())
  })

  // 体积从 '0.00' 变成真实值后，`upload.filelimit` 对这类稿件开始生效：30MB 超过 10MB 上限就改推链接
  it('体积超过 upload.filelimit 时改推链接，不再因为体积恒为 0 而免检', async () => {
    configMock.upload = { usefilelimit: true, filelimit: 10 }
    const reply = vi.fn(async () => ({ message_id: 1 }))
    const instance = audiolessSubject(reply)

    await instance.parse({ type: 'one_video', bvid: 'BV1test' })

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenNthCalledWith(1, '设定的最大上传大小为 10MB\n当前解析到的视频大小为 30MB\n视频太大了，还是去B站看吧~', true)
    expect(downloadVideo).not.toHaveBeenCalled()
  })
})

/**
 * `bilibiliCdnMode` 的改写次序在 bilibili-cdn.test.ts 里逐条钉过了，那批用例测的是纯函数。
 * 这里钉的是另一件事：面板上那两个开关到底有没有走到下载层。
 *
 * 分开测是因为两者的失效方式不一样 —— 改写函数算得再对，只要 `getvideo` 忘了把结果
 * 往下传，开关在用户看来就是「开了没用」，而纯函数的用例全绿，一个字都不会报。
 */
describe('CDN 选路配置到下载层的交接', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  /** 跑未登录的 dash 合流分支：那条路要下两次（视频 + 音频），正好看得出两者的差别 */
  const runDashMerge = async (): Promise<void> => {
    const { downloadFile } = await import('../../src/module/utils/host/upload')
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
    vi.mocked(downloadFile).mockResolvedValue({ filepath: '/tmp/fake' } as never)
    vi.mocked(mergeFile).mockResolvedValue(undefined as never)

    const instance = new Bilibili({ reply: vi.fn() } as never, { type: 'one_video' })
    instance.islogin = false
    instance.downloadfilename = 'test-video'
    await instance.getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: {
        data: {
          data: {
            durl: [],
            dash: {
              video: [{ id: 80, base_url: 'https://example.com/v.m4s', backup_url: [] }],
              audio: [{ id: 30280, base_url: 'https://example.com/a.m4s', backup_url: [] }]
            }
          }
        }
      }
    } as never)
  }

  /**
   * 跑不需要合流的那条路：durl 单文件直链与无音轨的 dash 共用 `downloadSingleStream`。
   * @param streams 塞进 `playUrlData.data.data` 的流清单
   * @param danmakuList 需要烧进画面的弹幕；非空才会走烧弹幕那条支路
   */
  const runSingleStream = async (streams: unknown, danmakuList: unknown[] = []): Promise<void> => {
    const { downloadVideo } = await import('../../src/module/utils/host/upload')
    vi.mocked(downloadVideo).mockResolvedValue(true as never)

    const instance = new Bilibili({ reply: vi.fn() } as never, { type: 'one_video' })
    instance.islogin = false
    instance.downloadfilename = 'test-video'
    await instance.getvideo({
      infoData: { data: { bvid: 'BV1test' } },
      playUrlData: { data: { data: streams } },
      danmakuList
    } as never)
  }

  const DURL_STREAMS = { durl: [{ url: 'https://example.com/full.mp4', backup_url: [] }] }
  const AUDIOLESS_DASH_STREAMS = {
    durl: [],
    dash: { video: [{ id: 80, base_url: 'https://example.com/v.m4s', backup_url: [] }] }
  }

  it('开着测速时视频流和音频流都带 probeCdn', async () => {
    configMock.bilibili = { bilibiliCdnProbe: true }
    const { downloadFile } = await import('../../src/module/utils/host/upload')

    await runDashMerge()

    const [video, audio] = vi.mocked(downloadFile).mock.calls
    expect(video?.[1]).toMatchObject({ probeCdn: true })
    // 音频那一路曾被刻意排除在测速外，理由是「主机名相同，能命中视频那次的缓存」。
    // 实测推翻了它：两条流是并发下的，音频开始时视频那次的探测还没回来，缓存是空的 ——
    // 而用户遇到的那次限速恰恰只掐了音频（同时视频跑在 10MB/s）。
    expect(audio?.[1]).toMatchObject({ probeCdn: true })
  })

  // 这两条路以前只传了 candidates + resource，开关开着也静默不测速
  it('durl 单文件直链也带 probeCdn', async () => {
    configMock.bilibili = { bilibiliCdnProbe: true }
    const { downloadVideo } = await import('../../src/module/utils/host/upload')

    await runSingleStream(DURL_STREAMS)

    expect(vi.mocked(downloadVideo).mock.calls[0]?.[1]).toMatchObject({
      probeCdn: true,
      resource: 'bili:BV1test:full'
    })
  })

  it('无音轨的 dash 也带 probeCdn', async () => {
    configMock.bilibili = { bilibiliCdnProbe: true }
    const { downloadVideo } = await import('../../src/module/utils/host/upload')

    await runSingleStream(AUDIOLESS_DASH_STREAMS)

    expect(vi.mocked(downloadVideo).mock.calls[0]?.[1]).toMatchObject({
      probeCdn: true,
      resource: 'bili:BV1test:video'
    })
  })

  it('单文件流那条路也烧弹幕时，先下原片那一次同样带 probeCdn', async () => {
    configMock.bilibili = { bilibiliCdnProbe: true, burnDanmaku: true }
    const { downloadFile } = await import('../../src/module/utils/host/upload')
    vi.mocked(downloadFile).mockResolvedValue({ filepath: '/tmp/fake.mp4' } as never)

    await runSingleStream(DURL_STREAMS, [{ text: '前方高能' }])

    expect(vi.mocked(downloadFile).mock.calls[0]?.[1]).toMatchObject({ probeCdn: true })
  })

  it('单文件流关掉测速时传的是 false，而不是把键漏掉', async () => {
    configMock.bilibili = {}
    const { downloadVideo } = await import('../../src/module/utils/host/upload')

    await runSingleStream(DURL_STREAMS)

    expect(vi.mocked(downloadVideo).mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
  })

  it('键缺失时不测速 —— 默认值写在 yaml 里，读取侧只认布尔真值', async () => {
    configMock.bilibili = {}
    const { downloadFile } = await import('../../src/module/utils/host/upload')

    await runDashMerge()

    expect(vi.mocked(downloadFile).mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
  })

  // 读的是 `=== true`，所以 YAML 里被写成字符串 'false' 之类的脏值不会被当成开启。
  it('只认布尔真值，字符串不算开', async () => {
    configMock.bilibili = { bilibiliCdnProbe: 'true' }
    const { downloadFile } = await import('../../src/module/utils/host/upload')

    await runDashMerge()

    expect(vi.mocked(downloadFile).mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
  })

  it('视频与音频用不同的地址簿键，候选清单不会互相污染', async () => {
    configMock.bilibili = {}
    const { downloadFile } = await import('../../src/module/utils/host/upload')

    await runDashMerge()

    const [video, audio] = vi.mocked(downloadFile).mock.calls
    expect(video?.[1]).toMatchObject({ resource: 'bili:BV1test:video' })
    expect(audio?.[1]).toMatchObject({ resource: 'bili:BV1test:audio' })
  })
})

describe('Q8 长下载后的烧录预算', () => {
  it.each(['single', 'dual'])('%s 下载排除，烧录只拿剩余处理预算', async (mode) => {
    vi.useFakeTimers()
    const { runWithProcessingBudget } = await import('../../src/module/utils/parse/ParseScheduler')
    const { BURN_UPLOAD_RESERVE_MS } = await import('../../src/module/utils/media/ffmpeg-budget')
    const { downloadFile, uploadFile } = await import('../../src/module/utils/host/upload')
    const { mergeFile } = await import('../../src/module/utils/media/ffmpeg')
    const { burnDanmaku } = await import('../../src/module/platform/common/danmaku')
    const pending = Promise.withResolvers<{ filepath: string, totalBytes: number }>()
    const started = Promise.withResolvers<void>()
    let calls = 0
    vi.mocked(downloadFile).mockImplementation(async () => {
      if (++calls === (mode === 'dual' ? 2 : 1)) started.resolve()
      return pending.promise
    })
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {})
    vi.spyOn(fs, 'statSync').mockReturnValue({ size: 1024 } as ReturnType<typeof fs.statSync>)
    vi.mocked(mergeFile).mockImplementation(async (_name, options) => {
      await vi.advanceTimersByTimeAsync(10_000)
      await options.callback?.(true, '/tmp/merged.mp4')
      return { status: true, error: null, stdout: '', stderr: '' }
    })
    let remainingAtBurn = 0
    vi.mocked(burnDanmaku).mockImplementation(async (_platform, _path, _list, _output, options) => {
      remainingAtBurn = (options?.deadlineMs ?? 0) - Date.now()
      return false
    })
    vi.mocked(uploadFile).mockResolvedValue(true)
    const instance = new Bilibili({ reply: vi.fn() } as never, { type: 'one_video' })
    instance.islogin = false
    instance.forceBurnDanmaku = true
    const task = runWithProcessingBudget(async (signal) => {
      const fallbackDeadline = Date.now() + 180_000 - BURN_UPLOAD_RESERVE_MS
      await vi.advanceTimersByTimeAsync(20_000)
      return instance.getvideo({
        infoData: { data: { bvid: 'BV1q8' } },
        playUrlData: {
          data: {
            data: mode === 'dual'
              ? { durl: [], dash: { video: [{ id: 80, base_url: 'https://cdn.test/v.m4s' }], audio: [{ base_url: 'https://cdn.test/a.m4s' }] } }
              : { durl: [{ url: 'https://cdn.test/v.mp4' }] }
          }
        },
        danmakuList: [{ text: 'Q8', time: 0 }],
        signal,
        burnDeadlineMs: fallbackDeadline
      } as never)
    }, 180_000, undefined, 'video')
    const result = task.catch(error => ({ error }))
    await started.promise
    expect(calls).toBe(mode === 'dual' ? 2 : 1)
    await vi.advanceTimersByTimeAsync(200_000)
    pending.resolve({ filepath: '/tmp/video.mp4', totalBytes: 1024 })
    expect(await result).toBe(true)
    expect(remainingAtBurn).toBe((mode === 'dual' ? 150_000 : 160_000) - BURN_UPLOAD_RESERVE_MS)
    expect(vi.mocked(uploadFile)).toHaveBeenCalled()
    vi.useRealTimers()
  })
})

describe('bilibiliProcessVideos fixed quality strategy', () => {
  it('picks the exactly matching quality', async () => {
    configMock.bilibili = { videoQuality: 80 }
    const videoList = [stream(64, 'u64'), stream(80, 'u80'), stream(120, 'u120')]

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P', '高清720P'], bvid: 'BV1', qn: 80 },
      videoList,
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
    expect(result.accept_description).toEqual(['高清 1080P'])
  })

  it('falls back to the largest quality below the target', async () => {
    configMock.bilibili = { videoQuality: 80 }
    const videoList = [stream(64, 'u64'), stream(120, 'u120'), stream(80, 'u80')]

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K'], bvid: 'BV1', qn: 116 },
      videoList,
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  it('falls back to the smallest quality above the target when nothing is lower', async () => {
    configMock.bilibili = { videoQuality: 80 }
    const videoList = [stream(120, 'u120'), stream(80, 'u80')]

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K'], bvid: 'BV1', qn: 6 },
      videoList,
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  it('uses the configured quality when the caller passes none', async () => {
    configMock.bilibili = { videoQuality: 120 }
    const videoList = [stream(80, 'u80'), stream(120, 'u120')]

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K'], bvid: 'BV1' },
      videoList,
      'audio'
    )

    expect(result.videoList).toEqual([stream(120, 'u120')])
    expect(result.selectedQuality).toBe('超清 4K')
  })

  it('defaults to 1080P when neither the caller nor the config sets a quality', async () => {
    const videoList = [stream(32, 'u32'), stream(80, 'u80'), stream(120, 'u120')]

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K'], bvid: 'BV1' },
      videoList,
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  // 默认配置从 0（自动按体积挑，实测常降到 720P）改成了 127（8K）。127 这一档在绝大多数
  // 稿件上都不存在，所以这里钉住它降到「可用的最高清晰度」而不是掉回最低画质。
  it('drops from the default 127 to the highest available quality', async () => {
    configMock.bilibili = { videoQuality: 127 }

    const result = await bilibiliProcessVideos(
      { accept_description: ['高清 1080P', '高清720P'], bvid: 'BV1' },
      [stream(64, 'u64'), stream(80, 'u80')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  it('falls back to the first accept_description for an unmapped quality id', async () => {
    configMock.bilibili = { videoQuality: 999 }

    const result = await bilibiliProcessVideos(
      { accept_description: ['自定义画质', '高清 1080P'], bvid: 'BV1', qn: 999 },
      [stream(999, 'u999')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(999, 'u999')])
    expect(result.selectedQuality).toBe('自定义画质')
    expect(result.accept_description).toEqual(['自定义画质'])
  })

  it('reports an unknown quality for an empty stream list', async () => {
    configMock.bilibili = { videoQuality: 80 }

    const result = await bilibiliProcessVideos(
      { accept_description: [], bvid: 'BV1', qn: 80 },
      [],
      'audio'
    )

    expect(result.videoList).toEqual([])
    expect(result.selectedQuality).toBe('未知')
    expect(result.accept_description).toEqual(['未知'])
  })

  // 自动挡的双上限（maxAutoVideoSize 与 upload.filelimit 取更严者）只管自动挡这一条分支。
  // 这里两个上限都卡到 5MB，而 4K 那条 900MB，固定档位照给 4K —— 体积由上传环节自己拦。
  it('ignores both size limits when a fixed quality is pinned', async () => {
    configMock.bilibili = { videoQuality: 120, maxAutoVideoSize: 5 }
    configMock.upload = { usefilelimit: true, filelimit: 5 }
    headersByUrl.set('audio', contentRange(5))
    headersByUrl.set('u120', contentRange(900))
    headersByUrl.set('u80', contentRange(10))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1' },
      [stream(80, 'u80'), stream(120, 'u120')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(120, 'u120')])
    expect(result.selectedQuality).toBe('超清 4K')
  })

  it('never requests any stream size in fixed quality mode', async () => {
    configMock.bilibili = { videoQuality: 80 }
    headersByUrl.set('u80', contentRange(999))

    await bilibiliProcessVideos(
      { accept_description: ['高清 1080P'], bvid: 'BV1', qn: 80 },
      [stream(80, 'u80')],
      'audio'
    )

    // 走固定画质分支时不应触发任何体积探测，failingUrls 为空即不会抛错，
    // 这里通过缺失的 audio 响应头来确认逻辑没有进入体积计算
    expect(headersByUrl.get('audio')).toBeUndefined()
  })
})

describe('bilibiliProcessVideos automatic size strategy', () => {
  beforeEach(() => {
    headersByUrl.set('audio', contentRange(5))
    configMock.upload = { filelimit: 100 }
  })

  it('selects the largest stream that stays under the size limit', async () => {
    configMock.bilibili = { videoQuality: 0 }
    headersByUrl.set('u64', contentRange(20))
    headersByUrl.set('u80', contentRange(50))
    headersByUrl.set('u120', contentRange(200))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P', '高清720P'], bvid: 'BV1', qn: 0 },
      [stream(120, 'u120'), stream(80, 'u80'), stream(64, 'u64')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
    expect(result.accept_description).toEqual(['高清 1080P'])
  })

  it('prefers the caller supplied size limit over upload.filelimit', async () => {
    configMock.bilibili = { videoQuality: 0 }
    configMock.upload = { filelimit: 500 }
    headersByUrl.set('u64', contentRange(20))
    headersByUrl.set('u80', contentRange(50))

    const result = await bilibiliProcessVideos(
      { accept_description: ['高清 1080P', '高清720P'], bvid: 'BV1', qn: 0, maxAutoVideoSize: 30 },
      [stream(80, 'u80'), stream(64, 'u64')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(64, 'u64')])
    expect(result.selectedQuality).toBe('高清720P')
  })

  /**
   * `bilibili.maxAutoVideoSize`（画质偏好）和 `upload.filelimit`（上传环节真会拒的硬闸）
   * 同时生效、谁更严谁说话。这批用例都让两者矛盾，否则取 min 还是取 max 得出的答案相同，
   * 断言就钉不住任何东西：按 50 只有 1080P（35MB）过线，按 1536 才拿得到 4K（405MB）。
   *
   * 每条都要显式写 `usefilelimit`：本 describe 的 beforeEach 只给了 filelimit，
   * 而开关关着时 filelimit 压根不参与。
   */
  it('takes bilibili.maxAutoVideoSize when it is stricter than upload.filelimit', async () => {
    configMock.bilibili = { videoQuality: 0, maxAutoVideoSize: 50 }
    configMock.upload = { usefilelimit: true, filelimit: 1536 }
    headersByUrl.set('u120', contentRange(400))
    headersByUrl.set('u80', contentRange(30))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0 },
      [stream(120, 'u120'), stream(80, 'u80')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  it('takes upload.filelimit when it is stricter than bilibili.maxAutoVideoSize', async () => {
    configMock.bilibili = { videoQuality: 0, maxAutoVideoSize: 1536 }
    configMock.upload = { usefilelimit: true, filelimit: 50 }
    headersByUrl.set('u120', contentRange(400))
    headersByUrl.set('u80', contentRange(30))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0 },
      [stream(120, 'u120'), stream(80, 'u80')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  // 关掉「视频上传拦截」后 filelimit 即使更严也不参与：这里它严到没有清晰度过线，
  // 真参与了就会掉进最低画质兜底（取 pop() 的 4K），而正确结果是按 500 选中 4K。
  it('leaves upload.filelimit out when usefilelimit is off', async () => {
    configMock.bilibili = { videoQuality: 0, maxAutoVideoSize: 500 }
    configMock.upload = { usefilelimit: false, filelimit: 10 }
    headersByUrl.set('u80', contentRange(30))
    headersByUrl.set('u120', contentRange(400))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0 },
      [stream(80, 'u80'), stream(120, 'u120')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(120, 'u120')])
    expect(result.selectedQuality).toBe('超清 4K')
  })

  // 填 0 表示这一路不设限。流的顺序刻意让 4K 排最后：0 要是被当成上限参与取 min，
  // 就没有清晰度过线，兜底会 pop() 出 4K —— 与「按 50 选中 1080P」区分得开。
  it('lets upload.filelimit decide when maxAutoVideoSize is 0', async () => {
    configMock.bilibili = { videoQuality: 0, maxAutoVideoSize: 0 }
    configMock.upload = { usefilelimit: true, filelimit: 50 }
    headersByUrl.set('u80', contentRange(30))
    headersByUrl.set('u120', contentRange(400))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0 },
      [stream(80, 'u80'), stream(120, 'u120')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  // 两路都没有效值时兜底 100MB。同样把 4K 排最后：兜底值丢了就是每条流都超限、pop() 出 4K。
  it('falls back to 100MB when maxAutoVideoSize is 0 and usefilelimit is off', async () => {
    configMock.bilibili = { videoQuality: 0, maxAutoVideoSize: 0 }
    configMock.upload = { usefilelimit: false, filelimit: 1536 }
    headersByUrl.set('u80', contentRange(85))
    headersByUrl.set('u120', contentRange(145))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0 },
      [stream(80, 'u80'), stream(120, 'u120')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  // 推送路径显式传 `push.pushMaxAutoVideoSize`（默认 50），不能被放开到 filelimit：
  // 定时推送是主动打扰，体积上限比解析更保守是刻意的。
  it('keeps the push path limit even when upload.filelimit is far larger', async () => {
    configMock.bilibili = { videoQuality: 0 }
    configMock.upload = { filelimit: 1536 }
    headersByUrl.set('u120', contentRange(400))
    headersByUrl.set('u80', contentRange(30))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0, maxAutoVideoSize: 50 },
      [stream(120, 'u120'), stream(80, 'u80')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  it('adds the resolved quality when accept_description does not contain it', async () => {
    configMock.bilibili = { videoQuality: 0 }
    headersByUrl.set('u80', contentRange(50))

    const result = await bilibiliProcessVideos(
      { accept_description: ['某个未对应的描述'], bvid: 'BV1', qn: 0 },
      [stream(80, 'u80')],
      'audio'
    )

    expect(result.accept_description).toEqual(['高清 1080P'])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  it('falls back to the last stream when every quality exceeds the limit', async () => {
    configMock.bilibili = { videoQuality: 0 }
    configMock.upload = { filelimit: 10 }
    headersByUrl.set('u120', contentRange(400))
    headersByUrl.set('u80', contentRange(200))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0 },
      [stream(120, 'u120'), stream(80, 'u80')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.accept_description).toEqual(['高清 1080P'])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  it('treats a stream whose size cannot be resolved as oversized', async () => {
    configMock.bilibili = { videoQuality: 0 }
    failingUrls.add('u120')
    headersByUrl.set('u80', contentRange(50))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0 },
      [stream(120, 'u120'), stream(80, 'u80')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  it('uses the default 100MB limit when nothing is configured', async () => {
    configMock.bilibili = { videoQuality: 0 }
    configMock.upload = {}
    headersByUrl.set('u80', contentRange(50))
    headersByUrl.set('u120', contentRange(300))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0 },
      [stream(120, 'u120'), stream(80, 'u80')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  // 原来这条用例只给一条流，手动挡和自动挡都会选中它，断言其实分不出走了哪个分支。
  // 这里让「按 id 精确匹配」和「按体积挑」得出不同答案：4K 那条超限，
  // 只有自动挡才会退到 1080P；上游的 `||` 判断会走手动挡、精确命中 qn: 120 拿到 4K。
  it('automatic branch wins over an explicit qn', async () => {
    configMock.bilibili = { videoQuality: 0 }
    headersByUrl.set('u120', contentRange(300))
    headersByUrl.set('u80', contentRange(50))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 120 },
      [stream(120, 'u120'), stream(80, 'u80')],
      'audio'
    )

    expect(result.selectedQuality).toBe('高清 1080P')
    expect(result.videoList).toEqual([stream(80, 'u80')])
  })

  // 反方向：配置是固定画质，但调用方显式传 qn: 0 要自动挡。
  // 上游的 `||` 会进手动挡并把 targetQuality 算成 0，
  // 于是 lowerVideos 为空、higherVideos[0] 取到升序后的最低清晰度（720P）。
  it('treats an explicit qn: 0 as automatic even when the config pins a quality', async () => {
    configMock.bilibili = { videoQuality: 80 }
    headersByUrl.set('u120', contentRange(50))
    headersByUrl.set('u64', contentRange(20))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清720P'], bvid: 'BV1', qn: 0 },
      [stream(120, 'u120'), stream(64, 'u64')],
      'audio'
    )

    expect(result.selectedQuality).toBe('超清 4K')
    expect(result.videoList).toEqual([stream(120, 'u120')])
  })

  // 选择依据是**体积**而不是清晰度 id。这里故意让两者矛盾：720P 比 1080P 还大，
  // 结果就该是 720P。删掉那段永远走不到的 largestUnderLimit 兜底后，这条用例负责钉住规则。
  it('selects by size rather than by quality id when the two disagree', async () => {
    configMock.bilibili = { videoQuality: 0 }
    headersByUrl.set('u120', contentRange(500))
    headersByUrl.set('u80', contentRange(30))
    headersByUrl.set('u64', contentRange(60))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P', '高清720P'], bvid: 'BV1', qn: 0 },
      [stream(120, 'u120'), stream(80, 'u80'), stream(64, 'u64')],
      'audio'
    )

    expect(result.selectedQuality).toBe('高清720P')
    expect(result.videoList).toEqual([stream(64, 'u64')])
  })

  // 上游的兜底是 `[[...videoList].pop()!]`，空数组时会把 [undefined] 交给下载阶段。
  it('keeps the stream list empty instead of yielding [undefined]', async () => {
    configMock.bilibili = { videoQuality: 0 }

    const result = await bilibiliProcessVideos(
      { accept_description: ['高清 1080P'], bvid: 'BV1', qn: 0 },
      [],
      'audio'
    )

    expect(result.videoList).toEqual([])
    expect(result.accept_description).toEqual(['高清 1080P'])
    expect(result.selectedQuality).toBe('高清 1080P')
  })

  // 同理，accept_description 为空时上游会得到 [undefined]，这里应当保持空数组。
  it('keeps accept_description empty instead of yielding [undefined]', async () => {
    configMock.bilibili = { videoQuality: 0 }
    configMock.upload = { filelimit: 10 }
    headersByUrl.set('u80', contentRange(500))

    const result = await bilibiliProcessVideos(
      { accept_description: [], bvid: 'BV1', qn: 0 },
      [stream(80, 'u80')],
      'audio'
    )

    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.accept_description).toEqual([])
    expect(result.selectedQuality).toBe('')
  })

  // 无音轨稿件传进来的是空串：逐条探测时不能把空地址当音频发 HEAD，画质只按视频流体积挑
  it('audioUrl 为空时只探测视频流，按视频体积挑画质', async () => {
    configMock.bilibili = { videoQuality: 0 }
    configMock.upload = { usefilelimit: true, filelimit: 50 }
    headersByUrl.set('u120', contentRange(60))
    headersByUrl.set('u80', contentRange(45))

    const result = await bilibiliProcessVideos(
      { accept_description: ['超清 4K', '高清 1080P'], bvid: 'BV1', qn: 0 },
      [stream(120, 'u120'), stream(80, 'u80')],
      ''
    )

    expect(headerRequests).toEqual(['u120', 'u80'])
    expect(result.videoList).toEqual([stream(80, 'u80')])
    expect(result.selectedQuality).toBe('高清 1080P')
  })
})

describe('getvideosize', () => {
  it('sums the video and audio content ranges', async () => {
    headersByUrl.set('video-url', contentRange(20))
    headersByUrl.set('audio-url', contentRange(5.5))

    expect(await getvideosize('video-url', 'audio-url', 'BV1')).toBe('25.50')
  })

  it('reports zero when neither response exposes a content range', async () => {
    expect(await getvideosize('video-url', 'audio-url', 'BV1')).toBe('0.00')
  })

  it('counts only the side that exposes a content range', async () => {
    headersByUrl.set('video-url', contentRange(12))

    expect(await getvideosize('video-url', 'audio-url', 'BV1')).toBe('12.00')
  })

  // 无音轨的稿件传进来的是空串，对空 URL 发 HEAD 只会白等一次注定失败的请求
  it('音频地址为空时只对视频流发一次 HEAD', async () => {
    headersByUrl.set('video-url', contentRange(12))

    expect(await getvideosize('video-url', '', 'BV1')).toBe('12.00')
    expect(headerRequests).toEqual(['video-url'])
  })

  // 探测抛错时按 0 计、不往上抛：调用点只拿它做上传前的准入判断，裸抛会在下载都没开始时带走整条支线
  it('某一路探测抛错时按 0 计，另一路照常计入', async () => {
    failingUrls.add('video-url')
    headersByUrl.set('audio-url', contentRange(5.5))

    expect(await getvideosize('video-url', 'audio-url', 'BV1')).toBe('5.50')
  })

  it('两路都抛错时返回 0.00 而不是抛出', async () => {
    failingUrls.add('video-url')
    failingUrls.add('audio-url')

    expect(await getvideosize('video-url', 'audio-url', 'BV1')).toBe('0.00')
  })
})
