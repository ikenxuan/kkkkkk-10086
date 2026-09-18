import {
  buildPlatformRoutePattern,
  SUPPORTED_PLATFORM_REGISTRY
} from '@/module/platform/supported-links'

/**
 * 域名只认注册表这一份真相。手写第二份的下场是口径分叉：注册表增删域名（如 xhslink.cn）
 * 时这里会静默漏判，而下面两个消费者都拿它当「这条消息要不要走小红书解析」的门。
 */
export const XIAOHONGSHU_LINK_PATTERN = buildPlatformRoutePattern(
  // 缺项属于源码错误，非空断言好过留个空 hosts —— 空 hosts 生成的 `(?:)` 命中一切文本，会把每条消息判成小红书链接
  SUPPORTED_PLATFORM_REGISTRY.find(item => item.platform === 'xiaohongshu')!
)

/** 判断文本是否包含小红书链接。 */
export const isXiaohongshuLink = (value: string): boolean => XIAOHONGSHU_LINK_PATTERN.test(value)

/** 构造可安全放入二维码的笔记分享链接。 */
export const buildXiaohongshuShareUrl = (noteId: string, xsecToken?: string): string => {
  const url = new URL(`https://www.xiaohongshu.com/discovery/item/${encodeURIComponent(noteId)}`)
  // source / xhsshare 只是来源打点，可有可无；但 xsec_source 是和 xsec_token 成对校验的：
  // 小红书对「带 token 却不带 xsec_source」的链接经常判成失效，扫码落到「笔记不可见/请登录」。
  // 所以四个参数照抄上游的官方 pc 分享形态，缺一不可，顺序也保持一致。
  url.searchParams.set('source', 'webshare')
  url.searchParams.set('xhsshare', 'pc_web')
  if (xsecToken) url.searchParams.set('xsec_token', xsecToken)
  url.searchParams.set('xsec_source', 'pc_share')
  return url.toString()
}
