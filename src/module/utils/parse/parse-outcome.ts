import { isRecord } from '@/module/utils/primitives/record'

export interface ParseSucceeded<T = void> {
  readonly outcome: 'succeeded'
  readonly value: T
}

export interface ParseUnresolved {
  readonly outcome: 'unresolved'
  readonly reason: string
}

export type ParseAttempt<T = void> = ParseSucceeded<T> | ParseUnresolved

// 重载而不是可选参数：可选参数会把返回类型污染成 T | undefined，调用点就拿不到精确的 ParseAttempt<T>
export function parseSucceeded (): ParseSucceeded<void>
export function parseSucceeded<T> (value: T): ParseSucceeded<T>
export function parseSucceeded<T> (value?: T): ParseSucceeded<T | undefined> {
  // isParseSucceeded 靠 hasOwn('value') 判形状，无值形态也要显式带上 value 键
  return { outcome: 'succeeded', value }
}

export const parseUnresolved = (reason: string): ParseUnresolved => ({ outcome: 'unresolved', reason })

export const isParseSucceeded = (value: unknown): value is ParseSucceeded<unknown> =>
  isRecord(value) && value.outcome === 'succeeded' && Object.hasOwn(value, 'value')

export const isParseUnresolved = (value: unknown): value is ParseUnresolved =>
  isRecord(value) && value.outcome === 'unresolved' && typeof value.reason === 'string'

export class ParseUnresolvedSignal extends Error {
  readonly unresolved: ParseUnresolved

  constructor (unresolved: ParseUnresolved) {
    super(unresolved.reason)
    this.name = 'ParseUnresolvedSignal'
    this.unresolved = unresolved
  }
}
