import Common from '@/module/utils/host/Common'
import { pickChromiumImageUrl } from '@/module/utils/template-contracts/image-url'

/**
 * 喜欢 / 推荐列表两张推送卡片的数据构造，照搬上游 `karin-plugin-kkk` 的 `renderFavoriteImage` / `renderRecommendImage`。语义是「甲喜欢/推荐了乙的作品」：订阅者甲在 `Detail_Data.source_user_info`，作品作者乙在 `user_info`，与上游命名正好相反（上游 `user_info` 是订阅者、`author_user_info` 是作者）。
 * 两个构造函数刻意不写返回类型：让 TS 推出字面量形状，`Render('douyin/favorite-list', …)` 调用点才拿契约校验。
 */

/** 构造这两张卡片用到的用户字段 */
export interface DouyinListCardUser {
  avatar_larger?: { uri?: string, url_list?: string[] }
  avatar_thumb?: { uri?: string, url_list?: string[] }
  nickname?: string
  short_id?: string
  unique_id?: string
}

/** 作品互动数据 */
export interface DouyinListCardStatistics {
  collect_count?: number
  comment_count?: number
  digg_count?: number
  recommend_count?: number
  share_count?: number
}

const listCardDouyinId = (user: DouyinListCardUser | undefined): string =>
  user?.unique_id || user?.short_id || '无法获取'

/** 头像：`url_list` 是直链，只有 `uri` 时才拼 CDN 前缀（同 `live.ts` 的 `liveAvatarUrl`）；上游一律 `cdnAvatar(uri)`，但作者对象常只有 `avatar_thumb.url_list`，拿 uri 拼会得到空路径 */
const listCardAvatar = (user: DouyinListCardUser | undefined): string => {
  for (const avatar of [user?.avatar_larger, user?.avatar_thumb]) {
    const direct = pickChromiumImageUrl(avatar?.url_list)
    if (direct) return direct
    if (avatar?.uri) return `https://p3-pc.douyinpic.com/aweme/1080x1080/${avatar.uri}`
  }
  return ''
}

const buildListCardWorkFields = (options: {
  author: DouyinListCardUser | undefined
  coverUrl: string
  createTime: string
  desc: string
  shareUrl: string
  statistics: DouyinListCardStatistics | undefined
}) => {
  const { author, coverUrl, createTime, desc, shareUrl, statistics } = options
  return {
    image_url: coverUrl,
    // 与通用推送卡一致：空描述给个占位，别在卡片上留一片空白
    desc: desc || '该作品没有描述',
    dianzan: Common.count(statistics?.digg_count),
    pinglun: Common.count(statistics?.comment_count),
    shouchang: Common.count(statistics?.collect_count),
    share: Common.count(statistics?.share_count),
    tuijian: Common.count(statistics?.recommend_count),
    create_time: createTime,
    author_username: author?.nickname ?? '',
    author_avatar: listCardAvatar(author),
    author_douyin_id: listCardDouyinId(author),
    share_url: shareUrl
  }
}

/** 组装 `douyin/favorite-list` 契约要的数据 */
export const buildDouyinFavoritePayload = (options: {
  author: DouyinListCardUser | undefined
  coverUrl: string
  createTime: string
  desc: string
  /** 订阅者（点赞的人） */
  liker: DouyinListCardUser | undefined
  /** 订阅备注，取不到昵称时的展示名 */
  remark: string
  shareUrl: string
  statistics: DouyinListCardStatistics | undefined
}) => {
  const { liker, remark, ...work } = options
  return {
    ...buildListCardWorkFields(work),
    liker_username: remark || liker?.nickname || '',
    liker_avatar: listCardAvatar(liker),
    liker_douyin_id: listCardDouyinId(liker)
  }
}

/** 组装 `douyin/recommend-list` 契约要的数据 */
export const buildDouyinRecommendPayload = (options: {
  author: DouyinListCardUser | undefined
  coverUrl: string
  createTime: string
  desc: string
  /** 订阅者（被推荐来源） */
  recommender: DouyinListCardUser | undefined
  /** 订阅备注，取不到昵称时的展示名 */
  remark: string
  shareUrl: string
  statistics: DouyinListCardStatistics | undefined
}) => {
  const { recommender, remark, ...work } = options
  return {
    ...buildListCardWorkFields(work),
    recommender_username: remark || recommender?.nickname || '',
    recommender_avatar: listCardAvatar(recommender),
    recommender_douyin_id: listCardDouyinId(recommender)
  }
}
