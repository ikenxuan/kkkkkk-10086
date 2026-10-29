import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

/**
 * `platform/bilibili/login.ts` 的行为护栏。
 *
 * - **扫码前后是两段独立的等待窗口**。B站二维码 TTL 是 180 秒，等扫码那段按 110 秒撤回决策线截短，
 *   扫完换成确认时限；只靠引擎默认的 expiresAt，确认阶段会被一起掐掉，二维码也会在撤回窗口外才收尾。
 * - **cookie 与 refresh_token 一次写盘**。分两次写时第二次失败会留下新 cookie 配旧令牌，续期必然失败。
 * - **写盘失败如实告知**。`Config.ModifyPro` 返回 false 时报「登录成功」，用户下次解析仍是未登录态。
 * - **错误详情只进 kkkLogger**。直接写 `console.error` 会绕过宿主日志与错误卡片的日志采集。
 *
 * 引擎替身照 `watch()` 的实现抄三条语义：每步之间检查 `signal`，已中止就以 `INTERNAL_ERROR` 回调
 * `onError` 后返回；回调抛出的异常原样外抛；脚本跑完不出终态就正常返回（对应引擎走到兜底上限）。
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

vi.mock('../../src/module/utils/index', () => ({
  Config: {
    ModifyPro: doubles.modifyPro,
    get cookies () {
      return { douyin: '', bilibili: stored.cookie, kuaishou: '', xiaohongshu: '' }
    },
    get bilibiliRefreshToken () {
      return stored.refreshToken
    }
  },
  Common: {
    tempDri: { default: '/tmp/kkk' },
    mkdir: doubles.mkdir
  },
  Render: doubles.Render
}))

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

/** 引擎给出的失败详情，`{ code, message }` 就是源码用到的全部 */
interface SessionError { code: string, message: string }

/** 会话状态。只声明源码在 onState 里认的那几个 phase */
type SessionState =
  | { phase: 'expired' }
  | { phase: 'rejected' }
  | { phase: 'failed', error: SessionError }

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
/** 一条脚本指令，对应引擎在某一轮轮询里做的一件事 */
type Step =
  | { kind: 'qrcode', expiresInSec?: number }
  | { kind: 'scanned' }
  | { kind: 'state', state: SessionState }
  | { kind: 'success', cookie: string, raw?: unknown }
  | { kind: 'error', error: SessionError }
  | { kind: 'timeout' }
  | { kind: 'throw', error: Error }

/** 先抓住真的 setTimeout：替身要靠它继续排真实定时器，源码结束时的 clearTimeout 才有真句柄可清 */
const realSetTimeout = globalThis.setTimeout

/** 源码每排一段等待窗口就在这里留一条记录。本套用例里 IO 全是替身，只有源码会排定时器 */
const timers: Array<{ ms: number, fire: () => void }> = []

/** 最后一段被排上的窗口 */
const lastTimer = (): { ms: number, fire: () => void } => {
  const armed = timers[timers.length - 1]
  if (!armed) throw new Error('expected the source to arm a timeout window')
  return armed
}

/**
 * 脚本化的会话引擎替身
 * @param script 引擎依次要做的事
 */
const createClientDouble = (script: Step[]) => {
  /** 真正执行到的步骤，用来认终态之后不再继续轮询 */
  const executed: Step['kind'][] = []
  let watchOptions: WatchOptions | undefined

  const watch = async (options: WatchOptions): Promise<void> => {
    watchOptions = options
    for (const step of script) {
      if (options.signal?.aborted) {
        options.onError?.({ code: 'INTERNAL_ERROR', message: '登录会话已取消' })
        return
      }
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
      }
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
    }
  }
}

const createEvent = () => {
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
      })
    }
  }
}

type LoginEventDouble = ReturnType<typeof createEvent>

/** 把所有文本回复拼成一段，用来做包含断言 */
const said = (event: LoginEventDouble): string =>
  event.replies.filter(item => typeof item === 'string').join('\n')

/**
 * 按脚本跑一次扫码登录
 * @param script 引擎替身依次要做的事
 */
const runLogin = async (script: Step[]) => {
  const client = createClientDouble(script)
  doubles.getAmagiClient.mockReturnValue(client)
  const event = createEvent()
  await bilibiliLogin(event)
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
  vi.clearAllMocks()
  timers.length = 0
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms) => {
    timers.push({ ms: ms ?? 0, fire: () => fn() })
    return realSetTimeout(fn, ms)
  })
  doubles.buildAmagiRequestConfig.mockReturnValue(requestConfig)
  doubles.Render.mockResolvedValue([{ file: 'base64://qrcode-png' }])
  doubles.toDataURL.mockResolvedValue('data:image/png;base64,AAAA')
  // ModifyPro 返回写入成功与否；留 undefined 会让落盘失败那条分支误判
  doubles.modifyPro.mockReturnValue(true)
  stored.cookie = COOKIE
  stored.refreshToken = REFRESH_TOKEN
})

afterEach(() => {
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

  it('交给引擎的 timeoutMs 只是两段窗口之和的兜底，中止由本仓的 signal 控', async () => {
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

  it('扫码后换成确认时限：提示只发一次、二维码先撤，确认超时有自己的文案', async () => {
    const { event } = await runLogin([
      { kind: 'qrcode' },
      { kind: 'scanned' },
      { kind: 'scanned' },
      { kind: 'timeout' }
    ])

    expect(timers.map(armed => armed.ms)).toEqual([110_000, 180_000])
    expect(event.replies.filter(item => item === '二维码已扫码，未确认')).toHaveLength(1)
    expect(said(event)).toContain('等待手机确认超时，登录已取消')
    expect(said(event)).not.toContain('登录超时！二维码已失效！')
    // 扫码当下只撤二维码（msg-2），免责声明（msg-1）与扫码提示（msg-3）留到收尾
    expect(event.recalled).toEqual(['msg-2', 'msg-1', 'msg-3'])
  })

  it('引擎自己走到兜底上限、没给终态时按二维码失效收口', async () => {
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
describe('B站续期', () => {
  it('拿当前 cookie 与 refresh_token 续期，新凭证整组一次写盘', async () => {
    const { event, client } = await runRefresh(async () => ({ ok: true, credential: RENEWED }))

    expect(client.refreshCredential).toHaveBeenCalledWith({ cookie: COOKIE, refreshToken: REFRESH_TOKEN }, requestConfig)
    expect(doubles.modifyPro).toHaveBeenCalledTimes(1)
    expect(doubles.modifyPro).toHaveBeenCalledWith('cookies', { bilibili: RENEWED.cookie, bilibiliRefreshToken: RENEWED.refreshToken })
    expect(said(event)).toContain('B站登录态已续期')
  })

  it('没配 cookie 时不发请求，提示先扫码登录', async () => {
    stored.cookie = ''

    const { event, client } = await runRefresh(async () => ({ ok: true, credential: RENEWED }))

    expect(client.refreshCredential).not.toHaveBeenCalled()
    expect(said(event)).toContain('请先执行 B站扫码登录')
  })

  it('没有续期令牌时不发请求，提示重新扫码把令牌存下来', async () => {
    stored.refreshToken = ''

    const { event, client } = await runRefresh(async () => ({ ok: true, credential: RENEWED }))

    expect(client.refreshCredential).not.toHaveBeenCalled()
    expect(said(event)).toContain('没有可用的续期令牌')
  })

  it('服务端拒绝续期时不动配置，把原因告诉用户', async () => {
    const { event } = await runRefresh(async () => ({
      ok: false,
      error: { kind: 'auth', code: 'COOKIE_EXPIRED', message: '账号未登录' }
    }))

    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(said(event)).toContain('B站登录态续期失败：账号未登录')
    expect(vi.mocked(globalThis.logger.warn)).toHaveBeenCalledWith('[B站续期] 失败：kind=auth code=COOKIE_EXPIRED 账号未登录')
  })

  it('续期成功但写盘失败时说明旧令牌已作废，不报续期成功', async () => {
    doubles.modifyPro.mockReturnValue(false)

    const { event } = await runRefresh(async () => ({ ok: true, credential: RENEWED }))

    expect(said(event)).toContain('旧令牌已被服务端作废')
    expect(said(event)).not.toContain('B站登录态已续期')
    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('[B站续期] 新凭证写入 cookies.yaml 失败')
  })

  it('续期请求抛异常时兜住，提示重试且不动配置', async () => {
    const thrown = new Error('socket hang up')

    const { event } = await runRefresh(async () => {
      throw thrown
    })

    expect(doubles.modifyPro).not.toHaveBeenCalled()
    expect(said(event)).toContain('续期过程中发生错误，请重试')
    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith('[B站续期] 续期流程出错', thrown)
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
