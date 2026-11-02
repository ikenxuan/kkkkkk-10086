import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { estimateBurnMs, runBudgetedBurn, shouldStartBurn, type BurnStopReason } from '@/module/utils/media/ffmpeg-budget'

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  availableParallelism: vi.fn(() => 8)
}))

vi.mock('@/module/utils/primitives/logger', () => ({
  kkkLogger: { warn: mocks.warn, error: mocks.error, debug: mocks.debug }
}))
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  availableParallelism: mocks.availableParallelism
}))

/**
 * 截止线：从调用这一刻起算 N 秒后。
 * @param seconds 秒数
 * @returns 毫秒时间戳
 */
const deadline = (seconds: number) => Date.now() + seconds * 1000

/**
 * 过 N 毫秒后回 value 的 run，耗时从 run 被调用时算起。
 * @param ms 耗时
 * @param value 返回值
 * @returns run 替身
 */
const finishAfter = (ms: number, value = true) =>
  vi.fn(async (_signal: AbortSignal | undefined) => {
    await new Promise(resolve => setTimeout(resolve, ms))
    return value
  })

/**
 * 挂到自己收到的 signal abort 才回 value 的 run。
 * @param value 返回值
 * @returns run 替身
 */
const hangUntilAbort = (value: boolean) =>
  vi.fn((signal: AbortSignal | undefined) => new Promise<boolean>(resolve => {
    signal?.addEventListener('abort', () => resolve(value), { once: true })
  }))

/**
 * 跑一次带截止线的烧录，推完 totalMs 再取结果。
 * @param key 速度表 key
 * @param pixelSeconds 工作量
 * @param budget 截止线、外部 signal 与回话
 * @param run run 替身
 * @param totalMs 推进的总毫秒数
 * @returns runBudgetedBurn 的结果
 */
const burn = async (
  key: string,
  pixelSeconds: number,
  budget: Parameters<typeof runBudgetedBurn>[2],
  run: (signal: AbortSignal | undefined) => Promise<boolean>,
  totalMs: number
) => {
  const pending = runBudgetedBurn('测试', { key, pixelSeconds }, budget, run)
  await vi.advanceTimersByTimeAsync(totalMs)
  return await pending
}

/**
 * 在截止线 60 秒后、成功 10 秒、1e8 的条件下造一个 1e7 的样本。
 * @param key 速度表 key
 */
const seedSample = async (key: string) => {
  expect(await burn(key, 1e8, { deadlineMs: deadline(60) }, finishAfter(10_000), 10_000)).toBe(true)
  expect(estimateBurnMs({ key, pixelSeconds: 1e8 })).toBe(10000)
}

/**
 * 在调用前登记「N 毫秒后 abort」的外部 controller。
 * @param ms 毫秒
 * @returns controller
 */
const abortAfter = (ms: number) => {
  const controller = new AbortController()
  setTimeout(() => controller.abort(), ms)
  return controller
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(1_700_000_000_000)
  mocks.warn.mockReset()
  mocks.error.mockReset()
  mocks.availableParallelism.mockReset()
  mocks.availableParallelism.mockReturnValue(8)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('runBudgetedBurn', () => {
  it('B1 不传截止线时把外部 signal 原样交给 run、透传返回值、不学样本', async () => {
    const controller = new AbortController()
    const run = vi.fn(async (_signal: AbortSignal | undefined) => true)
    expect(await runBudgetedBurn('测试', { key: 'b1:x', pixelSeconds: 1e8 }, { signal: controller.signal }, run)).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]?.[0]).toBe(controller.signal)
    expect(mocks.warn).not.toHaveBeenCalled()
    expect(estimateBurnMs({ key: 'b1:x', pixelSeconds: 1e8 })).toBeUndefined()
  })

  it('B2 成功时用实测速度覆盖样本，不取较小值', async () => {
    await seedSample('b2:x')
    expect(await burn('b2:x', 1e8, { deadlineMs: deadline(60) }, finishAfter(20_000), 20_000)).toBe(true)
    expect(estimateBurnMs({ key: 'b2:x', pixelSeconds: 1e8 })).toBe(20000)
  })

  // B2 的第二次更慢，「速度取较小」与覆盖同值；这条反过来让第二次更快
  it('B19 第二次更快时也用实测速度覆盖样本', async () => {
    await seedSample('b19:x')
    expect(await burn('b19:x', 1e8, { deadlineMs: deadline(60) }, finishAfter(5_000), 5_000)).toBe(true)
    expect(estimateBurnMs({ key: 'b19:x', pixelSeconds: 1e8 })).toBe(5000)
  })

  it('B3 预计超预算时不起 run，回话 over-budget 并打一条 warn', async () => {
    await seedSample('b3:x')
    const run = vi.fn(async () => true)
    const onBudgetStop = vi.fn<(reason: BurnStopReason) => void>()
    expect(await burn('b3:x', 1e8, { deadlineMs: deadline(8), onBudgetStop }, run, 0)).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(onBudgetStop).toHaveBeenCalledTimes(1)
    expect(onBudgetStop).toHaveBeenCalledWith('over-budget')
    expect(mocks.warn).toHaveBeenCalledTimes(1)
    expect(String(mocks.warn.mock.calls[0]?.[0])).toContain('预计烧录 10 秒')
  })

  it('B4 离截止不足 5 秒时不起 run', async () => {
    const run = vi.fn(async () => true)
    const onBudgetStop = vi.fn<(reason: BurnStopReason) => void>()
    expect(await burn('b4:x', 1e8, { deadlineMs: deadline(3), onBudgetStop }, run, 0)).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(String(mocks.warn.mock.calls[0]?.[0])).toContain('离截止只剩 3 秒')
    expect(onBudgetStop).toHaveBeenCalledWith('over-budget')
  })

  it('B5 到截止线时 abort run 的 signal，回话 killed 并返回 false', async () => {
    const run = hangUntilAbort(true)
    const onBudgetStop = vi.fn<(reason: BurnStopReason) => void>()
    expect(await burn('b5:x', 1e8, { deadlineMs: deadline(10), onBudgetStop }, run, 10_000)).toBe(false)
    expect(run.mock.calls[0]?.[0]?.aborted).toBe(true)
    expect(onBudgetStop).toHaveBeenCalledTimes(1)
    expect(onBudgetStop).toHaveBeenCalledWith('killed')
    expect(String(mocks.warn.mock.calls[0]?.[0])).toContain('已终止 ffmpeg')
  })

  it('B6 被 abort 时只在比基准慢时写入', async () => {
    await seedSample('b6:x')

    const faster = abortAfter(2000)
    expect(await burn('b6:x', 1e8, { deadlineMs: deadline(30), signal: faster.signal }, hangUntilAbort(false), 2000)).toBe(false)
    expect(estimateBurnMs({ key: 'b6:x', pixelSeconds: 1e8 })).toBe(10000)

    const slower = abortAfter(2000)
    expect(await burn('b6:x', 1e7, { deadlineMs: deadline(20), signal: slower.signal }, hangUntilAbort(false), 2000)).toBe(false)
    expect(estimateBurnMs({ key: 'b6:x', pixelSeconds: 1e8 })).toBe(20000)
  })

  it('B7 外部 abort 时返回 false，不 warn、不回话', async () => {
    const external = abortAfter(2000)
    const onBudgetStop = vi.fn<(reason: BurnStopReason) => void>()
    expect(await burn('b7:x', 1e8, { deadlineMs: deadline(60), signal: external.signal, onBudgetStop }, hangUntilAbort(true), 2000)).toBe(false)
    expect(mocks.warn).not.toHaveBeenCalled()
    expect(onBudgetStop).not.toHaveBeenCalled()
  })

  it('B20 截止线与外部取消都触发时按外部取消处理，不 warn、不回话', async () => {
    const external = abortAfter(11_000)
    const onBudgetStop = vi.fn<(reason: BurnStopReason) => void>()
    expect(await burn('b20:x', 1e8, { deadlineMs: deadline(10), signal: external.signal, onBudgetStop }, finishAfter(12_000), 12_000)).toBe(false)
    expect(mocks.warn).not.toHaveBeenCalled()
    expect(onBudgetStop).not.toHaveBeenCalled()
  })

  it('B8 外部 signal 进来时已 abort 就不起 run、不回话', async () => {
    const external = new AbortController()
    external.abort()
    const run = vi.fn(async () => true)
    const onBudgetStop = vi.fn<(reason: BurnStopReason) => void>()
    expect(await burn('b8:x', 1e8, { deadlineMs: deadline(60), signal: external.signal, onBudgetStop }, run, 0)).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(onBudgetStop).not.toHaveBeenCalled()
  })

  it('B9 冷 key 被 kill 后写入上界，下一次同样工作量判跳过', async () => {
    const run = hangUntilAbort(false)
    expect(await burn('b9:x', 1e8, { deadlineMs: deadline(10) }, run, 10_000)).toBe(false)
    expect(await burn('b9:x', 1e8, { deadlineMs: deadline(8) }, run, 8000)).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('B10 开跑不到 1 秒就被 abort 时不学样本', async () => {
    const external = abortAfter(500)
    expect(await burn('b10:x', 1e8, { deadlineMs: deadline(60), signal: external.signal }, hangUntilAbort(false), 500)).toBe(false)
    expect(estimateBurnMs({ key: 'b10:x', pixelSeconds: 1e8 })).toBeUndefined()
  })

  it('B11 样本超过 1 小时就失效', async () => {
    await seedSample('b11:x')
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 1)
    expect(estimateBurnMs({ key: 'b11:x', pixelSeconds: 1e8 })).toBeUndefined()
  })

  it('B12 满 32 条时只在加新 key 时淘汰最旧的，覆盖会把 key 挪到末尾', async () => {
    const succeed = (key: string) => burn(key, 1e8, { deadlineMs: deadline(60) }, finishAfter(1000), 1000)
    for (let i = 0; i < 32; i++) expect(await succeed(`b12:k${i}`)).toBe(true)
    expect(await succeed('b12:k0')).toBe(true)
    for (let i = 0; i < 32; i++) expect(estimateBurnMs({ key: `b12:k${i}`, pixelSeconds: 1e8 })).toBeDefined()
    expect(await succeed('b12:k32')).toBe(true)
    expect(estimateBurnMs({ key: 'b12:k1', pixelSeconds: 1e8 })).toBeUndefined()
    expect(estimateBurnMs({ key: 'b12:k0', pixelSeconds: 1e8 })).toBeDefined()
  })

  it('B14 run 抛错时原样上抛、不学样本', async () => {
    const failure = new Error('boom')
    const run = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 2000))
      throw failure
    })
    const pending = runBudgetedBurn('测试', { key: 'b14:x', pixelSeconds: 1e8 }, { deadlineMs: deadline(60) }, run)
    const assertion = expect(pending).rejects.toBe(failure)
    await vi.advanceTimersByTimeAsync(2000)
    await assertion
    expect(estimateBurnMs({ key: 'b14:x', pixelSeconds: 1e8 })).toBeUndefined()
  })

  it('B15 run 自己失败（没 abort）时不学样本', async () => {
    expect(await burn('b15:x', 1e8, { deadlineMs: deadline(60) }, finishAfter(2000, false), 2000)).toBe(false)
    expect(estimateBurnMs({ key: 'b15:x', pixelSeconds: 1e8 })).toBeUndefined()
  })

  it('B17 读不到时长（pixelSeconds 为 0）时不学样本', async () => {
    await seedSample('b17:x')
    const onBudgetStop = vi.fn<(reason: BurnStopReason) => void>()
    expect(await burn('b17:x', 0, { deadlineMs: deadline(15), onBudgetStop }, hangUntilAbort(true), 15_000)).toBe(false)
    expect(onBudgetStop).toHaveBeenCalledTimes(1)
    expect(onBudgetStop).toHaveBeenCalledWith('killed')
    expect(estimateBurnMs({ key: 'b17:x', pixelSeconds: 1e8 })).toBe(10000)

    expect(await burn('b17:x', 0, { deadlineMs: deadline(60) }, finishAfter(10_000), 10_000)).toBe(true)
    expect(estimateBurnMs({ key: 'b17:x', pixelSeconds: 1e8 })).toBe(10000)
  })
})

describe('estimateBurnMs / shouldStartBurn', () => {
  it('B13 先验乘核数系数：≤2 核 0.365，线性外推到 6 核封顶为 1', () => {
    const work = { key: 'bilibili:libx264', pixelSeconds: 16_000_000 }
    mocks.availableParallelism.mockReturnValue(8)
    expect(estimateBurnMs(work)).toBeCloseTo(10000, 1)
    mocks.availableParallelism.mockReturnValue(2)
    expect(estimateBurnMs(work)).toBeCloseTo(27397.26, 1)
    mocks.availableParallelism.mockReturnValue(1)
    expect(estimateBurnMs(work)).toBeCloseTo(27397.26, 1)
    mocks.availableParallelism.mockReturnValue(4)
    expect(estimateBurnMs(work)).toBeCloseTo(13698.63, 1)
    mocks.availableParallelism.mockReturnValue(16)
    expect(estimateBurnMs(work)).toBeCloseTo(10000, 1)
  })

  it('B16 不传截止线时恒为 true 且不打 warn', () => {
    expect(shouldStartBurn('测试', { key: 'b16:x', pixelSeconds: 1e12 }, undefined)).toBe(true)
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  it('B18 pixelSeconds 不是正数时不估', () => {
    expect(estimateBurnMs({ key: 'bilibili:libx264', pixelSeconds: -1 })).toBeUndefined()
    expect(estimateBurnMs({ key: 'bilibili:libx264', pixelSeconds: 0 })).toBeUndefined()
  })
})
