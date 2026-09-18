import { isRecord } from '@/module/utils/record'

/**
 * B站风控（-352）voucher 的唯一提取口：`bilibili/riskControl.ts`（策略链）和 `utils/ErrorHandler/diagnostics.ts`（错误卡片建议）必须对同一个失败对象给出同一个答案。
 * 做成零依赖叶子模块而不是让 diagnostics import riskControl：后者会把策略链、qrcode 和 `registerErrorStrategy` 副作用一起拉进来，而 diagnostics 正是被策略链调用的一方，会成环。
 */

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
 * 候选路径是刻意撒的网：-352 不能按需复现，实测信封只有 `{code, message, ttl}`（`utils/amagiClient.ts` 的 `logRiskControlShape` 就是为下次留下键名）。
 * 前四条覆盖 `AmagiError.data`/`rawError` 各嵌一两层 `data`，中间两条覆盖 amagi 又包一层 `error` 的形态，最后两条覆盖 voucher 直接挂在错误对象上（`ctx.error` 不保证是 AmagiError）。
 */
const VOUCHER_PATHS: readonly string[][] = [
  ['data', 'data', 'v_voucher'],
  ['data', 'v_voucher'],
  ['rawError', 'data', 'data', 'v_voucher'],
  ['rawError', 'data', 'v_voucher'],
  ['rawError', 'error', 'data', 'data', 'v_voucher'],
  ['rawError', 'error', 'data', 'v_voucher'],
  ['rawError', 'v_voucher'],
  ['v_voucher']
]

/**
 * @param value 一次失败：抛出来的 `AmagiError`、amagi 原样返回的失败 `Result`，或任意值
 * @returns 取到的 voucher；一条都不命中时 undefined
 */
export const readRiskVoucher = (value: unknown): string | undefined => {
  for (const path of VOUCHER_PATHS) {
    const voucher = readString(value, path)
    if (voucher) return voucher
  }
  return undefined
}
