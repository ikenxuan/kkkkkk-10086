import Config from '@/module/utils/config/Config'
import type { AmagiFetchers } from '@/module/utils/primitives/types'
import { getDouyinDB } from '@/module/db/index'
import type { DouyinPushType } from '@/types/database'
import type { DouyinPushItem as DouyinPushConfigItem } from '@/types/config'
import { isDouyinProfileResponse, resolveDouyinUserByShortId } from './resolve-user'
import { buildAmagiRequestConfig } from '@/module/utils/amagi/amagi-client'
import type { DouyinSearchResponse, DouyinSearchUser } from '@/module/platform/douyin/types'
import { kkkLogger } from '@/module/utils/primitives/logger'

export const DEFAULT_DOUYIN_PUSH_TYPES: DouyinPushType[] = ['post', 'live']
export const DOUYIN_PUSH_TYPE_LABELS: Record<DouyinPushType, string> = {
  post: '作品列表',
  favorite: '喜欢列表',
  recommend: '推荐列表',
  live: '直播'
}

/** 逐个字面量比较，等价于旧实现的 VALID_DOUYIN_PUSH_TYPES.includes() */
const isDouyinPushType = (value: unknown): value is DouyinPushType =>
  value === 'post' || value === 'favorite' || value === 'recommend' || value === 'live'

/**
 * 非数组、空数组、以及全部非法的情况都回退到默认值；返回的始终是新数组，
 * 调用方改动结果不会污染默认值。
 */
export const normalizePushTypes = (pushTypes: unknown): DouyinPushType[] => {
  if (!Array.isArray(pushTypes) || pushTypes.length === 0) return [...DEFAULT_DOUYIN_PUSH_TYPES]
  const result: DouyinPushType[] = []
  for (const type of pushTypes) {
    if (isDouyinPushType(type) && !result.includes(type)) result.push(type)
  }
  return result.length > 0 ? result : [...DEFAULT_DOUYIN_PUSH_TYPES]
}

export const syncConfigToDatabase = async (): Promise<void> => {
  if (Config.pushlistParseFailed()) return
  // 列表在 await 之前取：等库期间 yaml 被改坏的话，之后再读拿到的是退回默认值的 null，会按空列表清库
  const pushList = Config.pushlist.douyin || []
  const douyinDB = await getDouyinDB()
  await douyinDB.syncConfigSubscriptions(pushList)
}

/**
 * 补全新版推送字段，保持旧配置可直接运行。
 *
 * 分两段：先把要联网的搜索做完，再一次性同步落盘。这个方法每个推送周期都跑，
 * 边 await 边原地改 `Config.pushlist.douyin`（拿到的就是缓存原件）再整份覆盖写的话，
 * 中间任意一次超时都会留下「内存改了、磁盘没改」的状态。
 *
 * @param pushList 推送配置列表，只用来决定要查哪些短号
 * @param amagi 从 `DouYinpush` 实例借走的取数器，搜索兜底要用
 */
export const ensureConfigFields = async (pushList: DouyinPushConfigItem[], amagi: AmagiFetchers): Promise<void> => {
  if (!pushList.length) return

  // 联网阶段：老配置只有抖音号没有 sec_uid，得走搜索换；结果先攒 map，落盘那步才能同步无 await
  const resolved = new Map<string, { sec_uid: string, nickname?: string }>()
  for (const item of pushList) {
    if (item.sec_uid || !item.short_id) continue
    try {
      // 先按 unique_id 精确解析，搜索只作兜底：它要签名（会被按概率拦），且精确匹配失败后会退回 users[0]，有把订阅挂到同名另一个人身上的风险
      const direct = await resolveDouyinUserByShortId(item.short_id)
      if (direct) {
        resolved.set(item.short_id, { sec_uid: direct.sec_uid, nickname: direct.nickname })
        kkkLogger.info(`已为 ${item.remark || item.short_id} 补全 sec_uid: ${direct.sec_uid}`)
        continue
      }
      kkkLogger.debug(`${item.short_id} 未能通过 user/info 解析，退回搜索接口`)

      const searchResult = await amagi.douyin.searchContent({
        query: item.short_id,
        type: 'user'
      }, buildAmagiRequestConfig()) as DouyinSearchResponse
      const users = getSearchUsers(searchResult)
      const matchedUser = users.find(userItem => {
        const user = userItem.user_info || userItem
        return [user.unique_id, user.short_id].filter(Boolean).includes(item.short_id)
      }) || users[0]
      const user = matchedUser?.user_info || matchedUser
      if (user?.sec_uid) {
        resolved.set(item.short_id, { sec_uid: user.sec_uid, nickname: user.nickname })
        kkkLogger.info(`已为 ${item.remark || item.short_id} 补全 sec_uid: ${user.sec_uid}`)
      }
    } catch (error) {
      kkkLogger.warn(`自动补全 ${item.short_id} 的 sec_uid 失败: ${error}`)
    }
  }

  Config.update('pushlist', 'douyin', (current: DouyinPushConfigItem[] | undefined) => {
    const list = Array.isArray(current) ? current : []
    let hasChanges = false
    for (const item of list) {
      if (!item.sec_uid && item.short_id) {
        const found = resolved.get(item.short_id)
        if (found) {
          item.sec_uid = found.sec_uid
          item.remark ||= found.nickname
          hasChanges = true
        }
      }

      const pushTypes = normalizePushTypes(item.pushTypes)
      if (!Array.isArray(item.pushTypes) || item.pushTypes.join(',') !== pushTypes.join(',')) {
        item.pushTypes = pushTypes
        hasChanges = true
      }
      if (item.switch === undefined) {
        item.switch = true
        hasChanges = true
      }
    }
    // 没改动就不写：这个方法每轮推送都跑，无条件写会白白触发文件监听 → 缓存失效 → 下次读重新解析，还会反复重排 yaml
    return hasChanges ? list : undefined
  })
}

/**
 * 兼容不同版本 amagi 的搜索结果结构。
 * @param searchResult 搜索结果
 * @returns
 */
const getSearchUsers = (searchResult: DouyinSearchResponse): DouyinSearchUser[] => {
  if (!Array.isArray(searchResult.data) && Array.isArray(searchResult.data?.user_list)) return searchResult.data.user_list
  const userCard = Array.isArray(searchResult?.data)
    ? searchResult.data.find(item => item.card_unique_name === 'user')
    : null
  return userCard?.user_list || []
}

export const checkremark = async (amagi: AmagiFetchers): Promise<boolean> => {
  const pushList = Config.pushlist.douyin
  if (!pushList || pushList.length === 0) return true

  // 先收集缺备注的用户，取备注要走网络，不能在落盘的改动函数里做；没有 sec_uid 的条目查不了，跳过 —— 那种旧配置由 ensureConfigFields 负责补全
  const pending = pushList
    .filter(item => !item.remark)
    .map(item => item.sec_uid)
    .filter((sec_uid): sec_uid is string => Boolean(sec_uid))
  if (pending.length === 0) return false

  const remarks = new Map<string, string>()
  for (const sec_uid of pending) {
    // 逐条兜住：任一条取资料抛错或 data.user 缺失都会让整个 checkremark 抛出，push 外层 try 就把整轮推送一起跳过，而且每轮都会重演
    try {
      const userinfo: unknown = await amagi.douyin.fetchUserProfile({ sec_uid }, buildAmagiRequestConfig())
      if (!isDouyinProfileResponse(userinfo)) throw new Error('获取用户信息失败')
      const remark = userinfo.data.user.nickname
      if (remark) remarks.set(sec_uid, remark)
    } catch (error) {
      kkkLogger.warn(`获取 ${sec_uid} 的昵称以补全备注失败，本轮跳过这一条: ${error}`)
    }
  }
  if (remarks.size === 0) return false

  // 只补备注这一个字段，其余按磁盘上的现状原样留下：整份数组覆盖写的话，期间有人订阅 / 退订就会被这份快照抹掉
  Config.update('pushlist', 'douyin', (current: DouyinPushConfigItem[] | undefined) => {
    if (!Array.isArray(current)) return undefined
    let changed = false
    for (const item of current) {
      const remark = item.sec_uid ? remarks.get(item.sec_uid) : undefined
      if (remark && !item.remark) {
        item.remark = remark
        changed = true
      }
    }
    return changed ? current : undefined
  })

  return false
}
