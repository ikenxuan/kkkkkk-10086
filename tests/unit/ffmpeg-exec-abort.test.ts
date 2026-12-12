import { EventEmitter } from 'node:events'
import type { ExecFileException } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ffmpeg, ffprobe } from '@/module/utils/media/ffmpeg'

type ExecFileCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void

/** 带退出状态的假 child；emit('exit') 由用例自己触发 */
interface FakeChild extends EventEmitter {
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  kill: ReturnType<typeof vi.fn>
}

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  warn: vi.fn()
}))

vi.mock('node:child_process', () => ({ execFile: mocks.execFile }))
vi.mock('@/module/utils/primitives/logger', () => ({
  kkkLogger: { warn: mocks.warn, error: vi.fn(), info: vi.fn(), debug: vi.fn(), mark: vi.fn() }
}))

const execError = (fields: Partial<ExecFileException>): ExecFileException => Object.assign(new Error('exec failed'), fields)

const fakeChild = (exitCode: number | null = null): FakeChild =>
  Object.assign(new EventEmitter(), { exitCode, signalCode: null, kill: vi.fn() })

/**
 * 让 execFile 返回 child，并在 signal abort 时（而不是调用当下）以 error 回调。
 * @param child execFile 的返回值；传 undefined 模拟老替身
 * @param error 回调的 error
 */
const callbackOnAbort = (child: FakeChild | undefined, error: Partial<ExecFileException>) => {
  mocks.execFile.mockImplementation((_file: string, _args: string[], options: { signal?: AbortSignal }, callback: ExecFileCallback) => {
    options.signal?.addEventListener('abort', () => callback(execError(error), '', ''), { once: true })
    return child
  })
}

/**
 * 记下 Promise 是否已 settle。
 * @param promise 被观察的 Promise
 * @returns 读取状态的函数
 */
const track = <T>(promise: Promise<T>) => {
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  return () => settled
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  mocks.execFile.mockReset()
  mocks.warn.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('exec 被取消时的退出等待', () => {
  it.each([ffmpeg, ffprobe])('S2-T05 SIGTERM 自管退出超过五秒仍等待，迟到回调只完成一次', async execute => {
    const child = fakeChild()
    let finish: ExecFileCallback | undefined
    mocks.execFile.mockImplementation((_file: string, _args: string[], _options: unknown, callback: ExecFileCallback) => {
      finish = callback
      return child
    })
    const controller = new AbortController()
    let settlements = 0
    const task = execute(['-version'], { signal: controller.signal, killSignal: 'SIGTERM' })
    const observed = task.then(result => { settlements += 1; return result })
    try {
      expect(mocks.execFile.mock.calls[0]?.[2]).not.toHaveProperty('signal')
      controller.abort()
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
      await vi.advanceTimersByTimeAsync(5001)
      expect(settlements).toBe(0)
      expect(mocks.warn).not.toHaveBeenCalled()
      finish?.(execError({ killed: true, signal: 'SIGTERM' }), '', '')
      expect((await observed).status).toBe(false)
      finish?.(null, '', '')
      expect(settlements).toBe(1)
    } finally {
      finish?.(null, '', '')
      await observed
    }
  })

  it('E1 透传 signal 时等 child 退出后才返回', async () => {
    const child = fakeChild()
    callbackOnAbort(child, { code: 'ABORT_ERR' })
    const controller = new AbortController()
    const pending = ffmpeg(['-i', 'in.mp4', 'out.mp4'], { signal: controller.signal })
    const isSettled = track(pending)
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(isSettled()).toBe(false)
    child.emit('exit', null, 'SIGTERM')
    const result = await pending
    expect(result.status).toBe(false)
  })

  it('E2 child 一直不退时 5 秒后照常返回并打 warn', async () => {
    const child = fakeChild()
    callbackOnAbort(child, { code: 'ABORT_ERR' })
    const controller = new AbortController()
    const pending = ffmpeg(['-i', 'in.mp4', 'out.mp4'], { signal: controller.signal })
    const isSettled = track(pending)
    controller.abort()
    await vi.advanceTimersByTimeAsync(4999)
    expect(isSettled()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(isSettled()).toBe(true)
    expect(mocks.warn).toHaveBeenCalledTimes(1)
    expect(String(mocks.warn.mock.calls[0]?.[0])).toContain('被取消后 5 秒仍未退出')
  })

  it('E3 execFile 不返回 child（老替身）时立即返回', async () => {
    callbackOnAbort(undefined, { code: 'ABORT_ERR' })
    const controller = new AbortController()
    const pending = ffmpeg(['-version'], { signal: controller.signal })
    const isSettled = track(pending)
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(isSettled()).toBe(true)
  })

  it('E4 ENOENT（进程已有退出码）时立即返回', async () => {
    const child = fakeChild(-4058)
    mocks.execFile.mockImplementation((_file: string, _args: string[], _options: unknown, callback: ExecFileCallback) => {
      setTimeout(() => callback(execError({ code: 'ENOENT' }), '', ''), 0)
      return child
    })
    const pending = ffmpeg(['-version'], { signal: new AbortController().signal })
    const isSettled = track(pending)
    await vi.advanceTimersByTimeAsync(0)
    expect(isSettled()).toBe(true)
    expect((await pending).status).toBe(false)
  })

  it('E6 同时给 killSignal 时不把 signal 交给 execFile，abort 时自己 kill', async () => {
    const child = fakeChild()
    mocks.execFile.mockImplementation((_file: string, _args: string[], _options: unknown, callback: ExecFileCallback) => {
      child.kill.mockImplementation(() => {
        setTimeout(() => callback(execError({ killed: true, signal: 'SIGKILL' }), '', ''), 40)
      })
      return child
    })
    const controller = new AbortController()
    const pending = ffmpeg(['-i', 'in.mp4', 'out.mp4'], { signal: controller.signal, killSignal: 'SIGKILL' })
    const options = mocks.execFile.mock.calls[0]?.[2] as Record<string, unknown>
    expect('signal' in options).toBe(false)
    controller.abort()
    await vi.advanceTimersByTimeAsync(40)
    expect((await pending).status).toBe(false)
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('E7 进来时已 abort 且给了 killSignal 时不起进程', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await ffmpeg(['-i', 'in.mp4', 'out.mp4'], { signal: controller.signal, killSignal: 'SIGKILL' })
    expect(mocks.execFile).not.toHaveBeenCalled()
    expect(result.status).toBe(false)
  })

  it('E8 child 退出后清掉 5 秒计时器，不误报 warn', async () => {
    const child = fakeChild()
    callbackOnAbort(child, { code: 'ABORT_ERR' })
    const controller = new AbortController()
    const pending = ffmpeg(['-i', 'in.mp4', 'out.mp4'], { signal: controller.signal })
    controller.abort()
    await vi.advanceTimersByTimeAsync(400)
    child.emit('exit', null, 'SIGTERM')
    await pending
    await vi.advanceTimersByTimeAsync(5000)
    expect(mocks.warn).not.toHaveBeenCalled()
  })
})
