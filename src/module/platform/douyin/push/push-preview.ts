import { Base } from '@/module/utils/host/Base'
import Common from '@/module/utils/host/Common'
import Config from '@/module/utils/config/Config'
import { Render } from '@/module/utils/render/Render'
import { getDouyinID } from '@/module/platform/douyin/getid'
import { buildDouyinLivePayload } from '@/module/platform/douyin/shared/live'
import { buildDouyinWorkShareUrl, toDouyinShortUrl } from '@/module/platform/douyin/shared/share-url'
import { resolveDouyinWorkCoverUrl } from '@/module/platform/douyin/shared/work-images'
import type { DouyinLiveItem, DouyinRoomData } from '@/module/platform/douyin/types'
import type { DouyinAweme } from '@/module/platform/douyin/work-type'
import { buildAmagiRequestConfig, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import { isParseUnresolved } from '@/module/utils/parse/parse-outcome'

/** 预览渲染结果 */
export type PushPreviewResult = { ok: true, image: unknown } | { ok: false, message: string }

/** 支持预览的列表推送类型 */
export type PreviewListPushType = 'favorite' | 'recommend'

interface DouyinUser {
  nickname?: string
  unique_id?: string
  short_id?: string
  avatar_larger?: { url_list?: string[], uri?: string }
  aweme_count?: number
  follower_count?: number
  mplatform_followers_count?: number
  total_favorited?: number
  following_count?: number
  ip_location?: string
  signature?: string
  live_status?: number
  room_data?: string
  room_id_str?: string
}

interface PreviewAweme extends DouyinAweme {
  aweme_id?: string
  desc?: string
  create_time?: number
  share_url?: string
  author?: { sec_uid?: string, nickname?: string }
  statistics?: {
    digg_count?: number
    comment_count?: number
    share_count?: number
    collect_count?: number
  }
  video?: DouyinAweme['video'] & { play_addr?: { uri?: string } }
}

interface WorkDataResponse {
  data?: { aweme_detail?: PreviewAweme }
}

interface UserInfoResponse {
  data?: { user?: DouyinUser }
}

interface ListDataResponse {
  data?: { aweme_list?: PreviewAweme[] }
}

interface LiveDataResponse {
  data?: {
    data?: {
      data?: DouyinLiveItem[] | DouyinLiveItem
      partition_road_map?: { partition?: { title?: string } }
    } & DouyinLiveItem[]
    partition_road_map?: { partition?: { title?: string } }
  }
}

const getAweme = (workData: WorkDataResponse | undefined): PreviewAweme | undefined =>
  workData?.data?.aweme_detail

const getUser = (userInfo: UserInfoResponse | undefined): DouyinUser =>
  userInfo?.data?.user || {}

const avatarUrl = (user: DouyinUser | undefined): string =>
  user?.avatar_larger?.url_list?.[0] || (user?.avatar_larger?.uri ? `https://p3-pc.douyinpic.com/aweme/1080x1080/${user.avatar_larger.uri}` : '')

const douyinId = (user: DouyinUser | { sec_uid?: string, nickname?: string } | undefined): string => {
  const record = user as DouyinUser | undefined
  return record?.unique_id || record?.short_id || ''
}

const pushTypeLabels: Record<PreviewListPushType, string> = {
  favorite: '喜欢列表',
  recommend: '推荐列表'
}

const getLiveItem = (liveData: LiveDataResponse | undefined): DouyinLiveItem => {
  const nested = liveData?.data?.data
  const fromNestedArray = Array.isArray(nested?.data) ? nested?.data?.[0] : undefined
  const fromDataArray = Array.isArray(nested) ? nested[0] : undefined
  const fromNestedObject = !Array.isArray(nested?.data) ? nested?.data : undefined
  return fromNestedArray || fromDataArray || fromNestedObject || {}
}

/** 只负责分区名，取不到就交给 buildDouyinLivePayload 兜底（标题 → 未知分区） */
const getPartitionTitle = (liveData: LiveDataResponse | undefined): string =>
  liveData?.data?.data?.partition_road_map?.partition?.title ||
  liveData?.data?.partition_road_map?.partition?.title ||
  ''

export class DouyinPushPreview extends Base {
  async renderWork (url: string): Promise<PushPreviewResult> {
    const idAttempt = await getDouyinID(url, false)
    const iddata = isParseUnresolved(idAttempt) ? undefined : idAttempt.value
    if (iddata?.type !== 'one_work' || !iddata.aweme_id) {
      return { ok: false, message: '该链接不是作品链接，请提供视频/图集/文章链接' }
    }

    const workData = await douyinFetcher.parseWork({
      aweme_id: iddata.aweme_id
    }, buildAmagiRequestConfig()) as WorkDataResponse
    const aweme = getAweme(workData)
    if (!aweme) return { ok: false, message: '获取作品详情失败，作品可能已被删除或设为私密' }

    const userInfo = await douyinFetcher.fetchUserProfile({
      sec_uid: aweme.author?.sec_uid ?? ''
    }, buildAmagiRequestConfig()) as UserInfoResponse
    const user = getUser(userInfo)

    const image = await Render('douyin/dynamic', {
      image_url: await resolveDouyinWorkCoverUrl(aweme),
      desc: aweme.desc || '该作品没有描述',
      dianzan: Common.count(aweme.statistics?.digg_count),
      pinglun: Common.count(aweme.statistics?.comment_count),
      share: Common.count(aweme.statistics?.share_count),
      shouchang: Common.count(aweme.statistics?.collect_count),
      create_time: Common.convertTimestampToDateTime(aweme.create_time as number),
      avater_url: avatarUrl(user),
      share_url: await toDouyinShortUrl(buildDouyinWorkShareUrl(aweme, iddata.aweme_id, Config.douyin?.push?.shareType)),
      username: aweme.author?.nickname || user.nickname || '未知用户',
      抖音号: douyinId(user || aweme.author),
      粉丝: Common.count(user.follower_count),
      获赞: Common.count(user.total_favorited),
      关注: Common.count(user.following_count),
      dynamicTYPE: '抖音作品推送'
    })

    return { ok: true, image }
  }

  async renderList (pushType: PreviewListPushType, url: string): Promise<PushPreviewResult> {
    const idAttempt = await getDouyinID(url, false)
    const iddata = isParseUnresolved(idAttempt) ? undefined : idAttempt.value
    if (iddata?.type !== 'user_dynamic' || !iddata.sec_uid) {
      return { ok: false, message: `需要用户主页链接以测试${pushTypeLabels[pushType]}推送` }
    }

    const userInfo = await douyinFetcher.fetchUserProfile({
      sec_uid: iddata.sec_uid
    }, buildAmagiRequestConfig()) as UserInfoResponse
    const fetchList = pushType === 'favorite'
      ? douyinFetcher.fetchUserFavoriteList
      : douyinFetcher.fetchUserRecommendList
    const listData = await fetchList(
      { sec_uid: iddata.sec_uid, number: 1 },
      buildAmagiRequestConfig()
    ) as ListDataResponse

    const aweme = listData?.data?.aweme_list?.[0]
    if (!aweme) return { ok: false, message: `${getUser(userInfo).nickname || '该用户'} 的${pushTypeLabels[pushType]}为空或未公开` }

    let authorInfo = userInfo
    if (aweme.author?.sec_uid) {
      authorInfo = await douyinFetcher.fetchUserProfile({
        sec_uid: aweme.author.sec_uid
      }, buildAmagiRequestConfig()) as UserInfoResponse
    }
    const author = getUser(authorInfo)
    const image = await Render('douyin/dynamic', {
      image_url: await resolveDouyinWorkCoverUrl(aweme),
      desc: aweme.desc || '该作品没有描述',
      dianzan: Common.count(aweme.statistics?.digg_count),
      pinglun: Common.count(aweme.statistics?.comment_count),
      share: Common.count(aweme.statistics?.share_count),
      shouchang: Common.count(aweme.statistics?.collect_count),
      create_time: Common.convertTimestampToDateTime(aweme.create_time as number),
      avater_url: avatarUrl(author),
      // 列表条目缺 aweme_id 时拼不出规范链接，沿用旧的 share_url 回退
      share_url: aweme.aweme_id ? await toDouyinShortUrl(buildDouyinWorkShareUrl(aweme, aweme.aweme_id, Config.douyin?.push?.shareType)) : aweme.share_url || url,
      username: aweme.author?.nickname || author.nickname || '未知用户',
      抖音号: douyinId(author || aweme.author),
      粉丝: Common.count(author.follower_count),
      获赞: Common.count(author.total_favorited),
      关注: Common.count(author.following_count),
      dynamicTYPE: `抖音${pushTypeLabels[pushType]}测试推送`
    })

    return { ok: true, image }
  }

  async renderLive (url: string): Promise<PushPreviewResult> {
    const idAttempt = await getDouyinID(url, false)
    const iddata = isParseUnresolved(idAttempt) ? undefined : idAttempt.value
    if (iddata?.type !== 'user_dynamic' && iddata?.type !== 'live_room_detail') {
      return { ok: false, message: '需要用户主页链接以检查直播状态' }
    }

    if (!iddata.sec_uid) {
      return { ok: false, message: '旧版链接解析器无法从直播间直链反查 sec_uid，请提供用户主页分享链接' }
    }

    const userInfo = await douyinFetcher.fetchUserProfile({
      sec_uid: iddata.sec_uid
    }, buildAmagiRequestConfig()) as UserInfoResponse
    const user = getUser(userInfo)
    if (user.live_status !== 1) return { ok: false, message: `${user.nickname || '该用户'} 当前未在直播` }
    if (!user.room_data) return { ok: false, message: '未获取到直播间信息' }

    const roomData = JSON.parse(user.room_data) as DouyinRoomData
    // 同 fetch.ts：amagi 把 room_id 标成内部参数却仍在运行时拼进 query，抖音网页端两个都带，故断言保留
    const liveData = await douyinFetcher.fetchLiveRoomInfo({
      room_id: user.room_id_str ?? '',
      web_rid: roomData.owner?.web_rid ?? ''
    } as Parameters<typeof douyinFetcher.fetchLiveRoomInfo>[0], buildAmagiRequestConfig()) as LiveDataResponse
    const liveItem = getLiveItem(liveData)
    const webRid = roomData?.owner?.web_rid || iddata.room_id || ''

    const image = await Render('douyin/live', buildDouyinLivePayload({
      anchor: user,
      dynamicTYPE: '直播状态测试推送',
      liveItem,
      partitionTitle: getPartitionTitle(liveData),
      webRid
    }))

    return { ok: true, image }
  }
}
