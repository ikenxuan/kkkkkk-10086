import util from 'node:util'
import { registerErrorStrategy, renderErrorReport, sendErrorToAllMasters, sendErrorToMaster } from '@/module/utils/ErrorHandler/index'
import type { ErrorHandlerContext, ErrorStrategy, ErrorStrategyResult } from '@/module/utils/ErrorHandler/types'
import { bilibiliFetcher, buildAmagiRequestConfig } from '@/module/utils/amagi/amagi-client'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { isRecord, readPath, readString } from '@/module/utils/primitives/record'
import { readRiskVoucher } from './risk-voucher'
import { kkkLogger } from '@/module/utils/primitives/logger'

/** amagi 返回结构不固定，逐层向下取 data 作为业务数据 */
const pickPayload = (value: unknown): Record<string, unknown> | undefined => {
  const nested = readPath(value, ['data', 'data'])
  if (isRecord(nested)) return nested
  const data = readPath(value, ['data'])
  if (isRecord(data)) return data
  return isRecord(value) ? value : undefined
}

// 动态引入：二维码库常驻要占十几 MB，只有卡片渲染失败退回裸二维码时才用得上
const createQrImage = async (url: string): Promise<unknown> => {
  const { generateSync } = await import('@ikenxuan/qrcode')
  const base64 = generateSync({
    data: url,
    size: 800,
    dotsOptions: { dotType: 'rounded', color: 'rgba(0, 0, 0, 0.85)' },
    cornersSquareOptions: { cornerType: 'extra-rounded', color: 'rgba(0, 0, 0, 0.85)' },
    cornersDotOptions: { cornerType: 'dot', color: 'rgba(0, 0, 0, 0.85)' },
    backgroundOptions: { transparent: false, color: '#ffffff' }
  }, 'webp', 'base64')
  return globalThis.segment?.image ? globalThis.segment.image(`base64://${base64}`) : `base64://${base64}`
}

/** csrf 校验失败：ck 本身已经不可用，重试验证码没有意义 */
const CSRF_FAILED_CODE = -111

/**
 * 取出一次失败的业务错误码。失败虽是抛出来的 `AmagiError`，这里仍要认返回值形态：`match()` 读的 `ctx.error` 来自 ErrorHandler，不保证是 AmagiError。
 * 层级按 amagi 源码核对：`createErrorResponse` 把 B站 业务码放在顶层 `code`（`BaseResponse.code`），`error.code` 是 APIErrorType 上的同名字段作第二顺位，`rawError.code` 覆盖 `AmagiError` 与 Base.ts 自造错误对象。
 */
const getFailureCode = (value: unknown): number | undefined => {
  const code = readPath(value, ['code']) ??
    readPath(value, ['error', 'code']) ??
    readPath(value, ['rawError', 'code'])
  // 枚举里的码是字符串字面量（CSRF_ERROR = "-111"），而响应里的是数字，两种都归一成数字
  const numeric = typeof code === 'string' ? Number(code) : code
  return typeof numeric === 'number' && Number.isFinite(numeric) ? numeric : undefined
}

/** 取出一次失败的可读描述。与上游 `err.rawError?.errorDescription` 对齐：有信息量的那句在 `error` 子对象里，顶层 `message` 往往只是「请求失败」 */
const getFailureDescription = (value: unknown): string | undefined => {
  return readString(value, ['error', 'errorDescription']) ||
    readString(value, ['error', 'amagiMessage']) ||
    readString(value, ['rawError', 'errorDescription']) ||
    readString(value, ['rawError', 'amagiMessage']) ||
    readString(value, ['message'])
}

const parseVerifyMessage = (msg: unknown = ''): { validate: string | null, seccode: string | null } => {
  const text = String(msg).trim()
  const query = text.includes('?') ? text.slice(text.indexOf('?') + 1) : text
  const params = new URLSearchParams(query)
  return {
    validate: params.get('validate'),
    seccode: params.get('seccode')
  }
}

/** 回复一次验证失败。-111 是 csrf 校验失败，ck 已不带有效 bili_jct，再刷验证码也不会过，所以单独提示（同上游 riskControl.ts）；其余错误码带上接口给的描述，别退化成「请重试」 */
const replyVerifyFailure = async (
  event: ErrorHandlerContext['event'],
  failure: unknown
): Promise<void> => {
  if (getFailureCode(failure) === CSRF_FAILED_CODE) {
    await event?.reply?.('验证失败：当前 ck 的 csrf 校验没通过，建议用「#B站登录」重新配置 ck 以绕过风控。')
    return
  }
  const description = getFailureDescription(failure) || getErrorMessage(failure)
  await event?.reply?.(`验证失败: ${description}`)
}

export const bilibiliRiskControlStrategy: ErrorStrategy = {
  name: 'BilibiliRiskControl',

  match: ({ error, event }: ErrorHandlerContext): boolean => {
    return isRecord(error) && error.code === -352 && Boolean(readRiskVoucher(error)) && Boolean(event)
  },

  async handle (ctx: ErrorHandlerContext): Promise<ErrorStrategyResult> {
    const { error, event, options } = ctx
    const voucher = readRiskVoucher(error)
    if (!voucher) return 'continue'
    // 先确认有人能看到验证码：没有 event 时下面的申请纯属白跑，还会替用户消耗掉一次一次性的 v_voucher
    if (!event) return 'continue'

    kkkLogger.info('[BilibiliRiskControl] 检测到B站风控(-352)，开始申请验证码')
    // 自己接住申请失败：让它冒出去会被 handleBusinessError 的 catch 记成「策略执行失败」，丢掉下面那条带响应内容的日志 —— 这一步失败时唯一的线索就是它
    let verification: unknown
    try {
      verification = await bilibiliFetcher.requestCaptchaFromVoucher({
        v_voucher: voucher
      }, buildAmagiRequestConfig())
    } catch (applyError) {
      kkkLogger.error('[BilibiliRiskControl] 申请验证码失败:', util.inspect(applyError, { depth: 2 }))
      return 'continue'
    }

    const payload = pickPayload(verification)
    const geetest = isRecord(payload?.geetest) ? payload.geetest : undefined
    const gt = typeof geetest?.gt === 'string' ? geetest.gt : undefined
    const challenge = typeof geetest?.challenge === 'string' ? geetest.challenge : undefined
    const token = typeof payload?.token === 'string' ? payload.token : undefined
    if (!gt || !challenge || !token) {
      kkkLogger.error('[BilibiliRiskControl] 申请验证码失败:', util.inspect(verification, { depth: 2 }))
      return 'continue'
    }

    const verifyUrl = `https://karin-plugin-kkk-docs.vercel.app/geetest?v=3&gt=${gt}&challenge=${challenge}`

    // 优先出错误卡片（模板 `isVerification && verificationUrl` 那块把二维码画进卡片），渲染挂了才退回「文字 + 裸二维码 + 链接」；renderErrorReport 渲染失败返回的纯文本讲的是「业务出错」而不是「请扫码验证」，所以这里自己判断回退
    const card = await renderErrorReport(ctx, { isVerification: true, verificationUrl: verifyUrl })
    // 渲染失败时 renderErrorReport 返回的是纯文本（buildErrorMessage），拿它当卡片发没意义
    const cardRendered = card !== null && card !== undefined && typeof card !== 'string'
    // 写成函数而不是三元里的数组字面量：createQrImage 要加载二维码库并现算一张 800px 图，卡片渲出来时没必要白算；顺带避开 @stylistic/indent 对三元里多行数组的缩进要求
    const buildFallbackMessage = async (): Promise<unknown[]> => [
      '检测到B站风控，请在120秒内扫码完成验证后发送验证结果链接或参数。',
      await createQrImage(verifyUrl),
      verifyUrl
    ]
    const message = cardRendered ? [card, verifyUrl] : await buildFallbackMessage()

    await event?.reply?.(message)
    await sendErrorToMaster(ctx, message)
    await sendErrorToAllMasters(ctx, message)

    const plugin = options?.plugin
    if (typeof plugin?.awaitContext !== 'function') {
      await event?.reply?.('当前环境无法等待验证结果，请完成验证后重新发送命令。')
      return 'handled'
    }

    // 不传超时文案：宿主 setContext 有 resolve 时不发它，超时只会拿到 false
    const resultCtx = await plugin.awaitContext(false, 120)
    if (!resultCtx) {
      await event?.reply?.('验证超时，请重新发送命令')
      return 'handled'
    }
    const { validate, seccode } = parseVerifyMessage(readPath(resultCtx, ['msg']))
    if (!validate || !seccode) {
      await event?.reply?.('验证参数不完整，请确保包含 validate 和 seccode。')
      return 'handled'
    }

    try {
      const verifyResult = await bilibiliFetcher.validateCaptchaResult({
        challenge,
        token,
        validate,
        seccode
      }, buildAmagiRequestConfig())
      const resultPayload = pickPayload(verifyResult)
      const griskId = resultPayload?.grisk_id
      // 只认 `success`，不认 `success || griskId`：万一协议端在错误体里回了 grisk_id，会把失败的验证报成「验证成功」，用户重发命令只会再撞一次风控
      if (isRecord(verifyResult) && verifyResult.success === true) {
        kkkLogger.info(`[BilibiliRiskControl] 验证成功，grisk_id: ${String(griskId || 'unknown')}`)
        await event?.reply?.('验证成功，请重新发送命令。')
        return 'handled'
      }
      // 业务失败由 catch 接住，走到这里只剩「返回了但不是成功信封」（amagi 换了返回形状之类），仍旧当失败处理，不能默认放行
      await replyVerifyFailure(event, verifyResult)
    } catch (verifyError) {
      kkkLogger.error('[BilibiliRiskControl] 验证请求失败:', verifyError)
      await replyVerifyFailure(event, verifyError)
    }

    return 'handled'
  }
}

// 不登记 disposer：`registerErrorStrategy` 按 `strategy.name` 原地替换（`ErrorHandler/strategy.ts` 的 findIndex + splice），热重载时重复注册不会堆出两份策略
registerErrorStrategy(bilibiliRiskControlStrategy)
