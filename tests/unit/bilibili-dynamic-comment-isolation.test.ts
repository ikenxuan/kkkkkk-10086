import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs/promises'
import { setImmediate as nextTurn } from 'node:timers/promises'
import axios from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'
import { wasMessageSent } from '../../src/module/utils/primitives/send-result'
import { sanitizeFilenameSegment } from '../../src/module/utils/media/filename'
import type { ParseExecutionContext } from '../../src/module/utils/parse/ParseScheduler'

const videoWaitSpy = vi.hoisted(() => vi.fn())
const videoScopeSpy = vi.hoisted(() => vi.fn())
vi.mock('../../src/module/utils/parse/ParseScheduler', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/module/utils/parse/ParseScheduler')>()
  return { ...actual, withVideoWait: videoWaitSpy.mockImplementation(actual.withVideoWait) }
})
vi.mock('../../src/runtime/onebot-video', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/runtime/onebot-video')>()
  return { ...actual, withOneBotVideoScope: videoScopeSpy.mockImplementation(actual.withOneBotVideoScope) }
})

afterEach(() => {
  if (mocks.bilibiliApi.fetchDynamicDetail.mock.calls.length === 0) return
  expect(videoWaitSpy).not.toHaveBeenCalled()
  expect(videoScopeSpy).not.toHaveBeenCalled()
  expect(mocks.downloadVideo).not.toHaveBeenCalled()
})

/**
 * `dynamic_info` 里评论图不能再带走正文。
 *
 * 这条支线原来是 fan-out 之前的一次裸 `await softFetch(fetchComments)`，而
 * `dynamic_info` 整条是串行的、没接 `runMediaTasks` —— 白名单外的硬失败
 * （-352 风控、超时、其它业务码）一抛就是整条动态都不发：图文、纯图、纯文、
 * 转发、专栏一张都出不来。渲染侧同样危险，AV 动态里评论卡排在正文**之前**。
 *
 * 12061（UP 主关了评论区）是白名单内的软失败，走的是另一条路，这里一并钉住
 * 免得修硬失败时把它的提示语弄丢。
 */

const mocks = vi.hoisted(() => ({
  render: vi.fn(),
  processImageUrl: vi.fn(),
  makeForwardMsg: vi.fn(),
  livePhotoBatch: vi.fn(),
  livePhotoTip: vi.fn(),
  removeFile: vi.fn(),
  imageDirectories: { images: '' },
  networkData: vi.fn(),
  downloadVideo: vi.fn(),
  checkCk: vi.fn(),
  genParams: vi.fn(),
  requestConfig: vi.fn((cookie?: string) => ({ anonymous: cookie === '' })),
  logError: vi.fn<(message: string, error: unknown) => void>(),
  bilibiliApi: {
    fetchDynamicDetail: vi.fn(),
    fetchUserCard: vi.fn(),
    fetchComments: vi.fn(),
    fetchVideoInfo: vi.fn(),
    fetchVideoStreamUrl: vi.fn(),
    fetchBangumiInfo: vi.fn(),
    fetchArticleInfo: vi.fn(),
    fetchArticleContent: vi.fn()
  },
  config: {
    getConfig: vi.fn(),
    app: { parseTip: false, removeCache: true },
    upload: { imageSendMode: 'url', usefilelimit: false },
    bilibili: {
      // 旧键写法：hasBilibiliContent 在没配 sendContent 时读的就是它
      bilibiliTip: ['动态', '评论图'] as string[],
      sendContent: [] as string[],
      bilibilinumcomments: 5,
      displayContent: ['cover', 'title', 'author', 'stats', 'desc'],
      videoInfoMode: 'image',
      showDanmakuInVideoInfo: false,
      videopriority: true,
      videoQuality: 80,
      burnDanmaku: false
    },
    cookies: { bilibili: 'SESSDATA=test' }
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: mocks.config, resolveProxy: () => false }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: mocks.imageDirectories,
    mkdir: async (directory: string) => fs.mkdir(directory, { recursive: true }),
    removeFile: mocks.removeFile
  }
}))

vi.mock('../../src/module/utils/index', async () => {
  class Base {}

  return {
    Base,
    ...(await import('../../src/module/utils/host/event-forward')),
    Render: mocks.render,
    Config: mocks.config,
    Networks: class { getData = mocks.networkData },
    mergeFile: vi.fn(),
    Common: {
      count: (value: unknown) => String(value ?? 0),
      convertTimestampToDateTime: () => '2026-08-18 08:00:00',
      getCurrentTime: () => '2026-08-18 08:01:00',
      useDarkTheme: () => false,
      removeFile: mocks.removeFile
    },
    baseHeaders: {},
    downloadFile: vi.fn(),
    uploadFile: vi.fn(),
    downloadVideo: mocks.downloadVideo,
    processImageUrl: mocks.processImageUrl,
    sanitizeFilenameSegment,
    wasMessageSent
  }
})

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: new Proxy({}, {
    get: (_target, prop) => {
      throw new Error(`不该读模块级 bilibiliFetcher.${String(prop)}，取数应走 this.amagi.bilibili`)
    }
  }),
  buildAmagiRequestConfig: mocks.requestConfig
}))

vi.mock('../../src/module/platform/bilibili/gen-params', () => ({
  checkCk: mocks.checkCk,
  genParams: mocks.genParams
}))

// 只替 bilibiliComments：同模块的 mapping_table / oid 是纯映射，dynamic_info 这条路要用真实现
vi.mock('../../src/module/platform/bilibili/parse/comments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/module/platform/bilibili/parse/comments')>()
  return { ...actual, bilibiliComments: vi.fn(actual.bilibiliComments) }
})

vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: mocks.livePhotoBatch,
  buildLivePhotoTipMessage: mocks.livePhotoTip
}))

vi.mock('../../src/module/platform/common/danmaku', () => ({
  burnDanmaku: vi.fn()
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: mocks.makeForwardMsg }
}))

import { Bilibili } from '../../src/module/platform/bilibili/parse/bilibili'
import { bilibiliComments } from '../../src/module/platform/bilibili/parse/comments'

const userProfile = {
  data: {
    data: {
      card: {
        name: '测试UP',
        face: 'https://i.example.com/avatar.jpg',
        mid: 10086,
        attention: 12,
        pendant: { image: '' },
        vip: { status: 1, nickname_color: '#FB7299' }
      },
      follower: 34,
      like_num: 56
    }
  }
}

const moduleAuthor = {
  mid: 10086,
  name: '测试UP',
  face: 'https://i.example.com/avatar.jpg',
  pendant: { image: '' },
  pub_time: '刚刚',
  pub_ts: 1_723_900_000
}

const moduleStat = {
  like: { count: 8 },
  comment: { count: 7 },
  forward: { count: 6 }
}

/** 图文动态的正文和评论共用这条详情，但不依赖对方的发送结果。 */
const drawDynamic = {
  data: {
    data: {
      follower: 34,
      item: {
        id_str: '888',
        type: 'DYNAMIC_TYPE_DRAW',
        basic: { rid_str: '1' },
        modules: {
          module_author: moduleAuthor,
          module_dynamic: {
            major: {
              opus: {
                pics: [{ url: 'https://i.example.com/1.jpg' }],
                summary: { text: '动态正文', rich_text_nodes: [] }
              }
            }
          },
          module_stat: moduleStat
        }
      }
    }
  }
}

/** 视频动态：评论卡排在正文卡**之前**，所以渲染一抛正文就没了 */
const avDynamic = {
  data: {
    data: {
      follower: 34,
      item: {
        id_str: '999',
        type: 'DYNAMIC_TYPE_AV',
        basic: { comment_id_str: '123' },
        modules: {
          module_author: moduleAuthor,
          module_dynamic: {
            desc: { text: '来看视频', rich_text_nodes: [] },
            major: {
              type: 'MAJOR_TYPE_ARCHIVE',
              archive: { bvid: 'BV1dyn', duration_text: '03:20' }
            }
          },
          module_stat: moduleStat
        }
      }
    }
  }
}

/** 纯文动态：原来它只查数量、不查「评论图」开关，关掉开关照样出评论卡 */
const wordDynamic = {
  data: {
    data: {
      follower: 34,
      item: {
        id_str: '777',
        type: 'DYNAMIC_TYPE_WORD',
        basic: { rid_str: '1' },
        modules: {
          module_author: moduleAuthor,
          module_dynamic: {
            major: { opus: { pics: [], summary: { text: '纯文正文', rich_text_nodes: [] } } }
          },
          module_stat: moduleStat
        }
      }
    }
  }
}

const articleDynamic = structuredClone(wordDynamic)
articleDynamic.data.data.item.type = 'DYNAMIC_TYPE_ARTICLE'

const videoInfo = {
  data: {
    data: {
      title: '视频标题',
      bvid: 'BV1dyn',
      aid: 123,
      desc: '视频简介',
      desc_v2: [],
      pic: 'https://i.example.com/cover.jpg',
      ctime: 1_723_900_000,
      pages: [{ cid: 1, duration: 120 }],
      owner: { mid: 10086, name: '测试UP', face: 'https://i.example.com/owner.jpg' },
      stat: { like: 1, reply: 2, share: 3, view: 4, coin: 5, favorite: 6, danmaku: 7 }
    }
  }
}

const poster = 'bilibili/dynamic/DYNAMIC_TYPE_DRAW'
const comment = 'bilibili/comment'
const notice = 'UP主已关闭评论区，无法获取评论'
const forward = { type: 'forward' }
const confirmed = { message_id: '已发送' }
const failedReceipt = { error: [new Error('宿主未发送')] }
const urls = ['https://i.example.com/1.jpg', 'https://i.example.com/2.jpg', 'https://i.example.com/3.jpg']
const imageSegments = urls.map(url => ({ type: 'image', url: `processed:${url}` }))
const commentsResponse = { data: { code: 0, data: { replies: [{ member: { uname: '读者' }, content: { message: '评论一条' } }] } } }

const drawWithPics = (count: number) => {
  const dynamic = structuredClone(drawDynamic)
  dynamic.data.data.item.modules.module_dynamic.major.opus.pics = urls.slice(0, count).map(url => ({ url }))
  return dynamic
}

const startDynamic = (dynamic: unknown, respond: (message: unknown) => unknown = () => confirmed, adapter = 'OneBot', context?: ParseExecutionContext, eventFields?: object) => {
  mocks.bilibiliApi.fetchDynamicDetail.mockResolvedValue(dynamic)
  const reply = vi.fn(async (message: unknown) => await respond(message))
  const event = { bot: { adapter }, ...eventFields, reply }
  const subject = Object.create(Bilibili.prototype) as Bilibili
  Object.assign(subject, {
    Type: 'dynamic_info',
    e: event,
    amagi: { bilibili: mocks.bilibiliApi },
    headers: {}
  })
  const result = subject.parse({ type: 'dynamic_info', dynamic_id: '888' } as never, context)
  const finished = vi.fn<(outcome: unknown) => void>()
  const settled = result.then(value => finished(value.outcome), error => finished(error))
  return { event, reply, messages: () => reply.mock.calls.map(([message]) => message), result, finished, settled }
}

/** 走一遍 dynamic_info，返回被渲染过的模板、宿主收到的消息和解析结果。 */
const parseDynamic = async (dynamic: unknown) => {
  const run = startDynamic(dynamic)
  const { outcome } = await run.result
  return {
    rendered: mocks.render.mock.calls.map(([template]) => String(template)),
    replies: run.messages(),
    outcome
  }
}

const expectMessages = (messages: unknown[], expected: unknown[]) => {
  expect(messages).toHaveLength(expected.length)
  expect(messages).toEqual(expect.arrayContaining(expected))
}

const closedComments = (code = 12061) => Object.assign(new Error('评论区已关闭'), { code })

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('logger', {
    debug: vi.fn(),
    error: mocks.logError,
    info: vi.fn(),
    warn: vi.fn(),
    mark: vi.fn(),
    green: (value: unknown) => String(value),
    yellow: (value: unknown) => String(value)
  })
  vi.stubGlobal('segment', {
    text: vi.fn((text: string) => ({ type: 'text', text })),
    image: vi.fn((url: string) => ({ type: 'image', url }))
  })

  mocks.config.getConfig.mockReturnValue({})
  mocks.config.app.parseTip = false
  mocks.config.app.removeCache = true
  mocks.config.upload.imageSendMode = 'url'
  mocks.config.bilibili.videoInfoMode = 'image'
  mocks.config.bilibili.videopriority = true
  mocks.config.bilibili.displayContent = ['cover', 'title', 'author', 'stats', 'desc']
  mocks.config.bilibili.bilibiliTip = ['动态', '评论图']
  mocks.config.bilibili.sendContent = []
  mocks.config.bilibili.bilibilinumcomments = 5
  mocks.processImageUrl.mockImplementation(async (url: string) => `processed:${url}`)
  mocks.makeForwardMsg.mockResolvedValue(forward)
  mocks.render.mockImplementation(async (template: string) => template)
  mocks.livePhotoBatch.mockResolvedValue({ results: [], tempFiles: [], generatedLivePhoto: false })
  mocks.removeFile.mockReset().mockResolvedValue(undefined)
  mocks.bilibiliApi.fetchUserCard.mockResolvedValue(userProfile)
  mocks.bilibiliApi.fetchComments.mockResolvedValue(commentsResponse)
  mocks.bilibiliApi.fetchVideoInfo.mockResolvedValue(videoInfo)
  mocks.bilibiliApi.fetchVideoStreamUrl.mockResolvedValue({ data: { data: { durl: [{ url: 'https://i.example.com/video.mp4', size: 1024 }] } } })
  mocks.bilibiliApi.fetchBangumiInfo.mockResolvedValue({
    data: { result: { title: '番剧标题', season_id: 123, episodes: [{ ep_id: 321, cid: 1, share_copy: '第一集' }] } }
  })
  mocks.checkCk.mockResolvedValue({ Status: 'isLogin', isVIP: false })
  mocks.genParams.mockResolvedValue('')
  mocks.networkData.mockResolvedValue({ result: { durl: [{ url: 'https://i.example.com/episode.mp4', size: 1024 }] } })
  mocks.downloadVideo.mockReset().mockResolvedValue(true)
  mocks.bilibiliApi.fetchArticleInfo.mockResolvedValue({ data: { data: { title: '专栏标题' } } })
  mocks.bilibiliApi.fetchArticleContent.mockResolvedValue({ data: { data: { id: '1', content: '专栏正文' } } })
})

describe('Bilibili.parse 普通视频与选集阶段', () => {
  const createVideoSubject = (type: 'one_video' | 'bangumi_video_info', respond: (message: unknown) => unknown = () => confirmed) => {
    const subject = Object.create(Bilibili.prototype) as Bilibili
    const reply = vi.fn(async (message: unknown) => await respond(message))
    const getvideo = vi.fn<Bilibili['getvideo']>().mockResolvedValue(true)
    const mkMsg = vi.fn((message: unknown) => message)
    Object.assign(subject, { Type: type, e: { reply }, amagi: { bilibili: mocks.bilibiliApi }, headers: {}, getvideo, mkMsg })
    return { subject, reply, getvideo, mkMsg }
  }

  afterEach(() => vi.useRealTimers())

  it.each(['one_video', 'bangumi_video_info'] as const)('R1：真实%s入口把本次取消传到视频路径', async type => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(0)
    mocks.config.bilibili.bilibiliTip = ['视频']
    mocks.config.bilibili.videopriority = false
    const registerDeadline = vi.fn()
    const { subject, getvideo } = createVideoSubject(type)
    getvideo.mockImplementation(Bilibili.prototype.getvideo.bind(subject))
    const signals: AbortSignal[] = []
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const cancelled = new Error(`取消第${attempt + 1}次解析`)
      mocks.downloadVideo.mockImplementationOnce(async (_event, { signal }: { signal?: AbortSignal }) => {
        if (signal) signals.push(signal)
        entered.resolve()
        await release.promise
        signal?.throwIfAborted()
        return true
      })
      const operation = subject.parse(type === 'one_video'
        ? { type, bvid: 'BV1dyn' }
        : { type, realid: '321', isEpid: true, Episode: '1' }, { signal: controller.signal, registerDeadline })
      const settled = operation.catch(error => error)
      try {
        await entered.promise
        expect(signals).toHaveLength(attempt + 1)
        expect(signals[attempt].aborted).toBe(false)
        if (type === 'bangumi_video_info') expect(signals[attempt]).toBe(controller.signal)
        controller.abort(cancelled)
        await nextTurn()
        expect(signals[attempt].aborted).toBe(true)
        expect(signals[attempt].reason).toBe(cancelled)
        release.resolve()
        expect(await settled).not.toMatchObject({ outcome: 'succeeded' })
      } finally {
        release.resolve()
        await Promise.allSettled([operation, settled, ...getvideo.mock.results.map(result => result.value), ...mocks.downloadVideo.mock.results.map(result => result.value)])
      }
    }
    expect(signals[0]).not.toBe(signals[1])
    expect(getvideo).toHaveBeenCalledTimes(2)
    expect(mocks.downloadVideo).toHaveBeenCalledTimes(2)
    expect(registerDeadline.mock.calls).toEqual(type === 'one_video' ? [[300_000], [300_000]] : [])
    expect(subject).not.toHaveProperty('context')
  })

  it.each(['普通详情', '普通流地址', '选集详情', '选集流地址'] as const)('R1：%s返回前取消，不再启动后继', async stage => {
    mocks.config.bilibili.bilibiliTip = ['视频']
    const type = stage.startsWith('普通') ? 'one_video' : 'bangumi_video_info'
    const boundary = stage === '普通详情'
      ? mocks.bilibiliApi.fetchVideoInfo
      : stage === '普通流地址'
        ? mocks.bilibiliApi.fetchVideoStreamUrl
        : stage === '选集详情' ? mocks.bilibiliApi.fetchBangumiInfo : mocks.networkData
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    boundary.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return {}
    })
    const controller = new AbortController()
    const cancelled = new Error('取数期间取消')
    const registerDeadline = vi.fn()
    const { subject, reply, getvideo } = createVideoSubject(type)
    const operation = subject.parse(type === 'one_video'
      ? { type, bvid: 'BV1dyn' }
      : { type, realid: '321', isEpid: true, Episode: '1' }, { signal: controller.signal, registerDeadline })
    const settled = operation.catch(error => error)
    try {
      await entered.promise
      const previousReplies = reply.mock.calls.length
      controller.abort(cancelled)
      await nextTurn()
      release.resolve()
      expect(await settled).toBe(cancelled)
      expect(reply).toHaveBeenCalledTimes(previousReplies)
      expect(getvideo).not.toHaveBeenCalled()
      expect(mocks.render).not.toHaveBeenCalled()
      expect(registerDeadline).not.toHaveBeenCalled()
      if (stage === '普通详情') expect(mocks.bilibiliApi.fetchVideoStreamUrl).not.toHaveBeenCalled()
      if (stage === '选集详情') {
        expect(mocks.genParams).not.toHaveBeenCalled()
        expect(mocks.networkData).not.toHaveBeenCalled()
      }
    } finally {
      release.resolve()
      await Promise.allSettled([operation, settled, ...boundary.mock.results.map(result => result.value)])
    }
  })

  it('R2：普通视频Render在60100ms返回，海报不再发送', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(0)
    mocks.config.bilibili.bilibiliTip = ['简介']
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    mocks.render.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return 'video-poster'
    })
    const { subject, reply } = createVideoSubject('one_video')
    const operation = subject.parse({ type: 'one_video', bvid: 'BV1dyn' })
    const settled = operation.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(60_100)
      expect(await settled).toBeInstanceOf(AggregateError)
      expect(reply).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.allSettled([operation, settled, ...mocks.render.mock.results.map(result => result.value)])
      await nextTurn()
    }
    expect(reply).not.toHaveBeenCalled()
    expect(mocks.logError).toHaveBeenCalledWith(
      expect.stringContaining('视频信息海报/回复任务失败'),
      expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 60_000 })
    )
  })

  it('R2：普通视频海报准备59000ms、发送2000ms仍成功', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(0)
    mocks.config.bilibili.bilibiliTip = ['简介']
    const renderEntered = Promise.withResolvers<void>()
    const renderRelease = Promise.withResolvers<void>()
    const sendEntered = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<void>()
    mocks.render.mockImplementationOnce(async () => {
      renderEntered.resolve()
      await renderRelease.promise
      return 'video-poster'
    })
    const { subject, reply } = createVideoSubject('one_video', async () => {
      sendEntered.resolve()
      await receipt.promise
      return confirmed
    })
    const registerDeadline = vi.fn()
    const finished = vi.fn()
    const operation = subject.parse({ type: 'one_video', bvid: 'BV1dyn' }, { signal: new AbortController().signal, registerDeadline })
    const settled = operation.then(finished, finished)
    try {
      await renderEntered.promise
      expect(reply).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(59_000)
      renderRelease.resolve()
      await sendEntered.promise
      await vi.advanceTimersByTimeAsync(2_000)
      expect(finished).not.toHaveBeenCalled()
      receipt.resolve()
      await expect(operation).resolves.toMatchObject({ outcome: 'succeeded' })
      expect(reply).toHaveBeenCalledExactlyOnceWith('video-poster')
      expect(registerDeadline).toHaveBeenCalledExactlyOnceWith(240_000)
    } finally {
      renderRelease.resolve()
      receipt.resolve()
      await Promise.allSettled([operation, settled, ...mocks.render.mock.results.map(result => result.value), ...reply.mock.results.map(result => result.value)])
    }
  })

  it('R2：普通视频海报回执到绝对截止，timer未派发也不记成功', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(0)
    mocks.config.bilibili.bilibiliTip = ['简介', '评论图']
    mocks.bilibiliApi.fetchComments.mockResolvedValue({ data: { data: { replies: [] } } })
    const entered = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<void>()
    const { subject, reply } = createVideoSubject('one_video', async () => {
      entered.resolve()
      await receipt.promise
      return confirmed
    })
    const operation = subject.parse({ type: 'one_video', bvid: 'BV1dyn' })
    const settled = operation.catch(error => error)
    try {
      await entered.promise
      await nextTurn()
      vi.setSystemTime(60_000)
      receipt.resolve()
      await expect(operation).resolves.toMatchObject({ outcome: 'unresolved' })
      expect(reply).toHaveBeenCalledExactlyOnceWith('bilibili/videoInfo')
    } finally {
      receipt.resolve()
      await Promise.allSettled([operation, settled, ...reply.mock.results.map(result => result.value)])
    }
  })

  it('R2：普通视频文字模式保留字段顺序和链接', async () => {
    mocks.config.bilibili.bilibiliTip = ['简介']
    mocks.config.bilibili.videoInfoMode = 'text'
    mocks.config.bilibili.displayContent = ['desc', 'author', 'cover', 'title']
    const { subject, reply, mkMsg } = createVideoSubject('one_video')
    await expect(subject.parse({ type: 'one_video', bvid: 'BV1dyn' })).resolves.toMatchObject({ outcome: 'succeeded' })
    const content = [
      { type: 'image', url: 'processed:https://i.example.com/cover.jpg' },
      '\n📺 标题: 视频标题\n',
      '\n👤 作者: 测试UP\n',
      '\n\n📝 简介: 视频简介'
    ]
    expect(mkMsg).toHaveBeenCalledExactlyOnceWith(content, [{ text: '视频链接', link: 'https://b23.tv/BV1dyn' }])
    expect(reply).toHaveBeenCalledExactlyOnceWith(content)
  })
})

describe('dynamic_info 的评论图不再带走正文', () => {
  it.each(['确认', '未确认', '抛错'] as const)('S03-T6 纯文动态的关评提示由外层普通回复收口：%s', async state => {
    mocks.bilibiliApi.fetchComments.mockRejectedValueOnce(closedComments())
    const error = new Error('关评提示发送失败')
    const sendApi = vi.fn()
    const makeForwardMsg = vi.fn()
    const event = {
      isGroup: true,
      message_type: 'group',
      group_id: 404,
      user_id: 303,
      self_id: 202,
      bot: { uin: 202, nickname: '机器人', adapter: { name: 'Milky', id: 'QQ', makeForwardMsg }, sendApi }
    }
    const run = startDynamic(wordDynamic, message => {
      if (message !== notice) return false
      if (state === '抛错') throw error
      return state === '确认' ? confirmed : false
    }, 'Milky', undefined, event)
    if (state === '抛错') {
      await expect(run.result).rejects.toBe(error)
      expect(run.messages()).toEqual([notice])
    } else {
      await expect(run.result).resolves.toMatchObject({ outcome: state === '确认' ? 'succeeded' : 'unresolved' })
      expect(run.messages()).toEqual([notice, 'bilibili/dynamic/DYNAMIC_TYPE_WORD'])
    }
    expect(run.event.reply).toBe(run.reply)
    expect(makeForwardMsg).not.toHaveBeenCalled()
    expect(sendApi).not.toHaveBeenCalled()
  })

  it.each([false, true])('S03-T1/T5 DRAW 去掉 false 提示，截止时的协议回执不计产出，迟到=%s', async late => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      mocks.config.bilibili.bilibilinumcomments = 0
      mocks.livePhotoBatch.mockResolvedValueOnce({ results: [], tempFiles: [], generatedLivePhoto: true })
      mocks.livePhotoTip.mockResolvedValueOnce(false)
      mocks.processImageUrl.mockImplementationOnce(async url => url).mockImplementationOnce(async url => url)
      vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file }) })
      const adapter = {
        name: 'OneBotv11',
        id: 'QQ',
        makeForwardMsg: vi.fn(async (nodes: Array<{ user_id: number, nickname: string, message: { file: string } }>) =>
          nodes.map(node => ({
            type: 'node',
            data: {
              uin: String(node.user_id), name: node.nickname, content: [{ type: 'image', data: { file: node.message.file } }]
            }
          })))
      }
      const sendApi = vi.fn(async () => {
        if (late) {
          await nextTurn()
          vi.setSystemTime(Date.now() + 60_000)
        }
        return { status: 'ok', retcode: 0, data: { message_id: 71 } }
      })
      const event = {
        isGroup: true,
        message_type: 'group',
        group_id: 404,
        self_id: 202,
        user_id: 303,
        sender: { user_id: 303, nickname: '读者' },
        bot: { adapter, uin: 202, nickname: '机器人', sendApi }
      }
      const run = startDynamic(drawWithPics(2), () => false, 'OneBotv11', undefined, event)
      await run.settled
      expect(run.finished).toHaveBeenCalledExactlyOnceWith(late ? 'unresolved' : 'succeeded')
      const fields = { source: '图片合集', news: [{ text: '点击查看解析结果' }], summary: '查看2张图片消息', prompt: 'B站图文动态解析结果' }
      expect(sendApi).toHaveBeenCalledExactlyOnceWith('send_group_forward_msg', expect.objectContaining({
        ...fields,
        group_id: 404,
        messages: urls.slice(0, 2).map((file, index) => ({
          type: 'node',
          data: {
            uin: '2854196310', name: 'Q群管家', content: [{ type: 'image', data: { file } }], ...(index === 0 ? fields : {})
          }
        }))
      }))
      expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
      expect(run.reply).toHaveBeenCalledExactlyOnceWith(poster)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([600001, 2970000])('S4-T02：DRAW的99图准备%i毫秒遵守独立预算', async elapsed => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const dynamic = structuredClone(drawDynamic)
    dynamic.data.data.item.modules.module_dynamic.major.opus.pics = Array.from({ length: 99 }, () => ({ url: urls[0] }))
    mocks.config.bilibili.bilibilinumcomments = 0
    mocks.render.mockRejectedValueOnce(new Error('poster failed'))
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    mocks.livePhotoBatch.mockImplementationOnce(async () => {
      entered.resolve()
      await gate.promise
      return { results: [], tempFiles: [], generatedLivePhoto: false }
    })
    const run = startDynamic(dynamic)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(elapsed)
      gate.resolve()
      await run.settled
      expect(run.reply).toHaveBeenCalledTimes(elapsed < 2970000 ? 1 : 0)
    } finally {
      gate.resolve()
      await Promise.allSettled([run.result, ...mocks.livePhotoBatch.mock.results.map(result => result.value)])
      vi.useRealTimers()
    }
  })

  it('S4-T02：DRAW实况超时直接发原URL，后一图继续', async () => {
    mocks.livePhotoBatch.mockResolvedValueOnce({
      results: [{ messages: [], timedOut: true }, { messages: [] }], tempFiles: [], generatedLivePhoto: false
    })
    await parseDynamic(drawWithPics(2))
    expect(mocks.processImageUrl.mock.calls.map(([url]) => url)).toEqual([urls[1]])
    expect(mocks.makeForwardMsg).toHaveBeenCalledWith(expect.anything(), [
      { type: 'image', url: urls[0] }, imageSegments[1]
    ], '动态图片')
  })

  it.each(['image', 'poster'])('S4-T05：DRAW %s绝对截止回执不记成功', async target => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    mocks.config.bilibili.bilibilinumcomments = 0
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const run = startDynamic(drawWithPics(2), async message => {
      if (message !== (target === 'image' ? forward : poster)) throw new Error('other branch failed')
      entered.resolve()
      await gate.promise
      return confirmed
    })
    try {
      await entered.promise
      vi.setSystemTime(Date.now() + 60_000)
      gate.resolve()
      await run.settled
      expect(run.finished).not.toHaveBeenCalledWith('succeeded')
    } finally {
      gate.resolve()
      await Promise.allSettled([run.result])
      vi.useRealTimers()
    }
  })

  it('S4-T05：DRAW转发构造到期，未完成构造之前不reply', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    mocks.makeForwardMsg.mockImplementationOnce(async () => {
      entered.resolve()
      await gate.promise
      return forward
    })
    const run = startDynamic(drawWithPics(2))
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(60_000)
      await nextTurn()
      expect(run.reply).not.toHaveBeenCalledWith(forward)
    } finally {
      gate.resolve()
      await Promise.allSettled([run.result, ...mocks.makeForwardMsg.mock.results.map(result => result.value)])
      vi.useRealTimers()
    }
    expect(run.reply).not.toHaveBeenCalledWith(forward)
  })

  it('评论取数硬失败时图文动态照发，只少一张评论卡', async () => {
    const fetchError = new Error('-352 风控')
    mocks.bilibiliApi.fetchComments.mockRejectedValue(fetchError)

    const { rendered, replies, outcome } = await parseDynamic(drawDynamic)

    expect(rendered).toContain('bilibili/dynamic/DYNAMIC_TYPE_DRAW')
    expect(rendered).not.toContain('bilibili/comment')
    expectMessages(replies, [poster, imageSegments[0]])
    expect(outcome).toBe('succeeded')
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('[Bilibili] 动态评论取数失败'),
      fetchError
    )
    expect(mocks.logError.mock.calls[0][1]).toBe(fetchError)
  })

  it('评论卡渲染失败时图文动态照发', async () => {
    const renderError = new Error('SSR 崩了')
    mocks.render.mockImplementation(async (template: string) => {
      if (template === 'bilibili/comment') throw renderError
      return template
    })

    const { rendered, replies, outcome } = await parseDynamic(drawDynamic)

    expect(rendered).toContain('bilibili/dynamic/DYNAMIC_TYPE_DRAW')
    expectMessages(replies, [poster, imageSegments[0]])
    expect(outcome).toBe('succeeded')
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('[Bilibili] 动态评论图渲染与发送任务失败'),
      renderError
    )
    expect(mocks.logError.mock.calls[0][1]).toBe(renderError)
  })

  /*
    AV 动态是唯一「评论卡排在正文之前」的类型，所以它是这次修复里唯一靠
    try/catch 而不是靠位置侥幸活下来的分支。
  */
  it('评论卡渲染失败时视频动态的正文照发（它排在评论卡之后）', async () => {
    mocks.render.mockImplementation(async (template: string) => {
      if (template === 'bilibili/comment') throw new Error('SSR 崩了')
      return { type: 'poster' }
    })

    const { rendered } = await parseDynamic(avDynamic)

    expect(rendered).toContain('bilibili/dynamic/DYNAMIC_TYPE_AV')
  })

  it('评论取数硬失败时视频动态的正文照发', async () => {
    mocks.bilibiliApi.fetchComments.mockRejectedValue(new Error('timeout of 15000ms exceeded'))

    const { rendered } = await parseDynamic(avDynamic)

    expect(rendered).toContain('bilibili/dynamic/DYNAMIC_TYPE_AV')
    expect(rendered).not.toContain('bilibili/comment')
  })

  // 12061 走白名单软失败那条路：提示语要留着，也一样不该影响正文
  it.each([12061, 12002])('关评码 %i 只发一句提示，正文照发', async code => {
    mocks.bilibiliApi.fetchComments.mockRejectedValue(closedComments(code))

    const { rendered, replies } = await parseDynamic(drawDynamic)

    expectMessages(replies, [notice, poster, imageSegments[0]])
    expect(mocks.bilibiliApi.fetchComments).toHaveBeenCalledTimes(1)
    expect(rendered).toContain('bilibili/dynamic/DYNAMIC_TYPE_DRAW')
    expect(rendered).not.toContain('bilibili/comment')
  })

  it('一切正常时正文和评论各渲染并交宿主一次，单图直发', async () => {
    const { rendered, replies, outcome } = await parseDynamic(drawDynamic)
    expectMessages(rendered, [poster, comment])
    expect(mocks.render.mock.calls.find(([template]) => template === comment)?.[1]).toMatchObject({
      CommentsData: [{ message: { nodes: [{ type: 'text', text: '评论一条' }] } }],
      CommentLength: '1'
    })
    expectMessages(replies, [poster, comment, imageSegments[0]])
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(outcome).toBe('succeeded')
  })
})

describe('DRAW 的真实图片文件责任', () => {
  afterEach(() => vi.useRealTimers())

  it.each([
    [true, 'resolve'], [true, 'reject'], [false, 'resolve'], [false, 'reject']
  ] as const)('R3：removeCache=%s，原发送%s后才清理本次文件', async (removeCache, ending) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    mocks.config.app.removeCache = removeCache
    mocks.config.upload.imageSendMode = 'file'
    mocks.config.bilibili.bilibilinumcomments = 0
    const root = await fs.mkdtemp(join(tmpdir(), 'kkk-s4-draw-'))
    const originalFile = join(root, 'original.jpg')
    await fs.writeFile(originalFile, 'original fixture')
    mocks.imageDirectories.images = root
    const download = vi.spyOn(axios, 'get').mockResolvedValue({ data: Buffer.from('image fixture') })
    const actual = await vi.importActual<typeof import('../../src/module/utils/media/image-helper')>('../../src/module/utils/media/image-helper')
    mocks.processImageUrl.mockImplementation(actual.processImageUrl)
    const disposed = Promise.withResolvers<void>()
    let removed = 0
    mocks.removeFile.mockImplementation(async (file: string) => {
      await fs.rm(file, { force: true })
      if (++removed === 2) disposed.resolve()
    })
    const prepared = Promise.withResolvers<void>()
    const forwardRelease = Promise.withResolvers<void>()
    const sendEntered = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<void>()
    mocks.makeForwardMsg.mockImplementationOnce(async () => {
      prepared.resolve()
      await forwardRelease.promise
      return forward
    })
    const detail = drawWithPics(3)
    detail.data.data.item.modules.module_dynamic.major.opus.pics[2].url = `file://${originalFile}`
    const run = startDynamic(detail, async message => {
      if (message === forward) {
        sendEntered.resolve()
        await receipt.promise
        if (ending === 'reject') throw new Error('宿主迟到拒绝')
      }
      return confirmed
    })
    let files: string[] = []
    try {
      await prepared.promise
      files = (await fs.readdir(root)).filter(file => file !== 'original.jpg').map(file => join(root, file))
      expect(files).toHaveLength(2)
      expect(download).toHaveBeenCalledTimes(2)
      expect(mocks.removeFile).not.toHaveBeenCalled()
      expect(run.reply).not.toHaveBeenCalledWith(forward)
      for (const file of files) expect(await fs.readFile(file, 'utf8')).toBe('image fixture')
      forwardRelease.resolve()
      await sendEntered.promise
      expect(mocks.removeFile).not.toHaveBeenCalled()
      for (const file of files) expect(await fs.readFile(file, 'utf8')).toBe('image fixture')
      await vi.advanceTimersByTimeAsync(59_999)
      expect(run.finished).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await nextTurn()
      expect(run.finished).toHaveBeenCalledTimes(1)
      expect(mocks.removeFile).not.toHaveBeenCalled()
      for (const file of files) expect(await fs.readFile(file, 'utf8')).toBe('image fixture')
      receipt.resolve()
      await Promise.allSettled(run.reply.mock.results.map(result => result.value))
      await nextTurn()
      if (removeCache) {
        expect(mocks.removeFile).toHaveBeenCalled()
        await disposed.promise
        expect(mocks.removeFile.mock.calls).toHaveLength(2)
        expect(mocks.removeFile.mock.calls).toEqual(expect.arrayContaining(files.map(file => [file, true])))
        expect(await fs.readdir(root)).toEqual(['original.jpg'])
      } else {
        expect(mocks.removeFile).not.toHaveBeenCalled()
        for (const file of files) expect(await fs.readFile(file, 'utf8')).toBe('image fixture')
      }
      expect(await fs.readFile(originalFile, 'utf8')).toBe('original fixture')
      expect(mocks.removeFile).not.toHaveBeenCalledWith(originalFile, true)
      expect(run.reply.mock.calls.filter(([message]) => message === forward)).toHaveLength(1)
    } finally {
      forwardRelease.resolve()
      receipt.resolve()
      await Promise.allSettled([run.result, ...mocks.makeForwardMsg.mock.results.map(result => result.value), ...run.reply.mock.results.map(result => result.value)])
      await nextTurn()
      await Promise.allSettled(mocks.removeFile.mock.results.map(result => result.value))
      download.mockRestore()
      vi.useRealTimers()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('R3：真实helper写入未结束时父取消，等待底层后清理且不处理后图', async () => {
    mocks.config.upload.imageSendMode = 'file'
    mocks.config.bilibili.bilibilinumcomments = 0
    const root = await fs.mkdtemp(join(tmpdir(), 'kkk-s4-draw-write-'))
    mocks.imageDirectories.images = root
    const download = vi.spyOn(axios, 'get').mockResolvedValue({ data: Buffer.from('image fixture') })
    const actual = await vi.importActual<typeof import('../../src/module/utils/media/image-helper')>('../../src/module/utils/media/image-helper')
    mocks.processImageUrl.mockImplementation(actual.processImageUrl)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const writeFinished = vi.fn()
    const writeFile = fs.writeFile.bind(fs)
    const write = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (file, data, options) => {
      await writeFile(file, 'partial fixture', options)
      entered.resolve()
      await release.promise
      await writeFile(file, data, options)
      writeFinished()
    })
    const disposed = Promise.withResolvers<void>()
    mocks.removeFile.mockImplementation(async (file: string) => {
      await fs.rm(file, { force: true })
      disposed.resolve()
    })
    const controller = new AbortController()
    const run = startDynamic(drawWithPics(3), () => confirmed, 'OneBot', { signal: controller.signal })
    let file = ''
    try {
      await entered.promise
      const files = await fs.readdir(root)
      expect(files).toHaveLength(1)
      file = join(root, files[0])
      controller.abort(new Error('图片写入期间取消'))
      await nextTurn()
      expect(writeFinished).not.toHaveBeenCalled()
      expect(mocks.removeFile).not.toHaveBeenCalled()
      expect(await fs.readFile(file, 'utf8')).toBe('partial fixture')
      expect(mocks.processImageUrl).toHaveBeenCalledTimes(1)
      expect(download).toHaveBeenCalledTimes(1)
      release.resolve()
      await Promise.allSettled(mocks.processImageUrl.mock.results.map(result => result.value))
      await nextTurn()
      expect(mocks.removeFile).toHaveBeenCalledExactlyOnceWith(file, true)
      await disposed.promise
      expect(writeFinished).toHaveBeenCalledOnce()
      expect(mocks.removeFile).toHaveBeenCalledExactlyOnceWith(file, true)
      expect(await fs.readdir(root)).toEqual([])
      expect(mocks.processImageUrl).toHaveBeenCalledTimes(1)
      expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await Promise.allSettled([run.result, ...write.mock.results.map(result => result.value), ...mocks.processImageUrl.mock.results.map(result => result.value)])
      await nextTurn()
      await Promise.allSettled(mocks.removeFile.mock.results.map(result => result.value))
      write.mockRestore()
      download.mockRestore()
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

/*
  「评论图」这个开关原来只有 DRAW 分支查，WORD / AV / ARTICLE 三个分支只查数量 ——
  用户在面板里关掉它，那三种动态照样出评论卡。而且不管开关如何，取数那一跳都照发。
*/
describe('dynamic_info 的评论图闸门四种类型一致', () => {
  const cases = [
    ['图文', drawDynamic, 'bilibili/dynamic/DYNAMIC_TYPE_DRAW'],
    ['纯文', wordDynamic, 'bilibili/dynamic/DYNAMIC_TYPE_WORD'],
    ['视频', avDynamic, 'bilibili/dynamic/DYNAMIC_TYPE_AV'],
    ['专栏', articleDynamic, 'bilibili/dynamic/DYNAMIC_TYPE_ARTICLE']
  ] as const

  it.each(cases)('关掉「评论图」后%s动态不出评论卡，正文照发', async (_label, dynamic, template) => {
    mocks.config.bilibili.bilibiliTip = ['动态']

    const { rendered, replies } = await parseDynamic(dynamic)

    expect(replies).not.toContain(notice)
    expect(replies).not.toContain(comment)
    expect(rendered).not.toContain('bilibili/comment')
    expect(rendered).toContain(template)
    // 关掉了就别白发那一跳
    expect(mocks.bilibiliApi.fetchComments).not.toHaveBeenCalled()
  })

  it.each(cases)('数量设成 0 后%s动态不出评论卡，正文照发', async (_label, dynamic, template) => {
    mocks.config.bilibili.bilibilinumcomments = 0

    const { rendered, replies } = await parseDynamic(dynamic)

    expect(replies).not.toContain(notice)
    expect(replies).not.toContain(comment)
    expect(rendered).not.toContain('bilibili/comment')
    expect(rendered).toContain(template)
    expect(mocks.bilibiliApi.fetchComments).not.toHaveBeenCalled()
  })

  it.each(cases)('开关和数量都给足时%s动态出评论卡', async (_label, dynamic, template) => {
    const { rendered, replies } = await parseDynamic(dynamic)

    expect(rendered).toContain('bilibili/comment')
    expect(replies).toContain(template)
    expect(replies.filter(message => message === comment)).toHaveLength(1)
    expect(replies).not.toContain(notice)
  })
})

/*
  `dynamic_info` 原来整条串行、压根没接 runMediaTasks：图片处理一抛正文卡就没了，
  正文卡一抛评论卡就没了（AV 动态反过来，评论卡排在正文之前）。
  现在正文 / 图片 / 评论卡是三条并发支线。
*/
describe('dynamic_info 的正文、图片、评论各自进行', () => {
  it('图片处理失败时图文动态的正文卡和评论卡照发', async () => {
    const imageError = new Error('图片 403')
    mocks.processImageUrl.mockRejectedValue(imageError)

    const { rendered } = await parseDynamic(drawDynamic)

    expect(rendered).toContain('bilibili/dynamic/DYNAMIC_TYPE_DRAW')
    expect(rendered).toContain('bilibili/comment')
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('[Bilibili] 动态图片下载与发送任务失败'),
      imageError
    )
  })

  it('正文卡渲染失败时图片和评论卡照发', async () => {
    const posterError = new Error('正文卡 SSR 崩了')
    mocks.render.mockImplementation(async (template: string) => {
      if (template === 'bilibili/dynamic/DYNAMIC_TYPE_DRAW') throw posterError
      return { type: 'poster' }
    })

    const { rendered } = await parseDynamic(drawDynamic)

    expect(rendered).toContain('bilibili/comment')
    expect(mocks.processImageUrl).toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('[Bilibili] 动态正文卡渲染与发送任务失败'),
      posterError
    )
  })

  /*
    `fetchUserCard` 原来是 switch 之前的裸 await，六种动态类型的正文卡都读它 ——
    它一挂整条动态一张卡都不发。现在它只在正文支线里被 await。
  */
  it('UP 主名片取数失败时只带走正文卡，图片和评论卡照发', async () => {
    const cardError = new Error('名片接口挂了')
    mocks.bilibiliApi.fetchUserCard.mockRejectedValue(cardError)

    const { rendered } = await parseDynamic(drawDynamic)

    expect(rendered).not.toContain('bilibili/dynamic/DYNAMIC_TYPE_DRAW')
    expect(rendered).toContain('bilibili/comment')
    expect(mocks.processImageUrl).toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('[Bilibili] 动态正文卡渲染与发送任务失败'),
      cardError
    )
  })

  it('视频动态的作品取数失败时评论卡照发', async () => {
    const infoError = new Error('视频详情挂了')
    mocks.bilibiliApi.fetchVideoInfo.mockRejectedValue(infoError)

    const { rendered } = await parseDynamic(avDynamic)

    expect(rendered).not.toContain('bilibili/dynamic/DYNAMIC_TYPE_AV')
    expect(rendered).toContain('bilibili/comment')
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('[Bilibili] 动态正文卡渲染与发送任务失败'),
      infoError
    )
  })

  // 名片只取一次：转发动态的嵌套分支会再读一次，记忆化不能丢
  it('UP 主名片在一次解析里只取一次', async () => {
    await parseDynamic(drawDynamic)

    expect(mocks.bilibiliApi.fetchUserCard).toHaveBeenCalledTimes(1)
  })
})

// 动态也必须使用共用取整值，让 0.5 在评论闸门处跳过而不影响正文
describe('dynamic_info 的评论条数取整', () => {
  it('0.5 → 不调评论接口，正文照发', async () => {
    mocks.config.bilibili.bilibilinumcomments = 0.5

    const { rendered } = await parseDynamic(drawDynamic)

    expect(rendered).not.toContain('bilibili/comment')
    expect(rendered).toContain('bilibili/dynamic/DYNAMIC_TYPE_DRAW')
    expect(mocks.bilibiliApi.fetchComments).not.toHaveBeenCalled()
  })

  it('2.7 → 接口收到 2', async () => {
    mocks.config.bilibili.bilibilinumcomments = 2.7

    await parseDynamic(drawDynamic)

    expect(mocks.bilibiliApi.fetchComments).toHaveBeenCalledWith(
      expect.objectContaining({ number: 2 }),
      expect.anything()
    )
  })
})

describe('DRAW 评论取数和发送', () => {
  it('空列表仍发一张匿名请求取得的评论卡，图片数量取 draw.items', async () => {
    const detail = drawWithPics(2)
    Object.assign(detail.data.data.item.modules.module_dynamic.major, { draw: { items: [{ src: urls[0] }] } })
    mocks.bilibiliApi.fetchComments.mockResolvedValue({ data: { code: 0, data: { replies: [] } } })
    const run = startDynamic(detail)
    await expect(run.result).resolves.toMatchObject({ outcome: 'succeeded' })
    const anonymous = mocks.requestConfig.mock.calls.findIndex(args => args.length === 1 && args[0] === '')
    expect(anonymous).toBeGreaterThanOrEqual(0)
    expect(mocks.bilibiliApi.fetchComments).toHaveBeenCalledExactlyOnceWith(
      { type: 11, oid: '1', number: 5 }, mocks.requestConfig.mock.results[anonymous].value
    )
    expect(mocks.render).toHaveBeenCalledWith(comment, expect.objectContaining({
      CommentsData: [], CommentLength: '0', ImageLength: 1
    }))
    expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(run.event, imageSegments.slice(0, 2), '动态图片')
    expectMessages(run.messages(), [poster, forward, comment])
  })

  it.each(['整理', '宿主'])('评论%s失败只影响评论，保留原异常', async stage => {
    const error = new Error(`评论${stage}失败`)
    if (stage === '整理') vi.mocked(bilibiliComments).mockImplementationOnce(() => { throw error })
    const run = startDynamic(drawWithPics(2), message => {
      if (stage === '宿主' && message === comment) throw error
      return confirmed
    })
    await expect(run.result).resolves.toMatchObject({ outcome: 'succeeded' })
    expectMessages(run.messages(), stage === '宿主' ? [poster, forward, comment] : [poster, forward])
    expect(mocks.logError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('动态评论图渲染与发送任务失败'), error)
    expect(mocks.logError.mock.calls[0][1]).toBe(error)
  })
})

describe('DRAW 支线交付与各自的期限', () => {
  beforeEach(() => { vi.useFakeTimers({ now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  const flush = () => vi.advanceTimersByTimeAsync(0)
  const drain = async (run: ReturnType<typeof startDynamic>) => {
    await flush()
    await vi.runAllTimersAsync()
    await run.settled
    await Promise.allSettled(run.reply.mock.results.map(call => call.value))
  }
  const commentTimeout = () => {
    const failures = mocks.logError.mock.calls.filter(([message]) => message.includes('动态评论图渲染与发送任务失败'))
    expect(failures).toEqual([[expect.any(String), expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 60_000 })]])
  }

  it('评论取数未返回时正文与双图已交宿主', async () => {
    const fetch = Promise.withResolvers<typeof commentsResponse>()
    mocks.bilibiliApi.fetchComments.mockReturnValue(fetch.promise)
    const run = startDynamic(drawWithPics(2))
    try {
      await flush()
      expect(mocks.bilibiliApi.fetchComments).toHaveBeenCalledTimes(1)
      expectMessages(run.messages(), [poster, forward])
      expect(mocks.render).not.toHaveBeenCalledWith(comment, expect.anything())
      expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(run.event, imageSegments.slice(0, 2), '动态图片')
    } finally {
      fetch.resolve(commentsResponse)
      await drain(run)
    }
    expectMessages(run.messages(), [poster, forward, comment])
    await expect(run.result).resolves.toMatchObject({ outcome: 'succeeded' })
  })

  it.each(['名片取数', '正文渲染', '首图准备', '正文回执', '图片回执'])('%s挂起时其余两路仍交宿主', async stage => {
    const gate = Promise.withResolvers<void>()
    const entered = vi.fn(async () => await gate.promise)
    mocks.processImageUrl.mockImplementation(async (url: string) => {
      if (stage === '首图准备' && url === urls[0]) await entered()
      return `processed:${url}`
    })
    if (stage === '正文渲染') {
      mocks.render.mockImplementation(async (template: string) => {
        if (template === poster) await entered()
        return template
      })
    }
    if (stage === '名片取数') {
      mocks.bilibiliApi.fetchUserCard.mockImplementation(async () => {
        await entered()
        return userProfile
      })
    }
    const run = startDynamic(drawWithPics(2), async message => {
      if ((stage === '正文回执' && message === poster) || (stage === '图片回执' && message === forward)) await entered()
      return confirmed
    })
    try {
      await flush()
      expect(entered).toHaveBeenCalledTimes(1)
      const expected = [comment, ...(['正文渲染', '名片取数'].includes(stage) ? [] : [poster]), ...(stage === '首图准备' ? [] : [forward])]
      expectMessages(run.messages(), expected)
      if (stage === '名片取数') expect(mocks.render.mock.calls.map(([template]) => template)).toEqual([comment])
      expect(run.finished).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await drain(run)
    }
    expectMessages(run.messages(), [poster, forward, comment])
    await expect(run.result).resolves.toMatchObject({ outcome: 'succeeded' })
  })

  it.each(['成功列表', '关评'])('评论取数超时后返回%s，不再发卡或提示', async response => {
    const fetch = Promise.withResolvers<typeof commentsResponse>()
    mocks.bilibiliApi.fetchComments.mockReturnValue(fetch.promise)
    const run = startDynamic(drawWithPics(2), () => false)
    try {
      await flush()
      expect(mocks.bilibiliApi.fetchComments).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(run.finished).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(run.finished).toHaveBeenCalledExactlyOnceWith('unresolved')
      commentTimeout()
      if (response === '关评') fetch.reject(closedComments())
      else fetch.resolve(commentsResponse)
    } finally {
      fetch.resolve(commentsResponse)
      await drain(run)
    }
    expectMessages(run.messages(), [poster, forward])
    expect(mocks.bilibiliApi.fetchComments).toHaveBeenCalledTimes(1)
    commentTimeout()
  })

  it.each([
    [59_999, 'succeeded'], [60_001, 'unresolved']
  ] as const)('取数耗去 59 秒，评论渲染在 %i ms 完成', async (finishAt, outcome) => {
    const fetch = Promise.withResolvers<typeof commentsResponse>()
    const render = Promise.withResolvers<string>()
    mocks.bilibiliApi.fetchComments.mockReturnValue(fetch.promise)
    mocks.render.mockImplementation(async (template: string) => template === comment ? await render.promise : template)
    const run = startDynamic(drawWithPics(2), message => message === comment ? confirmed : false)
    try {
      await flush()
      expect(mocks.bilibiliApi.fetchComments).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(59_000)
      fetch.resolve(commentsResponse)
      await flush()
      expect(mocks.render).toHaveBeenCalledWith(comment, expect.anything())
      expectMessages(run.messages(), [poster, forward])
      await vi.advanceTimersByTimeAsync(999)
      expect(run.finished).not.toHaveBeenCalled()
      if (finishAt > 59_999) await vi.advanceTimersByTimeAsync(finishAt - 59_999)
      render.resolve(comment)
      await flush()
      expectMessages(run.messages(), finishAt < 60_000 ? [poster, forward, comment] : [poster, forward])
      expect(run.finished).toHaveBeenCalledExactlyOnceWith(outcome)
      if (finishAt > 60_000) commentTimeout()
      else expect(mocks.logError).not.toHaveBeenCalled()
    } finally {
      fetch.resolve(commentsResponse)
      render.resolve(comment)
      await drain(run)
    }
  })

  it.each([
    ['评论卡迟到确认', comment, false, false, false],
    ['关评提示迟到确认', notice, false, false, false],
    ['仅三图及时确认', comment, false, true, false],
    ['仅正文及时确认、评论迟到确认、三图返回 false', comment, true, false, false],
    ['正文及时确认、评论迟到拒绝、三图及时确认', comment, true, true, true]
  ] as const)('三图独立预算：%s', async (_label, commentMessage, posterSent, imageSent, rejectComment) => {
    if (commentMessage === notice) mocks.bilibiliApi.fetchComments.mockRejectedValue(closedComments())
    const prepareEntered = Promise.withResolvers<void>()
    const prepareRelease = Promise.withResolvers<void>()
    const imageEntered = Promise.withResolvers<void>()
    mocks.processImageUrl.mockImplementationOnce(async (url: string) => {
      prepareEntered.resolve()
      await prepareRelease.promise
      return `processed:${url}`
    })
    const commentReceipt = Promise.withResolvers<unknown>()
    const imageReceipt = Promise.withResolvers<unknown>()
    const run = startDynamic(drawWithPics(3), message => {
      if (message === commentMessage) return commentReceipt.promise
      if (message === forward) {
        imageEntered.resolve()
        return imageReceipt.promise
      }
      return posterSent ? confirmed : commentMessage === notice ? failedReceipt : false
    })
    try {
      await prepareEntered.promise
      await flush()
      expectMessages(run.messages(), [poster, commentMessage])
      expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(35_000)
      prepareRelease.resolve()
      await imageEntered.promise
      expectMessages(run.messages(), [poster, forward, commentMessage])
      expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(run.event, imageSegments, '动态图片')
      await vi.advanceTimersByTimeAsync(24_999)
      expect(run.finished).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10_001)
      if (rejectComment) commentReceipt.reject(new Error('迟到的拒绝'))
      else commentReceipt.resolve(confirmed)
      await flush()
      expect(run.finished).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10_000)
      imageReceipt.resolve(imageSent ? confirmed : commentMessage === notice ? failedReceipt : false)
      await flush()
      expect(run.finished).toHaveBeenCalledExactlyOnceWith(posterSent || imageSent ? 'succeeded' : 'unresolved')
      commentTimeout()
      expect(mocks.logError).toHaveBeenCalledTimes(1)
    } finally {
      prepareRelease.resolve()
      commentReceipt.resolve(false)
      imageReceipt.resolve(false)
      await drain(run)
      await Promise.allSettled(mocks.processImageUrl.mock.results.map(result => result.value))
    }
    expectMessages(run.messages(), [poster, forward, commentMessage])
  })

  it.each([comment, notice])('%s 已提交但没有回执，60 秒到点即返回', async output => {
    if (output === notice) mocks.bilibiliApi.fetchComments.mockRejectedValue(closedComments())
    const receipt = Promise.withResolvers<unknown>()
    const run = startDynamic(drawWithPics(2), message => message === output ? receipt.promise : false)
    try {
      await flush()
      expect(run.messages()).toContain(output)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(run.finished).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(run.finished).toHaveBeenCalledExactlyOnceWith('unresolved')
      commentTimeout()
    } finally {
      receipt.resolve(confirmed)
      await drain(run)
    }
    expectMessages(run.messages(), [poster, forward, output])
    commentTimeout()
  })

  it.each([true, false])('三图发送在 60 秒收口：图片第 59 秒已确认=%s，文件跟随实际发送清理', async imageSent => {
    const detail = drawWithPics(3)
    const liveUrl = 'https://i.example.com/motion.mp4'
    Object.assign(detail.data.data.item.modules.module_dynamic.major.opus.pics[1], { live_url: liveUrl })
    const files = ['still.jpg', 'source.mp4', 'motion.jpg'].map(name => ({ filepath: join(tmpdir(), name), totalBytes: 0 }))
    const liveImage = { type: 'image', url: `file://${files[2].filepath}` }
    const tip = { type: 'text', text: '实况图片' }
    const skipped = { messages: [], generatedLivePhoto: false }
    mocks.livePhotoBatch.mockResolvedValue({
      results: [skipped, { messages: [liveImage], generatedLivePhoto: true }, skipped],
      tempFiles: files,
      generatedLivePhoto: true
    })
    mocks.livePhotoTip.mockResolvedValue(tip)
    const cleanup = Promise.withResolvers<void>()
    const cleanupEntered = Promise.withResolvers<void>()
    const cleanupFinished = vi.fn()
    mocks.removeFile.mockImplementationOnce(async () => {
      cleanupEntered.resolve()
      await cleanup.promise
      cleanupFinished()
    })
    const receipt = Promise.withResolvers<unknown>()
    const sendEntered = Promise.withResolvers<void>()
    const fetch = Promise.withResolvers<typeof commentsResponse>()
    mocks.bilibiliApi.fetchComments.mockReturnValue(fetch.promise)
    const posterError = new Error('正文发送失败')
    const run = startDynamic(detail, message => {
      if (message === poster) throw posterError
      if (message === forward) {
        sendEntered.resolve()
        return receipt.promise
      }
      return false
    })
    try {
      await sendEntered.promise
      await flush()
      expect(mocks.bilibiliApi.fetchComments).toHaveBeenCalledTimes(1)
      expect(mocks.livePhotoBatch).toHaveBeenCalledExactlyOnceWith(
        [{}, { staticUrl: urls[1], liveVideoUrl: liveUrl }, {}], expect.objectContaining({ platform: 'bilibili' })
      )
      expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(run.event, [imageSegments[0], liveImage, imageSegments[2], tip], '动态图片')
      expectMessages(run.messages(), [poster, forward])
      await vi.advanceTimersByTimeAsync(59_000)
      expect(run.finished).not.toHaveBeenCalled()
      expect(mocks.removeFile).not.toHaveBeenCalled()
      if (imageSent) receipt.resolve(confirmed)
      await flush()
      if (imageSent) await cleanupEntered.promise
      expect(mocks.removeFile).toHaveBeenCalledTimes(imageSent ? 1 : 0)
      await vi.advanceTimersByTimeAsync(999)
      expect(run.finished).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(run.finished).toHaveBeenCalledTimes(1)
      expect(cleanupFinished).not.toHaveBeenCalled()
      if (imageSent) {
        expect(run.finished).toHaveBeenCalledWith('succeeded')
        expect(mocks.logError).not.toHaveBeenCalledWith(
          expect.stringContaining('动态图片下载与发送任务失败'),
          expect.anything()
        )
      } else {
        const error = run.finished.mock.calls[0][0]
        expect(error).toBeInstanceOf(AggregateError)
        expectMessages((error as AggregateError).errors, [
          posterError,
          expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 60_000 }),
          expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 60_000 })
        ])
        expect((error as AggregateError).errors).toContain(posterError)
        expect(mocks.removeFile).not.toHaveBeenCalled()
      }
      commentTimeout()
    } finally {
      receipt.resolve(confirmed)
      fetch.resolve(commentsResponse)
      cleanup.resolve()
      await drain(run)
    }
    expect(mocks.removeFile.mock.calls).toEqual(files.map(({ filepath }) => [filepath, true]))
    await Promise.all(mocks.removeFile.mock.results.map(call => call.value))
    expectMessages(run.messages(), [poster, forward])
    expect(run.finished).toHaveBeenCalledTimes(1)
    if (!imageSent) expect(run.finished.mock.calls[0][0]).toBeInstanceOf(AggregateError)
  })

  it('关评提示先拒绝，随后图片确认仍成功', async () => {
    const error = new Error('关评提示被拒绝')
    mocks.bilibiliApi.fetchComments.mockRejectedValue(closedComments())
    const image = Promise.withResolvers<unknown>()
    const run = startDynamic(drawWithPics(2), message => {
      if (message === notice) throw error
      return message === forward ? image.promise : false
    })
    try {
      await flush()
      expect(run.messages()).toContain(notice)
      expect(run.finished).not.toHaveBeenCalled()
      expectMessages(run.messages(), [poster, forward, notice])
      image.resolve(confirmed)
      await flush()
      expect(run.finished).toHaveBeenCalledExactlyOnceWith('succeeded')
      expect(mocks.logError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('动态评论图渲染与发送任务失败'), error)
    } finally {
      image.resolve(false)
      await drain(run)
    }
  })
})

describe('DRAW 宿主回执与零确认出口', () => {
  it.each([false, failedReceipt])('三路都返回 %j，零确认仍为 unresolved', async receipt => {
    const run = startDynamic(drawWithPics(2), () => receipt)
    await expect(run.result).resolves.toMatchObject({ outcome: 'unresolved' })
    expectMessages(run.messages(), [poster, forward, comment])
    expect(mocks.logError).not.toHaveBeenCalled()
  })

  it.each([
    ['评论卡', comment, confirmed, 'succeeded'],
    ['评论卡', comment, failedReceipt, 'unresolved'],
    ['关评提示', notice, confirmed, 'unresolved'],
    ['关评提示', notice, false, 'unresolved']
  ] as const)('只有%s可以确认：%s 收到 %j → %s', async (_label, output, receipt, outcome) => {
    mocks.config.app.parseTip = true
    const startTip = '检测到B站链接，开始解析'
    if (output === notice) mocks.bilibiliApi.fetchComments.mockRejectedValue(closedComments())
    const run = startDynamic(drawWithPics(2), message =>
      message === startTip ? confirmed : message === output ? receipt : message === poster ? false : failedReceipt
    )
    await expect(run.result).resolves.toMatchObject({ outcome })
    expectMessages(run.messages(), [startTip, poster, forward, output])
  })

  it.each(['关闭评论', '硬取数失败'])('空评论任务保留 unresolved：%s，正文和图片都抛错', async stage => {
    const fetchError = new Error('评论取数失败')
    if (stage === '关闭评论') mocks.config.bilibili.bilibiliTip = ['动态']
    else mocks.bilibiliApi.fetchComments.mockRejectedValue(fetchError)
    const posterError = new Error('正文失败')
    const imageError = new Error('图片失败')
    const run = startDynamic(drawWithPics(2), message => { throw message === poster ? posterError : imageError })
    await expect(run.result).resolves.toMatchObject({ outcome: 'unresolved' })
    expectMessages(run.messages(), [poster, forward])
    expect(mocks.logError).toHaveBeenCalledWith(expect.stringContaining('动态正文卡渲染与发送任务失败'), posterError)
    expect(mocks.logError).toHaveBeenCalledWith(expect.stringContaining('动态图片下载与发送任务失败'), imageError)
    expect(mocks.logError).toHaveBeenCalledTimes(stage === '关闭评论' ? 2 : 3)
    if (stage !== '关闭评论') expect(mocks.logError).toHaveBeenCalledWith(expect.stringContaining('动态评论取数失败'), fetchError)
  })

  it.each([true, false])('零确认且关评提示抛错，保留异常身份：正文和图片也抛错=%s', async othersThrow => {
    const noticeError = new Error('提示发送失败')
    mocks.bilibiliApi.fetchComments.mockRejectedValue(closedComments())
    const run = startDynamic(drawWithPics(2), message => {
      if (message === notice) throw noticeError
      if (othersThrow) throw new Error('其它支线失败')
      return false
    })
    await expect(run.result).rejects.toBe(noticeError)
    expectMessages(run.messages(), [poster, forward, notice])
    expect(mocks.logError).toHaveBeenCalledWith(expect.stringContaining('dynamic_info 解析失败'), noticeError)
  })

  it.each([0, 2])('普通评论卡和其余已启用任务全抛错：%i 张图', async count => {
    const errors = new Map<unknown, Error>([[poster, new Error('正文')], [forward, new Error('图片')], [comment, new Error('评论')]])
    const run = startDynamic(drawWithPics(count), message => { throw errors.get(message) })
    await run.settled
    const reason = run.finished.mock.calls[0][0]
    expect(reason).toBeInstanceOf(AggregateError)
    const outputs = count ? [poster, forward, comment] : [poster, comment]
    expectMessages(run.messages(), outputs)
    const causes = (reason as AggregateError).errors
    expect(causes).toHaveLength(outputs.length)
    for (const output of outputs) expect(causes).toContain(errors.get(output))
  })
})

describe('动态图片分流与非 DRAW 原路', () => {
  it.each(['QQBot', 'KOOKBot'])('%s 的多图按原序直接交宿主', async adapter => {
    const run = startDynamic(drawWithPics(2), message => Array.isArray(message)
      ? { message_id: [], data: [{ id: '图片' }], error: [] }
      : failedReceipt, adapter)
    await expect(run.result).resolves.toMatchObject({ outcome: 'succeeded' })
    expectMessages(run.messages(), [poster, comment, imageSegments.slice(0, 2)])
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
  })

  it.each(['DYNAMIC_TYPE_FORWARD', 'DYNAMIC_TYPE_AV', 'DYNAMIC_TYPE_UNKNOWN'])('%s 仍发关评提示', async type => {
    const detail = structuredClone(avDynamic)
    const item = detail.data.data.item
    item.type = type
    item.modules.module_dynamic.major.type = 'MAJOR_TYPE_NONE'
    if (type === 'DYNAMIC_TYPE_FORWARD') Object.assign(item, { orig: wordDynamic.data.data.item })
    mocks.bilibiliApi.fetchComments.mockRejectedValue(closedComments())
    const { replies, outcome } = await parseDynamic(detail)
    const expected: unknown[] = [notice]
    if (type === 'DYNAMIC_TYPE_FORWARD') expected.push('bilibili/dynamic/DYNAMIC_TYPE_FORWARD')
    if (type === 'DYNAMIC_TYPE_UNKNOWN') expected.push('该动态类型「DYNAMIC_TYPE_UNKNOWN」暂未支持解析')
    expect(replies).toEqual(expected)
    expect(outcome).toBe(type === 'DYNAMIC_TYPE_UNKNOWN' ? 'unresolved' : 'succeeded')
    expect(mocks.bilibiliApi.fetchComments).toHaveBeenCalledTimes(1)
    expect(mocks.bilibiliApi.fetchVideoInfo).not.toHaveBeenCalled()
  })

  it('直播动态直接发直播卡，不请求评论', async () => {
    const detail = structuredClone(drawDynamic)
    detail.data.data.item.type = 'DYNAMIC_TYPE_LIVE_RCMD'
    Object.assign(detail.data.data.item.modules.module_dynamic.major, {
      live_rcmd: { content: JSON.stringify({ live_play_info: { area_name: '游戏', cover: urls[0], online: 2, room_id: 88, title: '开播了' } }) }
    })
    const { replies, outcome } = await parseDynamic(detail)
    expect(replies).toEqual(['bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD'])
    expect(outcome).toBe('succeeded')
    expect(mocks.bilibiliApi.fetchComments).not.toHaveBeenCalled()
  })

  it.each(['缺少专栏 ID', '专栏详情为空', '专栏正文为空'])('%s 时保留专栏提前返回', async stage => {
    const detail = structuredClone(articleDynamic)
    const missingId = stage === '缺少专栏 ID'
    if (missingId) detail.data.data.item.basic.rid_str = ''
    else if (stage === '专栏详情为空') mocks.bilibiliApi.fetchArticleInfo.mockResolvedValue({ data: { data: null } })
    else mocks.bilibiliApi.fetchArticleContent.mockResolvedValue({ data: { data: null } })
    const { rendered, replies, outcome } = await parseDynamic(detail)
    expect(outcome).toBe('unresolved')
    expect(rendered).toEqual([])
    expect(replies).toEqual([missingId ? '该专栏动态缺少专栏 ID，暂时无法解析' : '这篇专栏可能已被删除或设为私密，暂时无法解析'])
    expect(mocks.bilibiliApi.fetchComments).not.toHaveBeenCalled()
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.bilibiliApi.fetchArticleInfo).toHaveBeenCalledTimes(missingId ? 0 : 1)
    expect(mocks.bilibiliApi.fetchArticleContent).toHaveBeenCalledTimes(missingId ? 0 : 1)
  })
})
