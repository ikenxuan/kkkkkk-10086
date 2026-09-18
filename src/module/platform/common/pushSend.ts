/**
 * 推送路径发消息的两处兜底。
 *
 * 抖音与 B站 的推送里各有 2~3 处形状完全一样的「先判群再发」：bot 或群不存在时要
 * warn 一条、并且要返回 `{ message_id: '1' }` 让调用方当成已送达（否则 bot 一上线
 * 就把攒下的历史卡片全补发一遍）。散着抄容易某一处漏掉 warn 或漏掉兜底对象，且这两种
 * 漏法都不会报错，只会在线上表现成刷屏或静默丢消息，所以收在这里只写一份。
 */
import { Version } from '@/module/utils/index'
import { kkkLogger } from '@/module/utils/logger'
import common from '@/runtime/host/common'

/**
 * @param {string} botId 机器人账号
 * @param {string} groupId 目标群号
 * @param {unknown} message 要发送的消息
 * @returns {Promise<unknown>} 宿主 `sendMsg` 的原样返回值；bot/群不存在时返回 `{ message_id: '1' }`
 */
export const sendToGroup = async (botId: string, groupId: string, message: unknown): Promise<unknown> =>
  Bot?.[botId]?.pickGroup(groupId)
    ? await Bot[botId].pickGroup(groupId).sendMsg(message as never)
    : (kkkLogger.warn(`bot${botId}不存在或群${groupId}不存在`), { message_id: '1' })

/**
 * 两个分支的入参形状本来就不同：Miao-Yunzai 版自己把每条消息包成固定节点、拿整个数组，
 * 另一版走宿主 common 拿 bot 实例和标题，所以这里只做分发，不试图统一签名。
 *
 * @param {string} botId 机器人账号
 * @param {unknown[]} messages 转发节点内容
 * @param {string} title 转发卡片标题，仅非 Miao-Yunzai 分支用得上
 * @returns {unknown} 宿主构造出的转发消息
 */
export const makeGroupForwardMsg = (botId: string, messages: unknown[], title: string): unknown =>
  Version.BotName === 'Miao-Yunzai'
    ? Bot?.makeForwardMsg(messages.map(img => ({
      user_id: 2854196310,
      message: img
    })) as never)
    : common?.makeForwardMsg(Bot?.[botId], messages, title)
