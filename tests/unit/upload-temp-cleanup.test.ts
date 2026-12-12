import { constants } from 'node:buffer'
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { beginMediaUse, currentMediaCacheManager, currentMediaDirectories, resolveEffectiveRemoveCache, withMediaScope } from '../../src/module/utils/cache/media-scope'
import { getCurrentCacheManager } from '../../src/module/utils/cache/runtime'
import { CacheManager, createCacheLifecycle } from '../../src/module/utils/cache/workspace'
import type { LegacyFileIdentity } from '../../src/module/utils/host/Common'
import type { BaseEvent } from '../../src/module/utils/primitives/types'

/**
 * uploadFile 的临时文件归属：删源只由 uploadFile 外层收尾做，ffmpeg 压缩层不删。
 *
 * 直播预览对同一个录像循环调 uploadFile（每个订阅者一次）。压缩层自己删源的话，
 * 第一个订阅者压完源就没了，第二个订阅者压缩失败、去发一个不存在的路径。
 * 早返回（TRSS + LagrangeCore）和压缩前抛错两条路原先在 try 外面，删除定时器根本注册不上。
 */

const state = vi.hoisted(() => ({
  dir: '',
  removeCache: true,
  apiServer: false,
  failPcmTranscode: false,
  failH264Transcode: false,
  hangH264Transcode: false,
  lastFfmpegArgs: [] as string[],
  upload: {} as Record<string, unknown>,
  /** 每次压缩收到的输入路径，以及当时它在不在盘上 */
  compressInputs: [] as Array<{ path: string, existed: boolean }>
}))

// 照 Common.removeFile 的真实语义：受管跳过删盘，未受管核对快照、force 与 6 字段文件身份
const removeFileMock = vi.hoisted(() => vi.fn<(filepath: string, force?: boolean, expectedIdentity?: LegacyFileIdentity) => Promise<boolean>>())

const canEncodeBase64Mock = vi.hoisted(() => vi.fn<(byteLength: number) => boolean>().mockReturnValue(true))

const registerPreviewMock = vi.hoisted(() => vi.fn<(...args: Parameters<typeof import('../../src/module/utils/host/Common').default.registerVideoPreview>) => { token: string } | undefined>(() => ({ token: 'token' })))
const videoScope = vi.hoisted(() => ({ target: undefined as unknown, kind: undefined as string | undefined }))
const network = vi.hoisted(() => ({ download: vi.fn(), headers: vi.fn() }))

vi.mock('../../src/runtime/onebot-video', () => ({
  withOneBotVideoScope: async (target: unknown, kind: string, operation: () => unknown) => {
    videoScope.target = target
    videoScope.kind = kind
    try {
      return await operation()
    } finally {
      videoScope.target = undefined
      videoScope.kind = undefined
    }
  }
}))

vi.mock('../../src/module/utils/host/Common', async () => {
  const actual = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
  const actualWithOrphan = actual as typeof actual & { isOrphanManagedMediaFile?: (filePath: string) => boolean }
  return {
    ...actual,
    default: {
      canEncodeBase64: canEncodeBase64Mock,
      get tempDri () {
        const managed = currentMediaDirectories()
        return managed ? { default: state.dir, ...managed } : { default: state.dir, video: state.dir, images: state.dir }
      },
      calculateBitrate: vi.fn(() => 100),
      getVideoFileSize: vi.fn(async () => 1),
      registerVideoPreview: registerPreviewMock,
      removeFile: removeFileMock,
      captureLegacyFileIdentity: actual.captureLegacyFileIdentity,
      matchesLegacyFileIdentity: actual.matchesLegacyFileIdentity,
      get isOrphanManagedMediaFile () {
        return actualWithOrphan.isOrphanManagedMediaFile
      }
    }
  }
})

vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    get app () { return { removeCache: state.removeCache, APIServer: state.apiServer } },
    get upload () { return state.upload },
    request: {}
  },
  resolveProxy: () => false
}))

vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {
    readonly config?: { url?: string, filepath?: string }
    constructor (config?: { url?: string, filepath?: string }) {
      this.config = config
    }

    getHeaders = network.headers
    downloadStream = async (onProgress?: (downloaded: number, total: number) => void) =>
      await network.download(this.config, onProgress)
  },
  baseHeaders: {}
}))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', pluginName: 'kkk' }
}))

// 压缩走真的 mergeFile，只把子进程换掉：照真实 ffmpeg 的行为，输入不在就报错、在就写出产物
vi.mock('node:child_process', () => ({
  execFile: (
    _file: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ) => {
    if (args.includes('-version')) return callback(null, 'ffmpeg version test', '')
    if (args.includes('-show_entries')) return callback(null, '10', '')
    state.lastFfmpegArgs = [...args]
    const input = args[args.indexOf('-i') + 1] ?? ''
    const output = args[args.length - 1] ?? ''
    const existed = existsSync(input)
    state.compressInputs.push({ path: input, existed })
    if (!existed) return callback(new Error(`${input}: No such file or directory`), '', '')
    if (state.failPcmTranscode && args.includes('s16le')) {
      writeFileSync(output, 'partial-pcm')
      return callback(new Error('pcm transcode failed'), '', 'pcm transcode failed')
    }
    if (state.hangH264Transcode && args.includes('avc1')) {
      writeFileSync(output, 'partial-h264')
      const opts = _options as { signal?: AbortSignal } | undefined
      const onAbort = () => {
        const err = Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' })
        callback(err, '', '')
      }
      if (opts?.signal?.aborted) {
        onAbort()
      } else {
        opts?.signal?.addEventListener('abort', onAbort, { once: true })
      }
      return
    }
    if (state.failH264Transcode && args.includes('avc1')) {
      writeFileSync(output, 'partial-h264')
      return callback(new Error('h264 transcode failed'), '', 'h264 transcode failed')
    }
    writeFileSync(output, args.includes('s16le') ? Buffer.alloc(1920) : (args.includes('amr') ? '#!AMR\namr-data' : 'compressed'))
    return callback(null, '', '')
  }
}))

const actualCommon = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
const defaultRemoveFileImpl = async (filepath: string, force = false, expectedIdentity?: LegacyFileIdentity): Promise<boolean> => {
  const scopeManager = currentMediaCacheManager()
  const liveManager = getCurrentCacheManager()
  if (scopeManager?.isManaged(filepath) || liveManager?.isManaged(filepath) || actualCommon.isOrphanManagedMediaFile(filepath)) {
    return true
  }
  if (!resolveEffectiveRemoveCache() && !force) return true
  if (expectedIdentity && !actualCommon.matchesLegacyFileIdentity(filepath, expectedIdentity)) return true
  rmSync(filepath, { force: true })
  return true
}
removeFileMock.mockImplementation(defaultRemoveFileImpl)

const { uploadFile, downloadVideo } = await import('../../src/module/utils/host/upload')
const { getVideoBudgetRemainingMs, runWithProcessingBudget } = await import('../../src/module/utils/parse/ParseScheduler')
const { default: UploadRecord } = await import('../../src/module/utils/media/UploadRecord')

state.dir = mkdtempSync(join(tmpdir(), 'kkk-upload-cleanup-'))

const TEN_MINUTES = 10 * 60 * 1000
const expectedLegacyIdentity = expect.objectContaining({
  dev: expect.any(BigInt),
  ino: expect.any(BigInt),
  birthtimeNs: expect.any(BigInt),
  ctimeNs: expect.any(BigInt),
  mtimeNs: expect.any(BigInt),
  size: expect.any(BigInt)
})

const createEvent = (reply: BaseEvent['reply']): BaseEvent => ({
  isGroup: false,
  bot: { adapter: { id: 'QQ', name: 'ICQQ' } },
  friend: {} as BaseEvent['friend'],
  reply
})

// 不写实现签名：宿主声明 reply 回 Promise<MessageRet>，这里只需要一个非空返回
const replyOk = () => vi.fn().mockResolvedValue({ message_id: 'sent' })

const writeSource = (name: string): string => {
  const filepath = join(state.dir, name)
  writeFileSync(filepath, 'source')
  return filepath
}

/**
 * 压缩那条路要等真实 IO（动态 import ffmpeg 模块、子进程替身回调）。按条件等：有定时器挂着就推 1 秒，没有就让出一轮真实事件循环。
 * 一次性推 N 秒不行：IO 没走完时没有定时器可推，推完结果也还没出来。
 * @param task 进行中的 uploadFile
 * @returns uploadFile 的结果
 */
const run = async <T>(task: Promise<T>): Promise<T> => {
  // 放在对象上：no-unmodified-loop-condition 看不见回调里对局部变量的赋值
  const progress = { settled: false }
  task.then(() => { progress.settled = true }, () => { progress.settled = true })
  while (!progress.settled) {
    if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(1_000)
    else await new Promise(resolve => setImmediate(resolve))
  }
  return await task
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  state.removeCache = true
  state.apiServer = false
  state.failPcmTranscode = false
  state.failH264Transcode = false
  state.hangH264Transcode = false
  state.lastFfmpegArgs = []
  registerPreviewMock.mockReset().mockReturnValue({ token: 'token' })
  state.upload = {}
  state.compressInputs.length = 0
  removeFileMock.mockReset().mockImplementation(defaultRemoveFileImpl)
  canEncodeBase64Mock.mockReset().mockReturnValue(true)
  globalThis.logger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    mark: vi.fn(),
    warn: vi.fn(),
    yellow: (message: string) => message
  } as unknown as typeof logger
  globalThis.segment = {
    file: (file: string) => ({ type: 'file', file }),
    video: (file: string) => ({ type: 'video', file }),
    record: (file: string) => ({ type: 'record', file })
  } as unknown as typeof segment
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

afterAll(() => {
  rmSync(state.dir, { recursive: true, force: true })
})

describe('CE07 HT04 传统文件身份', () => {
  it.each(['dev', 'ino', 'birthtimeNs', 'ctimeNs', 'mtimeNs', 'size'] as const)('%s不同就保留当前文件', async field => {
    const { default: Common, captureLegacyFileIdentity, matchesLegacyFileIdentity } = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
    const file = writeSource(`identity-${field}.mp4`)
    const identity = captureLegacyFileIdentity(file)
    expect(identity).toBeDefined()
    if (!identity) throw new Error('缺少文件身份')
    expect(Object.keys(identity).sort()).toEqual(['birthtimeNs', 'ctimeNs', 'dev', 'ino', 'mtimeNs', 'size'])
    expect(typeof identity[field]).toBe('bigint')
    expect(matchesLegacyFileIdentity(file, identity)).toBe(true)
    const changed = { ...identity, [field]: identity[field] + 1n }
    expect(matchesLegacyFileIdentity(file, changed)).toBe(false)
    expect(await Common.removeFile(file, true, changed)).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe('source')
  })

  it('缺失或非普通文件不能排队；身份匹配的定时删除执行，替换文件保留', async () => {
    const { default: Common, captureLegacyFileIdentity, matchesLegacyFileIdentity } = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
    expect(captureLegacyFileIdentity(join(state.dir, 'missing'))).toBeUndefined()
    expect(captureLegacyFileIdentity(state.dir)).toBeUndefined()
    const replacement = writeSource('identity-replacement.mp4')
    const control = writeSource('identity-control.mp4')
    const identity = captureLegacyFileIdentity(replacement)
    const controlIdentity = captureLegacyFileIdentity(control)
    expect(identity).toBeDefined()
    expect(controlIdentity).toBeDefined()
    if (!identity || !controlIdentity) throw new Error('缺少文件身份')
    expect(matchesLegacyFileIdentity(state.dir, identity)).toBe(false)
    expect(matchesLegacyFileIdentity(join(state.dir, 'missing'), identity)).toBe(false)
    const pending: Promise<boolean>[] = []
    setTimeout(() => {
      pending.push(Common.removeFile(replacement, true, identity), Common.removeFile(control, true, controlIdentity))
    }, TEN_MINUTES)
    const newer = writeSource('identity-newer.mp4')
    fs.renameSync(newer, replacement)
    await vi.advanceTimersByTimeAsync(TEN_MINUTES)
    expect(await Promise.all(pending)).toEqual([true, true])
    expect(fs.readFileSync(replacement, 'utf8')).toBe('source')
    expect(existsSync(control)).toBe(false)
  })
})

describe('Q8 视频实际发送与下载预算', () => {
  it.each(['event-video', 'active-video', 'icqq-file', 'send-file', 'file-message'])('%s 只在实际发送中进入 scope，pending 不清理', async (branch) => {
    const pending = Promise.withResolvers<Awaited<ReturnType<NonNullable<BaseEvent['reply']>>>>()
    const source = writeSource(`tmp_q8_${branch}.mp4`)
    const bot = { adapter: { id: 'QQ', name: 'ICQQ' } }
    const sends: Array<{ target: unknown, kind: string | undefined }> = []
    const send = vi.fn(() => {
      sends.push({ target: videoScope.target, kind: videoScope.kind })
      return pending.promise
    })
    const deliver = () => send()
    const methods = {
      reply: vi.fn(deliver),
      sendMsg: vi.fn(deliver),
      sendFile: vi.fn(deliver),
      uploadFile: vi.fn(deliver),
      fsUpload: vi.fn(deliver)
    }
    const expectedMethod = branch === 'event-video' ? 'reply' : branch === 'icqq-file' ? 'fsUpload' : branch === 'send-file' ? 'sendFile' : 'sendMsg'
    const target = { sendMsg: methods.sendMsg, sendFile: methods.sendFile, uploadFile: methods.uploadFile, fs: { upload: methods.fsUpload } }
    Object.assign(bot, { pickGroup: () => target })
    vi.stubGlobal('Bot', { 1: bot })
    const e = Object.assign(createEvent(methods.reply), { bot, friend: target })
    const fileBranch = branch !== 'event-video' && branch !== 'active-video'
    const task = uploadFile(e, { filepath: source, totalBytes: 1 }, '', {
      active: branch === 'active-video',
      activeOption: { uin: '1', group_id: '2' },
      useGroupFile: fileBranch
    }, { resolveBotAdapter: () => branch === 'icqq-file' ? 'ICQQ' : branch === 'send-file' ? 'OneBotv11' : 'QQBot' })
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      expect(sends).toEqual([{ target: bot, kind: fileBranch ? 'video-file' : 'video' }])
      for (const [method, spy] of Object.entries(methods)) {
        expect(spy, method).toHaveBeenCalledTimes(method === expectedMethod ? 1 : 0)
      }
      expect(methods[expectedMethod]).toHaveBeenCalledWith(fileBranch && branch !== 'file-message'
        ? source
        : { type: fileBranch ? 'file' : 'video', file: fileBranch ? source : `file://${source}` })
      await vi.advanceTimersByTimeAsync(TEN_MINUTES)
      expect(removeFileMock).not.toHaveBeenCalledWith(source, false, expectedLegacyIdentity)
      expect(existsSync(source)).toBe(true)
      pending.resolve({ message_id: 'sent', seq: 1, rand: 1, time: 1 })
      expect(await task).toBe(true)
      expect(send).toHaveBeenCalledTimes(1)
      for (const [method, spy] of Object.entries(methods)) {
        expect(spy, method).toHaveBeenCalledTimes(method === expectedMethod ? 1 : 0)
      }
      expect(videoScope).toEqual({ target: undefined, kind: undefined })
      await vi.advanceTimersByTimeAsync(TEN_MINUTES)
      expect(removeFileMock).toHaveBeenCalledWith(source, false, expectedLegacyIdentity)
      expect(existsSync(source)).toBe(false)
    } finally {
      pending.resolve({ message_id: 'sent', seq: 1, rand: 1, time: 1 })
      await task
      await vi.advanceTimersByTimeAsync(TEN_MINUTES)
    }
  })

  it.each([true, false])('URL pending 不下载；成功=%s 仅失败回退一次', async (success) => {
    state.upload = { videoSendMode: 'url' }
    network.headers.mockResolvedValue({ 'content-range': 'bytes 0-0/1024' })
    const source = writeSource(`tmp_q8_url_${success}.mp4`)
    network.download.mockReset().mockResolvedValue({ filepath: source, totalBytes: 1 })
    const pending = Promise.withResolvers<unknown>()
    const reply = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValue({ message_id: 'local' })
    const task = downloadVideo(createEvent(reply), { video_url: 'https://cdn.test/video.mp4', title: { timestampTitle: 'tmp_q8.mp4', originTitle: 'q8.mp4' } })
    await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1))
    expect(network.download).not.toHaveBeenCalled()
    pending.resolve(success ? { message_id: 'url' } : false)
    expect(await task).toBe(true)
    expect(reply).toHaveBeenCalledTimes(success ? 1 : 2)
    expect(network.download).toHaveBeenCalledTimes(success ? 0 : 1)
  })

  it('只排除实际下载，探体积耗时仍扣视频预算', async () => {
    vi.useFakeTimers()
    state.upload = { videoSendMode: 'local' }
    const headers = Promise.withResolvers<Record<string, string>>()
    const downloaded = Promise.withResolvers<{ filepath: string, totalBytes: number }>()
    const probing = Promise.withResolvers<void>()
    const downloading = Promise.withResolvers<void>()
    network.headers.mockReset().mockImplementation(() => { probing.resolve(); return headers.promise })
    network.download.mockReset().mockImplementation(() => { downloading.resolve(); return downloaded.promise })
    const task = runWithProcessingBudget(async (signal) => {
      const sent = await downloadVideo(createEvent(replyOk()), { video_url: 'https://cdn.test/video.mp4', title: { timestampTitle: 'tmp_q8_budget.mp4', originTitle: 'q8.mp4' }, signal })
      return { sent, remaining: getVideoBudgetRemainingMs() }
    }, 180_000, undefined, 'video')
    let settled = false
    const result = task.catch(error => ({ error })).finally(() => { settled = true })
    try {
      await probing.promise
      await vi.advanceTimersByTimeAsync(20_000)
      headers.resolve({ 'content-range': 'bytes 0-0/1024' })
      await downloading.promise
      await vi.advanceTimersByTimeAsync(200_000)
      await vi.advanceTimersByTimeAsync(400_001)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(settled).toBe(false)
      downloaded.resolve({ filepath: writeSource('tmp_q8_budget.mp4'), totalBytes: 1 })
      expect(await result).toMatchObject({ sent: true })
      expect(await result).toHaveProperty('remaining', 160_000)
    } finally {
      headers.resolve({ 'content-range': 'bytes 0-0/1024' })
      downloaded.resolve({ filepath: writeSource('tmp_q8_budget.mp4'), totalBytes: 1 })
      await result
    }
  })
})

describe('uploadFile 的临时文件收尾', () => {
  it('D05 登记失败仍发送，且不记录预览地址', async () => {
    state.apiServer = true
    registerPreviewMock.mockReturnValue(undefined)
    const source = writeSource('tmp_registration_failed.mp4')
    const reply = replyOk()
    expect(await uploadFile(createEvent(reply), { filepath: source, totalBytes: 1 }, '')).toBe(true)
    expect(reply).toHaveBeenCalledOnce()
    expect(vi.mocked(logger.mark).mock.calls.flat().join('\n')).not.toContain('临时预览地址')
    expect(existsSync(source)).toBe(true)
    await vi.advanceTimersByTimeAsync(TEN_MINUTES)
    expect(removeFileMock).toHaveBeenCalledWith(source, false, expectedLegacyIdentity)
    expect(existsSync(source)).toBe(false)
  })

  it('压缩成功后源文件还在，同一录像的第二个订阅者照样压得到', async () => {
    state.upload = { compress: true, compresstrigger: 100, compressvalue: 50 }
    const source = writeSource('preview_live.flv')
    const reply = replyOk()

    await expect(run(uploadFile(createEvent(reply), { filepath: source, totalBytes: 200 }, ''))).resolves.toBe(true)
    expect(existsSync(source)).toBe(true)

    await expect(run(uploadFile(createEvent(reply), { filepath: source, totalBytes: 200 }, ''))).resolves.toBe(true)
    expect(state.compressInputs).toEqual([
      { path: source, existed: true },
      { path: source, existed: true }
    ])
  })

  it('压缩后上传：源文件与压缩产物都在 10 分钟后删掉', async () => {
    state.upload = { compress: true, compresstrigger: 100, compressvalue: 50 }
    const source = writeSource('tmp_compress.mp4')
    const file = { filepath: source, totalBytes: 200 }

    await run(uploadFile(createEvent(replyOk()), file, ''))
    const compressed = file.filepath
    expect(compressed).not.toBe(source)
    expect(removeFileMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(TEN_MINUTES)
    expect(removeFileMock.mock.calls.map(([filepath]) => filepath).sort()).toEqual([compressed, source].sort())
    expect(existsSync(source)).toBe(false)
    expect(existsSync(compressed)).toBe(false)
  })

  it('墙钟前跳不提前删除，相对十分钟到期才清理文件', async () => {
    state.removeCache = true
    state.upload = { compress: false }
    const source = writeSource('k3_wall_cleanup.mp4')
    const resultStart = removeFileMock.mock.results.length
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      expect(await uploadFile(createEvent(replyOk()), { filepath: source, totalBytes: 1 }, '')).toBe(true)

      wallClock.mockReturnValue(1_700_000_600_001)
      expect(removeFileMock).not.toHaveBeenCalled()
      expect(existsSync(source)).toBe(true)

      await vi.advanceTimersByTimeAsync(599_999)
      expect(removeFileMock).not.toHaveBeenCalled()
      expect(existsSync(source)).toBe(true)

      await vi.advanceTimersByTimeAsync(1)
      expect(removeFileMock).toHaveBeenCalledTimes(1)
      expect(removeFileMock).toHaveBeenCalledWith(source, false, expectedLegacyIdentity)
      const deletion = removeFileMock.mock.results[resultStart]
      expect(deletion?.type).toBe('return')
      if (deletion?.type === 'return') await deletion.value
      expect(existsSync(source)).toBe(false)
    } finally {
      try {
        const started = removeFileMock.mock.results.slice(resultStart)
          .filter(result => result.type === 'return')
          .map(result => result.value)
        await Promise.allSettled(started)
      } finally {
        wallClock.mockRestore()
      }
    }
  })

  it('TRSS + LagrangeCore 早返回时，下载的视频照样在 10 分钟后删掉', async () => {
    const source = writeSource('tmp_lagrange.mp4')

    await expect(uploadFile(
      createEvent(replyOk()),
      { filepath: source, totalBytes: 1 },
      '',
      undefined,
      { resolveBotAdapter: () => 'LagrangeCore' }
    )).resolves.toBe(false)

    await vi.advanceTimersByTimeAsync(TEN_MINUTES)
    expect(removeFileMock).toHaveBeenCalledWith(source, false, expectedLegacyIdentity)
    expect(existsSync(source)).toBe(false)
  })

  it('压缩提示发送抛错、uploadFile 整个 reject 时，源文件照样在 10 分钟后删掉', async () => {
    state.upload = { compress: true, compresstrigger: 100, compressvalue: 50 }
    const source = writeSource('tmp_reply_throws.mp4')
    const reply = vi.fn(async () => { throw new Error('reply rejected') })

    await expect(run(uploadFile(createEvent(reply), { filepath: source, totalBytes: 200 }, ''))).rejects.toThrow('reply rejected')

    await vi.advanceTimersByTimeAsync(TEN_MINUTES)
    expect(removeFileMock).toHaveBeenCalledWith(source, false, expectedLegacyIdentity)
  })

  it('removeCache 关闭时一个文件都不删', async () => {
    state.removeCache = false
    state.upload = { compress: true, compresstrigger: 100, compressvalue: 50 }
    const source = writeSource('archive.mp4')

    await run(uploadFile(createEvent(replyOk()), { filepath: source, totalBytes: 200 }, ''))
    await vi.advanceTimersByTimeAsync(TEN_MINUTES)

    expect(existsSync(source)).toBe(true)
    expect(removeFileMock.mock.calls.filter(([, force]) => force === true)).toEqual([])
  })
})

describe.each([true, false])('V3 超限上传收尾 removeCache=%s', removeCache => {
  it.each([
    { compress: false, outcome: 'success' },
    { compress: true, outcome: 'success' },
    { compress: false, outcome: 'send-reject' },
    { compress: true, outcome: 'send-reject' },
    { compress: false, outcome: 'stat-reject' },
    { compress: true, outcome: 'stat-reject' }
  ])('compress=$compress、$outcome 仍由发送结束后的 finally 统一清理', async ({ compress, outcome }) => {
    state.removeCache = removeCache
    state.upload = { videoSendMode: 'base64', compress, compresstrigger: 100, compressvalue: 50 }
    canEncodeBase64Mock.mockReturnValue(false)
    const source = writeSource(`base64_${removeCache}_${compress}_${outcome}.mp4`)
    const file = { filepath: source, totalBytes: 200 }
    const stats = fs.statSync(source)
    const oversized = Math.floor((constants.MAX_STRING_LENGTH - 9) / 4) * 3 + 1
    const failure = new Error(outcome)
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(filepath => {
      if (filepath === file.filepath && outcome === 'stat-reject') throw failure
      return Object.assign(stats, { size: oversized })
    })
    const asyncStat = vi.spyOn(fs.promises, 'stat').mockImplementation(async filepath => {
      if (filepath === file.filepath && outcome === 'stat-reject') throw failure
      return Object.assign(stats, { size: oversized })
    })
    const read = vi.spyOn(fs, 'readFileSync')
    const encode = vi.spyOn(Buffer.prototype, 'toString')
    const sending = Promise.withResolvers<void>()
    const send = Promise.withResolvers<{ message_id: string }>()
    const reply = vi.fn().mockImplementation((message: unknown) => {
      if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'video') {
        sending.resolve()
        return send.promise
      }
      return Promise.resolve({ message_id: 'notice' })
    })
    const task = uploadFile(createEvent(reply), file, '').then(
      value => ({ status: 'fulfilled' as const, value }),
      reason => ({ status: 'rejected' as const, reason })
    )

    try {
      const reached = await Promise.race([
        sending.promise.then(() => 'sending'),
        task.then(() => 'settled')
      ])
      expect(reached).toBe(outcome === 'stat-reject' ? 'settled' : 'sending')
      if (outcome !== 'stat-reject') {
        expect(reply).toHaveBeenLastCalledWith({ type: 'video', file: `file://${file.filepath}` })
        await vi.advanceTimersByTimeAsync(TEN_MINUTES + 1)
        expect(removeFileMock).not.toHaveBeenCalled()
        expect(existsSync(source)).toBe(true)
        expect(existsSync(file.filepath)).toBe(true)
        if (outcome === 'send-reject') send.reject(failure)
        else send.resolve({ message_id: 'sent' })
      }

      expect(await task).toEqual(outcome === 'stat-reject'
        ? { status: 'rejected', reason: failure }
        : { status: 'fulfilled', value: outcome === 'success' })
      expect(reply).toHaveBeenCalledTimes((compress ? 2 : 0) + (outcome === 'stat-reject' ? 0 : 1))
      expect([...stat.mock.calls, ...asyncStat.mock.calls].some(([filepath]) => filepath === file.filepath)).toBe(true)
      expect(canEncodeBase64Mock).toHaveBeenCalledTimes(outcome === 'stat-reject' ? 0 : 1)
      if (outcome !== 'stat-reject') expect(canEncodeBase64Mock).toHaveBeenCalledWith(oversized)
      expect(read.mock.calls.filter(([filepath]) => filepath === source || filepath === file.filepath)).toEqual([])
      expect(encode.mock.calls.filter(([encoding]) => encoding === 'base64')).toEqual([])
      expect(removeFileMock).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(TEN_MINUTES - 1)
      expect(removeFileMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      const paths = compress ? [source, file.filepath] : [source]
      expect(file.filepath === source).toBe(!compress)
      expect(removeFileMock.mock.calls.map(([filepath]) => filepath).sort()).toEqual(removeCache ? paths.sort() : [])
      await Promise.allSettled(removeFileMock.mock.results
        .filter(result => result.type === 'return')
        .map(result => result.value))
      for (const filepath of paths) expect(existsSync(filepath)).toBe(!removeCache)
    } finally {
      send.resolve({ message_id: 'released' })
      await task
      await Promise.allSettled(removeFileMock.mock.results
        .filter(result => result.type === 'return')
        .map(result => result.value))
      encode.mockRestore()
      read.mockRestore()
      asyncStat.mockRestore()
      stat.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('CE06 UploadRecord 受管目录与工作区回收', () => {
  let managedRoot = ''
  let externalInputDir = ''
  let manager: CacheManager
  let releasePromises: Array<Promise<void>> = []

  beforeEach(() => {
    vi.useRealTimers()
    releasePromises = []
    managedRoot = mkdtempSync(join(tmpdir(), 'kkk-ce06-managed-'))
    externalInputDir = mkdtempSync(join(tmpdir(), 'kkk-ce06-inputs-'))
    manager = new CacheManager({
      htmlRoot: join(managedRoot, 'html'),
      mediaRoot: join(managedRoot, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 1,
      policy: { mediaTtlMs: 0, minAgeMs: 0 }
    })
    const originalCreateWorkspace = manager.createWorkspace.bind(manager)
    vi.spyOn(manager, 'createWorkspace').mockImplementation(async kind => {
      const workspace = await originalCreateWorkspace(kind)
      const originalRelease = workspace.release
      let resolveSettled!: () => void
      releasePromises.push(new Promise<void>(resolve => {
        resolveSettled = resolve
      }))
      return {
        ...workspace,
        release: async (retainMs?: number) => {
          try {
            await originalRelease(retainMs)
          } finally {
            resolveSettled()
          }
        }
      }
    })
  })

  afterEach(async () => {
    await Promise.allSettled(releasePromises)
    await manager.close()
    if (managedRoot) rmSync(managedRoot, { recursive: true, force: true })
    if (externalInputDir) rmSync(externalInputDir, { recursive: true, force: true })
  })

  it('CE06-T03 四类输入与三条派生链全部落入受管 video 目录，全程零 unlink/unlinkSync，原本地文件保留并由 sweep 回收', async () => {
    const unlinkSpy = vi.spyOn(fs, 'unlink')
    const unlinkSyncSpy = vi.spyOn(fs, 'unlinkSync')
    const nonIcqqEvent = { bot: { uin: 10001 } } as Parameters<typeof UploadRecord>[0]
    const icqqEvent = {
      bot: {
        uin: 10001,
        apk: { version: '9.0.50' } as unknown as NonNullable<Parameters<typeof UploadRecord>[0]['bot']['apk']>,
        sendUni: vi.fn<NonNullable<Parameters<typeof UploadRecord>[0]['bot']['sendUni']>>().mockRejectedValue(new Error('stop-after-ptt-buffer'))
      }
    } as Parameters<typeof UploadRecord>[0]

    const localSource = join(externalInputDir, 'origin-local.mp3')
    const fileUrlSource = join(externalInputDir, 'origin-file-url.mp3')
    const largeSource = join(externalInputDir, 'origin-large.bin')
    writeFileSync(localSource, 'local-origin-bytes')
    writeFileSync(fileUrlSource, 'file-url-origin-bytes')
    writeFileSync(largeSource, 'ID3-large-header')
    truncateSync(largeSource, 10485760)
    const fileUrl = process.platform === 'win32'
      ? `file:///${fileUrlSource.replace(/\\/g, '/')}`
      : `file://${fileUrlSource}`

    let managedVideoDir = ''

    try {
      await withMediaScope(manager, async () => {
        const dirs = currentMediaDirectories()
        expect(dirs).toBeDefined()
        managedVideoDir = dirs!.video
        expect(managedVideoDir.startsWith(join(managedRoot, 'media'))).toBe(true)

        network.download.mockReset().mockImplementationOnce(async (cfg?: { filepath?: string }) => {
          writeFileSync(cfg!.filepath!, 'url-downloaded-audio')
        })
        const urlSeg = await UploadRecord(nonIcqqEvent, 'https://example.com/audio.mp3')
        expect(urlSeg).toEqual({ type: 'record', file: expect.stringMatching(/^base64:\/\//) })

        const bufSeg = await UploadRecord(nonIcqqEvent, Buffer.from('buffer-audio-bytes'))
        expect(bufSeg).toEqual({ type: 'record', file: expect.stringMatching(/^base64:\/\//) })

        const b64Seg = await UploadRecord(nonIcqqEvent, `base64://${Buffer.from('b64-audio-bytes').toString('base64')}`)
        expect(b64Seg).toEqual({ type: 'record', file: expect.stringMatching(/^base64:\/\//) })

        const localSeg = await UploadRecord(nonIcqqEvent, localSource)
        expect(localSeg).toEqual({ type: 'record', file: expect.stringMatching(/^base64:\/\//) })

        const fileUrlSeg = await UploadRecord(nonIcqqEvent, fileUrl)
        expect(fileUrlSeg).toEqual({ type: 'record', file: expect.stringMatching(/^base64:\/\//) })

        state.failPcmTranscode = true
        const fallbackSeg = await UploadRecord(nonIcqqEvent, Buffer.from('fallback-audio-bytes'))
        state.failPcmTranscode = false
        expect(fallbackSeg).toEqual({
          type: 'record',
          file: `base64://${Buffer.from('#!AMR\namr-data').toString('base64')}`
        })

        await UploadRecord(icqqEvent, largeSource, 0, false)

        network.download.mockReset().mockImplementationOnce(async (cfg?: { filepath?: string }) => {
          writeFileSync(cfg!.filepath!, 'partial-download-bytes')
          throw new Error('download broken')
        })
        const failedUrlSeg = await UploadRecord(nonIcqqEvent, 'https://example.com/broken.mp3')
        expect(failedUrlSeg).toEqual({ type: 'record', file: 'https://example.com/broken.mp3' })

        const entries = readdirSync(managedVideoDir)
        expect(entries.some(name => name.endsWith('.pcm'))).toBe(true)
        expect(entries.some(name => name.endsWith('.mp3'))).toBe(true)
        const contents = entries.map(name => {
          const full = join(managedVideoDir, name)
          return fs.statSync(full).size < 1024 ? readFileSync(full, 'utf8') : '<large>'
        })
        expect(contents).toContain('url-downloaded-audio')
        expect(contents).toContain('buffer-audio-bytes')
        expect(contents).toContain('b64-audio-bytes')
        expect(contents).toContain('local-origin-bytes')
        expect(contents).toContain('file-url-origin-bytes')
        expect(contents).toContain('partial-pcm')
        expect(contents).toContain('#!AMR\namr-data')
        expect(contents).toContain('partial-download-bytes')
        expect(contents).toContain('<large>')
      })

      expect(unlinkSpy).not.toHaveBeenCalled()
      expect(unlinkSyncSpy).not.toHaveBeenCalled()
      expect(existsSync(localSource)).toBe(true)
      expect(readFileSync(localSource, 'utf8')).toBe('local-origin-bytes')
      expect(existsSync(fileUrlSource)).toBe(true)
      expect(readFileSync(fileUrlSource, 'utf8')).toBe('file-url-origin-bytes')
      expect(existsSync(largeSource)).toBe(true)
      expect(fs.statSync(largeSource).size).toBe(10485760)

      await Promise.allSettled(releasePromises)
      expect(existsSync(managedVideoDir)).toBe(true)
      expect(readdirSync(managedVideoDir).length).toBeGreaterThan(0)
      expect(readdirSync(join(managedVideoDir, '..', '.leases'))).toHaveLength(0)

      await manager.sweep()
      expect(existsSync(managedVideoDir)).toBe(false)
      expect(existsSync(localSource)).toBe(true)
      expect(existsSync(fileUrlSource)).toBe(true)
      expect(existsSync(largeSource)).toBe(true)
    } finally {
      unlinkSpy.mockRestore()
      unlinkSyncSpy.mockRestore()
    }
  })
})

describe('SYNC-02 forceH264 远程直发拦截、压缩透传与转码回退 (S05–S07)', () => {
  it('S05 downloadVideo 在 videoSendMode=url 或 QQBot 时，forceH264: true 跳过远程直发走下载，普通 H.264 仍直发', async () => {
    state.upload = { videoSendMode: 'url', compress: false }
    const reply = vi.fn().mockResolvedValue({ message_id: 'ok' })
    const event = { reply, bot: { adapter: { id: 'QQBot' } } } as unknown as BaseEvent
    network.headers.mockResolvedValue({ 'content-range': 'bytes 0-1048575/1048576' })

    const remoteSent = await downloadVideo(event, {
      video_url: 'https://v.example.com/h264.mp4',
      title: { timestampTitle: 'h264.mp4', originTitle: 'h264.mp4' }
    })
    expect(remoteSent).toBe(true)
    expect(network.download).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith({ type: 'video', file: 'https://v.example.com/h264.mp4' })

    reply.mockClear()
    network.download.mockClear()
    network.download.mockImplementationOnce(async (config?: { filepath?: string }) => {
      const target = config?.filepath ?? join(state.dir, 'bvc1-dl.mp4')
      writeFileSync(target, 'bytevc1-data')
      return { filepath: target, totalBytes: 1024 * 1024 }
    })

    const localSent = await downloadVideo(event, {
      video_url: 'https://v.example.com/bvc1.mp4',
      title: { timestampTitle: 'bvc1.mp4', originTitle: 'bvc1.mp4' }
    }, { forceH264: true })
    expect(localSent).toBe(true)
    expect(network.download).toHaveBeenCalledOnce()
    expect(state.lastFfmpegArgs).toContain('libx264')
    expect(state.lastFfmpegArgs).toContain('avc1')
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ type: 'video', file: expect.stringContaining('tmp_h264_') }))
  })

  it('S06 forceH264: true 且超压缩阈值时向压缩分支透传 compatibleOutput: true', async () => {
    state.upload = { compress: true, compresstrigger: 50, compressvalue: 40 }
    const source = join(state.dir, 'large-bvc1.mp4')
    writeFileSync(source, 'large-bvc1')
    const reply = vi.fn().mockResolvedValue({ message_id: 'ok' })
    const event = { reply } as unknown as BaseEvent

    const ok = await uploadFile(event, { filepath: source, totalBytes: 80, originTitle: 'large' }, '', { forceH264: true })
    expect(ok).toBe(true)
    expect(state.lastFfmpegArgs).toEqual(expect.arrayContaining([
      '-map', '0:v:0',
      '-map', '0:a?',
      '-pix_fmt', 'yuv420p',
      '-tag:v', 'avc1',
      '-c:a', 'aac',
      '-profile:a', 'aac_low',
      '-b:a', '128k',
      '-movflags', '+faststart'
    ]))
  })

  it('S07 转码失败或无 deadlineMs 触发默认超时上限时回退发送原片并清理半成品', async () => {
    state.upload = { compress: false }
    state.failH264Transcode = true
    const source = join(state.dir, 'bvc1-fail.mp4')
    writeFileSync(source, 'origin-bvc1')
    const reply = vi.fn().mockResolvedValue({ message_id: 'ok' })
    const event = { reply } as unknown as BaseEvent
    const beforeFiles = new Set(readdirSync(state.dir))

    expect(await uploadFile(event, { filepath: source, totalBytes: 10, originTitle: 'fail' }, '', { forceH264: true })).toBe(true)
    expect(reply).toHaveBeenCalledWith({ type: 'video', file: `file://${source}` })
    expect(readdirSync(state.dir).filter(name => name.startsWith('tmp_h264_') && !beforeFiles.has(name))).toHaveLength(0)

    // 未传 deadlineMs 时走 DEFAULT_H264_TRANSCODE_TIMEOUT_MS (180_000ms) 独立超时兜底
    reply.mockClear()
    state.failH264Transcode = false
    state.hangH264Transcode = true
    const pending = uploadFile(event, { filepath: source, totalBytes: 10, originTitle: 'timeout' }, '', { forceH264: true })
    await vi.advanceTimersByTimeAsync(180_000)
    expect(await pending).toBe(true)
    expect(reply).toHaveBeenCalledWith({ type: 'video', file: `file://${source}` })
    expect(readdirSync(state.dir).filter(name => name.startsWith('tmp_h264_') && !beforeFiles.has(name))).toHaveLength(0)
  })

  it('S07 转码产物发送失败时回退尝试发送原片一次', async () => {
    state.upload = { compress: false }
    const source = join(state.dir, 'bvc1-send-fallback.mp4')
    writeFileSync(source, 'origin-bvc1')
    const reply = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ message_id: 'fallback-ok' })
    const event = { reply } as unknown as BaseEvent

    expect(await uploadFile(event, { filepath: source, totalBytes: 10, originTitle: 'fallback' }, '', { forceH264: true })).toBe(true)
    expect(reply).toHaveBeenCalledTimes(2)
    expect(reply.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ type: 'video', file: expect.stringContaining('tmp_h264_') }))
    expect(reply.mock.calls[1]?.[0]).toEqual({ type: 'video', file: `file://${source}` })
  })
})

describe('CE07 受管删除委托、同/跨 scope 持责与 HT04 端到端保护', () => {
  const tempRoots: string[] = []
  const makeRoot = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempRoots.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('HV05 受管同 scope 上传（含压缩产物）跳过 10 分钟旧 timer，gen0Manager.close() 后仍走 beginMediaUse 完成上传与预览登记，释放后由新代 sweep 回收', async () => {
    vi.useRealTimers()
    const actualCommon = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
    registerPreviewMock.mockImplementation((...args) => actualCommon.default.registerVideoPreview(...args))
    removeFileMock.mockImplementation((...args) => actualCommon.default.removeFile(...args))
    state.apiServer = true
    state.upload = { compress: true, compresstrigger: 100, compressvalue: 50 }

    const root = makeRoot('kkk-ce07-hv05-')
    const clock = { now: 10_000 }
    const lifecycle = createCacheLifecycle()
    const gen0Manager = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle,
      generation: 0,
      now: () => clock.now,
      policy: { mediaTtlMs: 1_000, minAgeMs: 0 }
    })
    const retainSpy = vi.spyOn(gen0Manager, 'retainFile')
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const sendStarted = Promise.withResolvers<void>()
    const sendRelease = Promise.withResolvers<{ message_id: string }>()

    let managedSource = ''
    let managedCompressed = ''
    let workspaceDir = ''
    let inFlightUpload!: Promise<boolean>

    try {
      await withMediaScope(gen0Manager, async () => {
        const dirs = currentMediaDirectories()
        expect(dirs).toBeDefined()
        workspaceDir = join(dirs!.video, '..')
        managedSource = join(dirs!.video, 'hv05_source.mp4')
        writeFileSync(managedSource, 'managed-video-source')

        await gen0Manager.close()
        expect(getCurrentCacheManager()).toBeUndefined()

        const fileInfo = { filepath: managedSource, totalBytes: 200 }
        const reply = vi.fn((payload: unknown) => {
          if (typeof payload === 'object' && payload !== null && !Array.isArray(payload) && (payload as { type?: string }).type === 'video') {
            sendStarted.resolve()
            return sendRelease.promise
          }
          return Promise.resolve({ message_id: 'notice' })
        }) as unknown as BaseEvent['reply']

        inFlightUpload = uploadFile(createEvent(reply), fileInfo, '').then(ok => {
          managedCompressed = fileInfo.filepath
          return ok
        })
        await sendStarted.promise
        managedCompressed = fileInfo.filepath
      })

      expect(retainSpy).not.toHaveBeenCalled()
      expect(getCurrentCacheManager()).toBeUndefined()
      expect(managedCompressed).not.toBe(managedSource)
      expect(managedCompressed.startsWith(join(workspaceDir, 'video'))).toBe(true)
      expect(existsSync(managedSource)).toBe(true)
      expect(existsSync(managedCompressed)).toBe(true)

      const gen1Manager = new CacheManager({
        htmlRoot: join(root, 'html'),
        mediaRoot: join(root, 'media'),
        lifecycle,
        generation: 1,
        now: () => clock.now,
        policy: { mediaTtlMs: 1_000, minAgeMs: 0 }
      })
      clock.now += 2_000
      await gen1Manager.sweep()
      expect(existsSync(managedSource)).toBe(true)
      expect(existsSync(managedCompressed)).toBe(true)

      const previewLogs = vi.mocked(logger.mark).mock.calls.flat().map(String)
      const tokenMatch = previewLogs.map(line => /\/kkk\/ssr\/video\/([0-9a-f]+)/.exec(line)).find(Boolean)
      expect(tokenMatch?.[1]).toBeTruthy()
      expect(actualCommon.default.validateVideoRequest(tokenMatch![1]!, gen0Manager)).toBe(managedCompressed)

      sendRelease.resolve({ message_id: 'video-sent' })
      expect(await inFlightUpload).toBe(true)

      const tenMinTimers = setTimeoutSpy.mock.calls.filter(([, delay]) => delay === TEN_MINUTES)
      expect(tenMinTimers).toHaveLength(0)
      expect(vi.mocked(logger.info).mock.calls.flat().join('\n')).not.toContain('将在 10 分钟后删除')
      expect(removeFileMock).not.toHaveBeenCalled()

      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))
      clock.now += 2_000
      await gen1Manager.sweep()
      expect(existsSync(workspaceDir)).toBe(false)
      await gen1Manager.close()
    } finally {
      setTimeoutSpy.mockRestore()
      sendRelease.resolve({ message_id: 'cleanup' })
    }
  })

  it('跨 scope 同根存活 manager 走 retainFile 获取独立消费者 lease：原 scope 释放后在途上传期间不被 sweep 删除，释放后可回收', async () => {
    vi.useRealTimers()
    const actualCommon = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
    registerPreviewMock.mockImplementation((...args) => actualCommon.default.registerVideoPreview(...args))

    const root = makeRoot('kkk-ce07-cross-retain-')
    const clock = { now: 20_000 }
    const lifecycle = createCacheLifecycle()
    const manager = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle,
      generation: 1,
      now: () => clock.now,
      policy: { mediaTtlMs: 500, minAgeMs: 0 }
    })
    const retainSpy = vi.spyOn(manager, 'retainFile')
    const sendStarted = Promise.withResolvers<void>()
    const sendRelease = Promise.withResolvers<{ message_id: string }>()

    let sourceInScopeA = ''
    let workspaceADir = ''
    let holdScopeA = () => {}

    try {
      await withMediaScope(manager, async () => {
        const dirs = currentMediaDirectories()!
        workspaceADir = join(dirs.video, '..')
        sourceInScopeA = join(dirs.video, 'cross_scope.mp4')
        writeFileSync(sourceInScopeA, 'cross-scope-video')
        holdScopeA = beginMediaUse()
      })

      let uploadPromise!: Promise<boolean>
      await withMediaScope(manager, async () => {
        const reply = vi.fn(() => {
          sendStarted.resolve()
          return sendRelease.promise
        }) as unknown as BaseEvent['reply']
        uploadPromise = uploadFile(createEvent(reply), { filepath: sourceInScopeA, totalBytes: 1 }, '')
        await sendStarted.promise
      })

      expect(retainSpy).toHaveBeenCalledWith(sourceInScopeA)
      holdScopeA()
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      clock.now += 2_000
      await manager.sweep()
      expect(existsSync(sourceInScopeA)).toBe(true)

      sendRelease.resolve({ message_id: 'cross-sent' })
      expect(await uploadPromise).toBe(true)

      clock.now += 2_000
      await manager.sweep()
      expect(existsSync(workspaceADir)).toBe(false)
    } finally {
      holdScopeA()
      sendRelease.resolve({ message_id: 'cleanup' })
      await manager.close()
    }
  })

  it('跨 scope／scope 外受管文件在无匹配存活 manager 的 3 种子场景下均立即抛 CACHE_CLOSED，不登记预览、不懒建 manager', async () => {
    vi.useRealTimers()
    const rootA = makeRoot('kkk-ce07-closed-a-')
    const rootB = makeRoot('kkk-ce07-closed-b-')
    const gen0Manager = new CacheManager({
      htmlRoot: join(rootA, 'html'),
      mediaRoot: join(rootA, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 0
    })
    const otherClosedManager = new CacheManager({
      htmlRoot: join(rootA, 'html'),
      mediaRoot: join(rootA, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 1
    })
    const otherRootLiveManager = new CacheManager({
      htmlRoot: join(rootB, 'html'),
      mediaRoot: join(rootB, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 1
    })
    const otherRootRetainSpy = vi.spyOn(otherRootLiveManager, 'retainFile')

    let orphanManagedFile = ''
    let holdOwner = () => {}
    try {
      await withMediaScope(gen0Manager, async () => {
        orphanManagedFile = join(currentMediaDirectories()!.video, 'orphan_video.mp4')
        writeFileSync(orphanManagedFile, 'orphan-bytes')
        holdOwner = beginMediaUse()
      })
      await gen0Manager.close()
      await otherClosedManager.close()
      expect(getCurrentCacheManager()).toBeUndefined()

      // 子场景 ①：脱离媒体 scope 裸调 uploadFile 且全局无存活 manager
      registerPreviewMock.mockClear()
      const reply1 = replyOk()
      await expect(uploadFile(createEvent(reply1), { filepath: orphanManagedFile, totalBytes: 1 }, '')).rejects.toMatchObject({ code: 'CACHE_CLOSED' })
      expect(registerPreviewMock).not.toHaveBeenCalled()
      expect(reply1).not.toHaveBeenCalled()
      expect(getCurrentCacheManager()).toBeUndefined()

      // 子场景 ②：在另一已关闭同根 manager 的 scope 内跨工作区上传
      registerPreviewMock.mockClear()
      const reply2 = replyOk()
      await expect((async () => {
        const { getMediaScopeStorage } = await import('../../src/module/utils/cache/runtime')
        return await getMediaScopeStorage().run({
          removeCache: true,
          manager: otherClosedManager,
          workspace: { path: join(rootA, 'media', 'media-other'), cleanup: async () => {}, release: async () => {} },
          directories: { video: join(rootA, 'media', 'media-other', 'video'), images: join(rootA, 'media', 'media-other', 'images') },
          uses: 1,
          ended: false,
          releaseResponsibility: () => {}
        }, async () => await uploadFile(createEvent(reply2), { filepath: orphanManagedFile, totalBytes: 1 }, ''))
      })()).rejects.toMatchObject({ code: 'CACHE_CLOSED' })
      expect(registerPreviewMock).not.toHaveBeenCalled()
      expect(reply2).not.toHaveBeenCalled()
      expect(getCurrentCacheManager()).toBeUndefined()

      // 子场景 ③：存在存活 manager 但管辖另一不同 mediaRoot（防落入 workspace.ts 静默 noop）
      registerPreviewMock.mockClear()
      const reply3 = replyOk()
      await withMediaScope(otherRootLiveManager, async () => {
        await expect(uploadFile(createEvent(reply3), { filepath: orphanManagedFile, totalBytes: 1 }, '')).rejects.toMatchObject({ code: 'CACHE_CLOSED' })
      })
      expect(otherRootRetainSpy).not.toHaveBeenCalled()
      expect(registerPreviewMock).not.toHaveBeenCalled()
      expect(reply3).not.toHaveBeenCalled()
      expect(getCurrentCacheManager()).toBeUndefined()
    } finally {
      holdOwner()
      await otherRootLiveManager.close()
    }
  })

  it('真实 Common.removeFile 在存活 manager 与离线孤儿受管工作区窗口下均跳过 unlink 且绝不懒建生产 manager', async () => {
    vi.useRealTimers()
    const actualCommon = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
    const root = makeRoot('kkk-ce07-remove-delegate-')
    const manager = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 0
    })
    const unlinkSpy = vi.spyOn(fs.promises, 'unlink')
    let managedFile = ''
    let hold = () => {}

    try {
      await withMediaScope(manager, async () => {
        managedFile = join(currentMediaDirectories()!.video, 'delegated.mp4')
        writeFileSync(managedFile, 'delegated')
        hold = beginMediaUse()
        expect(await actualCommon.default.removeFile(managedFile, true)).toBe(true)
        expect(existsSync(managedFile)).toBe(true)
        expect(unlinkSpy).not.toHaveBeenCalled()
        expect(getCurrentCacheManager()).toBeUndefined()
      })

      await manager.close()
      expect(getCurrentCacheManager()).toBeUndefined()
      expect(actualCommon.default.isOrphanManagedMediaFile(managedFile)).toBe(true)
      expect(await actualCommon.default.removeFile(managedFile, true)).toBe(true)
      expect(existsSync(managedFile)).toBe(true)
      expect(unlinkSpy).not.toHaveBeenCalled()
      expect(getCurrentCacheManager()).toBeUndefined()

      // 伪造 media-* 目录（无合法 .kkk-cache.json 与 owner.json）不误判为受管工作区
      const fakeDir = join(root, 'media', 'media-fake123', 'video')
      fs.mkdirSync(fakeDir, { recursive: true })
      const fakeFile = join(fakeDir, 'plain.mp4')
      writeFileSync(fakeFile, 'plain')
      expect(actualCommon.default.isOrphanManagedMediaFile(fakeFile)).toBe(false)
      expect(await actualCommon.default.removeFile(fakeFile, true)).toBe(true)
      expect(existsSync(fakeFile)).toBe(false)
      expect(getCurrentCacheManager()).toBeUndefined()
    } finally {
      hold()
      unlinkSpy.mockRestore()
    }
  })

  it('HV12 端到端 uploadFile 未受管 10 分钟 timer：同路径替换文件保留、未替换对照文件删除、不存在路径不挂悬空 timer', async () => {
    const actualCommon = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
    removeFileMock.mockImplementation((...args) => actualCommon.default.removeFile(...args))

    const missingVirtualPath = join(state.dir, 'nonexistent_virtual.mp4')
    expect(await uploadFile(createEvent(replyOk()), { filepath: missingVirtualPath, totalBytes: 1 }, '')).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    const replacedPath = writeSource('ht04_replaced.mp4')
    const controlPath = writeSource('ht04_control.mp4')
    expect(await uploadFile(createEvent(replyOk()), { filepath: replacedPath, totalBytes: 1 }, '')).toBe(true)
    expect(await uploadFile(createEvent(replyOk()), { filepath: controlPath, totalBytes: 1 }, '')).toBe(true)
    expect(vi.getTimerCount()).toBe(2)

    const replacementTmp = join(state.dir, 'ht04_newer_payload.mp4')
    writeFileSync(replacementTmp, 'brand-new-video-bytes-after-replacement')
    fs.renameSync(replacementTmp, replacedPath)

    await vi.advanceTimersByTimeAsync(TEN_MINUTES)
    await Promise.allSettled(removeFileMock.mock.results.filter(r => r.type === 'return').map(r => r.value))

    expect(existsSync(replacedPath)).toBe(true)
    expect(readFileSync(replacedPath, 'utf8')).toBe('brand-new-video-bytes-after-replacement')
    expect(existsSync(controlPath)).toBe(false)
  })
})
