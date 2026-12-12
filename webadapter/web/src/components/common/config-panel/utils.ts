import equal from 'fast-deep-equal'

import type { ConfigChange } from '../../../types/api'
import type { ConfigType } from '../../../types/config'
import type { ConfigDescription, ConfigHelp, ConfigPath, ConfigRecord } from './types'

/**
 * 将配置字段路径转换为稳定的点分隔 key。
 *
 * @param path 配置字段路径。
 */
export const toPathKey = (path: ConfigPath): string => {
  return path.join('.')
}

/**
 * 判断一个未知值是否是可继续按 key 读取的配置对象。
 *
 * @param value 要判断的未知值。
 */
export const isConfigRecord = (value: unknown): value is ConfigRecord => {
  return Boolean(value && typeof value === 'object')
}

/**
 * 从配置对象中读取指定路径的值，缺失或为空时返回回退值。
 *
 * @param source 完整配置对象。
 * @param path 配置字段路径。
 * @param fallback 路径不存在或值为 null/undefined 时使用的回退值。
 */
export const getValue = <T>(source: ConfigType | null, path: ConfigPath, fallback: T): T => {
  if (!source) return fallback

  const result = path.reduce<unknown>((current, key) => {
    if (!isConfigRecord(current)) return undefined
    return current[key]
  }, source)

  return (result === undefined || result === null ? fallback : result) as T
}

/**
 * 在配置对象的指定路径写入新值，并返回克隆后的配置对象。
 *
 * @param source 完整配置对象。
 * @param path 配置字段路径。
 * @param value 要写入的新值。
 */
export const setValue = (source: ConfigType, path: ConfigPath, value: unknown): ConfigType => {
  const cloned = structuredClone(source)
  let current: ConfigRecord = cloned as unknown as ConfigRecord

  for (let index = 0; index < path.length - 1; index++) {
    const key = path[index]
    if (key === undefined) return cloned
    const nextValue = current[key]
    if (!isConfigRecord(nextValue)) {
      current[key] = {}
    }
    current = current[key] as ConfigRecord
  }

  const lastKey = path[path.length - 1]
  if (lastKey !== undefined) {
    current[lastKey] = value
  }
  return cloned
}

/**
 * 将字符串转换为数字，无法得到有限数字时返回回退值。
 *
 * @param value 输入框中的字符串值。
 * @param fallback 转换失败时使用的回退值。
 */
export const toNumber = (value: string, fallback: number): number => {
  const numberValue = Number(value)
  return Number.isFinite(numberValue) ? numberValue : fallback
}

/**
 * 判断未知数组值中是否包含指定字符串。
 *
 * @param values 待检查的未知值。
 * @param value 要查找的字符串。
 */
export const includesValue = (values: unknown, value: string): boolean => {
  return Array.isArray(values) && values.includes(value)
}

/**
 * 判断帮助内容是否是结构化帮助对象。
 *
 * @param value 待判断的帮助内容。
 */
export const isConfigHelp = (value: ConfigDescription): value is ConfigHelp => {
  return Boolean(value && typeof value === 'object' && 'description' in value)
}

/**
 * 标准化配置对象中的数组字段，确保数组元素按固定顺序排列，避免配置比较时把顺序差异误判为内容变更。
 *
 * @param config 要标准化的完整配置对象。
 */
export const normalizeConfigArrays = (config: ConfigType): ConfigType => {
  if (!config || typeof config !== 'object') return config

  const normalized = structuredClone(config)

  // 定义需要标准化的数组字段路径
  const arrayFields: Array<{ path: ConfigPath; options: string[] }> = [
    { path: ['bilibili', 'sendContent'], options: ['info', 'comment', 'video', 'live'] },
    { path: ['bilibili', 'displayContent'], options: ['cover', 'title', 'author', 'stats', 'desc'] },
    {
      path: ['bilibili', 'push', 'parseDynamicTypes'],
      options: ['DYNAMIC_TYPE_AV', 'DYNAMIC_TYPE_DRAW', 'DYNAMIC_TYPE_ARTICLE']
    },
    { path: ['douyin', 'sendContent'], options: ['info', 'comment', 'video', 'live'] },
    { path: ['douyin', 'displayContent'], options: ['cover', 'title', 'author', 'stats'] },
    { path: ['xiaohongshu', 'sendContent'], options: ['info', 'comment', 'video', 'image'] }
  ]

  for (const { path, options } of arrayFields) {
    const value = getValue<unknown>(normalized, path, null)
    if (!Array.isArray(value)) continue

    // 按照预定义的顺序重新排列数组
    const sortedArray = options.filter((option) => value.includes(option))

    // 更新配置
    let current: ConfigRecord = normalized as unknown as ConfigRecord
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i]
      if (key === undefined) break
      if (!isConfigRecord(current[key])) {
        current[key] = {}
      }
      current = current[key] as ConfigRecord
    }
    const lastKey = path[path.length - 1]
    if (lastKey !== undefined) {
      current[lastKey] = sortedArray
    }
  }

  return normalized
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

/**
 * 计算两份配置对象之间的叶子路径差异。
 * 数组与原始值均视为叶子整体，变更值直接取自 next，不经 normalizeConfigArrays 过滤。
 *
 * @param saved 已保存的配置对象
 * @param next 编辑后的配置对象
 * @returns 需要提交给 PATCH /kkk/v1/config 的叶子变更列表
 */
export const diffConfigChanges = (saved: ConfigType, next: ConfigType): ConfigChange[] => {
  const changes: ConfigChange[] = []

  const walk = (prevVal: unknown, nextVal: unknown, path: string[]): void => {
    if (equal(prevVal, nextVal)) return

    if (isPlainObject(prevVal) && isPlainObject(nextVal)) {
      const keys = new Set([...Object.keys(prevVal), ...Object.keys(nextVal)])
      for (const key of keys) {
        if (path.length === 0 && key === 'meta') continue
        if (!(key in nextVal)) continue
        walk(prevVal[key], nextVal[key], [...path, key])
      }
      return
    }

    if (path.length > 0) {
      changes.push({ path, value: nextVal })
    }
  }

  walk(saved, next, [])
  return changes
}

/**
 * 将部分成功写入的叶子路径从 next 合并到 saved，用于 PATCH 部分失败后的状态同步。
 *
 * @param saved 原已保存配置
 * @param next 本次提交的配置
 * @param written 后端返回的已写入点分隔路径列表
 * @returns 合并后的已保存配置副本
 */
export const applyWrittenPaths = (saved: ConfigType, next: ConfigType, written: string[]): ConfigType => {
  let merged = structuredClone(saved)
  for (const dotPath of written) {
    const segments = dotPath.split('.').filter(Boolean)
    if (segments.length === 0) continue
    const nextValue = getValue<unknown>(next, segments, undefined)
    if (nextValue !== undefined) {
      merged = setValue(merged, segments, nextValue)
    }
  }
  return merged
}

