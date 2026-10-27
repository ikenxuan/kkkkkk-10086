// 不放 host/：错误卡片的 sender 也要这条判据，从 host/upload 引会连带 Base → Render 顶层 await 宿主 lib/puppeteer
import { isRecord } from './record'

/**
 * 判断宿主的发送返回是不是「确实发出去了」。
 *
 * 不能用 `Boolean(message_id)`：QQBot 适配器（wind-trace/Yunzai-QQBot-Plugin 的
 * index.js:807 `async sendMsg`）返回的是 `{ message_id: [], data: [], error: [] }` ——
 * message_id 是**数组**而不是标量，而且只在 `if (ret.id)` 成立时才 push，也就是说
 * 发送成功了 message_id 仍可能是空数组；真正每次成功都会追加的是 data，失败则进 error。
 *
 * 只认 string | number 标量会让「视频已经通过直链发出去了」被判成失败，downloadVideo
 * 接着又下载、又上传一遍，用户那边收到两条一样的视频。
 *
 * 判据：
 * - 抛异常 -> 调用方 catch 里返回 false
 * - 标量 message_id -> 按真假判断（0 / '' 这类占位值仍算没发出去）
 * - message_id / data 数组非空 -> 已发送
 * - 只有 error 而没有任何已发送记录 -> 适配器四次重试都失败了，真没发出去
 * - 返回了对象但什么都不报告 -> 当作已发送（宁可少回退一次，也不能再发一遍）
 * - 压根没有返回值（例如 e.reply 不存在，可选调用短路）-> 没发出去
 */
export const wasMessageSent = (status: unknown): boolean => {
  if (!isRecord(status)) return false

  // 标量 message_id 就是适配器给的权威答复：0 / '' 这类占位值仍然算没发出去，不能因为「有这个字段」就判成成功
  const messageIds = status.message_id
  if (typeof messageIds === 'string' || typeof messageIds === 'number') return Boolean(messageIds)
  if (Array.isArray(messageIds) && messageIds.length > 0) return true

  const sent = status.data
  if (Array.isArray(sent) && sent.length > 0) return true

  // error 存在说明这是会汇报失败的适配器（QQBot 就是），且 message_id 与 data 都空 -> 确实没发出去
  const errors = status.error
  if (Array.isArray(errors)) return false
  if (errors !== undefined && errors !== null) return false

  return true
}
