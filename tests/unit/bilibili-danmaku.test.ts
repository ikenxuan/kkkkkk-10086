import fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { burnDanmaku, type DanmakuItem, type DanmakuOptions } from '@/module/platform/common/danmaku'
import type { FFmpegExecOptions, FFmpegExecResult } from '@/module/utils/media/ffmpeg'

const mocks = vi.hoisted(() => ({
  ffprobe: vi.fn<(args: string[]) => Promise<FFmpegExecResult>>(),
  ffmpeg: vi.fn<(args: string[], options?: FFmpegExecOptions) => Promise<FFmpegExecResult>>(),
  error: vi.fn(),
  warn: vi.fn()
}))

// FFmpeg 会静态加载 Common；只拦进程和日志边界，避免真实宿主配置进入测试。
vi.mock('@/module/utils/media/ffmpeg', () => ({
  ffprobe: mocks.ffprobe,
  ffmpeg: mocks.ffmpeg,
  FFMPEG_QUIET_ARGS: ['-hide_banner', '-loglevel', 'error', '-nostats'],
  FFMPEG_MAX_BUFFER: 16777216
}))
vi.mock('@/module/utils/primitives/logger', () => ({
  kkkLogger: { error: mocks.error, warn: mocks.warn }
}))

const videoPath = String.raw`C:\danmaku-test\input.mp4`
const outputPath = String.raw`C:\danmaku-test\output.mp4`
const assPath = String.raw`C:\danmaku-test\input_bilibili_danmaku.ass`
let assWrites: string[] = []

const captureAss = async (items: DanmakuItem[], options: DanmakuOptions = {}) => {
  expect(await burnDanmaku('bilibili', videoPath, items, outputPath, options)).toBe(true)
  expect(assWrites).toHaveLength(1)
  return assWrites[0] ?? ''
}

const dialogueLines = (ass: string) => ass.split('\n').filter(line => line.startsWith('Dialogue: '))

beforeEach(() => {
  vi.resetAllMocks()
  assWrites = []
  mocks.ffprobe.mockResolvedValue({
    status: true,
    error: null,
    stdout: '{"streams":[{"width":640,"height":360}]}',
    stderr: ''
  })
  mocks.ffmpeg.mockResolvedValue({ status: true, error: null, stdout: '', stderr: '' })
  vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (_path, data) => {
    assWrites.push(String(data))
  })
  vi.spyOn(fs, 'unlink').mockImplementation((_path, callback) => callback(null))
  vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('B站公开 burnDanmaku 生成的 ASS', () => {
  it('不能把 B站 progress 的字符串毫秒数误作秒', async () => {
    const ass = await captureAss([{ progress: '1250', content: 'B站正文', mode: 1 }], { scrollTime: 4 })

    expect(dialogueLines(ass)).toEqual([
      String.raw`Dialogue: 0,0:00:01.25,0:00:05.25,Default,,0,0,0,,{\move(640,24,-144,24)}B站正文`
    ])
  })

  it('缺少 progress 时不能丢掉 B站 content，应从零秒开始', async () => {
    const ass = await captureAss([{ content: '缺省时间' }])

    expect(dialogueLines(ass)).toEqual([
      String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\move(640,24,-144,24)}缺省时间`
    ])
  })

  it('负时间必须被过滤，但零秒弹幕不能被过滤', async () => {
    const ass = await captureAss([
      { progress: -1000, content: '负时间不应出现' },
      { progress: 0, content: '零秒保留' }
    ])

    expect(dialogueLines(ass)).toEqual([
      String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\move(640,24,-144,24)}零秒保留`
    ])
  })

  it.each([
    { name: '空字符串 content', item: { progress: 0, content: '' } },
    { name: '缺失 content', item: { progress: 0 } }
  ])('$name 不能占用轨道或写成空 ASS 弹幕', async ({ item }) => {
    const ass = await captureAss([item, { progress: 0, content: '有效正文' }])

    expect(dialogueLines(ass)).toEqual([
      String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\move(640,24,-144,24)}有效正文`
    ])
  })

  it('乱序列表必须按 progress 升序输出，不能沿用接口顺序', async () => {
    const ass = await captureAss([
      { progress: 9000, content: '晚' },
      { progress: 0, content: '早' },
      { progress: 2000, content: '中' }
    ])

    expect(dialogueLines(ass)).toEqual([
      String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\move(640,24,-144,24)}早`,
      String.raw`Dialogue: 0,0:00:02.00,0:00:10.00,Default,,0,0,0,,{\move(640,24,-144,24)}中`,
      String.raw`Dialogue: 0,0:00:09.00,0:00:17.00,Default,,0,0,0,,{\move(640,24,-144,24)}晚`
    ])
  })

  it.each([
    {
      name: 'mode=4 不能滚动，必须底部居中',
      mode: 4,
      want: String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\an2\pos(320,336)}模式正文`
    },
    {
      name: '字符串 mode="4" 不能退回滚动模式',
      mode: '4',
      want: String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\an2\pos(320,336)}模式正文`
    },
    {
      name: 'mode=5 不能滚动，必须顶部居中',
      mode: 5,
      want: String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\an8\pos(320,60)}模式正文`
    },
    {
      name: '字符串 mode="5" 不能退回滚动模式',
      mode: '5',
      want: String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\an8\pos(320,60)}模式正文`
    },
    {
      name: 'mode=1 不能固定，应从画面右侧滚到左侧',
      mode: 1,
      want: String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\move(640,24,-144,24)}模式正文`
    },
    {
      name: '其他 mode 不能遗漏弹幕，应回落滚动模式',
      mode: 6,
      want: String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\move(640,24,-144,24)}模式正文`
    }
  ])('$name', async ({ mode, want }) => {
    const ass = await captureAss([{ progress: 0, content: '模式正文', mode }])

    expect(dialogueLines(ass)).toEqual([want])
  })

  it('正文中的反斜杠和花括号不能成为 ASS 指令，换行不能拆出事件', async () => {
    const ass = await captureAss([{ progress: 0, content: '路径\\{括号}\r\n下一行\n末尾', mode: 5 }])

    expect(dialogueLines(ass)).toEqual([
      String.raw`Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{\an8\pos(320,60)}路径\\\{括号\} 下一行 末尾`
    ])
    expect(ass.split('\n')).not.toContain('下一行')
    expect(ass.split('\n')).not.toContain('末尾')
  })

  it('烧录必须引用刚写出的 B站 ASS，而不是原视频或错误字幕路径', async () => {
    const ass = await captureAss([{ progress: 0, content: '烧录' }])

    expect(fs.promises.writeFile).toHaveBeenCalledWith(assPath, ass, 'utf8')
    expect(mocks.ffprobe).toHaveBeenCalledWith([
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:format=duration',
      '-of', 'json',
      videoPath
    ])
    expect(mocks.ffmpeg).toHaveBeenCalledWith([
      '-hide_banner', '-loglevel', 'error', '-nostats', '-y',
      '-i', videoPath,
      '-vf', String.raw`subtitles='C\:/danmaku-test/input_bilibili_danmaku.ass'`,
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-crf', '23',
      '-c:a', 'copy',
      outputPath
    ], expect.objectContaining({ killSignal: 'SIGKILL', maxBuffer: 16777216 }))
    expect(fs.unlink).toHaveBeenCalledWith(assPath, expect.any(Function))
  })

  it('FFmpeg 失败不能报告成功，生成的 ASS 仍须清理', async () => {
    mocks.ffmpeg.mockResolvedValue({ status: false, error: null, stdout: '', stderr: 'encoder failed' })

    expect(await burnDanmaku('bilibili', videoPath, [{ progress: 0, content: '失败' }], outputPath)).toBe(false)
    expect(assWrites).toHaveLength(1)
    expect(fs.unlink).toHaveBeenCalledWith(assPath, expect.any(Function))
  })

  it('FFmpeg 抛错不能跳过 finally 清理 ASS', async () => {
    const error = new Error('模拟 FFmpeg 进程拒绝')
    mocks.ffmpeg.mockRejectedValue(error)

    await expect(burnDanmaku('bilibili', videoPath, [{ progress: 0, content: '异常' }], outputPath)).rejects.toBe(error)
    expect(assWrites).toHaveLength(1)
    expect(fs.unlink).toHaveBeenCalledWith(assPath, expect.any(Function))
  })

  it.each([
    { name: '空数组', items: [] },
    { name: 'null', items: null },
    { name: 'undefined', items: undefined }
  ])('$name 必须提前返回，不能探视频、写 ASS 或启动烧录', async ({ items }) => {
    expect(await burnDanmaku('bilibili', videoPath, items, outputPath)).toBe(false)
    expect(mocks.ffprobe).not.toHaveBeenCalled()
    expect(fs.promises.writeFile).not.toHaveBeenCalled()
    expect(mocks.ffmpeg).not.toHaveBeenCalled()
    expect(fs.unlink).not.toHaveBeenCalled()
  })

  it('C1 FFmpeg 失败时删掉半截产物，error 照旧一条', async () => {
    mocks.ffmpeg.mockResolvedValue({ status: false, error: null, stdout: '', stderr: 'encoder failed' })

    expect(await burnDanmaku('bilibili', videoPath, [{ progress: 0, content: '失败' }], outputPath)).toBe(false)
    expect(fs.promises.rm).toHaveBeenCalledWith(outputPath, { force: true })
    expect(mocks.error).toHaveBeenCalledTimes(1)
  })

  it('C2 FFmpeg 抛错时照旧上抛，并删掉半截产物', async () => {
    const error = new Error('模拟 FFmpeg 进程拒绝')
    mocks.ffmpeg.mockRejectedValue(error)

    await expect(burnDanmaku('bilibili', videoPath, [{ progress: 0, content: '异常' }], outputPath)).rejects.toBe(error)
    expect(fs.promises.rm).toHaveBeenCalledWith(outputPath, { force: true })
  })

  it('C7 输出与输入同路径时 FFmpeg 失败也不删源视频', async () => {
    mocks.ffmpeg.mockResolvedValue({ status: false, error: null, stdout: '', stderr: 'same file' })

    expect(await burnDanmaku('bilibili', videoPath, [{ progress: 0, content: '同路径' }], videoPath)).toBe(false)
    expect(fs.promises.rm).not.toHaveBeenCalled()
  })

  it('C3 预计来不及时不写 ASS、不起 FFmpeg，回话 over-budget', async () => {
    mocks.ffprobe.mockResolvedValue({
      status: true,
      error: null,
      stdout: '{"streams":[{"width":1920,"height":1080}],"format":{"duration":"600"}}',
      stderr: ''
    })
    const onBudgetStop = vi.fn()

    expect(await burnDanmaku('bilibili', videoPath, [{ progress: 0, content: '超时' }], outputPath, {
      deadlineMs: Date.now() + 60_000,
      onBudgetStop
    })).toBe(false)
    expect(mocks.ffmpeg).not.toHaveBeenCalled()
    expect(fs.promises.writeFile).not.toHaveBeenCalled()
    expect(mocks.warn).toHaveBeenCalledTimes(1)
    expect(onBudgetStop).toHaveBeenCalledTimes(1)
    expect(onBudgetStop).toHaveBeenCalledWith('over-budget')
  })

  it('C6 外部已取消时即使超预算也不回话、不打 warn', async () => {
    mocks.ffprobe.mockResolvedValue({
      status: true,
      error: null,
      stdout: '{"streams":[{"width":1920,"height":1080}],"format":{"duration":"600"}}',
      stderr: ''
    })
    const controller = new AbortController()
    controller.abort()
    const onBudgetStop = vi.fn()

    expect(await burnDanmaku('bilibili', videoPath, [{ progress: 0, content: '已取消' }], outputPath, {
      deadlineMs: Date.now() + 60_000,
      signal: controller.signal,
      onBudgetStop
    })).toBe(false)
    expect(mocks.ffmpeg).not.toHaveBeenCalled()
    expect(fs.promises.writeFile).not.toHaveBeenCalled()
    expect(mocks.warn).not.toHaveBeenCalled()
    expect(onBudgetStop).not.toHaveBeenCalled()
  })

  it('C4 不传截止线时照常烧录，不打 warn', async () => {
    mocks.ffprobe.mockResolvedValue({
      status: true,
      error: null,
      stdout: '{"streams":[{"width":1920,"height":1080}],"format":{"duration":"600"}}',
      stderr: ''
    })

    expect(await burnDanmaku('bilibili', videoPath, [{ progress: 0, content: '照常' }], outputPath)).toBe(true)
    expect(mocks.ffmpeg).toHaveBeenCalledTimes(1)
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  it('C5 截止线 kill 时不打 error，回话 killed 并删掉半截产物', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      mocks.ffmpeg.mockImplementation((_args, options) => new Promise(resolve => {
        options?.signal?.addEventListener('abort', () => resolve({ status: false, error: null, stdout: '', stderr: '' }), { once: true })
      }))
      const onBudgetStop = vi.fn()

      const pending = burnDanmaku('bilibili', videoPath, [{ progress: 0, content: '被杀' }], outputPath, {
        deadlineMs: Date.now() + 10_000,
        onBudgetStop
      })
      await vi.advanceTimersByTimeAsync(10_000)

      expect(await pending).toBe(false)
      expect(onBudgetStop).toHaveBeenCalledTimes(1)
      expect(onBudgetStop).toHaveBeenCalledWith('killed')
      expect(mocks.error).not.toHaveBeenCalled()
      expect(mocks.warn).toHaveBeenCalledTimes(1)
      expect(String(mocks.warn.mock.calls[0]?.[0])).toContain('已终止 ffmpeg')
      expect(fs.promises.rm).toHaveBeenCalledWith(outputPath, { force: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('公开 source 参数必须在类型检查时拒绝 douyin', async () => {
    // @ts-expect-error 抖音应走独立烧录入口，此公开参数只能接受 B站；空列表保证反例不启动烧录。
    const result = await burnDanmaku('douyin', videoPath, [], outputPath)

    expect(result).toBe(false)
    expect(mocks.ffprobe).not.toHaveBeenCalled()
    expect(mocks.ffmpeg).not.toHaveBeenCalled()
    expect(fs.promises.writeFile).not.toHaveBeenCalled()
  })
})
