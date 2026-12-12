import fs, { mkdtempSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import type { Transform } from 'node:stream'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'

import * as downloadBudget from '../../src/module/utils/Network/DownloadBudget'
import {
  DEFAULT_GRACE_MS,
  DEFAULT_SUSTAIN_MS,
  MIN_REMAINING_BYTES,
  SAMPLE_INTERVAL_MS,
  SLOW_DOWNLOAD_ABORT_CODE,
  isSlowDownloadAbort
} from '../../src/module/utils/Network/DownloadWatchdog'
import {
  createRanges,
  downloadMultipart,
  parseContentRange,
  probeRangeSupport
} from '../../src/module/utils/Network/MultipartDownloader'

const { acquireDownloadSlot, getDownloadBudgetSnapshot, resetDownloadBudget, setDownloadBudgetLimitResolver } = downloadBudget

globalThis.logger = {
  warn: vi.fn(),
  debug: vi.fn(),
  mark: vi.fn(),
  error: vi.fn(),
  info: vi.fn()
} as unknown as typeof logger

const workspace = mkdtempSync(join(tmpdir(), 'kkkkkk-multipart-'))

let fileCounter = 0
const targetPath = (): string => join(workspace, `part-${++fileCounter}.bin`)

/** 让出一个**真的**宏任务。假时钟推不动流水线，chunk 要靠它流到计数器那一段。 */
const yieldReal = async (): Promise<void> => {
  await new Promise<void>(resolve => setImmediate(resolve))
}

/**
 * 手动喂数据的可读流。
 *
 * 用它而不是 `Readable.from([buf])`：低速判定要的是「字节一点一点来」这个过程，
 * 一次性给完的流在第一次采样之前就下完了，看守压根走不到判定那一步。
 */
class ManualStream extends Readable {
  override _read (): void {}
}

interface Shard {
  start: number
  end: number
  stream: ManualStream
  /** 已经喂进去多少字节，收尾时靠它算还差多少 */
  pushed: number
}

interface ShardServer {
  request: Parameters<typeof downloadMultipart>[0]['request']
  shards: Shard[]
  requests: number
  waitForShards: (count: number) => Promise<void>
}

/**
 * 造一个按 Range 分发手动流的假服务端。
 *
 * `signal` 要真的接上：被测代码判低速之后是 `controller.abort()`，真实 axios 在那时
 * 会让流带着 `ERR_CANCELED` 挂掉。假服务端不照做的话分片会一直挂着，
 * 「掐掉之后抛的是哪份错误」这条判定就永远走不到。
 */
const createShardServer = (
  total: number,
  options: { status?: number, contentRange?: (start: number, end: number) => string, headers?: Record<string, string> } = {}
): ShardServer => {
  const server: ShardServer = {
    shards: [],
    requests: 0,
    request: null as never,
    waitForShards: null as never
  }
  let announce: (() => void) | undefined

  server.request = (async (config: { headers?: Record<string, unknown>, signal?: AbortSignal }) => {
    server.requests += 1
    // 照真实 axios：拿着已经取消的 signal 发请求当场抛 ERR_CANCELED，不照做的话「取消后又重试」那一次会一直挂着
    if (config.signal?.aborted) throw Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })
    const match = String(config.headers?.Range ?? '').match(/bytes=(\d+)-(\d+)/)
    const start = Number(match?.[1] ?? 0)
    const end = Number(match?.[2] ?? total - 1)
    const stream = new ManualStream()
    config.signal?.addEventListener('abort', () => {
      stream.destroy(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' }))
    })
    server.shards.push({ start, end, stream, pushed: 0 })
    announce?.()
    return {
      status: options.status ?? 206,
      headers: {
        'content-range': options.contentRange?.(start, end) ?? `bytes ${start}-${end}/${total}`,
        ...options.headers
      },
      data: stream
    }
  }) as ShardServer['request']

  // 事件驱动地等，不用「让 N 拍看够不够」那种轮询：被测代码在 spawn 分片之前还要
  // 过一遍真实的 mkdir / open / truncate，那几步的耗时不由我们控制，
  // 定额让拍在忙的机器上会等不到，表现成用例偶发失败而不是真有问题。
  server.waitForShards = async (count: number): Promise<void> => {
    while (server.shards.length < count) {
      await new Promise<void>(resolve => { announce = resolve })
    }
    announce = undefined
  }

  return server
}

interface RunHandle {
  filepath: string
  outcome: Promise<{ status: 'resolved', value: unknown } | { status: 'rejected', error: unknown }>
}

/** 起一次分片下载，不在这里收场 —— 喂多少、什么时候收尾由各用例自己摆。 */
const startMultipart = (
  server: ShardServer,
  overrides: Partial<Parameters<typeof downloadMultipart>[0]> & { total: number }
): RunHandle => {
  const filepath = targetPath()
  const outcome = downloadMultipart({
    filepath,
    request: server.request,
    headers: {},
    validator: null,
    concurrency: 2,
    bucket: 'douyin',
    maxRetries: 0,
    onProgress: () => {},
    ...overrides
  }).then(
    value => ({ status: 'resolved' as const, value }),
    (error: unknown) => ({ status: 'rejected' as const, error })
  )
  return { filepath, outcome }
}

/** 走到「最早可能判定」那一刻要推多少格：宽限期走完，再攒满持续窗口。 */
const TICKS_TO_VERDICT = (DEFAULT_GRACE_MS + DEFAULT_SUSTAIN_MS) / SAMPLE_INTERVAL_MS

/**
 * 等一格数据被数进去最多等这么久（**真实**时钟）。
 *
 * 只用来把「卡住了」炸成一句话，别干等 vitest 的 testTimeout。
 */
const DRAIN_TIMEOUT_MS = 10_000

/**
 * 等到条件成立，超时就抛。
 *
 * 按**真实**时间收口而不是按「让多少拍」收口：让拍次数在满载下不是个可预测的量，
 * 定额让拍等于把「这台机器现在忙不忙」写进了判定条件里。`Date` 被假掉了，
 * 所以这里读 `performance.now()` —— 它不在 `toFake` 名单里，是真的在走。
 */
const waitUntil = async (condition: () => boolean, describeStuck: () => string): Promise<void> => {
  const deadline = performance.now() + DRAIN_TIMEOUT_MS
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`等了 ${DRAIN_TIMEOUT_MS}ms 还没就绪：${describeStuck()}`)
    await yieldReal()
  }
}

/**
 * 按格喂数据并推假时钟。
 *
 * 每格都要等到喂进去的字节真的被计数器数过，再推下一格的时钟。这一步是这个用例组
 * 的地基：chunk 从可读流走到 `updateProgress` 那一段是真实的流机制加一次真实的
 * 落盘写，假时钟推不动它。没等到就推时钟的话，这一格的合计速率会少算一个分片的量,
 * 而低速判定看的正是每格的增量 —— 满载时连着几格少算，就会给一条健康的连接
 * 判出「持续低速」，表现成这个文件在整个 tests/ 一起跑时偶发翻红。
 *
 * @param server 假服务端
 * @param bytesPerTick 每个分片每格喂多少字节
 * @param ticks 推多少格
 */
const driveTicks = async (server: ShardServer, bytesPerTick: number, ticks: number): Promise<void> => {
  for (let tick = 0; tick < ticks; tick++) {
    const fed: Shard[] = []
    for (const shard of server.shards) {
      // 判定之后 abort() 会把流销毁，往销毁的流里 push 会抛。继续喂是无害的，
      // 但得先问一句
      if (shard.stream.destroyed) continue
      shard.stream.push(Buffer.alloc(bytesPerTick, 1))
      shard.pushed += bytesPerTick
      fed.push(shard)
    }

    // 缓冲区空掉就说明这一格的 chunk 已经交给被测代码那个 Transform 了，而它的
    // transform 体是同步的（数完字节当场 callback），所以「交出去」就等于「数过了」。
    // 中途被 abort 掉的流不算 —— 那正是低速用例要的结局。
    await waitUntil(
      () => fed.every(shard => shard.stream.destroyed || shard.stream.readableLength === 0),
      () => `第 ${tick + 1} 格还有 ${fed.filter(s => !s.stream.destroyed && s.stream.readableLength > 0).length} 个分片的数据没被取走`
    )
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS)
  }
}

/**
 * 把每个分片剩下的字节一次喂完并收尾，让整次下载能正常落定。
 *
 * 喂完就返回，不在这里等下载落定：调用方紧接着 `await run.outcome`，而那是一条
 * 由真实 IO 推动的 promise 链，本身就是最准的那个等法。在这里再定额让几拍
 * 只会让人以为「让够了才对」。
 */
const finishAllShards = (server: ShardServer): void => {
  for (const shard of server.shards) {
    if (shard.stream.destroyed) continue
    const remaining = shard.end - shard.start + 1 - shard.pushed
    if (remaining > 0) shard.stream.push(Buffer.alloc(remaining, 1))
    shard.stream.push(null)
  }
}

beforeEach(() => {
  resetDownloadBudget()
  setDownloadBudgetLimitResolver(() => 2)
})

afterEach(() => {
  resetDownloadBudget()
  setDownloadBudgetLimitResolver(undefined as never)
  vi.useRealTimers()
})

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('parseContentRange', () => {
  it('读出标准形状的三个数', () => {
    expect(parseContentRange('bytes 0-1023/8192')).toEqual({ start: 0, end: 1023, total: 8192 })
  })

  it('大小写和空白宽松处理 —— 头部是远端给的，不该按大小写较真', () => {
    expect(parseContentRange('BYTES   0-0/1')).toEqual({ start: 0, end: 0, total: 1 })
  })

  it.each([
    ['整段未知长度', 'bytes 0-1023/*'],
    ['区间未知', 'bytes */8192'],
    ['缺单位', '0-1023/8192'],
    ['起点大于终点', 'bytes 100-50/8192'],
    ['终点越过总长', 'bytes 0-8192/8192'],
    ['终点正好等于总长', 'bytes 8192-8192/8192'],
    ['非数字', 'bytes a-b/c'],
    ['空串', ''],
    ['undefined', undefined],
    ['null', null]
  ])('%s 一律返回 null，而不是一个半截的区间', (_label, value) => {
    expect(parseContentRange(value)).toBeNull()
  })

  it('超过安全整数范围的值不收 —— 那会让后面的区间算术悄悄失准', () => {
    expect(parseContentRange('bytes 0-1/99999999999999999999')).toBeNull()
  })
})

describe('createRanges', () => {
  it('整除时均分', () => {
    expect(createRanges(4096, 2)).toEqual([
      { start: 0, end: 2047 },
      { start: 2048, end: 4095 }
    ])
  })

  it('不整除时最后一段短一点，且合起来正好盖满', () => {
    const ranges = createRanges(1000, 3)
    expect(ranges[0]).toEqual({ start: 0, end: 333 })
    expect(ranges[ranges.length - 1]?.end).toBe(999)
    const covered = ranges.reduce((sum, range) => sum + (range.end - range.start + 1), 0)
    expect(covered).toBe(1000)
  })

  it('分片数比总字节还多时不产出空区间', () => {
    const ranges = createRanges(3, 8)
    expect(ranges).toHaveLength(3)
    expect(ranges.every(range => range.start <= range.end)).toBe(true)
  })

  it('并发数是脏值时退化成一条，而不是抛错', () => {
    expect(createRanges(4096, Number.NaN)).toEqual([{ start: 0, end: 4095 }])
    expect(createRanges(4096, 0)).toEqual([{ start: 0, end: 4095 }])
    expect(createRanges(4096, -3)).toEqual([{ start: 0, end: 4095 }])
  })
})

describe('probeRangeSupport', () => {
  const probeRequest = (
    status: number,
    headers: Record<string, string>
  ): { request: Parameters<typeof probeRangeSupport>[0]['request'], destroyed: () => boolean } => {
    const stream = new ManualStream()
    const request = (async () => ({ status, headers, data: stream })) as never
    return { request, destroyed: () => stream.destroyed }
  }

  it('206 + 合法 content-range 时读出总长与校验器', async () => {
    const { request } = probeRequest(206, { 'content-range': 'bytes 0-0/8388608', etag: '"abc"' })

    await expect(probeRangeSupport({ request })).resolves.toEqual({
      total: 8388608,
      validator: { name: 'etag', value: '"abc"' }
    })
  })

  it('弱校验的 ETag 不采信，退到 last-modified', async () => {
    const { request } = probeRequest(206, {
      'content-range': 'bytes 0-0/8388608',
      etag: 'W/"weak"',
      'last-modified': 'Wed, 21 Oct 2026 07:28:00 GMT'
    })

    // 弱校验只保证「语义等价」，同一个 W/ETag 下字节可以不同 ——
    // 拿它当分片一致性的判据等于放过「下到一半资源被换了」这种情况
    await expect(probeRangeSupport({ request })).resolves.toMatchObject({
      validator: { name: 'last-modified', value: 'Wed, 21 Oct 2026 07:28:00 GMT' }
    })
  })

  it('两个校验器都没有时返回 null，而不是编一个出来', async () => {
    const { request } = probeRequest(206, { 'content-range': 'bytes 0-0/8388608' })

    await expect(probeRangeSupport({ request })).resolves.toMatchObject({ validator: null })
  })

  it.each([
    ['状态码不是 206', 200, { 'content-range': 'bytes 0-0/8388608' }],
    ['没有 content-range', 206, {}],
    ['content-range 不是我们要的那一个字节', 206, { 'content-range': 'bytes 0-1023/8388608' }]
  ])('%s 时报 MULTIPART_UNSUPPORTED，让上层回落单线程', async (_label, status, headers) => {
    const { request } = probeRequest(status, headers)

    await expect(probeRangeSupport({ request })).rejects.toMatchObject({
      code: 'MULTIPART_UNSUPPORTED'
    })
  })

  it('探测流一定要销毁 —— 探完不关的话那条连接会一直挂着', async () => {
    const { request, destroyed } = probeRequest(206, { 'content-range': 'bytes 0-0/8388608' })

    await probeRangeSupport({ request })

    expect(destroyed()).toBe(true)
  })
})

/**
 * 合计速率的低速看守。
 *
 * 只假掉 `setInterval` / `clearInterval` / `Date` 三样：`setImmediate` 得留真的
 * （流机制靠它推进），`setTimeout` 也得留真的 —— 分片重试的退避用的是它，
 * 一并假掉之后那条路会在假时钟里永远等下去。
 */
describe('分片下载的合计低速看守', () => {
  /** 8MB：剩余量远在收尾豁免线之上，判定不会被豁免顺手挡掉 */
  const TOTAL = 8 * 1024 * 1024
  /**
   * 地板速取 3000 B/s，两个分片各喂 4000 B/格（每格 2 秒）。
   *
   * 这组数是**故意**摆成「单看每个分片都低于地板速，合起来才够」的：
   * 单片速率 2000 B/s < 3000，合计 4000 B/s > 3000。看守要是改成按单片判，
   * 下面那条「健康」的用例就会翻红 —— 这正是它存在的意义。
   */
  const FLOOR = 3000
  const HEALTHY_PER_TICK = 4000
  /** 低速用例每格只喂 400 B，合计 400 B/s，比地板速低一个数量级 */
  const SLOW_PER_TICK = 400

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  })

  /** 这个桶此刻占着几格额度 */
  const runningOf = (bucket: string): number =>
    getDownloadBudgetSnapshot().buckets.find(entry => entry.bucket === bucket)?.running ?? 0

  /** 把前 count 个分片 writer 的背压信号接到 read 上：pipeline 只读流内部状态，不读这个 getter，所以不影响真实写盘 */
  const pinWriters = async (writeStream: MockInstance<typeof fs.createWriteStream>, read: () => boolean, count = 2): Promise<void> => {
    await waitUntil(() => writeStream.mock.results.length >= 2, () => 'writer 还没建出来')
    for (const result of writeStream.mock.results.slice(0, count)) Object.defineProperty(result.value, 'writableNeedDrain', { get: read })
  }

  it('合计速率持续低于地板速时掐掉，并抛自己那份低速错误', async () => {
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR })
    await server.waitForShards(2)

    await driveTicks(server, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)

    const outcome = await run.outcome
    expect(outcome.status).toBe('rejected')
    if (outcome.status !== 'rejected') return
    // 抛的必须是我们造的那份，不能是 abort() 之后每个分片抛的 ERR_CANCELED：
    // 上层拿 `isSlowDownloadAbort` 判要不要换地址，认不出来就等于在同一个
    // 被限速的节点上反复重试到底
    expect(isSlowDownloadAbort(outcome.error)).toBe(true)
    expect(outcome.error).toMatchObject({ code: SLOW_DOWNLOAD_ABORT_CODE, kkkSlowAbort: true })
    expect((outcome.error as Error).message).toMatch(/下载速度持续低于下限/)
  })

  it('每个分片单看都低于地板速、合起来够时不动手', async () => {
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR })
    await server.waitForShards(2)

    // 推到判定窗口的两倍那么久：真要误判，这么长的窗口一定盖得住
    await driveTicks(server, HEALTHY_PER_TICK, TICKS_TO_VERDICT * 2)
    finishAllShards(server)

    const outcome = await run.outcome
    // 误判的代价是把一条好连接和已下的字节一起扔掉，再换个地址重来
    expect(outcome.status).toBe('resolved')
    expect(readFileSync(run.filepath)).toHaveLength(TOTAL)
  })

  it.each([
    ['没给地板速', undefined],
    ['地板速为 0', 0]
  ])('%s 时不装看守，彻底不动的流也照样等下去', async (_label, slowFloorBytesPerSecond) => {
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond })
    await server.waitForShards(2)

    // 一个字节都不喂，比任何限速都慢
    await driveTicks(server, 0, TICKS_TO_VERDICT * 2)
    finishAllShards(server)

    const outcome = await run.outcome
    // 关掉低速判定是用户在面板上的选择，不能被看守的默认值顶回来
    expect(outcome.status).toBe('resolved')
  })

  it('自定义持续窗口生效，判定跟着提前', async () => {
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, {
      total: TOTAL,
      slowFloorBytesPerSecond: FLOOR,
      slowSustainMs: SAMPLE_INTERVAL_MS * 2
    })
    await server.waitForShards(2)

    // 宽限期照旧要走完，但持续窗口只要两格 —— 比默认的十格早得多
    await driveTicks(server, SLOW_PER_TICK, DEFAULT_GRACE_MS / SAMPLE_INTERVAL_MS + 3)

    const outcome = await run.outcome
    expect(outcome.status).toBe('rejected')
    if (outcome.status !== 'rejected') return
    expect(isSlowDownloadAbort(outcome.error)).toBe(true)
  })

  it('快下完了不掐 —— 剩余量低于豁免线时重启纯亏', async () => {
    // 总量摆在豁免线以内：无论下了多少，剩余量都低于 MIN_REMAINING_BYTES，
    // 于是「慢」也不该动手 —— 重新握手的代价比等它下完还大
    const total = MIN_REMAINING_BYTES - 1024
    const server = createShardServer(total)
    const run = startMultipart(server, { total, slowFloorBytesPerSecond: FLOOR })
    await server.waitForShards(2)

    await driveTicks(server, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)
    finishAllShards(server)

    const outcome = await run.outcome
    expect(outcome.status).toBe('resolved')
  })

  it('掐掉之后不留临时分片文件', async () => {
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR })
    await server.waitForShards(2)

    await driveTicks(server, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)
    await run.outcome

    // 目标文件没落成，`.part` 中间文件也不能留 —— 留着的话下一次重试会
    // 在同一个目录里越堆越多，而它们都是整个文件那么大
    expect(existsSync(run.filepath)).toBe(false)
    expect(readdirSync(workspace).filter(name => name.endsWith('.part'))).toEqual([])
  })

  it('全部分片背压期间不把慢盘判成慢节点', async () => {
    const writeStream = vi.spyOn(fs, 'createWriteStream')
    try {
      const server = createShardServer(TOTAL)
      const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR })
      try {
        await server.waitForShards(2)
        await pinWriters(writeStream, () => true)
        await driveTicks(server, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)
        finishAllShards(server)
        const outcome = await run.outcome
        expect(outcome.status).toBe('resolved')
        expect(readFileSync(run.filepath)).toHaveLength(TOTAL)
      } finally {
        // 断言红时下载还挂着，不收尾的话 .part 和定时器都漏给下一条用例
        finishAllShards(server)
        await run.outcome
      }

      // 对照：同样的速率不钉背压，16 格内必须判，证明上面那次是背压救下来的
      const control = createShardServer(TOTAL)
      const controlRun = startMultipart(control, { total: TOTAL, slowFloorBytesPerSecond: FLOOR })
      try {
        await control.waitForShards(2)
        await driveTicks(control, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)
        finishAllShards(control)
        const outcome = await controlRun.outcome
        expect(outcome.status).toBe('rejected')
        if (outcome.status !== 'rejected') return
        expect(isSlowDownloadAbort(outcome.error)).toBe(true)
      } finally {
        finishAllShards(control)
        await controlRun.outcome
      }
    } finally {
      writeStream.mockRestore()
    }
  })

  it('只有一个分片背压也算', async () => {
    const writeStream = vi.spyOn(fs, 'createWriteStream')
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR })
    try {
      await server.waitForShards(2)
      await pinWriters(writeStream, () => true, 1)
      await driveTicks(server, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)
      finishAllShards(server)
      expect((await run.outcome).status).toBe('resolved')
    } finally {
      finishAllShards(server)
      await run.outcome
      writeStream.mockRestore()
    }
  })

  it('背压解除后照常判，冻结期不摊进解除后的格子', async () => {
    const writeStream = vi.spyOn(fs, 'createWriteStream')
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR })
    try {
      await server.waitForShards(2)
      let pinned = true
      await pinWriters(writeStream, () => pinned)
      await driveTicks(server, SLOW_PER_TICK, 10)
      pinned = false
      // 解钉后要重新攒满整段持续窗口：差一格还不判，说明冻结期没被算进去
      await driveTicks(server, SLOW_PER_TICK, 9)
      expect(server.shards.some(shard => shard.stream.destroyed)).toBe(false)
      await driveTicks(server, SLOW_PER_TICK, 1)
      expect(server.shards.every(shard => shard.stream.destroyed)).toBe(true)
      const outcome = await run.outcome
      expect(outcome.status).toBe('rejected')
      if (outcome.status !== 'rejected') return
      expect(isSlowDownloadAbort(outcome.error)).toBe(true)
    } finally {
      finishAllShards(server)
      await run.outcome
      writeStream.mockRestore()
    }
  })

  /**
   * 背压一格有一格没有地推满 16 格再收尾，交回下载结局。
   *
   * @param overrides 额外传给 `downloadMultipart` 的选项
   */
  const runAlternating = async (overrides: Partial<Parameters<typeof downloadMultipart>[0]> = {}): Promise<Awaited<RunHandle['outcome']>> => {
    const writeStream = vi.spyOn(fs, 'createWriteStream')
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR, ...overrides })
    try {
      await server.waitForShards(2)
      let pressured = false
      await pinWriters(writeStream, () => pressured)
      for (let tick = 0; tick < TICKS_TO_VERDICT + 2; tick++) {
        await driveTicks(server, SLOW_PER_TICK, 1)
        pressured = !pressured
      }
      // 不判的话分片还开着，不收尾就要挂到 testTimeout
      finishAllShards(server)
      return await run.outcome
    } finally {
      finishAllShards(server)
      await run.outcome
      writeStream.mockRestore()
    }
  }

  it('背压一格有一格没有时照常判', async () => {
    const outcome = await runAlternating()
    expect(outcome.status).toBe('rejected')
    if (outcome.status !== 'rejected') return
    expect(isSlowDownloadAbort(outcome.error)).toBe(true)
  })

  it('分片把 θ 交给守卫', async () => {
    // 窗口占比约 0.5，压得过 0.4、够不着默认的 0.6：θ 没传到守卫手里就按 0.6 判，第 13 格就掐了
    expect((await runAlternating({ slowBackpressureSkipRatio: 0.4 })).status).toBe('resolved')
  })

  it('分片缓冲形状与单流一致', async () => {
    const createWriteStream = fs.createWriteStream
    const sources: Transform[] = []
    // 'pipe' 在 pipeline(...) 调用当刻同步发出，等 waitUntil 拿到 writer 已经发过了，所以在建 writer 的当场挂 listener
    const writeStream = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
      const writer = createWriteStream(...args)
      writer.once('pipe', source => sources.push(source as Transform))
      return writer
    })
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL })
    try {
      await server.waitForShards(2)
      finishAllShards(server)
      expect((await run.outcome).status).toBe('resolved')
      for (const call of writeStream.mock.calls) expect(call[1]).toMatchObject({ highWaterMark: 1024 * 1024 })
      expect(sources).toHaveLength(2)
      for (const source of sources) {
        expect(source.readableHighWaterMark).toBe(1024 * 1024)
        expect(source.writableHighWaterMark).toBe(1024 * 1024)
      }
    } finally {
      finishAllShards(server)
      await run.outcome
      writeStream.mockRestore()
    }
  })

  it('建临时文件时 open 失败：抛原错误，额度、定时器、.part 都回到调用前', async () => {
    const server = createShardServer(TOTAL)
    const timersBefore = vi.getTimerCount()
    const runningBefore = runningOf('douyin')
    const failure = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    const open = vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(failure)
    try {
      const outcome = await startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR }).outcome
      expect(outcome.status).toBe('rejected')
      if (outcome.status !== 'rejected') return
      expect(outcome.error).toBe(failure)
      expect(readdirSync(workspace).filter(name => name.endsWith('.part'))).toEqual([])
      expect(vi.getTimerCount()).toBe(timersBefore)
      expect(runningOf('douyin')).toBe(runningBefore)
    } finally {
      open.mockRestore()
    }
  })

  it('open 成功、truncate 失败：先关句柄，额度、定时器、.part 同样回到调用前', async () => {
    const server = createShardServer(TOTAL)
    const timersBefore = vi.getTimerCount()
    const runningBefore = runningOf('douyin')
    const failure = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    const realOpen = fs.promises.open
    const opened: FileHandle[] = []
    const open = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args)
      handle.truncate = () => Promise.reject(failure)
      opened.push(handle)
      return handle
    })
    try {
      const outcome = await startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR }).outcome
      expect(outcome.status).toBe('rejected')
      if (outcome.status !== 'rejected') return
      expect(outcome.error).toBe(failure)
      expect(readdirSync(workspace).filter(name => name.endsWith('.part'))).toEqual([])
      expect(vi.getTimerCount()).toBe(timersBefore)
      expect(runningOf('douyin')).toBe(runningBefore)
      // Win32 上句柄开着 rm 照样删掉目录项，只看 .part 抓不到「没关句柄」
      expect(opened[0]?.fd).toBe(-1)
    } finally {
      // 没关的句柄补关，免得漏给后面的用例；已关的再关会被 catch 吞掉
      await opened[0]?.close().catch(() => {})
      open.mockRestore()
    }
  })

  it('分片断流在不判低速时也会被掐', async () => {
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: 0, stallTimeoutMs: 30_000 })
    try {
      await server.waitForShards(2)
      // 这一格在 t=0 被数过，之后两片都不再喂，时钟停在 2000
      await driveTicks(server, HEALTHY_PER_TICK, 1)
      await vi.advanceTimersByTimeAsync(28_000)
      // 超过阈值才掐，停了正好 30 秒还不算
      expect(server.shards.some(shard => shard.stream.destroyed)).toBe(false)
      await vi.advanceTimersByTimeAsync(5000)
      expect(server.shards.every(shard => shard.stream.destroyed)).toBe(true)
      const outcome = await run.outcome
      expect(outcome.status).toBe('rejected')
      if (outcome.status !== 'rejected') return
      // 断流按普通失败重试，认成低速就会白罚节点、换地址
      expect(isSlowDownloadAbort(outcome.error)).toBe(false)
    } finally {
      // 断言红时下载还挂着，不收尾就要等到 testTimeout
      finishAllShards(server)
      await run.outcome
    }
  })

  it('收尾豁免挡不住断流看守', async () => {
    const server = createShardServer(TOTAL)
    // 占比恒 ≤1，取 2 等于关掉背压跳格：整文件跑时 7MB 写盘排不空会让前十格全被跳过，挡下判定的就不再是收尾豁免
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR, slowBackpressureSkipRatio: 2, stallTimeoutMs: 30_000 })
    try {
      await server.waitForShards(2)
      const [first, second] = server.shards
      if (!first || !second) throw new Error('分片没建出来')
      // first 整片喂完收尾，second 留 1MB 不喂：合计剩余压在收尾豁免线（2MB）以下
      const firstLength = first.end - first.start + 1
      first.stream.push(Buffer.alloc(firstLength, 1))
      first.pushed = firstLength
      first.stream.push(null)
      const fed = second.end - second.start + 1 - 1024 * 1024
      second.stream.push(Buffer.alloc(fed, 1))
      second.pushed = fed
      await waitUntil(() => first.stream.readableLength === 0 && second.stream.readableLength === 0, () => '数据没被取走')

      // 不用 driveTicks：它会往 first 已收尾的流里接着 push
      await vi.advanceTimersByTimeAsync(28_000)
      // 低速看守在第 26 秒攒满持续窗口，被收尾豁免挡下
      expect(second.stream.destroyed).toBe(false)
      await vi.advanceTimersByTimeAsync(2000)
      expect(second.stream.destroyed).toBe(false)
      await vi.advanceTimersByTimeAsync(5000)
      expect(second.stream.destroyed).toBe(true)
      const outcome = await run.outcome
      expect(outcome.status).toBe('rejected')
      if (outcome.status !== 'rejected') return
      expect(isSlowDownloadAbort(outcome.error)).toBe(false)
    } finally {
      finishAllShards(server)
      await run.outcome
    }
  })

  // 退避用的是真 setTimeout：await outcome 本身就把退避等完了，所以不把它加进 toFake、也不补 advance
  it('内部掐断之后分片不再退避重试', async () => {
    const server = createShardServer(TOTAL)
    const run = startMultipart(server, { total: TOTAL, slowFloorBytesPerSecond: FLOOR, maxRetries: 2 })
    await server.waitForShards(2)

    await driveTicks(server, SLOW_PER_TICK, TICKS_TO_VERDICT + 2)

    const outcome = await run.outcome
    expect(outcome.status).toBe('rejected')
    if (outcome.status !== 'rejected') return
    expect(isSlowDownloadAbort(outcome.error)).toBe(true)
    // 请求先计数再判 aborted，分片在判过之后才登记：拿已取消的 signal 再发一次就会让两边不等
    expect(server.requests).toBe(server.shards.length)
  })
})

describe('分片一致性校验', () => {
  const TOTAL = 4096

  it('资源在分片期间被换掉时报 MULTIPART_RESOURCE_CHANGED', async () => {
    const server = createShardServer(TOTAL, { headers: { etag: '"v2"' } })
    const run = startMultipart(server, {
      total: TOTAL,
      // 探测阶段拿到的是 v1，分片响应回的是 v2
      validator: { name: 'etag', value: '"v1"' },
      maxRetries: 2
    })
    await server.waitForShards(1)

    const outcome = await run.outcome
    expect(outcome.status).toBe('rejected')
    if (outcome.status !== 'rejected') return
    expect(outcome.error).toMatchObject({ code: 'MULTIPART_RESOURCE_CHANGED' })
  })

  it('content-range 对不上时报 MULTIPART_INVALID_RANGE', async () => {
    // 回一个和请求区间无关的 content-range：这条分片写到暂存文件里就是错位的字节，
    // 拼出来的文件能落地却是坏的 —— 所以必须在写之前就拦住
    const server = createShardServer(TOTAL, { contentRange: () => `bytes 0-15/${TOTAL}` })
    const run = startMultipart(server, { total: TOTAL, maxRetries: 2 })
    await server.waitForShards(1)

    const outcome = await run.outcome
    expect(outcome.status).toBe('rejected')
    if (outcome.status !== 'rejected') return
    expect(outcome.error).toMatchObject({ code: 'MULTIPART_INVALID_RANGE' })
  })

  it('结构性失败不重试 —— 同一个坏响应再问几遍还是坏的', async () => {
    const server = createShardServer(TOTAL, { contentRange: () => `bytes 0-15/${TOTAL}` })
    const run = startMultipart(server, { total: TOTAL, concurrency: 2, maxRetries: 3 })

    await run.outcome

    // 允许 3 次重试，但结构性失败一次都不该重来。分片数取决于抢到几格额度，
    // 所以按「每个分片恰好问过一次」来断言
    expect(server.requests).toBe(server.shards.length)
  })

  it('结构性失败同样不留临时文件', async () => {
    const server = createShardServer(TOTAL, { status: 200 })
    const run = startMultipart(server, { total: TOTAL, maxRetries: 0 })

    await run.outcome

    expect(readdirSync(workspace).filter(name => name.endsWith('.part'))).toEqual([])
  })
})

describe('额度退化', () => {
  it('一格额度都抢不到时退化成一条 range，而不是报错', async () => {
    setDownloadBudgetLimitResolver(() => 1)
    // 把桶占满：文件级下载自己那一格
    const fileSlot = await acquireDownloadSlot({ bucket: 'douyin' })
    const total = 4096
    const server = createShardServer(total)
    const run = startMultipart(server, { total, concurrency: 4 })
    await server.waitForShards(1)
    finishAllShards(server)

    const outcome = await run.outcome
    expect(outcome.status).toBe('resolved')
    // 退化成单线程是正确的降级，不是失败
    expect(server.shards).toHaveLength(1)
    expect(server.shards[0]).toMatchObject({ start: 0, end: total - 1 })
    expect(readFileSync(run.filepath)).toHaveLength(total)

    fileSlot.release()
  })
})

describe('分片重试对状态码的判定', () => {
  const TOTAL = 4096

  const httpError = (shape: Record<string, unknown>): Error =>
    Object.assign(new Error('HTTP failure'), shape)

  /**
   * 数一个分片总共问了几次。
   *
   * 先把桶占满逼出单分片：分片数取决于当场抢到几格额度，多分片时并发的那几条
   * 在 `Promise.all` 拒绝之后还会继续重试，读到的次数就不确定了。
   *
   * @param failure 每次请求都抛的错误
   * @param maxRetries 初次尝试之外的重试次数
   */
  const countAttempts = async (failure: Error, maxRetries: number): Promise<number> => {
    setDownloadBudgetLimitResolver(() => 1)
    const fileSlot = await acquireDownloadSlot({ bucket: 'douyin' })
    let attempts = 0
    const request = (async () => {
      attempts += 1
      throw failure
    }) as Parameters<typeof downloadMultipart>[0]['request']

    await downloadMultipart({
      filepath: targetPath(),
      request,
      headers: {},
      total: TOTAL,
      validator: null,
      concurrency: 4,
      bucket: 'douyin',
      maxRetries,
      onProgress: () => {}
    }).catch(() => {})

    fileSlot.release()
    return attempts
  }

  it('裸 status 的 503 照样重试', async () => {
    expect(await countAttempts(httpError({ status: 503 }), 1)).toBe(2)
  })

  it('裸 status 的 403 不重试 —— 只认 response.status 会把它当成「没有状态码」而白重试一轮', async () => {
    expect(await countAttempts(httpError({ status: 403 }), 1)).toBe(1)
  })

  it('axios 形状的 403 同样不重试', async () => {
    expect(await countAttempts(httpError({ response: { status: 403 } }), 1)).toBe(1)
  })

  it('认不出状态码的网络错仍然重试', async () => {
    expect(await countAttempts(httpError({ code: 'ECONNRESET' }), 1)).toBe(2)
  })
})

describe('调用方取消', () => {
  const TOTAL = 4096
  const reason = new Error('caller gave up')

  const partFiles = (): string[] => readdirSync(workspace).filter(name => name.endsWith('.part'))

  /**
   * 给「应当一瞬间落定」的场合加一个**真实**时钟的上限：取消没接上时分片流一直挂着，要炸成一个能读的值。
   *
   * @param run 被测的那次分片下载
   * @param ms 上限毫秒数
   */
  const settleWithin = async (run: RunHandle, ms = 2000): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const hung = new Promise<'hung'>(resolve => { timer = setTimeout(() => resolve('hung'), ms) })
    try {
      const outcome = await Promise.race([run.outcome, hung])
      return outcome === 'hung' ? outcome : outcome.status === 'rejected' ? outcome.error : outcome
    } finally {
      clearTimeout(timer)
    }
  }

  it('进来时已经取消：一个分片请求都不发，也不建临时文件', async () => {
    const server = createShardServer(TOTAL)
    const controller = new AbortController()
    controller.abort(reason)

    const run = startMultipart(server, { total: TOTAL, maxRetries: 2, signal: controller.signal })
    try {
      expect(await settleWithin(run)).toBe(reason)
      expect(server.requests).toBe(0)
      expect(partFiles()).toEqual([])
    } finally {
      finishAllShards(server)
      await run.outcome
    }
  })

  it('下到一半取消：分片不再重试，临时文件清掉，抛出的就是调用方的取消原因', async () => {
    const server = createShardServer(TOTAL)
    const controller = new AbortController()
    const run = startMultipart(server, { total: TOTAL, maxRetries: 2, signal: controller.signal })
    await server.waitForShards(2)
    try {
      const first = server.shards[0] as Shard
      first.stream.push(Buffer.alloc(16, 1))
      first.pushed += 16
      controller.abort(reason)

      expect(await settleWithin(run)).toBe(reason)
      // ERR_CANCELED 没有状态码，按 isRetryable 会被当成可重试；每个分片恰好问过一次才说明没重来
      expect(server.requests).toBe(server.shards.length)
      expect(existsSync(run.filepath)).toBe(false)
      expect(partFiles()).toEqual([])
    } finally {
      finishAllShards(server)
      await run.outcome
    }
  })
})

describe('分片实际收场', () => {
  const total = 4096
  const running = (): number => getDownloadBudgetSnapshot().buckets.find(entry => entry.bucket === 'douyin')?.running ?? 0
  const partFiles = (): string[] => readdirSync(workspace).filter(name => name.endsWith('.part'))

  const holdClose = (stream: Readable | Writable) => {
    const gate = Promise.withResolvers<void>()
    const closed = new Promise<void>(resolve => stream.once('close', resolve))
    const destroy = stream._destroy
    let entered = false
    stream._destroy = (error, callback) => {
      entered = true
      gate.promise.then(() => destroy.call(stream, error, callback))
    }
    return { entered: () => entered, release: () => gate.resolve(), closed }
  }

  const createHeldWriter = (filepath: Parameters<typeof fs.createWriteStream>[0], start: number) => {
    const descriptor = fs.openSync(filepath, 'r+')
    let position = start
    const release = Promise.withResolvers<void>()
    let entered = false
    const writer = new Writable({
      autoDestroy: false,
      emitClose: false,
      write (chunk: Buffer, _encoding, callback) {
        position += fs.writeSync(descriptor, chunk, 0, chunk.length, position)
        callback()
      },
      destroy (error, callback) {
        entered = true
        callback(error)
        release.promise.then(() => {
          fs.closeSync(descriptor)
          writer.emit('close')
        })
      }
    })
    const closed = new Promise<void>(resolve => writer.once('close', resolve))
    const gate = { entered: () => entered, release: () => release.resolve(), closed }
    writer.once('finish', () => writer.destroy())
    return { writer: writer as fs.WriteStream, gate }
  }

  it.each([false, true])('MPT1 首错取消后等另一片 writer close，低速竞争=%s', async competeWithSlow => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const size = competeWithSlow ? 8 * 1024 * 1024 : total
    const firstError = Object.assign(new Error('首片结构错误'), { code: 'MULTIPART_INVALID_LENGTH' })
    const server = createShardServer(size)
    const controller = new AbortController()
    const aborted = Promise.withResolvers<void>()
    const request = server.request
    server.request = async config => {
      config.signal?.addEventListener?.('abort', () => aborted.resolve(), { once: true })
      return await request(config)
    }
    const createWriteStream = fs.createWriteStream
    const writers: fs.WriteStream[] = []
    let gate: ReturnType<typeof holdClose> | undefined
    const writeStream = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
      const writer = createWriteStream(...args)
      writers.push(writer)
      if (writers.length === 2) gate = holdClose(writer)
      return writer
    })
    const remove = vi.spyOn(fs.promises, 'rm')
    const publish = vi.spyOn(fs.promises, 'rename')
    const acquireSlots = downloadBudget.tryAcquireDownloadSlots
    const releases: Array<ReturnType<typeof vi.fn>> = []
    const acquire = vi.spyOn(downloadBudget, 'tryAcquireDownloadSlots').mockImplementation((...args) => {
      const slots = acquireSlots(...args)
      for (const slot of slots) {
        const release = vi.fn(slot.release)
        slot.release = release
        releases.push(release)
      }
      return slots
    })
    const fileSlot = await acquireDownloadSlot({ bucket: 'douyin' })
    let settled = false
    const run = startMultipart(server, {
      total: size,
      signal: controller.signal,
      slowFloorBytesPerSecond: competeWithSlow ? 3000 : 0,
      slowBackpressureSkipRatio: 2
    })
    const observed = run.outcome.then(outcome => { settled = true; return outcome })
    try {
      await waitUntil(() => writers.length === 2, () => '两片 writer 尚未建立')
      const first = server.shards[0]
      const second = server.shards[1]
      if (!first || !second || !gate) throw new Error('分片或 close gate 缺失')
      second.stream.push(Buffer.alloc(16, 1))
      second.pushed += 16
      await waitUntil(() => (writers[1]?.bytesWritten ?? 0) === 16, () => '另一片尚未写入')
      first.stream.emit('error', firstError)
      await aborted.promise
      await waitUntil(gate.entered, () => '另一片尚未开始关闭')
      if (competeWithSlow) await vi.advanceTimersByTimeAsync(40_000)
      expect(remove).not.toHaveBeenCalled()
      expect(settled).toBe(false)
      expect(partFiles()).toHaveLength(1)
      expect(running()).toBe(2)
      expect(releases).toHaveLength(1)
      expect(releases[0]).not.toHaveBeenCalled()
      expect(publish).not.toHaveBeenCalled()
      gate.release()
      const outcome = await observed
      expect(outcome.status).toBe('rejected')
      if (outcome.status === 'rejected') expect(outcome.error).toBe(firstError)
      expect(remove).toHaveBeenCalledTimes(1)
      expect(partFiles()).toEqual([])
      expect(running()).toBe(1)
      expect(releases[0]).toHaveBeenCalledTimes(1)
      expect(writers.every(writer => writer.closed)).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      controller.abort()
      gate?.release()
      finishAllShards(server)
      await observed
      await gate?.closed
      fileSlot.release()
      writeStream.mockRestore()
      remove.mockRestore()
      publish.mockRestore()
      acquire.mockRestore()
    }
  })

  it('MPT2 可重试错误先等 writer close，再按原退避请求并写出正确字节', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const server = createShardServer(total)
    const controller = new AbortController()
    const createWriteStream = fs.createWriteStream
    let gate: ReturnType<typeof holdClose> | undefined
    const writers: fs.WriteStream[] = []
    const writeStream = vi.spyOn(fs, 'createWriteStream').mockImplementation((filepath, options) => {
      const held = writers.length === 0 ? createHeldWriter(filepath, 0) : undefined
      const writer = held?.writer ?? createWriteStream(filepath, options)
      writers.push(writer)
      if (held) gate = held.gate
      return writer
    })
    const run = startMultipart(server, { total, maxRetries: 1, signal: controller.signal })
    try {
      await waitUntil(() => writers.length === 2, () => 'writer 尚未建立')
      server.shards[0]?.stream.emit('error', Object.assign(new Error('网络断开'), { code: 'ECONNRESET' }))
      await waitUntil(() => gate?.entered() === true, () => '失败 writer 未进入关闭')
      await vi.advanceTimersByTimeAsync(500)
      expect(server.requests).toBe(2)
      gate?.release()
      await gate?.closed
      await waitUntil(() => vi.getTimerCount() === 1, () => '关闭后的原退避未登记')
      await vi.advanceTimersByTimeAsync(499)
      expect(server.requests).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      await server.waitForShards(3)
      finishAllShards(server)
      expect((await run.outcome).status).toBe('resolved')
      expect(readFileSync(run.filepath)).toEqual(Buffer.alloc(total, 1))
      expect(writers.every(writer => writer.closed)).toBe(true)
    } finally {
      controller.abort()
      gate?.release()
      finishAllShards(server)
      await vi.runAllTimersAsync()
      await run.outcome
      await gate?.closed
      writeStream.mockRestore()
    }
  })

  it.each(['调用方取消', '另一片首错'])('MPT3 %s 后晚返回的响应不建 writer，销毁后等 close', async cause => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const size = 8 * 1024 * 1024
    const server = createShardServer(size)
    const controller = new AbortController()
    const firstError = Object.assign(new Error(cause), { code: 'MULTIPART_INVALID_LENGTH' })
    const late = new ManualStream()
    const gate = holdClose(late)
    const response = Promise.withResolvers<Awaited<ReturnType<ShardServer['request']>>>()
    const requested = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    const request = server.request
    let requests = 0
    server.request = async config => {
      requests += 1
      if (requests === 1) return await request(config)
      config.signal?.addEventListener?.('abort', () => aborted.resolve(), { once: true })
      requested.resolve()
      return await response.promise
    }
    const createWriteStream = fs.createWriteStream
    let firstGate: ReturnType<typeof holdClose> | undefined
    const writeStream = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
      const writer = createWriteStream(...args)
      if (cause === '调用方取消' && !firstGate) firstGate = holdClose(writer)
      return writer
    })
    const publish = vi.spyOn(fs.promises, 'rename')
    const fileSlot = await acquireDownloadSlot({ bucket: 'douyin' })
    let settled = false
    const run = startMultipart(server, {
      total: size, signal: controller.signal, slowFloorBytesPerSecond: 3000, slowBackpressureSkipRatio: 2
    })
    const observed = run.outcome.then(outcome => { settled = true; return outcome })
    try {
      await requested.promise
      await waitUntil(() => writeStream.mock.results.length === 1, () => '第一片 writer 尚未建立')
      if (cause === '调用方取消') controller.abort(firstError)
      else server.shards[0]?.stream.emit('error', firstError)
      await aborted.promise
      await vi.advanceTimersByTimeAsync(40_000)
      response.resolve({ status: 206, headers: { 'content-range': `bytes 4194304-8388607/${size}` }, data: late })
      await waitUntil(() => gate.entered() || writeStream.mock.calls.length > 1, () => '晚响应尚未被处理')
      expect(late.destroyed).toBe(true)
      expect(writeStream).toHaveBeenCalledTimes(1)
      expect(settled).toBe(false)
      expect(partFiles()).toHaveLength(1)
      expect(running()).toBe(2)
      expect(publish).not.toHaveBeenCalled()
      gate.release()
      firstGate?.release()
      const outcome = await observed
      expect(outcome.status).toBe('rejected')
      if (outcome.status === 'rejected') expect(outcome.error).toBe(firstError)
      expect(late.closed).toBe(true)
      expect(partFiles()).toEqual([])
      expect(running()).toBe(1)
    } finally {
      controller.abort()
      response.resolve({ status: 206, headers: { 'content-range': `bytes 4194304-8388607/${size}` }, data: late })
      late.destroy()
      gate.release()
      firstGate?.release()
      finishAllShards(server)
      await observed
      await gate.closed
      await firstGate?.closed
      await Promise.all(writeStream.mock.results.filter(result => result.type === 'return').map(async result => {
        const writer = result.value
        if (!writer.closed) await new Promise<void>(resolve => writer.once('close', resolve))
      }))
      fileSlot.release()
      writeStream.mockRestore()
      publish.mockRestore()
    }
  })

  it('MPT4 原退避期间取消，退避结束也不再请求', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const server = createShardServer(total)
    const controller = new AbortController()
    const reason = new Error('退避期间取消')
    const writeStream = vi.spyOn(fs, 'createWriteStream')
    const run = startMultipart(server, { total, maxRetries: 2, signal: controller.signal })
    try {
      await waitUntil(() => writeStream.mock.results.length === 2, () => 'writer 尚未建立')
      server.shards[0]?.stream.emit('error', new Error('可重试网络错误'))
      await waitUntil(() => vi.getTimerCount() === 1, () => '原退避尚未登记')
      controller.abort(reason)
      await vi.advanceTimersByTimeAsync(500)
      const outcome = await run.outcome
      expect(server.requests).toBe(2)
      expect(outcome.status).toBe('rejected')
      if (outcome.status === 'rejected') expect(outcome.error).toBe(reason)
      expect(partFiles()).toEqual([])
      expect(running()).toBe(0)
    } finally {
      controller.abort(reason)
      finishAllShards(server)
      await vi.runAllTimersAsync()
      await run.outcome
      writeStream.mockRestore()
    }
  })

  it('MPT5 字节与 finish 已完成但 writer 未 close 时不发布', async () => {
    const server = createShardServer(total)
    const controller = new AbortController()
    const writers: fs.WriteStream[] = []
    const gates: Array<ReturnType<typeof holdClose>> = []
    const writeStream = vi.spyOn(fs, 'createWriteStream').mockImplementation((filepath, options) => {
      const { writer, gate } = createHeldWriter(filepath, typeof options === 'object' ? options.start ?? 0 : 0)
      writers.push(writer)
      gates.push(gate)
      return writer
    })
    const stat = vi.spyOn(fs.promises, 'stat')
    const publish = vi.spyOn(fs.promises, 'rename')
    let settled = false
    const run = startMultipart(server, { total, signal: controller.signal })
    const observed = run.outcome.then(outcome => { settled = true; return outcome })
    try {
      await waitUntil(() => writers.length === 2, () => 'writer 尚未建立')
      finishAllShards(server)
      await waitUntil(() => gates.every(gate => gate.entered()), () => '成功 writer 尚未完成 finish')
      await yieldReal()
      expect(writers.every(writer => writer.writableFinished)).toBe(true)
      expect(stat).not.toHaveBeenCalled()
      expect(publish).not.toHaveBeenCalled()
      expect(settled).toBe(false)
      expect(existsSync(run.filepath)).toBe(false)
      expect(partFiles()).toHaveLength(1)
      for (const gate of gates) gate.release()
      expect((await observed).status).toBe('resolved')
      expect(readFileSync(run.filepath)).toEqual(Buffer.alloc(total, 1))
      expect(writers.every(writer => writer.closed)).toBe(true)
      expect(partFiles()).toEqual([])
    } finally {
      controller.abort()
      finishAllShards(server)
      for (const writer of writers) writer.destroy()
      for (const gate of gates) gate.release()
      await Promise.all(gates.map(gate => gate.closed))
      await observed
      writeStream.mockRestore()
      stat.mockRestore()
      publish.mockRestore()
    }
  })

  it.each(['Range', 'validator', 'writer'])('MPT6 %s 前置失败先销毁响应并等 close', async failure => {
    setDownloadBudgetLimitResolver(() => 1)
    const fileSlot = await acquireDownloadSlot({ bucket: 'douyin' })
    const server = createShardServer(total, {
      contentRange: failure === 'Range' ? () => `bytes 0-15/${total}` : undefined,
      headers: { etag: 'v2' }
    })
    const firstError = Object.assign(new Error('无法创建 writer'), { code: 'EACCES' })
    const request = server.request
    let gate: ReturnType<typeof holdClose> | undefined
    server.request = async config => {
      const response = await request({ ...config, signal: undefined })
      gate = holdClose(response.data)
      return response
    }
    const writeStream = vi.spyOn(fs, 'createWriteStream')
    if (failure === 'writer') writeStream.mockImplementation(() => { throw firstError })
    const remove = vi.spyOn(fs.promises, 'rm')
    const publish = vi.spyOn(fs.promises, 'rename')
    let settled = false
    const run = startMultipart(server, {
      total,
      validator: failure === 'validator' ? { name: 'etag', value: 'v1' } : null
    })
    const observed = run.outcome.then(outcome => { settled = true; return outcome })
    try {
      await waitUntil(() => gate?.entered() === true || settled, () => '前置失败尚未被处理')
      expect(server.shards[0]?.stream.destroyed).toBe(true)
      expect(remove).not.toHaveBeenCalled()
      expect(settled).toBe(false)
      expect(partFiles()).toHaveLength(1)
      expect(publish).not.toHaveBeenCalled()
      expect(writeStream).toHaveBeenCalledTimes(failure === 'writer' ? 1 : 0)
      gate?.release()
      const outcome = await observed
      expect(outcome.status).toBe('rejected')
      if (outcome.status === 'rejected') {
        if (failure === 'writer') expect(outcome.error).toBe(firstError)
        else {
          expect(outcome.error).toMatchObject({
            code: failure === 'Range' ? 'MULTIPART_INVALID_RANGE' : 'MULTIPART_RESOURCE_CHANGED'
          })
        }
      }
      expect(server.shards[0]?.stream.closed).toBe(true)
      expect(server.shards[0]?.stream.listenerCount('error')).toBe(0)
      expect(partFiles()).toEqual([])
    } finally {
      for (const shard of server.shards) shard.stream.destroy()
      gate?.release()
      await gate?.closed
      await observed
      fileSlot.release()
      writeStream.mockRestore()
      remove.mockRestore()
      publish.mockRestore()
    }
  })
})
