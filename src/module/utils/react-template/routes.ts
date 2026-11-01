import type { ReactTemplateRoute } from './types'

/**
 * 来自 karin-plugin-kkk 的 feat-template-react 分支。
 * 这张表要显式列全并保持排序：它是旧 Yunzai 调用点与新 React 海报包之间的兼容边界。
 */
export const REACT_TEMPLATE_ROUTES = [
  'bilibili/bangumi',
  'bilibili/comment',
  'bilibili/dynamic/DYNAMIC_TYPE_ARTICLE',
  'bilibili/dynamic/DYNAMIC_TYPE_AV',
  'bilibili/dynamic/DYNAMIC_TYPE_DRAW',
  'bilibili/dynamic/DYNAMIC_TYPE_FORWARD',
  'bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD',
  'bilibili/dynamic/DYNAMIC_TYPE_WORD',
  'bilibili/qrcodeImg',
  'bilibili/userlist',
  'bilibili/videoInfo',
  'douyin/article-work',
  'douyin/comment',
  'douyin/dynamic',
  'douyin/favorite-list',
  'douyin/image-work',
  'douyin/live',
  'douyin/mix',
  'douyin/musicinfo',
  'douyin/qrcodeImg',
  'douyin/recommend-list',
  'douyin/user_profile',
  'douyin/userlist',
  'douyin/video-work',
  'kuaishou/comment',
  'kuaishou/qrcodeImg',
  'other/changelog',
  'other/handlerError',
  'other/help',
  'other/live-photo-tip',
  'other/qrlogin',
  'other/runtime',
  'other/settings',
  'other/updateHelp',
  'other/verifyQr',
  'other/version_warning',
  'statistics/global',
  'statistics/group',
  'xiaohongshu/comment',
  'xiaohongshu/noteInfo',
  'xiaohongshu/qrcodeImg'
] as const

const routeSet = new Set<string>(REACT_TEMPLATE_ROUTES)

/**
 * 解析调用方传来的路径，不允许目录穿越。
 *
 * 只认路由真名，不设别名表：别名会让 `Render()` 的报错里出现调用方源码中不存在的
 * 路由名（报的是解析后的名字），排查时非常误导人。
 */
export const resolveReactTemplateRoute = (value: string): ReactTemplateRoute | undefined => {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized || normalized.split('/').some(segment => segment === '..' || segment === '.')) return undefined
  return routeSet.has(normalized) ? normalized as ReactTemplateRoute : undefined
}
