import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { getRuntime as getHotReloadRuntime } from '@/module/hot-reload/runtime'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ParseCoordinator,
  DEFAULT_PARSE_TIMEOUT_MS,
  getSharedParseCoordinator,
  createParseFingerprint,
  getParseCoordinatorSnapshot,
  type ParseJobIdentity,
  type ParseReactionPort
} from '../../src/module/utils/parse/ParseCoordinator'
import { parseSucceeded, parseUnresolved, type ParseAttempt } from '../../src/module/utils/parse/parse-outcome'
import type { ParseExecutionContext, ParseTask } from '../../src/module/utils/parse/ParseScheduler'
import { runMediaTasks, type PreparedMediaTask } from '../../src/module/utils/parse/media-tasks'
import type { EpisodeSession } from '../../src/module/platform/common/episode-selection'
import type { getBilibiliID, BilibiliIdData } from '../../src/module/platform/bilibili/getid'
import type { getDouyinID } from '../../src/module/platform/douyin/getid'
import type { GetKuaishouID } from '../../src/module/platform/kuaishou/getid'
import type { getXiaohongshuID } from '../../src/module/platform/xiaohongshu/getid'
import { PluginContextDouble, dispatchWithContext, resetPluginContexts } from '../helpers/plugin-context'

const getDouyinIdMock = vi.hoisted(() => vi.fn<typeof getDouyinID>())
const douyinResourcesMock = vi.hoisted(() => vi.fn())
const getBilibiliIdMock = vi.hoisted(() => vi.fn<typeof getBilibiliID>())
const bilibiliResourcesMock = vi.hoisted(() => vi.fn())
const getKuaishouIdMock = vi.hoisted(() => vi.fn<typeof GetKuaishouID>())
const getXiaohongshuIdMock = vi.hoisted(() => vi.fn<typeof getXiaohongshuID>())
const xiaohongshuResourcesMock = vi.hoisted(() => vi.fn())
const getReplyMessageMock = vi.hoisted(() => vi.fn())
const downloadVideoMock = vi.hoisted(() => vi.fn())
const wrapWithErrorHandlerMock = vi.hoisted(() => vi.fn())
const recordParseMock = vi.hoisted(() => vi.fn(async () => {}))
const reactionStates = vi.hoisted(() => new Map<string, string[]>())

const configMock = vi.hoisted(() => ({
  app: {
    videoTool: true,
    defaulttool: true,
    priority: 100,
    parseConcurrency: 2,
    removeCache: false
  },
  upload: { videoSendMode: 'local' },
  douyin: { switch: true },
  bilibili: { switch: true },
  kuaishou: { switch: true },
  xiaohongshu: { switch: true }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))

const downloadStreamMock = vi.hoisted(() => vi.fn())
const uploadTempDir = vi.hoisted(() => ({ video: '' }))
const removeVideoMock = vi.hoisted(() => vi.fn())
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: { BotName: 'TRSS-Yunzai' } }))
vi.mock('../../src/module/utils/ErrorHandler/adapter', () => ({ resolveBotAdapter: () => 'ICQQ' }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: uploadTempDir,
    removeFile: removeVideoMock,
    registerVideoPreview: () => undefined,
    getReplyMessage: getReplyMessageMock
  }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    async getHeaders () { return {} }
    downloadStream = downloadStreamMock
  }
}))

vi.mock('../../src/module/platform/douyin/index', () => ({
  getDouyinID: getDouyinIdMock,
  DouYin: class {
    parse = douyinResourcesMock
  }
}))

vi.mock('../../src/module/platform/bilibili/index', () => ({
  getBilibiliID: getBilibiliIdMock,
  Bilibili: class {
    parse = bilibiliResourcesMock
  }
}))

vi.mock('../../src/module/platform/kuaishou/index', () => ({
  GetKuaishouID: getKuaishouIdMock,
  KuaiShou: class {},
  KuaishouData: class {}
}))

vi.mock('../../src/module/platform/xiaohongshu/index', () => ({
  getXiaohongshuID: getXiaohongshuIdMock,
  Xiaohongshu: class {
    parse = xiaohongshuResourcesMock
  }
}))

vi.mock('../../src/module/utils/media/UploadRecord', () => ({ default: vi.fn() }))
vi.mock('../../src/module/utils/host/upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/utils/host/upload')>()),
  downloadVideo: downloadVideoMock
}))
vi.mock('../../src/module/utils/ErrorHandler/index', () => ({ wrapWithErrorHandler: wrapWithErrorHandlerMock }))

vi.mock('../../src/module/db/index', () => ({
  getStatisticsDB: async () => ({ recordParse: recordParseMock }),
  PRIVATE_GROUP_ID: 'private'
}))

// 任何方法都返回 undefined，与旧的 `getDouyinData: vi.fn()` 同义：这些用例不该走到取数
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: new Proxy({}, { get: () => vi.fn() }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

/**
 * 录制流水线的替身：真实模块的依赖链（FFmpeg / Base / bilibili 取流）会绕过上面那个
 * utils barrel 替身去要真的 Config。本文件只关心「录制这一次拿到的是什么指纹」。
 */
const recordLiveRoomMock = vi.hoisted(() => vi.fn(async () => true))

vi.mock('../../src/module/platform/live/record', () => ({
  recordLiveRoom: recordLiveRoomMock
}))

vi.mock('../../src/module/utils/host/emoji-reaction', () => ({
  EmojiReactionManager: class {
    event: { message_id?: string }

    constructor (event: { message_id?: string }) {
      this.event = event
    }
  }
}))

vi.mock('../../src/module/utils/parse/parse-reaction-adapter', () => ({
  createEmojiParseReactionPort: (manager: { event: { message_id?: string } }) => ({
    setState: (state: string) => {
      const key = manager.event.message_id || 'unknown'
      const states = reactionStates.get(key) || []
      states.push(state)
      reactionStates.set(key, states)
    }
  })
}))

// 不能写成 `(globalThis as …).plugin = …`：上一行的 vi.mock 以 `}))` 结尾，
// 前置括号会被当成调用续行，vitest 提升 mock 之后直接是语法错误。
Object.assign(globalThis, { plugin: PluginContextDouble as unknown as typeof plugin })
globalThis.logger = {
  error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

const { kkkTools } = await import('../../src/apps/tools')
const { createEpisodeSession, episodeSelectionOwner, episodeSelectionScope } = await import('../../src/module/platform/common/episode-selection')

/**
 * tools.ts 里的 parseCoordinator 是模块级单例，测试拿不到它的实例，
 * 也就没法直接读它收到的指纹身份。这里在原型上挂一个透传 spy：真实的 submit
 * 照常执行（并发队列 / 去重 / 表情回应全部保留），顺手把 identity 记下来，
 * 这样「显式 work-id 目标算出什么指纹」才能被断言，而不是只能看副作用。
 */
const submittedIdentities: ParseJobIdentity[] = []
const submittedContexts: ParseExecutionContext[] = []
const realSubmit = ParseCoordinator.prototype.submit

vi.spyOn(ParseCoordinator.prototype, 'submit').mockImplementation(function (
  this: ParseCoordinator,
  identity: ParseJobIdentity,
  task: ParseTask<ParseAttempt<unknown>>,
  reaction?: ParseReactionPort
) {
  submittedIdentities.push(identity)
  return realSubmit.call(this, identity, (signal, registerDeadline) => {
    submittedContexts.push({ signal, registerDeadline })
    return task(signal, registerDeadline)
  }, reaction)
})

const warnMock = (): ReturnType<typeof vi.fn> => globalThis.logger.warn as unknown as ReturnType<typeof vi.fn>
const errorMock = (): ReturnType<typeof vi.fn> => globalThis.logger.error as unknown as ReturnType<typeof vi.fn>

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

const createDeferred = <T>(): Deferred<T> => {
  let resolveDeferred!: (value: T) => void
  const promise = new Promise<T>(resolve => {
    resolveDeferred = resolve
  })
  return { promise, resolve: resolveDeferred }
}

let restoreRuntime: () => void
beforeEach(() => {
  const runtime = getHotReloadRuntime()
  const previous = { admittingNewTasks: runtime.admittingNewTasks, deactivated: runtime.deactivated, switchPhase: runtime.switchPhase }
  restoreRuntime = () => Object.assign(runtime, previous)
  Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
  vi.clearAllMocks()
  reactionStates.clear()
  submittedIdentities.length = 0
  submittedContexts.length = 0
  xiaohongshuResourcesMock.mockReset()
  wrapWithErrorHandlerMock.mockImplementation((fn: (...args: unknown[]) => unknown) => async (...args: unknown[]) => await fn(...args))
  getReplyMessageMock.mockImplementation(async (event: { msg?: string }) => event.msg || '')
  getDouyinIdMock.mockReset()
  getDouyinIdMock.mockResolvedValue(parseSucceeded({ type: 'one_work', aweme_id: '7345' }))
  douyinResourcesMock.mockReset()
  bilibiliResourcesMock.mockReset()
  getBilibiliIdMock.mockReset()
  getBilibiliIdMock.mockResolvedValue(parseUnresolved('协调器替身未提供B站解析结果'))
  getKuaishouIdMock.mockReset()
  getKuaishouIdMock.mockResolvedValue(parseUnresolved('协调器替身未提供快手解析结果'))
  getXiaohongshuIdMock.mockReset()
  getXiaohongshuIdMock.mockResolvedValue(parseUnresolved('协调器替身未提供小红书解析结果'))
})

afterEach(() => {
  restoreRuntime()
  resetPluginContexts()
})

describe('kkkTools parse coordination', () => {
  it('Q8：普通工具入口与直接媒体共用C，不重复占额', async () => {
    const KkkTools = kkkTools
    const concurrency = configMock.app.parseConcurrency
    vi.useRealTimers()
    configMock.app.parseConcurrency = 1
    const coordinator = getSharedParseCoordinator()
    const entered = createDeferred<void>()
    const gate = createDeferred<void>()
    const videoGate = createDeferred<void>()
    const videoWork = vi.fn(async () => { await videoGate.promise })
    const media = coordinator.submitMedia('douyin', 'q8:push:tools-test', 'q8:push:douyin', async () => {
      entered.resolve()
      await gate.promise
    })
    const event = { msg: 'https://www.douyin.com/video/7345', group_id: 10009, user_id: 19, self_id: 'bot', message_id: 'q8-tools', reply: vi.fn() }
    let parsing: Promise<unknown> | undefined
    try {
      await entered.promise
      douyinResourcesMock.mockImplementation(async (_id, context: ParseExecutionContext) => {
        await runMediaTasks({ video: { prepareTimeoutMs: 60_000, prepare: async () => ({ send: videoWork }) } }, { context })
        return parseSucceeded()
      })
      parsing = Object.assign(new KkkTools(), { e: event }).douyin(event)
      await vi.waitFor(() => expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 1, running: 1, queued: 1 }))
      expect(douyinResourcesMock).not.toHaveBeenCalled()
      expect(videoWork).not.toHaveBeenCalled()
      gate.resolve()
      await media
      await vi.waitFor(() => {
        expect(douyinResourcesMock).toHaveBeenCalledTimes(1)
        expect(videoWork).toHaveBeenCalledTimes(1)
        expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 1, running: 1, queued: 0 })
      })
      videoGate.resolve()
      await parsing
      expect(douyinResourcesMock).toHaveBeenCalledTimes(1)
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, queued: 0, pending: 0 })
    } finally {
      gate.resolve()
      videoGate.resolve()
      configMock.app.parseConcurrency = concurrency
      // C=1 的嵌套准入失败后，恢复并发并提交一次任务才能推动真实队列收口。
      const cleanup = coordinator.submitMedia('douyin', 'q8:tools:cleanup', 'q8:tools:cleanup', async () => {})
      await Promise.all([media, parsing, cleanup])
      douyinResourcesMock.mockReset()
      vi.useRealTimers()
    }
  })

  it('S4-T01 三平台普通入口透传各自 submit 的 signal 与登记函数', async () => {
    const KkkTools = kkkTools
    const registrations = [vi.fn(), vi.fn(), vi.fn()]
    for (const [index, parser] of [douyinResourcesMock, bilibiliResourcesMock, xiaohongshuResourcesMock].entries()) {
      parser.mockImplementation(async (_id, context: ParseExecutionContext) => {
        await runMediaTasks({ image: { prepareTimeoutMs: 60_000, prepare: async () => ({ send: async () => {} }) } }, {
          context: {
            ...context,
            registerDeadline: deadlineAt => {
              registrations[index](deadlineAt)
              return context.registerDeadline?.(deadlineAt) ?? false
            }
          }
        })
        return parseSucceeded()
      })
    }
    getBilibiliIdMock.mockResolvedValue(parseSucceeded({ type: 'one_video', bvid: 'BV1xx411c7mD' }))
    getXiaohongshuIdMock.mockResolvedValue(parseSucceeded({ type: 'note', note_id: 'testnote', xsec_token: 'test' }))
    const event = {
      msg: 'https://www.douyin.com/video/7345 https://www.bilibili.com/video/BV1xx411c7mD https://www.xiaohongshu.com/explore/675000000000000000000001',
      group_id: 10009,
      user_id: 19,
      self_id: 'bot',
      message_id: 's4-context',
      reply: vi.fn()
    }
    await Object.assign(new KkkTools(), { e: event }).douyin(event)
    expect(submittedContexts).toHaveLength(3)
    for (const [index, parser] of [douyinResourcesMock, bilibiliResourcesMock, xiaohongshuResourcesMock].entries()) {
      expect(parser).toHaveBeenCalledTimes(1)
      expect(parser.mock.calls[0]?.[1]).toEqual(submittedContexts[index])
      expect(registrations[index]).toHaveBeenCalledOnce()
    }
    expect(new Set(submittedContexts.map(context => context.signal)).size).toBe(3)
  })

  it('S4-T01：99图在前置取数之后登记，跨720秒仍占位，准备截止后无发送', async () => {
    const KkkTools = kkkTools
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(0)
    const fetching = Promise.withResolvers<void>()
    const details = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const registration = vi.fn()
    const send = vi.fn()
    const compose = vi.fn()
    let prepareSignal: AbortSignal | undefined
    let original: Promise<PreparedMediaTask> | undefined
    douyinResourcesMock.mockImplementationOnce(async (_id, context: ParseExecutionContext) => {
      fetching.resolve()
      await details.promise
      await runMediaTasks({
        image: {
          prepareTimeoutMs: 2_970_000,
          prepare: async signal => {
            prepareSignal = signal
            original = (async () => {
              entered.resolve()
              await gate.promise
              signal.throwIfAborted()
              compose()
              return { send: async () => { send() } }
            })()
            return await original
          }
        }
      }, {
        context: {
          ...context,
          registerDeadline: deadlineAt => {
            registration(deadlineAt)
            return context.registerDeadline?.(deadlineAt) ?? false
          }
        }
      })
      return parseSucceeded()
    })
    const event = {
      msg: 'https://www.douyin.com/video/7345',
      group_id: 99901,
      user_id: 19,
      self_id: 'bot',
      message_id: 's4-long-prepare',
      reply: vi.fn()
    }
    const execution = Object.assign(new KkkTools(), { e: event }).douyin(event)
    const finished = vi.fn()
    const settled = execution.then(finished, finished)
    try {
      await fetching.promise
      await vi.advanceTimersByTimeAsync(100_000)
      expect(registration).not.toHaveBeenCalled()
      details.resolve()
      await entered.promise
      expect(registration).toHaveBeenCalledExactlyOnceWith(3_250_000)
      await vi.advanceTimersByTimeAsync(620_001)
      expect(finished).not.toHaveBeenCalled()
      expect(prepareSignal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(2_349_999)
      await nextTurn()
      expect(prepareSignal?.aborted).toBe(true)
      expect(send).not.toHaveBeenCalled()
      expect(compose).not.toHaveBeenCalled()
    } finally {
      details.resolve()
      gate.resolve()
      await Promise.allSettled([execution, settled, original])
      vi.useRealTimers()
    }
    expect(send).not.toHaveBeenCalled()
    expect(compose).not.toHaveBeenCalled()
  })

  it('抖音 getid 未解析由协调器标记失败且只 warn 一次，后续B站仍成功', async () => {
    const douyinUrl = 'https://www.douyin.com/user/aaa'
    const bilibiliUrl = 'https://www.bilibili.com/video/BV1xx411c7mD'
    const reason = '无法识别的抖音链接，getid 判为 type: undefined（原始链接见 [抖音链接] 那条 warn）'
    getDouyinIdMock.mockResolvedValueOnce(parseUnresolved(reason))
    getBilibiliIdMock.mockResolvedValueOnce(parseSucceeded({ type: 'one_video', bvid: 'BV1xx411c7mD' }))
    bilibiliResourcesMock.mockResolvedValueOnce(parseSucceeded())
    const event = {
      msg: `${douyinUrl} ${bilibiliUrl}`,
      group_id: 10009,
      user_id: 19,
      self_id: 'bot',
      message_id: 'getid-unresolved',
      reply: vi.fn()
    }
    const KkkTools = kkkTools
    const tools = Object.assign(new KkkTools(), { e: event })

    await expect(tools.douyin(event)).resolves.toBe(true)

    expect(getDouyinIdMock).toHaveBeenCalledExactlyOnceWith(douyinUrl)
    expect(douyinResourcesMock).not.toHaveBeenCalled()
    expect(getBilibiliIdMock).toHaveBeenCalledExactlyOnceWith(bilibiliUrl)
    expect(bilibiliResourcesMock).toHaveBeenCalledExactlyOnceWith({ type: 'one_video', bvid: 'BV1xx411c7mD' }, submittedContexts.at(-1))
    expect(recordParseMock).toHaveBeenCalledExactlyOnceWith('10009', '19', 'bilibili', expect.any(Object))
    const states = reactionStates.get('getid-unresolved') ?? []
    expect(states.filter(state => state === 'failed')).toHaveLength(1)
    expect(states.filter(state => state === 'succeeded')).toHaveLength(1)
    expect(warnMock()).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason))
    expect(tools.getContext('kkkSelection')).toBeUndefined()
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('runs one winner for duplicate URLs in the same group and reacts only on that event', async () => {
    const gate = createDeferred<ParseAttempt<unknown>>()
    douyinResourcesMock.mockImplementation(async () => await gate.promise)
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const firstEvent = {
      msg: 'https://www.douyin.com/video/7345?b=2&a=1#share',
      group_id: 10001,
      user_id: 1,
      message_id: 'winner',
      reply: vi.fn()
    } as never
    const duplicateEvent = {
      msg: 'https://www.douyin.com/video/7345?a=1&b=2',
      group_id: 10001,
      user_id: 2,
      message_id: 'duplicate',
      reply: vi.fn()
    } as never

    const first = tools.douyin(firstEvent)
    let duplicate: Promise<boolean> | undefined
    try {
      await vi.waitFor(() => expect(douyinResourcesMock).toHaveBeenCalledTimes(1))
      duplicate = tools.douyin(duplicateEvent)
      await Promise.resolve()

      expect(getDouyinIdMock).toHaveBeenCalledTimes(1)
      expect(douyinResourcesMock).toHaveBeenCalledTimes(1)
      expect(reactionStates.get('winner')).toEqual(['queued', 'processing'])
      expect(reactionStates.get('duplicate')).toBeUndefined()
    } finally {
      gate.resolve(parseSucceeded())
    }

    await expect(Promise.all([first, duplicate])).resolves.toEqual([true, true])
    expect(reactionStates.get('winner')).toEqual(['queued', 'processing', 'succeeded'])
    expect(reactionStates.get('duplicate')).toBeUndefined()
    expect(wrapWithErrorHandlerMock).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        emojiReaction: false,
        rethrowAfterHandle: true
      })
    )
  })

  it('coordinates duplicate raw Douyin media URLs before downloading', async () => {
    const { downloadVideo } = await vi.importActual<typeof import('../../src/module/utils/host/upload')>('../../src/module/utils/host/upload')
    const concurrency = configMock.app.parseConcurrency
    const removeCache = configMock.app.removeCache
    const directory = fs.mkdtempSync(join(tmpdir(), 'q8-tools-raw-'))
    const filepath = join(directory, 'video.mp4')
    fs.writeFileSync(filepath, 'q8')
    uploadTempDir.video = directory
    downloadStreamMock.mockResolvedValue({ filepath, totalBytes: 2 })
    removeVideoMock.mockImplementation((path: string) => fs.unlinkSync(path))
    downloadVideoMock.mockImplementation(downloadVideo)
    configMock.app.parseConcurrency = 1
    configMock.app.removeCache = true
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const coordinator = getSharedParseCoordinator()
    const gate = createDeferred<{ message_id: string }>()
    let videos = 0
    const reply = vi.fn((message: unknown) => {
      if ((message as { type?: string }).type !== 'video') return Promise.resolve({ message_id: 'raw-tip' })
      videos++
      return gate.promise
    })
    vi.stubGlobal('segment', { video: (file: string) => ({ type: 'video', file }) })
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const firstEvent = {
      msg: 'https://aweme.snssdk.com/aweme/v1/play/?video_id=raw-1&foo=bar',
      group_id: 10001,
      user_id: 1,
      message_id: 'raw-winner',
      reply
    } as never
    const duplicateEvent = {
      msg: 'https://aweme.snssdk.com/aweme/v1/play/?foo=bar&video_id=raw-1',
      group_id: 10001,
      user_id: 2,
      message_id: 'raw-duplicate',
      reply: vi.fn()
    } as never

    const first = tools.prefix(firstEvent)
    let settled = false
    const observed = first.finally(() => { settled = true }).catch(() => undefined)
    const next = vi.fn(async () => {})
    let duplicate: Promise<boolean> | undefined
    let queued: Promise<unknown> | undefined
    try {
      await vi.waitFor(() => expect(videos).toBe(1))
      expect(downloadVideoMock).toHaveBeenCalledTimes(1)
      expect(downloadStreamMock).toHaveBeenCalledTimes(1)
      expect(reply).toHaveBeenCalledWith({ type: 'video', file: expect.stringContaining(filepath) })
      duplicate = tools.prefix(duplicateEvent)
      queued = coordinator.submitMedia('douyin', 'q8:tools:raw-next', 'q8:tools:raw-next', next)
      await vi.advanceTimersByTimeAsync(DEFAULT_PARSE_TIMEOUT_MS * 2)

      expect(videos).toBe(1)
      expect(settled).toBe(false)
      expect(next).not.toHaveBeenCalled()
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 1, running: 1, queued: 1, pending: 2 })
      expect(submittedContexts).toHaveLength(1)
      expect(submittedContexts[0]?.signal.aborted).toBe(false)
      expect(downloadVideoMock).toHaveBeenCalledTimes(1)
      expect(reactionStates.get('raw-winner')).toEqual(['queued', 'processing'])
      expect(reactionStates.get('raw-duplicate')).toBeUndefined()
      expect(fs.existsSync(filepath)).toBe(true)
      expect(removeVideoMock).not.toHaveBeenCalled()
      gate.resolve({ message_id: 'raw-video' })
      await expect(Promise.all([first, duplicate])).resolves.toEqual([true, true])
      await queued
      expect(videos).toBe(1)
      expect(next).toHaveBeenCalledOnce()
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, queued: 0, pending: 0 })
      expect(reactionStates.get('raw-winner')).toEqual(['queued', 'processing', 'succeeded'])
      expect(reactionStates.get('raw-duplicate')).toBeUndefined()
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      expect(removeVideoMock).toHaveBeenCalledExactlyOnceWith(filepath, false, expect.objectContaining({
        dev: expect.any(BigInt),
        ino: expect.any(BigInt),
        birthtimeNs: expect.any(BigInt),
        ctimeNs: expect.any(BigInt),
        mtimeNs: expect.any(BigInt),
        size: expect.any(BigInt)
      }))
      expect(fs.existsSync(filepath)).toBe(false)
    } finally {
      gate.resolve({ message_id: 'raw-video' })
      configMock.app.parseConcurrency = concurrency
      // 决定性断言之后才恢复并发，给 C=1 嵌套准入失败的队列一个收口机会。
      const cleanup = coordinator.submitMedia('douyin', 'q8:tools:raw-cleanup', 'q8:tools:raw-cleanup', async () => {})
      await Promise.allSettled([observed, duplicate, queued, cleanup])
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      configMock.app.removeCache = removeCache
      downloadVideoMock.mockReset()
      downloadStreamMock.mockReset()
      removeVideoMock.mockReset()
      uploadTempDir.video = ''
      vi.unstubAllGlobals()
      vi.useRealTimers()
      if (fs.existsSync(filepath)) fs.unlinkSync(filepath)
      fs.rmdirSync(directory)
    }
  })
})

const createEvent = (overrides: {
  msg: string
  user_id: number
  message_id: string
  group_id?: number
}): never => ({
  reply: vi.fn(),
  ...overrides
}) as never

const fingerprintsOf = (identities: readonly ParseJobIdentity[]): string[] =>
  identities.map(identity => createParseFingerprint(identity))

describe('kkkTools bilibili episode selection coordination', () => {
  /** 共 45 集 = 3 页，展示顺序最新在前；会话用真模块建，scope 与发起人都从事件算，与 handler 的比对同源 */
  const createBangumiSession = (
    event: Parameters<typeof episodeSelectionScope>[0],
    platform: 'bilibili' | 'douyin-mix' = 'bilibili'
  ): EpisodeSession => createEpisodeSession({
    scope: episodeSelectionScope(event),
    platform,
    title: '测试番剧',
    mode: 'text',
    ownerId: episodeSelectionOwner(event),
    forceBurnDanmaku: false,
    episodes: Array.from({ length: 45 }, (_, index) => ({ episode: 45 - index, target: String(1045 - index) })),
    renderPage: async page => [`poster-${page}`],
    compose: poster => poster
  })

  /**
   * 先跑一次正常的B站解析，让 getBilibiliID 给出番剧、setContext 把这条事件存进宿主上下文，
   * 之后同一个用户回复集号才会被派到 kkkSelection。`e` 要照宿主那样挂在实例上：
   * setContext 存的就是 `this.e`。
   */
  const primeBilibiliSelection = async (
    tools: InstanceType<typeof kkkTools>,
    event: never,
    idData: BilibiliIdData
  ): Promise<EpisodeSession> => {
    const session = createBangumiSession(event)
    getBilibiliIdMock.mockResolvedValueOnce(parseSucceeded(idData))
    bilibiliResourcesMock.mockResolvedValueOnce(parseSucceeded(session))
    tools.e = event
    await tools.bilibili(event)
    return session
  }

  /** 照宿主上下文派发的形状发一条「第N集」 */
  const pickEpisode = (event: never): Promise<unknown> => dispatchWithContext(kkkTools, event)

  it('给不同番剧的同一集号算出不同指纹，同群两个人不会被错误去重', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep1001', group_id: 10001, user_id: 1, message_id: 'prime-a' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep1001' }
    )
    await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep2002', group_id: 10001, user_id: 2, message_id: 'prime-b' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep2002' }
    )

    const initialSignals = submittedContexts.map(context => context.signal)
    submittedIdentities.length = 0
    reactionStates.clear()
    // 预热那几次解析也走了协调器、也调过 parse，计数器必须清掉，
    // 否则下面的断言会把预热次数算进选集入口。
    bilibiliResourcesMock.mockClear()
    const gate = createDeferred<ParseAttempt<unknown>>()
    bilibiliResourcesMock.mockImplementation(async () => await gate.promise)

    // 两个人发的消息文本一模一样。从 e.msg 反推目标的话两边指纹相同、会被去重成
    // 一个任务，其中一个人拿到另一个番剧的结果 —— 这是本用例守的回归。
    const first = pickEpisode(createEvent({ msg: '第1集', group_id: 10001, user_id: 1, message_id: 'pick-a' }))
    const second = pickEpisode(createEvent({ msg: '第1集', group_id: 10001, user_id: 2, message_id: 'pick-b' }))

    try {
      await vi.waitFor(() => expect(bilibiliResourcesMock).toHaveBeenCalledTimes(2))
      expect(submittedIdentities).toHaveLength(2)
      const pickedContexts = bilibiliResourcesMock.mock.calls.map(call => call[1] as ParseExecutionContext)
      expect(pickedContexts).toEqual(submittedContexts.slice(-2))
      expect(new Set(pickedContexts.map(context => context.signal)).size).toBe(2)
      for (const context of pickedContexts) expect(initialSignals).not.toContain(context.signal)
      const [firstFingerprint, secondFingerprint] = fingerprintsOf(submittedIdentities)
      expect(firstFingerprint).not.toBe(secondFingerprint)
      expect(submittedIdentities[0]?.target.value).toContain('ep1001')
      expect(submittedIdentities[1]?.target.value).toContain('ep2002')
      expect(submittedIdentities.map(identity => identity.scope)).toEqual([
        { type: 'group', id: '10001' },
        { type: 'group', id: '10001' }
      ])
    } finally {
      gate.resolve(parseSucceeded())
    }

    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(reactionStates.get('pick-a')).toEqual(['queued', 'processing', 'succeeded'])
    expect(reactionStates.get('pick-b')).toEqual(['queued', 'processing', 'succeeded'])
  })

  it('同一个选集并发点两次只跑一遍 handler：第一次选中即结束会话，第二次交还宿主', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep3003', group_id: 10002, user_id: 7, message_id: 'prime-dedup' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep3003' }
    )

    submittedIdentities.length = 0
    reactionStates.clear()
    // 预热那几次解析也走了协调器、也调过 parse，计数器必须清掉，
    // 否则下面的断言会把预热次数算进选集入口。
    bilibiliResourcesMock.mockClear()
    const gate = createDeferred<ParseAttempt<unknown>>()
    bilibiliResourcesMock.mockImplementation(async () => await gate.promise)

    const winner = pickEpisode(createEvent({ msg: '第2集', group_id: 10002, user_id: 7, message_id: 'ep-winner' }))
    let duplicate: Promise<unknown> | undefined
    let coordinated: Promise<boolean> | undefined
    const duplicateHandler = vi.fn(async () => parseSucceeded())
    try {
      await vi.waitFor(() => expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1))
      // 文字会话选中即 finish（Q2），第二次「第2集」已没有上下文，宿主不派给本插件
      duplicate = pickEpisode(createEvent({ msg: '第2集', group_id: 10002, user_id: 7, message_id: 'ep-duplicate' }))
      await expect(duplicate).resolves.toBeUndefined()

      expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
      expect(submittedIdentities).toHaveLength(1)
      expect(reactionStates.get('ep-winner')).toEqual(['queued', 'processing'])
      expect(reactionStates.get('ep-duplicate')).toBeUndefined()

      // 宿主那条路走不到协调器，照抖音那例拿同一个显式目标直接再提交一次，验证去重按目标生效
      coordinated = tools.runCoordinatedParse(
        createEvent({ msg: '第2集', group_id: 10002, user_id: 7, message_id: 'ep-coordinated' }),
        'bilibili',
        'B站番剧选集解析',
        duplicateHandler,
        submittedIdentities[0]!.target
      )
      await vi.waitFor(() => expect(submittedIdentities).toHaveLength(2))
      const [winnerFingerprint, coordinatedFingerprint] = fingerprintsOf(submittedIdentities)
      expect(winnerFingerprint).toBe(coordinatedFingerprint)
      expect(duplicateHandler).not.toHaveBeenCalled()
      expect(reactionStates.get('ep-coordinated')).toBeUndefined()
    } finally {
      gate.resolve(parseSucceeded())
    }

    await expect(Promise.all([winner, duplicate, coordinated])).resolves.toEqual([true, undefined, true])
    expect(duplicateHandler).not.toHaveBeenCalled()
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    expect(reactionStates.get('ep-winner')).toEqual(['queued', 'processing', 'succeeded'])
    expect(reactionStates.get('ep-duplicate')).toBeUndefined()
    expect(reactionStates.get('ep-coordinated')).toBeUndefined()
  })

  it('同群两人并发发同一条番剧链接：后到的那位共享解析结果但不登记待选集', async () => {
    // 宿主命中规则后新建实例并设置 this.e，setContext 再存该事件（TRSS-Yunzai d94cb7f8，lib/plugins/loader.js:306；lib/plugins/plugin.js:105-106），所以两个人要用两个实例摆
    const first = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const second = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const link = 'https://www.bilibili.com/bangumi/play/ep6006'
    getBilibiliIdMock.mockResolvedValue(parseSucceeded({ type: 'bangumi_video_info', isEpid: true, realid: 'ep6006' }))

    const gate = createDeferred<ParseAttempt<unknown>>()
    bilibiliResourcesMock.mockImplementation(async () => await gate.promise)

    const firstEvent = createEvent({ msg: link, group_id: 10005, user_id: 21, message_id: 'both-a' })
    const secondEvent = createEvent({ msg: link, group_id: 10005, user_id: 22, message_id: 'both-b' })

    first.e = firstEvent
    const firstParse = first.bilibili(firstEvent)
    let secondParse: Promise<boolean> | undefined
    try {
      await vi.waitFor(() => expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1))
      // 第一位的解析还悬在半空时第二位才到 —— 指纹相同，submit 返回的是共享 promise。
      // 解析跑完 pending 就摘了，所以这个 bug 只在这个窗口里存在。
      second.e = secondEvent
      secondParse = second.bilibili(secondEvent)
    } finally {
      // 必须给真会话：_bilibili 只有拿到 EpisodeSession 才登记，空结果会让 22 的 undefined 因错误的原因成立
      gate.resolve(parseSucceeded(createBangumiSession(firstEvent)))
    }
    await expect(Promise.all([firstParse, secondParse])).resolves.toEqual([true, true])

    // 去重本身是对的：业务只该跑一遍，两人共享同一份解析结果
    expect(getBilibiliIdMock).toHaveBeenCalledTimes(1)
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)

    bilibiliResourcesMock.mockReset()
    bilibiliResourcesMock.mockResolvedValue(parseSucceeded())
    submittedIdentities.length = 0

    // 会话属于首发者 21（Q2 不登记被去重的后到者）：22 没有上下文，dispatchWithContext 返回 undefined。
    await expect(pickEpisode(createEvent({
      msg: '第3集', group_id: 10005, user_id: 21, message_id: 'both-pick-a'
    }))).resolves.toBe(true)
    await expect(pickEpisode(createEvent({
      msg: '第3集', group_id: 10005, user_id: 22, message_id: 'both-pick-b'
    }))).resolves.toBeUndefined()

    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    expect(submittedIdentities).toHaveLength(1)
    expect(submittedIdentities[0]?.target.value).toContain('ep6006')
  })

  it('区分群聊和私聊作用域：同一番剧同一集在两个作用域各跑一次', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    // 上下文按 user 分键、一个人同时只有一份待选集，所以群聊和私聊要用两个人来摆。
    await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep4004', group_id: 10003, user_id: 9, message_id: 'prime-group' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep4004' }
    )
    await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep4004?from=dm', user_id: 10, message_id: 'prime-private' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep4004' }
    )

    submittedIdentities.length = 0
    bilibiliResourcesMock.mockClear()
    const gate = createDeferred<ParseAttempt<unknown>>()
    bilibiliResourcesMock.mockImplementation(async () => await gate.promise)

    const inGroup = pickEpisode(createEvent({ msg: '第5集', group_id: 10003, user_id: 9, message_id: 'scope-group' }))
    const inPrivate = pickEpisode(createEvent({ msg: '第5集', user_id: 10, message_id: 'scope-private' }))

    try {
      await vi.waitFor(() => expect(bilibiliResourcesMock).toHaveBeenCalledTimes(2))
      expect(submittedIdentities.map(identity => identity.scope)).toEqual([
        { type: 'group', id: '10003' },
        { type: 'private', id: '10' }
      ])
      // 目标完全相同，只有作用域把两者分开。
      expect(submittedIdentities[0]?.target).toEqual(submittedIdentities[1]?.target)
      const [groupFingerprint, privateFingerprint] = fingerprintsOf(submittedIdentities)
      expect(groupFingerprint).not.toBe(privateFingerprint)
    } finally {
      gate.resolve(parseSucceeded())
    }

    await expect(Promise.all([inGroup, inPrivate])).resolves.toEqual([true, true])
  })

  it('显式目标是非空 work-id，同一输入指纹稳定，空值被指纹构造拒绝', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep5005', group_id: 10004, user_id: 3, message_id: 'prime-stable' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep5005' }
    )

    submittedIdentities.length = 0
    bilibiliResourcesMock.mockClear()
    bilibiliResourcesMock.mockResolvedValue(parseSucceeded())
    // 选中即结束会话（Q2），所以第二次要先重新 prime；两次各自真的执行，指纹必须照样一致。
    await expect(pickEpisode(createEvent({ msg: '第1集', group_id: 10004, user_id: 3, message_id: 'stable-1' }))).resolves.toBe(true)
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    expect(submittedIdentities).toHaveLength(1)
    const firstPick = submittedIdentities[0]!

    await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep5005', group_id: 10004, user_id: 3, message_id: 'prime-stable-2' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep5005' }
    )
    // 第二次 prime 也走协调器，清掉它的身份与调用，只看第二次选集
    submittedIdentities.length = 0
    bilibiliResourcesMock.mockClear()
    await expect(pickEpisode(createEvent({ msg: '第1集', group_id: 10004, user_id: 3, message_id: 'stable-2' }))).resolves.toBe(true)
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    expect(submittedIdentities).toHaveLength(1)

    const [firstFingerprint, secondFingerprint] = fingerprintsOf([firstPick, submittedIdentities[0]!])
    expect(firstFingerprint).toBe(secondFingerprint)
    expect(firstFingerprint).toMatch(/^parse:v1:/)

    const identity = submittedIdentities[0] as ParseJobIdentity
    expect(identity.target.type).toBe('work-id')
    expect(identity.target.value.trim()).not.toBe('')
    expect(() => createParseFingerprint({
      ...identity,
      target: { type: 'work-id', value: '' }
    })).toThrow(TypeError)
  })

  /** reply 返回宿主发送成功的形状，翻页的 wasMessageSent 才判成 succeeded */
  const sentEvent = (overrides: Parameters<typeof createEvent>[0]): never => Object.assign(
    createEvent(overrides) as object,
    { reply: vi.fn(async () => ({ message_id: `sent-${overrides.message_id}` })) }
  ) as never

  it('表情：文字「下一页」成功是 queued→processing→succeeded，按钮 page:2 不加表情', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const session = await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep7007', group_id: 10006, user_id: 31, message_id: 'prime-flip' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep7007' }
    )
    reactionStates.clear()

    await expect(pickEpisode(sentEvent({ msg: '下一页', group_id: 10006, user_id: 31, message_id: 'flip-text' }))).resolves.toBe(true)
    expect(session.page).toBe(2)
    expect(reactionStates.get('flip-text')).toEqual(['queued', 'processing', 'succeeded'])

    await expect(pickEpisode(sentEvent({
      msg: `#kkk选集 ${session.token} page:3`, group_id: 10006, user_id: 31, message_id: 'flip-button'
    }))).resolves.toBe(true)
    expect(session.page).toBe(3)
    expect(reactionStates.has('flip-button')).toBe(false)
  })

  it('表情：「第9页」「第99集」是 queued→processing→failed，「哈哈」没有条目', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep8008', group_id: 10007, user_id: 32, message_id: 'prime-fail' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep8008' }
    )
    reactionStates.clear()

    await expect(pickEpisode(createEvent({ msg: '第9页', group_id: 10007, user_id: 32, message_id: 'page-9' }))).resolves.toBe(true)
    expect(reactionStates.get('page-9')).toEqual(['queued', 'processing', 'failed'])

    await expect(pickEpisode(createEvent({ msg: '第99集', group_id: 10007, user_id: 32, message_id: 'episode-99' }))).resolves.toBe(true)
    expect(reactionStates.get('episode-99')).toEqual(['queued', 'processing', 'failed'])

    await expect(pickEpisode(createEvent({ msg: '哈哈', group_id: 10007, user_id: 32, message_id: 'chat' }))).resolves.toBe('continue')
    expect(reactionStates.has('chat')).toBe(false)
  })

  it('表情：文字「第3集」选中只有协调器那一套 queued→processing→succeeded，不重复', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    await primeBilibiliSelection(
      tools,
      createEvent({ msg: 'https://www.bilibili.com/bangumi/play/ep9009', group_id: 10008, user_id: 33, message_id: 'prime-pick' }),
      { type: 'bangumi_video_info', isEpid: true, realid: 'ep9009' }
    )
    reactionStates.clear()
    bilibiliResourcesMock.mockResolvedValue(parseSucceeded())

    await expect(pickEpisode(createEvent({ msg: '第3集', group_id: 10008, user_id: 33, message_id: 'pick-3' }))).resolves.toBe(true)
    expect(reactionStates.get('pick-3')).toEqual(['queued', 'processing', 'succeeded'])
  })

  /** 抖音合集首解析：getDouyinID 给出 mix_work，parse 交回 douyin-mix 会话，经 _douyin 登记进宿主上下文 */
  const primeDouyinMixSelection = async (tools: InstanceType<typeof kkkTools>, event: never): Promise<EpisodeSession> => {
    const session = createBangumiSession(event, 'douyin-mix')
    getDouyinIdMock.mockResolvedValueOnce(parseSucceeded({ type: 'mix_work', mix_id: '7620377442435205166' }))
    douyinResourcesMock.mockResolvedValueOnce(parseSucceeded(session))
    tools.e = event
    await tools.douyin(event)
    return session
  }

  it('表情（抖音合集）：文字「下一页」成功是 queued→processing→succeeded', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const session = await primeDouyinMixSelection(
      tools,
      createEvent({ msg: 'https://www.douyin.com/collection/7620377442435205166', group_id: 10009, user_id: 34, message_id: 'mix-prime-flip' })
    )
    reactionStates.clear()

    await expect(pickEpisode(sentEvent({ msg: '下一页', group_id: 10009, user_id: 34, message_id: 'mix-flip-text' }))).resolves.toBe(true)
    expect(session.page).toBe(2)
    expect(reactionStates.get('mix-flip-text')).toEqual(['queued', 'processing', 'succeeded'])
  })

  it('表情（抖音合集）：「第9页」「第99集」是 queued→processing→failed，「哈哈」没有条目', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    await primeDouyinMixSelection(
      tools,
      createEvent({ msg: 'https://www.douyin.com/collection/7620377442435205166', group_id: 10010, user_id: 35, message_id: 'mix-prime-fail' })
    )
    reactionStates.clear()

    await expect(pickEpisode(createEvent({ msg: '第9页', group_id: 10010, user_id: 35, message_id: 'mix-page-9' }))).resolves.toBe(true)
    expect(reactionStates.get('mix-page-9')).toEqual(['queued', 'processing', 'failed'])

    await expect(pickEpisode(createEvent({ msg: '第99集', group_id: 10010, user_id: 35, message_id: 'mix-episode-99' }))).resolves.toBe(true)
    expect(reactionStates.get('mix-episode-99')).toEqual(['queued', 'processing', 'failed'])

    await expect(pickEpisode(createEvent({ msg: '哈哈', group_id: 10010, user_id: 35, message_id: 'mix-chat' }))).resolves.toBe('continue')
    expect(reactionStates.has('mix-chat')).toBe(false)
  })

  it('抖音合集选中一集：交给协调器的业务名是「抖音合集选集解析」', async () => {
    const { uploadFile } = await import('../../src/module/utils/host/upload')
    const concurrency = configMock.app.parseConcurrency
    const removeCache = configMock.app.removeCache
    const directory = fs.mkdtempSync(join(tmpdir(), 'q8-tools-mix-'))
    const filepath = join(directory, 'video.mp4')
    fs.writeFileSync(filepath, 'q8')
    removeVideoMock.mockImplementation((path: string) => fs.unlinkSync(path))
    configMock.app.parseConcurrency = 1
    configMock.app.removeCache = true
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const coordinator = getSharedParseCoordinator()
    const gate = createDeferred<{ message_id: string }>()
    let videos = 0
    const reply = vi.fn((message: unknown) => {
      if ((message as { type?: string }).type !== 'video') return Promise.resolve({ message_id: 'mix-tip' })
      videos++
      return gate.promise
    })
    vi.stubGlobal('segment', { video: (file: string) => ({ type: 'video', file }) })
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const selectedEvent = Object.assign(
      sentEvent({ msg: '第3集', group_id: 10011, user_id: 36, message_id: 'mix-pick-name' }) as object,
      { reply }
    ) as never
    const next = vi.fn(async () => {})
    let parsing: Promise<unknown> | undefined
    let observed: Promise<unknown> | undefined
    let queued: Promise<unknown> | undefined
    let settled = false
    try {
      await primeDouyinMixSelection(
        tools,
        createEvent({ msg: 'https://www.douyin.com/collection/7620377442435205166', group_id: 10011, user_id: 36, message_id: 'mix-prime-name' })
      )
      wrapWithErrorHandlerMock.mockClear()
      douyinResourcesMock.mockImplementationOnce(async (_id, context: ParseExecutionContext) => {
        await runMediaTasks({
          video: {
            prepareTimeoutMs: 60_000,
            prepare: async () => ({
              send: async () => { await uploadFile(selectedEvent, { filepath, totalBytes: 2 / 1048576 }, '') }
            })
          }
        }, { context })
        return parseSucceeded()
      })
      parsing = pickEpisode(selectedEvent)
      observed = parsing.finally(() => { settled = true }).catch(() => undefined)
      await vi.waitFor(() => expect(videos).toBe(1))
      queued = coordinator.submitMedia('douyin', 'q8:tools:mix-next', 'q8:tools:mix-next', next)
      await vi.advanceTimersByTimeAsync(DEFAULT_PARSE_TIMEOUT_MS * 2)

      expect(videos).toBe(1)
      expect(settled).toBe(false)
      expect(next).not.toHaveBeenCalled()
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 1, running: 1, queued: 1, pending: 2 })
      expect(reply).toHaveBeenCalledWith({ type: 'video', file: expect.stringContaining(filepath) })
      expect(wrapWithErrorHandlerMock).toHaveBeenCalledOnce()
      expect(wrapWithErrorHandlerMock.mock.calls[0]?.[1]).toMatchObject({ businessName: '抖音合集选集解析', platform: 'douyin' })
      expect(douyinResourcesMock).toHaveBeenLastCalledWith({ type: 'one_work', aweme_id: '1003' }, submittedContexts.at(-1))
      expect(submittedContexts).toHaveLength(2)
      expect(submittedContexts.at(-1)?.signal).not.toBe(submittedContexts[0]?.signal)
      expect(submittedContexts.at(-1)?.signal.aborted).toBe(false)
      expect(fs.existsSync(filepath)).toBe(true)
      expect(removeVideoMock).not.toHaveBeenCalled()
      gate.resolve({ message_id: 'mix-video' })
      await expect(parsing).resolves.toBe(true)
      await queued
      expect(videos).toBe(1)
      expect(next).toHaveBeenCalledOnce()
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, queued: 0, pending: 0 })
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      expect(removeVideoMock).toHaveBeenCalledExactlyOnceWith(filepath, false, expect.objectContaining({
        dev: expect.any(BigInt),
        ino: expect.any(BigInt),
        birthtimeNs: expect.any(BigInt),
        ctimeNs: expect.any(BigInt),
        mtimeNs: expect.any(BigInt),
        size: expect.any(BigInt)
      }))
      expect(fs.existsSync(filepath)).toBe(false)
    } finally {
      gate.resolve({ message_id: 'mix-video' })
      configMock.app.parseConcurrency = concurrency
      // 决定性断言之后才恢复并发，给 C=1 嵌套准入失败的队列一个收口机会。
      const cleanup = coordinator.submitMedia('douyin', 'q8:tools:mix-cleanup', 'q8:tools:mix-cleanup', async () => {})
      await Promise.allSettled([observed, queued, cleanup])
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      configMock.app.removeCache = removeCache
      douyinResourcesMock.mockReset()
      removeVideoMock.mockReset()
      vi.unstubAllGlobals()
      vi.useRealTimers()
      if (fs.existsSync(filepath)) fs.unlinkSync(filepath)
      fs.rmdirSync(directory)
    }
  })
})

describe('kkkTools douyin work selection coordination', () => {
  /** 先跑一次主页解析，让 parse 返回选择列表，候选作品跟着宿主上下文存起来 */
  const primeDouyinSelection = async (
    tools: InstanceType<typeof kkkTools>,
    event: never,
    awemeIds: readonly string[]
  ): Promise<void> => {
    douyinResourcesMock.mockResolvedValueOnce(parseSucceeded({
      type: 'douyin_user_selection',
      timeoutSeconds: 60,
      videos: awemeIds.map(aweme_id => ({ aweme_id }))
    }))
    tools.e = event
    await tools.douyin(event)
  }

  const pickWork = (event: never): Promise<unknown> => dispatchWithContext(kkkTools, event)

  it('用真实 aweme_id 作指纹：同群两人回同一个序号但选的不是同一个作品，各跑一次', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    await primeDouyinSelection(
      tools,
      createEvent({ msg: 'https://www.douyin.com/user/aaa', group_id: 20001, user_id: 1, message_id: 'dy-prime-a' }),
      ['111', '222']
    )
    await primeDouyinSelection(
      tools,
      createEvent({ msg: 'https://www.douyin.com/user/bbb', group_id: 20001, user_id: 2, message_id: 'dy-prime-b' }),
      ['333', '444']
    )

    submittedIdentities.length = 0
    reactionStates.clear()
    douyinResourcesMock.mockClear()
    const gate = createDeferred<ParseAttempt<unknown>>()
    douyinResourcesMock.mockImplementation(async () => await gate.promise)

    // 两人都回「1」。从 e.msg 反推目标会算出同一个指纹，其中一个人会拿到另一个人选的作品。
    const first = pickWork(createEvent({ msg: '1', group_id: 20001, user_id: 1, message_id: 'dy-pick-a' }))
    const second = pickWork(createEvent({ msg: '1', group_id: 20001, user_id: 2, message_id: 'dy-pick-b' }))

    try {
      await vi.waitFor(() => expect(douyinResourcesMock).toHaveBeenCalledTimes(2))
      expect(submittedIdentities.map(identity => identity.target)).toEqual([
        { type: 'work-id', value: '111' },
        { type: 'work-id', value: '333' }
      ])
      const [firstFingerprint, secondFingerprint] = fingerprintsOf(submittedIdentities)
      expect(firstFingerprint).not.toBe(secondFingerprint)
    } finally {
      gate.resolve(parseSucceeded())
    }

    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    // 表情回应是走协调器之后新拿到的能力；解析统计是原来就有、不能丢的。
    // 第 4 个参数只判「有」：本文件跑真实时钟，durationMs 不可复现，形态与耗时的口径由 tools.test.ts 钉住。
    expect(reactionStates.get('dy-pick-a')).toEqual(['queued', 'processing', 'succeeded'])
    expect(reactionStates.get('dy-pick-b')).toEqual(['queued', 'processing', 'succeeded'])
    expect(recordParseMock).toHaveBeenCalledWith('20001', '1', 'douyin', expect.any(Object))
    expect(recordParseMock).toHaveBeenCalledWith('20001', '2', 'douyin', expect.any(Object))
  })

  it('同一个作品的重复提交只跑一遍 handler', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    await primeDouyinSelection(
      tools,
      createEvent({ msg: 'https://www.douyin.com/user/ccc', group_id: 20002, user_id: 5, message_id: 'dy-prime-dedup' }),
      ['555', '666']
    )

    submittedIdentities.length = 0
    reactionStates.clear()
    douyinResourcesMock.mockClear()
    const gate = createDeferred<ParseAttempt<unknown>>()
    douyinResourcesMock.mockImplementation(async () => await gate.promise)

    // kkkSelection 命中后会 finish 掉上下文，所以第二次点击走不到协调器；
    // 这里直接用同一个显式目标再提交一次，验证去重是按真实 aweme_id 生效的。
    const winner = pickWork(createEvent({ msg: '2', group_id: 20002, user_id: 5, message_id: 'dy-winner' }))
    const duplicateHandler = vi.fn(async () => parseSucceeded())
    let duplicate: Promise<boolean> | undefined
    try {
      await vi.waitFor(() => expect(douyinResourcesMock).toHaveBeenCalledTimes(1))
      duplicate = tools.runCoordinatedParse(
        createEvent({ msg: '2', group_id: 20002, user_id: 5, message_id: 'dy-duplicate' }),
        'douyin',
        '抖音主页作品选择解析',
        duplicateHandler,
        { type: 'work-id', value: '666' }
      )
      await Promise.resolve()

      expect(duplicateHandler).not.toHaveBeenCalled()
      expect(douyinResourcesMock).toHaveBeenCalledTimes(1)
      expect(submittedIdentities).toHaveLength(2)
      const [winnerFingerprint, duplicateFingerprint] = fingerprintsOf(submittedIdentities)
      expect(winnerFingerprint).toBe(duplicateFingerprint)
      expect(reactionStates.get('dy-winner')).toEqual(['queued', 'processing'])
      expect(reactionStates.get('dy-duplicate')).toBeUndefined()
    } finally {
      gate.resolve(parseSucceeded())
    }

    await expect(Promise.all([winner, duplicate])).resolves.toEqual([true, true])
  })

  it('主页回序号：交给协调器的业务名是「抖音主页作品选择解析」', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    await primeDouyinSelection(
      tools,
      createEvent({ msg: 'https://www.douyin.com/user/ddd', group_id: 20003, user_id: 6, message_id: 'dy-prime-name' }),
      ['777', '888']
    )
    wrapWithErrorHandlerMock.mockClear()
    douyinResourcesMock.mockResolvedValueOnce(parseSucceeded())

    await expect(pickWork(createEvent({ msg: '2', group_id: 20003, user_id: 6, message_id: 'dy-pick-name' }))).resolves.toBe(true)

    expect(wrapWithErrorHandlerMock).toHaveBeenCalledOnce()
    expect(wrapWithErrorHandlerMock.mock.calls[0]?.[1]).toMatchObject({ businessName: '抖音主页作品选择解析', platform: 'douyin' })
    expect(douyinResourcesMock).toHaveBeenLastCalledWith({ type: 'one_work', aweme_id: '888' }, submittedContexts.at(-1))
    expect(submittedContexts.at(-1)?.signal).not.toBe(submittedContexts[0]?.signal)
  })
})

describe('kkkTools 指纹构造失败不再静默', () => {
  /*
    显式目标落到 `{ type: 'work-id', value: '' }` 时，normalizeTarget 的非空校验会在
    指纹构造里抛 TypeError。以前它掉进 runCoordinatedParse 末尾那个「吞掉业务异常」的
    catch 里，表现成解析静默跳过、连一行日志都没有。
  */
  it('显式目标为空时记一条 error 日志，且不进并发队列、不跑 handler', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const handler = vi.fn(async () => parseSucceeded())

    await expect(tools.runCoordinatedParse(
      createEvent({ msg: 'BV1xx411c7mD', group_id: 30001, user_id: 7, message_id: 'blank-target' }),
      'bilibili',
      'B站视频解析',
      handler,
      { type: 'work-id', value: '' }
    )).resolves.toBe(true)

    // 没进队列：submit 一次都没被调用，所以也不占并发额度、不产生表情回应。
    expect(submittedIdentities).toHaveLength(0)
    expect(reactionStates.get('blank-target')).toBeUndefined()
    // 更重要的是 handler 根本没跑 —— 校验前移到了进队列之前。
    expect(handler).not.toHaveBeenCalled()

    // 唯一的排查线索必须真的留下来，而且带上平台和业务名。
    expect(errorMock()).toHaveBeenCalledTimes(1)
    const [message, cause] = errorMock().mock.calls[0] as [string, unknown]
    expect(message).toContain('bilibili')
    expect(message).toContain('B站视频解析')
    expect(cause).toBeInstanceOf(TypeError)
  })

  it('e.msg 为空时没有链接可派发：交还宿主，不进队列也不记日志', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>

    await expect(
      tools.bilibili(createEvent({ msg: '', group_id: 30001, user_id: 7, message_id: 'blank-msg' }))
    ).resolves.toBe(false)

    expect(submittedIdentities).toHaveLength(0)
    expect(reactionStates.get('blank-msg')).toBeUndefined()
    expect(getBilibiliIdMock).not.toHaveBeenCalled()
    expect(errorMock()).not.toHaveBeenCalled()
    expect(warnMock()).not.toHaveBeenCalled()
  })

  it('目标正常时不会误报，照旧进队列并跑 handler', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    getBilibiliIdMock.mockResolvedValue(parseSucceeded({ type: 'one_video', bvid: 'BV1xx411c7mD' }))
    bilibiliResourcesMock.mockResolvedValue(parseSucceeded())

    await expect(
      tools.bilibili(createEvent({ msg: 'BV1xx411c7mD', group_id: 30002, user_id: 8, message_id: 'ok-msg' }))
    ).resolves.toBe(true)

    expect(submittedIdentities).toHaveLength(1)
    expect(bilibiliResourcesMock).toHaveBeenCalledTimes(1)
    // 只断言「没报指纹构造失败」，不断言「一条 error 都没有」：
    // 正常路径上别处（统计落库等）也可能记 error，那与本用例无关，
    // 用全局计数会让这条测试因为无关改动而脆断。
    const fingerprintErrors = errorMock().mock.calls
      .filter(call => String(call[0]).includes('解析指纹构造失败'))
    expect(fingerprintErrors).toHaveLength(0)
  })
})

/**
 * 派发器的两层去重与排队配额。
 *
 * 本文件用的是真的 ParseScheduler：concurrency 取 configMock 的 2，maxQueued 10、
 * maxQueuedPerOwner 3 是调度器默认值。提交在 dispatchLinks 的循环里同步发生
 * （submit 在第一个 await 之前），所以一条消息里的多条链接谁先进队列是确定的，
 * 下面那两条配额用例才不用靠时序去凑。
 */
describe('kkkTools 链接派发的去重与配额', () => {
  const createQuotaEvent = (
    msg: string,
    userId: number,
    messageId: string,
    groupId = 60001
  ): { event: never, reply: ReturnType<typeof vi.fn> } => {
    const reply = vi.fn()
    return { event: { msg, user_id: userId, group_id: groupId, message_id: messageId, reply } as never, reply }
  }

  it.each([
    { slots: 2, links: '不同链接', secondId: 'raw-b' },
    { slots: 2, links: '同一链接', secondId: 'raw-a' },
    { slots: 1, links: '不同链接', secondId: 'raw-b' },
    { slots: 1, links: '同一链接', secondId: 'raw-a' }
  ])('两群发$links、全局 $slots 槽：B 群按可用槽进入，两群各回一次', async ({ slots, secondId }) => {
    const base = 'https://aweme.snssdk.com/aweme/v1/play/?video_id='
    const first = createQuotaEvent(`${base}raw-a`, 61, 'group-a', 60001)
    const second = createQuotaEvent(`看看 ${base}${secondId}`, 61, 'group-b', 60002)
    const releaseFirst = createDeferred<void>()
    const entered: number[] = []
    downloadVideoMock.mockImplementation(async (event, video) => {
      entered.push(event.group_id)
      if (event.group_id === 60001) await releaseFirst.promise
      await event.reply(video.video_url)
    })

    const original = configMock.app
    configMock.app = { ...original, parseConcurrency: slots }
    const KkkTools = kkkTools
    const firstRun = Object.assign(new KkkTools(), { e: first.event }).douyin(first.event)
    let secondRun: Promise<boolean> | undefined
    try {
      await vi.waitFor(() => expect(entered).toEqual([60001]))
      secondRun = Object.assign(new KkkTools(), { e: second.event }).douyin(second.event)
      if (slots === 2) {
        await vi.waitFor(() => expect(second.reply).toHaveBeenCalledExactlyOnceWith(`${base}${secondId}`))
        expect(entered).toEqual([60001, 60002])
      } else {
        expect(getParseCoordinatorSnapshot()).toMatchObject({ running: 1, queued: 1 })
        expect(entered).toEqual([60001])
        expect(second.reply).not.toHaveBeenCalled()
      }
      expect(first.reply).not.toHaveBeenCalled()
    } finally {
      releaseFirst.resolve()
      await Promise.allSettled([firstRun, secondRun])
      configMock.app = original
      downloadVideoMock.mockReset()
    }

    await expect(Promise.all([firstRun, secondRun])).resolves.toEqual([true, true])
    expect(entered).toEqual([60001, 60002])
    expect(first.reply).toHaveBeenCalledExactlyOnceWith(`${base}raw-a`)
    expect(second.reply).toHaveBeenCalledExactlyOnceWith(`${base}${secondId}`)
    if (slots === 1) expect(first.reply).toHaveBeenCalledBefore(second.reply)
  })

  it('同一条消息里逐字相同的链接只入口一次', async () => {
    douyinResourcesMock.mockResolvedValue(parseSucceeded())
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const link = 'https://www.douyin.com/video/7345'
    const { event, reply } = createQuotaEvent(`${link} 再来一次 ${link}`, 61, 'same-text')

    await expect(tools.douyin(event)).resolves.toBe(true)

    // 第二条压根没进协调器：同文本去重发生在派发器里，不占指纹表也不占队列。
    expect(submittedIdentities).toHaveLength(1)
    expect(douyinResourcesMock).toHaveBeenCalledTimes(1)
    expect(reply).not.toHaveBeenCalled()
  })

  it('文本不同但规范化后同一个作品：提交两次、只跑一遍解析', async () => {
    const gate = createDeferred<ParseAttempt<unknown>>()
    douyinResourcesMock.mockImplementation(async () => await gate.promise)
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const { event } = createQuotaEvent(
      'https://www.douyin.com/video/7345?b=2&a=1#share 和 https://www.douyin.com/video/7345?a=1&b=2',
      62,
      'same-identity'
    )

    const dispatched = tools.douyin(event)
    try {
      await vi.waitFor(() => expect(douyinResourcesMock).toHaveBeenCalledTimes(1))
      expect(submittedIdentities).toHaveLength(2)
      const [first, second] = fingerprintsOf(submittedIdentities)
      expect(first).toBe(second)
      expect(douyinResourcesMock).toHaveBeenCalledTimes(1)
    } finally {
      gate.resolve(parseSucceeded())
    }

    await expect(dispatched).resolves.toBe(true)
    expect(getDouyinIdMock).toHaveBeenCalledTimes(1)
  })

  it('每条链接都带上发消息的人做 owner，提交顺序等于链接在正文里的顺序', async () => {
    douyinResourcesMock.mockResolvedValue(parseSucceeded())
    bilibiliResourcesMock.mockResolvedValue(parseSucceeded())
    getBilibiliIdMock.mockResolvedValue(parseSucceeded({ type: 'one_video', bvid: 'BV1xx411c7mD' }))
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const { event } = createQuotaEvent(
      '先 https://www.bilibili.com/video/BV1xx411c7mD 再 https://www.douyin.com/video/7345',
      63,
      'owner-order'
    )

    await expect(tools.bilibili(event)).resolves.toBe(true)

    expect(submittedIdentities.map(identity => identity.platform)).toEqual(['bilibili', 'douyin'])
    // owner 只进排队配额、不进指纹，所以它必须是人而不是链接。
    expect(submittedIdentities.map(identity => identity.owner)).toEqual([63, 63])
  })

  it('同一个人一次发 6 条链接：第 6 条被每人上限拒掉，只回一句提示', async () => {
    douyinResourcesMock.mockResolvedValue(parseSucceeded())
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const links = Array.from({ length: 6 }, (_, index) => `https://www.douyin.com/video/71${index}`)
    const { event, reply } = createQuotaEvent(links.join(' '), 64, 'owner-quota')

    await expect(tools.douyin(event)).resolves.toBe(true)

    // 并发 2 先跑掉两条，队列里攒满 3 条就到每人上限，第 6 条同步被拒。
    expect(submittedIdentities).toHaveLength(6)
    expect(douyinResourcesMock).toHaveBeenCalledTimes(5)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('你排队中的解析已达上限（3 条），请等前面的解析完成后再发')
    // 被拒的那条不亮表情、不记统计：这两件事都发生在任务体里，而它根本没进队列。
    const states = reactionStates.get('owner-quota') ?? []
    expect(states.filter(state => state === 'queued')).toHaveLength(5)
    expect(states.filter(state => state === 'succeeded')).toHaveLength(5)
    expect(recordParseMock).toHaveBeenCalledTimes(5)
  })

  it('积压到全局上限时那条链接被拒并回一句队列已满', async () => {
    douyinResourcesMock.mockResolvedValue(parseSucceeded())
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    // 每人一条、各自不同的人：不这么写会先撞上每人 3 条的上限，全局那道闸门永远测不到。
    const entries = Array.from({ length: 13 }, (_, index) =>
      createQuotaEvent(`https://www.douyin.com/video/72${index}`, 200 + index, `global-quota-${index}`))

    // 不 await：13 次派发要在同一个同步回合里提交完，才会真的把队列堆到 10。
    const dispatched = entries.map(entry => tools.douyin(entry.event))
    await expect(Promise.all(dispatched)).resolves.toEqual(Array.from({ length: 13 }, () => true))

    expect(submittedIdentities).toHaveLength(13)
    expect(douyinResourcesMock).toHaveBeenCalledTimes(12)
    const rejected = entries[12] as { reply: ReturnType<typeof vi.fn> }
    expect(rejected.reply).toHaveBeenCalledTimes(1)
    expect(rejected.reply).toHaveBeenCalledWith('解析队列已满（最多排队 10 条），请稍后再发')
    for (const entry of entries.slice(0, 12)) expect(entry.reply).not.toHaveBeenCalled()
    expect(reactionStates.get('global-quota-12')).toBeUndefined()
  })
})

describe('诊断卡能读到解析队列', () => {
  /*
    协调器实例是本文件模块级的 const，而诊断卡在 utils 层、引不到 apps，
    所以靠 tools.ts 主动登记一次。这条链路没有类型约束：哪天那行登记被删掉，
    编译、lint、别的测试全都照过，只有 `#kkk版本` 那一格悄悄变成「未初始化」。
    这里读的是真实的登记结果（本文件已经 import 过真的 tools.ts）。
  */
  it('tools.ts 加载之后快照就能读到，并发上限跟着配置', () => {
    const snapshot = getParseCoordinatorSnapshot()

    expect(snapshot).toBeDefined()
    expect(snapshot?.concurrency).toBe(configMock.app.parseConcurrency)
  })

  it('加载之后改 parseConcurrency，不重新 import 快照也跟着变', () => {
    const original = configMock.app
    try {
      // 换整个对象而不就地改字段：就地改的话把 Config.app 提到模块顶层也照样通过
      configMock.app = { ...original, parseConcurrency: 5 }
      expect(getParseCoordinatorSnapshot()?.concurrency).toBe(5)

      // 用户把它改成 0 这类非法值时退回默认 2，而不是让解析链抛错
      configMock.app = { ...original, parseConcurrency: 0 }
      expect(getParseCoordinatorSnapshot()?.concurrency).toBe(2)
    } finally {
      configMock.app = original
    }
  })

  it('队列跑起来时快照里的数字跟着动', async () => {
    const gate = createDeferred<ParseAttempt<unknown>>()
    douyinResourcesMock.mockImplementation(async () => await gate.promise)
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>

    const parsing = tools.douyin(createEvent({
      msg: 'https://www.douyin.com/video/7345',
      group_id: 40001,
      user_id: 9,
      message_id: 'snapshot-running'
    }))
    try {
      await vi.waitFor(() => expect(douyinResourcesMock).toHaveBeenCalledTimes(1))
      expect(getParseCoordinatorSnapshot()?.running).toBe(1)
    } finally {
      gate.resolve(parseSucceeded())
    }
    await parsing

    expect(getParseCoordinatorSnapshot()?.running).toBe(0)
    expect(getParseCoordinatorSnapshot()?.pending).toBe(0)
  })
})

/**
 * 录直播的指纹必须和「解析同一个直播间」分开。
 *
 * `runCoordinatedParse` 缺省会从 `e.msg` 反推目标，而 `#kkk录直播 <直播间链接>` 的
 * 正文里就带着那条链接 —— 反推出来的 `{ type: 'url', value: 链接 }` 和用户直接发链接
 * 那一次**逐字节相同**。同群先后发出这两条时，后发的会被判成重复、直接拿走前一个的
 * 结果：用户发了录制命令，收到的是一张直播卡片，而且录制从来没发生过。
 * 所以那个显式的 work-id 目标不是「顺手加的」，是这条命令能工作的前提。
 */
describe('kkkTools 录直播的指纹隔离', () => {
  const LIVE_URL = 'https://live.douyin.com/26139686'

  it('录制和普通解析同一个直播间算出不同指纹，两件事各跑一次', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    getDouyinIdMock.mockResolvedValue(parseSucceeded({ type: 'live_room_detail', room_id: '26139686' }))
    recordLiveRoomMock.mockImplementation(async () => true)

    // 先把普通解析卡在 handler 里、让它的指纹留在 pending 表上，
    // 这样「录制会不会被它去重掉」才真的被测到 —— 串行跑是测不出去重的。
    const gate = createDeferred<ParseAttempt<unknown>>()
    douyinResourcesMock.mockImplementation(async () => await gate.promise)

    const parsing = tools.douyin(createEvent({
      msg: LIVE_URL, group_id: 50001, user_id: 1, message_id: 'live-parse'
    }))
    let recording: Promise<boolean> | undefined
    try {
      await vi.waitFor(() => expect(douyinResourcesMock).toHaveBeenCalledTimes(1))

      recording = tools.recordLive(createEvent({
        msg: `#kkk录直播 ${LIVE_URL}`, group_id: 50001, user_id: 1, message_id: 'live-record'
      }))
      await vi.waitFor(() => expect(recordLiveRoomMock).toHaveBeenCalledTimes(1))

      expect(submittedIdentities).toHaveLength(2)
      const [parseFingerprint, recordFingerprint] = fingerprintsOf(submittedIdentities)
      expect(parseFingerprint).not.toBe(recordFingerprint)
      expect(submittedIdentities[0]?.target).toEqual({ type: 'url', value: LIVE_URL })
      expect(submittedIdentities[1]?.target).toEqual({
        type: 'work-id',
        value: `live-record|douyin|${LIVE_URL}`
      })
      // 两条消息各自拿到表情回应；被去重的那一方是没有回应的（见上面几组用例）
      expect(reactionStates.get('live-parse')).toEqual(['queued', 'processing'])
      await vi.waitFor(() => expect(reactionStates.get('live-record')).toEqual(['queued', 'processing', 'succeeded']))
    } finally {
      gate.resolve(parseSucceeded())
    }

    await expect(Promise.all([parsing, recording])).resolves.toEqual([true, true])
  })

  it('平台编进目标：同一条链接分派到两个平台时不会互相去重', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    recordLiveRoomMock.mockImplementation(async () => true)

    await expect(tools.recordLive(createEvent({
      msg: `#kkk录直播 ${LIVE_URL}`, group_id: 50002, user_id: 2, message_id: 'plat-dy'
    }))).resolves.toBe(true)
    await expect(tools.recordLive(createEvent({
      msg: '#kkk录直播 https://live.bilibili.com/1017', group_id: 50002, user_id: 2, message_id: 'plat-bili'
    }))).resolves.toBe(true)

    expect(submittedIdentities.map(identity => identity.platform)).toEqual(['douyin', 'bilibili'])
    expect(submittedIdentities.map(identity => identity.target.value)).toEqual([
      `live-record|douyin|${LIVE_URL}`,
      'live-record|bilibili|https://live.bilibili.com/1017'
    ])
    const [douyinFingerprint, bilibiliFingerprint] = fingerprintsOf(submittedIdentities)
    expect(douyinFingerprint).not.toBe(bilibiliFingerprint)
  })

  it('同群并发两次录同一个直播间只录一遍', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    const gate = createDeferred<boolean>()
    recordLiveRoomMock.mockImplementation(async () => await gate.promise)

    const winner = tools.recordLive(createEvent({
      msg: `#kkk录直播 ${LIVE_URL}`, group_id: 50003, user_id: 3, message_id: 'rec-winner'
    }))
    let duplicate: Promise<boolean> | undefined
    try {
      await vi.waitFor(() => expect(recordLiveRoomMock).toHaveBeenCalledTimes(1))
      duplicate = tools.recordLive(createEvent({
        msg: `#kkk录直播 ${LIVE_URL}`, group_id: 50003, user_id: 4, message_id: 'rec-duplicate'
      }))
      await Promise.resolve()

      // 一场直播录两遍是纯浪费：占一个并发位、拉两份同样的流、发两个同样的文件
      expect(recordLiveRoomMock).toHaveBeenCalledTimes(1)
      const [winnerFingerprint, duplicateFingerprint] = fingerprintsOf(submittedIdentities)
      expect(winnerFingerprint).toBe(duplicateFingerprint)
      expect(reactionStates.get('rec-duplicate')).toBeUndefined()
    } finally {
      gate.resolve(true)
    }

    await expect(Promise.all([winner, duplicate])).resolves.toEqual([true, true])
  })

  it('私聊和群聊各算一次，作用域仍由协调器统一推导', async () => {
    const tools = Reflect.construct(kkkTools, []) as InstanceType<typeof kkkTools>
    recordLiveRoomMock.mockImplementation(async () => true)

    await tools.recordLive(createEvent({
      msg: `#kkk录直播 ${LIVE_URL}`, group_id: 50004, user_id: 5, message_id: 'scope-g'
    }))
    await tools.recordLive(createEvent({
      msg: `#kkk录直播 ${LIVE_URL}`, user_id: 5, message_id: 'scope-p'
    }))

    expect(submittedIdentities.map(identity => identity.scope)).toEqual([
      { type: 'group', id: '50004' },
      { type: 'private', id: '5' }
    ])
    expect(submittedIdentities[0]?.target).toEqual(submittedIdentities[1]?.target)
    const [groupFingerprint, privateFingerprint] = fingerprintsOf(submittedIdentities)
    expect(groupFingerprint).not.toBe(privateFingerprint)
    expect(recordLiveRoomMock).toHaveBeenCalledTimes(2)
  })
})
