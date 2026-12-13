import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getHotReloadRuntime } from '../../src/module/hot-reload/index'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'

/**
 * 裸 fetcher 是「一个对象、每个方法一个键」，而这些用例要断言的是跨方法的调用次序，
 * 所以把每个方法都汇进同一个 spy，方法名当第一个实参传进去 —— 旧的
 * `getBilibiliData(method, options)` 形态原样保留，只是方法名从中文换成英文。
 * cookie 与 requestConfig 不往下传：它们不是这些用例的被测面。
 */
const getBilibiliDataMock = vi.hoisted(() => vi.fn())
const renderMock = vi.hoisted(() => vi.fn())
const shouldFilterMock = vi.hoisted(() => vi.fn())
const bilibiliFetcherStub = vi.hoisted(() => new Proxy({}, {
  get: (_target, method: string) =>
    async (options: unknown) => await getBilibiliDataMock(method, options)
}))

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
vi.mock('../../src/module/utils/render/Render', () => ({ Render: renderMock }))
vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    cookies: { bilibili: '' },
    bilibili: { push: { parsedynamic: false } },
    pushlist: { bilibili: [] },
    app: {},
    upload: {}
  }
}))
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
  uploadFile: vi.fn()
}))
vi.mock('../../src/module/utils/media/ffmpeg', () => ({ mergeFile: vi.fn() }))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn() }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
}))

vi.mock('../../src/module/db/index', () => ({
  cleanOldDynamicCache: vi.fn(),
  getBilibiliDB: async () => ({ shouldFilter: shouldFilterMock })
}))

vi.mock('../../src/module/platform/bilibili/shared/dynamic-card', () => ({
  buildBilibiliAdditionalCard: vi.fn(),
  cover: vi.fn(() => []),
  generateDecorationCard: vi.fn(),
  replacetext: vi.fn()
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

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: bilibiliFetcherStub,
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

globalThis.logger = {
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  blue: (value: string) => value,
  cyan: (value: string) => value,
  green: (value: string) => value,
  red: (value: string) => value,
  yellow: (value: string) => value
} as unknown as typeof logger

const { Bilibilipush } = await import('../../src/module/platform/bilibili/push/push')

const envelope = <T>(data: T) => ({ data: { data } })

const liveSubscription = () => ({
  switch: true,
  host_mid: 123,
  remark: 'UP',
  group_id: ['999:bot-1'],
  pushTypes: ['live']
})

const dynamicLiveItem = {
  id_str: 'unstable-dynamic-id',
  type: 'DYNAMIC_TYPE_LIVE_RCMD',
  modules: {
    module_author: {
      face: 'face',
      name: 'UP',
      pendant: { image: '' },
      pub_ts: Math.floor(Date.now() / 1000)
    },
    module_dynamic: {
      major: {
        type: 'MAJOR_TYPE_LIVE_RCMD',
        live_rcmd: {
          content: JSON.stringify({
            live_play_info: {
              room_id: 456,
              cover: 'cover',
              title: '直播',
              area_name: '游戏',
              online: 12_345,
              watched_show: { text_large: '1.2万人看过' }
            }
          })
        }
      }
    }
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
  getBilibiliDataMock.mockReset()
  shouldFilterMock.mockReset()
  shouldFilterMock.mockResolvedValue(false)
  renderMock.mockReset()
  renderMock.mockResolvedValue([])
})

afterEach(() => {
  restoreRuntime()
})

describe('Bilibili live push identity', () => {
  it('uses a stable live session key when direct status and room details are available', async () => {
    getBilibiliDataMock.mockImplementation(async (method: string) => {
      if (method === 'fetchUserLiveStatus') {
        return envelope({ roomStatus: 1, liveStatus: 1, roomid: 456, cover: 'status-cover', title: '状态标题' })
      }
      if (method === 'fetchLiveRoomInfo') {
        return envelope({
          live_status: 1,
          live_time: '2026-08-18 12:34:56',
          room_id: 456,
          area_name: '游戏',
          user_cover: 'room-cover',
          title: '房间标题'
        })
      }
      throw new Error(`unexpected method: ${method}`)
    })

    const result = await newPush().getDynamicList([liveSubscription()] as never)

    expect(result.willbepushlist).toHaveProperty('bilibili-live:123:456:2026-08-18 12:34:56')
    expect(result.willbepushlist['bilibili-live:123:456:2026-08-18 12:34:56']).toMatchObject({
      host_mid: 123,
      dynamic_type: 'DYNAMIC_TYPE_LIVE_RCMD',
      targets: [{ groupId: '999', botId: 'bot-1' }]
    })
    expect(getBilibiliDataMock).toHaveBeenNthCalledWith(1, 'fetchUserLiveStatus', { host_mid: 123 })
    expect(getBilibiliDataMock).toHaveBeenNthCalledWith(2, 'fetchLiveRoomInfo', { room_id: '456' })
    expect(getBilibiliDataMock).not.toHaveBeenCalledWith('fetchUserDynamicList', expect.anything())
  })

  it('uses the same stable key when a live dynamic falls back from direct status lookup', async () => {
    getBilibiliDataMock.mockImplementation(async (method: string) => {
      if (method === 'fetchUserLiveStatus') throw new Error('temporary status failure')
      if (method === 'fetchUserDynamicList') return envelope({ items: [dynamicLiveItem] })
      if (method === 'fetchLiveRoomInfo') {
        return envelope({ live_status: 1, live_time: '2026-08-18 12:34:56', room_id: 456 })
      }
      throw new Error(`unexpected method: ${method}`)
    })

    const result = await newPush().getDynamicList([liveSubscription()] as never)

    expect(Object.keys(result.willbepushlist)).toEqual(['bilibili-live:123:456:2026-08-18 12:34:56'])
  })

  it('does not query dynamic fallback for an offline live-only subscription', async () => {
    getBilibiliDataMock.mockResolvedValueOnce(envelope({ roomStatus: 1, liveStatus: 0, roomid: 456 }))

    const result = await newPush().getDynamicList([liveSubscription()] as never)

    expect(result.willbepushlist).toEqual({})
    expect(getBilibiliDataMock).toHaveBeenCalledTimes(1)
  })
})

describe('Bilibili live push card', () => {
  it('passes the formatted online viewer count to the live template', async () => {
    getBilibiliDataMock.mockImplementation(async (method: string) => {
      if (method === 'fetchUserCard') {
        return envelope({
          card: { name: 'UP', face: 'face', attention: 0, pendant: { image: '' }, vip: {} },
          follower: 0,
          like_num: 0
        })
      }
      if (method === 'fetchEmojiList') return envelope({ packages: [] })
      throw new Error(`unexpected method: ${method}`)
    })

    const success = await newPush().getdata({
      'live-session': {
        remark: 'UP',
        host_mid: 123,
        dynamic_type: 'DYNAMIC_TYPE_LIVE_RCMD',
        Dynamic_Data: dynamicLiveItem,
        targets: []
      }
    } as never)

    expect(success).toBe(true)
    expect(logger.error).not.toHaveBeenCalled()
    expect(renderMock).toHaveBeenCalledWith(
      'bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD',
      expect.objectContaining({ online: '12345' })
    )
  })
})

function newPush (): InstanceType<typeof Bilibilipush> {
  const subject = new Bilibilipush()
  // 上面那个 Base 替身不建 amagi，所以这里补上被测代码真正读的 `amagi.bilibili`
  ;(subject as unknown as { amagi: { bilibili: unknown } }).amagi = {
    bilibili: bilibiliFetcherStub
  }
  return subject
}
