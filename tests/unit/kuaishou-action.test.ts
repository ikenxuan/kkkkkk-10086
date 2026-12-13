import { beforeEach, describe, expect, it, vi } from 'vitest'

import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'

import type { KuaishouActionPayload } from '../../src/module/platform/kuaishou/parse/kuaishou'

const renderMock = vi.hoisted(() => vi.fn())
const downloadVideoMock = vi.hoisted(() => vi.fn())
const commentsMock = vi.hoisted(() => vi.fn())
const getHeadersMock = vi.hoisted(() => vi.fn())
const fetchCommentsMock = vi.hoisted(() => vi.fn())
const fetchEmojiMock = vi.hoisted(() => vi.fn())

const configMock = vi.hoisted(() => ({
  app: {} as Record<string, unknown>,
  kuaishou: {} as Record<string, unknown>,
  cookies: {} as Record<string, unknown>,
  request: {} as Record<string, unknown>
}))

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

vi.mock('../../src/module/utils/host/Base', () => ({
  Base: class {
    e: unknown
    headers: Record<string, string> = {}
  }
}))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: renderMock }))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {
    getHeaders = getHeadersMock
  }
}))
vi.mock('../../src/module/utils/host/upload', () => ({ downloadVideo: downloadVideoMock }))
vi.mock('../../src/module/utils/primitives/send-result', () => ({ wasMessageSent: wasMessageSentStub }))

vi.mock('../../src/module/platform/kuaishou/parse/comments', () => ({
  default: commentsMock
}))

// 评论与表情两跳现在由 parse 的评论支线自己发；换成替身，免得引真 getdata 把
// Config / amagiClient 一起拖进来
vi.mock('../../src/module/platform/kuaishou/parse/getdata', () => ({
  fetchKuaishouWorkComments: fetchCommentsMock,
  fetchKuaishouEmojiList: fetchEmojiMock
}))

globalThis.logger = {
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  mark: vi.fn()
} as unknown as typeof logger

const { default: KuaiShou } = await import('../../src/module/platform/kuaishou/parse/kuaishou')

/** 作品主体，`KuaishouPhoto` 没导出，从 payload 上反推 */
type KuaishouPhoto = NonNullable<KuaishouActionPayload['VideoData']>['photo']

/**
 * H5 `photo/info` 的响应：`result` 与 `photo` 都在顶层，没有 PC GraphQL 那两层
 * `data.visionVideoDetail`，视频直链也不再有现成的 `photo.photoUrl`。
 *
 * 默认 fixture 同时带 `manifest` 与 `mainMvUrls`，取到的是前者里标了 `defaultSelect`
 * 的那一档 —— 两处都给才钉得住优先级。选中那一档还带 `backupUrl`，主机名照抄实测样本：
 * 主地址落在 per-session 不透明主机上，备胎才是公网 `*.kwaicdn.com`。
 *
 * `photo.photoId` 是响应里的长数字 ID，payload 上那个 `photoId` 是链接里的短 ID，
 * 两者刻意给成不同的值 —— 资源键取的是前者。
 *
 * @param photo 覆盖作品主体里的键，不传则是一条普通视频作品
 * @returns `KuaishouData.GetData` 在 `one_work` 那支产出的 payload
 */
const buildVideoData = (photo: Partial<KuaishouPhoto> = {}) => ({
  VideoData: {
    result: 1,
    photo: {
      photoId: '5214451755465881234',
      photoType: 'VIDEO',
      caption: '测试作品',
      viewCount: 100,
      likeCount: 20,
      headUrl: 'https://example.com/avatar.png',
      manifest: {
        adaptationSet: [{
          representation: [
            { url: 'https://example.com/video-540.mp4' },
            {
              url: 'https://example.com/video.mp4',
              backupUrl: ['https://v1-vod.kwaicdn.com/video.mp4', 'https://v23-3.kwaicdn.com/video.mp4'],
              defaultSelect: true
            }
          ]
        }]
      },
      mainMvUrls: [{ url: 'https://example.com/single-stream.mp4' }],
      ...photo
    }
  },
  photoId: '3x1'
})

/** H5 `photo/comment/list` 的响应：条目就在顶层 */
const emptyComments = () => ({ result: 1, rootComments: [] })

const createEvent = () => ({ reply: vi.fn().mockResolvedValue({ message_id: 1 }) })

/** 宿主 loader 把发送异常吞成这个形状（TRSS-Yunzai fa0a404，lib/plugins/loader.js:492-496），不抛也没发出去 */
const failedSend = () => ({ message_id: [], data: [], error: [new Error('发送消息错误')] })

/** 适配器汇报发送成功的形状，见 tests/unit/upload-send-result.test.ts */
const sentOk = () => ({ message_id: ['msg-1'], data: [{ id: 'msg-1' }], error: [] })

/**
 * 两个数量键都没配时 `resolveCommentLimit` 落到的默认值，和
 * `config/default_config/kuaishou.yaml` 里写的 5 一致。
 */
const DEFAULT_LIMIT = 5

beforeEach(() => {
  configMock.app = {}
  configMock.kuaishou = {}
  configMock.cookies = {}
  renderMock.mockReset()
  renderMock.mockResolvedValue(['rendered-comment-image'])
  downloadVideoMock.mockReset()
  downloadVideoMock.mockResolvedValue(true)
  commentsMock.mockReset()
  commentsMock.mockReturnValue([])
  getHeadersMock.mockReset()
  getHeadersMock.mockResolvedValue({ 'content-length': '2097152' })
  fetchCommentsMock.mockReset()
  fetchCommentsMock.mockResolvedValue(emptyComments())
  fetchEmojiMock.mockReset()
  fetchEmojiMock.mockResolvedValue({ data: { visionBaseEmoticons: { iconUrls: {} } } })
})

describe('KuaiShou.parse', () => {
  it('renders the comment card through the Render function', async () => {
    const event = createEvent()
    const instance = new KuaiShou(event)

    expect(await instance.parse(buildVideoData())).toEqual(parseSucceeded())

    expect(renderMock).toHaveBeenCalledTimes(1)
    expect(renderMock).toHaveBeenCalledWith('kuaishou/comment', expect.objectContaining({
      Type: '视频',
      viewCount: 100,
      likeCount: 20,
      // `defaultSelect` 那一档，不是 manifest 里的第一档也不是 mainMvUrls
      share_url: 'https://example.com/video.mp4',
      VideoSize: '2.00',
      AuthorAvatar: 'https://example.com/avatar.png'
    }))
    expect(event.reply).toHaveBeenCalledWith(['rendered-comment-image'])
  })

  it('downloads the video with both title variants', async () => {
    const event = createEvent()

    await new KuaiShou(event).parse(buildVideoData())

    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    const [, options] = downloadVideoMock.mock.calls[0] as [unknown, { video_url: string, title: { originTitle: string } }]
    expect(options.video_url).toBe('https://example.com/video.mp4')
    expect(options.title.originTitle).toBe('测试作品.mp4')
  })

  it('returns unresolved for an unsupported video even after replying with the reason', async () => {
    const event = createEvent()
    const payload = buildVideoData()
    payload.VideoData.result = 0

    expect(await new KuaiShou(event).parse(payload)).toEqual(parseUnresolved('快手作品状态不支持解析: 0'))

    expect(event.reply).toHaveBeenCalledWith('不支持解析的视频')
    expect(renderMock).not.toHaveBeenCalled()
    expect(downloadVideoMock).not.toHaveBeenCalled()
    // 早退在 fan-out 之前：评论与表情两跳一个都不该发出去
    expect(fetchCommentsMock).not.toHaveBeenCalled()
    expect(fetchEmojiMock).not.toHaveBeenCalled()
  })

  /*
    图集 / 单图走的是 `ext_params.atlas` / `single` 那套图片字段，本插件还没解析它们。
    判据是 `photoType`：amagi 的 `KsPhoto` 注明 `photo.type` 五份样本恒为 1，拿它分类会全错。
  */
  it.each([
    ['VERTICAL_ATLAS', '快手图集作品暂不支持解析: VERTICAL_ATLAS'],
    ['HORIZONTAL_ATLAS', '快手图集作品暂不支持解析: HORIZONTAL_ATLAS'],
    ['SINGLE_PICTURE', '快手单图作品暂不支持解析: SINGLE_PICTURE']
  ])('photoType 为 %s 时早退，一条支线都不启动', async (photoType, reason) => {
    const event = createEvent()

    expect(await new KuaiShou(event).parse(buildVideoData({ photoType })))
      .toEqual(parseUnresolved(reason))

    expect(event.reply).toHaveBeenCalledWith('不支持解析的视频')
    expect(renderMock).not.toHaveBeenCalled()
    expect(downloadVideoMock).not.toHaveBeenCalled()
    expect(fetchCommentsMock).not.toHaveBeenCalled()
    expect(fetchEmojiMock).not.toHaveBeenCalled()
  })

  // 平台再加一种视频类型（SPHERICAL_VIDEO / PAY_COURSE_VIDEO）不该被误判成图片
  it('treats unknown photoType values as video instead of bailing out', async () => {
    expect(await new KuaiShou(createEvent()).parse(buildVideoData({ photoType: 'SPHERICAL_VIDEO' })))
      .toEqual(parseSucceeded())

    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to the first representation when no quality tier is flagged default', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData({
      manifest: { adaptationSet: [{ representation: [{ url: 'https://example.com/only-tier.mp4' }] }] }
    }))

    const [, options] = downloadVideoMock.mock.calls[0] as [unknown, { video_url: string }]
    expect(options.video_url).toBe('https://example.com/only-tier.mp4')
  })

  // 图集 / 单图没有 manifest，视频作品偶尔也只给单档，这时直链只剩 mainMvUrls
  it('falls back to mainMvUrls when the work carries no manifest', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData({ manifest: undefined }))

    const [, options] = downloadVideoMock.mock.calls[0] as [unknown, { video_url: string }]
    expect(options.video_url).toBe('https://example.com/single-stream.mp4')
  })

  /*
    `result === 1` 但两处直链都空：拿空串去发 HEAD 请求和下载只会在更深的地方炸，
    所以这道早退也要在 fan-out 之前。
  */
  it('returns unresolved when neither the manifest nor mainMvUrls yields a url', async () => {
    const event = createEvent()

    expect(await new KuaiShou(event).parse(buildVideoData({ manifest: undefined, mainMvUrls: [] })))
      .toEqual(parseUnresolved('快手作品取不到视频直链: VIDEO'))

    expect(event.reply).toHaveBeenCalledWith('不支持解析的视频')
    expect(getHeadersMock).not.toHaveBeenCalled()
    expect(downloadVideoMock).not.toHaveBeenCalled()
  })

  it('returns unresolved when enabled branches complete without replying or sending media', async () => {
    configMock.kuaishou.comment = false
    downloadVideoMock.mockResolvedValueOnce(undefined)
    const event = createEvent()

    expect(await new KuaiShou(event).parse(buildVideoData())).toEqual(parseUnresolved('快手作品没有产生可发送内容'))
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('returns succeeded only after the video is actually sent', async () => {
    configMock.kuaishou.comment = false
    const event = createEvent()

    expect(await new KuaiShou(event).parse(buildVideoData())).toEqual(parseSucceeded())
    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('announces the parse when the tip switch is enabled', async () => {
    configMock.app.parseTip = true
    const event = createEvent()

    await new KuaiShou(event).parse(buildVideoData())

    expect(event.reply).toHaveBeenCalledWith('检测到快手链接，开始解析')
  })

  /*
    宿主 loader 发送抛错时 reply 返回 `{ error: [err] }` 而不是抛出去，
    所以「reply 调过了」不等于「发出去了」。评论卡是唯一支线时它发失败就该判 unresolved。
  */
  it('returns unresolved when every reply reports a send failure', async () => {
    const event = { reply: vi.fn().mockResolvedValue(failedSend()) }
    downloadVideoMock.mockResolvedValue(false)

    expect(await new KuaiShou(event).parse(buildVideoData()))
      .toEqual(parseUnresolved('快手作品没有产生可发送内容'))

    expect(event.reply).toHaveBeenCalledWith(['rendered-comment-image'])
  })

  it('returns succeeded when the comment card reply reports it was sent', async () => {
    const event = { reply: vi.fn().mockResolvedValue(sentOk()) }
    downloadVideoMock.mockResolvedValue(false)

    expect(await new KuaiShou(event).parse(buildVideoData())).toEqual(parseSucceeded())
  })

  // 评论卡发失败但视频发出去了：仍然算这次解析产出了内容
  it('stays succeeded when the comment card fails to send but the video does not', async () => {
    const event = { reply: vi.fn().mockResolvedValue(failedSend()) }
    downloadVideoMock.mockResolvedValue(true)

    expect(await new KuaiShou(event).parse(buildVideoData())).toEqual(parseSucceeded())
  })

  // 进度提示发出去了也不算业务内容：它只说明「在解析」，用户手上什么都没有
  it('never counts the parse tip as business output', async () => {
    configMock.app.parseTip = true
    configMock.kuaishou.comment = false
    downloadVideoMock.mockResolvedValue(false)
    const event = { reply: vi.fn().mockResolvedValue(sentOk()) }

    expect(await new KuaiShou(event).parse(buildVideoData()))
      .toEqual(parseUnresolved('快手作品没有产生可发送内容'))

    expect(event.reply).toHaveBeenCalledWith('检测到快手链接，开始解析')
  })

  // payload 里除了作品本体只剩 photoId，评论支线就是靠它自己去取评论的
  it('fetches the comments with the photoId carried by the payload', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(fetchCommentsMock).toHaveBeenCalledWith('3x1')
    expect(commentsMock).toHaveBeenCalledWith(
      emptyComments(),
      [],
      DEFAULT_LIMIT
    )
  })

  // 表情表只影响富文本里的表情节点，拿不到该退成纯文字，而不是把整张评论卡带走
  it('renders the comment card in plain text when the emoji list fetch fails', async () => {
    fetchEmojiMock.mockRejectedValueOnce(new Error('emoji failed'))
    const event = createEvent()

    expect(await new KuaiShou(event).parse(buildVideoData())).toEqual(parseSucceeded())

    expect(commentsMock).toHaveBeenCalledWith(expect.anything(), [], DEFAULT_LIMIT)
    expect(event.reply).toHaveBeenCalledWith(['rendered-comment-image'])
  })

  it('maps the emoji icon urls onto the comment renderer', async () => {
    fetchEmojiMock.mockResolvedValueOnce({
      data: { visionBaseEmoticons: { iconUrls: { '[大笑]': '//static.kuaishou.com/daxiao.png' } } }
    })

    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(commentsMock).toHaveBeenCalledWith(
      expect.anything(),
      [{ name: '[大笑]', url: 'https://static.kuaishou.com/daxiao.png' }],
      DEFAULT_LIMIT
    )
  })

  // 表情表的两种嵌套深度都见过，剥壳后多一层 data 也得读得到
  it('reads the emoji icon urls through the extra data wrapper too', async () => {
    fetchEmojiMock.mockResolvedValueOnce({
      data: { data: { visionBaseEmoticons: { iconUrls: { '[抓狂]': '//static.kuaishou.com/zhuakuang.png' } } } }
    })

    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(commentsMock).toHaveBeenCalledWith(
      expect.anything(),
      [{ name: '[抓狂]', url: 'https://static.kuaishou.com/zhuakuang.png' }],
      DEFAULT_LIMIT
    )
  })
})

/*
  面板上「快手评论解析」和「快手评论数量」两项以前都是死的：
  `Config.kuaishou.comment` 从来没有代码读过，而数量那句 `numcomment ||
  kuaishounumcomments || 5` 会把用户设的 0 一路兜回 5。两个开关关掉都得真的关掉，
  而且不能顺带把视频也关掉。
*/
describe('KuaiShou.parse 的评论闸门', () => {
  it('comment 关掉时不出评论卡，视频照发', async () => {
    configMock.kuaishou.comment = false
    const event = createEvent()

    expect(await new KuaiShou(event).parse(buildVideoData())).toEqual(parseSucceeded())

    expect(renderMock).not.toHaveBeenCalled()
    // 关掉了就别白发那两个请求
    expect(fetchCommentsMock).not.toHaveBeenCalled()
    expect(fetchEmojiMock).not.toHaveBeenCalled()
    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
  })

  it('数量设成 0 时不出评论卡，视频照发', async () => {
    configMock.kuaishou.numcomment = 0
    const event = createEvent()

    expect(await new KuaiShou(event).parse(buildVideoData())).toEqual(parseSucceeded())

    expect(renderMock).not.toHaveBeenCalled()
    expect(fetchCommentsMock).not.toHaveBeenCalled()
    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
  })

  // 新键是 0 时不能掉进旧键：`??` 而不是 `||`，0 是用户在面板里选得出来的值
  it('新键 0 不会掉进旧键的 5', async () => {
    configMock.kuaishou.numcomment = 0
    configMock.kuaishou.kuaishounumcomments = 5

    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(renderMock).not.toHaveBeenCalled()
  })

  it('只配旧键时旧键生效，条数原样传给 comments()', async () => {
    configMock.kuaishou.kuaishounumcomments = 3

    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(commentsMock).toHaveBeenCalledWith(expect.anything(), [], 3)
  })

  it('两个键都配时新键优先', async () => {
    configMock.kuaishou.numcomment = 8
    configMock.kuaishou.kuaishounumcomments = 3

    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(commentsMock).toHaveBeenCalledWith(expect.anything(), [], 8)
  })

  // 没配过这一项的老用户不该被这次改动影响
  it('comment 键缺失时按开着算', async () => {
    expect('comment' in configMock.kuaishou).toBe(false)

    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(renderMock).toHaveBeenCalledWith('kuaishou/comment', expect.anything())
  })
})

/*
  只揣着一条地址去下载，节点 403 或限速时换无可换 —— 候选清单只有一个元素时
  `nextCdnCandidate` 直接返回 undefined，几次重试全打在同一个坏节点上。
  B站、抖音早就在传 candidates + resource，快手是最后一个。
*/
describe('KuaiShou.parse 的下载候选地址', () => {
  /**
   * 下载层收到的那一份参数，只取本组用得上的键。
   *
   * 先钉住两个键都给了：漏传时 `candidates` 是 `undefined`，而 `expect(undefined).not.toContain(x)`
   * 抛的是 chai 的参数类型错误，看起来像用例写坏了而不是实现漏传。
   *
   * @returns 候选清单与资源键，两者都已确认存在
   */
  const downloadOptions = (): { video_url: string, candidates: readonly string[], resource: string } => {
    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    const [, options] = downloadVideoMock.mock.calls[0] as [unknown, {
      video_url: string
      candidates?: readonly string[]
      resource?: string
    }]
    expect(Array.isArray(options.candidates)).toBe(true)
    expect(typeof options.resource).toBe('string')
    return options as { video_url: string, candidates: readonly string[], resource: string }
  }

  it('候选清单是「选中档位的 url + 它的 backupUrl + 单档回落」，次序照这个来', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData())

    const options = downloadOptions()
    expect(options.candidates).toEqual([
      'https://example.com/video.mp4',
      'https://v1-vod.kwaicdn.com/video.mp4',
      'https://v23-3.kwaicdn.com/video.mp4',
      'https://example.com/single-stream.mp4'
    ])
    // 主地址必须是候选的第一条，否则下载层排序时拿到的偏好信息和解析侧挑的不是一回事
    expect(options.video_url).toBe(options.candidates[0])
  })

  /*
    其余档位是另一份转码结果（`qualityType` / `width` / `fileSize` 逐档不同），
    收进来等于让下载层在换地址重试时悄悄改掉清晰度 —— 抖音侧踩过这个坑。
  */
  it('不收其余清晰度档位的地址', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(downloadOptions().candidates).not.toContain('https://example.com/video-540.mp4')
  })

  // `KsRepresentation.backupUrl` 在 amagi 契约里是可选的，没给时候选只剩主地址与单档回落
  it('档位没给 backupUrl 时候选只有主地址和单档回落', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData({
      manifest: { adaptationSet: [{ representation: [{ url: 'https://example.com/only-tier.mp4' }] }] }
    }))

    const options = downloadOptions()
    expect(options.video_url).toBe('https://example.com/only-tier.mp4')
    expect(options.candidates).toEqual([
      'https://example.com/only-tier.mp4',
      'https://example.com/single-stream.mp4'
    ])
  })

  // 没有 manifest 时 mainMvUrls 就是主地址，它自己是一份多 CDN 镜像表，每条都要收
  it('没有 manifest 时收齐 mainMvUrls 的每一条镜像', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData({
      manifest: undefined,
      mainMvUrls: [
        { url: 'https://v1.kwaicdn.com/single-stream.mp4' },
        { url: 'https://v23-3.kwaicdn.com/single-stream.mp4' }
      ]
    }))

    const options = downloadOptions()
    expect(options.video_url).toBe('https://v1.kwaicdn.com/single-stream.mp4')
    expect(options.candidates).toEqual([
      'https://v1.kwaicdn.com/single-stream.mp4',
      'https://v23-3.kwaicdn.com/single-stream.mp4'
    ])
  })

  // 镜像表里混进空串是实测见过的形状，`[0]` 式取值会把兜底链短路掉
  it('空地址不进候选，也不会被当成主地址', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData({
      manifest: { adaptationSet: [{ representation: [{ url: '', backupUrl: ['https://v1-vod.kwaicdn.com/video.mp4'] }] }] },
      mainMvUrls: [{ url: undefined }, { url: 'https://example.com/single-stream.mp4' }]
    }))

    const options = downloadOptions()
    expect(options.video_url).toBe('https://v1-vod.kwaicdn.com/video.mp4')
    expect(options.candidates).toEqual([
      'https://v1-vod.kwaicdn.com/video.mp4',
      'https://example.com/single-stream.mp4'
    ])
  })

  /*
    键取响应里的长 `photoId`，不是 payload 上那个链接短 ID：同一作品的长短两种链接
    会各记一本地址簿，而地址簿要的正是「跨次数认出同一路流」。
  */
  it('资源键用响应里的 photoId，不是链接里的短 ID', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(downloadOptions().resource).toBe('kuaishou:5214451755465881234:video')
  })

  // 图集 / 单图既没 manifest 也没 mainMvUrls，早退在 fan-out 之前，下载层压根不该被调用
  it('取不到任何直链时不会带着空候选去下载', async () => {
    expect(await new KuaiShou(createEvent()).parse(buildVideoData({ manifest: undefined, mainMvUrls: [] })))
      .toEqual(parseUnresolved('快手作品取不到视频直链: VIDEO'))

    expect(downloadVideoMock).not.toHaveBeenCalled()
  })

  /*
    12 个真实作品里 5 个（全是 185~274 秒的长视频）manifest 的 representation 全是 HLS：
    `url` 与 `backupUrl` 形如 `..._hlsob.m3u8?ftt=R&x-kcdn-pid=...`，响应
    `application/vnd.apple.mpegurl`。下载链路不校验内容类型，播放列表会被原样存成
    `.mp4` 发出去；这些作品的 `mainMvUrls` 与选中档同为 `_b` 档，落过去不丢清晰度。
  */
  it('选中档全是 HLS 时整档剔掉，回落到 mainMvUrls 原序', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData({
      manifest: {
        adaptationSet: [{
          representation: [{
            url: 'https://v1-vod.kwaicdn.com/long_b_hlsob.m3u8?ftt=R&x-kcdn-pid=1',
            backupUrl: [
              'https://v23-3.kwaicdn.com/long_b_hlsob.m3u8?ftt=R&x-kcdn-pid=2',
              'https://djvod-1.kwaicdn.com/long_b_hlsob.m3u8#EXT'
            ],
            defaultSelect: true
          }]
        }]
      },
      // mainMv 那两台主机是 12/12 都稳定的，长视频里它们才是唯一的 mp4 来源
      mainMvUrls: [
        { url: 'https://tymov2.a.kwimgs.com/long_b.mp4' },
        { url: 'https://txmov2.a.kwimgs.com/long_b.mp4' }
      ]
    }))

    const options = downloadOptions()
    expect(options.video_url).toBe('https://tymov2.a.kwimgs.com/long_b.mp4')
    expect(options.candidates).toEqual([
      'https://tymov2.a.kwimgs.com/long_b.mp4',
      'https://txmov2.a.kwimgs.com/long_b.mp4'
    ])
  })

  // 逐条过滤而不是整档丢弃：同一档位里混着给时 mp4 备胎还能用，次序也不该被打乱
  it('同档位混着给时只剔掉 m3u8，mp4 备胎与单档回落都留着', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData({
      manifest: {
        adaptationSet: [{
          representation: [{
            url: 'https://v1-vod.kwaicdn.com/mixed_b_hlsob.m3u8?ftt=R',
            backupUrl: [
              'https://v23-3.kwaicdn.com/mixed_b.mp4',
              'https://djvod-1.kwaicdn.com/mixed_b_hlsob.m3u8?ftt=R'
            ],
            defaultSelect: true
          }]
        }]
      }
    }))

    const options = downloadOptions()
    expect(options.video_url).toBe('https://v23-3.kwaicdn.com/mixed_b.mp4')
    expect(options.candidates).toEqual([
      'https://v23-3.kwaicdn.com/mixed_b.mp4',
      'https://example.com/single-stream.mp4'
    ])
  })

  // 滤空后一条不剩，判据复用「取不到视频直链」那条早退 —— 把播放列表当 mp4 发出去更糟
  it('全是 m3u8 且 mainMvUrls 为空时按取不到直链早退', async () => {
    const event = createEvent()
    const payload = buildVideoData({
      manifest: {
        adaptationSet: [{
          representation: [{
            url: 'https://v1-vod.kwaicdn.com/long_b_hlsob.m3u8?ftt=R',
            backupUrl: ['https://v23-3.kwaicdn.com/long_b_hlsob.m3u8'],
            defaultSelect: true
          }]
        }]
      },
      mainMvUrls: []
    })

    expect(await new KuaiShou(event).parse(payload)).toEqual(parseUnresolved('快手作品取不到视频直链: VIDEO'))

    expect(event.reply).toHaveBeenCalledWith('不支持解析的视频')
    expect(downloadVideoMock).not.toHaveBeenCalled()
  })
})

/*
  抖音 / B站默认开，快手故意默认关：djvod 与 kwaicdn 的主机名逐作品变化，按主机名
  缓存基本不命中；而同一个文件下主地址对备用地址吞吐只差约 15%，开了多半是白等。
*/
describe('KuaiShou.parse 的 kuaishouCdnProbe 开关', () => {
  /**
   * 跑一次默认 fixture，取回下载层收到的 `probeCdn`。
   *
   * @returns 传给 `downloadVideo` 的 `probeCdn`，漏传时是 `undefined`
   */
  const probeCdnPassed = async (): Promise<unknown> => {
    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    const [, options] = downloadVideoMock.mock.calls[0] as [unknown, { probeCdn?: unknown }]
    return options.probeCdn
  }

  // beforeEach 把 Config.kuaishou 清成空对象，所以这条就是「用户没配过时到底测不测速」
  it('键不存在时不测速', async () => {
    await expect(probeCdnPassed()).resolves.toBe(false)
  })

  it('开着时传 probeCdn: true', async () => {
    configMock.kuaishou.kuaishouCdnProbe = true

    await expect(probeCdnPassed()).resolves.toBe(true)
  })

  it('显式关掉时传 probeCdn: false', async () => {
    configMock.kuaishou.kuaishouCdnProbe = false

    await expect(probeCdnPassed()).resolves.toBe(false)
  })

  it('键为 undefined 时不测速 —— 默认值写在 yaml 里，读取侧只认布尔真值', async () => {
    configMock.kuaishou.kuaishouCdnProbe = undefined

    await expect(probeCdnPassed()).resolves.toBe(false)
  })

  // 读的是 `=== true`，所以 YAML 里被写成字符串 'true' 之类的脏值不会被当成开启
  it('只认布尔真值，字符串不算开', async () => {
    configMock.kuaishou.kuaishouCdnProbe = 'true'

    await expect(probeCdnPassed()).resolves.toBe(false)
  })
})

// 快手评论接口不收条数，必须同时钉住支线闸门、传入的整数和实际渲染切片
describe('KuaiShou.parse 的评论条数取整', () => {
  it('0.5 → 不调评论接口、不建评论支线，视频照发', async () => {
    configMock.kuaishou.comment = true
    configMock.kuaishou.numcomment = 0.5

    expect(await new KuaiShou(createEvent()).parse(buildVideoData())).toEqual(parseSucceeded())

    expect(fetchCommentsMock).not.toHaveBeenCalled()
    expect(fetchEmojiMock).not.toHaveBeenCalled()
    expect(commentsMock).not.toHaveBeenCalled()
    expect(getHeadersMock).not.toHaveBeenCalled()
    expect(renderMock).not.toHaveBeenCalled()
    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
  })

  it('2.7 → 评论处理收到 2，实际截到 2 条', async () => {
    configMock.kuaishou.comment = true
    configMock.kuaishou.numcomment = 2.7
    const commentsPayload = {
      result: 1,
      rootComments: [
        { comment_id: 'c0', author_name: 'u0', content: '评论零', likedCount: '3' },
        { comment_id: 'c1', author_name: 'u1', content: '评论一', likedCount: '2' },
        { comment_id: 'c2', author_name: 'u2', content: '评论二', likedCount: '1' }
      ]
    }
    fetchCommentsMock.mockResolvedValueOnce(commentsPayload)
    // 只接回无网络依赖的评论转换，避免让桩直接返回两条而掩盖切片失效
    const { default: parseComments } = await vi.importActual<typeof import('@/module/platform/kuaishou/parse/comments')>(
      '@/module/platform/kuaishou/parse/comments'
    )
    commentsMock.mockImplementationOnce(parseComments)
    const event = createEvent()

    expect(await new KuaiShou(event).parse(buildVideoData())).toEqual(parseSucceeded())

    expect(fetchCommentsMock).toHaveBeenCalledTimes(1)
    expect(fetchCommentsMock).toHaveBeenCalledWith('3x1')
    expect(commentsMock).toHaveBeenCalledWith(commentsPayload, [], 2)
    expect(renderMock).toHaveBeenCalledWith('kuaishou/comment', expect.objectContaining({
      CommentLength: 2,
      CommentsData: [
        expect.objectContaining({ cid: 'c0' }),
        expect.objectContaining({ cid: 'c1' })
      ]
    }))
    expect(event.reply).toHaveBeenCalledWith(['rendered-comment-image'])
  })
})
