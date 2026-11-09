import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 抖音图文作品的三条支线互不牵连。
 *
 * 图集/合辑/实况图那一整段原来是 fan-out 之前的裸 await，而它同时是整条解析里最慢的
 * 一步（N 张图下载 + ffmpeg 逐张转实况图）：封面卡和评论卡全程被它堵着，它一抛
 * 那两张卡也一起没了。这份用例钉的就是「各自进行、各自发送、谁挂了都不带走别人」。
 *
 * 视频那条支线的对应用例在 `douyin-one-work-media-tasks.test.ts`，那份的
 * `isDouyinVideo` 恒为 true，所以图文这条走不到，只能另开一份替身。
 */

const mocks = vi.hoisted(() => ({
  douyinComments: vi.fn(),
  downloadFile: vi.fn(),
  downloadVideo: vi.fn(),
  parseWork: vi.fn(),
  fetchWorkComments: vi.fn(),
  fetchEmojiList: vi.fn(),
  fetchUserProfile: vi.fn(),
  loggerError: vi.fn(),
  makeForwardMsg: vi.fn(),
  mkdir: vi.fn(),
  order: [] as string[],
  processImageUrl: vi.fn(),
  render: vi.fn(),
  uploadRecord: vi.fn(),
  isDouyinArticle: vi.fn(() => false),
  isDouyinVideo: vi.fn(() => false),
  buildLivePhotoMessagesBatch: vi.fn(),
  config: {
    getConfig: vi.fn(),
    app: { parseTip: false, removeCache: true },
    cookies: { douyin: '' },
    douyin: {
      autoResolution: false,
      commentImageCollection: false,
      displayContent: ['cover'],
      // 图集没有新键，`hasDouyinContent('image')` 只读这个旧数组；中文值是迁移前的形态，归一化后仍然命中
      douyinTip: ['图集', '背景音乐'] as string[],
      liveImageMergeMode: 'independent',
      numcomment: 1,
      realCommentCount: false,
      sendContent: ['info', 'comment'] as string[],
      sendHDrecord: true,
      videoInfoMode: 'text'
    },
    upload: { filelimit: 100 }
  }
}))

vi.mock('../../src/module/utils/index', async () => {
  const { sanitizeFilename, sanitizeFilenameSegment } = await import('../../src/module/utils/media/filename')

  class Base {
    e: Record<string, unknown>
    headers: Record<string, string> = {}
    amagi = {
      douyin: {
        parseWork: mocks.parseWork,
        fetchWorkComments: mocks.fetchWorkComments,
        fetchEmojiList: mocks.fetchEmojiList,
        fetchUserProfile: mocks.fetchUserProfile
      }
    }

    constructor (event: Record<string, unknown>) {
      this.e = event
    }
  }

  return {
    sanitizeFilename,
    sanitizeFilenameSegment,
    Base,
    Common: {
      count: (value: unknown) => String(value ?? 0),
      convertTimestampToDateTime: () => '2026-08-18 12:00:00',
      mkdir: mocks.mkdir,
      removeFile: vi.fn(async () => undefined),
      tempDri: { images: '', video: 'tmp/' }
    },
    Config: mocks.config,
    Networks: class { constructor () { mocks.order.push('networks') } },
    Render: mocks.render,
    UploadRecord: mocks.uploadRecord,
    baseHeaders: {},
    downloadFile: mocks.downloadFile,
    downloadVideo: mocks.downloadVideo,
    processImageUrl: mocks.processImageUrl,
    uploadFile: vi.fn(),
    // 镜像 Base.ts:502 的判据：非对象不算发出；标量 message_id 看真假；
    // message_id / data 数组非空算发出；带 error 且无发出记录算失败；其余算发出
    wasMessageSent: (status: unknown): boolean => {
      if (typeof status !== 'object' || status === null) return false
      const { message_id, data, error } = status as Record<string, unknown>
      if (typeof message_id === 'string' || typeof message_id === 'number') return Boolean(message_id)
      if (Array.isArray(message_id) && message_id.length > 0) return true
      if (Array.isArray(data) && data.length > 0) return true
      if (Array.isArray(error) || (error !== undefined && error !== null)) return false
      return true
    }
  }
})

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: new Proxy({}, { get: () => vi.fn() }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/module/platform/douyin/parse/danmaku', () => ({
  burnDouyinDanmaku: vi.fn()
}))

vi.mock('../../src/module/platform/common/danmaku', () => ({
  burnDanmaku: vi.fn()
}))

vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: mocks.buildLivePhotoMessagesBatch,
  buildLivePhotoTipMessage: vi.fn()
}))

vi.mock('../../src/module/platform/douyin/parse/comments', () => ({
  douyinComments: mocks.douyinComments
}))

// 限时表情补充包会真下 1.9MB zip，单测里连接口都不该碰：表情表原样透传。
// 同模块的 Emoji() 是纯映射，走 importOriginal 保留真实实现
vi.mock('../../src/module/platform/douyin/parse/emoji-res', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/douyin/parse/emoji-res')>()),
  mergeDouyinEmojiList: <T> (base: readonly T[]): T[] => [...base],
  syncDouyinEmojiResourceOnce: vi.fn(async () => null)
}))

vi.mock('../../src/module/platform/douyin/work-type', () => ({
  getDouyinLiveVideoUrl: vi.fn(() => 'https://example.com/live.mp4'),
  getDouyinWorkCoverUrl: vi.fn(() => 'https://example.com/cover.jpg'),
  isDouyinArticle: mocks.isDouyinArticle,
  // 短链选址走 buildDouyinWorkShareUrl，照真实实现由另两个替身派生，用例改判型时三者不会对不上
  isDouyinImage: vi.fn((aweme?: { images?: unknown[] }) => !mocks.isDouyinArticle() && !mocks.isDouyinVideo() && (aweme?.images?.length ?? 0) > 0),
  isDouyinVideo: mocks.isDouyinVideo,
  normalizeArticleImages: vi.fn(() => []),
  parseJsonSafely: vi.fn(() => ({}))
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: mocks.makeForwardMsg }
}))

vi.mock('@karinjs/md-html', () => ({
  markdown: vi.fn((value: string) => value)
}))

import { DouYin } from '../../src/module/platform/douyin/parse/douyin'
import { buildDouyinWorkImageMessages } from '../../src/module/platform/douyin/shared/work-images'

/**
 * 适配器汇报发送成功的形状（见 tests/unit/upload-send-result.test.ts）。
 *
 * 不能让 reply 返回 undefined：宿主 loader 把发送异常吞成 `{ error: [err] }`
 * （TRSS-Yunzai fa0a404，lib/plugins/loader.js:492-496），所以解析侧的产出判据是 `wasMessageSent(result)`
 * 而不是「reply 调过了」。下面每条用例都要求那几张卡真到用户手上，替身得照实汇报。
 */
const sentOk = (): Record<string, unknown> => ({ message_id: ['msg-1'], data: [{ id: 'msg-1' }], error: [] })

/** 三张静态图的图集（`clip_type: 2` = 非实况图） */
const imageWorkResponse = {
  data: {
    aweme_detail: {
      author: {
        avatar_thumb: { url_list: ['https://example.com/avatar.jpg'] },
        nickname: 'tester',
        sec_uid: 'sec-1'
      },
      aweme_id: 'work-img',
      create_time: 1_700_000_000,
      desc: 'image description',
      is_slides: false,
      preview_title: 'image title',
      region: 'CN',
      share_url: 'https://www.douyin.com/note/work-img',
      statistics: { collect_count: 1, comment_count: 2, digg_count: 3, share_count: 4 },
      images: [
        { clip_type: 2, url_list: ['https://example.com/1a.jpg', 'https://example.com/1b.jpg', 'https://example.com/1c.jpg'] },
        { clip_type: 2, url_list: ['https://example.com/2a.jpg', 'https://example.com/2b.jpg', 'https://example.com/2c.jpg'] },
        { clip_type: 2, url_list: ['https://example.com/3a.jpg', 'https://example.com/3b.jpg', 'https://example.com/3c.jpg'] }
      ],
      music: { play_url: { uri: 'https://example.com/bgm.mp3' } },
      video: { cover: { url_list: ['https://example.com/cover.jpg'] } }
    }
  }
}

const emojiResponse = {
  data: {
    emoji_list: [{ display_name: '[笑哭]', emoji_url: { url_list: ['https://example.com/laugh.png'] } }]
  }
}

/** 跑一遍 one_work，回传每条 reply 的内容序列；`idOverrides` 只为改 getid 传下来的 is_mp4 */
const parseImageWork = async (idOverrides: { is_mp4?: boolean } = { is_mp4: false }): Promise<unknown[]> => {
  const replies: unknown[] = []
  const reply = vi.fn().mockImplementation(async (message: unknown) => {
    replies.push(message)
    return sentOk()
  })
  const iddata = { type: 'one_work' as const, aweme_id: 'work-img', ...idOverrides }
  const parser = new DouYin({ reply, bot: {} }, iddata)

  await expect(parser.parse(iddata)).resolves.toEqual({ outcome: 'succeeded', value: undefined })
  return replies
}

/**
 * 文章作品（`aweme_type: 163`）：没有 images，封面藏在 `video.origin_cover`，
 * `preview_title` 照样不给 —— `g_title` 因此是 undefined，BGM 的缓存目录只能退回 desc。
 */
const articleWorkResponse = {
  data: {
    aweme_detail: {
      article_info: { fe_data: '{}' },
      author: {
        avatar_thumb: { url_list: ['https://example.com/avatar.jpg'] },
        nickname: 'tester',
        sec_uid: 'sec-1'
      },
      aweme_id: 'work-article',
      aweme_type: 163,
      create_time: 1_700_000_000,
      desc: '文章作品正文',
      is_slides: false,
      region: 'CN',
      share_url: 'https://www.iesdouyin.com/share/video/work-article',
      statistics: { collect_count: 1, comment_count: 2, digg_count: 3, share_count: 4 },
      music: { play_url: { uri: 'https://example.com/article-bgm.mp3' } },
      video: { origin_cover: { url_list: ['https://example.com/article-cover.jpg'] } }
    }
  }
}

/**
 * 文章作品刻意不传 `is_mp4`：用户给的 `share/video/<id>` 落进 getid 的 `work` 规则，
 * 那条规则不设它，`is_mp4` 只能由 `douyin.ts` 按 `isVideo` 现推（文章 → false）。
 */
const parseArticleWork = async (): Promise<unknown[]> => {
  mocks.isDouyinArticle.mockReturnValue(true)
  mocks.parseWork.mockResolvedValue(articleWorkResponse)

  const replies: unknown[] = []
  const reply = vi.fn().mockImplementation(async (message: unknown) => {
    replies.push(message)
    return sentOk()
  })
  const parser = new DouYin({ reply, bot: {} }, { type: 'one_work', aweme_id: 'work-article' })

  await expect(parser.parse({ type: 'one_work', aweme_id: 'work-article' })).resolves.toEqual({ outcome: 'succeeded', value: undefined })
  return replies
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.order.length = 0
  vi.stubGlobal('logger', {
    debug: vi.fn(),
    error: mocks.loggerError,
    info: vi.fn(),
    mark: vi.fn(),
    warn: vi.fn(),
    green: (value: unknown) => String(value),
    yellow: (value: unknown) => String(value)
  })
  vi.stubGlobal('segment', {
    image: vi.fn((url: string) => ({ type: 'image', url }))
  })

  mocks.config.douyin.douyinTip = ['图集', '背景音乐']
  mocks.config.douyin.sendContent = ['info', 'comment']
  // BGM 缓存那条用例要把它改成 false，写死在这里免得漏回
  mocks.config.app.removeCache = true
  mocks.config.getConfig.mockReturnValue({ sendContent: mocks.config.douyin.sendContent })
  mocks.isDouyinArticle.mockReturnValue(false)
  mocks.isDouyinVideo.mockReturnValue(false)
  mocks.parseWork.mockResolvedValue(imageWorkResponse)
  mocks.fetchWorkComments.mockResolvedValue({ data: { comments: [] } })
  mocks.fetchEmojiList.mockResolvedValue(emojiResponse)
  mocks.fetchUserProfile.mockResolvedValue({ data: { user: { nickname: 'tester' } } })
  mocks.buildLivePhotoMessagesBatch.mockResolvedValue({ results: [], tempFiles: [], generatedLivePhoto: false })
  mocks.downloadFile.mockResolvedValue({ filepath: 'tmp/bgm.mp3' })
  mocks.processImageUrl.mockImplementation(async (url: string) => `processed:${url}`)
  mocks.makeForwardMsg.mockResolvedValue({ type: 'forward', label: '图集' })
  mocks.render.mockResolvedValue('rendered-comment')
  mocks.uploadRecord.mockResolvedValue({ type: 'record' })
  mocks.douyinComments.mockResolvedValue({
    CommentsData: [{ id: 1, nickname: 'commenter', text: { nodes: [] }, create_time: 1_700_000_000, digg_count: 3, ip_label: '未知', userimageurl: '' }],
    image_url: []
  })
})

describe('抖音图文作品的三条支线各自进行', () => {
  /**
   * 图集支线卡住时，封面卡和评论卡必须已经发出去了。
   *
   * 串行实现会永久卡在图集上（它排在最前面），所以那两张卡一条也不会出现，
   * 由 `waitFor` 的超时把它报成具名失败。
   */
  it('图集还卡在合并转发上，封面卡和评论卡已经发完', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    mocks.makeForwardMsg.mockImplementation(async () => {
      await gate
      return { type: 'forward' }
    })

    const replies: unknown[] = []
    const reply = vi.fn().mockImplementation(async (message: unknown) => {
      replies.push(message)
      return sentOk()
    })
    const parser = new DouYin({ reply, bot: {} }, { type: 'one_work', aweme_id: 'work-img', is_mp4: false })
    const execution = parser.parse({ type: 'one_work', aweme_id: 'work-img', is_mp4: false })

    try {
      await vi.waitFor(() => {
        expect(mocks.render).toHaveBeenCalledWith('douyin/comment', expect.anything())
        expect(replies).toContain('rendered-comment')
      })
      // 封面走 videoInfoMode: 'text'，回的是一条 segment.image 数组
      expect(mocks.processImageUrl).toHaveBeenCalledWith(
        'https://example.com/1a.jpg',
        expect.anything(),
        0,
        expect.anything()
      )
    } finally {
      release()
    }

    await expect(execution).resolves.toEqual({ outcome: 'succeeded', value: undefined })
  })

  it('图集发送失败时封面卡和评论卡照发，日志记在 image 支线上', async () => {
    const imageError = new Error('合并转发失败')
    mocks.makeForwardMsg.mockRejectedValue(imageError)

    const replies = await parseImageWork()

    expect(replies).toContain('rendered-comment')
    expect(mocks.loggerError).toHaveBeenCalledWith(
      expect.stringContaining('[抖音] 图集/合辑/实况图与背景音乐发送任务失败'),
      imageError
    )
  })

  it('评论图失败时图集和封面照发', async () => {
    const commentError = new Error('评论图渲染失败')
    mocks.render.mockRejectedValue(commentError)

    const replies = await parseImageWork()

    expect(replies).toContainEqual({ type: 'forward', label: '图集' })
    expect(mocks.loggerError).toHaveBeenCalledWith(
      expect.stringContaining('[抖音] 评论图渲染与发送任务失败'),
      commentError
    )
  })

  it('封面失败时图集和评论照发', async () => {
    const posterError = new Error('封面处理失败')
    // 封面那一跳取的是第一张图的 url_list[0]；图集循环取的是 [2]，两边不会互相误伤
    mocks.processImageUrl.mockImplementation(async (url: string) => {
      if (url === 'https://example.com/1a.jpg') throw posterError
      return `processed:${url}`
    })

    const replies = await parseImageWork()

    expect(replies).toContainEqual({ type: 'forward', label: '图集' })
    expect(replies).toContain('rendered-comment')
    expect(mocks.loggerError).toHaveBeenCalledWith(
      expect.stringContaining('[抖音] 作品信息海报/回复任务失败'),
      posterError
    )
  })
})

describe('评论图上的图片数量与图集支线解耦', () => {
  /*
    先钉一条「全绿」：三条支线都跑完、一条失败日志都没有。
    没有它的话某条支线在收尾处静默抛掉（背景音乐那段就漏过一次：测试事件上没有 `bot`，
    `getUploadRecordEvent` 当场抛，整条 image 支线被记成失败而上面那些断言照样通过）。
  */
  it('三条支线全跑通，且没有任何支线被记成失败', async () => {
    const replies = await parseImageWork()

    expect(mocks.makeForwardMsg).toHaveBeenCalledTimes(1)
    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(replies).toContain('rendered-comment')
    expect(mocks.loggerError).not.toHaveBeenCalledWith(
      expect.stringContaining('任务失败'),
      expect.anything()
    )
  })

  it('图片数量取 images 的长度', async () => {
    await parseImageWork()

    expect(mocks.render).toHaveBeenCalledWith('douyin/comment', expect.objectContaining({ ImageLength: 3 }))
  })

  /*
    这条钉的是搬支线时顺手修掉的老问题：`imagenum` 原来靠图集循环里的 `imagenum++`
    累出来，关掉「图集」开关那些自增压根不执行，评论卡上的图片数恒为 0。
  */
  it('关掉「图集」开关后图片数量照旧，只是不发图集', async () => {
    mocks.config.douyin.douyinTip = []

    const replies = await parseImageWork()

    expect(mocks.render).toHaveBeenCalledWith('douyin/comment', expect.objectContaining({ ImageLength: 3 }))
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(replies).toContain('rendered-comment')
  })
})

/*
  图集与 BGM 是两个各自带闸门的闭包，合起来占 runMediaTasks 的 `image` 一格。
  只有这个组合能看出两个闸门有没有互相串味（任意一个开关单开都得各自生效）。
*/
describe('图集与背景音乐两个开关各自生效', () => {
  it('只开背景音乐时支线照跑，发音乐但不发图集', async () => {
    mocks.config.douyin.douyinTip = ['背景音乐']

    await parseImageWork()

    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
  })

  it('只开图集时发图集但不发音乐', async () => {
    mocks.config.douyin.douyinTip = ['图集']

    await parseImageWork()

    expect(mocks.makeForwardMsg).toHaveBeenCalledTimes(1)
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
  })

  it('两个都关时这条支线压根不启动，封面与评论照发', async () => {
    mocks.config.douyin.douyinTip = []

    const replies = await parseImageWork()

    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
    expect(replies).toContain('rendered-comment')
  })
})

/*
  实况图的参数映射抽成了 douyin.ts 里未导出的模块级 `buildDouyinLivePhotoBatch`，只能从
  `parse` 这一侧观察。抽之前这段映射一条用例都没有：循环次数改成恒 1、静态图 URL 的
  候选顺序打乱、`clip_type` 缺省那一支从空条目变成实况图条目，三种改法单测全绿。
*/
describe('实况图批量入口的图片参数', () => {
  /** 实况图与静态图混排：`clip_type` 4 循环 1 次、3 循环 3 次且都不能拼动态照片，2 与缺省都按静态图占位 */
  const mixedImages = (): unknown[] => [
    { clip_type: 2, url_list: ['https://example.com/static-a.jpg', 'https://example.com/static-b.jpg', 'https://example.com/static-c.jpg'] },
    { clip_type: 4, url_list: ['https://example.com/live-1a.jpg', 'https://example.com/live-1b.jpg', 'https://example.com/live-1c.jpg'] },
    { clip_type: 3, url_list: ['https://example.com/live-2a.jpg', 'https://example.com/live-2b.jpg', 'https://example.com/live-2c.jpg'] },
    { url_list: ['https://example.com/static-d.jpg'] }
  ]

  const workWithImages = (images: unknown[], isSlides: boolean) => ({
    data: { aweme_detail: { ...imageWorkResponse.data.aweme_detail, images, is_slides: isSlides } }
  })

  beforeEach(() => {
    mocks.config.douyin.liveImageMergeMode = 'independent'
  })

  it('实况图按 clip_type 给循环次数，静态图占空条目与 images 逐位对齐', async () => {
    mocks.parseWork.mockResolvedValue(workWithImages(mixedImages(), false))

    await parseImageWork()

    expect(mocks.buildLivePhotoMessagesBatch).toHaveBeenCalledWith([
      {},
      { staticUrl: 'https://example.com/live-1a.jpg', liveVideoUrl: 'https://example.com/live.mp4', loopCount: 1, livePhotoCapable: false },
      { staticUrl: 'https://example.com/live-2a.jpg', liveVideoUrl: 'https://example.com/live.mp4', loopCount: 3, livePhotoCapable: false },
      {}
    ], expect.anything())
  })

  // 上游 getDouyinLiveImageSendPolicy（0e785c9b）只认 clip_type=5 能做实况图，4 是短片
  it('只有 clip_type 5 标成能拼动态照片，4 是短片标成不能', async () => {
    mocks.parseWork.mockResolvedValue(workWithImages([
      { clip_type: 5, url_list: ['https://example.com/live-5a.jpg'] },
      { clip_type: 4, url_list: ['https://example.com/live-4a.jpg'] }
    ], false))

    await parseImageWork()

    expect(mocks.buildLivePhotoMessagesBatch).toHaveBeenCalledWith([
      { staticUrl: 'https://example.com/live-5a.jpg', liveVideoUrl: 'https://example.com/live.mp4', loopCount: 3, livePhotoCapable: true },
      { staticUrl: 'https://example.com/live-4a.jpg', liveVideoUrl: 'https://example.com/live.mp4', loopCount: 1, livePhotoCapable: false }
    ], expect.anything())
  })

  it('共用参数带上抖音 CDN 头、BGM 路径与合并模式', async () => {
    mocks.parseWork.mockResolvedValue(workWithImages(mixedImages(), false))
    mocks.config.douyin.liveImageMergeMode = 'continuous'

    await parseImageWork()

    expect(mocks.buildLivePhotoMessagesBatch).toHaveBeenCalledWith(expect.anything(), {
      platform: 'douyin',
      headers: { Referer: 'https://www.douyin.com/', Cookie: '' },
      bgmPath: 'tmp/bgm.mp3',
      mergeMode: 'continuous',
      // 超时守卫的 signal 必须一路传到实况图批量入口，否则 abort 停不下在跑的 ffmpeg
      signal: expect.any(AbortSignal)
    })
  })

  // 图集与合辑原来各写一份逐字相同的映射，抽完就是同一条路径；参数漂移会让这条红
  it('合辑与图集共用同一入口，同一批图片得到逐字相同的参数', async () => {
    // signal 每次解析都是守卫新建的实例，逐字比对只看其余参数
    const withoutSignal = (call: unknown[]): unknown[] => {
      const [items, options] = call as [unknown, Record<string, unknown>]
      const rest = { ...options }
      delete rest.signal
      return [items, rest]
    }

    mocks.parseWork.mockResolvedValue(workWithImages(mixedImages(), false))
    await parseImageWork()
    const fromGallery = withoutSignal(mocks.buildLivePhotoMessagesBatch.mock.calls[0])

    mocks.buildLivePhotoMessagesBatch.mockClear()

    mocks.parseWork.mockResolvedValue(workWithImages(mixedImages(), true))
    await parseImageWork()

    expect(withoutSignal(mocks.buildLivePhotoMessagesBatch.mock.calls[0])).toEqual(fromGallery)
  })
})

/*
  BGM 支线从图集闭包里搬了出来：闸门只剩 `!isVideo`，图集/合辑/文章都归它。
  搬家前它嵌在 `sendWorkImages` 内部且多一道 `!isArticle`，而那个闭包本身也带 `!isArticle`,
  两道闸门叠起来让文章作品永远收不到背景音乐（用户报的就是这个）。
*/
describe('背景音乐支线覆盖图集、合辑与文章', () => {
  it('文章作品照发背景音乐', async () => {
    const replies = await parseArticleWork()

    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(mocks.uploadRecord).toHaveBeenCalledWith(
      expect.anything(),
      'https://example.com/article-bgm.mp3',
      0,
      // sendHDrecord: true → UploadRecord 的第四个参数（降级标记）取反后是 false
      false
    )
    // 文章没有 images，图集那条支线压根不该启动
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(replies).toContain('rendered-comment')
  })

  it('文章作品的 BGM 缓存目录先建后写，标题退回 desc', async () => {
    mocks.config.app.removeCache = false

    await parseArticleWork()

    // 只有图集分支会顺手 mkdir，文章走不到它；缺这一步写 BGM.mp3 就是 ENOENT
    expect(mocks.mkdir).toHaveBeenCalledWith('文章作品正文')
    // 缓存失败（Networks 替身没有 getData）不该连累发送
    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
  })

  it('关掉「背景音乐」开关后文章作品不发语音', async () => {
    mocks.config.douyin.douyinTip = ['图集']

    const replies = await parseArticleWork()

    expect(mocks.uploadRecord).not.toHaveBeenCalled()
    expect(replies).toContain('rendered-comment')
  })

  it('纯静态图集照旧发背景音乐', async () => {
    await parseImageWork()

    expect(mocks.makeForwardMsg).toHaveBeenCalledTimes(1)
    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
  })

  /*
    顺序锁：`hasProcessedLiveImage` 由图集分支写、BGM 分支读，两者串行 await 在同一格里。
    改成并发（各占一格 MediaTask）的话 BGM 会读到 false 的中间值，这里就会多出一条语音 ——
    实况图已经把 BGM 烧进视频了，再发一遍是重复。
  */
  it('含实况图的图集不发背景音乐', async () => {
    mocks.parseWork.mockResolvedValue({
      data: {
        aweme_detail: {
          ...imageWorkResponse.data.aweme_detail,
          images: [
            { clip_type: 2, url_list: ['https://example.com/static-a.jpg', 'https://example.com/static-b.jpg', 'https://example.com/static-c.jpg'] },
            { clip_type: 4, url_list: ['https://example.com/live-1a.jpg', 'https://example.com/live-1b.jpg', 'https://example.com/live-1c.jpg'] }
          ]
        }
      }
    })

    await parseImageWork()

    expect(mocks.makeForwardMsg).toHaveBeenCalledTimes(1)
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
  })

  /*
    `modal_id=<id>` 形状的分享弹窗链接在 getid 里被硬编码成 `is_mp4: true`（getid.ts:105），
    图集走这条链时 `is_mp4` 与实际类型对不上。BGM 两处判据一旦回读 `is_mp4` 就会静默不发，
    所以下面两条钉的是「判据只认 isVideo」。
  */
  it('modal_id 链接把图集标成 is_mp4: true，BGM 照发', async () => {
    await parseImageWork({ is_mp4: true })

    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(mocks.uploadRecord).toHaveBeenCalledWith(
      expect.anything(),
      'https://example.com/bgm.mp3',
      0,
      false
    )
  })

  it('图集缓存等目录建好才去下载', async () => {
    mocks.config.app.removeCache = false
    // 关掉 BGM，免得它的 new Networks 混进顺序
    mocks.config.douyin.douyinTip = ['图集']
    mocks.mkdir.mockImplementation(async () => {
      mocks.order.push('mkdir:start')
      await new Promise(resolve => setTimeout(resolve, 0))
      mocks.order.push('mkdir:done')
      return true
    })

    try {
      await parseImageWork()

      expect(mocks.order.slice(0, 3)).toEqual(['mkdir:start', 'mkdir:done', 'networks'])
    } finally {
      // clearAllMocks 不清 mockImplementation，延时实现不能漏给后面的用例
      mocks.mkdir.mockReset()
    }
  })

  it('纯静态图集的缓存下载失败时整套图照常发', async () => {
    mocks.config.app.removeCache = false
    // 关掉 BGM：它的缓存失败本来就只记日志，留着会让下面的 loggerError 分不清是谁记的
    mocks.config.douyin.douyinTip = ['图集']

    // Networks 替身没有 getData，每张图的缓存下载都会抛 TypeError
    await parseImageWork()

    expect(mocks.makeForwardMsg).toHaveBeenCalledTimes(1)
    expect(mocks.loggerError).toHaveBeenNthCalledWith(1, expect.stringContaining('第 1 张缓存失败'), expect.any(TypeError))
  })

  it('modal_id 链接标成 is_mp4: true 时 BGM 缓存目录照建', async () => {
    // 只测缓存那一跳：图集支线同样会 mkdir，关掉它才能确认是 BGM 建的
    mocks.config.douyin.douyinTip = ['背景音乐']
    mocks.config.app.removeCache = false

    await parseImageWork({ is_mp4: true })

    expect(mocks.mkdir).toHaveBeenCalledWith('image title')
  })

  // 评论卡二维码也吃这条判据：按 is_mp4 走会去读图集没有的 video.play_addr，TypeError 冲进 comment 支线的 catch，整张卡不发
  it('modal_id 链接标成 is_mp4: true 时评论卡二维码仍是图文短链', async () => {
    await parseImageWork({ is_mp4: true })

    expect(mocks.render).toHaveBeenCalledWith(
      'douyin/comment',
      expect.objectContaining({ share_url: 'https://www.douyin.com/note/work-img' })
    )
  })
})

/*
  BGM 不经 downloadVideo，集中处的随机后缀管不到它。同毫秒撞名时后到的一方会接着别人的字节续写，
  先结束的一方还会在清理时删掉对方正在合成的 BGM。图集、合辑、推送三条入口都走这一处。
*/
describe('实况图 BGM 的临时文件名', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const buildWithBgm = () => buildDouyinWorkImageMessages([], {
    staticRule: { urlOrder: [0], skipWhenMissing: true, title: 'img' },
    liveFallbackRule: { urlOrder: [0], skipWhenMissing: true, title: 'img' },
    headers: {},
    imageHeaders: {},
    mergeMode: 'independent',
    bgmMusic: { play_url: { uri: 'https://example.com/bgm.mp3' } }
  })

  it('同一毫秒两次调用拿到两个不同的 BGM 路径，扩展名仍在末尾', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    mocks.downloadFile.mockImplementation(async (_url: string, options: { title: string }) => ({ filepath: `tmp/${options.title}`, totalBytes: 1 }))

    const first = await buildWithBgm()
    const second = await buildWithBgm()

    const titles = mocks.downloadFile.mock.calls.map(call => (call[1] as { title: string }).title)
    expect(titles).toHaveLength(2)
    for (const title of titles) expect(title).toMatch(/^Douyin_tmp_A_1700000000000_.+\.mp3$/)
    expect(titles[0]).not.toBe(titles[1])
    const bgmPaths = mocks.buildLivePhotoMessagesBatch.mock.calls.map(call => (call[1] as { bgmPath?: string }).bgmPath)
    expect(bgmPaths).toEqual([`tmp/${titles[0]}`, `tmp/${titles[1]}`])
    expect([...first.tempFiles, ...second.tempFiles].map(file => file.filepath)).toEqual(bgmPaths)
  })
})
