import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createSlowDownloadError,
  createSlowSpeedGuard,
  DEFAULT_GRACE_MS,
  DEFAULT_SLOW_FLOOR_BYTES,
  DEFAULT_SUSTAIN_MS,
  isSlowDownloadAbort,
  MIN_REMAINING_BYTES,
  SAMPLE_INTERVAL_MS,
  SLOW_DOWNLOAD_ABORT_CODE,
  watchBackpressure
} from '../../src/module/utils/Network/DownloadWatchdog'
import type { SlowSpeedGuard, SlowSpeedVerdict } from '../../src/module/utils/Network/DownloadWatchdog'
import { formatSpeed, MB, parseBytesPerSecond } from '../../src/module/utils/Network/units'

// 凡是会碰 Config / 宿主日志的模块都要先备一个 logger：vitest 并行跑多个 worker 时
// 少了它会炸成 `ReferenceError: logger is not defined`，把别的问题伪装成本文件的断言失败。
globalThis.logger = {
  warn: vi.fn(),
  error: vi.fn(),
  mark: vi.fn(),
  info: vi.fn(),
  debug: vi.fn()
} as never

const T0 = 1_700_000_000_000

const FLOOR = DEFAULT_SLOW_FLOOR_BYTES

/** 每拍 32KB / 2 秒 = 16KB/s，远在地板速之下 */
const SLOW_STEP = 32 * 1024

/** 每拍 1.8MiB / 2 秒 = 0.9MiB/s，正好压在地板速上 */
const FLOOR_STEP = FLOOR * (SAMPLE_INTERVAL_MS / 1000)

/** 仍然落在宽限期里的拍数：8 秒宽限期下是第 1~3 拍 */
const GRACE_STEPS = DEFAULT_GRACE_MS / SAMPLE_INTERVAL_MS - 1

/** 宽限期之后攒够 sustain 需要的拍数 */
const SUSTAIN_STEPS = DEFAULT_SUSTAIN_MS / SAMPLE_INTERVAL_MS

/** 判定成立时刻的累计下载量，收尾豁免的两条边界用它算 totalBytes */
const BYTES_AT_VERDICT = (GRACE_STEPS + SUSTAIN_STEPS) * SLOW_STEP

interface Driver {
  /** 推一拍：前进 stepMs 毫秒、累计 bytes 字节 */
  step: (bytes: number, stepMs?: number) => SlowSpeedVerdict
  /** 连推 count 拍，拿回每一拍的判定 */
  steps: (count: number, bytes: number, stepMs?: number) => SlowSpeedVerdict[]
  /** 在当前时刻重新计时 */
  reset: () => void
}

/**
 * 按固定节拍喂采样。看守只吃「累计字节数 + 时刻」，所以整套判定都能这样逐拍驱动，
 * 不需要真开一条 HTTP 连接、也不需要假定时器。
 */
const drive = (guard: SlowSpeedGuard, totalBytes = -1): Driver => {
  let now = T0
  let downloadedBytes = 0
  guard.reset(now)
  const step = (bytes: number, stepMs = SAMPLE_INTERVAL_MS): SlowSpeedVerdict => {
    now += stepMs
    downloadedBytes += bytes
    return guard.sample({ downloadedBytes, totalBytes, now })
  }
  return {
    step,
    steps: (count, bytes, stepMs) => Array.from({ length: count }, () => step(bytes, stepMs)),
    reset: () => { guard.reset(now) }
  }
}

describe('看守的各个窗口', () => {
  it('宽限期内只更新基线，不累计', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    const driver = drive(guard)

    // 一个字节都不来也不该累计：TLS 握手 + TTFB + 慢启动本来就没有速率可言
    for (const verdict of driver.steps(GRACE_STEPS, 0)) {
      expect(verdict.triggered).toBe(false)
      expect(verdict.slowForMs).toBe(0)
    }

    // 宽限期到点的那一拍开始记账，记的是整个采样间隔
    expect(driver.step(0).slowForMs).toBe(SAMPLE_INTERVAL_MS)
  })

  it('宽限期内照样报当拍速率，只是不拿它判定', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    const driver = drive(guard)

    expect(driver.step(SLOW_STEP)).toEqual({
      triggered: false,
      bytesPerSecond: SLOW_STEP / (SAMPLE_INTERVAL_MS / 1000),
      slowForMs: 0
    })
  })

  it('速率压在地板速上就算达标，累计清零', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    const driver = drive(guard)
    driver.steps(GRACE_STEPS, SLOW_STEP)

    expect(driver.step(SLOW_STEP).slowForMs).toBe(SAMPLE_INTERVAL_MS)
    // 恰好等于地板速走的是 `>=` 那一支
    const recovered = driver.step(FLOOR_STEP)
    expect(recovered.bytesPerSecond).toBe(FLOOR)
    expect(recovered.slowForMs).toBe(0)
    // 清零是真清零，不是只把返回值改成 0
    expect(driver.step(SLOW_STEP).slowForMs).toBe(SAMPLE_INTERVAL_MS)
  })

  it('一次抖动不算故障：累计被打断后要从头攒', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    const driver = drive(guard)
    driver.steps(GRACE_STEPS, SLOW_STEP)
    driver.steps(SUSTAIN_STEPS - 1, SLOW_STEP)
    // 下载字节数为整数，向上取整保证恢复样本达标，避免累计浮点尾差落到阈值下方
    driver.step(Math.ceil(FLOOR_STEP))

    expect(driver.steps(SUSTAIN_STEPS - 1, SLOW_STEP).some(verdict => verdict.triggered)).toBe(false)
    expect(driver.step(SLOW_STEP).triggered).toBe(true)
  })

  it('持续低速攒够 sustain 才判定', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    const driver = drive(guard)
    const verdicts = driver.steps(GRACE_STEPS + SUSTAIN_STEPS, SLOW_STEP)
    const last = verdicts[verdicts.length - 1]

    expect(verdicts.filter(verdict => verdict.triggered)).toHaveLength(1)
    expect(last?.triggered).toBe(true)
    expect(last?.slowForMs).toBe(DEFAULT_SUSTAIN_MS)
    expect(last?.bytesPerSecond).toBe(SLOW_STEP / (SAMPLE_INTERVAL_MS / 1000))
  })

  it('自定义窗口生效', () => {
    const guard = createSlowSpeedGuard({
      floorBytesPerSecond: FLOOR,
      graceMs: 0,
      sustainMs: SAMPLE_INTERVAL_MS * 2
    })

    expect(drive(guard).steps(2, SLOW_STEP).map(verdict => verdict.triggered)).toEqual([false, true])
  })
})

describe('判定自锁', () => {
  it('一次低速只触发一次', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    const driver = drive(guard)
    driver.steps(GRACE_STEPS + SUSTAIN_STEPS, SLOW_STEP)

    // 调用方拿到判定后要去中断连接，这期间还会有采样进来；不自锁就会重复掐
    expect(driver.steps(5, SLOW_STEP).some(verdict => verdict.triggered)).toBe(false)
  })

  it('自锁期间报 0 速率，但保留已累计的时长', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    const driver = drive(guard)
    driver.steps(GRACE_STEPS + SUSTAIN_STEPS, SLOW_STEP)

    expect(driver.step(SLOW_STEP)).toEqual({
      triggered: false,
      bytesPerSecond: 0,
      slowForMs: DEFAULT_SUSTAIN_MS
    })
  })

  it('reset() 之后重新计时，能再判一次', () => {
    const guard = createSlowSpeedGuard({
      floorBytesPerSecond: FLOOR,
      graceMs: 0,
      sustainMs: SAMPLE_INTERVAL_MS * 2
    })
    const driver = drive(guard)
    expect(driver.steps(2, SLOW_STEP).map(verdict => verdict.triggered)).toEqual([false, true])

    driver.reset()

    expect(driver.steps(2, SLOW_STEP).map(verdict => verdict.triggered)).toEqual([false, true])
  })
})

describe('时间没走的采样', () => {
  it('同一毫秒内的两次采样不产出速率', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    guard.reset(T0)
    guard.sample({ downloadedBytes: 0, totalBytes: -1, now: T0 + SAMPLE_INTERVAL_MS })

    const same = guard.sample({ downloadedBytes: 5000, totalBytes: -1, now: T0 + SAMPLE_INTERVAL_MS })

    // 拿 0 当间隔算速率会得到 Infinity 或 NaN，两者都会让后面的比较失去意义
    expect(same.bytesPerSecond).toBe(0)
    expect(Number.isFinite(same.bytesPerSecond)).toBe(true)
    expect(same.triggered).toBe(false)
  })

  it('被忽略的采样不挪基线', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    guard.reset(T0)
    guard.sample({ downloadedBytes: 0, totalBytes: -1, now: T0 + SAMPLE_INTERVAL_MS })
    guard.sample({ downloadedBytes: 5000, totalBytes: -1, now: T0 + SAMPLE_INTERVAL_MS })

    // 下一拍的速率仍按上一个有效采样起算：5000 字节 / 2 秒。
    // 要是那次同毫秒采样吃掉了基线，这里会算出 0。
    const next = guard.sample({ downloadedBytes: 5000, totalBytes: -1, now: T0 + SAMPLE_INTERVAL_MS * 2 })
    expect(next.bytesPerSecond).toBe(5000 / (SAMPLE_INTERVAL_MS / 1000))
  })

  it('时钟被回拨时不产出速率', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    guard.reset(T0)
    guard.sample({ downloadedBytes: 0, totalBytes: -1, now: T0 + SAMPLE_INTERVAL_MS })

    const rolledBack = guard.sample({ downloadedBytes: 9000, totalBytes: -1, now: T0 - 60_000 })

    expect(rolledBack.bytesPerSecond).toBe(0)
    expect(Number.isNaN(rolledBack.bytesPerSecond)).toBe(false)
    expect(rolledBack.triggered).toBe(false)
  })

  it('没调 reset() 时第一次采样只立基线', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })

    expect(guard.sample({ downloadedBytes: 12345, totalBytes: -1, now: T0 })).toEqual({
      triggered: false,
      bytesPerSecond: 0,
      slowForMs: 0
    })
  })

  it('回退的累计字节数当成 0 增量，不产出负速率', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    guard.reset(T0)
    guard.sample({ downloadedBytes: 10_000, totalBytes: -1, now: T0 + SAMPLE_INTERVAL_MS })

    expect(guard.sample({ downloadedBytes: 4000, totalBytes: -1, now: T0 + SAMPLE_INTERVAL_MS * 2 }).bytesPerSecond).toBe(0)
  })
})

describe('背压期间跳过采样', () => {
  /**
   * 把时间轴显式摆出来：每一格自己给时刻与累计字节，好把背压那一段单独切出去。
   * 窗口按小尺寸建（零点宽限、不豁免收尾），这样几格就能走到判定。
   */
  const timeline = (sustainMs = DEFAULT_SUSTAIN_MS, backpressureSkipRatio?: number) => {
    const guard = createSlowSpeedGuard({
      floorBytesPerSecond: FLOOR,
      graceMs: 0,
      sustainMs,
      minRemainingBytes: 0,
      backpressureSkipRatio
    })
    let now = T0
    let downloadedBytes = 0
    guard.reset(now)
    return {
      /** 推一格采样 */
      sample: (stepMs: number, bytes: number, backpressureMs = 0): SlowSpeedVerdict => {
        now += stepMs
        downloadedBytes += bytes
        return guard.sample({ downloadedBytes, totalBytes: -1, now, backpressureMs })
      },
      /** 推一格满背压：时钟照走，窗口占比够时速率与时长都不进判定 */
      hold: (stepMs: number, bytes = 0): SlowSpeedVerdict => {
        now += stepMs
        downloadedBytes += bytes
        return guard.sample({ downloadedBytes, totalBytes: -1, now, backpressureMs: stepMs })
      }
    }
  }

  it('背压区间不计入累计时长', () => {
    const line = timeline()
    expect(line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP).slowForMs).toBe(SAMPLE_INTERVAL_MS)
    expect(line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP).slowForMs).toBe(SAMPLE_INTERVAL_MS * 2)

    // 盘排不空写缓冲的 56 秒：字节一个没动，网络那头可能一直在等我们
    line.hold(56_000)

    // 冻结的一毫秒都不进账，只多出紧接这一格自己的 2 秒
    expect(line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP).slowForMs).toBe(SAMPLE_INTERVAL_MS * 3)

    // 反例：同一条时间轴不报背压，那 56 秒照旧算进累计，直接越过 sustain 判定
    const control = timeline()
    control.sample(SAMPLE_INTERVAL_MS, SLOW_STEP)
    control.sample(SAMPLE_INTERVAL_MS, SLOW_STEP)
    expect(control.sample(56_000, 0).triggered).toBe(true)
  })

  it('跳格推进基线，冻结期的字节不摊进后面的窗口', () => {
    const line = timeline()
    // 开局就跳：前面垫一格不背压的采样，窗口占比只剩 0.5，这一格就不跳了
    // 跳格时报的累计字节比上一格大得多：基线真被推进的话，这段增量不该再出现在后面的窗口里
    line.hold(SAMPLE_INTERVAL_MS, SLOW_STEP * 100)

    const next = line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP)

    // 基线没推进时这里会按 100 格 ÷ 4 秒算出远在地板速之上的速率，累计跟着被清零
    expect(next.bytesPerSecond).toBe(SLOW_STEP / (SAMPLE_INTERVAL_MS / 1000))
    expect(next.slowForMs).toBe(SAMPLE_INTERVAL_MS)
  })

  it('跳格不动 latched，判过的守卫不再开口', () => {
    const line = timeline(SAMPLE_INTERVAL_MS * 2)
    expect(line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP).triggered).toBe(false)
    expect(line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP).triggered).toBe(true)

    line.hold(30_000)

    // 调用方拿到判定就去掐连接了，这期间进来的采样一律闭嘴，否则同一次低速会被反复掐
    expect(line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP)).toEqual({
      triggered: false,
      bytesPerSecond: 0,
      slowForMs: SAMPLE_INTERVAL_MS * 2
    })
  })

  it('首采样带背压也只立基线', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR, graceMs: 0, minRemainingBytes: 0 })

    // 没 reset()、也没有过任何采样时没有上一格，报多少背压都只能拿来建基线：这 60 秒既不产出速率也不累计时长
    expect(guard.sample({ downloadedBytes: SLOW_STEP * 5, totalBytes: -1, now: T0 + 60_000, backpressureMs: 60_000 })).toEqual({
      triggered: false,
      bytesPerSecond: 0,
      slowForMs: 0
    })

    // 基线真立在这一格上：下一格只按它之后的一格字节算速率
    const next = guard.sample({ downloadedBytes: SLOW_STEP * 6, totalBytes: -1, now: T0 + 60_000 + SAMPLE_INTERVAL_MS })
    expect(next.bytesPerSecond).toBe(SLOW_STEP / (SAMPLE_INTERVAL_MS / 1000))
  })

  it('稀疏背压攒不够占比，慢的照样按时判', () => {
    const line = timeline()
    // 一格背压一格不背压：本格占比够的那些格，窗口占比只有一半上下，一格都跳不掉
    const verdicts = Array.from({ length: 10 }, (_, index) => line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP, index % 2 === 0 ? 0 : SAMPLE_INTERVAL_MS))
    expect(verdicts[8]?.triggered).toBe(false)
    expect(verdicts[9]?.triggered).toBe(true)
  })

  it('窗口高、本格为 0 的格子照常计', () => {
    const line = timeline()
    for (let index = 0; index < 10; index++) line.hold(SAMPLE_INTERVAL_MS, SLOW_STEP)
    // 窗口里几乎全是背压，但这一格自己一毫秒都没堵：慢就是网慢
    expect(line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP).slowForMs).toBe(SAMPLE_INTERVAL_MS)
  })

  it('阈值边界取等号', () => {
    // 1200 / 2000 正好是 0.6：本格与窗口都落在阈值上，算跳
    const onEdge = timeline()
    const edgeVerdicts = Array.from({ length: 12 }, () => onEdge.sample(SAMPLE_INTERVAL_MS, SLOW_STEP, 1200))
    expect(edgeVerdicts[11]?.slowForMs).toBe(0)

    // 差 20 毫秒就不跳，照常第 10 格判
    const below = timeline()
    const belowVerdicts = Array.from({ length: 12 }, () => below.sample(SAMPLE_INTERVAL_MS, SLOW_STEP, 1180))
    expect(belowVerdicts[8]?.triggered).toBe(false)
    expect(belowVerdicts[9]?.triggered).toBe(true)
  })

  it('窗口按 sustainMs 裁', () => {
    const line = timeline()
    for (let index = 0; index < 30; index++) line.hold(SAMPLE_INTERVAL_MS, SLOW_STEP)
    // 一分钟满背压之后改成一格背压一格不背压：早先那段还留在窗口里的话，后段的背压格会一直被它托着跳掉
    const verdicts = Array.from({ length: 14 }, (_, index) => line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP, index % 2 === 0 ? 0 : SAMPLE_INTERVAL_MS))
    expect(verdicts[12]?.triggered).toBe(false)
    expect(verdicts[13]?.triggered).toBe(true)
  })

  it('窗口元素有硬上限', () => {
    const line = timeline()
    // 采样比 1 秒还密时 18 秒攒不满按时长裁的门槛，只有元素上限能把这段满背压挤出窗口
    for (let index = 0; index < 180; index++) line.hold(100)
    const verdicts = Array.from({ length: 30 }, (_, index) => line.sample(100, SLOW_STEP, index % 2 === 0 ? 0 : 100))
    expect(verdicts[29]?.slowForMs).toBe(2200)
  })

  it('守卫用的是传进来的阈值', () => {
    // 0.6 的占比在默认阈值下每格都跳，阈值调到 0.7 就一格都跳不掉
    const line = timeline(DEFAULT_SUSTAIN_MS, 0.7)
    const verdicts = Array.from({ length: 12 }, () => line.sample(SAMPLE_INTERVAL_MS, SLOW_STEP, 1200))
    expect(verdicts[8]?.triggered).toBe(false)
    expect(verdicts[9]?.triggered).toBe(true)
  })
})

describe('watchBackpressure', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('只记谓词为真的时长，取走后清零', () => {
    let pressured = true
    const meter = watchBackpressure(() => pressured)
    vi.advanceTimersByTime(1000)
    pressured = false
    vi.advanceTimersByTime(1000)
    expect(meter.take()).toBe(1000)

    pressured = true
    vi.advanceTimersByTime(1900)
    // 9 次轮询记下 1800，最后 100 靠 take() 先补读的那一下
    expect(meter.take()).toBe(1900)
    meter.stop()
  })

  it('stop() 之后不再读谓词', () => {
    const predicate = vi.fn(() => false)
    const meter = watchBackpressure(predicate)
    meter.stop()
    const callsAfterStop = predicate.mock.calls.length

    vi.advanceTimersByTime(2000)

    expect(predicate).toHaveBeenCalledTimes(callsAfterStop)
  })
})

describe('收尾豁免', () => {
  it('剩余量不足 MIN_REMAINING_BYTES 时不动手', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    const driver = drive(guard, BYTES_AT_VERDICT + MIN_REMAINING_BYTES - 1)
    const verdicts = driver.steps(GRACE_STEPS + SUSTAIN_STEPS, SLOW_STEP)

    expect(verdicts.some(verdict => verdict.triggered)).toBe(false)
    // 「慢」在算术上成立，只是收尾阶段重启一定是亏的，所以累计照记、判定不发
    expect(verdicts[verdicts.length - 1]?.slowForMs).toBe(DEFAULT_SUSTAIN_MS)
    expect(driver.steps(10, SLOW_STEP).some(verdict => verdict.triggered)).toBe(false)
  })

  it('剩余量正好等于 MIN_REMAINING_BYTES 时照判', () => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })
    const driver = drive(guard, BYTES_AT_VERDICT + MIN_REMAINING_BYTES)

    expect(driver.steps(GRACE_STEPS + SUSTAIN_STEPS, SLOW_STEP).some(verdict => verdict.triggered)).toBe(true)
  })

  it.each([
    ['未知总量', -1],
    ['总量为 0', 0]
  ])('%s 时不豁免 —— 算不出剩多少，但限速照样存在', (_label, totalBytes) => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond: FLOOR })

    expect(drive(guard, totalBytes).steps(GRACE_STEPS + SUSTAIN_STEPS, SLOW_STEP).some(verdict => verdict.triggered)).toBe(true)
  })

  it('minRemainingBytes 为 0 等于关掉豁免', () => {
    const guard = createSlowSpeedGuard({
      floorBytesPerSecond: FLOOR,
      graceMs: 0,
      sustainMs: SAMPLE_INTERVAL_MS,
      minRemainingBytes: 0
    })

    // 只剩 1 个字节也判
    expect(guard.sample({ downloadedBytes: 0, totalBytes: 1, now: T0 }).triggered).toBe(false)
    guard.reset(T0)
    expect(guard.sample({ downloadedBytes: 1, totalBytes: 2, now: T0 + SAMPLE_INTERVAL_MS }).triggered).toBe(true)
  })
})

describe('地板速为 0 时看守关闭', () => {
  it.each([
    ['0', 0],
    ['负数', -1024],
    ['NaN', Number.NaN],
    ['undefined', undefined as unknown as number]
  ])('%s 一律当关掉处理', (_label, floorBytesPerSecond) => {
    const guard = createSlowSpeedGuard({ floorBytesPerSecond })
    const driver = drive(guard)

    for (const verdict of driver.steps(GRACE_STEPS + SUSTAIN_STEPS + 5, 0)) {
      expect(verdict).toEqual({ triggered: false, bytesPerSecond: 0, slowForMs: 0 })
    }
  })
})

describe('isSlowDownloadAbort', () => {
  it('认 code', () => {
    expect(isSlowDownloadAbort(Object.assign(new Error('x'), { code: SLOW_DOWNLOAD_ABORT_CODE }))).toBe(true)
  })

  it('认 kkkSlowAbort —— axios 把 code 盖成 ERR_CANCELED 之后只剩这一份', () => {
    expect(isSlowDownloadAbort(Object.assign(new Error('x'), { code: 'ERR_CANCELED', kkkSlowAbort: true }))).toBe(true)
    expect(isSlowDownloadAbort({ kkkSlowAbort: true })).toBe(true)
  })

  it.each([
    ['普通取消', Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })],
    ['断流', Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
    ['裸 Error', new Error('boom')],
    ['字符串形状的标记', { kkkSlowAbort: 'true' }],
    ['null', null],
    ['undefined', undefined],
    ['字符串', SLOW_DOWNLOAD_ABORT_CODE],
    ['数字', 1]
  ])('%s 不算低速中断', (_label, error) => {
    expect(isSlowDownloadAbort(error)).toBe(false)
  })
})

describe('createSlowDownloadError', () => {
  it('两个标记都打上，且能被自己认出来', () => {
    const error = createSlowDownloadError(100 * 1024, FLOOR)

    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe(SLOW_DOWNLOAD_ABORT_CODE)
    expect(error.kkkSlowAbort).toBe(true)
    expect(isSlowDownloadAbort(error)).toBe(true)
  })

  it('文案里带上观测速率与地板速', () => {
    expect(createSlowDownloadError(100 * 1024, 256 * 1024).message).toBe('下载速度持续低于下限（100.0KB/s < 256.0KB/s）')
  })

  it('地板速够大时自动进到 MB 档，不打出「1024KB/s」这种要用户自己换算的文案', () => {
    expect(createSlowDownloadError(0.1 * 1024 * 1024, MB).message)
      .toBe('下载速度持续低于下限（102.4KB/s < 1.0MB/s）')
  })
})

// 地板速是这个仓库里唯一一个「用户能填单位」的配置键，解析口径错一位就是 1024 倍，
// 而症状（每次下载都判低速 / 判定永远不响）都不像是单位问题，所以每种写法都要钉住。
describe('parseBytesPerSecond', () => {
  it.each([
    ['0.9m/s', 943718.4],
    ['1mb/s', MB],
    ['1MB/s', MB],
    ['1mb', MB],
    ['1m', MB],
    [' 2 MB / s ', 2 * MB],
    ['512kb/s', 512 * 1024],
    ['512k', 512 * 1024],
    ['1.5mb/s', 1.5 * MB],
    ['2048b/s', 2048],
    ['1gb/s', 1024 * MB],
    ['1mbps', MB]
  ])('%s → %d 字节/秒', (input, expected) => {
    expect(parseBytesPerSecond(input)).toBe(expected)
  })

  it('裸数字按 KB/s 算，老配置里的 256 仍是 256KB/s', () => {
    // 改成按 MB/s 读会把它放大 1024 倍，于是每次下载都被判低速、一路重启到重试次数
    // 用完 —— 而用户那份 yaml 一个字都没改。这条是整个单位改造的兼容性底线。
    expect(parseBytesPerSecond(256)).toBe(256 * 1024)
    expect(parseBytesPerSecond('256')).toBe(256 * 1024)
    expect(parseBytesPerSecond(1024)).toBe(MB)
  })

  it.each([
    ['0', 0],
    ['字符串 0', '0'],
    ['负数', -1],
    ['带单位的负数', '-1mb/s']
  ])('%s → 0，也就是 yaml 写明的「关掉判定」', (_label, input) => {
    // 负数不能回落默认值：那等于把用户明确填的「别判」翻成「按默认判」，
    // 于是每次下载都在判低速，而他以为自己已经关掉了。
    expect(parseBytesPerSecond(input)).toBe(0)
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['空串', ''],
    ['只有单位', 'mb/s'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['认不出的单位', '1tb/s'],
    ['带别的字', '快一点'],
    ['对象', {}]
  ])('%s → undefined，由调用方决定回落', (_label, input) => {
    expect(parseBytesPerSecond(input)).toBeUndefined()
  })

  it('默认地板速为 943718.4B/s，格式化显示 921.6KB/s', () => {
    // 面板文案、yaml 注释、判定日志三处都引用这个数，口径必须同源
    expect(DEFAULT_SLOW_FLOOR_BYTES).toBe(943718.4)
    expect(formatSpeed(DEFAULT_SLOW_FLOOR_BYTES)).toBe('921.6KB/s')
    expect(parseBytesPerSecond('0.9m/s')).toBe(943718.4)
  })
})

describe('常量之间的约束', () => {
  it('宽限期盖得住 workType.ts 记过的 5.7 秒冷握手', () => {
    expect(DEFAULT_GRACE_MS).toBeGreaterThan(5700)
  })

  it('sustain 比宽限期长，且是采样间隔的整数倍', () => {
    expect(DEFAULT_SUSTAIN_MS).toBeGreaterThan(DEFAULT_GRACE_MS)
    expect(DEFAULT_SUSTAIN_MS % SAMPLE_INTERVAL_MS).toBe(0)
  })

  it('注释里那笔账：0.1MB/s 熬过 sustain 正好下了 2MB，即收尾豁免的那个量', () => {
    expect(0.1 * 1024 * 1024 * (DEFAULT_SUSTAIN_MS / 1000)).toBe(MIN_REMAINING_BYTES)
  })
})
