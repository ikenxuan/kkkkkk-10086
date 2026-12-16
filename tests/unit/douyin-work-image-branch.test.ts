import { setImmediate as nextTurn } from 'node:timers/promises'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import axios from 'axios'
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
  removeFile: vi.fn(),
  imageDirectories: { images: '', video: 'tmp/' },
  networkData: vi.fn(),
  networkBuffer: vi.fn(),
  order: [] as string[],
  processImageUrl: vi.fn(),
  render: vi.fn(),
  uploadRecord: vi.fn(),
  buildLivePhotoMessagesBatch: vi.fn(),
  livePhotoTip: vi.fn(),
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
    upload: { filelimit: 100, imageSendMode: 'url' }
  }
}))

vi.mock('../../src/module/utils/host/Base', () => {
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
    Base
  }
})
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {
    constructor (options: unknown) { mocks.order.push('networks'); mocks.networkData(options) }
    getData = async () => mocks.networkBuffer()
  },
  baseHeaders: {}
}))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.render }))
vi.mock('../../src/module/utils/media/UploadRecord', () => ({ default: mocks.uploadRecord }))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: mocks.downloadFile,
  downloadVideo: mocks.downloadVideo,
  uploadFile: vi.fn()
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: mocks.processImageUrl }))
vi.mock('../../src/module/utils/primitives/send-result', async importOriginal => {
  const { wasMessageSent } = await importOriginal<typeof import('../../src/module/utils/primitives/send-result')>()
  return { wasMessageSent: vi.fn(wasMessageSent) }
})

vi.mock('../../src/module/utils/config/Config', () => ({ default: mocks.config, resolveProxy: () => false }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: () => '2026-08-18 12:00:00',
    tempDri: mocks.imageDirectories,
    mkdir: mocks.mkdir,
    removeFile: mocks.removeFile
  }
}))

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
  buildLivePhotoTipMessage: mocks.livePhotoTip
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

vi.mock('../../src/module/platform/douyin/work-type', async (importOriginal) => ({
  // 短链选址和解析共用真实判型，空合辑也要按接口给的 video 和 images 分流。
  ...(await importOriginal<typeof import('../../src/module/platform/douyin/work-type')>()),
  getDouyinLiveVideoUrl: vi.fn(() => 'https://example.com/live.mp4'),
  getDouyinWorkCoverUrl: vi.fn(() => 'https://example.com/cover.jpg'),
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
import * as oneWork from '../../src/module/platform/douyin/parse/one-work'
import * as musicUrls from '../../src/module/platform/douyin/shared/music-url'
import { buildDouyinWorkImageMessages } from '../../src/module/platform/douyin/shared/work-images'
import { getDouyinWorkCoverUrl, normalizeArticleImages, parseJsonSafely } from '../../src/module/platform/douyin/work-type'
import { wasMessageSent } from '../../src/module/utils/primitives/send-result'
import * as mediaTasks from '../../src/module/utils/parse/media-tasks'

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

const galleryForward = { type: 'forward', label: '图集' }
const voiceRecord = { type: 'record' }
const galleryFixture = (respond: (message: unknown) => unknown = sentOk, idOverrides: { is_mp4?: boolean } = { is_mp4: false }) => {
  const reply = vi.fn().mockImplementation(respond)
  const iddata = { type: 'one_work' as const, aweme_id: 'work-img', ...idOverrides }
  const parser = new DouYin({ reply, bot: {} }, iddata)
  return { parser, reply, parse: () => parser.parse(iddata) }
}

const icqqGalleryFixture = () => {
  const fixture = galleryFixture()
  const sdk = { uin: 202, nickname: '机器人' }
  const sourceCard = {
    type: 'json',
    data: {
      app: 'com.tencent.multimsg',
      view: 'contact',
      extraEnvelope: 'keep',
      prompt: '原提示',
      desc: '原描述',
      meta: {
        detail: {
          resid: 'res-gallery-41',
          uniseq: 'seq-gallery-72',
          extra: { keep: 17 },
          source: '原标题',
          news: [{ text: '原预览' }],
          summary: '原摘要'
        }
      }
    }
  }
  const raw = { c: sdk, group_id: 404, makeForwardMsg: vi.fn().mockResolvedValue(structuredClone(sourceCard)), sendMsg: vi.fn() }
  const group = { raw, sendMsg: vi.fn().mockResolvedValue({ message_id: 'ok-1' }) }
  const friend = { raw: { c: sdk, makeForwardMsg: vi.fn() }, sendMsg: vi.fn() }
  const bot = { ...sdk, sdk, adapter: { id: 'QQ', name: 'ICQQ' }, sendApi: vi.fn() }
  Object.assign(fixture.parser.e, {
    message_type: 'group',
    sub_type: 'normal',
    isGroup: true,
    group_id: 404,
    user_id: 303,
    self_id: 202,
    sender: { user_id: 303, nickname: '读者' },
    bot,
    group,
    friend
  })
  vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file }) })
  return { ...fixture, sourceCard, group, friend, bot }
}

const useGalleryFiles = async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'kkk-dy-gallery-'))
  mocks.config.upload.imageSendMode = 'file'
  mocks.imageDirectories.images = root
  mocks.mkdir.mockImplementation(async (directory: string) => fs.mkdir(directory, { recursive: true }))
  mocks.networkBuffer.mockResolvedValue(Buffer.from('static fixture'))
  vi.spyOn(axios, 'get').mockResolvedValue({ data: Buffer.from('image fixture') })
  const actual = await vi.importActual<typeof import('../../src/module/utils/media/image-helper')>('../../src/module/utils/media/image-helper')
  mocks.processImageUrl.mockImplementation(actual.processImageUrl)
  mocks.removeFile.mockImplementation(async (file: string) => fs.rm(file, { force: true }))
  return root
}

const observeGallerySend = (onSend?: (signal: AbortSignal, deadlineAt: number) => void) => {
  const disposed = Promise.withResolvers<void>()
  const runner = mediaTasks.runMediaTasks
  vi.spyOn(mediaTasks, 'runMediaTasks').mockImplementationOnce((tasks, options) => {
    const task = tasks.image
    if (task && typeof task !== 'function') {
      tasks.image = {
        ...task,
        prepare: async signal => {
          const prepared = await task.prepare(signal)
          return {
            ...prepared,
            send: (signal, deadlineAt) => {
              onSend?.(signal, deadlineAt)
              return prepared.send(signal, deadlineAt)
            },
            dispose: async () => {
              try { await prepared.dispose?.() } finally { disposed.resolve() }
            }
          }
        }
      }
    }
    return runner(tasks, options)
  })
  return disposed.promise
}

/** 跑一遍 one_work，回传每条 reply 的内容序列；`idOverrides` 只为改 getid 传下来的 is_mp4 */
const parseImageWork = async (idOverrides: { is_mp4?: boolean } = { is_mp4: false }): Promise<unknown[]> => {
  const { parse, reply } = galleryFixture(sentOk, idOverrides)
  await expect(parse()).resolves.toEqual({ outcome: 'succeeded', value: undefined })
  return reply.mock.calls.map(([message]) => message)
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
  mocks.config.douyin.commentImageCollection = false
  mocks.config.douyin.sendHDrecord = true
  mocks.config.app.parseTip = false
  // BGM 缓存那条用例要把它改成 false，写死在这里免得漏回
  mocks.config.app.removeCache = true
  mocks.config.upload.imageSendMode = 'url'
  mocks.removeFile.mockResolvedValue(undefined)
  mocks.networkBuffer.mockImplementation(() => { throw new TypeError('getData is not a function') })
  mocks.config.getConfig.mockReturnValue({ sendContent: mocks.config.douyin.sendContent })
  mocks.parseWork.mockResolvedValue(imageWorkResponse)
  mocks.fetchWorkComments.mockResolvedValue({ data: { comments: [] } })
  mocks.fetchEmojiList.mockResolvedValue(emojiResponse)
  mocks.fetchUserProfile.mockResolvedValue({ data: { user: { nickname: 'tester' } } })
  mocks.buildLivePhotoMessagesBatch.mockResolvedValue({ results: [], tempFiles: [], generatedLivePhoto: false })
  mocks.downloadFile.mockResolvedValue({ filepath: 'tmp/bgm.mp3' })
  mocks.processImageUrl.mockImplementation(async (url: string) => `processed:${url}`)
  mocks.makeForwardMsg.mockResolvedValue(galleryForward)
  mocks.render.mockResolvedValue('rendered-comment')
  mocks.uploadRecord.mockResolvedValue(voiceRecord)
  mocks.douyinComments.mockResolvedValue({
    CommentsData: [{ id: 1, nickname: 'commenter', text: { nodes: [] }, create_time: 1_700_000_000, digg_count: 3, ip_label: '未知', userimageurl: '' }],
    image_url: []
  })
})

describe('ICQQ 抖音图集', () => {
  beforeEach(() => {
    mocks.config.douyin.douyinTip = ['图集']
    mocks.config.douyin.sendContent = []
    mocks.config.getConfig.mockReturnValue({ sendContent: [] })
    mocks.processImageUrl.mockImplementation(async (url: string) => url)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  const observeOutputs = () => {
    const runWork = oneWork.runDouyinOneWork
    let io: Parameters<typeof runWork>[1] | undefined
    vi.spyOn(oneWork, 'runDouyinOneWork').mockImplementationOnce((data, current) => {
      io = current
      return runWork(data, current)
    })
    return () => ({ count: io?.readOutputCount(), ...io?.confirmed })
  }

  it.each([
    { scene: '普通两图', live: false, tip: false, title: '图片合集', summary: '查看2张图片消息' },
    { scene: '含无效候选', live: true, tip: false, title: '图集内容', summary: '查看2张图片/视频消息' },
    { scene: '实况提示入包', live: true, tip: true, title: '图集内容', summary: '查看3张图片/视频消息' }
  ])('A8 T2 $scene：按实际节点改五个字段，保留原卡资源', async ({ live, tip, title, summary }) => {
    const { group, friend, bot, sourceCard, reply, parse } = icqqGalleryFixture()
    const work = structuredClone(imageWorkResponse)
    const [first, , last] = work.data.aweme_detail.images
    work.data.aweme_detail.images = live ? [first, { clip_type: 4, url_list: [] }, last] : [first, last]
    if (!live) first.url_list[2] = ''
    const firstImage = { type: 'image', file: live ? 'https://example.com/1c.jpg' : 'https://example.com/1b.jpg' }
    const lastImage = { type: 'image', file: 'https://example.com/3c.jpg' }
    const tipImages = [{ type: 'image', file: 'https://example.com/tip.jpg' }]
    if (live) {
      first.clip_type = 5
      mocks.buildLivePhotoMessagesBatch.mockResolvedValueOnce({
        results: [{ messages: [firstImage] }], tempFiles: [], generatedLivePhoto: true
      })
      mocks.livePhotoTip.mockResolvedValueOnce(tip ? tipImages : false)
    }
    mocks.parseWork.mockResolvedValueOnce(work)
    await expect(parse()).resolves.toMatchObject({ outcome: 'succeeded' })
    const messages = [firstImage, lastImage, ...(tip ? [tipImages] : [])]
    expect(group.raw.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(messages.map(message =>
      expect.objectContaining({ user_id: 2854196310, nickname: 'Q群管家', message })))
    expect(group.raw.makeForwardMsg.mock.contexts[0]).toBe(group.raw)
    const expected = structuredClone(sourceCard)
    expected.data.prompt = '抖音图集解析结果'
    expected.data.desc = '抖音图集解析结果'
    Object.assign(expected.data.meta.detail, { source: title, news: [{ text: '点击查看解析结果' }], summary })
    expect(group.sendMsg.mock.calls).toStrictEqual([[expected]])
    expect(group.sendMsg.mock.contexts[0]).toBe(group)
    for (const other of [group.raw.sendMsg, friend.raw.makeForwardMsg, friend.sendMsg, bot.sendApi, mocks.makeForwardMsg, reply]) {
      expect(other).not.toHaveBeenCalled()
    }
  })

  it('A8 T2 单图直发，不打包也不增加标题节点', async () => {
    const { group, parse, reply } = icqqGalleryFixture()
    const work = structuredClone(imageWorkResponse)
    work.data.aweme_detail.images.length = 1
    mocks.parseWork.mockResolvedValueOnce(work)
    await expect(parse()).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(reply.mock.calls).toStrictEqual([[{ type: 'image', file: 'https://example.com/1c.jpg' }]])
    expect(group.raw.makeForwardMsg).not.toHaveBeenCalled()
    expect(group.sendMsg).not.toHaveBeenCalled()
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
  })

  it.each([
    { stage: '打包', expiry: '父取消', late: '成功', removeCache: true },
    { stage: '打包', expiry: '只移时', late: '成功', removeCache: true },
    { stage: '投递', expiry: '只移时', late: '成功', removeCache: true },
    { stage: '投递', expiry: '定时器', late: '成功', removeCache: true },
    { stage: '投递', expiry: '定时器', late: '抛错', removeCache: true },
    { stage: '投递', expiry: '定时器', late: '成功', removeCache: false }
  ])('A8 T4 $stage 遇到$expiry，迟到$late 不确认，原文件随结算清理=$removeCache', async ({ stage, expiry, late, removeCache }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    mocks.config.app.removeCache = removeCache
    const { parser, group, sourceCard, reply, bot, friend } = icqqGalleryFixture()
    const root = await useGalleryFiles()
    const controller = new AbortController()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const started = vi.fn<(_signal: AbortSignal, _deadlineAt: number) => void>()
    const disposed = observeGallerySend(started)
    const held = stage === '打包' ? group.raw.makeForwardMsg : group.sendMsg
    held.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      if (late === '抛错') throw new Error('代理迟到的拒绝')
      return stage === '打包' ? structuredClone(sourceCard) : { message_id: 'late-1' }
    })
    const outputs = observeOutputs()
    const run = parser.parse({ type: 'one_work', aweme_id: 'work-img', is_mp4: false }, { signal: controller.signal })
    const settled = run.then(result => result, (error: unknown) => error)
    try {
      await Promise.race([entered.promise, settled])
      expect(held).toHaveBeenCalledOnce()
      const [signal, deadlineAt] = started.mock.calls[0]
      const entries = await fs.readdir(root, { withFileTypes: true })
      const files = entries.filter(entry => entry.isFile()).map(entry => join(root, entry.name)).sort()
      expect(files).toHaveLength(3)
      const nodes = group.raw.makeForwardMsg.mock.calls[0][0] as Array<{ message: { type: string, file: string } }>
      expect(nodes).toHaveLength(files.length)
      for (const file of files) {
        expect(nodes).toContainEqual(expect.objectContaining({ message: { type: 'image', file: `file://${file}` } }))
      }
      expect(outputs()).toMatchObject({ count: 0, image: false })
      if (expiry === '父取消') controller.abort(new Error('取消解析'))
      else if (expiry === '只移时') vi.setSystemTime(deadlineAt)
      else await vi.advanceTimersByTimeAsync(deadlineAt - Date.now())
      expect(signal.aborted).toBe(expiry !== '只移时')
      if (expiry !== '只移时') expect(await settled).toBeInstanceOf(AggregateError)
      expect(mocks.removeFile).not.toHaveBeenCalled()
      for (const file of files) expect(await fs.readFile(file, 'utf8')).toBe('image fixture')
      release.resolve()
      await disposed
      expect(await settled).toBeInstanceOf(AggregateError)
      expect(outputs()).toMatchObject({ count: 0, image: false })
      expect(group.raw.makeForwardMsg).toHaveBeenCalledOnce()
      expect(group.sendMsg).toHaveBeenCalledTimes(stage === '投递' ? 1 : 0)
      for (const other of [group.raw.sendMsg, friend.sendMsg, bot.sendApi, reply, mocks.makeForwardMsg]) expect(other).not.toHaveBeenCalled()
      expect(mocks.removeFile.mock.calls).toHaveLength(removeCache ? files.length : 0)
      if (removeCache) {
        for (const file of files) expect(mocks.removeFile).toHaveBeenCalledWith(file, true)
        expect(await fs.readdir(root)).toEqual([])
      } else {
        for (const file of files) expect(await fs.readFile(file, 'utf8')).toBe('image fixture')
      }
    } finally {
      release.resolve()
      await settled
      if (started.mock.calls.length) await disposed
      mocks.imageDirectories.images = ''
      mocks.mkdir.mockReset()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('A8 T6 图集投递挂起再失败，封面、评论海报和语音各先确认一次', async () => {
    mocks.config.douyin.douyinTip = ['图集', '背景音乐']
    mocks.config.douyin.sendContent = ['info', 'comment']
    mocks.config.getConfig.mockReturnValue({ sendContent: ['info', 'comment'] })
    vi.spyOn(musicUrls, 'pickReachableMusicUrl').mockImplementation(async candidates => candidates[0])
    const { group, reply, parse } = icqqGalleryFixture()
    const root = await useGalleryFiles()
    const outputs = observeOutputs()
    const disposed = observeGallerySend()
    const delivery = Promise.withResolvers<void>()
    group.sendMsg.mockImplementationOnce(async () => {
      await delivery.promise
      return { message_id: [], data: [], error: ['失败'] }
    })
    const run = parse()
    try {
      await vi.waitFor(() => {
        expect(group.sendMsg).toHaveBeenCalledOnce()
        expect(outputs()).toEqual({ count: 3, poster: true, comment: true, audio: true, image: false })
        expect(mocks.removeFile).toHaveBeenCalledOnce()
      })
      const [coverPath] = mocks.removeFile.mock.calls[0]
      await mocks.removeFile.mock.results[0].value
      await expect(fs.stat(coverPath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(reply.mock.calls).toHaveLength(3)
      for (const message of [[{ type: 'image', file: `file://${coverPath}` }], 'rendered-comment', voiceRecord]) {
        expect(reply).toHaveBeenCalledWith(message)
      }
      const nodes = group.raw.makeForwardMsg.mock.calls[0][0] as Array<{ message: { file: string } }>
      const entries = (await fs.readdir(root)).map(name => join(root, name))
      expect(entries).toHaveLength(3)
      expect(nodes.map(node => node.message.file).sort()).toEqual(entries.map(path => `file://${path}`).sort())
      delivery.resolve()
      await expect(run).resolves.toMatchObject({ outcome: 'succeeded' })
      await disposed
      expect(outputs()).toEqual({ count: 3, poster: true, comment: true, audio: true, image: false })
      expect(mocks.removeFile).toHaveBeenCalledTimes(4)
      for (const path of entries) expect(mocks.removeFile).toHaveBeenCalledWith(path, true)
      expect(await fs.readdir(root)).toEqual([])
      expect(reply).toHaveBeenCalledTimes(3)
      expect(mocks.uploadRecord).toHaveBeenCalledOnce()
      expect(group.raw.makeForwardMsg).toHaveBeenCalledOnce()
      expect(group.sendMsg).toHaveBeenCalledOnce()
      expect(group.raw.sendMsg).not.toHaveBeenCalled()
      expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    } finally {
      delivery.resolve()
      await Promise.allSettled([run])
      mocks.imageDirectories.images = ''
      mocks.mkdir.mockReset()
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe('S4 图片与语音阶段', () => {
  beforeEach(() => {
    mocks.config.douyin.sendContent = []
    mocks.config.getConfig.mockReturnValue({ sendContent: [] })
    vi.spyOn(musicUrls, 'pickReachableMusicUrl').mockImplementation(async candidates => candidates[0])
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  for (const kind of ['普通', '实况', '合辑'] as const) {
    it.each([false, true])(`S03-T1/T5 ${kind}图集保留顺序，只登记按时确认，迟到=%s`, async late => {
      vi.useFakeTimers({ toFake: ['Date'] })
      mocks.config.douyin.douyinTip = ['图集']
      const work = structuredClone(imageWorkResponse)
      work.data.aweme_detail.images.length = 2
      work.data.aweme_detail.is_slides = kind === '合辑'
      if (kind === '实况') work.data.aweme_detail.images[0].clip_type = 5
      mocks.parseWork.mockResolvedValueOnce(work)
      const files = ['https://example.com/one.jpg', 'https://example.com/two.jpg']
      mocks.buildLivePhotoMessagesBatch.mockResolvedValueOnce({
        results: files.map(file => ({ messages: [{ type: 'image', file }] })), tempFiles: [], generatedLivePhoto: kind === '实况'
      })
      mocks.livePhotoTip.mockResolvedValueOnce(false)
      const sendApi = vi.fn(async () => {
        if (late) vi.setSystemTime(Date.now() + 60_000)
        return { status: 'ok', retcode: 0, data: { message_id: 71 } }
      })
      const adapter = {
        id: 'QQ',
        name: 'OneBotv11',
        makeForwardMsg: (nodes: Array<{ user_id: number, nickname: string, message: { file: string } }>) =>
          nodes.map(node => ({
            type: 'node',
            data: {
              uin: String(node.user_id), name: node.nickname, content: [{ type: 'image', data: { file: node.message.file } }]
            }
          }))
      }
      const { parser, reply, parse } = galleryFixture()
      Object.assign(parser.e, { isGroup: true, group_id: 404, message_type: 'group', self_id: 202, user_id: 303, bot: { uin: 202, nickname: '机器人', adapter, sendApi } })
      const runWork = oneWork.runDouyinOneWork
      let counts: unknown
      vi.spyOn(oneWork, 'runDouyinOneWork').mockImplementationOnce(async (data, io) => {
        try { return await runWork(data, io) } finally { counts = [io.readOutputCount(), io.confirmed.image] }
      })
      const outcome = await parse().catch((error: unknown) => error)
      if (late) expect(outcome).toBeInstanceOf(AggregateError)
      else expect(outcome).toMatchObject({ outcome: 'succeeded' })
      expect(counts).toEqual(late ? [0, false] : [1, true])
      const fields = {
        source: kind === '普通' ? '图片合集' : kind === '实况' ? '图集内容' : '合辑内容',
        news: [{ text: '点击查看解析结果' }],
        summary: kind === '普通' ? '查看2张图片消息' : '查看2张图片/视频消息',
        prompt: kind === '合辑' ? '抖音合辑解析结果' : '抖音图集解析结果'
      }
      expect(sendApi).toHaveBeenCalledExactlyOnceWith('send_group_forward_msg', expect.objectContaining({
        group_id: 404,
        ...fields,
        messages: files.map((file, index) => ({
          type: 'node',
          data: {
            uin: '2854196310', name: 'Q群管家', content: [{ type: 'image', data: { file } }], ...(index === 0 ? fields : {})
          }
        }))
      }))
      expect(reply).not.toHaveBeenCalled()
      expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    })
  }

  it.each([600001, 2970000])('S4-T02 99图准备耗时 %i 毫秒遵守准备期限', async elapsed => {
    vi.useFakeTimers()
    mocks.config.douyin.douyinTip = ['图集']
    mocks.parseWork.mockResolvedValue({
      data: {
        aweme_detail: {
          ...imageWorkResponse.data.aweme_detail,
          images: Array.from({ length: 99 }, () => imageWorkResponse.data.aweme_detail.images[0])
        }
      }
    })
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const original = mocks.buildLivePhotoMessagesBatch.mockImplementation(async () => {
      entered.resolve()
      await gate.promise
      return { results: [], tempFiles: [], generatedLivePhoto: false }
    })
    const { parse, reply } = galleryFixture()
    const execution = parse()
    const settled = execution.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(elapsed)
      gate.resolve()
      await settled
      expect(reply).toHaveBeenCalledTimes(elapsed < 2970000 ? 1 : 0)
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, ...original.mock.results.map(result => result.value)])
    }
  })

  it('S4-T02 实况单图超时只用原图，后图继续且不补语音', async () => {
    mocks.parseWork.mockResolvedValue({
      data: {
        aweme_detail: {
          ...imageWorkResponse.data.aweme_detail,
          images: [
            { clip_type: 5, url_list: ['https://example.com/timed.jpg'] },
            imageWorkResponse.data.aweme_detail.images[1]
          ]
        }
      }
    })
    mocks.buildLivePhotoMessagesBatch.mockResolvedValue({
      results: [{ messages: [], timedOut: true }, { messages: [] }],
      tempFiles: [],
      generatedLivePhoto: false
    })
    await galleryFixture().parse()
    expect(mocks.processImageUrl.mock.calls.map(call => call[0])).not.toContain('https://example.com/timed.jpg')
    expect(mocks.makeForwardMsg.mock.calls[0]?.[1]).toEqual([
      { type: 'image', url: 'https://example.com/timed.jpg' },
      { type: 'image', url: 'processed:https://example.com/2c.jpg' }
    ])
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
  })

  it.each(['图片', '语音'])('S4-T05 %s回执绝对到期但timer未派发不算成功', async held => {
    vi.useFakeTimers()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const signals: AbortSignal[] = []
    const runner = mediaTasks.runMediaTasks
    vi.spyOn(mediaTasks, 'runMediaTasks').mockImplementation((tasks, options) => {
      for (const name of ['image', 'audio'] as const) {
        const task = tasks[name]
        if (task && typeof task !== 'function') {
          const prepare = task.prepare
          task.prepare = async signal => {
            const prepared = await prepare(signal)
            const send = prepared.send
            prepared.send = async (sendSignal, deadlineAt) => {
              signals.push(sendSignal)
              return await send(sendSignal, deadlineAt)
            }
            return prepared
          }
        }
      }
      return runner(tasks, options)
    })
    const { parse } = galleryFixture(async message => {
      if (message !== (held === '图片' ? galleryForward : voiceRecord)) throw new Error('另一支线失败')
      entered.resolve()
      await gate.promise
      return sentOk()
    })
    const execution = parse()
    const settled = execution.catch(error => error)
    try {
      await entered.promise
      vi.setSystemTime(Date.now() + 60000)
      expect(signals.every(signal => !signal.aborted)).toBe(true)
      gate.resolve()
      const outcome = await settled
      expect(outcome).not.toMatchObject({ outcome: 'succeeded' })
    } finally {
      gate.resolve()
      await Promise.allSettled([execution])
    }
  })

  it('S4-T08 图片准备pending时语音先发，UploadRecord收到prepare signal', async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    mocks.buildLivePhotoMessagesBatch.mockImplementation(async () => {
      entered.resolve()
      await gate.promise
      return { results: [], tempFiles: [], generatedLivePhoto: false }
    })
    const { parse, reply } = galleryFixture()
    const execution = parse()
    try {
      await entered.promise
      await nextTurn()
      expect(reply).toHaveBeenCalledExactlyOnceWith(voiceRecord)
      expect(mocks.uploadRecord.mock.calls[0]?.[5]).toBeInstanceOf(AbortSignal)
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, ...mocks.buildLivePhotoMessagesBatch.mock.results.map(result => result.value)])
    }
  })

  it('S4-T05：转发构造占用同一60秒，迟到结果不调用reply', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    mocks.config.douyin.douyinTip = ['图集']
    mocks.makeForwardMsg.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 60000)
      return galleryForward
    })
    const { parse, reply } = galleryFixture()
    await parse().catch(() => undefined)
    expect(mocks.makeForwardMsg).toHaveBeenCalledOnce()
    expect(reply).not.toHaveBeenCalled()
  })

  it.each([true, false])('S4-T07：真实图片文件在原reply结束前保留，removeCache=%s', async removeCache => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    mocks.config.douyin.douyinTip = ['图集']
    mocks.config.app.removeCache = removeCache
    const root = await useGalleryFiles()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const disposed = observeGallerySend()
    const { parse, reply } = galleryFixture(async () => {
      entered.resolve()
      await gate.promise
      return sentOk()
    })
    const execution = parse()
    const settled = execution.catch(error => error)
    let files: string[] = []
    try {
      await entered.promise
      files = await fs.readdir(root, { recursive: true })
      const stats = await Promise.all(files.map(file => fs.stat(join(root, file))))
      expect(stats.filter(stat => stat.isFile())).toHaveLength(removeCache ? 3 : 6)
      expect(mocks.removeFile).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(60000)
      await nextTurn()
      expect(await fs.readdir(root, { recursive: true })).toEqual(files)
      expect(mocks.removeFile).not.toHaveBeenCalled()
      gate.resolve()
      await Promise.allSettled([execution, settled, ...reply.mock.results.map(result => result.value)])
      await disposed
      expect(mocks.removeFile).toHaveBeenCalledTimes(removeCache ? 3 : 0)
      if (removeCache) {
        expect(await fs.readdir(root)).toEqual([])
        for (const file of files) expect(mocks.removeFile.mock.calls.filter(([path]) => path === join(root, file))).toHaveLength(1)
      } else {
        expect(await fs.readdir(root, { recursive: true })).toEqual(files)
      }
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, settled, ...reply.mock.results.map(result => result.value)])
      await disposed
      mocks.imageDirectories.images = ''
      mocks.mkdir.mockReset()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('S4-T02：5张普通图file模式首图超时只下载一次，后图继续另存', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const root = await fs.mkdtemp(join(tmpdir(), 'kkk-s4-static-'))
    mocks.imageDirectories.images = root
    mocks.config.upload.imageSendMode = 'file'
    mocks.config.app.removeCache = false
    mocks.config.douyin.douyinTip = ['图集']
    mocks.mkdir.mockImplementation(async (directory: string) => fs.mkdir(directory, { recursive: true }))
    mocks.networkBuffer.mockResolvedValue(Buffer.from('static fixture'))
    mocks.parseWork.mockResolvedValue({
      data: {
        aweme_detail: {
          ...imageWorkResponse.data.aweme_detail,
          images: Array.from({ length: 5 }, (_, index) => ({ clip_type: 2, url_list: ['', '', `https://example.com/static-${index}.jpg`] }))
        }
      }
    })
    const entered = Promise.withResolvers<void>()
    const firstDownload = Promise.withResolvers<never>()
    const download = vi.spyOn(axios, 'get').mockImplementation(async (_url, options) => {
      if (_url.endsWith('static-0.jpg')) {
        options?.signal?.addEventListener?.('abort', () => firstDownload.reject(new Error('download cancelled')), { once: true })
        entered.resolve()
        return await firstDownload.promise
      }
      return { data: Buffer.from('image fixture') }
    })
    const actual = await vi.importActual<typeof import('../../src/module/utils/media/image-helper')>('../../src/module/utils/media/image-helper')
    const timedOut = vi.fn()
    mocks.processImageUrl.mockImplementation((url, title, index, headers, context) => actual.processImageUrl(url, title, index, headers, {
      ...context,
      onDownloadTimeout: () => { timedOut(); context.onDownloadTimeout?.() }
    }))
    const { parse } = galleryFixture()
    const execution = parse()
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(120_000)
      await execution
      expect(timedOut).toHaveBeenCalledOnce()
      expect(download.mock.calls.filter(([url]) => url.endsWith('static-0.jpg'))).toHaveLength(1)
      expect(mocks.networkData.mock.calls.map(([options]) => options.url)).toEqual([
        'https://example.com/static-1.jpg', 'https://example.com/static-2.jpg',
        'https://example.com/static-3.jpg', 'https://example.com/static-4.jpg'
      ])
      expect(mocks.makeForwardMsg.mock.calls[0]?.[1][0]).toEqual({ type: 'image', url: 'https://example.com/static-0.jpg' })
      expect(mocks.makeForwardMsg.mock.calls[0]?.[1]).toHaveLength(5)
    } finally {
      firstDownload.reject(new Error('finished'))
      await Promise.allSettled([firstDownload.promise, execution])
      mocks.imageDirectories.images = ''
      mocks.mkdir.mockReset()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('S4-T07：prepare已写图片后取消，原操作仍pending时不删，结束后仅清理一次', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'kkk-s4-dy-prepare-'))
    mocks.imageDirectories.images = root
    mocks.config.upload.imageSendMode = 'file'
    mocks.config.douyin.douyinTip = ['图集']
    mocks.mkdir.mockImplementation(async (directory: string) => fs.mkdir(directory, { recursive: true }))
    vi.spyOn(axios, 'get').mockResolvedValue({ data: Buffer.from('image fixture') })
    const actual = await vi.importActual<typeof import('../../src/module/utils/media/image-helper')>('../../src/module/utils/media/image-helper')
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const controller = new AbortController()
    let original: Promise<string> | undefined
    const finished = vi.fn()
    mocks.processImageUrl.mockImplementation((...args: Parameters<typeof actual.processImageUrl>) => {
      original = (async () => {
        const result = await actual.processImageUrl(...args)
        entered.resolve()
        await gate.promise
        args[4]?.signal?.throwIfAborted()
        return result
      })()
      original.then(finished, finished)
      return original
    })
    mocks.removeFile.mockImplementation(async (file: string) => fs.rm(file, { force: true }))
    const { parser, reply } = galleryFixture()
    const execution = parser.parse({ type: 'one_work', aweme_id: 'work-img', is_mp4: false }, { signal: controller.signal })
    const settled = execution.catch(error => error)
    try {
      await entered.promise
      const files = await fs.readdir(root)
      expect(files).toHaveLength(1)
      controller.abort(new Error('cancelled'))
      await nextTurn()
      expect(finished).not.toHaveBeenCalled()
      expect(mocks.removeFile).not.toHaveBeenCalled()
      expect(await fs.readdir(root)).toEqual(files)
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, settled, original])
      await nextTurn()
      await Promise.allSettled(mocks.removeFile.mock.results.map(result => result.value))
      mocks.imageDirectories.images = ''
      mocks.mkdir.mockReset()
      await fs.rm(root, { recursive: true, force: true })
    }
    expect(mocks.removeFile).toHaveBeenCalledOnce()
    expect(mocks.processImageUrl).toHaveBeenCalledOnce()
    expect(reply).not.toHaveBeenCalled()
  })

  it('S4-T08：语音准备pending时图集先发，父取消后迟到语音不发', async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const controller = new AbortController()
    mocks.uploadRecord.mockImplementation(async () => {
      entered.resolve()
      await gate.promise
      return voiceRecord
    })
    const { parser, reply } = galleryFixture()
    const execution = parser.parse({ type: 'one_work', aweme_id: 'work-img', is_mp4: false }, { signal: controller.signal })
    const settled = execution.catch(error => error)
    try {
      await entered.promise
      await nextTurn()
      expect(reply).toHaveBeenCalledExactlyOnceWith(galleryForward)
      const signal = mocks.uploadRecord.mock.calls[0]?.[5]
      controller.abort(new Error('stop'))
      await nextTurn()
      expect(signal.aborted).toBe(true)
      expect(reply).toHaveBeenCalledOnce()
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, settled, ...mocks.uploadRecord.mock.results.map(result => result.value)])
    }
    expect(reply).toHaveBeenCalledExactlyOnceWith(galleryForward)
  })
})

describe('A2 真实文章海报入口', () => {
  const feCover = 'https://mock.invalid/article/fe.png'
  const contentCover = 'https://mock.invalid/article/content.png'
  const bodyCover = 'https://mock.invalid/article/body.png'
  const secondBody = 'https://mock.invalid/article/body-2.png'
  const videoCover = 'https://mock.invalid/article/video.png'
  const markdown = `图前文字\n\n![正文首图](${bodyCover})\n\n图间文字\n\n![正文第二图](${secondBody})\n\n图后文字`
  const bodyImages = [
    { markdown_url: bodyCover, ai_high_image_url: bodyCover, high_image_url: '', origin_image_url: '', url_list: [bodyCover] },
    { markdown_url: secondBody, ai_high_image_url: '', high_image_url: secondBody, origin_image_url: '', url_list: [secondBody] }
  ]
  const normalizedImages = [
    { markdown_url: bodyCover, ai_high_image_url: bodyCover, high_image_url: '', origin_image_url: '' },
    { markdown_url: secondBody, ai_high_image_url: '', high_image_url: secondBody, origin_image_url: '' }
  ]
  const feData = (head: unknown, imageList = bodyImages) => JSON.stringify({ head_poster_list: head, image_list: imageList, read_time: 42 })
  const content = (head?: unknown, body = markdown) => JSON.stringify({ head_poster_list: head, markdown: body })
  const cases = [
    { name: 'A2-T01/T10/T11 F、C、B、V 都在，文章优先且正文不变', fe: feData({ url_list: [feCover] }), text: content({ url_list: [contentCover] }), cover: feCover, images: normalizedImages, markdown, readTime: 42 },
    { name: 'A2-T02 无 F 取 C', fe: feData(undefined), text: content({ url_list: [contentCover] }), cover: contentCover, images: normalizedImages, markdown, readTime: 42 },
    { name: 'A2-T03 无 F/C 时只保留正文首图候选', fe: feData(undefined), text: content(), cover: '', images: normalizedImages, markdown, readTime: 42 },
    { name: 'A2-T04 无 F/C/B 也不取 V', fe: feData(undefined, []), text: content(undefined, '无图正文'), cover: '', images: [], markdown: '无图正文', readTime: 42 },
    { name: 'A2-T05 fe_data 损坏仍取 C', fe: '{', text: content({ url_list: [contentCover] }), cover: contentCover, images: [], markdown, readTime: 0 },
    { name: 'A2-T06 article_content 损坏仍取 F，正文回退 desc', fe: feData({ url_list: [feCover] }), text: '{', cover: feCover, images: normalizedImages, markdown: '文章作品正文', readTime: 42 },
    { name: 'A2-T07 两处损坏不取 V，正文回退 desc', fe: '{', text: '{', cover: '', images: [], markdown: '文章作品正文', readTime: 0 },
    { name: 'A2-T08 F 首项为空继续选后项', fe: feData({ url_list: ['', feCover] }), text: content({ url_list: [contentCover] }), cover: feCover, images: normalizedImages, markdown, readTime: 42 },
    { name: 'A2-T09 F 列表形状错误仍取 C', fe: feData({ url_list: feCover }), text: content({ url_list: [contentCover] }), cover: contentCover, images: normalizedImages, markdown, readTime: 42 },
    { name: 'A2-T09 F 只有非字符串仍取 C', fe: feData({ url_list: [null, false, 1, {}] }), text: content({ url_list: [contentCover] }), cover: contentCover, images: normalizedImages, markdown, readTime: 42 },
    { name: 'A2-T13 跳过 F 中 HEIC 后消费 PNG 备选', fe: feData({ url_list: ['https://mock.invalid/article/head.heic', feCover] }), text: content({ url_list: [contentCover] }), cover: feCover, images: normalizedImages, markdown, readTime: 42 }
  ]
  const poster = [{ type: 'image', url: 'https://mock.invalid/article/poster.png' }]

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../../src/module/platform/douyin/work-type')>('../../src/module/platform/douyin/work-type')
    vi.mocked(parseJsonSafely).mockImplementation(actual.parseJsonSafely)
    vi.mocked(normalizeArticleImages).mockImplementation(actual.normalizeArticleImages)
    vi.mocked(getDouyinWorkCoverUrl).mockImplementation(actual.getDouyinWorkCoverUrl)
    mocks.config.douyin.videoInfoMode = 'image'
    mocks.config.douyin.sendContent = ['info']
    mocks.config.douyin.douyinTip = []
    mocks.config.getConfig.mockReturnValue({ sendContent: ['info'] })
    mocks.render.mockResolvedValue(poster)
  })

  afterEach(() => {
    vi.mocked(parseJsonSafely).mockReset()
    vi.mocked(normalizeArticleImages).mockReset()
    vi.mocked(getDouyinWorkCoverUrl).mockReset()
    mocks.config.douyin.videoInfoMode = 'text'
    mocks.config.douyin.sendContent = ['info', 'comment']
    mocks.config.douyin.douyinTip = ['图集', '背景音乐']
    mocks.config.getConfig.mockReturnValue({ sendContent: mocks.config.douyin.sendContent })
  })

  it.each(cases)('$name', async testCase => {
    const work = {
      ...articleWorkResponse.data.aweme_detail,
      article_info: { article_title: '文章标题', fe_data: testCase.fe, article_content: testCase.text },
      video: { cover: { url_list: [videoCover] } },
      images: [{ url_list: ['https://mock.invalid/article/gallery.png'] }]
    }
    const before = structuredClone(work)
    mocks.parseWork.mockResolvedValue({ data: { aweme_detail: work } })
    const reply = vi.fn().mockResolvedValue(sentOk())
    const iddata = { type: 'one_work' as const, aweme_id: 'work-article' }
    const parser = new DouYin({ reply, bot: {} }, iddata)

    await expect(parser.parse(iddata)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/article-work', expect.objectContaining({
      title: '文章标题',
      cover_url: testCase.cover,
      markdown: testCase.markdown,
      images: testCase.images,
      read_time: testCase.readTime,
      dianzan: '3',
      pinglun: '2',
      shouchang: '1',
      share: '4',
      username: 'tester',
      share_url: 'https://www.douyin.com/article/work-article'
    }))
    expect(reply).toHaveBeenCalledExactlyOnceWith(poster)
    expect(work.article_info).toEqual(before.article_info)
    expect(work.images).toEqual(before.images)
    expect(mocks.downloadVideo).not.toHaveBeenCalled()
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.buildLivePhotoMessagesBatch).not.toHaveBeenCalled()
    expect(mocks.processImageUrl).not.toHaveBeenCalled()
    expect(mocks.loggerError).not.toHaveBeenCalled()
  })

  it('A2-05 Render 返回 false 时不发送并保持 unresolved', async () => {
    mocks.parseWork.mockResolvedValue({
      data: { aweme_detail: { ...articleWorkResponse.data.aweme_detail, article_info: { fe_data: feData(undefined), article_content: content() } } }
    })
    mocks.render.mockResolvedValue(false)
    const reply = vi.fn().mockResolvedValue(sentOk())
    const iddata = { type: 'one_work' as const, aweme_id: 'work-article' }
    await expect(new DouYin({ reply, bot: {} }, iddata).parse(iddata)).resolves.toMatchObject({ outcome: 'unresolved' })
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith('douyin/article-work', expect.objectContaining({ cover_url: '' }))
    expect(reply).not.toHaveBeenCalled()
  })
})

describe('普通图集与独立语音的提交和回执', () => {
  const staticImages = ['1c', '2c', '3c'].map(name => ({ type: 'image', url: `processed:https://example.com/${name}.jpg` }))
  const imageFailureLog = '[抖音] 图集/合辑/实况图与背景音乐发送任务失败'
  const audioFailureLog = '[抖音] 独立背景音乐发送任务失败'
  const musicUrl = imageWorkResponse.data.aweme_detail.music.play_url.uri
  const mirrorUrl = 'https://example.com/mirror.mp3'
  const workWithMirror = {
    data: { aweme_detail: { ...imageWorkResponse.data.aweme_detail, music: { play_url: { uri: musicUrl, url_list: [musicUrl, mirrorUrl] } } } }
  }

  beforeEach(() => {
    mocks.config.douyin.sendContent = []
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(['图片准备', '转发构造', '图片回执', '音乐探测', '语音准备', '语音回执'])('%s挂起时，另一条消息已提交一次', async stage => {
    const gate = Promise.withResolvers<void>()
    const hold = vi.fn(() => gate.promise)
    const imageHeld = ['图片准备', '转发构造', '图片回执'].includes(stage)
    if (stage === '图片准备') {
      mocks.processImageUrl.mockImplementationOnce(async (url: string) => {
        await hold()
        return `processed:${url}`
      })
    }
    if (stage === '转发构造') {
      mocks.makeForwardMsg.mockImplementationOnce(async () => {
        await hold()
        return galleryForward
      })
    }
    if (stage === '音乐探测') {
      mocks.parseWork.mockResolvedValue(workWithMirror)
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        await hold()
        return new Response(null, { status: 206 })
      })
    }
    if (stage === '语音准备') {
      mocks.uploadRecord.mockImplementationOnce(async () => {
        await hold()
        return voiceRecord
      })
    }
    const { reply, parse } = galleryFixture(async message => {
      if ((stage === '图片回执' && message === galleryForward) || (stage === '语音回执' && message === voiceRecord)) await hold()
      return sentOk()
    })
    const execution = parse()
    try {
      await nextTurn()
      expect(hold).toHaveBeenCalledTimes(1)
      const partner = imageHeld ? voiceRecord : galleryForward
      expect(reply.mock.calls.filter(([message]) => message === partner)).toHaveLength(1)
      if (!imageHeld) expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(expect.anything(), staticImages, '解析完的图集图片')
    } finally {
      gate.resolve()
      await execution
    }
    await expect(execution).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(reply.mock.calls).toHaveLength(2)
    expect(reply.mock.calls).toEqual(expect.arrayContaining([[galleryForward], [voiceRecord]]))
    expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(expect.anything(), staticImages, '解析完的图集图片')
    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(vi.mocked(wasMessageSent).mock.results.map(result => result.value)).toEqual([true, true])
  })

  it('单图直接提交图片段，不经过合并转发', async () => {
    const work = imageWorkResponse.data.aweme_detail
    mocks.parseWork.mockResolvedValue({ data: { aweme_detail: { ...work, images: work.images.slice(0, 1) } } })
    const replies = await parseImageWork()
    expect(replies).toHaveLength(2)
    expect(replies).toEqual(expect.arrayContaining([staticImages[0], voiceRecord]))
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
  })

  it.each([
    ['成功', '失败', 'succeeded'], ['失败', '成功', 'succeeded'],
    ['成功', '抛错', 'succeeded'], ['抛错', '成功', 'succeeded'],
    ['失败', '失败', 'unresolved'], ['失败', '抛错', '全失败'],
    ['抛错', '失败', '全失败'], ['抛错', '抛错', '全失败']
  ] as const)('图片%s、语音%s，解析为 %s', async (imageResult, voiceResult, outcome) => {
    const imageError = new Error('宿主拒绝图集')
    const voiceError = new Error('宿主拒绝语音')
    const { reply, parse } = galleryFixture(async message => {
      const isGallery = message === galleryForward
      const result = isGallery ? imageResult : voiceResult
      if (result === '抛错') throw isGallery ? imageError : voiceError
      if (result === '失败') return isGallery ? false : { error: [voiceError] }
      return sentOk()
    })

    const execution = parse()
    if (outcome === '全失败') await expect(execution).rejects.toMatchObject({ name: 'AggregateError', message: 'All enabled media tasks failed' })
    else await expect(execution).resolves.toMatchObject({ outcome })

    expect(reply.mock.calls).toHaveLength(2)
    expect(reply.mock.calls).toEqual(expect.arrayContaining([[galleryForward], [voiceRecord]]))
    const results = [imageResult, voiceResult]
    const receipts = vi.mocked(wasMessageSent).mock.results
    expect(receipts).toHaveLength(results.filter(result => result !== '抛错').length)
    expect(receipts.filter(result => result.value === true)).toHaveLength(results.filter(result => result === '成功').length)
    const imageLogged = mocks.loggerError.mock.calls.filter(([label]) => label === imageFailureLog).map(([, error]) => error)
    const audioLogged = mocks.loggerError.mock.calls.filter(([label]) => label === audioFailureLog).map(([, error]) => error)
    expect(imageLogged).toEqual(imageResult === '抛错' ? [imageError] : [])
    expect(audioLogged).toEqual(voiceResult === '抛错' ? [voiceError] : [])
    const logged = [...imageLogged, ...audioLogged]
    const errors = [imageResult === '抛错' && imageError, voiceResult === '抛错' && voiceError].filter(Boolean)
    expect(logged).toHaveLength(errors.length)
    for (const error of errors) expect(logged.filter(item => item === error)).toHaveLength(1)
  })

  it.each(['图片准备', '转发构造'])('%s抛错时，语音独立发出，image 只记录一次原异常', async stage => {
    const failure = new Error(stage)
    const failingStep = stage === '图片准备' ? mocks.processImageUrl : mocks.makeForwardMsg
    failingStep.mockRejectedValueOnce(failure)
    expect(await parseImageWork()).toEqual([voiceRecord])
    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(wasMessageSent).toHaveBeenCalledTimes(1)
    expect(mocks.loggerError).toHaveBeenCalledExactlyOnceWith(imageFailureLog, failure)
    expect(mocks.loggerError.mock.calls[0][1]).toBe(failure)
  })

  it('事件缺少机器人实例，语音准备失败而图集回执仍生效', async () => {
    const reply = vi.fn().mockResolvedValue(sentOk())
    const iddata = { type: 'one_work', aweme_id: 'work-img' }
    const parser = new DouYin({ reply }, iddata)
    await expect(parser.parse(iddata)).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(reply).toHaveBeenCalledExactlyOnceWith(galleryForward)
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
    expect(wasMessageSent).toHaveBeenCalledTimes(1)
    expect(mocks.loggerError).toHaveBeenCalledExactlyOnceWith(audioFailureLog, expect.objectContaining({ message: '消息事件缺少机器人实例' }))
  })

  it.each([
    ['图片', '成功'], ['语音', '成功'], ['图片', '失败'], ['语音', '失败']
  ])('%s回执挂到截止，另一条%s决定解析结果', async (held, partnerResult) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const { reply, parse } = galleryFixture(async message => {
      if (message === (held === '图片' ? galleryForward : voiceRecord)) {
        entered.resolve()
        await gate.promise
        return false
      }
      return partnerResult === '成功' ? sentOk() : false
    })
    const fulfilled = vi.fn()
    const rejected = vi.fn()
    const execution = parse().then(fulfilled, rejected)
    try {
      await entered.promise
      await nextTurn()
      expect(reply.mock.calls).toHaveLength(2)
      expect(reply.mock.calls).toEqual(expect.arrayContaining([[galleryForward], [voiceRecord]]))
      expect(vi.mocked(wasMessageSent).mock.results.map(result => result.value)).toEqual([partnerResult === '成功'])
      await vi.advanceTimersByTimeAsync(59_999)
      expect(fulfilled).not.toHaveBeenCalled()
      expect(rejected).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      const timeouts = mocks.loggerError.mock.calls.filter(([label]) => label === (held === '图片' ? imageFailureLog : audioFailureLog))
      expect(timeouts).toHaveLength(1)
      expect(timeouts[0][1]).toMatchObject({ name: 'RequestTimeoutError', code: 'ERR_REQUEST_TIMEOUT', timeoutMs: 60_000 })
      expect(mocks.loggerError.mock.calls.filter(([label]) => label === imageFailureLog || label === audioFailureLog)).toHaveLength(1)
      if (partnerResult === '成功') {
        expect(fulfilled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'succeeded' }))
        expect(rejected).not.toHaveBeenCalled()
      } else {
        expect(fulfilled).not.toHaveBeenCalled()
        expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          name: 'AggregateError', message: 'All enabled media tasks failed', errors: [timeouts[0][1]]
        }))
        expect((rejected.mock.calls[0][0] as AggregateError).errors[0]).toBe(timeouts[0][1])
      }
      gate.resolve()
      await Promise.allSettled(reply.mock.results.map(result => result.value))
      await nextTurn()
      expect(fulfilled).toHaveBeenCalledTimes(partnerResult === '成功' ? 1 : 0)
      expect(rejected).toHaveBeenCalledTimes(partnerResult === '成功' ? 0 : 1)
      expect(reply).toHaveBeenCalledTimes(2)
      expect(mocks.loggerError.mock.calls.filter(([label]) => label === imageFailureLog || label === audioFailureLog)).toHaveLength(1)
      expect(vi.mocked(wasMessageSent).mock.results.map(result => result.value)).toEqual([partnerResult === '成功'])
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, ...reply.mock.results.map(result => result.value)])
      vi.useRealTimers()
    }
  })

  it.each([true, false])('音乐首选地址不可达，备用地址可达=%s，宿主收到回退语音段', async mirrorWorks => {
    mocks.parseWork.mockResolvedValue(workWithMirror)
    const probe = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('首选地址断开'))
      .mockResolvedValue(new Response(null, { status: mirrorWorks ? 206 : 503 }))
    const source = mirrorWorks ? mirrorUrl : musicUrl
    const fallback = { type: 'record', file: source }
    mocks.uploadRecord.mockResolvedValueOnce(fallback)
    const replies = await parseImageWork()
    expect(probe.mock.calls.map(([url]) => url)).toEqual([musicUrl, mirrorUrl])
    expect(mocks.uploadRecord).toHaveBeenCalledExactlyOnceWith(expect.anything(), source, 0, false, undefined, expect.any(AbortSignal))
    expect(replies).toHaveLength(2)
    expect(replies).toEqual(expect.arrayContaining([galleryForward, fallback]))
    expect(mocks.loggerError).not.toHaveBeenCalled()
  })

  it('只有开始解析提示成功，两条业务消息均未确认时仍无产出', async () => {
    mocks.config.app.parseTip = true
    const tip = '检测到抖音链接，开始解析'
    const { reply, parse } = galleryFixture(message => message === tip ? sentOk() : false)
    await expect(parse()).resolves.toMatchObject({ outcome: 'unresolved' })
    expect(reply.mock.calls).toHaveLength(3)
    expect(reply.mock.calls).toEqual(expect.arrayContaining([[tip], [galleryForward], [voiceRecord]]))
    expect(vi.mocked(wasMessageSent).mock.results.map(result => result.value)).toEqual([false, false])
  })

  it('图集先确认，评论海报和评论图片均被宿主拒绝，仍记评论任务失败', async () => {
    mocks.config.douyin.douyinTip = ['图集']
    mocks.config.douyin.sendContent = ['comment']
    mocks.config.douyin.commentImageCollection = true
    mocks.douyinComments.mockResolvedValueOnce({ CommentsData: [{ id: 1 }], image_url: ['https://example.com/comment.jpg'] })
    const collection = { type: 'forward', label: '评论' }
    mocks.makeForwardMsg.mockImplementation((_event, _images, title) => title === '评论图片收集' ? collection : galleryForward)
    const posterError = new Error('评论海报被拒绝')
    const collectionError = new Error('评论图片被拒绝')
    const gate = Promise.withResolvers<void>()
    const { reply, parse } = galleryFixture(async message => {
      if (message === galleryForward) return sentOk()
      await gate.promise
      throw message === collection ? collectionError : posterError
    })
    const execution = parse()
    try {
      await nextTurn()
      expect(vi.mocked(wasMessageSent).mock.results.map(result => result.value)).toEqual([true])
    } finally {
      gate.resolve()
      await execution
    }
    await expect(execution).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(reply.mock.calls).toHaveLength(3)
    expect(reply.mock.calls).toEqual(expect.arrayContaining([[galleryForward], ['rendered-comment'], [collection]]))
    const posterDetail = expect.stringMatching(/发送.*耗时\d+ms.*评论海报被拒绝/)
    const collectionDetail = expect.stringMatching(/转发.*耗时\d+ms.*评论图片被拒绝/)
    expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 评论海报失败', posterDetail)
    expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 评论图片收集失败', collectionDetail)
    expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 评论图渲染与发送任务失败', posterDetail)
    expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 评论图渲染与发送任务失败', collectionDetail)
    expect(mocks.loggerError).toHaveBeenCalledTimes(3)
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
        expect.anything(),
        expect.objectContaining({ signal: expect.any(AbortSignal), onTempFile: expect.any(Function) })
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
      expect.stringMatching(/渲染.*耗时\d+ms.*评论图渲染失败/)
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
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('只开背景音乐时支线照跑，发音乐但不发图集', async () => {
    mocks.config.douyin.douyinTip = ['背景音乐']

    const replies = await parseImageWork()

    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(replies.filter(message => message === voiceRecord)).toHaveLength(1)
    expect(mocks.buildLivePhotoMessagesBatch).not.toHaveBeenCalled()
  })

  it('只开图集时发图集但不发音乐', async () => {
    mocks.config.douyin.douyinTip = ['图集']

    const replies = await parseImageWork()

    expect(mocks.makeForwardMsg).toHaveBeenCalledTimes(1)
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
    expect(replies.filter(message => message === galleryForward)).toHaveLength(1)
    expect(replies).not.toContain(voiceRecord)
  })

  it('两个都关时这条支线压根不启动，封面与评论照发', async () => {
    mocks.config.douyin.douyinTip = []
    const tasks = vi.spyOn(mediaTasks, 'runMediaTasks')

    const replies = await parseImageWork()

    expect(tasks).toHaveBeenCalledTimes(1)
    expect(tasks.mock.calls[0][0].image).toBeUndefined()
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
    expect(mocks.buildLivePhotoMessagesBatch).not.toHaveBeenCalled()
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

  const workWithImages = (images: unknown[] | null | undefined, isSlides: boolean) => ({
    data: { aweme_detail: { ...imageWorkResponse.data.aweme_detail, video: undefined, images, is_slides: isSlides } }
  })

  beforeEach(() => {
    mocks.config.douyin.liveImageMergeMode = 'independent'
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([false, true])('图片关闭时，含实况的作品仍单发语音（合辑=%s）', async isSlides => {
    mocks.config.douyin.sendContent = []
    mocks.config.douyin.douyinTip = ['背景音乐']
    mocks.config.douyin.sendHDrecord = false
    mocks.parseWork.mockResolvedValue(workWithImages(mixedImages(), isSlides))
    expect(await parseImageWork()).toEqual([voiceRecord])
    expect(mocks.uploadRecord).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'https://example.com/bgm.mp3', 0, true, undefined, expect.any(AbortSignal))
    expect(mocks.buildLivePhotoMessagesBatch).not.toHaveBeenCalled()
  })

  it('关闭独立音乐不影响实况图内嵌配乐，回退仍保留图片顺序', async () => {
    mocks.config.douyin.sendContent = []
    mocks.config.douyin.douyinTip = ['图集']
    mocks.parseWork.mockResolvedValue(workWithImages(mixedImages(), false))
    const probe = vi.spyOn(musicUrls, 'pickReachableMusicUrl')
    expect(await parseImageWork()).toEqual([galleryForward])
    expect(mocks.buildLivePhotoMessagesBatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ bgmPath: 'tmp/bgm.mp3' }))
    const images = ['static-c', 'live-1a', 'live-2a', 'static-d'].map(name => ({ type: 'image', url: `processed:https://example.com/${name}.jpg` }))
    expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(expect.anything(), images, '图集内容')
    expect(probe).not.toHaveBeenCalled()
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
  })

  it.each([false, true])('图文发送完成前不写已处理标记，完成后不补语音（合辑=%s）', async isSlides => {
    mocks.config.douyin.sendContent = []
    const images = isSlides ? imageWorkResponse.data.aweme_detail.images : mixedImages()
    mocks.parseWork.mockResolvedValue(workWithImages(images, isSlides))
    const probe = vi.spyOn(musicUrls, 'pickReachableMusicUrl')
    const gate = Promise.withResolvers<void>()
    const { parser, parse, reply } = galleryFixture(async () => {
      await gate.promise
      return sentOk()
    })
    const execution = parse()
    try {
      await nextTurn()
      expect(reply).toHaveBeenCalledExactlyOnceWith(galleryForward)
      expect(parser.hasProcessedLiveImage).toBe(false)
    } finally {
      gate.resolve()
      await execution
    }
    await expect(execution).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(parser.hasProcessedLiveImage).toBe(true)
    expect(reply).toHaveBeenCalledExactlyOnceWith(galleryForward)
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    if (isSlides) {
      const expected = ['1a', '2a', '3a'].map(name => ({ type: 'image', url: `processed:https://example.com/${name}.jpg` }))
      expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(expect.anything(), expected, '合辑内容')
      expect(mocks.buildLivePhotoMessagesBatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ bgmPath: 'tmp/bgm.mp3' }))
    }
  })

  it.each([false, true])('图文宿主抛错不补独立语音，保留原失败处理（合辑=%s）', async isSlides => {
    mocks.config.douyin.sendContent = []
    mocks.parseWork.mockResolvedValue(workWithImages(mixedImages(), isSlides))
    const failure = new Error('图文宿主拒绝')
    const { parser, parse, reply } = galleryFixture(async () => { throw failure })
    const execution = parse()
    if (isSlides) {
      await expect(execution).resolves.toMatchObject({ outcome: 'unresolved' })
      expect(mocks.loggerError).toHaveBeenCalledExactlyOnceWith(failure)
    } else {
      await expect(execution).rejects.toMatchObject({ message: 'All enabled media tasks failed' })
      expect(mocks.loggerError).toHaveBeenCalledWith('[抖音] 图集/合辑/实况图与背景音乐发送任务失败', failure)
    }
    expect(parser.hasProcessedLiveImage).toBe(isSlides)
    expect(reply).toHaveBeenCalledExactlyOnceWith(galleryForward)
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
  })

  it.each([
    { label: '实况回退缺图', slides: false, images: [{ clip_type: 4 }], handled: true },
    { label: '合辑为空数组', slides: true, images: [], handled: true },
    { label: '合辑未下发 images', slides: true, images: undefined, handled: true },
    { label: '合辑 images 为 null', slides: true, images: null, handled: false }
  ])('$label：按图文是否接管决定独立语音', async ({ slides, images, handled }) => {
    mocks.config.douyin.sendContent = []
    mocks.parseWork.mockResolvedValue(workWithImages(images, slides))
    const { parser, parse, reply } = galleryFixture()
    await expect(parse()).resolves.toMatchObject({ outcome: handled ? 'unresolved' : 'succeeded' })
    expect(parser.workType).toBe(slides ? 'collection' : 'gallery')
    expect(parser.hasProcessedLiveImage).toBe(handled)
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(mocks.uploadRecord).toHaveBeenCalledTimes(handled ? 0 : 1)
    expect(reply.mock.calls).toEqual(handled ? [] : [[voiceRecord]])
  })

  it('已有实况处理标记时普通图集也不重复准备语音', async () => {
    mocks.config.douyin.sendContent = []
    const { parser, parse, reply } = galleryFixture()
    parser.hasProcessedLiveImage = true
    await expect(parse()).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(reply).toHaveBeenCalledExactlyOnceWith(galleryForward)
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
  })

  it.each(['无音乐图集', '视频'])('%s不探测或准备独立语音', async kind => {
    mocks.config.douyin.sendContent = ['info']
    const work = imageWorkResponse.data.aweme_detail
    const video = kind === '视频'
    const detail = video
      ? { ...work, images: null, video: { ...work.video, play_addr_h264: { url_list: ['https://example.com/video.mp4'] } } }
      : { ...work, music: undefined }
    mocks.parseWork.mockResolvedValue({ data: { aweme_detail: detail } })
    const probe = vi.spyOn(musicUrls, 'pickReachableMusicUrl')
    const replies = await parseImageWork()
    expect(probe).not.toHaveBeenCalled()
    expect(mocks.uploadRecord).not.toHaveBeenCalled()
    expect(replies.filter(message => message === galleryForward)).toHaveLength(video ? 0 : 1)
    expect(replies).not.toContain(voiceRecord)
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
      itemTimeoutMs: { download: 120000, compose: 300000 },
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
      false,
      undefined,
      expect.any(AbortSignal)
    )
    // 文章没有 images，图集那条支线压根不该启动
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    expect(replies.filter(message => message === voiceRecord)).toHaveLength(1)
    expect(replies).toContain('rendered-comment')
  })

  it('文章作品的 BGM 缓存目录先建后写，标题退回 desc', async () => {
    mocks.config.app.removeCache = false

    const replies = await parseArticleWork()

    // 只有图集分支会顺手 mkdir，文章走不到它；缺这一步写 BGM.mp3 就是 ENOENT
    expect(mocks.mkdir).toHaveBeenCalledWith('文章作品正文')
    // 缓存失败（Networks 替身没有 getData）不该连累发送
    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(replies.filter(message => message === voiceRecord)).toHaveLength(1)
    expect(mocks.loggerError).toHaveBeenCalledWith(expect.any(TypeError))
  })

  it('关掉「背景音乐」开关后文章作品不发语音', async () => {
    mocks.config.douyin.douyinTip = ['图集']

    const replies = await parseArticleWork()

    expect(mocks.uploadRecord).not.toHaveBeenCalled()
    expect(replies).toContain('rendered-comment')
  })

  it('纯静态图集照旧发背景音乐', async () => {
    const replies = await parseImageWork()

    expect(mocks.makeForwardMsg).toHaveBeenCalledTimes(1)
    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(replies.filter(message => message === voiceRecord)).toHaveLength(1)
  })

  it('未标 clip_type 的图片仍属普通静态图，实例标记保持未处理', async () => {
    const work = imageWorkResponse.data.aweme_detail
    mocks.parseWork.mockResolvedValue({ data: { aweme_detail: { ...work, images: work.images.map(({ url_list }) => ({ url_list })) } } })
    mocks.config.douyin.sendContent = []
    const { parser, parse, reply } = galleryFixture()
    await expect(parse()).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(parser.hasProcessedLiveImage).toBe(false)
    expect(reply.mock.calls).toHaveLength(2)
    expect(reply.mock.calls).toEqual(expect.arrayContaining([[galleryForward], [voiceRecord]]))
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
    const replies = await parseImageWork({ is_mp4: true })

    expect(replies.filter(message => message === voiceRecord)).toHaveLength(1)
    expect(mocks.uploadRecord).toHaveBeenCalledTimes(1)
    expect(mocks.uploadRecord).toHaveBeenCalledWith(
      expect.anything(),
      'https://example.com/bgm.mp3',
      0,
      false,
      undefined,
      expect.any(AbortSignal)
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
