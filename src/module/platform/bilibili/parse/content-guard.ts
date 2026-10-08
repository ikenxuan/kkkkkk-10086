import { Config } from '@/module/utils/index'
import type { LegacyBilibiliContent, ModernBilibiliContent } from '@/module/platform/bilibili/types'

const hasBilibiliConfigKey = (key: 'sendContent'): boolean => Object.prototype.hasOwnProperty.call(Config.getConfig?.('bilibili') || {}, key)
export const hasBilibiliContent = (legacyKey: LegacyBilibiliContent, modernKey?: ModernBilibiliContent): boolean => {
  const sendContent = Config.bilibili.sendContent
  if (modernKey && hasBilibiliConfigKey('sendContent') && Array.isArray(sendContent) && sendContent.length > 0) {
    return sendContent.includes(modernKey)
  }
  return (Config.bilibili.bilibiliTip || []).includes(legacyKey)
}
