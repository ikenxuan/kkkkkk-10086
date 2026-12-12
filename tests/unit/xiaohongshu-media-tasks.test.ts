import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import axios from 'axios'

import type { xiaohongshuFetcher } from '../../src/module/utils/amagi/amagi-client'
import type { MediaTaskName } from '../../src/module/utils/parse/media-tasks'

/**
 * 取数方法名的全集。下面的期望数组用 `satisfies` 钉在它上面：`toEqual` 的形参是
 * 无约束泛型，光写字面量的话上游改名后这里会静默变成「断言一串谁也不会调用的名字」。
 */
type XiaohongshuApiMethod = keyof typeof xiaohongshuFetcher

const configMock = vi.hoisted(() => ({
  app: { parseTip: false, removeCache: true, fakeForward: false },
  upload: { imageSendMode: 'url', videoSendMode: 'local' },
  cookies: { xiaohongshu: 'xhs-cookie' },
  xiaohongshu: { sendContent: [] as string[], numcomment: 5, subCommentLimit: 2 }
}))

/**
 * 裸 fetcher 上只列被测路径会用到的方法，而且都是具名 handle：
 * 写成 `new Proxy({}, { get: () => vi.fn() })` 的话每次属性访问都是一个新 `vi.fn()`，
 * 调用断言永远拿不到收到调用的那一份。
 */
const api = vi.hoisted(() => {
  const requestConfig = { timeout: 15_000 }
  return {
    requestConfig,
    buildAmagiRequestConfig: vi.fn(() => requestConfig),
    fetcher: {
      fetchNoteDetail: vi.fn(),
      fetchEmojiList: vi.fn(),
      fetchNoteComments: vi.fn(),
      fetchSubComments: vi.fn()
    } satisfies Partial<Record<XiaohongshuApiMethod, unknown>>
  }
})
const renderMock = vi.hoisted(() => vi.fn())
const processImageUrlMock = vi.hoisted(() => vi.fn())
const removeFileMock = vi.hoisted(() => vi.fn())
const makeForwardMsgMock = vi.hoisted(() => vi.fn())
const buildLivePhotoMessagesBatchMock = vi.hoisted(() => vi.fn())
const buildLivePhotoTipMessageMock = vi.hoisted(() => vi.fn())
const downloadVideoMock = vi.hoisted(() => vi.fn())
const streamTarget = vi.hoisted(() => ({ filepath: 'q8-v-xiaohongshu.mp4' }))
const imageDirectories = vi.hoisted(() => ({ images: '', video: 'q8-v-video' }))

vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock, resolveProxy: () => false }))
// common/comment-limit 经 utils barrel 取 Config，不桩会连带加载宿主配置；必须共用上面那份 configMock，否则两条路读到不同配置
vi.mock('../../src/module/utils/index', async () => ({
  Config: configMock,
  ...(await import('../../src/module/utils/host/event-forward'))
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    async getHeaders () { return {} }
    async downloadStream () { return { filepath: streamTarget.filepath, totalBytes: 1048576 } }
  }
}))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: { BotName: 'TRSS-Yunzai' } }))
vi.mock('../../src/module/utils/ErrorHandler/adapter', () => ({ resolveBotAdapter: () => 'ICQQ' }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: renderMock }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: { removeFile: removeFileMock, tempDri: imageDirectories, registerVideoPreview: () => undefined, mkdir: async (directory: string) => fs.mkdir(directory, { recursive: true }) }
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: processImageUrlMock }))
vi.mock('../../src/runtime/common', () => ({ default: { makeForwardMsg: makeForwardMsgMock } }))

vi.mock('../../src/module/platform/xiaohongshu/parse/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: buildLivePhotoMessagesBatchMock,
  buildLivePhotoTipMessage: buildLivePhotoTipMessageMock,
  // 真实实现只是从 image_list 项里挑一个可用 url，这里给个稳定的桩，
  // 图集支线只需要「每张图都能走普通图片回退」这一个事实。
  pickXiaohongshuImageUrl: vi.fn((item: unknown) => (item as { url?: string })?.url)
}))

vi.mock('../../src/module/utils/host/Base', () => ({
  Base: class {
    e: unknown

    constructor (e: unknown) {
      this.e = e
    }
  }
}))

vi.mock('../../src/module/utils/host/upload', () => ({
  downloadVideo: downloadVideoMock
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  xiaohongshuFetcher: api.fetcher,
  buildAmagiRequestConfig: api.buildAmagiRequestConfig
}))

// 保留真实媒体编排，探针记录预算、signal 与原任务收尾，以便收取守卫截止后仍在执行的任务。
const runMediaTasksSpy = vi.hoisted(() => vi.fn())
const mediaTaskRuns = vi.hoisted(() => ({
  signals: {} as Partial<Record<MediaTaskName, AbortSignal>>,
  disposed: {} as Partial<Record<MediaTaskName, Promise<void>>>,
  settled: {} as Partial<Record<MediaTaskName, Promise<PromiseSettledResult<unknown>>>>
}))

vi.mock('../../src/module/utils/parse/media-tasks', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/module/utils/parse/media-tasks')>()
  return {
    ...actual,
    runMediaTasks: (tasks: Parameters<typeof actual.runMediaTasks>[0], options?: Parameters<typeof actual.runMediaTasks>[1]) => {
      runMediaTasksSpy(tasks, options)
      const observedTasks = { ...tasks }
      for (const name of ['poster', 'video', 'image', 'comment'] as const) {
        const task = tasks[name]
        if (!task) continue
        if (typeof task !== 'function') {
          observedTasks[name] = {
            ...task,
            prepare: async signal => {
              mediaTaskRuns.signals[name] = signal
              const execution = task.prepare(signal)
              mediaTaskRuns.settled[name] = observe(execution)
              const prepared = await execution
              const disposed = Promise.withResolvers<void>()
              mediaTaskRuns.disposed[name] = disposed.promise
              return {
                ...prepared,
                dispose: async () => {
                  try { await prepared.dispose?.() } finally { disposed.resolve() }
                },
                send: (sendSignal, deadlineAt) => {
                  mediaTaskRuns.signals[name] = sendSignal
                  const sending = prepared.send(sendSignal, deadlineAt)
                  mediaTaskRuns.settled[name] = observe(sending)
                  return sending
                }
              }
            }
          }
          continue
        }
        observedTasks[name] = (signal, deadlineAt) => {
          mediaTaskRuns.signals[name] = signal
          const execution = task(signal, deadlineAt)
          mediaTaskRuns.settled[name] = observe(Promise.resolve(execution))
          return execution
        }
      }
      return actual.runMediaTasks(observedTasks, options)
    }
  }
})

const {
  livePhotoBatchTimeoutMs,
  MIN_MEDIA_TASK_TIMEOUT_MS,
  VIDEO_DOWNLOAD_TIMEOUT_MS
} = await import('../../src/module/utils/parse/media-tasks')
const { Xiaohongshu } = await import('../../src/module/platform/xiaohongshu/parse/xiaohongshu')
const { currentRiskChallengeHandler, runWithRiskChallengeHandler } = await import('../../src/module/utils/amagi/soft-error')

/** 这次解析真正打过的取数方法，按名字排好序便于比对 */
const touchedApiMethods = (): XiaohongshuApiMethod[] => {
  const methods = Object.keys(api.fetcher) as Array<keyof typeof api.fetcher>
  return methods.filter(method => api.fetcher[method].mock.calls.length > 0).sort()
}

const loggerMock = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn()
}

const NOTE_ID = { type: 'note' as const, note_id: 'note-1', xsec_token: 'token-1' }

const observe = <Result>(promise: Promise<Result>): Promise<PromiseSettledResult<Result>> =>
  promise.then(
    value => ({ status: 'fulfilled', value }),
    reason => ({ status: 'rejected', reason })
  )

const deferred = <Result = void>() => {
  const pending = Promise.withResolvers<Result>()
  return { ...pending, settled: observe(pending.promise) }
}

/**
 * 适配器汇报「已发送」的返回形状（见 tests/unit/upload-send-result.test.ts）。
 *
 * 不能用 `async () => undefined`：宿主 loader 把发送异常吞成 `{ error: [err] }`
 * 而不是抛出去，所以 handler 的产出判据是 `wasMessageSent(reply 的返回值)`，
 * 而 `wasMessageSent(undefined)` 为 false。下面这些用例断言的都是「卡片发出去了、
 * 整次解析 succeeded」，替身就得照真实成功形状返回。
 */
const sentOk = (): Record<string, unknown> => ({ message_id: ['msg-1'], data: [{ id: 'msg-1' }], error: [] })

type ForwardNode = { user_id: string | number, nickname: string, message: unknown }
type ForwardPart = { type: 'image', file: string } | { type: 'text', text: string }

const forwardBot = (protocol: 'Milky' | 'OneBotv11', uin = 202, brand = '') => {
  const adapter = {
    id: 'QQ',
    name: protocol,
    makeForwardMsg: vi.fn(async function (this: unknown, nodes: ForwardNode[]) {
      expect(this).toBe(adapter)
      const segments = (message: unknown) => (Array.isArray(message) ? message : [message]).map(part => {
        const value: ForwardPart = typeof part === 'string' ? { type: 'text', text: part } : part
        if (value.type === 'text') return { type: 'text', data: { text: value.text } }
        if (protocol === 'OneBotv11') return { type: 'image', data: { file: value.file } }
        return { type: 'image', data: { uri: /^https?:|^file:/.test(value.file) ? value.file : pathToFileURL(value.file).href } }
      })
      if (protocol === 'Milky') {
        return [{
          type: 'forward',
          data: {
            messages: nodes.map(node => ({
              user_id: Number(node.user_id), sender_name: node.nickname, segments: segments(node.message)
            }))
          }
        }]
      }
      return nodes.map(node => ({ type: 'node', data: { uin: String(node.user_id), name: node.nickname, content: segments(node.message) } }))
    })
  }
  const sendApi = vi.fn(async function (this: unknown, action: string, _params: unknown): Promise<unknown> {
    expect(this).toBe(bot)
    if (action === 'get_impl_info') return { status: 'ok', retcode: 0, data: { milky_version: '1.2' } }
    return { status: 'ok', retcode: 0, data: protocol === 'Milky' ? { message_seq: 17, time: 1 } : { message_id: 71 } }
  })
  const bot = { uin, nickname: `机器人${uin}`, adapter, version: { app_name: brand }, sendApi }
  return bot
}

const noteEvent = (bot: ReturnType<typeof forwardBot>, group = true) => ({
  self_id: bot.uin,
  user_id: 303,
  sender: { user_id: 303, nickname: '读者303' },
  isGroup: group,
  isPrivate: !group,
  message_type: group ? 'group' : 'private',
  ...(group ? { group_id: 404 } : {}),
  bot,
  reply: vi.fn().mockResolvedValue(sentOk())
})

interface NoteOptions {
  video?: boolean
  /** 图集张数，默认 2 张。按图数算的超时预算用它撑边界。 */
  imageCount?: number
}

/**
 * 视频笔记的 `video` 字段。单独抽成函数而不是在字面量里写
 * `...(options.video ? {…} : {})`：本仓 legacy `indent` 和 `@stylistic/indent`
 * 对「三元 false 分支是多行对象字面量」要求的缩进不一致，`--fix` 收敛不了。
 */
const buildNoteVideo = () => ({
  url_default: 'https://example.com/note.mp4',
  image: { url_default: 'https://example.com/cover.jpg' },
  media: {
    stream: {
      h264: [{ master_url: 'https://example.com/h264.mp4', width: 1920, height: 1080, size: 1024 }]
    }
  }
})

const buildNoteCard = (options: NoteOptions = {}) => ({
  note_id: 'note-1',
  title: '标题',
  desc: '正文',
  time: 1_700_000_000_000,
  ip_location: '上海',
  interact_info: {},
  user: { nickname: 'tester', avatar: 'https://example.com/avatar.jpg', user_id: 'u-1' },
  image_list: Array.from(
    { length: options.imageCount ?? 2 },
    (_item, index) => ({ url: `https://example.com/${index + 1}.jpg` })
  ),
  video: options.video ? buildNoteVideo() : undefined
})

/** `fetchNoteDetail` 的信封，笔记卡包在 `data.data.items[0].note_card` 里 */
const noteDetailResponse = (card: unknown): unknown => ({
  success: true,
  data: { data: { items: [{ note_card: card }] } }
})

interface RespondOptions extends NoteOptions {
  onEmoji?: () => void
  onComments?: () => Promise<void> | void
}

const respond = (options: RespondOptions = {}): void => {
  api.fetcher.fetchNoteDetail.mockImplementation(async () => noteDetailResponse(buildNoteCard(options)))
  api.fetcher.fetchEmojiList.mockImplementation(async () => {
    options.onEmoji?.()
    return { success: true }
  })
  api.fetcher.fetchNoteComments.mockImplementation(async () => {
    await options.onComments?.()
    return {
      success: true,
      data: {
        data: {
          comments: [{ id: 'c1', user_info: { nickname: 'u1' }, show_tags: [] }],
          has_more: false
        }
      }
    }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('logger', loggerMock)
  vi.stubGlobal('segment', { image: vi.fn((url: string) => ({ type: 'image', url })) })
  configMock.app.parseTip = false
  configMock.app.fakeForward = false
  configMock.app.removeCache = true
  configMock.upload.imageSendMode = 'url'
  configMock.cookies.xiaohongshu = 'xhs-cookie'
  configMock.xiaohongshu.sendContent = ['info', 'comment', 'image']
  configMock.xiaohongshu.numcomment = 5
  configMock.xiaohongshu.subCommentLimit = 2
  mediaTaskRuns.signals = {}
  mediaTaskRuns.disposed = {}
  mediaTaskRuns.settled = {}
  api.fetcher.fetchSubComments.mockResolvedValue({ success: true, data: { data: { comments: [] } } })
  renderMock.mockImplementation(async (route: string) => `rendered:${route}`)
  processImageUrlMock.mockImplementation(async (url: string) => `processed:${url}`)
  buildLivePhotoMessagesBatchMock.mockResolvedValue({ results: [], tempFiles: [], generatedLivePhoto: false })
  buildLivePhotoTipMessageMock.mockResolvedValue('live-photo-tip')
  makeForwardMsgMock.mockResolvedValue('forwarded-images')
  removeFileMock.mockResolvedValue(undefined)
  downloadVideoMock.mockResolvedValue(undefined)
  respond()
})

describe('Xiaohongshu media tasks', () => {
  it('视频笔记实际 reply pending 时只发送一次，结算前不释放作业槽或清理文件', async () => {
    const actual = await vi.importActual<typeof import('../../src/module/utils/host/upload')>('../../src/module/utils/host/upload')
    const { ParseScheduler } = await import('../../src/module/utils/parse/ParseScheduler')
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100 })
    const pending = deferred<ReturnType<typeof sentOk>>()
    const entered = deferred()
    const event = noteEvent(forwardBot('Milky'))
    let videos = 0
    event.reply.mockImplementation((message: unknown) => {
      if ((message as { type?: string }).type !== 'video') return Promise.resolve(sentOk())
      videos++
      entered.resolve()
      return pending.promise
    })
    vi.stubGlobal('segment', { video: (file: string) => ({ type: 'video', file }) })
    configMock.xiaohongshu.sendContent = ['video']
    downloadVideoMock.mockImplementation(actual.downloadVideo)
    const tempDir = mkdtempSync(join(tmpdir(), 'kkk-xhs-media-'))
    const tempFile = join(tempDir, 'q8-v-xiaohongshu.mp4')
    writeFileSync(tempFile, 'mp4')
    streamTarget.filepath = tempFile
    respond({ video: true })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const execution = scheduler.submit('q8-v-xiaohongshu-note-1', () => new Xiaohongshu(event as never, NOTE_ID).parse(NOTE_ID), 'owner-1')
    let settled = false
    const observed = execution.finally(() => { settled = true }).catch(() => undefined)
    const next = vi.fn()
    let queued: Promise<unknown> | undefined
    try {
      await entered.promise
      queued = scheduler.submit('q8-v-xiaohongshu-next', next, 'owner-2')
      await vi.advanceTimersByTimeAsync(1000)
      expect(videos).toBe(1)
      expect(settled).toBe(false)
      expect(next).not.toHaveBeenCalled()
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      expect(removeFileMock).not.toHaveBeenCalled()
      pending.resolve(sentOk())
      await expect(execution).resolves.toMatchObject({ outcome: 'succeeded' })
      await queued
      expect(videos).toBe(1)
      expect(next).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(600000)
      expect(removeFileMock).toHaveBeenCalledExactlyOnceWith(tempFile, false, expect.objectContaining({
        dev: expect.any(BigInt),
        ino: expect.any(BigInt),
        birthtimeNs: expect.any(BigInt),
        ctimeNs: expect.any(BigInt),
        mtimeNs: expect.any(BigInt),
        size: expect.any(BigInt)
      }))
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, queued: 0 })
    } finally {
      pending.resolve(sentOk())
      await observed
      await queued
      vi.useRealTimers()
      streamTarget.filepath = 'q8-v-xiaohongshu.mp4'
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  const files = ['https://example.com/1.jpg', 'https://example.com/2.jpg']
  const enableGallery = () => {
    configMock.xiaohongshu.sendContent = ['image']
    processImageUrlMock.mockImplementation(async (url: string) => url)
    vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file }) })
  }

  for (const [protocol, brand] of [['Milky', 'acidify'], ['OneBotv11', 'NapCat'], ['OneBotv11', 'SnowLuma']] as const) {
    it.each([[true, true], [true, false], [false, true], [false, false]])(
      `S03-T2 ${protocol}/${brand} 群=%s，使用触发者署名=%s`, async (group, fakeForward) => {
        enableGallery()
        configMock.app.fakeForward = fakeForward
        const globalBot = forwardBot(protocol, 101, brand)
        vi.stubGlobal('Bot', globalBot)
        try {
          for (const bot of [forwardBot(protocol, 202, brand), forwardBot(protocol, 505, brand)]) {
            const event = noteEvent(bot, group)
            await expect(new Xiaohongshu(event as never, NOTE_ID).parse(NOTE_ID)).resolves.toMatchObject({ outcome: 'succeeded' })
            const account = fakeForward ? 303 : 2854196310
            const name = fakeForward ? '读者303' : 'Q群管家'
            const target = group ? { group_id: 404 } : { user_id: 303 }
            const scope = group ? 'group' : 'private'
            const commonFields = { summary: '查看2张图片/视频消息', prompt: '小红书图集解析结果' }
            expect(bot.adapter.makeForwardMsg).toHaveBeenCalledOnce()
            if (protocol === 'Milky') {
              expect(bot.sendApi.mock.calls).toEqual([
                ['get_impl_info', {}],
                [`send_${scope}_message`, {
                  ...target,
                  message: [{
                    type: 'forward',
                    data: {
                      ...commonFields,
                      title: '图片合集',
                      preview: ['点击查看解析结果'],
                      messages: files.map(uri => ({ user_id: account, sender_name: name, segments: [{ type: 'image', data: { uri } }] }))
                    }
                  }]
                }]
              ])
            } else {
              const fields = { ...commonFields, source: '图片合集', news: [{ text: '点击查看解析结果' }] }
              expect(bot.sendApi.mock.calls).toEqual([[`send_${scope}_forward_msg`, {
                ...target,
                ...fields,
                messages: files.map((file, index) => ({
                  type: 'node',
                  data: {
                    uin: String(account),
                    name,
                    content: [{ type: 'image', data: { file } }],
                    ...(index === 0 && brand !== 'SnowLuma' ? fields : {})
                  }
                }))
              }]])
            }
            expect(event.reply).not.toHaveBeenCalled()
          }
          expect(globalBot.sendApi).not.toHaveBeenCalled()
          expect(makeForwardMsgMock).not.toHaveBeenCalled()
        } finally {
          vi.unstubAllGlobals()
        }
      }
    )
  }

  it.each([
    { tip: false, count: 2, tipNodes: [] },
    {
      tip: [{ type: 'image', file: 'https://example.com/tip.jpg' }, { type: 'text', text: '保存原图' }],
      count: 3,
      tipNodes: [{ segments: [{ type: 'image', data: { uri: 'https://example.com/tip.jpg' } }, { type: 'text', data: { text: '保存原图' } }] }]
    },
    { tip: '保存原图', count: 3, tipNodes: [{ segments: [{ type: 'text', data: { text: '保存原图' } }] }] }
  ])('S03-T1 实况提示 $tip 对应 $count 个节点', async ({ tip, count, tipNodes }) => {
    enableGallery()
    const media = files.map(file => ({ type: 'image', file }))
    buildLivePhotoMessagesBatchMock.mockResolvedValueOnce({
      results: media.map(message => ({ messages: [message] })), generatedLivePhoto: true, tempFiles: []
    })
    buildLivePhotoTipMessageMock.mockResolvedValueOnce(tip)
    const bot = forwardBot('Milky')
    const event = noteEvent(bot)
    await expect(new Xiaohongshu(event as never, NOTE_ID).parse(NOTE_ID)).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(bot.adapter.makeForwardMsg.mock.calls[0]?.[0].map(node => node.message)).toEqual(tip === false ? media : [...media, tip])
    expect(bot.sendApi.mock.calls.map(([action]) => action)).toEqual(['get_impl_info', 'send_group_message'])
    expect(bot.sendApi.mock.calls[1]?.[1]).toMatchObject({
      message: [{
        type: 'forward',
        data: {
          summary: `查看${count}张图片/视频消息`,
          messages: [...files.map(uri => ({ segments: [{ type: 'image', data: { uri } }] })), ...tipNodes]
        }
      }]
    })
    expect(event.reply).not.toHaveBeenCalled()
    expect(makeForwardMsgMock).not.toHaveBeenCalled()
  })

  it('S03-T1 一张实况图片和 false 只直发图片', async () => {
    enableGallery()
    respond({ imageCount: 1 })
    const image = { type: 'image', file: files[0] }
    buildLivePhotoMessagesBatchMock.mockResolvedValueOnce({ results: [{ messages: [image] }], generatedLivePhoto: true, tempFiles: [] })
    buildLivePhotoTipMessageMock.mockResolvedValueOnce(false)
    const bot = forwardBot('Milky')
    const event = noteEvent(bot)
    await expect(new Xiaohongshu(event as never, NOTE_ID).parse(NOTE_ID)).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(event.reply).toHaveBeenCalledExactlyOnceWith(image)
    expect(bot.sendApi).not.toHaveBeenCalled()
    expect(makeForwardMsgMock).not.toHaveBeenCalled()
  })

  it.each(['协议不明', '协议冲突', 'SDK', '字符串适配器', '缺转换方法', '不能完整转换'])('S03-T3 %s 在投递前选旧路且只回复一次', async mode => {
    enableGallery()
    const bot = forwardBot('OneBotv11')
    const event = noteEvent(bot)
    if (mode === '协议不明') Object.assign(bot, { adapter: { ...bot.adapter, name: 'QQ', platform: 'WS' } })
    if (mode === '协议冲突') Object.assign(event, { adapter_name: 'Milky' })
    if (mode === 'SDK') Object.assign(bot.adapter, { name: 'ICQQ' })
    if (mode === '字符串适配器') Object.assign(bot, { adapter: 'OneBotv11' })
    if (mode === '缺转换方法') Object.assign(bot, { adapter: { id: 'QQ', name: 'OneBotv11' } })
    const messages: unknown[] = files.map(file => ({ type: 'image', file }))
    if (mode === '不能完整转换') messages[1] = { type: 'unknown', extra: '不可丢' }
    buildLivePhotoMessagesBatchMock.mockResolvedValueOnce({ results: messages.map(message => ({ messages: [message] })), tempFiles: [], generatedLivePhoto: false })
    await expect(new Xiaohongshu(event as never, NOTE_ID).parse(NOTE_ID)).resolves.toMatchObject({ outcome: 'succeeded' })
    expect(makeForwardMsgMock).toHaveBeenCalledExactlyOnceWith(event, messages, '小红书图集解析结果')
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('forwarded-images')
    expect(bot.sendApi).not.toHaveBeenCalled()
  })

  it.each(['构造抛错', 'OneBot空数组', 'Milky空消息'])('S03-T3 %s 时零业务投递，不走旧回复', async mode => {
    enableGallery()
    const bot = forwardBot(mode === 'Milky空消息' ? 'Milky' : 'OneBotv11')
    const event = noteEvent(bot)
    const failure = new Error('节点转换失败')
    if (mode === '构造抛错') bot.adapter.makeForwardMsg.mockRejectedValueOnce(failure)
    else if (mode === 'Milky空消息') bot.adapter.makeForwardMsg.mockResolvedValueOnce([{ type: 'forward', data: { messages: [] } }])
    else bot.adapter.makeForwardMsg.mockResolvedValueOnce([])
    const result = new Xiaohongshu(event as never, NOTE_ID).parse(NOTE_ID)
    if (mode === '构造抛错') await expect(result).rejects.toMatchObject({ errors: [failure] })
    else await expect(result).resolves.toMatchObject({ outcome: 'unresolved' })
    expect(bot.sendApi.mock.calls.map(([action]) => action)).toEqual(mode === 'Milky空消息' ? ['get_impl_info'] : [])
    expect(makeForwardMsgMock).not.toHaveBeenCalled()
    expect(event.reply).not.toHaveBeenCalled()
  })

  it.each(['查询时取消', '转换时取消', '转换恰好截止', '回执恰好截止', '迟到但海报已确认'])('S03-T5 %s，按本条截止判定产出', async stage => {
    vi.useFakeTimers({ toFake: ['Date'] })
    enableGallery()
    configMock.xiaohongshu.sendContent.push('info')
    const controller = new AbortController()
    const bot = forwardBot('Milky')
    const event = noteEvent(bot)
    event.reply.mockResolvedValue(stage === '迟到但海报已确认' ? sentOk() : false)
    const original = bot.adapter.makeForwardMsg.getMockImplementation()!
    const entered = deferred()
    const release = deferred()
    const wait = async () => {
      entered.resolve()
      await release.promise
    }
    bot.sendApi.mockImplementation(async action => {
      if (action === 'get_impl_info') {
        if (stage === '查询时取消') await wait()
        return { status: 'ok', retcode: 0, data: { milky_version: '1.2' } }
      }
      if (stage === '回执恰好截止' || stage === '迟到但海报已确认') await wait()
      return { status: 'ok', retcode: 0, data: { message_seq: 17, time: 1 } }
    })
    bot.adapter.makeForwardMsg.mockImplementation(async function (nodes) {
      if (stage.startsWith('转换')) await wait()
      return original.call(bot.adapter, nodes)
    })
    const execution = new Xiaohongshu(event as never, NOTE_ID).parse(NOTE_ID, { signal: controller.signal })
    const settled = observe(execution)
    try {
      await entered.promise
      await nextTurn()
      expect(event.reply).toHaveBeenCalledExactlyOnceWith('rendered:xiaohongshu/noteInfo')
      if (stage.endsWith('取消')) controller.abort()
      else vi.setSystemTime(Date.now() + 60_000)
      if (!stage.endsWith('取消')) expect(mediaTaskRuns.signals.image?.aborted).toBe(false)
      release.resolve()
      if (stage === '迟到但海报已确认') expect(await settled).toMatchObject({ value: { outcome: 'succeeded' } })
      else expect(await settled).toMatchObject({ value: { outcome: 'unresolved' } })
      const actions = stage.startsWith('回执') || stage.startsWith('迟到') ? ['get_impl_info', 'send_group_message'] : ['get_impl_info']
      expect(bot.sendApi.mock.calls.map(([action]) => action)).toEqual(actions)
      expect(bot.adapter.makeForwardMsg).toHaveBeenCalledTimes(stage === '查询时取消' ? 0 : 1)
      expect(makeForwardMsgMock).not.toHaveBeenCalled()
      expect(event.reply).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await Promise.allSettled([execution, ...Object.values(mediaTaskRuns.settled)])
      vi.useRealTimers()
    }
  })

  it('S4-T02 实况单项超时只发原URL，后图继续', async () => {
    configMock.xiaohongshu.sendContent = ['image']
    buildLivePhotoMessagesBatchMock.mockResolvedValue({
      results: [{ messages: [], timedOut: true }, { messages: [] }],
      tempFiles: [],
      generatedLivePhoto: false
    })
    const reply = vi.fn().mockResolvedValue(sentOk())
    await new Xiaohongshu({ reply }, NOTE_ID).parse(NOTE_ID)
    expect(processImageUrlMock.mock.calls.map(call => call[0])).toEqual(['https://example.com/2.jpg'])
    expect(makeForwardMsgMock.mock.calls[0]?.[1]).toEqual([
      { type: 'image', url: 'https://example.com/1.jpg' },
      { type: 'image', url: 'processed:https://example.com/2.jpg' }
    ])
  })

  it.each(['image', 'info'])('S4-T05 %s迟到成功且timer未派发不能记成功', async content => {
    vi.useFakeTimers()
    configMock.xiaohongshu.sendContent = [content, 'comment']
    api.fetcher.fetchNoteComments.mockResolvedValue({ data: { data: { comments: [] } } })
    const entered = deferred()
    const gate = deferred()
    const reply = vi.fn().mockImplementation(async (message: unknown) => {
      if (message === '这个笔记没有评论 ~') return false
      entered.resolve()
      await gate.promise
      return sentOk()
    })
    const execution = new Xiaohongshu({ reply }, NOTE_ID).parse(NOTE_ID)
    const settled = observe(execution)
    try {
      await entered.promise
      vi.setSystemTime(Date.now() + 60000)
      expect(mediaTaskRuns.signals[content === 'image' ? 'image' : 'poster']?.aborted).toBe(false)
      gate.resolve()
      const result = await settled
      expect(result).not.toMatchObject({ status: 'fulfilled', value: { outcome: 'succeeded' } })
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, gate.promise, ...Object.values(mediaTaskRuns.settled)])
      vi.useRealTimers()
    }
  })

  it.each([
    { mode: '旧回复', removeCache: true }, { mode: '旧回复', removeCache: false },
    { mode: '原生失败', removeCache: true }, { mode: '原生取消', removeCache: true }, { mode: '原生取消', removeCache: false }
  ])('S4-T07/S03-T5 $mode 完成前保留文件，removeCache=$removeCache', async ({ mode, removeCache }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    configMock.xiaohongshu.sendContent = ['image']
    configMock.app.removeCache = removeCache
    configMock.upload.imageSendMode = 'file'
    const root = await fs.mkdtemp(join(tmpdir(), 'kkk-s4-xhs-'))
    imageDirectories.images = root
    const download = vi.spyOn(axios, 'get').mockResolvedValue({ data: Buffer.from('image fixture') })
    const actual = await vi.importActual<typeof import('../../src/module/utils/media/image-helper')>('../../src/module/utils/media/image-helper')
    processImageUrlMock.mockImplementation(actual.processImageUrl)
    removeFileMock.mockImplementation(async (file: string) => fs.rm(file, { force: true }))
    const entered = deferred()
    const gate = deferred()
    const reply = vi.fn().mockImplementation(async () => {
      entered.resolve()
      await gate.promise
      return sentOk()
    })
    const controller = new AbortController()
    const bot = forwardBot('Milky')
    const event = noteEvent(bot)
    if (mode !== '旧回复') {
      vi.stubGlobal('segment', { image: (file: string) => ({ type: 'image', file }) })
      bot.sendApi.mockImplementation(async action => {
        if (action === 'get_impl_info') return { status: 'ok', retcode: 0, data: { milky_version: '1.2' } }
        entered.resolve()
        await gate.promise
        return mode === '原生失败' ? { status: 'failed', retcode: 57 } : { status: 'ok', retcode: 0, data: { message_seq: 17 } }
      })
    }
    const execution = new Xiaohongshu(mode === '旧回复' ? { reply } : event as never, NOTE_ID).parse(NOTE_ID, { signal: controller.signal })
    const settled = observe(execution)
    let files: string[] = []
    try {
      await entered.promise
      files = await fs.readdir(root, { recursive: true })
      const stats = await Promise.all(files.map(file => fs.stat(join(root, file))))
      expect(stats.filter(stat => stat.isFile())).toHaveLength(2)
      expect(removeFileMock).not.toHaveBeenCalled()
      if (mode === '原生取消') controller.abort()
      if (mode === '旧回复') await vi.advanceTimersByTimeAsync(60000)
      await nextTurn()
      expect(removeFileMock).not.toHaveBeenCalled()
      expect(await fs.readdir(root, { recursive: true })).toEqual(files)
      if (mode !== '旧回复') {
        expect(bot.sendApi.mock.calls.map(([action]) => action)).toEqual(['get_impl_info', 'send_group_message'])
        expect(bot.sendApi.mock.calls[1]?.[1]).toMatchObject({
          message: [{
            data: {
              messages: [
                { segments: [{ type: 'image', data: { uri: expect.stringMatching(/^file:\/\//) } }] },
                { segments: [{ type: 'image', data: { uri: expect.stringMatching(/^file:\/\//) } }] }
              ]
            }
          }]
        })
        expect(event.reply).not.toHaveBeenCalled()
        expect(makeForwardMsgMock).not.toHaveBeenCalled()
      }
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, settled, gate.promise, ...Object.values(mediaTaskRuns.settled)])
      await Promise.allSettled(Object.values(mediaTaskRuns.disposed))
      vi.useRealTimers()
      await Promise.allSettled(removeFileMock.mock.results.map(result => result.value))
      download.mockRestore()
      await fs.rm(root, { recursive: true, force: true })
    }
    expect(removeFileMock).toHaveBeenCalledTimes(removeCache ? 2 : 0)
    if (removeCache) for (const file of files) expect(removeFileMock.mock.calls.filter(([path]) => path === join(root, file))).toHaveLength(1)
    if (mode !== '旧回复') expect(await settled).toMatchObject({ status: 'rejected', reason: expect.any(AggregateError) })
  })

  it('S4-T07：准备已写图片后取消，等原操作结束才清理且不处理后图', async () => {
    configMock.xiaohongshu.sendContent = ['image']
    configMock.upload.imageSendMode = 'file'
    const root = await fs.mkdtemp(join(tmpdir(), 'kkk-s4-xhs-prepare-'))
    imageDirectories.images = root
    const download = vi.spyOn(axios, 'get').mockResolvedValue({ data: Buffer.from('image fixture') })
    const actual = await vi.importActual<typeof import('../../src/module/utils/media/image-helper')>('../../src/module/utils/media/image-helper')
    const entered = deferred()
    const gate = deferred()
    const controller = new AbortController()
    const finished = vi.fn()
    let original: Promise<string> | undefined
    processImageUrlMock.mockImplementation((...args: Parameters<typeof actual.processImageUrl>) => {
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
    removeFileMock.mockImplementation(async (file: string) => fs.rm(file, { force: true }))
    const reply = vi.fn().mockResolvedValue(sentOk())
    const execution = new Xiaohongshu({ reply }, NOTE_ID).parse(NOTE_ID, { signal: controller.signal })
    const settled = observe(execution)
    try {
      await entered.promise
      const files = await fs.readdir(root)
      expect(files).toHaveLength(1)
      controller.abort(new Error('cancelled'))
      await nextTurn()
      expect(finished).not.toHaveBeenCalled()
      expect(removeFileMock).not.toHaveBeenCalled()
      expect(await fs.readdir(root)).toEqual(files)
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, settled, original, ...Object.values(mediaTaskRuns.settled)])
      await nextTurn()
      await Promise.allSettled(removeFileMock.mock.results.map(result => result.value))
      download.mockRestore()
      await fs.rm(root, { recursive: true, force: true })
    }
    expect(removeFileMock).toHaveBeenCalledOnce()
    expect(processImageUrlMock).toHaveBeenCalledOnce()
    expect(reply).not.toHaveBeenCalled()
  })

  it.each([600001, 2970000])('S4-T02：99图准备耗时%i后只允许期限内发送', async elapsed => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    configMock.xiaohongshu.sendContent = ['image']
    respond({ imageCount: 99 })
    const entered = deferred()
    const gate = deferred()
    buildLivePhotoMessagesBatchMock.mockImplementation(async () => {
      entered.resolve()
      await gate.promise
      return { results: [], tempFiles: [], generatedLivePhoto: false }
    })
    const reply = vi.fn().mockResolvedValue(sentOk())
    const execution = new Xiaohongshu({ reply }, NOTE_ID).parse(NOTE_ID)
    const settled = observe(execution)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(elapsed)
      gate.resolve()
      await settled
      expect(reply).toHaveBeenCalledTimes(elapsed < 2970000 ? 1 : 0)
    } finally {
      gate.resolve()
      await Promise.allSettled([execution, ...Object.values(mediaTaskRuns.settled)])
      vi.useRealTimers()
    }
  })

  it('S4-T05：转发构造占满60秒后不再reply', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    configMock.xiaohongshu.sendContent = ['image']
    makeForwardMsgMock.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 60_000)
      return 'late-forward'
    })
    const reply = vi.fn().mockResolvedValue(sentOk())
    try {
      await new Xiaohongshu({ reply }, NOTE_ID).parse(NOTE_ID).catch(() => undefined)
      expect(reply).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * 三条支线之间没有数据依赖：笔记卡和评论卡都只要上面取好的 `card` / `emojiData`，
   * 图集支线只要 `card.image_list`。这个闸门只在**三条都已启动**之后才放行，
   * 所以串行实现会永久卡在第一条上，由 1s 竞速兜底报出具名错误。
   */
  it('runs the note info, comment and image branches concurrently rather than serially', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const started: string[] = []
    const enter = (branch: string): void => {
      started.push(branch)
      if (started.length === 3) release()
    }

    respond({
      onComments: async () => {
        enter('comment')
        await gate
      }
    })
    renderMock.mockImplementation(async (route: string) => {
      if (route === 'xiaohongshu/noteInfo') {
        enter('poster')
        await gate
      }
      return `rendered:${route}`
    })
    buildLivePhotoMessagesBatchMock.mockImplementation(async () => {
      enter('image')
      await gate
      return { results: [], tempFiles: [], generatedLivePhoto: false }
    })

    const reply = vi.fn(async () => sentOk())
    try {
      await expect(Promise.race([
        new Xiaohongshu({ reply } as never).parse(NOTE_ID),
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('parse 仍在串行：三条支线没有同时在跑')), 1000)
        })
      ])).resolves.toEqual({ outcome: 'succeeded', value: undefined })
    } finally {
      release()
    }

    expect(started.sort()).toEqual(['comment', 'image', 'poster'])
  })

  /**
   * 两张卡片共享本次解析的表情 Promise，等待发生在各自任务内。
   * 共享的是正在执行的请求，避免两条支线并发打两次表情列表接口。
   */
  it('fetches the emoji list exactly once for both card branches', async () => {
    const reply = vi.fn(async () => sentOk())

    await new Xiaohongshu({ reply } as never).parse(NOTE_ID)

    expect(api.fetcher.fetchEmojiList).toHaveBeenCalledTimes(1)
    expect(touchedApiMethods()).toEqual([
      'fetchEmojiList',
      'fetchNoteComments',
      'fetchNoteDetail'
    ] satisfies XiaohongshuApiMethod[])
    expect(renderMock.mock.calls.map(([route]) => route).sort()).toEqual([
      'xiaohongshu/comment',
      'xiaohongshu/noteInfo'
    ])
  })

  it('表情列表不走风控验证：外层装了处理器，取表情时读到的是 undefined', async () => {
    let seen: unknown = 'not-run'
    respond({ onEmoji: () => { seen = currentRiskChallengeHandler() } })
    const reply = vi.fn(async () => sentOk())

    await runWithRiskChallengeHandler(async () => true, () => new Xiaohongshu({ reply } as never).parse(NOTE_ID))

    expect(seen).toBeUndefined()
  })

  // 视频笔记不该跑图片循环：`!card.video` 这个前置条件决定 image 支线压根不进 fan-out。
  it('never starts the image branch for a video note', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', 'image', 'video']
    respond({ video: true })
    const reply = vi.fn(async () => sentOk())

    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(buildLivePhotoMessagesBatchMock).not.toHaveBeenCalled()
    expect(makeForwardMsgMock).not.toHaveBeenCalled()
    // 视频笔记走的是视频分支
    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
  })

  // 两条地址都要交到下载层，而不是只用第一条。
  //
  // `master_url` 与 `url_default` 是同一个作品的两条**不同**地址，原来的写法是
  // `stream?.master_url || noteVideo.url_default` —— 那个 `||` 只在前者字段缺失时
  // 才会用到后者，而真实故障是字段拿得到、地址回 403 / 404。少了 candidates，
  // 坏地址走不到下载层的「换一条重试」，整次解析跟着一条地址一起失败。
  it('hands both note addresses to the download layer as candidates', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', 'video']
    respond({ video: true })
    const reply = vi.fn(async () => sentOk())

    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    expect(downloadVideoMock.mock.calls[0][1]).toMatchObject({
      // 选中那一路码流的地址排第一，笔记自带的默认地址垫后
      video_url: 'https://example.com/h264.mp4',
      candidates: ['https://example.com/h264.mp4', 'https://example.com/note.mp4'],
      // 地址簿的键，带上它这批地址才能在同一作品的重试里被复用
      resource: 'xhs:note-1:video'
    })
  })

  it('keeps the other branches running when the note info branch fails', async () => {
    const posterError = new Error('noteInfo render failed')
    renderMock.mockImplementation(async (route: string) => {
      if (route === 'xiaohongshu/noteInfo') throw posterError
      return `rendered:${route}`
    })
    const reply = vi.fn(async () => sentOk())

    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(reply).toHaveBeenCalledWith('rendered:xiaohongshu/comment')
    expect(buildLivePhotoMessagesBatchMock).toHaveBeenCalledTimes(1)
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.stringContaining('[小红书] 笔记信息卡渲染与发送任务失败'),
      posterError
    )
  })

  it('keeps the other branches running when the comment branch fails', async () => {
    const commentError = new Error('comment fetch failed')
    respond({ onComments: () => { throw commentError } })
    const reply = vi.fn(async () => sentOk())

    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(reply).toHaveBeenCalledWith('rendered:xiaohongshu/noteInfo')
    expect(makeForwardMsgMock).toHaveBeenCalledTimes(1)
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.stringContaining('[小红书] 评论图渲染与发送任务失败'),
      commentError
    )
  })

  it('keeps the card branches running when the image branch fails', async () => {
    const imageError = new Error('live photo batch failed')
    buildLivePhotoMessagesBatchMock.mockRejectedValueOnce(imageError)
    const reply = vi.fn(async () => sentOk())

    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(reply).toHaveBeenCalledWith('rendered:xiaohongshu/noteInfo')
    expect(reply).toHaveBeenCalledWith('rendered:xiaohongshu/comment')
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.stringContaining('[小红书] 图集/实况图发送任务失败'),
      imageError
    )
  })

  /**
   * 临时文件清理留在图集支线内部：它只清这条支线自己那批。
   * 提到 fan-out 外面就会在别的支线还在用文件时先删掉。
   */
  it('cleans up only its own temporary files inside the image branch', async () => {
    buildLivePhotoMessagesBatchMock.mockResolvedValueOnce({
      results: [{ messages: ['live-photo-1'] }],
      tempFiles: [{ filepath: 'tmp/live-1.mp4' }],
      generatedLivePhoto: true
    })
    const reply = vi.fn(async () => sentOk())

    await new Xiaohongshu({ reply } as never).parse(NOTE_ID)

    expect(removeFileMock).toHaveBeenCalledWith('tmp/live-1.mp4', true)
    // 生成过实况图就追加那张提示图，而且它排在图片队尾
    expect(buildLivePhotoTipMessageMock).toHaveBeenCalledTimes(1)
    expect(makeForwardMsgMock.mock.calls[0]?.[1]).toEqual([
      'live-photo-1',
      { type: 'image', url: 'processed:https://example.com/2.jpg' },
      'live-photo-tip'
    ])
  })

  // 「这个笔记没有评论 ~」是用户可见的反馈，挪进支线后不能丢。
  it('still tells the user when the note has no comments', async () => {
    api.fetcher.fetchNoteComments.mockResolvedValue({
      success: true,
      data: { data: { comments: [], has_more: false } }
    })
    const reply = vi.fn(async () => sentOk())

    await new Xiaohongshu({ reply } as never).parse(NOTE_ID)

    expect(reply).toHaveBeenCalledWith('这个笔记没有评论 ~')
    expect(renderMock).not.toHaveBeenCalledWith('xiaohongshu/comment', expect.anything())
  })

  it('rethrows when every enabled branch fails so the unified error handler sees it', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment']
    respond({ onComments: () => { throw new Error('comment fetch failed') } })
    renderMock.mockImplementation(async () => { throw new Error('render failed') })

    await expect(new Xiaohongshu({ reply: vi.fn() } as never).parse(NOTE_ID))
      .rejects.toThrow('All enabled media tasks failed')
  })

  // 图文笔记走 image、不走 video —— 上面那条视频笔记用例的另一半。
  it('runs the image branch and never the video branch for an image note', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', 'image', 'video']
    respond()
    const reply = vi.fn(async () => sentOk())

    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(buildLivePhotoMessagesBatchMock).toHaveBeenCalledTimes(1)
    expect(downloadVideoMock).not.toHaveBeenCalled()
    // 挂上去的四条里 image 有、video 没有
    const [tasks] = runMediaTasksSpy.mock.calls[0] as [Record<string, unknown>]
    expect(tasks.image).toEqual({ prepareTimeoutMs: 60000, prepare: expect.any(Function) })
    expect(tasks.video).toBeUndefined()
  })

  // 视频笔记那半边同理：video 挂上去、image 压根不进 fan-out。
  it('hands only the video branch to the fan-out for a video note', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', 'image', 'video']
    respond({ video: true })
    const reply = vi.fn(async () => sentOk())

    await new Xiaohongshu({ reply } as never).parse(NOTE_ID)

    const [tasks] = runMediaTasksSpy.mock.calls[0] as [Record<string, unknown>]
    expect(tasks.video).toBeTypeOf('function')
    expect(tasks.image).toBeUndefined()
  })

  // 条数 0 是面板选得出来的「不发评论图」：支线整条不进 fan-out，而不是挂上去再在里面空转。
  it('never builds the comment branch when the comment count is zero', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment']
    configMock.xiaohongshu.numcomment = 0
    respond()
    const reply = vi.fn(async () => sentOk())

    await new Xiaohongshu({ reply } as never).parse(NOTE_ID)

    const [tasks] = runMediaTasksSpy.mock.calls[0] as [Record<string, unknown>]
    expect(tasks.comment).toBeUndefined()
    expect(tasks.poster).toEqual({ prepareTimeoutMs: 60000, prepare: expect.any(Function) })
    expect(api.fetcher.fetchNoteComments).not.toHaveBeenCalled()
  })

  /**
   * 视频笔记的三条支线（笔记卡 / 评论卡 / 视频下载）同样并发。
   * 闸门只在三条都已启动后放行，串行实现会卡在第一条上并由 1s 竞速报出具名错误。
   */
  it('runs the note info, comment and video branches concurrently for a video note', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', 'video']
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const started: string[] = []
    const enter = (branch: string): void => {
      started.push(branch)
      if (started.length === 3) release()
    }

    respond({
      video: true,
      onComments: async () => {
        enter('comment')
        await gate
      }
    })
    renderMock.mockImplementation(async (route: string) => {
      if (route === 'xiaohongshu/noteInfo') {
        enter('poster')
        await gate
      }
      return `rendered:${route}`
    })
    downloadVideoMock.mockImplementation(async () => {
      enter('video')
      await gate
    })

    const reply = vi.fn(async () => sentOk())
    try {
      await expect(Promise.race([
        new Xiaohongshu({ reply } as never).parse(NOTE_ID),
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('视频笔记仍在串行：三条支线没有同时在跑')), 1000)
        })
      ])).resolves.toEqual({ outcome: 'succeeded', value: undefined })
    } finally {
      release()
    }

    expect(started.sort()).toEqual(['comment', 'poster', 'video'])
  })

  it('keeps the card branches running when the video branch fails', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', 'video']
    const videoError = new Error('download failed')
    respond({ video: true })
    downloadVideoMock.mockRejectedValueOnce(videoError)
    const reply = vi.fn(async () => sentOk())

    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(reply).toHaveBeenCalledWith('rendered:xiaohongshu/noteInfo')
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.stringContaining('[小红书] 视频下载与发送任务失败'),
      videoError
    )
  })

  /**
   * 「未找到可用的视频地址」原来是提前 `return true` 结束整个 handler，挪进支线后
   * 变成这条支线自己 return。那句用户可见的反馈不能丢，另外两条也不该被它掐断。
   */
  it('still reports a missing video url from inside the video branch', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', 'video']
    api.fetcher.fetchNoteDetail.mockResolvedValue(noteDetailResponse({
      ...buildNoteCard({ video: true }),
      video: { media: { stream: {} } }
    }))
    const reply = vi.fn(async () => sentOk())

    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID)).resolves.toEqual({ outcome: 'succeeded', value: undefined })

    expect(reply).toHaveBeenCalledWith('未找到可用的视频地址')
    expect(downloadVideoMock).not.toHaveBeenCalled()
    // 两张卡片照发
    expect(reply).toHaveBeenCalledWith('rendered:xiaohongshu/noteInfo')
    expect(reply).toHaveBeenCalledWith('rendered:xiaohongshu/comment')
  })

  /**
   * 两条重支线各自放宽，两张卡片留在 60s 的默认兜底上。
   *
   * image 的预算按图数算：整批实况图的工作量线性于图数，固定魔数对一张图的笔记
   * 是形同虚设的守卫、对三十张的又可能不够。
   */
  it('widens the image and video budgets by workload and leaves the cards on the guard default', async () => {
    respond({ imageCount: 12 })
    const reply = vi.fn(async () => sentOk())

    await new Xiaohongshu({ reply } as never).parse(NOTE_ID)

    const [, options] = runMediaTasksSpy.mock.calls[0] as [unknown, { timeoutMs?: number, taskTimeoutMs?: Record<string, number> }]
    expect(options.taskTimeoutMs).toEqual({
      image: livePhotoBatchTimeoutMs(12),
      video: VIDEO_DOWNLOAD_TIMEOUT_MS
    })
    // 12 张的准备预算为 12 × 30s。
    expect(options.taskTimeoutMs?.image).toBe(360_000)
    // 没有全局 timeoutMs：poster / comment 靠「不传」落到默认 60s
    expect(options.timeoutMs).toBeUndefined()
  })

  it('falls back to the floor budget for a note with a single image', async () => {
    respond({ imageCount: 1 })
    const reply = vi.fn(async () => sentOk())

    await new Xiaohongshu({ reply } as never).parse(NOTE_ID)

    const [, options] = runMediaTasksSpy.mock.calls[0] as [unknown, { taskTimeoutMs?: Record<string, number> }]
    expect(options.taskTimeoutMs?.image).toBe(MIN_MEDIA_TASK_TIMEOUT_MS)
  })

  it('40 张图片保留 1,200,000 ms 准备预算，不受旧封顶限制', async () => {
    respond({ imageCount: 40 })
    const reply = vi.fn(async () => sentOk())

    await new Xiaohongshu({ reply } as never).parse(NOTE_ID)

    const [tasks, options] = runMediaTasksSpy.mock.calls[0] as [import('../../src/module/utils/parse/media-tasks').MediaTasks, { taskTimeoutMs?: Record<string, number> }]
    expect(tasks.image).toMatchObject({ prepareTimeoutMs: 1_200_000 })
    expect(options.taskTimeoutMs?.image).toBe(1_200_000)
    expect(options.taskTimeoutMs?.video).toBe(VIDEO_DOWNLOAD_TIMEOUT_MS)
  })

  // 小红书经 downloadVideo 上传，「已 abort 就不上传」由 download-cancel 用例钉住；这里钉的是守卫的 signal 原样交到了它手上
  it('视频支线超时：downloadVideo 收到守卫已 abort 的 signal，失败只记一条', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', 'video']
    respond({ video: true })
    let downloadSignal: unknown
    downloadVideoMock.mockImplementation(async (_event: unknown, options: { signal?: AbortSignal }) => {
      downloadSignal = options.signal
      if (!options.signal) return false
      await new Promise(resolve => options.signal!.addEventListener('abort', resolve, { once: true }))
      return false
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const execution = new Xiaohongshu({ reply: vi.fn(async () => sentOk()) } as never).parse(NOTE_ID)
      await vi.waitFor(() => expect(downloadVideoMock).toHaveBeenCalledTimes(1))
      await vi.advanceTimersByTimeAsync(VIDEO_DOWNLOAD_TIMEOUT_MS)
      await execution
    } finally {
      vi.useRealTimers()
    }

    expect(downloadSignal).toBeInstanceOf(AbortSignal)
    expect((downloadSignal as AbortSignal).aborted).toBe(true)
    expect(loggerMock.error.mock.calls.filter(([message]) => String(message).includes('视频下载与发送任务失败'))).toHaveLength(1)
  })

  it.each(['video', 'image'] as const)('T1a/T1b：表情未返回时，%s 已独立交付', async media => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', media]
    respond({ video: media === 'video' })
    const emoji = deferred<{ success: boolean }>()
    api.fetcher.fetchEmojiList.mockImplementation(() => emoji.promise)
    downloadVideoMock.mockResolvedValue(true)
    const reply = vi.fn(async (_message: unknown) => sentOk())
    const execution = new Xiaohongshu({ reply } as never).parse(NOTE_ID)
    const outcome = observe(execution)
    try {
      await expect.poll(() => api.fetcher.fetchEmojiList.mock.calls.length, {
        timeout: 1_000, interval: 0, message: 'T1a/T1b：表情请求未进入'
      }).toBe(1)
      if (media === 'video') {
        await expect.poll(() => downloadVideoMock.mock.calls.length).toBe(1)
        await expect(mediaTaskRuns.settled.video).resolves.toMatchObject({ status: 'fulfilled' })
        await expect(downloadVideoMock.mock.results[0]?.value).resolves.toBe(true)
      } else {
        await expect.poll(() => reply.mock.calls.filter(([message]) => message === 'forwarded-images').length).toBe(1)
        expect(buildLivePhotoMessagesBatchMock).toHaveBeenCalledTimes(1)
        expect(makeForwardMsgMock).toHaveBeenCalledTimes(1)
        expect(makeForwardMsgMock.mock.calls[0]?.[1]).toEqual([
          { type: 'image', url: 'processed:https://example.com/1.jpg' },
          { type: 'image', url: 'processed:https://example.com/2.jpg' }
        ])
      }
      expect(renderMock).not.toHaveBeenCalled()
      expect(api.fetcher.fetchNoteComments).not.toHaveBeenCalled()
      emoji.resolve({ success: true })
      await expect(execution).resolves.toEqual({ outcome: 'succeeded', value: undefined })
      expect(api.fetcher.fetchNoteDetail).toHaveBeenCalledTimes(1)
      expect(api.fetcher.fetchEmojiList).toHaveBeenCalledTimes(1)
      expect(reply.mock.calls.filter(([message]) => message === 'rendered:xiaohongshu/noteInfo')).toHaveLength(1)
      expect(reply.mock.calls.filter(([message]) => message === 'rendered:xiaohongshu/comment')).toHaveLength(1)
    } finally {
      emoji.resolve({ success: true })
      await outcome
      await Promise.all(Object.values(mediaTaskRuns.settled))
      await emoji.settled
    }
  })

  it.each(['video', 'image'] as const)('T1c：%s 回执未返回时，两张卡片均可提交', async media => {
    configMock.xiaohongshu.sendContent = ['info', 'comment', media]
    respond({ video: media === 'video' })
    const delivery = deferred()
    downloadVideoMock.mockImplementation(async () => {
      await delivery.promise
      return true
    })
    const reply = vi.fn(async (message: unknown) => {
      if (message === 'forwarded-images') {
        await delivery.promise
      }
      return sentOk()
    })
    const execution = new Xiaohongshu({ reply } as never).parse(NOTE_ID)
    const outcome = observe(execution)
    try {
      await expect.poll(() => media === 'video'
        ? downloadVideoMock.mock.calls.length
        : reply.mock.calls.filter(([message]) => message === 'forwarded-images').length, {
        timeout: 1_000, interval: 0, message: `T1c：${media} 交付未进入`
      }).toBe(1)
      await expect.poll(() => reply.mock.calls.filter(([message]) => message === 'rendered:xiaohongshu/noteInfo').length).toBe(1)
      await expect.poll(() => reply.mock.calls.filter(([message]) => message === 'rendered:xiaohongshu/comment').length).toBe(1)
      expect(api.fetcher.fetchEmojiList).toHaveBeenCalledTimes(1)
      delivery.resolve()
      await expect(execution).resolves.toEqual({ outcome: 'succeeded', value: undefined })
    } finally {
      delivery.resolve()
      await outcome
      await Promise.all(Object.values(mediaTaskRuns.settled))
      await delivery.settled
    }
  })

  it.each([
    { content: ['info'], limit: 5, requests: 1, cards: 1 },
    { content: ['comment'], limit: 5, requests: 1, cards: 1 },
    { content: ['info', 'comment'], limit: 5, requests: 1, cards: 2 },
    { content: ['video'], limit: 5, requests: 0, cards: 0 },
    { content: ['image'], limit: 5, requests: 0, cards: 0 },
    { content: [], limit: 5, requests: 0, cards: 0 },
    { content: ['comment'], limit: 0, requests: 0, cards: 0 }
  ])('T2a：$content、评论上限 $limit 只取 $requests 次表情', async ({ content, limit, requests, cards }) => {
    configMock.xiaohongshu.sendContent = content
    configMock.xiaohongshu.numcomment = limit
    respond({ video: content.includes('video') })
    downloadVideoMock.mockResolvedValue(true)
    await new Xiaohongshu({ reply: vi.fn(async () => sentOk()) } as never).parse(NOTE_ID)
    expect(api.fetcher.fetchEmojiList).toHaveBeenCalledTimes(requests)
    expect(renderMock).toHaveBeenCalledTimes(cards)
  })

  it.each(['请求拒绝', '转换抛错'])('T2b：表情%s只记录一次失败，两张卡片仍发送', async failure => {
    configMock.xiaohongshu.sendContent = ['info', 'comment']
    const emojiError = new Error('emoji unavailable')
    api.fetcher.fetchEmojiList.mockImplementation(async () => {
      if (failure === '请求拒绝') throw emojiError
      return { get data () { throw emojiError } }
    })
    const reply = vi.fn(async (_message: unknown) => sentOk())
    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID))
      .resolves.toEqual({ outcome: 'succeeded', value: undefined })
    expect(api.fetcher.fetchEmojiList).toHaveBeenCalledExactlyOnceWith({}, api.requestConfig)
    expect(loggerMock.debug).toHaveBeenCalledExactlyOnceWith(
      '[小红书] 获取表情列表失败，使用纯文本渲染；note_id=note-1: emoji unavailable'
    )
    expect(reply.mock.calls.map(([message]) => message).sort()).toEqual([
      'rendered:xiaohongshu/comment',
      'rendered:xiaohongshu/noteInfo'
    ])
  })

  it('T3a：59 秒取得表情，59,999ms 完成两张卡片仍计入产出', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment']
    const emoji = deferred<{ success: boolean }>()
    const rendered = deferred()
    api.fetcher.fetchEmojiList.mockImplementation(() => emoji.promise)
    renderMock.mockImplementation(async (route: string) => {
      await rendered.promise
      return `rendered:${route}`
    })
    const reply = vi.fn(async () => sentOk())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const execution = new Xiaohongshu({ reply } as never).parse(NOTE_ID)
    const outcome = observe(execution)
    try {
      await expect.poll(() => api.fetcher.fetchEmojiList.mock.calls.length, {
        timeout: 1_000, interval: 0, message: 'T3a：表情请求未进入'
      }).toBe(1)
      await vi.advanceTimersByTimeAsync(59_000)
      emoji.resolve({ success: true })
      await expect.poll(() => renderMock.mock.calls.length, {
        timeout: 1_000, interval: 0, message: 'T3a：两张卡片未全部进入渲染'
      }).toBe(2)
      await vi.advanceTimersByTimeAsync(999)
      rendered.resolve()
      await expect(execution).resolves.toEqual({ outcome: 'succeeded', value: undefined })
      expect(reply).toHaveBeenCalledTimes(2)
      expect(mediaTaskRuns.signals.poster?.aborted).toBe(false)
      expect(mediaTaskRuns.signals.comment?.aborted).toBe(false)
      expect(loggerMock.error).not.toHaveBeenCalled()
    } finally {
      emoji.resolve({ success: true })
      rendered.resolve()
      await outcome
      await Promise.all(Object.values(mediaTaskRuns.settled))
      await Promise.all([emoji.settled, rendered.settled])
      vi.useRealTimers()
    }
  })

  it.each([
    { media: true, lateReject: false },
    { media: true, lateReject: true },
    { media: false, lateReject: false },
    { media: false, lateReject: true }
  ])('T3b/T4a：两卡表情等待截止，媒体=$media，迟到拒绝=$lateReject', async ({ media, lateReject }) => {
    configMock.xiaohongshu.sendContent = media ? ['info', 'comment', 'video'] : ['info', 'comment']
    respond({ video: true })
    downloadVideoMock.mockResolvedValue(true)
    const emoji = deferred<{ success: boolean }>()
    api.fetcher.fetchEmojiList.mockImplementation(() => emoji.promise)
    const reply = vi.fn(async () => sentOk())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const execution = new Xiaohongshu({ reply } as never).parse(NOTE_ID)
    const outcome = observe(execution)
    try {
      await expect.poll(() => api.fetcher.fetchEmojiList.mock.calls.length, {
        timeout: 1_000, interval: 0, message: 'T3b/T4a：表情请求未进入'
      }).toBe(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mediaTaskRuns.signals.poster?.aborted).toBe(true)
      expect(mediaTaskRuns.signals.comment?.aborted).toBe(true)
      if (media) {
        await expect(execution).resolves.toEqual({ outcome: 'succeeded', value: undefined })
      } else {
        await expect(execution).rejects.toBeInstanceOf(AggregateError)
        await expect(execution).rejects.toThrow('All enabled media tasks failed')
      }
      expect(loggerMock.error).toHaveBeenCalledTimes(2)
      expect(renderMock).not.toHaveBeenCalled()
      expect(api.fetcher.fetchNoteComments).not.toHaveBeenCalled()
      expect(reply).not.toHaveBeenCalled()
      if (lateReject) emoji.reject(new Error('late emoji failure'))
      else emoji.resolve({ success: true })
      await Promise.all(Object.values(mediaTaskRuns.settled))
      expect(api.fetcher.fetchEmojiList).toHaveBeenCalledExactlyOnceWith({}, api.requestConfig)
      expect(api.fetcher.fetchNoteComments).not.toHaveBeenCalled()
      expect(renderMock).not.toHaveBeenCalled()
      expect(reply).not.toHaveBeenCalled()
      expect(loggerMock.debug).toHaveBeenCalledTimes(lateReject ? 1 : 0)
    } finally {
      emoji.resolve({ success: true })
      await outcome
      await Promise.all(Object.values(mediaTaskRuns.settled))
      await emoji.settled
      vi.useRealTimers()
    }
  })

  it.each(['info', 'comment'] as const)('T3c：%s 渲染越过截止，不提交迟到图片', async content => {
    configMock.xiaohongshu.sendContent = [content]
    const rendered = deferred()
    renderMock.mockImplementation(async (route: string) => {
      await rendered.promise
      return `rendered:${route}`
    })
    const reply = vi.fn(async () => sentOk())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const execution = new Xiaohongshu({ reply } as never).parse(NOTE_ID)
    const outcome = observe(execution)
    try {
      await expect.poll(() => renderMock.mock.calls.length, {
        timeout: 1_000, interval: 0, message: `T3c：${content} 未进入渲染`
      }).toBe(1)
      await vi.advanceTimersByTimeAsync(60_000)
      await expect(execution).rejects.toBeInstanceOf(AggregateError)
      rendered.resolve()
      await Promise.all(Object.values(mediaTaskRuns.settled))
      expect(renderMock).toHaveBeenCalledTimes(1)
      expect(reply).not.toHaveBeenCalled()
    } finally {
      rendered.resolve()
      await outcome
      await Promise.all(Object.values(mediaTaskRuns.settled))
      await rendered.settled
      vi.useRealTimers()
    }
  })

  it('T3d：表情等待计入评论预算，61 秒的空评论不提示', async () => {
    configMock.xiaohongshu.sendContent = ['comment', 'video']
    respond({ video: true })
    downloadVideoMock.mockResolvedValue(true)
    const emoji = deferred<{ success: boolean }>()
    const comments = deferred()
    api.fetcher.fetchEmojiList.mockImplementation(() => emoji.promise)
    api.fetcher.fetchNoteComments.mockImplementation(async () => {
      await comments.promise
      return { success: true, data: { data: { comments: [] } } }
    })
    const reply = vi.fn(async () => sentOk())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const execution = new Xiaohongshu({ reply } as never).parse(NOTE_ID)
    const outcome = observe(execution)
    try {
      await expect.poll(() => api.fetcher.fetchEmojiList.mock.calls.length, {
        timeout: 1_000, interval: 0, message: 'T3d：表情请求未进入'
      }).toBe(1)
      await vi.advanceTimersByTimeAsync(59_000)
      emoji.resolve({ success: true })
      await expect.poll(() => api.fetcher.fetchNoteComments.mock.calls.length, {
        timeout: 1_000, interval: 0, message: 'T3d：一级评论请求未进入'
      }).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(mediaTaskRuns.signals.comment?.aborted).toBe(true)
      await expect(execution).resolves.toEqual({ outcome: 'succeeded', value: undefined })
      await vi.advanceTimersByTimeAsync(1_000)
      comments.resolve()
      await Promise.all(Object.values(mediaTaskRuns.settled))
      expect(api.fetcher.fetchNoteComments).toHaveBeenCalledTimes(1)
      expect(api.fetcher.fetchSubComments).not.toHaveBeenCalled()
      expect(renderMock).not.toHaveBeenCalled()
      expect(reply).not.toHaveBeenCalled()
    } finally {
      emoji.resolve({ success: true })
      comments.resolve()
      await outcome
      await Promise.all(Object.values(mediaTaskRuns.settled))
      await Promise.all([emoji.settled, comments.settled])
      vi.useRealTimers()
    }
  })

  it('T3e：楼中楼第一批 5 条越过截止后不请求第 6 条', async () => {
    configMock.xiaohongshu.sendContent = ['comment', 'video']
    configMock.xiaohongshu.numcomment = 6
    configMock.xiaohongshu.subCommentLimit = 3
    respond({ video: true })
    downloadVideoMock.mockResolvedValue(true)
    api.fetcher.fetchNoteComments.mockResolvedValue({
      success: true,
      data: {
        data: {
          comments: Array.from({ length: 6 }, (_item, index) => ({
            id: `comment-${index + 1}`,
            like_count: String(6 - index),
            sub_comment_count: '3',
            user_info: { nickname: `user-${index + 1}` },
            show_tags: []
          }))
        }
      }
    })
    const subComments = deferred()
    api.fetcher.fetchSubComments.mockImplementation(async () => {
      await subComments.promise
      return { success: true, data: { data: { comments: [{ id: 'reply-1', content: '回复' }] } } }
    })
    const reply = vi.fn(async () => sentOk())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const execution = new Xiaohongshu({ reply } as never).parse(NOTE_ID)
    const outcome = observe(execution)
    try {
      await expect.poll(() => api.fetcher.fetchSubComments.mock.calls.length, {
        timeout: 1_000, interval: 0, message: 'T3e：首批五个楼中楼请求未全部进入'
      }).toBe(5)
      expect(api.fetcher.fetchSubComments.mock.calls.map(([options]) => options.root_comment_id)).toEqual([
        'comment-1', 'comment-2', 'comment-3', 'comment-4', 'comment-5'
      ])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mediaTaskRuns.signals.comment?.aborted).toBe(true)
      await expect(execution).resolves.toEqual({ outcome: 'succeeded', value: undefined })
      await vi.advanceTimersByTimeAsync(1_000)
      subComments.resolve()
      await Promise.all(Object.values(mediaTaskRuns.settled))
      expect(api.fetcher.fetchSubComments).toHaveBeenCalledTimes(5)
      expect(api.fetcher.fetchSubComments.mock.calls.map(([options]) => options.root_comment_id)).not.toContain('comment-6')
      expect(renderMock).not.toHaveBeenCalled()
      expect(reply).not.toHaveBeenCalled()
    } finally {
      subComments.resolve()
      await outcome
      await Promise.all(Object.values(mediaTaskRuns.settled))
      await subComments.settled
      vi.useRealTimers()
    }
  })

  it.each([
    { content: 'info', lateReject: false },
    { content: 'comment', lateReject: false },
    { content: 'info', lateReject: true },
    { content: 'comment', lateReject: true }
  ])('T4b：$content 迟到回执拒绝=$lateReject，不改变最终 unresolved', async ({ content, lateReject }) => {
    configMock.xiaohongshu.sendContent = [content, 'video']
    respond({ video: true })
    const video = deferred<boolean>()
    const receipt = deferred<Record<string, unknown>>()
    downloadVideoMock.mockImplementation(() => video.promise)
    const reply = vi.fn(() => receipt.promise)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const execution = new Xiaohongshu({ reply } as never).parse(NOTE_ID)
    const outcome = observe(execution)
    try {
      await expect.poll(() => reply.mock.calls.length, {
        timeout: 1_000, interval: 0, message: `T4b：${content} 卡片发送未进入`
      }).toBe(1)
      expect(downloadVideoMock).toHaveBeenCalledTimes(1)
      const cardTask = content === 'info' ? 'poster' : 'comment'
      expect(mediaTaskRuns.signals[cardTask]?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mediaTaskRuns.signals[cardTask]?.aborted).toBe(true)
      expect(mediaTaskRuns.signals.video?.aborted).toBe(false)
      const receiptError = new Error('late receipt failure')
      if (lateReject) receipt.reject(receiptError)
      else receipt.resolve(sentOk())
      const cardResult = await mediaTaskRuns.settled[cardTask]
      if (lateReject) expect(cardResult).toEqual({ status: 'rejected', reason: receiptError })
      else expect(cardResult).toMatchObject({ status: 'fulfilled' })
      video.resolve(false)
      await expect(execution).resolves.toMatchObject({ outcome: 'unresolved' })
      expect(reply).toHaveBeenCalledTimes(1)
      expect(loggerMock.error).toHaveBeenCalledTimes(1)
    } finally {
      receipt.resolve(sentOk())
      video.resolve(false)
      await outcome
      await Promise.all(Object.values(mediaTaskRuns.settled))
      await Promise.all([receipt.settled, video.settled])
      vi.useRealTimers()
    }
  })

  it.each(['xiaohongshu/noteInfo', 'xiaohongshu/comment'])('T4c：仅两张卡片，%s 失败仍保留另一张的成功', async failedRoute => {
    configMock.xiaohongshu.sendContent = ['info', 'comment']
    renderMock.mockImplementation(async (route: string) => {
      if (route === failedRoute) throw new Error('card render failed')
      return `rendered:${route}`
    })
    const reply = vi.fn(async () => sentOk())
    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID))
      .resolves.toEqual({ outcome: 'succeeded', value: undefined })
    expect(reply).toHaveBeenCalledTimes(1)
    expect(loggerMock.error).toHaveBeenCalledTimes(1)
  })

  it.each([false, { error: ['send failed'] }])('T4c：两张卡片回执为 %j 时没有业务产出', async receipt => {
    configMock.xiaohongshu.sendContent = ['info', 'comment']
    const reply = vi.fn(async () => receipt)
    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(renderMock).toHaveBeenCalledTimes(2)
    expect(reply).toHaveBeenCalledTimes(2)
    expect(loggerMock.error).not.toHaveBeenCalled()
  })

  it('T4c：及时的空评论提示发送一次，但不算业务产出', async () => {
    configMock.xiaohongshu.sendContent = ['comment']
    api.fetcher.fetchNoteComments.mockResolvedValue({ success: true, data: { data: { comments: [] } } })
    const reply = vi.fn(async () => sentOk())
    await expect(new Xiaohongshu({ reply } as never).parse(NOTE_ID))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(reply).toHaveBeenCalledExactlyOnceWith('这个笔记没有评论 ~')
    expect(renderMock).not.toHaveBeenCalled()
  })

  it('T5：两卡截止时不删除图集临时文件，图集发送结束才清理', async () => {
    respond({ imageCount: 3 })
    const emoji = deferred<{ success: boolean }>()
    const emojiEntered = Promise.withResolvers<void>()
    api.fetcher.fetchEmojiList.mockImplementation(() => {
      emojiEntered.resolve()
      return emoji.promise
    })
    const preparing = Promise.withResolvers<void>()
    const prepared = Promise.withResolvers<void>()
    buildLivePhotoMessagesBatchMock.mockImplementation(async () => {
      preparing.resolve()
      await prepared.promise
      return {
        results: [{ messages: ['live-photo-1'] }],
        tempFiles: [{ filepath: 'tmp/live-1.mp4' }],
        generatedLivePhoto: true
      }
    })
    const delivery = deferred()
    const sendEntered = Promise.withResolvers<void>()
    const reply = vi.fn(async (message: unknown) => {
      if (message === 'forwarded-images') {
        sendEntered.resolve()
        await delivery.promise
      }
      return sentOk()
    })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const execution = new Xiaohongshu({ reply } as never).parse(NOTE_ID)
    const outcome = observe(execution)
    try {
      await Promise.all([preparing.promise, emojiEntered.promise])
      const prepareSignal = mediaTaskRuns.signals.image
      expect(prepareSignal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(30_000)
      prepared.resolve()
      await sendEntered.promise
      const sendSignal = mediaTaskRuns.signals.image
      expect(sendSignal).not.toBe(prepareSignal)
      expect(sendSignal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(30_000)
      await nextTurn()
      expect(mediaTaskRuns.signals.poster?.aborted).toBe(true)
      expect(mediaTaskRuns.signals.comment?.aborted).toBe(true)
      expect(mediaTaskRuns.signals.image?.aborted).toBe(false)
      expect(prepareSignal?.aborted).toBe(false)
      expect(removeFileMock).not.toHaveBeenCalled()
      expect(reply).toHaveBeenCalledTimes(1)
      delivery.resolve()
      await expect(execution).resolves.toEqual({ outcome: 'succeeded', value: undefined })
      await mediaTaskRuns.disposed.image
      expect(removeFileMock).toHaveBeenCalledExactlyOnceWith('tmp/live-1.mp4', true)
      emoji.resolve({ success: true })
      await Promise.all(Object.values(mediaTaskRuns.settled))
      expect(removeFileMock).toHaveBeenCalledTimes(1)
      expect(renderMock).not.toHaveBeenCalled()
      expect(reply).toHaveBeenCalledTimes(1)
    } finally {
      prepared.resolve()
      emoji.resolve({ success: true })
      delivery.resolve()
      await outcome
      await Promise.allSettled([...buildLivePhotoMessagesBatchMock.mock.results.map(result => result.value), ...reply.mock.results.map(result => result.value)])
      await Promise.all(Object.values(mediaTaskRuns.settled))
      await Promise.all([emoji.settled, delivery.settled])
      vi.useRealTimers()
    }
  })
})
