import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getHotReloadRuntime } from '../../src/module/hot-reload/index'
import type { DouyinIdData, getDouyinID } from '../../src/module/platform/douyin/getid'
import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'

const configMock = vi.hoisted(() => {
  const douyin = {
    douyinTip: [] as string[],
    sendContent: [] as string[],
    liveStreamForward: true as unknown,
    push: { shareType: 'download' }
  }
  return {
    app: { parseTip: true },
    douyin,
    cookies: { douyin: '' },
    upload: { filelimit: 100 },
    getConfig: vi.fn(() => douyin),
    pushlist: { douyin: [] as unknown[] },
    pushlistParseFailed: vi.fn(() => false)
  }
})
const getGroupSubscriptionsMock = vi.hoisted(() => vi.fn())

const douyinDataMock = vi.hoisted(() => vi.fn())
const renderMock = vi.hoisted(() => vi.fn())
const douyinCommentsMock = vi.hoisted(() => vi.fn())
const makeForwardMsgMock = vi.hoisted(() => vi.fn())
const renderWorkImageMock = vi.hoisted(() => vi.fn())
const uploadRecordMock = vi.hoisted(() => vi.fn())
const downloadVideoMock = vi.hoisted(() => vi.fn())
const isDouyinVideoMock = vi.hoisted(() => vi.fn())
const addAwemeCacheMock = vi.hoisted(() => vi.fn())
const shouldFilterMock = vi.hoisted(() => vi.fn())
const getDouyinIdMock = vi.hoisted(() => vi.fn<typeof getDouyinID>())
const guardedDouyinDataMock = vi.hoisted(() => vi.fn())
// 二维码短链单独计数，免得预览多签一次短链就打乱取数调用的次数断言
const fetchShortUrlMock = vi.hoisted(() => vi.fn(async () => ({ data: { data: 'https://v.douyin.com/stub/' } })))

// 方法名汇进同一个 spy：guard 表里的方法走 guardedDouyinDataMock，其余走 douyinDataMock；
// fetchLiveRoomInfo 只在裸 fetcher（推送）侧进 guard 表，解析侧走 this.amagi.douyin
const AMAGI_GUARDED = vi.hoisted(() => new Set([
  'fetchUserFavoriteList', 'fetchUserRecommendList'
]))
const BARE_GUARDED = vi.hoisted(() => new Set([
  'fetchUserFavoriteList', 'fetchUserRecommendList', 'fetchLiveRoomInfo'
]))
const makeFetcherStub = vi.hoisted(() => (guarded: Set<string>) => new Proxy({}, {
  get: (_target, method: string) => async (options: unknown) =>
    method === 'fetchShortUrl'
      ? await fetchShortUrlMock()
      : guarded.has(method)
        ? await guardedDouyinDataMock(method, options)
        : await douyinDataMock(method, options)
}))
const amagiDouyinStub = vi.hoisted(() => makeFetcherStub(AMAGI_GUARDED))
const bareDouyinFetcherStub = vi.hoisted(() => makeFetcherStub(BARE_GUARDED))

// 镜像 Base.ts:502 的判据：非对象不算发出；标量 message_id 看真假；
// message_id / data 数组非空算发出；带 error 且无发出记录算失败；其余算发出
const wasMessageSentStub = vi.hoisted(() => (status: unknown): boolean => {
  if (typeof status !== 'object' || status === null) return false
  const { message_id, data, error } = status as Record<string, unknown>
  if (typeof message_id === 'string' || typeof message_id === 'number') return Boolean(message_id)
  if (Array.isArray(message_id) && message_id.length > 0) return true
  if (Array.isArray(data) && data.length > 0) return true
  if (Array.isArray(error) || (error !== undefined && error !== null)) return false
  return true
})

/** 宿主 loader 把发送异常吞成这个形状（TRSS-Yunzai fa0a404，lib/plugins/loader.js:492-496），不抛也没发出去 */
const failedSend = (): Record<string, unknown> => ({ message_id: [], data: [], error: [new Error('发送消息错误')] })

/** 适配器汇报发送成功的形状，见 tests/unit/upload-send-result.test.ts */
const sentOk = (): Record<string, unknown> => ({ message_id: ['msg-1'], data: [{ id: 'msg-1' }], error: [] })

vi.mock('../../src/module/utils/host/Base', () => ({
  Base: class {
    e: Record<string, unknown>
    headers: Record<string, string> = {}
    amagi = { douyin: amagiDouyinStub }

    constructor (event: Record<string, unknown>) {
      this.e = event
    }
  }
}))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/primitives/send-result', () => ({ wasMessageSent: wasMessageSentStub }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: () => 'now',
    tempDri: { images: '', video: '' }
  }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {},
  baseHeaders: {}
}))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: renderMock }))
vi.mock('../../src/module/utils/media/UploadRecord', () => ({ default: uploadRecordMock }))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: vi.fn(),
  downloadVideo: downloadVideoMock,
  uploadFile: vi.fn()
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn() }))
vi.mock('../../src/module/utils/media/filename', () => ({
  sanitizeFilenameSegment: vi.fn((value: string | undefined, _max: number, fallback: string) => value || fallback)
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: makeForwardMsgMock }
}))

vi.mock('@karinjs/md-html', () => ({ markdown: vi.fn((value: string) => value) }))
vi.mock('../../src/module/platform/common/danmaku', () => ({ burnDanmaku: vi.fn() }))
// 直播间分支会动态 import 它，而它静态依赖 FFmpeg / liveRecord 那条链（要宿主的 lib/config）
vi.mock('../../src/module/platform/live/preview', () => ({
  enqueueLivePreview: vi.fn()
}))
vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  // 批量入口的默认返回：results 为空 => 每张图都走普通图片回退分支。
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn()
}))
vi.mock('../../src/module/platform/douyin/parse/comments', () => ({
  douyinComments: douyinCommentsMock
}))
vi.mock('../../src/module/platform/douyin/work-type', () => ({
  getDouyinWorkCoverUrl: vi.fn(() => ''),
  getWorkCoverCandidates: vi.fn(() => []),
  getDouyinLiveVideoUrl: vi.fn(() => ''),
  isDouyinArticle: vi.fn(() => false),
  isDouyinImage: vi.fn(() => false),
  isDouyinVideo: isDouyinVideoMock,
  normalizeArticleImages: vi.fn(() => []),
  parseJsonSafely: vi.fn(() => ({}))
}))
vi.mock('../../src/module/platform/douyin/parse/render', () => ({
  renderWorkImage: renderWorkImageMock
}))
// 同模块的 Emoji() 是纯映射，走 importOriginal 保留真实实现
vi.mock('../../src/module/platform/douyin/parse/emoji-res', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/douyin/parse/emoji-res')>()),
  mergeDouyinEmojiList: vi.fn((items: unknown[]) => items),
  syncDouyinEmojiResourceOnce: vi.fn(async () => null)
}))
vi.mock('../../src/module/db/index', () => ({
  addAwemeCache: addAwemeCacheMock,
  cleanOldDynamicCache: vi.fn(),
  getDouyinDB: async () => ({
    addAwemeCache: addAwemeCacheMock,
    shouldFilter: shouldFilterMock,
    getLiveStatus: vi.fn(),
    updateLiveStatus: vi.fn(),
    prepareLivePushTargets: vi.fn(async (_secUid: string, targets: { groupId: string; botId: string }[]) => targets),
    completeLivePushTarget: vi.fn(),
    clearLivePushCycle: vi.fn(),
    hasHistory: vi.fn(async () => false),
    isAwemePushed: vi.fn(async () => false),
    getGroupSubscriptions: getGroupSubscriptionsMock,
    syncConfigSubscriptions: vi.fn()
  })
}))
vi.mock('../../src/module/platform/douyin/getid', () => ({
  getDouyinID: getDouyinIdMock
}))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: bareDouyinFetcherStub,
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

globalThis.segment = { image: (file: unknown) => ({ type: 'image', file }) } as unknown as typeof segment

globalThis.logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  mark: vi.fn(),
  blue: (value: string) => value,
  green: (value: string) => value,
  magenta: (value: string) => value,
  cyan: (value: string) => value,
  yellow: (value: string) => value,
  red: (value: string) => value
} as unknown as typeof logger

const { DouYin } = await import('../../src/module/platform/douyin/parse/douyin')
const { pickDouyinPlayUrl } = await import('../../src/module/platform/douyin/shared/video-quality')
const { DouYinpush } = await import('../../src/module/platform/douyin/push/push')
const { fetchContentList, buildLivePushItem } = await import('../../src/module/platform/douyin/push/fetch')
const { DouyinPushPreview } = await import('../../src/module/platform/douyin/push/push-preview')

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
  configMock.app.parseTip = true
  configMock.douyin.douyinTip = []
  configMock.douyin.sendContent = []
  configMock.douyin.liveStreamForward = true
  configMock.douyin.push.shareType = 'download'
  configMock.getConfig.mockClear()
  douyinDataMock.mockReset()
  fetchShortUrlMock.mockClear()
  douyinCommentsMock.mockReset()
  makeForwardMsgMock.mockReset()
  renderMock.mockReset()
  renderWorkImageMock.mockReset()
  uploadRecordMock.mockReset()
  downloadVideoMock.mockReset()
  isDouyinVideoMock.mockReset()
  isDouyinVideoMock.mockReturnValue(false)
  addAwemeCacheMock.mockReset()
  shouldFilterMock.mockReset()
  shouldFilterMock.mockResolvedValue(false)
  getDouyinIdMock.mockReset()
  getDouyinIdMock.mockImplementation(async () => parseSucceeded({ type: 'one_work', is_mp4: true }))
  guardedDouyinDataMock.mockReset()
  guardedDouyinDataMock.mockResolvedValue({})
})

afterEach(() => {
  restoreRuntime()
})

describe('Douyin migration regressions', () => {
  const workDetail = {
    data: {
      aweme_detail: {
        aweme_id: 'work-1',
        share_url: 'https://douyin.test/work-1',
        desc: 'work',
        preview_title: 'work',
        create_time: 1,
        author: { nickname: 'author', sec_uid: 'sec-1' },
        statistics: {}
      }
    }
  }
  const videoWorkDetail = {
    data: {
      aweme_detail: {
        ...workDetail.data.aweme_detail,
        video: {
          play_addr_h264: { url_list: ['https://douyin.test/video.mp4'] },
          bit_rate: []
        }
      }
    }
  }

  it('returns unresolved when every work output is disabled', async () => {
    douyinDataMock.mockResolvedValue(workDetail)
    const reply = vi.fn().mockResolvedValue(undefined)
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('aweme_id=work-1')
    })
    expect(reply).toHaveBeenCalledOnce()
    expect(reply).toHaveBeenCalledWith('检测到抖音链接，开始解析')
  })

  it('returns succeeded only after a work card is sent', async () => {
    configMock.douyin.sendContent = ['info']
    douyinDataMock.mockResolvedValue(workDetail)
    renderWorkImageMock.mockResolvedValue(['rendered'])
    // 这条的意图是「卡片确实到了用户手上」，所以 reply 要给适配器汇报成功的形状
    const reply = vi.fn().mockResolvedValue(sentOk())
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({ outcome: 'succeeded', value: undefined })
    expect(reply).toHaveBeenCalledWith(['rendered'])
  })

  it('returns unresolved when an enabled branch completes without output', async () => {
    configMock.douyin.sendContent = ['info']
    douyinDataMock.mockResolvedValue(workDetail)
    renderWorkImageMock.mockResolvedValue([])
    const reply = vi.fn().mockResolvedValue(undefined)
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('aweme_id=work-1')
    })
    expect(reply).toHaveBeenCalledOnce()
  })

  it('returns succeeded after a video media branch sends output without reply', async () => {
    configMock.app.parseTip = false
    configMock.douyin.sendContent = ['video']
    isDouyinVideoMock.mockReturnValue(true)
    douyinDataMock.mockResolvedValue(videoWorkDetail)
    downloadVideoMock.mockResolvedValue(true)
    const reply = vi.fn().mockResolvedValue(undefined)
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: true }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(downloadVideoMock).toHaveBeenCalledOnce()
    expect(reply).not.toHaveBeenCalled()
    expect(outcome).toEqual({ outcome: 'succeeded', value: undefined })
  })

  it('returns unresolved when downloadVideo reports the video was not sent', async () => {
    configMock.app.parseTip = false
    configMock.douyin.sendContent = ['video']
    isDouyinVideoMock.mockReturnValue(true)
    douyinDataMock.mockResolvedValue(videoWorkDetail)
    downloadVideoMock.mockResolvedValue(false)
    const reply = vi.fn().mockResolvedValue(undefined)
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: true }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(downloadVideoMock).toHaveBeenCalledOnce()
    expect(reply).not.toHaveBeenCalled()
    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('视频支线返回 false')
    })
  })

  it('does not send or count empty user profile renders', async () => {
    douyinDataMock.mockImplementation(async (method: string) => method === 'fetchUserVideoList'
      ? { data: { aweme_list: [] } }
      : { data: { user: {} } })
    renderMock.mockResolvedValue([])
    const reply = vi.fn().mockResolvedValue(undefined)
    const data = { type: 'user_dynamic', sec_uid: 'sec-empty' }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('sec_uid=sec-empty')
    })
    expect(reply).toHaveBeenCalledOnce()
    expect(reply).toHaveBeenCalledWith('检测到抖音链接，开始解析')
  })

  it('does not send or count false live room renders', async () => {
    configMock.douyin.douyinTip = ['live']
    douyinDataMock.mockImplementation(async (method: string) => {
      if (method === 'fetchLiveRoomInfo') {
        return { data: { data: { data: [{ title: 'Live', cover: { url_list: ['cover'] } }] } } }
      }
      return {
        data: {
          user: {
            live_status: 1,
            nickname: '主播',
            sec_uid: 'sec-live',
            room_id_str: 'room-1',
            room_data: JSON.stringify({ owner: { web_rid: 'web-1' } })
          }
        }
      }
    })
    renderMock.mockResolvedValue(false)
    const reply = vi.fn().mockResolvedValue(undefined)
    const data = { type: 'live_room_detail', sec_uid: 'sec-live' }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('sec_uid=sec-live')
    })
    expect(reply).toHaveBeenCalledOnce()
  })

  it('does not send or count false comment renders', async () => {
    configMock.douyin.sendContent = ['comment']
    douyinDataMock.mockImplementation(async (method: string) => {
      if (method === 'parseWork') return workDetail
      if (method === 'fetchWorkComments') return { data: {} }
      return { data: { emoji_list: [] } }
    })
    douyinCommentsMock.mockResolvedValue({ CommentsData: [{}], image_url: [] })
    renderMock.mockResolvedValue(false)
    const reply = vi.fn().mockResolvedValue(undefined)
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('aweme_id=work-1')
    })
    expect(reply).toHaveBeenCalledOnce()
  })

  it('does not construct an empty image forward', async () => {
    configMock.app.parseTip = false
    configMock.douyin.douyinTip = ['图集']
    douyinDataMock.mockResolvedValue({
      data: { aweme_detail: { ...workDetail.data.aweme_detail, images: [] } }
    })
    makeForwardMsgMock.mockResolvedValue({ type: 'forward' })
    const reply = vi.fn().mockResolvedValue(undefined)
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('aweme_id=work-1')
    })
    expect(makeForwardMsgMock).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })

  it('does not forward a live image set that produced nothing', async () => {
    configMock.app.parseTip = false
    configMock.douyin.douyinTip = ['图集']
    douyinDataMock.mockResolvedValue({
      data: { aweme_detail: { ...workDetail.data.aweme_detail, images: [{ clip_type: 3 }] } }
    })
    makeForwardMsgMock.mockResolvedValue({ type: 'forward' })
    const reply = vi.fn().mockResolvedValue(undefined)
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('aweme_id=work-1')
    })
    expect(makeForwardMsgMock).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })

  /*
    宿主 loader 发送抛错时 reply 返回 `{ error: [err] }` 而不是抛出去
    （TRSS-Yunzai fa0a404，lib/plugins/loader.js:492-496），所以「reply 调过了」不等于内容到了用户手上。
    判据统一走 wasMessageSent，四个平台一致。
  */
  it('returns unresolved when the only business reply reports a send failure', async () => {
    configMock.douyin.sendContent = ['info']
    douyinDataMock.mockResolvedValue(workDetail)
    renderWorkImageMock.mockResolvedValue(['rendered'])
    const reply = vi.fn().mockResolvedValue(failedSend())
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('aweme_id=work-1')
    })
    expect(reply).toHaveBeenCalledWith(['rendered'])
  })

  it('returns succeeded when the work card reply reports it was sent', async () => {
    configMock.douyin.sendContent = ['info']
    douyinDataMock.mockResolvedValue(workDetail)
    renderWorkImageMock.mockResolvedValue(['rendered'])
    const reply = vi.fn().mockResolvedValue(sentOk())
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    expect(await new DouYin({ reply }, data).parse(data)).toEqual({ outcome: 'succeeded', value: undefined })
  })

  // 封面卡发失败但评论卡发出去了：至少一条到用户手上就算这次解析有产出
  it('stays succeeded when one branch fails to send and another succeeds', async () => {
    configMock.douyin.sendContent = ['info', 'comment']
    douyinDataMock.mockImplementation(async (method: string) => {
      if (method === 'parseWork') return workDetail
      if (method === 'fetchWorkComments') return { data: {} }
      return { data: { emoji_list: [] } }
    })
    douyinCommentsMock.mockResolvedValue({ CommentsData: [{}], image_url: [] })
    renderWorkImageMock.mockResolvedValue(['poster'])
    renderMock.mockResolvedValue(['comment-image'])
    const reply = vi.fn().mockImplementation(async (message: unknown) =>
      Array.isArray(message) && message[0] === 'comment-image' ? sentOk() : failedSend())
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    expect(await new DouYin({ reply }, data).parse(data)).toEqual({ outcome: 'succeeded', value: undefined })

    expect(reply).toHaveBeenCalledWith(['poster'])
    expect(reply).toHaveBeenCalledWith(['comment-image'])
  })

  // 「开始解析」发出去了用户手上仍然什么内容都没有，不能把 unresolved 顶成 succeeded
  it('never counts the parse tip as business output', async () => {
    configMock.app.parseTip = true
    douyinDataMock.mockResolvedValue(workDetail)
    const reply = vi.fn().mockResolvedValue(sentOk())
    const data = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }

    const outcome = await new DouYin({ reply }, data).parse(data)

    expect(outcome).toEqual({
      outcome: 'unresolved',
      reason: expect.stringContaining('aweme_id=work-1')
    })
    expect(reply).toHaveBeenCalledWith('检测到抖音链接，开始解析')
  })

  it('announces the parse tip before requesting work data', async () => {
    const reply = vi.fn().mockResolvedValue(undefined)
    douyinDataMock.mockRejectedValueOnce(new Error('stop after ordering check'))

    const event = { reply }
    const parser = new DouYin(event, { type: 'one_work', aweme_id: 'work-1' })
    expect(parser.type).toBe('one_work')
    expect(parser.e.reply).toBe(reply)
    expect(configMock.app.parseTip).toBe(true)
    // 注入的拒绝只为在顺序断言后停住流程；parse 现在原样抛出，本用例证明的是调用顺序
    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1' }))
      .rejects.toThrow('stop after ordering check')

    expect(reply).toHaveBeenCalledWith('检测到抖音链接，开始解析')
    expect(douyinDataMock).toHaveBeenCalled()
    expect(reply.mock.invocationCallOrder[0]!).toBeLessThan(douyinDataMock.mock.invocationCallOrder[0]!)
  })

  it('reads live room items from the fetchLiveRoomInfo response layer', async () => {
    renderMock.mockResolvedValue(['rendered'])

    const liveItem = {
      cover: { url_list: ['cover'] },
      title: 'Live title',
      room_view_stats: { display_value: '12' },
      stats: { total_user_str: '34' }
    }
    const pushItem = {
      create_time: 0,
      avatar_img: '',
      living: true,
      remark: 'author',
      sec_uid: 'sec-1',
      targets: [],
      Detail_Data: {
        room_data: { owner: { web_rid: 'room-1' } },
        live_data: {
          data: {
            data: [liveItem],
            partition_road_map: { partition: { title: 'Games' } }
          }
        },
        user_info: {
          data: {
            user: {
              nickname: 'author',
              avatar_larger: { uri: 'avatar' },
              follower_count: 10
            }
          }
        },
        liveStatus: { liveStatus: 'open' as const }
      }
    }

    const result = await new DouYinpush({ group_id: 'group-1' }).getdata({ 'live-1': pushItem })

    expect(result).toBe(true)
    // 断言 ktr/template/douyin/live 的契约形状：image_url 是字符串，分区与房间号是独立字段
    expect(renderMock).toHaveBeenCalledWith('douyin/live', expect.objectContaining({
      image_url: 'cover',
      text: 'Live title',
      partition_title: 'Games',
      room_id: 'room-1',
      online_viewers: '12',
      total_viewers: '34'
    }))
  })

  it.each([
    ['favorite', 'fetchUserFavoriteList'],
    ['recommend', 'fetchUserRecommendList']
  ])('fetches the %s list through the guarded API wrapper', async (pushType, method) => {
    guardedDouyinDataMock.mockResolvedValue({ data: { aweme_list: [{ aweme_id: `${pushType}-1` }] } })

    const result = await fetchContentList(
      pushType as 'favorite' | 'recommend',
      'sec-1',
      { remark: 'author' } as never,
      new DouYinpush({ group_id: 'group-1' }).amagi
    )

    expect(result).toEqual([{ aweme_id: `${pushType}-1` }])
    expect(guardedDouyinDataMock).toHaveBeenCalledWith(method, {
      sec_uid: 'sec-1',
      number: 15
    })
  })

  // 直链只有 web_rid：先探直播间拿 sec_uid，反查主页，再带 room_id_str 取正式直播间信息
  it('resolves a live room from a web_rid-only direct link', async () => {
    configMock.douyin.douyinTip = ['live']
    renderMock.mockResolvedValue(['rendered'])
    // 直播间卡片发出去了才算解析成功，reply 给适配器汇报成功的形状
    const reply = vi.fn().mockResolvedValue(sentOk())

    const liveItem = {
      cover: { url_list: ['cover'] },
      title: '南方花园正在直播',
      owner: { web_rid: '26139686' },
      room_view_stats: { display_value: '12' },
      stats: { total_user_str: '34' }
    }

    douyinDataMock.mockImplementation(async (method: string, options: Record<string, unknown>) => {
      if (method === 'fetchLiveRoomInfo') {
        // 第一次探测只有 web_rid；第二次才带上主页给的内部房间号
        if (options.room_id === '26139686') {
          return { data: { data: { user: { sec_uid: 'sec-live-1' } } } }
        }
        return {
          data: {
            data: {
              data: [liveItem],
              partition_road_map: { partition: { title: '户外' } }
            }
          }
        }
      }
      return {
        data: {
          user: {
            live_status: 1,
            nickname: '南方花园',
            sec_uid: 'sec-live-1',
            room_id_str: '7632061670499617555',
            room_data: JSON.stringify({ owner: { web_rid: '26139686' } }),
            avatar_larger: { url_list: ['avatar'] }
          }
        }
      }
    })

    const data = { type: 'live_room_detail', room_id: '26139686' }
    expect(await new DouYin({ reply }, data).parse(data)).toEqual({ outcome: 'succeeded', value: undefined })

    // 用 web_rid 探一次直播间，拿到 sec_uid
    expect(douyinDataMock).toHaveBeenNthCalledWith(1, 'fetchLiveRoomInfo', {
      room_id: '26139686',
      web_rid: '26139686'
    })
    // 用探到的 sec_uid 反查主播主页
    expect(douyinDataMock).toHaveBeenNthCalledWith(2, 'fetchUserProfile', {
      sec_uid: 'sec-live-1'
    })
    // 正式取直播间信息时 room_id 换成主页给的内部房间号，web_rid 仍是展示号
    expect(douyinDataMock).toHaveBeenNthCalledWith(3, 'fetchLiveRoomInfo', {
      room_id: '7632061670499617555',
      web_rid: '26139686'
    })
    expect(renderMock).toHaveBeenCalledWith('douyin/live', expect.objectContaining({
      image_url: 'cover',
      text: '南方花园正在直播',
      partition_title: '户外',
      room_id: '26139686'
    }))
  })

  // webcast 分享链接（抖音 App「复制链接」的真实形态）给的是 sec_uid，
  // 这条确认它不再多探一次直播间，直接走主页 -> 直播间信息。
  it('resolves a live room from a sec_uid-only webcast link', async () => {
    configMock.douyin.douyinTip = ['live']
    renderMock.mockResolvedValue(['rendered'])
    const reply = vi.fn().mockResolvedValue(sentOk())

    douyinDataMock.mockImplementation(async (method: string) => {
      if (method === 'fetchLiveRoomInfo') {
        return { data: { data: { data: [{ title: 'Live', cover: { url_list: ['cover'] } }] } } }
      }
      return {
        data: {
          user: {
            live_status: 1,
            nickname: '主播',
            sec_uid: 'sec-webcast',
            room_id_str: '7632061670499617555',
            room_data: JSON.stringify({ owner: { web_rid: '26139686' } }),
            avatar_larger: { url_list: ['avatar'] }
          }
        }
      }
    })

    const data = { type: 'live_room_detail', sec_uid: 'sec-webcast' }
    expect(await new DouYin({ reply }, data).parse(data)).toEqual({ outcome: 'succeeded', value: undefined })

    expect(douyinDataMock).toHaveBeenNthCalledWith(1, 'fetchUserProfile', {
      sec_uid: 'sec-webcast'
    })
    expect(douyinDataMock).toHaveBeenNthCalledWith(2, 'fetchLiveRoomInfo', {
      room_id: '7632061670499617555',
      web_rid: '26139686'
    })
  })

  it('tells the user the anchor is offline instead of rendering a card', async () => {
    configMock.douyin.douyinTip = ['live']
    // 「未开播」是这条支线唯一的产出，发出去了才算解析有结果
    const reply = vi.fn().mockResolvedValue(sentOk())
    douyinDataMock.mockResolvedValue({ data: { user: { live_status: 0, nickname: '主播' } } })

    const data = { type: 'live_room_detail', sec_uid: 'sec-offline' }
    expect(await new DouYin({ reply }, data).parse(data)).toEqual({ outcome: 'succeeded', value: undefined })

    expect(reply).toHaveBeenCalledWith('「主播」\n未开播，正在休息中~')
    expect(renderMock).not.toHaveBeenCalled()
  })

  // 直播以前完全不看配置，这五条钉的是它现在真受「解析可选」里那一项控制
  /**
   * 一个在播直播间的最小响应：`fetchLiveRoomInfo` 给直播项，其余方法给主播主页。
   * @param liveItem 直播项，只有要地址清单的用例才需要往里塞 `stream_url`
   */
  const mockLiveRoom = (liveItem: Record<string, unknown>): void => {
    douyinDataMock.mockImplementation(async (method: string) => {
      if (method === 'fetchLiveRoomInfo') {
        return { data: { data: { data: [liveItem] } } }
      }
      return {
        data: {
          user: {
            live_status: 1,
            nickname: '主播',
            sec_uid: 'sec-live',
            room_id_str: 'room-1',
            room_data: JSON.stringify({ owner: { web_rid: '26139686' } })
          }
        }
      }
    })
  }
  const liveItemWithStream = {
    title: 'Live',
    cover: { url_list: ['cover'] },
    stream_url: { flv_pull_url: { FULL_HD1: 'https://live.test/full.flv' } }
  }

  it('关掉直播时直接早退，一个接口都不打', async () => {
    const reply = vi.fn().mockResolvedValue(sentOk())
    const data = { type: 'live_room_detail', room_id: '26139686' }

    expect(await new DouYin({ reply }, data).parse(data)).toEqual({
      outcome: 'unresolved',
      reason: '抖音直播解析已关闭'
    })
    expect(douyinDataMock).not.toHaveBeenCalled()
    expect(renderMock).not.toHaveBeenCalled()
  })

  it('旧配置里的中文「直播」也能打开它', async () => {
    configMock.douyin.douyinTip = ['直播']
    renderMock.mockResolvedValue(['rendered'])
    const reply = vi.fn().mockResolvedValue(sentOk())
    mockLiveRoom({ title: 'Live', cover: { url_list: ['cover'] } })

    const data = { type: 'live_room_detail', sec_uid: 'sec-live' }
    expect(await new DouYin({ reply }, data).parse(data)).toEqual({ outcome: 'succeeded', value: undefined })
    expect(renderMock).toHaveBeenCalledOnce()
  })

  it('新键勾了别的内容但没勾 live 时早退', async () => {
    configMock.douyin.sendContent = ['info', 'comment', 'video']
    const reply = vi.fn().mockResolvedValue(sentOk())
    const data = { type: 'live_room_detail', room_id: '26139686' }

    expect(await new DouYin({ reply }, data).parse(data)).toEqual({
      outcome: 'unresolved',
      reason: '抖音直播解析已关闭'
    })
    expect(douyinDataMock).not.toHaveBeenCalled()
  })

  it('关掉地址清单转发时只发直播间信息卡', async () => {
    configMock.douyin.sendContent = ['live']
    configMock.douyin.liveStreamForward = false
    configMock.app.parseTip = false
    renderMock.mockResolvedValue(['rendered'])
    makeForwardMsgMock.mockResolvedValue({ type: 'forward' })
    const reply = vi.fn().mockResolvedValue(sentOk())
    mockLiveRoom(liveItemWithStream)

    const data = { type: 'live_room_detail', sec_uid: 'sec-live' }
    expect(await new DouYin({ reply }, data).parse(data)).toEqual({ outcome: 'succeeded', value: undefined })

    expect(reply).toHaveBeenCalledExactlyOnceWith(['rendered'])
    expect(makeForwardMsgMock).not.toHaveBeenCalled()
  })

  it('开着地址清单转发时信息卡之后再发一条转发', async () => {
    configMock.douyin.sendContent = ['live']
    configMock.douyin.liveStreamForward = true
    configMock.app.parseTip = false
    renderMock.mockResolvedValue(['rendered'])
    makeForwardMsgMock.mockResolvedValue({ type: 'forward' })
    const reply = vi.fn().mockResolvedValue(sentOk())
    mockLiveRoom(liveItemWithStream)

    const data = { type: 'live_room_detail', sec_uid: 'sec-live' }
    expect(await new DouYin({ reply }, data).parse(data)).toEqual({ outcome: 'succeeded', value: undefined })

    expect(makeForwardMsgMock).toHaveBeenCalledOnce()
    expect(reply).toHaveBeenCalledWith({ type: 'forward' })
  })

  // 读的是 `=== true`：键缺失（默认值只写在 yaml 里）和 YAML 里的字符串脏值都不算开
  for (const [label, value] of [['键缺失', undefined], ['字符串 true', 'true']] as const) {
    it(`liveStreamForward 为${label}时只发直播间信息卡`, async () => {
      configMock.douyin.sendContent = ['live']
      configMock.douyin.liveStreamForward = value
      configMock.app.parseTip = false
      renderMock.mockResolvedValue(['rendered'])
      makeForwardMsgMock.mockResolvedValue({ type: 'forward' })
      const reply = vi.fn().mockResolvedValue(sentOk())
      mockLiveRoom(liveItemWithStream)

      const data = { type: 'live_room_detail', sec_uid: 'sec-live' }
      expect(await new DouYin({ reply }, data).parse(data)).toEqual({ outcome: 'succeeded', value: undefined })

      expect(reply).toHaveBeenCalledExactlyOnceWith(['rendered'])
      expect(makeForwardMsgMock).not.toHaveBeenCalled()
    })
  }

  it('fetches live room details through the guarded API wrapper', async () => {
    const liveData = { data: { data: [{ title: 'Live' }] } }
    guardedDouyinDataMock.mockResolvedValue(liveData)

    const result = await buildLivePushItem(
      'sec-1',
      {
        data: {
          user: {
            live_status: 1,
            room_id_str: 'room-1',
            room_data: JSON.stringify({ owner: { web_rid: 'web-1' } }),
            avatar_larger: { uri: 'avatar' }
          }
        }
      } as never,
      { remark: 'author' } as never,
      [{ groupId: 'group-1', botId: 'bot-1' }]
    )

    expect(result?.Detail_Data.live_data).toBe(liveData)
    expect(guardedDouyinDataMock).toHaveBeenCalledWith('fetchLiveRoomInfo', {
      room_id: 'room-1',
      web_rid: 'web-1'
    })
  })

  const previewCases = [
    { entry: 'renderWork', message: '该链接不是作品链接，请提供视频/图集/文章链接' },
    { entry: 'favorite', message: '需要用户主页链接以测试喜欢列表推送' },
    { entry: 'recommend', message: '需要用户主页链接以测试推荐列表推送' },
    { entry: 'renderLive', message: '需要用户主页链接以检查直播状态' }
  ] as const

  it.each(previewCases)('$entry 未解析时不查询接口或渲染', async ({ entry, message }) => {
    const url = 'https://douyin.test/unresolved'
    getDouyinIdMock.mockResolvedValue(parseUnresolved('链接无法识别'))
    const preview = new DouyinPushPreview({} as never)

    const result = entry === 'favorite' || entry === 'recommend'
      ? await preview.renderList(entry, url)
      : await preview[entry](url)

    expect(result).toEqual({ ok: false, message })
    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(url, false)
    expect(douyinDataMock).not.toHaveBeenCalled()
    expect(guardedDouyinDataMock).not.toHaveBeenCalled()
    expect(renderMock).not.toHaveBeenCalled()
  })

  it.each([
    { name: '作品缺 aweme_id', entry: 'renderWork', iddata: { type: 'one_work' }, message: '该链接不是作品链接，请提供视频/图集/文章链接' },
    { name: '作品类型不符', entry: 'renderWork', iddata: { type: 'user_dynamic', aweme_id: 'work-1' }, message: '该链接不是作品链接，请提供视频/图集/文章链接' },
    { name: '喜欢列表缺 sec_uid', entry: 'favorite', iddata: { type: 'user_dynamic' }, message: '需要用户主页链接以测试喜欢列表推送' },
    { name: '推荐列表缺 sec_uid', entry: 'recommend', iddata: { type: 'user_dynamic' }, message: '需要用户主页链接以测试推荐列表推送' },
    { name: '喜欢列表类型不符', entry: 'favorite', iddata: { type: 'one_work', sec_uid: 'sec-1' }, message: '需要用户主页链接以测试喜欢列表推送' },
    { name: '推荐列表类型不符', entry: 'recommend', iddata: { type: 'one_work', sec_uid: 'sec-1' }, message: '需要用户主页链接以测试推荐列表推送' },
    { name: '主页直播缺 sec_uid', entry: 'renderLive', iddata: { type: 'user_dynamic' }, message: '旧版链接解析器无法从直播间直链反查 sec_uid，请提供用户主页分享链接' },
    { name: '直播直链缺 sec_uid', entry: 'renderLive', iddata: { type: 'live_room_detail', room_id: 'room-1' }, message: '旧版链接解析器无法从直播间直链反查 sec_uid，请提供用户主页分享链接' },
    { name: '直播类型不符', entry: 'renderLive', iddata: { type: 'one_work', sec_uid: 'sec-1' }, message: '需要用户主页链接以检查直播状态' }
  ] satisfies Array<{
    name: string
    entry: typeof previewCases[number]['entry']
    iddata: DouyinIdData
    message: string
  }>)('成功识别但$name 时不查询接口或渲染', async ({ entry, iddata, message }) => {
    const url = 'https://douyin.test/missing-field'
    getDouyinIdMock.mockResolvedValue(parseSucceeded(iddata))
    const preview = new DouyinPushPreview({} as never)

    const result = entry === 'favorite' || entry === 'recommend'
      ? await preview.renderList(entry, url)
      : await preview[entry](url)

    expect(result).toEqual({ ok: false, message })
    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(url, false)
    expect(douyinDataMock).not.toHaveBeenCalled()
    expect(guardedDouyinDataMock).not.toHaveBeenCalled()
    expect(renderMock).not.toHaveBeenCalled()
  })

  it.each(previewCases)('$entry 的 getid 异常原样向上传递', async ({ entry }) => {
    const url = 'https://douyin.test/rejected'
    const error = new Error('getid rejected')
    getDouyinIdMock.mockRejectedValue(error)
    const preview = new DouyinPushPreview({} as never)

    const result = entry === 'favorite' || entry === 'recommend'
      ? preview.renderList(entry, url)
      : preview[entry](url)

    await expect(result).rejects.toBe(error)
    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(url, false)
    expect(douyinDataMock).not.toHaveBeenCalled()
    expect(guardedDouyinDataMock).not.toHaveBeenCalled()
    expect(renderMock).not.toHaveBeenCalled()
  })

  it('作品预览解包成功ID后才查询作品和作者', async () => {
    const url = 'https://douyin.test/work-1'
    getDouyinIdMock.mockResolvedValue(parseSucceeded({ type: 'one_work', aweme_id: 'work-1' }))
    douyinDataMock.mockResolvedValueOnce(workDetail)
      .mockResolvedValueOnce({ data: { user: { nickname: 'author' } } })
    renderMock.mockResolvedValue('image')

    const result = await new DouyinPushPreview({} as never).renderWork(url)

    expect(result).toEqual({ ok: true, image: 'image' })
    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(url, false)
    expect(douyinDataMock).toHaveBeenCalledTimes(2)
    expect(douyinDataMock).toHaveBeenNthCalledWith(1, 'parseWork', { aweme_id: 'work-1' })
    expect(douyinDataMock).toHaveBeenNthCalledWith(2, 'fetchUserProfile', { sec_uid: 'sec-1' })
    expect(guardedDouyinDataMock).not.toHaveBeenCalled()
    expect(renderMock).toHaveBeenCalledExactlyOnceWith('douyin/dynamic', expect.objectContaining({ desc: 'work' }))
  })

  it('previews favorite and recommend lists through the guarded API wrapper', async () => {
    const url = 'https://douyin.test/user'
    getDouyinIdMock.mockResolvedValue(parseSucceeded({ type: 'user_dynamic', sec_uid: 'sec-1' }))
    douyinDataMock.mockResolvedValue({ data: { user: { nickname: 'author' } } })
    guardedDouyinDataMock.mockResolvedValue({ data: { aweme_list: [{ desc: 'work' }] } })
    renderMock.mockResolvedValue('image')

    const result = await new DouyinPushPreview({} as never).renderList('favorite', url)

    expect(result).toEqual({ ok: true, image: 'image' })
    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(url, false)
    expect(douyinDataMock).toHaveBeenCalledExactlyOnceWith('fetchUserProfile', { sec_uid: 'sec-1' })
    expect(guardedDouyinDataMock).toHaveBeenCalledExactlyOnceWith('fetchUserFavoriteList', {
      sec_uid: 'sec-1',
      number: 1
    })
    expect(renderMock).toHaveBeenCalledExactlyOnceWith('douyin/dynamic', expect.objectContaining({ desc: 'work' }))
  })

  it('推荐列表预览解包成功ID，查询参数与喜欢列表分开', async () => {
    const url = 'https://douyin.test/user'
    getDouyinIdMock.mockResolvedValue(parseSucceeded({ type: 'user_dynamic', sec_uid: 'sec-1' }))
    douyinDataMock.mockResolvedValue({ data: { user: { nickname: 'author' } } })
    guardedDouyinDataMock.mockResolvedValue({ data: { aweme_list: [{ desc: 'work' }] } })
    renderMock.mockResolvedValue('image')

    const result = await new DouyinPushPreview({} as never).renderList('recommend', url)

    expect(result).toEqual({ ok: true, image: 'image' })
    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(url, false)
    expect(douyinDataMock).toHaveBeenCalledExactlyOnceWith('fetchUserProfile', { sec_uid: 'sec-1' })
    expect(guardedDouyinDataMock).toHaveBeenCalledExactlyOnceWith('fetchUserRecommendList', {
      sec_uid: 'sec-1',
      number: 1
    })
    expect(renderMock).toHaveBeenCalledExactlyOnceWith('douyin/dynamic', expect.objectContaining({ desc: 'work' }))
  })

  it('列表条目缺 aweme_id 时不签短链，二维码回退 share_url', async () => {
    const url = 'https://douyin.test/user'
    getDouyinIdMock.mockResolvedValue(parseSucceeded({ type: 'user_dynamic', sec_uid: 'sec-1' }))
    douyinDataMock.mockResolvedValue({ data: { user: { nickname: 'author' } } })
    guardedDouyinDataMock.mockResolvedValue({ data: { aweme_list: [{ desc: 'work', share_url: 'https://www.iesdouyin.com/share/video/x/' }] } })
    renderMock.mockResolvedValue('image')

    await new DouyinPushPreview({} as never).renderList('recommend', url)

    expect(fetchShortUrlMock).not.toHaveBeenCalled()
    expect(renderMock).toHaveBeenCalledExactlyOnceWith('douyin/dynamic', expect.objectContaining({ share_url: 'https://www.iesdouyin.com/share/video/x/' }))
  })

  it('previews live details through the guarded API wrapper', async () => {
    const url = 'https://douyin.test/user'
    getDouyinIdMock.mockResolvedValue(parseSucceeded({ type: 'user_dynamic', sec_uid: 'sec-1' }))
    douyinDataMock.mockResolvedValue({
      data: {
        user: {
          nickname: 'author',
          live_status: 1,
          room_id_str: 'room-1',
          room_data: JSON.stringify({ owner: { web_rid: 'web-1' } })
        }
      }
    })
    const liveData = { data: { data: [{ title: 'Live', cover: { url_list: ['cover'] } }] } }
    guardedDouyinDataMock.mockResolvedValue(liveData)
    renderMock.mockResolvedValue('image')

    const result = await new DouyinPushPreview({} as never).renderLive(url)

    expect(result).toEqual({ ok: true, image: 'image' })
    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(url, false)
    expect(douyinDataMock).toHaveBeenCalledExactlyOnceWith('fetchUserProfile', { sec_uid: 'sec-1' })
    expect(guardedDouyinDataMock).toHaveBeenCalledExactlyOnceWith('fetchLiveRoomInfo', {
      room_id: 'room-1',
      web_rid: 'web-1'
    })
    expect(renderMock).toHaveBeenCalledExactlyOnceWith('douyin/live', expect.objectContaining({ room_id: 'web-1' }))
  })

  it.each([
    { webRid: 'web-1', idRoom: 'id-room', expectedRoom: 'web-1' },
    { webRid: '', idRoom: 'id-room', expectedRoom: 'id-room' },
    { webRid: undefined, idRoom: undefined, expectedRoom: '' }
  ])('直播预览分享房间号按 web_rid → ID → 空串回退：$expectedRoom', async ({ webRid, idRoom, expectedRoom }) => {
    const url = 'https://douyin.test/live'
    getDouyinIdMock.mockResolvedValue(parseSucceeded({ type: 'live_room_detail', sec_uid: 'sec-1', room_id: idRoom }))
    douyinDataMock.mockResolvedValue({
      data: {
        user: {
          nickname: 'author',
          live_status: 1,
          room_id_str: 'room-1',
          room_data: JSON.stringify({ owner: { web_rid: webRid } })
        }
      }
    })
    guardedDouyinDataMock.mockResolvedValue({ data: { data: [{ title: 'Live' }] } })
    renderMock.mockResolvedValue('image')

    expect(await new DouyinPushPreview({} as never).renderLive(url)).toEqual({ ok: true, image: 'image' })

    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(url, false)
    expect(douyinDataMock).toHaveBeenCalledExactlyOnceWith('fetchUserProfile', { sec_uid: 'sec-1' })
    expect(guardedDouyinDataMock).toHaveBeenCalledExactlyOnceWith('fetchLiveRoomInfo', {
      room_id: 'room-1',
      web_rid: webRid ?? ''
    })
    expect(renderMock).toHaveBeenCalledExactlyOnceWith('douyin/live', expect.objectContaining({ room_id: expectedRoom }))
  })

  it.each([
    { user: { nickname: 'author', live_status: 0, room_data: '{}' }, message: 'author 当前未在直播' },
    { user: { nickname: 'author', live_status: 1 }, message: '未获取到直播间信息' }
  ])('直播预览保留取用户后的失败分支：$message', async ({ user, message }) => {
    const url = 'https://douyin.test/user'
    getDouyinIdMock.mockResolvedValue(parseSucceeded({ type: 'user_dynamic', sec_uid: 'sec-1' }))
    douyinDataMock.mockResolvedValue({ data: { user } })

    expect(await new DouyinPushPreview({} as never).renderLive(url)).toEqual({ ok: false, message })

    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(url, false)
    expect(douyinDataMock).toHaveBeenCalledExactlyOnceWith('fetchUserProfile', { sec_uid: 'sec-1' })
    expect(guardedDouyinDataMock).not.toHaveBeenCalled()
    expect(renderMock).not.toHaveBeenCalled()
  })

  it('does not cache a work when rendering returns false', async () => {
    renderMock.mockResolvedValue(false)
    getDouyinIdMock.mockImplementation(async () => parseSucceeded({ type: 'one_work', is_mp4: true }))

    const pushItem = {
      create_time: 0,
      avatar_img: '',
      living: false,
      remark: 'author',
      sec_uid: 'sec-1',
      targets: [{ groupId: 'group-1', botId: 'bot-1' }],
      Detail_Data: {
        aweme_id: 'work-1',
        share_url: 'https://douyin.test/work-1',
        desc: 'work',
        create_time: 1,
        author: { nickname: 'author' },
        video: { play_addr: { uri: 'video-1' } },
        statistics: { digg_count: 1, comment_count: 2, collect_count: 3 },
        user_info: {
          data: {
            user: {
              avatar_larger: { uri: 'avatar' },
              nickname: 'author',
              unique_id: 'author',
              short_id: 'author',
              follower_count: 10,
              total_favorited: 11,
              following_count: 12
            }
          }
        }
      }
    }

    globalThis.Bot = {
      'bot-1': {
        pickGroup: vi.fn(() => ({ sendMsg: vi.fn() }))
      }
    } as unknown as typeof Bot

    const result = await new DouYinpush({ group_id: 'group-1' }).getdata({ 'work-1': pushItem })

    expect(result).toBe(true)
    expect(addAwemeCacheMock).not.toHaveBeenCalled()
  })
})

// url_list[2] 是 aweme/v1/play 包装地址，302 可能落到返回非 MP4 字节的坏 CDN，所以优先 [0] 的签名直链
describe('pickDouyinPlayUrl 绕开 aweme/v1/play 包装地址', () => {
  const wrapped = 'https://www.douyin.com/aweme/v1/play/?video_id=v1&ratio=1080p'

  it('优先取 url_list[0] 的签名直链，而不是包装地址', () => {
    expect(pickDouyinPlayUrl({
      url_list: ['https://v3-web.douyinvod.com/signed.mp4', 'https://v26-web.douyinvod.com/backup.mp4', wrapped]
    })).toBe('https://v3-web.douyinvod.com/signed.mp4')
  })

  it('[0] 缺失时退到 [1]，仍然不碰包装地址', () => {
    expect(pickDouyinPlayUrl({
      url_list: ['', 'https://v26-web.douyinvod.com/backup.mp4', wrapped]
    })).toBe('https://v26-web.douyinvod.com/backup.mp4')
  })

  it('只有包装地址时才退回它，保证不比修复前更差', () => {
    expect(pickDouyinPlayUrl({ url_list: ['', '', wrapped] })).toBe(wrapped)
  })

  it('play_addr 缺失或没有候选时返回空串而不是抛错', () => {
    // 关掉 autoResolution 时读的是 play_addr_h264，部分作品没有这个变体
    expect(pickDouyinPlayUrl(undefined)).toBe('')
    expect(pickDouyinPlayUrl({ url_list: [] })).toBe('')
  })
})

// 注销账号的主页接口仍有响应但列表恒空，不拦就每轮白打一遍作品列表、白吃风控额度
describe('抖音推送跳过已注销账号', () => {
  const deletedProfile = {
    data: {
      user: {
        nickname: '已注销用户',
        avatar_larger: { uri: 'avatar' },
        special_state_info: { special_state: 1, title: '该账号已注销' },
        user_deleted: true
      }
    }
  }

  const liveProfile = {
    data: {
      user: {
        nickname: '正常用户',
        avatar_larger: { uri: 'avatar' }
      }
    }
  }

  const userList = [{
    sec_uid: 'sec-deleted',
    remark: 'gone',
    group_id: ['group-1:bot-1'],
    pushTypes: ['post'],
    switch: true
  }] as never

  it('账号已注销时不再去拉作品列表', async () => {
    douyinDataMock.mockResolvedValue(deletedProfile)

    const result = await new DouYinpush({ group_id: 'group-1' }).getDynamicList(userList)

    expect(result).toEqual({})
    // 只应该有那一次 fetchUserProfile，不该再有作品列表请求
    expect(douyinDataMock).toHaveBeenCalledTimes(1)
    expect(douyinDataMock).not.toHaveBeenCalledWith('fetchUserVideoList', expect.anything())
  })

  it('special_state 为 1 但账号未删除时照常推送', async () => {
    // 两个条件是「与」关系：只有 special_state 不足以判定注销（私密账号等也会带状态）
    douyinDataMock.mockImplementation(async (method: string) =>
      method === 'fetchUserVideoList'
        ? { data: { aweme_list: [] } }
        : {
            data: {
              user: {
                ...liveProfile.data.user,
                special_state_info: { special_state: 1, title: '私密账号' },
                user_deleted: false
              }
            }
          })

    await new DouYinpush({ group_id: 'group-1' }).getDynamicList(userList)

    expect(douyinDataMock).toHaveBeenCalledWith('fetchUserVideoList', expect.objectContaining({
      sec_uid: 'sec-deleted'
    }))
  })

  it('正常账号不受影响', async () => {
    douyinDataMock.mockImplementation(async (method: string) =>
      method === 'fetchUserVideoList' ? { data: { aweme_list: [] } } : liveProfile)

    await new DouYinpush({ group_id: 'group-1' }).getDynamicList(userList)

    expect(douyinDataMock).toHaveBeenCalledWith('fetchUserVideoList', expect.objectContaining({
      sec_uid: 'sec-deleted'
    }))
  })
})

// wrapAmagiClient 只拦非成功信封，`{ data: {} }` 这种成功但缺 user 的主页照样会到推送拉取这一层
describe('抖音推送拉取读不到主页 user', () => {
  const subscriberProfile = {
    data: { user: { nickname: '订阅者', avatar_larger: { uri: 'subscriber-avatar' } } }
  }
  const favoriteList = { data: { aweme_list: [{ aweme_id: 'fav-1', create_time: 1, author: { sec_uid: 'sec-author', nickname: '作者' } }] } }
  const userList = [{
    sec_uid: 'sec-subscriber',
    remark: '订阅者',
    group_id: ['group-1:bot-1'],
    pushTypes: ['favorite'],
    switch: true
  }] as never

  beforeEach(() => {
    vi.mocked(logger.warn).mockClear()
    guardedDouyinDataMock.mockResolvedValue(favoriteList)
  })

  it('作者主页缺 user 时退回订阅者主页，这条作品照常列入推送', async () => {
    douyinDataMock.mockImplementation(async (_method: string, options: { sec_uid: string }) => {
      return options.sec_uid === 'sec-author' ? { data: {} } : subscriberProfile
    })

    const result = await new DouYinpush({ group_id: 'group-1' }).getDynamicList(userList)

    expect(douyinDataMock).toHaveBeenCalledWith('fetchUserProfile', { sec_uid: 'sec-author' })
    expect(Object.keys(result)).toEqual(['favorite_fav-1'])
    expect(result['favorite_fav-1']?.Detail_Data.user_info).toBe(subscriberProfile)
    expect(result['favorite_fav-1']?.avatar_img.endsWith('/subscriber-avatar')).toBe(true)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('获取作品作者用户信息失败'))
  })

  it('订阅者主页缺 user 时整条订阅本轮跳过，原因写明取不到用户信息', async () => {
    douyinDataMock.mockResolvedValue({ data: {} })

    const result = await new DouYinpush({ group_id: 'group-1' }).getDynamicList(userList)

    expect(result).toEqual({})
    expect(guardedDouyinDataMock).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('本轮跳过：获取用户信息失败'))
  })
})

// 推送列表图一张卡对应一个订阅，读不到 user 的那条只跳过它自己
describe('抖音推送列表读不到主页 user', () => {
  const profile = (nickname: string) => ({
    data: {
      user: {
        nickname,
        unique_id: `${nickname}-id`,
        avatar_larger: { url_list: [`https://douyin.test/${nickname}.jpg`] },
        follower_count: 1,
        total_favorited: 2,
        following_count: 3
      }
    }
  })
  const subscriptions = [{ sec_uid: 'sec-a' }, { sec_uid: 'sec-b' }, { sec_uid: 'sec-c' }]
  const reply = vi.fn()
  const pusher = () => new DouYinpush({ group_id: 'group-1', group_name: '测试群', reply })

  beforeEach(() => {
    vi.mocked(logger.warn).mockClear()
    reply.mockReset()
    getGroupSubscriptionsMock.mockReset()
    getGroupSubscriptionsMock.mockResolvedValue(subscriptions)
    renderMock.mockResolvedValue(['userlist'])
  })

  it('三个订阅里第二个缺 user：只跳过它，其余两张卡照出', async () => {
    douyinDataMock.mockImplementation(async (_method: string, options: { sec_uid: string }) => {
      if (options.sec_uid === 'sec-a') return profile('甲')
      if (options.sec_uid === 'sec-b') return { data: {} }
      return profile('丙')
    })

    await pusher().renderPushList()

    expect(renderMock).toHaveBeenCalledTimes(1)
    expect(renderMock).toHaveBeenCalledWith('douyin/userlist', expect.objectContaining({
      renderOpt: [
        expect.objectContaining({ username: '甲' }),
        expect.objectContaining({ username: '丙' })
      ]
    }))
    expect(reply).toHaveBeenCalledWith(['userlist'])
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/获取用户信息失败.*sec-b/))
  })

  it('全部缺 user：整体失败，不出空列表图', async () => {
    douyinDataMock.mockResolvedValue({ data: {} })

    await expect(pusher().renderPushList()).rejects.toThrow(/^获取用户信息失败$/)
    expect(renderMock).not.toHaveBeenCalled()
  })

  it('取数本身抛错（网络、风控）不算读不到 user，仍整体失败', async () => {
    douyinDataMock.mockImplementation(async (_method: string, options: { sec_uid: string }) => {
      if (options.sec_uid === 'sec-b') throw new Error('网络超时')
      return profile(options.sec_uid)
    })

    await expect(pusher().renderPushList()).rejects.toThrow('网络超时')
    expect(renderMock).not.toHaveBeenCalled()
  })
})
