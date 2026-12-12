import type { AmagiError, ChallengeAnswer, LoginChallenge, LoginSession, Qrcode } from '@ikenxuan/amagi'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import type { AvatarTriggerEvent } from '@/module/utils/primitives/avatar'
import { isRecord } from '@/module/utils/primitives/record'
import type { MessageEvent } from '@/types/message'

/** 撤回决策线：平台撤回窗口 120 秒，留 ≥10 秒给网络与程序时延，过线的消息不再尝试撤回 */
export const LOGIN_RECALL_DEADLINE_MS = 110_000

/** 与 LOGIN_RECALL_DEADLINE_MS 相加作 watch() 的 timeoutMs，确认与二次验证都只受这个总上限约束，不单独计时 */
export const CONFIRM_TIMEOUT = 180_000

/** 中止哨兵：从回调里抛出它只为退出 watch() 的轮询循环，不代表登录失败，与 utils/amagi/soft-error.ts 那个 AmagiError 无关 */
export class LoginWatchStopped extends Error {}

/** 取回复消息的 id。回退到 `messageId` 不会扩大撤回范围：宿主 lib 与本机全部适配器的返回值里没有这个键，只有 QQBot-Web-Adapter 的前端页面 web/app.js 有 */
const getMessageId = (msg: unknown): unknown => {
  if (!isRecord(msg)) return undefined
  return msg.message_id || msg.messageId
}

/** 登记表里的一条消息；`sentAt` 用来判它是否还在撤回决策线内 */
interface SentMessage {
  id: unknown
  sentAt: number
}

/**
 * 登录过程中发出的消息，全部登记在这里，结束时统一撤回，避免二维码留在群里
 * @param e 消息事件
 * @param logTag 撤回失败那条 debug 日志的前缀，如 `[抖音登录]`
 */
export const createLoginMessageTracker = (
  e: Pick<MessageEvent, 'bot'> & Required<Pick<MessageEvent, 'reply'>>,
  logTag: string
) => {
  const messageIds: SentMessage[] = []

  /**
   * 撤回一条已从登记表摘下的消息
   * @param entry 登记时的 id 与发出时刻
   */
  const recallEntry = async (entry: SentMessage): Promise<void> => {
    // 过了决策线平台多半已不让撤，再试只会白等一次协议超时；收尾那条结论就是补发的状态说明
    if (Date.now() - entry.sentAt > LOGIN_RECALL_DEADLINE_MS) return
    try {
      await e.bot?.recallMsg?.(e, entry.id)
    } catch (error) {
      kkkLogger.debug(`${logTag} 撤回消息失败: ${getErrorMessage(error)}`)
    }
  }

  return {
    /**
     * 发送并登记一条消息
     * @param message 消息内容
     * @returns 登记的消息 id；回复里取不到 id 时为 undefined，这条消息也就不登记
     */
    async send (message: unknown): Promise<unknown> {
      const sent = await e.reply(message, true)
      const id = getMessageId(sent)
      if (id) messageIds.push({ id, sentAt: Date.now() })
      return id
    },

    /**
     * 撤回单条消息并从登记表里摘掉，之后的 `recallAll` 不会再碰它
     * @param id `send` 返回的消息 id；没登记过的 id 什么都不做
     */
    async recall (id: unknown): Promise<void> {
      const index = messageIds.findIndex(entry => entry.id === id)
      if (index === -1) return
      const [entry] = messageIds.splice(index, 1)
      if (entry) await recallEntry(entry)
    },

    /** 撤回目前登记的全部消息；已过撤回决策线的直接丢掉 */
    async recallAll (): Promise<void> {
      const pending = messageIds.splice(0, messageIds.length)
      await Promise.all(pending.map(recallEntry))
    }
  }
}

/**
 * 等扫码的窗口与海报上的时效整句，两者同源才不会出现「海报写 120 秒、110 秒就超时」
 * @param expiresInSec 会话给出的二维码剩余秒数；没给或不是正数时按撤回决策线算
 * @returns `ms` 交给定时器，`expiresHint` 原样交给 qrcodeImg 模板
 */
export const scanWindow = (expiresInSec: number): { ms: number, expiresHint: string } => {
  const ms = expiresInSec > 0 ? Math.min(expiresInSec * 1000, LOGIN_RECALL_DEADLINE_MS) : LOGIN_RECALL_DEADLINE_MS
  return { ms, expiresHint: `此二维码 ${Math.round(ms / 1000)} 秒内有效，请及时扫码登录。` }
}

/** 扫码登录用的事件对象；头像按宿主事件真实声明过的字段取，`bot.recallMsg` 的声明见 `@/types/trss-yunzai` */
export type LoginEvent = AvatarTriggerEvent & Pick<MessageEvent, 'bot'> & Required<Pick<MessageEvent, 'reply'>>

/**
 * 保存登录凭证。缺必需字段只告警：平台并非每次登录都把它们全下发。
 *
 * 写入由调用方注入，本模块因此不引 `Config` 与 utils 桶：桶的静态闭包里有
 * `src/runtime/config.ts`，一引就让 `tests/unit/login-session.test.ts` 整文件收集失败。
 * @param cookie 完整登录 cookie
 * @param spec `required` 要确认下发的键；`logTag` 日志前缀，如 `[抖音登录]`；`write` 真正落盘，返回是否成功
 * @returns 是否真的落盘；`Config.modify` 的 false 必须上抛，否则扫码白费却报成功
 */
export const persistLoginCookie = (cookie: string, spec: {
  required: readonly string[]
  logTag: string
  write: (cookie: string) => boolean
}): boolean => {
  const present = new Set(cookie.split(';').map(pair => pair.split('=')[0]?.trim() ?? ''))
  const missing = spec.required.filter(name => !present.has(name))
  if (missing.length > 0) {
    kkkLogger.warn(`${spec.logTag} 以下 cookie 未在本次登录中下发：${missing.join(', ')}`)
  }

  if (!spec.write(cookie)) {
    kkkLogger.error(`${spec.logTag} 登录凭证写入 cookies.yaml 失败，本次登录态未保存`)
    return false
  }
  kkkLogger.mark(`${spec.logTag} 登录凭证已保存至 cookies.yaml`)
  return true
}

/**
 * 没经过「已扫码」就进了二次验证时，在验证开始前撤掉二维码。
 *
 * 过了决策线不撤：平台多半已不让撤，`recallAll` 会把它静默丢掉、二维码留在会话里，
 * 所以改补发一条状态说明。说明直接 `e.reply` 而不经 tracker：它是要留给用户看的，
 * 不能被收尾那次 `recallAll` 一起撤掉。
 * @param e 消息事件
 * @param tracker 本轮登录的消息登记器
 * @param qrSentAt 二维码发出的时刻（`Date.now()`）
 */
export const recallQrOrNotice = async (
  e: Parameters<typeof createLoginMessageTracker>[0],
  tracker: ReturnType<typeof createLoginMessageTracker>,
  qrSentAt: number
): Promise<void> => {
  if (Date.now() - qrSentAt <= LOGIN_RECALL_DEADLINE_MS) {
    await tracker.recallAll()
    return
  }
  await e.reply('二维码已超过撤回时限，无法自动撤回，请勿再扫；正在进行验证', true)
}

/** 同一轮登录只保留一个终态，平台回调仍各自处理认证与落盘。 */
export const createLoginSettler = (e: Parameters<typeof createLoginMessageTracker>[0], logTag: string) => {
  const tracker = createLoginMessageTracker(e, logTag)
  /** 已扫码或已进验证；扫码提示据此去重，也决定 handleTimeout 的文案，以及引擎截止报的 COOKIE_EXPIRED 是否换算成确认超时 */
  let scanned = false
  /** 二维码发出的时刻，未扫码直接进二次验证时按它判还能不能撤回 */
  let qrSentAt = Date.now()
  /** 终态该做什么：onState 是同步回调没法 await，统一记在这里等 watch() 退出后再跑 */
  let settle: (() => Promise<void>) | undefined
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  /** 扫码窗口到点时当场发起撤回：long-poll 最多 hold 60 秒，慢轮询会逼近决策线，B站窗口又正顶在 110 秒线上，不能等 watch() 返回 */
  let pendingRecall: Promise<void> | undefined

  /**
   * 收掉登录过程里的消息后给出结论
   * @param message 给用户的结论文案
   * @param message 给用户的结论文案
   * @param message 给用户的结论文案
   */
  const finish = async (message: string): Promise<void> => {
    await pendingRecall
    // 再撤一次兜住到点之后才登记的消息（如二维码图到点后才发出）；recallAll 先摘表，不会双撤
    await tracker.recallAll()
    await e.reply(message, true)
  }

  /**
   * 二次验证半途退出：提示按 v6 的顺序先发再连同二维码一起撤回
   * @param message 给用户的提示文案
   * @param message 给用户的提示文案
   */
  const bail = async (message: string): Promise<void> => {
    await tracker.send(message)
    await tracker.recallAll()
  }

  /** 等待超时。扫码前由扫码定时器触发，扫码后由引擎到总上限报 COOKIE_EXPIRED 换算而来，文案按 scanned 分 */
  const handleTimeout = async (): Promise<void> => {
    await finish(scanned ? '等待手机确认超时，登录已取消' : '登录超时！二维码已失效！')
  }

  /**
   * 登录中断在错误上
   * @param detail 只进日志的错误详情，不发给用户
   */
  const handleLoginError = async (detail: unknown): Promise<void> => {
    kkkLogger.error(`${logTag} 登录流程出错`, detail)
    await finish('登录过程出错，请查看控制台日志')
  }

  /**
   * 记下终态处理并叫停轮询，先到的终态说话
   * @param task watch() 退出后由外层 await 的终态处理
   * @param task watch() 退出后由外层 await 的终态处理
   * @param task watch() 退出后由外层 await 的终态处理
   */
  const stop = (task: () => Promise<void>): void => {
    settle ??= task
    abort.abort()
  }

  /**
   * 同上，但用在 watch() 的回调里
   * @param task 终态处理
   * @param task 终态处理
   * @param task 终态处理
   * @throws LoginWatchStopped 恒抛。先 abort 是留一手：引擎万一吞了这个异常，下一轮开头的 signal 检查照样能收口
   * @throws LoginWatchStopped 恒抛。先 abort 是留一手：引擎万一吞了这个异常，下一轮开头的 signal 检查照样能收口
   * @throws LoginWatchStopped 恒抛。先 abort 是留一手：引擎万一吞了这个异常，下一轮开头的 signal 检查照样能收口
   */
  const stopWatch = (task: () => Promise<void>): never => {
    stop(task)
    throw new LoginWatchStopped(`${logTag} login watch stopped`)
  }

  /**
   * 风控拦截的结论，onState 的 risk 终态与 onError 的 risk 错误共用这一句
   * @param reason 服务端给出的拦截原因
   * @param platformName 提供二维码的平台名
   */
  const finishRisk = async (reason: string, platformName: string): Promise<void> => {
    await finish(`登录请求被${platformName}风控拦截：${reason}\n请稍后再试`)
  }

  return {
    tracker,
    signal: abort.signal,
    get scanned () { return scanned },
    finish,
    bail,
    handleTimeout,
    handleLoginError,
    stop,
    stopWatch,
    finishRisk,
    armScan (expiresInSec: number) {
      const scan = scanWindow(expiresInSec)
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        pendingRecall = tracker.recallAll()
        stop(handleTimeout)
      }, scan.ms)
      return scan
    },
    markQrSent (): void {
      qrSentAt = Date.now()
    },
    acceptScanned (): boolean {
      // 叫停后在途那一轮带回的扫码不算数：结论已定，再提示确认只会误导
      if (scanned || abort.signal.aborted) return false
      scanned = true
      if (timer) clearTimeout(timer)
      return true
    },
    async beginChallenge (): Promise<void> {
      if (abort.signal.aborted) return stopWatch(handleTimeout)
      if (!scanned) {
        scanned = true
        if (timer) clearTimeout(timer)
        // 没经过扫码回调直接进验证时，仍按二维码发出时刻决定撤回或补说明
        await recallQrOrNotice(e, tracker, qrSentAt)
      }
    },
    succeed (task: () => Promise<void>): never {
      // 照上游成功覆盖超时：其余终态都抛哨兵跳出循环，能抢在 success 前占住 settle 的只有扫码定时器
      settle = task
      return stopWatch(task)
    },
    settleCrash (error: unknown, task: () => Promise<void>): void {
      // 哨兵只是用来退出轮询循环，真异常才走错误处理
      if (!(error instanceof LoginWatchStopped)) settle ??= task
    },
    async close (fallback: () => Promise<void>): Promise<void> {
      if (timer) clearTimeout(timer)
      await (settle ?? fallback)()
    },
    onState (
      state: Parameters<NonNullable<NonNullable<Parameters<LoginSession['watch']>[0]>['onState']>>[0],
      handleFailure: (error: AmagiError) => void,
      platformName: string
    ): void {
      // 循环从不读 finished，终态得自己叫停，否则会一路轮询到超时
      if (state.phase === 'expired') stopWatch(async () => await finish('二维码已失效，请重新发起登录'))
      if (state.phase === 'rejected') stopWatch(async () => await finish('已在手机端取消登录'))
      if (state.phase === 'risk') {
        kkkLogger.warn(`${logTag} 命中风控: ${state.reason}`)
        stopWatch(async () => await finishRisk(state.reason, platformName))
      }
      if (state.phase === 'failed') handleFailure(state.error)
    }
  }
}

/** 等用户回「已完成验证」的时限（秒），取自上游 43958528 */
const VERIFY_INPUT_TIMEOUT = 120

/** 只走人机 / 风控验证一路的扫码登录（快手、小红书），平台差异全部由这里注入 */
export interface CaptchaQrLoginSpec {
  /** 日志前缀，如 `[快手登录]` */
  logTag: string
  /** 平台名，只用来拼风控文案 */
  platformName: string
  /** 开一轮登录会话 */
  openSession: () => LoginSession
  /** 出图并返回要发的消息；出不了图时抛 */
  renderQrcode: (qrcode: Qrcode, expiresHint: string) => Promise<unknown>
  /** 落盘登录凭证，返回是否成功 */
  persist: (cookie: string) => boolean
  /** 发出提示并等用户确认完成验证；超时或没取到返回 false */
  waitForConfirm: (prompt: string, timeoutSeconds: number) => Promise<boolean>
  /** 人机验证提示，参数是验证页地址（可能为空串） */
  verifyPrompt: (url: string) => string
  /** 服务端要的不是人机验证时的提示 */
  nonCaptchaNotice: string
}

/**
 * 只支持人机验证的扫码登录流程。扫码窗口自己计时；确认阶段照上游 43958528 不另设定时器，
 * 只受 watch() 的 `timeoutMs` 约束，与 `douyin/login.ts` 的 `dylogin` 计时相同。
 *
 * 不订阅 `session:error`：抖音订阅它是为了还原「验证码答错」，人机验证这一路没有答错的概念。
 * @param e 消息事件
 * @param spec 平台差异
 * @returns 固定 true，交回命令框架
 */
export const runCaptchaQrLogin = async (
  e: Parameters<typeof createLoginMessageTracker>[0],
  spec: CaptchaQrLoginSpec
): Promise<boolean> => {
  const login = createLoginSettler(e, spec.logTag)
  const { tracker, finish, bail, handleTimeout, stopWatch } = login

  /**
   * 收口一次引擎给出的失败
   * @param error 引擎给出的错误
   * @throws LoginWatchStopped 恒抛
   */
  const handleFailure = (error: AmagiError): never => {
    // 叫停后引擎下一轮开头必报 INTERNAL_ERROR，结论已被先到的终态占住，这时打 warn 只会让超时看着像引擎故障
    if (!login.signal.aborted) kkkLogger.warn(`${spec.logTag} 会话结束于失败态: kind=${error.kind} code=${error.code}`)
    if (error.kind === 'risk') return stopWatch(async () => await login.finishRisk(error.message, spec.platformName))
    if (login.scanned && error.code === 'COOKIE_EXPIRED') return stopWatch(handleTimeout)
    return stopWatch(async () => await finish(`登录未完成：${error.message}`))
  }

  try {
    await spec.openSession().watch({
      signal: login.signal,
      // 确认阶段的总上限就是它：扫码后只清掉扫码定时器，不另设窗口；不传的话引擎默认停在二维码的 expiresAt 上
      timeoutMs: LOGIN_RECALL_DEADLINE_MS + CONFIRM_TIMEOUT,
      onQrcode: async qrcode => {
        const scan = login.armScan(qrcode.expiresInSec)
        kkkLogger.mark(`${spec.logTag} 二维码已获取，有效期 ${qrcode.expiresInSec} 秒`)
        await tracker.send(await spec.renderQrcode(qrcode, scan.expiresHint))
        login.markQrSent()
      },
      onScanned: async () => {
        // 叫停后在途那一轮带回的扫码不算数：结论已定，再提示「请确认」只会误导
        if (!login.acceptScanned()) return
        await tracker.recallAll()
        await tracker.send('二维码已扫描，请在手机上确认登录')
      },
      onChallenge: async <C extends LoginChallenge>(challenge: C) => {
        // 同上，已判死的会话不能再让用户去验证；settle 已被占住，这里的 task 不会生效
        await login.beginChallenge()

        if (challenge.kind !== 'captcha') return stopWatch(async () => await bail(spec.nonCaptchaNotice))

        if (!(await spec.waitForConfirm(spec.verifyPrompt(challenge.imageUrl), VERIFY_INPUT_TIMEOUT))) {
          return stopWatch(async () => await bail('等待验证超时，登录已取消'))
        }
        // 平台不校验票据：验证由服务端按会话解除，answer() 只合并调用方带回的 cookie
        // 条件类型在 C 未解析前无法证明，断言只是替编译器收口，与 douyin/login.ts 那处相同
        return { ticket: '' } as ChallengeAnswer<C>
      },
      onSuccess: credential => {
        const task = async (): Promise<void> => {
          if (!credential.cookie) {
            await finish('已确认登录，但服务端未下发登录凭证，请稍后重试')
            return
          }
          if (!spec.persist(credential.cookie)) {
            await finish('登录已确认，但凭证写入 cookies.yaml 失败，请检查文件权限后重新登录')
            return
          }
          await finish('登录成功！用户登录凭证已保存至cookies.yaml')
        }
        return login.succeed(task)
      },
      onError: error => handleFailure(error),
      onState: state => login.onState(state, handleFailure, spec.platformName)
    })
  } catch (error) {
    login.settleCrash(error, () => login.handleLoginError(error))
  }

  // 引擎截止与取消都经 onError 收口，只有 watch() 不经任何回调直接返回时 settle 才是空的，按等待超时处理
  await login.close(handleTimeout)

  return true
}
