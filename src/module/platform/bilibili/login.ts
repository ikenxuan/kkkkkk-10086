import { Common, Config, Render } from '@/module/utils/index'
import { buildAmagiRequestConfig, getAmagiClient } from '@/module/utils/amagi/amagi-client'
import * as QRCode from 'qrcode'
import fs from 'node:fs'
import { join } from 'node:path'
import { readString } from '@/module/utils/primitives/record'
import { resolveTriggerAvatarUrl, type AvatarTriggerEvent } from '@/module/utils/primitives/avatar'
import type { MessageEvent } from '@/types/message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import {
  CONFIRM_TIMEOUT,
  createLoginMessageTracker,
  LOGIN_RECALL_DEADLINE_MS,
  LoginWatchStopped,
  scanWindow
} from '@/module/platform/common/login-session'

/**
 * 登录流程用的事件对象，与 douyin/login.ts 的 `DouyinLoginEvent` 一致。
 *
 * 继承 `AvatarTriggerEvent` 是为二维码中心那张头像；`reply` 必填是因为这条路径由命令触发。
 * `bot.recallMsg`（用来收掉过期的二维码）的声明见 `@/types/trss-yunzai`。
 */
export type BilibiliLoginEvent = AvatarTriggerEvent & Pick<MessageEvent, 'bot'> & Required<Pick<MessageEvent, 'reply'>>

/**
 * 处理哔哩哔哩登录流程
 * @param e 消息对象
 */
export const bilibiliLogin = async (e: BilibiliLoginEvent): Promise<void> => {
  const tracker = createLoginMessageTracker(e, '[B站登录]')
  let qrcodeMsgId: unknown
  /** 二维码已扫描的提示只发一次，超时文案也按它分扫码前后 */
  let scanned = false
  /** 终态该做什么：onState 是同步回调没法 await，统一记在这里等 watch() 退出后再跑 */
  let settle: (() => Promise<void>) | undefined
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  /** 扫码窗口到点时当场发起的撤回：B站扫码窗口正顶在 110 秒决策线上，等 watch() 返回再撤就过线了 */
  let pendingRecall: Promise<void> | undefined

  /**
   * 收掉登录过程里的消息后给出结论
   * @param message 给用户的结论文案
   */
  const finish = async (message: string): Promise<void> => {
    await pendingRecall
    // 再撤一次兜住到点之后才登记的消息（如二维码图到点后才发出）；recallAll 先摘表，不会双撤
    await tracker.recallAll()
    await e.reply(message, true)
  }

  /**
   * 处理登录成功
   * @param cookie 会话引擎从 set-cookie 合并出来的登录凭证
   * @param raw 会话给出的 `credential.raw`，即 qrcode/status 的响应体，refresh_token 在它的 `data` 里
   */
  const handleLoginSuccess = async (cookie: string, raw: unknown): Promise<void> => {
    // mergeSetCookie 在 set-cookie 为空时原样返回旧值，判空才不会让 yaml 落成 `bilibili: null` 还回「凭证已保存」
    if (!cookie) {
      // 不打印凭证本体：这个响应正常情况下就带着 cookie，打进日志等于把凭证写进磁盘
      kkkLogger.error('[B站登录] 扫码已确认，但 data.data.headers.set-cookie 没取到内容，cookies.yaml 未改动')
      await finish('扫码已确认，但没能从响应里取到登录凭证，cookies.yaml 未改动。请重试，或用「#设置B站ck」手动填入。')
      return
    }

    const refreshToken = readString(raw, ['data', 'refresh_token'])?.trim()
    if (!refreshToken) kkkLogger.warn('[B站登录] 本次登录未返回 refresh_token，后续无法续期，只能重新扫码')

    // 两个键一次写盘：分两次写时第二次失败会留下新 cookie 配旧令牌，续期必然失败；取不到令牌写空串，免得旧令牌和新 cookie 凑成一组
    if (!Config.ModifyPro('cookies', { bilibili: cookie, bilibiliRefreshToken: refreshToken ?? '' })) {
      kkkLogger.error('[B站登录] 登录凭证写入 cookies.yaml 失败，本次登录态未保存')
      await finish('登录已确认，但凭证写入 cookies.yaml 失败，请检查文件权限后重新登录')
      return
    }
    await finish('登录成功！用户登录凭证已保存至cookies.yaml')
  }

  /** 处理二维码已扫描但未确认 */
  const handleQrScanned = async (): Promise<void> => {
    await tracker.send('二维码已扫码，未确认')
    await tracker.recall(qrcodeMsgId)
  }

  /** 处理二维码失效 */
  const handleQrExpired = async (): Promise<void> => {
    await finish('二维码已失效')
  }

  /** 处理手机端点了取消（86083）。v6 把这个码归到 default，会一直轮询下去 */
  const handleQrRejected = async (): Promise<void> => {
    await finish('已在手机端取消登录')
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
    kkkLogger.error('轮询二维码状态时发生错误:', detail)
    await finish('登录过程中发生错误，请重试')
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
   * 记下终态处理并立刻退出 watch()
   * @param task watch() 退出后由外层 await 的终态处理
   * @throws LoginWatchStopped 恒抛。先 abort 是留一手：引擎万一吞了这个异常，下一轮开头的 signal 检查照样能收口
   */
  const stopWatch = (task: () => Promise<void>): never => {
    stop(task)
    throw new LoginWatchStopped('bilibili login watch stopped')
  }

  try {
    await getAmagiClient().bilibili.login.qrcode(buildAmagiRequestConfig()).watch({
      signal: abort.signal,
      // 沿用 v6 的 3 秒节奏，默认 1 秒对 B站这条接口太密
      minIntervalMs: 3000,
      // 确认阶段的总上限就是它：扫码后只清掉扫码定时器，不另设窗口；不传的话引擎默认停在二维码 180 秒的 expiresAt 上
      timeoutMs: LOGIN_RECALL_DEADLINE_MS + CONFIRM_TIMEOUT,
      onQrcode: async qrcode => {
        const scan = scanWindow(qrcode.expiresInSec)
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          pendingRecall = tracker.recallAll()
          stop(handleTimeout)
        }, scan.ms)
        const qrimg = await QRCode.toDataURL(qrcode.content) // 将二维码URL转换为base64图片
        const base64Data = qrimg ? qrimg.replace(/^data:image\/\w+;base64,/, '') : '' // 提取base64数据
        const buffer = Buffer.from(base64Data, 'base64') // 将base64数据转换为Buffer
        await Common.mkdir(Common.tempDri.default)
        fs.writeFileSync(join(Common.tempDri.default, 'BilibiliLoginQrcode.png'), new Uint8Array(buffer)) // 将二维码图片保存到临时目录

        // 发送免责声明和二维码
        await tracker.send('免责声明:\n您将通过扫码完成获取哔哩哔哩网页端的用户登录凭证（ck），该ck将用于请求哔哩哔哩WEB API接口。\n本BOT不会上传任何有关你的信息到第三方，所配置的 ck 只会用于请求官方 API 接口。\n我方仅提供视频解析及相关哔哩哔哩内容服务,若您的账号封禁、被盗等处罚与我方无关。\n害怕风险请勿扫码 ~')
        qrcodeMsgId = await tracker.send(
          await Render('bilibili/qrcodeImg', {
            share_url: qrcode.content,
            avatarUrl: resolveTriggerAvatarUrl(e),
            expiresHint: scan.expiresHint
          })
        )
      },
      onScanned: async () => {
        // 叫停后在途那一轮带回的扫码不算数：结论已定，再提示「未确认」只会误导
        if (scanned || abort.signal.aborted) return
        scanned = true
        if (timer) clearTimeout(timer)
        await handleQrScanned()
      },
      onSuccess: credential => {
        const task = async (): Promise<void> => await handleLoginSuccess(credential.cookie.trim(), credential.raw)
        // 照上游成功覆盖超时：其余终态都抛哨兵跳出循环，能抢在 success 前占住 settle 的只有扫码定时器
        settle = task
        return stopWatch(task)
      },
      onError: error => {
        // 扫码后的引擎截止是确认超时，不是出错
        if (scanned && error.code === 'COOKIE_EXPIRED') return stopWatch(handleTimeout)
        return stopWatch(() => handleLoginError(error))
      },
      onState: state => {
        // 循环从不读 finished，终态得自己叫停，否则会一路轮询到超时
        if (state.phase === 'expired') stopWatch(handleQrExpired)
        if (state.phase === 'rejected') stopWatch(handleQrRejected)
        if (state.phase === 'risk') stopWatch(() => handleLoginError(`触发风控：${state.reason}`))
        if (state.phase === 'challenge') stopWatch(() => handleLoginError('扫码登录不支持额外验证'))
        if (state.phase === 'failed') stopWatch(() => handleLoginError(state.error))
      }
    })
  } catch (error) {
    // 哨兵只是用来退出轮询循环，真异常才走错误处理；定时器先叫停时 abort 引出的异常不能盖掉超时结论
    if (!(error instanceof LoginWatchStopped)) settle ??= async () => await handleLoginError(error)
  }

  if (timer) clearTimeout(timer)
  // 引擎截止与取消都经 onError 收口，只有 watch() 不经任何回调直接返回时 settle 才是空的，按二维码失效处理
  await (settle ?? handleQrExpired)()
}

/**
 * B站登录态续期：用旧 cookie + 旧 refresh_token 走官方续期通道，换回新 cookie 与新 refresh_token。
 *
 * 两者必须整组替换：服务端在续期最后一步就作废了旧令牌。续期失败时不动配置，用户可重新扫码。
 * @param e 消息事件，只用它回复
 */
export const bilibiliRefreshLogin = async (e: Pick<BilibiliLoginEvent, 'reply'>): Promise<void> => {
  try {
    const cookie = Config.cookies.bilibili
    const refreshToken = Config.bilibiliRefreshToken
    if (!cookie) {
      await e.reply('还没有配置 B站 cookie，请先执行 B站扫码登录', true)
      return
    }
    if (!refreshToken) {
      await e.reply('没有可用的续期令牌（refresh_token）：请重新执行一次 B站扫码登录，新的登录会把令牌一并保存', true)
      return
    }

    const result = await getAmagiClient().bilibili.refreshCredential({ cookie, refreshToken }, buildAmagiRequestConfig())
    if (!result.ok) {
      kkkLogger.warn(`[B站续期] 失败：kind=${result.error.kind} code=${result.error.code} ${result.error.message}`)
      await e.reply(`B站登录态续期失败：${result.error.message}`, true)
      return
    }

    // 一次写两个键：旧令牌此刻已被服务端作废，只写进去一半等于两边都用不了
    if (!Config.ModifyPro('cookies', { bilibili: result.credential.cookie, bilibiliRefreshToken: result.credential.refreshToken })) {
      kkkLogger.error('[B站续期] 新凭证写入 cookies.yaml 失败')
      await e.reply('B站已完成续期，但新凭证没能写进 cookies.yaml；旧令牌已被服务端作废，请重新执行 B站扫码登录', true)
      return
    }
    kkkLogger.mark('[B站续期] 新 cookie 与 refresh_token 已保存')
    await e.reply('B站登录态已续期，新的 cookie 与续期令牌已保存', true)
  } catch (error) {
    kkkLogger.error('[B站续期] 续期流程出错', error)
    await e.reply('续期过程中发生错误，请重试', true)
  }
}
