import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { format } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  burnDouyinDanmaku: vi.fn(),
  legacyBurnDanmaku: vi.fn(),
  douyinComments: vi.fn(),
  downloadFile: vi.fn(),
  downloadVideo: vi.fn(),
  parseWork: vi.fn(),
  fetchWorkComments: vi.fn(),
  fetchCommentReplies: vi.fn(),
  fetchDanmakuList: vi.fn(),
  fetchEmojiList: vi.fn(),
  fetchUserProfile: vi.fn(),
  getData: vi.fn(),
  getHeaders: vi.fn(),
  request: vi.fn(),
  convert: vi.fn(),
  loggerError: vi.fn(),
  processImageUrl: vi.fn(),
  render: vi.fn(),
  renderWorkImage: vi.fn(),
  fetchShortUrl: vi.fn(),
  uploadFile: vi.fn(),
  uploadRecord: vi.fn(),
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
      subCommentLimit: 3,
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
vi.mock('../../src/module/utils/host/Base', () => {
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
  return {
    Base
  }
})
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: () => '2026-08-18 12:00:00',
    getVideoFileSize: vi.fn(async () => 1),
    mkdir: vi.fn(async () => true),
    registerVideoPreview: vi.fn(() => undefined),
    removeFile: vi.fn(async () => undefined),
    tempDri: { images: '', video: 'tmp/' }
  }
}))
vi.mock('../../src/module/utils/Network/index', () => {
  class Networks {
    getData = mocks.getData
    getHeaders = mocks.getHeaders
    request = mocks.request

    async getLongLink (): Promise<string> {
      return 'https://example.com/video.mp4'
    }
  }
  return {
    Networks,
    baseHeaders: {}
  }
})
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.render }))
vi.mock('../../src/module/utils/media/UploadRecord', () => ({ default: mocks.uploadRecord }))
vi.mock('../../src/module/utils/host/upload', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/module/utils/host/upload')>()),
  downloadFile: mocks.downloadFile,
  downloadVideo: mocks.downloadVideo,
  uploadFile: mocks.uploadFile
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: mocks.processImageUrl }))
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

// 主评论取数走 Base；裸 fetcher 的短链和回复保留稳定 spy，便于观察真实解析链
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: new Proxy({}, {
    get: (_target, method) => {
      if (method === 'fetchShortUrl') return mocks.fetchShortUrl
      if (method === 'fetchCommentReplies') return mocks.fetchCommentReplies
      return vi.fn()
    }
  }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: mocks.config, resolveProxy: () => false }))
vi.mock('heic-convert', () => ({ default: mocks.convert }))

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
    getDouyinLiveVideoUrl: actual.getDouyinLiveVideoUrl,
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
import * as oneWork from '../../src/module/platform/douyin/parse/one-work'
import { buildLivePhotoMessagesBatch as buildGalleryBatch, buildLivePhotoTipMessage } from '../../src/module/platform/common/live-photo'
import Common from '../../src/module/utils/host/Common'
import { formatVideoLimitMessage } from '../../src/module/utils/host/upload'
import { PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS } from '../../src/module/utils/parse/media-tasks'
import * as mediaTaskModule from '../../src/module/utils/parse/media-tasks'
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

const commentEvent = (reply: ReturnType<typeof vi.fn>, deliver: () => Promise<unknown>) => {
  const adapter = {
    id: 'QQ',
    name: 'Milky',
    makeForwardMsg: (nodes: Array<{ user_id: number, nickname: string, message: { file: string } }>) => [{
      type: 'forward',
      data: {
        messages: nodes.map(node => ({ user_id: Number(node.user_id), sender_name: node.nickname, segments: [{ type: 'image', data: { uri: node.message.file } }] }))
      }
    }]
  }
  const sendApi = vi.fn(async (action: string, _params: unknown) => action === 'get_impl_info'
    ? { status: 'ok', retcode: 0, data: { milky_version: '1.2' } }
    : await deliver())
  return {
    reply,
    isGroup: true,
    message_type: 'group',
    group_id: 404,
    user_id: 303,
    self_id: 202,
    sender: { user_id: 303, nickname: '读者' },
    bot: { uin: 202, nickname: '机器人', adapter, sendApi }
  }
}

const collectionOk = { status: 'ok', retcode: 0, data: { message_seq: 17, time: 1 } }

const icqqCommentEvent = (reply: ReturnType<typeof vi.fn>) => {
  const sdk = { uin: 205, nickname: '评论机器人' }
  const raw = { c: sdk, user_id: 303, makeForwardMsg: vi.fn(), sendMsg: vi.fn() }
  const card = {
    type: 'json',
    data: {
      app: 'com.tencent.multimsg',
      view: 'contact',
      prompt: '原提示',
      desc: '原描述',
      meta: { detail: { resid: 'res-comment-13', uniseq: 'seq-comment-28', source: '原标题', news: [{ text: '原预览' }], summary: '原摘要' } }
    }
  }
  raw.makeForwardMsg.mockResolvedValue(card)
  vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file }) })
  return {
    reply,
    message_type: 'private',
    sub_type: 'friend',
    isPrivate: true,
    user_id: 303,
    self_id: 205,
    sender: { user_id: 303, nickname: '读者' },
    bot: { ...sdk, sdk, adapter: { id: 'QQ', name: 'ICQQ' }, sendApi: vi.fn() },
    friend: { raw, sendMsg: vi.fn() }
  }
}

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
    mocks.fetchCommentReplies.mockReset().mockResolvedValue({ data: { comments: [] } })
    mocks.getHeaders.mockReset().mockResolvedValue({ 'content-type': 'image/jpeg' })
    mocks.request.mockReset().mockResolvedValue({ data: Buffer.from('heic') })
    mocks.convert.mockReset().mockResolvedValue(Buffer.from('jpeg'))
    mocks.fetchDanmakuList.mockResolvedValue({ data: { danmaku_list: danmakuList } })
    mocks.fetchEmojiList.mockResolvedValue(emojiResponse)
    mocks.downloadFile.mockResolvedValue({ filepath: 'tmp/input.mp4' })
    mocks.downloadVideo.mockResolvedValue(undefined)
    mocks.processImageUrl.mockResolvedValue('processed-cover')
    mocks.render.mockResolvedValue('rendered-comment')
    mocks.douyinComments.mockReset().mockResolvedValue({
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

  it('Q8 单作品实际视频 reply pending 时只发送一次，保留作业槽并在结算后清理', async () => {
    const actual = await vi.importActual<typeof import('../../src/module/utils/host/upload')>('../../src/module/utils/host/upload')
    const { default: uploadCommon } = await import('../../src/module/utils/host/Common')
    const { ParseScheduler } = await import('../../src/module/utils/parse/ParseScheduler')
    const root = await fs.mkdtemp(join(tmpdir(), 'kkk-q8-douyin-send-'))
    const input = join(root, 'input.mp4')
    await fs.writeFile(input, 'video fixture')
    const receipt = { message_id: 'msg-1', seq: 1, rand: 1, time: 1 }
    const pending = Promise.withResolvers<typeof receipt>()
    const entered = Promise.withResolvers<void>()
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100 })
    const originalUpload = mocks.uploadFile.getMockImplementation()
    const originalDownload = mocks.downloadFile.getMockImplementation()
    const originalBurn = mocks.burnDouyinDanmaku.getMockImplementation()
    const originalRemove = vi.mocked(Common.removeFile).getMockImplementation()
    const originalDirectory = Common.tempDri.video
    const originalContent = mocks.config.douyin.sendContent
    const originalConfig = mocks.config.getConfig()
    const preview = vi.spyOn(uploadCommon, 'registerVideoPreview').mockReturnValue(undefined)
    const cleanup = vi.spyOn(uploadCommon, 'removeFile').mockImplementation(async filepath => {
      await fs.rm(filepath, { force: true })
      return true
    })
    let videos = 0
    let output = ''
    const reply = vi.fn((message: unknown) => {
      if ((message as { type?: string }).type !== 'video') return Promise.resolve(receipt)
      videos++
      entered.resolve()
      return pending.promise
    })
    vi.stubGlobal('segment', { video: (file: string) => ({ type: 'video', file }) })
    mocks.config.douyin.sendContent = ['video']
    mocks.config.getConfig.mockReturnValue({ sendContent: ['video'] })
    Common.tempDri.video = root
    vi.mocked(Common.removeFile).mockImplementation(async filepath => {
      await fs.rm(filepath, { force: true })
      return true
    })
    mocks.downloadFile.mockResolvedValue({ filepath: input })
    mocks.burnDouyinDanmaku.mockImplementation(async (_input, _list, resultPath) => {
      output = resultPath
      await fs.writeFile(output, 'burned fixture')
      return true
    })
    mocks.uploadFile.mockImplementation(actual.uploadFile)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const id = { type: 'one_work' as const, aweme_id: 'work-1', is_mp4: true }
    const event = { reply, bot: { adapter: { id: 'QQ', name: 'ICQQ' } } }
    const execution = scheduler.submit('q8-t10-douyin-work-1', () => new DouYin(event, id).parse(id), 'owner-1')
    let settled = false
    const observed = execution.finally(() => { settled = true }).catch(() => undefined)
    const next = vi.fn()
    let queued: Promise<unknown> | undefined
    try {
      await Promise.race([entered.promise, observed])
      expect(videos).toBe(1)
      queued = scheduler.submit('q8-t10-douyin-next', next, 'owner-2')
      await vi.advanceTimersByTimeAsync(1000)
      expect(videos).toBe(1)
      expect(settled).toBe(false)
      expect(next).not.toHaveBeenCalled()
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      expect(reply).toHaveBeenCalledExactlyOnceWith({ type: 'video', file: `file://${output}` })
      expect(Common.removeFile).not.toHaveBeenCalled()
      expect(await fs.readFile(input, 'utf8')).toBe('video fixture')
      expect(cleanup).not.toHaveBeenCalled()
      expect(await fs.readFile(output, 'utf8')).toBe('burned fixture')
      pending.resolve(receipt)
      await expect(execution).resolves.toMatchObject({ outcome: 'succeeded' })
      await queued
      expect(videos).toBe(1)
      expect(next).toHaveBeenCalledOnce()
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, queued: 0 })
      expect(mocks.downloadVideo).not.toHaveBeenCalled()
      expect(Common.removeFile).toHaveBeenCalledExactlyOnceWith(input, true)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(cleanup).toHaveBeenCalledTimes(2)
      expect(cleanup).toHaveBeenNthCalledWith(2, output, false, expect.objectContaining({
        dev: expect.any(BigInt),
        ino: expect.any(BigInt),
        birthtimeNs: expect.any(BigInt),
        ctimeNs: expect.any(BigInt),
        mtimeNs: expect.any(BigInt),
        size: expect.any(BigInt)
      }))
      await Promise.all(cleanup.mock.results.map(result => result.value))
      expect(await fs.readdir(root)).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      pending.resolve(receipt)
      await observed
      await queued
      await vi.advanceTimersByTimeAsync(600_000)
      await Promise.all(cleanup.mock.results.map(result => result.value))
      vi.useRealTimers()
      preview.mockRestore()
      cleanup.mockRestore()
      mocks.uploadFile.mockReset()
      if (originalUpload) mocks.uploadFile.mockImplementation(originalUpload)
      mocks.downloadFile.mockReset()
      if (originalDownload) mocks.downloadFile.mockImplementation(originalDownload)
      mocks.burnDouyinDanmaku.mockReset()
      if (originalBurn) mocks.burnDouyinDanmaku.mockImplementation(originalBurn)
      vi.mocked(Common.removeFile).mockReset()
      if (originalRemove) vi.mocked(Common.removeFile).mockImplementation(originalRemove)
      Common.tempDri.video = originalDirectory
      mocks.config.douyin.sendContent = originalContent
      mocks.config.getConfig.mockReturnValue(originalConfig)
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('Q8 长下载不扣烧录预算，取弹幕后只剩 160 秒处理时间', async () => {
    vi.useFakeTimers()
    mocks.config.douyin.sendContent = ['video']
    mocks.config.getConfig.mockReturnValue({ sendContent: ['video'] })
    const pending = Promise.withResolvers<{ filepath: string }>()
    const started = Promise.withResolvers<void>()
    mocks.fetchDanmakuList.mockImplementationOnce(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
      return { data: { danmaku_list: danmakuList } }
    })
    mocks.downloadFile.mockImplementationOnce(() => { started.resolve(); return pending.promise })
    let remainingAtBurn = 0
    mocks.burnDouyinDanmaku.mockImplementationOnce(async (_path, _list, _output, options) => {
      remainingAtBurn = options.deadlineMs - Date.now()
      return false
    })
    mocks.uploadFile.mockResolvedValue(true)
    const id = { type: 'one_work' as const, aweme_id: 'work-1', is_mp4: true }
    const execution = new DouYin({ reply: vi.fn().mockResolvedValue(sentOk()) }, id).parse(id)
    const settled = execution.catch(error => error)
    await started.promise
    await vi.advanceTimersByTimeAsync(200_000)
    pending.resolve({ filepath: 'tmp/input.mp4' })
    expect(await settled).not.toBeInstanceOf(Error)
    const { BURN_UPLOAD_RESERVE_MS } = await import('../../src/module/utils/media/ffmpeg-budget')
    expect(remainingAtBurn).toBe(160_000 - BURN_UPLOAD_RESERVE_MS)
    expect(mocks.downloadFile).toHaveBeenCalledTimes(1)
    expect(mocks.uploadFile).toHaveBeenCalledTimes(1)
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
  })

  it('S4-T05：海报Render准备到期后，迟到图片不再发送', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    mocks.config.douyin.sendContent = ['info']
    mocks.config.getConfig.mockReturnValue({ sendContent: ['info'] })
    mocks.config.douyin.videoInfoMode = 'image'
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    mocks.renderWorkImage.mockImplementationOnce(async () => {
      entered.resolve()
      await gate.promise
      return ['late-poster']
    })
    const reply = vi.fn().mockResolvedValue(sentOk())
    const id = { type: 'one_work' as const, aweme_id: 'work-1', is_mp4: true }
    const execution = new DouYin({ reply }, id).parse(id)
    const settled = execution.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(60000)
      await nextTurn()
      expect(reply).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, settled, ...mocks.renderWorkImage.mock.results.map(result => result.value)])
      vi.useRealTimers()
    }
    expect(reply).not.toHaveBeenCalled()
  })

  it('S4-T05：海报回执只越绝对截止、不派timer时不能计成功', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    mocks.config.douyin.sendContent = ['info', 'comment']
    mocks.config.getConfig.mockReturnValue({ sendContent: ['info', 'comment'] })
    mocks.douyinComments.mockResolvedValue({ CommentsData: [], image_url: [] })
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let sendSignal: AbortSignal | undefined
    let deadlineAt = 0
    const runMediaTasks = mediaTaskModule.runMediaTasks
    const runner = vi.spyOn(mediaTaskModule, 'runMediaTasks').mockImplementation((tasks, options) => {
      const task = tasks.poster
      if (task && typeof task !== 'function') {
        tasks.poster = {
          ...task,
          prepare: async signal => {
            const prepared = await task.prepare(signal)
            return {
              ...prepared,
              send: (signal, deadline) => {
                sendSignal = signal
                deadlineAt = deadline
                return prepared.send(signal, deadline)
              }
            }
          }
        }
      }
      return runMediaTasks(tasks, options)
    })
    const reply = vi.fn().mockImplementation(async (message: unknown) => {
      if (message === '这个作品没有评论 ~') return false
      entered.resolve()
      await gate.promise
      return sentOk()
    })
    const id = { type: 'one_work' as const, aweme_id: 'work-1', is_mp4: true }
    const execution = new DouYin({ reply }, id).parse(id)
    const settled = execution.catch(error => error)
    try {
      await entered.promise
      vi.setSystemTime(deadlineAt)
      expect(sendSignal?.aborted).toBe(false)
      gate.resolve()
      expect(await settled).not.toMatchObject({ outcome: 'succeeded' })
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, settled, ...reply.mock.results.map(result => result.value)])
      runner.mockRestore()
      vi.useRealTimers()
    }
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

  it.each([0, 3, 10])('评论海报按配置展示 %i 层回复', async depth => {
    const config = Object.assign(mocks.config.douyin, { subCommentDepth: depth })
    try {
      const work = { type: 'one_work', aweme_id: 'work-1', is_mp4: true } as const
      const parser = new DouYin({ reply: vi.fn().mockResolvedValue(sentOk()) }, work, {})
      await parser.parse(work)
      expect(mocks.render).toHaveBeenCalledWith('douyin/comment', expect.objectContaining({ maxDepth: depth }))
    } finally {
      Reflect.deleteProperty(config, 'subCommentDepth')
    }
  })

  it('T3 评论海报和图片转发各交付一次，转发标题和两张图片的位置不变', async () => {
    mocks.config.douyin.commentImageCollection = true
    const urls = ['https://example.com/comment-image.jpg', 'base64://AAAA']
    mocks.processImageUrl.mockImplementation(async (url: string) => url)
    vi.mocked(hostCommon.makeForwardMsg).mockResolvedValueOnce('collected-images')
    const reply = vi.fn().mockResolvedValue(sentOk())
    mocks.douyinComments.mockResolvedValueOnce({
      CommentsData: [{ id: 1, nickname: 'commenter', text: { nodes: [] }, create_time: 1_700_000_000, digg_count: 3, ip_label: '未知', userimageurl: '' }],
      image_url: [...urls]
    })
    const parser = new DouYin(
      { reply },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )

    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(mocks.fetchWorkComments).toHaveBeenCalledOnce()
    expect(mocks.douyinComments).toHaveBeenCalledOnce()
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/comment', expect.objectContaining({
      CommentLength: 1,
      VideoFPS: 60,
      VideoSize: '0.00',
      Resolution: '1080 x 1920',
      Statistics: { collect_count: 1, comment_count: 2, digg_count: 3, share_count: 4 }
    }))
    expect(mocks.processImageUrl.mock.calls.filter(([url]) => urls.includes(url)).map(([url, title, index]) => [url, title, index]))
      .toEqual(urls.map((url, index) => [url, 'video description', index]))
    expect(hostCommon.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), urls.map(url => ({ type: 'image', url })), '评论图片收集'
    )
    expect(reply.mock.calls.filter(([message]) => message === 'collected-images')).toEqual([['collected-images']])
    expect(reply.mock.calls.filter(([message]) => message === 'rendered-comment')).toEqual([['rendered-comment']])
  })

  it.each([
    { id: 'B2-T02', collection: true, native: false },
    { id: 'B2-T03', collection: false, native: false },
    { id: 'S03-T1', collection: true, native: true },
    { id: 'S03-T1', collection: false, native: true }
  ])('$id 真实解析两楼多图，收集开关为 $collection 时海报完整且发送次数正确', async ({ collection, native }) => {
    const { douyinComments } = await vi.importActual<typeof import('../../src/module/platform/douyin/parse/comments')>('../../src/module/platform/douyin/parse/comments')
    mocks.douyinComments.mockImplementation(douyinComments)
    mocks.config.douyin.sendContent = ['comment']
    mocks.config.getConfig.mockReturnValue({ sendContent: ['comment'] })
    mocks.config.douyin.commentImageCollection = collection
    const urls = {
      mainA: 'https://example.com/A.jpg',
      mainB: 'https://example.com/B.jpg',
      replyC: 'https://example.com/C.jpg',
      replyD: 'https://example.com/D.jpg',
      mainE: 'https://example.com/E.jpg',
      mainSticker: 'https://example.com/S.png',
      replySticker: 'https://example.com/T.png',
      stickerOnly: 'https://example.com/U.png'
    }
    const roots = {
      data: {
        comments: [
          {
            cid: 'first',
            aweme_id: 'work-1',
            user: { nickname: '第一楼' },
            text: '第一楼正文',
            create_time: 1_700_000_000,
            digg_count: 1,
            image_list: [{ origin_url: { url_list: [urls.mainA] } }, { origin_url: { url_list: [urls.mainB] } }],
            sticker: { animate_url: { url_list: [urls.mainSticker] } }
          },
          {
            cid: 'second',
            aweme_id: 'work-1',
            user: { nickname: '第二楼' },
            text: '第二楼正文',
            create_time: 1_700_000_001,
            digg_count: 10,
            image_list: [{ origin_url: { url_list: [urls.mainE] } }]
          }
        ]
      }
    }
    mocks.fetchWorkComments.mockResolvedValue(roots)
    mocks.fetchCommentReplies.mockImplementation(async ({ comment_id }: { comment_id: string }) => {
      if (comment_id !== 'first') return { data: { comments: [] } }
      return {
        data: {
          comments: [
            {
              cid: 'reply-images',
              aweme_id: 'work-1',
              reply_to_reply_id: 'first',
              user: { nickname: '图片回复' },
              text: '图片回复正文',
              create_time: 1_700_000_002,
              digg_count: 2,
              image_list: [{ origin_url: { url_list: [urls.replyC] } }, { origin_url: { url_list: [urls.replyD] } }],
              sticker: { animate_url: { url_list: [urls.replySticker] } }
            },
            {
              cid: 'reply-sticker',
              aweme_id: 'work-1',
              reply_to_reply_id: 'first',
              user: { nickname: '贴纸回复' },
              text: '贴纸回复正文',
              create_time: 1_700_000_003,
              digg_count: 3,
              sticker: { animate_url: { url_list: [urls.stickerOnly] } }
            }
          ]
        }
      }
    })
    mocks.processImageUrl.mockImplementation(async (url: string) => url)
    if (collection && !native) vi.mocked(hostCommon.makeForwardMsg).mockResolvedValueOnce('collected-images')
    const reply = vi.fn().mockResolvedValue(sentOk())
    const work = { type: 'one_work', aweme_id: 'work-1', is_mp4: true }
    const event = commentEvent(reply, async () => collectionOk)
    if (native) vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file }) })
    const parser = new DouYin(native ? event as never : { reply }, work, {})

    await expect(parser.parse(work)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(mocks.fetchWorkComments).toHaveBeenCalledExactlyOnceWith({ aweme_id: 'work-1', number: 1 }, {})
    expect(mocks.douyinComments).toHaveBeenCalledExactlyOnceWith(roots, [{ name: '[笑哭]', url: 'https://example.com/laugh.png' }])
    expect(mocks.fetchCommentReplies.mock.calls).toEqual([
      [{ aweme_id: 'work-1', comment_id: 'first', number: 3 }, {}],
      [{ aweme_id: 'work-1', comment_id: 'second', number: 3 }, {}]
    ])
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/comment', expect.objectContaining({
      CommentLength: 2,
      CommentsData: [
        expect.objectContaining({ cid: 'second', id: 2, commentimage: [urls.mainE], text: expect.objectContaining({ nodes: [{ type: 'text', text: '第二楼正文' }] }) }),
        expect.objectContaining({
          cid: 'first',
          id: 1,
          commentimage: [urls.mainA, urls.mainB],
          sticker: urls.mainSticker,
          text: expect.objectContaining({ nodes: [{ type: 'text', text: '第一楼正文' }] }),
          replyComment: [
            expect.objectContaining({ cid: 'reply-images', reply_to_reply_id: 'first', image_list: [urls.replyC, urls.replyD] }),
            expect.objectContaining({ cid: 'reply-sticker', reply_to_reply_id: 'first', image_list: [urls.stickerOnly] })
          ]
        })
      ]
    }))
    expect(mocks.getHeaders).toHaveBeenCalledTimes(5)
    expect(mocks.request).not.toHaveBeenCalled()
    expect(mocks.convert).not.toHaveBeenCalled()
    expect(reply.mock.calls.filter(([message]) => message === 'rendered-comment')).toEqual([['rendered-comment']])
    if (collection) {
      expect(mocks.processImageUrl.mock.calls).toEqual([
        [urls.mainA, 'video description', 0, { Referer: 'https://www.douyin.com/' }],
        [urls.mainB, 'video description', 1, { Referer: 'https://www.douyin.com/' }],
        [urls.mainSticker, 'video description', 2, { Referer: 'https://www.douyin.com/' }],
        [urls.replyC, 'video description', 3, { Referer: 'https://www.douyin.com/' }],
        [urls.replyD, 'video description', 4, { Referer: 'https://www.douyin.com/' }],
        [urls.stickerOnly, 'video description', 5, { Referer: 'https://www.douyin.com/' }],
        [urls.mainE, 'video description', 6, { Referer: 'https://www.douyin.com/' }]
      ])
      if (native) {
        expect(hostCommon.makeForwardMsg).not.toHaveBeenCalled()
        const ordered = [urls.mainA, urls.mainB, urls.mainSticker, urls.replyC, urls.replyD, urls.stickerOnly, urls.mainE]
        expect(event.bot.sendApi.mock.calls).toEqual([
          ['get_impl_info', {}],
          ['send_group_message', {
            group_id: 404,
            message: [{
              type: 'forward',
              data: {
                title: '评论图片收集',
                preview: ['点击查看解析结果'],
                summary: '查看7张图片',
                prompt: '抖音评论解析结果',
                messages: ordered.map(uri => ({ user_id: 2854196310, sender_name: 'Q群管家', segments: [{ type: 'image', data: { uri } }] }))
              }
            }]
          }]
        ])
        expect(reply.mock.calls).toEqual([['rendered-comment']])
      } else {
        expect(hostCommon.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          [
            { type: 'image', url: urls.mainA },
            { type: 'image', url: urls.mainB },
            { type: 'image', url: urls.mainSticker },
            { type: 'image', url: urls.replyC },
            { type: 'image', url: urls.replyD },
            { type: 'image', url: urls.stickerOnly },
            { type: 'image', url: urls.mainE }
          ],
          '评论图片收集'
        )
        expect(reply.mock.calls.filter(([message]) => message === 'collected-images')).toEqual([['collected-images']])
        expect(reply).toHaveBeenCalledTimes(2)
      }
    } else {
      expect(event.bot.sendApi).not.toHaveBeenCalled()
      expect(mocks.processImageUrl).not.toHaveBeenCalled()
      expect(hostCommon.makeForwardMsg).not.toHaveBeenCalled()
      expect(reply).toHaveBeenCalledTimes(1)
    }
    expect(mocks.loggerError).not.toHaveBeenCalled()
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

  it('S05/S08 选中 ByteVC1 源时透传 forceH264: true 给 downloadVideo，弹幕烧录强制 h264 + aac-lc', async () => {
    mocks.config.douyin.autoResolution = true
    mocks.config.douyin.videoCodec = 'h265'
    mocks.config.douyin.burnDanmaku = false
    const byteVc1Detail = {
      ...workResponse.data.aweme_detail,
      video: {
        ...workResponse.data.aweme_detail.video,
        bit_rate: [{
          format: 'mp4',
          gear_name: 'adapt_lowest_720_1',
          is_bytevc1: 1,
          video_extra: JSON.stringify({ definition: '720p' }),
          play_addr: { data_size: 10 * 1024 * 1024, url_list: ['https://example.com/only-bvc1.mp4'] }
        }]
      }
    }
    mocks.parseWork.mockResolvedValue({ data: { aweme_detail: byteVc1Detail } })

    const parser = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()), message_id: 'm1' },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )
    await expect(parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })
    expect(mocks.downloadVideo).toHaveBeenCalledOnce()
    expect(mocks.downloadVideo.mock.calls[0]?.[2]).toEqual(expect.objectContaining({
      forceH264: true,
      signal: expect.any(AbortSignal)
    }))

    // 开启弹幕烧录时，即使配置了 videoCodec='h265'，ByteVC1 仍强制 h264 + aac-lc
    mocks.config.douyin.burnDanmaku = true
    mocks.burnDouyinDanmaku.mockClear()
    const parser2 = new DouYin(
      { reply: vi.fn().mockResolvedValue(sentOk()), message_id: 'm2' },
      { type: 'one_work', aweme_id: 'work-1', is_mp4: true },
      {}
    )
    await expect(parser2.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true })).resolves.toEqual({ outcome: 'succeeded', value: undefined })
    expect(mocks.burnDouyinDanmaku).toHaveBeenCalledOnce()
    expect(mocks.burnDouyinDanmaku.mock.calls[0]?.[3]).toEqual(expect.objectContaining({
      videoCodec: 'h264',
      audioCodec: 'aac-lc'
    }))
  })

  const gate = <T>(value: T) => {
    const entered = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<T>()
    return {
      entered: entered.promise,
      wait: () => {
        entered.resolve()
        return receipt.promise
      },
      open: () => receipt.resolve(value),
      reject: receipt.reject
    }
  }

  const observe = (execution: ReturnType<DouYin['parse']>) => {
    let outcome: unknown = 'pending'
    const done = execution.then(
      result => { outcome = result.outcome },
      (error: unknown) => { outcome = error }
    )
    return { outcome: () => outcome, done }
  }

  describe('T4 三张图的图集和独立语音各准备 90 秒、各发送 60 秒', () => {
    const gallery = '三张图片的转发'
    const voice = { type: 'record', file: 'bgm' }
    const staticImages = [1, 2, 3].map(index => ({ clip_type: 2, url_list: ['', `https://example.com/${index}.jpg`] }))
    const galleryDetail = {
      ...workResponse.data.aweme_detail,
      aweme_type: 68,
      is_slides: false,
      video: undefined,
      images: staticImages,
      music: { play_url: { uri: 'https://example.com/bgm.mp3' } }
    }
    const reply = vi.fn()
    const makeForward = vi.mocked(hostCommon.makeForwardMsg)
    const messages = { 图集: gallery, 语音: voice }
    const branches = ['图集', '语音'] as const

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      mocks.config.douyin.douyinTip = ['image', 'music']
      mocks.config.douyin.sendContent = []
      mocks.config.getConfig.mockReturnValue({ sendContent: [] })
      mocks.parseWork.mockResolvedValue({ data: { aweme_detail: galleryDetail } })
      mocks.processImageUrl.mockImplementation(async (url: string) => url)
      reply.mockReset().mockResolvedValue(sentOk())
      makeForward.mockResolvedValue(gallery)
      mocks.uploadRecord.mockResolvedValue(voice)
    })

    afterEach(() => {
      mocks.config.douyin.douyinTip = []
      makeForward.mockReset()
      mocks.uploadRecord.mockReset()
      vi.mocked(buildGalleryBatch).mockReset()
      vi.mocked(buildLivePhotoTipMessage).mockReset()
      vi.useRealTimers()
    })

    const parseGallery = () => {
      const work = { type: 'one_work', aweme_id: 'work-1', is_mp4: false }
      return observe(new DouYin({ reply, bot: {} }, work).parse(work))
    }

    it.each(branches)('M3 %s 在自身阶段截止前就绪仍提交，另一条转发或语音段过期后不补发', async first => {
      const forwardReady = gate(gallery)
      const voiceReady = gate(voice)
      makeForward.mockImplementation(forwardReady.wait)
      mocks.uploadRecord.mockImplementation(voiceReady.wait)
      const run = parseGallery()
      try {
        await Promise.all([forwardReady.entered, voiceReady.entered])
        const readyAt = first === '图集' ? 59_999 : 89_999
        await vi.advanceTimersByTimeAsync(readyAt)
        expect(run.outcome()).toBe('pending')
        expect(reply).not.toHaveBeenCalled()
        if (first === '图集') forwardReady.open()
        else voiceReady.open()
        await nextTurn()
        expect(reply.mock.calls).toEqual([[messages[first]]])
        expect(makeForward).toHaveBeenCalledOnce()
        expect(mocks.uploadRecord).toHaveBeenCalledOnce()
        expect(run.outcome()).toBe(first === '图集' ? 'pending' : 'succeeded')
        await vi.advanceTimersByTimeAsync(90_000 - readyAt)
        expect(run.outcome()).toBe('succeeded')
        expect(Common.removeFile).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        forwardReady.open()
        voiceReady.open()
        await nextTurn()
        expect(reply.mock.calls).toEqual([[messages[first]]])
        expect(Common.removeFile).not.toHaveBeenCalled()
      } finally {
        forwardReady.open()
        voiceReady.open()
        await Promise.allSettled([run.done, ...makeForward.mock.results.map(result => result.value), ...mocks.uploadRecord.mock.results.map(result => result.value)])
        await nextTurn()
      }
    })

    it('R4 仅图片准备在 90 秒超时，底层 90,100 ms 结束后仍只记录一次失败', async () => {
      mocks.config.douyin.douyinTip = ['image']
      const ready = gate('https://example.com/1.jpg')
      mocks.processImageUrl.mockImplementationOnce(ready.wait)
      const run = parseGallery()
      try {
        await ready.entered
        await vi.advanceTimersByTimeAsync(90_000)
        expect(run.outcome()).toMatchObject({
          name: 'AggregateError',
          errors: [expect.objectContaining({ name: 'RequestTimeoutError', code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 90_000 })]
        })
        const failure = (run.outcome() as AggregateError).errors[0]
        expect(mocks.loggerError.mock.calls.filter(([label]) => label === '[抖音] 图集/合辑/实况图与背景音乐发送任务失败'))
          .toEqual([['[抖音] 图集/合辑/实况图与背景音乐发送任务失败', failure]])
        await vi.advanceTimersByTimeAsync(100)
        ready.open()
        await Promise.allSettled(mocks.processImageUrl.mock.results.map(result => result.value))
        await nextTurn()
        expect(mocks.loggerError.mock.calls.filter(([label]) => label === '[抖音] 图集/合辑/实况图与背景音乐发送任务失败'))
          .toEqual([['[抖音] 图集/合辑/实况图与背景音乐发送任务失败', failure]])
        expect(mocks.processImageUrl).toHaveBeenCalledOnce()
        expect(mocks.uploadRecord).not.toHaveBeenCalled()
        expect(reply).not.toHaveBeenCalled()
      } finally {
        ready.open()
        await Promise.allSettled([run.done, ...mocks.processImageUrl.mock.results.map(result => result.value)])
        await nextTurn()
      }
    })

    it('音乐探测跨过截止线才返回，已确认的图集照常收尾，不再启动 UploadRecord', async () => {
      const musicUrls = await import('../../src/module/platform/douyin/shared/music-url')
      const ready = gate('https://example.com/bgm.mp3')
      const probe = vi.spyOn(musicUrls, 'pickReachableMusicUrl').mockImplementation(ready.wait)
      const run = parseGallery()
      try {
        await nextTurn()
        expect(probe).toHaveBeenCalledOnce()
        expect(reply.mock.calls).toEqual([[gallery]])
        await vi.advanceTimersByTimeAsync(90_000)
        expect(run.outcome()).toBe('succeeded')
        ready.open()
        await nextTurn()
        expect(mocks.uploadRecord).not.toHaveBeenCalled()
        expect(reply.mock.calls).toEqual([[gallery]])
      } finally {
        ready.open()
        await run.done
        await nextTurn()
        probe.mockRestore()
      }
    })

    it('永久缓存 BGM.mp3 的写入跨过 90 秒，写完也不启动 UploadRecord 或提交语音', async () => {
      mocks.config.douyin.douyinTip = ['music']
      mocks.config.app.removeCache = false
      const data = Buffer.from('bgm')
      mocks.getData.mockResolvedValue(data)
      const writing = gate(undefined)
      const writeFile = vi.spyOn(fs, 'writeFile').mockImplementation(writing.wait)
      const run = parseGallery()
      try {
        await nextTurn()
        expect(writeFile).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/[/\\]BGM\.mp3$/), data)
        await vi.advanceTimersByTimeAsync(89_999)
        expect(run.outcome()).toBe('pending')
        expect(mocks.uploadRecord).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(run.outcome()).toMatchObject({
          name: 'AggregateError', errors: [expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 90_000 })]
        })
        writing.open()
        await nextTurn()
        expect(mocks.uploadRecord).not.toHaveBeenCalled()
        expect(reply).not.toHaveBeenCalled()
        expect(Common.removeFile).not.toHaveBeenCalled()
      } finally {
        writing.open()
        await run.done
        await nextTurn()
        writeFile.mockRestore()
        mocks.getData.mockReset()
        mocks.config.app.removeCache = true
      }
    })

    it.each([
      ['图集', '成功'], ['图集', '拒绝'], ['语音', '成功'], ['语音', '拒绝']
    ] as const)('%s 回执挂住，另一路已成功；截止后才收到%s回执', async (slow, late) => {
      const receipt = gate(sentOk())
      const lateError = new Error('宿主迟到的拒绝')
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      reply.mockImplementation((message: unknown) => message === messages[slow] ? receipt.wait() : sentOk())
      const run = parseGallery()
      try {
        await receipt.entered
        await nextTurn()
        expect(makeForward).toHaveBeenCalledExactlyOnceWith(expect.anything(), staticImages.map(({ url_list }) => ({ type: 'image', url: url_list[1] })), '解析完的图集图片')
        expect(reply.mock.calls).toHaveLength(2)
        for (const message of Object.values(messages)) expect(reply).toHaveBeenCalledWith(message)
        await vi.advanceTimersByTimeAsync(59_999)
        expect(run.outcome()).toBe('pending')
        await vi.advanceTimersByTimeAsync(1)
        expect(run.outcome()).toBe('succeeded')
        expect(Common.removeFile).not.toHaveBeenCalled()
        if (late === '拒绝') receipt.reject(lateError)
        else receipt.open()
        await nextTurn()
        expect(Common.removeFile).not.toHaveBeenCalled()
        expect(reply).toHaveBeenCalledTimes(2)
        expect(unhandled).not.toHaveBeenCalled()
        expect(run.outcome()).toBe('succeeded')
      } finally {
        receipt.open()
        await Promise.allSettled([run.done, ...reply.mock.results.map(result => result.value)])
        await nextTurn()
        process.off('unhandledRejection', unhandled)
      }
    })

    it.each(['成功', '拒绝'])('实况图集的回执跨过 60 秒，宿主%s后才各清理一次实况文件和配乐', async late => {
      const liveImage = 'https://example.com/live.jpg'
      const liveVideo = 'https://example.com/live.mp4'
      const live = { clip_type: 5, url_list: [liveImage], video: { play_addr: { url_list: [liveVideo] } } }
      const images = [staticImages[0], live, staticImages[2]]
      mocks.parseWork.mockResolvedValue({ data: { aweme_detail: { ...galleryDetail, images } } })
      const bgm = 'tmp/live-bgm.mp3'
      const motionPath = 'tmp/MVIMG_live.jpg'
      const motionImage = { type: 'image', url: `file://${motionPath}` }
      const tip = '实况图提示'
      mocks.downloadFile.mockResolvedValue({ filepath: bgm, totalBytes: 1 })
      vi.mocked(buildLivePhotoTipMessage).mockResolvedValue(tip)
      vi.mocked(buildGalleryBatch).mockResolvedValue({
        results: [
          { messages: [], generatedLivePhoto: false },
          { messages: [motionImage], generatedLivePhoto: true },
          { messages: [], generatedLivePhoto: false }
        ],
        tempFiles: [{ filepath: motionPath, totalBytes: 1 }],
        generatedLivePhoto: true
      })
      makeForward.mockImplementation((_event, content) => ({ type: 'forward', content }))
      const receipt = gate(sentOk())
      reply.mockImplementation(receipt.wait)
      const run = parseGallery()
      try {
        await receipt.entered
        expect(buildGalleryBatch).toHaveBeenCalledExactlyOnceWith([
          {}, { staticUrl: liveImage, liveVideoUrl: liveVideo, loopCount: 3, livePhotoCapable: true }, {}
        ], expect.objectContaining({ bgmPath: bgm }))
        const forward = {
          type: 'forward',
          content: [{ type: 'image', url: 'https://example.com/1.jpg' }, motionImage, { type: 'image', url: 'https://example.com/3.jpg' }, tip]
        }
        expect(reply).toHaveBeenCalledExactlyOnceWith(forward)
        expect(mocks.uploadRecord).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(59_999)
        expect(run.outcome()).toBe('pending')
        expect(Common.removeFile).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(run.outcome()).toBeInstanceOf(AggregateError)
        expect(run.outcome()).toMatchObject({
          errors: [expect.objectContaining({ name: 'RequestTimeoutError', code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 60_000 })]
        })
        expect(Common.removeFile).not.toHaveBeenCalled()
        if (late === '拒绝') receipt.reject(new Error('宿主读取实况文件失败'))
        else receipt.open()
        await nextTurn()
        expect(Common.removeFile).toHaveBeenCalledTimes(2)
        expect(Common.removeFile).toHaveBeenCalledWith(motionPath, true)
        expect(Common.removeFile).toHaveBeenCalledWith(bgm, true)
        expect(reply).toHaveBeenCalledExactlyOnceWith(forward)
        expect(run.outcome()).toBeInstanceOf(AggregateError)
      } finally {
        receipt.open()
        await Promise.allSettled([run.done, ...reply.mock.results.map(result => result.value)])
        await nextTurn()
      }
    })

    it.each(branches)('M4 %s 的迟到成功先于聚合异常传回解析，另一路明确失败时仍为零产出', async slow => {
      const receipt = gate(sentOk())
      const propagate = gate(undefined)
      let taskFailure: unknown
      const mediaTasks = await import('../../src/module/utils/parse/media-tasks')
      const realRun = mediaTasks.runMediaTasks
      const guard = vi.spyOn(mediaTasks, 'runMediaTasks').mockImplementationOnce((tasks, options) =>
        realRun(tasks, options).then(async result => {
          expect(result.failures).toHaveLength(1)
          expect(result.failures[0]?.task).toBe(slow === '图集' ? 'image' : 'audio')
          taskFailure = result.failures[0]?.error
          await propagate.wait()
          return result
        })
      )
      reply.mockImplementation((message: unknown) => message === messages[slow] ? receipt.wait() : false)
      const run = parseGallery()
      try {
        await receipt.entered
        await nextTurn()
        expect(reply).toHaveBeenCalledTimes(2)
        for (const message of Object.values(messages)) expect(reply).toHaveBeenCalledWith(message)
        await vi.advanceTimersByTimeAsync(60_000)
        await propagate.entered
        expect(taskFailure).toMatchObject({ name: 'RequestTimeoutError', code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 60_000 })
        receipt.open()
        await nextTurn()
        expect(run.outcome()).toBe('pending')
        propagate.open()
        await nextTurn()
        expect(run.outcome()).toBeInstanceOf(AggregateError)
        expect(run.outcome()).toMatchObject({ message: 'All enabled media tasks failed', errors: [taskFailure] })
        expect((run.outcome() as AggregateError).errors[0]).toBe(taskFailure)
        expect(reply).toHaveBeenCalledTimes(2)
      } finally {
        receipt.open()
        propagate.open()
        await Promise.allSettled([run.done, ...reply.mock.results.map(result => result.value)])
        await nextTurn()
        guard.mockRestore()
      }
    })
  })

  describe('单作品评论的独立交付', () => {
    const poster = 'rendered-comment'
    const forward = 'collected-images'
    const workPoster = ['rendered-work']
    const commentPage = {
      CommentsData: [{ id: 1, nickname: 'commenter', text: { nodes: [] } }],
      image_url: ['https://example.com/comment-image.jpg']
    }
    const reply = vi.fn()
    const makeForward = vi.mocked(hostCommon.makeForwardMsg)

    beforeEach(() => {
      reply.mockReset().mockResolvedValue(sentOk())
      mocks.config.douyin.commentImageCollection = true
      mocks.config.douyin.videoInfoMode = 'image'
      mocks.douyinComments.mockResolvedValue(commentPage)
      mocks.renderWorkImage.mockResolvedValue(workPoster)
      mocks.fetchUserProfile.mockResolvedValue({ data: { user: {} } })
      mocks.fetchShortUrl.mockResolvedValue({ data: { data: 'https://v.douyin.com/work/' } })
      mocks.fetchDanmakuList.mockResolvedValue({ data: { danmaku_list: [] } })
      makeForward.mockResolvedValue(forward)
    })

    afterEach(() => {
      makeForward.mockReset()
      mocks.fetchUserProfile.mockReset()
      vi.useRealTimers()
    })

    const parse = (sendContent = ['comment'], isVideo = true, event?: ReturnType<typeof commentEvent | typeof icqqCommentEvent>) => {
      mocks.config.douyin.sendContent = sendContent
      mocks.config.getConfig.mockReturnValue({ sendContent })
      const work = { type: 'one_work', aweme_id: 'work-1', is_mp4: isVideo }
      return new DouYin(event ? event as never : { reply }, work).parse(work)
    }

    describe('ICQQ 好友评论图片', () => {
      const observeOutputs = () => {
        const runWork = oneWork.runDouyinOneWork
        let io: Parameters<typeof runWork>[1] | undefined
        vi.spyOn(oneWork, 'runDouyinOneWork').mockImplementationOnce((data, current) => {
          io = current
          return runWork(data, current)
        })
        return () => ({ count: io?.readOutputCount(), ...io?.confirmed })
      }

      afterEach(() => { vi.restoreAllMocks() })

      it('A8 T4 评论素材第 60 秒就绪，打包和投递各一次', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        const event = icqqCommentEvent(reply)
        const image = gate(commentPage.image_url[0])
        mocks.processImageUrl.mockImplementationOnce(image.wait)
        const outputs = observeOutputs()
        const deadlineAt = Date.now() + 60_000
        const run = observe(parse(['comment'], true, event))
        try {
          await Promise.race([image.entered, run.done])
          await nextTurn()
          expect(outputs()).toMatchObject({ count: 1, comment: true })
          expect(event.friend.raw.makeForwardMsg).not.toHaveBeenCalled()
          vi.setSystemTime(deadlineAt)
          image.open()
          await run.done
          expect(run.outcome()).toBe('succeeded')
          expect(outputs()).toMatchObject({ count: 1, comment: true })
          expect(event.friend.raw.makeForwardMsg).toHaveBeenCalledOnce()
          expect(event.friend.sendMsg).toHaveBeenCalledOnce()
          expect(event.friend.raw.sendMsg).not.toHaveBeenCalled()
          expect(makeForward).not.toHaveBeenCalled()
          expect(reply.mock.calls).toStrictEqual([[poster]])
        } finally {
          image.open()
          await run.done
        }
      })

      const failed = { message_id: [], data: [], error: ['失败'] }
      const empty = { message_id: [], data: [], error: [] }
      const mixed = { message_id: ['ok-2', 'ok-3'], data: [{ message_id: 'ok-2' }, { message_id: 'ok-3' }], error: ['失败'] }
      it.each([
        { name: '打包抛错', stage: '打包', receipt: null, posterOk: false, count: 0, outcome: '错误' },
        { name: '代理抛错', stage: '投递', receipt: null, posterOk: false, count: 0, outcome: '错误' },
        { name: '失败聚合', stage: '回执', receipt: failed, posterOk: false, count: 0, outcome: '错误' },
        { name: '空聚合', stage: '回执', receipt: empty, posterOk: false, count: 0, outcome: 'unresolved' },
        { name: '空对象', stage: '回执', receipt: {}, posterOk: false, count: 0, outcome: 'unresolved' },
        { name: '无有效 ID', stage: '回执', receipt: { message_id: [null, ''], data: [{}], error: [] }, posterOk: false, count: 0, outcome: 'unresolved' },
        { name: '单条 ID', stage: '回执', receipt: { message_id: 'ok-1' }, posterOk: false, count: 1, outcome: 'succeeded' },
        { name: '聚合 ID', stage: '回执', receipt: { message_id: ['ok-2'], data: [], error: [] }, posterOk: false, count: 1, outcome: 'succeeded' },
        { name: '仅 data 有明确成功项', stage: '回执', receipt: { message_id: [], data: [{ message_id: 'ok-3' }], error: ['失败'] }, posterOk: false, count: 1, outcome: 'succeeded' },
        { name: '混合成功加海报', stage: '回执', receipt: mixed, posterOk: true, count: 2, outcome: 'succeeded' },
        { name: '失败仍保留海报', stage: '回执', receipt: failed, posterOk: true, count: 1, outcome: 'succeeded' },
        { name: '空回执仍保留海报', stage: '回执', receipt: empty, posterOk: true, count: 1, outcome: 'succeeded' }
      ])('A8 T5 $name：评论确认 $count 条，不补发', async ({ name, stage, receipt, posterOk, count, outcome }) => {
        const event = icqqCommentEvent(reply)
        const { raw, sendMsg } = event.friend
        const error = new Error(name)
        const held = gate(receipt)
        if (stage === '打包') raw.makeForwardMsg.mockImplementationOnce(held.wait)
        else sendMsg.mockImplementationOnce(held.wait)
        reply.mockResolvedValue(posterOk ? sentOk() : false)
        mocks.processImageUrl.mockResolvedValueOnce(commentPage.image_url[0])
        const outputs = observeOutputs()
        const run = observe(parse(['comment'], true, event))
        try {
          await Promise.race([held.entered, run.done])
          await nextTurn()
          expect(run.outcome()).toBe('pending')
          expect(reply.mock.calls).toStrictEqual([[poster]])
          expect(outputs()).toMatchObject({ count: posterOk ? 1 : 0, comment: posterOk })
          if (stage === '回执') held.open()
          else held.reject(error)
          await run.done
          if (outcome === '错误') {
            expect(run.outcome()).toBeInstanceOf(AggregateError)
            if (stage !== '回执') expect(run.outcome()).toMatchObject({ errors: [error] })
          } else expect(run.outcome()).toBe(outcome)
          expect(outputs()).toMatchObject({ count, comment: count > 0 })
          if (stage !== '回执' || receipt === failed) {
            expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 评论图片收集失败', expect.stringContaining(stage === '回执' ? '转发' : error.message))
          }
          expect(raw.makeForwardMsg).toHaveBeenCalledExactlyOnceWith([
            expect.objectContaining({ user_id: 2854196310, nickname: 'Q群管家', message: { type: 'image', file: commentPage.image_url[0] } })
          ])
          expect(raw.makeForwardMsg.mock.contexts[0]).toBe(raw)
          expect(sendMsg).toHaveBeenCalledTimes(stage === '打包' ? 0 : 1)
          if (stage !== '打包') {
            expect(sendMsg.mock.contexts[0]).toBe(event.friend)
            expect(sendMsg).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
              type: 'json', data: expect.objectContaining({ prompt: '抖音评论解析结果' })
            }))
          }
          expect(reply.mock.calls).toStrictEqual([[poster]])
          for (const other of [raw.sendMsg, event.bot.sendApi, makeForward]) expect(other).not.toHaveBeenCalled()
        } finally {
          held.open()
          await run.done
        }
      })

      it('A8 T6 视频评论转发失败，作品海报和视频各确认一次，原片留到上传结束', async () => {
        const event = icqqCommentEvent(reply)
        event.friend.sendMsg.mockResolvedValueOnce(failed)
        reply.mockImplementation(async (message: unknown) => message === poster ? false : sentOk())
        mocks.processImageUrl.mockResolvedValueOnce(commentPage.image_url[0])
        mocks.fetchDanmakuList.mockResolvedValueOnce({ data: { danmaku_list: danmakuList } })
        mocks.burnDouyinDanmaku.mockResolvedValueOnce(true)
        const root = await fs.mkdtemp(join(tmpdir(), 'kkk-dy-a8-video-'))
        const input = join(root, 'input.mp4')
        await fs.writeFile(input, 'video fixture')
        mocks.downloadFile.mockResolvedValueOnce({ filepath: input })
        vi.mocked(Common.removeFile).mockImplementationOnce(async path => {
          if (path !== input) throw new Error('清理了其他支线的文件')
          await fs.unlink(path)
          return true
        })
        const upload = gate(true)
        mocks.uploadFile.mockImplementationOnce(upload.wait)
        const outputs = observeOutputs()
        const run = observe(parse(['info', 'video', 'comment'], true, event))
        try {
          await Promise.race([upload.entered, run.done])
          await nextTurn()
          expect(run.outcome()).toBe('pending')
          expect(event.friend.sendMsg).toHaveBeenCalledOnce()
          expect(outputs()).toMatchObject({ count: 1, poster: true, comment: false })
          expect(Common.removeFile).not.toHaveBeenCalled()
          expect(await fs.readFile(input, 'utf8')).toBe('video fixture')
          upload.open()
          await run.done
          expect(run.outcome()).toBe('succeeded')
          expect(outputs()).toEqual({ count: 2, poster: true, comment: false, audio: false, image: false })
          expect(reply.mock.calls).toHaveLength(2)
          expect(reply).toHaveBeenCalledWith(workPoster)
          expect(reply).toHaveBeenCalledWith(poster)
          expect(mocks.uploadFile).toHaveBeenCalledExactlyOnceWith(event, expect.objectContaining({
            filepath: expect.stringMatching(/Douyin_Danmaku_.*\.mp4$/)
          }), '')
          expect(Common.removeFile).toHaveBeenCalledExactlyOnceWith(input, true)
          expect(await fs.readdir(root)).toEqual([])
          expect(mocks.downloadVideo).not.toHaveBeenCalled()
          expect(event.friend.raw.makeForwardMsg).toHaveBeenCalledOnce()
          expect(event.friend.sendMsg).toHaveBeenCalledOnce()
          for (const other of [event.friend.raw.sendMsg, event.bot.sendApi, makeForward]) expect(other).not.toHaveBeenCalled()
        } finally {
          upload.open()
          await run.done
          await fs.rm(root, { recursive: true, force: true })
        }
      })
    })

    it.each([
      { posterOk: true, state: '确认', expected: 2 },
      { posterOk: false, state: '确认', expected: 1 },
      { posterOk: true, state: '未确认', expected: 1 },
      { posterOk: false, state: '未确认', expected: 0 },
      { posterOk: false, state: '失败', expected: 0 },
      { posterOk: true, state: '失败', expected: 1 },
      { posterOk: false, state: '拒绝', expected: 0 }
    ])('S03-T4 海报=$posterOk、收图=$state，确认 $expected 次', async ({ posterOk, state, expected }) => {
      const failure = { status: 'failed', retcode: 0, data: null, message: '收图失败' }
      const rejection = new Error('收图投递异常')
      const posterReceipt = gate(posterOk ? sentOk() : false)
      const collectionReceipt = gate(state === '确认' ? collectionOk : state === '未确认' ? { status: 'ok', retcode: 0, data: {} } : failure)
      reply.mockImplementation(posterReceipt.wait)
      vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file }) })
      mocks.processImageUrl.mockResolvedValueOnce('https://example.com/comment.jpg')
      const event = commentEvent(reply, collectionReceipt.wait)
      const runWork = oneWork.runDouyinOneWork
      let counts: unknown
      const spy = vi.spyOn(oneWork, 'runDouyinOneWork').mockImplementationOnce(async (data, io) => {
        try { return await runWork(data, io) } finally { counts = [io.readOutputCount(), io.confirmed.comment] }
      })
      const run = observe(parse(['comment'], true, event))
      try {
        await Promise.race([posterReceipt.entered, collectionReceipt.entered, run.done])
        await nextTurn()
        expect(reply.mock.calls).toEqual([[poster]])
        expect(event.bot.sendApi.mock.calls.map(([action]) => action)).toEqual(['get_impl_info', 'send_group_message'])
        expect(run.outcome()).toBe('pending')
        if (posterOk) posterReceipt.open()
        else if (state === '拒绝') collectionReceipt.reject(rejection)
        else collectionReceipt.open()
        await nextTurn()
        expect(run.outcome()).toBe('pending')
        posterReceipt.open()
        collectionReceipt.open()
        await run.done
        expect(counts).toEqual([expected, expected > 0])
        if (expected) expect(run.outcome()).toBe('succeeded')
        else if (state === '失败' || state === '拒绝') expect(run.outcome()).toMatchObject({ errors: [state === '失败' ? failure : rejection] })
        else expect(run.outcome()).toBe('unresolved')
        const errors = mocks.loggerError.mock.calls.filter(([label]) => label === '[抖音] 评论图片收集失败')
        expect(errors.map(([, error]) => error)).toEqual(state === '失败' ? [expect.stringContaining(failure.message)] : state === '拒绝' ? [expect.stringContaining(rejection.message)] : [])
        expect(reply.mock.calls).toEqual([[poster]])
        expect(event.bot.sendApi).toHaveBeenCalledTimes(2)
        expect(makeForward).not.toHaveBeenCalled()
      } finally {
        posterReceipt.open()
        collectionReceipt.open()
        await run.done
        spy.mockRestore()
      }
    })

    it('S03-T5 评论收图取数和素材处理允许跨过开始时的 60 秒，海报可先确认', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const fetch = gate({ data: { comments: [] } })
      mocks.fetchWorkComments.mockImplementationOnce(fetch.wait)
      const image = gate('https://example.com/comment.jpg')
      mocks.processImageUrl.mockImplementationOnce(image.wait)
      const event = commentEvent(reply, async () => collectionOk)
      const run = observe(parse(['comment'], true, event))
      try {
        await fetch.entered
        vi.setSystemTime(Date.now() + 59_000)
        fetch.open()
        await image.entered
        await nextTurn()
        expect(reply.mock.calls).toEqual([[poster]])
        vi.setSystemTime(Date.now() + 1000)
        image.open()
        await run.done
        expect(run.outcome()).toBe('succeeded')
        expect(event.bot.sendApi).toHaveBeenCalledTimes(2)
        expect(makeForward).not.toHaveBeenCalled()
      } finally {
        fetch.open()
        image.open()
        await run.done
        vi.useRealTimers()
      }
    })

    it.each(['转发回执', '评论渲染', '海报回执', '视频交付'])('T1 扣住%s时，其他消息仍各自交付', async slow => {
      const forwardReceipt = gate(sentOk())
      const rendering = gate(poster)
      const posterReceipt = gate(sentOk())
      const video = gate(true)
      const workSubmitted = Promise.withResolvers<void>()
      const gates = { 转发回执: forwardReceipt, 评论渲染: rendering, 海报回执: posterReceipt, 视频交付: video }
      for (const [name, latch] of Object.entries(gates)) if (name !== slow) latch.open()
      mocks.render.mockImplementation(rendering.wait)
      mocks.downloadVideo.mockImplementation(video.wait)
      reply.mockImplementation((message: unknown) => {
        if (message === forward) return forwardReceipt.wait()
        if (message === poster) return posterReceipt.wait()
        if (Array.isArray(message) && message.includes('rendered-work')) workSubmitted.resolve()
        return sentOk()
      })
      const run = observe(parse(['info', 'video', 'comment']))
      try {
        if (slow === '转发回执') await Promise.all([forwardReceipt.entered, workSubmitted.promise, video.entered])
        else if (slow === '评论渲染') await rendering.entered
        else if (slow === '海报回执') await posterReceipt.entered
        else await video.entered
        await nextTurn()
        expect(run.outcome()).toBe('pending')
        if (slow !== '评论渲染') expect(reply.mock.calls.filter(([message]) => message === poster)).toEqual([[poster]])
        expect(reply.mock.calls.filter(([message]) => message === forward)).toEqual([[forward]])
      } finally {
        for (const latch of Object.values(gates)) latch.open()
        await run.done
      }
      expect(run.outcome()).toBe('succeeded')
      expect(reply.mock.calls).toHaveLength(3)
      for (const message of [workPoster, poster, forward]) expect(reply).toHaveBeenCalledWith(message)
      expect(mocks.downloadVideo).toHaveBeenCalledOnce()
    })

    it.each([
      { stage: '收集素材', other: poster, attempted: false },
      { stage: '转发构造', other: poster, attempted: false },
      { stage: '转发回执', other: poster, attempted: true },
      { stage: '海报渲染', other: forward, attempted: false },
      { stage: '海报回执', other: forward, attempted: true }
    ])('T2 仅开评论，$stage 抛错时另一条成功，错误保留动作和来源', async ({ stage, other, attempted }) => {
      const error = new Error('fixture-E17')
      const failed = other === poster ? forward : poster
      if (stage === '收集素材') mocks.processImageUrl.mockRejectedValue(error)
      else if (stage === '转发构造') makeForward.mockRejectedValue(error)
      else if (stage === '海报渲染') mocks.render.mockRejectedValue(error)
      else {
        reply.mockImplementation(async (message: unknown) => {
          if (message === failed) throw error
          return sentOk()
        })
      }

      await expect(parse()).resolves.toMatchObject({ outcome: 'succeeded' })
      expect(reply.mock.calls.filter(([message]) => message === other)).toEqual([[other]])
      expect(reply.mock.calls.filter(([message]) => message === failed)).toHaveLength(attempted ? 1 : 0)
      expect(reply).toHaveBeenCalledTimes(attempted ? 2 : 1)
      expect(mocks.processImageUrl).toHaveBeenCalledOnce()
      expect(mocks.render).toHaveBeenCalledOnce()
      expect(makeForward).toHaveBeenCalledTimes(stage === '收集素材' ? 0 : 1)
      const detail = format(...mocks.loggerError.mock.calls[0])
      expect(detail).toMatch(/耗时\d+ms/)
      expect(detail).toContain(stage === '海报渲染' ? '渲染' : stage === '收集素材' ? '素材处理' : stage === '海报回执' ? '发送' : '转发')
      const collectionAction = /转发|图片收集|收集图片/
      const posterAction = /海报|评论图(?!片)|评论卡/
      const logs = [...mocks.loggerError.mock.calls, ...vi.mocked(logger.warn).mock.calls]
      const labels = logs.filter(args => format(...args).includes(error.message)).map(([message]) => String(message))
      expect(labels).toContainEqual(expect.stringMatching(failed === forward ? collectionAction : posterAction))
      expect(labels).not.toContainEqual(expect.stringMatching(failed === forward ? posterAction : collectionAction))
    })

    it.each(['Milky', 'ICQQ'])('%s 直连转发失败保留原回执，日志只记录脱敏原因', async protocol => {
      reply.mockResolvedValue(false)
      vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file }) })
      mocks.processImageUrl.mockResolvedValueOnce(commentPage.image_url[0])
      const receipt = protocol === 'Milky' ? false : { error: [new Error('ECONNRESET https://example.org/path Authorization')] }
      const event = protocol === 'Milky' ? commentEvent(reply, async () => receipt) : icqqCommentEvent(reply)
      if ('friend' in event) event.friend.sendMsg.mockResolvedValueOnce(receipt)
      const run = observe(parse(['comment'], true, event))
      await run.done
      expect(run.outcome()).toBeInstanceOf(AggregateError)
      expect((run.outcome() as AggregateError).errors[0]).toBe(receipt)
      const reason = protocol === 'Milky' ? '宿主返回 false' : 'ECONNRESET'
      expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 评论图片收集失败', expect.stringMatching(new RegExp(`转发.*耗时\\d+ms.*${reason}`)))
      expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 评论图渲染与发送任务失败', expect.stringContaining(reason))
      expect(mocks.loggerError.mock.calls.map(args => format(...args)).join('\n')).not.toMatch(/example.org|Authorization|https?:/)
    })

    it.each(['false', 'error'])('评论海报收到宿主失败回执 %s 时记录原因，仍按未产出归账', async mode => {
      mocks.config.douyin.commentImageCollection = false
      reply.mockResolvedValue(mode === 'false' ? false : { error: [new Error('ECONNRESET https://example.org/path Authorization')] })
      await expect(parse()).resolves.toMatchObject({ outcome: 'unresolved' })
      expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 评论海报失败', expect.stringMatching(/发送.*耗时\d+ms/))
      const logs = mocks.loggerError.mock.calls.map(args => format(...args)).join('\n')
      expect(logs).toContain(mode === 'false' ? 'false' : 'ECONNRESET')
      expect(logs).not.toMatch(/example.org|Authorization|https?:/)
    })

    it('评论取数失败保留阶段与耗时，不打印 URL、认证信息或请求配置', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const failure = Object.assign(new Error('ECONNRESET https://example.org/path Authorization'), { config: { url: 'https://example.org/config' } })
      mocks.fetchWorkComments.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 1234)
        throw failure
      })
      const execution = parse()
      await expect(execution).rejects.toBeInstanceOf(AggregateError)
      await expect(execution.catch((error: AggregateError) => error.errors[0])).resolves.toBe(failure)
      expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] one_work 解析失败', 'All enabled media tasks failed')
      const logs = mocks.loggerError.mock.calls.map(args => format(...args)).join('\n')
      expect(logs).toContain('[抖音] 评论图渲染与发送任务失败')
      expect(logs).toContain('取数')
      expect(logs).toContain('耗时1234ms')
      expect(logs).toContain('ECONNRESET')
      expect(logs).not.toMatch(/example.org|Authorization|https?:/)
    })

    it('T2 共享取数抛错时作品海报和视频照发，评论两路都不启动', async () => {
      mocks.fetchWorkComments.mockRejectedValue(new Error('fixture-E18'))
      mocks.downloadVideo.mockResolvedValue(true)
      await expect(parse(['comment', 'video', 'info'])).resolves.toMatchObject({ outcome: 'succeeded' })
      expect(reply.mock.calls).toEqual([[workPoster]])
      expect(mocks.downloadVideo).toHaveBeenCalledOnce()
      expect(mocks.fetchWorkComments).toHaveBeenCalledOnce()
      expect(mocks.douyinComments).not.toHaveBeenCalled()
      expect(mocks.render).not.toHaveBeenCalled()
      expect(makeForward).not.toHaveBeenCalled()
      expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 评论图渲染与发送任务失败', expect.stringMatching(/取数.*耗时\d+ms.*fixture-E18/))
    })

    it.each(['没有评论', '关闭收集', '没有图片地址'])('T3 %s时只提交对应内容', async mode => {
      if (mode === '没有评论') mocks.douyinComments.mockResolvedValue({ CommentsData: [], image_url: [] })
      else if (mode === '关闭收集') mocks.config.douyin.commentImageCollection = false
      else mocks.douyinComments.mockResolvedValue({ ...commentPage, image_url: [] })
      await expect(parse()).resolves.toMatchObject({ outcome: 'succeeded' })
      expect(reply.mock.calls).toEqual([[mode === '没有评论' ? '这个作品没有评论 ~' : poster]])
      expect(mocks.fetchWorkComments).toHaveBeenCalledOnce()
      expect(mocks.douyinComments).toHaveBeenCalledOnce()
      expect(mocks.render).toHaveBeenCalledTimes(mode === '没有评论' ? 0 : 1)
      expect(mocks.processImageUrl).not.toHaveBeenCalled()
      expect(makeForward).not.toHaveBeenCalled()
    })

    const failedReceipt = { error: ['未发送'] }
    it.each([
      ['均未确认', false, failedReceipt, 'unresolved'],
      ['均未确认，交换回执', failedReceipt, false, 'unresolved'],
      ['仅海报确认', sentOk(), failedReceipt, 'succeeded'],
      ['仅转发确认', false, sentOk(), 'succeeded'],
      ['海报确认、转发返回 false', sentOk(), false, 'succeeded'],
      ['海报带 error、转发确认', failedReceipt, sentOk(), 'succeeded'],
      ['空对象沿用宿主成功判据', {}, false, 'succeeded']
    ] as const)('T4 两路正常返回：%s', async (_name, posterResult, forwardResult, outcome) => {
      reply.mockImplementation(async (message: unknown) => message === poster ? posterResult : forwardResult)
      await expect(parse()).resolves.toMatchObject({ outcome })
      expect(reply).toHaveBeenCalledTimes(2)
      expect(reply).toHaveBeenCalledWith(poster)
      expect(reply).toHaveBeenCalledWith(forward)
    })

    it('T4 只发海报且宿主返回 false，解析没有产出', async () => {
      mocks.config.douyin.commentImageCollection = false
      reply.mockResolvedValue(false)
      await expect(parse()).resolves.toMatchObject({ outcome: 'unresolved' })
      expect(reply.mock.calls).toEqual([[poster]])
    })

    it.each([poster, forward])('T4 %s 抛错、另一条回执为 false，零产出仍走错误路径', async failed => {
      reply.mockImplementation(async (message: unknown) => {
        if (message === failed) throw new Error('宿主发送失败')
        return false
      })
      await expect(parse()).rejects.toBeInstanceOf(AggregateError)
      expect(reply).toHaveBeenCalledTimes(2)
      expect(reply).toHaveBeenCalledWith(poster)
      expect(reply).toHaveBeenCalledWith(forward)
    })

    it('T4 渲染返回空消息且未开收集，不交宿主、不计产出', async () => {
      mocks.config.douyin.commentImageCollection = false
      mocks.render.mockResolvedValue([])
      await expect(parse()).resolves.toMatchObject({ outcome: 'unresolved' })
      expect(reply).not.toHaveBeenCalled()
    })

    it('T4 两路都实际抛错且无产出，保留全失败异常', async () => {
      mocks.render.mockRejectedValue(new Error('fixture-poster'))
      makeForward.mockRejectedValue(new Error('fixture-forward'))
      await expect(parse()).rejects.toBeInstanceOf(AggregateError)
      expect(mocks.render).toHaveBeenCalledOnce()
      expect(makeForward).toHaveBeenCalledOnce()
      expect(reply).not.toHaveBeenCalled()
    })

    it.each([poster, forward])('T4 扣住 %s 回执，另一条已确认也等待超过 60 秒的回执', async slow => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const held = gate(sentOk())
      reply.mockImplementation((message: unknown) => message === slow ? held.wait() : sentOk())
      const run = observe(parse())
      try {
        await held.entered
        await vi.advanceTimersByTimeAsync(59_999)
        expect(run.outcome()).toBe('pending')
        await vi.advanceTimersByTimeAsync(2)
        expect(run.outcome()).toBe('pending')
        expect(reply).toHaveBeenCalledWith(slow === poster ? forward : poster)
      } finally {
        held.open()
        await run.done
        await nextTurn()
      }
      expect(run.outcome()).toBe('succeeded')
      expect(reply).toHaveBeenCalledTimes(2)
    })

    describe('从评论支线启动计时', () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      })

      it('S4 只有作品海报迟到确认，评论和视频均失败时仍抛全失败异常', async () => {
        const receipt = gate(sentOk())
        const video = gate(false)
        mocks.fetchWorkComments.mockRejectedValue(new Error('评论取数失败'))
        mocks.downloadVideo.mockImplementation(video.wait)
        reply.mockImplementation(receipt.wait)
        const run = observe(parse(['info', 'comment', 'video']))
        try {
          await Promise.all([receipt.entered, video.entered])
          expect(reply.mock.calls).toEqual([[workPoster]])
          await vi.advanceTimersByTimeAsync(60_000)
          receipt.open()
          await nextTurn()
          expect(run.outcome()).toBe('pending')
          video.reject(new Error('视频发送失败'))
          await run.done
          expect(run.outcome()).toBeInstanceOf(AggregateError)
        } finally {
          receipt.open()
          video.open()
          await run.done
        }
      })

      it.each(['海报', '转发', '空评论提示'])('T5 第 59 秒才取到评论，59,999 ms 就绪的%s仍可提交', async action => {
        const fetch = gate({ data: { comments: [] } })
        const ready = gate(action === '转发' ? forward : poster)
        const empty = gate({ CommentsData: [], image_url: [] })
        mocks.fetchWorkComments.mockImplementation(fetch.wait)
        if (action === '空评论提示') mocks.douyinComments.mockImplementation(empty.wait)
        else if (action === '转发') makeForward.mockImplementation(ready.wait)
        else mocks.render.mockImplementation(ready.wait)
        const run = observe(parse())
        try {
          await fetch.entered
          await vi.advanceTimersByTimeAsync(59_000)
          fetch.open()
          await (action === '空评论提示' ? empty.entered : ready.entered)
          await vi.advanceTimersByTimeAsync(999)
          expect(run.outcome()).toBe('pending')
          const message = action === '转发' ? forward : action === '海报' ? poster : '这个作品没有评论 ~'
          expect(reply).not.toHaveBeenCalledWith(message)
          empty.open()
          ready.open()
          await nextTurn()
          expect(reply).toHaveBeenCalledWith(message)
          expect(run.outcome()).toBe('succeeded')
        } finally {
          fetch.open()
          ready.open()
          empty.open()
          await run.done
        }
      })

      it.each(['海报渲染', '转发构造', '空评论提示'])('T5 %s跨过 60 秒才就绪，照常提交并核对回执', async action => {
        const fetch = gate({ data: { comments: [] } })
        const ready = gate(action === '转发构造' ? forward : poster)
        const empty = gate({ CommentsData: [], image_url: [] })
        mocks.fetchWorkComments.mockImplementation(fetch.wait)
        if (action === '空评论提示') mocks.douyinComments.mockImplementation(empty.wait)
        else if (action === '转发构造') makeForward.mockImplementation(ready.wait)
        else mocks.render.mockImplementation(ready.wait)
        reply.mockResolvedValue(false)
        const run = observe(parse())
        try {
          await fetch.entered
          await vi.advanceTimersByTimeAsync(59_000)
          fetch.open()
          await (action === '空评论提示' ? empty.entered : ready.entered)
          await vi.advanceTimersByTimeAsync(999)
          expect(run.outcome()).toBe('pending')
          await vi.advanceTimersByTimeAsync(1)
          expect(run.outcome()).toBe('pending')
          const submitted = [...reply.mock.calls]
          await vi.advanceTimersByTimeAsync(1)
          ready.open()
          empty.open()
          await nextTurn()
          expect(reply.mock.calls).toEqual([...submitted, [action === '转发构造' ? forward : action === '海报渲染' ? poster : '这个作品没有评论 ~']])
          expect(run.outcome()).toBe('unresolved')
        } finally {
          fetch.open()
          ready.open()
          empty.open()
          await run.done
          await nextTurn()
        }
      })

      it.each(['成功', '拒绝'])('T5 只开评论，第 60 秒收到%s回执，不重试也不补发', async late => {
        mocks.config.douyin.commentImageCollection = false
        const receipt = gate(sentOk())
        reply.mockImplementation(receipt.wait)
        const run = observe(parse())
        try {
          await receipt.entered
          expect(reply.mock.calls).toEqual([[poster]])
          await vi.advanceTimersByTimeAsync(60_000)
          expect(run.outcome()).toBe('pending')
          if (late === '成功') receipt.open()
          else receipt.reject(new Error('宿主迟到的拒绝'))
          await nextTurn()
          expect(reply.mock.calls).toEqual([[poster]])
          if (late === '成功') expect(run.outcome()).toBe('succeeded')
          else expect(run.outcome()).toBeInstanceOf(AggregateError)
        } finally {
          receipt.open()
          await run.done
          await nextTurn()
        }
      })

      it('T5/M4 先处理第 60 秒的评论成功回执，再结束无产出的视频，解析成功', async () => {
        mocks.config.douyin.commentImageCollection = false
        const receipt = gate(sentOk())
        const video = gate(false)
        reply.mockImplementation(receipt.wait)
        mocks.downloadVideo.mockImplementation(video.wait)
        const run = observe(parse(['comment', 'video']))
        try {
          await Promise.all([receipt.entered, video.entered])
          expect(reply.mock.calls).toEqual([[poster]])
          await vi.advanceTimersByTimeAsync(60_000)
          expect(run.outcome()).toBe('pending')
          receipt.open()
          await nextTurn()
          expect(run.outcome()).toBe('pending')
          video.open()
          await nextTurn()
          expect(run.outcome()).toBe('succeeded')
          expect(reply.mock.calls).toEqual([[poster]])
          expect(mocks.downloadVideo).toHaveBeenCalledOnce()
        } finally {
          receipt.open()
          video.open()
          await run.done
        }
      })

      it.each([
        { media: '烧录视频', deadline: 180_000 },
        { media: '三张图集', deadline: 90_000 }
      ])('T6 评论等待不删除仍在交付的$media，媒体在 $deadline ms 收口', async ({ media, deadline }) => {
        mocks.config.douyin.commentImageCollection = false
        const comment = gate(sentOk())
        const delivery = gate(true)
        const isVideo = media === '烧录视频'
        const path = isVideo ? 'tmp/input.mp4' : 'tmp/live.jpg'
        const imagesReady = gate({ results: [], tempFiles: [{ filepath: path, totalBytes: 1 }], generatedLivePhoto: false })
        let mediaSignal: AbortSignal | undefined
        const realRun = mediaTaskModule.runMediaTasks
        const runner = vi.spyOn(mediaTaskModule, 'runMediaTasks').mockImplementationOnce((tasks, options) => {
          const image = tasks.image
          if (image && typeof image !== 'function') {
            expect(image.prepareTimeoutMs).toBe(90_000)
            tasks.image = {
              ...image,
              prepare: async signal => {
                const prepared = await image.prepare(signal)
                return {
                  ...prepared,
                  send: (signal, deadlineAt) => {
                    mediaSignal = signal
                    expect(deadlineAt - Date.now()).toBe(60_000)
                    return prepared.send(signal, deadlineAt)
                  }
                }
              }
            }
          }
          return realRun(tasks, options)
        })
        if (isVideo) {
          mocks.fetchDanmakuList.mockResolvedValue({ data: { danmaku_list: danmakuList } })
          mocks.burnDouyinDanmaku.mockImplementationOnce((_input, _list, _output, options: { signal: AbortSignal }) => {
            mediaSignal = options.signal
            return true
          })
          mocks.uploadFile.mockImplementationOnce(delivery.wait)
        } else {
          const { buildLivePhotoMessagesBatch } = await import('../../src/module/platform/common/live-photo')
          mocks.config.douyin.douyinTip = ['image']
          mocks.parseWork.mockResolvedValue({
            data: {
              aweme_detail: {
                ...workResponse.data.aweme_detail,
                aweme_type: 68,
                is_slides: false,
                video: undefined,
                images: [1, 2, 3].map(index => ({ clip_type: 4, url_list: [`https://example.com/${index}.jpg`] }))
              }
            }
          })
          vi.mocked(buildLivePhotoMessagesBatch).mockImplementationOnce(imagesReady.wait)
          makeForward.mockResolvedValue('gallery')
        }
        reply.mockImplementation((message: unknown) => message === poster ? comment.wait() : delivery.wait())
        const run = observe(parse(isVideo ? ['comment', 'video'] : ['comment', 'image'], isVideo))
        try {
          await comment.entered
          if (!isVideo) {
            await imagesReady.entered
            await vi.advanceTimersByTimeAsync(30_000)
            imagesReady.open()
          }
          await delivery.entered
          expect(reply).toHaveBeenCalledWith(poster)
          if (isVideo) expect(mocks.uploadFile).toHaveBeenCalledOnce()
          else expect(reply).toHaveBeenCalledWith('gallery')
          await vi.advanceTimersByTimeAsync(isVideo ? 60_000 : 30_000)
          expect(run.outcome()).toBe('pending')
          expect(Common.removeFile).not.toHaveBeenCalled()
          expect(mediaSignal?.aborted).toBe(false)
          await vi.advanceTimersByTimeAsync(deadline - 60_000 - 1)
          expect(run.outcome()).toBe('pending')
          expect(mediaSignal?.aborted).toBe(false)
          await vi.advanceTimersByTimeAsync(1)
          expect(mediaSignal?.aborted).toBe(true)
          expect(run.outcome()).toBe('pending')
          comment.reject(new Error('评论发送失败'))
          await run.done
          expect(run.outcome()).toBeInstanceOf(AggregateError)
          expect(run.outcome()).toMatchObject({
            errors: expect.arrayContaining([expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT', timeoutMs: isVideo ? 180_000 : 60_000 })])
          })
          expect(Common.removeFile).not.toHaveBeenCalled()
          delivery.open()
          await nextTurn()
          expect(Common.removeFile).toHaveBeenCalledExactlyOnceWith(path, true)
          if (isVideo) expect(mocks.uploadFile).toHaveBeenCalledOnce()
          else expect(makeForward).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.any(Array), '图集内容')
          comment.open()
          await nextTurn()
          expect(run.outcome()).toBeInstanceOf(AggregateError)
        } finally {
          imagesReady.open()
          comment.open()
          delivery.open()
          mocks.config.douyin.douyinTip = []
          await Promise.allSettled([run.done, ...reply.mock.results.map(result => result.value), ...vi.mocked(buildGalleryBatch).mock.results.map(result => result.value), ...mocks.uploadFile.mock.results.map(result => result.value)])
          await nextTurn()
          runner.mockRestore()
        }
      })
    })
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
  it('外层取消：下载收到已 abort 的 signal，晚到的原片不再上传，也不回落去下原视频', async () => {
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
      const controller = new AbortController()
      const { RequestTimeoutError } = await import('../../src/module/utils/Network/request-guard')
      const execution = parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true }, { signal: controller.signal })
      await vi.waitFor(() => expect(mocks.downloadFile).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS)
      expect(controller.signal.aborted).toBe(false)
      controller.abort(new RequestTimeoutError(PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS))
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
  it('外层取消：被取消的烧弹幕下载不再打「将发送原视频」，失败只由守卫记一条', async () => {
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
      const controller = new AbortController()
      const { RequestTimeoutError } = await import('../../src/module/utils/Network/request-guard')
      const execution = parser.parse({ type: 'one_work', aweme_id: 'work-1', is_mp4: true }, { signal: controller.signal })
      await vi.waitFor(() => expect(mocks.downloadFile).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS)
      expect(controller.signal.aborted).toBe(false)
      controller.abort(new RequestTimeoutError(PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS))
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
