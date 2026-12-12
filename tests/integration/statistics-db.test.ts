import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { buildMediaMetricsView } from '../../src/module/utils/statistics/media-metrics-view'

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginPath: join(tmpdir(), 'kkkkkk-statsdb-unused') }
}))

globalThis.logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn(),
  green: (message: string) => message,
  red: (message: string) => message,
  yellow: (message: string) => message
} as unknown as typeof logger

const { PRIVATE_GROUP_ID, StatisticsDBBase } = await import('../../src/module/db/statistics')
type StatisticsDB = InstanceType<typeof StatisticsDBBase>

const repoDataPath = join(process.cwd(), 'data')
const temporaryDirectories: string[] = []
const openDatabases: StatisticsDB[] = []
let repoDataSnapshot = ''

/*
  时区钉死在 Asia/Shanghai（无夏令时）：`hour` 取本地时区、`date` 取 UTC，两条口径只有
  在 offset ≠ 0 时才区分得开，而 CI runner 是 UTC —— 不钉的话「本地时区」这条钉子在 CI 上恒真空转。
*/
const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
process.env.TZ = 'Asia/Shanghai'

/** 关闭连接，Windows 下未关闭的 SQLite 句柄会阻止删除临时目录 */
const closeDatabase = async (instance: StatisticsDB): Promise<void> => {
  const connection = instance.db
  if (!connection) return
  await new Promise<void>((resolve, reject) => {
    connection.close((error: Error | null) => error ? reject(error) : resolve())
  })
}

/** 记录真实仓库 data/ 的内容指纹，用于证明测试没有写入运行时数据 */
const snapshotRepoData = async (): Promise<string> => {
  if (!existsSync(repoDataPath)) return 'absent'
  const entries = await readdir(repoDataPath)
  const fingerprints = await Promise.all(entries.map(async entry => {
    const info = await stat(join(repoDataPath, entry))
    return `${entry}:${info.size}:${info.mtimeMs}`
  }))
  return fingerprints.sort().join('|')
}

const createStatisticsDB = async () => {
  const dataPath = await mkdtemp(join(tmpdir(), 'kkkkkk-statsdb-'))
  temporaryDirectories.push(dataPath)
  const db = await new StatisticsDBBase(dataPath).init()
  openDatabases.push(db)
  return { db, dataPath }
}

/**
 * 把时钟钉在「当天 UTC 正午」，让写库和断言读到同一个瞬间。
 *
 * 只假 Date 不假定时器：这个文件跑真 sqlite，假定时器会让真实 IO 的回调永远等不到。
 * 取真实当天而不是固定日期：`getGroupRecentHistory` 的 `date('now')` 走 sqlite 自己的
 * 时钟，钉到历史日期会被那个窗口整片过滤掉。正午离 UTC 午夜和整点都最远。
 * @returns 冻结到的那个瞬间
 */
const freezeClockAtUtcNoon = (): Date => {
  const frozen = new Date(`${new Date().toISOString().split('T')[0]}T12:00:00.000Z`)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(frozen)
  return frozen
}

const reopenStatisticsDB = async (dataPath: string) => {
  const db = await new StatisticsDBBase(dataPath).init()
  openDatabases.push(db)
  return db
}

beforeAll(async () => {
  repoDataSnapshot = await snapshotRepoData()
})

afterEach(async () => {
  // 先摘假时钟：下面的清理是真实 IO，且 vitest 会复用 worker 进程，钉住的时钟会泄漏到同 worker 的别的文件
  vi.useRealTimers()
  await Promise.all(openDatabases.splice(0).map(closeDatabase))
  await Promise.all(temporaryDirectories.splice(0).map(async directory => {
    await rm(directory, { recursive: true, force: true })
  }))
})

afterAll(async () => {
  process.env.TZ = systemTimeZone
  expect(await snapshotRepoData()).toBe(repoDataSnapshot)
})

describe('StatisticsDBBase', () => {
  it('creates the database inside the injected data directory', async () => {
    const { db, dataPath } = await createStatisticsDB()

    expect(existsSync(join(dataPath, 'statistics.db'))).toBe(true)
    expect(db.dbPath).toBe(join(dataPath, 'statistics.db'))
  })

  it('seeds the global statistics keys exactly once per database', async () => {
    const { db } = await createStatisticsDB()

    expect(await db.getTotalParses()).toBe(0)
    expect(await db.allQuery('SELECT key FROM GlobalStatistics ORDER BY key')).toEqual([
      { key: 'totalGroups' },
      { key: 'totalParses' }
    ])
  })

  it('inserts a new row on the first parse and increments it afterwards', async () => {
    const { db } = await createStatisticsDB()

    await db.recordParse('group-1', 'user-1', 'douyin')
    expect(await db.getGroupStatistics('group-1')).toMatchObject([
      { groupId: 'group-1', userId: 'user-1', platform: 'douyin', parseCount: 1 }
    ])

    await db.recordParse('group-1', 'user-1', 'douyin')
    expect(await db.getGroupStatistics('group-1')).toMatchObject([
      { groupId: 'group-1', userId: 'user-1', platform: 'douyin', parseCount: 2 }
    ])
  })

  it('ignores parses for unsupported platforms', async () => {
    const { db } = await createStatisticsDB()

    await db.recordParse('group-1', 'user-1', 'unknown')

    expect(await db.getAllStatistics()).toEqual([])
    expect(await db.getTotalParses()).toBe(0)
  })

  it('aggregates unique users, groups and per-platform totals', async () => {
    const { db } = await createStatisticsDB()

    await db.recordParse('group-1', 'user-1', 'douyin')
    await db.recordParse('group-1', 'user-2', 'bilibili')
    await db.recordParse('group-2', 'user-1', 'douyin')

    expect(await db.getGroupUniqueUsers('group-1')).toBe(2)
    expect(await db.getTotalUniqueUsers()).toBe(2)
    expect(await db.getGlobalSummary()).toEqual({
      totalGroups: 2,
      totalParses: 3,
      totalUsers: 2,
      platformStats: {
        douyin: 2,
        bilibili: 1,
        kuaishou: 0,
        xiaohongshu: 0
      }
    })
  })

  it('records one daily history row per date with per-platform counters', async () => {
    const { db } = await createStatisticsDB()

    await db.recordParse('group-1', 'user-1', 'douyin')
    await db.recordParse('group-1', 'user-1', 'kuaishou')

    const history = await db.getRecentHistory(30)
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      totalParses: 2,
      douyin: 1,
      kuaishou: 1,
      bilibili: 0,
      xiaohongshu: 0
    })
  })

  it('keeps existing rows when the same database is initialised again', async () => {
    const { db, dataPath } = await createStatisticsDB()
    await db.recordParse('group-1', 'user-1', 'douyin')

    const reopened = await reopenStatisticsDB(dataPath)

    expect(await reopened.getGroupStatistics('group-1')).toMatchObject([
      { groupId: 'group-1', userId: 'user-1', parseCount: 1 }
    ])
    expect(await reopened.allQuery('SELECT key FROM GlobalStatistics')).toHaveLength(2)
    expect(await reopened.getTotalParses()).toBe(1)
  })

  describe('getGroupUserRanking', () => {
    /** 让 user-N 在 group-1 的某个平台上刷出 count 次解析 */
    const seed = async (
      db: StatisticsDB,
      userId: string,
      platform: 'douyin' | 'bilibili' | 'kuaishou' | 'xiaohongshu',
      count: number
    ): Promise<void> => {
      for (let index = 0; index < count; index += 1) {
        await db.recordParse('group-1', userId, platform)
      }
    }

    it('按总次数降序聚合，并把四个平台拆开', async () => {
      const { db } = await createStatisticsDB()
      await seed(db, 'user-1', 'douyin', 3)
      await seed(db, 'user-1', 'bilibili', 2)
      await seed(db, 'user-2', 'kuaishou', 4)
      await seed(db, 'user-3', 'xiaohongshu', 1)

      expect(await db.getGroupUserRanking('group-1')).toEqual([
        { userId: 'user-1', totalParses: 5, douyin: 3, bilibili: 2, kuaishou: 0, xiaohongshu: 0 },
        { userId: 'user-2', totalParses: 4, douyin: 0, bilibili: 0, kuaishou: 4, xiaohongshu: 0 },
        { userId: 'user-3', totalParses: 1, douyin: 0, bilibili: 0, kuaishou: 0, xiaohongshu: 1 }
      ])
    })

    it('只统计指定群，别的群不串进来', async () => {
      const { db } = await createStatisticsDB()
      await seed(db, 'user-1', 'douyin', 1)
      await db.recordParse('group-2', 'user-1', 'douyin')
      await db.recordParse('group-2', 'user-9', 'douyin')

      expect(await db.getGroupUserRanking('group-1')).toEqual([
        { userId: 'user-1', totalParses: 1, douyin: 1, bilibili: 0, kuaishou: 0, xiaohongshu: 0 }
      ])
    })

    it('limit 生效，且次数打平时按 userId 给出稳定名次', async () => {
      const { db } = await createStatisticsDB()
      await seed(db, 'user-c', 'douyin', 2)
      await seed(db, 'user-a', 'douyin', 2)
      await seed(db, 'user-b', 'douyin', 2)

      const top2 = await db.getGroupUserRanking('group-1', 2)
      expect(top2.map(row => row.userId)).toEqual(['user-a', 'user-b'])
      // 次级键保证同样的数据每次查出同样的顺序
      expect((await db.getGroupUserRanking('group-1')).map(row => row.userId)).toEqual([
        'user-a',
        'user-b',
        'user-c'
      ])
    })

    it('没有任何记录的群返回空数组，而不是抛错', async () => {
      const { db } = await createStatisticsDB()

      expect(await db.getGroupUserRanking('group-does-not-exist')).toEqual([])
    })

    it('T1：跨平台同分按 userId 排序，显式 limit 只截排行', async () => {
      const { db } = await createStatisticsDB()
      await seed(db, 'b', 'bilibili', 1)
      await seed(db, 'a', 'douyin', 1)

      expect(await db.getGroupUserRanking('group-1', 2)).toEqual([
        { userId: 'a', totalParses: 1, douyin: 1, bilibili: 0, kuaishou: 0, xiaohongshu: 0 },
        { userId: 'b', totalParses: 1, douyin: 0, bilibili: 1, kuaishou: 0, xiaohongshu: 0 }
      ])
      expect(await db.getGroupUserRanking('group-1', 1)).toEqual([
        { userId: 'a', totalParses: 1, douyin: 1, bilibili: 0, kuaishou: 0, xiaohongshu: 0 }
      ])
    })
  })

  describe('recordMediaMetrics', () => {
    it('首次解析建行，再次解析在同一行上累加', async () => {
      const { db } = await createStatisticsDB()

      await db.recordMediaMetrics('group-1', 'douyin', [
        { kind: 'video', durationMs: 30_000, bytes: 1_000 }
      ], 'success', 500)
      await db.recordMediaMetrics('group-1', 'douyin', [
        { kind: 'video', durationMs: 10_000, bytes: 2_000 }
      ], 'success', 700)

      // UNIQUE(groupId, platform) 让第二次走 ON CONFLICT 分支，而不是插第二行
      const rows = await db.getGroupMediaMetrics('group-1')
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        mediaCount: 2,
        videoCount: 2,
        videoDurationMs: 40_000,
        durationSamples: 2,
        totalBytes: 3_000,
        processingMs: 1_200,
        processingSamples: 2,
        successCount: 2,
        failureCount: 0
      })
    })

    it('maxDurationMs 取最大值而不是累加，短的那次不会把它压下去', async () => {
      const { db } = await createStatisticsDB()

      await db.recordMediaMetrics('group-1', 'douyin', [{ kind: 'video', durationMs: 90_000 }], 'success')
      await db.recordMediaMetrics('group-1', 'douyin', [{ kind: 'video', durationMs: 5_000 }], 'success')

      expect((await db.getGroupMediaMetrics('group-1'))[0]?.maxDurationMs).toBe(90_000)
    })

    it('拿不到时长的条目只增条数，不污染时长分母', async () => {
      const { db } = await createStatisticsDB()

      // 快手 / 小红书当前的解析路径上就是这样：有媒体但没有时长字段
      await db.recordMediaMetrics('group-1', 'kuaishou', [
        { kind: 'video' },
        { kind: 'video' }
      ], 'success')

      const row = (await db.getGroupMediaMetrics('group-1'))[0]
      expect(row).toMatchObject({ mediaCount: 2, videoCount: 2, durationSamples: 0, videoDurationMs: 0 })
      // 分母为 0 -> 平均值缺省，而不是 0
      expect((await db.getGroupMediaSummary('group-1')).averageDurationMs).toBeUndefined()
    })

    it('音频与视频分开计时长，汇总里合成总时长', async () => {
      const { db } = await createStatisticsDB()

      await db.recordMediaMetrics('group-1', 'bilibili', [
        { kind: 'video', durationMs: 60_000 },
        { kind: 'audio', durationMs: 20_000 }
      ], 'success')

      const summary = await db.getGroupMediaSummary('group-1')
      expect(summary).toMatchObject({
        videoCount: 1,
        audioCount: 1,
        videoDurationMs: 60_000,
        audioDurationMs: 20_000,
        totalDurationMs: 80_000,
        averageDurationMs: 40_000
      })
    })

    it('不支持的平台直接忽略，不建行', async () => {
      const { db } = await createStatisticsDB()

      await db.recordMediaMetrics('group-1', 'unknown', [{ kind: 'video', durationMs: 1_000 }], 'success')

      expect(await db.getAllMediaMetrics()).toEqual([])
    })

    it('一条媒体都没有、也没有耗时可记时不建全 0 行', async () => {
      const { db } = await createStatisticsDB()

      await db.recordMediaMetrics('group-1', 'douyin', [], 'success')

      expect(await db.getAllMediaMetrics()).toEqual([])
    })

    it('纯图文解析（无媒体但有耗时）仍记成败，用于成功率', async () => {
      const { db } = await createStatisticsDB()

      await db.recordMediaMetrics('group-1', 'douyin', [], 'success', 300)
      await db.recordMediaMetrics('group-1', 'douyin', [], 'failure', 100)

      const summary = await db.getGroupMediaSummary('group-1')
      expect(summary).toMatchObject({
        mediaCount: 0,
        successCount: 1,
        failureCount: 1,
        successRate: 0.5,
        averageProcessingMs: 200
      })
      // 一条媒体都没有 -> 时长相关一律缺省
      expect(summary.averageDurationMs).toBeUndefined()
      expect(summary.maxDurationMs).toBeUndefined()
    })

    it('同一平台横跨多个群时，全局汇总按平台累加', async () => {
      const { db } = await createStatisticsDB()

      await db.recordMediaMetrics('group-1', 'douyin', [{ kind: 'video', durationMs: 30_000 }], 'success')
      await db.recordMediaMetrics('group-2', 'douyin', [{ kind: 'video', durationMs: 50_000 }], 'success')

      expect(await db.getAllMediaMetrics()).toHaveLength(2)
      const summary = await db.getGlobalMediaSummary()
      expect(summary.platforms.douyin).toMatchObject({
        mediaCount: 2,
        totalDurationMs: 80_000,
        durationSamples: 2,
        averageDurationMs: 40_000,
        maxDurationMs: 50_000
      })
      // 单群汇总只看自己那一行
      expect((await db.getGroupMediaSummary('group-1')).totalDurationMs).toBe(30_000)
    })

    it('重开同一个库，已累计的度量还在', async () => {
      const { db, dataPath } = await createStatisticsDB()
      await db.recordMediaMetrics('group-1', 'douyin', [{ kind: 'video', durationMs: 30_000 }], 'success')

      const reopened = await reopenStatisticsDB(dataPath)

      expect((await reopened.getGroupMediaSummary('group-1')).totalDurationMs).toBe(30_000)
    })

    it('没有任何度量的群，汇总是全 0 且平均值缺省', async () => {
      const { db } = await createStatisticsDB()

      const summary = await db.getGroupMediaSummary('group-does-not-exist')
      expect(summary).toMatchObject({ mediaCount: 0, totalDurationMs: 0, durationSamples: 0 })
      expect(summary.averageDurationMs).toBeUndefined()
      expect(summary.successRate).toBeUndefined()
    })
  })

  describe('新增统计维度', () => {
    it('群维度日粒度：同一天同平台落同一行并累加', async () => {
      const { db } = await createStatisticsDB()

      await db.recordParse('group-1', 'user-1', 'douyin')
      await db.recordParse('group-1', 'user-2', 'douyin')
      await db.recordParse('group-1', 'user-1', 'bilibili')

      // 主键 (groupId, date, platform) 让第二次走 ON CONFLICT 分支，而不是插第二行
      const rows = await db.getGroupRecentHistory('group-1')
      expect(rows).toHaveLength(2)
      expect(rows.find(row => row.platform === 'douyin')?.parseCount).toBe(2)
      expect(rows.find(row => row.platform === 'bilibili')?.parseCount).toBe(1)
      // 群维度只装自己的数据
      expect(await db.getGroupRecentHistory('group-2')).toHaveLength(0)
    })

    it('群维度日粒度的 date 是 UTC 日，与 ParseHistory 同口径', async () => {
      const { db } = await createStatisticsDB()
      const frozen = freezeClockAtUtcNoon()

      await db.recordParse('group-1', 'user-1', 'douyin')

      // 聚合层要拿 ParseHistory 的日均值当基准线画进同一张趋势图，两张表错一天基准线就对不上格
      const today = frozen.toISOString().split('T')[0]
      expect((await db.getGroupRecentHistory('group-1'))[0]?.date).toBe(today)
      expect((await db.getRecentHistory(1))[0]?.date).toBe(today)
      expect(await db.getGroupActiveDays('group-1')).toBe(1)
    })

    it('活跃时段：落在本地时区的当前小时，第二次在同一行上累加', async () => {
      const { db } = await createStatisticsDB()
      const frozen = freezeClockAtUtcNoon()

      await db.recordParse('group-1', 'user-1', 'douyin')
      await db.recordParse('group-1', 'user-2', 'douyin')

      const rows = await db.getGroupHourStats('group-1')
      expect(rows).toHaveLength(1)
      // 本地时区而不是 UTC，「几点最活跃」是给中文用户看的
      expect(rows[0]?.hour).toBe(frozen.getHours())
      // Asia/Shanghai 下 UTC 正午是本地 20 点，这条断言才真的区分得开两种口径
      expect(rows[0]?.hour).not.toBe(frozen.getUTCHours())
      expect(rows[0]?.parseCount).toBe(2)
    })

    it('内容形态：按平台 × 形态分别累计，同一形态第二次累加', async () => {
      const { db } = await createStatisticsDB()

      await db.recordParse('group-1', 'user-1', 'douyin', { workType: 'video' })
      await db.recordParse('group-1', 'user-2', 'douyin', { workType: 'gallery' })
      await db.recordParse('group-1', 'user-3', 'douyin', { workType: 'gallery' })
      await db.recordParse('group-1', 'user-4', 'bilibili', { workType: 'video' })

      const rows = await db.getGroupWorkTypeStats('group-1')
      expect(rows).toHaveLength(3)
      expect(rows.find(row => row.platform === 'douyin' && row.workType === 'gallery')?.parseCount).toBe(2)
      expect(rows.find(row => row.platform === 'douyin' && row.workType === 'video')?.parseCount).toBe(1)
      expect(rows.find(row => row.platform === 'bilibili' && row.workType === 'video')?.parseCount).toBe(1)
    })

    it('内容形态跨群聚合到全局时折叠 groupId，且不投影它', async () => {
      const { db } = await createStatisticsDB()

      await db.recordParse('group-1', 'user-1', 'douyin', { workType: 'video' })
      await db.recordParse('group-2', 'user-2', 'douyin', { workType: 'video' })
      await db.recordParse('group-2', 'user-3', 'douyin', { workType: 'article' })

      const rows = await db.getGlobalWorkTypeStats()
      expect(rows).toHaveLength(2)
      expect(rows.find(row => row.workType === 'video')?.parseCount).toBe(2)
      expect(rows.find(row => row.workType === 'article')?.parseCount).toBe(1)
      // 投影被 GROUP BY 折叠掉的 groupId 只会拿到 SQLite 的 bare column（组内任意一行）
      expect(rows.every(row => !('groupId' in row))).toBe(true)
    })

    it('解析耗时：按桶累计，同一桶第二次落同一行', async () => {
      const { db } = await createStatisticsDB()

      await db.recordParse('group-1', 'user-1', 'douyin', { durationMs: 800 })
      await db.recordParse('group-1', 'user-2', 'douyin', { durationMs: 900 })
      await db.recordParse('group-1', 'user-3', 'douyin', { durationMs: 2_500 })

      const rows = await db.getGroupMetricStats('group-1')
      expect(rows).toHaveLength(2)
      expect(rows.find(row => row.bucket === '0.5-1s')?.count).toBe(2)
      expect(rows.find(row => row.bucket === '2-3s')?.count).toBe(1)
      expect(rows.every(row => row.metric === 'duration')).toBe(true)
    })

    it('解析耗时跨群求和，单群只看自己那一份', async () => {
      const { db } = await createStatisticsDB()

      await db.recordParse('group-1', 'user-1', 'douyin', { durationMs: 800 })
      await db.recordParse('group-2', 'user-2', 'bilibili', { durationMs: 900 })

      // 主键带 groupId，所以底表是两行，全局读法才把它们加起来
      expect(await db.getGlobalMetricStats()).toMatchObject([{ metric: 'duration', bucket: '0.5-1s', count: 2 }])
      expect(await db.getGroupMetricStats('group-1')).toMatchObject([{ bucket: '0.5-1s', count: 1 }])
    })

    it('不传 options 时日粒度与时段照记，形态和耗时一行都不落', async () => {
      const { db } = await createStatisticsDB()

      await db.recordParse('group-1', 'user-1', 'kuaishou')

      expect(await db.getTotalParses()).toBe(1)
      // 这两张表不依赖 options
      expect(await db.getGroupRecentHistory('group-1')).toHaveLength(1)
      expect(await db.getGroupHourStats('group-1')).toHaveLength(1)
      // 这两个维度取不到值就不计数，不能凭空写一行 unknown / 0ms 进去
      expect(await db.getGroupWorkTypeStats('group-1')).toHaveLength(0)
      expect(await db.getGroupMetricStats('group-1')).toHaveLength(0)
    })

    it('传了 options 才写形态与耗时这两张表', async () => {
      const { db } = await createStatisticsDB()

      await db.recordParse('group-1', 'user-1', 'kuaishou', { workType: 'video', durationMs: 800 })

      expect(await db.getGroupWorkTypeStats('group-1')).toMatchObject([{ workType: 'video', parseCount: 1 }])
      expect(await db.getGroupMetricStats('group-1')).toMatchObject([{ bucket: '0.5-1s', count: 1 }])
    })

    it('平台守卫挡住非法平台，四张新表一行都不写', async () => {
      const { db } = await createStatisticsDB()

      await db.recordParse('group-1', 'user-1', 'unknown', { workType: 'video', durationMs: 800 })

      expect(await db.getAllStatistics()).toEqual([])
      expect(await db.getGroupRecentHistory('group-1')).toEqual([])
      expect(await db.getGroupHourStats('group-1')).toEqual([])
      expect(await db.getGroupWorkTypeStats('group-1')).toEqual([])
      expect(await db.getGroupMetricStats('group-1')).toEqual([])
    })

    it('单张表写失败被 safeIncrement 吞掉，另外三张照常写入', async () => {
      const { db } = await createStatisticsDB()
      const realRunQuery = db.runQuery.bind(db)
      const runQuery = vi.spyOn(db, 'runQuery').mockImplementation(async (sql, params) => {
        if (sql.includes('ParseWorkTypeStats')) throw new Error('注入的写库失败：ParseWorkTypeStats')
        return await realRunQuery(sql, params)
      })

      const recorded = db.recordParse('group-1', 'user-1', 'douyin', { workType: 'video', durationMs: 800 })
      // 四个维度都是锦上添花，任何一张表写失败都不该把 recordParse 或其余维度带崩
      await expect(recorded).resolves.toBeUndefined()

      expect(await db.getGroupWorkTypeStats('group-1')).toEqual([])
      expect(await db.getGroupRecentHistory('group-1')).toHaveLength(1)
      expect(await db.getGroupHourStats('group-1')).toHaveLength(1)
      expect(await db.getGroupMetricStats('group-1')).toHaveLength(1)
      // 主流程的计数同样不受影响
      expect(await db.getTotalParses()).toBe(1)

      runQuery.mockRestore()
    })

    it('群首次出现时间可用于增长曲线，私聊占位群原样返回', async () => {
      const { db } = await createStatisticsDB()

      await db.recordParse('group-1', 'user-1', 'douyin')
      await db.recordParse(PRIVATE_GROUP_ID, 'user-2', 'douyin')

      const seen = await db.getGroupFirstSeen()
      // db 层不排除 PRIVATE_GROUP_ID，按群过滤统一交给 app 层
      expect(seen.map(row => row.groupId).sort()).toEqual(['group-1', PRIVATE_GROUP_ID])
      expect(seen[0]?.firstSeen).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    })

    it('可信起始日跳过老库回填的那批行', async () => {
      const { db } = await createStatisticsDB()
      const frozen = freezeClockAtUtcNoon()

      // 回填行的特征：date 是历史日期、createdAt 是回填当天，两者不同天
      await db.runQuery(
        'INSERT INTO ParseHistory (date, totalParses, douyin, bilibili, kuaishou, xiaohongshu, createdAt) VALUES (?, 99, 99, 0, 0, 0, ?)',
        ['2020-01-01', frozen.toISOString()]
      )
      expect(await db.getHistoryCompleteFrom()).toBeUndefined()

      await db.recordParse('group-1', 'user-1', 'douyin')
      expect(await db.getHistoryCompleteFrom()).toBe(frozen.toISOString().split('T')[0])
    })

    it('重开同一个库，四张新表建在老库上且已有数据还在', async () => {
      const { db, dataPath } = await createStatisticsDB()
      await db.recordParse('group-1', 'user-1', 'douyin', { workType: 'video', durationMs: 800 })

      const reopened = await reopenStatisticsDB(dataPath)

      expect(await reopened.getGroupRecentHistory('group-1')).toHaveLength(1)
      expect(await reopened.getGroupHourStats('group-1')).toHaveLength(1)
      expect(await reopened.getGroupWorkTypeStats('group-1')).toHaveLength(1)
      expect(await reopened.getGroupMetricStats('group-1')).toHaveLength(1)
      // CREATE TABLE IF NOT EXISTS 不该把已有行清掉
      await reopened.recordParse('group-1', 'user-2', 'douyin', { workType: 'video', durationMs: 800 })
      expect((await reopened.getGroupWorkTypeStats('group-1'))[0]?.parseCount).toBe(2)
    })
  })

  describe('全局卡的群口径', () => {
    it('T8：同平台同形态的私聊不进入全局形态与耗时', async () => {
      const { db } = await createStatisticsDB()
      await db.recordParse('group-1', 'user-1', 'douyin', { workType: 'video', durationMs: 800 })
      await db.recordParse(PRIVATE_GROUP_ID, 'user-2', 'douyin', { workType: 'video', durationMs: 800 })

      expect.soft(await db.getGlobalWorkTypeStats()).toEqual([
        { platform: 'douyin', workType: 'video', parseCount: 1 }
      ])
      expect(await db.getGlobalMetricStats()).toEqual([
        { metric: 'duration', bucket: '0.5-1s', count: 1 }
      ])
    })

    it('T8：0ms 是有效样本，缺失维度不补形态或耗时', async () => {
      const { db } = await createStatisticsDB()
      await db.recordParse('group-1', 'user-1', 'douyin', { durationMs: 0 })
      await db.recordParse('group-1', 'user-2', 'douyin')
      await db.recordParse(PRIVATE_GROUP_ID, 'user-3', 'douyin', { workType: 'video', durationMs: 0 })

      expect.soft(await db.getGlobalWorkTypeStats()).toEqual([])
      expect(await db.getGlobalMetricStats()).toEqual([
        { metric: 'duration', bucket: '<0.5s', count: 1 }
      ])
    })

    it('T8：只有私聊时两种全局分布均为空', async () => {
      const { db } = await createStatisticsDB()
      await db.recordParse(PRIVATE_GROUP_ID, 'user-1', 'douyin', { workType: 'video', durationMs: 800 })

      expect.soft(await db.getGlobalWorkTypeStats()).toEqual([])
      expect(await db.getGlobalMetricStats()).toEqual([])
    })

    it('T9：全局媒体只汇总群，原全量接口仍返回群和私聊', async () => {
      const { db } = await createStatisticsDB()
      await db.recordMediaMetrics('group-1', 'douyin', [{ kind: 'video', durationMs: 30_000 }], 'success', 500)
      await db.recordMediaMetrics(PRIVATE_GROUP_ID, 'douyin', [{ kind: 'video', durationMs: 90_000 }], 'failure', 9_000)

      const allRows = await db.getAllMediaMetrics()
      expect(allRows).toHaveLength(2)
      expect(allRows.map(row => row.groupId)).toEqual(['group-1', PRIVATE_GROUP_ID])
      expect(await db.getGlobalMediaSummary()).toMatchObject({
        mediaCount: 1,
        videoDurationMs: 30_000,
        totalDurationMs: 30_000,
        averageProcessingMs: 500,
        successCount: 1,
        failureCount: 0,
        successRate: 1,
        platforms: { douyin: { mediaCount: 1, totalDurationMs: 30_000 } }
      })
      expect((await db.getGroupMediaSummary(PRIVATE_GROUP_ID)).totalDurationMs).toBe(90_000)
    })

    it('T9：只有私聊媒体时群汇总为空，真实媒体视图不显示', async () => {
      const { db } = await createStatisticsDB()
      await db.recordMediaMetrics(PRIVATE_GROUP_ID, 'douyin', [{ kind: 'video', durationMs: 90_000 }], 'failure', 9_000)

      const summary = await db.getGlobalMediaSummary()
      expect(summary).toMatchObject({
        mediaCount: 0, totalDurationMs: 0, successCount: 0, failureCount: 0
      })
      expect(buildMediaMetricsView(summary)).toBeUndefined()
      expect(await db.getAllMediaMetrics()).toHaveLength(1)
    })

    it('T10：群历史含 UTC 首末日，排除窗口外与私聊，按日期升序', async () => {
      const { db } = await createStatisticsDB()
      const dates = await db.getQuery<{ first: string; last: string; before: string; future: string }>(
        "SELECT date('now', '-29 days') AS first, date('now') AS last, date('now', '-30 days') AS before, date('now', '+1 day') AS future"
      )
      expect(dates).toBeDefined()
      if (!dates) throw new Error('SQLite 没有返回 UTC 日期')
      for (const [groupId, date, platform, count] of [
        ['group-1', dates.last, 'douyin', 4],
        ['group-2', dates.last, 'bilibili', 2],
        ['group-1', dates.first, 'kuaishou', 3],
        ['group-2', dates.first, 'xiaohongshu', 1],
        ['group-1', dates.before, 'douyin', 40],
        ['group-1', dates.future, 'douyin', 50],
        [PRIVATE_GROUP_ID, dates.last, 'douyin', 100]
      ]) {
        await db.runQuery(
          'INSERT INTO GroupParseHistory (groupId, date, platform, parseCount) VALUES (?, ?, ?, ?)',
          [groupId, date, platform, count]
        )
      }

      expect(await db.getGlobalGroupRecentHistory()).toEqual([
        { date: dates.first, totalParses: 4, douyin: 0, bilibili: 0, kuaishou: 3, xiaohongshu: 1 },
        { date: dates.last, totalParses: 6, douyin: 4, bilibili: 2, kuaishou: 0, xiaohongshu: 0 }
      ])
    })

    it('T11：同一天 31 个群全部参与求和，不按原始行截 30 条', async () => {
      const { db } = await createStatisticsDB()
      for (let index = 0; index < 31; index++) {
        await db.runQuery(
          "INSERT INTO GroupParseHistory (groupId, date, platform, parseCount) VALUES (?, date('now'), 'douyin', 1)",
          [`group-${index}`]
        )
      }
      const rows = await db.getGlobalGroupRecentHistory()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ totalParses: 31, douyin: 31, bilibili: 0, kuaishou: 0, xiaohongshu: 0 })
    })

    it('T11：空库和只有私聊的群历史都返回空数组', async () => {
      const { db } = await createStatisticsDB()
      expect(await db.getGlobalGroupRecentHistory()).toEqual([])

      await db.recordParse(PRIVATE_GROUP_ID, 'user-1', 'douyin')
      expect(await db.getGlobalGroupRecentHistory()).toEqual([])
    })

    it('T12：旧历史仍取最近 N 条混合记录，不套群历史的日期窗口', async () => {
      const { db } = await createStatisticsDB()
      await db.runQuery("INSERT INTO ParseHistory (date, totalParses, douyin) VALUES ('2020-01-01', 7, 7)")
      await db.recordParse('group-1', 'user-1', 'douyin')
      await db.recordParse(PRIVATE_GROUP_ID, 'user-2', 'bilibili')

      const latest = await db.getRecentHistory(1)
      expect(latest).toHaveLength(1)
      expect(latest[0]).toMatchObject({ totalParses: 2, douyin: 1, bilibili: 1 })
      expect(await db.getRecentHistory(2)).toMatchObject([
        { totalParses: 2 },
        { date: '2020-01-01', totalParses: 7, douyin: 7 }
      ])
      expect(await db.getRecentHistory()).toHaveLength(2)
    })
  })
})
