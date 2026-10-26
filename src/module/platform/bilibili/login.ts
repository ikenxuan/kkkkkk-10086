import { Common, Config, Render } from '@/module/utils/index'
import { buildAmagiRequestConfig, getAmagiClient } from '@/module/utils/amagi/amagi-client'
import * as QRCode from 'qrcode'
import fs from 'node:fs'
import { join } from 'node:path'
import { isRecord } from '@/module/utils/primitives/record'
import { resolveTriggerAvatarUrl, type AvatarTriggerEvent } from '@/module/utils/primitives/avatar'
import type { MessageEvent } from '@/types/message'
import { kkkLogger } from '@/module/utils/primitives/logger'

/**
 * 登录流程用的事件对象，与 douyin/login.ts 的 `DouyinLoginEvent` 一致。
 *
 * 继承 `AvatarTriggerEvent` 是为二维码中心那张头像；`reply` 必填是因为这条路径由命令触发。
 * `bot.recallMsg`（用来收掉过期的二维码）的声明见 `@/types/trss-yunzai`。
 */
export type BilibiliLoginEvent = AvatarTriggerEvent & Pick<MessageEvent, 'bot'> & Required<Pick<MessageEvent, 'reply'>>

/** 中止哨兵：从回调里抛出它只为退出 watch() 的轮询循环，不代表登录失败，与 utils/amagi/soft-error.ts 那个 AmagiError 无关 */
class LoginWatchStopped extends Error {}

/** 取回复消息的 id。只读 `message_id`，不像 douyin/login.ts 那样回退到 `messageId`，不扩大可撤回消息的范围 */
const getMessageId = (msg: unknown): unknown => {
  return isRecord(msg) ? msg.message_id : undefined
}

/**
 * 处理哔哩哔哩登录流程
 * @param e 消息对象
 */
export const bilibiliLogin = async (e: BilibiliLoginEvent): Promise<void> => {
  const messageIds: unknown[] = [] // 存储消息ID的数组
  let qrcodeMsgId: unknown
  /** 二维码已扫描的提示只发一次 */
  let hasScanned = false
  /** 终态该做什么：onState 是同步回调没法 await，统一记在这里等 watch() 退出后再跑 */
  let settle: (() => Promise<void>) | undefined
  const abort = new AbortController()

  /** 批量撤回消息 */
  const recallMessages = async (): Promise<void> => {
    await Promise.all(messageIds.filter(id => id).map(async (id) => {
      try {
        await e.bot?.recallMsg?.(e, id)
      } catch { }
    }))
  }

  /**
   * 处理登录成功
   * @param cookie 会话引擎从 set-cookie 合并出来的登录凭证
   */
  const handleLoginSuccess = async (cookie: string): Promise<void> => {
    // mergeSetCookie 在 set-cookie 为空时原样返回旧值，判空才不会让 yaml 落成 `bilibili: null` 还回「凭证已保存」
    if (!cookie) {
      // 不打印凭证本体：这个响应正常情况下就带着 cookie，打进日志等于把凭证写进磁盘
      kkkLogger.error('[B站登录] 扫码已确认，但 data.data.headers.set-cookie 没取到内容，cookies.yaml 未改动')
      await e.reply('扫码已确认，但没能从响应里取到登录凭证，cookies.yaml 未改动。请重试，或用「#设置B站ck」手动填入。', true)
      await recallMessages()
      return
    }

    Config.modify('cookies', 'bilibili', cookie)
    await e.reply('登录成功！用户登录凭证已保存至cookies.yaml', true)
    await recallMessages()
  }

  /** 处理二维码已扫描但未确认 */
  const handleQrScanned = async (): Promise<void> => {
    const scannedMsg = await e.reply('二维码已扫码，未确认', true)
    messageIds.push(getMessageId(scannedMsg))

    // 撤回原二维码消息
    try {
      if (qrcodeMsgId) {
        await e.bot?.recallMsg?.(e, qrcodeMsgId)
      }
    } catch { }

    // 从消息ID列表中移除已撤回的消息
    const index = messageIds.indexOf(qrcodeMsgId)
    if (index > -1) {
      messageIds.splice(index, 1)
    }
  }

  /** 处理二维码失效 */
  const handleQrExpired = async (): Promise<void> => {
    await e.reply('二维码已失效', true)
    await recallMessages()
  }

  /** 处理手机端点了取消（86083）。v6 把这个码归到 default，会一直轮询下去 */
  const handleQrRejected = async (): Promise<void> => {
    await e.reply('已在手机端取消登录', true)
    await recallMessages()
  }

  /**
   * 登录中断在错误上
   * @param detail 只进日志的错误详情，不发给用户
   */
  const handleLoginError = async (detail: unknown): Promise<void> => {
    console.error('轮询二维码状态时发生错误:', detail)
    await e.reply('登录过程中发生错误，请重试', true)
    await recallMessages()
  }

  /**
   * 记下终态处理并立刻退出 watch()
   * @param task watch() 退出后由外层 await 的终态处理
   * @throws LoginWatchStopped 恒抛。先 abort 是留一手：引擎万一吞了这个异常，下一轮开头的 signal 检查照样能收口
   */
  const stopWatch = (task: () => Promise<void>): never => {
    settle = task
    abort.abort()
    throw new LoginWatchStopped('bilibili login watch stopped')
  }

  try {
    await getAmagiClient().bilibili.login.qrcode(buildAmagiRequestConfig()).watch({
      signal: abort.signal,
      // 沿用 v6 的 3 秒节奏，默认 1 秒对 B站这条接口太密
      minIntervalMs: 3000,
      // 不传 timeoutMs：默认取二维码的 expiresAt，B站策略给 180 秒，v6 那个 while (true) 到此有了上限
      onQrcode: async qrcode => {
        const qrimg = await QRCode.toDataURL(qrcode.content) // 将二维码URL转换为base64图片
        const base64Data = qrimg ? qrimg.replace(/^data:image\/\w+;base64,/, '') : '' // 提取base64数据
        const buffer = Buffer.from(base64Data, 'base64') // 将base64数据转换为Buffer
        await Common.mkdir(Common.tempDri.default)
        fs.writeFileSync(join(Common.tempDri.default, 'BilibiliLoginQrcode.png'), new Uint8Array(buffer)) // 将二维码图片保存到临时目录

        // 发送免责声明和二维码
        const disclaimerMsg = await e.reply('免责声明:\n您将通过扫码完成获取哔哩哔哩网页端的用户登录凭证（ck），该ck将用于请求哔哩哔哩WEB API接口。\n本BOT不会上传任何有关你的信息到第三方，所配置的 ck 只会用于请求官方 API 接口。\n我方仅提供视频解析及相关哔哩哔哩内容服务,若您的账号封禁、被盗等处罚与我方无关。\n害怕风险请勿扫码 ~') // 发送免责声明
        const qrcodeMsg = await e.reply(
          await Render('bilibili/qrcodeImg', {
            share_url: qrcode.content,
            avatarUrl: resolveTriggerAvatarUrl(e)
          }),
          true
        )

        qrcodeMsgId = getMessageId(qrcodeMsg)
        messageIds.push(getMessageId(disclaimerMsg), qrcodeMsgId) // 将消息ID存入数组
      },
      onScanned: async () => {
        if (hasScanned) return
        await handleQrScanned()
        hasScanned = true
      },
      onSuccess: credential => stopWatch(() => handleLoginSuccess(credential.cookie.trim())),
      onError: error => stopWatch(() => handleLoginError(error)),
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
    if (!(error instanceof LoginWatchStopped)) {
      await handleLoginError(error)
      return
    }
  }

  // watch() 自己跑到 expiresAt 收口时 settle 还是空的，按二维码失效处理
  await (settle ?? handleQrExpired)()
}
