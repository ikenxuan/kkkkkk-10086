import type { VideoInfoData, VideoPage } from '@/module/platform/bilibili/types'

/**
 * 取「分 P 优先、缺了退回顶层」的 cid 与 duration。
 *
 * 两处真值语义是行为的一部分，别按「更严谨」的写法改：
 * - `p` 走真值判断而不是 `!= null`，所以 `p === 0` 和不传一样落到顶层；
 * - 分 P 字段用 `||` 兜底，取到 `0` 时退回顶层值 —— 换成 `??` 会把 `0` 当有效值用。
 *
 * @param data - `fetchVideoInfo` 响应里的 `data.data`
 * @param p - 链接里的分 P 序号（1 起）；不传或为 0 表示没指定分 P
 * @returns 该分 P 的 cid 与 duration，缺失时取顶层值
 */
export const resolveVideoPage = (data: VideoInfoData, p?: number): VideoPage => {
  const page = p ? data.pages[p - 1] : undefined
  return {
    cid: page?.cid || data.cid,
    duration: page?.duration || data.duration
  }
}
