import Config from '@/module/utils/config/Config'
import { kkkLogger } from '@/module/utils/primitives/logger'

/**
 * amagi 各平台内置 UA 的 Chrome 主版本（6.5.0 dist/default/index.mjs，按平台分别维护）。
 * 故意写死而不去解析 node_modules 打包产物：偏保守只是退回 amagi 自己的 UA，那本来就是安全侧。
 */
const AMAGI_BUILTIN_CHROME_MAJOR = {
  douyin: 125,
  bilibili: 142,
  kuaishou: 130,
  xiaohongshu: 141
} as const

/** 有独立 amagi 默认配置的平台 */
export type AmagiPlatform = keyof typeof AMAGI_BUILTIN_CHROME_MAJOR

/**
 * 从 UA 里读 Chrome 主版本号
 * @param userAgent 完整 UA 字符串
 * @returns 主版本号；不是 Chrome 系 UA 时返回 null
 */
const readChromeMajor = (userAgent: string): number | null => {
  const matched = /Chrome\/(\d+)/.exec(userAgent)
  if (!matched?.[1]) return null
  const major = Number.parseInt(matched[1], 10)
  return Number.isFinite(major) ? major : null
}

/** 只在第一次发现畸形 UA 时告警。这个函数每次请求都会走，不设闸门就是一路刷屏 */
let warnedHeaderNamePrefix = false

/**
 * 剥掉整行复制时粘进值里的 header 名（实测 `User-Agent: 'User-Agent,Mozilla/...'`）：这种串认不出 Chrome 版本会原样放行，amagi 派生的 Sec-Ch-Ua 跟着坏，正是 B站 -352「UA 不合法」的来源。
 * 只认字面量前缀：真实 UA 不会以 `User-Agent,`/`User-Agent:` 开头，无误伤；再多清洗就会筛掉刻意配的移动端 / 自定义 UA。
 * @param value 配置里的原始值
 * @returns 剥掉前缀后的值
 */
const stripHeaderNamePrefix = (value: string): string => {
  const stripped = value.replace(/^\s*User-Agent\s*[,:]\s*/i, '')
  if (stripped !== value && !warnedHeaderNamePrefix) {
    warnedHeaderNamePrefix = true
    try {
      kkkLogger.warn(
        '[UA] 「请求配置」里的 User-Agent 把 header 名也粘进了值里，已自动剥掉前缀。' +
        '建议去 config/config/request.yaml 或锅巴面板改成只填 UA 本身'
      )
    } catch {
      // 宿主还没注入 logger 时（单测、或加载早期）不能让这句提醒把请求本身带崩。
      // 同 `utils/amagi/amagi-client.ts` 里 logRiskControlShape 的处理。
    }
  }
  return stripped
}

/**
 * amagi 把我们传的 `User-Agent` spread 到它自己的头之上并据此派生 `Sec-Ch-Ua`（6.5.0 dist/default/index.mjs:2161），UA 落后整组指纹就自相矛盾，B站 gaia -352 正是看这个；而 request.yaml 首装后不再覆盖，实测有用户锁在 Chrome/125。
 * 策略：配置值比该平台内置更新才覆盖，否则返回空对象（不能返回 `{ 'User-Agent': undefined }`，spread 后仍会打掉 amagi 的值）。阈值按平台取：单一常量 125 会让 B站（142）被 125 照样覆盖。
 * @param platform 目标平台，阈值按平台取
 * @returns 要合并进 amagi 请求头的对象；不该覆盖时返回空对象
 */
export const buildUserAgentHeader = (platform: AmagiPlatform): Record<string, string> => {
  const raw = Config.request?.['User-Agent']
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  const configured = stripHeaderNamePrefix(raw)
  if (configured.trim() === '') return {}

  const configuredMajor = readChromeMajor(configured)
  // 认不出版本号的一律尊重用户设置：可能是刻意配的移动端 / 自定义 UA，而「把 header 名粘进来」那种上面已经剥掉了
  if (configuredMajor === null) return { 'User-Agent': configured }

  // 比该平台 amagi 内置的旧就不要覆盖 —— 让 amagi 用它自己那套（UA 与 Sec-Ch-Ua 是配对的）
  if (configuredMajor < AMAGI_BUILTIN_CHROME_MAJOR[platform]) return {}

  return { 'User-Agent': configured }
}

/**
 * `buildAmagiRequestConfig`（`utils/amagi/amagi-client.ts`）是四平台共用的请求配置，构造时不知道走哪个平台，取最高阈值：比所有内置 UA 都新才覆盖
 * @returns 要合并进 amagi 请求头的对象；不该覆盖时返回空对象
 */
export const buildSharedUserAgentHeader = (): Record<string, string> => {
  const newest = Object.keys(AMAGI_BUILTIN_CHROME_MAJOR).reduce<AmagiPlatform>(
    (max, key) => (
      AMAGI_BUILTIN_CHROME_MAJOR[key as AmagiPlatform] > AMAGI_BUILTIN_CHROME_MAJOR[max]
        ? key as AmagiPlatform
        : max
    ),
    'douyin'
  )
  return buildUserAgentHeader(newest)
}
