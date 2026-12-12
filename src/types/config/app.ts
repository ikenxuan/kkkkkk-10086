export interface AmbientCoverConfig {
  coverOpacity?: number
  overlayEdgeOpacity?: number
  overlayMiddleOpacity?: number
}

/** 更新提醒的渠道：stable 对应 master，rc 对应 preview，beta 对应 dev 源码 */
export type UpdateNotifyChannel = 'stable' | 'rc' | 'beta'

export interface AppConfig {
  videotool?: boolean
  videoTool?: boolean
  defaulttool?: boolean
  removeCache?: boolean
  cache?: {
    orphanHours?: number
    legacyHours?: number
    mediaMinutes?: number
    maxFiles?: number
    maxSizeMB?: number
    sweepMinutes?: number
    debugHours?: number
    debugMaxFiles?: number
    debugMaxSizeMB?: number
  }
  updateCheck?: boolean
  /** 额外订阅的更新渠道，当前安装的渠道不必列出 */
  UpdateNotifyChannels?: UpdateNotifyChannel[]
  priority?: number
  sendforwardmsg?: boolean
  /** 主题：0 按时间自动切换，1 浅色，2 深色，3 智能场景（根据封面） */
  Theme?: number
  /** 氛围封面配置，各项取值范围 0~1 */
  ambientCover?: AmbientCoverConfig
  /** 渲染精度，可选值 50~200，建议 100 */
  renderScale?: number
  APIServer?: boolean
  APIServerPort?: number
  APIServerMount?: boolean
  APIServerAuthKey?: string
  /** 扫码登录地址类型：lan 局域网 IP，external 外部地址 */
  qrLoginAddrType?: 'lan' | 'external'
  qrLoginExternalAddr?: string
  /** 渲染图片等待时间，单位秒，0 禁用等待 */
  RenderWaitTime?: number
  EmojiReply?: boolean
  parseTip?: boolean
  /** 同时解析任务数，范围 1~16 */
  parseConcurrency?: number
  fakeForward?: boolean
  forwardAuthorMode?: '' | 'trigger' | 'custom' | 'manager'
  forwardAuthorAccount?: number | string
  forwardAuthorNickname?: string
  /** 错误日志接收者，可选值：master、allMasters、trigger */
  errorLogSendTo?: string[]
  multiPageRender?: boolean
  multiPageHeight?: number
  livePhotoSystem?: 'google' | 'xiaomi' | 'oppo' | 'huawei_honor'
  livePhotoMode?: 'video_and_livephoto' | 'video_only' | 'livephoto_only'
  imageSendMode?: 'url' | 'file' | 'base64'
}
