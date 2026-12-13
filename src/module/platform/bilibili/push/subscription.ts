import Config from '@/module/utils/config/Config'
import { getBilibiliDB } from '@/module/db/index'
import type { BilibiliPushItem as BilibiliPushConfigItem } from '@/types/config'

export const DEFAULT_BILIBILI_PUSH_TYPES = ['video', 'draw', 'word', 'live', 'forward', 'article'] as const
export type BilibiliPushType = typeof DEFAULT_BILIBILI_PUSH_TYPES[number]

const isBilibiliPushType = (value: unknown): value is BilibiliPushType => (
  typeof value === 'string' && (DEFAULT_BILIBILI_PUSH_TYPES as readonly string[]).includes(value)
)

export const normalizeBilibiliPushTypes = (pushTypes: unknown): BilibiliPushType[] => {
  if (!Array.isArray(pushTypes) || pushTypes.length === 0) return [...DEFAULT_BILIBILI_PUSH_TYPES]
  const result: BilibiliPushType[] = []
  for (const type of pushTypes) {
    if (isBilibiliPushType(type) && !result.includes(type)) result.push(type)
  }
  return result.length > 0 ? result : [...DEFAULT_BILIBILI_PUSH_TYPES]
}

export const syncConfigToDatabase = async (): Promise<void> => {
  if (Config.pushlistParseFailed()) return
  // 列表在 await 之前取：等库期间 yaml 被改坏的话，之后再读拿到的是退回默认值的 null，会按空列表清库
  const pushList = Config.pushlist.bilibili || []
  const bilibiliDB = await getBilibiliDB()
  await bilibiliDB.syncConfigSubscriptions(pushList)
}

/**
 * 补全新版推送字段，让旧配置可直接运行
 * @param pushList 推送配置列表
 */
export const ensureConfigFields = (pushList: BilibiliPushConfigItem[]): void => {
  if (!pushList.length) return

  // 落盘时重新读磁盘上的最新值，不写参数里那份快照，否则会覆盖这期间别处的写入；参数只用来判断值不值得开一次读写
  const needsFix = pushList.some(item =>
    item.switch === undefined ||
    !Array.isArray(item.pushTypes) ||
    item.pushTypes.join(',') !== normalizeBilibiliPushTypes(item.pushTypes).join(',')
  )
  if (!needsFix) return

  Config.update('pushlist', 'bilibili', (current: BilibiliPushConfigItem[] | undefined) => {
    const list = Array.isArray(current) ? current : []
    let changed = false
    for (const item of list) {
      const pushTypes = normalizeBilibiliPushTypes(item.pushTypes)
      if (!Array.isArray(item.pushTypes) || item.pushTypes.join(',') !== pushTypes.join(',')) {
        item.pushTypes = pushTypes
        changed = true
      }
      if (item.switch === undefined) {
        item.switch = true
        changed = true
      }
    }
    return changed ? list : undefined
  })
}
