import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    mark: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: (): unknown => logger
  }
  return {
    logger,
    Render: vi.fn(),
    createQrImage: vi.fn(async () => 'qr-fallback'),
    resolveFirstMaster: vi.fn(),
    sendPrivate: vi.fn()
  }
})

vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: mocks.logger }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.Render }))
vi.mock('../../src/module/utils/render/qr-image', () => ({ createQrImage: mocks.createQrImage }))
vi.mock('../../src/module/utils/ErrorHandler/sender', () => ({
  resolveFirstMaster: mocks.resolveFirstMaster,
  sendPrivate: mocks.sendPrivate
}))

const { AmagiError } = await import('../../src/module/utils/amagi/soft-error')
const { runDisposers } = await import('../../src/module/hot-reload/index')

type RiskVerifyModule = typeof import('../../src/module/utils/ErrorHandler/risk-verify')
let handleRiskChallenge: RiskVerifyModule['handleRiskChallenge']

const VERIFY_URL = 'https://verify.example.invalid/douyin'
const EVENT = { self_id: 'bot-1', user_id: 'user-1' } as never
const POSTER = { type: 'image', file: 'base64://poster' }

/** 带 challenge 的风控失败；缺字段用 `omit` 点名，默认参数会把显式传的 undefined 换回默认值 */
const riskFailure = (platform: 'douyin' | 'kuaishou' = 'douyin', omit: { url?: true, platform?: true } = {}) =>
  new AmagiError({
    success: false,
    error: {
      kind: 'risk',
      code: 'RISK_CONTROL',
      message: '触发风控',
      retryable: false,
      ...(omit.url ? {} : { challenge: { url: VERIFY_URL } })
    },
    message: '触发风控',
    meta: omit.platform ? {} : { platform }
  })

/**
 * 发起一次验证，并等到私聊发出去（之后才开始计 110 秒）。
 * @param probe 重放探针
 * @param failure 风控失败
 * @returns 包一层对象：直接返回 promise 会被 await 连带展开，等成整个验证跑完
 */
const startDelivered = async (probe: () => Promise<boolean>, failure = riskFailure()) => {
  const calls = mocks.sendPrivate.mock.calls.length
  const pending = handleRiskChallenge(EVENT, failure, probe)
  await vi.waitFor(() => expect(mocks.sendPrivate).toHaveBeenCalledTimes(calls + 1))
  return { pending }
}

beforeEach(async () => {
  vi.resetModules()
  mocks.Render.mockReset().mockResolvedValue([POSTER])
  mocks.createQrImage.mockClear()
  mocks.resolveFirstMaster.mockReset().mockResolvedValue({ botId: 'bot-1', master: 'master-1' })
  mocks.sendPrivate.mockReset().mockResolvedValue(true)
  for (const fn of Object.values(mocks.logger)) if (vi.isMockFunction(fn)) fn.mockClear()
  ;({ handleRiskChallenge } = await import('../../src/module/utils/ErrorHandler/risk-verify'))
  vi.useFakeTimers()
})

afterEach(async () => {
  await runDisposers()
  vi.useRealTimers()
})

describe('前置条件不满足时直接 false', () => {
  it('url 缺失：false，Render 零调用', async () => {
    await expect(handleRiskChallenge(EVENT, riskFailure('douyin', { url: true }), vi.fn())).resolves.toBe(false)
    expect(mocks.Render).not.toHaveBeenCalled()
  })

  it('平台缺失：false，Render 零调用', async () => {
    await expect(handleRiskChallenge(EVENT, riskFailure('douyin', { platform: true }), vi.fn())).resolves.toBe(false)
    expect(mocks.Render).not.toHaveBeenCalled()
  })

  it('找不到主人：false，不渲图、不轮询', async () => {
    mocks.resolveFirstMaster.mockResolvedValue(undefined)
    const probe = vi.fn(async () => true)

    await expect(handleRiskChallenge(EVENT, riskFailure(), probe)).resolves.toBe(false)

    expect(mocks.resolveFirstMaster).toHaveBeenCalledWith(EVENT)
    expect(mocks.Render).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    expect(mocks.logger.warn).toHaveBeenCalledWith('[风控验证] 抖音 需要人机验证，但没有可用的主人私聊目标')
  })

  it('sendPrivate 返回 false（宿主吞成 { error }）：false，零 probe', async () => {
    mocks.sendPrivate.mockResolvedValue(false)
    const probe = vi.fn(async () => true)

    await expect(handleRiskChallenge(EVENT, riskFailure(), probe)).resolves.toBe(false)
    await vi.advanceTimersByTimeAsync(30_000)

    expect(probe).not.toHaveBeenCalled()
  })

  it('sendPrivate 抛错：false，零 probe', async () => {
    mocks.sendPrivate.mockRejectedValue(new Error('retcode 1200'))
    const probe = vi.fn(async () => true)

    await expect(handleRiskChallenge(EVENT, riskFailure(), probe)).resolves.toBe(false)
    await vi.advanceTimersByTimeAsync(30_000)

    expect(probe).not.toHaveBeenCalled()
    expect(String(mocks.logger.warn.mock.calls[0]?.[0])).toContain('retcode 1200')
  })
})

describe('送达后轮询', () => {
  it('第一次 probe false、第二次 true：返回 true，probe 恰好 2 次', async () => {
    const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    const { pending } = await startDelivered(probe)
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1))
    await vi.advanceTimersByTimeAsync(10_000)

    await expect(pending).resolves.toBe(true)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(mocks.logger.mark).toHaveBeenCalledWith('[风控验证] 抖音 已放行（douyin）')
  })

  it('probe 抛错：以同一个错误对象 reject，不吞成 false', async () => {
    const boom = new AmagiError({
      success: false,
      error: { kind: 'not_found', code: 'DELETED', message: '作品已删除', retryable: false },
      message: '作品已删除'
    })
    const probe = vi.fn(async () => { throw boom })

    const { pending } = await startDelivered(probe)
    const settled = pending.then(value => ({ value }), (error: unknown) => ({ error }))
    // 推满整个窗口：吞成 false 的实现会一路轮询到超时，这里才拿得到断言失败而不是用例超时
    await vi.advanceTimersByTimeAsync(110_000)

    expect(await settled).toEqual({ error: boom })
    expect((await settled as { error?: unknown }).error).toBe(boom)
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('超时：false 并 warn；同平台 60 秒内立刻 false 且不再出图，快手不受影响，60 秒后同平台恢复', async () => {
    const probe = vi.fn(async () => false)

    const { pending } = await startDelivered(probe)
    await vi.advanceTimersByTimeAsync(110_000)
    await expect(pending).resolves.toBe(false)
    expect(probe).toHaveBeenCalledTimes(11)
    expect(mocks.logger.warn).toHaveBeenCalledWith('[风控验证] 抖音 在 110s 内未完成（已通知主人）')
    expect(mocks.Render).toHaveBeenCalledTimes(1)

    // 后面几次只看「过没过闸」，私聊直接失败让流程立刻收口
    mocks.sendPrivate.mockResolvedValue(false)

    await expect(handleRiskChallenge(EVENT, riskFailure('douyin'), probe)).resolves.toBe(false)
    expect(mocks.Render).toHaveBeenCalledTimes(1)
    expect(mocks.logger.debug).toHaveBeenCalledWith('[风控验证] 抖音 处于冷却窗内，跳过')

    await expect(handleRiskChallenge(EVENT, riskFailure('kuaishou'), probe)).resolves.toBe(false)
    expect(mocks.Render).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(60_000)
    await expect(handleRiskChallenge(EVENT, riskFailure('douyin'), probe)).resolves.toBe(false)
    expect(mocks.Render).toHaveBeenCalledTimes(3)
  })
})

describe('按平台单飞', () => {
  it('同平台第二个 challenge 在第一个收口前：立刻 false，第一个照常完成', async () => {
    const probe = vi.fn(async () => true)

    const { pending: first } = await startDelivered(probe)
    await expect(handleRiskChallenge(EVENT, riskFailure('douyin'), vi.fn())).resolves.toBe(false)
    expect(mocks.Render).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10_000)
    await expect(first).resolves.toBe(true)
  })

  it('B8C T7 同一 tick 两请求：目标查询一次，等待时零渲染，放行后一次', async () => {
    const entered = Promise.withResolvers<void>()
    const target = Promise.withResolvers<{ botId: string, master: string } | undefined>()
    mocks.resolveFirstMaster.mockImplementationOnce(() => {
      entered.resolve()
      return target.promise
    })
    mocks.sendPrivate.mockResolvedValue(false)
    const probe = vi.fn(async () => true)
    const first = handleRiskChallenge(EVENT, riskFailure('douyin'), probe).then(
      value => ({ value }), (error: unknown) => ({ error })
    )
    const second = handleRiskChallenge(EVENT, riskFailure('douyin'), probe).then(
      value => ({ value }), (error: unknown) => ({ error })
    )
    try {
      await entered.promise
      // 两个调用都已同步跑到第一个 await，此刻的计数就是「过了闸的有几个」
      expect(mocks.resolveFirstMaster).toHaveBeenCalledTimes(1)
      expect(mocks.Render).not.toHaveBeenCalled()
      expect(mocks.sendPrivate).not.toHaveBeenCalled()
      expect(probe).not.toHaveBeenCalled()
      expect(await second).toEqual({ value: false })

      target.resolve({ botId: 'bot-1', master: 'master-1' })
      expect(await first).toEqual({ value: false })
      expect(mocks.Render).toHaveBeenCalledTimes(1)
      expect(mocks.sendPrivate).toHaveBeenCalledExactlyOnceWith('bot-1', 'master-1', expect.any(Array))
      expect(probe).not.toHaveBeenCalled()
    } finally {
      target.resolve(undefined)
      await Promise.all([first, second])
    }
  })

  it('B8C T7 目标查询 reject 保留身份并释放占位，不进入冷却', async () => {
    const entered = Promise.withResolvers<void>()
    const target = Promise.withResolvers<undefined>()
    const failure = new Error('主人配置读取失败')
    const probe = vi.fn(async () => true)
    mocks.resolveFirstMaster.mockImplementationOnce(() => {
      entered.resolve()
      return target.promise
    }).mockResolvedValueOnce(undefined)
    mocks.sendPrivate.mockResolvedValue(false)
    const targetObserved = target.promise.catch(() => undefined)
    const first = handleRiskChallenge(EVENT, riskFailure(), probe).then(
      value => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error })
    )
    let next: Promise<unknown> | undefined
    try {
      await entered.promise
      target.reject(failure)
      expect((await first).error).toBe(failure)
      expect(mocks.Render).not.toHaveBeenCalled()
      expect(mocks.sendPrivate).not.toHaveBeenCalled()
      expect(probe).not.toHaveBeenCalled()
      next = handleRiskChallenge(EVENT, riskFailure(), probe).then(
        value => ({ value }), (error: unknown) => ({ error })
      )
      expect(await next).toEqual({ value: false })
      expect(mocks.resolveFirstMaster).toHaveBeenCalledTimes(2)
      expect(mocks.Render).not.toHaveBeenCalled()
      expect(mocks.sendPrivate).not.toHaveBeenCalled()
      expect(probe).not.toHaveBeenCalled()
      expect(mocks.logger.debug).not.toHaveBeenCalled()
    } finally {
      target.resolve(undefined)
      await Promise.all([targetObserved, first, next])
    }
  })
})

describe('验证海报与私聊正文', () => {
  it('Render 收到中文平台名与按实际窗口算的时效；私聊正文的秒数一致，图片段摊平', async () => {
    mocks.sendPrivate.mockResolvedValue(false)

    await handleRiskChallenge(EVENT, riskFailure('douyin'), vi.fn())

    expect(mocks.Render).toHaveBeenCalledExactlyOnceWith('other/verifyQr', {
      share_url: VERIFY_URL,
      platform: '抖音',
      expiresHint: '请在 110 秒内完成'
    })
    const [botId, master, message] = mocks.sendPrivate.mock.calls[0] as [string, string, unknown[]]
    expect([botId, master]).toEqual(['bot-1', 'master-1'])
    expect(message[0]).toContain('【抖音】需要一次人机验证')
    expect(message[0]).toContain('超过 110 秒未完成会自动放弃')
    // 第二段是图片段本身而不是套了一层的数组，否则适配器认不出、主人只收到文字
    expect(message[1]).toBe(POSTER)
    expect(message[1]).toHaveProperty('type')
  })

  it('Render 返回 false：私聊里是 createQrImage 的结果', async () => {
    mocks.Render.mockResolvedValue(false)
    mocks.sendPrivate.mockResolvedValue(false)

    await handleRiskChallenge(EVENT, riskFailure(), vi.fn())

    expect(mocks.createQrImage).toHaveBeenCalledExactlyOnceWith(VERIFY_URL)
    expect((mocks.sendPrivate.mock.calls[0] as [string, string, unknown[]])[2][1]).toBe('qr-fallback')
  })

  it('Render 抛错：warn 后私聊里是 createQrImage 的结果', async () => {
    mocks.Render.mockRejectedValue(new Error('puppeteer 挂了'))
    mocks.sendPrivate.mockResolvedValue(false)

    await handleRiskChallenge(EVENT, riskFailure(), vi.fn())

    expect(mocks.logger.warn).toHaveBeenCalledWith('[风控验证] 模板渲染失败，退回纯二维码: puppeteer 挂了')
    expect((mocks.sendPrivate.mock.calls[0] as [string, string, unknown[]])[2][1]).toBe('qr-fallback')
  })
})

describe('热重载', () => {
  it('runDisposers 之后在途轮询下一拍返回 false、不再 probe，同平台立刻能再发起', async () => {
    const staleProbe = vi.fn(async () => true)
    const { pending: stale } = await startDelivered(staleProbe)

    await runDisposers()

    // 单飞表已清：同平台的新流程不被旧流程挡住
    const { pending: fresh } = await startDelivered(vi.fn(async () => true))
    expect(mocks.Render).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(10_000)
    await expect(stale).resolves.toBe(false)
    expect(staleProbe).not.toHaveBeenCalled()
    // 旧流程收口时不碰表：新流程不受影响，照常放行
    await expect(fresh).resolves.toBe(true)
  })

  it('旧流程收口不删新流程的单飞表项：新流程还在轮询时同平台第三次 challenge 直接 false', async () => {
    const { pending: stale } = await startDelivered(vi.fn(async () => true))
    await runDisposers()
    const { pending: fresh } = await startDelivered(vi.fn(async () => false))

    await vi.advanceTimersByTimeAsync(10_000)
    await expect(stale).resolves.toBe(false)

    // 不直接 await：表项被误删时第三次会进轮询，等它收口只会挂到超时
    const third = handleRiskChallenge(EVENT, riskFailure(), vi.fn(async () => false))
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.sendPrivate).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(110_000)
    await expect(fresh).resolves.toBe(false)
    await expect(third).resolves.toBe(false)
  })
})
