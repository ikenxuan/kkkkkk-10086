/**
 * 接口响应的安全取值原语，零 import。
 *
 * `isRecord` 排除数组：`YamlReader.ts` / `Config.ts` 的报错把它当前提，
 * 且数组的键是数字下标，放过它 `Record<string, unknown>` 谓词就是假的。
 *
 * 独立文件是为了让 `runtime/screenshot-options.ts` 和 `module/guoba/index.ts`
 * 直接引：走 `utils/index.js` barrel 会拉进 `Render` -> puppeteer，从宿主适配层引就绕回自己。
 */

/**
 * @param value 任意值，通常来自 JSON.parse / YAML.parse / 远端接口响应
 * @returns 是普通对象时收窄为 `Record<string, unknown>`
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 按路径读取嵌套字段，任意一层缺失时返回 undefined */
export const readPath = (value: unknown, path: string[]): unknown => {
  let current = value
  for (const key of path) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

/** 读取指定路径上的非空字符串 */
export const readString = (value: unknown, path: string[]): string | undefined => {
  const found = readPath(value, path)
  return typeof found === 'string' && found ? found : undefined
}

/**
 * `noUncheckedIndexedAccess` 对元组不生效，`[T, ...T[]]` 的 0 号位永远不带 `undefined`，
 * `list[0].x` 能穿过全部 typecheck 只在线上炸。放宽入参、收紧返回值，
 * 让「数组可能不存在」变成调用点必须处理的类型事实。
 *
 * @param list 可能不存在的数组，通常直接来自接口响应
 * @param index 下标，默认 0
 * @returns 取到的元素；数组缺失或下标越界时为 undefined
 */
export const at = <T> (list: readonly T[] | null | undefined, index = 0): T | undefined =>
  Array.isArray(list) ? list[index] : undefined

/**
 * 用 `find(Boolean)` 而不是 `[0]`：`url_list` 会混进空串，`[0]` 会把兜底链短路掉。
 * 入参不收 `UrlResource`：各平台同形状不同名，收窄会逼调用点写断言。
 *
 * @param resource 带 `url_list` 的资源对象，允许整个不存在
 * @returns 第一个非空地址；一个都没有时返回空字符串
 */
export const firstUrl = (resource?: { url_list?: readonly string[] } | null): string =>
  resource?.url_list?.find(Boolean) ?? ''
