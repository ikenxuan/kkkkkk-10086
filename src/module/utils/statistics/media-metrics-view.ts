/**
 * 把 `MediaMetricsSummary`（数据库聚合）裁成统计卡契约 `MediaMetricsView`：显式逐字段搬而不 `as`，任一侧加字段都在这里编译报错。
 * 没有数据时返回 undefined 让模板整块不渲染，全 0 的「媒体总时长 0 秒」会让新装用户以为功能坏了。
 */

import type { MediaMetricsSummary } from '@/types/database'

/**
 * 契约 `GroupStatisticsData['mediaMetrics']` / `GlobalStatisticsData['mediaMetrics']`，原定义在 `ktr/template/types/media-metrics.ts`。
 * 重新声明而不 import：`src/` 的 tsconfig 不含模板树，形状不一致由 `pnpm typecheck:render` 在 Render() 调用点报出。
 */
export interface MediaMetricsView {
  mediaCount: number
  videoCount: number
  audioCount: number
  totalDurationMs: number
  videoDurationMs: number
  audioDurationMs: number
  durationSamples: number
  averageDurationMs?: number
  maxDurationMs?: number
  totalBytes: number
  averageProcessingMs?: number
  successRate?: number
  platforms: Record<'douyin' | 'bilibili' | 'kuaishou' | 'xiaohongshu', {
    mediaCount: number
    totalDurationMs: number
    durationSamples: number
    averageDurationMs?: number
    maxDurationMs?: number
    totalBytes: number
  }>
}

/**
 * 「无数据」要同时看成败计数：纯图文解析没有媒体也会记一行成败，此时成功率仍有意义
 * @param summary `getGroupMediaSummary()` / `getGlobalMediaSummary()` 的返回值
 */
export const buildMediaMetricsView = (summary: MediaMetricsSummary): MediaMetricsView | undefined => {
  if (summary.mediaCount === 0 && summary.successCount + summary.failureCount === 0) return undefined

  return {
    mediaCount: summary.mediaCount,
    videoCount: summary.videoCount,
    audioCount: summary.audioCount,
    totalDurationMs: summary.totalDurationMs,
    videoDurationMs: summary.videoDurationMs,
    audioDurationMs: summary.audioDurationMs,
    durationSamples: summary.durationSamples,
    averageDurationMs: summary.averageDurationMs,
    maxDurationMs: summary.maxDurationMs,
    totalBytes: summary.totalBytes,
    averageProcessingMs: summary.averageProcessingMs,
    successRate: summary.successRate,
    platforms: {
      douyin: { ...summary.platforms.douyin },
      bilibili: { ...summary.platforms.bilibili },
      kuaishou: { ...summary.platforms.kuaishou },
      xiaohongshu: { ...summary.platforms.xiaohongshu }
    }
  }
}
