import { describe, expect, it, vi } from 'vitest'
import { Networks, normalizeDownloadOptions, toAxiosError } from '../../src/module/utils/Network/index'
import { clampConcurrency } from '../../src/module/utils/Network/DownloadBudget'
// 默认值从运行时入口取，用独立期望钉住低速阈值，避免常量与测试一起漂移
import {
  DEFAULT_BACKPRESSURE_SKIP_RATIO,
  DEFAULT_SLOW_FLOOR_BYTES,
  DEFAULT_SUSTAIN_MS,
  SAMPLE_INTERVAL_MS
} from '../../src/module/utils/Network/DownloadWatchdog'
import { DEFAULT_LIVE_STREAM_MAX_DURATION_MS } from '../../src/module/utils/Network/download-options'

// `new Networks()` 会读 Config.request，第一次读就触发 Config 单例初始化 ——
// 而 initCfg 里的 YamlReader 在解析失败时走 logger.error。vitest 并行跑多个文件时
// 另一个 worker 可能正在写同一个 yaml，于是这里踩到半截文件、
// 然后因为没有 logger 全局而炸成 `ReferenceError: logger is not defined`，
// 把一个「配置读写竞争」伪装成本文件的断言失败。凡是会碰 Config 的测试都要备一个 logger。
globalThis.logger = {
  warn: vi.fn(),
  error: vi.fn(),
  mark: vi.fn(),
  info: vi.fn(),
  debug: vi.fn()
} as never

// 区间和默认值必须和三处逐字一致：DownloadBudget 的 MIN/MAX/DEFAULT 常量、
// guoba schema 里 upload.downloadConcurrency 的 min/max、default_config/upload.yaml。
describe('clampConcurrency', () => {
  it.each([
    [1, 2],
    [2, 2],
    [4.9, 4],
    [8, 8],
    [16, 16],
    [17, 16],
    ['6', 6],
    [Number.NaN, 8],
    [Number.POSITIVE_INFINITY, 8]
  ])('normalizes %j to %d', (value, expected) => {
    expect(clampConcurrency(value)).toBe(expected)
  })
})

describe('Networks request compatibility', () => {
  it('preserves Axios-compatible array-valued headers', () => {
    const network = new Networks({
      url: 'https://example.com',
      headers: { Foo: ['a', 'b'], 'X-Test': 'ok' }
    })

    expect(network.getConfig().headers).toMatchObject({
      Foo: ['a', 'b'],
      'X-Test': 'ok'
    })
  })

  it('preserves Node stream error codes during conversion', () => {
    const error = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })

    expect(toAxiosError(error)).toMatchObject({
      message: 'connection reset',
      code: 'ECONNRESET'
    })
  })
})

describe('normalizeDownloadOptions', () => {
  it('normalizes single-thread defaults', () => {
    expect(normalizeDownloadOptions({}, {})).toEqual({
      isLiveStream: false,
      liveStreamMaxSize: 10 * 1024 * 1024,
      liveStreamMaxDurationMs: DEFAULT_LIVE_STREAM_MAX_DURATION_MS,
      multiThread: false,
      concurrency: 8,
      throttle: {
        enabled: false,
        currentSpeed: 10 * 1024 * 1024,
        minSpeed: 1024 * 1024,
        autoReduce: true
      },
      slowGuard: {
        enabled: true,
        floorBytesPerSecond: DEFAULT_SLOW_FLOOR_BYTES,
        sustainMs: 20000,
        backpressureSkipRatio: 0.6
      }
    })
  })

  it('normalizes multipart and throttle settings within boundaries', () => {
    expect(normalizeDownloadOptions({ currentSpeed: 20 * 1024 * 1024 }, {
      downloadMultiThread: true,
      downloadConcurrency: 99,
      downloadThrottle: true,
      downloadMaxSpeed: 8,
      downloadMinSpeed: 2,
      downloadAutoReduce: false
    })).toEqual({
      isLiveStream: false,
      liveStreamMaxSize: 10 * 1024 * 1024,
      liveStreamMaxDurationMs: DEFAULT_LIVE_STREAM_MAX_DURATION_MS,
      multiThread: true,
      concurrency: 16,
      throttle: {
        enabled: true,
        currentSpeed: 20 * 1024 * 1024,
        minSpeed: 2 * 1024 * 1024,
        autoReduce: false
      },
      // 主动限速开着、限速值 8MB/s，地板速取 min(默认 0.9MB/s, 8MB/s ÷ 2) = 0.9MB/s。
      // 这里没被压到是因为默认地板速本来就低于一半限速值；把限速调到 1.8MB/s 以下
      // 才会看到压制生效，那条在下面「低速看守的参数归一化」里单独钉。
      slowGuard: {
        enabled: true,
        floorBytesPerSecond: DEFAULT_SLOW_FLOOR_BYTES,
        sustainMs: 20000,
        backpressureSkipRatio: 0.6
      }
    })
  })

  it('disables multipart mode for live streams', () => {
    expect(normalizeDownloadOptions({ isLiveStream: true }, {
      downloadMultiThread: true,
      downloadConcurrency: 6
    }).multiThread).toBe(false)
  })
})

// 这一组钉的是 liveStreamMaxDurationMs 的归一化。它是直播支路 abort 时限的唯一来源
// （`download-pipeline.ts` 里那个 `setTimeout(..., isLiveStream ? 这个值 : 90000)`），
// 所以每一条「填了个不能用的数」都必须回落到默认值而不是把时限归零 ——
// 归零的表现是「直播流一抓就断」，而调用方看到的是自己明明传了个数字。
describe('直播时长上限的归一化', () => {
  it('没传时用默认值，而不是 undefined', () => {
    // 归一化后的形状里这个字段是必填的，正是为了让下游不用再写一遍 `?? 默认值`
    expect(normalizeDownloadOptions({}, {}).liveStreamMaxDurationMs)
      .toBe(DEFAULT_LIVE_STREAM_MAX_DURATION_MS)
  })

  it('传了有限正数就用它，不受直播开关影响', () => {
    // 不看 isLiveStream：这个值只有直播支路会用到，但归一化本身不做这个判断，
    // 否则「先归一化、后决定走哪条路」的调用顺序会拿到一个静默变了的值
    expect(normalizeDownloadOptions({ liveStreamMaxDurationMs: 300_000 }, {}).liveStreamMaxDurationMs)
      .toBe(300_000)
    expect(normalizeDownloadOptions({ liveStreamMaxDurationMs: 300_000, isLiveStream: true }, {}).liveStreamMaxDurationMs)
      .toBe(300_000)
  })

  it('小数原样保留，不取整', () => {
    // ffmpeg 的 `-t` 收小数，setTimeout 也收，没有取整的理由
    expect(normalizeDownloadOptions({ liveStreamMaxDurationMs: 1500.5 }, {}).liveStreamMaxDurationMs)
      .toBe(1500.5)
  })

  it.each([
    ['0', 0],
    ['负数', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY]
  ])('%s 回落到默认值而不是让时限归零', (_label, value) => {
    expect(normalizeDownloadOptions({ liveStreamMaxDurationMs: value }, {}).liveStreamMaxDurationMs)
      .toBe(DEFAULT_LIVE_STREAM_MAX_DURATION_MS)
  })

  it('默认值和它替换掉的那个字面量一致', () => {
    // 这个常量是从 `download-pipeline.ts` 的 `isLiveStream ? 120000 : 90000` 搬过来的。
    // 钉住数字本身：搬家时手滑改了大小，直播支路的行为就在没人察觉的情况下变了
    expect(DEFAULT_LIVE_STREAM_MAX_DURATION_MS).toBe(120_000)
  })
})

// 这一组钉的是 normalizeSlowGuard。它不导出，只能从 normalizeDownloadOptions 走进去，
// 但它的每条分支都直接对应面板上一个能填错的格子，所以值得单独一组。
describe('低速看守的参数归一化', () => {
  it('两条关掉的路都认：开关置 false，或者地板速填 0', () => {
    // 关掉时 floorBytesPerSecond 必须一起归零，因为三条下载路都是拿
    // `slowGuard.enabled ? floorBytesPerSecond : 0` 往下传的，留个非零值在里面
    // 迟早会有人漏判 enabled 直接读它。
    expect(normalizeDownloadOptions({}, {
      downloadSlowRestart: false,
      downloadSlowFloor: '0.9m/s'
    }).slowGuard).toEqual({
      enabled: false,
      floorBytesPerSecond: 0,
      sustainMs: DEFAULT_SUSTAIN_MS,
      backpressureSkipRatio: DEFAULT_BACKPRESSURE_SKIP_RATIO
    })

    // 地板速填 0 是 YAML 注释写明的另一种关法：开关留着，只是暂时不判
    expect(normalizeDownloadOptions({}, { downloadSlowFloor: 0 }).slowGuard).toMatchObject({
      enabled: false,
      floorBytesPerSecond: 0
    })
  })

  it('缺省或无效下限回落到 0.9MiB/s，开关缺省仍开启', () => {
    expect(normalizeDownloadOptions({}, {}).slowGuard).toMatchObject({
      enabled: true,
      floorBytesPerSecond: 943718.4
    })
    expect(normalizeDownloadOptions({}, {
      downloadSlowFloor: 'bad'
    }).slowGuard.floorBytesPerSecond).toBe(943718.4)
  })

  it.each([
    [1, 524288],
    [2, 943718.4]
  ])('默认下限在主动限速 %sMiB/s 时取 %sB/s', (cap, expected) => {
    expect(normalizeDownloadOptions({}, {
      downloadThrottle: true,
      downloadMaxSpeed: cap
    }).slowGuard.floorBytesPerSecond).toBe(expected)
    expect(normalizeDownloadOptions({}, {
      downloadSlowFloor: '0.9m/s',
      downloadThrottle: true,
      downloadMaxSpeed: cap
    }).slowGuard.floorBytesPerSecond).toBe(expected)
  })

  it('主动限速开着时地板速被压到限速值的一半', () => {
    // 主动限速低于 1.8MB/s 时，默认地板速须降至限速值的一半，避免把自身限速误判成对端限速并耗尽重试。
    const { slowGuard } = normalizeDownloadOptions({}, {
      downloadThrottle: true,
      downloadMaxSpeed: 0.25
    })

    expect(slowGuard).toEqual({
      enabled: true,
      floorBytesPerSecond: 0.25 * 1024 * 1024 / 2,
      sustainMs: DEFAULT_SUSTAIN_MS,
      backpressureSkipRatio: DEFAULT_BACKPRESSURE_SKIP_RATIO
    })
    expect(slowGuard.floorBytesPerSecond).toBeLessThan(DEFAULT_SLOW_FLOOR_BYTES)
  })

  it('限速没开时不压地板速，用户填多少就是多少', () => {
    expect(normalizeDownloadOptions({}, {
      downloadMaxSpeed: 0.25,
      downloadSlowFloor: 512
    }).slowGuard.floorBytesPerSecond).toBe(512 * 1024)
  })

  it('持续窗口填不到一个采样间隔时抬回采样间隔', () => {
    // 比采样间隔还短的窗口判不出任何东西：看守要连续低速满 sustainMs 才动手，
    // 而它每 SAMPLE_INTERVAL_MS 才拿到一次读数。
    expect(normalizeDownloadOptions({}, { downloadSlowSustain: 1 }).slowGuard.sustainMs)
      .toBe(SAMPLE_INTERVAL_MS)
  })

  it('持续窗口填 0 是回落默认值，不是关掉判定', () => {
    // `Number(0) * 1000 || DEFAULT_SUSTAIN_MS` 走的是右边。要关请把地板速填 0 ——
    // guoba 的帮助文案也是这么写的，这条用例就是那句文案的凭据。
    expect(normalizeDownloadOptions({}, { downloadSlowSustain: 0 }).slowGuard).toMatchObject({
      enabled: true,
      sustainMs: DEFAULT_SUSTAIN_MS
    })
  })

  it('地板速填负数当 0 处理，等于关掉', () => {
    expect(normalizeDownloadOptions({}, { downloadSlowFloor: -100 }).slowGuard).toMatchObject({
      enabled: false,
      floorBytesPerSecond: 0
    })
  })

  it('慢盘占比阈值的合法值原样透传', () => {
    expect(normalizeDownloadOptions({}, { downloadSlowDiskRatio: 0.8 }).slowGuard.backpressureSkipRatio).toBe(0.8)
    // 手改 yaml 写成带引号的字符串也认
    expect(normalizeDownloadOptions({}, { downloadSlowDiskRatio: '0.8' }).slowGuard.backpressureSkipRatio).toBe(0.8)
  })

  it.each([
    ['缺省', undefined],
    ['null', null as never],
    ['空串', ''],
    ['非数字', 'abc'],
    ['0', 0],
    ['负数', -0.1],
    ['1', 1],
    ['大于 1', 1.5],
    ['Infinity', Infinity],
    ['布尔值', true as never]
  ])('慢盘占比阈值填%s时回落默认', (_label, downloadSlowDiskRatio) => {
    // 两端都不收：0 等于每格都跳，1 等于永不跳，都不是「按占比判盘慢」
    expect(normalizeDownloadOptions({}, { downloadSlowDiskRatio }).slowGuard.backpressureSkipRatio)
      .toBe(DEFAULT_BACKPRESSURE_SKIP_RATIO)
  })
})
