import Common from '@/module/utils/host/Common'
import { loadAmagiEnums } from '@/module/utils/amagi/amagi-client'
import { cover, generateDecorationCard, replacetext } from './dynamic-card'
import { getUsernameMetadata } from './dynamic-text'
import { kkkLogger } from '@/module/utils/primitives/logger'
import type { DynamicDecoration, DynamicPicture, LiveCardData, UserCard } from '@/module/platform/bilibili/types'

const { DynamicType } = loadAmagiEnums()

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
 * @param input.dynamicTYPE - 动态类型文案；用到本函数的五个动态模板都不画它（右下角是二维码），只照上游契约保留，全 ktr 只有 DYNAMIC_TYPE_LIVE_RCMD 读它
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
 * 缺 `content` 时 warn 后返回 `{}` 而不是抛：转发的原直播卡拿不到内容不该带走整张转发卡。
 *
 * @param authorBase - `buildForwardAuthorBase` 的结果
 * @param content - 原动态的 `major.live_rcmd.content`，缺失时触发降级
 * @param missingContentWarning - 缺 `content` 时的 warn 文案，由调用方按各自的 UP 主字段拼好
 * @returns 直播卡片数据，缺 `content` 时是空对象
 */
const buildForwardLiveContent = (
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

/**
 * 原动态的 `module_dynamic.major`，字段全可选。
 *
 * 两侧的既有类型都套不上：解析侧 `DynamicMajor` 的 `archive` 字段全必填、推送侧 `PushDynamicMajor`
 * 全可选，想同时收下两边只能另声明一个全可选的形状。
 */
interface ForwardOriginalMajor {
  archive?: {
    cover?: string
    duration_text?: string
    title?: string
    stat?: { danmaku?: number, play?: number, view?: number }
  }
  opus?: {
    pics?: DynamicPicture[]
    summary?: { text?: string, rich_text_nodes?: Parameters<typeof replacetext>[1] }
  }
  draw?: { items?: DynamicPicture[] }
  live_rcmd?: { content?: string }
}

/**
 * 转发动态里「原动态内容」的那一格：解析与推送两条链路各自手抄过一份，这里合成一份。
 *
 * 用 switch 逐分支 return 而不是 `let param = {}` 逐分支赋值：后者漏字段拦不住，前者让 TS 按
 * 联合类型逐个校验每个分支的必填字段。本函数**不写返回类型**，模板契约校验落在两侧的
 * `Render()` 调用点上。
 *
 * 两条 warn 文案由调用方传进来：UP 主名在解析侧取 `userProfileData` 的名片、推送侧取订阅备注，
 * 本就不是同一个字段。
 *
 * @param input.origType - 原动态类型，决定走哪条分支
 * @param input.authorBase - `buildForwardAuthorBase` 的结果
 * @param input.major - 原动态的 `module_dynamic.major`
 * @param input.desc - 原动态的 `module_dynamic.desc`，只有 AV 分支读它
 * @param input.unsupportedTypeWarning - 原动态类型不支持时的 warn 文案
 * @param input.missingLiveContentWarning - 原动态是直播但缺 `content` 时的 warn 文案
 */
export const buildForwardOriginalContent = (input: {
  origType: string
  authorBase: ReturnType<typeof buildForwardAuthorBase>
  major: ForwardOriginalMajor | undefined
  desc: { text?: string, rich_text_nodes?: Parameters<typeof replacetext>[1] } | undefined
  unsupportedTypeWarning: string
  missingLiveContentWarning: string
}) => {
  const { origType, authorBase, major, desc, unsupportedTypeWarning, missingLiveContentWarning } = input
  switch (origType) {
    case DynamicType.AV: {
      const archive = major?.archive
      return {
        DYNAMIC_TYPE_AV: {
          ...authorBase,
          cover: archive?.cover ?? '',
          duration_text: archive?.duration_text ?? '',
          // 契约要 string，模板直接拼在「{play}观看 {danmaku}弹幕」里
          play: Common.count(archive?.stat?.play ?? archive?.stat?.view ?? 0),
          danmaku: Common.count(archive?.stat?.danmaku ?? 0),
          // 模板对 title 走 renderRichTextToReact，必须是富文本
          title: replacetext(archive?.title ?? '', []),
          // 模板读 `content.text.nodes.length` 没有短路，text 必须传
          text: replacetext(desc?.text || '', desc?.rich_text_nodes || [])
        }
      }
    }
    case DynamicType.DRAW: {
      const summary = major?.opus?.summary
      return {
        DYNAMIC_TYPE_DRAW: {
          ...authorBase,
          text: replacetext(summary?.text || '', summary?.rich_text_nodes || []),
          image_url: cover(major?.opus?.pics || major?.draw?.items || [])
        }
      }
    }
    case DynamicType.WORD: {
      const summary = major?.opus?.summary
      return {
        DYNAMIC_TYPE_WORD: {
          ...authorBase,
          text: replacetext(summary?.text || '', summary?.rich_text_nodes || [])
        }
      }
    }
    case DynamicType.LIVE_RCMD: {
      return buildForwardLiveContent(authorBase, major?.live_rcmd?.content, missingLiveContentWarning)
    }
    case DynamicType.FORWARD:
    default: {
      kkkLogger.warn(unsupportedTypeWarning)
      return {}
    }
  }
}
