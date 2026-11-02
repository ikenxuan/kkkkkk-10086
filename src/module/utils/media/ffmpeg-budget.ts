import { availableParallelism } from 'node:os'
import { registerDisposer } from '@/module/hot-reload/index'
import { kkkLogger } from '@/module/utils/primitives/logger'

/** 截止线给上传留的余量：烧录被 kill 或跳过后还要来得及发原视频 */
export const BURN_UPLOAD_RESERVE_MS = 60_000
/** 剩余时间低于它就不起进程，起了也只会白跑到被 kill */
export const BURN_MIN_REMAINING_MS = 5_000

/** `over-budget` 是没起进程就判了跳过，`killed` 是起了进程被截止线终止 */
export type BurnStopReason = 'over-budget' | 'killed'

/** 一次烧录的工作量 */
export interface BurnWork {
  /** `平台:编码器`，速度表与先验都按它查 */
  key: string
  /** 画布宽 × 高 × 时长（秒）；读不到时长时为 0，此时不预估 */
  pixelSeconds: number
}

/** 一次烧录的时间预算 */
export interface BurnBudget {
  /** 截止时刻（毫秒时间戳）；不传就不预检、不定时 */
  deadlineMs?: number
  /** 外部取消（视频支线守卫）；它触发时守卫已记过失败，这里不再回话 */
  signal?: AbortSignal
  /** 被预算拦下或被截止线 kill 时调用，返回 Promise 时会先等它 */
  onBudgetStop?: (reason: BurnStopReason) => unknown
}

const SPEED_TTL_MS = 60 * 60 * 1000
const SPEED_TABLE_LIMIT = 32

/** 静态先验（像素·秒 / 墙钟秒），是 `-preset medium` 在 4C8T 上的实测；改 preset 的批必须同批改这张表，否则先验偏悲观会让 key 永远学不到样本 */
const PRIOR_SPEEDS: Readonly<Record<string, number>> = {
  'bilibili:libx264': 1_600_000,
  'douyin:libx264': 1_050_000,
  'douyin:libx265': 570_000
}

const speeds = new Map<string, { pixelSecPerSec: number, at: number }>()
// Node 的 ESM 缓存不驱逐旧代模块实例，登记后热重载时旧代速度表随之清空
registerDisposer('ffmpegBudget:speeds', () => speeds.clear())

const isPositiveFinite = (value: number): boolean => Number.isFinite(value) && value > 0

/**
 * 先验乘的核数系数：2 核取低配实测比例 0.365，往上线性外推到 6 核封顶为 1。
 * 每次现读 `availableParallelism()`：偏乐观的先验被 kill 后会自愈，偏悲观的会让 key 一直判跳过学不到样本。
 * @returns 0.365 到 1 之间的系数
 */
const priorScale = (): number => Math.min(1, 0.365 * Math.max(2, availableParallelism()) / 2)

/**
 * 取未过期的样本，过期的顺手删掉。
 * @param key `平台:编码器`
 * @returns 像素·秒 / 墙钟秒
 */
const freshSpeed = (key: string): number | undefined => {
  const entry = speeds.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.at > SPEED_TTL_MS) {
    speeds.delete(key)
    return undefined
  }
  return entry.pixelSecPerSec
}

/**
 * 样本优先，没有就用先验。
 * @param key `平台:编码器`
 * @returns 像素·秒 / 墙钟秒；硬件编码器与 av1 没有先验时为 undefined
 */
const baselineSpeed = (key: string): number | undefined => {
  const sampled = freshSpeed(key)
  if (sampled !== undefined) return sampled
  const prior = PRIOR_SPEEDS[key]
  return prior === undefined ? undefined : prior * priorScale()
}

/**
 * 写样本；先删再写把它挪到插入序末尾，满了只在加新 key 时淘汰最旧的一条。
 * @param key `平台:编码器`
 * @param pixelSecPerSec 像素·秒 / 墙钟秒
 */
const recordSpeed = (key: string, pixelSecPerSec: number): void => {
  const existed = speeds.delete(key)
  if (!existed && speeds.size >= SPEED_TABLE_LIMIT) {
    const oldest = speeds.keys().next()
    if (!oldest.done) speeds.delete(oldest.value)
  }
  speeds.set(key, { pixelSecPerSec, at: Date.now() })
}

/**
 * 预估一次烧录的墙钟耗时。
 * @param work 工作量
 * @returns 毫秒；没有样本也没有先验、或读不到时长时为 undefined
 */
export const estimateBurnMs = (work: BurnWork): number | undefined => {
  if (!isPositiveFinite(work.pixelSeconds)) return undefined
  const speed = baselineSpeed(work.key)
  if (speed === undefined) return undefined
  return work.pixelSeconds / speed * 1000
}

/**
 * 判断离截止线还够不够起一次烧录，不够就打 warn。
 * @param label 日志里的平台名
 * @param work 工作量
 * @param deadlineMs 截止时刻；不传时恒为 true
 * @returns 是否该起进程
 */
export const shouldStartBurn = (label: string, work: BurnWork, deadlineMs: number | undefined): boolean => {
  if (deadlineMs === undefined) return true
  const remaining = deadlineMs - Date.now()
  if (remaining < BURN_MIN_REMAINING_MS) {
    kkkLogger.warn(`[弹幕] ${label} 离截止只剩 ${Math.max(0, Math.round(remaining / 1000))} 秒，跳过烧录，改发原视频`)
    return false
  }
  const estimate = estimateBurnMs(work)
  if (estimate !== undefined && estimate >= remaining) {
    kkkLogger.warn(`[弹幕] ${label} 预计烧录 ${Math.ceil(estimate / 1000)} 秒，超过剩余 ${Math.round(remaining / 1000)} 秒，跳过烧录，改发原视频`)
    return false
  }
  return true
}

/**
 * 在截止线内跑一次烧录：预估来不及就不起，到点就经 signal 终止，并从结果里学速度。
 * @param label 日志里的平台名
 * @param work 工作量
 * @param budget 截止线、外部取消与回话
 * @param run 真正的烧录；收到的 signal 是截止线与外部取消的合并
 * @returns 烧录是否成功；被跳过、被 kill、被外部取消都是 false
 * @throws run 抛出的错误原样上抛，不记样本
 */
export const runBudgetedBurn = async (
  label: string,
  work: BurnWork,
  budget: BurnBudget,
  run: (signal: AbortSignal | undefined) => Promise<boolean>
): Promise<boolean> => {
  if (budget.signal?.aborted) return false
  if (!shouldStartBurn(label, work, budget.deadlineMs)) {
    await budget.onBudgetStop?.('over-budget')
    return false
  }
  if (budget.deadlineMs === undefined) return await run(budget.signal)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budget.deadlineMs - Date.now())
  timer.unref?.()
  const signal = budget.signal ? AbortSignal.any([budget.signal, controller.signal]) : controller.signal
  const startedAt = Date.now()
  let ok: boolean
  try {
    ok = await run(signal)
  } finally {
    clearTimeout(timer)
  }

  const externalAborted = budget.signal?.aborted === true
  const killed = controller.signal.aborted && !externalAborted
  learnSpeed(work, Date.now() - startedAt, ok, externalAborted || controller.signal.aborted)

  if (killed) {
    kkkLogger.warn(`[弹幕] ${label} 烧录到截止线仍未完成，已终止 ffmpeg，改发原视频`)
    await budget.onBudgetStop?.('killed')
    return false
  }
  if (externalAborted) return false
  return ok
}

/**
 * 按一次运行的结果更新速度样本。
 * 被 abort 时实测速度只是上界，只在比基准慢时写入；ffmpeg 自己失败的耗时与速度无关，不记。
 * @param work 工作量
 * @param elapsedMs 墙钟耗时
 * @param ok run 的返回值
 * @param aborted 截止线或外部取消是否触发
 */
const learnSpeed = (work: BurnWork, elapsedMs: number, ok: boolean, aborted: boolean): void => {
  // 不到 1 秒的样本误差太大，外部守卫刚开跑就 abort 时还会算出 Infinity
  if (elapsedMs < 1000) return
  const speed = work.pixelSeconds / (elapsedMs / 1000)
  // 读不到时长时 speed 为 0，写进去会让同 key 估计变成 Infinity、一直判跳过到 TTL
  if (!isPositiveFinite(speed)) return
  if (aborted) {
    const baseline = baselineSpeed(work.key)
    if (baseline === undefined || speed < baseline) recordSpeed(work.key, speed)
    return
  }
  if (ok) recordSpeed(work.key, speed)
}
