import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GroupUserRankingRow, MediaMetricsSummary } from '../../src/types/database'
import type { CommandEvent } from '../../src/types/message'
import { buildDitherAvatar } from '../../src/module/utils/render/dither-avatar'
import { buildPushListGroupInfo } from '../../src/module/platform/common/push-list'
import type { aggregateGlobal, aggregateGroup } from '../../src/module/utils/statistics/statistics-aggregate'
import type { buildGroupUserRanking } from '../../src/module/utils/statistics/user-ranking'
import type { MediaMetricsView } from '../../src/module/utils/statistics/media-metrics-view'

const doubles = vi.hoisted(() => ({
  getStatisticsDB: vi.fn(),
  render: vi.fn(),
  db: {
    getGroupStatistics: vi.fn(),
    getGroupRecentHistory: vi.fn(),
    getGroupHourStats: vi.fn(),
    getGroupWorkTypeStats: vi.fn(),
    getGroupMetricStats: vi.fn(),
    getRecentHistory: vi.fn(),
    getGroupActiveDays: vi.fn(),
    getGroupUniqueUsers: vi.fn(),
    getGlobalSummary: vi.fn(),
    getGroupUserRanking: vi.fn(),
    getGroupMediaSummary: vi.fn(),
    getAllStatistics: vi.fn(),
    getGlobalGroupRecentHistory: vi.fn(),
    getHistoryCompleteFrom: vi.fn(),
    getGlobalWorkTypeStats: vi.fn(),
    getGroupFirstSeen: vi.fn(),
    getGlobalMetricStats: vi.fn(),
    getGlobalMediaSummary: vi.fn()
  }
}))

vi.mock('../../src/module/db/index', () => ({
  PRIVATE_GROUP_ID: 'private',
  getStatisticsDB: doubles.getStatisticsDB
}))

vi.mock('../../src/module/utils/index', async () => ({
  ...await import('../../src/module/utils/statistics/statistics-aggregate'),
  Render: doubles.render
}))

class PluginDouble {
  constructor (options: Record<string, unknown>) {
    Object.assign(this, options)
  }
}

vi.stubGlobal('plugin', PluginDouble)
const { kkkStatistics: KkkStatistics } = await import('../../src/apps/statistics')

type GroupPayload = ReturnType<typeof aggregateGroup> & {
  groupAvatar: string
  groupName: string
  groupMemberCount?: number
  topUsers: ReturnType<typeof buildGroupUserRanking>
}
type GlobalPayload = Omit<ReturnType<typeof aggregateGlobal>, 'topGroupRows'> & {
  statsSince?: string
  topGroups: Array<{ groupId: string; name: string; avatar: string }>
  mediaMetrics?: MediaMetricsView
}

const emptyMedia = (): MediaMetricsSummary => ({
  mediaCount: 0,
  videoCount: 0,
  audioCount: 0,
  totalDurationMs: 0,
  videoDurationMs: 0,
  audioDurationMs: 0,
  durationSamples: 0,
  totalBytes: 0,
  successCount: 0,
  failureCount: 0,
  platforms: {
    douyin: { mediaCount: 0, totalDurationMs: 0, durationSamples: 0, totalBytes: 0 },
    bilibili: { mediaCount: 0, totalDurationMs: 0, durationSamples: 0, totalBytes: 0 },
    kuaishou: { mediaCount: 0, totalDurationMs: 0, durationSamples: 0, totalBytes: 0 },
    xiaohongshu: { mediaCount: 0, totalDurationMs: 0, durationSamples: 0, totalBytes: 0 }
  }
})

const makeEvent = () => {
  const reply = vi.fn().mockResolvedValue(true)
  const event = {
    msg: '#kkk解析统计',
    group_id: 'guild-A',
    group_name: '事件群名',
    reply
  } as CommandEvent
  return { event, reply }
}

const runGroup = async () => {
  const { event, reply } = makeEvent()
  expect(await new KkkStatistics().groupStatistics(event)).toBe(true)
  expect(doubles.render).toHaveBeenCalledTimes(1)
  expect(doubles.render.mock.calls[0]?.[0]).toBe('statistics/group')
  expect(reply).toHaveBeenCalledExactlyOnceWith('render-sentinel')
  expect.soft(doubles.db.getGroupUserRanking).toHaveBeenCalledExactlyOnceWith('guild-A', 10)
  return doubles.render.mock.calls[0]?.[1] as GroupPayload
}

const runGlobal = async () => {
  const { event, reply } = makeEvent()
  expect(await new KkkStatistics().globalStatistics(event)).toBe(true)
  expect(doubles.render).toHaveBeenCalledTimes(1)
  expect(doubles.render.mock.calls[0]?.[0]).toBe('statistics/global')
  expect(reply).toHaveBeenCalledExactlyOnceWith('render-sentinel')
  expect.soft(doubles.db.getGlobalGroupRecentHistory).toHaveBeenCalledExactlyOnceWith()
  expect.soft(doubles.db.getRecentHistory).not.toHaveBeenCalled()
  expect.soft(doubles.db.getHistoryCompleteFrom).not.toHaveBeenCalled()
  return doubles.render.mock.calls[0]?.[1] as GlobalPayload
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-03-15T12:00:00Z'))
  vi.stubGlobal('Bot', {
    gl: new Map([['guild-A', { group_name: '缓存群名', member_count: 12 }]]),
    gml: new Map([['guild-A', new Map([
      ['b', { card: '乙\n第二行' }],
      ['a', { nickname: '甲' }]
    ])]]),
    pickGroup: vi.fn(() => ({
      getAvatarUrl: () => undefined,
      pickMember: (userId: string) => ({ getAvatarUrl: () => `https://avatar.test/${userId}.png` })
    }))
  })
  doubles.getStatisticsDB.mockResolvedValue(doubles.db)
  doubles.render.mockResolvedValue('render-sentinel')
  for (const key of [
    'getGroupStatistics', 'getGroupRecentHistory', 'getGroupHourStats',
    'getGroupWorkTypeStats', 'getGroupMetricStats', 'getRecentHistory',
    'getGroupUserRanking', 'getAllStatistics', 'getGlobalGroupRecentHistory',
    'getGlobalWorkTypeStats', 'getGroupFirstSeen', 'getGlobalMetricStats'
  ] as const) doubles.db[key].mockResolvedValue([])
  doubles.db.getGroupActiveDays.mockResolvedValue(0)
  doubles.db.getGroupUniqueUsers.mockResolvedValue(0)
  doubles.db.getGlobalSummary.mockResolvedValue({
    totalGroups: 0,
    totalParses: 0,
    totalUsers: 0,
    platformStats: {
      douyin: 0,
      bilibili: 0,
      kuaishou: 0,
      xiaohongshu: 0
    }
  })
  doubles.db.getHistoryCompleteFrom.mockResolvedValue('2020-01-01')
  doubles.db.getGroupMediaSummary.mockResolvedValue(emptyMedia())
  doubles.db.getGlobalMediaSummary.mockResolvedValue(emptyMedia())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('群统计 handler', () => {
  it('T2：SQL 的 a,b 顺序压过原统计与成员表的 b,a 顺序', async () => {
    doubles.db.getGroupStatistics.mockResolvedValue([
      { platform: 'bilibili', userId: 'b', parseCount: 1 },
      { platform: 'douyin', userId: 'a', parseCount: 1 }
    ])
    doubles.db.getGroupUserRanking.mockResolvedValue([
      { userId: 'a', totalParses: 1, douyin: 1, bilibili: 0, kuaishou: 0, xiaohongshu: 0 },
      { userId: 'b', totalParses: 1, douyin: 0, bilibili: 1, kuaishou: 0, xiaohongshu: 0 }
    ])
    const payload = await runGroup()
    expect(payload.topUsers).toEqual([
      {
        userId: 'a',
        name: '甲',
        count: 1,
        segments: [{
          platform: 'douyin',
          count: 1
        }],
        avatar: 'https://avatar.test/a.png'
      },
      {
        userId: 'b',
        name: '乙\n第二行',
        count: 1,
        segments: [{
          platform: 'bilibili',
          count: 1
        }],
        avatar: 'https://avatar.test/b.png'
      }
    ])
    expect(payload.groupName).toBe('事件群名')
    expect(payload.groupMemberCount).toBe(12)
  })

  it('T3：原统计有十一人时仅保留 SQL 十行，不补回第十一人', async () => {
    doubles.db.getGroupStatistics.mockResolvedValue(Array.from({ length: 11 }, (_, index) => ({
      userId: `user-${index}`,
      platform: 'douyin',
      parseCount: 100 - index
    })))
    const sqlRows: GroupUserRankingRow[] = Array.from({ length: 10 }, (_, index) => ({
      userId: `user-${9 - index}`,
      totalParses: 1,
      douyin: 1,
      bilibili: 0,
      kuaishou: 0,
      xiaohongshu: 0
    }))
    doubles.db.getGroupUserRanking.mockResolvedValue(sqlRows)
    const payload = await runGroup()
    expect(payload.topUsers).toHaveLength(10)
    expect(payload.topUsers.map(entry => ({
      userId: entry.userId,
      count: entry.count,
      segments: entry.segments
    }))).toEqual(sqlRows.map(row => ({
      userId: row.userId,
      count: 1,
      segments: [{
        platform: 'douyin',
        count: 1
      }]
    })))
    expect(payload.topUsers.some(entry => entry.userId === 'user-10')).toBe(false)
  })

  it('T4：四平台分段完整，SQL 零次数行不丢', async () => {
    doubles.db.getGroupUserRanking.mockResolvedValue([
      {
        userId: 'a',
        totalParses: 10,
        douyin: 4,
        bilibili: 3,
        kuaishou: 2,
        xiaohongshu: 1
      },
      {
        userId: 'b',
        totalParses: 0,
        douyin: 0,
        bilibili: 0,
        kuaishou: 0,
        xiaohongshu: 0
      }
    ])
    const payload = await runGroup()
    expect(payload.topUsers).toMatchObject([
      {
        userId: 'a',
        count: 10,
        segments: [
          {
            platform: 'douyin',
            count: 4
          },
          {
            platform: 'bilibili',
            count: 3
          },
          {
            platform: 'kuaishou',
            count: 2
          },
          {
            platform: 'xiaohongshu',
            count: 1
          }
        ]
      },
      {
        userId: 'b',
        count: 0,
        segments: []
      }
    ])
    expect(payload.topUsers).toHaveLength(2)
  })

  it('T4：SQL 空榜时不回退到仍有用户的原统计', async () => {
    doubles.db.getGroupStatistics.mockResolvedValue([{ userId: 'a', platform: 'douyin', parseCount: 20 }])
    expect((await runGroup()).topUsers).toEqual([])
  })

  it('T6：宿主缺群头像，真实群信息空串转成页眉 dither', async () => {
    expect(buildPushListGroupInfo({ group_id: 'guild-A' }).groupAvatar).toBe('')
    const { event, reply } = makeEvent()
    expect(await new KkkStatistics().groupStatistics(event)).toBe(true)
    expect(doubles.render).toHaveBeenCalledExactlyOnceWith('statistics/group', expect.objectContaining({
      groupAvatar: buildDitherAvatar('guild-A')
    }))
    expect(reply).toHaveBeenCalledExactlyOnceWith('render-sentinel')
  })

  it('T7：宿主的非空群头像不被替换', async () => {
    vi.stubGlobal('Bot', {
      gl: new Map(),
      gml: new Map(),
      pickGroup: () => ({ getAvatarUrl: () => 'https://avatar.test/group.png' })
    })
    expect((await runGroup()).groupAvatar).toBe('https://avatar.test/group.png')
  })

  it('T12：群 handler 保留旧混合历史作为日均基准', async () => {
    doubles.db.getRecentHistory.mockResolvedValue([{ totalParses: 100 }, { totalParses: 20 }])
    expect((await runGroup()).globalDailyAverage).toBe(60)
    expect(doubles.db.getRecentHistory).toHaveBeenCalledExactlyOnceWith(30)
    expect(doubles.db.getGlobalGroupRecentHistory).not.toHaveBeenCalled()
  })

  it('私聊仍先回复提示，不取库也不渲染', async () => {
    const reply = vi.fn().mockResolvedValue(true)
    expect(await new KkkStatistics().groupStatistics({ msg: '#kkk解析统计', reply } as CommandEvent)).toBe(true)
    expect(reply).toHaveBeenCalledExactlyOnceWith('此命令仅支持在群聊中使用')
    expect(doubles.getStatisticsDB).not.toHaveBeenCalled()
    expect(doubles.render).not.toHaveBeenCalled()
  })

  it('D4：SQL 排行拒绝时原错误传播，不渲染或回复空榜', async () => {
    const error = new Error('排行读取失败')
    doubles.db.getGroupUserRanking.mockRejectedValue(error)
    const { event, reply } = makeEvent()
    await expect(new KkkStatistics().groupStatistics(event)).rejects.toBe(error)
    expect(doubles.render).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })
})

describe('全局统计 handler', () => {
  it('T15：只调用新群历史无参一次，不读旧历史或完整起点', async () => {
    doubles.db.getRecentHistory.mockRejectedValue(new Error('禁止读取混合历史'))
    doubles.db.getHistoryCompleteFrom.mockRejectedValue(new Error('禁止推断完整起点'))
    const payload = await runGlobal()
    expect(payload.trendCompleteFrom).toBeUndefined()
  })

  it('T13/T16：混合输入只留下群数据，各区域口径一致且不推断完整起点', async () => {
    doubles.db.getAllStatistics.mockResolvedValue([
      {
        groupId: 'guild-A',
        userId: 'a',
        platform: 'douyin',
        parseCount: 4,
        updatedAt: '2026-03-15T08:00:00Z'
      },
      {
        groupId: 'guild-A',
        userId: 'b',
        platform: 'bilibili',
        parseCount: 2,
        updatedAt: '2026-03-15T08:00:00Z'
      },
      {
        groupId: 'private',
        userId: 'private-user',
        platform: 'kuaishou',
        parseCount: 100,
        updatedAt: '2026-03-15T08:00:00Z'
      }
    ])
    doubles.db.getGroupFirstSeen.mockResolvedValue([
      {
        groupId: 'guild-A',
        firstSeen: '2026-03-15T08:00:00Z'
      },
      {
        groupId: 'private',
        firstSeen: '2020-01-01T08:00:00Z'
      }
    ])
    doubles.db.getGlobalGroupRecentHistory.mockResolvedValue([
      {
        date: '2026-03-15',
        totalParses: 6,
        douyin: 4,
        bilibili: 2,
        kuaishou: 0,
        xiaohongshu: 0
      }
    ])
    doubles.db.getRecentHistory.mockResolvedValue([
      {
        date: '2026-03-15',
        totalParses: 106,
        douyin: 4,
        bilibili: 2,
        kuaishou: 100,
        xiaohongshu: 0
      }
    ])
    doubles.db.getGlobalWorkTypeStats.mockResolvedValue([{
      platform: 'douyin',
      workType: 'video',
      parseCount: 1
    }])
    doubles.db.getGlobalMetricStats.mockResolvedValue([{
      metric: 'duration',
      bucket: '0.5-1s',
      count: 1
    }])
    const media = emptyMedia()
    Object.assign(media, {
      mediaCount: 1,
      videoCount: 1,
      totalDurationMs: 30_000,
      videoDurationMs: 30_000,
      durationSamples: 1,
      averageDurationMs: 30_000,
      averageProcessingMs: 500,
      successCount: 1,
      successRate: 1
    })
    media.platforms.douyin = {
      mediaCount: 1,
      totalDurationMs: 30_000,
      durationSamples: 1,
      totalBytes: 0
    }
    doubles.db.getGlobalMediaSummary.mockResolvedValue(media)

    const payload = await runGlobal()
    expect(payload).toMatchObject({
      totalGroups: 1,
      totalUsers: 2,
      totalParses: 6,
      activePlatforms: 2,
      platformData: [
        {
          platform: 'douyin',
          count: 4,
          groups: 1,
          users: 1
        },
        {
          platform: 'bilibili',
          count: 2,
          groups: 1,
          users: 1
        }
      ],
      workTypes: [{
        platform: 'douyin',
        workType: 'video',
        count: 1
      }],
      mediaMetrics: {
        mediaCount: 1,
        videoDurationMs: 30_000,
        averageProcessingMs: 500,
        successRate: 1
      },
      statsSince: '2026-03-15'
    })
    expect(payload.metrics).toEqual([{
      metric: 'duration',
      buckets: [
        { label: '<0.5s', upper: '≤0.5s', count: 0 },
        { label: '0.5-1s', upper: '≤1s', count: 1 },
        { label: '1-2s', upper: '≤2s', count: 0 }
      ]
    }])
    expect(payload.topGroups).toHaveLength(1)
    expect(payload.topGroups[0]).toMatchObject({
      groupId: 'guild-A',
      name: '事件群名',
      avatar: buildDitherAvatar('guild-A')
    })
    expect(payload.trend).toHaveLength(30)
    expect(payload.trend[0]).toEqual({ date: '2026-02-14', count: 0 })
    expect(payload.trend.slice(0, 29).map(point => point.count)).toEqual(new Array(29).fill(0))
    expect(payload.trend[29]).toEqual({ date: '2026-03-15', count: 6 })
    expect(payload.dailyAverage).toBe(0.2)
    expect(payload.weekday).toEqual([0, 0, 0, 0, 0, 0, 1])
    expect(payload.trendCompleteFrom).toBeUndefined()
    expect(payload.groupGrowth[0]?.count).toBe(0)
    expect(payload.groupGrowth[29]?.count).toBe(1)
  })

  it('T14/T16：只有私聊时真实聚合得到整卡全零，不沿用非零 mock', async () => {
    doubles.db.getAllStatistics.mockResolvedValue([
      { groupId: 'private', userId: 'private-user', platform: 'douyin', parseCount: 100, updatedAt: '2026-03-15T08:00:00Z' }
    ])
    doubles.db.getGroupFirstSeen.mockResolvedValue([{ groupId: 'private', firstSeen: '2020-01-01T08:00:00Z' }])
    const payload = await runGlobal()
    expect(payload).toMatchObject({
      totalGroups: 0,
      totalUsers: 0,
      totalParses: 0,
      activePlatforms: 0,
      platformData: [],
      topGroups: [],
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
    expect(payload.statsSince).toBeUndefined()
    expect(payload.trendCompleteFrom).toBeUndefined()
    expect(payload.mediaMetrics).toBeUndefined()
    expect(payload.trend.map(point => point.count)).toEqual(new Array(30).fill(0))
    expect(payload.groupGrowth.map(point => point.count)).toEqual(new Array(30).fill(0))
    expect(payload.sizeBuckets.every(bucket => bucket.count === 0)).toBe(true)
    expect(payload.silenceBuckets.every(bucket => bucket.count === 0)).toBe(true)
  })

  it.each(['getGlobalGroupRecentHistory', 'getGlobalWorkTypeStats', 'getGlobalMediaSummary'] as const)(
    'T16：%s 拒绝时保持失败，不伪装成成功空卡',
    async method => {
      const error = new Error('统计读取失败')
      doubles.db[method].mockRejectedValue(error)
      const { event, reply } = makeEvent()
      await expect(new KkkStatistics().globalStatistics(event)).rejects.toBe(error)
      expect(doubles.render).not.toHaveBeenCalled()
      expect(reply).not.toHaveBeenCalled()
    }
  )
})
