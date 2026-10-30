import type { AppConfig } from './app'
import type { BilibiliConfig } from './bilibili'
import type { CookiesConfig } from './cookies'
import type { DouyinConfig } from './douyin'
import type { KuaishouConfig } from './kuaishou'
import type { PushlistConfig } from './pushlist'
import type { RequestConfig } from './request'
import type { UploadConfig } from './upload'
import type { XiaohongshuConfig } from './xiaohongshu'

export type { DanmakuFontSize, PermissionValue, VerticalMode, VideoCodec, VideoQuality } from '@/types/platform'
export type { AmbientCoverConfig, AppConfig, UpdateNotifyChannel } from './app'
export type {
  BilibiliCdnMode,
  BilibiliConfig,
  BilibiliDynamicType,
  BilibiliLiveConfig,
  BilibiliPushConfig
} from './bilibili'
export type { CookiesConfig } from './cookies'
export type { DouyinConfig, DouyinLiveConfig, DouyinPushConfig } from './douyin'
export type { KuaishouConfig } from './kuaishou'
export type { BilibiliPushItem, DouyinPushItem, PushlistConfig } from './pushlist'
export type { AmagiConfig, ProxyAuth, ProxyConfig, RequestConfig, ResolvedProxy } from './request'
export type { UploadConfig } from './upload'
export type { XiaohongshuConfig } from './xiaohongshu'

export type ConfigSource = 'config' | 'default_config'

export interface PluginConfigMap {
  app: AppConfig
  bilibili: BilibiliConfig
  cookies: CookiesConfig
  douyin: DouyinConfig
  kuaishou: KuaishouConfig
  pushlist: PushlistConfig
  request: RequestConfig
  upload: UploadConfig
  xiaohongshu: XiaohongshuConfig
}

export type ConfigName = keyof PluginConfigMap
