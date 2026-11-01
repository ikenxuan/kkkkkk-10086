import type { AmagiError, LoginChallenge, LoginSession, LoginState, WatchOptions } from '@ikenxuan/amagi'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createLoginMessageTracker,
  LOGIN_RECALL_DEADLINE_MS,
  persistLoginCookie,
  recallQrOrNotice,
  runCaptchaQrLogin,
  scanWindow,
  type CaptchaQrLoginSpec
} from '../../src/module/platform/common/login-session'

/**
 * `platform/common/login-session.ts` 的护栏：扫码登录发出的消息怎么登记、什么时候还能撤回。
 *
 * 撤回决策线按发出时刻的墙钟算，所以只拨 `Date.now()`，不上假时钟：唯一的扫码定时器由 setTimeout spy
 * 记下、用 `fire` 步骤手动触发，假时钟只会把 reply / recallMsg 这两个 Promise 的调度一起搅进来。
 */

globalThis.logger = {
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
} as unknown as typeof logger

/** 用例的墙钟起点，取个整数便于读断言 */
const T0 = 1_700_000_000_000

let now = T0

/**
 * 回复与撤回都记账的事件替身
 * @param replyResult 每次 reply 的返回值，缺省按序号给 `{ message_id: 'msg-N' }`
 * @param recallGate 给了就让每次 recallMsg 记账后等它放行才返回，用来卡住撤回
 */
const createEvent = (replyResult?: (n: number) => unknown, recallGate?: Promise<void>) => {
  const recalled: unknown[] = []
  let n = 0
  return {
    recalled,
    // 不写形参类型：宿主声明的返回值是 Promise<MessageRet>，用例要故意回非标准形状
    reply: vi.fn().mockImplementation(async () => {
      n++
      return replyResult ? replyResult(n) : { message_id: `msg-${n}` }
    }),
    bot: {
      recallMsg: vi.fn().mockImplementation(async (_event: unknown, id: unknown) => {
        recalled.push(id)
        if (recallGate) await recallGate
      })
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  now = T0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createLoginMessageTracker', () => {
  it('send 以引用方式回复，recallAll 撤回登记过的全部消息', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    expect(await tracker.send('免责声明')).toBe('msg-1')
    expect(await tracker.send('二维码')).toBe('msg-2')
    await tracker.recallAll()

    expect(e.reply).toHaveBeenNthCalledWith(1, '免责声明', true)
    expect(e.recalled).toEqual(['msg-1', 'msg-2'])
  })

  it('发出满 110 秒的消息仍在决策线内，照样撤回', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('二维码')
    now = T0 + 110_000
    await tracker.recallAll()

    expect(e.recalled).toEqual(['msg-1'])
  })

  it('发出超过 110 秒的消息直接丢掉，不再调用 recallMsg', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('二维码')
    now = T0 + 110_001
    await tracker.recallAll()

    expect(e.bot.recallMsg).not.toHaveBeenCalled()
  })

  it('决策线逐条按各自的发出时刻判', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('免责声明')
    now = T0 + 30_000
    await tracker.send('扫码提示')
    now = T0 + 120_000
    await tracker.recallAll()

    expect(e.recalled).toEqual(['msg-2'])
  })

  it('recall 单条撤回后从登记表摘掉，recallAll 不会再撤一次', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('免责声明')
    const qrcodeId = await tracker.send('二维码')
    await tracker.recall(qrcodeId)
    await tracker.recallAll()

    expect(e.recalled).toEqual(['msg-2', 'msg-1'])
  })

  it('recall 同样受决策线约束，没登记过的 id 什么都不做', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    const qrcodeId = await tracker.send('二维码')
    await tracker.recall('msg-unknown')
    now = T0 + 110_001
    await tracker.recall(qrcodeId)

    expect(e.bot.recallMsg).not.toHaveBeenCalled()
  })

  it('撤回失败只记一条带前缀的 debug，不抛出，也不连累其他消息', async () => {
    const e = createEvent()
    e.bot.recallMsg.mockImplementationOnce(async () => {
      throw new Error('message not found')
    })
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('免责声明')
    await tracker.send('二维码')
    await expect(tracker.recallAll()).resolves.toBeUndefined()

    const debug = vi.mocked(globalThis.logger.debug)
    expect(debug).toHaveBeenCalledTimes(1)
    expect(String(debug.mock.calls[0]?.[0])).toBe('[测试登录] 撤回消息失败: message not found')
    expect(e.recalled).toEqual(['msg-2'])
  })

  it('回复里没有 message_id 时退回 messageId', async () => {
    const e = createEvent(n => ({ messageId: `web-${n}` }))
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    expect(await tracker.send('二维码')).toBe('web-1')
    await tracker.recallAll()

    expect(e.recalled).toEqual(['web-1'])
  })

  it('回复里取不到 id 时返回 undefined，也不登记', async () => {
    const e = createEvent(() => false)
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    expect(await tracker.send('二维码')).toBeUndefined()
    await tracker.recallAll()

    expect(e.bot.recallMsg).not.toHaveBeenCalled()
  })
})

describe('scanWindow', () => {
  it('二维码有效期长于决策线时截到 110 秒', () => {
    expect(scanWindow(600)).toEqual({ ms: 110_000, expiresHint: '此二维码 110 秒内有效，请及时扫码登录。' })
  })

  it('二维码有效期短于决策线时按有效期', () => {
    expect(scanWindow(60)).toEqual({ ms: 60_000, expiresHint: '此二维码 60 秒内有效，请及时扫码登录。' })
  })

  it('没给有效期或给了非正数时按决策线', () => {
    expect(scanWindow(0)).toEqual({ ms: 110_000, expiresHint: '此二维码 110 秒内有效，请及时扫码登录。' })
    expect(scanWindow(-5)).toEqual({ ms: 110_000, expiresHint: '此二维码 110 秒内有效，请及时扫码登录。' })
  })
})

/** 某个级别的日志第一参，按调用顺序 */
const logged = (level: 'warn' | 'error' | 'mark'): string[] =>
  vi.mocked(globalThis.logger[level]).mock.calls.map(call => String(call[0]))

describe('persistLoginCookie', () => {
  const spec = (write: (cookie: string) => boolean) => ({
    required: ['sessionid', 'sid_guard', 'ttwid'],
    logTag: '[抖音登录]',
    write
  })

  it('缺键逐个告警，但照样写入', () => {
    const write = vi.fn((_cookie: string) => true)

    expect(persistLoginCookie('sessionid=a; ttwid=f', spec(write))).toBe(true)

    expect(logged('warn')).toEqual(['[抖音登录] 以下 cookie 未在本次登录中下发：sid_guard'])
    expect(write).toHaveBeenCalledWith('sessionid=a; ttwid=f')
  })

  it('write 返回 false 时如实返回 false 并记 error', () => {
    expect(persistLoginCookie('sessionid=a; sid_guard=c; ttwid=f', spec(() => false))).toBe(false)

    expect(logged('error')).toEqual(['[抖音登录] 登录凭证写入 cookies.yaml 失败，本次登录态未保存'])
    expect(logged('mark')).toEqual([])
  })

  it('键齐全且写入成功时不告警，返回 true', () => {
    expect(persistLoginCookie('sessionid=a; sid_guard=c; ttwid=f', spec(() => true))).toBe(true)

    expect(logged('warn')).toEqual([])
    expect(logged('mark')).toEqual(['[抖音登录] 登录凭证已保存至 cookies.yaml'])
  })
})

/** 二维码发出超过决策线后补发的状态说明，照用户 2026-10-30 拍板的原文 */
const PAST_DEADLINE_NOTICE = '二维码已超过撤回时限，无法自动撤回，请勿再扫；正在进行验证'

describe('recallQrOrNotice', () => {
  it('决策线内撤回二维码，不补发说明', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')
    await tracker.send('二维码')
    now = T0 + 110_000

    await recallQrOrNotice(e, tracker, T0)

    expect(e.recalled).toEqual(['msg-1'])
    expect(e.reply).toHaveBeenCalledTimes(1)
  })

  it('过了决策线补发状态说明，说明不进登记表，之后的 recallAll 也撤不到它', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')
    await tracker.send('二维码')
    now = T0 + 110_001

    await recallQrOrNotice(e, tracker, T0)
    await tracker.recallAll()

    expect(e.reply).toHaveBeenLastCalledWith(PAST_DEADLINE_NOTICE, true)
    expect(e.bot.recallMsg).not.toHaveBeenCalled()
  })
})
/**
 * 引擎替身依次做的一件事；`waitAbort` 用真实时钟等 signal 被叫停，`fire` 手动触发扫码定时器，
 * `hold` 用真实时钟停 `ms` 毫秒、被叫停就提前结束，`gate` 停到 `release` 兑现，
 * `inFlight` 是叫停前就已发出的那一轮：不查 signal，照样派发里面那一步（引擎在 pollOnce 返回后不再查 signal）
 */
type CaptchaStep = { kind: 'qrcode', expiresInSec?: number } | { kind: 'scanned' } | { kind: 'challenge', challenge: LoginChallenge } | { kind: 'state', state: LoginState } | { kind: 'success', cookie: string } | { kind: 'error', error: AmagiError } | { kind: 'elapse', ms: number } | { kind: 'waitAbort' } | { kind: 'fire' } | { kind: 'hold', ms: number } | { kind: 'gate', release: Promise<void> } | { kind: 'inFlight', step: CaptchaStep }

/** 先抓住真的 setTimeout：轮询等待不能被下面记窗口的 spy 记进去 */
const realSetTimeout = globalThis.setTimeout

/**
 * 用真实时钟等条件成立，等不到就让用例按超时失败
 * @param condition 要等的条件
 * @param limitMs 最多等多久
 */
const waitUntil = async (condition: () => boolean, limitMs = 5_000): Promise<void> => {
  const started = performance.now()
  while (!condition()) {
    if (performance.now() - started > limitMs) throw new Error('waitUntil timed out')
    await new Promise(resolve => realSetTimeout(resolve, 20))
  }
}

/** 源码排过的定时器，`fire` 步骤触发最后一个 */
const windows: Array<{ ms: number, fire: () => void }> = []

/**
 * 脚本化的登录会话替身：每步之间查 signal（`inFlight` 除外）、回调抛出原样外抛，语义同 douyin-login.test.ts 的那份
 * @param script 引擎依次要做的事
 */
const createSessionDouble = (script: CaptchaStep[]) => {
  const executed: CaptchaStep['kind'][] = []
  const answers: unknown[] = []
  let options: WatchOptions | undefined
  let returned = false
  const watch: LoginSession['watch'] = async (watchOptions = {}) => {
    options = watchOptions
    const run = async (step: CaptchaStep): Promise<void> => {
      executed.push(step.kind)
      if (step.kind === 'qrcode') {
        const expiresInSec = step.expiresInSec ?? 60
        await watchOptions.onQrcode?.({ content: 'https://example.com/qr', token: 't', expiresAt: now + expiresInSec * 1000, expiresInSec })
      }
      if (step.kind === 'scanned') await watchOptions.onScanned?.()
      if (step.kind === 'challenge') answers.push(await watchOptions.onChallenge?.(step.challenge))
      if (step.kind === 'state') watchOptions.onState?.(step.state)
      if (step.kind === 'success') await watchOptions.onSuccess?.({ cookie: step.cookie })
      if (step.kind === 'error') await watchOptions.onError?.(step.error, { phase: 'failed', error: step.error })
      if (step.kind === 'elapse') now += step.ms
      if (step.kind === 'waitAbort') await waitUntil(() => watchOptions.signal?.aborted === true)
      if (step.kind === 'fire') windows[windows.length - 1]?.fire()
      if (step.kind === 'hold') {
        const { ms } = step
        const started = performance.now()
        await waitUntil(() => watchOptions.signal?.aborted === true || performance.now() - started > ms)
      }
      if (step.kind === 'gate') await step.release
      if (step.kind === 'inFlight') await run(step.step)
    }
    try {
      for (const step of script) {
        if (step.kind !== 'inFlight' && watchOptions.signal?.aborted) break
        await run(step)
      }
      return { ok: true, credential: { cookie: '' } }
    } finally {
      returned = true
    }
  }
  return {
    executed,
    answers,
    get options (): WatchOptions | undefined {
      return options
    },
    /** watch() 已经返回或抛出 */
    get returned (): boolean {
      return returned
    },
    // 源码只用 watch 一个方法；补齐 LoginSession 的其余成员只会让替身更难读
    session: { watch } as LoginSession
  }
}

const CAPTCHA: LoginChallenge = { kind: 'captcha', imageUrl: 'https://example.com/verify', payload: {} }
const SMS: LoginChallenge = { kind: 'sms', maskedMobile: '138****0000', availableWays: [], sendCode: async () => ({ ok: true, retryAfterSec: 60 }) }
const NETWORK_ERROR: AmagiError = { kind: 'network', code: 'NETWORK_ERROR', message: '连接被重置', retryable: true }
/** 引擎到 timeoutMs 截止时报的错，文案照 amagi 7.0.0-beta.10 原文 */
const DEADLINE_ERROR: AmagiError = { kind: 'auth', code: 'COOKIE_EXPIRED', message: '二维码已过期，请重新开始', retryable: false }
/** signal 被叫停后引擎下一轮开头报的错 */
const CANCELLED_ERROR: AmagiError = { kind: 'internal', code: 'INTERNAL_ERROR', message: '登录会话已取消', retryable: false }

/**
 * 按脚本跑一次 captcha 扫码登录
 * @param script 引擎替身依次要做的事
 * @param overrides 要替换的 spec 成员
 * @param e 事件替身，要中途观察撤回或卡住 recallMsg 时由用例自己造
 */
const runCaptcha = async (script: CaptchaStep[], overrides: Partial<CaptchaQrLoginSpec> = {}, e = createEvent()) => {
  const double = createSessionDouble(script)
  const spec = {
    logTag: '[测试登录]',
    platformName: '测试平台',
    openSession: vi.fn(() => double.session),
    renderQrcode: vi.fn(async (_qrcode: unknown, _expiresHint: string): Promise<unknown> => [{ file: 'base64://qrcode-png' }]),
    persist: vi.fn((_cookie: string) => true),
    waitForConfirm: vi.fn(async (_prompt: string, _timeoutSeconds: number) => true),
    verifyPrompt: (url: string) => `去这里验证：${url}`,
    nonCaptchaNotice: '只支持人机验证',
    ...overrides
  }
  const result = await runCaptchaQrLogin(e, spec)
  const replies = e.reply.mock.calls.map(call => call[0])
  return { result, e, double, spec, replies, last: replies[replies.length - 1] }
}
describe('runCaptchaQrLogin', () => {
  beforeEach(() => {
    windows.length = 0
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms) => {
      windows.push({ ms: ms ?? 0, fire: () => fn() })
      return realSetTimeout(fn, ms)
    })
  })

  it('扫码 → 确认 → 落盘成功，撤回二维码与扫码提示', async () => {
    const { result, e, spec, last, double } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'scanned' }, { kind: 'success', cookie: 'a=1' }])

    expect(result).toBe(true)
    expect(spec.openSession).toHaveBeenCalledTimes(1)
    expect(spec.renderQrcode).toHaveBeenCalledWith(expect.objectContaining({ expiresInSec: 60 }), '此二维码 60 秒内有效，请及时扫码登录。')
    expect(e.reply).toHaveBeenNthCalledWith(2, '二维码已扫描，请在手机上确认登录', true)
    expect(spec.persist).toHaveBeenCalledWith('a=1')
    expect(last).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(e.recalled).toEqual(['msg-1', 'msg-2'])
    expect(double.options?.timeoutMs).toBe(290_000)
    expect(logged('mark')).toContain('[测试登录] 二维码已获取，有效期 60 秒')
  })

  it('渲染二维码抛错时按流程出错收口，不再继续轮询', async () => {
    const { last, e, double } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'scanned' }], {
      renderQrcode: async () => { throw new Error('生成二维码图片失败') }
    })

    expect(last).toBe('登录过程出错，请查看控制台日志')
    expect(logged('error')).toEqual(['[测试登录] 登录流程出错'])
    expect(double.executed).toEqual(['qrcode'])
    expect(e.recalled).toEqual([])
  })

  it('不是 captcha 的验证直接放弃，提示与二维码一起撤回', async () => {
    const waitForConfirm = vi.fn(async () => true)
    const { e, double } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'challenge', challenge: SMS }, { kind: 'success', cookie: 'a=1' }], { waitForConfirm })

    expect(waitForConfirm).not.toHaveBeenCalled()
    expect(e.reply).toHaveBeenLastCalledWith('只支持人机验证', true)
    expect(e.recalled).toEqual(['msg-1', 'msg-2'])
    expect(double.executed).toEqual(['qrcode', 'challenge'])
  })

  it('captcha 等不到用户确认时取消，不交答案', async () => {
    const { e, double } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'challenge', challenge: CAPTCHA }, { kind: 'success', cookie: 'a=1' }], {
      waitForConfirm: async () => false
    })

    expect(double.answers).toEqual([])
    expect(e.reply).toHaveBeenLastCalledWith('等待验证超时，登录已取消', true)
    expect(e.recalled).toEqual(['msg-1', 'msg-2'])
  })

  it('captcha 用户确认后交空票据，引擎接着轮询到登录成功', async () => {
    const waitForConfirm = vi.fn(async (_prompt: string, _timeoutSeconds: number) => true)
    const { last, double, e } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'scanned' }, { kind: 'challenge', challenge: CAPTCHA }, { kind: 'success', cookie: 'a=1' }], { waitForConfirm })

    expect(waitForConfirm).toHaveBeenCalledWith('去这里验证：https://example.com/verify', 120)
    expect(double.answers).toEqual([{ ticket: '' }])
    expect(last).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(e.recalled).toEqual(['msg-1', 'msg-2'])
  })

  it('二维码失效时提示重新发起，不再继续轮询', async () => {
    const { last, double, e } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'state', state: { phase: 'expired' } }, { kind: 'success', cookie: 'a=1' }])

    expect(last).toBe('二维码已失效，请重新发起登录')
    expect(double.executed).toEqual(['qrcode', 'state'])
    expect(e.recalled).toEqual(['msg-1'])
  })

  it('手机端取消登录时如实告知', async () => {
    const { last, e } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'state', state: { phase: 'rejected' } }])

    expect(last).toBe('已在手机端取消登录')
    expect(e.recalled).toEqual(['msg-1'])
  })

  it('命中风控时文案带上平台名与服务端描述', async () => {
    const { last, e } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'state', state: { phase: 'risk', reason: '环境异常' } }])

    expect(last).toBe('登录请求被测试平台风控拦截：环境异常\n请稍后再试')
    expect(logged('warn')).toEqual(['[测试登录] 命中风控: 环境异常'])
    expect(e.recalled).toEqual(['msg-1'])
  })

  it('失败终态记下 kind 与 code，回上游的兜底句', async () => {
    const { last, e } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'state', state: { phase: 'failed', error: NETWORK_ERROR } }])

    expect(last).toBe('登录未完成：连接被重置')
    expect(logged('warn')).toEqual(['[测试登录] 会话结束于失败态: kind=network code=NETWORK_ERROR'])
    expect(e.recalled).toEqual(['msg-1'])
  })

  it('onError 与失败终态走同一条收口', async () => {
    const { last } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'error', error: NETWORK_ERROR }])

    expect(last).toBe('登录未完成：连接被重置')
  })

  it('已确认但没下发 cookie 时不落盘', async () => {
    const { last, spec, e } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'success', cookie: '' }])

    expect(spec.persist).not.toHaveBeenCalled()
    expect(last).toBe('已确认登录，但服务端未下发登录凭证，请稍后重试')
    expect(e.recalled).toEqual(['msg-1'])
  })

  it('落盘失败时如实告知，不报登录成功', async () => {
    const { last, e } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'success', cookie: 'a=1' }], { persist: () => false })

    expect(last).toBe('登录已确认，但凭证写入 cookies.yaml 失败，请检查文件权限后重新登录')
    expect(e.recalled).toEqual(['msg-1'])
  })
  it('扫码窗口到点时按二维码失效收口', async () => {
    const { last, e, double } = await runCaptcha([{ kind: 'qrcode', expiresInSec: 1 }, { kind: 'waitAbort' }, { kind: 'scanned' }])

    expect(windows[0]?.ms).toBe(1_000)
    expect(last).toBe('登录超时！二维码已失效！')
    expect(double.executed).toEqual(['qrcode', 'waitAbort'])
    expect(e.recalled).toEqual(['msg-1'])
  })

  it('扫码后引擎到总上限报 COOKIE_EXPIRED，按确认超时收口', async () => {
    const { last, e, double } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'scanned' }, { kind: 'error', error: DEADLINE_ERROR }, { kind: 'success', cookie: 'a=1' }])

    expect(last).toBe('等待手机确认超时，登录已取消')
    expect(e.recalled).toEqual(['msg-1', 'msg-2'])
    expect(double.executed).toEqual(['qrcode', 'scanned', 'error'])
    expect(logged('warn')).toEqual(['[测试登录] 会话结束于失败态: kind=auth code=COOKIE_EXPIRED'])
  })

  it('没扫码时引擎报 COOKIE_EXPIRED 不换算成超时文案', async () => {
    const { last } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'error', error: DEADLINE_ERROR }])

    expect(last).toBe('登录未完成：二维码已过期，请重新开始')
  })

  it('不经 onScanned 直接进验证：问用户之前就撤掉二维码', async () => {
    const e = createEvent()
    let recalledWhenAsked: unknown[] | undefined
    const waitForConfirm = vi.fn(async () => {
      recalledWhenAsked = [...e.recalled]
      return true
    })
    const double = createSessionDouble([{ kind: 'qrcode' }, { kind: 'challenge', challenge: CAPTCHA }, { kind: 'success', cookie: 'a=1' }])
    await runCaptchaQrLogin(e, {
      logTag: '[测试登录]',
      platformName: '测试平台',
      openSession: () => double.session,
      renderQrcode: async () => [{ file: 'base64://qrcode-png' }],
      persist: () => true,
      waitForConfirm,
      verifyPrompt: url => url,
      nonCaptchaNotice: '只支持人机验证'
    })

    expect(waitForConfirm).toHaveBeenCalledTimes(1)
    expect(recalledWhenAsked).toEqual(['msg-1'])
    expect(windows).toHaveLength(1)
  })

  it('不经 onScanned 直接进验证且二维码已过决策线：补发状态说明，不撤二维码，说明也不被收尾撤掉', async () => {
    const { e } = await runCaptcha([
      { kind: 'qrcode' },
      { kind: 'elapse', ms: LOGIN_RECALL_DEADLINE_MS + 1 },
      { kind: 'challenge', challenge: CAPTCHA },
      { kind: 'success', cookie: 'a=1' }
    ])

    expect(e.reply).toHaveBeenNthCalledWith(2, PAST_DEADLINE_NOTICE, true)
    expect(e.recalled).not.toContain('msg-1')
    expect(e.recalled).not.toContain('msg-2')
    expect(e.reply).toHaveBeenLastCalledWith('登录成功！用户登录凭证已保存至cookies.yaml', true)
  })

  it('验证期间扫码窗口不再计时：等用户确认超过二维码有效期也照样登录成功', async () => {
    const double = createSessionDouble([{ kind: 'qrcode', expiresInSec: 1 }, { kind: 'challenge', challenge: CAPTCHA }, { kind: 'success', cookie: 'a=1' }])
    const waitForConfirm = async (): Promise<boolean> => {
      // 真实时钟等过 1 秒的扫码窗口；窗口没被换掉的话 signal 会先被叫停
      const started = performance.now()
      await waitUntil(() => double.options?.signal?.aborted === true || performance.now() - started > 1_300)
      return true
    }

    const { last, replies } = await runCaptcha([], { openSession: () => double.session, waitForConfirm })

    expect(last).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(replies).not.toContain('登录超时！二维码已失效！')
    expect(replies).not.toContain('等待手机确认超时，登录已取消')
    expect(windows).toHaveLength(1)
  })

  it('扫码后只清掉扫码定时器、不另设窗口：确认等过二维码有效期也照样登录成功', async () => {
    // hold 比 1 秒的扫码窗口长 1.5 秒：扫码定时器没被清掉时必在 hold 中途到点，不靠几百毫秒的时序差
    const { last, replies } = await runCaptcha([{ kind: 'qrcode', expiresInSec: 1 }, { kind: 'scanned' }, { kind: 'hold', ms: 2_500 }, { kind: 'success', cookie: 'a=1' }])

    expect(last).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(replies).not.toContain('登录超时！二维码已失效！')
    expect(replies).not.toContain('等待手机确认超时，登录已取消')
    expect(windows).toHaveLength(1)
  })

  it('扫码窗口到点当场撤回二维码，不等在途的轮询返回', async () => {
    const e = createEvent()
    const release = Promise.withResolvers<void>()
    const double = createSessionDouble([{ kind: 'qrcode' }, { kind: 'fire' }, { kind: 'inFlight', step: { kind: 'gate', release: release.promise } }])
    const run = runCaptcha([], { openSession: () => double.session }, e)

    await waitUntil(() => double.executed.includes('gate'))
    expect(double.returned).toBe(false)
    expect(e.recalled).toEqual(['msg-1'])

    release.resolve()
    const { last } = await run
    expect(last).toBe('登录超时！二维码已失效！')
  })

  it('到点那次撤回完成之前不发结论', async () => {
    const gate = Promise.withResolvers<void>()
    const e = createEvent(undefined, gate.promise)
    const double = createSessionDouble([{ kind: 'qrcode' }, { kind: 'fire' }])
    const run = runCaptcha([], { openSession: () => double.session }, e)

    await waitUntil(() => double.returned)
    expect(e.recalled).toEqual(['msg-1'])
    expect(e.reply).toHaveBeenCalledTimes(1)

    gate.resolve()
    const { last } = await run
    expect(last).toBe('登录超时！二维码已失效！')
    expect(e.reply).toHaveBeenCalledTimes(2)
  })

  it('叫停后引擎报的 INTERNAL_ERROR 不打失败态 warn，结论仍是超时', async () => {
    const { last } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'fire' }, { kind: 'inFlight', step: { kind: 'error', error: CANCELLED_ERROR } }])

    expect(last).toBe('登录超时！二维码已失效！')
    expect(logged('warn')).toEqual([])
  })

  it('onError 报风控时回风控文案，warn 照打', async () => {
    const { last } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'error', error: { kind: 'risk', code: 'CAPTCHA_REQUIRED', message: '检测到异常请求', retryable: false } }])

    expect(last).toBe('登录请求被测试平台风控拦截：检测到异常请求\n请稍后再试')
    expect(logged('warn')).toEqual(['[测试登录] 会话结束于失败态: kind=risk code=CAPTCHA_REQUIRED'])
  })

  it('叫停后在途那一轮带回扫码：不提示确认，仍按二维码失效收口', async () => {
    const { last, replies } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'fire' }, { kind: 'inFlight', step: { kind: 'scanned' } }])

    expect(last).toBe('登录超时！二维码已失效！')
    expect(replies).not.toContain('二维码已扫描，请在手机上确认登录')
  })

  it('叫停后在途那一轮带回人机验证：不让用户去验证，仍按二维码失效收口', async () => {
    const waitForConfirm = vi.fn(async (_prompt: string, _timeoutSeconds: number) => true)
    const { last, double } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'fire' }, { kind: 'inFlight', step: { kind: 'challenge', challenge: CAPTCHA } }], { waitForConfirm })

    expect(waitForConfirm).not.toHaveBeenCalled()
    expect(double.answers).toEqual([])
    expect(last).toBe('登录超时！二维码已失效！')
  })

  it('扫码窗口到点后在途那一轮带回登录成功：成功覆盖超时，照样落盘，到点那次撤回完成才回成功', async () => {
    const gate = Promise.withResolvers<void>()
    const e = createEvent(undefined, gate.promise)
    const double = createSessionDouble([{ kind: 'qrcode' }, { kind: 'fire' }, { kind: 'inFlight', step: { kind: 'success', cookie: 'a=1' } }])
    const run = runCaptcha([], { openSession: () => double.session }, e)

    await waitUntil(() => double.returned)
    expect(e.recalled).toEqual(['msg-1'])
    expect(e.reply).toHaveBeenCalledTimes(1)

    gate.resolve()
    const { last, replies, spec } = await run
    expect(spec.persist).toHaveBeenCalledTimes(1)
    expect(spec.persist).toHaveBeenCalledWith('a=1')
    expect(last).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(replies.some(reply => String(reply).includes('登录超时'))).toBe(false)
  })

  it('二维码图到点之后才发出：收尾那次撤回照样撤掉它', async () => {
    const e = createEvent()
    const double = createSessionDouble([{ kind: 'qrcode', expiresInSec: 1 }, { kind: 'scanned' }])
    // 出图比 1 秒的扫码窗口慢：等真实定时器到点叫停之后才返回，到点那次撤回时登记表还是空的
    const renderQrcode = async (): Promise<unknown> => {
      await waitUntil(() => double.options?.signal?.aborted === true)
      return [{ file: 'base64://qrcode-png' }]
    }

    const { last } = await runCaptcha([], { openSession: () => double.session, renderQrcode }, e)

    expect(last).toBe('登录超时！二维码已失效！')
    expect(e.reply).toHaveBeenCalledTimes(2)
    expect(e.recalled).toEqual(['msg-1'])
  })

  it('不经 onScanned 直接进验证后引擎到总上限报 COOKIE_EXPIRED，按确认超时收口', async () => {
    const { last, double } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'challenge', challenge: CAPTCHA }, { kind: 'error', error: DEADLINE_ERROR }])

    expect(double.answers).toEqual([{ ticket: '' }])
    expect(last).toBe('等待手机确认超时，登录已取消')
  })

  it('引擎连报两次已扫码：扫码提示只发一次', async () => {
    const { last, replies } = await runCaptcha([{ kind: 'qrcode' }, { kind: 'scanned' }, { kind: 'scanned' }, { kind: 'success', cookie: 'a=1' }])

    expect(replies.filter(reply => reply === '二维码已扫描，请在手机上确认登录')).toHaveLength(1)
    expect(last).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
  })
})
