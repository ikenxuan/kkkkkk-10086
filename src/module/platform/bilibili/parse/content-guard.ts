import Config from '@/module/utils/config/Config'
import type { LegacyBilibiliContent, ModernBilibiliContent } from '@/module/platform/bilibili/types'

const hasBilibiliConfigKey = (key: 'sendContent'): boolean => Object.prototype.hasOwnProperty.call(Config.getConfig?.('bilibili') || {}, key)

/**
 * 迁移前 `bilibiliTip` 里存的中文值 → 现在的英文值。
 *
 * 只给 `bilibiliTip` 做：新键 `sendContent` 从来没有过中文值，给它配别名表反而会放进
 * 一批接口没承诺的写法。
 */
const TIP_ALIASES: Record<string, LegacyBilibiliContent> = {
  提示信息: 'tip',
  简介: 'info',
  评论图: 'comment',
  视频: 'video',
  动态: 'dynamic',
  直播: 'live'
}

/**
 * 直播是后加的选项，老配置的两个数组里都不可能有它 —— `initCfg` 只补缺键，从不往已有数组里塞元素。
 * 所以「数组里没有 live」在老配置上只能读成「用户还没见过这个选项」，读成「关掉了」会让升级即静默
 * 停掉直播解析。判据与抖音侧同一条：任一键含 live 就开；两个都不含时，旧版键里还留着中文值就当未表态。
 *
 * @param tipValues - 旧版键 `bilibiliTip` 当前的值
 * @param modernValues - 新版键 `sendContent` 当前的值
 * @returns 直播解析是否开启
 */
const isLiveEnabled = (tipValues: readonly string[], modernValues: readonly string[]): boolean => {
  if (tipValues.includes('live') || modernValues.includes('live')) return true
  return tipValues.some(value => TIP_ALIASES[value] !== undefined)
}

export const hasBilibiliContent = (legacyKey: LegacyBilibiliContent, modernKey?: ModernBilibiliContent): boolean => {
  const sendContent = Config.bilibili.sendContent
  const tipValues = Config.bilibili.bilibiliTip || []
  if (legacyKey === 'live') return isLiveEnabled(tipValues, Array.isArray(sendContent) ? sendContent : [])
  if (modernKey && hasBilibiliConfigKey('sendContent') && Array.isArray(sendContent) && sendContent.length > 0) {
    return sendContent.includes(modernKey)
  }
  return tipValues.some(value => (TIP_ALIASES[value] ?? value) === legacyKey)
}
