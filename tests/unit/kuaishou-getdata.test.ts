import { beforeEach, describe, expect, it, vi } from 'vitest'

import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'

import type { KuaishouFetcher } from '@ikenxuan/amagi'

import type { KuaishouDataType } from '../../src/module/platform/kuaishou/parse/getdata'

/**
 * `kuaishou/getdata.ts` 的取数与剥壳，外加它产出的 payload 被 `KuaiShou.parse`
 * 原样消费这段接缝。五件事：
 *
 * 1. **信封必须剥在这里**。amagi 在响应外面包了一层 `{ success, data, message, meta }`，
 *    而换成 H5 之后作品与评论的字段就在裸响应体的**顶层**（`result` / `photo` /
 *    `rootComments`）—— 带壳进去那几个键一个都读不到，评论会静默变成空数组，
 *    一句报错都没有。
 * 2. **ck 走单次请求配置的 Cookie 头**。实例方法只收 `(options, requestConfig)`，实例绑的是
 *    `Config.cookies.kuaishou` 本身（没配时是空串），游客 ck 只能经 `buildAmagiRequestConfig(cookie)` 进来。
 * 3. **没配 ck 要落到内置游客 ck**。amagi v7 只在评论那条的 `prepare` 里自造 did，主路径
 *    `videoWork` 与表情表没有，不兜底就一个 Cookie 头都不发。
 * 4. **防盗链头在调用点补**。体积探测那一跳不走 amagi，它原本是靠 getdata.ts 污染
 *    共享 baseHeaders 才拿到 Referer 的。
 * 5. **评论与表情两跳不在 `GetData` 里**。它们只有评论卡要用，留在 `GetData` 的
 *    `Promise.all` 里就等于让两跳非必需的取数拥有掐死整条解析的权力。
 *
 * `amagiClient` 整个换成替身，所以真 amagi 一次都不会被 require —— 它 exports map 里的
 * `development` 条件指向未发布的 `src/index.ts`，在 vitest 下加载即 MODULE_NOT_FOUND。
 */

/** `buildAmagiRequestConfig` 的替身实现：照真实现把 cookie 放进单次请求的 Cookie 头，断言靠它认出带的是哪份 ck */
const requestConfigFor = vi.hoisted(() => (cookie?: string) => ({
  timeout: 15_000,
  headers: cookie === undefined ? {} : { Cookie: cookie }
}))

const doubles = vi.hoisted(() => ({
  fetchVideoWork: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  fetchWorkComments: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  fetchEmojiList: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  buildAmagiRequestConfig: vi.fn(requestConfigFor),
  Render: vi.fn(),
  downloadVideo: vi.fn(),
  getHeaders: vi.fn()
}))

const networksOptions = vi.hoisted(() => [] as Array<{ url: string, headers: Record<string, string> }>)

const config = vi.hoisted(() => ({
  app: {} as Record<string, unknown>,
  kuaishou: {} as Record<string, unknown>,
  cookies: {} as { kuaishou?: string }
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

// 裸 fetcher 上只列被测那条路用到的三个方法：写成 Proxy 的话每次属性访问都是一个新
// `vi.fn()`，断言永远拿不到收到调用的那一份。
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  kuaishouFetcher: {
    fetchVideoWork: doubles.fetchVideoWork,
    fetchWorkComments: doubles.fetchWorkComments,
    fetchEmojiList: doubles.fetchEmojiList
  },
  buildAmagiRequestConfig: doubles.buildAmagiRequestConfig
}))

vi.mock('../../src/module/utils/host/Base', () => ({
  Base: class {
    e: unknown
    headers: Record<string, string> = { Accept: '*/*' }
  }
}))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: doubles.Render }))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {
    constructor (options: { url: string, headers: Record<string, string> }) {
      networksOptions.push(options)
    }

    getHeaders = doubles.getHeaders
  }
}))
vi.mock('../../src/module/utils/host/upload', () => ({ downloadVideo: doubles.downloadVideo }))
vi.mock('../../src/module/utils/primitives/send-result', () => ({ wasMessageSent: wasMessageSentStub }))

// getdata.ts 与 comments.ts 引的是这个模块本身，不是上面那个 barrel
vi.mock('../../src/module/utils/config/Config', () => ({
  default: config
}))

globalThis.logger = {
  debug: vi.fn(), error: vi.fn(), info: vi.fn(), mark: vi.fn(), warn: vi.fn()
} as unknown as typeof logger

const { default: KuaishouData, fetchKuaishouEmojiList } = await import('../../src/module/platform/kuaishou/parse/getdata')
const { default: KuaiShou } = await import('../../src/module/platform/kuaishou/parse/kuaishou')

/**
 * 方法名从 amagi 的 fetcher 类型上取，下面的期望序列都用 `satisfies` 钉在它上面。
 * `toEqual` 的形参是无约束泛型，光写字面量的话上游改名（或有人把中文旧方法名塞回来）
 * 这里会静默变成「断言一串谁也不会调用的名字」—— 是 satisfies 那一句让它在类型检查时报出来。
 */
type KuaishouApiMethod = keyof KuaishouFetcher

/** 解析一个作品会打到的三个方法，顺序就是它们被发出的顺序（作品在 `GetData`，另两个在评论支线） */
const USED_METHODS = ['fetchVideoWork', 'fetchWorkComments', 'fetchEmojiList'] as const satisfies readonly KuaishouApiMethod[]

type UsedMethod = (typeof USED_METHODS)[number]

type KuaishouActionArg = Parameters<InstanceType<typeof KuaiShou>['parse']>[0]

const PHOTO_ID = '3x1'
const KUAISHOU_CK = 'did=web_test; kpn=KUAISHOU_VISION'

/**
 * amagi v7 的成功信封：`createSuccessResponse(data, meta, message?)`
 * （`@ikenxuan/amagi@7.0.0-beta.4` 的 `AmagiSuccess`）。没有 v6 那个 `code`，
 * 多了一个 `meta`；`rawBody` 就是接口的裸响应体。
 */
const amagiResult = (rawBody: unknown): unknown => ({
  success: true,
  data: rawBody,
  message: '获取成功',
  meta: {
    requestId: 'req-test',
    clientId: 'static',
    platform: 'kuaishou',
    endpoint: 'kuaishou.videoWork',
    durationMs: 12,
    attempts: 1
  }
})

/** H5 `photo/info`：字段全在顶层，直链在 `manifest` 的档位里 */
const VIDEO_BODY = {
  result: 1,
  photo: {
    photoId: '5214451755465881234',
    photoType: 'VIDEO',
    caption: '测试作品',
    viewCount: 100,
    likeCount: 20,
    headUrl: 'https://example.com/avatar.png',
    manifest: {
      adaptationSet: [{ representation: [{ url: 'https://example.com/video.mp4', defaultSelect: true }] }]
    },
    mainMvUrls: [{ url: 'https://example.com/single-stream.mp4' }]
  }
}

/** H5 `photo/comment/list`：条目在顶层、字段名是 snake_case、子评论另按根评论 ID 分组 */
const COMMENT_BODY = {
  result: 1,
  commentCount: 2,
  rootComments: [
    {
      comment_id: 'c1',
      author_name: '甲',
      headurl: 'https://example.com/a.png',
      content: '好看[大笑]',
      timestamp: 1_700_000_000_000,
      likedCount: 7,
      subCommentCount: 1
    }
  ],
  subCommentsMap: {
    c1: {
      subComments: [
        { comment_id: 'c1-1', author_name: '乙', content: '同感', timestamp: 1_700_000_001_000, likedCount: 3 }
      ],
      pcursor: 'no_more'
    }
  }
}

const EMOJI_BODY = {
  data: {
    visionBaseEmoticons: {
      iconUrls: { '[大笑]': '//static.kuaishou.com/daxiao.png' }
    }
  }
}

const BODY_OF: Record<UsedMethod, unknown> = {
  fetchVideoWork: VIDEO_BODY,
  fetchWorkComments: COMMENT_BODY,
  fetchEmojiList: EMOJI_BODY
}

/** 一次被拦下来的取数调用 */
interface FetchCall {
  method: UsedMethod
  options: unknown
  requestConfig: unknown
}

const calls: FetchCall[] = []

/** 给三个具名 handle 装上记账实现，`respond` 决定这一跳回什么 */
const installFetchers = (respond: (method: UsedMethod) => Promise<unknown>): void => {
  for (const method of USED_METHODS) {
    doubles[method].mockImplementation(async (...args: unknown[]) => {
      calls.push({ method, options: args[0], requestConfig: args[1] })
      return await respond(method)
    })
  }
}

/** 按方法名分派响应体，默认包上 amagi 的 Result 外壳 */
const respondByMethod = (wrap: (body: unknown) => unknown = amagiResult): void => {
  installFetchers(async method => wrap(BODY_OF[method]))
}

// 不写返回类型：`ReturnType<typeof vi.fn>` 会宽成 `Mock<Procedure | Constructable>`，
// 那个过不了 `BaseEvent.reply` 的赋值检查，靠推断才拿到能用的形状
const createEvent = () => ({ reply: vi.fn().mockResolvedValue({ message_id: 1 }) })

beforeEach(() => {
  vi.clearAllMocks()
  // clearAllMocks 只清调用记录，实现会跨用例留着，所以取数那三个要连实现一起归零
  for (const method of USED_METHODS) doubles[method].mockReset()

  config.app = {}
  config.kuaishou = { numcomment: 5 }
  config.cookies = { kuaishou: KUAISHOU_CK }
  calls.length = 0
  networksOptions.length = 0
  doubles.Render.mockResolvedValue(['rendered-comment-image'])
  doubles.downloadVideo.mockResolvedValue(true)
  doubles.getHeaders.mockResolvedValue({ 'content-length': '2097152' })
})

describe('KuaishouData.GetData 的取数与剥壳', () => {
  it.each(['one_work', '单个作品信息'] satisfies KuaishouDataType[])(
    '「%s」只打作品那一跳，参数与带 ck 的请求配置依次到位',
    async (type) => {
      respondByMethod()

      await new KuaishouData(type).GetData({ photoId: PHOTO_ID })

      // 评论与表情不在这里：它们只有评论卡要用，留在这里等于让两跳非必需的取数
      // 拥有掐死整条解析的权力（`Promise.all` 一条挂全挂，`parse` 根本不会被调用）
      expect(calls.map(call => call.method))
        .toEqual(['fetchVideoWork'] satisfies KuaishouApiMethod[])
      expect(doubles.fetchVideoWork).toHaveBeenCalledWith({ photoId: PHOTO_ID }, requestConfigFor(KUAISHOU_CK))
      expect(doubles.fetchWorkComments).not.toHaveBeenCalled()
      expect(doubles.fetchEmojiList).not.toHaveBeenCalled()
    }
  )

  it('评论与表情两跳由 parse 的评论支线发出，ck 与请求配置一样到位', async () => {
    respondByMethod()
    const payload = await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID })

    await new KuaiShou(createEvent()).parse(payload as KuaishouActionArg)

    expect(calls.map(call => call.method))
      .toEqual(['fetchVideoWork', 'fetchWorkComments', 'fetchEmojiList'] satisfies KuaishouApiMethod[])
    expect(doubles.fetchWorkComments).toHaveBeenCalledWith({ photoId: PHOTO_ID }, requestConfigFor(KUAISHOU_CK))
    // 表情列表无参，但请求配置一样得给：ck 只能从它的 Cookie 头进
    expect(doubles.fetchEmojiList).toHaveBeenCalledWith({}, requestConfigFor(KUAISHOU_CK))
  })

  it('剥掉 amagi 的信封外壳，payload 里是裸响应体', async () => {
    respondByMethod()

    const payload = await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID })

    expect(payload).toEqual({ VideoData: VIDEO_BODY, photoId: PHOTO_ID })
  })

  it('表情表只剥一层信封，graphql 自带的 data 层留给调用点', async () => {
    // 剥两层就把 visionBaseEmoticons 直接交出去了，评论卡那边读的是 `data.visionBaseEmoticons`，表情会全丢
    respondByMethod()

    expect(await fetchKuaishouEmojiList()).toEqual(EMOJI_BODY)
  })

  it('评论与表情两跳在评论支线里并发在飞，而不是串成两个往返', async () => {
    // 两跳之间没有数据依赖。这个 gate 只在**两跳都已发出**之后才放行，
    // 所以串行实现会永久卡在先发的那跳上，由下面的 1s 竞速兜底报错。
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })

    installFetchers(async method => {
      if (method !== 'fetchVideoWork') {
        if (calls.filter(call => call.method !== 'fetchVideoWork').length === 2) release()
        await gate
      }
      return amagiResult(BODY_OF[method])
    })

    const payload = await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID })
    await Promise.race([
      new KuaiShou(createEvent()).parse(payload as KuaishouActionArg),
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('评论支线仍在串行发请求：评论与表情两跳没有同时在飞')), 1000)
      })
    ])

    expect(calls).toHaveLength(3)
  })

  it('「作品评论信息」只打评论那一跳，返回剥壳后的评论体', async () => {
    respondByMethod()

    const payload = await new KuaishouData('作品评论信息').GetData({ photoId: PHOTO_ID })

    expect(payload).toEqual(COMMENT_BODY)
    expect(calls.map(call => call.method)).toEqual(['fetchWorkComments'] satisfies KuaishouApiMethod[])
  })

  it('信封成功但 data 为空时逐条记 error 日志，而不是抛出来', async () => {
    respondByMethod(() => amagiResult(undefined))

    const payload = await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID })
    // 三跳都要覆盖，所以带着 payload 走一趟 parse 把评论支线那两跳也发出去
    await new KuaiShou(createEvent()).parse({ ...(payload as object), VideoData: VIDEO_BODY } as KuaishouActionArg)

    expect(logger.error).toHaveBeenCalledTimes(3)
    // 日志要指名道姓：三条一模一样的报错看不出是哪一跳空了
    for (const method of USED_METHODS) {
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(method))
    }
  })

  it('作品那一跳空响应时 payload 只剩 photoId', async () => {
    respondByMethod(() => amagiResult(undefined))

    expect(await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID }))
      .toEqual({ VideoData: undefined, photoId: PHOTO_ID })
  })

  it('amagi 抛错时 GetData 不吞掉它', async () => {
    // 生产里 `success: false` 的信封在 amagiClient 的 wrapAmagiClient 就抛成 AmagiError 了，
    // 取数这一跳根本见不到失败信封 —— 所以「取数失败」的形态是 reject 而不是一个失败信封
    respondByMethod()
    doubles.fetchVideoWork.mockRejectedValue(new Error('快手数据获取失败'))

    await expect(new KuaishouData('one_work').GetData({ photoId: PHOTO_ID }))
      .rejects.toThrow('快手数据获取失败')
  })

  /*
    评论那一跳原来和作品挤在同一个 `Promise.all` 里，它一抖整个 GetData 就 reject ——
    `parse` 压根不会被调用，视频完全不发。现在它根本不在这里，连坐不起来。
  */
  it('评论接口挂掉也不再连坐 GetData', async () => {
    respondByMethod()
    doubles.fetchWorkComments.mockRejectedValue(new Error('评论接口挂了'))

    await expect(new KuaishouData('one_work').GetData({ photoId: PHOTO_ID }))
      .resolves.toEqual({ VideoData: VIDEO_BODY, photoId: PHOTO_ID })
  })

  it('未知请求类型返回 undefined，一个接口都不打', async () => {
    expect(await new KuaishouData('未知类型' as never).GetData({ photoId: PHOTO_ID })).toBeUndefined()

    for (const method of USED_METHODS) expect(doubles[method]).not.toHaveBeenCalled()
  })

  it.each([[undefined], ['']])('快手 ck 为 %p 时落到内置游客 ck', async (cookie) => {
    // 主路径 videoWork 在 amagi v7 里没有自造 did 的 prepare，不兜底就一个 Cookie 头都不发
    config.cookies = { kuaishou: cookie }
    respondByMethod()

    // 三跳分布在 GetData 与评论支线两边，游客 ck 两边都得落上
    const payload = await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID })
    await new KuaiShou(createEvent()).parse(payload as KuaishouActionArg)

    expect(calls).toHaveLength(3)
    for (const call of calls) {
      const cookieHeader = (call.requestConfig as { headers?: { Cookie?: string } }).headers?.Cookie
      expect(String(cookieHeader)).toContain('kpn=KUAISHOU_VISION')
    }
  })
})

describe('KuaishouWorkPayload 原样喂给 KuaiShou.parse', () => {
  it('走到 parse 与 comments() 真正读的视频、评论、表情字段', async () => {
    respondByMethod()
    const payload = await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID })
    const event = createEvent()

    expect(await new KuaiShou(event).parse(payload as KuaishouActionArg)).toEqual(parseSucceeded())

    expect(doubles.Render).toHaveBeenCalledTimes(1)
    const [template, props] = doubles.Render.mock.calls[0] as [string, {
      viewCount: number
      likeCount: number
      share_url: string
      VideoSize: string
      CommentLength: number
      CommentsData: Array<{ nickname: string, digg_count: number, text: { nodes: Array<Record<string, unknown>> } }>
    }]

    expect(template).toBe('kuaishou/comment')
    // VideoData 的字段都在顶层，直链取的是 manifest 里标了 defaultSelect 的那一档
    expect(props.viewCount).toBe(100)
    expect(props.likeCount).toBe(20)
    expect(props.share_url).toBe('https://example.com/video.mp4')
    expect(props.VideoSize).toBe('2.00')
    // CommentsData 走到了顶层 `rootComments`；subCommentsMap 里那条子评论不出卡
    expect(props.CommentLength).toBe(1)
    expect(props.CommentsData[0]?.nickname).toBe('甲')
    expect(props.CommentsData[0]?.digg_count).toBe(7)
    // EmojiData 走到了 `data.visionBaseEmoticons.iconUrls`，且 `//` 被补成 https
    expect(props.CommentsData[0]?.text.nodes).toEqual([
      expect.objectContaining({ type: 'text', text: '好看' }),
      expect.objectContaining({ type: 'emoji', name: '[大笑]', src: 'https://static.kuaishou.com/daxiao.png' })
    ])

    expect(doubles.downloadVideo).toHaveBeenCalledTimes(1)
    const [, options] = doubles.downloadVideo.mock.calls[0] as [unknown, { title: { originTitle: string } }]
    expect(options.title.originTitle).toBe('测试作品.mp4')
  })

  it('体积探测那一跳带上快手的防盗链头', async () => {
    // 迁移前这个 Referer 是靠 getdata.ts 污染共享 baseHeaders 拿到的，
    // 删掉污染后必须在 kuaishou.ts 里显式补上，否则防盗链会拦掉体积探测
    respondByMethod()
    const payload = await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID })

    await new KuaiShou(createEvent()).parse(payload as KuaishouActionArg)

    expect(networksOptions).toHaveLength(1)
    const options = networksOptions[0]!
    expect(options.url).toBe('https://example.com/video.mp4')
    expect(options.headers.Referer).toBe('https://www.kuaishou.com/')
    expect(options.headers.Origin).toBe('https://www.kuaishou.com')
    // Base 的原有请求头不能被丢掉
    expect(options.headers.Accept).toBe('*/*')
    // ck 不发给视频 CDN：显式发空串，顶掉下游可能补上的默认 Cookie
    expect(options.headers.Cookie).toBe('')
  })

  it('取数回来是空数据时退化成「不支持解析的视频」，不渲染也不下载', async () => {
    // 迁移前这条的前提是 amagi 回一个 `success: false` 的信封；新架构里那种信封在
    // amagiClient 就抛成 AmagiError 了，能走到 parse 的失败形态只剩「信封成功、data 为空」
    respondByMethod(() => amagiResult(undefined))
    const payload = await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID })
    const event = createEvent()

    expect(await new KuaiShou(event).parse(payload as KuaishouActionArg))
      .toEqual(parseUnresolved('快手作品状态不支持解析: undefined'))

    // 和迁移前一致：取数失败退化成「不支持解析的视频」，不弹错误卡
    expect(event.reply).toHaveBeenCalledWith('不支持解析的视频')
    expect(doubles.Render).not.toHaveBeenCalled()
    expect(doubles.downloadVideo).not.toHaveBeenCalled()
    // 早退在 fan-out 之前，评论支线那两跳也就不该白发
    expect(doubles.fetchWorkComments).not.toHaveBeenCalled()
    expect(doubles.fetchEmojiList).not.toHaveBeenCalled()
  })

  /**
   * 本次修复的接缝断言：评论那一跳挂了，视频照发。
   *
   * 原来它在 `GetData` 的 `Promise.all` 里，一挂 `GetData` 就 reject、`parse` 压根不会
   * 被调用 —— `runMediaTasks` 的 allSettled 容错在 `parse` 内部，救不了它之前的取数。
   */
  it('评论那一跳挂掉时视频照发，parse 也不再抛', async () => {
    respondByMethod()
    const payload = await new KuaishouData('one_work').GetData({ photoId: PHOTO_ID })
    doubles.fetchWorkComments.mockRejectedValue(new Error('评论接口挂了'))

    expect(await new KuaiShou(createEvent()).parse(payload as KuaishouActionArg)).toEqual(parseSucceeded())

    expect(doubles.downloadVideo).toHaveBeenCalledTimes(1)
    expect(doubles.Render).not.toHaveBeenCalled()
  })
})
