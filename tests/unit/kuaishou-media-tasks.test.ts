import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'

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
  request: {} as Record<string, unknown>,
  upload: {} as Record<string, unknown>
}))

const removeVideoMock = vi.hoisted(() => vi.fn())
const streamTarget = vi.hoisted(() => ({ filepath: 'q8-v-kuaishou.mp4' }))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: { BotName: 'TRSS-Yunzai' } }))
vi.mock('../../src/module/utils/ErrorHandler/adapter', () => ({ resolveBotAdapter: () => 'ICQQ' }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { video: 'q8-v-video' },
    registerVideoPreview: () => undefined,
    removeFile: removeVideoMock
  }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    getHeaders = getHeadersMock
    async downloadStream () { return { filepath: streamTarget.filepath, totalBytes: 1048576 } }
  }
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
vi.mock('../../src/module/utils/render/Render', () => ({ Render: renderMock }))
vi.mock('../../src/module/utils/host/upload', () => ({ downloadVideo: downloadVideoMock }))
vi.mock('../../src/module/utils/primitives/send-result', () => ({ wasMessageSent: wasMessageSentStub }))

vi.mock('../../src/module/platform/kuaishou/parse/comments', () => ({
  default: commentsMock
}))

// 评论与表情两跳换成替身：这份用例验的是支线之间的隔离，不是 amagi 的取数管线
vi.mock('../../src/module/platform/kuaishou/parse/getdata', () => ({
  fetchKuaishouWorkComments: fetchCommentsMock,
  fetchKuaishouEmojiList: fetchEmojiMock
}))

/*
  MediaTasks 只包一层探针、不换实现：并发编排和「作用域外上报是空操作」正是被验的东西，
  桩掉 runMediaTasks 这份用例就只在验自己写的假货了。探针只为看清调用点传了什么超时预算。
*/
const runMediaTasksSpy = vi.hoisted(() => vi.fn())
const commentObservation = vi.hoisted(() => ({
  signal: undefined as AbortSignal | undefined,
  settled: undefined as Promise<PromiseSettledResult<void>> | undefined
}))

vi.mock('../../src/module/utils/parse/media-tasks', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/module/utils/parse/media-tasks')>()
  return {
    ...actual,
    runMediaTasks: (tasks: Parameters<typeof actual.runMediaTasks>[0], options?: Parameters<typeof actual.runMediaTasks>[1]) => {
      runMediaTasksSpy(tasks, options)
      const comment = tasks.comment
      return actual.runMediaTasks({
        ...tasks,
        comment: comment
          ? function (signal, deadlineAt) {
            if (typeof comment !== 'function') throw new TypeError('评论探针要求可调用任务')
            const execution = comment(signal, deadlineAt)
            commentObservation.signal = signal
            commentObservation.settled = execution.then(
              (value): PromiseSettledResult<void> => ({ status: 'fulfilled', value }),
              (reason: unknown): PromiseSettledResult<void> => ({ status: 'rejected', reason })
            )
            return execution
          }
          : undefined
      }, options)
    }
  }
})

const { VIDEO_DOWNLOAD_TIMEOUT_MS } = await import('../../src/module/utils/parse/media-tasks')
const { default: KuaiShou } = await import('../../src/module/platform/kuaishou/parse/kuaishou')
const { currentRiskChallengeHandler, runWithRiskChallengeHandler } = await import('../../src/module/utils/amagi/soft-error')

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason: unknown) => void
}

const createDeferred = <T>(): Deferred<T> => {
  let resolveDeferred!: Deferred<T>['resolve']
  let rejectDeferred!: Deferred<T>['reject']
  const promise = new Promise<T>((resolve, reject) => {
    resolveDeferred = resolve
    rejectDeferred = reject
  })
  return { promise, resolve: resolveDeferred, reject: rejectDeferred }
}

const settleCommentParse = async (parseSettled: Promise<unknown>): Promise<void> => {
  await commentObservation.settled
  await parseSettled
  await Promise.allSettled([
    ...fetchCommentsMock.mock.results,
    ...fetchEmojiMock.mock.results,
    ...getHeadersMock.mock.results,
    ...renderMock.mock.results,
    ...downloadVideoMock.mock.results
  ].map(result => result.value))
  vi.useRealTimers()
}

const loggerMock = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn()
}

/** H5 `photo/info` 的响应：`result` 与 `photo` 都在顶层，直链在 `manifest` 的档位里 */
const buildVideoData = () => ({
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
        adaptationSet: [{ representation: [{ url: 'https://example.com/video.mp4', defaultSelect: true }] }]
      },
      mainMvUrls: [{ url: 'https://example.com/single-stream.mp4' }]
    }
  },
  photoId: '3x1'
})

/** H5 `photo/comment/list` 的响应：条目就在顶层 */
const emptyComments = () => ({ result: 1, rootComments: [] })

const createEvent = () => ({ reply: vi.fn().mockResolvedValue({ message_id: 1 }) })

beforeEach(() => {
  vi.clearAllMocks()
  commentObservation.signal = undefined
  commentObservation.settled = undefined
  vi.stubGlobal('logger', loggerMock)
  configMock.app = {}
  configMock.kuaishou = {}
  configMock.cookies = {}
  renderMock.mockResolvedValue(['rendered-comment-image'])
  downloadVideoMock.mockResolvedValue(true)
  commentsMock.mockReturnValue([])
  getHeadersMock.mockResolvedValue({ 'content-length': '2097152' })
  fetchCommentsMock.mockResolvedValue(emptyComments())
  fetchEmojiMock.mockResolvedValue({ data: { visionBaseEmoticons: { iconUrls: {} } } })
})

describe('KuaiShou.parse media tasks', () => {
  it('首条视频实际 reply pending 时只发送一次，并保留作业槽与文件清理', async () => {
    const { downloadVideo } = await vi.importActual<typeof import('../../src/module/utils/host/upload')>('../../src/module/utils/host/upload')
    const { ParseScheduler } = await import('../../src/module/utils/parse/ParseScheduler')
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100 })
    const pending = createDeferred<{ message_id: number }>()
    const entered = createDeferred<void>()
    const event = createEvent()
    let videos = 0
    event.reply.mockImplementation((message: unknown) => {
      if ((message as { type?: string }).type !== 'video') return Promise.resolve({ message_id: 1 })
      videos++
      entered.resolve()
      return pending.promise
    })
    vi.stubGlobal('segment', { video: (file: string) => ({ type: 'video', file }) })
    configMock.app = { removeCache: true }
    configMock.upload = { videoSendMode: 'local' }
    downloadVideoMock.mockImplementation(downloadVideo)
    const tempDir = mkdtempSync(join(tmpdir(), 'kkk-ks-media-'))
    const tempFile = join(tempDir, 'q8-v-kuaishou.mp4')
    writeFileSync(tempFile, 'mp4')
    streamTarget.filepath = tempFile
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const execution = scheduler.submit('q8-v-kuaishou-3x1', () => new KuaiShou(event).parse(buildVideoData()), 'owner-1')
    let settled = false
    const observed = execution.finally(() => { settled = true }).catch(() => undefined)
    const next = vi.fn()
    let queued: Promise<unknown> | undefined
    try {
      await entered.promise
      queued = scheduler.submit('q8-v-kuaishou-next', next, 'owner-2')
      await vi.advanceTimersByTimeAsync(1000)
      expect(videos).toBe(1)
      expect(settled).toBe(false)
      expect(next).not.toHaveBeenCalled()
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      expect(removeVideoMock).not.toHaveBeenCalled()
      pending.resolve({ message_id: 1 })
      await expect(execution).resolves.toEqual(parseSucceeded())
      await queued
      expect(videos).toBe(1)
      expect(next).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(600000)
      expect(removeVideoMock).toHaveBeenCalledExactlyOnceWith(tempFile, false, expect.objectContaining({
        dev: expect.any(BigInt),
        ino: expect.any(BigInt),
        birthtimeNs: expect.any(BigInt),
        ctimeNs: expect.any(BigInt),
        mtimeNs: expect.any(BigInt),
        size: expect.any(BigInt)
      }))
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, queued: 0 })
    } finally {
      pending.resolve({ message_id: 1 })
      await observed
      await queued
      vi.useRealTimers()
      streamTarget.filepath = 'q8-v-kuaishou.mp4'
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  /**
   * 两条支线之间没有数据依赖（评论卡只要 commentsData/emoji 表，视频下载只要 video_url）。
   * 这个闸门只在**两条都已启动**之后才放行，所以串行实现会永久卡在先跑的那条上，
   * 由下面的 1s 竞速兜底报出具名错误。
   */
  it('runs the comment card and the video download concurrently rather than serially', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const started: string[] = []
    const enter = (branch: string): void => {
      started.push(branch)
      if (started.length === 2) release()
    }

    fetchCommentsMock.mockImplementation(async () => {
      enter('comment')
      await gate
      return emptyComments()
    })
    downloadVideoMock.mockImplementation(async () => {
      enter('video')
      await gate
      return true
    })

    const event = createEvent()
    const parser = new KuaiShou(event)
    parser.headers ??= {}
    parser.headers.Accept = 'video/*'
    try {
      await expect(Promise.race([
        parser.parse(buildVideoData()),
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('parse 仍在串行：评论卡和视频下载没有同时在跑')), 1000)
        })
      ])).resolves.toEqual(parseSucceeded())
    } finally {
      release()
    }

    expect(started).toHaveLength(2)
    expect(event.reply).toHaveBeenCalledWith(['rendered-comment-image'])
    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    expect(downloadVideoMock).toHaveBeenCalledWith(event, expect.objectContaining({
      headers: {
        Accept: 'video/*',
        Referer: 'https://www.kuaishou.com/',
        Origin: 'https://www.kuaishou.com',
        Cookie: ''
      }
    }))
  })

  /**
   * 评论卡支线内部的顺序不能被打散：`VideoSize` 就是 `getHeaders()` 探回来的
   * `content-length`，把 HEAD 探测拆成第三条并发支线会让 Render 拿到还没探到的体积。
   *
   * 这条同时钉住两件事：Render 一定等 getHeaders 出结果（内部按序），
   * 而视频下载不等它（跨支线并发）。
   */
  it('keeps getHeaders ahead of Render inside the comment branch so VideoSize comes from the probe', async () => {
    const headersGate = createDeferred<Record<string, string>>()
    getHeadersMock.mockImplementation(async () => await headersGate.promise)

    const event = createEvent()
    const execution = new KuaiShou(event).parse(buildVideoData())

    // 评论卡还卡在 HEAD 探测上，视频下载已经跑完了
    await vi.waitFor(() => expect(downloadVideoMock).toHaveBeenCalledTimes(1))
    expect(renderMock).not.toHaveBeenCalled()

    headersGate.resolve({ 'content-length': '5242880' })
    await expect(execution).resolves.toEqual(parseSucceeded())

    expect(renderMock).toHaveBeenCalledWith('kuaishou/comment', expect.objectContaining({
      VideoSize: '5.00'
    }))
  })

  it('keeps downloading the video when the comment card fails, and reports it as the comment task', async () => {
    const renderError = new Error('render failed')
    renderMock.mockRejectedValueOnce(renderError)
    const event = createEvent()

    await expect(new KuaiShou(event).parse(buildVideoData())).resolves.toEqual(parseSucceeded())

    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.stringContaining('[快手] 评论图渲染与发送任务失败'),
      renderError
    )
  })

  /**
   * 这条钉的是本次修复：评论**取数**失败也只是一条支线失败。
   *
   * 原来这一跳在 `KuaishouData.GetData` 的 `Promise.all` 里，它一抖 `GetData` 就 reject、
   * `parse` 压根不会被调用 —— 视频完全不发，用户只看到一张错误卡。
   */
  it('keeps downloading the video when the comment fetch fails, and reports it as the comment task', async () => {
    const fetchError = new Error('comment fetch failed')
    fetchCommentsMock.mockRejectedValueOnce(fetchError)
    const event = createEvent()

    await expect(new KuaiShou(event).parse(buildVideoData())).resolves.toEqual(parseSucceeded())

    expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    // 取数就挂了，评论卡不该渲染、更不该发一张空卡出去
    expect(renderMock).not.toHaveBeenCalled()
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.stringContaining('[快手] 评论图渲染与发送任务失败'),
      fetchError
    )
  })

  // 探体积只喂模板上的一个字段，这一路没有候选地址可换，裸抛会连整张评论卡一起带走
  it('探体积失败时评论卡照样发出，体积按未知渲染', async () => {
    getHeadersMock.mockRejectedValueOnce(new Error('probe failed'))
    const event = createEvent()

    await expect(new KuaiShou(event).parse(buildVideoData())).resolves.toEqual(parseSucceeded())

    expect(renderMock).toHaveBeenCalledWith('kuaishou/comment', expect.objectContaining({
      VideoSize: '0.00'
    }))
    expect(event.reply).toHaveBeenCalledWith(['rendered-comment-image'])
  })

  it('表情列表不走风控验证：外层装了处理器，取表情时读到的是 undefined', async () => {
    let seen: unknown = 'not-run'
    fetchEmojiMock.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: { visionBaseEmoticons: { iconUrls: {} } } }
    })

    await runWithRiskChallengeHandler(async () => true, () => new KuaiShou(createEvent()).parse(buildVideoData()))

    expect(seen).toBeUndefined()
  })

  it('still replies with the comment card when the video download fails, and reports it as the video task', async () => {
    const downloadError = new Error('download failed')
    downloadVideoMock.mockRejectedValueOnce(downloadError)
    const event = createEvent()

    await expect(new KuaiShou(event).parse(buildVideoData())).resolves.toEqual(parseSucceeded())

    expect(event.reply).toHaveBeenCalledWith(['rendered-comment-image'])
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.stringContaining('[快手] 视频下载与发送任务失败'),
      downloadError
    )
  })

  // 两条都失败时 runMediaTasks 原样上抛，wrapWithErrorHandler 才能出错误卡片。
  it('rethrows when both branches fail so the unified error handler sees it', async () => {
    renderMock.mockRejectedValueOnce(new Error('render failed'))
    downloadVideoMock.mockRejectedValueOnce(new Error('download failed'))

    await expect(new KuaiShou(createEvent()).parse(buildVideoData()))
      .rejects.toThrow('All enabled media tasks failed')
  })

  it('starts neither branch when the video is not parseable', async () => {
    const event = createEvent()
    const payload = buildVideoData()
    payload.VideoData.result = 0

    expect(await new KuaiShou(event).parse(payload)).toEqual(parseUnresolved('快手作品状态不支持解析: 0'))

    expect(event.reply).toHaveBeenCalledWith('不支持解析的视频')
    // 早退在 fan-out 之前：评论取数、HEAD 探测、渲染、下载一个都不该启动
    expect(fetchCommentsMock).not.toHaveBeenCalled()
    expect(fetchEmojiMock).not.toHaveBeenCalled()
    expect(commentsMock).not.toHaveBeenCalled()
    expect(getHeadersMock).not.toHaveBeenCalled()
    expect(renderMock).not.toHaveBeenCalled()
    expect(downloadVideoMock).not.toHaveBeenCalled()
  })

  // 共享前置：解析提示要在两条支线之前回，不能被并发挤到卡片后面。
  it('replies with the parse tip before either branch starts', async () => {
    configMock.app.parseTip = true
    const order: string[] = []
    const event = { reply: vi.fn().mockImplementation(async (message: unknown) => { order.push(String(message)) }) }
    commentsMock.mockImplementation(() => { order.push('comment:fetch'); return [] })
    downloadVideoMock.mockImplementation(async () => { order.push('video:download'); return true })

    await new KuaiShou(event).parse(buildVideoData())

    expect(order[0]).toBe('检测到快手链接，开始解析')
  })

  /**
   * 视频下载是重支线：字节流那条路上 axios 拿的是 `timeout: 0`，压根没有壁钟上限，
   * 60s 的默认兜底装不下一条正常体积的短视频。所以**只**放宽它。
   *
   * 评论卡那条必须留在默认值上 —— 它就是取数 + 一次 HEAD + 一次渲染，
   * 跟着放宽只会让卡死的渲染多挂 9 分钟。
   */
  it('widens only the video branch budget and leaves the comment card on the guard default', async () => {
    await new KuaiShou(createEvent()).parse(buildVideoData())

    expect(runMediaTasksSpy).toHaveBeenCalledTimes(1)
    const [, options] = runMediaTasksSpy.mock.calls[0] as [unknown, { timeoutMs?: number, taskTimeoutMs?: Record<string, number> }]
    expect(options.taskTimeoutMs).toEqual({ video: VIDEO_DOWNLOAD_TIMEOUT_MS })
    // 没有全局 timeoutMs：评论卡靠「不传」落到 runWithRequestGuard 的默认 60s
    expect(options.timeoutMs).toBeUndefined()
    expect(VIDEO_DOWNLOAD_TIMEOUT_MS).toBeGreaterThan(60_000)
  })

  // 快手经 downloadVideo 上传，「已 abort 就不上传」由 download-cancel 用例钉住；这里钉的是守卫的 signal 原样交到了它手上
  it('视频支线超时：downloadVideo 收到守卫已 abort 的 signal，失败只记一条', async () => {
    let downloadSignal: unknown
    downloadVideoMock.mockImplementation(async (_event: unknown, options: { signal?: AbortSignal }) => {
      downloadSignal = options.signal
      if (!options.signal) return false
      await new Promise(resolve => options.signal!.addEventListener('abort', resolve, { once: true }))
      return false
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const execution = new KuaiShou(createEvent()).parse(buildVideoData())
      await vi.waitFor(() => expect(downloadVideoMock).toHaveBeenCalledTimes(1))
      await vi.advanceTimersByTimeAsync(VIDEO_DOWNLOAD_TIMEOUT_MS)
      await execution
    } finally {
      vi.useRealTimers()
    }

    expect(downloadSignal).toBeInstanceOf(AbortSignal)
    expect((downloadSignal as AbortSignal).aborted).toBe(true)
    expect(loggerMock.error.mock.calls.filter(([message]) => String(message).includes('[快手] 视频下载与发送任务失败'))).toHaveLength(1)
  })

  it.each([
    { stage: '评论', result: '成功' },
    { stage: '评论', result: '拒绝' },
    { stage: '表情', result: '成功' },
    { stage: '表情', result: '拒绝' }
  ])('KT1：$stage 取数截止后$result，不再整理或启动后续步骤', async ({ stage, result }) => {
    const requestGate = createDeferred<unknown>()
    const commentsPayload = { result: 1, rootComments: [{ comment_id: 'comment-1', content: '文字评论[微笑]' }] }
    const emojiPayload = { data: { visionBaseEmoticons: { iconUrls: { '[微笑]': '//example.com/smile.png' } } } }
    const lateError = new Error('late fetch failed')
    fetchCommentsMock.mockResolvedValue(commentsPayload)
    fetchEmojiMock.mockResolvedValue(emojiPayload)
    const requestMock = stage === '评论' ? fetchCommentsMock : fetchEmojiMock
    const requestPayload = stage === '评论' ? commentsPayload : emojiPayload
    requestMock.mockReturnValueOnce(requestGate.promise)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const event = createEvent()
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect.poll(
        () => [fetchCommentsMock.mock.calls.length, fetchEmojiMock.mock.calls.length, downloadVideoMock.mock.calls.length],
        { timeout: 1_000, interval: 0 }
      ).toEqual([1, 1, 1])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(commentObservation.signal?.aborted).toBe(true)
      await expect(execution).resolves.toEqual(parseSucceeded())

      if (result === '成功') requestGate.resolve(requestPayload)
      else requestGate.reject(lateError)
      expect(await commentObservation.settled).toEqual(stage === '评论' && result === '拒绝'
        ? { status: 'rejected', reason: lateError }
        : { status: 'fulfilled', value: undefined })
      expect(commentsMock).toHaveBeenCalledTimes(0)
      expect(getHeadersMock).toHaveBeenCalledTimes(0)
      expect(renderMock).toHaveBeenCalledTimes(0)
      expect(event.reply).toHaveBeenCalledTimes(0)
    } finally {
      requestGate.resolve(requestPayload)
      await settleCommentParse(parseSettled)
    }
  })

  it.each(['成功', '拒绝'])('KT2：HEAD 截止后%s，不再渲染或发送', async result => {
    const headersGate = createDeferred<Record<string, string>>()
    const lateError = new Error('late probe failed')
    getHeadersMock.mockReturnValueOnce(headersGate.promise)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const event = createEvent()
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect.poll(() => getHeadersMock.mock.calls.length, { timeout: 1_000, interval: 0 }).toBe(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(commentObservation.signal?.aborted).toBe(true)
      await expect(execution).resolves.toEqual(parseSucceeded())

      if (result === '成功') headersGate.resolve({ 'content-length': '2097152' })
      else headersGate.reject(lateError)
      expect(await commentObservation.settled).toEqual({ status: 'fulfilled', value: undefined })
      expect(renderMock).toHaveBeenCalledTimes(0)
      expect(event.reply).toHaveBeenCalledTimes(0)
      if (result === '拒绝') {
        expect(loggerMock.warn).toHaveBeenCalledTimes(1)
        expect(loggerMock.warn).toHaveBeenCalledWith('[快手] 探测视频体积失败，评论卡按未知体积渲染', lateError)
      }
    } finally {
      headersGate.resolve({ 'content-length': '2097152' })
      await settleCommentParse(parseSettled)
    }
  })

  it.each(['成功', '拒绝'])('KT3：Render 截止后%s，不再提交发送', async result => {
    const renderGate = createDeferred<string[]>()
    const lateError = new Error('late render failed')
    renderMock.mockReturnValueOnce(renderGate.promise)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const event = createEvent()
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect.poll(() => renderMock.mock.calls.length, { timeout: 1_000, interval: 0 }).toBe(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(commentObservation.signal?.aborted).toBe(true)
      await expect(execution).resolves.toEqual(parseSucceeded())

      if (result === '成功') renderGate.resolve(['rendered-comment-image'])
      else renderGate.reject(lateError)
      expect(await commentObservation.settled).toEqual(result === '成功'
        ? { status: 'fulfilled', value: undefined }
        : { status: 'rejected', reason: lateError })
      expect(event.reply).toHaveBeenCalledTimes(0)
    } finally {
      renderGate.resolve(['rendered-comment-image'])
      await settleCommentParse(parseSettled)
    }
  })

  it('KT4：59 秒取数完成，59,999ms 内收到评论回执仍成功', async () => {
    const commentsGate = createDeferred<ReturnType<typeof emptyComments>>()
    const headersGate = createDeferred<Record<string, string>>()
    fetchCommentsMock.mockReturnValueOnce(commentsGate.promise)
    getHeadersMock.mockReturnValueOnce(headersGate.promise)
    downloadVideoMock.mockResolvedValueOnce(false)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const event = createEvent()
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect.poll(() => fetchCommentsMock.mock.calls.length, { timeout: 1_000, interval: 0 }).toBe(1)
      await vi.advanceTimersByTimeAsync(59_000)
      commentsGate.resolve(emptyComments())
      await expect.poll(() => getHeadersMock.mock.calls.length, { timeout: 1_000, interval: 0 }).toBe(1)
      await vi.advanceTimersByTimeAsync(999)
      headersGate.resolve({ 'content-length': '2097152' })
      await expect(execution).resolves.toEqual(parseSucceeded())
      expect(commentObservation.signal?.aborted).toBe(false)
      expect(renderMock).toHaveBeenCalledTimes(1)
      expect(event.reply).toHaveBeenCalledTimes(1)
      expect(loggerMock.error).not.toHaveBeenCalled()
    } finally {
      commentsGate.resolve(emptyComments())
      headersGate.resolve({ 'content-length': '2097152' })
      await settleCommentParse(parseSettled)
    }
  })

  it('KT4：59 秒取数完成，60 秒定时器执行后 HEAD 返回不能续期', async () => {
    const commentsGate = createDeferred<ReturnType<typeof emptyComments>>()
    const headersGate = createDeferred<Record<string, string>>()
    fetchCommentsMock.mockReturnValueOnce(commentsGate.promise)
    getHeadersMock.mockReturnValueOnce(headersGate.promise)
    downloadVideoMock.mockResolvedValueOnce(false)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const event = createEvent()
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect.poll(() => fetchCommentsMock.mock.calls.length, { timeout: 1_000, interval: 0 }).toBe(1)
      await vi.advanceTimersByTimeAsync(59_000)
      commentsGate.resolve(emptyComments())
      await expect.poll(() => getHeadersMock.mock.calls.length, { timeout: 1_000, interval: 0 }).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(commentObservation.signal?.aborted).toBe(true)
      await expect(execution).resolves.toEqual(parseUnresolved('快手作品没有产生可发送内容'))

      headersGate.resolve({ 'content-length': '2097152' })
      await commentObservation.settled
      expect(renderMock).toHaveBeenCalledTimes(0)
      expect(event.reply).toHaveBeenCalledTimes(0)
    } finally {
      commentsGate.resolve(emptyComments())
      headersGate.resolve({ 'content-length': '2097152' })
      await settleCommentParse(parseSettled)
    }
  })

  it.each(['成功', '拒绝'])('KT5：发送截止后%s，先收原评论再让视频 false，仍无产出', async result => {
    const replyGate = createDeferred<unknown>()
    const videoGate = createDeferred<boolean>()
    const lateError = new Error('late reply failed')
    const event = createEvent()
    event.reply.mockReturnValueOnce(replyGate.promise)
    downloadVideoMock.mockReturnValueOnce(videoGate.promise)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect.poll(
        () => [event.reply.mock.calls.length, downloadVideoMock.mock.calls.length],
        { timeout: 1_000, interval: 0 }
      ).toEqual([1, 1])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(commentObservation.signal?.aborted).toBe(true)

      if (result === '成功') replyGate.resolve({ message_id: 2 })
      else replyGate.reject(lateError)
      expect(await commentObservation.settled).toEqual(result === '成功'
        ? { status: 'fulfilled', value: undefined }
        : { status: 'rejected', reason: lateError })
      videoGate.resolve(false)
      await expect(execution).resolves.toEqual(parseUnresolved('快手作品没有产生可发送内容'))
      expect(event.reply).toHaveBeenCalledTimes(1)
      expect(renderMock).toHaveBeenCalledTimes(1)
      expect(loggerMock.error).toHaveBeenCalledTimes(1)
      expect(loggerMock.error).toHaveBeenCalledWith('[快手] 评论图渲染与发送任务失败', commentObservation.signal?.reason)
    } finally {
      replyGate.resolve({ message_id: 2 })
      videoGate.resolve(false)
      await settleCommentParse(parseSettled)
    }
  })

  it.each([
    { name: '成功回执、视频 false', replyResult: { message_id: 2 }, videoSent: false, succeeded: true },
    { name: 'false 回执、视频 false', replyResult: false, videoSent: false, succeeded: false },
    { name: '错误对象回执、视频 false', replyResult: { error: [new Error('reply failed')] }, videoSent: false, succeeded: false },
    { name: 'false 回执、视频成功', replyResult: false, videoSent: true, succeeded: true },
    { name: '错误对象回执、视频成功', replyResult: { error: [new Error('reply failed')] }, videoSent: true, succeeded: true }
  ])('KT6-a：截止前 $name 按业务产出判定', async ({ replyResult, videoSent, succeeded }) => {
    const event = createEvent()
    event.reply.mockResolvedValueOnce(replyResult)
    downloadVideoMock.mockResolvedValueOnce(videoSent)
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect(execution).resolves.toEqual(succeeded ? parseSucceeded() : parseUnresolved('快手作品没有产生可发送内容'))
      expect(await commentObservation.settled).toEqual({ status: 'fulfilled', value: undefined })
      expect(event.reply).toHaveBeenCalledTimes(1)
      expect(loggerMock.error).not.toHaveBeenCalled()
    } finally {
      await settleCommentParse(parseSettled)
    }
  })

  it('KT6-a：评论超时且视频拒绝，保留 AggregateError 和原错误顺序', async () => {
    const commentsGate = createDeferred<ReturnType<typeof emptyComments>>()
    const videoError = new Error('download failed')
    fetchCommentsMock.mockReturnValueOnce(commentsGate.promise)
    downloadVideoMock.mockRejectedValueOnce(videoError)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const execution = new KuaiShou(createEvent()).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect.poll(
        () => [fetchCommentsMock.mock.calls.length, downloadVideoMock.mock.calls.length],
        { timeout: 1_000, interval: 0 }
      ).toEqual([1, 1])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(commentObservation.signal?.aborted).toBe(true)
      await expect(execution).rejects.toBeInstanceOf(AggregateError)
      await expect(execution).rejects.toMatchObject({
        message: 'All enabled media tasks failed',
        errors: [videoError, commentObservation.signal?.reason]
      })
    } finally {
      commentsGate.resolve(emptyComments())
      await settleCommentParse(parseSettled)
    }
  })

  it.each(['成功', '拒绝'])('KT6-a：评论回执迟到%s，保留及时视频成功', async result => {
    const replyGate = createDeferred<unknown>()
    const lateError = new Error('late reply failed')
    const event = createEvent()
    event.reply.mockReturnValueOnce(replyGate.promise)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect.poll(() => event.reply.mock.calls.length, { timeout: 1_000, interval: 0 }).toBe(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(commentObservation.signal?.aborted).toBe(true)
      await expect(execution).resolves.toEqual(parseSucceeded())
      if (result === '成功') replyGate.resolve({ message_id: 2 })
      else replyGate.reject(lateError)
      expect(await commentObservation.settled).toEqual(result === '成功'
        ? { status: 'fulfilled', value: undefined }
        : { status: 'rejected', reason: lateError })
      await expect(execution).resolves.toEqual(parseSucceeded())
      expect(event.reply).toHaveBeenCalledTimes(1)
    } finally {
      replyGate.resolve({ message_id: 2 })
      await settleCommentParse(parseSettled)
    }
  })

  it('KT6-b：表情在 1 秒拒绝，保留警告并发送纯文字评论卡', async () => {
    const emojiGate = createDeferred<unknown>()
    const emojiError = new Error('emoji fetch failed')
    const commentsPayload = { result: 1, rootComments: [{ comment_id: 'comment-1', content: '文字评论' }] }
    const textComments = [{ text: { nodes: [{ type: 'text', text: '文字评论' }] } }]
    configMock.kuaishou.numcomment = 3
    fetchCommentsMock.mockResolvedValueOnce(commentsPayload)
    fetchEmojiMock.mockReturnValueOnce(emojiGate.promise)
    commentsMock.mockReturnValueOnce(textComments)
    downloadVideoMock.mockResolvedValueOnce(false)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const event = createEvent()
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect.poll(
        () => [fetchCommentsMock.mock.calls.length, fetchEmojiMock.mock.calls.length],
        { timeout: 1_000, interval: 0 }
      ).toEqual([1, 1])
      await vi.advanceTimersByTimeAsync(1_000)
      emojiGate.reject(emojiError)
      await expect(execution).resolves.toEqual(parseSucceeded())
      expect(commentObservation.signal?.aborted).toBe(false)
      expect(loggerMock.warn).toHaveBeenCalledTimes(1)
      expect(loggerMock.warn).toHaveBeenCalledWith('[快手] 获取表情列表失败，降级为纯文字', emojiError)
      expect(commentsMock).toHaveBeenCalledExactlyOnceWith(commentsPayload, [], 3)
      expect(renderMock).toHaveBeenCalledExactlyOnceWith('kuaishou/comment', expect.objectContaining({
        CommentsData: textComments,
        CommentLength: 1
      }))
      expect(event.reply).toHaveBeenCalledExactlyOnceWith(['rendered-comment-image'])
    } finally {
      emojiGate.resolve({ data: { visionBaseEmoticons: { iconUrls: {} } } })
      await settleCommentParse(parseSettled)
    }
  })

  it.each([
    { name: '评论关闭', config: { comment: false } },
    { name: '评论数量为零', config: { numcomment: 0 } }
  ])('KT6-c：$name 不创建评论任务', async ({ config }) => {
    configMock.app.parseTip = false
    configMock.kuaishou = config
    const event = createEvent()
    const execution = new KuaiShou(event).parse(buildVideoData())
    const parseSettled = Promise.allSettled([execution])
    try {
      await expect(execution).resolves.toEqual(parseSucceeded())
      expect(runMediaTasksSpy).toHaveBeenCalledTimes(1)
      expect(runMediaTasksSpy.mock.calls[0]?.[0].comment).toBeUndefined()
      expect(commentObservation.settled).toBeUndefined()
      expect(fetchCommentsMock).toHaveBeenCalledTimes(0)
      expect(fetchEmojiMock).toHaveBeenCalledTimes(0)
      expect(commentsMock).toHaveBeenCalledTimes(0)
      expect(getHeadersMock).toHaveBeenCalledTimes(0)
      expect(renderMock).toHaveBeenCalledTimes(0)
      expect(event.reply).toHaveBeenCalledTimes(0)
      expect(downloadVideoMock).toHaveBeenCalledTimes(1)
    } finally {
      await settleCommentParse(parseSettled)
    }
  })
})
