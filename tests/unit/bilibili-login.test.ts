import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

/**
 * `platform/bilibili/login.ts` 的行为护栏。
 *
 * - **本仓只有扫码窗口一个定时器**。B站二维码 TTL 是 180 秒，扫码窗口按 110 秒撤回决策线截短，到点当场撤回；
 *   扫码后只清掉它，确认阶段的截止是引擎的 `timeoutMs` 总上限（从发起登录起算 290 秒），到点报的 `COOKIE_EXPIRED`
 *   换算成确认超时。判据是 `setTimeout` 只被调一次，以及替身按 `timeoutMs` 截止。
 * - **成功覆盖超时**。扫码窗口到点后在途那一轮带回的登录成功照样落盘，其余终态先到先得。
 * - **cookie 与 refresh_token 一次写盘**。分两次写时第二次失败会留下新 cookie 配旧令牌，续期必然失败。
 * - **写盘失败如实告知**。`Config.ModifyPro` 返回 false 时报「登录成功」，用户下次解析仍是未登录态。
 * - **错误详情只进 kkkLogger**。直接写 `console.error` 会绕过宿主日志与错误卡片的日志采集。
 *
 * 引擎替身照 `watch()` 的实现抄：每步之间先查 `signal`，已中止就以 `INTERNAL_ERROR` 回调 `onError` 后返回，
 * 再查 `timeoutMs` 截止，到点以 `COOKIE_EXPIRED` 回调 `onError` 后返回（`inFlight` 两样都不查）；回调抛出的异常原样外抛；
 * 脚本跑完不出终态就正常返回，对应 `watch()` 不经任何回调直接返回。
 */

/** `buildAmagiRequestConfig()` 的替身返回值，只用来认实参真的到位 */
const requestConfig = vi.hoisted(() => ({ timeout: 15_000 }))

// 裸 Proxy 承载不了调用断言（每次属性访问都是一个新 vi.fn()），逐个列具名替身
const doubles = vi.hoisted(() => ({
  getAmagiClient: vi.fn(),
  buildAmagiRequestConfig: vi.fn(),
  Render: vi.fn(),
  mkdir: vi.fn(),
  modifyPro: vi.fn(),
  saveBilibiliCredentialsIfCurrent: vi.fn(),
  readCookie: vi.fn(),
  readRefreshToken: vi.fn(),
  writeFileSync: vi.fn(),
  toDataURL: vi.fn()
}))

/** 续期读的两项配置，由各用例改写 */
const stored = vi.hoisted(() => ({ cookie: '', refreshToken: '' }))

// 只能从这里拦：getAmagiClient 走 loadAmagiModule 的 createRequire，mock '@ikenxuan/amagi' 拦不住它
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  getAmagiClient: doubles.getAmagiClient,
  buildAmagiRequestConfig: doubles.buildAmagiRequestConfig
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    ModifyPro: doubles.modifyPro,
    saveBilibiliCredentialsIfCurrent: doubles.saveBilibiliCredentialsIfCurrent,
    get cookies () {
      doubles.readCookie()
      return { douyin: '', bilibili: stored.cookie, kuaishou: '', xiaohongshu: '' }
    },
    get bilibiliRefreshToken () {
      doubles.readRefreshToken()
      return stored.refreshToken
    }
  }
}))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { default: '/tmp/kkk' },
    mkdir: doubles.mkdir
  }
}))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: doubles.Render }))

vi.mock('qrcode', () => ({ toDataURL: doubles.toDataURL }))

vi.mock('node:fs', () => ({
  default: { writeFileSync: doubles.writeFileSync }
}))

globalThis.logger = {
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
} as unknown as typeof logger

const { bilibiliLogin, bilibiliRefreshLogin } = await import('../../src/module/platform/bilibili/login')

/** 占位凭证，只有形状像 B站 cookie */
const COOKIE = 'SESSDATA=placeholder; bili_jct=placeholder'

/** 占位续期令牌 */
const REFRESH_TOKEN = 'rt-placeholder'

/** 续期成功时 amagi 换回来的那组新凭证，同样是占位值 */
const RENEWED = { cookie: 'SESSDATA=renewed-placeholder; bili_jct=renewed-placeholder', refreshToken: 'rt-renewed-placeholder' }

const CONFLICT_REPLY = '本次续期结果未写入，保留了期间更新的凭据。本次请求使用的旧续期令牌可能已失效；如后续续期失败，请重新扫码登录。'
const runtimeKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')

const resetRuntime = (): void => {
  delete (globalThis as Record<PropertyKey, unknown>)[runtimeKey]
}

/** 引擎给出的失败详情，`{ code, message }` 就是源码用到的全部 */
interface SessionError { code: string, message: string }

/** 会话状态。只声明源码在 onState 里认的那几个 phase */
type SessionState = { phase: 'expired' } | { phase: 'rejected' } | { phase: 'failed', error: SessionError }

/** watch() 的入参，只声明本文件会驱动的回调 */
interface WatchOptions {
  signal?: AbortSignal
  timeoutMs?: number
  minIntervalMs?: number
  onQrcode?: (qrcode: { content: string, expiresInSec: number }) => Promise<void>
  onScanned?: () => Promise<void>
  onSuccess?: (credential: { cookie: string, raw: unknown }) => void
  onError?: (error: SessionError) => void
  onState?: (state: SessionState) => void
}
/**
 * 一条脚本指令，对应引擎在某一轮轮询里做的一件事。`advance` 拨替身时钟并触发已到点的定时器，
 * `hold` 用真实时钟停 `ms` 毫秒、被叫停就提前结束，`gate` 停到 `release` 兑现，
 * `inFlight` 是叫停前就已发出的那一轮：不查 signal 与截止，照样派发里面那一步（引擎在 pollOnce 返回后不再查 signal）
 */
type Step = { kind: 'qrcode', expiresInSec?: number } | { kind: 'scanned' } | { kind: 'state', state: SessionState } | { kind: 'success', cookie: string, raw?: unknown } | { kind: 'error', error: SessionError } | { kind: 'timeout' } | { kind: 'throw', error: Error } | { kind: 'advance', ms: number } | { kind: 'inFlight', step: Step } | { kind: 'gate', release: Promise<void> } | { kind: 'hold', ms: number }

/** 引擎到 timeoutMs 截止时报的错，文案照 amagi 7.0.0-beta.10 原文 */
const DEADLINE_ERROR: SessionError = { code: 'COOKIE_EXPIRED', message: '二维码已过期，请重新开始' }

/** 先抓住真的 setTimeout：替身要靠它继续排真实定时器，源码结束时的 clearTimeout 才有真句柄可清 */
const realSetTimeout = globalThis.setTimeout

/** 同上，clearTimeout 的 spy 记完账还得真的清掉 */
const realClearTimeout = globalThis.clearTimeout

/** 固定的起始墙钟 */
const T0 = 1_700_000_000_000

/** Date.now() 的替身时钟：start() 一开始钉到 T0，只由 advance 步与用例自己推进 */
let now = T0

/** 源码排过的一个定时器；`armedAt` 是替身时钟上的武装时刻，`advance` 按它判到没到点 */
interface ArmedTimer {
  ms: number
  armedAt: number
  handle: ReturnType<typeof setTimeout>
  cleared: boolean
  fired: boolean
  fire: () => void
}

/** 源码每排一个定时器就在这里留一条记录。本套用例里 IO 全是替身，只有源码会排定时器 */
const timers: ArmedTimer[] = []

/** 最后一个被排上的定时器 */
const lastTimer = (): ArmedTimer => {
  const armed = timers[timers.length - 1]
  if (!armed) throw new Error('expected the source to arm a timeout window')
  return armed
}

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

/**
 * 脚本化的会话引擎替身
 * @param script 引擎依次要做的事
 */
const createClientDouble = (script: Step[]) => {
  /** 真正执行到的步骤，用来认终态之后不再继续轮询 */
  const executed: Step['kind'][] = []
  let watchOptions: WatchOptions | undefined
  let returned = false

  const watch = async (options: WatchOptions): Promise<void> => {
    watchOptions = options
    // 引擎在 onQrcode 之前就算好截止时刻，290 秒从发起登录起算
    const deadline = now + (options.timeoutMs ?? Infinity)
    const runStep = async (step: Step): Promise<void> => {
      executed.push(step.kind)
      switch (step.kind) {
        case 'qrcode':
          await options.onQrcode?.({ content: 'https://account.example/h5/qr?qrcode_key=k', expiresInSec: step.expiresInSec ?? 180 })
          break
        case 'scanned':
          await options.onScanned?.()
          break
        case 'state':
          options.onState?.(step.state)
          break
        case 'success':
          options.onSuccess?.({ cookie: step.cookie, raw: step.raw })
          break
        case 'error':
          options.onError?.(step.error)
          break
        case 'timeout':
          lastTimer().fire()
          break
        case 'throw':
          throw step.error
        case 'advance': {
          now += step.ms
          for (const armed of timers) {
            if (!armed.cleared && !armed.fired && armed.armedAt + armed.ms <= now) armed.fire()
          }
          break
        }
        case 'inFlight':
          await runStep(step.step)
          break
        case 'gate':
          await step.release
          break
        case 'hold': {
          const { ms } = step
          const started = performance.now()
          await waitUntil(() => options.signal?.aborted === true || performance.now() - started > ms)
          break
        }
      }
    }
    try {
      for (const step of script) {
        if (step.kind !== 'inFlight') {
          if (options.signal?.aborted) {
            options.onError?.({ code: 'INTERNAL_ERROR', message: '登录会话已取消' })
            return
          }
          // 引擎只在轮首查截止，截止这条走 onError、不派发后面的步骤
          if (now >= deadline) {
            options.onError?.(DEADLINE_ERROR)
            return
          }
        }
        await runStep(step)
      }
    } finally {
      returned = true
    }
  }

  const qrcode = vi.fn((_config: unknown) => ({ watch }))
  const refreshCredential: Mock = vi.fn()

  return {
    qrcode,
    refreshCredential,
    executed,
    bilibili: { login: { qrcode }, refreshCredential },
    get watchOptions (): WatchOptions | undefined {
      return watchOptions
    },
    /** watch() 已经返回或抛出 */
    get returned (): boolean {
      return returned
    }
  }
}

/**
 * 回复与撤回都记账的事件替身
 * @param recallGate 给了就让每次 recallMsg 记账后等它放行才返回，用来卡住撤回
 */
const createEvent = (recallGate?: Promise<void>) => {
  const replies: unknown[] = []
  const recalled: unknown[] = []
  let nextId = 0
  return {
    replies,
    recalled,
    reply: vi.fn().mockImplementation(async (message: unknown) => {
      replies.push(message)
      nextId++
      return { message_id: `msg-${nextId}` }
    }),
    bot: {
      recallMsg: vi.fn(async (_event: unknown, id: unknown) => {
        recalled.push(id)
        if (recallGate) await recallGate
      })
    }
  }
}

type LoginEventDouble = ReturnType<typeof createEvent>

/** 把所有文本回复拼成一段，用来做包含断言 */
const said = (event: LoginEventDouble): string =>
  event.replies.filter(item => typeof item === 'string').join('\n')

/**
 * 发起一次扫码登录但不等它结束，要中途观察撤回或卡住某一步时用
 * @param script 引擎替身依次要做的事
 * @param event 事件替身，要卡住 recallMsg 时由用例自己造
 */
const start = (script: Step[], event = createEvent()) => {
  now = T0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const client = createClientDouble(script)
  doubles.getAmagiClient.mockReturnValue(client)
  const done = bilibiliLogin(event)
  return { done, event, client }
}

/**
 * 按脚本跑一次扫码登录
 * @param script 引擎替身依次要做的事
 */
const runLogin = async (script: Step[]) => {
  const { done, event, client } = start(script)
  await done
  return { event, client }
}

/**
 * 跑一次续期
 * @param outcome `refreshCredential` 的替身实现
 */
const runRefresh = async (outcome: () => Promise<unknown>) => {
  const client = createClientDouble([])
  client.refreshCredential.mockImplementation(outcome)
  doubles.getAmagiClient.mockReturnValue(client)
  const event = createEvent()
  await bilibiliRefreshLogin(event)
  return { event, client }
}

beforeEach(() => {
  resetRuntime()
  vi.clearAllMocks()
  timers.length = 0
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms) => {
    const handle = realSetTimeout(fn, ms)
    const armed: ArmedTimer = {
      ms: ms ?? 0,
      armedAt: now,
      handle,
      cleared: false,
      fired: false,
      fire: () => {
        armed.fired = true
        fn()
      }
    }
    timers.push(armed)
    return handle
  })
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(handle => {
    const armed = timers.find(entry => entry.handle === handle)
    if (armed) armed.cleared = true
    realClearTimeout(handle)
  })
  doubles.buildAmagiRequestConfig.mockReturnValue(requestConfig)
  doubles.Render.mockResolvedValue([{ file: 'base64://qrcode-png' }])
  doubles.toDataURL.mockResolvedValue('data:image/png;base64,AAAA')
  // ModifyPro 返回写入成功与否；留 undefined 会让落盘失败那条分支误判
  doubles.modifyPro.mockReset().mockImplementation((_name: string, value: { bilibili: string, bilibiliRefreshToken: string }) => {
    stored.cookie = value.bilibili
    stored.refreshToken = value.bilibiliRefreshToken
    return true
  })
  doubles.saveBilibiliCredentialsIfCurrent.mockReset().mockImplementation((
    expected: { bilibili: string, bilibiliRefreshToken: string },
    next: { bilibili: string, bilibiliRefreshToken: string }
  ) => {
    if (stored.cookie.trim() !== expected.bilibili.trim() || stored.refreshToken.trim() !== expected.bilibiliRefreshToken.trim()) return 'conflict'
    stored.cookie = next.bilibili
    stored.refreshToken = next.bilibiliRefreshToken
    return 'written'
  })
  stored.cookie = COOKIE
  stored.refreshToken = REFRESH_TOKEN
})

afterEach(() => {
  resetRuntime()
  vi.restoreAllMocks()
})
describe('等待窗口', () => {
  it('B站二维码 180 秒的 TTL 按撤回决策线截到 110 秒，海报印的也是 110 秒', async () => {
    await runLogin([{ kind: 'qrcode', expiresInSec: 180 }])

    expect(timers[0]?.ms).toBe(110_000)
    expect(doubles.Render).toHaveBeenCalledWith('bilibili/qrcodeImg', {
      share_url: 'https://account.example/h5/qr?qrcode_key=k',
      avatarUrl: undefined,
      expiresHint: '此二维码 110 秒内有效，请及时扫码登录。'
    })
  })

  it('交给引擎的 timeoutMs 就是确认阶段的总上限，中止由本仓的 signal 控', async () => {
    const { client } = await runLogin([{ kind: 'qrcode' }])

    expect(client.qrcode).toHaveBeenCalledWith(requestConfig)
    expect(client.watchOptions?.timeoutMs).toBe(290_000)
    expect(client.watchOptions?.minIntervalMs).toBe(3000)
    expect(client.watchOptions?.signal).toBeInstanceOf(AbortSignal)
  })

  it('扫码前超时：提示二维码失效，撤回免责声明与二维码，不再继续轮询', async () => {
    const { event, client } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'timeout' },
      { kind: 'scanned' }
    ])

    expect(said(event)).toContain('登录超时！二维码已失效！')
    // abort 之后引擎还会以 INTERNAL_ERROR 回调一次 onError，它不能盖掉已经落定的超时结论
    expect(said(event)).not.toContain('登录过程中发生错误')
    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
    expect(client.executed).toEqual(['qrcode', 'timeout'])
  })

  it('扫码提示只发一次、二维码先撤，扫码后不另设定时器，引擎到总上限按确认超时收口', async () => {
    const { event } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'scanned' },
      { kind: 'scanned' },
      { kind: 'error', error: DEADLINE_ERROR }
    ])

    expect(timers).toHaveLength(1)
    expect(event.replies.filter(item => item === '二维码已扫码，未确认')).toHaveLength(1)
    expect(said(event)).toContain('等待手机确认超时，登录已取消')
    expect(said(event)).not.toContain('登录超时！二维码已失效！')
    // 扫码当下只撤二维码（msg-2），免责声明（msg-1）与扫码提示（msg-3）留到收尾
    expect(event.recalled).toEqual(['msg-2', 'msg-1', 'msg-3'])
  })

  it('watch() 不经任何回调直接返回时按二维码失效收口', async () => {
    const { event } = await runLogin([{ kind: 'qrcode' }])

    // 整句比对：「二维码已失效」也是扫码前超时那句的子串
    expect(event.replies).toContain('二维码已失效')
    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
  })
})
describe('扫码登录凭证落盘', () => {
  it('确认登录后 cookie 与 refresh_token 一次写进 cookies.yaml', async () => {
    const { event } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'success', cookie: ` ${COOKIE} `, raw: { data: { refresh_token: ` ${REFRESH_TOKEN} ` } } }
    ])

    expect(doubles.modifyPro).toHaveBeenCalledTimes(1)
    expect(doubles.modifyPro).toHaveBeenCalledWith('cookies', { bilibili: COOKIE, bilibiliRefreshToken: REFRESH_TOKEN })
    expect(said(event)).toContain('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
    expect(vi.mocked(globalThis.logger.warn)).not.toHaveBeenCalled()
  })

  it('响应里没有 refresh_token 时写空串并告警，不让旧令牌和新 cookie 凑成一组', async () => {
    const { event } = await runLogin([{ kind: 'qrcode' }, { kind: 'success', cookie: COOKIE, raw: { data: {} } }])

    expect(doubles.modifyPro).toHaveBeenCalledWith('cookies', { bilibili: COOKIE, bilibiliRefreshToken: '' })
    expect(vi.mocked(globalThis.logger.warn)).toHaveBeenCalledWith('[B站登录] 本次登录未返回 refresh_token，后续无法续期，只能重新扫码')
    expect(said(event)).toContain('登录成功')
  })

  it('写入 cookies.yaml 失败时如实告知，不报登录成功', async () => {
    doubles.modifyPro.mockReturnValue(false)

    const { event } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'success', cookie: COOKIE, raw: { data: { refresh_token: REFRESH_TOKEN } } }
    ])

    expect(said(event)).toContain('凭证写入 cookies.yaml 失败')
    expect(said(event)).not.toContain('登录成功')
    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('[B站登录] 登录凭证写入 cookies.yaml 失败，本次登录态未保存')
    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
  })

  it('已确认但没拿到登录凭证时不写 cookies.yaml', async () => {
    const { event } = await runLogin([{ kind: 'qrcode' }, { kind: 'success', cookie: '  ' }])

    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(said(event)).toContain('cookies.yaml 未改动')
  })
})
describe('扫码登录的失败与中断', () => {
  it('轮询出错时错误详情只进 kkkLogger，不走 console.error', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failure: SessionError = { code: 'NETWORK_ERROR', message: '连接被重置' }

    const { event } = await runLogin([{ kind: 'qrcode' }, { kind: 'error', error: failure }])

    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('轮询二维码状态时发生错误:', failure)
    expect(consoleError).not.toHaveBeenCalled()
    expect(said(event)).toContain('登录过程中发生错误，请重试')
    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
  })

  it('watch() 自己抛异常时走同一条错误收口', async () => {
    const thrown = new Error('socket hang up')

    const { event } = await runLogin([{ kind: 'qrcode' }, { kind: 'throw', error: thrown }])

    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('轮询二维码状态时发生错误:', thrown)
    expect(said(event)).toContain('登录过程中发生错误，请重试')
  })

  it('手机端取消与二维码失效各给各的提示，并且不再继续轮询', async () => {
    const rejected = await runLogin([
      { kind: 'qrcode' },
      { kind: 'state', state: { phase: 'rejected' } },
      { kind: 'success', cookie: COOKIE }
    ])
    expect(said(rejected.event)).toContain('已在手机端取消登录')
    expect(rejected.client.executed).toEqual(['qrcode', 'state'])

    const expired = await runLogin([{ kind: 'qrcode' }, { kind: 'state', state: { phase: 'expired' } }])
    expect(expired.event.replies).toContain('二维码已失效')
    expect(doubles.modifyPro).not.toHaveBeenCalled()
  })
})
describe('290 秒总上限', () => {
  it('扫码早、确认慢：总上限内确认照样登录成功', async () => {
    const { event } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'advance', ms: 10_000 },
      { kind: 'scanned' },
      { kind: 'advance', ms: 230_000 },
      { kind: 'success', cookie: COOKIE, raw: { data: { refresh_token: REFRESH_TOKEN } } }
    ])

    expect(event.replies.at(-1)).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(doubles.modifyPro).toHaveBeenCalledTimes(1)
    expect(timers).toHaveLength(1)
    // 扫码当下撤掉二维码 msg-2；免责声明 msg-1 与扫码提示 msg-3 到 T0+240 已过 110 秒决策线，静默不撤
    expect(event.recalled).toEqual(['msg-2'])
  })

  it('扫码晚、从发起起算第 289 秒确认：仍在总上限内', async () => {
    const { event, client } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'advance', ms: 105_000 },
      { kind: 'scanned' },
      { kind: 'advance', ms: 184_000 },
      { kind: 'success', cookie: COOKIE, raw: { data: { refresh_token: REFRESH_TOKEN } } }
    ])

    expect(event.replies.at(-1)).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(client.executed).toContain('success')
  })

  it('扫码晚、过了总上限才轮到下一轮：按确认超时收口，不报流程出错', async () => {
    const { event, client } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'advance', ms: 105_000 },
      { kind: 'scanned' },
      { kind: 'advance', ms: 186_000 },
      { kind: 'success', cookie: COOKIE, raw: { data: { refresh_token: REFRESH_TOKEN } } }
    ])

    expect(event.replies.at(-1)).toBe('等待手机确认超时，登录已取消')
    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(client.executed).not.toContain('success')
    expect(vi.mocked(globalThis.logger.error)).not.toHaveBeenCalled()
  })

  it('没扫码时引擎报 COOKIE_EXPIRED 不换算成超时文案', async () => {
    const { event } = await runLogin([{ kind: 'qrcode' }, { kind: 'error', error: DEADLINE_ERROR }])

    expect(event.replies.at(-1)).toBe('登录过程中发生错误，请重试')
    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('轮询二维码状态时发生错误:', DEADLINE_ERROR)
  })

  it('扫码后真实时钟等过扫码窗口：扫码定时器已清，确认照样成功', async () => {
    // hold 比 1 秒的扫码窗口长 1 秒：定时器没被清掉时必在 hold 中途到点，不靠几百毫秒的时序差
    const { event } = await runLogin([
      { kind: 'qrcode', expiresInSec: 1 },
      { kind: 'scanned' },
      { kind: 'hold', ms: 2_000 },
      { kind: 'success', cookie: COOKIE, raw: { data: { refresh_token: REFRESH_TOKEN } } }
    ])

    expect(event.replies.at(-1)).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(event.replies).not.toContain('等待手机确认超时，登录已取消')
  })

  it('扫码后服务端报二维码过期：回二维码已失效，不算确认超时', async () => {
    const { event } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'scanned' },
      { kind: 'state', state: { phase: 'expired' } }
    ])

    // 整句比对：「二维码已失效」也是扫码前超时那句的子串
    expect(event.replies).toContain('二维码已失效')
    expect(said(event)).not.toContain('等待手机确认超时')
  })

  it.each([1, 60, 600, 0])('扫码定时器与海报上的秒数同源（expiresInSec=%i）', async expiresInSec => {
    await runLogin([{ kind: 'qrcode', expiresInSec }])

    const hint = String(doubles.Render.mock.calls[0]?.[1]?.expiresHint)
    const seconds = Number(/此二维码 (\d+) 秒内有效/.exec(hint)?.[1])
    expect(lastTimer().ms).toBe(seconds * 1000)
  })
})

describe('扫码窗口到点后的收口', () => {
  it('到点后在途那一轮带回登录成功：成功覆盖超时，照样落盘', async () => {
    const { event } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'timeout' },
      { kind: 'inFlight', step: { kind: 'success', cookie: COOKIE, raw: { data: { refresh_token: REFRESH_TOKEN } } } }
    ])

    expect(doubles.modifyPro).toHaveBeenCalledTimes(1)
    expect(doubles.modifyPro).toHaveBeenCalledWith('cookies', { bilibili: COOKIE, bilibiliRefreshToken: REFRESH_TOKEN })
    expect(event.replies.at(-1)).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(said(event)).not.toContain('登录超时')
    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
  })

  it('到点当场撤回二维码，不等在途的轮询返回', async () => {
    const release = Promise.withResolvers<void>()
    const { done, event, client } = start([
      { kind: 'qrcode' },
      { kind: 'timeout' },
      { kind: 'inFlight', step: { kind: 'gate', release: release.promise } }
    ])

    try {
      await waitUntil(() => client.executed.includes('gate'))
      expect(event.recalled).toEqual(['msg-1', 'msg-2'])
      expect(client.returned).toBe(false)

      release.resolve()
      await done
      expect(event.replies.at(-1)).toBe('登录超时！二维码已失效！')
    } finally {
      release.resolve()
      await done
    }
  })

  it('到点那次撤回完成之前不发结论', async () => {
    const gate = Promise.withResolvers<void>()
    const { done, event, client } = start([{ kind: 'qrcode' }, { kind: 'timeout' }], createEvent(gate.promise))

    try {
      await waitUntil(() => client.returned)
      expect(event.reply).toHaveBeenCalledTimes(2)

      gate.resolve()
      await done
      expect(event.reply).toHaveBeenCalledTimes(3)
      expect(event.replies.at(-1)).toBe('登录超时！二维码已失效！')
    } finally {
      gate.resolve()
      await done
    }
  })

  it('叫停后在途那一轮带回扫码：不提示未确认，仍按二维码失效收口', async () => {
    const { event } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'timeout' },
      { kind: 'inFlight', step: { kind: 'scanned' } }
    ])

    expect(event.replies).not.toContain('二维码已扫码，未确认')
    expect(timers).toHaveLength(1)
    expect(event.replies.at(-1)).toBe('登录超时！二维码已失效！')
  })

  it('叫停后在途那一轮带回出错：不盖掉超时结论', async () => {
    const { event } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'timeout' },
      { kind: 'inFlight', step: { kind: 'error', error: { code: 'NETWORK_ERROR', message: '连接被重置' } } }
    ])

    expect(event.replies.at(-1)).toBe('登录超时！二维码已失效！')
    expect(vi.mocked(globalThis.logger.error)).not.toHaveBeenCalled()
  })

  it('二维码图到点之后才发出：收尾那次撤回照样撤掉它', async () => {
    // 出图比扫码窗口慢：定时器在 Render 返回前到点，到点那次撤回时二维码还没登记
    doubles.Render.mockImplementation(async () => {
      lastTimer().fire()
      return [{ file: 'base64://qrcode-png' }]
    })

    const { event } = await runLogin([{ kind: 'qrcode' }, { kind: 'scanned' }])

    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
    expect(event.replies.at(-1)).toBe('登录超时！二维码已失效！')
  })
})

describe('撤回与结论的先后', () => {
  it('结论排在撤回之后发出', async () => {
    const { event } = await runLogin([{ kind: 'qrcode' }, { kind: 'error', error: { code: 'NETWORK_ERROR', message: '连接被重置' } }])

    const replyOrder = event.reply.mock.invocationCallOrder.at(-1) ?? 0
    const recallOrders = event.bot.recallMsg.mock.invocationCallOrder
    expect(recallOrders).toHaveLength(2)
    expect(replyOrder).toBeGreaterThan(Math.max(...recallOrders))
  })

  it('扫码定时器在出图与发送之前武装：出图耗时不让免责声明越过撤回决策线', async () => {
    // 出图拨 2 秒：定时器若挪到发送之后，到点时免责声明已发出 112 秒
    doubles.Render.mockImplementation(async () => {
      now += 2_000
      return [{ file: 'base64://qrcode-png' }]
    })

    const { event, client } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'advance', ms: 108_000 },
      { kind: 'advance', ms: 2_000 }
    ])

    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
    expect(client.executed).toEqual(['qrcode', 'advance'])
  })
})

describe('B站续期', () => {
  it('A4 / §6.1 迟到旧请求不得覆盖期间更新的 stored', async () => {
    const response = Promise.withResolvers<{ ok: true, credential: typeof RENEWED }>()
    const client = createClientDouble([])
    client.refreshCredential.mockReturnValue(response.promise)
    doubles.getAmagiClient.mockReturnValue(client)
    const event = createEvent()
    const done = bilibiliRefreshLogin(event)
    const laterCredentials = { cookie: 'SESSDATA=later-placeholder', refreshToken: 'rt-later-placeholder' }

    try {
      expect(client.refreshCredential).toHaveBeenCalledWith({ cookie: COOKIE, refreshToken: REFRESH_TOKEN }, requestConfig)
      Object.assign(stored, laterCredentials)
      response.resolve({ ok: true, credential: RENEWED })
      await done

      expect(stored).toMatchObject(laterCredentials)
      expect(doubles.saveBilibiliCredentialsIfCurrent).toHaveBeenCalledWith(
        { bilibili: COOKIE, bilibiliRefreshToken: REFRESH_TOKEN },
        { bilibili: RENEWED.cookie, bilibiliRefreshToken: RENEWED.refreshToken }
      )
      expect(event.reply).toHaveBeenCalledExactlyOnceWith(CONFLICT_REPLY, true)
      expect(said(event)).not.toContain('B站登录态已续期')
      expect(vi.mocked(globalThis.logger.mark)).not.toHaveBeenCalled()
    } finally {
      response.resolve({ ok: true, credential: RENEWED })
      await done
    }
  })

  it('拿当前 cookie 与 refresh_token 续期，新凭证整组一次写盘', async () => {
    const { event, client } = await runRefresh(async () => ({ ok: true, credential: RENEWED }))

    expect(client.refreshCredential).toHaveBeenCalledTimes(1)
    expect(client.refreshCredential).toHaveBeenCalledWith({ cookie: COOKIE, refreshToken: REFRESH_TOKEN }, requestConfig)
    expect(doubles.saveBilibiliCredentialsIfCurrent).toHaveBeenCalledExactlyOnceWith(
      { bilibili: COOKIE, bilibiliRefreshToken: REFRESH_TOKEN },
      { bilibili: RENEWED.cookie, bilibiliRefreshToken: RENEWED.refreshToken }
    )
    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(stored).toEqual(RENEWED)
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('B站登录态已续期，新的 cookie 与续期令牌已保存', true)
    expect(vi.mocked(globalThis.logger.mark)).toHaveBeenCalledExactlyOnceWith('[B站续期] 新 cookie 与 refresh_token 已保存')
  })

  it('没配 cookie 时不发请求，提示先扫码登录', async () => {
    stored.cookie = ''

    const { event, client } = await runRefresh(async () => ({ ok: true, credential: RENEWED }))

    expect(client.refreshCredential).not.toHaveBeenCalled()
    expect(doubles.saveBilibiliCredentialsIfCurrent).not.toHaveBeenCalled()
    expect(said(event)).toContain('请先执行 B站扫码登录')

    stored.cookie = COOKIE
    const retried = await runRefresh(async () => ({ ok: true, credential: RENEWED }))
    expect(retried.client.refreshCredential).toHaveBeenCalledTimes(1)
    expect(said(retried.event)).toContain('B站登录态已续期')
  })

  it('没有续期令牌时不发请求，提示重新扫码把令牌存下来', async () => {
    stored.refreshToken = ''

    const { event, client } = await runRefresh(async () => ({ ok: true, credential: RENEWED }))

    expect(client.refreshCredential).not.toHaveBeenCalled()
    expect(doubles.saveBilibiliCredentialsIfCurrent).not.toHaveBeenCalled()
    expect(said(event)).toContain('没有可用的续期令牌')

    stored.refreshToken = REFRESH_TOKEN
    const retried = await runRefresh(async () => ({ ok: true, credential: RENEWED }))
    expect(retried.client.refreshCredential).toHaveBeenCalledTimes(1)
    expect(said(retried.event)).toContain('B站登录态已续期')
  })

  it('服务端拒绝续期时不动配置，把原因告诉用户', async () => {
    const { event } = await runRefresh(async () => ({
      ok: false,
      error: { kind: 'auth', code: 'COOKIE_EXPIRED', message: '账号未登录' }
    }))

    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(doubles.saveBilibiliCredentialsIfCurrent).not.toHaveBeenCalled()
    expect(said(event)).toContain('B站登录态续期失败：账号未登录')
    expect(vi.mocked(globalThis.logger.warn)).toHaveBeenCalledWith('[B站续期] 失败：kind=auth code=COOKIE_EXPIRED 账号未登录')
  })

  it('续期成功但写盘失败时说明旧令牌已作废，不报续期成功', async () => {
    doubles.saveBilibiliCredentialsIfCurrent.mockReturnValueOnce('failed')

    const { event } = await runRefresh(async () => ({ ok: true, credential: RENEWED }))

    expect(said(event)).toContain('旧令牌已被服务端作废')
    expect(said(event)).not.toContain('B站登录态已续期')
    expect(event.replies).not.toContain(CONFLICT_REPLY)
    expect(stored).toEqual({ cookie: COOKIE, refreshToken: REFRESH_TOKEN })
    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('[B站续期] 新凭证写入 cookies.yaml 失败')

    const retried = await runRefresh(async () => ({ ok: true, credential: RENEWED }))
    expect(retried.client.refreshCredential).toHaveBeenCalledTimes(1)
    expect(said(retried.event)).toContain('B站登录态已续期')
  })

  it('续期请求抛异常时兜住，提示重试且不动配置', async () => {
    const thrown = new Error('socket hang up')

    const { event } = await runRefresh(async () => {
      throw thrown
    })

    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(doubles.saveBilibiliCredentialsIfCurrent).not.toHaveBeenCalled()
    expect(said(event)).toContain('续期过程中发生错误，请重试')
    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('[B站续期] 续期流程出错', thrown)
  })

  it.each([
    { name: '原凭据不变', cookie: COOKIE, refreshToken: REFRESH_TOKEN },
    { name: '期间换了两键', cookie: 'SESSDATA=later-placeholder', refreshToken: 'rt-later-placeholder' },
    { name: '期间清空两键', cookie: '', refreshToken: '' }
  ])('A3 / 同代在途时 $name，后来调用只报忙、不读配置、不发请求', async laterCredentials => {
    const response = Promise.withResolvers<{ ok: true, credential: typeof RENEWED }>()
    const client = createClientDouble([])
    client.refreshCredential.mockResolvedValue({ ok: true, credential: RENEWED }).mockReturnValueOnce(response.promise)
    doubles.getAmagiClient.mockReturnValue(client)
    const event = createEvent()
    const done = bilibiliRefreshLogin(event)
    const pending = [done]

    try {
      expect(client.refreshCredential).toHaveBeenCalledTimes(1)
      Object.assign(stored, { cookie: laterCredentials.cookie, refreshToken: laterCredentials.refreshToken })
      doubles.readCookie.mockClear()
      doubles.readRefreshToken.mockClear()
      const busyEvent = createEvent()
      const busy = bilibiliRefreshLogin(busyEvent)
      pending.push(busy)
      await busy

      expect(client.refreshCredential).toHaveBeenCalledTimes(1)
      expect(busyEvent.reply).toHaveBeenCalledExactlyOnceWith('正在续期', true)
      const anotherBusyEvent = createEvent()
      const anotherBusy = bilibiliRefreshLogin(anotherBusyEvent)
      pending.push(anotherBusy)
      await anotherBusy
      expect(client.refreshCredential).toHaveBeenCalledTimes(1)
      expect(anotherBusyEvent.reply).toHaveBeenCalledExactlyOnceWith('正在续期', true)
      expect(doubles.readCookie).not.toHaveBeenCalled()
      expect(doubles.readRefreshToken).not.toHaveBeenCalled()
      expect(doubles.saveBilibiliCredentialsIfCurrent).not.toHaveBeenCalled()

      response.resolve({ ok: true, credential: RENEWED })
      await done
      expect(client.refreshCredential).toHaveBeenCalledTimes(1)
    } finally {
      response.resolve({ ok: true, credential: RENEWED })
      await Promise.allSettled(pending)
    }
  })

  it.each([
    { name: '只改 cookie', cookie: 'SESSDATA=later-placeholder', refreshToken: REFRESH_TOKEN },
    { name: '只改令牌', cookie: COOKIE, refreshToken: 'rt-later-placeholder' },
    { name: '改两键', cookie: 'SESSDATA=later-placeholder', refreshToken: 'rt-later-placeholder' },
    { name: '清 cookie', cookie: '', refreshToken: REFRESH_TOKEN },
    { name: '清令牌', cookie: COOKIE, refreshToken: '' }
  ])('A4 / $name 后旧请求成功，保留后来值并逐字提示冲突', async ({ cookie, refreshToken }) => {
    const response = Promise.withResolvers<{ ok: true, credential: typeof RENEWED }>()
    const client = createClientDouble([])
    client.refreshCredential.mockReturnValue(response.promise)
    doubles.getAmagiClient.mockReturnValue(client)
    const event = createEvent()
    const done = bilibiliRefreshLogin(event)
    const laterCredentials = { cookie, refreshToken }

    try {
      expect(client.refreshCredential).toHaveBeenCalledWith({ cookie: COOKIE, refreshToken: REFRESH_TOKEN }, requestConfig)
      Object.assign(stored, laterCredentials)
      response.resolve({ ok: true, credential: RENEWED })
      await done

      expect(stored).toEqual(laterCredentials)
      expect(doubles.saveBilibiliCredentialsIfCurrent).toHaveBeenCalledExactlyOnceWith(
        { bilibili: COOKIE, bilibiliRefreshToken: REFRESH_TOKEN },
        { bilibili: RENEWED.cookie, bilibiliRefreshToken: RENEWED.refreshToken }
      )
      expect(doubles.modifyPro).not.toHaveBeenCalled()
      expect(event.reply).toHaveBeenCalledExactlyOnceWith(CONFLICT_REPLY, true)
      expect(vi.mocked(globalThis.logger.mark)).not.toHaveBeenCalled()
      expect(client.refreshCredential).toHaveBeenCalledTimes(1)
      const levels = ['info', 'mark', 'warn', 'error', 'debug'] as const
      const visible = JSON.stringify({
        replies: event.replies,
        logs: levels.flatMap(level => vi.mocked(globalThis.logger[level]).mock.calls)
      })
      for (const secret of [COOKIE, REFRESH_TOKEN, RENEWED.cookie, RENEWED.refreshToken, 'SESSDATA=later-placeholder', 'rt-later-placeholder']) {
        expect(visible).not.toContain(secret)
      }
    } finally {
      response.resolve({ ok: true, credential: RENEWED })
      await done
    }
  })

  it.each(['同值重登', '首尾空白', 'ABA 恢复原值'])('A4 / 接受的按值边界：%s 不拒写', async scenario => {
    const response = Promise.withResolvers<{ ok: true, credential: typeof RENEWED }>()
    const client = createClientDouble([])
    client.refreshCredential.mockReturnValue(response.promise)
    doubles.getAmagiClient.mockReturnValue(client)
    const event = createEvent()
    const done = bilibiliRefreshLogin(event)

    try {
      expect(client.refreshCredential).toHaveBeenCalledWith({ cookie: COOKIE, refreshToken: REFRESH_TOKEN }, requestConfig)
      if (scenario === 'ABA 恢复原值') Object.assign(stored, RENEWED)
      Object.assign(stored, scenario === '首尾空白'
        ? { cookie: ` ${COOKIE} `, refreshToken: ` ${REFRESH_TOKEN} ` }
        : { cookie: COOKIE, refreshToken: REFRESH_TOKEN })
      response.resolve({ ok: true, credential: RENEWED })
      await done

      expect(stored).toEqual(RENEWED)
      expect(doubles.saveBilibiliCredentialsIfCurrent).toHaveBeenCalledExactlyOnceWith(
        { bilibili: COOKIE, bilibiliRefreshToken: REFRESH_TOKEN },
        { bilibili: RENEWED.cookie, bilibiliRefreshToken: RENEWED.refreshToken }
      )
      expect(event.replies).not.toContain(CONFLICT_REPLY)
      expect(said(event)).toContain('B站登录态已续期')
    } finally {
      response.resolve({ ok: true, credential: RENEWED })
      await done
    }
  })

  it.each(['成功', '业务拒绝', '同步抛错', 'Promise 拒绝', '本地 failed', '保存抛错'])(
    'A5 / %s 路径结束后，下一次显式调用可以发新请求',
    async scenario => {
      const thrown = new Error('synthetic refresh failure')
      if (scenario === '本地 failed') doubles.saveBilibiliCredentialsIfCurrent.mockReturnValueOnce('failed')
      if (scenario === '保存抛错') doubles.saveBilibiliCredentialsIfCurrent.mockImplementationOnce(() => { throw thrown })
      const { event, client } = await runRefresh(() => {
        if (scenario === '同步抛错') throw thrown
        if (scenario === 'Promise 拒绝') return Promise.reject(thrown)
        if (scenario === '业务拒绝') {
          return Promise.resolve({ ok: false, error: { kind: 'auth', code: 'COOKIE_EXPIRED', message: '账号未登录' } })
        }
        return Promise.resolve({ ok: true, credential: RENEWED })
      })

      expect(client.refreshCredential).toHaveBeenCalledTimes(1)
      if (scenario === '成功') {
        expect(said(event)).toContain('B站登录态已续期')
      } else if (scenario === '业务拒绝') {
        expect(said(event)).toContain('B站登录态续期失败：账号未登录')
        expect(vi.mocked(globalThis.logger.warn)).toHaveBeenCalledWith('[B站续期] 失败：kind=auth code=COOKIE_EXPIRED 账号未登录')
        expect(doubles.saveBilibiliCredentialsIfCurrent).not.toHaveBeenCalled()
      } else if (scenario === '本地 failed') {
        expect(said(event)).toContain('旧令牌已被服务端作废')
        expect(event.replies).not.toContain(CONFLICT_REPLY)
        expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('[B站续期] 新凭证写入 cookies.yaml 失败')
      } else {
        expect(event.reply).toHaveBeenCalledWith('续期过程中发生错误，请重试', true)
        expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('[B站续期] 续期流程出错', thrown)
      }
      if (scenario !== '成功') expect(stored).toEqual({ cookie: COOKIE, refreshToken: REFRESH_TOKEN })

      const retried = await runRefresh(async () => ({ ok: true, credential: RENEWED }))
      expect(retried.client.refreshCredential).toHaveBeenCalledTimes(1)
      expect(said(retried.event)).toContain('B站登录态已续期')
    }
  )

  it.each([
    { result: 'written', catchThrows: false },
    { result: 'written', catchThrows: true },
    { result: 'conflict', catchThrows: false },
    { result: 'conflict', catchThrows: true },
    { result: 'failed', catchThrows: false },
    { result: 'failed', catchThrows: true }
  ])('A6 / $result 反馈抛错，catch 再抛=$catchThrows，仍释放占用', async ({ result, catchThrows }) => {
    const feedbackError = new Error('synthetic feedback failure')
    const catchError = new Error('synthetic catch feedback failure')
    if (result === 'failed') doubles.saveBilibiliCredentialsIfCurrent.mockReturnValueOnce('failed')
    const client = createClientDouble([])
    client.refreshCredential.mockImplementation(async () => {
      if (result === 'conflict') stored.refreshToken = 'rt-later-placeholder'
      return { ok: true, credential: RENEWED }
    })
    doubles.getAmagiClient.mockReturnValue(client)
    const event = createEvent()
    event.reply.mockRejectedValueOnce(feedbackError)
    if (catchThrows) event.reply.mockRejectedValueOnce(catchError)
    const settled = bilibiliRefreshLogin(event).then(() => undefined, error => error)

    expect(await settled).toBe(catchThrows ? catchError : undefined)
    expect(client.refreshCredential).toHaveBeenCalledTimes(1)
    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('[B站续期] 续期流程出错', feedbackError)
    expect(event.reply).toHaveBeenNthCalledWith(2, '续期过程中发生错误，请重试', true)
    if (result === 'conflict') expect(event.reply).toHaveBeenNthCalledWith(1, CONFLICT_REPLY, true)
    if (result === 'failed') expect(String(event.reply.mock.calls[0]?.[0])).toContain('旧令牌已被服务端作废')
    if (result === 'written') expect(String(event.reply.mock.calls[0]?.[0])).toContain('B站登录态已续期')

    const retried = await runRefresh(async () => ({ ok: true, credential: RENEWED }))
    expect(retried.client.refreshCredential).toHaveBeenCalledTimes(1)
    expect(said(retried.event)).toContain('B站登录态已续期')
    const levels = ['info', 'mark', 'warn', 'error', 'debug'] as const
    const visible = JSON.stringify({
      replies: event.reply.mock.calls,
      logs: levels.flatMap(level => vi.mocked(globalThis.logger[level]).mock.calls)
    })
    for (const secret of [COOKIE, REFRESH_TOKEN, RENEWED.cookie, RENEWED.refreshToken, 'rt-later-placeholder']) {
      expect(visible).not.toContain(secret)
    }
  })

  it.each(['written', 'conflict', 'failed'])('A6 / %s 反馈仍在等待时，后来调用继续忙', async result => {
    const entered = Promise.withResolvers<void>()
    const feedback = Promise.withResolvers<void>()
    if (result === 'failed') doubles.saveBilibiliCredentialsIfCurrent.mockReturnValueOnce('failed')
    const client = createClientDouble([])
    client.refreshCredential.mockImplementation(async () => {
      if (result === 'conflict') stored.refreshToken = 'rt-later-placeholder'
      return { ok: true, credential: RENEWED }
    })
    doubles.getAmagiClient.mockReturnValue(client)
    const event = createEvent()
    event.reply.mockImplementationOnce(async (message: unknown) => {
      event.replies.push(message)
      entered.resolve()
      await feedback.promise
      return { message_id: 'pending-feedback' }
    })
    const done = bilibiliRefreshLogin(event)
    const pending = [done]

    try {
      await entered.promise
      const busyEvent = createEvent()
      const busy = bilibiliRefreshLogin(busyEvent)
      pending.push(busy)
      await busy
      expect(client.refreshCredential).toHaveBeenCalledTimes(1)
      expect(busyEvent.reply).toHaveBeenCalledExactlyOnceWith('正在续期', true)

      feedback.resolve()
      await done
      expect(client.refreshCredential).toHaveBeenCalledTimes(1)
      await bilibiliRefreshLogin(createEvent())
      expect(client.refreshCredential).toHaveBeenCalledTimes(2)
    } finally {
      entered.resolve()
      feedback.resolve()
      await Promise.allSettled(pending)
    }
  })

  it.each([false, true])('A7 / 实际 disposer 与模块重求值不释放在途占用，凭据改变=%s', async changed => {
    const oldRuntime = await import('@/module/hot-reload/runtime')
    const oldIndex = await import('@/module/hot-reload/index')
    const oldLogin = await import('@/module/platform/bilibili/login')
    const runtime = oldRuntime.getRuntime()
    const generation = runtime.generation
    const disposed = vi.fn()
    oldIndex.registerDisposer('test:bilibili-refresh', disposed)
    const response = Promise.withResolvers<{ ok: true, credential: typeof RENEWED }>()
    const client = createClientDouble([])
    client.refreshCredential.mockResolvedValue({ ok: true, credential: RENEWED }).mockReturnValueOnce(response.promise)
    doubles.getAmagiClient.mockReturnValue(client)
    const event = createEvent()
    const done = oldLogin.bilibiliRefreshLogin(event)
    const pending = [done]
    const laterCredentials = { cookie: 'SESSDATA=later-placeholder', refreshToken: 'rt-later-placeholder' }

    try {
      expect(client.refreshCredential).toHaveBeenCalledWith({ cookie: COOKIE, refreshToken: REFRESH_TOKEN }, requestConfig)
      await oldIndex.runDisposers()
      expect(disposed).toHaveBeenCalledTimes(1)
      runtime.generation++
      if (changed) Object.assign(stored, laterCredentials)
      vi.resetModules()
      const newRuntime = await import('@/module/hot-reload/runtime')
      const newIndex = await import('@/module/hot-reload/index')
      const newLogin = await import('@/module/platform/bilibili/login')
      expect(newRuntime.getRuntime).not.toBe(oldRuntime.getRuntime)
      expect(newIndex.runDisposers).not.toBe(oldIndex.runDisposers)
      expect(newLogin.bilibiliRefreshLogin).not.toBe(oldLogin.bilibiliRefreshLogin)
      expect(newRuntime.getRuntime()).toBe(runtime)
      expect(newIndex.currentGeneration()).toBe(generation + 1)

      const busyEvent = createEvent()
      const busy = newLogin.bilibiliRefreshLogin(busyEvent)
      pending.push(busy)
      await busy
      expect(client.refreshCredential).toHaveBeenCalledTimes(1)
      expect(busyEvent.reply).toHaveBeenCalledExactlyOnceWith('正在续期', true)
      expect(doubles.saveBilibiliCredentialsIfCurrent).not.toHaveBeenCalled()

      response.resolve({ ok: true, credential: RENEWED })
      await done
      expect(stored).toEqual(changed ? laterCredentials : RENEWED)
      expect(doubles.saveBilibiliCredentialsIfCurrent).toHaveBeenCalledExactlyOnceWith(
        { bilibili: COOKIE, bilibiliRefreshToken: REFRESH_TOKEN },
        { bilibili: RENEWED.cookie, bilibiliRefreshToken: RENEWED.refreshToken }
      )
      if (changed) expect(event.reply).toHaveBeenCalledExactlyOnceWith(CONFLICT_REPLY, true)
      else expect(said(event)).toContain('B站登录态已续期')
      expect(client.refreshCredential).toHaveBeenCalledTimes(1)

      const nextSnapshot = { ...stored }
      const nextEvent = createEvent()
      await newLogin.bilibiliRefreshLogin(nextEvent)
      expect(client.refreshCredential).toHaveBeenCalledTimes(2)
      expect(client.refreshCredential).toHaveBeenNthCalledWith(2, nextSnapshot, requestConfig)
      expect(said(nextEvent)).toContain('B站登录态已续期')
    } finally {
      response.resolve({ ok: true, credential: RENEWED })
      await Promise.allSettled(pending)
      vi.resetModules()
    }
  })
})

describe('凭证不进日志', () => {
  it('登录与续期打出的全部日志里都没有 cookie 与 refresh_token 原文', async () => {
    await runLogin([{ kind: 'qrcode' }, { kind: 'success', cookie: COOKIE, raw: { data: { refresh_token: REFRESH_TOKEN } } }])
    await runRefresh(async () => ({ ok: true, credential: RENEWED }))

    const levels = ['info', 'mark', 'warn', 'error', 'debug'] as const
    const logged = levels
      .flatMap(level => vi.mocked(globalThis.logger[level]).mock.calls)
      .map(call => call.map(arg => String(arg)).join(' '))
      .join('\n')
    for (const secret of [COOKIE, REFRESH_TOKEN, RENEWED.cookie, RENEWED.refreshToken]) {
      expect(logged).not.toContain(secret)
    }
  })
})
