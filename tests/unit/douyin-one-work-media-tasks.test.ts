import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  burnDouyinDanmaku: vi.fn(),
  legacyBurnDanmaku: vi.fn(),
  douyinComments: vi.fn(),
  downloadFile: vi.fn(),
  downloadVideo: vi.fn(),
  parseWork: vi.fn(),
  fetchWorkComments: vi.fn(),
  fetchDanmakuList: vi.fn(),
  fetchEmojiList: vi.fn(),
  fetchUserProfile: vi.fn(),
  loggerError: vi.fn(),
  processImageUrl: vi.fn(),
  render: vi.fn(),
  renderWorkImage: vi.fn(),
  fetchShortUrl: vi.fn(),
  uploadFile: vi.fn(),
  config: {
    getConfig: vi.fn(() => ({ sendContent: ['info', 'comment', 'video'] })),
    app: {
      parseTip: false,
      removeCache: true,
      groupfilevalue: 100
    },
    cookies: { douyin: '' },
    douyin: {
      autoResolution: false,
      burnDanmaku: true,
      commentImageCollection: false,
      danmakuArea: 0.5,
      danmakuFontSize: 'medium',
      danmakuOpacity: 100,
      displayContent: ['cover'],
      douyinTip: [] as string[],
      // 出厂默认，与 config/default_config/douyin.yaml 一致
      douyinCdnProbe: true as unknown,
      numcomments: 1,
      realCommentCount: false,
      sendContent: ['info', 'comment', 'video'],
      sendHDrecord: true,
      videoCodec: 'h264',
      videoInfoMode: 'text',
      verticalMode: 'off'
    },
    upload: { filelimit: 100 } as { usefilelimit?: boolean, filelimit: number }
  }
}))

// 工厂是 async 的、并且引真实的 filename.js：它零依赖纯函数，塞个假的反而会和
// 真实清洗行为漂移（那套清洗是安全边界，见 utils/media/filename.ts 的说明）。
vi.mock('../../src/module/utils/index', async () => {
  const { sanitizeFilename, sanitizeFilenameSegment } = await import('../../src/module/utils/media/filename')
  // 超限文案用真实实现：它只拼字符串、上限由调用点传进来（不读 Config），用例拿它当期望值才钉得住用户看到的那句话
  const { formatVideoLimitMessage } = await import('../../src/module/utils/host/upload')

  class Base {
    e: Record<string, unknown>
    headers: Record<string, string> = {}
    amagi = {
      douyin: {
        parseWork: mocks.parseWork,
        fetchWorkComments: mocks.fetchWorkComments,
        fetchDanmakuList: mocks.fetchDanmakuList,
        fetchEmojiList: mocks.fetchEmojiList,
        fetchUserProfile: mocks.fetchUserProfile
      }
    }

    constructor (event: Record<string, unknown>) {
      this.e = event
    }
  }

  class Networks {
    async getLongLink (): Promise<string> {
      return 'https://example.com/video.mp4'
    }
  }

  return {
    sanitizeFilename,
    sanitizeFilenameSegment,
    Base,
    Common: {
      count: (value: unknown) => String(value ?? 0),
      convertTimestampToDateTime: () => '2026-08-18 12:00:00',
      getVideoFileSize: vi.fn(async () => 1),
      removeFile: vi.fn(async () => undefined),
      tempDri: { images: '', video: 'tmp/' }
    },
    Config: mocks.config,
    Networks,
    Render: mocks.render,
    UploadRecord: vi.fn(),
    baseHeaders: {},
    downloadFile: mocks.downloadFile,
    downloadVideo: mocks.downloadVideo,
    formatVideoLimitMessage,
    processImageUrl: mocks.processImageUrl,
    uploadFile: mocks.uploadFile,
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

// 取数走 Base 上的 amagi；裸 fetcher 只有短链签发（shared/share-url）在用，给成可计数的同一个 spy
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: new Proxy({}, { get: (_target, method) => method === 'fetchShortUrl' ? mocks.fetchShortUrl : vi.fn() }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/module/platform/douyin/parse/render', () => ({
  renderWorkImage: mocks.renderWorkImage
}))

vi.mock('../../src/module/platform/douyin/parse/danmaku', () => ({
  burnDouyinDanmaku: mocks.burnDouyinDanmaku
}))

vi.mock('../../src/module/platform/common/danmaku', () => ({
  burnDanmaku: mocks.legacyBurnDanmaku
}))

vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  // 批量入口的默认返回：results 为空 => 每张图都走普通图片回退分支。
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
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

// 三个判型走真实实现：shared/share-url 也引它们选二维码地址，写死返回值会让选址用例测不到判型边界
vi.mock('../../src/module/platform/douyin/work-type', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/module/platform/douyin/work-type')>()
  return {
    getDouyinWorkCoverUrl: vi.fn(() => 'https://example.com/cover.jpg'),
    isDouyinArticle: vi.fn(actual.isDouyinArticle),
    isDouyinImage: vi.fn(actual.isDouyinImage),
    isDouyinVideo: vi.fn(actual.isDouyinVideo),
    normalizeArticleImages: vi.fn(() => []),
    parseJsonSafely: vi.fn(() => ({}))
  }
})

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: vi.fn() }
}))

vi.mock('@karinjs/md-html', () => ({
  markdown: vi.fn((value: string) => value)
}))

import { DouYin } from '../../src/module/platform/douyin/parse/douyin'
import { Common } from '../../src/module/utils/index'
import { formatVideoLimitMessage } from '../../src/module/utils/host/upload'
import { PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS } from '../../src/module/utils/parse/media-tasks'
import hostCommon from '../../src/runtime/common'
import { currentRiskChallengeHandler, runWithRiskChallengeHandler } from '../../src/module/utils/amagi/soft-error'

/**
 * 适配器汇报发送成功的形状（见 tests/unit/upload-send-result.test.ts）。
 *
 * 不能让 reply 返回 undefined：宿主 loader 把发送异常吞成 `{ error: [err] }`
 * （TRSS-Yunzai fa0a404，lib/plugins/loader.js:492-496），所以解析侧的产出判据是 `wasMessageSent(result)`
 * 而不是「reply 调过了」。下面每条用例都要求评论卡真到用户手上，替身得照实汇报。
 */
const sentOk = (): Record<string, unknown> => ({ message_id: ['msg-1'], data: [{ id: 'msg-1' }], error: [] })

const workResponse = {
  data: {
    aweme_detail: {
      author: {
        avatar_larger: { url_list: ['https://example.com/avatar.jpg'] },
        avatar_thumb: { url_list: ['https://example.com/avatar.jpg'] },
        nickname: 'tester',
        sec_uid: 'sec-1',
        short_id: 'tester'
      },
      aweme_id: 'work-1',
      create_time: 1_700_000_000,
      desc: 'video description',
      preview_title: 'video title',
      region: 'CN',
      share_url: 'https://www.douyin.com/video/work-1',
      statistics: {
        collect_count: 1,
        comment_count: 2,
        digg_count: 3,
        share_count: 4
      },
      suggest_words: {
        suggest_words: [
          { scene: 'comment_top_rec', words: [{ word: '相关搜索一' }, { word: '相关搜索二' }] },
          { scene: 'search_bar_rec', words: [{ word: '不该出现在评论图里' }] }
        ]
      },
      video: {
        bit_rate: [{
          FPS: 60,
          format: 'mp4',
          play_addr: {
            data_size: 1024,
            height: 1920,
            url_list: ['https://example.com/video.mp4'],
            width: 1080
          }
        }],
        cover: { url_list: ['https://example.com/cover.jpg'] },
        duration: 10_000,
        height: 1920,
        play_addr: {
          data_size: 1024,
          uri: 'video-uri',
          url_list: ['https://example.com/video.mp4']
        },
        play_addr_h264: {
          data_size: 1024,
          uri: 'video-uri',
          url_list: [
            'https://example.com/video.mp4',
            'https://example.com/video.mp4',
            'https://example.com/video.mp4'
          ]
        },
        ratio: '1080p',
        width: 1080
      }
    }
  }
}

const emojiResponse = {
  data: {
    emoji_list: [{
      display_name: '[笑哭]',
      emoji_url: { url_list: ['https://example.com/laugh.png'] }
    }]
  }
}

const danmakuList = [{
  danmaku_id: 'dm-1',
  digg_count: 8,
  offset_time: 1000,
  text: '开场[笑哭]'
}]

describe('Douyin one_work media tasks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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

    mocks.config.getConfig.mockReturnValue({ sendContent: mocks.config.douyin.sendContent })
    mocks.config.douyin.sendContent = ['info', 'comment', 'video']
    mocks.config.douyin.commentImageCollection = false
    mocks.config.douyin.realCommentCount = false
    mocks.config.douyin.douyinCdnProbe = true
    mocks.parseWork.mockResolvedValue(workResponse)
    mocks.fetchWorkComments.mockResolvedValue({ data: { comments: [] } })
    mocks.fetchDanmakuList.mockResolvedValue({ data: { danmaku_list: danmakuList } })
    mocks.fetchEmojiList.mockResolvedValue(emojiResponse)
    mocks.downloadFile.mockResolvedValue({ filepath: 'tmp/input.mp4' })
    mocks.downloadVideo.mockResolvedValue(undefined)
    mocks.processImageUrl.mockResolvedValue('processed-cover')
    mocks.render.mockResolvedValue('rendered-comment')
    mocks.douyinComments.mockResolvedValue({
      CommentsData: [{ id: 1, nickname: 'commenter', text: { nodes: [] }, create_time: 1_700_000_000, digg_count: 3, ip_label: '未知', userimageurl: '' }],
      image_url: []
    })
    mocks.burnDouyinDanmaku.mockResolvedValue(false)
    mocks.legacyBurnDanmaku.mockResolvedValue(false)
    mocks.config.upload = { filelimit: 100 }
    mocks.config.douyin.videoInfoMode = 'text'
    mocks.renderWorkImage.mockResolvedValue([])
    // 默认签发失败，二维码回退原链接
    mocks.fetchShortUrl.mockRejectedValue(new Error('短链签发失败'))
  })

  it('详情图与评论图都要二维码时，同一次解析只签发一次短链，两张图拿到同一个值', async () => {
    mocks.config.douyin.videoInfoMode = 'image'
    mocks.renderWorkImage.mockResolvedValue(['rendered-work'])
    mocks.fetchShortUrl.mockResolvedValue({ data: { data: 'https://v.douyin.com/once/' } })
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(mocks.fetchShortUrl).toHaveBeenCalledExactlyOnceWith({ target: 'https://aweme.snssdk.com/aweme/v1/play/?video_id=video-uri' }, { timeout: 5000 })
    expect(mocks.renderWorkImage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ shareLink: 'https://v.douyin.com/once/' }))
    const commentCall = mocks.render.mock.calls.find(([route]) => route === 'douyin/comment')
    expect(commentCall?.[1]).toMatchObject({ share_url: 'https://v.douyin.com/once/' })
  })

  // 非视频作品的二维码地址与推送侧同一套边界：判不出类型且无图的作品落到作品页，不能错落到 /note/
  const nonVideoShareCases: Array<{ name: string, detail: Record<string, unknown>, target: string }> = [
    {
      name: '图文 → /note/',
      detail: { aweme_type: 68, video: undefined, images: [{ url_list: ['https://example.com/1.jpg'] }] },
      target: 'https://www.douyin.com/note/work-1'
    },
    {
      name: '文章 → /article/',
      detail: { aweme_type: 163, video: undefined, article_info: {} },
      target: 'https://www.douyin.com/article/work-1'
    },
    {
      name: '判不出类型且无图 → /video/ 作品页',
      detail: { aweme_type: 9999, video: undefined },
      target: 'https://www.douyin.com/video/work-1'
    }
  ]
  for (const { name, detail, target } of nonVideoShareCases) {
    it(`评论图二维码选址：${name}`, async () => {
      mocks.config.douyin.sendContent = ['comment']
      mocks.config.getConfig.mockReturnValue({ sendContent: mocks.config.douyin.sendContent })
      mocks.parseWork.mockResolvedValueOnce({ data: { aweme_detail: { ...workResponse.data.aweme_detail, ...detail } } })
      const parser = new DouYin(
        { reply: vi.fn().mockResolvedValue(sentOk()) },
        { type: 'one_work', aweme_id: 'work-1', is_mp4: false },
        {}
      )

      await parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: false })

      expect(mocks.fetchShortUrl).toHaveBeenCalledOnce()
      expect(mocks.fetchShortUrl.mock.calls[0]?.[0]).toEqual({ target })
    })
  }

  it('shares one emoji lookup between danmaku burning and comment rendering, then uploads the already downloaded original when burning fails', async () => {
    const reply = vi.fn().mockResolvedValue(sentOk())
    const parser = new DouYin({ reply }, { type: 'one_work', aweme_id: 'work-1', is_mp4: true }, { forceBurnDanmaku: true })

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(mocks.burnDouyinDanmaku).toHaveBeenCalledOnce()
    expect(mocks.legacyBurnDanmaku).not.toHaveBeenCalled()
    expect(mocks.uploadFile).toHaveBeenCalledOnce()
    expect(mocks.uploadFile.mock.calls[0]?.[1]).toMatchObject({ filepath: 'tmp/input.mp4', totalBytes: 1 })
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    // 原片交给 uploadFile 收尾，这里删了它就上传不出去
    expect(vi.mocked(Common.removeFile)).not.toHaveBeenCalledWith('tmp/input.mp4', true)

    expect(mocks.fetchEmojiList).toHaveBeenCalledOnce()

    const burnOptions = mocks.burnDouyinDanmaku.mock.calls[0]?.[3] as { emojiList?: unknown }
    expect(burnOptions.emojiList).toEqual([
      { name: '[笑哭]', url: 'https://example.com/laugh.png' }
    ])
    expect(mocks.douyinComments.mock.calls[0]?.[1]).toBe(burnOptions.emojiList)
  })

  it('烧录失败且本地原片超过 filelimit：就地回超限文案并结束，不回落 downloadVideo、不上传，两个临时文件都删掉', async () => {
    mocks.config.upload = { usefilelimit: true, filelimit: 100 }
    vi.mocked(Common.getVideoFileSize).mockResolvedValueOnce(300)
    const reply = vi.fn().mockResolvedValue(sentOk())
    const parser = new DouYin({ reply }, { type: 'one_work', aweme_id: 'work-1', is_mp4: true }, { forceBurnDanmaku: true })

    await parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })

    expect(mocks.uploadFile).not.toHaveBeenCalled()
    // 体积已经量出来了，再回落一次会重下一遍，探不到体积时 uploadFile 还会把超限文件发出去
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(formatVideoLimitMessage('video title', '300.00', 100))
    expect(vi.mocked(Common.removeFile)).toHaveBeenCalledWith('tmp/input.mp4', true)
    expect(vi.mocked(Common.removeFile)).toHaveBeenCalledWith(expect.stringMatching(/Douyin_Danmaku_/), true)
  })

  it.each([
    // 100.4 取整得 100，不超限
    { size: 100.4, uploads: 1, overLimit: false },
    // toFixed(2) 先进位成 '101.00' 再取整得 101，与 downloadVideo 的口径一致，判超限
    { size: 100.996, uploads: 0, overLimit: true }
  ])('filelimit 取整边界：本地原片 $size MB 时上传 $uploads 次，超限就地回话且不回落 downloadVideo', async ({ size, uploads, overLimit }) => {
    mocks.config.upload = { usefilelimit: true, filelimit: 100 }
    vi.mocked(Common.getVideoFileSize).mockResolvedValueOnce(size)
    const reply = vi.fn().mockResolvedValue(sentOk())
    const parser = new DouYin({ reply }, { type: 'one_work', aweme_id: 'work-1', is_mp4: true }, { forceBurnDanmaku: true })

    await parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })

    expect(mocks.uploadFile).toHaveBeenCalledTimes(uploads)
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    if (overLimit) expect(reply).toHaveBeenCalledWith(formatVideoLimitMessage('video title', '101.00', 100))
    else expect(reply).not.toHaveBeenCalledWith(expect.stringContaining('超出最大限制'))
  })

  it('烧录截止线从视频支线起点算：起点 + 180 秒 - 留给上传的 60 秒，并带上守卫的 signal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(1_000_000)
      const parser = new DouYin({ reply: vi.fn().mockResolvedValue(sentOk()) }, { type: 'one_work', aweme_id: 'work-1', is_mp4: true }, { forceBurnDanmaku: true })
      await parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })
    } finally {
      vi.useRealTimers()
    }

    const burnOptions = mocks.burnDouyinDanmaku.mock.calls[0]?.[3] as { deadlineMs?: unknown, signal?: unknown, onBudgetStop?: unknown }
    expect(burnOptions.deadlineMs).toBe(1_000_000 + 120_000)
    expect(burnOptions.signal).toBeInstanceOf(AbortSignal)
    expect(burnOptions.onBudgetStop).toBeTypeOf('function')
  })

  // 截止线只在支线起点算一次：跟着取弹幕（最长等 110 秒）往后推的话，烧录就不会被截止线 kill，而是被守卫 180 秒外部 abort
  it('取弹幕耗时之后传进烧录的 deadlineMs 仍是起点算出的那一刻', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(1_000_000)
      mocks.fetchDanmakuList.mockImplementationOnce(async () => {
        vi.setSystemTime(1_050_000)
        return { data: { danmaku_list: danmakuList } }
      })
      const parser = new DouYin({ reply: vi.fn().mockResolvedValue(sentOk()) }, { type: 'one_work', aweme_id: 'work-1', is_mp4: true }, { forceBurnDanmaku: true })
      await parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })
    } finally {
      vi.useRealTimers()
    }

    const burnOptions = mocks.burnDouyinDanmaku.mock.calls[0]?.[3] as { deadlineMs?: unknown }
    expect(burnOptions.deadlineMs).toBe(1_120_000)
  })

  it.each([
    { reason: 'killed', text: '弹幕烧录超时，改发原视频' },
    { reason: 'over-budget', text: '预计来不及烧完弹幕，改发原视频' }
  ])('强制 #弹幕解析 时烧录因 $reason 停下：先回「$text」，再上传本地原片', async ({ reason, text }) => {
    mocks.burnDouyinDanmaku.mockImplementationOnce(async (_video: string, _list: unknown, _output: string, options: { onBudgetStop?: (reason: string) => unknown }) => {
      await options.onBudgetStop?.(reason)
      return false
    })
    const reply = vi.fn().mockResolvedValue(sentOk())
    const parser = new DouYin({ reply }, { type: 'one_work', aweme_id: 'work-1', is_mp4: true }, { forceBurnDanmaku: true })

    await parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })

    expect(reply.mock.calls.filter(([message]) => message === text)).toHaveLength(1)
    const replyOrder = reply.mock.invocationCallOrder[reply.mock.calls.findIndex(([message]) => message === text)]
    expect(mocks.uploadFile).toHaveBeenCalledOnce()
    expect(replyOrder).toBeLessThan(mocks.uploadFile.mock.invocationCallOrder[0] ?? 0)
  })

  it('只开 Config.douyin.burnDanmaku、不强制时烧录被 kill：不回超时那句，只照常发本地原片', async () => {
    mocks.burnDouyinDanmaku.mockImplementationOnce(async (_video: string, _list: unknown, _output: string, options: { onBudgetStop?: (reason: string) => unknown }) => {
      await options.onBudgetStop?.('killed')
      return false
    })
    const reply = vi.fn().mockResolvedValue(sentOk())
    const parser = new DouYin({ reply }, { type: 'one_work', aweme_id: 'work-1', is_mp4: true }, {})

    await parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })

    expect(mocks.burnDouyinDanmaku).toHaveBeenCalledOnce()
    expect(reply).not.toHaveBeenCalledWith('弹幕烧录超时，改发原视频')
    expect(mocks.uploadFile).toHaveBeenCalledOnce()
  })

  it('表情列表不走风控验证：外层装了处理器，取表情时读到的是 undefined', async () => {
    let seen: unknown = 'not-run'
    mocks.fetchEmojiList.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return emojiResponse
    })
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await runWithRiskChallengeHandler(async () => true, () => parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true }))

    expect(seen).toBeUndefined()
  })

  it('信息图取作者主页不走风控验证：外层装了处理器，取数时读到的是 undefined', async () => {
    mocks.config.douyin.videoInfoMode = 'image'
    let seen: unknown = 'not-run'
    mocks.fetchUserProfile.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: { user: { nickname: 'tester', sec_uid: 'sec-1' } } }
    })
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await runWithRiskChallengeHandler(async () => true, () => parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true }))

    expect(mocks.fetchUserProfile).toHaveBeenCalledOnce()
    expect(seen).toBeUndefined()
  })

  it('烧弹幕前取弹幕不走风控验证：外层装了处理器，取数时读到的是 undefined', async () => {
    let seen: unknown = 'not-run'
    mocks.fetchDanmakuList.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: { danmaku_list: danmakuList } }
    })
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      { forceBurnDanmaku: true }
    )

    await runWithRiskChallengeHandler(async () => true, () => parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true }))

    expect(mocks.fetchDanmakuList).toHaveBeenCalledOnce()
    expect(seen).toBeUndefined()
  })

  it('评论接口是主请求，照旧带处理器，撞风控能过码', async () => {
    let seen: unknown = 'not-run'
    mocks.fetchWorkComments.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: { comments: [] } }
    })
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await runWithRiskChallengeHandler(async () => true, () => parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true }))

    expect(mocks.fetchWorkComments).toHaveBeenCalledOnce()
    expect(seen).toBeTypeOf('function')
  })

  it('falls back to the original video when the danmaku burner throws', async () => {
    mocks.burnDouyinDanmaku.mockRejectedValueOnce(new Error('ffmpeg failed'))
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      { forceBurnDanmaku: true }
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(mocks.downloadVideo).toHaveBeenCalledOnce()
  })

  it('falls back to the original video when uploading the burned result throws', async () => {
    mocks.burnDouyinDanmaku.mockResolvedValueOnce(true)
    mocks.uploadFile.mockRejectedValueOnce(new Error('upload failed'))
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      { forceBurnDanmaku: true }
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(mocks.downloadVideo).toHaveBeenCalledOnce()
  })

  it('falls back to the original video when the temporary burn download throws', async () => {
    mocks.downloadFile.mockRejectedValueOnce(new Error('temporary download failed'))
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      { forceBurnDanmaku: true }
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(mocks.downloadVideo).toHaveBeenCalledOnce()
  })

  /**
   * 回归：远程 preview 上 `douyin/comment` SSR 崩溃。
   *
   * 实测复刻旧 payload 定位到的崩溃点是**缺 `Statistics`**：`VideoInfoHeader` 直接读
   * `props.Statistics.digg_count`（Comment.tsx:147），拿 undefined 解属性当场抛，
   * 渲染器如实返回 success=false，整张评论图出不来。
   *
   * 顺带修掉的第二个毛病是 `CommentsData` 的 `{ jsonArray }` 包装：它不抛，
   * `undefined > 0` 走「暂无评论数据」分支，静默出一张空图 —— 比崩溃更难发现。
   *
   * 这条把契约里的必填字段全钉住，少传一个就红。
   */
  it('sends the douyin/comment template every field its contract requires', async () => {
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    const commentCall = mocks.render.mock.calls.find(([route]) => route === 'douyin/comment')
    expect(commentCall).toBeDefined()
    const payload = commentCall![1] as Record<string, unknown>

    // 扁平数组，不是包装对象 —— 就是这一处让模板炸掉的
    expect(Array.isArray(payload.CommentsData)).toBe(true)
    expect(payload.CommentsData).toHaveLength(1)
    expect(payload).not.toHaveProperty('jsonArray')
    // 契约里没有 Title，旧实现却在传
    expect(payload).not.toHaveProperty('Title')

    expect(payload.Statistics).toEqual({
      digg_count: 3,
      comment_count: 2,
      share_count: 4,
      collect_count: 1
    })
    expect(payload.Region).toBe('CN')
    expect(payload.Author).toBe('tester')
    expect(payload.AuthorAvatar).toBe('https://example.com/avatar.jpg')
    expect(payload.CreateTime).toBe(1_700_000_000)
    expect(payload.Resolution).toBe('1080 x 1920')
    expect(payload.maxDepth).toBe(6)
    // 只收评论区顶部那一组，search_bar_rec 不该混进来
    expect(payload.suggestWrod).toEqual(['相关搜索一', '相关搜索二'])
  })

  it('forwards collected comment images before replying with the comment image', async () => {
    mocks.config.douyin.commentImageCollection = true
    mocks.douyinComments.mockResolvedValueOnce({
      CommentsData: [{ id: 1, nickname: 'commenter', text: { nodes: [] }, create_time: 1_700_000_000, digg_count: 3, ip_label: '未知', userimageurl: '' }],
      image_url: ['https://example.com/comment-image.jpg', 'base64://AAAA']
    })
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    const forwarded = vi.mocked(hostCommon.makeForwardMsg).mock.calls
      .find(([, , title]) => title === '评论图片收集')
    expect(forwarded).toBeDefined()
    expect(forwarded![1]).toHaveLength(2)
  })

  /**
   * 回归：评论解析失败挡住视频发送。
   *
   * 「评论数据」的取数原来是 fan-out 之前的裸 await，narrowApiResponse 对接口挂掉、
   * 超时、返回非对象三种情况一律当场抛 —— 抛在 runMediaTasks 之前，
   * 于是 allSettled 的容错压根没机会生效，视频和海报跟着一起没了。
   *
   * 下面三条分别钉住：接口 reject、接口返回非对象、以及闸门关掉时压根不该发这个请求。
   */
  it('still sends the video when the comments API rejects', async () => {
    mocks.fetchWorkComments.mockRejectedValue(new Error('comments endpoint down'))
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    // 视频支线照跑完
    expect(mocks.uploadFile).toHaveBeenCalledOnce()
    // 评论图没渲染，但失败被记成「评论支线」而不是把整条解析带走
    expect(mocks.render.mock.calls.find(([route]) => route === 'douyin/comment')).toBeUndefined()
    expect(
      mocks.loggerError.mock.calls.some(([message]) => String(message).includes('评论图渲染与发送'))
    ).toBe(true)
  })

  it('still sends the video when the comments API returns a non-object', async () => {
    // narrowApiResponse 的 isRecord 判据落空 => 抛「评论数据返回格式异常」
    mocks.fetchWorkComments.mockResolvedValue(null)
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(mocks.uploadFile).toHaveBeenCalledOnce()
    expect(mocks.douyinComments).not.toHaveBeenCalled()
  })

  it('never requests comments data when the comment gate is off', async () => {
    mocks.config.douyin.sendContent = ['info', 'video']
    mocks.config.getConfig.mockReturnValue({ sendContent: mocks.config.douyin.sendContent })
    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()) },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    // 用户把评论图关掉了，取数就该一次都不发（原来照发，还能炸掉整条解析）
    expect(mocks.fetchWorkComments).not.toHaveBeenCalled()
    expect(mocks.uploadFile).toHaveBeenCalledOnce()
  })

  describe('douyinCdnProbe 开关', () => {
    // 烧弹幕先 downloadFile 下原片、烧录抛错再回落 downloadVideo，所以一次解析同时压到两个调用点
    const runBothDownloads = async (): Promise<void> => {
      mocks.burnDouyinDanmaku.mockRejectedValueOnce(new Error('ffmpeg failed'))
      const parser = new DouYin(
        { reply: vi.fn().mockResolvedValue(sentOk()) },
        { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
        { forceBurnDanmaku: true }
      )

      await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })
      expect(mocks.downloadFile).toHaveBeenCalledOnce()
      expect(mocks.downloadVideo).toHaveBeenCalledOnce()
    }

    it('开着时原视频与烧弹幕两条下载都带 probeCdn: true', async () => {
      await runBothDownloads()

      expect(mocks.downloadFile.mock.calls[0]?.[1]).toMatchObject({ probeCdn: true })
      expect(mocks.downloadVideo.mock.calls[0]?.[1]).toMatchObject({ probeCdn: true })
    })

    it('关掉时两条下载都带 probeCdn: false', async () => {
      mocks.config.douyin.douyinCdnProbe = false

      await runBothDownloads()

      expect(mocks.downloadFile.mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
      expect(mocks.downloadVideo.mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
    })

    it('键缺失时不测速 —— 默认值写在 yaml 里，读取侧只认布尔真值', async () => {
      mocks.config.douyin.douyinCdnProbe = undefined

      await runBothDownloads()

      expect(mocks.downloadFile.mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
      expect(mocks.downloadVideo.mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
    })

    // 读的是 `=== true`，所以 YAML 里被写成字符串 'true' 之类的脏值不会被当成开启
    it('只认布尔真值，字符串不算开', async () => {
      mocks.config.douyin.douyinCdnProbe = 'true'

      await runBothDownloads()

      expect(mocks.downloadFile.mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
      expect(mocks.downloadVideo.mock.calls[0]?.[1]).toMatchObject({ probeCdn: false })
    })
  })

  // 端点只接受正整数，0.5 应在建评论支线前挡掉，避免仅勾评论图时因 PARAM_INVALID 出错误卡
  describe('评论条数取整', () => {
    const parseCommentOnly = async (numcomment: number): Promise<unknown> => {
      mocks.config.douyin.sendContent = ['comment']
      mocks.config.getConfig.mockReturnValue({ sendContent: mocks.config.douyin.sendContent })
      Object.assign(mocks.config.douyin, { numcomment })
      try {
        const parser = new DouYin(
          { reply: vi.fn().mockResolvedValue(sentOk()) },
          { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
          {}
        )
        return await parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })
      } finally {
        // 外层 beforeEach 只重置旧键 numcomments，新键不删会漏进别的用例
        Reflect.deleteProperty(mocks.config.douyin, 'numcomment')
      }
    }

    it('0.5 → 不调评论接口，只勾评论图时判为未产出', async () => {
      await expect(parseCommentOnly(0.5)).resolves.toMatchObject({ outcome: 'unresolved' })

      expect(mocks.fetchWorkComments).not.toHaveBeenCalled()
      expect(mocks.render).not.toHaveBeenCalled()
    })

    it('2.7 → 接口收到 2', async () => {
      await parseCommentOnly(2.7)

      expect(mocks.fetchWorkComments).toHaveBeenCalledWith(
        { aweme_id: 'work-1', number: 2 },
        expect.anything()
      )
    })
  })

  // 守卫判超时之后 abort 的 signal 要到下载层；替身下载故意等超时之后才回，摆出「刚下完就超时」那段窗口
  it('视频支线超时：下载收到已 abort 的 signal，晚到的原片不再上传，也不回落去下原视频', async () => {
    mocks.burnDouyinDanmaku.mockResolvedValue(true)
    let finishDownload: () => void = () => {}
    let downloadSignal: unknown
    mocks.downloadFile.mockImplementation(async (_url: string, options: { signal?: AbortSignal }) => {
      downloadSignal = options.signal
      await new Promise<void>(resolve => { finishDownload = resolve })
      return { filepath: 'tmp/input.mp4' }
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const parser = new DouYin(
        { reply: vi.fn().mockResolvedValue(sentOk()) },
        { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
        { forceBurnDanmaku: true }
      )
      const execution = parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })
      await vi.waitFor(() => expect(mocks.downloadFile).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS)
      await execution
    } finally {
      vi.useRealTimers()
    }

    expect(downloadSignal).toBeInstanceOf(AbortSignal)
    expect((downloadSignal as AbortSignal).aborted).toBe(true)

    finishDownload()
    // 烧好的结果文件与原片一起删掉，和 HEAD「烧录失败」那条路的清理一致
    await vi.waitFor(() => expect(vi.mocked(Common.removeFile)).toHaveBeenCalledWith(expect.stringMatching(/Douyin_Danmaku_/), true))
    await new Promise(resolve => setImmediate(resolve))

    expect(mocks.uploadFile).not.toHaveBeenCalled()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(vi.mocked(Common.removeFile)).toHaveBeenCalledWith('tmp/input.mp4', true)
    expect(mocks.loggerError.mock.calls.filter(([message]) => String(message).includes('视频下载、弹幕烧录与发送任务失败'))).toHaveLength(1)
  })

  // 守卫 abort 打断烧录时 runBudgetedBurn 回 false，走的是「烧录失败、复用本地原片」那一支，守卫已判失败就不能再发
  it('视频支线超时打断烧录（烧录回 false）：本地原片不上传、不回落下原视频，原片照样删掉', async () => {
    mocks.burnDouyinDanmaku.mockImplementationOnce(async (_video: string, _list: unknown, _output: string, options: { signal?: AbortSignal }) => {
      const signal = options.signal
      if (!signal) throw new Error('烧录没收到 signal')
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      return false
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const parser = new DouYin(
        { reply: vi.fn().mockResolvedValue(sentOk()) },
        { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
        { forceBurnDanmaku: true }
      )
      const execution = parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })
      await vi.waitFor(() => expect(mocks.burnDouyinDanmaku).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS)
      await execution
    } finally {
      vi.useRealTimers()
    }
    // 守卫判完失败后支线还在收尾，剩下的全是微任务，一个 setImmediate 就排干
    await new Promise(resolve => setImmediate(resolve))

    expect(mocks.uploadFile).not.toHaveBeenCalled()
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(vi.mocked(Common.removeFile)).toHaveBeenCalledWith('tmp/input.mp4', true)
  })

  // 构建中途抛错时 buildDouyinWorkImageMessages 没有返回值，半截 BGM 只能靠写入前登记进 sink 的那条路径删
  it('图集 BGM 下载中途抛错：写入前登记的 BGM 路径照样被删掉', async () => {
    const { isDouyinVideo } = await import('../../src/module/platform/douyin/work-type')
    vi.mocked(isDouyinVideo).mockReturnValueOnce(false)
    mocks.config.douyin.sendContent = ['image']
    mocks.config.getConfig.mockReturnValue({ sendContent: mocks.config.douyin.sendContent })
    // 图集支线只认旧键 douyinTip（hasDouyinContent('image') 没传新键）
    mocks.config.douyin.douyinTip = ['image']
    mocks.parseWork.mockResolvedValueOnce({
      data: {
        aweme_detail: {
          ...workResponse.data.aweme_detail,
          is_slides: false,
          images: [{ clip_type: 4, url_list: ['https://example.com/live.jpg'] }],
          music: { play_url: { uri: 'https://example.com/bgm.mp3' } }
        }
      }
    })
    mocks.downloadFile.mockRejectedValueOnce(new Error('bgm download interrupted'))

    try {
      const parser = new DouYin(
        { reply: vi.fn().mockResolvedValue(sentOk()) },
        { type: 'one_work', aweme_id: 'work-1', is_mp4: false },
        {}
      )
      await parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: false }).catch(() => undefined)

      expect(mocks.downloadFile).toHaveBeenCalledWith('https://example.com/bgm.mp3', expect.anything())
      expect(vi.mocked(Common.removeFile)).toHaveBeenCalledWith(expect.stringMatching(/Douyin_tmp_A_\d+_.+\.mp3$/), true)
    } finally {
      // clearAllMocks 不清排队的 once 实现，没被消费的那条会漏进下一个用例
      mocks.downloadFile.mockReset()
      mocks.config.douyin.douyinTip = []
    }
  })

  // 替身照真实 downloadFile 的形状：被取消就抛 signal.reason
  it('视频支线超时：被取消的烧弹幕下载不再打「将发送原视频」，失败只由守卫记一条', async () => {
    mocks.downloadFile.mockImplementation(async (_url: string, options: { signal?: AbortSignal }) => {
      const signal = options.signal
      if (!signal) throw new Error('烧弹幕下载没收到 signal')
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      throw signal.reason
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const parser = new DouYin(
        { reply: vi.fn().mockResolvedValue(sentOk()) },
        { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
        { forceBurnDanmaku: true }
      )
      const execution = parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })
      await vi.waitFor(() => expect(mocks.downloadFile).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS)
      await execution
    } finally {
      vi.useRealTimers()
    }
    // 守卫判完失败后支线还在收尾，剩下的全是微任务，一个 setImmediate 就排干
    await new Promise(resolve => setImmediate(resolve))

    expect(vi.mocked(logger.warn).mock.calls.filter(([message]) => String(message).includes('将发送原视频'))).toEqual([])
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.uploadFile).not.toHaveBeenCalled()
    expect(mocks.loggerError.mock.calls.filter(([message]) => String(message).includes('视频下载、弹幕烧录与发送任务失败'))).toHaveLength(1)
  })
})
