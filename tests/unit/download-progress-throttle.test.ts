import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 三条下载路径的进度日志节流。
 *
 * 回调挂在 axios stream 的 `data` 事件上，一个数据块一次，所以「打印多少条」这件事
 * 只由回调本身的节流判断决定 —— 用例直接同步喂回调即可，不需要真的开连接，
 * 也不需要假时钟（未知总大小那条例外，它节流的依据就是时间）。
 */
type Progress = (downloaded: number, total: number, isLive: boolean) => void

/** 由用例摆好：拿到进度回调后喂多少块、喂完是否让下载失败 */
const feeder = vi.hoisted(() => ({
  run: null as null | ((progress: Progress) => void),
  failAfterFeeding: false
}))

vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    async downloadStream (progressCallback: Progress): Promise<{ filepath: string, totalBytes: number }> {
      feeder.run?.(progressCallback)
      if (feeder.failAfterFeeding) throw new Error('连接断了')
      return { filepath: '/tmp/fake', totalBytes: 1 }
    }
  }
}))

vi.mock('../../src/module/utils/render/Render', () => ({ Render: vi.fn() }))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: { cookies: {}, request: {}, pushlist: {}, upload: {}, app: {} }
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  bilibiliFetcher: new Proxy({}, { get: () => vi.fn() }),
  douyinFetcher: new Proxy({}, { get: () => vi.fn() }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/runtime/config', () => ({ default: { masterQQ: [], master: [] } }))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: {
    BotName: 'TRSS-Yunzai',
    BotVersion: 'test-bot',
    version: 'test-plugin',
    pluginName: 'kkk',
    pluginPath: ''
  }
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { video: '' },
    removeFile: vi.fn(),
    getVideoFileSize: vi.fn(async () => 1),
    calculateBitrate: vi.fn(() => 100),
    registerVideoPreview: vi.fn()
  }
}))

import { downloadFile } from '../../src/module/utils/host/upload'
import {
  acquireDownloadSlot,
  resetDownloadBudget,
  setDownloadBudgetLimitResolver
} from '../../src/module/utils/Network/DownloadBudget'
import { downloadMultipart } from '../../src/module/utils/Network/MultipartDownloader'
import UploadRecord from '../../src/module/utils/media/UploadRecord'

const infoLines: string[] = []

globalThis.logger = {
  info: (...args: unknown[]) => { infoLines.push(args.map(value => String(value)).join(' ')) },
  warn: vi.fn(),
  error: vi.fn(),
  mark: vi.fn(),
  debug: vi.fn(),
  // 颜色包装在替身里返回原文，断言才能对着可见格式逐字比
  hex: () => (text: string) => text
} as never

globalThis.segment = { record: (file: unknown) => ({ type: 'record', file }) } as never

/** 每块 1MiB、共 1000 块：一块正好 0.1%，所以整数百分点最多变 101 次（0% ~ 100%） */
const CHUNK = 1048576
const CHUNKS = 1000
const TOTAL = CHUNK * CHUNKS

const feedChunks = (count: number, total: number): ((progress: Progress) => void) =>
  progress => {
    for (let index = 1; index <= count; index++) progress(index * CHUNK, total, false)
  }

/** 跑一次 downloadFile，喂给它 plan 里那串数据块 */
const runDownload = async (plan: (progress: Progress) => void, title = 'v.mp4'): Promise<void> => {
  feeder.run = plan
  await downloadFile('https://example.com/v.mp4', { title, headers: {} })
}

beforeEach(() => {
  infoLines.length = 0
  feeder.run = null
  feeder.failAfterFeeding = false
})

describe('普通文件下载的进度条', () => {
  it('1000 个数据块只打出 101 条 —— 一条一个整数百分点', async () => {
    await runDownload(feedChunks(CHUNKS, TOTAL))

    expect(infoLines).toHaveLength(101)
  })

  // 节流只加判断，不许动可见格式：进度条长度、颜色包装的位置、字段顺序、结尾的 \r
  it('打出来的格式没变', async () => {
    await runDownload(feedChunks(CHUNKS, TOTAL))

    expect(infoLines[0]).toMatch(/^⬇️ {2}v\.mp4 \[░{45}\] 0\.1% 1\.0\/1000\.0 MB \| [\d.]+ MB\/s 剩余: /)
    expect(infoLines.at(-1)).toMatch(/^⬇️ {2}v\.mp4 \[█{45}\] 100\.0% 1000\.0\/1000\.0 MB \| [\d.]+ MB\/s 剩余: 0s\r$/)
  })

  it('百分比没变的连续数据块不重复打印', async () => {
    await runDownload(progress => {
      progress(TOTAL / 2, TOTAL, false)
      // 又来了 50 个小块，但都还在 50% 那一格里
      for (let index = 1; index <= 50; index++) progress(TOTAL / 2 + index, TOTAL, false)
    })

    expect(infoLines).toHaveLength(1)
    expect(infoLines[0]).toContain('50.0%')
  })

  /*
    游标必须是每次下载私有的。挂到模块作用域上时，这条会一条都打不出来：
    上一次下载结束在 100%，这一次的 100% 和它相同就被当成「没变」吃掉了。
  */
  it('两次独立下载之间不共享百分点游标', async () => {
    await runDownload(progress => progress(TOTAL, TOTAL, false))
    infoLines.length = 0

    await runDownload(progress => progress(TOTAL, TOTAL, false), 'w.mp4')

    expect(infoLines).toHaveLength(1)
    expect(infoLines[0]).toContain('100.0%')
  })

  it('直播流那条也一样按整数百分点节流', async () => {
    await runDownload(progress => {
      for (let index = 1; index <= CHUNKS; index++) progress(index * CHUNK, TOTAL, true)
    })

    expect(infoLines).toHaveLength(101)
    expect(infoLines[0]).toContain('直播流')
  })
})

/**
 * 总大小未知时算不出百分点，节流依据换成时间。只假掉 `Date`：整条链路都是同步喂回调，
 * 没有真实 IO 要等，所以不需要（也不能）假掉 setTimeout / setImmediate。
 */
describe('总大小未知时的脉冲条', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('同一时刻的 1000 个数据块只打出一条', async () => {
    await runDownload(feedChunks(CHUNKS, -1))

    expect(infoLines).toHaveLength(1)
    expect(infoLines[0]).toMatch(/^⬇️ {2}v\.mp4 \[[█░]{45}\] 1\.0 MB \| [\d.]+ MB\/s 下载中\.\.\.\r$/)
  })

  it('满一秒才打下一条', async () => {
    const start = Date.now()

    await runDownload(progress => {
      progress(CHUNK, -1, false)
      vi.setSystemTime(start + 999)
      progress(CHUNK * 2, -1, false)
      vi.setSystemTime(start + 1000)
      progress(CHUNK * 3, -1, false)
    })

    expect(infoLines).toHaveLength(2)
  })
})

describe('音频下载的进度', () => {
  /** 喂完就让下载失败：prepareAudioFile 由此早退，用例不必去碰 ffmpeg 和 silk-wasm */
  const runAudioDownload = async (): Promise<void> => {
    feeder.failAfterFeeding = true
    feeder.run = feedChunks(CHUNKS, TOTAL)
    await UploadRecord({ bot: {} } as never, 'https://example.com/a.mp3')
  }

  it('1000 个数据块只打出 101 条', async () => {
    await runAudioDownload()

    const lines = infoLines.filter(line => line.startsWith('下载音频文件进度'))
    expect(lines).toHaveLength(101)
    expect(lines[0]).toBe(`下载音频文件进度: 0% (${CHUNK}/${TOTAL} bytes)`)
    expect(lines.at(-1)).toBe(`下载音频文件进度: 100% (${TOTAL}/${TOTAL} bytes)`)
  })
})

describe('分片下载的进度回调', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'kkkkkk-progress-'))

  /** 一次只应答一个分片：额度被占满时被测代码退化成单条 range，进度断言才有确定的分母 */
  const shardRequest = (total: number, chunk: number): Parameters<typeof downloadMultipart>[0]['request'] =>
    (async (config: { headers?: Record<string, unknown> }) => {
      const match = String(config.headers?.Range ?? '').match(/bytes=(\d+)-(\d+)/)
      const start = Number(match?.[1] ?? 0)
      const end = Number(match?.[2] ?? total - 1)
      const length = end - start + 1
      const parts = Array.from(
        { length: Math.ceil(length / chunk) },
        (_, index) => Buffer.alloc(Math.min(chunk, length - index * chunk), 1)
      )
      return {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${total}` },
        data: Readable.from(parts)
      }
    }) as Parameters<typeof downloadMultipart>[0]['request']

  beforeEach(() => {
    resetDownloadBudget()
    setDownloadBudgetLimitResolver(() => 1)
  })

  afterEach(() => {
    resetDownloadBudget()
    setDownloadBudgetLimitResolver(undefined as never)
  })

  afterAll(() => {
    rmSync(workspace, { recursive: true, force: true })
  })

  it('1000 个数据块只报 101 次，外加收尾那一次', async () => {
    // 把桶占满，让分片退化成一条，1000 个数据块全落在同一个累加器上
    const fileSlot = await acquireDownloadSlot({ bucket: 'douyin' })
    const chunk = 1024
    const total = chunk * 1000
    const onProgress = vi.fn()

    await downloadMultipart({
      filepath: join(workspace, 'multipart.bin'),
      request: shardRequest(total, chunk),
      headers: {},
      total,
      validator: null,
      concurrency: 1,
      bucket: 'douyin',
      maxRetries: 0,
      onProgress
    })
    fileSlot.release()

    // 101 个整数百分点，加上文件落定后那一次固定的 100%
    expect(onProgress).toHaveBeenCalledTimes(102)
    expect(onProgress).toHaveBeenLastCalledWith(total, total, false)
  })
})
