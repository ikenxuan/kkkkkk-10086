// unknown -> 一句话文本，鸭子类型优先读 .message（裸对象、跨 realm Error 都能出内容），任何输入不抛。
// 与 ErrorHandler/render.ts normalizeError（结构化卡片）、FFmpeg.ts stringifyError（日志序列化）分工不同，勿合并。

// 原型为 null 的对象没有 toString，String() 会抛
const stringifyUnknown = (value: unknown): string => {
  try {
    return String(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}

/**
 * @param error catch 到的任意值
 * @returns 可直接拼进日志或回复文本的字符串，任何输入都不抛
 */
export const getErrorMessage = (error: unknown): string => {
  if (typeof error === 'object' && error !== null) {
    try {
      // 不用 `'message' in error`：message 是会抛的 getter 时 `in` 不触发但读取会抛
      const message = Reflect.get(error, 'message') as unknown
      if (message) return stringifyUnknown(message)
    } catch {
      // getter 抛了就当没有 message
    }
  }
  return stringifyUnknown(error)
}
