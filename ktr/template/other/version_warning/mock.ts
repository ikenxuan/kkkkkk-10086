/**
 * 「请升级你的 Yunzai」告警卡（`#kkk版本` 宿主版本偏低时追加）的开发面板 mock。
 *
 * 值照抄 src/module/utils/diagnostics/yunzai-version.ts 的 checkYunzaiVersion 返回的原始串：
 * requireVersion 是 package.json `engines.yunzai` 的原文（带 `>=`），currentVersion 是宿主根
 * package.json 的 version。模板会在前面再拼一个 `v`，所以线上实际显示 `v>=3.1.3`，
 * mock 刻意不替它把 `>=` 剥掉，免得面板上看不到这个排版。
 *
 * 不用 `defineMock`、导出名带 `otherVersionWarning` 前缀，原因同 other/runtime/mock.ts。
 */
import type { VersionWarningData } from './components/types'

export const otherVersionWarningBasic: VersionWarningData = {
  requireVersion: '>=3.1.3',
  currentVersion: '3.1.0'
}

export const otherVersionWarningLongText: VersionWarningData = {
  ...otherVersionWarningBasic,
  // 预发布宿主的 version 可以很长，看 56px 等宽字 + break-all 在半栏里怎么折行；parseVersion 只取 3.1.2，所以仍会告警
  currentVersion: '3.1.2-beta.12+trss.20260901.a1b2c3d'
}
