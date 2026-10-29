/**
 * 抖音推送的去重与冷启动语义。
 *
 * 两块内容：
 * 1. 新订阅的冷启动 —— 喜欢/推荐列表没有时间窗，只靠 AwemeCaches 去重。判定「是不是新订阅」
 *    的 hasHistory 读的正是这张表，而「跳过旧作品」的标记也写这张表，所以快照必须在遍历
 *    作品之前一次取好，否则第一条跳过的标记会把后面的作品全变成「老订阅」而被推出去。
 * 2. 已推标记的时机 —— 发送失败时不能记成已推，否则这条作品永久丢失。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { getDouyinID } from '../../src/module/platform/douyin/getid'
import { parseSucceeded } from '../../src/module/utils/parse/parse-outcome'

const douyinDataMock = vi.hoisted(() => vi.fn())
const guardedDouyinDataMock = vi.hoisted(() => vi.fn())
/**
 * 裸 fetcher 是「一个对象、每个方法一个键」，方法名当第一个实参汇进同一个 spy，
 * 旧的 `getDouyinData(method, options)` 形态原样保留。
 *
 * 作品列表那三个方法分到 guardedDouyinDataMock，其余（主页、搜索）分到 douyinDataMock ——
 * 这就是原来「Base 代理」与「api.ts wrapper」两个替身的分工，只是判据从模块换成了方法名。
 */
const LIST_METHODS = vi.hoisted(() => new Set([
  'fetchUserVideoList', 'fetchUserFavoriteList', 'fetchUserRecommendList'
]))
const douyinFetcherStub = vi.hoisted(() => new Proxy({}, {
  get: (_target, method: string) => async (options: unknown) =>
    LIST_METHODS.has(method)
      ? await guardedDouyinDataMock(method, options)
      : await douyinDataMock(method, options)
}))
const renderMock = vi.hoisted(() => vi.fn())
const getDouyinIdMock = vi.hoisted(() => vi.fn<typeof getDouyinID>())
const shouldFilterMock = vi.hoisted(() => vi.fn())
/** 二维码分享链接不该再打网络请求，这个替身只用来证明那次 302 跟随已经没了 */
const getLocationMock = vi.hoisted(() => vi.fn())
const isDouyinArticleMock = vi.hoisted(() => vi.fn())
const isDouyinImageMock = vi.hoisted(() => vi.fn())
const isDouyinVideoMock = vi.hoisted(() => vi.fn())
const configMock = vi.hoisted(() => ({
  app: {},
  cookies: { douyin: '' },
  douyin: { push: { shareType: 'download', parsedynamic: false } },
  pushlist: { douyin: [] },
  upload: { filelimit: 100 }
}))

/**
 * 一个有状态的 AwemeCaches 假实现。
 *
 * 真库里 hasHistory / isAwemePushed / addAwemeCache 操作的是同一张表，这个共享状态是
 * 冷启动那组用例能成立的前提 —— 换成三个互不相干的 vi.fn() 就永远测不出自污染。
 */
const cacheStore = vi.hoisted(() => new Set<string>())
const addAwemeCacheMock = vi.hoisted(() => vi.fn())
const hasHistoryMock = vi.hoisted(() => vi.fn())
const isAwemePushedMock = vi.hoisted(() => vi.fn())

vi.mock('../../src/module/utils/index', () => ({
  Base: class {
    e: unknown
    headers: Record<string, string> = {}
    amagi = { douyin: douyinFetcherStub }

    constructor (event: unknown) {
      this.e = event
    }
  },
  baseHeaders: {},
  Networks: class { getLocation = getLocationMock },
  Render: renderMock,
  Config: configMock,
  Common: {
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: () => 'now',
    tempDri: { images: '', video: '' },
    removeFile: vi.fn()
  },
  downloadFile: vi.fn(),
  downloadVideo: vi.fn(),
  processImageUrl: vi.fn(),
  Version: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
}))

vi.mock('../../src/module/db/index', () => ({
  cleanOldDynamicCache: vi.fn(),
  getDouyinDB: async () => ({
    shouldFilter: shouldFilterMock,
    addAwemeCache: addAwemeCacheMock,
    hasHistory: hasHistoryMock,
    isAwemePushed: isAwemePushedMock,
    getLiveStatus: vi.fn(),
    updateLiveStatus: vi.fn(),
    syncConfigSubscriptions: vi.fn()
  })
}))

vi.mock('../../src/module/platform/douyin/getid', () => ({
  getDouyinID: getDouyinIdMock
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: douyinFetcherStub,
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/module/platform/douyin/work-type', () => ({
  getDouyinWorkCoverUrl: vi.fn(() => ''),
  isDouyinArticle: isDouyinArticleMock,
  isDouyinImage: isDouyinImageMock,
  isDouyinVideo: isDouyinVideoMock,
  normalizeArticleImages: vi.fn(() => []),
  parseJsonSafely: vi.fn(() => ({}))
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

const { DouYinpush } = await import('../../src/module/platform/douyin/push/push')

/** 缓存键与真库的唯一索引对齐 */
const cacheKey = (awemeId: string, secUid: string, groupId: string, pushType: string): string =>
  `${awemeId}|${secUid}|${groupId}|${pushType}`

const userProfile = {
  data: {
    user: {
      sec_uid: 'sec-1',
      nickname: '博主',
      unique_id: 'douyin-id',
      short_id: '123',
      avatar_larger: { uri: 'avatar', url_list: ['https://example.com/a.jpg'] },
      follower_count: 1,
      total_favorited: 2,
      following_count: 3,
      live_status: 0
    }
  }
}

/** 造一条作品，create_time 单位为秒 */
const aweme = (awemeId: string, createTime = Math.floor(Date.now() / 1000)) => ({
  aweme_id: awemeId,
  create_time: createTime,
  author: { sec_uid: 'sec-1', nickname: '博主' },
  share_url: `https://www.douyin.com/video/${awemeId}`,
  desc: '作品',
  statistics: { digg_count: 1, comment_count: 2, share_count: 3, collect_count: 4 },
  video: { play_addr: { uri: 'v' }, play_addr_h264: { url_list: ['u'] }, bit_rate: [] }
})

const subscription = (pushTypes: string[]) => ({
  switch: true,
  sec_uid: 'sec-1',
  short_id: '123',
  remark: '博主',
  group_id: ['999:bot-1'],
  pushTypes
})

beforeEach(() => {
  // 顶层只重置 config 的话，「有没有调过某个 mock」的断言会读到上一个用例的调用记录
  vi.clearAllMocks()
  cacheStore.clear()
  configMock.douyin.push.parsedynamic = false
  configMock.douyin.push.shareType = 'download'

  isDouyinArticleMock.mockReturnValue(false)
  isDouyinImageMock.mockReturnValue(false)
  isDouyinVideoMock.mockReturnValue(true)

  // 三个 mock 共享 cacheStore，模拟真库的同一张表
  addAwemeCacheMock.mockImplementation(async (awemeId: string, secUid: string, groupId: string, pushType = 'post') => {
    cacheStore.add(cacheKey(awemeId, secUid, groupId, pushType))
  })
  isAwemePushedMock.mockImplementation(async (awemeId: string, secUid: string, groupId: string, pushType = 'post') =>
    cacheStore.has(cacheKey(awemeId, secUid, groupId, pushType))
  )
  hasHistoryMock.mockImplementation(async (secUid: string, groupId: string, pushType = 'post') =>
    [...cacheStore].some(key => {
      const [, keySecUid, keyGroupId, keyPushType] = key.split('|')
      return keySecUid === secUid && keyGroupId === groupId && keyPushType === pushType
    })
  )

  shouldFilterMock.mockResolvedValue(false)
  renderMock.mockResolvedValue([{ type: 'image' }])
  getDouyinIdMock.mockImplementation(async () => parseSucceeded({ type: 'one_work', is_mp4: true }))
  // fetchShortUrl 也落到这个 spy：默认让它抛，等价「签发失败回退原链接」，二维码断言照旧看原链接
  douyinDataMock.mockImplementation(async (method: string) => {
    if (method === 'fetchShortUrl') throw new Error('短链签发失败')
    return userProfile
  })
  guardedDouyinDataMock.mockResolvedValue({ data: { aweme_list: [] } })
})

describe('抖音喜欢/推荐列表的新订阅冷启动', () => {
  /** 15 条历史作品，模拟刚订阅时接口给的一整页 */
  const historyList = Array.from({ length: 15 }, (_, index) => aweme(`old-${index}`))

  for (const pushType of ['favorite', 'recommend'] as const) {
    it(`${pushType}：新订阅只推最新一条，其余历史作品全部标记为已读`, async () => {
      guardedDouyinDataMock.mockResolvedValue({ data: { aweme_list: historyList } })

      const result = await new DouYinpush().getDynamicList([subscription([pushType])] as never)

      // 只有 index 0 被列入推送
      expect(Object.keys(result)).toEqual([`${pushType}_old-0`])
      // 其余 14 条在库里被标记为已读，不会在后续轮次再冒出来
      for (let index = 1; index < historyList.length; index++) {
        expect(cacheStore.has(cacheKey(`old-${index}`, 'sec-1', '999', pushType))).toBe(true)
      }
      expect(cacheStore.has(cacheKey('old-0', 'sec-1', '999', pushType))).toBe(false)
    })
  }

  it('老订阅（库里已有历史）时列表里未推过的作品都要推', async () => {
    // 预置一条历史，代表这个群早就订阅过
    cacheStore.add(cacheKey('already-pushed', 'sec-1', '999', 'favorite'))
    guardedDouyinDataMock.mockResolvedValue({
      data: { aweme_list: [aweme('new-a'), aweme('new-b'), aweme('new-c')] }
    })

    const result = await new DouYinpush().getDynamicList([subscription(['favorite'])] as never)

    expect(Object.keys(result).sort()).toEqual(['favorite_new-a', 'favorite_new-b', 'favorite_new-c'])
  })

  it('已推过的作品不会再次列入推送', async () => {
    cacheStore.add(cacheKey('seen', 'sec-1', '999', 'favorite'))
    guardedDouyinDataMock.mockResolvedValue({ data: { aweme_list: [aweme('seen')] } })

    const result = await new DouYinpush().getDynamicList([subscription(['favorite'])] as never)

    expect(result).toEqual({})
  })

  it('作品列表（post）走 24 小时时间窗，不受冷启动快照影响', async () => {
    const stale = aweme('stale', Math.floor(Date.now() / 1000) - 90000)
    guardedDouyinDataMock.mockResolvedValue({ data: { aweme_list: [aweme('fresh'), stale] } })

    const result = await new DouYinpush().getDynamicList([subscription(['post'])] as never)

    expect(Object.keys(result)).toEqual(['post_fresh'])
  })
})

describe('抖音推送的已推标记时机', () => {
  /** 一条已经过完 getDynamicList、可以直接交给 getdata 的推送项 */
  const workPushItem = () => ({
    remark: '博主',
    sec_uid: 'sec-1',
    create_time: Date.now(),
    targets: [{ groupId: '999', botId: 'bot-1' }],
    pushType: 'post' as const,
    avatar_img: 'avatar',
    living: false,
    Detail_Data: {
      aweme_id: 'work-1',
      share_url: 'https://www.douyin.com/video/work-1',
      desc: '作品',
      author: { nickname: '博主' },
      statistics: { digg_count: 1, comment_count: 2, share_count: 3, collect_count: 4 },
      video: { play_addr: { uri: 'v' }, play_addr_h264: { url_list: ['u'] }, bit_rate: [] },
      user_info: userProfile
    }
  })

  let sendMsgMock: ReturnType<typeof vi.fn>

  const installBot = (): void => {
    globalThis.Bot = {
      'bot-1': { pickGroup: vi.fn(() => ({ sendMsg: sendMsgMock })) }
    } as unknown as typeof Bot
  }

  beforeEach(() => {
    sendMsgMock = vi.fn().mockResolvedValue({ message_id: 'msg-1' })
  })

  it('卡片发送成功后才写入已推标记', async () => {
    installBot()

    expect(await new DouYinpush().getdata({ 'post_work-1': workPushItem() } as never)).toBe(true)

    expect(sendMsgMock).toHaveBeenCalledTimes(1)
    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith('https://www.douyin.com/video/work-1', false)
    expect(addAwemeCacheMock).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', '999', 'post')
  })

  it('发送抛错时不写已推标记，留给下一轮重试', async () => {
    sendMsgMock = vi.fn().mockRejectedValue(new Error('风控：消息发送失败'))
    installBot()

    expect(await new DouYinpush().getdata({ 'post_work-1': workPushItem() } as never)).toBe(true)

    expect(sendMsgMock).toHaveBeenCalledTimes(1)
    expect(addAwemeCacheMock).not.toHaveBeenCalled()
  })

  it('bot 或群不存在时照旧写已推标记，避免 bot 上线后补推一堆历史作品', async () => {
    globalThis.Bot = {} as unknown as typeof Bot

    expect(await new DouYinpush().getdata({ 'post_work-1': workPushItem() } as never)).toBe(true)

    expect(addAwemeCacheMock).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', '999', 'post')
  })

  it('被过滤规则跳过的作品直接记成已推，不再反复评估', async () => {
    shouldFilterMock.mockResolvedValue(true)
    installBot()

    expect(await new DouYinpush().getdata({ 'post_work-1': workPushItem() } as never)).toBe(true)

    expect(sendMsgMock).not.toHaveBeenCalled()
    expect(getDouyinIdMock).not.toHaveBeenCalled()
    expect(renderMock).not.toHaveBeenCalled()
    expect(addAwemeCacheMock).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', '999', 'post')
  })
})

/**
 * 推送卡片二维码里的那条链接。
 *
 * 四个分支各有各的地址来源，且都不许再打网络请求：跟完 `share_url` 的 302 只是多出一串
 * 追踪参数，二维码密度更高更难扫。其中「图文 + download」原先直读 `video.play_addr.uri`，
 * 而图文作品根本没有 `video`，整条推送会以 TypeError 收场。
 */
describe('抖音推送卡片的分享链接', () => {
  /** `url_list[2]` 那条包装地址带 file_id，`buildDouyinPlayUrl` 会把它带进播放地址 */
  const videoDetail = () => ({
    play_addr: {
      uri: 'video-uri',
      url_list: [
        'https://v3-web.douyinvod.com/signed.mp4',
        'https://v26-web.douyinvod.com/backup.mp4',
        'https://www.douyin.com/aweme/v1/play/?video_id=video-uri&file_id=FID-1'
      ]
    },
    play_addr_h264: { url_list: ['https://v3-web.douyinvod.com/h264.mp4'] },
    bit_rate: []
  })

  /**
   * `share_url` 故意与规范短链不同：两者相等的话，「用了接口给的 share_url」和
   * 「自己拼了规范短链」这两种结果在断言上分不开。
   * @param video 作品的 video 字段，图文作品传 undefined
   */
  const sharePushItem = (video?: Record<string, unknown>) => ({
    remark: '博主',
    sec_uid: 'sec-1',
    create_time: Date.now(),
    targets: [{ groupId: '999', botId: 'bot-1' }],
    pushType: 'post' as const,
    avatar_img: 'avatar',
    living: false,
    Detail_Data: {
      aweme_id: 'work-1',
      share_url: 'https://v.douyin.com/short-link/',
      desc: '作品',
      author: { nickname: '博主' },
      statistics: { digg_count: 1, comment_count: 2, share_count: 3, collect_count: 4 },
      video,
      user_info: userProfile
    }
  })

  /** 卡片 payload 的 share_url 就是模板塞进二维码的值（`value={props.share_url}`） */
  const renderedShareUrl = (): unknown => renderMock.mock.calls[0]?.[1]?.share_url

  let sendMsgMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sendMsgMock = vi.fn().mockResolvedValue({ message_id: 'msg-1' })
    globalThis.Bot = {
      'bot-1': { pickGroup: vi.fn(() => ({ sendMsg: sendMsgMock })) }
    } as unknown as typeof Bot
  })

  it('web 模式的视频作品用规范作品页短链，不再跟 share_url 的 302', async () => {
    configMock.douyin.push.shareType = 'web'

    expect(await new DouYinpush().getdata({ 'post_work-1': sharePushItem(videoDetail()) } as never)).toBe(true)

    expect(renderedShareUrl()).toBe('https://www.douyin.com/video/work-1')
    expect(getLocationMock).not.toHaveBeenCalled()
  })

  it('download 模式的视频作品用播放地址，扫码直接拿到视频流', async () => {
    configMock.douyin.push.shareType = 'download'

    expect(await new DouYinpush().getdata({ 'post_work-1': sharePushItem(videoDetail()) } as never)).toBe(true)

    expect(renderedShareUrl()).toBe('https://aweme.snssdk.com/aweme/v1/play/?video_id=video-uri&file_id=FID-1')
    expect(getLocationMock).not.toHaveBeenCalled()
  })

  it('download 模式下 play_addr 缺 uri 时退回作品页，而不是接口给的 share_url', async () => {
    configMock.douyin.push.shareType = 'download'
    const video = { ...videoDetail(), play_addr: { url_list: [] } }

    expect(await new DouYinpush().getdata({ 'post_work-1': sharePushItem(video) } as never)).toBe(true)

    expect(renderedShareUrl()).toBe('https://www.douyin.com/video/work-1')
  })

  for (const shareType of ['web', 'download'] as const) {
    it(`${shareType} 模式的图文作品用 /note/ 短链，没有 video 字段也不抛`, async () => {
      configMock.douyin.push.shareType = shareType
      isDouyinVideoMock.mockReturnValue(false)
      isDouyinImageMock.mockReturnValue(true)

      expect(await new DouYinpush().getdata({ 'post_work-1': sharePushItem() } as never)).toBe(true)

      expect(renderedShareUrl()).toBe('https://www.douyin.com/note/work-1')
      // 抛在渲染阶段的话卡片根本发不出去，也就不会写已推标记
      expect(sendMsgMock).toHaveBeenCalledTimes(1)
      expect(addAwemeCacheMock).toHaveBeenCalledExactlyOnceWith('work-1', 'sec-1', '999', 'post')
      expect(getLocationMock).not.toHaveBeenCalled()
    })

    it(`${shareType} 模式的专栏作品用 /article/ 短链`, async () => {
      configMock.douyin.push.shareType = shareType
      isDouyinVideoMock.mockReturnValue(false)
      isDouyinArticleMock.mockReturnValue(true)

      expect(await new DouYinpush().getdata({ 'post_work-1': sharePushItem() } as never)).toBe(true)

      expect(renderedShareUrl()).toBe('https://www.douyin.com/article/work-1')
      expect(getLocationMock).not.toHaveBeenCalled()
    })
  }

  it('短链签发成功时二维码用 v.douyin.com 短链，签发目标是原先的规范链接', async () => {
    configMock.douyin.push.shareType = 'web'
    douyinDataMock.mockImplementation(async (method: string) =>
      method === 'fetchShortUrl' ? { data: { data: 'https://v.douyin.com/signed/' } } : userProfile
    )

    expect(await new DouYinpush().getdata({ 'post_work-1': sharePushItem(videoDetail()) } as never)).toBe(true)

    expect(renderedShareUrl()).toBe('https://v.douyin.com/signed/')
    expect(douyinDataMock).toHaveBeenCalledWith('fetchShortUrl', { target: 'https://www.douyin.com/video/work-1' })
    expect(getLocationMock).not.toHaveBeenCalled()
  })

  // 预览卡与正式推送原先各有一套判据（预览只看 play_addr.uri 拼 snssdk），web 模式下两张卡的二维码会不一样
  for (const shareType of ['web', 'download'] as const) {
    it(`${shareType} 模式下 #测试抖音推送 预览卡与正式推送的二维码同值`, async () => {
      configMock.douyin.push.shareType = shareType
      const detail = sharePushItem(videoDetail()).Detail_Data
      getDouyinIdMock.mockImplementation(async () => parseSucceeded({ type: 'one_work', aweme_id: 'work-1', is_mp4: true }))
      douyinDataMock.mockImplementation(async (method: string) => {
        if (method === 'fetchShortUrl') throw new Error('短链签发失败')
        return method === 'parseWork' ? { data: { aweme_detail: detail } } : userProfile
      })
      const { DouyinPushPreview } = await import('../../src/module/platform/douyin/push/push-preview')

      expect(await new DouYinpush().getdata({ 'post_work-1': sharePushItem(videoDetail()) } as never)).toBe(true)
      expect(await new DouyinPushPreview({} as never).renderWork('https://v.douyin.com/short-link/')).toMatchObject({ ok: true })

      const [pushCall, previewCall] = renderMock.mock.calls
      expect(previewCall?.[1]?.share_url).toBe(pushCall?.[1]?.share_url)
      expect(pushCall?.[1]?.share_url).toBe(shareType === 'web'
        ? 'https://www.douyin.com/video/work-1'
        : 'https://aweme.snssdk.com/aweme/v1/play/?video_id=video-uri&file_id=FID-1')
    })
  }
})
