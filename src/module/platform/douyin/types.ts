/**
 * 抖音平台的类型声明。
 *
 * 解析侧（`douyin.ts`）与推送侧（`push.ts`）的接口与别名集中在这里；两边同名不同形状的，
 * push 侧统一加 `Push` 前缀区分。
 */

import type { DouyinDataType, DouyinIdData } from './getid'
import type { DouyinAweme as WorkTypeDouyinAweme, DouyinLiveImageVideo } from './work-type'
import type { DouyinFilterPushItem } from '@/module/db/douyin'
import type { Base } from '@/module/utils/host/Base'
import UploadRecord from '@/module/utils/media/UploadRecord'
import type { AmagiFetchers, BaseEvent } from '@/module/utils/primitives/types'
import type { RawTextExtra } from '@/module/utils/template-contracts'
import type { DouyinPushType } from '@/types/database'
import type { MessageEvent } from '@/types/message'
import type { AmagiMeta, DyEmojiList } from '@ikenxuan/amagi'

// ==================== 来自 douyin.ts ====================

/**
 * 抖音的「一份资源多个 CDN 地址」通用形状。
 *
 * `url_list` 声明成可选**不是**为了描述抖音文档，而是为了让类型系统承认一个事实：
 * 它是随时可能被上游删掉的接口字段。声明成必填 `string[]` 时
 * `noUncheckedIndexedAccess` 只会给 `url_list[0]` 补上 `| undefined`，
 * 却拦不住 `url_list` 整个不存在时的 `reading '0'` —— 而线上崩的正是后者。
 */
export interface UrlResource {
  uri?: string
  url_list?: string[]
}

export interface PlayAddress extends UrlResource {
  data_size: number
  /** 该码率下的实际宽高，评论图页头的「分辨率」用这两个字段 */
  width?: number
  height?: number
  url_key?: string
}

export interface DyVideo {
  FPS?: number
  format: string
  is_bytevc1?: number
  play_addr: PlayAddress
  /** 梯级名，`definition` 缺失时的兜底判据，也是 HDR 标记的所在 */
  gear_name?: string
  v_gear_id?: string
  /** 位深，HDR 档为 `'10'` */
  HDR_bit?: string
  HDR_type?: string
  /** JSON 字符串，里面的 `definition` 是官方档位名，挑清晰度的主判据 */
  video_extra?: string
}

export interface DouyinMusic {
  author?: string
  cover_hd?: UrlResource
  cover_large?: UrlResource
  cover_thumb?: UrlResource
  play_url?: UrlResource
  extra?: string
  title?: string
}

export interface DouyinLiveImageItem {
  clip_type?: number
  /** 同 `UrlResource.url_list`：接口字段，可能整个不下发 */
  url_list?: string[]
  video?: {
    play_addr_h264?: UrlResource
    play_addr?: UrlResource
  }
}

export interface DouyinUser {
  avatar_larger: UrlResource
  avatar_thumb?: UrlResource
  aweme_count?: number
  cover_and_head_image_info?: {
    profile_cover_list?: Array<{ cover_url?: UrlResource }>
  }
  custom_verify?: string
  enterprise_verify_reason?: string
  follower_count?: number
  following_count?: number
  ip_location?: string
  live_status?: number
  mplatform_followers_count?: number
  nickname?: string
  room_data?: string
  /** 直播间的内部房间号，「直播间信息数据」的 room_id 参数要用它（web_rid 是另一个号） */
  room_id_str?: string
  sec_uid?: string
  short_id?: string
  signature?: string
  total_favorited?: number
  unique_id?: string
}

export interface DouyinMusicInfo {
  author: string
  avatar_large?: UrlResource
  cover_hd: UrlResource
  id: string
  original_musician_display_name?: string
  owner_nickname: string
  play_url?: UrlResource
  sec_uid: string
  title: string
  user_count?: number
}

export interface LivePartition {
  partition?: { title?: string }
}

export interface DouyinVideo {
  animated_cover?: UrlResource
  /**
   * 码率梯级列表。
   *
   * 必须是**可选数组**，两处放宽各对应一个真实的线上形态：不设元组下限让 `[0]` 带上
   * `| undefined`（接口给过空数组），`?` 让整个字段可缺（接口把这一层整个删过）。
   * 别为了少写几个可选链收回成非空元组 `[DyVideo, ...DyVideo[]]` ——
   * `noUncheckedIndexedAccess` 对元组的 0 号位**不**补 `undefined`，`bit_rate[0].play_addr`
   * 在类型上完全合法，整条解析链上的裸下标访问会穿过 lint、4 道 typecheck 和全部单测，
   * 直到线上以 `Cannot read properties of undefined (reading '0')` 现形。
   */
  bit_rate?: DyVideo[]
  cover?: UrlResource
  cover_original_scale?: UrlResource
  duration?: number
  dynamic_cover?: UrlResource
  height?: number
  origin_cover?: UrlResource
  play_addr: PlayAddress
  play_addr_h264: PlayAddress
  play_addr_265?: PlayAddress
  ratio?: string
  width?: number
}

export interface DouyinStatistics {
  collect_count?: number
  comment_count?: number
  digg_count?: number
  recommend_count?: number
  share_count?: number
}

export interface DouyinAweme extends WorkTypeDouyinAweme {
  article_info?: WorkTypeDouyinAweme['article_info'] & { article_title?: string }
  author: DouyinUser
  aweme_id: string
  create_time: number
  desc?: string
  images?: DouyinLiveImageItem[]
  is_slides?: boolean
  is_top?: number
  item_title?: string
  music?: DouyinMusic
  preview_title: string
  /** 作品归属地区，评论图页头要显示 */
  region?: string
  share_url?: string
  statistics: DouyinStatistics
  /** 「大家都在搜」，评论图底部的相关搜索来自这里 */
  suggest_words?: {
    suggest_words?: Array<{
      scene?: string
      words?: Array<{ word?: string }>
    }>
  }
  video: DouyinVideo
}

export type DouyinResourceType = DouyinDataType

export type BaseDouyinEvent = NonNullable<ConstructorParameters<typeof Base>[0]>

/** `message_id` 取自宿主事件，用来做表情回应与语音的引用回复 */
export type DouyinEvent = BaseDouyinEvent & Pick<MessageEvent, 'message_id'>

/** 解析路径上的事件：`reply` 必填，这条路径由命令触发 */
export type DouyinRuntimeEvent = DouyinEvent & Required<Pick<BaseEvent, 'reply'>>

export type DouyinConstructorData = Omit<DouyinIdData, 'type'> & { type: string }

/** 解析支线从 DouYin 实例借走的能力，只传这几样，免得 douyin.ts 与支线模块互相 import */
export interface DouyinParseBranchIo {
  amagi: AmagiFetchers
  e: DouyinRuntimeEvent
  send: (...args: Parameters<DouyinRuntimeEvent['reply']>) => Promise<unknown>
  mkMsg: (msg: unknown, btns?: unknown[]) => unknown[]
}

export interface RawDouyinComment {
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
  text_extra?: RawTextExtra[]
  reply_comment_total?: number
  reply_to_reply_id?: string
  reply_to_username?: string
  is_author_digged?: boolean
}

/** 评论接口返回结构 */
export interface DouyinCommentsPayload {
  data: { comments: RawDouyinComment[] | null }
}

export type CommentsPayload = DouyinCommentsPayload

/** 单条抖音弹幕 */
export interface DouyinDanmakuElem {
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

export type DanmakuList = readonly DouyinDanmakuElem[]

export type UploadRecordEvent = Parameters<typeof UploadRecord>[0]

/** `douyinTip` 的值。旧配置里的中文值由 `content-guard` 归一化成这些 */
export type LegacyContent = 'tip' | 'comment' | 'video' | 'music' | 'image' | 'live'

export type ModernContent = 'info' | 'comment' | 'video' | 'live'

export interface WorkResponse {
  data: { aweme_detail: DouyinAweme }
}

export interface NullableWorkResponse {
  data: { aweme_detail: DouyinAweme | null }
}

export interface UserInfoResponse {
  data: { user: DouyinUser }
}

export interface UserVideoListResponse {
  data?: { aweme_list?: DouyinAweme[] }
  aweme_list?: DouyinAweme[]
}

export interface MusicResponse {
  data: { music_info: DouyinMusicInfo }
}

/** 合集作品列表，只声明合集支线读到的字段 */
export interface DouyinMixResponse {
  data: {
    /** 缺了按空列表走，落到「获取合集作品列表失败」而不是 TypeError */
    aweme_list?: Array<{
      aweme_id: string
      desc: string
      mix_info: {
        mix_name: string
        cover_url: { url_list: string[] }
        /** total_episode 不在 amagi 声明里（索引签名是 any），写成 unknown 逼使用方收窄 */
        statis: { current_episode: number, updated_to_episode: number, total_episode?: unknown }
      }
      author: { nickname: string, avatar_thumb: { url_list: string[] }, short_id: string, unique_id: string, follower_count: number, custom_verify: string, enterprise_verify_reason: string }
      statistics: { play_count: number, digg_count: number, collect_count: number }
      video: { duration: number, cover?: { url_list?: string[] }, origin_cover?: { url_list?: string[] } }
    }>
  }
  /** 后续页失败时 amagi 仍回成功信封、data 只有已取到的几页，失败原因挂在这里 */
  meta?: Pick<AmagiMeta, 'incomplete'>
}

export interface DanmakuResponse {
  data?: { danmaku_list?: DanmakuList }
  danmaku_list?: DanmakuList
}

export interface EmojiResponse {
  data: DyEmojiList
}

export interface LiveResponse {
  data: Record<string, unknown>
}

// ==================== 来自 push.ts ====================

/** 作品里的话题标签 */
export interface DouyinTextExtra {
  hashtag_name?: string
}

/** 作品背景音乐，取播放地址时用到的字段 */
export interface PushDouyinMusic {
  play_url?: { uri?: string }
  /** 原曲信息，抖音以 JSON 字符串下发 */
  extra?: string
}

/** 图集中的单张 Live 图，取视频地址时用到的字段 */
export interface PushDouyinLiveImageItem {
  clip_type?: number
  url_list?: string[]
  video?: DouyinLiveImageVideo
}

/** 推送路径上的事件：在 `BaseEvent` 之外还要读会话号与群名 */
export type DouyinPushEvent = BaseEvent & Pick<MessageEvent, 'group_id' | 'groupId' | 'self_id' | 'group_name' | 'msg'>

export interface PushTarget {
  groupId: string
  botId: string
}

export interface DouyinAvatar {
  uri?: string
  url_list?: string[]
}

export interface PushDouyinUser {
  sec_uid?: string
  unique_id?: string
  short_id?: string
  nickname?: string
  avatar_larger?: DouyinAvatar
  follower_count?: number
  total_favorited?: number
  following_count?: number
  live_status?: number
  room_data?: string
  room_id_str?: string
}

export interface DouyinProfileUser extends PushDouyinUser {
  nickname: string
  avatar_larger: DouyinAvatar
  /** 账号已注销/封禁时抖音返回 special_state=1，配合 user_deleted 判定 */
  special_state_info?: { special_state?: number, title?: string }
  user_deleted?: boolean
}

export interface DouyinProfileResponse {
  data: { user: DouyinProfileUser }
}

export interface DouyinSearchUser extends PushDouyinUser {
  user_info?: PushDouyinUser
}

export interface DouyinSearchCard {
  card_unique_name?: string
  user_list?: DouyinSearchUser[]
}

export interface DouyinSearchResponse {
  data?: DouyinSearchCard[] | { user_list?: DouyinSearchUser[] }
}

export interface DouyinVideoAddress {
  uri?: string
  url_list?: string[]
}

export interface DouyinBitRate {
  format?: string
  gear_name?: string
  HDR_bit?: string
  HDR_type?: string
  video_extra?: string
  /** 挑源要按体积排序，所以这一层必须带上 data_size */
  play_addr: DouyinVideoAddress & { data_size: number }
}

export interface PushDouyinAweme {
  aweme_id: string
  create_time: number
  is_top?: number
  author?: PushDouyinUser
  share_url?: string
  desc?: string
  statistics?: {
    digg_count?: number
    comment_count?: number
    share_count?: number
    collect_count?: number
  }
  video?: {
    play_addr?: DouyinVideoAddress
    play_addr_h264?: DouyinVideoAddress
    bit_rate?: DouyinBitRate[]
  }
  music?: PushDouyinMusic
  images?: PushDouyinLiveImageItem[]
}

/**
 * 直播间信息数据里的房间项，字段名与 amagi 的 `Datum` / `Room` 对齐。
 * 各调用点统一引这一份而不是各自抄一个窄接口：`like_count`、`has_commerce_goods`、`stream_url` 都是卡片要用的，抄窄了就会漏在外面。
 */
export interface DouyinLiveItem {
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
    /**
     * 档位名 -> flv 拉流地址。
     *
     * 这里**不**直接 import amagi 的 `DatumStreamurl`：那个类型把 `resolution_name`
     * 挂在 `AdditionalStreamurl` 上而不是 `DatumStreamurl` 上（d.ts:19673 vs 19401），
     * 换过去会让下面 `liveResolution()` 的画质名兜底分支变成读一个「类型上不存在」的字段，
     * 等于悄悄改掉那条兜底的含义。所以这里是纯加字段。
     */
    flv_pull_url?: Record<string, string>
    /** 单条 hls 地址，与 `hls_pull_url_map` 是同一份流的两种给法 */
    hls_pull_url?: string
    /** 档位名 -> hls 拉流地址，键集合与 `flv_pull_url` 对齐 */
    hls_pull_url_map?: Record<string, string>
    /** SDK 拉流描述，本仓暂不解析，声明出来是为了不再被窄接口丢掉 */
    live_core_sdk_data?: Record<string, unknown>
    resolution_name?: Record<string, string>
  }
  title?: string
  user_count_str?: number | string
}

/** 用户主页数据里 `room_data` 反序列化后的形状 */
export interface DouyinRoomData {
  owner?: { web_rid?: string }
}

export interface DouyinLiveInfo {
  data?: {
    data?: DouyinLiveItem[] | DouyinLivePayload
    partition_road_map?: { partition?: { title?: string } }
  }
}

export interface DouyinLivePayload {
  data?: DouyinLiveItem[]
  partition_road_map?: { partition?: { title?: string } }
}

export interface DouyinDetailData extends Omit<PushDouyinAweme, 'aweme_id' | 'create_time'> {
  aweme_id?: string
  create_time?: number
  user_info: DouyinProfileResponse
  source_user_info?: DouyinProfileResponse
  room_data?: DouyinRoomData
  live_data?: DouyinLiveInfo
  liveStatus?: { liveStatus: 'open' | 'close', isChanged?: boolean, isliving?: boolean }
  text_extra?: DouyinTextExtra[]
}

export interface DouyinWorkDetailData extends DouyinDetailData {
  aweme_id: string
  share_url: string
  desc: string
  author: PushDouyinUser & { nickname: string }
  statistics: NonNullable<PushDouyinAweme['statistics']>
  /**
   * 这个接口只服务 `push/deliver.ts` 那一处 `Detail_Data as DouyinWorkDetailData`。
   * 断言不做任何运行时检查，所以这里的可选性必须与被断言的源类型
   * `PushDouyinAweme['video']` 逐字一致 —— 收紧一格就是凭空发一张「一定有」的假保证：
   * 图文作品根本没有 `video`，写成必填时 `video.play_addr.uri` 这种裸链在四道 typecheck
   * 下全绿，线上照样 TypeError；`bit_rate` 少个 `?` 则在 `bit_rate.length` 上抛。
   */
  video?: {
    play_addr?: DouyinVideoAddress
    play_addr_h264?: DouyinVideoAddress
    bit_rate?: DouyinBitRate[]
  }
}

export interface DouyinPushItem extends DouyinFilterPushItem {
  remark: string
  sec_uid: string
  create_time: number
  targets: PushTarget[]
  pushType?: DouyinPushType
  Detail_Data: DouyinDetailData
  avatar_img: string
  living: boolean
}

export type WillBePushList = Record<string, DouyinPushItem>

export interface DouyinListResponse {
  data?: { aweme_list?: PushDouyinAweme[] }
}

/** `skipDynamic` 读取的推送项字段：数据库过滤所需字段 + 直播标记与话题标签 */
export interface DouyinSkipCheckItem extends DouyinFilterPushItem {
  Detail_Data: DouyinFilterPushItem['Detail_Data'] & {
    liveStatus?: { liveStatus: 'open' | 'close', isChanged?: boolean, isliving?: boolean }
    text_extra?: DouyinTextExtra[]
  }
}
