import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acquireDownloadSlot, getDownloadBudgetSnapshot, resetDownloadBudget, runWithDownloadSlot, setDownloadBudgetLimitResolver } from '@/module/utils/Network/DownloadBudget'
import type { LoopVideoOptions } from '@/module/utils/media/ffmpeg'
import { RequestTimeoutError } from '@/module/utils/Network/request-guard'

/** 最小可解析 JPEG：SOI + SOF0(height=64, width=96) + EOI */
const jpegFixture = Buffer.from([
  0xff, 0xd8,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x40, 0x00, 0x60,
  0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xd9
])
const mp4Fixture = Buffer.from('fake-mp4-bytes-for-live-photo', 'utf8')

const workspace = mkdtempSync(join(tmpdir(), 'kkkkkk-livephoto-batch-'))

const configMock = vi.hoisted(() => ({
  app: {} as Record<string, unknown>,
  upload: {} as Record<string, unknown>,
  cookies: {} as Record<string, unknown>
}))

/** 下载桩的可编程钩子。测试用它控制单张图的完成时机和失败。 */
const downloads = vi.hoisted(() => ({
  /** 每次 downloadStream 的 url，按调用顺序 */
  started: [] as string[],
  /** 命中的 url 直接抛错 */
  fail: new Set<string>(),
  /** 命中的 url 先写半截字节再抛错，像连接中途断开 */
  partial: new Set<string>(),
  /** 命中的 url 落盘的是非 JPEG 字节，逼实况图走 ffmpeg 转码 */
  nonJpeg: new Set<string>(),
  /** 返回前先 await 这个钩子，用来编排完成顺序或把下载卡住 */
  before: null as null | ((url: string, filepath: string, signal?: AbortSignal) => Promise<void> | void),
  paths: [] as string[],
  signals: [] as (AbortSignal | undefined)[]
}))

/** ffmpeg 桩的记录：调用顺序、收到的 BGM 上下文、并发峰值 */
const loop = vi.hoisted(() => ({
  inputs: [] as string[],
  contexts: [] as unknown[],
  /** 每次转码收到的 signal，用来确认超时守卫的 abort 真能传到子进程 */
  signals: [] as unknown[],
  concurrent: 0,
  maxConcurrent: 0,
  /** 是否让每次调用都产出一个新的 context（模拟 continuous 模式的链） */
  chainContext: false,
  /** 每次转码开始时的钩子，用来在批次中途 abort */
  onCall: null as null | ((index: number) => void),
  /** 为 true 时先写半截产物再抛错，像超时 abort 杀掉了 ffmpeg */
  failWritingPartial: false,
  before: null as null | ((options: LoopVideoOptions) => Promise<void>),
  killSignals: [] as unknown[]
}))

const ffmpegMock = vi.hoisted(() => vi.fn())
const removeFileMock = vi.hoisted(() => vi.fn())

vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    private readonly filepath: string
    private readonly url: string
    private readonly signal?: AbortSignal

    constructor (options: { url: string, filepath: string, signal?: AbortSignal }) {
      this.url = options.url
      this.filepath = options.filepath
      this.signal = options.signal
    }

    async downloadStream (): Promise<{ filepath: string, totalBytes: number }> {
      downloads.started.push(this.url)
      downloads.paths.push(this.filepath)
      downloads.signals.push(this.signal)
      if (downloads.before) await downloads.before(this.url, this.filepath, this.signal)
      if (downloads.fail.has(this.url)) throw new Error(`下载失败: ${this.url}`)
      if (downloads.partial.has(this.url)) {
        mkdirSync(dirname(this.filepath), { recursive: true })
        writeFileSync(this.filepath, 'half')
        throw new Error(`下载中断: ${this.url}`)
      }
      const payload = downloads.nonJpeg.has(this.url)
        ? Buffer.from('not-a-jpeg')
        : this.url.includes('/live-') ? mp4Fixture : jpegFixture
      mkdirSync(dirname(this.filepath), { recursive: true })
      writeFileSync(this.filepath, payload)
      return { filepath: this.filepath, totalBytes: payload.length }
    }
  }
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    mkdir: async (directory: string) => {
      mkdirSync(directory, { recursive: true })
      return true
    },
    tempDri: {
      images: join(workspace, 'images'),
      video: join(workspace, 'video')
    },
    removeFile: removeFileMock
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))

vi.mock('../../src/module/utils/media/ffmpeg', () => ({
  ffmpeg: ffmpegMock,
  loopVideoWithTransition: async (options: LoopVideoOptions) => {
    if (loop.failWritingPartial) {
      writeFileSync(options.outputPath, 'half')
      throw new Error('The operation was aborted')
    }
    loop.inputs.push(options.inputPath)
    loop.contexts.push(options.context)
    loop.signals.push(options.signal)
    loop.killSignals.push(options.killSignal)
    loop.onCall?.(loop.inputs.length - 1)
    loop.concurrent += 1
    loop.maxConcurrent = Math.max(loop.maxConcurrent, loop.concurrent)
    // 让出一个 tick：并发跑的话这里就会互相重叠，maxConcurrent 会大于 1
    if (loop.before) await loop.before(options)
    else await new Promise(resolve => setTimeout(resolve, 0))
    loop.concurrent -= 1
    const index = loop.contexts.length
    return {
      success: true,
      context: loop.chainContext
        ? { bgmPath: 'bgm.mp3', bgmDuration: 30, usedDuration: index }
        : undefined
    }
  }
}))

globalThis.logger = {
  warn: vi.fn(),
  debug: vi.fn(),
  mark: vi.fn(),
  error: vi.fn(),
  info: vi.fn()
} as unknown as typeof logger

globalThis.segment = {
  image: (file: string) => ({ type: 'image', file }),
  video: (file: string) => ({ type: 'video', file })
} as unknown as typeof segment

const { buildLivePhotoMessagesBatch } = await import('../../src/module/platform/common/live-photo')

interface StubMessage {
  type: string
  file: string
}

const staticUrl = (index: number): string => `https://example.com/static-${index}.jpg`
const liveVideoUrl = (index: number): string => `https://example.com/live-${index}.mp4`

const liveItems = (count: number): Array<{ staticUrl: string, liveVideoUrl: string }> => (
  Array.from({ length: count }, (_, index) => ({
    staticUrl: staticUrl(index),
    liveVideoUrl: liveVideoUrl(index)
  }))
)

/** 从 url 里取回图片序号，用来编排「后面的图先下完」 */
const indexOfUrl = (url: string): number => Number(url.match(/-(\d+)\./)?.[1] ?? 0)

/**
 * 从 ffmpeg 输入路径里取回图片序号。
 * 临时文件名是 `<platform>_live_src_<时间戳>_<随机>_<序号>.mp4`，序号在末尾。
 */
const indexOfSourcePath = (filepath: string): number => Number(filepath.match(/_(\d+)\.mp4$/)?.[1] ?? Number.NaN)

/** 实况图产物的文件名以 `_<序号>.jpg` 结尾，用它验证消息真的属于第几张图 */
const imageIndexOf = (messages: unknown[]): number | undefined => {
  const image = (messages as StubMessage[]).find(message => message.type === 'image')
  return image === undefined ? Number.NaN : Number(image.file.match(/_(\d+)\.jpg$/)?.[1])
}

const settle = async (ms = 5): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, ms))
}

beforeEach(() => {
  configMock.app = { livePhotoMode: 'video_and_livephoto', livePhotoSystem: 'google' }
  configMock.upload = {}
  configMock.cookies = {}
  downloads.started = []
  downloads.fail = new Set()
  downloads.partial = new Set()
  downloads.nonJpeg = new Set()
  downloads.before = null
  downloads.paths = []
  downloads.signals = []
  ffmpegMock.mockReset()
  removeFileMock.mockReset().mockImplementation(async (filepath: string) => {
    rmSync(filepath, { force: true })
    return true
  })
  loop.failWritingPartial = false
  loop.inputs = []
  loop.contexts = []
  loop.signals = []
  loop.concurrent = 0
  loop.maxConcurrent = 0
  loop.chainContext = false
  loop.onCall = null
  loop.before = null
  loop.killSignals = []
})

describe('S2 解析实况图期限与资源', () => {
  const itemTimeoutMs = { download: 120000, compose: 300000 }

  beforeEach(() => {
    configMock.app.removeCache = true
    loop.before = async () => {}
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    resetDownloadBudget()
    setDownloadBudgetLimitResolver(() => 2)
  })

  afterEach(() => {
    vi.useRealTimers()
    resetDownloadBudget()
  })

  it.each([1, 20, 99])('T01 %s张按序串行完成，整批超过600秒不封顶', async count => {
    const entered = Array.from({ length: count }, () => Promise.withResolvers<void>())
    const exits = Array.from({ length: count }, () => Promise.withResolvers<void>())
    const peaks: number[] = []
    loop.chainContext = true
    downloads.before = () => {
      peaks.push(new Set(downloads.started.map(indexOfUrl)).size - loop.inputs.length)
    }
    loop.before = async options => {
      const index = indexOfSourcePath(options.inputPath)
      entered[index]?.resolve()
      await exits[index]?.promise
    }
    const startedAt = Date.now()
    const task = buildLivePhotoMessagesBatch(liveItems(count), {
      platform: 's2',
      windowSize: 2,
      mergeMode: 'continuous',
      itemTimeoutMs,
      signal: new AbortController().signal
    })
    try {
      for (let index = 0; index < count; index += 1) {
        expect(await Promise.race([entered[index]?.promise.then(() => 'entered'), task.then(() => 'settled', () => 'rejected')])).toBe('entered')
        await vi.advanceTimersByTimeAsync(7000)
        exits[index]?.resolve()
      }
      const result = await task
      expect(result.results.map(item => imageIndexOf(item.messages))).toEqual(Array.from({ length: count }, (_, index) => index))
      expect(result.results.every(item => item.generatedLivePhoto && !('timedOut' in item))).toBe(true)
      expect(loop.inputs.map(indexOfSourcePath)).toEqual(Array.from({ length: count }, (_, index) => index))
      expect(loop.maxConcurrent).toBe(1)
      expect(Math.max(...peaks)).toBeLessThanOrEqual(3)
      expect(result.context?.usedDuration).toBe(count)
      expect(loop.contexts).toEqual(Array.from({ length: count }, (_, index) => index === 0
        ? undefined
        : { bgmPath: 'bgm.mp3', bgmDuration: 30, usedDuration: index }))
      if (count === 99) expect(Date.now() - startedAt).toBe(693000)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      for (const exit of exits) exit.resolve()
      await Promise.allSettled([task])
    }
  })

  it.each(['排队', '传输'])('T03/T11 两素材共享120秒：视频%s退出前不补窗口、不合成', async stage => {
    const entered = Promise.withResolvers<void>()
    const exit = Promise.withResolvers<void>()
    const slots = stage === '排队' ? await Promise.all([acquireDownloadSlot(), acquireDownloadSlot()]) : []
    let videoSignal: AbortSignal | undefined
    let settled = false
    let videoPath = ''
    downloads.before = async (url, filepath, signal) => {
      if (url !== liveVideoUrl(0)) return
      videoPath = filepath
      videoSignal = signal
      writeFileSync(filepath, 'partial')
      entered.resolve()
      if (stage === '排队') await runWithDownloadSlot(async () => await exit.promise, { signal })
      else await exit.promise
    }
    const task = buildLivePhotoMessagesBatch(liveItems(2), {
      platform: 's2', windowSize: 1, itemTimeoutMs, signal: new AbortController().signal
    })
    const observed = task.finally(() => { settled = true })
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(119999)
      expect(videoSignal?.aborted).toBe(false)
      expect(existsSync(downloads.paths[0] ?? '')).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(videoSignal?.aborted).toBe(true)
      if (stage === '传输') {
        expect(settled).toBe(false)
        expect(downloads.started).toEqual([staticUrl(0), liveVideoUrl(0)])
        expect(loop.inputs).toEqual([])
        expect(existsSync(videoPath)).toBe(true)
      } else {
        expect(getDownloadBudgetSnapshot().buckets.find(bucket => bucket.bucket === 'default')?.queued).toBe(0)
      }
      exit.resolve()
      const result = await observed
      expect(result.results[0]).toEqual({ messages: [], generatedLivePhoto: false, timedOut: true })
      expect(imageIndexOf(result.results[1]?.messages ?? [])).toBe(1)
      expect(result.tempFiles.map(file => file.filepath)).toContain(videoPath)
      expect(loop.inputs.map(indexOfSourcePath)).toEqual([1])
      expect(downloads.started).toHaveLength(4)
      expect(removeFileMock).not.toHaveBeenCalled()
    } finally {
      exit.resolve()
      for (const slot of slots) slot.release()
      await Promise.allSettled([observed])
    }
  })

  it('T03 静态图占槽60秒后视频才传输，视频只剩60秒', async () => {
    const occupied = await acquireDownloadSlot()
    const staticEntered = Promise.withResolvers<void>()
    const videoEntered = Promise.withResolvers<void>()
    const staticExit = Promise.withResolvers<void>()
    const videoExit = Promise.withResolvers<void>()
    let videoSignal: AbortSignal | undefined
    downloads.before = async (url, _filepath, signal) => {
      if (indexOfUrl(url) !== 0) return
      await runWithDownloadSlot(async () => {
        if (url === staticUrl(0)) {
          staticEntered.resolve()
          await staticExit.promise
        } else {
          videoSignal = signal
          videoEntered.resolve()
          await videoExit.promise
        }
      }, { signal })
    }
    let settled = false
    const task = buildLivePhotoMessagesBatch(liveItems(2), {
      platform: 's2', windowSize: 1, itemTimeoutMs
    })
    const observed = task.finally(() => { settled = true })
    try {
      await staticEntered.promise
      expect(getDownloadBudgetSnapshot().buckets.find(bucket => bucket.bucket === 'default')?.queued).toBe(1)
      await vi.advanceTimersByTimeAsync(60000)
      staticExit.resolve()
      await videoEntered.promise
      await vi.advanceTimersByTimeAsync(59999)
      expect(videoSignal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(videoSignal?.aborted).toBe(true)
      expect(settled).toBe(false)
      expect(loop.inputs).toEqual([])
      expect(downloads.started).toHaveLength(2)
      videoExit.resolve()
      const result = await observed
      expect(result.results[0]).toEqual({ messages: [], generatedLivePhoto: false, timedOut: true })
      expect(result.results[1]?.generatedLivePhoto).toBe(true)
    } finally {
      staticExit.resolve()
      videoExit.resolve()
      occupied.release()
      await Promise.allSettled([observed])
    }
  })

  it('T04/T11 合成进入本张才起300秒，前张迟到成功不提交消息或BGM', async () => {
    const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const exits = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const sourcesReady = Promise.withResolvers<void>()
    let secondSources = 0
    const paths: string[] = []
    loop.chainContext = true
    downloads.before = url => {
      if (indexOfUrl(url) === 1 && ++secondSources === 2) sourcesReady.resolve()
    }
    loop.before = async options => {
      const index = indexOfSourcePath(options.inputPath)
      paths.push(options.outputPath)
      writeFileSync(options.outputPath, 'partial-loop')
      entered[index]?.resolve()
      await exits[index]?.promise
    }
    const task = buildLivePhotoMessagesBatch(liveItems(2), {
      platform: 's2', windowSize: 2, mergeMode: 'continuous', itemTimeoutMs, signal: new AbortController().signal
    })
    try {
      await entered[0]?.promise
      await sourcesReady.promise
      await vi.advanceTimersByTimeAsync(299999)
      expect((loop.signals[0] as AbortSignal | undefined)?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect((loop.signals[0] as AbortSignal | undefined)?.aborted).toBe(true)
      expect(loop.killSignals).toEqual(['SIGTERM'])
      await vi.advanceTimersByTimeAsync(5001)
      expect(loop.inputs).toHaveLength(1)
      expect(paths.every(filepath => existsSync(filepath))).toBe(true)
      expect(removeFileMock).not.toHaveBeenCalled()
      exits[0]?.resolve()
      await entered[1]?.promise
      expect(loop.contexts).toEqual([undefined, undefined])
      await vi.advanceTimersByTimeAsync(299999)
      expect((loop.signals[1] as AbortSignal | undefined)?.aborted).toBe(false)
      exits[1]?.resolve()
      const result = await task
      expect(result.results[0]).toEqual({ messages: [], generatedLivePhoto: false, timedOut: true })
      expect(result.results[1]?.generatedLivePhoto).toBe(true)
      expect(result.results[1]).not.toHaveProperty('timedOut')
      expect(loop.maxConcurrent).toBe(1)
    } finally {
      for (const exit of exits) exit.resolve()
      await Promise.allSettled([task])
    }
  })

  it.each([false, true])('T06 JPEG部分文件等真实退出才删除，父取消=%s', async parent => {
    configMock.app.livePhotoMode = 'livephoto_only'
    downloads.nonJpeg.add(staticUrl(0))
    const controller = new AbortController()
    const reason = new Error('JPEG父取消')
    const entered = Promise.withResolvers<void>()
    const exit = Promise.withResolvers<void>()
    const remove = vi.spyOn(fs, 'rmSync')
    let intermediate = ''
    let signal: AbortSignal | undefined
    let killSignal: unknown
    ffmpegMock.mockImplementation(async (args: string[], options?: { signal?: AbortSignal, killSignal?: unknown }) => {
      intermediate = args.at(-1) ?? ''
      signal = options?.signal
      killSignal = options?.killSignal
      writeFileSync(intermediate, 'partial-jpeg')
      entered.resolve()
      await exit.promise
      writeFileSync(intermediate, jpegFixture)
      return { status: true }
    })
    let settled = false
    const task = buildLivePhotoMessagesBatch(liveItems(2), {
      platform: 's2', windowSize: 2, itemTimeoutMs, signal: controller.signal
    })
    const observed = task.then(value => { settled = true; return { value } }, error => { settled = true; return { error } })
    try {
      await entered.promise
      expect(killSignal).toBe('SIGTERM')
      if (parent) controller.abort(reason)
      else await vi.advanceTimersByTimeAsync(300000)
      expect(signal?.aborted).toBe(true)
      await vi.advanceTimersByTimeAsync(5001)
      expect(existsSync(intermediate)).toBe(true)
      expect(remove.mock.calls.filter(([filepath]) => filepath === intermediate)).toHaveLength(0)
      expect(settled).toBe(false)
      expect(ffmpegMock).toHaveBeenCalledTimes(1)
      expect(removeFileMock).not.toHaveBeenCalled()
      exit.resolve()
      const result = await observed
      expect(existsSync(intermediate)).toBe(false)
      expect(remove.mock.calls.filter(([filepath]) => filepath === intermediate)).toHaveLength(1)
      if (parent) expect(result).toEqual({ error: reason })
      else {
        expect('value' in result).toBe(true)
        if (!('value' in result)) throw new Error('缺少批结果')
        expect(result.value.results[0]).toEqual({ messages: [], generatedLivePhoto: false, timedOut: true })
        expect(result.value.results[1]?.generatedLivePhoto).toBe(true)
      }
    } finally {
      exit.resolve()
      await observed
      remove.mockRestore()
    }
  })

  it.each([
    { stage: '两素材下载', compose: false, timeout: false, removeCache: true },
    { stage: '下载超时后等待', compose: false, timeout: true, removeCache: true },
    { stage: '串行合成', compose: true, timeout: false, removeCache: true },
    { stage: '合成超时后等待', compose: true, timeout: true, removeCache: true },
    { stage: '保留缓存', compose: true, timeout: false, removeCache: false }
  ])('T07 $stage 父取消等全部在途退出，保留父原因', async ({ compose, timeout, removeCache }) => {
    configMock.app.removeCache = removeCache
    const controller = new AbortController()
    const reason = new Error('整批父取消')
    const entered = Promise.withResolvers<void>()
    const exits = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let arrivals = 0
    let outputPath = ''
    downloads.before = async (url, filepath) => {
      if (compose && indexOfUrl(url) === 0) return
      writeFileSync(filepath, 'partial')
      arrivals += 1
      if (!compose && arrivals === 4) entered.resolve()
      await exits[indexOfUrl(url)]?.promise
    }
    if (compose) {
      loop.before = async options => {
        outputPath = options.outputPath
        writeFileSync(outputPath, 'partial')
        entered.resolve()
        await exits[0]?.promise
      }
    }
    let settled = false
    const task = buildLivePhotoMessagesBatch(liveItems(4), {
      platform: 's2', windowSize: 2, itemTimeoutMs, signal: controller.signal
    })
    const observed = task.then(value => { settled = true; return { value } }, error => { settled = true; return { error } })
    try {
      await entered.promise
      if (timeout) await vi.advanceTimersByTimeAsync(compose ? 300000 : 120000)
      controller.abort(reason)
      const started = downloads.started.length
      const composing = loop.inputs.length
      await vi.advanceTimersByTimeAsync(5001)
      expect(settled).toBe(false)
      expect(downloads.started).toHaveLength(started)
      expect(loop.inputs).toHaveLength(composing)
      expect(removeFileMock).not.toHaveBeenCalled()
      exits[0]?.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)
      expect(removeFileMock).not.toHaveBeenCalled()
      exits[1]?.resolve()
      expect(await observed).toEqual({ error: reason })
      const paths = [...downloads.paths, ...(outputPath ? [outputPath] : [])]
      expect(new Set(removeFileMock.mock.calls.map(([filepath]) => filepath))).toEqual(new Set(removeCache ? paths : []))
      expect(removeFileMock).toHaveBeenCalledTimes(removeCache ? paths.length : 0)
      expect(paths.every(filepath => existsSync(filepath) === !removeCache)).toBe(true)
      expect(downloads.started).toHaveLength(started)
      expect(loop.inputs).toHaveLength(composing)
    } finally {
      for (const exit of exits) exit.resolve()
      await observed
    }
  })

  it('T07 父取消撤掉窗口中的实际槽位等待，不启动传输或合成', async () => {
    const slots = await Promise.all([acquireDownloadSlot(), acquireDownloadSlot()])
    const entered = Promise.withResolvers<void>()
    const controller = new AbortController()
    const reason = new Error('排队父取消')
    const transfer = vi.fn()
    let arrivals = 0
    downloads.before = async (_url, _filepath, signal) => {
      const pending = runWithDownloadSlot(transfer, { signal })
      if (++arrivals === 4) entered.resolve()
      await pending
    }
    const task = buildLivePhotoMessagesBatch(liveItems(4), {
      platform: 's2', windowSize: 2, itemTimeoutMs, signal: controller.signal
    })
    const observed = task.then(value => ({ value }), error => ({ error }))
    try {
      await entered.promise
      expect(getDownloadBudgetSnapshot().buckets.find(bucket => bucket.bucket === 'default')?.queued).toBe(4)
      controller.abort(reason)
      expect(await observed).toEqual({ error: reason })
      expect(getDownloadBudgetSnapshot().buckets.find(bucket => bucket.bucket === 'default')?.queued).toBe(0)
      expect(transfer).not.toHaveBeenCalled()
      expect(loop.inputs).toEqual([])
      expect(downloads.started).toHaveLength(4)
      expect(removeFileMock).toHaveBeenCalledTimes(4)
    } finally {
      for (const slot of slots) slot.release()
      await observed
    }
  })

  it('T07 预取消不启动下载；T11 缺素材与普通失败不冒充超时', async () => {
    const controller = new AbortController()
    const reason = new Error('预取消')
    controller.abort(reason)
    await expect(buildLivePhotoMessagesBatch(liveItems(2), { itemTimeoutMs, signal: controller.signal })).rejects.toBe(reason)
    expect(downloads.started).toEqual([])
    downloads.fail.add(liveVideoUrl(1))
    const result = await buildLivePhotoMessagesBatch([{}, liveItems(2)[1] ?? {}], { itemTimeoutMs })
    expect(result.results).toEqual([
      { messages: [], generatedLivePhoto: false },
      { messages: [], generatedLivePhoto: false }
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('T11 下载内部普通超时失败不携带单项timedOut', async () => {
    downloads.before = () => { throw new RequestTimeoutError(30000) }
    const result = await buildLivePhotoMessagesBatch(liveItems(1), { itemTimeoutMs })
    expect(result.results).toEqual([{ messages: [], generatedLivePhoto: false }])
    expect(loop.inputs).toEqual([])
  })

  it('T07 未传单项期限时下载超过120秒、合成超过300秒仍保旧行为', async () => {
    const downloadEntered = Promise.withResolvers<void>()
    const downloadExit = Promise.withResolvers<void>()
    const composeEntered = Promise.withResolvers<void>()
    const composeExit = Promise.withResolvers<void>()
    const controller = new AbortController()
    downloads.before = async () => {
      downloadEntered.resolve()
      await downloadExit.promise
    }
    loop.before = async () => {
      composeEntered.resolve()
      await composeExit.promise
    }
    const task = buildLivePhotoMessagesBatch(liveItems(1), { signal: controller.signal })
    try {
      await downloadEntered.promise
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(120001)
      expect(downloads.signals).toEqual([undefined, undefined])
      downloadExit.resolve()
      await composeEntered.promise
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(300001)
      expect(loop.signals).toEqual([controller.signal])
      expect(controller.signal.aborted).toBe(false)
      composeExit.resolve()
      const result = await task
      expect(result.results[0]?.generatedLivePhoto).toBe(true)
      expect(result.results[0]).not.toHaveProperty('timedOut')
    } finally {
      downloadExit.resolve()
      composeExit.resolve()
      await Promise.allSettled([task])
    }
  })

  it('T01 受管能力位仍逐张决定视频与动态照片', async () => {
    configMock.app.livePhotoMode = 'livephoto_only'
    const result = await buildLivePhotoMessagesBatch([
      { ...liveItems(2)[0], livePhotoCapable: false },
      { ...liveItems(2)[1], livePhotoCapable: true }
    ], { itemTimeoutMs })
    expect(result.results.map(item => (item.messages as StubMessage[]).map(message => message.type))).toEqual([['video'], ['image']])
    expect(result.results.map(item => item.generatedLivePhoto)).toEqual([false, true])
  })
})

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('buildLivePhotoMessagesBatch 输出顺序', () => {
  it('下载完成顺序完全倒过来时，输出顺序依然等于输入顺序', async () => {
    const count = 5
    // 序号越大下载越快：完成顺序是 4,3,2,1,0，和输入顺序完全相反
    downloads.before = async (url: string) => {
      await settle((count - indexOfUrl(url)) * 8)
    }

    const batch = await buildLivePhotoMessagesBatch(liveItems(count), {
      platform: 'test',
      windowSize: count
    })

    expect(batch.results).toHaveLength(count)
    // 逐位对齐：第 i 个结果里的实况图必须是第 i 张图的产物
    expect(batch.results.map(result => imageIndexOf(result.messages))).toEqual([0, 1, 2, 3, 4])
    // ffmpeg 也必须按序消费，否则 continuous 模式的 BGM 链就断了
    expect(loop.inputs.map(indexOfSourcePath)).toEqual([0, 1, 2, 3, 4])
  })

  it('空条目（非实况图）占位不影响对齐', async () => {
    const batch = await buildLivePhotoMessagesBatch([
      {},
      { staticUrl: staticUrl(1), liveVideoUrl: liveVideoUrl(1) },
      {},
      { staticUrl: staticUrl(3), liveVideoUrl: liveVideoUrl(3) }
    ], { platform: 'test', windowSize: 4 })

    expect(batch.results.map(result => result.messages.length > 0)).toEqual([false, true, false, true])
    expect(imageIndexOf(batch.results[1]?.messages ?? [])).toBe(1)
    expect(imageIndexOf(batch.results[3]?.messages ?? [])).toBe(3)
    // 空条目一次网络请求都不该发
    expect(downloads.started.map(indexOfUrl).sort()).toEqual([1, 1, 3, 3])
  })

  it('能力位按图生效：livephoto_only 下不能拼动态照片的那张兜底出视频，相邻的照常出动态照片', async () => {
    configMock.app = { livePhotoMode: 'livephoto_only', livePhotoSystem: 'google' }

    const batch = await buildLivePhotoMessagesBatch([
      { staticUrl: staticUrl(0), liveVideoUrl: liveVideoUrl(0), livePhotoCapable: false },
      { staticUrl: staticUrl(1), liveVideoUrl: liveVideoUrl(1), livePhotoCapable: true },
      { staticUrl: staticUrl(2), liveVideoUrl: liveVideoUrl(2) }
    ], { platform: 'test', windowSize: 3 })

    expect(batch.results.map(result => (result.messages as StubMessage[]).map(message => message.type))).toEqual([['video'], ['image'], ['image']])
    expect(batch.results.map(result => result.generatedLivePhoto)).toEqual([false, true, true])
    // 只有兜底那张进了 ffmpeg 循环
    expect(loop.inputs.map(indexOfSourcePath)).toEqual([0])
  })

  it('能力位为 false 时 video_and_livephoto 只出视频，整批没生成动态照片就不该触发提示图', async () => {
    const batch = await buildLivePhotoMessagesBatch([
      { staticUrl: staticUrl(0), liveVideoUrl: liveVideoUrl(0), livePhotoCapable: false }
    ], { platform: 'test', windowSize: 1 })

    expect(batch.results.map(result => (result.messages as StubMessage[]).map(message => message.type))).toEqual([['video']])
    expect(batch.generatedLivePhoto).toBe(false)
  })

  it('ffmpeg 严格串行，不并发重叠', async () => {
    await buildLivePhotoMessagesBatch(liveItems(4), { platform: 'test', windowSize: 4 })
    expect(loop.maxConcurrent).toBe(1)
  })
})

describe('buildLivePhotoMessagesBatch 滑动窗口', () => {
  it('同时未消费的下载数不超过窗口，消费一张才补一张', async () => {
    const release = new Map<string, () => void>()
    downloads.before = async (url: string) => {
      await new Promise<void>(resolve => {
        release.set(url, resolve)
      })
    }

    const pending = buildLivePhotoMessagesBatch(liveItems(10), { platform: 'test', windowSize: 3 })
    await settle()

    // 窗口 3：只有前 3 张的下载被发起（每张 2 个文件 = 6 次请求）
    expect(new Set(downloads.started.map(indexOfUrl))).toEqual(new Set([0, 1, 2]))
    expect(downloads.started).toHaveLength(6)

    // 放掉第 0 张 => 它被消费，窗口空出一格，第 3 张才准进来
    release.get(staticUrl(0))?.()
    release.get(liveVideoUrl(0))?.()
    await settle()
    expect(new Set(downloads.started.map(indexOfUrl))).toEqual(new Set([0, 1, 2, 3]))

    // 收尾：把剩下的全放掉，避免悬挂的 promise
    for (let round = 0; round < 12; round += 1) {
      for (const resolve of release.values()) resolve()
      await settle()
    }
    await pending
  })

  it('磁盘峰值恒定：未消费的图片数被窗口限住，不随图集变大而增长', async () => {
    const count = 9
    const windowSize = 2
    const peaks: number[] = []
    downloads.before = () => {
      // 已开始下载的图片数 - 已经交给 ffmpeg 的图片数
      peaks.push(new Set(downloads.started.map(indexOfUrl)).size - loop.inputs.length)
    }

    await buildLivePhotoMessagesBatch(liveItems(count), { platform: 'test', windowSize })

    // 窗口里 windowSize 张 + 正在被 ffmpeg 消费的那 1 张 = 恒定上限，
    // 和图集大小无关（9 张图峰值仍是 3，而不是 9）
    expect(Math.max(...peaks)).toBeLessThanOrEqual(windowSize + 1)
    expect(Math.max(...peaks)).toBeLessThan(count)
  })

  it('不传 windowSize 时用下载额度当窗口，整批照样跑完', async () => {
    const batch = await buildLivePhotoMessagesBatch(liveItems(3), { platform: 'test' })
    expect(batch.results.map(result => imageIndexOf(result.messages))).toEqual([0, 1, 2])
  })
})

describe('buildLivePhotoMessagesBatch 单张失败', () => {
  it('单张失败只回退那一张，其余不受影响，且已落盘的那一半也进 tempFiles', async () => {
    downloads.fail = new Set([liveVideoUrl(1)])

    const batch = await buildLivePhotoMessagesBatch(liveItems(4), {
      platform: 'test',
      windowSize: 4
    })

    // 失败的那张返回空 messages —— 调用方据此回退成普通图片
    expect(batch.results[1]?.messages).toEqual([])
    expect(batch.results[1]?.generatedLivePhoto).toBe(false)
    // 其余三张照常出实况图，位置不错
    expect(batch.results.map(result => imageIndexOf(result.messages))).toEqual([0, Number.NaN, 2, 3])
    expect(batch.generatedLivePhoto).toBe(true)

    const paths = batch.tempFiles.map(file => file.filepath)
    // 视频下载失败，但静态图已经落盘了，必须被收进 tempFiles，否则临时文件泄漏
    expect(paths.some(filepath => /test_static_.*_1\.jpg$/.test(filepath))).toBe(true)
    // 成功的三张各 4 个文件（静态图 + 源视频 + 循环视频 + 实况图）；失败的那张 2 个，两个下载路径写入前就登记了
    expect(paths).toHaveLength(14)
    // 同一个文件不能被收两次，否则调用方会删两遍
    expect(new Set(paths).size).toBe(paths.length)
  })

  it('每一张都失败时整批返回空 messages，但 tempFiles 仍然收齐', async () => {
    downloads.fail = new Set([0, 1, 2].map(liveVideoUrl))

    const batch = await buildLivePhotoMessagesBatch(liveItems(3), {
      platform: 'test',
      windowSize: 3
    })

    expect(batch.results.every(result => result.messages.length === 0)).toBe(true)
    expect(batch.generatedLivePhoto).toBe(false)
    // 每张的静态图与源视频路径都在写入前登记，失败的那半也在
    expect(batch.tempFiles).toHaveLength(6)
  })

  it('下载写了一半才失败时，半截文件也在 tempFiles 里', async () => {
    downloads.partial = new Set([liveVideoUrl(0)])

    const batch = await buildLivePhotoMessagesBatch(liveItems(1), { platform: 'test', windowSize: 1 })

    const halfWritten = batch.tempFiles.map(file => file.filepath).find(filepath => /test_live_src_.*_0\.mp4$/.test(filepath))
    expect(halfWritten).toBeDefined()
    expect(existsSync(halfWritten!)).toBe(true)
  })

  it('循环视频写到一半被 abort 时，半截产物也在 tempFiles 里', async () => {
    loop.failWritingPartial = true

    const batch = await buildLivePhotoMessagesBatch(liveItems(1), { platform: 'test', windowSize: 1 })

    expect(batch.results[0]?.messages).toEqual([])
    const halfWritten = batch.tempFiles.map(file => file.filepath).find(filepath => /test_live_loop_.*_0\.mp4$/.test(filepath))
    expect(halfWritten).toBeDefined()
    expect(existsSync(halfWritten!)).toBe(true)
  })

  it('静态图转 JPEG 失败时，ffmpeg 写下的中间文件当场删掉', async () => {
    configMock.app = { livePhotoMode: 'livephoto_only', livePhotoSystem: 'google' }
    downloads.nonJpeg = new Set([staticUrl(0)])
    ffmpegMock.mockImplementation(async (args: string[]) => {
      writeFileSync(args[args.length - 1] ?? '', 'half')
      return { status: false }
    })

    const batch = await buildLivePhotoMessagesBatch(liveItems(1), { platform: 'test', windowSize: 1 })

    expect(batch.results[0]?.messages).toEqual([])
    expect(ffmpegMock).toHaveBeenCalledTimes(1)
    const images = join(workspace, 'images')
    expect(readdirSync(images).filter(name => name.startsWith('motion_'))).toEqual([])
  })
})

describe('buildLivePhotoMessagesBatch 连续 BGM 模式', () => {
  it('context 按序串成一条链，即使下载完成顺序是乱的', async () => {
    loop.chainContext = true
    const count = 3
    downloads.before = async (url: string) => {
      await settle((count - indexOfUrl(url)) * 8)
    }

    const batch = await buildLivePhotoMessagesBatch(liveItems(count), {
      platform: 'test',
      mergeMode: 'continuous',
      windowSize: count
    })

    // 第 N 张收到的必须是第 N-1 张吐出来的 context，一环不缺
    expect(loop.contexts).toEqual([
      undefined,
      { bgmPath: 'bgm.mp3', bgmDuration: 30, usedDuration: 1 },
      { bgmPath: 'bgm.mp3', bgmDuration: 30, usedDuration: 2 }
    ])
    expect(batch.context).toEqual({ bgmPath: 'bgm.mp3', bgmDuration: 30, usedDuration: 3 })
  })

  it('中间一张失败时链不中断，跳过失败的那张继续往下串', async () => {
    loop.chainContext = true
    downloads.fail = new Set([liveVideoUrl(1)])

    await buildLivePhotoMessagesBatch(liveItems(3), {
      platform: 'test',
      mergeMode: 'continuous',
      windowSize: 3
    })

    // 只有第 0 和第 2 张进了 ffmpeg，第 2 张拿到的是第 0 张吐出来的 context
    expect(loop.inputs.map(indexOfSourcePath)).toEqual([0, 2])
    expect(loop.contexts).toEqual([
      undefined,
      { bgmPath: 'bgm.mp3', bgmDuration: 30, usedDuration: 1 }
    ])
  })
})

/**
 * 超时守卫 abort 之后的收尾。
 *
 * 不接 signal 的那版在用户那边是这样炸的：守卫 3 分钟超时、外层 Promise 先返回，
 * 可 ffmpeg 子进程又编了 70 分钟，还要和紧接着排进来的下一批抢 CPU。
 * 所以 abort 必须做到三件事：传到子进程、停下还没开始的转码、已落盘的临时文件照样交出去。
 */
describe('buildLivePhotoMessagesBatch 超时 abort', () => {
  it('signal 原样传给 ffmpeg：换成新对象就 abort 不到正在跑的子进程', async () => {
    const controller = new AbortController()

    await buildLivePhotoMessagesBatch(liveItems(2), {
      platform: 'test',
      windowSize: 2,
      signal: controller.signal
    })

    expect(loop.signals).toEqual([controller.signal, controller.signal])
  })

  it('第一张转码时 abort：剩下的不再转码，结果仍与 items 逐位对齐', async () => {
    const controller = new AbortController()
    loop.onCall = () => { controller.abort(new Error('timeout')) }

    const batch = await buildLivePhotoMessagesBatch(liveItems(4), {
      platform: 'test',
      windowSize: 4,
      signal: controller.signal
    })

    // 只有第 0 张真的编了，后三张在循环开头就被拦住
    expect(loop.inputs.map(indexOfSourcePath)).toEqual([0])
    // 长度必须补齐：短一截的话调用方按下标取图会把后面的图整段丢掉
    expect(batch.results).toHaveLength(4)
    expect(batch.results.map(result => result.messages.length > 0)).toEqual([true, false, false, false])
    expect(batch.results.slice(1).every(result => result.generatedLivePhoto === false)).toBe(true)

    const paths = batch.tempFiles.map(file => file.filepath)
    // 第 0 张 4 个文件 + 窗口里已经下完的三张各 2 个 = 10，一个都不能漏，否则每次超时泄漏一批临时文件
    expect(paths).toHaveLength(10)
    expect(new Set(paths).size).toBe(paths.length)
    expect(paths.some(filepath => /test_static_.*_3\.jpg$/.test(filepath))).toBe(true)
  })

  it('进来就已经 abort：一次下载都不发，结果全空但长度对齐', async () => {
    const controller = new AbortController()
    controller.abort(new Error('timeout'))

    const batch = await buildLivePhotoMessagesBatch(liveItems(3), {
      platform: 'test',
      windowSize: 3,
      signal: controller.signal
    })

    expect(downloads.started).toEqual([])
    expect(loop.inputs).toEqual([])
    expect(batch.results).toHaveLength(3)
    expect(batch.results.every(result => result.messages.length === 0)).toBe(true)
    expect(batch.generatedLivePhoto).toBe(false)
    expect(batch.tempFiles).toEqual([])
  })
})
