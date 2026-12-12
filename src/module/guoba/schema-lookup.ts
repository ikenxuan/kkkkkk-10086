import * as sections from '@/module/guoba/schemas/index'
import { isRecord } from '@/module/utils/primitives/record'

import type { GuobaSchema, GuobaSchemaOption } from '@/types/guoba'

/** 按锅巴字段路径索引的全部表单 schema */
export const schemaByField = ((): Map<string, GuobaSchema> => {
  const map = new Map<string, GuobaSchema>()
  for (const schema of Object.values(sections).flat()) {
    if (typeof schema.field === 'string') map.set(schema.field, schema)
  }
  return map
})()

/**
 * 从锅巴 schema 的 `componentProps` 里取一个数字。
 *
 * 宿主把 `componentProps` 声明成 `object`，取值都得自己收窄。
 *
 * @param props 锅巴 schema 的 componentProps
 * @param key 要取的键
 * @returns 该键是有限数字时返回它，否则 undefined
 */
export const numberProp = (props: unknown, key: string): number | undefined => {
  if (!isRecord(props)) return undefined
  const value = props[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 从锅巴 schema 的 `componentProps.options` 里取候选项。
 *
 * @param props 锅巴 schema 的 componentProps
 * @returns 形状合法的候选项数组，没有则 undefined
 */
export const optionsProp = (props: unknown): GuobaSchemaOption[] | undefined => {
  if (!isRecord(props) || !Array.isArray(props.options)) return undefined
  const options = props.options.filter((option): option is GuobaSchemaOption =>
    isRecord(option) && typeof option.label === 'string' && (typeof option.value === 'string' || typeof option.value === 'number'))
  return options.length > 0 ? options : undefined
}
