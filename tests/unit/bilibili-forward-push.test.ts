/**
 * B站转发动态（DYNAMIC_TYPE_FORWARD）推送时，原动态类型决定 `original_content` 挂哪个键。
 *
 * 这张卡最绕的一段是 `buildForwardOriginalContent`：四个分支各自 return 一个只含自己那个键的
 * 对象，剩下的一律 `{}` + warn。挂错键时模板读不到任何内容，卡片照样渲染出来、只是空着，所以
 * 断言对象必须是 `Render` 的实参，不能是截图产物。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { getHotReloadRuntime } from '../../src/module/hot-reload/index'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'

const mocks = vi.hoisted(() => ({
  render: vi.fn(),
  addDynamicCache: vi.fn(),
  fetchUserCard: vi.fn(),
  fetchEmojiList: vi.fn()
}))

vi.mock('../../src/module/utils/host/Base', () => ({ Base: class {} }))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {}
}))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { images: '', video: '' },
    useDarkTheme: () => false,
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: () => '2026-08-18 08:00:00',
    getCurrentTime: () => '2026-08-18 08:01:00',
    removeFile: vi.fn()
  }
}))
vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    cookies: { bilibili: 'SESSDATA=test' },
    bilibili: { push: { parsedynamic: false, parseDynamicTypes: undefined } },
    pushlist: { bilibili: [] },
    app: {},
    upload: {}
  }
}))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: vi.fn(),
  uploadFile: vi.fn()
}))
vi.mock('../../src/module/utils/media/ffmpeg', () => ({ mergeFile: vi.fn() }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.render }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn() }))
vi.mock('../../src/module/utils/media/filename', () => ({ sanitizeFilenameSegment: (value: string) => value }))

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
  getBilibiliDash: vi.fn(),
  getBilibiliPayload: vi.fn(),
  dedupeBilibiliVideoStreams: vi.fn()
}))

vi.mock('../../src/module/platform/bilibili/shared/video-quality', () => ({
  bilibiliProcessVideos: vi.fn(),
  getvideosize: vi.fn()
}))

vi.mock('../../src/module/platform/bilibili/parse/article', () => ({
  formatBilibiliArticleBody: vi.fn()
}))

// 转发动态一个模块级 fetcher 都不该碰，取数只走 this.amagi.bilibili；碰了就是接线错了
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: new Proxy({}, {
    get: (_target, prop) => {
      throw new Error(`不该读模块级 bilibiliFetcher.${String(prop)}，取数应走 this.amagi.bilibili`)
    }
  }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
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

import { Bilibilipush } from '../../src/module/platform/bilibili/push/push'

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
})

afterEach(() => {
  restoreRuntime()
})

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

/** 原动态的作者块，四条分支共用 */
const origAuthor = {
  mid: 999,
  name: '原UP',
  face: 'https://i.example.com/orig-avatar.jpg',
  pendant: { image: '' },
  pub_ts: 1_723_800_000
}

/** 原动态 `major` 的四种形状，各对应 `buildForwardOriginalContent` 里的一条分支 */
const origMajors = {
  DYNAMIC_TYPE_AV: {
    type: 'MAJOR_TYPE_ARCHIVE',
    archive: {
      cover: 'https://i.example.com/cover.jpg',
      duration_text: '03:21',
      title: '原视频标题',
      stat: { play: 111, danmaku: 22 }
    }
  },
  DYNAMIC_TYPE_DRAW: {
    type: 'MAJOR_TYPE_DRAW',
    opus: {
      summary: { text: '原图文正文', rich_text_nodes: [] },
      pics: [{ src: 'https://i.example.com/pic.jpg' }]
    }
  },
  DYNAMIC_TYPE_WORD: {
    type: 'MAJOR_TYPE_OPUS',
    opus: { summary: { text: '原纯文正文', rich_text_nodes: [] } }
  },
  DYNAMIC_TYPE_LIVE_RCMD: {
    type: 'MAJOR_TYPE_LIVE_RCMD',
    live_rcmd: {
      content: JSON.stringify({
        live_play_info: {
          cover: 'https://i.example.com/live.jpg',
          watched_show: { text_large: '1234人观看' },
          area_name: '虚拟主播',
          online: 1234,
          room_id: 555,
          title: '原直播标题'
        }
      })
    }
  }
}

/** 一条转发动态：`origType` 决定原动态走哪条分支 */
const forwardDynamic = (origType: string, origMajor: unknown) => ({
  remark: '测试UP',
  host_mid: 10086,
  create_time: 1_723_900_000,
  targets: [{ groupId: 'group-1', botId: 'bot-1' }],
  avatar_img: 'https://i.example.com/avatar.jpg',
  dynamic_type: 'DYNAMIC_TYPE_FORWARD',
  Dynamic_Data: {
    id_str: 'dynamic-777',
    type: 'DYNAMIC_TYPE_FORWARD',
    modules: {
      module_author: {
        mid: 10086,
        name: '测试UP',
        face: 'https://i.example.com/avatar.jpg',
        pendant: { image: 'https://i.example.com/frame.png' },
        pub_ts: 1_723_900_000
      },
      module_dynamic: { desc: { text: '转发时写的话', rich_text_nodes: [] } },
      module_stat: { like: { count: 8 }, comment: { count: 7 }, forward: { count: 6 } }
    },
    orig: {
      id_str: 'orig-1',
      type: origType,
      modules: {
        module_author: origAuthor,
        module_dynamic: { major: origMajor }
      }
    }
  }
})

/** `Render` 收到的转发卡 payload */
const renderPayload = (): { original_content: Record<string, unknown> } =>
  mocks.render.mock.calls[0]?.[1] as { original_content: Record<string, unknown> }

/** 宿主 logger 的假体，`kkkLogger` 在 bot 没有 makeLog 时回落到它 */
const hostLogger = (): Record<string, Mock> => (globalThis as unknown as { logger: Record<string, Mock> }).logger

describe('B站转发动态的原动态分支', () => {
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
      red: (value: unknown) => String(value),
      yellow: (value: unknown) => String(value)
    })
    vi.stubGlobal('segment', {
      text: vi.fn((text: string) => ({ type: 'text', text })),
      image: vi.fn((url: string) => ({ type: 'image', url }))
    })
    vi.stubGlobal('Bot', {
      'bot-1': { pickGroup: vi.fn(() => ({ sendMsg: vi.fn(async () => ({ message_id: 'msg-1' })) })) }
    })

    mocks.render.mockResolvedValue({ type: 'poster' })
    mocks.fetchUserCard.mockResolvedValue(userProfile)
    mocks.fetchEmojiList.mockResolvedValue({ data: { data: { packages: [] } } })
  })

  /** 造一个 amagi 被打桩过的推送实例 */
  const newPush = (): Bilibilipush => {
    const subject = Object.create(Bilibilipush.prototype) as Bilibilipush
    Object.assign(subject, {
      amagi: { bilibili: { fetchUserCard: mocks.fetchUserCard, fetchEmojiList: mocks.fetchEmojiList } },
      headers: {}
    })
    return subject
  }

  const push = async (origType: string, origMajor: unknown): Promise<boolean> =>
    await newPush().getdata({ 'dynamic-777': forwardDynamic(origType, origMajor) } as never)

  it('原动态是视频时挂 DYNAMIC_TYPE_AV', async () => {
    expect(await push('DYNAMIC_TYPE_AV', origMajors.DYNAMIC_TYPE_AV)).toBe(true)

    const { original_content: originalContent } = renderPayload()
    expect(Object.keys(originalContent)).toEqual(['DYNAMIC_TYPE_AV'])
    expect(originalContent.DYNAMIC_TYPE_AV).toEqual(expect.objectContaining({
      cover: 'https://i.example.com/cover.jpg',
      duration_text: '03:21',
      play: '111',
      danmaku: '22',
      title: '原视频标题'
    }))
  })

  it('原动态只给 view 没给 play 时，播放量回落到 view', async () => {
    expect(await push('DYNAMIC_TYPE_AV', {
      type: 'MAJOR_TYPE_ARCHIVE',
      archive: { ...origMajors.DYNAMIC_TYPE_AV.archive, stat: { view: 222, danmaku: 22 } }
    })).toBe(true)

    const { original_content: originalContent } = renderPayload()
    expect(originalContent.DYNAMIC_TYPE_AV).toEqual(expect.objectContaining({ play: '222' }))
  })

  it('原动态是图文时挂 DYNAMIC_TYPE_DRAW', async () => {
    expect(await push('DYNAMIC_TYPE_DRAW', origMajors.DYNAMIC_TYPE_DRAW)).toBe(true)

    const { original_content: originalContent } = renderPayload()
    expect(Object.keys(originalContent)).toEqual(['DYNAMIC_TYPE_DRAW'])
    expect(originalContent.DYNAMIC_TYPE_DRAW).toEqual(expect.objectContaining({
      text: '原图文正文',
      image_url: []
    }))
  })

  it('原动态是纯文时挂 DYNAMIC_TYPE_WORD', async () => {
    expect(await push('DYNAMIC_TYPE_WORD', origMajors.DYNAMIC_TYPE_WORD)).toBe(true)

    const { original_content: originalContent } = renderPayload()
    expect(Object.keys(originalContent)).toEqual(['DYNAMIC_TYPE_WORD'])
    expect(originalContent.DYNAMIC_TYPE_WORD).toEqual(expect.objectContaining({
      text: '原纯文正文'
    }))
  })

  it('原动态是直播时挂 DYNAMIC_TYPE_LIVE_RCMD', async () => {
    expect(await push('DYNAMIC_TYPE_LIVE_RCMD', origMajors.DYNAMIC_TYPE_LIVE_RCMD)).toBe(true)

    const { original_content: originalContent } = renderPayload()
    expect(Object.keys(originalContent)).toEqual(['DYNAMIC_TYPE_LIVE_RCMD'])
    expect(originalContent.DYNAMIC_TYPE_LIVE_RCMD).toEqual(expect.objectContaining({
      cover: 'https://i.example.com/live.jpg',
      text_large: '1234人观看',
      area_name: '虚拟主播',
      online: '1234',
      title: '原直播标题'
    }))
  })

  it('原动态是直播但缺 content 时给空对象并告警', async () => {
    expect(await push('DYNAMIC_TYPE_LIVE_RCMD', { type: 'MAJOR_TYPE_LIVE_RCMD' })).toBe(true)

    expect(renderPayload().original_content).toEqual({})
    expect(hostLogger().warn.mock.calls.some(call => String(call[0]).includes('缺少直播卡片数据'))).toBe(true)
  })

  it('原动态还是转发时给空对象并告警', async () => {
    expect(await push('DYNAMIC_TYPE_FORWARD', origMajors.DYNAMIC_TYPE_WORD)).toBe(true)

    expect(renderPayload().original_content).toEqual({})
    expect(hostLogger().warn.mock.calls.some(call => String(call[0]).includes('暂未支持解析'))).toBe(true)
  })

  it('原动态是未知类型时给空对象并告警', async () => {
    expect(await push('DYNAMIC_TYPE_SOMETHING_NEW', origMajors.DYNAMIC_TYPE_WORD)).toBe(true)

    expect(renderPayload().original_content).toEqual({})
    expect(hostLogger().warn.mock.calls.some(call => String(call[0]).includes('暂未支持解析'))).toBe(true)
  })

  it('四条分支都渲染转发卡模板，卡片本身照常送达并记已推', async () => {
    expect(await push('DYNAMIC_TYPE_AV', origMajors.DYNAMIC_TYPE_AV)).toBe(true)

    expect(mocks.render).toHaveBeenCalledWith(
      'bilibili/dynamic/DYNAMIC_TYPE_FORWARD',
      expect.objectContaining({ dynamic_id: 'dynamic-777', imgList: null })
    )
    expect(mocks.addDynamicCache).toHaveBeenCalledWith('dynamic-777', 10086, 'group-1', 'DYNAMIC_TYPE_FORWARD')
  })
})
