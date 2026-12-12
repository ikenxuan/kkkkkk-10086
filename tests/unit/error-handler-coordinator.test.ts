import { beforeEach, describe, expect, it, vi } from 'vitest'

const emojiManagerMock = vi.hoisted(() => vi.fn())
const renderErrorReportMock = vi.hoisted(() => vi.fn(async () => 'error-report'))
const sendErrorToTriggerMock = vi.hoisted(() => vi.fn(async () => {}))
const sendErrorToMasterMock = vi.hoisted(() => vi.fn(async () => {}))
const sendErrorToAllMastersMock = vi.hoisted(() => vi.fn(async () => {}))
const sendErrorToTriggerAsFallbackMock = vi.hoisted(() => vi.fn(async () => {}))
const hasErrorReportTargetMock = vi.hoisted(() => vi.fn(async () => true))

vi.mock('../../src/module/utils/host/emoji-reaction', () => ({
  EmojiReactionManager: emojiManagerMock
}))

vi.mock('../../src/module/utils/ErrorHandler/render', () => ({
  renderErrorReport: renderErrorReportMock
}))

vi.mock('../../src/module/utils/ErrorHandler/sender', () => ({
  sendErrorToTrigger: sendErrorToTriggerMock,
  sendErrorToMaster: sendErrorToMasterMock,
  sendErrorToAllMasters: sendErrorToAllMastersMock,
  // 三个正式出口都没落地时 handler 调兜底出口；真实实现发不发卡取决于 errorLogSendTo 是否含 trigger（含则已试过，不再重发）
  sendErrorToTriggerAsFallback: sendErrorToTriggerAsFallbackMock,
  // 默认有收件人，等待行为由各用例控制。
  hasErrorReportTarget: hasErrorReportTargetMock
}))

vi.mock('../../src/module/utils/ErrorHandler/strategy', () => ({
  getStrategies: () => []
}))

globalThis.logger = {
  error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

const { wrapWithErrorHandler } = await import('../../src/module/utils/ErrorHandler/handler')
const { currentRiskChallengeHandler } = await import('../../src/module/utils/amagi/soft-error')

beforeEach(() => {
  vi.clearAllMocks()
  hasErrorReportTargetMock.mockReset().mockResolvedValue(true)
})

describe('B8C T6 等待收件人判定', () => {
  it.each(['false', 'true', 'reject'] as const)('目标最终 %s：等待期间不渲染、不发送', async outcome => {
    const entered = Promise.withResolvers<void>()
    const target = Promise.withResolvers<boolean>()
    const failure = new Error('目标判定失败')
    const businessFailure = new Error('业务失败')
    const customErrorHandler = vi.fn(async () => {})
    const reply = vi.fn(async () => undefined)
    hasErrorReportTargetMock.mockImplementationOnce(() => {
      entered.resolve()
      return target.promise
    })
    const targetObserved = target.promise.catch(() => undefined)
    const wrapped = wrapWithErrorHandler(() => { throw businessFailure }, {
      businessName: 'B8C 等待目标', emojiReaction: false, customErrorHandler
    })
    const settled = wrapped({ reply } as never).then(
      value => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error })
    )
    try {
      await entered.promise
      expect(renderErrorReportMock).not.toHaveBeenCalled()
      for (const send of [sendErrorToTriggerMock, sendErrorToMasterMock, sendErrorToAllMastersMock, sendErrorToTriggerAsFallbackMock]) {
        expect(send).not.toHaveBeenCalled()
      }
      expect(customErrorHandler).not.toHaveBeenCalled()
      expect(reply).not.toHaveBeenCalled()

      if (outcome === 'reject') target.reject(failure)
      else target.resolve(outcome === 'true')
      const result = await settled
      expect(result.error).toBe(outcome === 'reject' ? failure : undefined)
      expect(renderErrorReportMock).toHaveBeenCalledTimes(outcome === 'true' ? 1 : 0)
      const sends = [sendErrorToTriggerMock, sendErrorToMasterMock, sendErrorToAllMastersMock, sendErrorToTriggerAsFallbackMock]
      for (const send of sends) expect(send).toHaveBeenCalledTimes(outcome === 'true' ? 1 : 0)
      if (outcome === 'true') {
        const order = [renderErrorReportMock, ...sends, customErrorHandler, reply].map(mock => mock.mock.invocationCallOrder[0])
        expect(order).toEqual([...order].sort((left, right) => left! - right!))
        for (const send of sends) expect(send).toHaveBeenCalledWith(expect.objectContaining({ error: businessFailure }), ['error-report'])
      }
      if (outcome === 'reject') {
        expect(customErrorHandler).not.toHaveBeenCalled()
        expect(reply).not.toHaveBeenCalled()
      } else {
        expect(result.value).toBe(true)
        expect(customErrorHandler).toHaveBeenCalledExactlyOnceWith(businessFailure, expect.any(Array))
        expect(reply).toHaveBeenCalledExactlyOnceWith('处理失败：业务失败')
      }
    } finally {
      target.resolve(false)
      await Promise.all([targetObserved, settled])
    }
  })
})

describe('wrapWithErrorHandler coordinated mode', () => {
  it('handles a winner failure once, skips its own reactions, then rethrows the original error', async () => {
    const failure = new Error('amagi failed')
    const reply = vi.fn(async () => undefined)
    const event = { reply } as never
    const wrapped = wrapWithErrorHandler(
      () => { throw failure },
      {
        businessName: 'coordinated parse',
        emojiReaction: false,
        rethrowAfterHandle: true
      }
    )

    await expect(wrapped(event)).rejects.toBe(failure)

    expect(emojiManagerMock).not.toHaveBeenCalled()
    expect(renderErrorReportMock).toHaveBeenCalledTimes(1)
    expect(sendErrorToTriggerMock).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('处理失败：amagi failed')
  })

  it('三个正式出口都没落地时，把卡片退回给触发者', async () => {
    // 真机常态：errorLogSendTo 默认只有 master，而主人表按 Bot 取 —— QQBot 常常没登记，
    // 卡片渲好了却谁也收不到。兜底之前用户只剩一行「处理失败」。
    sendErrorToTriggerAsFallbackMock.mockResolvedValueOnce(true as never)
    const reply = vi.fn(async () => undefined)
    const wrapped = wrapWithErrorHandler(
      () => { throw new Error('amagi failed') },
      { businessName: 'coordinated parse', emojiReaction: false }
    )

    await wrapped({ reply } as never)

    expect(sendErrorToTriggerAsFallbackMock).toHaveBeenCalledTimes(1)
    // 兜底把卡片发出去了就不该再补那行文字，否则同一个错误在会话里出现两次
    expect(reply).not.toHaveBeenCalledWith('处理失败：amagi failed')
  })

  it('已经有人收到卡片时不走兜底', async () => {
    sendErrorToMasterMock.mockResolvedValueOnce(true as never)
    const wrapped = wrapWithErrorHandler(
      () => { throw new Error('amagi failed') },
      { businessName: 'coordinated parse', emojiReaction: false }
    )

    await wrapped({ reply: vi.fn(async () => undefined) } as never)

    expect(sendErrorToTriggerAsFallbackMock).not.toHaveBeenCalled()
  })
})

describe('风控挑战钩子只在有事件时装上', () => {
  // 只读钩子、不调用它，所以不会触发 risk-verify 的动态加载
  const readHandlerInside = () => {
    let seen: unknown = 'not-run'
    const wrapped = wrapWithErrorHandler(() => {
      seen = currentRiskChallengeHandler()
      return 'ok'
    }, { businessName: 'risk hook', emojiReaction: false })
    return { wrapped, seen: () => seen }
  }

  it('带事件调用时，fn 内读到的是函数', async () => {
    const { wrapped, seen } = readHandlerInside()
    await wrapped({ reply: vi.fn(async () => undefined) } as never)
    expect(typeof seen()).toBe('function')
  })

  it('handler(undefined)（定时推送）时是 undefined', async () => {
    const { wrapped, seen } = readHandlerInside()
    await wrapped(undefined)
    expect(seen()).toBeUndefined()
  })
})

describe('wrapWithErrorHandler 表情收尾', () => {
  const makeManager = () => {
    const ids = new Set<string>()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const manager = {
      add: vi.fn(async (id: string) => { if (id === 'PROCESSING') await gate; ids.add(id); return true }),
      remove: vi.fn(async (id: string) => { ids.delete(id); return true }),
      replace: vi.fn(async (from: string, to: string) => { ids.add(to); ids.delete(from); return true }),
      has: (id: string) => ids.has(id)
    }
    // vitest 5 下要能被 new，实现必须是 function，不能是箭头函数
    emojiManagerMock.mockImplementationOnce(function () { return manager })
    return { ids, release, manager }
  }

  // 业务在 add('PROCESSING') 已发出、还没返回时结束：PROCESSING 晚于 has() 落地就再没人撤
  const runRace = async (settle: 'resolve' | 'reject') => {
    const { ids, release } = makeManager()
    let finish!: () => void
    const business = new Promise<string>((resolve, reject) => {
      finish = settle === 'resolve' ? () => resolve('ok') : () => reject(new Error('boom'))
    })
    const run = wrapWithErrorHandler(() => business, { businessName: '表情竞态' })({ reply: vi.fn() } as never)
    await vi.advanceTimersByTimeAsync(1500)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    release()
    await vi.advanceTimersByTimeAsync(1500)
    return { run, ids }
  }

  it('成功竞态：处理中表情最后被撤掉，只留 EYES 与 SUCCESS', async () => {
    vi.useFakeTimers()
    try {
      const { run, ids } = await runRace('resolve')
      await run
      expect([...ids]).toEqual(['EYES', 'SUCCESS'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('失败竞态：处理中表情最后被撤掉，只留 EYES 与 ERROR', async () => {
    vi.useFakeTimers()
    try {
      const { run, ids } = await runRace('reject')
      await expect(run).resolves.toBe(true)
      expect([...ids]).toEqual(['EYES', 'ERROR'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('1500ms 内结束：不加处理中表情', async () => {
    vi.useFakeTimers()
    try {
      const { ids, manager } = makeManager()
      await wrapWithErrorHandler(() => 'ok', { businessName: '表情快路径' })({ reply: vi.fn() } as never)
      await vi.advanceTimersByTimeAsync(3000)
      expect([...ids]).toEqual(['EYES', 'SUCCESS'])
      expect(manager.add).not.toHaveBeenCalledWith('PROCESSING')
    } finally {
      vi.useRealTimers()
    }
  })
})
