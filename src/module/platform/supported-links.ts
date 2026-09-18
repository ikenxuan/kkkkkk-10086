import Config from '@/module/utils/Config'
import { getConfigValue } from '@/module/utils/app-config'
import type { MessageContent, MessageElement } from '@/types/message'

export type SupportedPlatform = 'douyin' | 'bilibili' | 'kuaishou' | 'xiaohongshu'

export interface SupportedLink {
  platform: SupportedPlatform
  link: string
}

export interface SupportedPlatformRegistration {
  platform: SupportedPlatform
  hosts: readonly string[]
  /**
   * 不是 host、但也该把消息放进解析入口的形状（见 buildPlatformRoutePattern）。
   * 这里只登记「整条消息里没有任何 URL」的那些分享形态，链接形状一律靠 hosts 覆盖。
   */
  routeHints?: readonly RegExp[]
  isEnabled: () => boolean
}

type SupportedLinkEvent = {
  msg?: unknown
  raw_message?: unknown
  message?: MessageContent
}

const isVideoToolEnabled = (): boolean =>
  getConfigValue(Config.app?.videoTool, Config.app?.videotool) !== false

const isEnabled = (value: boolean | undefined, fallback?: boolean): boolean =>
  isVideoToolEnabled() && getConfigValue(value, fallback) !== false

export const SUPPORTED_PLATFORM_REGISTRY: readonly SupportedPlatformRegistration[] = [
  {
    platform: 'douyin',
    hosts: ['douyin.com', 'iesdouyin.com', 'webcast.amemv.com', 'aweme.snssdk.com'],
    isEnabled: () => isEnabled(Config.douyin?.switch, Config.douyin?.douyintool)
  },
  {
    platform: 'bilibili',
    hosts: ['bilibili.com', 'b23.tv', 'bili2233.cn'],
    // 用户直接发裸工作号，正文里一个域名都没有。
    routeHints: [/^BV[1-9a-zA-Z]{10}$/, /^av\d+$/],
    isEnabled: () => isEnabled(Config.bilibili?.switch, Config.bilibili?.bilibilitool)
  },
  {
    platform: 'kuaishou',
    hosts: ['kuaishou.com'],
    // 快手 App 的分享文案把内容夹在两个「快手」之间，整条消息不带 URL。
    // `[\s\S]` 而不是 `.`：分享文案是多行的，`.` 不跨行。
    routeHints: [/快手[\s\S]*快手/],
    isEnabled: () => isEnabled(Config.kuaishou?.switch, Config.kuaishou?.kuaishoutool)
  },
  {
    platform: 'xiaohongshu',
    hosts: ['xiaohongshu.com', 'xhslink.com', 'xhslink.cn'],
    isEnabled: () => isEnabled(Config.xiaohongshu?.switch)
  }
]

const LINK_BODY_CHAR = '[^\\s"\'“”‘’<>，。；：！？、]'

const escapeForPattern = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 一个平台的**路由**粗筛正则：注册表的 hosts 加上它自己的 routeHints。
 *
 * 宿主的 `rule[]` 是加载期快照、按数组顺序逐条 `reg.test(e.msg)`，路由不放行的消息
 * 压根到不了 `extractSupportedLinks`，抽取器认得再多形状也没机会跑。所以这里宁可宽：
 * host 出现在正文里就算命中，子域名和路径一概不问，真正的判定交给
 * `classifySupportedLink`（抽不到链接的那趟只是白跑，派发层会静默交还宿主）。
 *
 * @param registration 平台注册项
 * @returns 该平台的路由正则。不带 `g`：宿主拿同一个对象反复 test，lastIndex 会让它隔次漏判
 */
export const buildPlatformRoutePattern = (registration: SupportedPlatformRegistration): RegExp => {
  const alternatives = [
    ...registration.hosts.map(escapeForPattern),
    ...(registration.routeHints ?? []).map(hint => hint.source)
  ]
  return new RegExp(`(?:${alternatives.join('|')})`, 'i')
}

// 裸链（不带 https:// 的分享文本）只认注册表里登记的域名。写成「任意域名」的通用正则
// 会把聊天里出现的每个网址形状都拖进解析流程，所以这里从 SUPPORTED_PLATFORM_REGISTRY
// 生成候选 host，新增平台自动跟着生效。
const REGISTERED_HOST_GROUP = `(?:[\\w-]+\\.)*(?:${
  SUPPORTED_PLATFORM_REGISTRY
    .flatMap(item => item.hosts)
    .map(escapeForPattern)
    .join('|')
})`

const URL_PATTERN = new RegExp(`https?://${LINK_BODY_CHAR}+`, 'giu')
// 前置的否定回顾断言挡掉 evilb23.tv/x、evilbilibili.com/a 这类把注册 host 当后缀的域名；
// 强制 host 后面跟 `/` 加至少一个路径字符，「我用 bilibili.com 看视频」才不会被当成链接。
const SCHEMELESS_LINK_PATTERN = new RegExp(`(?<![\\w.-])${REGISTERED_HOST_GROUP}/${LINK_BODY_CHAR}+`, 'giu')
const SCHEMELESS_LINK_ANCHORED = new RegExp(`^${REGISTERED_HOST_GROUP}/${LINK_BODY_CHAR}+$`, 'iu')
const BILIBILI_WORK_ID_PATTERN = /\b(?:BV[1-9a-zA-Z]{10}|av\d+)\b/giu
const TRAILING_PUNCTUATION_PATTERN = /[\]})）>》〉」』】〕］>,.;:!?，。；：！？、“”‘’]+$/u

const enabledPlatforms = (): ReadonlySet<SupportedPlatform> =>
  new Set(SUPPORTED_PLATFORM_REGISTRY.filter(item => item.isEnabled()).map(item => item.platform))

const normalizeLink = (link: string): string =>
  link.replaceAll('\\', '').replace(TRAILING_PUNCTUATION_PATTERN, '')

// 裸链一律补成 https://。下游（apps/tools.ts 的派发与 recordLive）用 `^https?://` 区分
// 「URL」和「BV/av 工作号」，不补的话裸链会被当成工作号送进 B站 解析。
const withScheme = (link: string): string =>
  SCHEMELESS_LINK_ANCHORED.test(link) ? `https://${link}` : link

const hostMatches = (hostname: string, expected: string): boolean =>
  hostname === expected || hostname.endsWith(`.${expected}`)

export const classifySupportedLink = (
  link: string,
  platforms: ReadonlySet<SupportedPlatform> = enabledPlatforms()
): SupportedPlatform | undefined => {
  const normalized = withScheme(normalizeLink(link))
  if (/^https?:\/\//i.test(normalized)) {
    let hostname: string
    try {
      hostname = new URL(normalized).hostname.toLowerCase()
    } catch {
      return undefined
    }
    return SUPPORTED_PLATFORM_REGISTRY.find(item =>
      platforms.has(item.platform) && item.hosts.some(host => hostMatches(hostname, host))
    )?.platform
  }

  return platforms.has('bilibili') && /^(?:BV[1-9a-zA-Z]{10}|av\d+)$/i.test(normalized)
    ? 'bilibili'
    : undefined
}

// 三个模式会互相套住：`https://v.douyin.com/AbCd12` 里有裸链形状的
// `v.douyin.com/AbCd12`，`www.bilibili.com/video/BV1xx411c7mD` 里有 BV 号，
// 而 `b23.tv/x?u=https://v.douyin.com/y` 里反过来是裸链套着 URL。
// 统一按「出现更早、同位置更长的先占位，与已占区间重叠的一律不算独立候选」收口，
// 免得同一段文本被拆成两条链接各解析一次。
const collectCandidates = (message: string): RegExpMatchArray[] => {
  const normalized = message.replaceAll('\\', '')
  const matches = [
    ...normalized.matchAll(URL_PATTERN),
    ...normalized.matchAll(SCHEMELESS_LINK_PATTERN),
    ...normalized.matchAll(BILIBILI_WORK_ID_PATTERN)
  ].sort((left, right) =>
    (left.index ?? 0) - (right.index ?? 0) || right[0].length - left[0].length
  )

  const claimed: Array<readonly [number, number]> = []
  const candidates: RegExpMatchArray[] = []
  for (const match of matches) {
    const start = match.index ?? 0
    const end = start + match[0].length
    if (claimed.some(([from, to]) => start < to && end > from)) continue
    claimed.push([start, end])
    candidates.push(match)
  }
  return candidates
}

export const extractSupportedLinks = (
  message: string,
  platforms?: ReadonlySet<SupportedPlatform>
): SupportedLink[] => {
  const candidates = collectCandidates(message)
  if (candidates.length === 0) return []

  const enabled = platforms ?? enabledPlatforms()
  const results: SupportedLink[] = []
  for (const match of candidates) {
    const link = withScheme(normalizeLink(match[0]))
    const platform = classifySupportedLink(link, enabled)
    if (platform) results.push({ platform, link })
  }
  return results
}

const segmentText = (segment: MessageElement): string[] => {
  if (!['text', 'json', 'xml'].includes(segment.type ?? '')) return []
  const values: string[] = []
  if (typeof segment.text === 'string') values.push(segment.text)
  if (typeof segment.data === 'string') values.push(segment.data)
  else if (segment.data && typeof segment.data === 'object') {
    if (typeof segment.data.text === 'string') values.push(segment.data.text)
    if (typeof segment.data.data === 'string') values.push(segment.data.data)
  }
  return values
}

const existingEventText = (event: SupportedLinkEvent): string[] => {
  const values: string[] = []
  if (typeof event.msg === 'string') values.push(event.msg)
  if (typeof event.raw_message === 'string') values.push(event.raw_message)

  const segments = Array.isArray(event.message) ? event.message : [event.message]
  for (const segment of segments) {
    if (typeof segment === 'string') values.push(segment)
    else if (segment && typeof segment === 'object') values.push(...segmentText(segment))
  }
  return values
}

// 挂在宿主 loader 的 checkLimit/setLimit 上，每条群消息都会进：没有链接形状的正文不读 Config
// （enabledPlatforms 一次约 15 次配置读取），有候选也只读一次。
export const hasSupportedLinkInEvent = (
  event: SupportedLinkEvent,
  platforms?: ReadonlySet<SupportedPlatform>
): boolean => {
  const candidates = existingEventText(event).flatMap(collectCandidates)
  if (candidates.length === 0) return false

  const enabled = platforms ?? enabledPlatforms()
  return candidates.some(match => classifySupportedLink(normalizeLink(match[0]), enabled) !== undefined)
}
