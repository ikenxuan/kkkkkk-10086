import type { MessageEvent } from '@/types/message'
import { runWithRiskChallengeHandler, type RiskChallengeHandler } from '@/module/utils/amagi/soft-error'
import { EmojiReactionManager } from '@/module/utils/host/emoji-reaction'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { getAdapterInfo } from './adapter'
import { createLogContext, parseLogsToStructured } from './log-context'
import { renderErrorReport } from './render'
import { hasErrorReportTarget, sendErrorToAllMasters, sendErrorToMaster, sendErrorToTrigger, sendErrorToTriggerAsFallback } from './sender'
import { getStrategies } from './strategy'
import type { ErrorHandlerContext } from './types'
import type { CapturedLogEntry, ErrorHandlerOptions } from './types'
import { getBuildMetadata } from '@/module/tooling/build-metadata'
import { kkkLogger } from '@/module/utils/primitives/logger'

type NextFunction = () => unknown
type BusinessHandler<TResult> = (event: MessageEvent | undefined, next: NextFunction) => TResult | PromiseLike<TResult>

export const handleBusinessError = async (
  error: unknown,
  options: ErrorHandlerOptions,
  logs: CapturedLogEntry[] = [],
  event?: MessageEvent
): Promise<'handled' | undefined> => {
  const ctx: ErrorHandlerContext = {
    error,
    options,
    logs,
    event,
    buildMetadata: getBuildMetadata(),
    adapterInfo: getAdapterInfo(event)
  }

  for (const strategy of getStrategies()) {
    try {
      if (!strategy.match(ctx)) continue
      const result = await strategy.handle(ctx)
      if (result === 'handled') return 'handled'
    } catch (strategyError: unknown) {
      kkkLogger.error(`[ErrorHandler] 策略 ${strategy.name} 执行失败: ${getErrorMessage(strategyError)}`)
    }
  }

  // 没有收件人就别起 puppeteer（白渲一张，还会被适配器走 markdown 顺手上传一次图床）；triggerGotCard 只看**触发者**收到没有 —— 默认 errorLogSendTo 只有 master，那条 `处理失败：...` 文字是触发者唯一的反馈，不能因为主人收到卡片就吞掉
  let triggerGotCard = false
  if (await hasErrorReportTarget(ctx)) {
    const report = await renderErrorReport(ctx)
    const message = Array.isArray(report) ? report : [report]
    triggerGotCard = await sendErrorToTrigger(ctx, message)
    const masterGotCard = await sendErrorToMaster(ctx, message)
    const allMastersGotCard = await sendErrorToAllMasters(ctx, message)

    // 主人都没收到时交给兜底出口：默认 errorLogSendTo 只有 master，而主人表按 Bot 取（QQBot 常常没在宿主 other.yaml 里登记）；已向触发者试过的不再重发，由 sendErrorToTriggerAsFallback 自己判
    if (!masterGotCard && !allMastersGotCard) {
      triggerGotCard ||= await sendErrorToTriggerAsFallback(ctx, message)
    }
  } else {
    kkkLogger.debug('[ErrorHandler] 没有可投递的收件人，跳过错误卡片渲染')
  }

  if (options.customErrorHandler) {
    await options.customErrorHandler(error, logs)
  }

  // 触发者已经看到卡片就算处理完，否则同一个错误会在同一个会话里出现两次（一张图 + 一条文字）；customErrorHandler 不受这个返回值影响
  return triggerGotCard ? 'handled' : undefined
}

export const wrapWithErrorHandler = <TResult>(fn: BusinessHandler<TResult>, options: ErrorHandlerOptions) => {
  return async (
    event: MessageEvent | undefined,
    next: NextFunction = () => undefined
  ): Promise<Awaited<TResult> | true> => {
    const emojiManager = options.emojiReaction !== false && event
      ? new EmojiReactionManager(event)
      : null
    let processingTimer: ReturnType<typeof setTimeout> | null = null
    let successTimer: ReturnType<typeof setTimeout> | null = null
    // 收尾前要等它落地：has('PROCESSING') 只认已返回的 add，在途那次晚到就再没人撤
    let processingAdd: Promise<boolean> | null = null

    if (emojiManager) {
      await emojiManager.add('EYES')
      processingTimer = setTimeout(() => {
        processingAdd = emojiManager.add('PROCESSING').catch(() => false)
      }, 1500)
    }

    const logContext = createLogContext()
    // 定时推送没有事件，找不到该私聊谁，撞风控照常出错误卡片；risk-verify 动态引入，免得 Render 进 ErrorHandler 的静态图
    let riskHandler: RiskChallengeHandler | undefined
    if (event) {
      riskHandler = (failure, probe) => import('@/module/utils/ErrorHandler/risk-verify').then(
        ({ handleRiskChallenge }) => handleRiskChallenge(event, failure, probe),
        (error: unknown) => {
          kkkLogger.warn(`[ErrorHandler] 风控验证模块加载失败，本次不做自动验证: ${getErrorMessage(error)}`)
          return false
        }
      )
    }

    try {
      const result = await logContext.run(() => runWithRiskChallengeHandler(riskHandler, () => fn(event, next)))
      if (emojiManager) {
        // 成功路径也必须清 processingTimer：否则 100ms 就跑完的解析仍会在 1.5s 后补一个「处理中」，再等 replace 内部那 2s 才撤掉，用户看到的是「已经发完了，表情又转起来」
        if (processingTimer) clearTimeout(processingTimer)
        await processingAdd

        if (emojiManager.has('PROCESSING')) {
          successTimer = setTimeout(() => {
            emojiManager.replace('PROCESSING', 'SUCCESS').catch(() => {})
          }, 1500)
        } else {
          await emojiManager.add('SUCCESS')
        }
      }
      return result as Awaited<TResult>
    } catch (error: unknown) {
      if (processingTimer) clearTimeout(processingTimer)
      if (successTimer) clearTimeout(successTimer)
      if (emojiManager) {
        await processingAdd
        if (emojiManager.has('PROCESSING')) await emojiManager.remove('PROCESSING')
        await emojiManager.add('ERROR')
      }
      kkkLogger.error(`[${options.businessName}] 执行失败`, error)
      const logs = parseLogsToStructured(logContext.logs())
      const result = await handleBusinessError(error, options, logs, event)
      if (result !== 'handled') {
        await event?.reply?.(`处理失败：${getErrorMessage(error)}`)
      }
      if (options.rethrowAfterHandle) throw error
      return true
    } finally {
      logContext.destroy()
    }
  }
}
