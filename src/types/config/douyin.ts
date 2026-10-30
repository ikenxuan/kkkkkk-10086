import type { DanmakuFontSize, PermissionValue, VerticalMode, VideoCodec, VideoQuality } from '@/types/platform'

export interface DouyinPushConfig {
  switch?: boolean
  /** 谁可以设置推送：all 所有人，admin 管理员，master 主人，group.owner 群主，group.admin 群管理员 */
  permission?: string
  cron?: string
  parsedynamic?: boolean
  log?: boolean
  /** 分享链接二维码类型：web 跳转抖音网页，download 视频下载直链 */
  shareType?: 'web' | 'download'
  /** 推送解析时的画质偏好，可选值同 videoQuality */
  pushVideoQuality?: VideoQuality
  /** 推送解析时的视频体积上限，单位 MB，仅 pushVideoQuality 为 adapt 时生效 */
  pushMaxAutoVideoSize?: number
}

/**
 * 抖音直播录制配置。
 *
 * `quality` 是 flv 拉流地址的档位键，不是本仓自己定义的枚举 —— 抖音随时可能多出新档位，
 * 收成联合类型会让「上游给了新档、用户想用」变成改代码才能解决的事。
 * 填了不存在或没转码的档位不会失败，`pickDouyinLiveStream` 会自动往下试其它档。
 */
export interface DouyinLiveConfig {
  /** 单次录制的最长时长，秒。透传给 `recordLiveStream` 时换算成毫秒 */
  maxDuration?: number
  /** 录制画质偏好，flv 档位键（`FULL_HD1` / `HD1` / `SD1` / `SD2` …），只影响尝试顺序 */
  quality?: string
}

export interface DouyinConfig {
  douyintool?: boolean
  switch?: boolean
  /** 解析可选项：tip 提示信息、comment 评论图、video 视频、music 背景音乐、image 图集、live 直播；中文旧值读取时归一化成英文 */
  douyinTip?: Array<'tip' | 'comment' | 'video' | 'music' | 'image' | 'live' | '提示信息' | '评论图' | '视频' | '背景音乐' | '图集' | '直播'>
  sendContent?: Array<'info' | 'comment' | 'video' | 'live'>
  /** 评论数量，范围 1~无限条 */
  numcomments?: number
  numcomment?: number
  subCommentLimit?: number
  subCommentDepth?: number
  commentImageCollection?: boolean
  liveImageMergeMode?: 'continuous' | 'independent'
  textMode?: boolean
  realCommentCount?: boolean
  sendHDrecord?: boolean
  autoResolution?: boolean
  videoQuality?: VideoQuality
  /** 自动画质模式下的视频体积上限，单位 MB，仅 videoQuality 为 adapt 时生效；0 表示不设限，只受 upload.filelimit 约束 */
  maxAutoVideoSize?: number
  /** 谁可以触发扫码登录；没配或认不出时只许主人 */
  loginPerm?: PermissionValue
  videoInfoMode?: 'text' | 'image'
  displayContent?: Array<'cover' | 'title' | 'author' | 'stats'>
  burnDanmaku?: boolean
  /** 弹幕显示区域，可选值：0.25、0.5、0.75、1 */
  danmakuArea?: number
  danmakuFontSize?: DanmakuFontSize
  /** 弹幕透明度，范围 0~100 */
  danmakuOpacity?: number
  verticalMode?: VerticalMode
  videoCodec?: VideoCodec
  /**
   * 下载前实测候选地址的速度，挑快的用。默认开。
   *
   * 抖音一条 `bit_rate` 的 `url_list` 恒给 3 个**不同**主机，加 snssdk 兜底共 4 个，
   * 所以按主机名缓存的测速在这里真有排序空间。见 `module/utils/Network/CdnProbe.ts`。
   */
  douyinCdnProbe?: boolean
  /** 直播解析时另发一条拉流地址清单的转发消息。与 {@link DouyinLiveConfig} 的录制无关 */
  liveStreamForward?: boolean
  /** 直播录制参数，见 {@link DouyinLiveConfig} */
  live?: DouyinLiveConfig
  push?: DouyinPushConfig
}
