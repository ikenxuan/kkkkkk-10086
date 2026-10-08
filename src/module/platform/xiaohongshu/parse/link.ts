import {
  buildPlatformRoutePattern,
  SUPPORTED_PLATFORM_REGISTRY
} from '@/module/platform/supported-links'

/**
 * 域名只认注册表这一份真相。手写第二份的下场是口径分叉：注册表增删域名（如 xhslink.cn）
 * 时这里会静默漏判，而它正是「这条消息要不要走小红书解析」的门。
 */
export const XIAOHONGSHU_LINK_PATTERN = buildPlatformRoutePattern(
  // 缺项属于源码错误，非空断言好过留个空 hosts —— 空 hosts 生成的 `(?:)` 命中一切文本，会把每条消息判成小红书链接
  SUPPORTED_PLATFORM_REGISTRY.find(item => item.platform === 'xiaohongshu')!
)

/** 构造可安全放入二维码的笔记分享链接。 */
export const buildXiaohongshuShareUrl = (noteId: string, xsecToken?: string): string => {
  const url = new URL(`https://www.xiaohongshu.com/discovery/item/${encodeURIComponent(noteId)}`)
  // xsec_source 与 xsec_token 成对校验：只带 token 的链接常被判失效，扫码落到「笔记不可见/请登录」。source / xhsshare 只是来源打点，但四个参数照抄上游官方 pc 分享形态，缺一不可、顺序也一致
  url.searchParams.set('source', 'webshare')
  url.searchParams.set('xhsshare', 'pc_web')
  if (xsecToken) url.searchParams.set('xsec_token', xsecToken)
  url.searchParams.set('xsec_source', 'pc_share')
  return url.toString()
}
