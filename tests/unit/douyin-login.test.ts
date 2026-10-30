import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

/**
 * `platform/douyin/login.ts` 的行为护栏。
 *
 * 协议层已经全在 `@ikenxuan/amagi` 的登录会话引擎里（`client.douyin.login.qrcode().watch()`），
 * 本文件只剩「与用户的交互 + 终态收口」，所以钉住的正是那部分：
 *
 * - **两段等待窗口由本仓自己的定时器控制**。二维码有效期（且以 110 秒撤回决策线封顶）→
 *   扫码后的确认时限，是两段各自独立的窗口，塌成引擎的单个 `timeoutMs` 就会表现成
 *   「用户白等」或者「刚扫完就说超时」。判据直接读 `setTimeout` 收到的毫秒数。
 * - **验证码的三次机会跨回调存活**。答错后引擎照旧轮询并再次回调 `onChallenge`，
 *   用掉的机会数只能记在闭包里；记进单次回调里就只剩一次机会。
 * - **答错的原因只能从事件总线上捞**。`answer()` 失败不抛异常，`session:error` 是唯一
 *   还能还原「验证码错误」的地方，漏订阅就只剩一句通用失败。
 * - **总线监听器必须随本轮登录一起摘掉**。客户端实例是 `getAmagiClient()` 缓存共用的，
 *   监听器留着就会让下一轮登录读到上一轮的 `busError`。
 * - **二次验证的每一条退出路径**。发码前的两道前置判断（有没有交互上下文、
 *   服务端给的方式是不是短信）都在真的发短信之前，走错顺序就是白扣一次发码额度。
 * - **提示文案里的秒数和实际等待秒数是同一个**。它们分别来自 login.ts 和宿主的
 *   awaitContext，各写各的就会出现「提示 90 秒、60 秒就超时」。
 *
 * 引擎用脚本化的替身接管：`watch()` 按 `Step[]` 依次回调，每步之间检查 `signal`，
 * 回调抛出的异常原样往外抛 —— 这三条就是引擎的真实语义，也让两三分钟的窗口在零耗时内跑完。
 */

/** `buildAmagiRequestConfig()` 的替身返回值，只用来认实参真的到位 */
const requestConfig = vi.hoisted(() => ({ timeout: 15_000 }))

// 裸 Proxy 承载不了调用断言（每次属性访问都是一个新 vi.fn()），逐个列具名替身
const doubles = vi.hoisted(() => ({
  getAmagiClient: vi.fn(),
  buildAmagiRequestConfig: vi.fn(),
  Render: vi.fn(),
  readImageBytes: vi.fn(),
  mkdir: vi.fn(),
  modify: vi.fn(),
  writeFileSync: vi.fn()
}))

// 只能从这里拦：getAmagiClient 走 loadAmagiModule 的 createRequire，mock '@ikenxuan/amagi' 拦不住它
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  getAmagiClient: doubles.getAmagiClient,
  buildAmagiRequestConfig: doubles.buildAmagiRequestConfig
}))

vi.mock('../../src/module/utils/index', () => ({
  Config: { modify: doubles.modify },
  Common: {
    tempDri: { default: '/tmp/kkk' },
    mkdir: doubles.mkdir
  },
  Render: doubles.Render
}))

vi.mock('../../src/module/utils/render/image-payload', () => ({
  readImageBytes: doubles.readImageBytes
}))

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

const { dylogin } = await import('../../src/module/platform/douyin/login')

/** 引擎给出的失败详情，`{ code, message }` 就是源码用到的全部 */
interface SessionError { code: string, message: string }

/** 发码结果，`ok: false` 时才有 error */
type SendCodeResult = { ok: true } | { ok: false, error: SessionError }

/** 短信挑战替身。`kind` 是判别键，源码靠它收窄之后才敢读下面这几个短信专有字段 */
interface SmsChallengeDouble {
  kind: 'sms'
  availableWays: string[]
  maskedMobile: string
  sendCode: Mock<() => Promise<SendCodeResult>>
}

/** 非短信挑战替身。带上 sendCode 只为断言「它没被调用过」 */
interface OtherChallengeDouble {
  kind: 'captcha'
  sendCode: Mock<() => Promise<SendCodeResult>>
}

type ChallengeDouble = SmsChallengeDouble | OtherChallengeDouble

/** 会话状态。只声明源码在 onState 里认的那几个 phase */
type SessionState = { phase: 'pending' } | { phase: 'scanned' } | { phase: 'expired' } | { phase: 'rejected' } | { phase: 'risk', reason: string } | { phase: 'failed', error: SessionError }

/** watch() 的入参，只声明本文件会驱动的回调 */
interface WatchOptions {
  signal?: AbortSignal
  timeoutMs?: number
  onQrcode?: (qrcode: { content: string, expiresInSec: number }) => Promise<void>
  onScanned?: () => Promise<void>
  onChallenge?: (challenge: ChallengeDouble) => Promise<unknown>
  onSuccess?: (credential: { cookie: string }) => void
  onError?: (error: SessionError) => void
  onState?: (state: SessionState) => void
}

/** 一条脚本指令，对应引擎在某一轮轮询里做的一件事 */
type Step = { kind: 'qrcode', content?: string, expiresInSec?: number } | { kind: 'scanned' } | { kind: 'challenge', challenge: ChallengeDouble, reject?: SessionError } | { kind: 'state', state: SessionState } | { kind: 'success', cookie: string } | { kind: 'error', error: SessionError } | { kind: 'timeout' } | { kind: 'elapse', ms: number }

/**
 * 发码成功的短信挑战
 * @param overrides 要改写的字段，绝大多数用例只动其中一两个
 */
const smsChallenge = (overrides: Partial<Omit<SmsChallengeDouble, 'kind'>> = {}): SmsChallengeDouble => ({
  kind: 'sms',
  availableWays: ['mobile_sms_verify'],
  maskedMobile: '138****0000',
  sendCode: vi.fn(async (): Promise<SendCodeResult> => ({ ok: true })),
  ...overrides
})

/** 先抓住真的 setTimeout：替身要靠它继续排真实定时器，源码结束时的 clearTimeout 才有真句柄可清 */
const realSetTimeout = globalThis.setTimeout

/** 固定的起始墙钟 */
const T0 = 1_700_000_000_000

/** Date.now() 的替身时钟：run() 一开始钉到 T0，只由 elapse 步推进 */
let now = T0

/** 源码每排一段等待窗口就在这里留一条记录。本套用例里 IO 全是替身，只有源码会排定时器 */
const timers: Array<{ ms: number, fire: () => void }> = []

/** 最后一段被排上的窗口 */
const lastTimer = (): { ms: number, fire: () => void } => {
  const armed = timers[timers.length - 1]
  if (!armed) throw new Error('expected the source to arm a timeout window')
  return armed
}

/**
 * 脚本化的会话引擎替身。
 *
 * 三条语义照 `watch()` 的实现抄：每步之间检查 `signal`（循环从不读 finished，
 * 终态靠回调自己 abort）、回调抛出的异常原样外抛、挑战分支是
 * `await onChallenge` → `await answer` → `continue`，答案被否只发总线不抛异常。
 * @param script 引擎依次要做的事
 */
const createClientDouble = (script: Step[]) => {
  const busListeners: Array<(payload: { error: SessionError }) => void> = []
  /** onChallenge 交回来的答案，逐次记下：引擎的 answer() 拿的就是它 */
  const submitted: unknown[] = []
  /** 真正执行到的步骤，用来认终态之后不再继续轮询 */
  const executed: Step['kind'][] = []
  let watchOptions: WatchOptions | undefined

  const watch = async (options: WatchOptions): Promise<void> => {
    watchOptions = options
    for (const step of script) {
      if (options.signal?.aborted) return
      executed.push(step.kind)
      switch (step.kind) {
        case 'qrcode':
          await options.onQrcode?.({
            content: step.content ?? 'https://www.douyin.com/qr/x',
            expiresInSec: step.expiresInSec ?? 60
          })
          break
        case 'scanned':
          await options.onScanned?.()
          break
        case 'challenge': {
          submitted.push(await options.onChallenge?.(step.challenge))
          const rejected = step.reject
          if (rejected) busListeners.forEach(listener => listener({ error: rejected }))
          break
        }
        case 'state':
          options.onState?.(step.state)
          break
        case 'success':
          options.onSuccess?.({ cookie: step.cookie })
          break
        case 'error':
          options.onError?.(step.error)
          break
        case 'timeout':
          lastTimer().fire()
          break
        case 'elapse': {
          // 只拨替身时钟不动定时器：决策线按 Date.now() 判，钉死的时钟让真实耗时不混进经过时间
          now += step.ms
          break
        }
      }
    }
  }

  const qrcode = vi.fn((_config: unknown) => ({ watch }))
  const on = vi.fn((event: string, listener: (payload: { error: SessionError }) => void): void => {
    if (event === 'session:error') busListeners.push(listener)
  })
  const off = vi.fn((event: string, listener: (payload: { error: SessionError }) => void): void => {
    if (event !== 'session:error') return
    const index = busListeners.indexOf(listener)
    if (index !== -1) busListeners.splice(index, 1)
  })

  return {
    qrcode,
    submitted,
    executed,
    events: { on, off },
    douyin: { login: { qrcode } },
    get watchOptions (): WatchOptions | undefined {
      return watchOptions
    },
    /** 还挂在总线上的 session:error 监听器条数 */
    get listenerCount (): number {
      return busListeners.length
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

/**
 * `waitForCode` 的替身。
 *
 * 形参必须写全：零参数的 `vi.fn` 其 `mock.calls` 是空元组，
 * 取不到提示文案与秒数这两个正是本文件要断言的东西。
 * @param answer 每次都返回的验证码
 */
const codeSource = (answer: string) =>
  vi.fn(async (_prompt: string, _timeoutSeconds: number) => answer)

/** 把所有文本回复拼成一段，用来做包含断言 */
const said = (event: LoginEventDouble): string =>
  event.replies.filter(item => typeof item === 'string').join('\n')

/**
 * 按脚本跑一次登录
 * @param script 引擎替身依次要做的事
 * @param waitForCode 交互式取验证码，缺省表示当前环境没有输入上下文
 */
const run = async (
  script: Step[],
  waitForCode?: (prompt: string, timeoutSeconds: number) => Promise<string>
) => {
  now = T0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const client = createClientDouble(script)
  doubles.getAmagiClient.mockReturnValue(client)
  const event = createEvent()
  const result = await dylogin(event, waitForCode ? { waitForCode } : {})
  return { result, event, client }
}

/** 六个关键 cookie 齐全的登录凭证 */
const FULL_COOKIE = 'sessionid=a; sessionid_ss=b; sid_guard=c; uid_tt=d; uid_tt_ss=e; ttwid=f'

beforeEach(() => {
  vi.clearAllMocks()
  timers.length = 0
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms) => {
    timers.push({ ms: ms ?? 0, fire: () => fn() })
    return realSetTimeout(fn, ms)
  })
  doubles.buildAmagiRequestConfig.mockReturnValue(requestConfig)
  doubles.Render.mockResolvedValue([{ file: 'base64://qrcode-png' }])
  doubles.readImageBytes.mockReturnValue(null)
  // Config.modify 返回写入成功与否；留 undefined 会让落盘失败那条分支误判
  doubles.modify.mockReturnValue(true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('二维码获取', () => {
  it('带上 requestConfig 申请二维码，并把 content 交给模板渲染', async () => {
    const { event, client } = await run([{ kind: 'qrcode' }])

    expect(client.qrcode).toHaveBeenCalledWith(requestConfig)
    expect(doubles.Render).toHaveBeenCalledWith('douyin/qrcodeImg', {
      share_url: 'https://www.douyin.com/qr/x',
      avatarUrl: undefined,
      expiresHint: '此二维码 60 秒内有效，请及时扫码登录。'
    })
    expect(event.replies).toContainEqual([{ file: 'base64://qrcode-png' }])
  })

  it('渲染出图后顺手落一份 png 到临时目录', async () => {
    doubles.readImageBytes.mockReturnValue(Buffer.from('png-bytes'))

    await run([{ kind: 'qrcode' }])

    expect(doubles.mkdir).toHaveBeenCalledWith('/tmp/kkk')
    expect(doubles.writeFileSync).toHaveBeenCalledTimes(1)
    expect(String(doubles.writeFileSync.mock.calls[0]?.[0])).toContain('DouyinLoginQrcode.png')
  })

  it('渲染不出图时落到通用错误分支，不会拿 undefined 继续跑', async () => {
    doubles.Render.mockResolvedValue(false)

    const { event, client } = await run([{ kind: 'qrcode' }, { kind: 'scanned' }])

    expect(said(event)).toContain('登录过程出错')
    // 异常要一路抛穿 watch()，后面的轮询不能再发生
    expect(client.executed).toEqual(['qrcode'])
  })
})

describe('等待窗口', () => {
  it('二维码有效期长于撤回决策线时以 110 秒封顶，海报印的也是 110 秒', async () => {
    await run([{ kind: 'qrcode', expiresInSec: 600 }])

    expect(timers[0]?.ms).toBe(110_000)
    expect(doubles.Render).toHaveBeenCalledWith('douyin/qrcodeImg', expect.objectContaining({
      expiresHint: '此二维码 110 秒内有效，请及时扫码登录。'
    }))
  })

  it('二维码有效期短于撤回决策线时按有效期收口', async () => {
    const { event } = await run([{ kind: 'qrcode', expiresInSec: 60 }, { kind: 'timeout' }])

    expect(timers[0]?.ms).toBe(60_000)
    expect(said(event)).toContain('登录超时！二维码已失效！')
  })

  it('服务端没给有效期时退回撤回决策线', async () => {
    await run([{ kind: 'qrcode', expiresInSec: 0 }])

    expect(timers[0]?.ms).toBe(110_000)
  })

  it('扫码提示只发一次，并把等待窗口改写成确认时限', async () => {
    const { event } = await run([
      { kind: 'qrcode' },
      { kind: 'scanned' },
      { kind: 'scanned' },
      { kind: 'timeout' }
    ])

    expect(event.replies.filter(item => item === '二维码已扫码，请在手机上授权以登录')).toHaveLength(1)
    expect(lastTimer().ms).toBe(180_000)
    expect(said(event)).toContain('等待手机确认超时，登录已取消')
  })

  it('交给引擎的 timeoutMs 只是两段窗口之和的兜底，中止由本仓的 signal 控', async () => {
    const { client } = await run([{ kind: 'qrcode' }])

    expect(client.watchOptions?.timeoutMs).toBe(290_000)
    expect(client.watchOptions?.signal).toBeInstanceOf(AbortSignal)
  })
})

describe('终态收口', () => {
  it('确认登录后保存 cookie 并撤回此前发出的消息', async () => {
    const { result, event } = await run([{ kind: 'qrcode' }, { kind: 'success', cookie: FULL_COOKIE }])

    expect(result).toBe(true)
    expect(doubles.modify).toHaveBeenCalledWith('cookies', 'douyin', FULL_COOKIE)
    expect(said(event)).toContain('登录成功')
    // 免责声明 + 二维码两条都要撤掉，二维码不能留在群里
    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
  })

  it('发出满 110 秒的消息收尾时照样撤回', async () => {
    const { event } = await run([
      { kind: 'qrcode' },
      { kind: 'elapse', ms: 110_000 },
      { kind: 'success', cookie: FULL_COOKIE }
    ])

    expect(event.recalled).toEqual(['msg-1', 'msg-2'])
  })

  it('发出超过 110 秒的消息过了撤回决策线，收尾不再撤回，结论照常补发', async () => {
    const { event } = await run([
      { kind: 'qrcode' },
      { kind: 'elapse', ms: 111_000 },
      { kind: 'success', cookie: FULL_COOKIE }
    ])

    expect(event.recalled).toEqual([])
    expect(event.bot.recallMsg).not.toHaveBeenCalled()
    expect(said(event)).toContain('登录成功')
  })

  it('已确认但没拿到登录凭证时不写 cookies.yaml', async () => {
    const { event } = await run([{ kind: 'qrcode' }, { kind: 'success', cookie: '' }])

    expect(doubles.modify).not.toHaveBeenCalled()
    expect(said(event)).toContain('未下发登录凭证')
  })

  it('二维码失效时提示重新发起，并且不再继续轮询', async () => {
    const { event, client } = await run([
      { kind: 'qrcode' },
      { kind: 'state', state: { phase: 'expired' } },
      { kind: 'success', cookie: FULL_COOKIE }
    ])

    expect(said(event)).toContain('二维码已失效，请重新发起登录')
    expect(doubles.modify).not.toHaveBeenCalled()
    expect(client.executed).toEqual(['qrcode', 'state'])
  })

  it('手机端取消登录时如实告知', async () => {
    const { event } = await run([{ kind: 'qrcode' }, { kind: 'state', state: { phase: 'rejected' } }])

    expect(said(event)).toContain('已在手机端取消登录')
  })

  it('命中风控时把服务端的描述带给用户', async () => {
    const { event } = await run([
      { kind: 'qrcode' },
      { kind: 'state', state: { phase: 'risk', reason: '环境异常' } }
    ])

    expect(said(event)).toContain('登录请求被抖音风控拦截：环境异常')
  })

  it('失败终态没提交过验证码时按流程出错收口', async () => {
    const { event } = await run([
      { kind: 'qrcode' },
      { kind: 'state', state: { phase: 'failed', error: { code: 'UPSTREAM', message: 'passport 502' } } }
    ])

    expect(said(event)).toContain('登录过程出错')
    expect(doubles.modify).not.toHaveBeenCalled()
  })

  it('onError 与失败终态走同一条收口', async () => {
    const { event } = await run([
      { kind: 'qrcode' },
      { kind: 'error', error: { code: 'NETWORK', message: '连接被重置' } }
    ])

    expect(said(event)).toContain('登录过程出错')
  })

  it('收口时把 session:error 监听器摘掉，不留给下一轮登录', async () => {
    const { client } = await run([{ kind: 'qrcode' }, { kind: 'success', cookie: FULL_COOKIE }])

    expect(client.events.on).toHaveBeenCalledWith('session:error', expect.any(Function))
    // 摘的必须是装上去的那个函数对象，所以按剩余条数判，而不是只看 off 被调用过
    expect(client.events.off).toHaveBeenCalledWith('session:error', vi.mocked(client.events.on).mock.calls[0]?.[1])
    expect(client.listenerCount).toBe(0)
  })
})

describe('短信二次验证', () => {
  it('发码 → 回填 → 提交通过 → 继续轮询到登录成功', async () => {
    const challenge = smsChallenge()
    const { event, client } = await run([
      { kind: 'qrcode' },
      { kind: 'scanned' },
      { kind: 'challenge', challenge },
      { kind: 'success', cookie: FULL_COOKIE }
    ], codeSource('123456'))

    expect(challenge.sendCode).toHaveBeenCalledTimes(1)
    expect(client.submitted).toEqual([{ code: '123456' }])
    expect(said(event)).toContain('验证通过')
    expect(doubles.modify).toHaveBeenCalledWith('cookies', 'douyin', FULL_COOKIE)
  })

  it('提示文案里的秒数就是交给宿主的等待秒数', async () => {
    const waitForCode = codeSource('123456')

    await run([
      { kind: 'qrcode' },
      { kind: 'challenge', challenge: smsChallenge() },
      { kind: 'success', cookie: FULL_COOKIE }
    ], waitForCode)

    const [prompt, timeoutSeconds] = waitForCode.mock.calls[0]!
    expect(prompt).toContain('138****0000')
    expect(prompt).toContain(`请在 ${timeoutSeconds} 秒内`)
    expect(timeoutSeconds).toBe(90)
  })

  it('提交验证码时给确认阶段换上新窗口', async () => {
    await run([
      { kind: 'qrcode', expiresInSec: 60 },
      { kind: 'challenge', challenge: smsChallenge() }
    ], codeSource('123456'))

    expect(lastTimer().ms).toBe(180_000)
  })

  it('验证码连错三次后放弃，不会无限重试', async () => {
    const challenge = smsChallenge()
    const reject: SessionError = { code: 'PARAM_INVALID', message: '验证码错误' }
    const waitForCode = codeSource('000000')

    // 第 4 次回调只为让源码读到上一次的失败：机会已用尽，它不会再要码
    const { event, client } = await run([
      { kind: 'qrcode' },
      { kind: 'challenge', challenge, reject },
      { kind: 'challenge', challenge, reject },
      { kind: 'challenge', challenge, reject },
      { kind: 'challenge', challenge, reject }
    ], waitForCode)

    expect(client.submitted).toHaveLength(3)
    expect(waitForCode).toHaveBeenCalledTimes(3)
    expect(challenge.sendCode).toHaveBeenCalledTimes(1)
    // 第二、三次的提示要带上剩余机会，最后一次直接报失败
    expect(String(waitForCode.mock.calls[1]?.[0])).toContain('剩余 2 次机会')
    expect(String(waitForCode.mock.calls[2]?.[0])).toContain('剩余 1 次机会')
    expect(said(event)).toContain('验证失败：验证码错误')
  })

  it('格式不对的输入不提交给服务端，用尽机会后取消', async () => {
    const waitForCode = codeSource('12ab')

    const { event, client } = await run([
      { kind: 'qrcode' },
      { kind: 'challenge', challenge: smsChallenge() }
    ], waitForCode)

    expect(client.submitted).toHaveLength(0)
    expect(waitForCode).toHaveBeenCalledTimes(3)
    expect(said(event)).toContain('输入格式不正确，登录已取消')
  })

  it('不是「填错了」的失败不给重试机会', async () => {
    const challenge = smsChallenge()

    const { event, client } = await run([
      { kind: 'qrcode' },
      { kind: 'challenge', challenge, reject: { code: 'UPSTREAM', message: '验证失败 error_code=1204' } },
      { kind: 'challenge', challenge }
    ], codeSource('123456'))

    expect(client.submitted).toHaveLength(1)
    expect(said(event)).toContain('验证失败 error_code=1204')
  })

  it('拿不到验证码时按取消处理', async () => {
    const { event, client } = await run([
      { kind: 'qrcode' },
      { kind: 'challenge', challenge: smsChallenge() }
    ], codeSource(''))

    expect(client.submitted).toHaveLength(0)
    expect(said(event)).toContain('等待验证码超时，登录已取消')
  })

  it('没有验证码输入上下文时不白发一条短信', async () => {
    const challenge = smsChallenge()

    const { event } = await run([{ kind: 'qrcode' }, { kind: 'challenge', challenge }])

    expect(challenge.sendCode).not.toHaveBeenCalled()
    expect(said(event)).toContain('#设置抖音ck')
  })

  it('服务端只给了不支持的验证方式时不发短信', async () => {
    const challenge: OtherChallengeDouble = {
      kind: 'captcha',
      sendCode: vi.fn(async (): Promise<SendCodeResult> => ({ ok: true }))
    }

    const { event } = await run([
      { kind: 'qrcode' },
      { kind: 'challenge', challenge }
    ], codeSource('123456'))

    expect(challenge.sendCode).not.toHaveBeenCalled()
    expect(said(event)).toContain('captcha')
  })

  it('服务端没给验证方式时仍然尝试发码，由服务端自己挑', async () => {
    const challenge = smsChallenge({ availableWays: [], maskedMobile: '' })
    const waitForCode = codeSource('')

    await run([{ kind: 'qrcode' }, { kind: 'challenge', challenge }], waitForCode)

    expect(challenge.sendCode).toHaveBeenCalledTimes(1)
    // 服务端没给脱敏手机号时用兜底文案，不能出现 undefined
    expect(String(waitForCode.mock.calls[0]?.[0])).toContain('扫码设备绑定的手机号')
  })

  it('发码被服务端拒绝时报出原因', async () => {
    const challenge = smsChallenge({
      sendCode: vi.fn(async (): Promise<SendCodeResult> => ({
        ok: false,
        error: { code: 'RATE_LIMITED', message: '短信发送过于频繁' }
      }))
    })
    const waitForCode = codeSource('123456')

    const { event } = await run([{ kind: 'qrcode' }, { kind: 'challenge', challenge }], waitForCode)

    expect(waitForCode).not.toHaveBeenCalled()
    expect(said(event)).toContain('短信验证码发送失败：短信发送过于频繁')
  })
})

describe('登录凭证落盘', () => {
  it('六个关键 cookie 齐全时不告警', async () => {
    await run([{ kind: 'qrcode' }, { kind: 'success', cookie: FULL_COOKIE }])

    expect(vi.mocked(globalThis.logger.warn)).not.toHaveBeenCalled()
    expect(doubles.modify).toHaveBeenCalledWith('cookies', 'douyin', FULL_COOKIE)
  })

  it('关键 cookie 缺失时逐个列出来，但仍然保存本次凭证', async () => {
    const partial = 'sessionid=a; sid_guard=c; ttwid=f'

    const { event } = await run([{ kind: 'qrcode' }, { kind: 'success', cookie: partial }])

    const warned = vi.mocked(globalThis.logger.warn).mock.calls.map(call => String(call[0])).join('\n')
    expect(warned).toContain('sessionid_ss')
    expect(warned).toContain('uid_tt')
    expect(warned).toContain('uid_tt_ss')
    expect(warned).not.toContain('sid_guard')
    // 抖音并非每次都下发全部六个，缺字段只是告警，不能因此不保存
    expect(doubles.modify).toHaveBeenCalledWith('cookies', 'douyin', partial)
    expect(said(event)).toContain('登录成功')
  })

  /*
    Config.modify 返回 false 的那条路（yaml 被占用、权限不足）原来被整条丢掉：
    照样报「登录成功」，而用户下一次解析仍旧是未登录态，排查时根本不会怀疑登录这一步。
  */
  it('写入 cookies.yaml 失败时如实告知，不报登录成功', async () => {
    doubles.modify.mockReturnValue(false)

    const { event } = await run([{ kind: 'qrcode' }, { kind: 'success', cookie: FULL_COOKIE }])

    expect(said(event)).toContain('凭证写入 cookies.yaml 失败')
    expect(said(event)).not.toContain('登录成功')
    expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalledWith(
      expect.stringContaining('本次登录态未保存')
    )
  })
})

describe('未扫码直接进二次验证', () => {
  it('要码之前先撤掉二维码，不让它在群里留到验证结束', async () => {
    const waitForCode = codeSource('123456')

    const { event } = await run([
      { kind: 'qrcode' },
      { kind: 'challenge', challenge: smsChallenge() },
      { kind: 'success', cookie: FULL_COOKIE }
    ], waitForCode)

    // 事件替身在 run() 里才建，回调里摸不到它，所以按调用先后判
    const askedAt = waitForCode.mock.invocationCallOrder[0]!
    const recalledBefore = event.bot.recallMsg.mock.calls
      .filter((_call, index) => event.bot.recallMsg.mock.invocationCallOrder[index]! < askedAt)
      .map(call => call[1])
    expect(recalledBefore).toEqual(['msg-1', 'msg-2'])
  })

  it('过了撤回决策线不再撤回，改补发一句别再扫', async () => {
    const { event } = await run([
      { kind: 'qrcode' },
      { kind: 'elapse', ms: 110_001 },
      { kind: 'challenge', challenge: smsChallenge() },
      { kind: 'success', cookie: FULL_COOKIE }
    ], codeSource('123456'))

    expect(event.recalled).not.toContain('msg-2')
    expect(event.reply).toHaveBeenCalledWith('二维码已超过撤回时限，无法自动撤回，请勿再扫；正在进行验证', true)
  })

  it('二维码有效期内没扫完也不会在回填验证码时被判成超时', async () => {
    // 真实时钟等过 1 秒的扫码窗口：入口不换确认窗口的话，这段等待里定时器先响
    const waitForCode = vi.fn(async (_prompt: string, _timeoutSeconds: number) => {
      await new Promise(resolve => realSetTimeout(resolve, 1300))
      return '123456'
    })

    const { event } = await run([
      { kind: 'qrcode', expiresInSec: 1 },
      { kind: 'challenge', challenge: smsChallenge() },
      { kind: 'success', cookie: FULL_COOKIE }
    ], waitForCode)

    expect(event.replies.at(-1)).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
    expect(event.replies).not.toContain('登录超时！二维码已失效！')
    expect(event.replies).not.toContain('等待手机确认超时，登录已取消')
  })
})
