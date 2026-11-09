import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
  upload: {} as Record<string, unknown>,
  /** 每次压缩收到的输入路径，以及当时它在不在盘上 */
  compressInputs: [] as Array<{ path: string, existed: boolean }>
}))

// 照 Common.removeFile 的真实语义：removeCache 关着且没 force 就什么都不做
const removeFileMock = vi.hoisted(() => vi.fn(async (filepath: string, force = false) => {
  if (!state.removeCache && !force) return true
  const { rmSync } = await import('node:fs')
  rmSync(filepath, { force: true })
  return true
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    get tempDri () { return { video: state.dir, images: state.dir } },
    calculateBitrate: vi.fn(() => 100),
    getVideoFileSize: vi.fn(async () => 1),
    registerVideoPreview: vi.fn(() => ({ token: 'token' })),
    removeFile: removeFileMock
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    get app () { return { removeCache: state.removeCache } },
    get upload () { return state.upload },
    request: {}
  },
  resolveProxy: () => false
}))

vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {},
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
    const input = args[args.indexOf('-i') + 1] ?? ''
    const output = args[args.length - 1] ?? ''
    const existed = existsSync(input)
    state.compressInputs.push({ path: input, existed })
    if (!existed) return callback(new Error(`${input}: No such file or directory`), '', '')
    writeFileSync(output, 'compressed')
    return callback(null, '', '')
  }
}))

const { uploadFile } = await import('../../src/module/utils/host/upload')

state.dir = mkdtempSync(join(tmpdir(), 'kkk-upload-cleanup-'))

const TEN_MINUTES = 10 * 60 * 1000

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
  state.upload = {}
  state.compressInputs.length = 0
  removeFileMock.mockClear()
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
    video: (file: string) => ({ type: 'video', file })
  } as unknown as typeof segment
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(() => {
  rmSync(state.dir, { recursive: true, force: true })
})

describe('uploadFile 的临时文件收尾', () => {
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
      expect(removeFileMock).toHaveBeenCalledWith(source)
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
    expect(removeFileMock).toHaveBeenCalledWith(source)
    expect(existsSync(source)).toBe(false)
  })

  it('压缩提示发送抛错、uploadFile 整个 reject 时，源文件照样在 10 分钟后删掉', async () => {
    state.upload = { compress: true, compresstrigger: 100, compressvalue: 50 }
    const source = writeSource('tmp_reply_throws.mp4')
    const reply = vi.fn(async () => { throw new Error('reply rejected') })

    await expect(run(uploadFile(createEvent(reply), { filepath: source, totalBytes: 200 }, ''))).rejects.toThrow('reply rejected')

    await vi.advanceTimersByTimeAsync(TEN_MINUTES)
    expect(removeFileMock).toHaveBeenCalledWith(source)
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
