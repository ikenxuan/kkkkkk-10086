import { readString } from '@/module/utils/primitives/record'

/**
 * B站风控（-352）voucher 的唯一提取口：`bilibili/risk-control.ts`（策略链）和 `utils/ErrorHandler/diagnostics.ts`（错误卡片建议）必须对同一个失败对象给出同一个答案。
 * 做成零依赖叶子模块而不是让 diagnostics import riskControl：后者会把策略链、qrcode 和 `registerErrorStrategy` 副作用一起拉进来，而 diagnostics 正是被策略链调用的一方，会成环。
 */

/**
 * 候选路径是刻意撒的网：-352 不能按需复现，实测信封只有 `{code, message, ttl}`（`utils/amagi/amagi-client.ts` 的 `logRiskControlShape` 就是为下次留下键名）。
 *
 * 对 amagi v7 这张网只剩前两条还活着，且仅在客户端建成 `debug: true` 时：`AmagiError.data` 读的是
 * `error.raw`，v7 只在开了 debug 且这次确实收到了响应时才填它。后六条 `rawError.*` 已经结构性失效 ——
 * v7 的结构化错误契约只有 `kind` / `code` / `message` / `retryable` / `platform` / `http` / `issues` /
 * `raw` / `challenge` / `cause`，压根没有 `data`、`error`、`v_voucher` 这三个键。
 *
 * 不读 `error.challenge`：它只在 judge 判成 `risk` 且平台挂了 challenge 钩子时才填，B站两条都不满足 ——
 * `PLATFORM_RUNTIME.bilibili` 只有 `signers` 和 `judge`，`bilibiliJudge` 也只把 `-412` 判成 `risk`，
 * `-352` 落在 `unknown`（7.0.0-beta.10 的 dist）。所以 B站的 `error.challenge` 恒为空，`error.raw` 是唯一来源。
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
