import { appendLog } from '@/module/utils/ErrorHandler/log-context'
import type { CapturedLogLevel } from '@/module/utils/ErrorHandler/types'

/** 宿主 `makeLogID` 会按 `cfg.bot.log_align` 把它居中补齐，和宿主自己的 `[  TRSSYz  ]` 对齐 */
const LOG_ID = 'kkk'

const LEVELS = {
  trace: 'TRAC',
  debug: 'DEBU',
  mark: 'MARK',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERRO',
  fatal: 'FATA'
} as const satisfies Record<string, CapturedLogLevel>

type LogLevel = keyof typeof LEVELS

/**
 * 模块上下文拼进消息体，不进 `LOG_ID`。
 *
 * 宿主 `makeLogID`（`lib/util.js:12`）按 `cfg.bot.log_align` 的**长度**居中补齐，
 * 默认值 `"  TRSSYz  "` 只有 10 格：`kkk:bilibili` 会被截成 `kkk:bilib.`，
 * 且每个上下文占的宽度都不同 —— 正好毁掉 log_align 要的那列对齐。
 *
 * 前缀拼进首个字符串参数而不是插成独立一项：`appendLog` 用 `util.format(...args)`，
 * 独立插一项会让调用点写的 `%s` 占位符跟后面的参数错位。
 *
 * @param scope 模块上下文，空串表示没有上下文
 * @param args 原始日志参数
 * @returns 带上下文前缀的参数数组；没有上下文时原样返回同一个数组
 */
const withScope = (scope: string, args: unknown[]): unknown[] => {
  if (!scope) return args
  const tag = `[${scope}]`
  const [first, ...rest] = args
  return typeof first === 'string' ? [`${tag} ${first}`, ...rest] : [tag, ...args]
}

/**
 * 打一条日志。
 *
 * 采集必须在这里自己做：`Bot.makeLog` 打的是内层 `logger.logger[level]`
 * （宿主 `lib/util.js:47`），任何对外层 `logger` 的包装都够不着，
 * 错误卡片的「执行日志」区会因此空掉。
 *
 * 级别过滤由宿主 `isLogLevelEnabled` 负责（同文件 :43），这里不重复判。
 *
 * @param level 日志级别
 * @param args 原样透传给宿主的日志参数
 * @param scope 模块上下文，空串表示没有上下文
 */
const emit = (level: LogLevel, args: unknown[], scope: string): void => {
  // 采集和输出喂同一份 scoped：错误卡片的日志区也得能分出是哪个模块打的
  const scoped = withScope(scope, args)
  appendLog(LEVELS[level], scoped)

  // 现取而不是模块顶层取值定死：模块加载期宿主可能还没就绪
  const host = globalThis.Bot
  if (typeof host?.makeLog === 'function') {
    host.makeLog(level, scoped, LOG_ID)
    return
  }
  // 回落到全局 logger；连它都没有（或缺这个级别）就静默丢掉，日志不该反过来炸业务
  globalThis.logger?.[level]?.(...scoped)
}

export interface KkkLogger {
  trace: (...args: unknown[]) => void
  debug: (...args: unknown[]) => void
  mark: (...args: unknown[]) => void
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
  fatal: (...args: unknown[]) => void
  /**
   * 派生一个带模块上下文的日志出口，多层嵌套用 `:` 连成 `douyin:comments`。
   * @param scope 模块 / 平台名
   * @returns 新的日志出口，上下文以 `[scope]` 出现在消息体最前
   */
  child: (scope: string) => KkkLogger
}

const createLogger = (scope: string): KkkLogger => ({
  trace: (...args) => emit('trace', args, scope),
  debug: (...args) => emit('debug', args, scope),
  mark: (...args) => emit('mark', args, scope),
  info: (...args) => emit('info', args, scope),
  warn: (...args) => emit('warn', args, scope),
  error: (...args) => emit('error', args, scope),
  fatal: (...args) => emit('fatal', args, scope),
  child: (childScope: string) => createLogger([scope, childScope].filter(Boolean).join(':'))
})

/**
 * 插件自己的日志出口，级别与宿主 `logger` 一一对应。
 *
 * 走 `Bot.makeLog` 是为了拿到宿主的 `[kkk]` 对齐前缀和 `Loging` 序列化；
 * 着色助手（`logger.green` 之类）不在这层，仍旧直接用全局 `logger`。
 *
 * 根出口不带上下文，裸调用的行为和加 `child` 之前完全一致。
 */
export const kkkLogger = createLogger('')
