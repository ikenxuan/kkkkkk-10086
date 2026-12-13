import Common from '@/module/utils/host/Common'
import type { AmagiFetchers } from '@/module/utils/primitives/types'
import type { DouyinPushType } from '@/types/database'
import type { DouyinPushItem as DouyinPushConfigItem } from '@/types/config'
import { buildAmagiRequestConfig, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import type { PushDouyinAweme as DouyinAweme, DouyinListResponse, DouyinLiveInfo, DouyinProfileResponse, DouyinPushItem, DouyinRoomData, PushTarget, WillBePushList } from '@/module/platform/douyin/types'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { DOUYIN_PUSH_TYPE_LABELS, normalizePushTypes } from './subscription'
import { isDouyinProfileResponse } from './resolve-user'

/** 推送拉取从 `DouYinpush` 实例借走的能力，只传这几样，免得 push.ts 与本模块互相 import */
export interface DouyinPushFetchIo {
  amagi: AmagiFetchers
  force: boolean
  /** 错误卡片要从 amagi 的 Proxy 里够到群号，而那里够不到实例 */
  setPushContext: (value: { groupWithBot: string[] } | undefined) => void
}

/**
 * @param userList - 抖音推送项列表
 * @param io - 从 `DouYinpush` 实例借走的取数器、强推开关与 pushContext 写入能力
 * @returns 将要推送的列表
 */
export const fetchDouyinPushList = async (userList: DouyinPushConfigItem[], io: DouyinPushFetchIo): Promise<WillBePushList> => {
  const willbepushlist: WillBePushList = {}

  try {
    const filteredUserList = userList.filter(item => item.switch !== false)
    for (const item of filteredUserList) {
      try {
        const sec_uid = item.sec_uid
        if (!sec_uid) {
          kkkLogger.warn(`用户 ${item.remark || item.short_id || '未知'} 缺少 sec_uid，跳过抖音推送`)
          continue
        }

        const pushTypes = normalizePushTypes(item.pushTypes)
        kkkLogger.debug(`开始获取用户：${item.remark}（${sec_uid}）的抖音内容，推送类型：${pushTypes.join(', ')}`)
        // 接口挂掉时错误卡片是从 amagi 的 Proxy 里出的，那里够不到 item，先把订阅的 `群号:机器人账号` 记到实例上，卡片才能显示目标群号和推送用的适配器
        io.setPushContext({ groupWithBot: item.group_id })
        const userinfo: unknown = await io.amagi.douyin.fetchUserProfile({ sec_uid }, buildAmagiRequestConfig())

        const targets = item.group_id.map(groupWithBot => {
          const [groupId = '', botId = ''] = groupWithBot.split(':')
          return { groupId, botId }
        }).filter(target => target.groupId && target.botId)

        if (targets.length === 0) continue
        if (!isDouyinProfileResponse(userinfo)) throw new Error('获取用户信息失败')

        // 账号注销后主页接口照样有响应，但作品/直播列表恒空，再往下走等于每轮推送都白打一遍接口、白吃一次风控额度
        if (userinfo.data.user.special_state_info?.special_state === 1 && userinfo.data.user.user_deleted === true) {
          kkkLogger.warn(`${item.remark}（${sec_uid}）${userinfo.data.user.special_state_info.title || '账号已注销'}，跳过推送`)
          continue
        }

        for (const pushType of pushTypes) {
          if (pushType === 'live') {
            const liveItem = await buildLivePushItem(sec_uid, userinfo, item, targets)
            if (liveItem) willbepushlist[`live_${sec_uid}`] = liveItem
            continue
          }

          const contentList = await fetchContentList(pushType, sec_uid, item, io.amagi)
          // 冷启动判定必须在遍历作品之前一次性快照：hasHistory 查的是 AwemeCaches，而 getValidTargets 给「新订阅群跳过的旧作品」写的已读标记也落在同一张表里，边遍历边现查会被自己刚写的标记污染，新订阅的历史作品会被当成老订阅全量推一遍
          const historySnapshot = pushType === 'post'
            ? undefined
            : await snapshotPushHistory(sec_uid, targets, pushType)
          for (const [index, aweme] of contentList.entries()) {
            kkkLogger.debug(`开始处理${DOUYIN_PUSH_TYPE_LABELS[pushType]}作品：${aweme.aweme_id}`)
            const validTargets = await getValidTargets(aweme, sec_uid, targets, pushType, index, io.force, historySnapshot)
            if (validTargets.length === 0) continue

            const authorUserinfo = pushType === 'post' ? userinfo : await getAuthorUserInfo(aweme, userinfo, io.amagi)
            willbepushlist[`${pushType}_${aweme.aweme_id}`] = {
              remark: item?.remark || aweme.author?.nickname || sec_uid,
              sec_uid,
              create_time: aweme.create_time * 1000,
              targets: validTargets,
              pushType,
              Detail_Data: {
                ...aweme,
                user_info: authorUserinfo,
                source_user_info: userinfo
              },
              avatar_img: 'https://p3-pc.douyinpic.com/aweme/1080x1080/' + (authorUserinfo.data.user.avatar_larger?.uri || ''),
              living: false
            }
          }
        }
      } catch (error) {
        // 单个博主失败不中断整轮推送，理由同 bilibili/push/fetch.ts 里那处：Base.ts 的 amagi 代理在接口返回非零 code 时会 throw，try 放在循环外面时第一个失败的博主就会把 for 整个终止，后面所有订阅当轮都不推
        kkkLogger.warn(
          `[抖音推送] 用户 ${item.remark || item.short_id || item.sec_uid || '未知'}本轮跳过：${getErrorMessage(error)}`
        )
        continue
      } finally {
        // 必须清掉：这个循环里有多个 continue，留着的话下一个订阅（乃至这一轮之后任何走同一实例的接口调用）出错时，卡片会挂上上一个订阅的群号
        io.setPushContext(undefined)
      }
    }
  } catch (error) {
    kkkLogger.error('获取抖音用户主页作品列表失败:', error)
  }

  return willbepushlist
}

/**
 * @param pushType 推送类型
 * @param sec_uid 用户sec_uid
 * @param item 推送配置
 * @param amagi 从 `DouYinpush` 实例借走的取数器
 * @returns
 */
export const fetchContentList = async (
  pushType: Exclude<DouyinPushType, 'live'>,
  sec_uid: string,
  item: DouyinPushConfigItem,
  amagi: AmagiFetchers
): Promise<DouyinAweme[]> => {
  // 这几个方法的 options 类型同为 DouyinUserListOptions，只有返回类型不同，所以下标访问拿到的联合签名能被合成、直接可调用
  const method: 'fetchUserVideoList' | 'fetchUserFavoriteList' | 'fetchUserRecommendList' =
    pushType === 'post'
      ? 'fetchUserVideoList'
      : pushType === 'favorite'
        ? 'fetchUserFavoriteList'
        : 'fetchUserRecommendList'
  const result = await amagi.douyin[method]({
    sec_uid,
    number: 15
  }, buildAmagiRequestConfig()) as DouyinListResponse

  const awemeList = result?.data?.aweme_list || []
  if (awemeList.length === 0 && pushType !== 'post') {
    kkkLogger.warn(`${item.remark || item.short_id || sec_uid} 的${DOUYIN_PUSH_TYPE_LABELS[pushType]}为空，可能未公开`)
  }
  return awemeList
}

/**
 * 在遍历作品列表之前，快照每个目标群的「是否老订阅」。
 *
 * 必须一次性取完：{@link getValidTargets} 会给新订阅群跳过的旧作品写已读标记，
 * 而 `hasHistory` 读的是同一张 AwemeCaches 表，边遍历边查会被自己刚写的标记污染。
 *
 * @param sec_uid 用户sec_uid
 * @param targets 推送目标
 * @param pushType 推送类型
 * @returns groupId → 是否已有推送历史
 */
const snapshotPushHistory = async (
  sec_uid: string,
  targets: PushTarget[],
  pushType: Exclude<DouyinPushType, 'live'>
): Promise<Map<string, boolean>> => {
  const snapshot = new Map<string, boolean>()
  if (targets.length === 0) return snapshot
  const { getDouyinDB } = await import('@/module/db/index')
  const douyinDB = await getDouyinDB()
  for (const target of targets) {
    snapshot.set(target.groupId, Boolean(await douyinDB.hasHistory(sec_uid, target.groupId, pushType)))
  }
  return snapshot
}

/**
 * @param aweme 作品数据
 * @param sec_uid 用户sec_uid
 * @param targets 推送目标
 * @param pushType 推送类型
 * @param index 列表序号
 * @param force 是否强制推送（忽略已推送记录）
 * @param [historySnapshot] 遍历列表前取好的订阅历史快照
 * @returns
 */
const getValidTargets = async (
  aweme: DouyinAweme,
  sec_uid: string,
  targets: PushTarget[],
  pushType: Exclude<DouyinPushType, 'live'>,
  index: number,
  force: boolean,
  historySnapshot?: Map<string, boolean>
): Promise<PushTarget[]> => {
  const validTargets: PushTarget[] = []
  const now = Date.now()
  const createTime = Number(aweme.create_time || 0) * 1000
  const timeDifference = now - createTime
  const isTop = aweme.is_top === 1

  if (pushType === 'post') {
    const inOneDay = timeDifference < 86400000
    kkkLogger.debug(`
        前期获取该作品基本信息：
        推送类型：${DOUYIN_PUSH_TYPE_LABELS[pushType]}
        作者：${aweme.author?.nickname || '未知'}
        作品ID：${aweme.aweme_id}
        发布时间：${Common.convertTimestampToDateTime(aweme.create_time)}
        是否置顶：${isTop}
        是否在一天内：${inOneDay ? logger.green('true') : logger.red('false')}
        `)
    if (!inOneDay) return validTargets
  }

  if (targets.length === 0) return validTargets
  const { getDouyinDB } = await import('@/module/db/index')
  const douyinDB = await getDouyinDB()
  for (const target of targets) {
    const isPushed = await douyinDB.isAwemePushed(aweme.aweme_id, sec_uid, target.groupId, pushType)
    if (isPushed) continue

    if (pushType === 'post' || force) {
      validTargets.push(target)
      continue
    }

    // 冷启动判定读快照而不是现查：hasHistory 与 addAwemeCache 共用 AwemeCaches，现查会把本轮刚写下的「跳过旧作品」标记误当成历史记录；快照里缺这个群时才退回现查
    const hasHistory = historySnapshot?.has(target.groupId)
      ? historySnapshot.get(target.groupId)
      : await douyinDB.hasHistory(sec_uid, target.groupId, pushType)
    if (hasHistory || index === 0) {
      validTargets.push(target)
    } else {
      await douyinDB.addAwemeCache(aweme.aweme_id, sec_uid, target.groupId, pushType)
      kkkLogger.debug(`新订阅群组 ${target.groupId} 跳过旧${DOUYIN_PUSH_TYPE_LABELS[pushType]}作品 ${aweme.aweme_id} 并标记为已读`)
    }
  }

  return validTargets
}

/**
 * 获取作品作者主页数据。失败时回退订阅者主页数据，保证渲染不中断。
 * @param aweme 作品数据
 * @param fallbackUserInfo 回退用户数据
 * @param amagi 从 `DouYinpush` 实例借走的取数器
 * @returns 作者主页数据；拿不到（抛错或成功信封里缺 `data.user`）时回退订阅者主页
 */
const getAuthorUserInfo = async (
  aweme: DouyinAweme,
  fallbackUserInfo: DouyinProfileResponse,
  amagi: AmagiFetchers
): Promise<DouyinProfileResponse> => {
  try {
    const authorSecUid = aweme.author?.sec_uid
    if (!authorSecUid) return fallbackUserInfo
    const authorUserInfo: unknown = await amagi.douyin.fetchUserProfile({ sec_uid: authorSecUid }, buildAmagiRequestConfig())
    if (!isDouyinProfileResponse(authorUserInfo)) throw new Error('获取用户信息失败')
    return authorUserInfo
  } catch (error) {
    kkkLogger.warn(`获取作品作者用户信息失败: ${error}`)
    return fallbackUserInfo
  }
}

/**
 * @param sec_uid 用户sec_uid
 * @param userinfo 用户主页数据
 * @param item 推送配置
 * @param targets 推送目标
 * @returns
 */
export const buildLivePushItem = async (
  sec_uid: string,
  userinfo: DouyinProfileResponse,
  item: DouyinPushConfigItem,
  targets: PushTarget[]
): Promise<DouyinPushItem | null> => {
  const { getDouyinDB } = await import('@/module/db/index')
  const douyinDB = await getDouyinDB()
  const liveStatus = await douyinDB.getLiveStatus(sec_uid)

  if (userinfo.data.user.live_status === 1) {
    if (!userinfo.data.user.room_data) {
      kkkLogger.warn(`用户 ${item.remark || sec_uid} 正在直播，但未获取到直播间信息`)
      return null
    }

    const roomData = JSON.parse(userinfo.data.user.room_data) as DouyinRoomData
    // amagi 从 beta.7 起把 room_id 标成内部参数、从公开参数里挖掉，但运行时照旧校验并拼进 query；抖音网页端两个都带，少带一个的后果本仓验不了，所以断言保留
    const liveInfo = await douyinFetcher.fetchLiveRoomInfo({
      room_id: userinfo.data.user.room_id_str || '',
      web_rid: roomData.owner?.web_rid || ''
    } as Parameters<typeof douyinFetcher.fetchLiveRoomInfo>[0], buildAmagiRequestConfig()) as DouyinLiveInfo

    const pendingTargets = await douyinDB.prepareLivePushTargets(sec_uid, targets)
    if (pendingTargets.length > 0) {
      return {
        remark: item.remark || sec_uid,
        sec_uid,
        create_time: Date.now(),
        targets: pendingTargets,
        pushType: 'live',
        Detail_Data: {
          user_info: userinfo,
          room_data: roomData,
          live_data: liveInfo,
          liveStatus: {
            liveStatus: 'open',
            isChanged: true,
            isliving: true
          }
        },
        avatar_img: 'https://p3-pc.douyinpic.com/aweme/1080x1080/' + (userinfo.data.user.avatar_larger.uri || ''),
        living: true
      }
    }
  } else if (typeof userinfo.data.user.live_status === 'number') {
    await douyinDB.clearLivePushCycle(sec_uid)
    if (liveStatus?.living) {
      kkkLogger.info(`用户 ${item.remark || sec_uid} 已关播，更新直播状态`)
    }
  }

  return null
}
