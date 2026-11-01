import { resolveBotAdapter } from '@/module/utils/ErrorHandler/adapter'
import { readPath, readString } from '@/module/utils/primitives/record'
import type { MessageEvent } from '@/types/message'

/**
 * 从一份 `ark_data` 里取 B站小程序卡片的标题。
 * @param arkData 服务端下发的 `ark_data`，形状不可信
 * @returns 去掉首尾空白的标题；不是 B站小程序卡片或标题为空时 undefined
 */
const readArkTitle = (arkData: unknown): string | undefined => {
  if (readString(arkData, ['ark_type']) !== 'miniapp' || readString(arkData, ['fields', 'source']) !== '哔哩哔哩') return undefined
  const title = readPath(arkData, ['fields', 'title'])
  // 参考插件说 title 可能是数组，两份实样都是字符串
  const text: unknown = Array.isArray(title) ? title.find(item => typeof item === 'string' && item.trim() !== '') : title
  return typeof text === 'string' && text.trim() !== '' ? text.trim() : undefined
}

/**
 * 读 QQBot 事件上 B站小程序卡片的标题。
 *
 * 只认服务端下发的 `ark_data`，不读 `content` / `prompt`：那段文本用户能手打出来。
 * 也不读事件顶层的 `ark_data`：QQBot-Plugin 的 `makeMessage` 按字段逐个构造宿主事件，
 * payload 只挂在 `raw`（SDK Message）上，顶层出现它只可能是别处伪造的。
 *
 * @param e 宿主事件
 * @returns 标题与读到它的位置（位置只给 debug 日志用）；不是 QQBot、没有合格卡片或标题为空时 undefined
 */
export const readBilibiliMiniappTitle = (e: Pick<MessageEvent, 'bot'>): { title: string, from: 'raw' | 'msg_elements' } | undefined => {
  if (resolveBotAdapter(e) !== 'QQBot') return undefined
  const direct = readArkTitle(readPath(e, ['raw', 'ark_data']))
  if (direct) return { title: direct, from: 'raw' }
  // 引用场景下被引用的卡片在这里（QQBot-Plugin pick.js 另挂的）
  const elements = readPath(e, ['msg_elements'])
  if (!Array.isArray(elements)) return undefined
  for (const element of elements) {
    const title = readArkTitle(readPath(element, ['ark_data']))
    if (title) return { title, from: 'msg_elements' }
  }
  return undefined
}
