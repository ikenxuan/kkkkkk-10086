import { inspect } from 'node:util'

import { Render } from '@/module/utils/render/Render'
import Version from '@/module/utils/diagnostics/Version'
import { formatBuildTime } from '@/module/tooling/build-metadata'
import { AmagiError } from '@/module/utils/amagi/soft-error'
import type { Platform } from '@/types/platform'
import { collectAmagiDetail, collectApiDiagnostics, collectRawBody, scrubDumpString, scrubStackPaths } from './diagnostics'
import type { ErrorHandlerContext } from './types'
import { kkkLogger } from '@/module/utils/primitives/logger'

export interface NormalizedError {
  name: string
  message: string
  stack: string
}

export const normalizeError = (error: unknown): NormalizedError => ({
  name: getErrorProperty(error, 'name') || 'Error',
  message: getErrorProperty(error, 'message') || stringifyUnknown(error),
  stack: getErrorProperty(error, 'stack') || ''
})

/**
 * 取 amagi 失败信封里记的平台名。
 *
 * 比调用点顺手传的准：`platform` 只有 `wrapWithErrorHandler` 的 options 在传，而 amagi 的
 * `meta.platform` 是取数那一刻由客户端自己填的，推送与工具类调用点漏传时靠它兜住。
 *
 * @param error 捕获的异常
 * @returns 平台名；不是 {@link AmagiError} 或信封没带 meta 时为 undefined
 */
const amagiPlatformOf = (error: unknown): Platform | undefined => {
  if (!(error instanceof AmagiError)) return undefined
  return error.envelope.meta?.platform
}

/** 空值和空串都算「这个场景没有这个字段」，统一收敛成 undefined，好让下游只判一种「没有」 */
const presentOrUndefined = (value: string | number | null | undefined) =>
  value === null || value === '' ? undefined : value

/**
 * 私聊场景返回 undefined。
 *
 * 为什么判定放这一层而不是模板里：「什么算私聊」是宿主事件形状的知识（哪个字段、几种拼写），
 * 属于数据层；模板只该看「这条信息在不在」。别用 `|| 'private'` 兜底 —— 那是把「这里没有群」
 * 写成一个看起来像群号的占位串，私聊出的图上就是「群: private」，
 * 读起来像解析出错，反而盖住了真正要看的错误。
 *
 * `isPrivate` 是宿主 loader 注入的布尔，`is_private` 是 OneBot 原始字段，两种拼写都认；
 * 都没有时退回「有没有 group_id」—— 主动推送连事件对象都没有，同样落到 undefined。
 *
 * 只读 snake_case：camelCase 的 `groupId` 全宿主（lib/、7 个适配器、其余协议插件）
 * 无一处产生，`@kaguyajs/trss-yunzai-types` 也只声明 snake_case，兼容它等于防御一个
 * 不存在的形状。
 */
const resolveGroupId = (event: ErrorHandlerContext['event']) => {
  if (event?.isPrivate === true || event?.is_private === true) return undefined
  return presentOrUndefined(event?.group_id)
}

/**
 * 主动推送场景返回 undefined。
 *
 * 定时推送由 cron 触发，`push.ts` 的 createPushTask 是 `handler(undefined)` —— 压根没有事件对象，
 * 也就不存在「触发用户」这回事。别用 `|| 'unknown'` 兜底：卡片会多出一行「用户: unknown」，
 * 看着像取用户失败，其实是这个场景本就没有用户。
 * （`testPush.ts` 走的是 `handler(e)`，那是主人手敲命令触发的，有真实触发者，这行照常渲染。）
 */
const resolveUserId = (event: ErrorHandlerContext['event']) => {
  return presentOrUndefined(event?.user_id ?? event?.sender?.user_id)
}

/**
 * 群 / 用户这类合成条目不是真日志行，没有发生时刻，所以时间戳给空串。
 *
 * 契约里 `LogEntry.timestamp` 是必填 string，而模板那边是 `log.timestamp ? <legend> : null`，
 * 空串走的正是「不渲染时间胶囊」这条分支 —— 出图与缺字段时一模一样，
 * 而用「字段为空」表达「没有」契约就能过。
 *
 * 两行各自按「拿到 id 了才生成」处理，于是「隐藏某一行」不需要模板配合：模板本来就是
 * `data.logs.map`，条目不在数组里那一行就不存在。契约那边 `logs` 已经是可选数组，
 * 少一条不用改 ApiErrorData。
 *
 * 刻意不写返回类型标注：`LogEntry` 是 ktr/ 里的模板契约，src/ 这个 program 的 rootDir 是
 * ./src，引进来就是 TS6059。交给 TS 推断，`Render()` 调用点照样能拿契约校验这个数组。
 */
export const buildContextLogEntries = (groupId?: string | number, userId?: string | number) => {
  return [
    groupId === undefined ? null : { timestamp: '', level: 'INFO' as const, message: `群: ${groupId}`, raw: `群: ${groupId}` },
    userId === undefined ? null : { timestamp: '', level: 'INFO' as const, message: `用户: ${userId}`, raw: `用户: ${userId}` }
  ].filter((entry): entry is Exclude<typeof entry, null> => entry !== null)
}

/**
 * 错误卡片有两个调用点（本文件的 renderErrorReport，和 `Base.ts` 的 buildApiErrorImage），
 * 场景判定必须是同一套，否则同一张模板在两条路径上会给出不一样的行。把「解析事件 + 生成条目」
 * 收成一个入口，调用点就不用各自复制一遍 group_id/isPrivate 的取值规则。
 */
export const buildEventContextLogEntries = (event: ErrorHandlerContext['event']) =>
  buildContextLogEntries(resolveGroupId(event), resolveUserId(event))

export const buildErrorMessage = (ctx: ErrorHandlerContext): string => {
  const error = normalizeError(ctx.error)
  const groupId = resolveGroupId(ctx.event)
  const userId = resolveUserId(ctx.event)

  return [
    `KKK业务执行出错: ${ctx.options.businessName}`,
    `错误: ${error.name}: ${error.message}`,
    // 文本回退跟卡片共用同一套场景判定：渲染挂了时这条是唯一的信息载体，不该比卡片多出「群: private」这种占位行；空串由下面的 filter(Boolean) 丢掉
    groupId === undefined ? '' : `群: ${groupId}`,
    userId === undefined ? '' : `用户: ${userId}`,
    `插件: ${Version.pluginName}@${Version.version}`,
    error.stack ? `堆栈:\n${error.stack.split('\n').slice(0, 8).join('\n')}` : ''
  ].filter(Boolean).join('\n')
}

/** 异常首行已经印过的三项，转储时跳过 */
const ERROR_HEADLINE_KEYS = new Set(['stack', 'message', 'name'])

/** 键名命中就整值替换、连 getter 都不调：axios 的 config / request / headers 里带着 Cookie 与鉴权头，卡片会直接回到群里 */
const SENSITIVE_DUMP_KEY = /^(config|request|headers)$|cookie|authorization|token|sessdata|secret|passw|csrf|bili_jct/i

const REDACTED = '[已脱敏]'

const DUMP_MAX_DEPTH = 10

const ESC = String.fromCharCode(27)

/**
 * 按键名拷一份脱敏后的自有属性。
 * @param source 被拷贝的对象
 * @param keys 要拷的键
 * @param depth 这些值所在的层级
 * @param seen 当前拷贝路径上的祖先，防环
 * @returns 脱敏副本
 */
const copyOwnProps = (source: object, keys: string[], depth: number, seen: WeakSet<object>): Record<string, unknown> => {
  const copy: Record<string, unknown> = {}
  for (const key of keys) {
    try {
      copy[key] = SENSITIVE_DUMP_KEY.test(key) ? REDACTED : redactForDump(Reflect.get(source, key), depth, seen)
    } catch {
      // 取值就抛的 getter 跳过，别让一个属性拖垮整张卡
    }
  }
  return copy
}

/**
 * 递归构造转储用的脱敏副本：敏感键整值替换，字符串清洗本机路径，嵌套的 `Error`（如 `cause`）重建成带清洗后栈的副本。
 * @param value 原值
 * @param depth 当前层级，超过 {@link DUMP_MAX_DEPTH} 就截断
 * @param seen 当前拷贝路径上的祖先；只记路径不记全图，同一对象被两处引用不会误报成环
 * @returns 可直接交给 inspect 的副本
 */
const redactForDump = (value: unknown, depth: number, seen: WeakSet<object>): unknown => {
  if (typeof value === 'string') return scrubDumpString(value)
  if (typeof value !== 'object' || value === null) return value
  if (seen.has(value)) return '[Circular]'
  if (depth > DUMP_MAX_DEPTH) return '[…]'
  // Buffer 按自有属性拷会拆成逐字节的键，Date 会拷成空对象，原样交给 inspect
  if (ArrayBuffer.isView(value) || value instanceof Date) return value
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map(item => redactForDump(item, depth + 1, seen))
    if (value instanceof Error) {
      const copy = new Error(scrubDumpString(getErrorProperty(value, 'message')))
      copy.name = getErrorProperty(value, 'name') || 'Error'
      copy.stack = scrubStackPaths(getErrorProperty(value, 'stack'))
      const keys = Object.getOwnPropertyNames(value).filter(key => !ERROR_HEADLINE_KEYS.has(key))
      return Object.assign(copy, copyOwnProps(value, keys, depth + 1, seen))
    }
    return copyOwnProps(value, Object.keys(value), depth + 1, seen)
  } finally {
    seen.delete(value)
  }
}

/**
 * 把非 amagi 异常的自有属性转储成带 ANSI 的文本，给错误卡片的「对象转储」块。
 *
 * Node 的 `errno` / `syscall`、库挂在异常上的响应体、OneBot 发送失败时 `cause` 里的 `retcode` / `wording`
 * 只活在自有属性上。`cause` 整条保留：父栈里它的帧被折成了 `... N lines matching cause stack trace ...`。
 * `AmagiError` 不转储：它的信封已经摊成诊断行，再 inspect 一遍是同一份数据印四次。
 *
 * 灰色改成 `90;2`、字符串的绿改成红，是为了落到模板 `convertAnsiToHtml` 的压暗档和卡片的红色系上。
 *
 * @param error 捕获的异常
 * @returns 脱敏后的转储；不是 `Error`、是 `AmagiError`、或首行三项之外没有自有属性时为 undefined
 */
const dumpOf = (error: unknown): string | undefined => {
  if (!(error instanceof Error) || error instanceof AmagiError) return undefined
  const keys = Object.getOwnPropertyNames(error).filter(key => !ERROR_HEADLINE_KEYS.has(key))
  const own = copyOwnProps(error, keys, 1, new WeakSet<object>([error]))
  if (Object.keys(own).length === 0) return undefined
  // 不开 showHidden：副本已把不可枚举属性摊平，开了会把 cause 的 [stack] 再印一遍；响应体可能是整页 HTML，截到 2000 字
  return inspect(own, { depth: DUMP_MAX_DEPTH, colors: true, breakLength: 120, maxStringLength: 2000 })
    .replaceAll(`${ESC}[90m`, `${ESC}[90;2m`)
    .replaceAll(`${ESC}[32m`, `${ESC}[31m`)
}

/**
 * 卡片上那些不由 ctx 决定的附加字段。
 *
 * 目前只有风控验证在用：`ktr/template/other/handlerError` 认 `isVerification` + `verificationUrl`
 * 并据此渲染带二维码的验证块，没有这个入参就喂不进去（`renderErrorReport` 只收一个 ctx），
 * B站风控只能自己手搓一张裸二维码发出去，和插件其余出图的观感对不上。
 * 上游同一处走的是 `renderErrorImage(ctx, { isVerification: true, verificationUrl })`。
 */
export interface ErrorReportExtras {
  isVerification?: boolean
  verificationUrl?: string
}

export const renderErrorReport = async (
  ctx: ErrorHandlerContext,
  extras: ErrorReportExtras = {}
): Promise<unknown> => {
  const error = normalizeError(ctx.error)
  const platform = ctx.options.platform ?? amagiPlatformOf(ctx.error)

  try {
    return await Render('other/handlerError', {
      ...extras,
      type: 'business_error',
      platform: platform ?? 'unknown',
      method: ctx.options.businessName,
      timestamp: new Date().toISOString(),
      triggerCommand: ctx.event?.msg || '',
      frameworkVersion: Version.BotVersion,
      pluginVersion: Version.version,
      error: {
        name: error.name,
        message: error.message,
        // 清洗绝对路径：这张卡片会直接回到群里，`C:/Users/某人/...` 会连带把服务器目录结构和系统用户名一起贴出去
        stack: scrubStackPaths(error.stack),
        businessName: ctx.options.businessName,
        // `normalizeError` 只读 name / message / stack，而 v7 真正有定位价值的 kind / error.code / platform.code / requestId 全只活在 `AmagiError` 上；「接口」格先认 `meta.endpoint`，方法名只是它缺席时的兜底；这条路只有 businessName、没有方法名，故传 undefined
        diagnostics: collectApiDiagnostics(platform ?? '', undefined, ctx.error),
        dump: dumpOf(ctx.error),
        rawBody: collectRawBody(ctx.error)
      },
      amagi: collectAmagiDetail(ctx.error, platform),
      logs: [
        ...ctx.logs.slice().reverse(),
        ...buildEventContextLogEntries(ctx.event)
      ],
      buildTime: ctx.buildMetadata?.buildTime ? formatBuildTime(ctx.buildMetadata.buildTime) : undefined,
      commitHash: ctx.buildMetadata?.shortCommitHash || ctx.buildMetadata?.commitHash,
      adapterInfo: ctx.adapterInfo
    })
  } catch (renderError: unknown) {
    kkkLogger.warn(`[ErrorHandler] 错误图片渲染失败，使用文本回退: ${normalizeError(renderError).message}`)
    return buildErrorMessage(ctx)
  }
}

function getErrorProperty (error: unknown, property: keyof NormalizedError): string {
  if (typeof error !== 'object' || error === null) return ''
  try {
    const value = Reflect.get(error, property) as unknown
    return value ? stringifyUnknown(value) : ''
  } catch {
    return ''
  }
}

function stringifyUnknown (value: unknown): string {
  try {
    return String(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}
