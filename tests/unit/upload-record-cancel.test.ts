import type { ChildProcess, ExecFileException, ExecFileOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { currentMediaDirectories, withMediaScope } from '../../src/module/utils/cache/media-scope'
import { CacheManager, createCacheLifecycle } from '../../src/module/utils/cache/workspace'

type DownloadConfig = { url: string, filepath: string, signal?: AbortSignal }
type ProcessCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void
type ProcessRun = {
  file: string
  args: string[]
  options: ExecFileOptions
  output?: string
  kill: ReturnType<typeof vi.fn>
  finish: (error?: ExecFileException | null) => void
}

const boundary = vi.hoisted(() => ({
  download: vi.fn<(config: DownloadConfig) => Promise<void>>(),
  execFile: vi.fn(),
  encode: vi.fn<(buffer: Uint8Array, rate: number) => Promise<{ data: Uint8Array }>>(),
  isSilk: vi.fn<(buffer: Uint8Array) => boolean>(),
  isWav: vi.fn<(buffer: Uint8Array) => boolean>(),
  pbEncode: vi.fn<(data: unknown) => Uint8Array>(),
  pbDecode: vi.fn(),
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), mark: vi.fn() },
  reportMedia: vi.fn()
}))

vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {
    constructor (private readonly config: DownloadConfig) {}
    async downloadStream (): Promise<void> { await boundary.download(this.config) }
  }
}))
vi.mock('node:child_process', () => ({ execFile: boundary.execFile }))
vi.mock('silk-wasm', () => ({
  isSilk: boundary.isSilk,
  isWav: boundary.isWav,
  encode: boundary.encode,
  getDuration: () => 12340,
  getWavFileInfo: () => ({ fmt: { sampleRate: 24000, numberOfChannels: 1, bitsPerSample: 16 } })
}))
vi.mock('../../src/runtime/import-host', () => ({
  importHost: async () => ({
    core: { pb: { encode: boundary.pbEncode, decode: boundary.pbDecode }, ApiRejection: Error }
  })
}))
vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: boundary.logger }))
vi.mock('../../src/module/utils/statistics/media-metrics', () => ({
  fromSeconds: (seconds: number) => seconds * 1000,
  reportMedia: boundary.reportMedia
}))

const root = fs.mkdtempSync(join(os.tmpdir(), 'kkk-s3-audio-'))
vi.spyOn(os, 'tmpdir').mockReturnValue(root)
const { default: UploadRecord } = await import('../../src/module/utils/media/UploadRecord')
const { pickReachableMusicUrl } = await import('../../src/module/platform/douyin/shared/music-url')
const realWrite = fs.promises.writeFile.bind(fs.promises)
const realCopy = fs.promises.copyFile.bind(fs.promises)
const realUnlink = fs.unlink.bind(fs)
const realReadSync = fs.readFileSync.bind(fs)
const realImmediate = setImmediate
const record = vi.fn((file: unknown) => ({ type: 'record', file }))
const sendUni = vi.fn<(service: string, body: Uint8Array | undefined) => Promise<unknown>>()
const post = vi.fn<typeof fetch>()
const runs: ProcessRun[] = []
const copies: string[] = []
const deletions: Promise<void>[] = []
let holdProcess: (run: ProcessRun) => boolean
let source: string

const gate = () => {
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  return {
    entered: entered.promise,
    open: released.resolve,
    pause: async () => {
      entered.resolve()
      await released.promise
    }
  }
}

const observe = <Value>(promise: Promise<Value>) => {
  let settled = false
  const done = promise.then(
    value => { settled = true; return { status: 'fulfilled' as const, value } },
    reason => { settled = true; return { status: 'rejected' as const, reason } }
  )
  return { done, settled: () => settled }
}

const event = (icqq = false): Parameters<typeof UploadRecord>[0] =>
  ({ bot: icqq ? { uin: 123, apk: { version: '9.0.50' }, sendUni } : { uin: 123 } }) as Parameters<typeof UploadRecord>[0]

const start = (icqq: boolean, signal?: AbortSignal, input: string | Buffer = source, transcoding = true) =>
  observe(UploadRecord(event(icqq), input, 0, transcoding, '音频简介', signal))

const expectCancelled = async (task: ReturnType<typeof start>, reason: unknown) => {
  expect(await task.done).toEqual({ status: 'rejected', reason })
  expect(record).not.toHaveBeenCalled()
  expect(boundary.pbEncode.mock.calls.filter(([data]) => (data as Record<number, unknown>)[1] === 4)).toHaveLength(0)
}

const expectClean = async () => {
  await Promise.all(deletions)
  expect(copies.length).toBeGreaterThan(0)
  for (const file of copies) expect(fs.existsSync(file), file).toBe(false)
  for (const run of runs) if (run.output) expect(fs.existsSync(run.output), run.output).toBe(false)
  expect(fs.existsSync(source)).toBe(true)
}

beforeEach(() => {
  vi.clearAllMocks()
  copies.length = 0
  runs.length = 0
  deletions.length = 0
  holdProcess = () => false
  source = join(root, 'original.audio')
  fs.writeFileSync(source, '#!SILK_V3 original')
  vi.stubGlobal('segment', { record })
  vi.stubGlobal('fetch', post)
  sendUni.mockResolvedValue(Buffer.from('response'))
  post.mockResolvedValue(new Response(null, { status: 200 }))
  boundary.pbEncode.mockReturnValue(Buffer.from('protobuf'))
  boundary.pbDecode.mockReturnValue({
    5: {
      5: 2130706433,
      6: 80,
      7: { toHex: () => 'fixture-upload-key' },
      11: { toHex: () => 'fixture-file-key', toBuffer: () => Buffer.from('fid') }
    }
  })
  boundary.isSilk.mockImplementation(buffer => Buffer.from(buffer).subarray(0, 9).toString().includes('SILK'))
  boundary.isWav.mockImplementation(buffer => Buffer.from(buffer).subarray(0, 4).toString() === 'RIFF')
  boundary.encode.mockResolvedValue({ data: Buffer.from('#!SILK_V3 encoded') })
  boundary.download.mockImplementation(async config => {
    await fs.promises.writeFile(config.filepath, '#!SILK_V3 downloaded')
  })
  vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (input, output, mode) => {
    copies.push(String(output))
    await realCopy(input, output, mode)
  })
  vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, data, options) => {
    if (!copies.includes(String(file))) copies.push(String(file))
    await realWrite(file, data, options)
  })
  vi.spyOn(fs, 'unlink').mockImplementation((file, callback) => {
    deletions.push(new Promise(resolve => realUnlink(file, error => { callback(error); resolve() })))
  })
  vi.spyOn(fs, 'unlinkSync')
  boundary.execFile.mockImplementation((file: string, args: string[], options: ExecFileOptions, callback: ProcessCallback) => {
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: vi.fn<ChildProcess['kill']>(() => true) })
    const output = file.includes('ffprobe') ? undefined : args.at(-1)
    if (output) fs.writeFileSync(output, args.includes('amr') ? '#!AMR\nencoded' : 'converted-audio')
    const run: ProcessRun = {
      file,
      args,
      options,
      output,
      kill: child.kill,
      finish: (error = null) => {
        callback(error, file.includes('ffprobe') ? '12.75\n' : '', '')
        child.emit('exit', error ? 1 : 0)
      }
    }
    runs.push(run)
    options.signal?.addEventListener('abort', () => {
      child.kill(options.killSignal ?? 'SIGTERM')
      callback(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }), '', '')
    }, { once: true })
    if (!holdProcess(run)) run.finish()
    return child
  })
})

afterEach(async () => {
  await Promise.all(deletions)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const name of fs.readdirSync(root)) fs.unlinkSync(join(root, name))
})

afterAll(() => { fs.rmdirSync(root) })

describe('S3 UploadRecord 取消与文件责任', () => {
  it.each([false, true])('S3-T01 入口已取消，ICQQ=%s，所有副作用为零', async icqq => {
    const controller = new AbortController()
    const reason = new Error('入口取消')
    controller.abort(reason)
    await expectCancelled(start(icqq, controller.signal, Buffer.from('audio')), reason)
    expect(copies).toHaveLength(0)
    expect(boundary.download).not.toHaveBeenCalled()
    expect(boundary.execFile).not.toHaveBeenCalled()
    expect(sendUni).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
    expect(boundary.reportMedia).not.toHaveBeenCalled()
  })

  it.each([
    [false, 'url'], [true, 'url'],
    [false, 'buffer'], [true, 'buffer'],
    [false, 'file'], [true, 'file']
  ] as const)('S3-T02 ICQQ=%s，%s 操作结束后才清副本', async (icqq, kind) => {
    const pending = gate()
    const controller = new AbortController()
    const reason = new Error('准备取消')
    const input = kind === 'url' ? 'https://audio.invalid/source' : kind === 'buffer' ? Buffer.from('#!SILK_V3 input') : `file://${source}`
    if (kind === 'url') {
      boundary.download.mockImplementation(async config => {
        await fs.promises.writeFile(config.filepath, '#!SILK_V3 download')
        await pending.pause()
      })
    } else if (kind === 'buffer') {
      vi.mocked(fs.promises.writeFile).mockImplementationOnce(async (file, data, options) => {
        copies.push(String(file))
        await realWrite(file, data, options)
        await pending.pause()
      })
    } else {
      vi.mocked(fs.promises.copyFile).mockImplementationOnce(async (input, output, mode) => {
        copies.push(String(output))
        await realCopy(input, output, mode)
        await pending.pause()
      })
    }
    const task = start(icqq, controller.signal, input)
    let operation: ReturnType<typeof observe> | undefined
    try {
      await pending.entered
      const operationMock = kind === 'url' ? boundary.download : kind === 'buffer' ? vi.mocked(fs.promises.writeFile) : vi.mocked(fs.promises.copyFile)
      operation = observe(operationMock.mock.results[0]!.value)
      controller.abort(reason)
      await realImmediate()
      expect(task.settled()).toBe(false)
      expect(fs.existsSync(copies[0]!)).toBe(true)
      expect(fs.unlink).not.toHaveBeenCalled()
      expect(fs.unlinkSync).not.toHaveBeenCalled()
      expect(boundary.execFile).not.toHaveBeenCalled()
      if (kind === 'url') expect(boundary.download.mock.calls[0]?.[0].signal).toBe(controller.signal)
      pending.open()
      await expectCancelled(task, reason)
      expect(sendUni).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
      await expectClean()
    } finally {
      pending.open()
      await Promise.all([operation?.done, task.done])
    }
  })

  it('S3-T02 副本交回时取消，外层仍接管清理责任', async () => {
    const controller = new AbortController()
    const reason = new Error('交接取消')
    const write = Promise.withResolvers<void>()
    vi.mocked(fs.promises.writeFile).mockImplementationOnce((file, data) => {
      copies.push(String(file))
      fs.writeFileSync(String(file), data as Uint8Array)
      return write.promise
    })
    const task = start(false, controller.signal, Buffer.from('#!SILK_V3 input'))
    const cancelAtHandoff = write.promise.then(() => { controller.abort(reason) })
    try {
      write.resolve()
      await cancelAtHandoff
      await expectCancelled(task, reason)
      expect(boundary.isSilk).not.toHaveBeenCalled()
      await expectClean()
    } finally {
      write.resolve()
      await Promise.all([write.promise, cancelAtHandoff, task.done])
    }
  })

  it.each([
    ['wav', false], ['wav', true], ['pcm', false], ['pcm', true]
  ] as const)('S3-T03 %s encode 迟到，拒绝=%s，不进入后继', async (kind, rejects) => {
    fs.writeFileSync(source, kind === 'wav' ? 'RIFF wav input' : 'mp3 input')
    const pending = gate()
    const controller = new AbortController()
    const reason = new Error('编码取消')
    boundary.encode.mockImplementation(async () => {
      await pending.pause()
      if (rejects) throw new Error('编码失败')
      return { data: Buffer.from('#!SILK_V3 late') }
    })
    const task = start(false, controller.signal)
    let operation: ReturnType<typeof observe> | undefined
    try {
      await pending.entered
      operation = observe(boundary.encode.mock.results[0]!.value)
      controller.abort(reason)
      await realImmediate()
      expect(task.settled()).toBe(false)
      expect(fs.existsSync(copies[0]!)).toBe(true)
      if (kind === 'pcm') expect(fs.existsSync(runs[0]!.output!)).toBe(true)
      expect(fs.unlink).not.toHaveBeenCalled()
      expect(fs.unlinkSync).not.toHaveBeenCalled()
      pending.open()
      await expectCancelled(task, reason)
      expect(runs).toHaveLength(kind === 'pcm' ? 1 : 0)
      expect(sendUni).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
      await expectClean()
    } finally {
      pending.open()
      await Promise.all([operation?.done, task.done])
    }
  })

  it.each([false, true])('S3-T04 sendUni 迟到，拒绝=%s，POST 为零', async rejects => {
    const pending = gate()
    const controller = new AbortController()
    const reason = new Error('上传协商取消')
    sendUni.mockImplementation(async () => {
      await pending.pause()
      if (rejects) throw new Error('协商失败')
      return Buffer.from('late')
    })
    const task = start(true, controller.signal)
    let operation: ReturnType<typeof observe> | undefined
    try {
      await pending.entered
      operation = observe(sendUni.mock.results[0]!.value)
      controller.abort(reason)
      await realImmediate()
      expect(task.settled()).toBe(false)
      expect(fs.existsSync(copies[0]!)).toBe(true)
      expect(fs.unlink).not.toHaveBeenCalled()
      expect(fs.unlinkSync).not.toHaveBeenCalled()
      pending.open()
      await expectCancelled(task, reason)
      expect(post).not.toHaveBeenCalled()
      expect(boundary.pbDecode).not.toHaveBeenCalled()
      await expectClean()
    } finally {
      pending.open()
      await Promise.all([operation?.done, task.done])
    }
  })

  it.each([false, true])('S3-T05 POST 迟到，拒绝=%s，结果不可发送', async rejects => {
    const pending = gate()
    const controller = new AbortController()
    const reason = new Error('资源上传取消')
    post.mockImplementation(async () => {
      await pending.pause()
      if (rejects) throw new Error('POST失败')
      return new Response(null, { status: 200 })
    })
    const task = start(true, controller.signal)
    let operation: ReturnType<typeof observe> | undefined
    try {
      await pending.entered
      operation = observe(post.mock.results[0]!.value)
      expect(post.mock.calls[0]?.[1]?.signal).toBe(controller.signal)
      controller.abort(reason)
      await realImmediate()
      expect(task.settled()).toBe(false)
      expect(fs.existsSync(copies[0]!)).toBe(true)
      expect(fs.unlink).not.toHaveBeenCalled()
      expect(fs.unlinkSync).not.toHaveBeenCalled()
      pending.open()
      await expectCancelled(task, reason)
      await expectClean()
    } finally {
      pending.open()
      await Promise.all([operation?.done, task.done])
    }
  })

  it.each(['pcm', 'amr', 'probe'] as const)('S3-T06 %s 收到 SIGTERM 后 5001ms 仍等待真实结束', async kind => {
    fs.writeFileSync(source, 'mp3 input')
    if (kind === 'amr') boundary.isSilk.mockImplementation(() => { throw new Error('silk unavailable') })
    const entered = Promise.withResolvers<ProcessRun>()
    holdProcess = run => { entered.resolve(run); return runs.length === 1 }
    const controller = new AbortController()
    const reason = new Error('进程取消')
    const task = start(kind === 'probe', controller.signal)
    let child: ProcessRun | undefined
    try {
      child = await entered.promise
      expect(child.file.includes('ffprobe')).toBe(kind === 'probe')
      if (kind === 'amr') expect(child.args).toContain('amr')
      if (kind === 'pcm') expect(child.args).toContain('s16le')
      vi.useFakeTimers()
      controller.abort(reason)
      await vi.advanceTimersByTimeAsync(5001)
      expect(child.options.killSignal).toBe('SIGTERM')
      expect(child.options.signal).toBeUndefined()
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
      expect(task.settled()).toBe(false)
      expect(fs.existsSync(copies[0]!)).toBe(true)
      if (child.output) expect(fs.existsSync(child.output)).toBe(true)
      child.finish(Object.assign(new Error('terminated'), { code: 'TERM' }))
      await expectCancelled(task, reason)
      expect(runs).toHaveLength(1)
      expect(sendUni).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
      await expectClean()
    } finally {
      child?.finish()
      await task.done
    }
  })

  it('S3-T07 大文件转换中取消，部分 mp3 等真实退出后删除一次', async () => {
    fs.writeFileSync(source, Buffer.alloc(10485760, 1))
    const entered = Promise.withResolvers<ProcessRun>()
    holdProcess = run => { entered.resolve(run); return runs.length === 1 }
    const controller = new AbortController()
    const reason = new Error('大文件转换取消')
    const task = start(true, controller.signal)
    let child: ProcessRun | undefined
    try {
      child = await entered.promise
      expect(child.args).toEqual(['-y', '-i', copies[0], '-fs', '10485600', '-ab', '128k', `${copies[0]}.mp3`])
      vi.useFakeTimers()
      controller.abort(reason)
      await vi.advanceTimersByTimeAsync(5001)
      expect(child.options.killSignal).toBe('SIGTERM')
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
      expect(task.settled()).toBe(false)
      expect(fs.existsSync(child.output!)).toBe(true)
      expect(fs.existsSync(copies[0]!)).toBe(true)
      child.finish(Object.assign(new Error('terminated'), { code: 'TERM' }))
      await expectCancelled(task, reason)
      expect(runs).toHaveLength(1)
      expect(fs.unlinkSync).toHaveBeenCalledExactlyOnceWith(child.output)
      expect(sendUni).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
      await expectClean()
    } finally {
      child?.finish()
      await task.done
    }
  })

  it('S3-T08 转换回调成功时取消，不开始读取或 probe', async () => {
    fs.writeFileSync(source, Buffer.alloc(10485760, 2))
    const entered = Promise.withResolvers<ProcessRun>()
    holdProcess = run => { entered.resolve(run); return runs.length === 1 }
    const controller = new AbortController()
    const reason = new Error('转换交接取消')
    const read = vi.spyOn(fs, 'readFileSync')
    const task = start(true, controller.signal)
    let child: ProcessRun | undefined
    try {
      child = await entered.promise
      child.finish()
      controller.abort(reason)
      await expectCancelled(task, reason)
      expect(read.mock.calls.filter(([file]) => String(file).endsWith('.mp3'))).toHaveLength(0)
      expect(runs).toHaveLength(1)
      expect(fs.unlinkSync).toHaveBeenCalledExactlyOnceWith(child.output)
      expect(sendUni).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
      await expectClean()
    } finally {
      child?.finish()
      await task.done
    }
  })

  it('S3-T08 mp3 读取结束时取消，不开始 probe', async () => {
    fs.writeFileSync(source, Buffer.alloc(10485760, 3))
    const controller = new AbortController()
    const reason = new Error('读取交接取消')
    vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
      const result = realReadSync(...args)
      if (String(args[0]).endsWith('.mp3')) controller.abort(reason)
      return result
    })
    const task = start(true, controller.signal)
    await expectCancelled(task, reason)
    expect(runs).toHaveLength(1)
    expect(fs.unlinkSync).toHaveBeenCalledExactlyOnceWith(`${copies[0]}.mp3`)
    expect(sendUni).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
    await expectClean()
  })

  it('S3-T09 大文件 probe 中取消，mp3 保留到 probe 真实退出', async () => {
    fs.writeFileSync(source, Buffer.alloc(10485760, 4))
    const entered = Promise.withResolvers<ProcessRun>()
    holdProcess = run => {
      if (!run.file.includes('ffprobe')) return false
      entered.resolve(run)
      return runs.length === 2
    }
    const controller = new AbortController()
    const reason = new Error('大文件探测取消')
    const task = start(true, controller.signal)
    let child: ProcessRun | undefined
    try {
      child = await entered.promise
      const mp3 = `${copies[0]}.mp3`
      expect(child.args).toEqual(['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', mp3])
      vi.useFakeTimers()
      controller.abort(reason)
      await vi.advanceTimersByTimeAsync(5001)
      expect(child.options.killSignal).toBe('SIGTERM')
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
      expect(task.settled()).toBe(false)
      expect(fs.existsSync(mp3)).toBe(true)
      expect(fs.existsSync(copies[0]!)).toBe(true)
      child.finish()
      await expectCancelled(task, reason)
      expect(runs).toHaveLength(2)
      expect(fs.unlinkSync).toHaveBeenCalledExactlyOnceWith(mp3)
      expect(sendUni).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
      await expectClean()
    } finally {
      child?.finish()
      await task.done
    }
  })

  it.each(['success', 'convert-fail', 'read-fail', 'probe-fail'] as const)('S3-T10 无 signal 大文件 %s 均清理 mp3', async mode => {
    fs.writeFileSync(source, Buffer.alloc(10485760, 5))
    holdProcess = run => {
      if ((mode === 'convert-fail' && !run.file.includes('ffprobe')) || (mode === 'probe-fail' && run.file.includes('ffprobe'))) {
        run.finish(new Error('process failed'))
        return true
      }
      return false
    }
    if (mode === 'read-fail') {
      vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
        if (String(args[0]).endsWith('.mp3')) throw new Error('read failed')
        return realReadSync(...args)
      })
    }
    const result = await UploadRecord(event(true), source, 0, false, '音频简介')
    expect(result).toEqual({ type: 'record', file: `protobuf://${Buffer.from('protobuf').toString('base64')}` })
    const body = post.mock.calls[0]?.[1]?.body
    const expectedBody = mode === 'success' ? Buffer.from('converted-audio') : fs.readFileSync(source)
    expect(Buffer.isBuffer(body) && body.equals(expectedBody)).toBe(true)
    expect(boundary.pbEncode.mock.calls.at(-1)?.[0]).toMatchObject({ 19: mode === 'success' ? 12 : 299, 30: { 8: '音频简介' } })
    expect(runs).toHaveLength(mode === 'convert-fail' || mode === 'read-fail' ? 1 : 2)
    expect(fs.unlinkSync).toHaveBeenCalledExactlyOnceWith(`${copies[0]}.mp3`)
    for (const run of runs) {
      expect(run.options.signal).toBeUndefined()
      expect(run.options.killSignal).toBeUndefined()
    }
    await expectClean()
  })

  it('S3-T14 普通适配器旧调用返回 SILK record', async () => {
    const result = await UploadRecord(event(), source)
    expect(result).toEqual({ type: 'record', file: `base64://${fs.readFileSync(source).toString('base64')}` })
    expect(runs).toHaveLength(0)
    expect(boundary.reportMedia).toHaveBeenCalledExactlyOnceWith({ kind: 'audio' })
    await expectClean()
  })

  it('S3-T14 PCM 失败仍走 AMR 降级', async () => {
    fs.writeFileSync(source, 'mp3 input')
    holdProcess = run => {
      if (!run.args.includes('s16le')) return false
      run.finish(new Error('PCM failed'))
      return true
    }
    const result = await UploadRecord(event(), source)
    expect(result).toEqual({ type: 'record', file: `base64://${Buffer.from('#!AMR\nencoded').toString('base64')}` })
    expect(runs).toHaveLength(2)
    expect(runs[1]?.args).toContain('amr')
    await expectClean()
  })

  it.each(['transcode', 'sendUni', 'post', 'resource'] as const)('S3-T14 非取消 %s 失败仍返回原输入', async mode => {
    if (mode === 'transcode') {
      fs.writeFileSync(source, 'mp3 input')
      holdProcess = run => { run.finish(new Error('conversion failed')); return true }
    } else if (mode === 'sendUni') sendUni.mockRejectedValue(new Error('sendUni failed'))
    else if (mode === 'post') post.mockRejectedValue(new Error('POST failed'))
    else boundary.pbDecode.mockReturnValue({ 5: { 2: 7, 3: 'resource rejected' } })
    expect(await UploadRecord(event(mode !== 'transcode'), source)).toEqual({ type: 'record', file: source })
    if (mode !== 'transcode') expect(boundary.logger.error).toHaveBeenCalledWith('上传语音失败:', expect.any(Error))
    await expectClean()
  })

  it('S3-T14 ICQQ 旧调用保留 seconds、brief 和 transcoding=false', async () => {
    const result = await UploadRecord(event(true), source, 42, false, '旧简介')
    expect(result).toEqual({ type: 'record', file: `protobuf://${Buffer.from('protobuf').toString('base64')}` })
    expect(boundary.pbEncode.mock.calls.at(-1)?.[0]).toMatchObject({ 19: 42, 29: 0, 30: { 8: '旧简介' } })
    expect(fs.promises.writeFile).not.toHaveBeenCalled()
    expect(post.mock.calls[0]?.[1]?.signal).toBeUndefined()
    expect(boundary.encode).not.toHaveBeenCalled()
    await expectClean()
  })
})

describe('S3 原声候选的父取消', () => {
  const urls = ['https://first.invalid/audio', 'https://second.invalid/audio']

  it.each([0, 1, 2])('S3-T11 已取消，%s 个候选均拒绝且不探测', async count => {
    const controller = new AbortController()
    const reason = new Error('候选入口取消')
    controller.abort(reason)
    await expect(pickReachableMusicUrl(urls.slice(0, count), { signal: controller.signal, fetchImpl: post })).rejects.toBe(reason)
    expect(post).not.toHaveBeenCalled()
  })

  it('S3-T11 已取消且缺 fetch 仍拒绝', async () => {
    const controller = new AbortController()
    const reason = new Error('无fetch取消')
    controller.abort(reason)
    vi.stubGlobal('fetch', undefined)
    await expect(pickReachableMusicUrl(urls, { signal: controller.signal })).rejects.toBe(reason)
  })

  it('S3-T11 无 signal 单候选免探测', async () => {
    expect(await pickReachableMusicUrl([urls[0]!], { fetchImpl: post })).toBe(urls[0])
    expect(post).not.toHaveBeenCalled()
  })

  it.each([
    ['fetch', false], ['fetch', true], ['body', false], ['body', true]
  ] as const)('S3-T12 %s pending 时取消，拒绝=%s，不探测下一候选', async (phase, rejects) => {
    vi.useFakeTimers()
    const pending = gate()
    const controller = new AbortController()
    const reason = new Error('候选取消')
    const response = new Response('audio', { status: 206 })
    if (phase === 'body') {
      vi.spyOn(response, 'arrayBuffer').mockImplementation(async () => {
        await pending.pause()
        if (rejects) throw new Error('body failed')
        return new ArrayBuffer(1)
      })
    }
    post.mockImplementation(async () => {
      if (phase === 'fetch') {
        await pending.pause()
        if (rejects) throw new Error('fetch failed')
      }
      return response
    })
    const task = observe(pickReachableMusicUrl(urls, { signal: controller.signal, fetchImpl: post }))
    let operation: ReturnType<typeof observe> | undefined
    try {
      await pending.entered
      operation = phase === 'fetch' ? observe(post.mock.results[0]!.value) : observe(vi.mocked(response.arrayBuffer).mock.results[0]!.value)
      controller.abort(reason)
      await realImmediate()
      expect(post.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(task.settled()).toBe(false)
      pending.open()
      expect(await task.done).toEqual({ status: 'rejected', reason })
      expect(post).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      pending.open()
      await Promise.all([operation?.done, task.done])
    }
  })

  it.each([false, true])('S3-T13 8000ms 只取消当前候选，父 signal=%s', async withParent => {
    vi.useFakeTimers()
    const first = gate()
    const second = gate()
    let probeSignal: AbortSignal | null | undefined
    post.mockImplementationOnce(async (_url, options) => {
      probeSignal = options?.signal
      await first.pause()
      probeSignal?.throwIfAborted()
      return new Response(null, { status: 500 })
    }).mockImplementationOnce(async () => {
      await second.pause()
      return new Response('audio', { status: 200 })
    })
    const controller = new AbortController()
    const task = observe(pickReachableMusicUrl(urls, { fetchImpl: post, signal: withParent ? controller.signal : undefined }))
    try {
      await first.entered
      await vi.advanceTimersByTimeAsync(7999)
      expect(probeSignal?.aborted).toBe(false)
      expect(post).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(probeSignal?.aborted).toBe(true)
      expect(controller.signal.aborted).toBe(false)
      expect(task.settled()).toBe(false)
      expect(post).toHaveBeenCalledTimes(1)
      first.open()
      await second.entered
      expect(post.mock.calls.map(([url]) => url)).toEqual(urls)
      expect(post.mock.calls[0]?.[1]?.headers).toEqual({ Range: 'bytes=0-2047', Referer: 'https://www.douyin.com/' })
      second.open()
      expect(await task.done).toEqual({ status: 'fulfilled', value: urls[1] })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      first.open()
      second.open()
      await task.done
    }
  })

  it('S3-T13 自定义 timeout/probeBytes、全失败 undefined', async () => {
    vi.useFakeTimers()
    const pending = gate()
    let probeSignal: AbortSignal | null | undefined
    post.mockImplementationOnce(async (_url, options) => {
      probeSignal = options?.signal
      await pending.pause()
      probeSignal?.throwIfAborted()
      return new Response(null, { status: 500 })
    }).mockResolvedValueOnce(new Response(null, { status: 404 }))
    const task = observe(pickReachableMusicUrl(urls, { fetchImpl: post, timeoutMs: 25, probeBytes: 99 }))
    try {
      await pending.entered
      await vi.advanceTimersByTimeAsync(24)
      expect(probeSignal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(probeSignal?.aborted).toBe(true)
      pending.open()
      expect(await task.done).toEqual({ status: 'fulfilled', value: undefined })
      expect(post.mock.calls[0]?.[1]?.headers).toEqual({ Range: 'bytes=0-99', Referer: 'https://www.douyin.com/' })
      expect(post).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      pending.open()
      await task.done
    }
  })

  it.each([200, 206])('S3-T13 HTTP %s 普通 body 错误仍认定可达', async status => {
    const response = new Response(null, { status })
    vi.spyOn(response, 'arrayBuffer').mockRejectedValue(new Error('body failed'))
    post.mockResolvedValue(response)
    expect(await pickReachableMusicUrl(urls, { fetchImpl: post, signal: new AbortController().signal })).toBe(urls[0])
    expect(post).toHaveBeenCalledTimes(1)
  })
})

describe('CE06 UploadRecord 受管作用域下取消与完成', () => {
  const createManagedHarness = () => {
    const managedRoot = fs.mkdtempSync(join(root, 'ce06-managed-'))
    const releasePromises: Array<Promise<void>> = []
    const manager = new CacheManager({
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
    return {
      managedRoot,
      manager,
      waitReleases: async () => { await Promise.allSettled(releasePromises) },
      dispose: async () => {
        await Promise.allSettled(releasePromises)
        await manager.close()
        fs.rmSync(managedRoot, { recursive: true, force: true })
      }
    }
  }

  it('CE06-T04 受管目录（位于 TMP_DIR 子目录内）正常完成与降级均跳过直接 unlink/unlinkSync', async () => {
    const harness = createManagedHarness()
    try {
      let managedVideoDir = ''
      const largeSource = join(harness.managedRoot, 'large-origin.mp3')
      fs.writeFileSync(largeSource, 'plain-large-mp3')
      fs.truncateSync(largeSource, 10485760)
      fs.writeFileSync(source, 'plain-mp3-source')

      await withMediaScope(harness.manager, async () => {
        managedVideoDir = currentMediaDirectories()!.video
        expect(managedVideoDir.startsWith(join(harness.managedRoot, 'media'))).toBe(true)

        const pcmResult = await UploadRecord(event(false), source, 0, true, '音频简介')
        expect(pcmResult).toEqual({
          type: 'record',
          file: `base64://${Buffer.from('#!SILK_V3 encoded').toString('base64')}`
        })

        boundary.encode.mockRejectedValueOnce(new Error('encode failed'))
        const fallbackResult = await UploadRecord(event(false), Buffer.from('plain-fallback-mp3'), 0, true, '音频简介')
        expect(fallbackResult).toEqual({
          type: 'record',
          file: `base64://${Buffer.from('#!AMR\nencoded').toString('base64')}`
        })

        const icqqResult = await UploadRecord(event(true), largeSource, 0, true, '音频简介')
        expect(icqqResult).toEqual({
          type: 'record',
          file: `protobuf://${Buffer.from('protobuf').toString('base64')}`
        })

        const names = fs.readdirSync(managedVideoDir)
        expect(names.some(name => name.endsWith('.pcm'))).toBe(true)
        expect(names.some(name => name.endsWith('.mp3'))).toBe(true)
      })

      expect(fs.unlink).not.toHaveBeenCalled()
      expect(fs.unlinkSync).not.toHaveBeenCalled()
      expect(deletions).toHaveLength(0)
      expect(fs.existsSync(source)).toBe(true)
      expect(fs.existsSync(largeSource)).toBe(true)

      await harness.waitReleases()
      expect(fs.existsSync(managedVideoDir)).toBe(true)
      await harness.manager.sweep()
      expect(fs.existsSync(managedVideoDir)).toBe(false)
    } finally {
      await harness.dispose()
    }
  })

  it('CE06-T04b 受管目录（位于 TMP_DIR 子目录内）下载与转码取消保持 S3 取消语义且跳过直接 unlink/unlinkSync', async () => {
    const harness = createManagedHarness()
    const dlGate = gate()
    const pendingTasks: Array<Promise<unknown>> = []
    let heldRun: ProcessRun | undefined
    let largeHeldRun: ProcessRun | undefined
    try {
      const largeSource = join(harness.managedRoot, 'large-cancel-origin.mp3')
      fs.writeFileSync(largeSource, Buffer.alloc(10485760, 1))

      await withMediaScope(harness.manager, async () => {
        const managedVideoDir = currentMediaDirectories()!.video

        let downloadedPath = ''
        boundary.download.mockImplementationOnce(async cfg => {
          downloadedPath = cfg.filepath
          await fs.promises.writeFile(cfg.filepath, 'partial-managed-download')
          await dlGate.pause()
          cfg.signal?.throwIfAborted()
        })
        const dlController = new AbortController()
        const dlReason = new Error('受管下载取消')
        const dlTask = start(false, dlController.signal, 'https://audio.invalid/ce06-cancel')
        pendingTasks.push(dlTask.done)

        await dlGate.entered
        dlController.abort(dlReason)
        dlGate.open()
        await expectCancelled(dlTask, dlReason)

        expect(downloadedPath.startsWith(managedVideoDir)).toBe(true)
        expect(fs.existsSync(downloadedPath)).toBe(true)
        expect(fs.unlink).not.toHaveBeenCalled()
        expect(fs.unlinkSync).not.toHaveBeenCalled()

        const procEntered = Promise.withResolvers<ProcessRun>()
        holdProcess = run => {
          if (run.args.includes('s16le')) {
            procEntered.resolve(run)
            return true
          }
          return false
        }
        const procController = new AbortController()
        const procReason = new Error('受管转码取消')
        const procTask = start(false, procController.signal, Buffer.from('plain-mp3-proc-cancel'))
        pendingTasks.push(procTask.done)

        heldRun = await procEntered.promise
        procController.abort(procReason)
        expect(heldRun.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
        expect(procTask.settled()).toBe(false)
        heldRun.finish(Object.assign(new Error('terminated'), { code: 'TERM' }))
        await expectCancelled(procTask, procReason)

        expect(heldRun.output?.startsWith(managedVideoDir)).toBe(true)
        expect(fs.existsSync(heldRun.output!)).toBe(true)
        expect(fs.unlink).not.toHaveBeenCalled()
        expect(fs.unlinkSync).not.toHaveBeenCalled()

        const largeEntered = Promise.withResolvers<ProcessRun>()
        holdProcess = run => {
          if (run.output?.endsWith('.mp3')) {
            largeEntered.resolve(run)
            return true
          }
          return false
        }
        const largeController = new AbortController()
        const largeReason = new Error('受管大文件转换取消')
        const largeTask = start(true, largeController.signal, largeSource)
        pendingTasks.push(largeTask.done)

        largeHeldRun = await largeEntered.promise
        largeController.abort(largeReason)
        expect(largeHeldRun.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
        expect(largeTask.settled()).toBe(false)
        largeHeldRun.finish(Object.assign(new Error('terminated'), { code: 'TERM' }))
        await expectCancelled(largeTask, largeReason)

        expect(largeHeldRun.output?.startsWith(managedVideoDir)).toBe(true)
        expect(fs.existsSync(largeHeldRun.output!)).toBe(true)
        expect(fs.existsSync(largeSource)).toBe(true)
        expect(fs.unlink).not.toHaveBeenCalled()
        expect(fs.unlinkSync).not.toHaveBeenCalled()
      })

      await harness.waitReleases()
      await harness.manager.sweep()
      expect(fs.existsSync(join(harness.managedRoot, 'large-cancel-origin.mp3'))).toBe(true)
    } finally {
      dlGate.open()
      heldRun?.finish()
      largeHeldRun?.finish()
      await Promise.allSettled(pendingTasks)
      await harness.dispose()
    }
  })
})
