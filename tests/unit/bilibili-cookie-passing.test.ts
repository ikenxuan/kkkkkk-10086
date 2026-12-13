/**
 * B站 每个取数调用点**单次请求配置里的 Cookie 头**。
 *
 * 钉的是现状：三处单次请求顶成匿名，其中推送的 `fetchVideoInfo` 是与上游的一处分叉
 * （两处 `fetchComments` 上游也匿名），不是在主张匿名是对的。cookie 绑在 amagi client 实例上，
 * 调用点不传它就沿用实例那份，和上游一样；但有三处从最初的云崽移植起就不带 ck，
 * 现在靠 `buildAmagiRequestConfig('')` 单次把实例绑的 cookie 顶成匿名。
 * 谁都不敢动它们，因为没有任何测试说得清「带不带 ck」的现状。
 *
 * 所以这个文件只做一件事：把现状写死。任何一处调用点的单次 Cookie 头被改动，
 * 这里立刻变红，让它变成一次显式决定。真要改的时候，连同
 * `docs/upstream-sync.md` 的「已决：三处 B站 调用刻意匿名取」一节一起更新。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getHotReloadRuntime } from '../../src/module/hot-reload/index'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'

const configMock = vi.hoisted(() => ({
  // 必须非空：空串会让「单次带上配置 cookie」与「顶成匿名」的 Cookie 头一模一样，匿名断言恒真
  cookies: { bilibili: 'SESSDATA=fixture-cookie' },
  app: { parseTip: false },
  bilibili: {
    sendContent: ['comment'] as string[],
    bilibiliTip: ['动态'] as string[],
    displayContent: [] as string[],
    videoInfoMode: 'text',
    showDanmakuInVideoInfo: false,
    burnDanmaku: false,
    videopriority: true,
    numcomment: 5,
    bilibilinumcomments: 5,
    realCommentCount: false,
    videoQuality: 80,
    maxAutoVideoSize: 100,
    push: { parsedynamic: false, parseDynamicTypes: [] as string[] }
  },
  pushlist: { bilibili: [] },
  upload: {},
  getConfig: (key: string) => (key === 'bilibili' ? { sendContent: ['comment'] } : {})
}))

/**
 * 每个调用点一个具名替身。
 *
 * 不用 `new Proxy({}, { get: () => vi.fn() })` 承载断言：那样每次属性访问都返回一个
 * **新的** `vi.fn()`，被测代码调到的那一份和断言拿到的那一份不是同一个对象，
 * 调用断言永远不可能通过。
 */
const handles = vi.hoisted(() => ({
  /** `push.ts` 从 amagiClient 直接 import 的模块级裸 fetcher，和 `this.amagi.bilibili` 不是一个东西 */
  moduleFetchVideoInfo: vi.fn(),
  fetchUserCard: vi.fn(),
  fetchEmojiList: vi.fn(),
  fetchVideoInfo: vi.fn(),
  fetchVideoStreamUrl: vi.fn(),
  fetchComments: vi.fn(),
  fetchDynamicDetail: vi.fn(),
  render: vi.fn(),
  bilibiliComments: vi.fn(),
  checkCk: vi.fn(),
  shouldFilter: vi.fn(),
  addDynamicCache: vi.fn(),
  processImageUrl: vi.fn()
}))

/** 不传 cookie 时 `buildAmagiRequestConfig()` 替身的返回值，即「沿用实例绑的 cookie」 */
const requestConfig = vi.hoisted(() => ({ timeout: 15_000 }))

/** 三处匿名调用点该拿到的单次请求配置：空串 Cookie 头把实例那份顶掉 */
const anonymousRequestConfig = { ...requestConfig, headers: { Cookie: '' } }

vi.mock('../../src/module/utils/host/Base', () => ({
  Base: class {
    e: unknown
    headers: Record<string, string> = {}
  }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {}
}))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: handles.render }))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { images: '', video: '' },
    useDarkTheme: () => false,
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: (value: number) => String(value),
    getCurrentTime: () => 'now',
    removeFile: vi.fn()
  }
}))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: vi.fn(),
  downloadVideo: vi.fn(),
  uploadFile: vi.fn()
}))
vi.mock('../../src/module/utils/media/ffmpeg', () => ({ mergeFile: vi.fn() }))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: handles.processImageUrl }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
}))
vi.mock('../../src/module/utils/primitives/send-result', () => ({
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

// 真 amagi 绝不能被加载：vitest 下 `require('@ikenxuan/amagi')` 会走 exports map 的
// development 条件，解析到未发布的 src/index.ts，一加载就是 MODULE_NOT_FOUND。
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: { fetchVideoInfo: handles.moduleFetchVideoInfo },
  buildAmagiRequestConfig: vi.fn((cookie?: string) =>
    cookie === undefined ? requestConfig : { ...requestConfig, headers: { Cookie: cookie } })
}))

vi.mock('../../src/module/db/index', () => ({
  cleanOldDynamicCache: vi.fn(),
  getBilibiliDB: async () => ({
    shouldFilter: handles.shouldFilter,
    addDynamicCache: handles.addDynamicCache
  })
}))

vi.mock('../../src/module/platform/bilibili/gen-params', () => ({
  checkCk: handles.checkCk,
  genParams: vi.fn()
}))

// 只替 bilibiliComments：同模块的 mapping_table / oid 是纯映射，动态那条路要用真实现
vi.mock('../../src/module/platform/bilibili/parse/comments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/bilibili/parse/comments')>()),
  bilibiliComments: handles.bilibiliComments
}))

vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn()
}))

// 挡住 FFmpeg → runtime/config 那条链：宿主的 lib/config/config.js 在测试里不存在
vi.mock('../../src/module/platform/common/danmaku', () => ({
  burnDanmaku: vi.fn()
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: vi.fn(() => 'forward') }
}))

globalThis.logger = {
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  blue: (value: string) => value,
  cyan: (value: string) => value,
  green: (value: string) => value,
  magenta: (value: string) => value,
  red: (value: string) => value,
  yellow: (value: string) => value
} as unknown as typeof logger

globalThis.segment = {
  image: (value: unknown) => ({ type: 'image', value }),
  text: (value: unknown) => ({ type: 'text', value }),
  reply: (value: unknown) => ({ type: 'reply', value })
} as unknown as typeof segment

const { Bilibili } = await import('../../src/module/platform/bilibili/parse/bilibili')
const { Bilibilipush } = await import('../../src/module/platform/bilibili/push/push')

/** `this.amagi.bilibili` 的替身：只列被测路径会调到的方法，多调一个当场炸出来 */
const amagiBilibili = new Proxy({
  fetchUserCard: handles.fetchUserCard,
  fetchEmojiList: handles.fetchEmojiList,
  fetchVideoInfo: handles.fetchVideoInfo,
  fetchVideoStreamUrl: handles.fetchVideoStreamUrl,
  fetchComments: handles.fetchComments,
  fetchDynamicDetail: handles.fetchDynamicDetail
}, {
  get: (target, prop) => {
    if (prop in target) return Reflect.get(target, prop)
    throw new Error(`Unexpected Bilibili fetcher method: ${String(prop)}`)
  }
})

const userProfile = {
  data: {
    data: {
      card: { name: 'UP', mid: 789, attention: 5, face: 'face', pendant: { image: '' }, fans: 1, vip: { status: 0 } },
      follower: 100,
      like_num: 200
    }
  }
}

const videoInfo = {
  data: {
    data: {
      aid: 123,
      bvid: 'BV1test',
      cid: 456,
      ctime: 1_700_000_000,
      duration: 120,
      pages: [{ cid: 456, duration: 120 }],
      owner: { mid: 789, name: 'UP', face: 'face' },
      pic: 'https://example.com/cover.jpg',
      title: '标题',
      desc: '简介',
      desc_v2: [],
      stat: { coin: 1, like: 2, share: 3, view: 4, favorite: 5, danmaku: 6, reply: 7 }
    }
  }
}

const playUrl = {
  data: {
    accept_description: ['高清 1080P'],
    durl: [{ id: 80, url: 'https://example.com/video.mp4', size: 1024 * 1024 }]
  }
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
  handles.render.mockResolvedValue([{ type: 'image' }])
  handles.processImageUrl.mockResolvedValue('https://example.com/img.jpg')
  handles.shouldFilter.mockResolvedValue(false)
  handles.checkCk.mockResolvedValue({ Status: 'notLogin', isVIP: false })
  handles.bilibiliComments.mockReturnValue([{ rpid: 1 }])
  handles.fetchUserCard.mockResolvedValue(userProfile)
  handles.fetchEmojiList.mockResolvedValue({ data: { data: { packages: [] } } })
  handles.fetchVideoInfo.mockResolvedValue(videoInfo)
  handles.moduleFetchVideoInfo.mockResolvedValue(videoInfo)
  handles.fetchVideoStreamUrl.mockResolvedValue(playUrl)
  handles.fetchComments.mockResolvedValue({ data: { replies: [{ rpid: 1 }] } })
})

afterEach(() => {
  restoreRuntime()
})

/** 一条视频动态推送项，够 `getdata` 走完 DYNAMIC_TYPE_AV 分支 */
const videoDynamicPushList = () => ({
  'dyn-1': {
    remark: 'UP',
    host_mid: 789,
    create_time: Math.floor(Date.now() / 1000),
    targets: [{ groupId: '999', botId: 'bot-1' }],
    avatar_img: 'face',
    dynamic_type: 'DYNAMIC_TYPE_AV',
    Dynamic_Data: {
      id_str: 'dyn-1',
      type: 'DYNAMIC_TYPE_AV',
      modules: {
        module_author: {
          face: 'face',
          name: 'UP',
          pendant: { image: '' },
          pub_ts: Math.floor(Date.now() / 1000),
          pub_time: 'now'
        },
        module_dynamic: {
          desc: { text: '正文', rich_text_nodes: [] },
          topic: null,
          major: {
            type: 'MAJOR_TYPE_ARCHIVE',
            archive: { bvid: 'BV1test', duration_text: '1:00' }
          }
        },
        module_stat: { like: { count: 1 }, comment: { count: 2 }, forward: { count: 3 } }
      }
    }
  }
}) as never

/** 一个 amagi 已被打桩的推送实例 */
const newPush = () => {
  const subject = new Bilibilipush()
  ;(subject as unknown as { amagi: { bilibili: unknown } }).amagi = { bilibili: amagiBilibili }
  return subject
}

/** 一个 amagi 已被打桩的解析实例；不走构造函数，避开 Base 那条依赖链 */
const newParser = (type: string): InstanceType<typeof Bilibili> => {
  const subject = Object.create(Bilibili.prototype) as InstanceType<typeof Bilibili>
  Object.assign(subject, {
    Type: type,
    e: { reply: vi.fn() },
    amagi: { bilibili: amagiBilibili },
    forceBurnDanmaku: false,
    islogin: false,
    downloadfilename: '',
    headers: {},
    mkMsg: (content: unknown) => content
  })
  return subject
}

describe('推送路径的单次 Cookie 头（Bilibilipush.getdata）', () => {
  beforeEach(() => {
    globalThis.Bot = {
      'bot-1': { pickGroup: vi.fn(() => ({ sendMsg: vi.fn(async () => ({ message_id: 'msg-1' })) })) },
      makeForwardMsg: vi.fn(() => 'forward')
    } as unknown as typeof Bot
  })

  it('fetchVideoInfo 顶成匿名（与上游分叉的那一处）', async () => {
    await newPush().getdata(videoDynamicPushList())

    expect(handles.moduleFetchVideoInfo).toHaveBeenCalledWith(expect.anything(), anonymousRequestConfig)
  })

  it('fetchUserCard 沿用实例绑的 cookie', async () => {
    await newPush().getdata(videoDynamicPushList())

    expect(handles.fetchUserCard).toHaveBeenCalledWith(expect.anything(), requestConfig)
  })

  it('fetchEmojiList 沿用实例绑的 cookie', async () => {
    await newPush().getdata(videoDynamicPushList())

    expect(handles.fetchEmojiList).toHaveBeenCalledWith(expect.anything(), requestConfig)
  })

  it('同一条动态里两类调用点的单次请求配置确实不同', async () => {
    await newPush().getdata(videoDynamicPushList())

    expect(handles.moduleFetchVideoInfo.mock.calls[0]?.[1]).toEqual(anonymousRequestConfig)
    expect(handles.fetchUserCard.mock.calls[0]?.[1]).not.toHaveProperty('headers')
  })
})

describe('视频解析路径的单次 Cookie 头（Bilibili.parse one_video）', () => {
  const parse = async (): Promise<void> => {
    await newParser('one_video').parse({ type: 'one_video', bvid: 'BV1test', p: 1 } as never)
  }

  it('fetchComments 顶成匿名（与上游一致）', async () => {
    await parse()

    expect(handles.fetchComments).toHaveBeenCalledWith(expect.anything(), anonymousRequestConfig)
  })

  it('fetchVideoInfo 沿用实例绑的 cookie', async () => {
    await parse()

    expect(handles.fetchVideoInfo).toHaveBeenCalledWith(expect.anything(), requestConfig)
  })

  it('fetchVideoStreamUrl 沿用实例绑的 cookie', async () => {
    await parse()

    expect(handles.fetchVideoStreamUrl).toHaveBeenCalledWith(expect.anything(), requestConfig)
  })
})

describe('动态解析路径的单次 Cookie 头（Bilibili.parse dynamic_info）', () => {
  /*
    走纯文动态而不是 `DYNAMIC_TYPE_UNSUPPORTED`：`fetchUserCard` 现在是懒取的
    （挪进了正文支线，见 bilibili.ts 的 getUserCard），落进 switch 的 default
    分支压根不会碰它，那样这条断言会变成「断言一个没人调用的方法」。
  */
  const dynamicDetail = {
    data: {
      data: {
        follower: 1,
        item: {
          id_str: 'dyn-1',
          type: 'DYNAMIC_TYPE_WORD',
          basic: { comment_id_str: '123', rid_str: '123' },
          modules: {
            module_author: { mid: 789, face: '', pendant: { image: '' }, pub_time: '刚刚' },
            module_dynamic: { major: { opus: { summary: { text: '正文', rich_text_nodes: [] } } } },
            module_stat: { like: { count: 0 }, comment: { count: 0 }, forward: { count: 0 } }
          }
        }
      }
    }
  }

  const parse = async (): Promise<void> => {
    handles.fetchDynamicDetail.mockResolvedValue(dynamicDetail)
    await newParser('dynamic_info').parse({ type: 'dynamic_info', dynamic_id: 'dyn-1' } as never)
  }

  it('fetchComments 顶成匿名（与上游一致）', async () => {
    await parse()

    expect(handles.fetchComments).toHaveBeenCalledWith(expect.anything(), anonymousRequestConfig)
  })

  it('fetchDynamicDetail 沿用实例绑的 cookie', async () => {
    await parse()

    expect(handles.fetchDynamicDetail).toHaveBeenCalledWith(expect.anything(), requestConfig)
  })

  it('fetchUserCard 沿用实例绑的 cookie', async () => {
    await parse()

    expect(handles.fetchUserCard).toHaveBeenCalledWith(expect.anything(), requestConfig)
  })
})
