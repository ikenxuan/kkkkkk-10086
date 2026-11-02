import { AsyncLocalStorage } from 'node:async_hooks'
import { format } from 'node:util'
import type { CapturedLogEntry, CapturedLogLevel } from './types'

interface LogContextState {
  active: boolean
  entries: CapturedLogEntry[]
  maxEntries: number
  maxBytes: number
  bytes: number
  /** 因预算不足被淘汰的条数，快照时据此补一条说明 */
  dropped: number
}

interface ContextLogger {
  run<T>(fn: () => T | PromiseLike<T>): T | PromiseLike<T>
  logs(): CapturedLogEntry[]
  destroy(): void
}

const storage = new AsyncLocalStorage<LogContextState>()

const formatTimestamp = (date = new Date()): string => {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

const formatArguments = (args: unknown[]): string => {
  try {
    return format(...args)
  } catch {
    return args.map(value => {
      try {
        return String(value)
      } catch {
        return '[Unprintable value]'
      }
    }).join(' ')
  }
}

/**
 * 单条日志的字节上限。
 *
 * 环形淘汰是「丢最旧的」，所以一条超大日志（`logger.error(整个响应体)` 之类）会把
 * 其他全部挤出去。先把单条截断，保证预算里始终能装下多条。
 * 8KB 足够放完整的调用栈。
 */
const MAX_ENTRY_BYTES = 8 * 1024

const truncateMessage = (text: string): string => {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.byteLength <= MAX_ENTRY_BYTES) return text
  // 按字节裁剪；末尾若切断了多字节字符，toString 会替换成 U+FFFD，无副作用。
  const kept = buffer.subarray(0, MAX_ENTRY_BYTES).toString('utf8')
  return `${kept}……（已截断 ${buffer.byteLength - MAX_ENTRY_BYTES} 字节）`
}

/**
 * 把一条日志记进当前 {@link createLogContext} 上下文；不在活动上下文里时直接返回。
 *
 * 只有插件自己的日志出口（`utils/primitives/logger.ts`）会调它。不包装宿主 logger：
 * `Bot.makeLog` 打的是内层 `logger.logger[level]`，包外层等于采不到。
 *
 * @param level 日志级别
 * @param args 该条日志的原始参数
 */
export const appendLog = (level: CapturedLogLevel, args: unknown[]): void => {
  const context = storage.getStore()
  if (!context?.active) return

  try {
    const message = truncateMessage(formatArguments(args))
    const raw = `[${formatTimestamp()}][${level}] ${message}`
    context.entries.push({ timestamp: raw.slice(1, 13), level, message, raw })
    context.bytes += Buffer.byteLength(raw, 'utf8')

    // 环形淘汰：预算用满时丢最旧的，高频进度条日志才不会把离故障最近的几行挤掉；单条超预算时留它自己（length > 1），有一条总比一条都没有好
    while (
      context.entries.length > context.maxEntries ||
      (context.bytes > context.maxBytes && context.entries.length > 1)
    ) {
      const dropped = context.entries.shift()
      if (!dropped) break
      context.bytes -= Buffer.byteLength(dropped.raw, 'utf8')
      context.dropped += 1
    }
  } catch {
    // 日志采集永远不能顶替或盖住业务错误。
  }
}

/**
 * 取快照。有条目被淘汰过就在最前面补一条说明。
 *
 * 不补的话日志区看起来是完整的，排查的人不会知道前面还有东西被丢掉了。
 * 消费方（`Base.ts` / `render.ts`）都会 `reverse()` 成「新的在上」，
 * 这条代表最旧内容的说明因此会落到末尾，位置正确。
 */
const snapshot = (state: LogContextState): CapturedLogEntry[] => {
  const entries = state.entries.slice()
  if (state.dropped > 0) {
    const message = `……更早的 ${state.dropped} 条日志超出采集预算已丢弃`
    entries.unshift({ timestamp: '', level: 'WARN', message, raw: message })
  }
  return entries
}

export const createLogContext = (options: { maxEntries?: number; maxBytes?: number } = {}): ContextLogger => {
  const state: LogContextState = {
    active: true,
    entries: [],
    maxEntries: Math.max(1, options.maxEntries ?? 200),
    maxBytes: Math.max(1024, options.maxBytes ?? 64 * 1024),
    bytes: 0,
    dropped: 0
  }

  return {
    run: <T>(fn: () => T | PromiseLike<T>): T | PromiseLike<T> => storage.run(state, fn),
    logs: (): CapturedLogEntry[] => snapshot(state),
    destroy: (): void => {
      state.active = false
      // run() 里建的定时器（removeCache 的 10 分钟删除等）会经 ALS 把 state 再留 10 分钟，日志不清就跟着一起留下
      state.entries.length = 0
      state.dropped = 0
    }
  }
}

/**
 * 读最内层 {@link createLogContext} 采到的日志；给不重抛、直接出卡的路径（如 `Base.ts` 的 amagi 代理）用。
 * 不在活动上下文里时返回空数组。
 */
export const getActiveLogEntries = (): CapturedLogEntry[] => {
  const context = storage.getStore()
  if (!context?.active) return []
  return snapshot(context)
}

export const parseLogsToStructured = (logs: Array<CapturedLogEntry | string>): CapturedLogEntry[] => {
  const logRegex = /^\[(\d{2}:\d{2}:\d{2}\.\d{3})\]\[([A-Z]{4})\]\s([\s\S]*)$/
  return logs.map(log => {
    if (typeof log !== 'string') return log
    const match = log.match(logRegex)
    if (!match) {
      return { timestamp: '', level: 'INFO' as const, message: log, raw: log }
    }
    return {
      timestamp: match[1] ?? '',
      level: match[2] as CapturedLogLevel,
      message: match[3] ?? '',
      raw: log
    }
  }).filter(log => log.level !== 'TRAC')
}
