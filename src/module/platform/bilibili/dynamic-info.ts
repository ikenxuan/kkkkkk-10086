import { Common } from '@/module/utils/index'
import { generateDecorationCard, replacetext } from './dynamic-card'
import { getUsernameMetadata } from './dynamicText'
import { kkkLogger } from '@/module/utils/logger'
import type { DynamicDecoration, LiveCardData, UserCard } from './types'

/**
 * 动态卡片作者块：解析与推送两条链路、五种动态类型共 10 份手抄的公共部分。
 *
 * 只返回 10 份**都有**的 11 个字段。`dianzan`/`pinglun`/`share`/`dynamic_id`/`decoration_card`
 * 留在各调用点的字面量里：专栏卡没有这 5 个，而 TS 的 excess property check 不检查展开进来的键 ——
 * 把它们并进来会让专栏卡多出 5 个键却静默通过四套 typecheck，正好废掉
 * 「payload 构造函数不写返回类型」要保的那层校验。
 *
 * 取数方式（`card` 从哪来、是否带可选链）由调用方决定：推送侧图文动态用 `?? {}` 兜空，
 * 其余四型直读，两种写法的差异不属于本函数的职责。
 *
 * `attention` 与 `card` 分开收：纯文动态的 `usernameMeta` 取 `dynamicInfo.data.data.card`（响应自带）、
 * `following_count` 却取 `userProfileData` 的，两者本就不是同一张名片，合成一个参数会改掉它的行为。
 *
 * @param input.card - UP 主名片，`usernameMeta` 的来源
 * @param input.attention - 关注数，`following_count` 的来源
 * @param input.follower - 粉丝数
 * @param input.likeNum - 获赞总数
 * @param input.createTime - 动态发布时间，已由调用方格式化成字符串
 * @param input.avatarUrl - 头像地址
 * @param input.frame - 头像框地址
 * @param input.userShortId - 用户短 ID
 * @param input.shareUrl - 分享链接
 * @param input.dynamicTYPE - 卡片右下角的动态类型文案
 */
export const buildDynamicAuthorFields = (input: {
  card: Partial<UserCard>
  attention: number | null | undefined
  follower: number | null | undefined
  likeNum: number | null | undefined
  createTime: string
  avatarUrl: string
  frame: string | undefined
  userShortId: string | number
  shareUrl: string
  dynamicTYPE: string
}) => ({
  usernameMeta: getUsernameMetadata(input.card),
  avatar_url: input.avatarUrl,
  frame: input.frame,
  create_time: input.createTime,
  render_time: Common.getCurrentTime(),
  user_shortid: input.userShortId,
  total_favorited: Common.count(input.likeNum),
  following_count: Common.count(input.attention),
  fans: Common.count(input.follower),
  dynamicTYPE: input.dynamicTYPE,
  share_url: input.shareUrl
})

/**
 * 转发动态里「原动态」的作者块：解析与推送两条链路、AV/DRAW/WORD/LIVE_RCMD 四个分支共 8 份。
 *
 * 收已经取好的 `author` 而不是整条动态：解析侧走 `item.orig?.modules?.module_author`、
 * 推送侧走 `Dynamic_Data.orig.modules.module_author`，可选链的有无是两边各自的既有写法，
 * 统一成一种就改了行为。
 *
 * @param author - 原动态的作者信息
 */
export const buildForwardAuthorBase = (author: {
  name?: string
  face: string
  pendant?: { image?: string }
  pub_ts: number
  decoration_card?: DynamicDecoration
  vip?: { status?: number, nickname_color?: string }
}) => ({
  usernameMeta: getUsernameMetadata(author),
  avatar_url: author.face,
  frame: author.pendant?.image,
  create_time: Common.convertTimestampToDateTime(author.pub_ts),
  decoration_card: generateDecorationCard(author.decoration_card)
})

/**
 * 转发动态里「原动态是直播」的那一支：JSON 解析 + 五个字段的组装。
 *
 * 缺 `content` 时 warn 后返回 `{}`（推送侧原有行为）。解析侧原先直接 `JSON.parse(undefined)` 抛错，
 * 本批统一到 warn + `{}` —— 转发的原直播卡拿不到内容不该带走整张转发卡。
 *
 * @param authorBase - `buildForwardAuthorBase` 的结果
 * @param content - 原动态的 `major.live_rcmd.content`，缺失时触发降级
 * @param missingContentWarning - 缺 `content` 时的 warn 文案，由调用方按各自的 UP 主字段拼好
 * @returns 直播卡片数据，缺 `content` 时是空对象
 */
export const buildForwardLiveContent = (
  authorBase: ReturnType<typeof buildForwardAuthorBase>,
  content: string | undefined,
  missingContentWarning: string
) => {
  if (!content) {
    kkkLogger.warn(missingContentWarning)
    return {}
  }
  const liveData = JSON.parse(content) as LiveCardData
  return {
    DYNAMIC_TYPE_LIVE_RCMD: {
      ...authorBase,
      cover: liveData.live_play_info.cover,
      text_large: liveData.live_play_info.watched_show.text_large,
      area_name: liveData.live_play_info.area_name,
      online: Common.count(liveData.live_play_info.online),
      // 同 AV：模板对 title 走 renderRichTextToReact
      title: replacetext(liveData.live_play_info.title, [])
    }
  }
}
