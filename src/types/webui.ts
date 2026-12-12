import type {
  AmbientCoverConfig,
  BilibiliConfig,
  BilibiliPushItem,
  ConfigName,
  DouyinConfig,
  DouyinPushItem,
  KuaishouConfig,
  UpdateNotifyChannel,
  XiaohongshuConfig
} from '@/types/config'

/** WebUI 视图里的代理配置：port 在视图层转成数字，写回 request.yaml 时再转回字符串 */
export interface WebProxyView {
  switch: boolean
  host: string
  port: number
  protocol: 'http' | 'https'
  auth?: {
    username: string
    password: string
  }
}

/** WebUI 视图里的四平台 Cookie 明文投影，不含 bilibiliRefreshToken */
export interface WebCookiesView {
  bilibili: string
  douyin: string
  kuaishou: string
  xiaohongshu: string
}

/** WebUI 视图里的 amagi 模块 */
export interface WebAmagiView {
  timeout: number
  'User-Agent': string
  proxy?: WebProxyView
  cookies: WebCookiesView
  APIServer: boolean
  APIServerMount: boolean
  APIServerPort: number
}

/** WebUI 视图里的 app 模块（含 upload.yaml 搬域的 13 项，不含 APIServerAuthKey） */
export interface WebAppView {
  /** 上游 app.videoTool 对应本仓 app.defaulttool */
  videoTool: boolean
  priority: number
  removeCache: boolean
  renderScale: number
  Theme: number
  ambientCover: AmbientCoverConfig
  RenderWaitTime: number
  UpdateNotifyChannels: UpdateNotifyChannel[]
  EmojiReply: boolean
  parseTip: boolean
  fakeForward: boolean
  errorLogSendTo: string[]
  multiPageRender: boolean
  multiPageHeight: number
  livePhotoSystem: 'google' | 'xiaomi' | 'oppo' | 'huawei_honor'
  livePhotoMode: 'video_and_livephoto' | 'video_only' | 'livephoto_only'
  qrLoginAddrType: 'lan' | 'external'
  qrLoginExternalAddr: string
  videoSendMode: 'file' | 'base64' | 'url'
  usefilelimit: boolean
  filelimit: number
  compress: boolean
  compresstrigger: number
  compressvalue: number
  usegroupfile: boolean
  groupfilevalue: number
  imageSendMode: 'url' | 'file' | 'base64'
  downloadThrottle: boolean
  downloadMaxSpeed: number
  downloadAutoReduce: boolean
  downloadMinSpeed: number
}

/** WebUI 视图里的 pushlist 模块，null 统一规范为 [] */
export interface WebPushlistView {
  douyin: DouyinPushItem[]
  bilibili: BilibiliPushItem[]
}

/** 本仓独有配置分节，按 yaml 文件名分组 */
export type WebConfigLocalSection = Partial<Record<ConfigName, Record<string, unknown>>>

/** WebUI 视图元信息 */
export interface WebConfigMeta {
  version: string
  channel: string
  authKeySet: boolean
}

/** GET 配置视图的完整返回体 */
export interface WebConfigView {
  amagi: WebAmagiView
  app: WebAppView
  douyin: DouyinConfig
  bilibili: BilibiliConfig
  kuaishou: KuaishouConfig
  xiaohongshu: XiaohongshuConfig
  pushlist: WebPushlistView
  local: WebConfigLocalSection
  meta: WebConfigMeta
}

/** 前端按叶 PATCH 发来的一条改动 */
export interface ConfigChange {
  path: string[]
  value: unknown
}

/** 单条路径的校验失败信息 */
export interface ConfigPatchError {
  path: string[]
  message: string
}

/** 单个配置文件的写盘结果 */
export interface ConfigPatchFileResult {
  file: ConfigName
  success: boolean
  message?: string
}

/** PATCH 全部写盘成功响应 */
export interface ConfigPatchSuccessResponse {
  ok: true
  config: WebConfigView
  results: ConfigPatchFileResult[]
}

/** PATCH 校验失败响应（对应 400，整批不写） */
export interface ConfigPatchValidationErrorResponse {
  ok: false
  status: 400
  message: string
  errors: ConfigPatchError[]
}

/** PATCH 跨文件部分写盘失败响应 */
export interface ConfigPatchPartialFailureResponse {
  ok: false
  status: 207
  message: string
  config: WebConfigView
  results: ConfigPatchFileResult[]
}

/** PATCH 响应联合类型 */
export type ConfigPatchResponse = ConfigPatchSuccessResponse | ConfigPatchValidationErrorResponse | ConfigPatchPartialFailureResponse

/** WebUI 推送目标里的 Bot 摘要信息 */
export interface BotInfo {
  id: string
  name: string
  avatar: string
  isOnline: boolean
}

/** WebUI 推送目标里的群聊摘要信息 */
export interface GroupBriefInfo {
  id: string
  name: string
  avatar: string
}

/** WebUI 推送目标批量解析结果 */
export interface GroupMappingInfo {
  groupId: string
  botId: string
  groupName: string
  groupAvatar: string
  botName: string
  botAvatar: string
  isOnline: boolean
}
