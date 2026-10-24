import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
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
    retry: async (retryCount, options) => {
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
  })
})
