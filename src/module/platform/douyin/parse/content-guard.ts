import { Config } from '@/module/utils/index'
import { isRecord } from '@/module/utils/record'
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
export const hasDouyinContent = (legacyKey: LegacyContent, modernKey?: ModernContent): boolean => {
  const sendContent = Config.douyin.sendContent
  if (modernKey && hasDouyinConfigKey('sendContent') && Array.isArray(sendContent) && sendContent.length > 0) {
    return sendContent.includes(modernKey)
  }
  return (Config.douyin.douyinTip || []).includes(legacyKey)
}
