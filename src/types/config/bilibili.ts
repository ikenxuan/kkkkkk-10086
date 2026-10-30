import type { DanmakuFontSize, PermissionValue, VerticalMode, VideoCodec } from '@/types/platform'

/** 推送解析的动态类型：AV 视频动态，DRAW 图文动态，ARTICLE 文章动态 */
export type BilibiliDynamicType = 'DYNAMIC_TYPE_AV' | 'DYNAMIC_TYPE_DRAW' | 'DYNAMIC_TYPE_ARTICLE'

/**
 * B站直播录制配置。
 *
 * `qn` 用的是**直播**的画质编号表（10000 = 原画），和 `videoQuality` 那套稿件编号
 * 不是同一张表，也不接受稿件那边的 `0`（自动按体积挑）—— 录制前既拿不到时长
 * 也拿不到体积，没有可比的东西。
 */
export interface BilibiliLiveConfig {
  /** 单次录制的最长时长，秒。透传给 `recordLiveStream` 时换算成毫秒 */
  maxDuration?: number
  /** 录制画质编号，直播档位表（30000 杜比 / 20000 4K / 10000 原画 / 400 蓝光 …） */
  qn?: number
}

/**
 * B站 CDN 选择策略。
 *
 * - `auto`：只在接口把地址指到 PCDN 时才改写成公网镜像站（默认）
 * - `origin`：完全信接口给的地址，一个字都不改
 * - `mirror`：一律改写到公网镜像站
 *
 * 判定与改写规则见 `platform/bilibili/shared/cdn.ts`。
 */
export type BilibiliCdnMode = 'auto' | 'origin' | 'mirror'

export interface BilibiliPushConfig {
  switch?: boolean
  /** 谁可以设置推送：all 所有人，admin 管理员，master 主人，group.owner 群主，group.admin 群管理员 */
  permission?: string
  cron?: string
  parsedynamic?: boolean
  parseDynamicTypes?: BilibiliDynamicType[]
  log?: boolean
  /** 推送解析视频动态的画质编号，0 按 pushMaxAutoVideoSize 自动选，其余同 videoQuality；仅 parsedynamic 开启时生效 */
  pushVideoQuality?: number
  /** 推送解析的视频体积上限，单位 MB，仅 pushVideoQuality 为 0 且 parsedynamic 开启时生效 */
  pushMaxAutoVideoSize?: number
}

export interface BilibiliConfig {
  bilibilitool?: boolean
  switch?: boolean
  /** 解析可选项：tip 提示信息、info 简介、comment 评论图、video 视频、dynamic 动态、live 直播；中文旧值读取时归一化成英文 */
  bilibiliTip?: Array<'tip' | 'info' | 'comment' | 'video' | 'dynamic' | 'live' | '提示信息' | '简介' | '评论图' | '视频' | '动态' | '直播'>
  sendContent?: Array<'info' | 'comment' | 'video' | 'live'>
  /** 评论数量，范围 1~无限条 */
  bilibilinumcomments?: number
  numcomment?: number
  realCommentCount?: boolean
  commentImageCollection?: boolean
  videopriority?: boolean
  /** 画质编号：0 自动按体积选，6 240P，16 360P，32 480P，64 720P，74 720P60，80 1080P，112 1080P+，116 1080P60，120 4K，127 8K */
  videoQuality?: number
  /** 自动画质下的视频体积上限，单位 MB，仅 videoQuality 为 0 时生效；0 表示不设限，只受 upload.filelimit 约束 */
  maxAutoVideoSize?: number
  /** 谁可以触发扫码登录与续期；没配或认不出时只许主人 */
  loginPerm?: PermissionValue
  imageLayout?: 'vertical' | 'waterfall' | 'grid' | 'auto'
  videoInfoMode?: 'text' | 'image'
  /** 视频简介显示的内容：cover 封面、title 标题、author 作者、stats 统计信息、desc 简介；数组为空则不显示 */
  displayContent?: string[]
  showDanmakuInVideoInfo?: boolean
  burnDanmaku?: boolean
  /** 弹幕显示区域，可选值：0.25、0.5、0.75、1 */
  danmakuArea?: number
  danmakuFontSize?: DanmakuFontSize
  /** 弹幕透明度，范围 0~100 */
  danmakuOpacity?: number
  verticalMode?: VerticalMode
  videoCodec?: VideoCodec
  /**
   * CDN 选择策略。默认 `auto`。
   *
   * - `auto`：只在接口把地址指到 PCDN 时改写成公网镜像站
   * - `origin`：完全用接口给的地址
   * - `mirror`：一律改写到公网镜像站
   *
   * 改写规则与理由见 `platform/bilibili/shared/cdn.ts`。
   */
  bilibiliCdnMode?: BilibiliCdnMode
  /**
   * 下载前实测候选地址的速度，挑快的用。默认开。
   *
   * 测的是首字节延迟加一小段真实传输 —— 被限速的节点握手很快，只有拉数据才分得出来。
   * 见 `module/utils/Network/CdnProbe.ts`。
   */
  bilibiliCdnProbe?: boolean
  /** 直播解析时另发一条拉流地址清单的转发消息。关掉还省下一次 `getRoomPlayInfo` 请求 */
  liveStreamForward?: boolean
  /** 直播录制参数，见 {@link BilibiliLiveConfig} */
  live?: BilibiliLiveConfig
  push?: BilibiliPushConfig
}
