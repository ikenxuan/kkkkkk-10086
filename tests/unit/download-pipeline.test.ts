import { getEventListeners } from 'node:events'
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { AxiosError, type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from 'axios'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `attemptDownloadStream` 的控制流。
 *
 * 这个函数的输入面全在签名上（见 `DownloadPipelineContext`），所以不必起真实连接：
 * 交一个假的 `axiosInstance` 和一个临时目录就能把换地址、回落、递归重试那几条分支
 * 逐一走到。被测函数本身一定是真的 —— 把它替身掉等于什么都没测。
 */

/** 由各用例摆好。被测代码只读 `Config.upload` 这一处，真 Config 会去碰用户的配置文件 */
const config = vi.hoisted(() => ({ upload: {} as Record<string, unknown> }))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    get upload () { return config.upload }
  }
}))

/** 测速整体替身掉：真跑一遍会对着这些不存在的域名做真实 DNS 与 HTTP 往返 */
const probe = vi.hoisted(() => ({
  order: vi.fn<(urls: readonly string[], options?: unknown) => Promise<string[]>>()
}))

vi.mock('../../src/module/utils/Network/CdnProbe', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/module/utils/Network/CdnProbe')>()),
  probeAndOrderCdnUrls: probe.order
}))

/** 退避改成记账：真等 1.5~5 秒只是让用例变慢，而「等了多久」本身就是要断言的量 */
const waits = vi.hoisted(() => ({ list: [] as number[] }))

vi.mock('../../src/module/utils/Network/errors', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/module/utils/Network/errors')>()),
  delay: async (ms: number) => { waits.list.push(ms) }
}))

/** 分片下载另有自己的一整套单测，这里只看 pipeline 交给它的参数 */
const multipart = vi.hoisted(() => ({
  download: vi.fn<(options: unknown) => Promise<{ filepath: string, totalBytes: number }>>()
}))

vi.mock('../../src/module/utils/Network/MultipartDownloader', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/module/utils/Network/MultipartDownloader')>()),
  downloadMultipart: multipart.download
}))

/** 外部工具同理：参数构造和子进程收场在 external-downloader 里测，这里只看 pipeline 交下去什么；工具探测换掉是为了不真 spawn */
const external = vi.hoisted(() => ({
  resolve: vi.fn<(configured: unknown) => Promise<'builtin' | 'curl' | 'wget'>>(),
  download: vi.fn<(tool: string, options: Record<string, unknown>) => Promise<{ filepath: string, totalBytes: number }>>()
}))

vi.mock('../../src/module/utils/Network/ExternalDownloader', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/module/utils/Network/ExternalDownloader')>()),
  resolveDownloadTool: external.resolve,
  downloadWithTool: external.download
}))

/** 只记账不换实现：「取消不算节点失败」要直接数调用次数，惩罚期查得到的只是其中一部分后果 */
const cdnFailures = vi.hoisted(() => ({ list: [] as string[] }))

vi.mock('../../src/module/utils/Network/CdnRegistry', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/module/utils/Network/CdnRegistry')>()
  return {
    ...actual,
    reportCdnFailure: (...args: Parameters<typeof actual.reportCdnFailure>) => {
      cdnFailures.list.push(String(args[1]))
      actual.reportCdnFailure(...args)
    }
  }
})

/** 只记参数、照常调真实 pipeline：缓冲上限要从交给 pipeline 的 Transform 上读 */
const pipelineCalls = vi.hoisted(() => ({ list: [] as unknown[][] }))

vi.mock('node:stream/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:stream/promises')>()
  return {
    ...actual,
    pipeline: (...args: unknown[]) => {
      pipelineCalls.list.push(args)
      return Reflect.apply(actual.pipeline, undefined, args)
    }
  }
})

import {
  isCdnHostPenalized,
  resetCdnRegistry
} from '../../src/module/utils/Network/CdnRegistry'
import {
  DEFAULT_GRACE_MS,
  DEFAULT_SLOW_FLOOR_BYTES,
  DEFAULT_SUSTAIN_MS,
  SAMPLE_INTERVAL_MS
} from '../../src/module/utils/Network/DownloadWatchdog'
import {
  attemptDownloadStream,
  type DownloadPipelineContext
} from '../../src/module/utils/Network/download-pipeline'
import { MULTIPART_MIN_SIZE } from '../../src/module/utils/Network/MultipartDownloader'
import { ThrottleStream } from '../../src/module/utils/Network/ThrottleStream'
import type { DownloadOptions, FileInfo } from '../../src/types/platform'

const logs = { warn: [] as string[], debug: [] as string[] }

globalThis.logger = {
  warn: (...args: unknown[]) => { logs.warn.push(args.map(value => String(value)).join(' ')) },
  debug: (...args: unknown[]) => { logs.debug.push(args.map(value => String(value)).join(' ')) },
  info: vi.fn(),
  error: vi.fn(),
  mark: vi.fn()
} as unknown as typeof logger

const workspace = mkdtempSync(join(tmpdir(), 'kkkkkk-pipeline-'))
const httpAgent = new http.Agent()
const httpsAgent = new https.Agent()

let fileCounter = 0
const targetPath = (): string => join(workspace, `download-${++fileCounter}.bin`)

/** 三个不同**主机**的地址：主机健康是按 hostname 记的，同主机换路径换不出排序差别 */
const URL_A = 'https://cdn-a.example.com/v.mp4'
const URL_B = 'https://cdn-b.example.com/v.mp4'
const URL_C = 'https://cdn-c.example.com/v.mp4'

/** 手动喂数据的可读流。一次性给完的流在第一次采样之前就下完了，低速看守压根走不到判定那一步 */
class ManualStream extends Readable {
  override _read (): void {}
}

/** 一次 axios 调用的应答脚本 */
type Reply =
  | { kind: 'fail', error: unknown }
  /** 发一条手动流，喂多少、什么时候收尾由用例摆 */
  | { kind: 'manual', status?: number, headers?: Record<string, string> }
  /** 一次性把整段字节给完 */
  | { kind: 'body', bytes: Buffer, status?: number, headers?: Record<string, string> }

interface FakeServer {
  axiosInstance: AxiosInstance
  /** 每次 axios 调用的地址与请求头，按发生顺序 */
  requests: { url: string, headers: Record<string, unknown> }[]
  /** 已经发出去的手动流，按发生顺序 */
  streams: ManualStream[]
  waitForStream: (count: number) => Promise<void>
}

const createServer = (replies: readonly Reply[]): FakeServer => {
  const server: FakeServer = {
    axiosInstance: null as never,
    requests: [],
    streams: [],
    waitForStream: null as never
  }
  let announce: (() => void) | undefined

  const respond = async (requestConfig: AxiosRequestConfig): Promise<unknown> => {
    server.requests.push({ url: String(requestConfig.url), headers: { ...requestConfig.headers } })
    // 脚本短了就一直用最后一条：尝试几次由重试预算决定，用例只关心前几次的差别
    const reply = replies[Math.min(server.requests.length - 1, replies.length - 1)]
    if (reply === undefined) throw new Error('假服务端没有拿到任何应答脚本')
    if (reply.kind === 'fail') throw reply.error
    const headers: Record<string, string> = { ...reply.headers }
    if (reply.kind === 'body') {
      headers['content-length'] ??= String(reply.bytes.length)
      return { status: reply.status ?? 200, headers, data: Readable.from([reply.bytes]) }
    }
    const stream = new ManualStream()
    // signal 要真的接上：被测代码判低速之后是 controller.abort()，真实 axios 在那时会让流带着 ERR_CANCELED 挂掉，不照做的话流一直挂着，catch 那一段永远走不到
    requestConfig.signal?.addEventListener?.('abort', () => {
      stream.destroy(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' }))
    })
    server.streams.push(stream)
    announce?.()
    return { status: reply.status ?? 200, headers, data: stream }
  }

  // AxiosInstance 是「可调用 + 十几个方法」，被测代码只用可调用那一面
  server.axiosInstance = respond as unknown as AxiosInstance
  // 事件驱动地等，不数事件循环回合：被测代码在发请求之前还要过一遍真实的 fs.existsSync，定额让拍在忙的机器上会等不到
  server.waitForStream = async (count: number): Promise<void> => {
    while (server.streams.length < count) {
      await new Promise<void>(resolve => { announce = resolve })
    }
    announce = undefined
  }

  return server
}

interface PipelineRun {
  filepath: string
  /** `retry` 收到的每一次调用，按发生顺序 */
  retries: { retryCount: number, options: DownloadOptions }[]
  outcome: Promise<{ status: 'resolved', value: FileInfo } | { status: 'rejected', error: unknown }>
}

interface RunOptions {
  url: string
  maxRetries?: number
  retryCount?: number
  options?: DownloadOptions
  filepath?: string
  /**
   * `recurse` 让重试真的再走一遍 pipeline（换地址轮换要的就是这个），
   * `stop` 记下参数就立刻给出成功 —— 只想看「这一次尝试交给重试的是什么」时用它。
   */
  retry?: 'recurse' | 'stop'
  /** 调用方的取消信号，即 `Networks` 构造时收到的那一个 */
  signal?: AbortSignal
  /** 每次进 `retry` 时先调它，用来在「上一次尝试已收尾、下一次还没开始」那一刻取样 */
  onRetry?: () => void
}

const startPipeline = (server: FakeServer, run: RunOptions): PipelineRun => {
  const filepath = run.filepath ?? targetPath()
  const retries: PipelineRun['retries'] = []
  const context: DownloadPipelineContext = {
    url: run.url,
    headers: {},
    userAgent: 'kkk-test/1.0',
    proxy: false,
    httpAgent,
    httpsAgent,
    axiosInstance: server.axiosInstance,
    timeout: 30000,
    maxRetries: run.maxRetries ?? 0,
    filepath,
    downloadBucket: 'douyin',
    signal: run.signal,
    retry: async (retryCount, options) => {
      run.onRetry?.()
      retries.push({ retryCount, options })
      if (run.retry === 'stop') return { filepath, totalBytes: 0 }
      return await attemptDownloadStream(context, () => {}, retryCount, options)
    }
  }
  const outcome = attemptDownloadStream(context, () => {}, run.retryCount ?? 0, run.options ?? {})
    .then(
      value => ({ status: 'resolved' as const, value }),
      (error: unknown) => ({ status: 'rejected' as const, error })
    )
  return { filepath, retries, outcome }
}

/**
 * 带响应的 HTTP 失败。
 *
 * 必须是真的 `AxiosError`：`toAxiosError` 对它原样放行，而 `classifyCdnFailure`
 * 和 `computeRetryPlan` 读的都是 `response.status`。
 *
 * @param status 状态码
 */
const httpFailure = (status: number): AxiosError => new AxiosError(
  `HTTP ${status}`,
  'ERR_BAD_RESPONSE',
  undefined,
  undefined,
  { status, statusText: '', headers: {}, data: null, config: {} as AxiosResponse['config'] }
)

/** 没有响应的网络失败。文案刻意不含 SSL —— `isSslError` 按子串判，会把退避算成另一条分支 */
const networkFailure = (code: string): AxiosError => new AxiosError(`socket ${code}`, code)

const urlsOf = (server: FakeServer): string[] => server.requests.map(request => request.url)

beforeEach(() => {
  resetCdnRegistry()
  config.upload = {}
  probe.order.mockReset()
  probe.order.mockImplementation(async urls => [...urls])
  multipart.download.mockReset()
  multipart.download.mockResolvedValue({ filepath: 'multipart', totalBytes: 0 })
  external.resolve.mockReset()
  external.resolve.mockResolvedValue('builtin')
  external.download.mockReset()
  external.download.mockResolvedValue({ filepath: 'external', totalBytes: 0 })
  cdnFailures.list.length = 0
  waits.list.length = 0
  logs.warn.length = 0
  logs.debug.length = 0
})

afterAll(() => {
  httpAgent.destroy()
  httpsAgent.destroy()
  rmSync(workspace, { recursive: true, force: true })
})

describe('节点级失败时换地址重试', () => {
  it.each([
    ['404', httpFailure(404)],
    ['403', httpFailure(403)],
    ['ECONNRESET', networkFailure('ECONNRESET')]
  ])('%s 时逐个试过所有候选，每次都换一条没试过的', async (_label, error) => {
    const server = createServer([{ kind: 'fail', error }])
    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B, URL_C] },
      maxRetries: 2
    })

    const outcome = await run.outcome

    // 三次尝试把三条候选用光，而不是在主地址上原地撞三次
    expect(urlsOf(server)).toEqual([URL_A, URL_B, URL_C])
    expect(outcome.status).toBe('rejected')
  })

  it('每条失败过的地址都进主机惩罚期', async () => {
    const server = createServer([{ kind: 'fail', error: httpFailure(404) }])
    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B, URL_C] },
      maxRetries: 2
    })

    await run.outcome

    // 没记账的话下一个作品还会优先撞上同一个坏节点
    expect([URL_A, URL_B, URL_C].map(url => isCdnHostPenalized(url))).toEqual([true, true, true])
  })

  it('递归重试把 retryCount、triedUrls、lastUrl 一路带下去', async () => {
    const server = createServer([{ kind: 'fail', error: httpFailure(404) }])
    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B, URL_C] },
      maxRetries: 2
    })

    await run.outcome

    expect(run.retries).toHaveLength(2)
    // triedUrls 记的是地址清单而不是「第几个」：每次重试都会按最新的主机健康重排候选，下标在重排之后指向的已经是另一条地址
    expect(run.retries[0]).toMatchObject({
      retryCount: 1,
      options: { triedUrls: [URL_A], lastUrl: URL_A }
    })
    expect(run.retries[1]).toMatchObject({
      retryCount: 2,
      options: { triedUrls: [URL_A, URL_B], lastUrl: URL_B }
    })
  })

  it('换地址不退避 —— 慢的坏的是刚才那个节点，不是我们打得太急', async () => {
    const server = createServer([{ kind: 'fail', error: networkFailure('ECONNRESET') }])
    const run = startPipeline(server, { url: URL_A, options: { candidates: [URL_B] }, maxRetries: 1 })

    await run.outcome

    expect(waits.list).toEqual([])
  })
})

describe('候选耗尽', () => {
  it('所有候选都试过之后回落到主地址，而不是空手重试', async () => {
    const server = createServer([{ kind: 'fail', error: httpFailure(404) }])
    const run = startPipeline(server, { url: URL_A, options: { candidates: [URL_B] }, maxRetries: 3 })

    const outcome = await run.outcome

    // 前两次把两条候选用光，后两次只剩主地址可用
    expect(urlsOf(server)).toEqual([URL_A, URL_B, URL_A, URL_A])
    expect(outcome.status).toBe('rejected')
  })
})

describe('不换地址的失败类', () => {
  it.each([
    ['429 按 IP 算，换节点照样被限', 429, [3000, 5000]],
    ['5xx 是源站问题，所有镜像回同一个源', 503, [1500, 1500]]
  ])('%s', async (_label, status, [minWait, maxWait]) => {
    const server = createServer([{ kind: 'fail', error: httpFailure(status) }])
    const run = startPipeline(server, { url: URL_A, options: { candidates: [URL_B] }, maxRetries: 1 })

    await run.outcome

    expect(urlsOf(server)).toEqual([URL_A, URL_A])
    expect(isCdnHostPenalized(URL_A)).toBe(false)
    expect(waits.list).toHaveLength(1)
    expect(waits.list[0]).toBeGreaterThanOrEqual(minWait)
    expect(waits.list[0]).toBeLessThanOrEqual(maxWait)
  })
})

describe('换地址与断点续传互斥', () => {
  /** 上一次下到的那一截。比 256KB 大才会触发截断续传，否则 startByte 会被算成 0 */
  const PARTIAL = Buffer.alloc(400 * 1024, 0xAA)
  /** 续传时服务器要跳过的字节数，和被测代码的「回退 256KB」口径一致 */
  const RESUME_AT = PARTIAL.length - 256 * 1024
  const FRESH = Buffer.alloc(4096, 1)

  it('换过地址就丢掉上一个地址下到的部分数据', async () => {
    const filepath = targetPath()
    writeFileSync(filepath, PARTIAL)
    const server = createServer([{ kind: 'body', bytes: FRESH }])
    // lastUrl 和这次挑中的地址不同：两个镜像未必给出同一份字节流，接错了不报错，只产出一个能落盘、播不动的文件
    const run = startPipeline(server, { url: URL_A, options: { lastUrl: URL_B }, filepath })

    const outcome = await run.outcome

    expect(outcome.status).toBe('resolved')
    expect(readFileSync(filepath)).toEqual(FRESH)
    expect(server.requests[0]?.headers).not.toHaveProperty('Range')
    expect(logs.debug.some(line => line.includes('丢弃上一个地址下到的部分数据'))).toBe(true)
  })

  it('地址没换时接着上次的字节下', async () => {
    const filepath = targetPath()
    writeFileSync(filepath, PARTIAL)
    const server = createServer([{
      kind: 'body',
      bytes: FRESH,
      status: 206,
      headers: { 'content-range': `bytes ${RESUME_AT}-${RESUME_AT + FRESH.length - 1}/${RESUME_AT + FRESH.length}` }
    }])
    const run = startPipeline(server, { url: URL_A, options: { lastUrl: URL_A }, filepath })

    const outcome = await run.outcome

    expect(outcome.status).toBe('resolved')
    expect(server.requests[0]?.headers).toMatchObject({ Range: `bytes=${RESUME_AT}-` })
    const written = readFileSync(filepath)
    expect(written).toHaveLength(RESUME_AT + FRESH.length)
    expect(written.subarray(0, RESUME_AT)).toEqual(PARTIAL.subarray(0, RESUME_AT))
    expect(written.subarray(RESUME_AT)).toEqual(FRESH)
  })
})

describe('下载前测速', () => {
  const streamReply: Reply = { kind: 'body', bytes: Buffer.alloc(16, 1) }

  it('没开测速时不测，直接用候选里的第一条', async () => {
    const server = createServer([streamReply])
    const run = startPipeline(server, { url: URL_A, options: { candidates: [URL_B] } })

    await run.outcome

    expect(probe.order).not.toHaveBeenCalled()
    expect(urlsOf(server)).toEqual([URL_A])
  })

  it('只有一条候选时不测 —— 测出来也没有第二条可选', async () => {
    const server = createServer([streamReply])
    const run = startPipeline(server, { url: URL_A, options: { probeCdn: true } })

    await run.outcome

    expect(probe.order).not.toHaveBeenCalled()
  })

  it('候选多于一条时按实测结果重排，下载真的走重排后的第一条', async () => {
    probe.order.mockImplementation(async urls => [...urls].reverse())
    const server = createServer([streamReply])
    const run = startPipeline(server, { url: URL_A, options: { candidates: [URL_B], probeCdn: true } })

    await run.outcome

    expect(probe.order).toHaveBeenCalledTimes(1)
    expect(probe.order.mock.calls[0]?.[0]).toEqual([URL_A, URL_B])
    expect(urlsOf(server)).toEqual([URL_B])
  })

  it('已经试过并失败的地址不交给测速', async () => {
    const server = createServer([streamReply])
    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B, URL_C], probeCdn: true, triedUrls: [URL_A] }
    })

    await run.outcome

    // 把已知的坏节点一起交下去，等于花时间给它们排名
    expect(probe.order.mock.calls[0]?.[0]).toEqual([URL_B, URL_C])
  })

  it('直播流不测 —— 那是 m3u8 / flv 流，Range 取样对它没有意义', async () => {
    const server = createServer([streamReply])
    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B], probeCdn: true, isLiveStream: true }
    })

    await run.outcome

    expect(probe.order).not.toHaveBeenCalled()
  })
})

/**
 * 低速看守的重试预算门控。
 *
 * 只假掉 `setInterval` / `clearInterval` / `Date` 三样：`setImmediate` 得留真的
 * （流机制靠它推进），`setTimeout` 也得留真的 —— 被测代码用它兜 90 秒的整体 abort。
 */
describe('低速看守的重试预算门控', () => {
  /** 8MB：剩余量远在收尾豁免线之上，判定不会被豁免顺手挡掉 */
  const TOTAL = 8 * 1024 * 1024
  /** 每格（2 秒）只喂 400 字节，合 200 B/s，比默认地板速 1MB/s 低几个数量级 */
  const SLOW_PER_TICK = 400
  const slowReply: Reply = { kind: 'manual', headers: { 'content-length': String(TOTAL) } }

  /** 走到「最早可能判定」那一刻要推多少格：宽限期走完，再攒满持续窗口 */
  const TICKS_TO_VERDICT = (DEFAULT_GRACE_MS + DEFAULT_SUSTAIN_MS) / SAMPLE_INTERVAL_MS

  /** 等一格数据被数进去最多等这么久（**真实**时钟）。只用来把「卡住了」炸成一句话 */
  const DRAIN_TIMEOUT_MS = 10_000

  /**
   * 等到条件成立，超时就抛。
   *
   * 按**真实**时间收口而不是按「让多少拍」收口：让拍次数在满载下不是个可预测的量。
   * `Date` 被假掉了，所以这里读 `performance.now()` —— 它不在 `toFake` 名单里。
   *
   * @param condition 就绪判据
   * @param describeStuck 卡住时的说明，拼进报错
   */
  const waitUntil = async (condition: () => boolean, describeStuck: () => string): Promise<void> => {
    const deadline = performance.now() + DRAIN_TIMEOUT_MS
    while (!condition()) {
      if (performance.now() > deadline) throw new Error(`等了 ${DRAIN_TIMEOUT_MS}ms 还没就绪：${describeStuck()}`)
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }

  /**
   * 按格喂数据并推假时钟。
   *
   * 每格都要等喂进去的字节真的被 Transform 数过再推下一格：chunk 从可读流走到计数器
   * 那一段是真实的流机制加一次真实的落盘写，假时钟推不动它。没等到就推时钟会让这一格
   * 少算增量，而低速判定看的正是每格的增量 —— 满载时连着几格少算，就会给一条健康的
   * 连接判出「持续低速」，表现成这个文件跟全套一起跑时偶发翻红。
   *
   * @param stream 假服务端发出的那条流
   * @param bytesPerTick 每格喂多少字节
   * @param ticks 推多少格
   */
  const driveTicks = async (stream: ManualStream, bytesPerTick: number, ticks: number): Promise<void> => {
    for (let tick = 0; tick < ticks; tick++) {
      // 判定之后 abort() 会把流销毁，往销毁的流里 push 会抛
      if (!stream.destroyed) stream.push(Buffer.alloc(bytesPerTick, 1))
      await waitUntil(
        () => stream.destroyed || stream.readableLength === 0,
        () => `第 ${tick + 1} 格的数据还没被取走`
      )
      await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS)
    }
  }

  const slowVerdicts = (): string[] => logs.warn.filter(line => line.includes('下载速度持续低于下限'))

  /** 钉背压信号的三种方式（一直钉 / 一格钉一格不钉 / 不钉），其余完全一致的一次慢下载 */
  const runSlow = async (pin: 'always' | 'alternate' | 'never'): Promise<{ slow: string[], resolved: boolean, retries: number }> => {
    const writeStream = vi.spyOn(fs, 'createWriteStream')
    try {
      const server = createServer([slowReply])
      const run = startPipeline(server, {
        url: URL_A,
        options: { candidates: [URL_B] },
        maxRetries: 1,
        retry: 'stop'
      })
      await server.waitForStream(1)
      const stream = server.streams[0] as ManualStream
      await waitUntil(() => writeStream.mock.results.length > 0, () => 'writer 还没建出来')
      // 取返回值而不是第二个实参：`calls[0][1]` 是 createWriteStream 的 options
      const writer: unknown = writeStream.mock.results[0]?.value
      let needDrain = pin === 'always'
      // pipeline 只读流内部的 needDrain 状态，不读这个 getter，所以钉住它不影响真实写盘
      if (pin !== 'never') Object.defineProperty(writer, 'writableNeedDrain', { get: () => needDrain })

      const warnedBefore = logs.warn.length
      if (pin === 'alternate') {
        for (let tick = 0; tick < TICKS_TO_VERDICT + 2; tick++) {
          await driveTicks(stream, SLOW_PER_TICK, 1)
          needDrain = !needDrain
        }
      } else {
        await driveTicks(stream, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)
      }
      if (!stream.destroyed) stream.push(null)
      const outcome = await run.outcome

      return {
        slow: logs.warn.slice(warnedBefore).filter(line => line.includes('下载速度持续低于下限')),
        resolved: outcome.status === 'resolved',
        retries: run.retries.length
      }
    } finally {
      writeStream.mockRestore()
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['一次都不许重试', 0, 0],
    ['重试预算已经用尽', 2, 2]
  ])('%s 时不建低速看守，慢线路照样下完', async (_label, maxRetries, retryCount) => {
    const server = createServer([slowReply])
    const run = startPipeline(server, { url: URL_A, maxRetries, retryCount, retry: 'stop' })
    await server.waitForStream(1)
    const stream = server.streams[0] as ManualStream

    await driveTicks(stream, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)
    stream.push(null)

    const outcome = await run.outcome
    // 判死的代价不是「这次慢」而是「永远下不完」：低速算节点失败、会换地址，换了地址就丢弃已下字节从 0 重来
    expect(outcome.status).toBe('resolved')
    expect(run.retries).toEqual([])
    expect(slowVerdicts()).toEqual([])
    expect(isCdnHostPenalized(URL_A)).toBe(false)
  })

  it('还有重试预算时照常判低速，并换一个地址', async () => {
    const server = createServer([slowReply])
    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B] },
      maxRetries: 1,
      retry: 'stop'
    })
    await server.waitForStream(1)
    const stream = server.streams[0] as ManualStream

    await driveTicks(stream, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)

    await run.outcome
    expect(slowVerdicts()).toHaveLength(1)
    expect(run.retries).toHaveLength(1)
    expect(run.retries[0]).toMatchObject({
      retryCount: 1,
      options: { triedUrls: [URL_A], lastUrl: URL_A }
    })
    expect(isCdnHostPenalized(URL_A)).toBe(true)
  })

  it('用户把低速判定关掉时谁都不判', async () => {
    config.upload = { downloadSlowRestart: false }
    const server = createServer([slowReply])
    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B] },
      maxRetries: 1,
      retry: 'stop'
    })
    await server.waitForStream(1)
    const stream = server.streams[0] as ManualStream

    await driveTicks(stream, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)
    stream.push(null)

    const outcome = await run.outcome
    expect(outcome.status).toBe('resolved')
    expect(slowVerdicts()).toEqual([])
  })
  it('背压期间不把慢盘算成慢节点', async () => {
    // 盘排不空写缓冲时源侧被暂停：字节停住而网络是好的，这一路必须照常下完，既不换地址也不给节点记账
    expect(await runSlow('always')).toEqual({ slow: [], resolved: true, retries: 0 })

    // 对照组：同一个时间轴、同样的数据量，只是不钉背压信号 —— 判定必须响，红绿差别来自这个信号本身
    expect((await runSlow('never')).slow).toHaveLength(1)
  })

  it('背压一格有一格没有时，判定与不钉时一样准时', async () => {
    expect((await runSlow('alternate')).slow).toHaveLength(1)
    // 第一次判慢已经把 URL_A 记进地址簿，不清的话第二次的起始地址会变，对照就不是同一条时间轴
    resetCdnRegistry()
    expect((await runSlow('never')).slow).toHaveLength(1)
  })

  it('单流用的是配置里的阈值', async () => {
    config.upload = { downloadSlowDiskRatio: 0.4 }
    // 一半的背压占比够得着 0.4：背压格都跳掉，16 格内攒不满持续窗口
    expect(await runSlow('alternate')).toEqual({ slow: [], resolved: true, retries: 0 })
  })

  it('下载落定后不留定时器', async () => {
    const timersBefore = vi.getTimerCount()
    await runSlow('always')
    expect(vi.getTimerCount()).toBe(timersBefore)
  })
})

describe('分片下载也套同一道门控', () => {
  /** Range 探测的应答：206 加一条合法 content-range，总长要越过分片下载的体积门槛 */
  const rangeProbe: Reply = {
    kind: 'body',
    bytes: Buffer.alloc(1),
    status: 206,
    headers: { 'content-range': `bytes 0-0/${MULTIPART_MIN_SIZE}` }
  }

  it.each([
    ['还有重试预算时照常把地板速交下去', 1, DEFAULT_SLOW_FLOOR_BYTES],
    ['一次都不许重试时交 0 下去，等于不判', 0, 0]
  ])('%s', async (_label, maxRetries, expected) => {
    config.upload = { downloadMultiThread: true }
    const server = createServer([rangeProbe])
    const run = startPipeline(server, { url: URL_A, maxRetries })

    const outcome = await run.outcome

    expect(outcome.status).toBe('resolved')
    // 只门控内建那条的话，开了多线程就等于把这道闸整个漏掉
    expect(multipart.download).toHaveBeenCalledWith(
      expect.objectContaining({ slowFloorBytesPerSecond: expected })
    )
    // 断流看守与重试预算无关，0 预算那一行才抓得住「只在判低速时才传」
    expect(multipart.download).toHaveBeenCalledWith(expect.objectContaining({ stallTimeoutMs: 30_000 }))
  })

  it('分片调用点把写盘背压阈值交下去', async () => {
    config.upload = { downloadMultiThread: true, downloadSlowDiskRatio: 0.4 }
    const server = createServer([rangeProbe])
    const run = startPipeline(server, { url: URL_A, maxRetries: 1 })

    await run.outcome

    // 分片那边是可选字段，漏传编译照过，只能在这里钉
    expect(multipart.download).toHaveBeenCalledWith(expect.objectContaining({ slowBackpressureSkipRatio: 0.4 }))
  })
})

/** Range 探测应答：206 加一条合法 content-range，`total` 决定落进哪条下载路的体积门槛 */
const rangeProbeReply = (total: number): Reply => ({
  kind: 'body',
  bytes: Buffer.alloc(1),
  status: 206,
  headers: { 'content-range': `bytes 0-0/${total}` }
})

/** 外部工具的体积门槛默认 64MB（`externalMinBytes`），探测报的总长要越过它才交给工具 */
const EXTERNAL_TOTAL = 128 * 1024 * 1024

/** 落定成拒绝时取出错误，否则原样返回结果：`toBe(reason)` 失败时 diff 里直接看得到实际落定成了什么 */
const rejectionOf = (outcome: Awaited<PipelineRun['outcome']>): unknown =>
  outcome.status === 'rejected' ? outcome.error : outcome

/**
 * 给「应当一瞬间落定」的场合加一个**真实**时钟的上限。
 *
 * 取消没接上时被测代码会一直挂着（手动流不收尾），挂住要炸成一个能读的值，而不是干等 testTimeout。
 *
 * @param promise 被测的落定结果
 * @param ms 上限毫秒数
 */
const settleWithin = async <T>(promise: Promise<T>, ms = 2000): Promise<T | 'hung'> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hung = new Promise<'hung'>(resolve => { timer = setTimeout(() => resolve('hung'), ms) })
  try {
    return await Promise.race([promise, hung])
  } finally {
    clearTimeout(timer)
  }
}

// 调用方 signal 就是媒体支线守卫超时时 abort 的那一个；取消之后再换地址重下，等于超时白判
describe('调用方取消', () => {
  const reason = new Error('caller gave up')

  it('进来时已经取消：测速、Range 探测、下载一个请求都不发', async () => {
    config.upload = { downloadMultiThread: true }
    external.resolve.mockResolvedValue('curl')
    const server = createServer([rangeProbeReply(EXTERNAL_TOTAL)])
    const controller = new AbortController()
    controller.abort(reason)

    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B], probeCdn: true },
      maxRetries: 2,
      signal: controller.signal
    })
    const outcome = await run.outcome

    expect(rejectionOf(outcome)).toBe(reason)
    expect(server.requests).toEqual([])
    expect(probe.order).not.toHaveBeenCalled()
    expect(multipart.download).not.toHaveBeenCalled()
    expect(external.download).not.toHaveBeenCalled()
    expect(run.retries).toEqual([])
  })

  it('内建流下到一半取消：不重试、不记地址簿，抛出的就是调用方的取消原因', async () => {
    const server = createServer([{ kind: 'manual', headers: { 'content-length': '4096' } }])
    const controller = new AbortController()
    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B] },
      maxRetries: 2,
      signal: controller.signal,
      retry: 'stop'
    })
    await server.waitForStream(1)
    const stream = server.streams[0] as ManualStream
    try {
      stream.push(Buffer.alloc(1024, 1))
      controller.abort(reason)

      const outcome = await settleWithin(run.outcome)

      expect(outcome === 'hung' ? 'hung' : rejectionOf(outcome)).toBe(reason)
      expect(run.retries).toEqual([])
      expect(cdnFailures.list).toEqual([])
      expect(waits.list).toEqual([])
      expect(logs.warn.filter(line => line.includes('重试'))).toEqual([])
      expect(server.requests).toHaveLength(1)
    } finally {
      // 取消没接上时流还挂着，收个尾免得它拖到别的用例里
      if (!stream.destroyed) stream.push(null)
    }
  })

  it('每次尝试收尾时都摘掉挂在调用方 signal 上的 listener，重试链不叠', async () => {
    const server = createServer([{ kind: 'fail', error: httpFailure(404) }])
    const controller = new AbortController()
    const listenerCounts: number[] = []
    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B, URL_C] },
      maxRetries: 2,
      signal: controller.signal,
      onRetry: () => { listenerCounts.push(getEventListeners(controller.signal, 'abort').length) },
      retry: 'recurse'
    })

    await run.outcome

    expect(urlsOf(server)).toEqual([URL_A, URL_B, URL_C])
    expect(listenerCounts).toEqual([0, 0])
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('分片路收到同一个 signal，分片里取消也不重试', async () => {
    config.upload = { downloadMultiThread: true }
    const server = createServer([rangeProbeReply(MULTIPART_MIN_SIZE)])
    const controller = new AbortController()
    multipart.download.mockImplementation(async options => {
      const { signal } = options as { signal?: AbortSignal }
      if (signal === undefined) throw new Error('分片路没收到 signal')
      controller.abort(reason)
      signal.throwIfAborted()
      return { filepath: 'multipart', totalBytes: 0 }
    })

    const run = startPipeline(server, { url: URL_A, maxRetries: 2, signal: controller.signal, retry: 'stop' })
    const outcome = await run.outcome

    const [options] = multipart.download.mock.calls[0] ?? []
    expect((options as { signal?: AbortSignal } | undefined)?.signal).toBe(controller.signal)
    expect(rejectionOf(outcome)).toBe(reason)
    expect(run.retries).toEqual([])
  })

  it('外部工具收到同一个 signal，被它掐掉后不重试、不记地址簿', async () => {
    external.resolve.mockResolvedValue('curl')
    const server = createServer([rangeProbeReply(EXTERNAL_TOTAL)])
    const controller = new AbortController()
    external.download.mockImplementation(async (_tool, options) => {
      if (options.signal === undefined) throw new Error('外部工具没收到 signal')
      controller.abort(reason)
      // 照实摆子进程被 SIGTERM 掐掉之后的形状：exitCode 为 null，stderr 没有状态码
      throw Object.assign(new Error('curl 下载失败（退出码 未知）'), {
        code: 'KKK_EXTERNAL_DOWNLOAD_FAILED', exitCode: null, slow: false, stderr: ''
      })
    })

    const run = startPipeline(server, {
      url: URL_A,
      options: { candidates: [URL_B] },
      maxRetries: 2,
      signal: controller.signal,
      retry: 'stop'
    })
    const outcome = await run.outcome

    expect(external.download.mock.calls[0]?.[1].signal).toBe(controller.signal)
    expect(rejectionOf(outcome)).toBe(reason)
    expect(run.retries).toEqual([])
    expect(cdnFailures.list).toEqual([])
  })
})

/**
 * 外部工具的低速参数。
 *
 * 末次尝试不判低速与内建流同理（判死就换地址从 0 重来，慢线路永远下不完）；curl 不设 `--max-time`，
 * 所以末次只留一道防卡死的下限；wget 自带 `--read-timeout 60`，末次什么都不用给。
 */
describe('外部工具的低速参数按重试预算给', () => {
  const runExternal = async (tool: 'curl' | 'wget', maxRetries: number, retryCount: number): Promise<Record<string, unknown>> => {
    external.resolve.mockResolvedValue(tool)
    const server = createServer([rangeProbeReply(EXTERNAL_TOTAL)])
    const run = startPipeline(server, { url: URL_A, maxRetries, retryCount, retry: 'stop' })

    expect((await run.outcome).status).toBe('resolved')
    const call = external.download.mock.calls[0]
    expect(call?.[0]).toBe(tool)
    return call?.[1] ?? {}
  }

  it.each(['curl', 'wget'] as const)('还有重试预算：%s 照旧拿默认地板速与持续窗口', async tool => {
    expect(await runExternal(tool, 2, 0)).toMatchObject({
      slowFloorBytesPerSecond: DEFAULT_SLOW_FLOOR_BYTES,
      slowSustainMs: DEFAULT_SUSTAIN_MS
    })
  })

  it('末次尝试：curl 只留 1 B/s 持续 30 秒，与内建流 30 秒零字节看守同一个窗口', async () => {
    expect(await runExternal('curl', 2, 2)).toMatchObject({
      slowFloorBytesPerSecond: 1,
      slowSustainMs: 30_000
    })
  })

  it('末次尝试：wget 地板速给 0，不判低速，断流交给它自己的 --read-timeout', async () => {
    expect(await runExternal('wget', 2, 2)).toMatchObject({ slowFloorBytesPerSecond: 0 })
  })

  it.each([
    ['curl', 0],
    ['curl', 2],
    ['wget', 0],
    ['wget', 2]
  ] as const)('用户关掉低速判定时 %s 第 %d 次尝试一律给 0', async (tool, retryCount) => {
    config.upload = { downloadSlowRestart: false }

    expect(await runExternal(tool, 2, retryCount)).toMatchObject({ slowFloorBytesPerSecond: 0 })
  })
})

/** 每路最多攒 3×hwm，与体积挂钩时大文件四路并行能攒到 384MB；期望写字面量，不取被测模块的常量 */
describe('内建单流的缓冲上限', () => {
  beforeEach(() => {
    pipelineCalls.list = []
  })

  const runBody = async (headers?: Record<string, string>, server = createServer([{ kind: 'manual', headers }])): Promise<{
    writer: unknown
    transform: Transform | undefined
    throttle: ThrottleStream | undefined
    response: unknown
  }> => {
    const request = vi.spyOn(server, 'axiosInstance')
    const writeStream = vi.spyOn(fs, 'createWriteStream')
    let run: PipelineRun | undefined
    try {
      run = startPipeline(server, { url: URL_A })
      await Promise.race([
        server.waitForStream(1),
        run.outcome.then(outcome => {
          if (outcome.status === 'rejected') throw outcome.error
        })
      ])
      const stream = server.streams[0]
      if (stream === undefined) throw new Error('假服务端没有创建手动流')
      stream.push(Buffer.alloc(4096, 1))
      stream.push(null)

      expect((await run.outcome).status).toBe('resolved')
      const args = pipelineCalls.list[0] ?? []
      return {
        writer: writeStream.mock.calls[0]?.[1],
        transform: args.find((stream): stream is Transform => stream instanceof Transform && stream !== args[0] && !(stream instanceof ThrottleStream)),
        throttle: args.find((stream): stream is ThrottleStream => stream instanceof ThrottleStream),
        response: await request.mock.results[0]?.value
      }
    } finally {
      for (const stream of server.streams) stream.destroy()
      await run?.outcome
      request.mockRestore()
      writeStream.mockRestore()
    }
  }

  it('体积超过 50MB 也只给 1MB', async () => {
    const { writer, transform } = await runBody({ 'content-length': String(60 * 1024 * 1024) })

    expect(writer).toMatchObject({ highWaterMark: 1048576 })
    expect(transform?.writableHighWaterMark).toBe(1048576)
    expect(transform?.readableHighWaterMark).toBe(1048576)
  })

  it('不知道体积时同样是 1MB', async () => {
    const { writer, transform, response } = await runBody()

    expect(response).toHaveProperty('headers')
    expect(response).not.toHaveProperty(['headers', 'content-length'])
    expect(writer).toMatchObject({ highWaterMark: 1048576 })
    expect(transform?.writableHighWaterMark).toBe(1048576)
    expect(transform?.readableHighWaterMark).toBe(1048576)
  })

  it('启用限速时仍取统计 Transform 的 1MB 缓冲', async () => {
    config.upload = { downloadThrottle: true, downloadMaxSpeed: 64 }
    const { writer, transform, throttle } = await runBody({ 'content-length': '4096' })

    expect(throttle).toBeInstanceOf(ThrottleStream)
    expect(writer).toMatchObject({ highWaterMark: 1048576 })
    expect(transform?.writableHighWaterMark).toBe(1048576)
    expect(transform?.readableHighWaterMark).toBe(1048576)
    expect(transform).not.toBe(throttle)
  })

  it('成流前失败时抛出原错误并恢复两个 spy', async () => {
    const server = createServer([{ kind: 'manual' }])
    const originalAxios = server.axiosInstance
    const originalWriteStream = fs.createWriteStream
    const error = new Error('probe failed')
    external.resolve.mockRejectedValueOnce(error)
    const body = runBody(undefined, server)
    let settled = false
    const completion = body.then(
      () => { settled = true },
      () => { settled = true }
    )

    try {
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1000 })
      await expect(body).rejects.toBe(error)
      expect(server.requests).toHaveLength(0)
      expect(server.streams).toHaveLength(0)
      expect(server.axiosInstance).toBe(originalAxios)
      expect(fs.createWriteStream).toBe(originalWriteStream)
    } finally {
      // 等首流卡住时也要唤醒并收尾，避免失败用例留下悬空等待。
      if (!settled && server.streams.length === 0) await originalAxios({ url: URL_A })
      for (const stream of server.streams) stream.destroy()
      await completion
      vi.restoreAllMocks()
    }
  })
})
