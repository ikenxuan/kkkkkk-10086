import Config from '@/module/utils/config/Config'
import { isRecord } from '@/module/utils/primitives/record'
import type { DouyinRuntimeEvent, LegacyContent, ModernContent, UploadRecordEvent } from '@/module/platform/douyin/types'

export const narrowApiResponse = <T extends object>(value: unknown, label: string): T => {
  if (!isRecord(value)) throw new Error(`${label}返回格式异常`)
  return value as T
}

export const getUploadRecordEvent = (event: DouyinRuntimeEvent): UploadRecordEvent => {
  if (!isRecord(event.bot)) throw new Error('消息事件缺少机器人实例')
  return event as unknown as UploadRecordEvent
}

const hasDouyinConfigKey = (key: string): boolean => Object.prototype.hasOwnProperty.call(Config.getConfig('douyin') || {}, key)

/**
 * 迁移前 `douyinTip` 里存的中文值 → 现在的英文值。
 *
 * 归一化只给 `douyinTip` 做，不给 `sendContent` 做：中文「视频」在新键里对应 `info`（视频信息卡）
 * 和 `video`（视频文件）两项，一张表写不出来，硬写必然把其中一项判反。
 */
const TIP_ALIASES: Record<string, LegacyContent> = {
  提示信息: 'tip',
  评论图: 'comment',
  视频: 'video',
  背景音乐: 'music',
  图集: 'image',
  直播: 'live'
}

/**
 * 直播是后加的选项，老配置的两个数组里都不可能有它 —— `initCfg` 只补缺键，从不往已有数组里塞元素。
 * 所以「数组里没有 live」在老配置上只能读成「用户还没见过这个选项」，读成「关掉了」会让升级即静默
 * 停掉直播解析（本机 config/config/douyin.yaml 就是 `sendContent: [info, comment, video]` 这个形状）。
 *
 * 判据：任一键含 live 就开；两个都不含时，旧版键里还留着中文值就当未表态、照样开。锅巴的 select 落盘的是
 * value（英文），用户存过一次面板中文值就没了，之后两个键都不含 live 才算真关。
 *
 * @param tipValues - 旧版键 `douyinTip` 当前的值
 * @param modernValues - 新版键 `sendContent` 当前的值
 * @returns 直播解析是否开启
 */
const isLiveEnabled = (tipValues: readonly string[], modernValues: readonly string[]): boolean => {
  if (tipValues.includes('live') || modernValues.includes('live')) return true
  return tipValues.some(value => TIP_ALIASES[value] !== undefined)
}

export const hasDouyinContent = (legacyKey: LegacyContent, modernKey?: ModernContent): boolean => {
  const sendContent = Config.douyin.sendContent
  const tipValues = Config.douyin.douyinTip || []
  if (legacyKey === 'live') return isLiveEnabled(tipValues, Array.isArray(sendContent) ? sendContent : [])
  if (modernKey && hasDouyinConfigKey('sendContent') && Array.isArray(sendContent) && sendContent.length > 0) {
    return sendContent.includes(modernKey)
  }
  return tipValues.some(value => (TIP_ALIASES[value] ?? value) === legacyKey)
}
