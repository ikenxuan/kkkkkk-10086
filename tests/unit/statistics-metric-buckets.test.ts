/**
 * 分桶边界与脏数据的归档行为。
 *
 * 这个文件刻意只 import `metric-buckets`：`src/module/db/index` 有三个顶层 await，
 * 测试静态 import 到它就会连锁炸十个无关单测（全挂在宿主 `lib/config/config.js`）。
 * 加断言时别顺手从 `db/statistics` 取常量。
 */
import { describe, expect, it } from 'vitest'

import { METRIC_BUCKETS, resolveMetricBucket } from '../../src/module/db/metric-buckets'

describe('resolveMetricBucket', () => {
  it('区间左闭右开：正好等于上界的值进下一档', () => {
    expect(resolveMetricBucket('duration', 499)).toBe('<0.5s')
    expect(resolveMetricBucket('duration', 500)).toBe('0.5-1s')
    expect(resolveMetricBucket('duration', 999)).toBe('0.5-1s')
    expect(resolveMetricBucket('duration', 1_000)).toBe('1-2s')
  })

  it('逐档扫一遍边界，没有档被跳过', () => {
    const buckets = METRIC_BUCKETS.duration
    for (const [index, bucket] of buckets.entries()) {
      expect(resolveMetricBucket('duration', bucket.max - 1)).toBe(bucket.label)
      const next = buckets[index + 1]
      if (next) expect(resolveMetricBucket('duration', bucket.max)).toBe(next.label)
    }
  })

  it('超过最后一档上界的值归最后一档，不掉出桶表', () => {
    const buckets = METRIC_BUCKETS.duration
    const last = buckets[buckets.length - 1]
    expect(resolveMetricBucket('duration', last.max)).toBe(last.label)
    expect(resolveMetricBucket('duration', Number.MAX_VALUE)).toBe(last.label)
  })

  it('负数归第一档', () => {
    expect(resolveMetricBucket('duration', -1)).toBe('<0.5s')
    expect(resolveMetricBucket('duration', -600_000)).toBe('<0.5s')
  })

  it('NaN 与 Infinity 归第一档，既不抛错也不返回空串', () => {
    for (const dirty of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(resolveMetricBucket('duration', dirty)).toBe('<0.5s')
    }
  })

  it('任何输入都落在桶表声明的 label 里', () => {
    const labels = METRIC_BUCKETS.duration.map(bucket => bucket.label)
    const samples = [0, 1, 499, 500, 2_999, 30_000, 599_999, 600_000, 86_400_000, -5, Number.NaN]
    for (const value of samples) {
      expect(labels).toContain(resolveMetricBucket('duration', value))
    }
  })
})

describe('METRIC_BUCKETS', () => {
  it('12 档，上界严格递增，最后一档兜底到 MAX_SAFE_INTEGER', () => {
    const buckets = METRIC_BUCKETS.duration
    expect(buckets).toHaveLength(12)
    for (let index = 1; index < buckets.length; index += 1) {
      expect(buckets[index].max).toBeGreaterThan(buckets[index - 1].max)
    }
    expect(buckets[buckets.length - 1].max).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('label 与 upper 各自不重复：图例和累计曲线靠它们区分档位', () => {
    const buckets = METRIC_BUCKETS.duration
    expect(new Set(buckets.map(bucket => bucket.label)).size).toBe(buckets.length)
    expect(new Set(buckets.map(bucket => bucket.upper)).size).toBe(buckets.length)
  })
})
