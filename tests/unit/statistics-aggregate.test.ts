/**
 * 纯聚合层的口径。
 *
 * 这个文件的 import 图刻意只到 `statisticsAggregate` → `db/metric-buckets`（后者零 import）：
 * `src/module/db/index` 有三个顶层 await，测试静态 import 到它就会连锁炸十个无关单测
 * （全挂在宿主 `lib/config/config.js`）。加断言时别顺手从 `db/statistics` 取东西。
 *
 * 真库写入 → 查询 → 聚合的端到端断言归 `tests/integration/statistics-db.test.ts`，
 * 模板渲染归渲染侧的用例，这里只验「行 → 图表数据」这一段变换。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { METRIC_BUCKETS } from '../../src/module/db/metric-buckets'
import type { GlobalAggregateInput, GroupAggregateInput } from '../../src/module/utils/statistics/statistics-aggregate'
import {
  aggregateGlobal,
  aggregateGroup,
  bucketIndexOf,
  buildDateWindow,
  buildMetricDistributions,
  buildWeekdayAverages,
  fiveNumberSummary,
  startOfLocalDay,
  sumBy,
  toSegments,
  TOP_USER_LIMIT,
  TREND_DAYS,
  trimEmptyBuckets,
  USER_GROUP_BUCKETS,
  weekdayIndexOf
} from '../../src/module/utils/statistics/statistics-aggregate'

/**
 * 2026-03-15 是周日，往前数 30 天的窗口从 2026-02-14（周六）起：周六、周日各出现 5 次、其余各 4 次，
 * 正好是「周内日均必须除以出现天数」那条口径的反例现场。取本地正午，任何时区下 UTC 日期都还是 3-15。
 */
const FIXED_NOW = new Date(2026, 2, 15, 12, 0, 0)
const WINDOW_START = '2026-02-14'
const WINDOW_END = '2026-03-15'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(FIXED_NOW)
})

afterEach(() => {
  vi.useRealTimers()
})

const groupInput = (overrides: Partial<GroupAggregateInput> = {}): GroupAggregateInput => ({
  groupStats: [],
  groupHistory: [],
  hourRows: [],
  workTypeRows: [],
  metricRows: [],
  globalHistory: [],
  activeDays: 0,
  uniqueUsers: 0,
  ...overrides
})

const globalInput = (overrides: Partial<GlobalAggregateInput> = {}): GlobalAggregateInput => ({
  allStats: [],
  historyData: [],
  firstSeen: [],
  workTypeRows: [],
  metricRows: [],
  ...overrides
})

describe('buildDateWindow', () => {
  it('升序铺满 N 天，末格是今天', () => {
    const windowDates = buildDateWindow(TREND_DAYS)
    expect(windowDates).toHaveLength(TREND_DAYS)
    expect(windowDates[0]).toBe(WINDOW_START)
    expect(windowDates[TREND_DAYS - 1]).toBe(WINDOW_END)
    expect([...windowDates].sort()).toEqual(windowDates)
  })
})

describe('weekdayIndexOf', () => {
  it('0 是周一、6 是周日，不跟着 getUTCDay 的周日起点走', () => {
    expect(weekdayIndexOf('2026-03-09')).toBe(0)
    expect(weekdayIndexOf('2026-03-14')).toBe(5)
    expect(weekdayIndexOf('2026-03-15')).toBe(6)
  })
})

describe('trimEmptyBuckets', () => {
  const mk = (counts: number[]) =>
    [
      { label: '<0.5s', upper: '≤0.5s', count: counts[0] },
      { label: '0.5-1s', upper: '≤1s', count: counts[1] },
      { label: '1-2s', upper: '≤2s', count: counts[2] },
      { label: '2-3s', upper: '≤3s', count: counts[3] },
      { label: '3-5s', upper: '≤5s', count: counts[4] },
      { label: '5-10s', upper: '≤10s', count: counts[5] },
      { label: '10-20s', upper: '≤20s', count: counts[6] }
    ].slice(0, counts.length)

  it('整体偏慢时，前面没数据的快档会被裁掉', () => {
    // 只有 5-10s 和 10-20s 有数据 —— 不裁的话横轴左边五格全是 0
    const trimmed = trimEmptyBuckets(mk([0, 0, 0, 0, 0, 40, 60]))
    expect(trimmed.map((bucket) => bucket.label), '数据范围 + 左边一个空档').toEqual(['3-5s', '5-10s', '10-20s'])
  })

  it('整体偏快时，后面没数据的慢档会被裁掉', () => {
    const trimmed = trimEmptyBuckets(mk([70, 30, 0, 0, 0, 0, 0]))
    expect(trimmed.map((bucket) => bucket.label), '数据范围 + 右边一个空档').toEqual(['<0.5s', '0.5-1s', '1-2s'])
  })

  it('只剩一个数据档时，左右各留一个空档撑着，不至于退化成孤点', () => {
    const trimmed = trimEmptyBuckets(mk([0, 0, 0, 100, 0, 0, 0]))
    expect(trimmed.map((bucket) => bucket.label)).toEqual(['1-2s', '2-3s', '3-5s'])
  })

  it('数据贴着边界时，空档被数组边界夹住，不会越界', () => {
    // 最后一个档有数据 → 右边没有空档可留，只剩左边那个
    expect(trimEmptyBuckets(mk([0, 0, 0, 0, 0, 0, 50])).map((bucket) => bucket.label)).toEqual(['5-10s', '10-20s'])
    // 第一个档就有数据 → 左边没有空档可留
    expect(trimEmptyBuckets(mk([50, 0, 0, 0, 0, 0, 0])).map((bucket) => bucket.label)).toEqual(['<0.5s', '0.5-1s'])
  })

  it('两端都有数据时原样保留', () => {
    expect(trimEmptyBuckets(mk([10, 20, 30, 20, 10, 5, 5]))).toHaveLength(7)
  })

  it('整条都没数据时返回空数组，上层据此不渲染这张图', () => {
    expect(trimEmptyBuckets(mk([0, 0, 0, 0, 0, 0, 0]))).toEqual([])
  })
})

describe('buildMetricDistributions', () => {
  it('按 METRIC_BUCKETS 的定义顺序补齐，不是字典序', () => {
    // 行故意乱序给，且挑的三个档在字典序下会被打乱：'10-20s' 排在 '2-3s' 前面
    const buckets = buildMetricDistributions([
      { metric: 'duration', bucket: '10-20s', count: 1 },
      { metric: 'duration', bucket: '1-2s', count: 5 },
      { metric: 'duration', bucket: '3-5s', count: 3 }
    ])[0].buckets
    const labels = buckets.map((bucket) => bucket.label)

    expect(labels).toEqual(['0.5-1s', '1-2s', '2-3s', '3-5s', '5-10s', '10-20s', '20-30s'])
    expect(labels, '字典序会把 10-20s 提到 2-3s 前面').not.toEqual([...labels].sort())
    // 定义顺序必须是 METRIC_BUCKETS 的子序列
    const defined = METRIC_BUCKETS.duration.map((bucket) => bucket.label)
    expect(labels).toEqual(defined.filter((label) => labels.includes(label)))
  })

  it('缺的档补 0，累计口径标签跟着一起带出来', () => {
    const buckets = buildMetricDistributions([
      { metric: 'duration', bucket: '1-2s', count: 5 },
      { metric: 'duration', bucket: '3-5s', count: 3 }
    ])[0].buckets
    expect(buckets.find((bucket) => bucket.label === '2-3s')?.count).toBe(0)
    expect(buckets.map((bucket) => bucket.upper)).toEqual(['≤1s', '≤2s', '≤3s', '≤5s', '≤10s'])
  })

  it('一条都没采到时整个指标被丢掉', () => {
    expect(buildMetricDistributions([])).toEqual([])
  })
})

describe('buildWeekdayAverages', () => {
  it('窗口本身就不是整周 —— 这正是必须取日均的原因', () => {
    const windowDates = buildDateWindow(TREND_DAYS)
    const occurrences = new Array<number>(7).fill(0)
    for (const date of windowDates) occurrences[weekdayIndexOf(date)] += 1

    expect(windowDates, `${TREND_DAYS} 天 = 4 周 + 2 天`).toHaveLength(TREND_DAYS)
    expect(Math.max(...occurrences), '有两个星期几会出现 5 次').toBe(5)
    expect(occurrences.filter((count) => count === 5), '而且只有两个').toHaveLength(2)
    expect(occurrences.filter((count) => count === 4), '其余五个各 4 次').toHaveLength(5)
  })

  it('每天解析量相同时，七个星期几的日均必须相等', () => {
    const windowDates = buildDateWindow(TREND_DAYS)
    const rows = windowDates.map((date) => ({ date, count: 10 }))

    expect(buildWeekdayAverages(windowDates, rows), '每天都是 10 次，日均就该处处是 10').toEqual([10, 10, 10, 10, 10, 10, 10])

    // 对照：按星期几直接求和的老做法在完全均匀的数据上也会凭空拉开 25%，出现 5 次的星期几看着「更活跃」
    const naive = new Array<number>(7).fill(0)
    for (const row of rows) naive[weekdayIndexOf(row.date)] += row.count
    expect(Math.max(...naive) / Math.min(...naive), '求和口径凭空拉开 25%').toBeCloseTo(1.25, 2)
  })

  it('分母是「窗口里有几天」，不是「有几天有数据」', () => {
    const windowDates = buildDateWindow(TREND_DAYS)
    const occurrences = new Array<number>(7).fill(0)
    for (const date of windowDates) occurrences[weekdayIndexOf(date)] += 1

    // 只有一天有数据，且那天恰好落在出现 5 次的那个星期几上：日均应当是 100 / 5 = 20，而不是 100 / 1 = 100
    const busyIndex = occurrences.indexOf(5)
    const busyDate = windowDates.filter((date) => weekdayIndexOf(date) === busyIndex)[0]
    expect(buildWeekdayAverages(windowDates, [{ date: busyDate, count: 100 }])[busyIndex]).toBe(20)
  })
})

describe('bucketIndexOf', () => {
  it('判据是 value < max，正好等于上界的值进下一档', () => {
    expect(bucketIndexOf(USER_GROUP_BUCKETS, 1)).toBe(0)
    expect(bucketIndexOf(USER_GROUP_BUCKETS, 2)).toBe(1)
    expect(bucketIndexOf(USER_GROUP_BUCKETS, 3)).toBe(1)
    expect(bucketIndexOf(USER_GROUP_BUCKETS, 4)).toBe(2)
  })

  it('超出最后一档上界的值归最后一格，不返回 -1', () => {
    expect(bucketIndexOf([{ max: 10 }, { max: 20 }], 999)).toBe(1)
    expect(bucketIndexOf([{ max: 10 }, { max: 20 }], 20)).toBe(1)
  })
})

describe('sumBy', () => {
  it('同 key 归并、丢掉 0、按次数降序', () => {
    expect(sumBy([
      { key: 'zero', count: 0 },
      { key: 'a', count: 2 },
      { key: 'b', count: 9 },
      { key: 'a', count: 3 },
      { key: 'd', count: 1 }
    ])).toEqual([
      { key: 'b', count: 9 },
      { key: 'a', count: 5 },
      { key: 'd', count: 1 }
    ])
  })

  it('全是 0 时返回空数组', () => {
    expect(sumBy([{ key: 'a', count: 0 }, { key: 'b', count: 0 }])).toEqual([])
  })
})

describe('fiveNumberSummary', () => {
  it('分位走线性插值再 Math.round，不是取最近的那个样本', () => {
    // 只有 0 和 10 两个样本：取最近样本的话 Q1/中位/Q3 只能是 0 或 10
    expect(fiveNumberSummary([0, 10])).toEqual([0, 3, 5, 8, 10])
  })

  it('先排序再取分位，输入顺序不影响结果且原数组不被改动', () => {
    const values = [10, 0]
    expect(fiveNumberSummary(values)).toEqual([0, 3, 5, 8, 10])
    expect(values, '不得就地排序调用方的数组').toEqual([10, 0])
  })

  it('样本数够时分位正好落在样本上', () => {
    expect(fiveNumberSummary([1, 2, 3, 4, 5])).toEqual([1, 2, 3, 4, 5])
  })

  it('空数组返回全 0，调用方按 count 过滤掉这种档', () => {
    expect(fiveNumberSummary([])).toEqual([0, 0, 0, 0, 0])
  })
})

describe('aggregateGroup', () => {
  it('T5：平台明细之和等于总量，平台人数与人均保留', () => {
    const aggregated = aggregateGroup(groupInput({
      groupStats: [
        { platform: 'douyin', userId: 'u1', parseCount: 3 },
        { platform: 'bilibili', userId: 'u1', parseCount: 2 },
        { platform: 'douyin', userId: 'u2', parseCount: 4 }
      ],
      uniqueUsers: 2
    }))

    expect(aggregated.groupTotalParses).toBe(9)
    expect(aggregated.topPlatform).toBe('douyin')
    expect(aggregated.parsesPerUser).toBeCloseTo(4.5)
    expect(aggregated.platformData.reduce((sum, item) => sum + item.count, 0)).toBe(9)
    expect(aggregated.platformData.find((item) => item.platform === 'douyin')?.users).toBe(2)

    expect(aggregated.platformData).toEqual([
      { platform: 'douyin', count: 7, users: 2 },
      { platform: 'bilibili', count: 2, users: 1 }
    ])
    expect(aggregated.groupUniqueUsers).toBe(2)
  })

  it('趋势补齐整个窗口、时段补满 24 格', () => {
    const aggregated = aggregateGroup(groupInput({
      groupStats: [
        { platform: 'douyin', userId: 'u1', parseCount: 2 },
        { platform: 'bilibili', userId: 'u1', parseCount: 4 }
      ],
      groupHistory: [{ date: WINDOW_END, parseCount: 6 }],
      hourRows: [
        { hour: 0, platform: 'douyin', parseCount: 2 },
        { hour: 23, platform: 'bilibili', parseCount: 4 }
      ],
      uniqueUsers: 1
    }))

    expect(aggregated.trend).toHaveLength(TREND_DAYS)
    expect(aggregated.trend[TREND_DAYS - 1]).toEqual({ date: WINDOW_END, count: 6 })
    expect(aggregated.trend.filter((point) => point.count > 0), '断档补 0 而不是被跳过').toHaveLength(1)

    expect(aggregated.hourly).toHaveLength(24)
    expect(aggregated.hourly[0]).toBe(2)
    expect(aggregated.hourly[23]).toBe(4)
    for (const series of aggregated.platformHourly) {
      expect(series.values, '矩阵固定 24 列').toHaveLength(24)
      const seriesTotal = series.values.reduce((sum, value) => sum + value, 0)
      expect(seriesTotal).toBe(aggregated.platformData.find((item) => item.platform === series.platform)?.count)
    }
  })

  it('T5：群聚合不再承担排行，超过十人的汇总仍完整', () => {
    const aggregated = aggregateGroup(groupInput({
      groupStats: Array.from({ length: TOP_USER_LIMIT + 5 }, (_, index) => ({
        platform: 'douyin' as const,
        userId: `u${index}`,
        parseCount: index + 1
      })),
      uniqueUsers: TOP_USER_LIMIT + 5
    }))
    expect(aggregated).not.toHaveProperty('topUserRows')
    expect(aggregated.groupTotalParses).toBe(120)
    expect(aggregated.groupUniqueUsers).toBe(15)
    expect(aggregated.parsesPerUser).toBe(8)
    expect(aggregated.platformData).toEqual([{ platform: 'douyin', count: 120, users: 15 }])
  })

  it('T5：原群基准、活跃天数、形态与耗时保持原口径', () => {
    const aggregated = aggregateGroup(groupInput({
      activeDays: 8,
      globalHistory: [{ totalParses: 100 }, { totalParses: 20 }],
      workTypeRows: [{ workType: 'video', parseCount: 2 }, { workType: 'video', parseCount: 1 }],
      metricRows: [{ metric: 'duration', bucket: '<0.5s', count: 3 }]
    }))
    expect(aggregated.activeDays).toBe(8)
    expect(aggregated.globalDailyAverage).toBe(60)
    expect(aggregated.workTypes).toEqual([{ workType: 'video', count: 3 }])
    expect(aggregated.metrics).toEqual([{
      metric: 'duration',
      buckets: [
        { label: '<0.5s', upper: '≤0.5s', count: 3 },
        { label: '0.5-1s', upper: '≤1s', count: 0 }
      ]
    }])
  })
})

describe('toSegments', () => {
  it('T4：复用平台分段，按次数降序且不保留零平台', () => {
    expect(toSegments(new Map([
      ['xiaohongshu', 1], ['kuaishou', 2], ['douyin', 4], ['bilibili', 3]
    ]))).toEqual([
      { platform: 'douyin', count: 4 }, { platform: 'bilibili', count: 3 },
      { platform: 'kuaishou', count: 2 }, { platform: 'xiaohongshu', count: 1 }
    ])
    expect(toSegments(new Map([['douyin', 3], ['bilibili', 2], ['kuaishou', 0]])))
      .toEqual([{ platform: 'douyin', count: 3 }, { platform: 'bilibili', count: 2 }])
  })

  it('T4：全零、空 Map 与缺省均为空分段', () => {
    expect(toSegments(new Map([['douyin', 0], ['bilibili', 0], ['kuaishou', 0], ['xiaohongshu', 0]]))).toEqual([])
    expect(toSegments(new Map())).toEqual([])
    expect(toSegments()).toEqual([])
  })
})

describe('aggregateGlobal', () => {
  it('群组增长：窗口外的老群计入起点基数，不是从 0 长起来', () => {
    const aggregated = aggregateGlobal(globalInput({
      firstSeen: [
        { groupId: 'old1', firstSeen: '2025-06-01T08:00:00Z' },
        { groupId: 'old2', firstSeen: '2026-01-20T08:00:00Z' },
        { groupId: 'new1', firstSeen: '2026-03-01T08:00:00Z' },
        { groupId: 'new2', firstSeen: `${WINDOW_END}T08:00:00Z` }
      ]
    }))

    expect(aggregated.groupGrowth).toHaveLength(TREND_DAYS)
    expect(aggregated.groupGrowth[0], '起点就该是两个老群，丢掉它们曲线会从 0 起').toEqual({ date: WINDOW_START, count: 2 })
    expect(aggregated.groupGrowth.find((point) => point.date === '2026-03-01')?.count).toBe(3)
    expect(aggregated.groupGrowth[TREND_DAYS - 1].count, '终点等于累计群数').toBe(4)

    for (let i = 1; i < aggregated.groupGrowth.length; i++) {
      expect(aggregated.groupGrowth[i].count).toBeGreaterThanOrEqual(aggregated.groupGrowth[i - 1].count)
    }
  })

  it('群沉默分布按自然日数，不是 24 小时整除', () => {
    // 全部用本地时间构造，startOfLocalDay 两边都落在本地零点上，不受运行机器时区影响
    const atLocal = (day: number, hour: number) => new Date(2026, 2, day, hour, 0).toISOString()
    const nowMs = new Date(2026, 2, 15, 9, 30).getTime()
    const lastNight = atLocal(14, 23)

    expect((nowMs - new Date(lastNight).getTime()) / 3600000, '昨晚 23:00 距现在不足 24 小时').toBeLessThan(24)

    const aggregated = aggregateGlobal(globalInput({
      allStats: [
        { groupId: 'justNow', userId: 'u1', platform: 'douyin', parseCount: 1, updatedAt: atLocal(15, 8) },
        { groupId: 'lastNight', userId: 'u2', platform: 'douyin', parseCount: 1, updatedAt: lastNight },
        { groupId: 'lastWeek', userId: 'u3', platform: 'douyin', parseCount: 1, updatedAt: atLocal(8, 12) }
      ],
      nowMs
    }))

    const byLabel = new Map(aggregated.silenceBuckets.map((bucket) => [bucket.label, bucket.count]))
    expect(byLabel.get('今天'), '24 小时整除会把昨晚那个群也算进来').toBe(1)
    expect(byLabel.get('1-7天'), '昨晚 23:00 是 1 天前，上周那次是 7 天前').toBe(2)
    expect(byLabel.get('8-30天')).toBe(0)
  })

  it('startOfLocalDay 把同一天的不同时刻归到同一个零点', () => {
    expect(startOfLocalDay(new Date(2026, 2, 14, 23, 59).toISOString()))
      .toBe(startOfLocalDay(new Date(2026, 2, 14, 0, 1).toISOString()))
    expect(startOfLocalDay(new Date(2026, 2, 15, 0, 1).toISOString()) - startOfLocalDay(new Date(2026, 2, 14, 23, 59).toISOString()))
      .toBe(86400000)
  })

  it('用户活跃度热力图收全部用户，不做 TopN 截断', () => {
    const userCount = 25
    const groupCount = TOP_USER_LIMIT + 2
    const allStats: GlobalAggregateInput['allStats'] = Array.from({ length: userCount }, (_, index) => ({
      groupId: `g${index % groupCount}`,
      userId: `u${index}`,
      platform: 'douyin',
      parseCount: (index + 1) * 10,
      updatedAt: `${WINDOW_END}T08:00:00Z`
    }))

    const aggregated = aggregateGlobal(globalInput({ allStats }))

    const heatTotal = aggregated.userActivity.cells.reduce((sum, [, , count]) => sum + count, 0)
    expect(heatTotal, '热力图必须覆盖全部用户').toBe(userCount)
    expect(aggregated.userActivity.cells.length, '样本跨了三个解析量档').toBe(3)
    expect(aggregated.userActivity.max).toBe(Math.max(...aggregated.userActivity.cells.map(([, , count]) => count)))
    expect(aggregated.userActivity.xLabels).toHaveLength(USER_GROUP_BUCKETS.length)

    // 对照：同一批数据里群排行是截断的，热力图一个都不能少
    expect(aggregated.totalGroups).toBe(groupCount)
    expect(aggregated.topGroupRows).toHaveLength(TOP_USER_LIMIT)
  })

  it('分平台趋势的每条序列长度与日期轴一致，求和等于该平台总次数', () => {
    const aggregated = aggregateGlobal(globalInput({
      allStats: [
        { groupId: 'g1', userId: 'u1', platform: 'douyin', parseCount: 4, updatedAt: `${WINDOW_END}T08:00:00Z` },
        { groupId: 'g1', userId: 'u2', platform: 'bilibili', parseCount: 2, updatedAt: `${WINDOW_END}T08:00:00Z` }
      ],
      historyData: [
        { date: WINDOW_END, totalParses: 6, douyin: 4, bilibili: 2, kuaishou: 0, xiaohongshu: 0 }
      ]
    }))

    expect(aggregated.platformTrend.dates).toHaveLength(TREND_DAYS)
    expect(aggregated.platformTrend.series).toHaveLength(aggregated.platformData.length)
    for (const series of aggregated.platformTrend.series) {
      expect(series.values).toHaveLength(TREND_DAYS)
      const seriesTotal = series.values.reduce((sum, value) => sum + value, 0)
      expect(seriesTotal, `${series.platform} 的趋势之和应等于该平台总次数`)
        .toBe(aggregated.platformData.find((item) => item.platform === series.platform)?.count)
    }
    expect(aggregated.dailyAverage).toBeCloseTo(6 / TREND_DAYS)
  })

  it('T13：固定 30 天只在末日记 6 次，日均 0.2，五个周日均值 1', () => {
    const aggregated = aggregateGlobal(globalInput({
      allStats: [
        { groupId: 'g1', userId: 'u1', platform: 'douyin', parseCount: 4, updatedAt: '2026-03-15T08:00:00Z' },
        { groupId: 'g1', userId: 'u2', platform: 'bilibili', parseCount: 2, updatedAt: '2026-03-15T08:00:00Z' },
        { groupId: 'g1', userId: 'u1', platform: 'kuaishou', parseCount: 1, updatedAt: '2026-01-01T08:00:00Z' },
        { groupId: 'g1', userId: 'u1', platform: 'xiaohongshu', parseCount: 1, updatedAt: '2026-01-01T08:00:00Z' }
      ],
      historyData: [{ date: '2026-03-15', totalParses: 6, douyin: 4, bilibili: 2, kuaishou: 0, xiaohongshu: 0 }]
    }))

    expect(aggregated.trend).toHaveLength(30)
    expect(aggregated.trend[0]).toEqual({ date: '2026-02-14', count: 0 })
    expect(aggregated.trend.slice(0, 29).map(point => point.count)).toEqual(new Array(29).fill(0))
    expect(aggregated.trend[29]).toEqual({ date: '2026-03-15', count: 6 })
    expect(aggregated.dailyAverage).toBe(0.2)
    expect(aggregated.weekday).toEqual([0, 0, 0, 0, 0, 0, 1])
    expect(aggregated.platformTrend.series.map(series => [series.platform, series.values[29]])).toEqual([
      ['douyin', 4], ['bilibili', 2], ['kuaishou', 0], ['xiaohongshu', 0]
    ])
    expect(aggregated.trendCompleteFrom).toBeUndefined()
  })

  it('T14：真实空输入的群数、人数、累计、平台与趋势全部为空或零', () => {
    const aggregated = aggregateGlobal(globalInput())
    expect(aggregated).toMatchObject({
      totalGroups: 0,
      totalUsers: 0,
      totalParses: 0,
      activePlatforms: 0,
      platformData: [],
      topGroupRows: [],
      workTypes: [],
      metrics: [],
      dailyAverage: 0,
      platformTrend: { series: [] },
      userActivity: {
        cells: [],
        max: 0
      },
      groupActivity: []
    })
    expect(aggregated.trend.map(point => point.count)).toEqual(new Array(30).fill(0))
    expect(aggregated.trendCompleteFrom).toBeUndefined()
  })

  it('T15：兼容显式历史起点，但省略时不从群首次出现时间推断', () => {
    const input = globalInput({ firstSeen: [{ groupId: 'g1', firstSeen: '2020-01-01T00:00:00Z' }] })
    expect(aggregateGlobal(input).trendCompleteFrom).toBeUndefined()
    expect(aggregateGlobal({ ...input, historyCompleteFrom: '2026-03-01' }).trendCompleteFrom).toBe('2026-03-01')
  })
})
