import type { CachePolicy } from '@/module/utils/cache/workspace'
import type { AppConfig, ConfigName, PluginConfigMap, UpdateNotifyChannel } from '@/types/config'

/**
 * 配置里不能裸读、裸写的那几个键（新旧同义键、手写的数组）的读写规则。
 *
 * 单独一个文件、不进 `utils/index` 的桶：`apps/*.ts` 的单测普遍用
 * `vi.mock('utils/index.js')` 把整个桶换成手写字面量，往桶里加导出会让
 * 二十来个 mock 工厂同时缺项、在 import 期就炸。这里没有任何副作用、
 * 也不反向依赖 `Config`，所以各处直接 `@/module/utils/config/app-config` 引入即可，
 * 与 `utils/primitives/record` 同一个路子。
 */

/** 新键缺失时退到旧键；两个都没配才是 undefined */
export const getConfigValue = <T>(value: T | undefined, fallback: T | undefined): T | undefined => value ?? fallback

/** 视频解析总开关，`videoTool`（新）优先于 `videotool`（旧），只有显式 false 才算关 */
export const isVideoToolEnabled = (app: AppConfig | undefined): boolean =>
  getConfigValue(app?.videoTool, app?.videotool) !== false

type ForwardAuthorConfig = { [Key in 'fakeForward' | 'forwardAuthorMode' | 'forwardAuthorAccount' | 'forwardAuthorNickname']?: unknown }
type ForwardAuthor = { user_id: number; nickname: string }
type ForwardAuthorEvent = { user_id?: unknown; sender?: { user_id?: unknown; nickname?: unknown } }

export const isAccountId = (id: unknown): id is number | string =>
  (typeof id === 'number' || (typeof id === 'string' && /^\d+$/.test(id))) && Number.isSafeInteger(Number(id)) && Number(id) > 0

export const resolveForwardAuthorMode = (app: ForwardAuthorConfig | undefined): Exclude<AppConfig['forwardAuthorMode'], '' | undefined> => {
  const mode = app?.forwardAuthorMode
  if (mode === 'trigger' || mode === 'custom' || mode === 'manager') return mode
  return app?.fakeForward === true ? 'trigger' : 'manager'
}

export const validateCustomForwardAuthor = (app: ForwardAuthorConfig | undefined): ForwardAuthor | { error: string } => {
  const account = app?.forwardAuthorAccount
  if (!isAccountId(account)) return { error: '自定义账号必须是安全范围内的正整数' }
  const nickname = app?.forwardAuthorNickname
  if (typeof nickname !== 'string' || !nickname.trim()) return { error: '自定义昵称不能为空或全为空白' }
  return { user_id: Number(account), nickname }
}

export function resolveForwardAuthor (app: ForwardAuthorConfig | undefined): ForwardAuthor
export function resolveForwardAuthor (app: ForwardAuthorConfig | undefined, event: ForwardAuthorEvent | undefined): ForwardAuthor | undefined
export function resolveForwardAuthor (app: ForwardAuthorConfig | undefined, event?: ForwardAuthorEvent): ForwardAuthor | undefined {
  const mode = resolveForwardAuthorMode(app)
  if (mode === 'custom') {
    const author = validateCustomForwardAuthor(app)
    if (!('error' in author)) return author
  }
  if (mode === 'trigger' && event !== undefined) {
    const fallback = event.sender?.user_id
    const account = isAccountId(event.user_id) ? event.user_id : isAccountId(fallback) ? fallback : undefined
    if (account === undefined) return undefined
    const nickname = event.sender?.nickname
    return { user_id: Number(account), nickname: typeof nickname === 'string' && nickname.trim() ? nickname : String(account) }
  }
  return { user_id: 2854196310, nickname: 'Q群管家' }
}

/**
 * 是否抢最高优先级（`-Infinity`）。
 *
 * 两个 app 必须共用这个判据（缺 `defaulttool` 时退到 `videoTool`）：用户配置里没有
 * `defaulttool` 这一行时（浅合并只补顶层，写了 `app:` 就可能整键丢失），裸读
 * `Config.app.defaulttool` 的一方会落到数值优先级、退到 `videoTool` 的一方判 `-Infinity`，
 * 两个 app 的派发次序就此分叉。
 */
export const isDefaultTool = (app: AppConfig | undefined): boolean =>
  getConfigValue(app?.defaulttool, app?.videoTool) !== false

/**
 * 新旧同义键：每个文件里「新键 → 同文件的旧键」。
 *
 * 写新键时旧键要一并落盘：读取方在新键缺失时会退到旧键（`getConfigValue`、`resolveCommentLimit`），
 * 锅巴面板也仍把旧键单列成一项，旧键留着旧值，两边就会显示不一样的值。
 * 两头的键名都按该文件的配置类型收窄，拼错是 typecheck 红，不会往 yaml 里写垃圾键。
 */
const CONFIG_MIRRORS = {
  app: { videoTool: ['videotool'] },
  douyin: { switch: ['douyintool'], numcomment: ['numcomments'] },
  bilibili: { switch: ['bilibilitool'], numcomment: ['bilibilinumcomments'] },
  kuaishou: { switch: ['kuaishoutool'], numcomment: ['kuaishounumcomments'] }
} as const satisfies { [F in ConfigName]?: { [K in keyof PluginConfigMap[F]]?: readonly (keyof PluginConfigMap[F])[] } }

/**
 * 查一个键的同义旧键。
 *
 * @param field 形如 `douyin.switch` 的「文件.新键」
 * @returns 同文件内的旧键列表（不带文件名前缀），未登记时为空数组；每次返回新数组
 */
export const getMirrorKeys = (field: string): string[] => {
  const [file = '', ...rest] = field.split('.')
  const table: Partial<Record<string, Partial<Record<string, readonly string[]>>>> = CONFIG_MIRRORS
  // 两层都走 Object.hasOwn：裸取 `app.toString` 这类字段会拿到原型上的函数
  const byKey = Object.hasOwn(table, file) ? table[file] : undefined
  const key = rest.join('.')
  return byKey && Object.hasOwn(byKey, key) ? [...byKey[key] ?? []] : []
}

/** 可订阅的更新渠道，顺序就是提醒文案里的排列顺序 */
export const UPDATE_NOTIFY_CHANNELS = ['stable', 'rc', 'beta'] as const satisfies readonly UpdateNotifyChannel[]

/**
 * 额外订阅了哪些渠道的更新提醒。
 *
 * 不能直接读 `app.UpdateNotifyChannels`：用户 yaml 是手写的，只写了键没写值时是 `null`，
 * 浅合并（`Config.ts` 的 `{ ...默认, ...用户 }`）会拿它盖掉默认的 `[]`；写错的值也照样进来。
 * 所以这里只认三个合法值、大小写不放宽，去重后按 {@link UPDATE_NOTIFY_CHANNELS} 的顺序输出。
 *
 * @param app `Config.app`
 * @returns 归一后的订阅列表；没配、配错时为空数组
 */
export const getUpdateNotifyChannels = (app: AppConfig | undefined): UpdateNotifyChannel[] => {
  const raw: unknown = app?.UpdateNotifyChannels
  if (!Array.isArray(raw)) return []
  return UPDATE_NOTIFY_CHANNELS.filter(channel => raw.includes(channel))
}

const cacheNumber = (value: unknown, fallback: number, min: number, max: number): number => {
  const numeric = Number(value)
  return !Number.isFinite(numeric) || numeric < min ? fallback : Math.min(numeric, max)
}

export const resolveCacheConfig = (app: AppConfig | undefined): {
  policy: Pick<CachePolicy, 'orphanTtlMs' | 'legacyTtlMs' | 'mediaTtlMs' | 'maxFiles' | 'maxBytes' | 'debugTtlMs' | 'debugMaxFiles' | 'debugMaxBytes'>
  sweepMinutes: number
} => {
  const cache = app?.cache
  return {
    policy: {
      orphanTtlMs: cacheNumber(cache?.orphanHours, 24, 1, 720) * 3600000,
      legacyTtlMs: cacheNumber(cache?.legacyHours, 168, 1, 2160) * 3600000,
      mediaTtlMs: cacheNumber(cache?.mediaMinutes, 10, 1, 1440) * 60000,
      maxFiles: Math.floor(cacheNumber(cache?.maxFiles, 1000, 10, 100000)),
      maxBytes: cacheNumber(cache?.maxSizeMB, 256, 16, 10240) * 1048576,
      debugTtlMs: cacheNumber(cache?.debugHours, 24, 1, 168) * 3600000,
      debugMaxFiles: Math.floor(cacheNumber(cache?.debugMaxFiles, 50, 1, 1000)),
      debugMaxBytes: cacheNumber(cache?.debugMaxSizeMB, 64, 1, 1024) * 1048576
    },
    sweepMinutes: cacheNumber(cache?.sweepMinutes, 30, 1, 1440)
  }
}
