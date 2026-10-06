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
 *
 * 对 amagi v7 这张网只剩前两条还活着，且仅在客户端建成 `debug: true` 时：`AmagiError.data` 读的是
 * `error.raw`，v7 只在开了 debug 且这次确实收到了响应时才填它。后六条 `rawError.*` 已经结构性失效 ——
 * v7 的结构化错误契约只有 `kind` / `code` / `message` / `retryable` / `platform` / `http` / `issues` /
 * `raw` / `challenge` / `cause`，压根没有 `data`、`error`、`v_voucher` 这三个键。
 *
 * v7 给的正解是 `error.challenge`（`RiskChallenge`，`session` 就是验证会话票据），而且按包里的 d.ts
 * 它**不受 `debug` 管**，judge 判成 `risk` 就填。换到这条路上是独立的一笔改动（要连 `riskControl.ts`
 * 的二维码流程一起对），这里只记事实不动代码。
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
