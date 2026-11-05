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
