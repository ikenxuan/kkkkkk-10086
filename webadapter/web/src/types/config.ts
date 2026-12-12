/**
 * 配置类型定义（直接复用后端共享契约 src/types/webui.ts）
 */
import type {
  WebAmagiView,
  WebAppView,
  WebConfigLocalSection,
  WebConfigMeta,
  WebConfigView,
  WebCookiesView,
  WebProxyView,
  WebPushlistView
} from '@/types/webui'

export type ConfigType = WebConfigView
export type CookiesConfig = WebCookiesView
export type RequestProxyConfig = WebProxyView
export type AmagiConfig = WebAmagiView
export type AppConfig = WebAppView
export type PushlistConfig = WebPushlistView
export type ConfigMeta = WebConfigMeta
export type ConfigLocalSection = WebConfigLocalSection
export type DouyinConfig = WebConfigView['douyin']
export type BilibiliConfig = WebConfigView['bilibili']
export type KuaishouConfig = WebConfigView['kuaishou']
export type XiaohongshuConfig = WebConfigView['xiaohongshu']
export type DouyinPushItem = WebPushlistView['douyin'][number]
export type BilibiliPushItem = WebPushlistView['bilibili'][number]
