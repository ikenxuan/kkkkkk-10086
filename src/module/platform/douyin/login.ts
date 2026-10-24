import fs from 'node:fs'
import { join } from 'node:path'
import type { ChallengeAnswer, LoginChallenge } from '@ikenxuan/amagi'
import { buildAmagiRequestConfig, getAmagiClient } from '@/module/utils/amagi/amagi-client'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { isRecord } from '@/module/utils/primitives/record'
import { readImageBytes } from '@/module/utils/render/image-payload'
import { resolveTriggerAvatarUrl, type AvatarTriggerEvent } from '@/module/utils/primitives/avatar'
import type { MessageEvent } from '@/types/message'
import { Common, Config, Render } from '@/module/utils/index'
import { kkkLogger } from '@/module/utils/primitives/logger'

/**
 * 下面这几个常量原样取自上游 3cf285ae（`platform/douyin/login.ts`），逐条的来历：
 *
 * - {@link SCAN_TIMEOUT}：上游按「消息可撤回窗口」定的 2 分钟。
 * - {@link CONFIRM_TIMEOUT}、{@link CODE_INPUT_TIMEOUT}、{@link CODE_MAX_ATTEMPTS}：
 *   上游没写理由，这里也不替它编一个，只记下取值与出处。
 * - {@link REQUIRED_COOKIES}：上游列的那几个键，缺任何一个都只是告警而非失败 ——
 *   抖音并非每次登录都把它们全下发。
 */

/** 等待用户扫码的时限上限，与消息可撤回窗口（2 分钟）对齐；二维码本身更早失效时以它为准 */
const SCAN_TIMEOUT = 120_000

/** 扫码后等待手机确认或完成二次验证的时限 */
const CONFIRM_TIMEOUT = 180_000

/** 等待用户回填短信验证码的时限（秒） */
const CODE_INPUT_TIMEOUT = 90

/** 短信验证码允许的重试次数 */
const CODE_MAX_ATTEMPTS = 3

/** 6 位数字验证码 */
const CODE_PATTERN = /^\d{6}$/

/** 登录凭证里需要确认下发的关键 cookie */
const REQUIRED_COOKIES = ['sessionid', 'sessionid_ss', 'sid_guard', 'uid_tt', 'uid_tt_ss', 'ttwid']

/**
 * 登录流程使用的事件对象。
 *
 * 继承 `AvatarTriggerEvent` 的理由同 `bilibili/login.ts`：二维码中心那张头像要按
 * 宿主事件真实声明过的字段取，而不是自己编一个形状。`bot.recallMsg` 的声明见
 * `@/types/trss-yunzai`。
 */
export type DouyinLoginEvent = AvatarTriggerEvent & Pick<MessageEvent, 'bot'> & Required<Pick<MessageEvent, 'reply'>>

/** 登录选项 */
export interface DouyinLoginOptions {
  /**
   * 交互式获取短信验证码
   * @param prompt 要发给用户的提示文案，由调用方负责发出
   * @param timeoutSeconds 等待上限（秒），取 CODE_INPUT_TIMEOUT；超时或没取到就返回空串
   */
  waitForCode?: (prompt: string, timeoutSeconds: number) => Promise<string>
}

/** 中止哨兵：从回调里抛出它只为退出 watch() 的轮询循环，不代表登录失败，与 utils/amagi/soft-error.ts 那个 AmagiError 无关 */
class LoginWatchStopped extends Error {}

const getMessageId = (msg: unknown): unknown => {
  if (!isRecord(msg)) return undefined
  return msg.message_id || msg.messageId
}

/**
 * 登录过程中发出的消息，全部登记在这里，结束时统一撤回，避免二维码留在群里
 * @param e 消息事件
 */
const createMessageTracker = (e: DouyinLoginEvent) => {
  const messageIds: unknown[] = []

  return {
    /**
     * 发送并登记一条消息
     * @param message 消息内容
     */
    async send (message: unknown): Promise<unknown> {
      const sent = await e.reply(message, true)
      const id = getMessageId(sent)
      if (id) messageIds.push(id)
      return sent
    },

    /** 撤回目前登记的全部消息 */
    async recallAll (): Promise<void> {
      const pending = messageIds.splice(0, messageIds.length)
      await Promise.all(pending.map(async id => {
        try {
          await e.bot?.recallMsg?.(e, id)
        } catch (error) {
          kkkLogger.debug(`[抖音登录] 撤回消息失败: ${getErrorMessage(error)}`)
        }
      }))
    }
  }
}

/**
 * 保存登录凭证
 * @param cookie 完整登录 cookie
 * @returns 是否真的落盘；`Config.modify` 的 false 必须上抛，否则扫码白费却报成功
 */
const persistCookie = (cookie: string): boolean => {
  const present = new Set(cookie.split(';').map(pair => pair.split('=')[0]?.trim() ?? ''))
  const missing = REQUIRED_COOKIES.filter(name => !present.has(name))
  if (missing.length > 0) {
    kkkLogger.warn(`[抖音登录] 以下 cookie 未在本次登录中下发：${missing.join(', ')}`)
  }

  if (!Config.modify('cookies', 'douyin', cookie)) {
    kkkLogger.error('[抖音登录] 登录凭证写入 cookies.yaml 失败，本次登录态未保存')
    return false
  }
  kkkLogger.mark('[抖音登录] 登录凭证已保存至 cookies.yaml')
  return true
}

/**
 * 抖音扫码登录
 *
 * 协议层在 `@ikenxuan/amagi` 的登录会话引擎里，这里只负责与用户的交互和终态收口，
 * 全程不启动浏览器。
 * @param e 消息事件
 * @param options 登录选项
 */
export const dylogin = async (
  e: DouyinLoginEvent,
  options: DouyinLoginOptions = {}
): Promise<boolean> => {
  const tracker = createMessageTracker(e)
  const waitForCode = options.waitForCode
  /** 扫码提示只发一次，两段超时的文案也看它 */
  let scanned = false
  /** 短信验证码已发出，重试时不再发第二条 */
  let codeSent = false
  /** 已向服务端提交过验证码，用来把「验证失败」和其它失败分开 */
  let verifySubmitted = false
  /** 闭包计数器：答错后引擎照旧轮询并再次回调 onChallenge，用掉的机会数只能记在会话外面 */
  let attempt = 0
  /** 下一次向用户要验证码时的提示文案 */
  let prompt = ''
  /** 终态该做什么：onState 是同步回调没法 await，统一记在这里等 watch() 退出后再跑 */
  let settle: (() => Promise<void>) | undefined
  /** answer() 失败不抛，失败原因只进事件总线，答错验证码的提示靠它还原 */
  let busError: { code: string, message: string } | undefined
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined

  /**
   * 收掉登录过程里的消息后给出结论
   * @param message 给用户的结论文案
   */
  const finish = async (message: string): Promise<void> => {
    await tracker.recallAll()
    await e.reply(message, true)
  }

  /**
   * 二次验证半途退出：提示按 v6 的顺序先发再连同二维码一起撤回
   * @param message 给用户的提示文案
   */
  const bail = async (message: string): Promise<void> => {
    await tracker.send(message)
    await tracker.recallAll()
  }

  /** 等待超时。扫码前后是两段独立的窗口，文案也不同 */
  const handleTimeout = async (): Promise<void> => {
    await finish(scanned ? '等待手机确认超时，登录已取消' : '登录超时！二维码已失效！')
  }

  /**
   * 登录中断在错误上
   * @param detail 只进日志的错误详情，不发给用户
   */
  const handleLoginError = async (detail: unknown): Promise<void> => {
    kkkLogger.error('[抖音登录] 登录流程出错', detail)
    await finish('登录过程出错，请查看控制台日志')
  }

  /**
   * 记下终态处理并叫停轮询，先到的终态说话
   * @param task watch() 退出后由外层 await 的终态处理
   */
  const stop = (task: () => Promise<void>): void => {
    settle ??= task
    abort.abort()
  }

  /**
   * 同上，但用在 watch() 的回调里
   * @param task 终态处理
   * @throws LoginWatchStopped 恒抛。先 abort 是留一手：引擎万一吞了这个异常，下一轮开头的 signal 检查照样能收口
   */
  const stopWatch = (task: () => Promise<void>): never => {
    stop(task)
    throw new LoginWatchStopped('douyin login watch stopped')
  }

  /**
   * 换上下一段等待窗口。两段窗口都由这里的定时器控制，不塌成引擎的单个 timeoutMs
   * @param ms 本段窗口时长（毫秒）
   */
  const armTimeout = (ms: number): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => stop(handleTimeout), ms)
  }

  /**
   * 收口一次失败。验证码被否是唯一还能再来一次的失败
   * @param error 引擎给出的错误
   * @throws LoginWatchStopped 机会用尽或与验证码无关的失败一律叫停
   */
  const handleFailure = (error: { code: string, message: string }): void => {
    // 还有机会就什么都不做：引擎照旧轮询，下一次 onChallenge 会带着剩余次数重新要码
    if (verifySubmitted && error.code === 'PARAM_INVALID' && attempt < CODE_MAX_ATTEMPTS) return
    stopWatch(verifySubmitted
      ? async () => await bail(`验证失败：${error.message}`)
      : async () => await handleLoginError(error))
  }

  // 摘监听器要的是装上去的那个函数对象，所以先留个槽；`getAmagiClient()` 自己可能抛，不能挪出 try
  let detachSessionError: (() => void) | undefined

  try {
    // 不套 wrapAmagiClient：它把每个函数值都包成 async，同步的 qrcode() 会变成 Promise，.watch() 直接是 undefined
    const client = getAmagiClient()
    const onSessionError = (payload: { error: { code: string, message: string } }): void => { busError = payload.error }
    client.events.on('session:error', onSessionError)
    detachSessionError = () => { client.events.off('session:error', onSessionError) }

    await tracker.send('免责声明:\n您将通过扫码完成获取抖音网页端的用户登录凭证（ck），该ck将用于请求抖音 WEB API 接口。\n本BOT不会上传任何有关你的信息到第三方，所配置的 ck 只会用于请求官方 API 接口。\n我方仅提供视频解析及相关抖音内容服务，若您的账号封禁、被盗等处罚与我方无关。\n害怕风险请勿扫码 ~')

    await client.douyin.login.qrcode(buildAmagiRequestConfig()).watch({
      signal: abort.signal,
      // 只当兜底上限：两段窗口由 armTimeout 控，不传的话引擎默认停在二维码的 expiresAt 上，会把确认阶段一起掐掉
      timeoutMs: SCAN_TIMEOUT + CONFIRM_TIMEOUT,
      onQrcode: async qrcode => {
        // 二维码实际只有约 60 秒有效期，等到 2 分钟才提示超时会让用户白等
        const validFor = qrcode.expiresInSec
        armTimeout(validFor > 0 ? Math.min(validFor * 1000, SCAN_TIMEOUT) : SCAN_TIMEOUT)
        kkkLogger.mark(`[抖音登录] 二维码已获取，有效期 ${validFor} 秒`)

        const rendered = await Render('douyin/qrcodeImg', {
          share_url: qrcode.content,
          avatarUrl: resolveTriggerAvatarUrl(e)
        })
        const qrcodeImage = rendered ? rendered[0] : undefined
        if (!qrcodeImage) throw new Error('生成二维码图片失败')

        // 顺手落一份到 temp：图被适配器吞掉或被撤回后，这是唯一还能拿到二维码的地方
        const qrcodeBytes = readImageBytes(qrcodeImage)
        if (qrcodeBytes) {
          await Common.mkdir(Common.tempDri.default)
          fs.writeFileSync(join(Common.tempDri.default, 'DouyinLoginQrcode.png'), new Uint8Array(qrcodeBytes))
        }

        await tracker.send(rendered)
      },
      onScanned: async () => {
        if (scanned) return
        scanned = true
        armTimeout(CONFIRM_TIMEOUT)
        await tracker.recallAll()
        await tracker.send('二维码已扫码，请在手机上授权以登录')
      },
      onChallenge: async <C extends LoginChallenge>(challenge: C) => {
        // 先确认有人能把验证码递回来：没有交互上下文时发出去的短信没人消费，白扣一次账号的发码额度
        if (typeof waitForCode !== 'function') {
          return stopWatch(async () => await bail('此次登录需要短信二次验证，但当前运行环境没有验证码输入上下文。请改用「#设置抖音ck」手动保存 ck。'))
        }

        // 「普通账号 mobile_sms_verify / 辅助验证 assist_mobile_sms_verify」的挑选已由会话引擎内化，这里只认它挑不出短信方式的那种
        if (challenge.kind !== 'sms') {
          kkkLogger.warn(`[抖音登录] 服务端给出的验证方式均不支持: ${challenge.kind}`)
          return stopWatch(async () => await bail(`账号触发了二次验证，但当前仅支持短信验证码，服务端给出的方式为：${challenge.kind}`))
        }

        // 第 2 次起说明上一次的答案被服务端否了，原因只能从总线上捞
        if (attempt > 0) {
          if (busError) handleFailure(busError)
          prompt = `验证码错误，请重新发送（剩余 ${CODE_MAX_ATTEMPTS - attempt} 次机会）`
        }

        if (!codeSent) {
          const sent = await challenge.sendCode()
          if (!sent.ok) {
            return stopWatch(async () => await bail(`短信验证码发送失败：${sent.error.message}`))
          }
          codeSent = true
          kkkLogger.mark(`[抖音登录] 二次验证方式: ${challenge.availableWays.join('、')}`)
          const target = challenge.maskedMobile || '扫码设备绑定的手机号'
          prompt = `此次登录需要二次验证\n6 位数验证码已发送至 ${target}\n请在 ${CODE_INPUT_TIMEOUT} 秒内直接回复该验证码`
        }

        while (attempt < CODE_MAX_ATTEMPTS) {
          attempt += 1
          const code = (await waitForCode(prompt, CODE_INPUT_TIMEOUT)).trim()

          // 宿主的 awaitContext 超时时自己会先回一句，这里只补「流程到此为止」
          if (!code) {
            return stopWatch(async () => await bail('等待验证码超时，登录已取消'))
          }

          if (!CODE_PATTERN.test(code)) {
            if (attempt >= CODE_MAX_ATTEMPTS) {
              return stopWatch(async () => await bail('输入格式不正确，登录已取消'))
            }
            prompt = `请只发送 6 位数字验证码（剩余 ${CODE_MAX_ATTEMPTS - attempt} 次机会）`
            continue
          }

          verifySubmitted = true
          // 每次提交都给确认阶段换一段新窗口：v6 在二次验证通过后同样重置过 deadline
          armTimeout(CONFIRM_TIMEOUT)
          // 条件类型在 C 未解析前无法证明，断言只是替编译器收口，不是类型不匹配
          return { code } as ChallengeAnswer<C>
        }

        // 机会用尽，v6 在这里同样是静默收尾，该发的提示上面已经发过
        return stopWatch(async () => await tracker.recallAll())
      },
      onSuccess: credential => stopWatch(async () => {
        // answer() 没有「已受理」回调，能确定二次验证通过的最早时刻就是登录成功
        if (verifySubmitted) {
          kkkLogger.mark('[抖音登录] 二次验证通过')
          await tracker.send('验证通过，正在完成登录…')
        }
        if (!credential.cookie) {
          await finish('已确认登录，但服务端未下发登录凭证，请稍后重试')
          return
        }
        if (!persistCookie(credential.cookie)) {
          await finish('登录已确认，但凭证写入 cookies.yaml 失败，请检查文件权限后重新登录')
          return
        }
        await finish('登录成功！用户登录凭证已保存至cookies.yaml')
      }),
      onError: error => handleFailure(error),
      onState: state => {
        // 循环从不读 finished，终态得自己叫停，否则会一路轮询到超时
        if (state.phase === 'expired') stopWatch(async () => await finish('二维码已失效，请重新发起登录'))
        if (state.phase === 'rejected') stopWatch(async () => await finish('已在手机端取消登录'))
        if (state.phase === 'risk') {
          kkkLogger.warn(`[抖音登录] 命中风控: ${state.reason}`)
          stopWatch(async () => await finish(`登录请求被抖音风控拦截：${state.reason}\n请稍后再试`))
        }
        if (state.phase === 'failed') handleFailure(state.error)
      }
    })
  } catch (error) {
    // 哨兵只是用来退出轮询循环，真异常才走错误处理
    if (!(error instanceof LoginWatchStopped)) settle ??= async () => await handleLoginError(error)
  }

  if (timer) clearTimeout(timer)
  // 实例是缓存共用的，不摘监听器下一轮登录会把这一轮的 busError 一起写
  detachSessionError?.()
  // watch() 自己跑到上限收口时 settle 还是空的，按等待超时处理
  await (settle ?? handleTimeout)()

  return true
}
