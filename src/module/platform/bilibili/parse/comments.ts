import {
  createEmojiNode,
  createLineBreakNode,
  createMentionNode,
  createRichTextDocument,
  createTextNode,
  type RichTextDocument,
  type RichTextNode
} from '@kkk/richtext'
import type { DynamicOidData } from '@/module/platform/bilibili/types'

interface BilibiliCommentEmote {
  url: string
}

/** 评论用户信息，非可选字段即原实现直接取值、不做保护的字段 */
interface BilibiliCommentMember {
  mid?: string | number
  uname: string
  avatar: string
  pendant: { image: string }
  level_info: { current_level: number }
  vip: {
    /** 本文件沿用 vipStatus 判断大会员，与 dynamicText.ts 使用的 status 不同 */
    vipStatus?: number
    status: number
    nickname_color?: string
  }
}

interface BilibiliCommentAtMember {
  mid?: string | number
  uname: string
}

interface BilibiliCommentContent {
  message: string
  emote?: Record<string, BilibiliCommentEmote>
  pictures?: Array<{ img_src: string }>
  members?: BilibiliCommentAtMember[]
}

/** 单条评论 */
interface BilibiliCommentReply {
  mid?: string | number
  ctime: number
  content: BilibiliCommentContent
  member: BilibiliCommentMember
  like: number
  rcount: number
  reply_control?: { location?: string, is_up_top?: boolean }
  /** 二级评论，接口最多带回三条 */
  replies?: BilibiliCommentReply[] | null
}

/** 评论接口响应，仅声明本文件读取的字段 */
export interface BilibiliCommentsData {
  code?: number
  data: {
    replies: BilibiliCommentReply[]
    /** UP 主信息，用来判断哪条评论顶着「UP主」标 */
    upper?: { mid?: string | number }
  }
}

/** 按 `content.emote` 的键（`[笑哭]` 字面量）把正文切成 emoji 节点与文本；模板走 `renderRichTextToReact`，拼 `<img>` 字符串只会被当纯文本印出 */
const splitByEmote = (text: string, emote: Record<string, BilibiliCommentEmote> | undefined): RichTextNode[] => {
  const names = Object.keys(emote ?? {}).filter(name => emote?.[name]?.url && text.includes(name))
  if (names.length === 0) return splitByLineBreak(text)

  // 长的键优先，避免 [笑] 把 [笑哭] 先切一半
  const pattern = new RegExp(
    `(${names.sort((a, b) => b.length - a.length).map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`
  )
  return text.split(pattern).flatMap((part): RichTextNode[] => {
    const url = emote?.[part]?.url
    return url ? [createEmojiNode(part, url)] : splitByLineBreak(part)
  })
}

/** 换行拆成 lineBreak 节点，原实现是把 `\n` 换成 `<br>` 字符串 */
const splitByLineBreak = (text: string): RichTextNode[] => {
  if (!text) return []
  return text.split(/(\r?\n)/).flatMap((part): RichTextNode[] =>
    part === '\n' || part === '\r\n' ? [createLineBreakNode()] : part ? [createTextNode(part)] : []
  )
}

/** `@昵称` → mention 节点，颜色由模板的 bilibiliMentionClassName 决定 */
const splitByMention = (nodes: RichTextNode[], members: BilibiliCommentAtMember[] | undefined): RichTextNode[] => {
  const names = (members ?? []).map(member => member.uname).filter(Boolean)
  if (names.length === 0) return nodes

  const pattern = new RegExp(
    `(${names.sort((a, b) => b.length - a.length).map(name => `@${name}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`
  )
  return nodes.flatMap((node): RichTextNode[] => {
    if (node.type !== 'text') return [node]
    return node.text.split(pattern).flatMap((part): RichTextNode[] => {
      if (!part) return []
      const member = (members ?? []).find(item => `@${item.uname}` === part)
      return member ? [createMentionNode(part, member.mid === undefined ? undefined : String(member.mid))] : [createTextNode(part)]
    })
  })
}

const buildCommentMessage = (content: BilibiliCommentContent): RichTextDocument =>
  createRichTextDocument(
    splitByMention(splitByEmote(content.message ?? '', content.emote), content.members),
    { platform: 'bilibili' }
  )

/** 评论配图，模板按数量决定单图铺满还是两张缩略图 + 「+N」 */
const buildCommentPictures = (content: BilibiliCommentContent): string[] =>
  (content.pictures ?? []).map(picture => picture?.img_src).filter((src): src is string => !!src)

/** IP 属地，接口给的是「IP属地：广东」 */
const buildCommentLocation = (reply: BilibiliCommentReply): string =>
  reply.reply_control?.location?.replace(/^IP属地[:：]?\s*/, '') || ''

/** 大会员昵称颜色。模板是 `uname` 出纯文本、颜色单独读 `unameColor`，不能把 span 拼进昵称 */
const buildUnameColor = (member: BilibiliCommentMember): string | null =>
  member.vip?.vipStatus === 1 ? (member.vip.nickname_color || '#FB7299') : null

/** 二级评论，字段是 SubCommentItem 的子集，没有置顶和回复数 */
const buildSubComment = (reply: BilibiliCommentReply, upperMid: string) => ({
  avatar: reply.member?.avatar ?? '',
  uname: reply.member?.uname ?? '',
  unameColor: buildUnameColor(reply.member),
  level: reply.member?.level_info?.current_level ?? 0,
  frame: reply.member?.pendant?.image ?? '',
  message: buildCommentMessage(reply.content ?? { message: '' }),
  pictures: buildCommentPictures(reply.content ?? { message: '' }),
  ctime: reply.ctime ?? 0,
  location: buildCommentLocation(reply),
  like: Number(reply.like ?? 0),
  isUP: !!upperMid && String(reply.mid ?? reply.member?.mid ?? '') === upperMid,
  vipstatus: reply.member?.vip?.status ?? 0
})

/**
 * B站评论数据 → `bilibili/comment` 契约的 `CommentsData`，按点赞降序。刻意不写返回类型标注，让每个 `Render('bilibili/comment', …)` 调用点拿契约校验字面量形状。
 * 契约要点：`ctime` 是秒级数字（模板 `fromUnixTime`，给文案会抛 RangeError）、`like` 是数字（模板自己换算过万）、配图是 `pictures: string[]`；评论区关闭时返回空数组，模板无守卫访问 `.length`。
 * @param commentsData 评论接口响应
 * @returns 契约形状的评论列表，按点赞降序
 */
export function bilibiliComments (commentsData: BilibiliCommentsData | undefined) {
  if (!commentsData || commentsData.code === 404) return []
  const upperMid = String(commentsData.data?.upper?.mid ?? '')

  return (commentsData.data?.replies ?? [])
    .filter((reply): reply is BilibiliCommentReply => !!reply)
    .map(reply => {
      const content = reply.content ?? { message: '' }
      const subReplies = (reply.replies ?? []).filter((item): item is BilibiliCommentReply => !!item)

      return {
        avatar: reply.member?.avatar ?? '',
        uname: reply.member?.uname ?? '',
        unameColor: buildUnameColor(reply.member),
        level: reply.member?.level_info?.current_level ?? 0,
        frame: reply.member?.pendant?.image ?? '',
        message: buildCommentMessage(content),
        pictures: buildCommentPictures(content),
        vipstatus: reply.member?.vip?.status ?? 0,
        ctime: reply.ctime ?? 0,
        location: buildCommentLocation(reply),
        replylength: Number(reply.rcount ?? 0),
        like: Number(reply.like ?? 0),
        isTop: reply.reply_control?.is_up_top === true,
        isUP: !!upperMid && String(reply.mid ?? reply.member?.mid ?? '') === upperMid,
        replies: subReplies.map(item => buildSubComment(item, upperMid))
      }
    })
    .sort((a, b) => b.like - a.like)
}

/**
 * 动态类型 → 评论区 type。
 *
 * 写成 `as const` 的元组数组而不是 `Record<string, string[]>`：amagi 把评论接口的
 * `type` 收窄成了字面量联合，只有字面量类型的返回值才传得进去，而 `Record` + `parseInt`
 * 只能得到 `number`。将来 amagi 再去掉某个取值，报错会落在调用点而不是运行时 400。
 */
const COMMENT_AREA_TYPES = [
  [1, ['DYNAMIC_TYPE_AV', 'DYNAMIC_TYPE_PGC', 'DYNAMIC_TYPE_UGC_SEASON']],
  [11, ['DYNAMIC_TYPE_DRAW']],
  [12, ['DYNAMIC_TYPE_ARTICLE']],
  [17, ['DYNAMIC_TYPE_LIVE_RCMD', 'DYNAMIC_TYPE_FORWARD', 'DYNAMIC_TYPE_WORD', 'DYNAMIC_TYPE_COMMON_SQUARE']],
  [19, ['DYNAMIC_TYPE_MEDIALIST']]
] as const

/**
 * @param type - 动态类型字符串
 * @returns 评论接口要的 type 参数；未知类型按视频（1）兜底
 */
export function mapping_table (type: string): 1 | 11 | 12 | 17 | 19 {
  for (const [areaType, dynamicTypes] of COMMENT_AREA_TYPES) {
    // 用 some 而不是 includes：readonly 字面量元组的 includes 只收同为字面量的实参
    if (dynamicTypes.some(item => item === type)) return areaType
  }
  return 1
}

/**
 * @param dynamicINFO - 动态详情响应
 * @returns 评论区 oid：纯文 / 转发动态用动态自身的 id_str，其余优先 basic 里的 comment_id_str、rid_str
 */
export const oid = (dynamicINFO: DynamicOidData): string => {
  switch (dynamicINFO.data.item.type) {
    case 'DYNAMIC_TYPE_WORD':
    case 'DYNAMIC_TYPE_FORWARD': {
      return dynamicINFO.data.item.id_str
    }
    default: {
      return dynamicINFO.data.item.basic?.comment_id_str ||
        dynamicINFO.data.item.basic?.rid_str ||
        dynamicINFO.data.item.id_str
    }
  }
}
