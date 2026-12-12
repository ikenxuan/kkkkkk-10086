import type { ExecFileException } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `utils/media/ffmpeg.ts` 里 `loopVideoWithTransition` 的超时护栏。
 *
 * 用户那条「超时后子进程还跑了 70 分钟」的合辑日志是这里漏掉两样东西造成的：
 *
 * 1. **安静参数**：2880×2160 的 xfade 要编几十分钟，ffmpeg 一直往 stderr 刷进度行，
 *    顶满 `execFile` 默认的 1MB `maxBuffer` 后 Node 直接 kill 进程并报
 *    `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`，日志里看着像转码自己炸了。
 * 2. **abort signal**：守卫超时只让外层 Promise 先结束，不传 signal 的话子进程照旧编完，
 *    和后续任务抢 CPU —— 编码速度从 1.39x 掉到 0.159x 就是这么攒出来的。
 *
 * execFile 换成假的：真跑 ffmpeg 要看跑测机器装没装，而且一条 2880×2160 的 xfade
 * 本身就是分钟级的。
 */

const childProcessMock = vi.hoisted(() => ({
  execFile: vi.fn()
}))

vi.mock('node:child_process', () => ({
  execFile: childProcessMock.execFile
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: { removeFile: vi.fn() }
}))

globalThis.logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn()
} as unknown as typeof logger

const { loopVideoWithTransition, LOOP_VIDEO_MAX_BUFFER } = await import('../../src/module/utils/media/ffmpeg')

type ExecFileCallback = (
  error: ExecFileException | null,
  stdout: string,
  stderr: string
) => void

/** 一次被拦下来的 execFile 调用 */
interface RecordedCall {
  file: string
  args: string[]
  options: Record<string, unknown>
}

let calls: RecordedCall[] = []

/** 转码只有 ffmpeg 那一次，时长/帧率/音轨三路探测走的是 ffprobe */
const encodeCalls = (): RecordedCall[] => calls.filter(call => call.file === 'ffmpeg')

beforeEach(() => {
  calls = []

  childProcessMock.execFile.mockImplementation((
    file: string,
    args: string[],
    options: Record<string, unknown>,
    callback: ExecFileCallback
  ) => {
    calls.push({ file, args, options })

    if (file !== 'ffprobe') {
      callback(null, '', '')
      return
    }

    // 三路探测共用一个假进程，靠 -show_entries 的值区分
    const entries = args[args.indexOf('-show_entries') + 1]
    if (entries === 'stream=avg_frame_rate') callback(null, '30/1', '')
    else if (entries === 'stream=index') callback(null, '1', '')
    else callback(null, '3.0', '')
  })
})

const baseOptions = {
  inputPath: '/tmp/live.mp4',
  outputPath: '/tmp/loop.mp4',
  loopCount: 2,
  staticImagePath: '/tmp/cover.jpg'
}

describe('loopVideoWithTransition 的安静参数', () => {
  it('无 BGM 分支带上 -hide_banner / -loglevel error / -nostats，且排在输入前面', async () => {
    await loopVideoWithTransition(baseOptions)

    expect(encodeCalls()).toHaveLength(1)
    const { args } = encodeCalls()[0] as RecordedCall
    expect(args).toContain('-hide_banner')
    expect(args[args.indexOf('-loglevel') + 1]).toBe('error')
    expect(args).toContain('-nostats')
    // 三个都是全局选项，排到 -i 后面 ffmpeg 会当成输入/输出选项解析
    expect(args.indexOf('-hide_banner')).toBeLessThan(args.indexOf('-i'))
    expect(args.indexOf('-nostats')).toBeLessThan(args.indexOf('-i'))
  })

  it('BGM 分支同样带上，两条编码路径不能只修一条', async () => {
    await loopVideoWithTransition({ ...baseOptions, bgmPath: '/tmp/bgm.mp3' })

    const { args } = encodeCalls()[0] as RecordedCall
    expect(args).toContain('-hide_banner')
    expect(args[args.indexOf('-loglevel') + 1]).toBe('error')
    expect(args).toContain('-nostats')
    // 确认走的真是 BGM 那条分支，否则这条断言测的是上一个用例
    expect(args).toContain('-c:a')
  })
})

describe('loopVideoWithTransition 的 abort 与缓冲', () => {
  it('signal 和 maxBuffer 真的落进 execFile 的 options', async () => {
    const controller = new AbortController()

    await loopVideoWithTransition({ ...baseOptions, signal: controller.signal })

    const { options } = encodeCalls()[0] as RecordedCall
    // 必须是同一个 signal 对象：复制一份新的 AbortSignal 就 abort 不到这个子进程
    expect(options.signal).toBe(controller.signal)
    // 漏了 maxBuffer 就是 Node 的 1MB 默认值，长转码必然被 kill
    expect(options.maxBuffer).toBe(LOOP_VIDEO_MAX_BUFFER)
  })

  it('signal 已经 abort 时压根不 spawn，连 ffprobe 探测都不做', async () => {
    const controller = new AbortController()
    controller.abort(new Error('timeout'))

    const result = await loopVideoWithTransition({ ...baseOptions, signal: controller.signal })

    expect(result.success).toBe(false)
    // 超时已经发生还去排队转码，等于把 CPU 让给一个没人要的结果
    expect(calls).toHaveLength(0)
  })

  it('不传 signal 时 options 里不出现 signal，execFile 不会拿到 undefined 以外的东西', async () => {
    await loopVideoWithTransition(baseOptions)

    const { options } = encodeCalls()[0] as RecordedCall
    expect(options.signal).toBeUndefined()
    expect(options.maxBuffer).toBe(LOOP_VIDEO_MAX_BUFFER)
  })
})

describe('S2-T05 受管合成的逐步取消', () => {
  it('仅传signal的旧调用仍返回失败结果，不改成抛取消', async () => {
    const entered = Promise.withResolvers<void>()
    let finish: ExecFileCallback | undefined
    const controller = new AbortController()
    childProcessMock.execFile.mockImplementation((file: string, args: string[], options: Record<string, unknown>, callback: ExecFileCallback) => {
      calls.push({ file, args, options })
      if (file === 'ffmpeg') {
        finish = callback
        entered.resolve()
        return
      }
      callback(null, args.includes('stream=avg_frame_rate') ? '30/1' : '3', '')
    })
    const task = loopVideoWithTransition({ ...baseOptions, signal: controller.signal })
    const observed = task.then(value => ({ value }), error => ({ error }))
    try {
      await entered.promise
      expect(calls.filter(call => call.file === 'ffprobe').every(call => call.options.signal === undefined)).toBe(true)
      controller.abort(new Error('旧调用取消'))
      finish?.(Object.assign(new Error('旧进程退出'), { code: 'ABORT_ERR' }), '', '')
      expect(await observed).toEqual({ value: { success: false } })
    } finally {
      finish?.(null, '', '')
      await observed
    }
  })

  it.each([
    { stage: '源时长', target: 0, bgm: true },
    { stage: '帧率', target: 1, bgm: true },
    { stage: 'BGM时长', target: 2, bgm: true },
    { stage: '源音轨', target: 3, bgm: true },
    { stage: 'BGM编码', target: 4, bgm: true },
    { stage: '输出时长', target: 5, bgm: true },
    { stage: '无BGM编码', target: 2, bgm: false }
  ])('$stage 取消后等进程退出，禁止后继操作', async ({ target, bgm }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const entered = Promise.withResolvers<void>()
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: vi.fn() })
    let finish: ExecFileCallback | undefined
    const controller = new AbortController()
    const reason = new Error('合成已取消')
    let settled = 0
    childProcessMock.execFile.mockImplementation((file: string, args: string[], options: Record<string, unknown>, callback: ExecFileCallback) => {
      const index = calls.length
      calls.push({ file, args, options })
      if (index === target) {
        finish = callback
        entered.resolve()
        return child
      }
      const entries = args[args.indexOf('-show_entries') + 1]
      callback(null, entries === 'stream=avg_frame_rate' ? '30/1' : '3', '')
      return Object.assign(new EventEmitter(), { kill: vi.fn() })
    })
    const options = {
      ...baseOptions,
      bgmPath: bgm ? '/tmp/bgm.mp3' : undefined,
      mergeMode: 'continuous' as const,
      signal: controller.signal,
      killSignal: 'SIGTERM' as const
    }
    const task = loopVideoWithTransition(options)
    const observed = task.then(value => { settled += 1; return { value } }, error => { settled += 1; return { error } })
    try {
      await entered.promise
      expect(calls[target]?.options).not.toHaveProperty('signal')
      controller.abort(reason)
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
      await vi.advanceTimersByTimeAsync(5001)
      expect(settled).toBe(0)
      expect(calls).toHaveLength(target + 1)
      finish?.(null, '3', '')
      expect(await observed).toEqual({ error: reason })
      expect(calls).toHaveLength(target + 1)
      expect(settled).toBe(1)
    } finally {
      finish?.(null, '3', '')
      await observed
      vi.useRealTimers()
    }
  })
})
