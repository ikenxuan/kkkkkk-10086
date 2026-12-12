import { describe, expectTypeOf, it } from 'vitest'
import type { RichTextDocument, RichTextEmojiDefinition, RichTextInlineStyle } from '@kkk/richtext'
import type { bilibiliComments } from '@/module/platform/bilibili/parse/comments'
import type { buildBilibiliArticleRichText, formatBilibiliVideoDescRichText } from '@/module/platform/bilibili/shared/dynamic-text'
import type {
  ApiEnvelope,
  ArticleContent,
  ArticleContentResponse,
  ArticleData,
  ArticleInfoResponse,
  BilibiliArticleContent,
  BilibiliArticleInfo,
  BilibiliArticleCategoryInput,
  BilibiliArticleOpus,
  BilibiliArticleOpusParagraph,
  BilibiliArticleOpusPic,
  BilibiliArticleOpusTextNode,
  BilibiliArticleOpusWord,
  BilibiliArticleOpusWordStyle,
  BilibiliCommentAtMember,
  BilibiliCommentContent,
  BilibiliCommentEmote,
  BilibiliCommentMember,
  BilibiliCommentReply,
  BilibiliCommentsData,
  BilibiliDescV2Item,
  BilibiliVideoInfo,
  CommentsPayload as BilibiliCommentsPayload,
  CommentsResponse,
  VideoInfoData,
  VideoInfoResponse
} from '@/module/platform/bilibili/types'
import type { douyinComments, DouyinCommentResult } from '@/module/platform/douyin/parse/comments'
import type {
  CommentsPayload as DouyinRootCommentsPayload,
  DanmakuList,
  DanmakuResponse,
  DouyinCommentsPayload,
  DouyinDanmakuElem,
  DouyinDetailData,
  DouyinLiveInfo,
  DouyinLiveItem,
  DouyinLivePayload,
  DouyinRoomData,
  RawDouyinComment
} from '@/module/platform/douyin/types'
import type { RawTextExtra } from '@/module/utils/template-contracts/index'

// 期望冻结自迁移前工作树，不反向引用待迁 DTO，否则两边会一起漂移。
interface ExpectedBilibiliCommentEmote {
  url: string
}

/** pendant、level_info 与 vip 是公开输入的必填字段，不能因实现有兜底就放宽。 */
interface ExpectedBilibiliCommentMember {
  mid?: string | number
  uname: string
  avatar: string
  pendant: { image: string }
  level_info: { current_level: number }
  vip: {
    /** 昵称颜色读取 vipStatus，不能与 status 合并。 */
    vipStatus?: number
    status: number
    nickname_color?: string
  }
}

interface ExpectedBilibiliCommentAtMember {
  mid?: string | number
  uname: string
}

interface ExpectedBilibiliCommentContent {
  message: string
  emote?: Record<string, ExpectedBilibiliCommentEmote>
  pictures?: Array<{ img_src: string }>
  members?: ExpectedBilibiliCommentAtMember[]
}

/** 子评论的递归与 null 均来自接口，不能收成单层非空列表。 */
interface ExpectedBilibiliCommentReply {
  mid?: string | number
  ctime: number
  content: ExpectedBilibiliCommentContent
  member: ExpectedBilibiliCommentMember
  like: number
  rcount: number
  reply_control?: { location?: string, is_up_top?: boolean }
  /** 二级评论，接口最多带回三条。 */
  replies?: ExpectedBilibiliCommentReply[] | null
}

/** 内部 code/data 也是输入契约，外层 API 信封不能替代它们。 */
interface ExpectedBilibiliCommentsData {
  code?: number
  data: {
    replies: ExpectedBilibiliCommentReply[]
    /** UP 主标识不能从评论列表推导掉。 */
    upper?: { mid?: string | number }
  }
}

/** 简介节点字段可以缺失，不能按渲染后的节点收紧。 */
interface ExpectedBilibiliDescV2Item {
  type?: number
  raw_text?: string
}

/** viewinfo 给对象，旧调用也允许裸字符串，两种输入都要保留。 */
type ExpectedBilibiliArticleCategoryInput = { id?: number | string, name?: string, parent_id?: number | string } | string

interface ExpectedRichTextInlineStyle {
  /** 粗体 */
  bold?: boolean
  /** 斜体 */
  italic?: boolean
  /** 删除线 */
  strike?: boolean
  /** CSS color 值 */
  color?: string
  /** 超链接地址 */
  link?: string
  /** CSS font-size 值 */
  fontSize?: string
}

/** 冻结核心样式的完整字段，避免继承边被替成更窄的局部声明。 */
/** opus 样式还允许平台的 list/header，不能只留下核心样式。 */
interface ExpectedBilibiliArticleOpusWordStyle extends ExpectedRichTextInlineStyle {
  list?: string | number | boolean
  header?: number | boolean
}

/** 未知字段通过索引签名透传，不能只保留当前读取的属性。 */
interface ExpectedBilibiliArticleOpusWord {
  words?: string
  style?: ExpectedBilibiliArticleOpusWordStyle
  color?: string
  dark_color?: string
  font_size?: number | string
  font_level?: string
  [key: string]: unknown
}

interface ExpectedBilibiliArticleOpusTextNode {
  node_type?: number
  word?: ExpectedBilibiliArticleOpusWord
  /** node_type 为 4 时的站内图文高亮链接。 */
  link?: {
    show_text?: string
    link?: string
  }
  [key: string]: unknown
}

interface ExpectedBilibiliArticleOpusPic {
  url?: string
  alt?: string
  comment?: string
  [key: string]: unknown
}

interface ExpectedBilibiliArticleOpusParagraph {
  para_type?: number
  pic?: { pics?: ExpectedBilibiliArticleOpusPic[] }
  link_card?: {
    default_text?: string
    card?: {
      link?: string
      show_text?: string
      link_type?: string | number
      biz_id?: unknown
      content_card?: unknown
    }
  }
  code?: { content?: string, lang?: string }
  text?: { nodes?: ExpectedBilibiliArticleOpusTextNode[] }
  format?: { heading_type?: number }
  [key: string]: unknown
}

interface ExpectedBilibiliArticleOpus {
  content?: { paragraphs?: ExpectedBilibiliArticleOpusParagraph[] }
  [key: string]: unknown
}

interface ExpectedRawTextExtra {
  start?: number
  end?: number
  sec_uid?: string
  search_text?: string
  search_query_id?: string
}

interface ExpectedRawDouyinComment {
  cid?: string
  aweme_id?: string
  user: { nickname?: string, avatar_thumb?: { url_list?: string[] } }
  text: string
  ip_label?: string
  create_time: number
  label_type?: number
  label_text?: string
  sticker?: { animate_url?: { url_list?: string[] } }
  digg_count: number
  image_list?: Array<{ origin_url?: { url_list?: string[] }, live_video?: unknown }>
  label_list?: Array<{ text?: string }>
  text_extra?: ExpectedRawTextExtra[]
  reply_comment_total?: number
  reply_to_reply_id?: string
  reply_to_username?: string
  is_author_digged?: boolean
}

/** 评论关闭返回 null，不等于省略 comments 或拆掉 data。 */
interface ExpectedDouyinCommentsPayload {
  data: { comments: ExpectedRawDouyinComment[] | null }
}

/** 输入时间是毫秒，不能沿用其它弹幕接口的字段和单位。 */
interface ExpectedDouyinDanmakuElem {
  /** 弹幕 ID */
  danmaku_id: string
  /** 出现时间，毫秒 */
  offset_time: number
  /** 弹幕原文 */
  text: string
  /** 平台侧的弹幕类型 */
  danmaku_type?: number
  /** 点赞数 */
  digg_count?: number
}

/** amagi 的 Datum/Room 形状不同，房间项必须保留两边会用到的流描述。 */
interface ExpectedDouyinLiveItem {
  cover?: { url_list?: string[] }
  has_commerce_goods?: boolean
  id_str?: string
  like_count?: number
  owner?: { web_rid?: string }
  room_view_stats?: { display_value?: number | string }
  stats?: {
    like_count?: number
    total_user_str?: number | string
    user_count_str?: number | string
  }
  stream_url?: {
    default_resolution?: string
    extra?: { height?: number, width?: number }
    /** 不直取 amagi 的 DatumStreamurl：画质名挂在另一种流描述上，收窄会吞掉兜底分支。 */
    flv_pull_url?: Record<string, string>
    /** 单条 hls 地址与 hls_pull_url_map 是同一份流的两种给法。 */
    hls_pull_url?: string
    /** 档位名与 flv_pull_url 对齐。 */
    hls_pull_url_map?: Record<string, string>
    /** SDK 描述虽未解析，也不能被窄接口丢掉。 */
    live_core_sdk_data?: Record<string, unknown>
    resolution_name?: Record<string, string>
  }
  title?: string
  user_count_str?: number | string
}

/** 用户主页 room_data 反序列化后仍允许缺少 owner。 */
interface ExpectedDouyinRoomData {
  owner?: { web_rid?: string }
}

interface ExpectedApiEnvelope<T> {
  code?: number | string
  message?: string
  data: T
}

interface ExpectedVideoPage {
  cid: number
  duration: number
}

interface ExpectedVideoOwner {
  mid: number | string
  name: string
  face: string
  [key: string]: unknown
}

interface ExpectedVideoStat {
  coin: number
  like: number
  share: number
  view: number
  favorite: number
  danmaku: number
  reply: number
  /** 接口可能缺这些字段，模板兜底不能把它们改成必填。 */
  aid?: number
  now_rank?: number
  his_rank?: number
  dislike?: number
  evaluation?: string
  vt?: number
  [key: string]: unknown
}

interface ExpectedVideoInfoData {
  aid: number
  bvid: string
  cid: number
  duration: number
  pages: ExpectedVideoPage[]
  owner: ExpectedVideoOwner
  pic: string
  title: string
  stat: ExpectedVideoStat
  desc: string
  desc_v2?: ExpectedBilibiliDescV2Item[] | undefined
  ctime: number
}

interface ExpectedBilibiliVideoInfo {
  aid: number
  bvid: string
  cid: number
  ctime: number
  desc: string
  /** 结构化简介缺失时回落到 desc。 */
  desc_v2?: ExpectedBilibiliDescV2Item[]
  /** 分 P 列表只读取长度，元素仍保持 unknown。 */
  pages?: unknown[]
  pic: string
  redirect_url?: string
  title: string
  owner: { face: string, name: string }
  stat: { coin: number, like: number, reply: number, share: number, view: number }
}

interface ExpectedArticleStats {
  view?: number
  like?: number
  favorite?: number
  reply?: number
  dynamic?: number
  share?: number
  coin?: number
}

interface ExpectedArticleData {
  title?: string
  summary?: string
  banner_url?: string
  image_urls?: string[]
  categories?: ExpectedBilibiliArticleCategoryInput[]
  words?: number
  stats?: ExpectedArticleStats
}

interface ExpectedBilibiliArticleInfo {
  banner_url?: string
  categories?: ExpectedBilibiliArticleCategoryInput[]
  image_urls?: string[]
  summary?: string
  title?: string
  words?: number
  stats?: {
    dynamic?: number
    favorite?: number
    like?: number
    reply?: number
    share?: number
    view?: number
    coin?: number
  }
}

type ExpectedArticleContent = {
  opus?: ExpectedBilibiliArticleOpus
  content?: string
  dyn_id_str?: string
  id?: number | string
}

type ExpectedBilibiliArticleContent = {
  opus?: ExpectedBilibiliArticleOpus | null | undefined
  content?: string
  dyn_id_str?: string
  id?: string | number
}

type ExpectedDanmakuList = readonly ExpectedDouyinDanmakuElem[]

interface ExpectedDanmakuResponse {
  data?: { danmaku_list?: ExpectedDanmakuList }
  danmaku_list?: ExpectedDanmakuList
}

interface ExpectedDouyinLiveInfo {
  data?: {
    data?: ExpectedDouyinLiveItem[] | ExpectedDouyinLivePayload
    partition_road_map?: { partition?: { title?: string } }
  }
}

interface ExpectedDouyinLivePayload {
  data?: ExpectedDouyinLiveItem[]
  partition_road_map?: { partition?: { title?: string } }
}

interface ExpectedDouyinAvatar {
  uri?: string
  url_list?: string[]
}

interface ExpectedPushDouyinUser {
  sec_uid?: string
  unique_id?: string
  short_id?: string
  nickname?: string
  avatar_larger?: ExpectedDouyinAvatar
  follower_count?: number
  total_favorited?: number
  following_count?: number
  live_status?: number
  room_data?: string
  room_id_str?: string
}

interface ExpectedDouyinProfileUser extends ExpectedPushDouyinUser {
  nickname: string
  avatar_larger: ExpectedDouyinAvatar
  /** 注销/封禁状态不能只留下 user_deleted。 */
  special_state_info?: { special_state?: number, title?: string }
  user_deleted?: boolean
}

interface ExpectedDouyinProfileResponse {
  data: { user: ExpectedDouyinProfileUser }
}

interface ExpectedDouyinVideoAddress {
  uri?: string
  url_list?: string[]
}

interface ExpectedDouyinBitRate {
  format?: string
  gear_name?: string
  HDR_bit?: string
  HDR_type?: string
  video_extra?: string
  /** 挑源按体积排序，不能丢掉 data_size。 */
  play_addr: ExpectedDouyinVideoAddress & { data_size: number }
}

interface ExpectedPushDouyinMusic {
  play_url?: { uri?: string }
  /** 原曲信息由平台以 JSON 字符串下发。 */
  extra?: string
}

interface ExpectedDouyinLiveImageVideo {
  play_addr_h264?: { uri?: string, url_list?: string[] }
  play_addr?: { uri?: string, url_list?: string[] }
}

/** 图集项仍同时允许静态图与 Live Photo 描述。 */
interface ExpectedPushDouyinLiveImageItem {
  clip_type?: number
  url_list?: string[]
  video?: ExpectedDouyinLiveImageVideo
}

interface ExpectedPushDouyinAweme {
  aweme_id: string
  create_time: number
  is_top?: number
  author?: ExpectedPushDouyinUser
  share_url?: string
  desc?: string
  statistics?: {
    digg_count?: number
    comment_count?: number
    share_count?: number
    collect_count?: number
  }
  video?: {
    play_addr?: ExpectedDouyinVideoAddress
    play_addr_h264?: ExpectedDouyinVideoAddress
    bit_rate?: ExpectedDouyinBitRate[]
  }
  music?: ExpectedPushDouyinMusic
  images?: ExpectedPushDouyinLiveImageItem[]
}

/** 正文 text_extra 与评论的 RawTextExtra 不是同一形状。 */
interface ExpectedDouyinTextExtra {
  hashtag_name?: string
}

interface ExpectedDouyinDetailData extends Omit<ExpectedPushDouyinAweme, 'aweme_id' | 'create_time'> {
  aweme_id?: string
  create_time?: number
  user_info: ExpectedDouyinProfileResponse
  source_user_info?: ExpectedDouyinProfileResponse
  room_data?: ExpectedDouyinRoomData
  live_data?: ExpectedDouyinLiveInfo
  liveStatus?: { liveStatus: 'open' | 'close', isChanged?: boolean, isliving?: boolean }
  text_extra?: ExpectedDouyinTextExtra[]
}

interface ExpectedBilibiliSubComment {
  avatar: string
  uname: string
  unameColor: string | null
  level: number
  frame: string
  message: RichTextDocument
  pictures: string[]
  ctime: number
  location: string
  like: number
  isUP: boolean
  vipstatus: number
}

interface ExpectedBilibiliComment {
  avatar: string
  uname: string
  unameColor: string | null
  level: number
  frame: string
  message: RichTextDocument
  pictures: string[]
  vipstatus: number
  ctime: number
  location: string
  replylength: number
  like: number
  isTop: boolean
  isUP: boolean
  replies: ExpectedBilibiliSubComment[]
}

interface ExpectedExtraSearchText {
  /** 搜索文本内容 */
  search_text: string
  /** 搜索查询 ID */
  search_query_id: string
}

interface ExpectedDouyinSubComment {
  /** 创建时间戳（秒） */
  create_time: number
  /** 用户昵称 */
  nickname: string
  /** 用户头像 URL */
  userimageurl: string
  /** 评论正文富文本 */
  text: RichTextDocument
  /** 点赞数 */
  digg_count: number
  /** IP 标签 */
  ip_label: string
  /** 模板侧透传的原始 text_extra。 */
  text_extra: ExpectedRawTextExtra[]
  /** 标签文本 */
  label_text: string
  /** 评论图片 */
  image_list: string[] | null
  /** 评论图片对应的实况图标记 */
  imageLivePhotos?: boolean[]
  /** 评论 CID */
  cid: string
  /** 回复的评论 ID */
  reply_to_reply_id: string
  /** 回复的用户昵称 */
  reply_to_username: string
}

interface ExpectedDouyinComment {
  /** 楼层序号，从 1 开始。 */
  id?: number
  /** 评论 CID */
  cid?: string
  /** 作品 ID */
  aweme_id?: string
  /** 用户头像 URL */
  userimageurl: string
  /** 用户昵称 */
  nickname: string
  /** 标签类型（1 = 作者） */
  label_type?: number
  /** 状态标签 */
  status_label?: string
  /** 评论正文富文本 */
  text: RichTextDocument
  /** 评论图片 */
  commentimage?: string[]
  /** 评论图片对应的实况图标记 */
  commentImageLivePhotos?: boolean[]
  /** 贴纸 */
  sticker?: string
  /** 创建时间戳（秒） */
  create_time: number
  /** IP 标签 */
  ip_label: string
  /** 点赞数 */
  digg_count: number
  /** 搜索词 */
  search_text?: ExpectedExtraSearchText[] | null
  /** 正文里 @ 到的用户 sec_uid 列表，不是布尔值。 */
  is_At_user_id?: string[] | null
  /** 子评论 */
  replyComment?: ExpectedDouyinSubComment[]
  /** 作者是否点赞过这条评论。 */
  is_author_digged?: boolean
}

interface ExpectedDouyinCommentResult {
  CommentsData: ExpectedDouyinComment[]
  /** 收集评论区出现的图片与表情包直链。 */
  image_url: string[]
}

interface ExpectedRichTextEmojiDefinition {
  name: string
  url: string
  /** 缩放倍率，默认 1。 */
  scale?: number
}

type ExpectedBilibiliCommentsParameters = [commentsData: ExpectedBilibiliCommentsData | undefined]
type ExpectedDouyinCommentsParameters = [data: ExpectedDouyinCommentsPayload, emojidata?: ExpectedRichTextEmojiDefinition[]]
type ExpectedVideoDescParameters = [descV2?: ExpectedBilibiliDescV2Item[] | undefined, fallback?: string]
type ExpectedArticleRichTextParameters = [opus: ExpectedBilibiliArticleOpus | null | undefined, content?: string, useDarkTheme?: boolean]

/**
 * 首参允许显式 undefined，但参数位置不能被省略。
 * @param commentsData 评论接口响应
 * @returns 按点赞降序的完整评论列表
 */
type ExpectedBilibiliComments = (commentsData: ExpectedBilibiliCommentsData | undefined) => ExpectedBilibiliComment[]

/**
 * 数据参数必填，默认表情表不能变成必填参数。
 * @param data 完整的评论数据
 * @param emojidata 处理过后的 emoji 列表
 */
type ExpectedDouyinComments = (data: ExpectedDouyinCommentsPayload, emojidata?: ExpectedRichTextEmojiDefinition[]) => Promise<ExpectedDouyinCommentResult>

/**
 * 简介节点缺失与 fallback 默认值是入口契约，不由迁移后的 DTO 反推。
 * @param descV2 视频简介节点列表
 * @param fallback desc_v2 缺失时使用的纯文本简介
 */
type ExpectedVideoDesc = (descV2?: ExpectedBilibiliDescV2Item[] | undefined, fallback?: string) => RichTextDocument

/** 空 opus 与 HTML 回退仍使用同一个公开入口。 */
type ExpectedArticleRichText = (opus: ExpectedBilibiliArticleOpus | null | undefined, content?: string, useDarkTheme?: boolean) => RichTextDocument

// Vitest 的转译通过不代表类型通过；这些断言的验证入口是 typecheck:test。
describe('平台原始 API DTO 与公开入口类型契约', () => {
  it('B站六个评论 DTO 不得缺字段、放宽必填成员或改变递归和 null', () => {
    expectTypeOf<BilibiliCommentEmote>().toMatchTypeOf<ExpectedBilibiliCommentEmote>()
    expectTypeOf<ExpectedBilibiliCommentEmote>().toMatchTypeOf<BilibiliCommentEmote>()
    expectTypeOf<BilibiliCommentEmote>().toEqualTypeOf<ExpectedBilibiliCommentEmote>()
    expectTypeOf<BilibiliCommentMember>().toMatchTypeOf<ExpectedBilibiliCommentMember>()
    expectTypeOf<ExpectedBilibiliCommentMember>().toMatchTypeOf<BilibiliCommentMember>()
    expectTypeOf<BilibiliCommentMember>().toEqualTypeOf<ExpectedBilibiliCommentMember>()
    expectTypeOf<BilibiliCommentAtMember>().toMatchTypeOf<ExpectedBilibiliCommentAtMember>()
    expectTypeOf<ExpectedBilibiliCommentAtMember>().toMatchTypeOf<BilibiliCommentAtMember>()
    expectTypeOf<BilibiliCommentAtMember>().toEqualTypeOf<ExpectedBilibiliCommentAtMember>()
    expectTypeOf<BilibiliCommentContent>().toMatchTypeOf<ExpectedBilibiliCommentContent>()
    expectTypeOf<ExpectedBilibiliCommentContent>().toMatchTypeOf<BilibiliCommentContent>()
    expectTypeOf<BilibiliCommentContent>().toEqualTypeOf<ExpectedBilibiliCommentContent>()
    expectTypeOf<BilibiliCommentReply>().toMatchTypeOf<ExpectedBilibiliCommentReply>()
    expectTypeOf<ExpectedBilibiliCommentReply>().toMatchTypeOf<BilibiliCommentReply>()
    expectTypeOf<BilibiliCommentReply>().toEqualTypeOf<ExpectedBilibiliCommentReply>()
    expectTypeOf<BilibiliCommentsData>().toMatchTypeOf<ExpectedBilibiliCommentsData>()
    expectTypeOf<ExpectedBilibiliCommentsData>().toMatchTypeOf<BilibiliCommentsData>()
    expectTypeOf<BilibiliCommentsData>().toEqualTypeOf<ExpectedBilibiliCommentsData>()
  })

  it('B站八个简介与 opus DTO 不得丢继承、裸字符串、索引签名或段落分支', () => {
    expectTypeOf<RichTextInlineStyle>().toEqualTypeOf<ExpectedRichTextInlineStyle>()
    expectTypeOf<BilibiliDescV2Item>().toMatchTypeOf<ExpectedBilibiliDescV2Item>()
    expectTypeOf<ExpectedBilibiliDescV2Item>().toMatchTypeOf<BilibiliDescV2Item>()
    expectTypeOf<BilibiliDescV2Item>().toEqualTypeOf<ExpectedBilibiliDescV2Item>()
    expectTypeOf<BilibiliArticleCategoryInput>().toMatchTypeOf<ExpectedBilibiliArticleCategoryInput>()
    expectTypeOf<ExpectedBilibiliArticleCategoryInput>().toMatchTypeOf<BilibiliArticleCategoryInput>()
    expectTypeOf<BilibiliArticleCategoryInput>().toEqualTypeOf<ExpectedBilibiliArticleCategoryInput>()
    expectTypeOf<BilibiliArticleOpusWordStyle>().toMatchTypeOf<ExpectedBilibiliArticleOpusWordStyle>()
    expectTypeOf<ExpectedBilibiliArticleOpusWordStyle>().toMatchTypeOf<BilibiliArticleOpusWordStyle>()
    expectTypeOf<BilibiliArticleOpusWordStyle>().toEqualTypeOf<ExpectedBilibiliArticleOpusWordStyle>()
    expectTypeOf<BilibiliArticleOpusWord>().toMatchTypeOf<ExpectedBilibiliArticleOpusWord>()
    expectTypeOf<ExpectedBilibiliArticleOpusWord>().toMatchTypeOf<BilibiliArticleOpusWord>()
    expectTypeOf<BilibiliArticleOpusWord>().toEqualTypeOf<ExpectedBilibiliArticleOpusWord>()
    expectTypeOf<BilibiliArticleOpusTextNode>().toMatchTypeOf<ExpectedBilibiliArticleOpusTextNode>()
    expectTypeOf<ExpectedBilibiliArticleOpusTextNode>().toMatchTypeOf<BilibiliArticleOpusTextNode>()
    expectTypeOf<BilibiliArticleOpusTextNode>().toEqualTypeOf<ExpectedBilibiliArticleOpusTextNode>()
    expectTypeOf<BilibiliArticleOpusPic>().toMatchTypeOf<ExpectedBilibiliArticleOpusPic>()
    expectTypeOf<ExpectedBilibiliArticleOpusPic>().toMatchTypeOf<BilibiliArticleOpusPic>()
    expectTypeOf<BilibiliArticleOpusPic>().toEqualTypeOf<ExpectedBilibiliArticleOpusPic>()
    expectTypeOf<BilibiliArticleOpusParagraph>().toMatchTypeOf<ExpectedBilibiliArticleOpusParagraph>()
    expectTypeOf<ExpectedBilibiliArticleOpusParagraph>().toMatchTypeOf<BilibiliArticleOpusParagraph>()
    expectTypeOf<BilibiliArticleOpusParagraph>().toEqualTypeOf<ExpectedBilibiliArticleOpusParagraph>()
    expectTypeOf<BilibiliArticleOpus>().toMatchTypeOf<ExpectedBilibiliArticleOpus>()
    expectTypeOf<ExpectedBilibiliArticleOpus>().toMatchTypeOf<BilibiliArticleOpus>()
    expectTypeOf<BilibiliArticleOpus>().toEqualTypeOf<ExpectedBilibiliArticleOpus>()
  })

  it('抖音两个评论 DTO 不得丢原始 text_extra、回复字段或可空评论信封', () => {
    expectTypeOf<RawTextExtra>().toEqualTypeOf<ExpectedRawTextExtra>()
    expectTypeOf<RawDouyinComment>().toMatchTypeOf<ExpectedRawDouyinComment>()
    expectTypeOf<ExpectedRawDouyinComment>().toMatchTypeOf<RawDouyinComment>()
    expectTypeOf<RawDouyinComment>().toEqualTypeOf<ExpectedRawDouyinComment>()
    expectTypeOf<DouyinCommentsPayload>().toMatchTypeOf<ExpectedDouyinCommentsPayload>()
    expectTypeOf<ExpectedDouyinCommentsPayload>().toMatchTypeOf<DouyinCommentsPayload>()
    expectTypeOf<DouyinCommentsPayload>().toEqualTypeOf<ExpectedDouyinCommentsPayload>()
  })

  it('抖音弹幕 DTO 的五字段、可选性与毫秒字段名称不得漂移', () => {
    expectTypeOf<DouyinDanmakuElem>().toMatchTypeOf<ExpectedDouyinDanmakuElem>()
    expectTypeOf<ExpectedDouyinDanmakuElem>().toMatchTypeOf<DouyinDanmakuElem>()
    expectTypeOf<DouyinDanmakuElem>().toEqualTypeOf<ExpectedDouyinDanmakuElem>()
  })

  it('抖音两个直播 DTO 不得丢 FLV、HLS、SDK、画质名或房间 owner', () => {
    expectTypeOf<DouyinLiveItem>().toMatchTypeOf<ExpectedDouyinLiveItem>()
    expectTypeOf<ExpectedDouyinLiveItem>().toMatchTypeOf<DouyinLiveItem>()
    expectTypeOf<DouyinLiveItem>().toEqualTypeOf<ExpectedDouyinLiveItem>()
    expectTypeOf<DouyinRoomData>().toMatchTypeOf<ExpectedDouyinRoomData>()
    expectTypeOf<ExpectedDouyinRoomData>().toMatchTypeOf<DouyinRoomData>()
    expectTypeOf<DouyinRoomData>().toEqualTypeOf<ExpectedDouyinRoomData>()
  })

  it('B站评论聚合必须保留外层 API 与内部评论 data 两层信封', () => {
    expectTypeOf<ApiEnvelope<ExpectedBilibiliCommentsData>>().toEqualTypeOf<ExpectedApiEnvelope<ExpectedBilibiliCommentsData>>()
    expectTypeOf<BilibiliCommentsPayload>().toEqualTypeOf<ExpectedBilibiliCommentsData>()
    expectTypeOf<CommentsResponse>().toEqualTypeOf<ExpectedApiEnvelope<ExpectedBilibiliCommentsData>>()
    expectTypeOf<CommentsResponse['data']['data']['replies']>().toEqualTypeOf<ExpectedBilibiliCommentReply[]>()
  })

  it('B站评论入口允许显式 undefined，首参仍占必填位置且完整输出不变', () => {
    expectTypeOf<Parameters<typeof bilibiliComments>>().toEqualTypeOf<ExpectedBilibiliCommentsParameters>()
    expectTypeOf<ReturnType<typeof bilibiliComments>>().toEqualTypeOf<ExpectedBilibiliComment[]>()
    expectTypeOf<typeof bilibiliComments>().toMatchTypeOf<ExpectedBilibiliComments>()
    expectTypeOf<ExpectedBilibiliComments>().toMatchTypeOf<typeof bilibiliComments>()
    expectTypeOf<typeof bilibiliComments>().toEqualTypeOf<ExpectedBilibiliComments>()
  })

  it('B1-T08 抖音评论首参必填、表情表可省，返回 Promise 的完整评论与图片数组', () => {
    expectTypeOf<RichTextEmojiDefinition>().toEqualTypeOf<ExpectedRichTextEmojiDefinition>()
    expectTypeOf<DouyinRootCommentsPayload>().toEqualTypeOf<ExpectedDouyinCommentsPayload>()
    expectTypeOf<Parameters<typeof douyinComments>>().toEqualTypeOf<ExpectedDouyinCommentsParameters>()
    expectTypeOf<DouyinCommentResult>().toEqualTypeOf<ExpectedDouyinCommentResult>()
    expectTypeOf<ReturnType<typeof douyinComments>>().toEqualTypeOf<Promise<DouyinCommentResult>>()
    expectTypeOf<ReturnType<typeof douyinComments>>().toEqualTypeOf<Promise<ExpectedDouyinCommentResult>>()
    expectTypeOf<typeof douyinComments>().toMatchTypeOf<ExpectedDouyinComments>()
    expectTypeOf<ExpectedDouyinComments>().toMatchTypeOf<typeof douyinComments>()
    expectTypeOf<typeof douyinComments>().toEqualTypeOf<ExpectedDouyinComments>()
  })

  it('B站视频完整输入与信封不得改变，desc_v2 保留显式 undefined', () => {
    expectTypeOf<VideoInfoData>().toEqualTypeOf<ExpectedVideoInfoData>()
    expectTypeOf<VideoInfoResponse>().toEqualTypeOf<ExpectedApiEnvelope<{ data: ExpectedVideoInfoData }>>()
    expectTypeOf<BilibiliVideoInfo>().toEqualTypeOf<ExpectedBilibiliVideoInfo>()
    expectTypeOf<VideoInfoData['desc_v2']>().toEqualTypeOf<ExpectedBilibiliDescV2Item[] | undefined>()
    expectTypeOf<Parameters<typeof formatBilibiliVideoDescRichText>>().toEqualTypeOf<ExpectedVideoDescParameters>()
    expectTypeOf<typeof formatBilibiliVideoDescRichText>().toEqualTypeOf<ExpectedVideoDesc>()
  })

  it('B站专栏分类聚合不得丢裸字符串、统计字段或返回信封', () => {
    expectTypeOf<ArticleData>().toEqualTypeOf<ExpectedArticleData>()
    expectTypeOf<BilibiliArticleInfo>().toEqualTypeOf<ExpectedBilibiliArticleInfo>()
    expectTypeOf<ArticleInfoResponse>().toEqualTypeOf<ExpectedApiEnvelope<{ data: ExpectedArticleData }>>()
  })

  it('专栏窄 opus 不含 null，宽 opus 保留 null 与 undefined，不能统一两者', () => {
    expectTypeOf<ArticleContent>().toEqualTypeOf<ExpectedArticleContent>()
    expectTypeOf<BilibiliArticleContent>().toEqualTypeOf<ExpectedBilibiliArticleContent>()
    expectTypeOf<ArticleContentResponse>().toEqualTypeOf<ExpectedApiEnvelope<{ data: ExpectedArticleContent }>>()
    expectTypeOf<ArticleContent['opus']>().toEqualTypeOf<ExpectedBilibiliArticleOpus | undefined>()
    expectTypeOf<Extract<ArticleContent['opus'], null>>().toBeNever()
    expectTypeOf<BilibiliArticleContent['opus']>().toEqualTypeOf<ExpectedBilibiliArticleOpus | null | undefined>()
    expectTypeOf<Extract<BilibiliArticleContent['opus'], null | undefined>>().toEqualTypeOf<null | undefined>()
    expectTypeOf<Parameters<typeof buildBilibiliArticleRichText>>().toEqualTypeOf<ExpectedArticleRichTextParameters>()
    expectTypeOf<typeof buildBilibiliArticleRichText>().toEqualTypeOf<ExpectedArticleRichText>()
  })

  it('弹幕聚合保留 readonly 列表以及内外两个可选列表入口', () => {
    expectTypeOf<DanmakuList>().toEqualTypeOf<ExpectedDanmakuList>()
    expectTypeOf<DanmakuResponse>().toEqualTypeOf<ExpectedDanmakuResponse>()
    expectTypeOf<DanmakuResponse['danmaku_list']>().toEqualTypeOf<ExpectedDanmakuList | undefined>()
    expectTypeOf<NonNullable<DanmakuResponse['data']>['danmaku_list']>().toEqualTypeOf<ExpectedDanmakuList | undefined>()
  })

  it('直播聚合保留数组与 payload 两种形状，完整详情字段不能被直播 DTO 迁移收窄', () => {
    expectTypeOf<DouyinLiveInfo>().toEqualTypeOf<ExpectedDouyinLiveInfo>()
    expectTypeOf<DouyinLivePayload>().toEqualTypeOf<ExpectedDouyinLivePayload>()
    expectTypeOf<DouyinDetailData>().toEqualTypeOf<ExpectedDouyinDetailData>()
    expectTypeOf<DouyinDetailData['room_data']>().toEqualTypeOf<ExpectedDouyinRoomData | undefined>()
    expectTypeOf<DouyinDetailData['live_data']>().toEqualTypeOf<ExpectedDouyinLiveInfo | undefined>()
  })
})
