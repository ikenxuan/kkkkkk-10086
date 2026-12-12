import type { Database, RunResult as Sqlite3RunResult } from 'sqlite3'
import sqlite3 from 'sqlite3'
import path from 'node:path'
import fs from 'node:fs'
import Version from '@/module/utils/diagnostics/Version'
import type {
  CountResult,
  GlobalStatisticsRow,
  GlobalStatisticsSummary,
  GlobalWorkTypeStatsRow,
  GroupParseHistoryRow,
  GroupUserRankingRow,
  MediaMetricsPlatformSummary,
  MediaMetricsRow,
  MediaMetricsSummary,
  ParseHistoryRow,
  ParseHourStatsRow,
  ParseStatisticsRow,
  ParseWorkType,
  ParseWorkTypeStatsRow,
  RunResult,
  StatisticsPlatform,
  SumResult
} from '@/types/database'
import type { MediaRecord } from '@/module/utils/statistics/media-metrics'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { resolveMetricBucket } from './metric-buckets'
import type { ParseMetric, ParseMetricBucketRow } from './metric-buckets'

const PLATFORMS: StatisticsPlatform[] = ['douyin', 'bilibili', 'kuaishou', 'xiaohongshu']

/**
 * ParseStatistics 表里给私聊解析占位的 groupId。
 *
 * 表上有 `UNIQUE(groupId, userId, platform)`，groupId 又是 `NOT NULL`，
 * 而私聊根本没有群号，于是统一写成这个字面量。
 *
 * 它不是群号：凡是按「群」聚合的读取端（全局统计的群组排行、群数统计）
 * 都必须先把它排除掉，否则会凭空多出一个群号写着 `private` 的假群。
 * 写库端和读取端共用这一个常量，避免两边字面量各写一份后悄悄漂移。
 */
export const PRIVATE_GROUP_ID = 'private'

const isStatisticsPlatform = (value: string): value is StatisticsPlatform =>
  (PLATFORMS as string[]).includes(value)

export class StatisticsDBBase {
  db: Database | null = null
  dbPath: string

  /**
   * @param [dataPath] 数据目录，缺省时使用插件根目录下的 `data`
   */
  constructor (dataPath?: string) {
    this.dbPath = path.join(dataPath ?? path.join(Version.pluginPath, 'data'), 'statistics.db')
  }

  async init (): Promise<this> {
    try {
      kkkLogger.debug(logger.green('--------------------------[StatisticsDB] 开始初始化数据库--------------------------'))
      await fs.promises.mkdir(path.dirname(this.dbPath), { recursive: true })
      this.db = new sqlite3.Database(this.dbPath)
      await this.createTables()
      await this.initGlobalStatistics()
      await this.syncHistoryFromStats()
      kkkLogger.debug(logger.green('--------------------------[StatisticsDB] 初始化数据库完成--------------------------'))
    } catch (error) {
      kkkLogger.error('[StatisticsDB] 数据库初始化失败:', error)
      throw error
    }
    return this
  }

  async createTables (): Promise<void> {
    const queries = [
      `CREATE TABLE IF NOT EXISTS ParseStatistics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        groupId TEXT NOT NULL,
        userId TEXT NOT NULL,
        platform TEXT NOT NULL,
        parseCount INTEGER DEFAULT 0,
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(groupId, userId, platform)
      )`,
      `CREATE TABLE IF NOT EXISTS ParseHistory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL UNIQUE,
        totalParses INTEGER DEFAULT 0,
        douyin INTEGER DEFAULT 0,
        bilibili INTEGER DEFAULT 0,
        kuaishou INTEGER DEFAULT 0,
        xiaohongshu INTEGER DEFAULT 0,
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS GlobalStatistics (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
      /*
        媒体度量：解析出去的视频 / 音频的时长、体积、耗时。

        为什么不并到 ParseStatistics 上：那张表的粒度是「群 × 用户 × 平台」，
        而这些度量是按媒体条数累加的，一次解析可能产出多条媒体（图集里的实况图），
        跟「解析次数」不是同一个计数单位。混在一起会让 parseCount 和时长的分母
        对不上，读的时候没法判断平均值该除谁。

        粒度是「群 × 平台」而不是只按平台：单群卡片（#kkk解析统计）要本群的数字，
        全局卡片按群求和 / 取最大值就能得到全局值，反过来则做不到。

        三组 *Samples 列是分母，必须和被累加的量分开记：快手、小红书当前的解析路径
        上拿不到时长（见 utils/statistics/media-metrics.ts），这些条目只增 mediaCount 不增
        durationSamples。少了这组列就只能用 mediaCount 当分母，
        平均时长会被这些「没有时长的条目」按 0 拉低。
      */
      `CREATE TABLE IF NOT EXISTS MediaMetrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        groupId TEXT NOT NULL,
        platform TEXT NOT NULL,
        mediaCount INTEGER DEFAULT 0,
        videoCount INTEGER DEFAULT 0,
        audioCount INTEGER DEFAULT 0,
        videoDurationMs INTEGER DEFAULT 0,
        audioDurationMs INTEGER DEFAULT 0,
        durationSamples INTEGER DEFAULT 0,
        maxDurationMs INTEGER DEFAULT 0,
        totalBytes INTEGER DEFAULT 0,
        bytesSamples INTEGER DEFAULT 0,
        processingMs INTEGER DEFAULT 0,
        processingSamples INTEGER DEFAULT 0,
        successCount INTEGER DEFAULT 0,
        failureCount INTEGER DEFAULT 0,
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(groupId, platform)
      )`,
      // 群维度日粒度：ParseHistory 只有全局日粒度，画不出单群趋势
      `CREATE TABLE IF NOT EXISTS GroupParseHistory (
        groupId TEXT NOT NULL,
        date TEXT NOT NULL,
        platform TEXT NOT NULL,
        parseCount INTEGER DEFAULT 0,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (groupId, date, platform)
      )`,
      // hour 是服务器本地时区，和上面 date 的 UTC 口径故意不一致：「几点最活跃」给中文用户看，走 UTC 会整体偏 8 小时
      `CREATE TABLE IF NOT EXISTS ParseHourStats (
        groupId TEXT NOT NULL,
        hour INTEGER NOT NULL,
        platform TEXT NOT NULL,
        parseCount INTEGER DEFAULT 0,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (groupId, hour, platform)
      )`,
      // 内容形态分布：支撑「平台 × 形态」图
      `CREATE TABLE IF NOT EXISTS ParseWorkTypeStats (
        groupId TEXT NOT NULL,
        platform TEXT NOT NULL,
        workType TEXT NOT NULL,
        parseCount INTEGER DEFAULT 0,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (groupId, platform, workType)
      )`,
      /**
       * 解析耗时的分桶分布。
       *
       * 存桶而不是原值：原值每次解析都不同，行数会随解析次数无限涨；分桶后行数上界是
       * 群数 × 指标数 × 桶数（桶定义见 `./metric-buckets`）。
       *
       * 与 MediaMetrics 并存而不是替代它：那张表出平均耗时与成败率，这张出分桶分布 ——
       * 平均值看不出长尾，分布看不出均值，两个都要。
       */
      `CREATE TABLE IF NOT EXISTS ParseMetricStats (
        groupId TEXT NOT NULL,
        metric TEXT NOT NULL,
        bucket TEXT NOT NULL,
        parseCount INTEGER DEFAULT 0,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (groupId, metric, bucket)
      )`
    ]

    for (const query of queries) {
      await this.runQuery(query)
    }
  }

  async initGlobalStatistics (): Promise<void> {
    for (const key of ['totalGroups', 'totalParses']) {
      const exists = await this.getQuery<GlobalStatisticsRow>('SELECT * FROM GlobalStatistics WHERE key = ?', [key])
      if (!exists) {
        await this.runQuery('INSERT INTO GlobalStatistics (key, value, updatedAt) VALUES (?, ?, ?)', [
          key,
          '0',
          new Date().toISOString()
        ])
      }
    }
  }

  /**
   * 关闭连接，幂等。热重载换代前由 `db:connections` disposer 调用。
   *
   * 先摘 `this.db` 再 close：close 期间进来的查询要走包装器的 null 守卫快速失败，
   * 而不是排到一个正在关的句柄上。
   * @returns close 回调报错（未完成语句会给 SQLITE_BUSY）时 reject，不吞
   */
  async close (): Promise<void> {
    const db = this.db
    if (!db) return
    this.db = null
    await new Promise<void>((resolve, reject) => {
      db.close((err: Error | null) => {
        if (err) {
          reject(err)
        } else {
          resolve()
        }
      })
    })
  }

  runQuery (sql: string, params: unknown[] = []): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      // 没有这道守卫，`this.db?.run(...)` 在连接关闭后不调 run，回调永不触发，Promise 永久挂起
      if (!this.db) {
        reject(new Error('[StatisticsDB] 数据库连接已关闭或尚未初始化，查询被拒绝'))
        return
      }
      this.db.run(sql, params, function (this: Sqlite3RunResult, err: Error | null) {
        if (err) {
          reject(err)
        } else {
          resolve({ lastID: this.lastID, changes: this.changes })
        }
      })
    })
  }

  getQuery<T> (sql: string, params: unknown[] = []): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        reject(new Error('[StatisticsDB] 数据库连接已关闭或尚未初始化，查询被拒绝'))
        return
      }
      this.db.get<T>(sql, params, (err, row) => {
        if (err) {
          reject(err)
        } else {
          resolve(row)
        }
      })
    })
  }

  allQuery<T> (sql: string, params: unknown[] = []): Promise<T[]> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        reject(new Error('[StatisticsDB] 数据库连接已关闭或尚未初始化，查询被拒绝'))
        return
      }
      this.db.all<T>(sql, params, (err, rows) => {
        if (err) {
          reject(err)
        } else {
          resolve(rows)
        }
      })
    })
  }

  /**
   * 记录一次解析。
   * @param groupId 群号，私聊是 PRIVATE_GROUP_ID
   * @param userId 用户ID
   * @param platform 平台类型，不在 PLATFORMS 里的一概忽略
   * @param options.workType 本次解析的内容形态，取不到时该维度不计数
   * @param options.durationMs 本次解析耗时毫秒，取不到时该维度不计数
   */
  async recordParse (
    groupId: string,
    userId: string,
    platform: string,
    options: { workType?: ParseWorkType, durationMs?: number } = {}
  ): Promise<void> {
    if (!isStatisticsPlatform(platform)) return

    const now = new Date().toISOString()
    const today = now.split('T')[0] ?? now
    const existing = await this.getQuery<ParseStatisticsRow>(
      'SELECT * FROM ParseStatistics WHERE groupId = ? AND userId = ? AND platform = ?',
      [groupId, userId, platform]
    )

    if (existing) {
      await this.runQuery(
        'UPDATE ParseStatistics SET parseCount = parseCount + 1, updatedAt = ? WHERE groupId = ? AND userId = ? AND platform = ?',
        [now, groupId, userId, platform]
      )
    } else {
      await this.runQuery(
        'INSERT INTO ParseStatistics (groupId, userId, platform, parseCount, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)',
        [groupId, userId, platform, now, now]
      )
      await this.refreshTotalGroups()
    }

    await this.incrementTotalParses()
    await this.updateDailyHistory(today, platform)

    await this.safeIncrement('群维度日粒度', () => this.incrementGroupHistory(groupId, today, platform))
    // 小时取本地时区，与 today 的 UTC 口径故意不同，理由见 createTables 里 ParseHourStats 那条
    await this.safeIncrement('活跃时段', () => this.incrementHourStats(groupId, new Date().getHours(), platform))

    const { workType, durationMs } = options
    if (workType !== undefined) {
      await this.safeIncrement('内容形态', () => this.incrementWorkTypeStats(groupId, platform, workType))
    }
    // 取不到耗时就跳过：解析在埋点之前抛错时根本没有这个值
    if (durationMs !== undefined) {
      await this.safeIncrement('解析耗时', () =>
        this.incrementMetricStats(groupId, 'duration', resolveMetricBucket('duration', durationMs))
      )
    }
  }

  /**
   * 跑一段自增写入，失败只记日志。
   *
   * 这些维度都是锦上添花，任何一张表写失败都不该把解析统计主流程或别的维度带崩。
   * @param label 维度名，只进日志
   * @param fn 实际的自增写入
   */
  private async safeIncrement (label: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn()
    } catch (error) {
      kkkLogger.error(`[StatisticsDB] 更新${label}统计失败:`, error)
    }
  }

  /** 群维度日粒度自增 */
  private async incrementGroupHistory (groupId: string, date: string, platform: StatisticsPlatform): Promise<void> {
    await this.runQuery(
      `INSERT INTO GroupParseHistory (groupId, date, platform, parseCount, updatedAt) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(groupId, date, platform) DO UPDATE SET parseCount = parseCount + 1, updatedAt = excluded.updatedAt`,
      [groupId, date, platform, new Date().toISOString()]
    )
  }

  /** 小时粒度自增 */
  private async incrementHourStats (groupId: string, hour: number, platform: StatisticsPlatform): Promise<void> {
    await this.runQuery(
      `INSERT INTO ParseHourStats (groupId, hour, platform, parseCount, updatedAt) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(groupId, hour, platform) DO UPDATE SET parseCount = parseCount + 1, updatedAt = excluded.updatedAt`,
      [groupId, hour, platform, new Date().toISOString()]
    )
  }

  /** 内容形态自增 */
  private async incrementWorkTypeStats (groupId: string, platform: StatisticsPlatform, workType: ParseWorkType): Promise<void> {
    await this.runQuery(
      `INSERT INTO ParseWorkTypeStats (groupId, platform, workType, parseCount, updatedAt) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(groupId, platform, workType) DO UPDATE SET parseCount = parseCount + 1, updatedAt = excluded.updatedAt`,
      [groupId, platform, workType, new Date().toISOString()]
    )
  }

  /** 指标分桶自增 */
  private async incrementMetricStats (groupId: string, metric: ParseMetric, bucket: string): Promise<void> {
    await this.runQuery(
      `INSERT INTO ParseMetricStats (groupId, metric, bucket, parseCount, updatedAt) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(groupId, metric, bucket) DO UPDATE SET parseCount = parseCount + 1, updatedAt = excluded.updatedAt`,
      [groupId, metric, bucket, new Date().toISOString()]
    )
  }

  async updateDailyHistory (date: string, platform: StatisticsPlatform): Promise<void> {
    const existing = await this.getQuery<ParseHistoryRow>('SELECT * FROM ParseHistory WHERE date = ?', [date])
    if (existing) {
      await this.runQuery(`UPDATE ParseHistory SET totalParses = totalParses + 1, ${platform} = ${platform} + 1 WHERE date = ?`, [date])
      return
    }

    await this.runQuery(
      'INSERT INTO ParseHistory (date, totalParses, douyin, bilibili, kuaishou, xiaohongshu, createdAt) VALUES (?, 1, ?, ?, ?, ?, ?)',
      [
        date,
        platform === 'douyin' ? 1 : 0,
        platform === 'bilibili' ? 1 : 0,
        platform === 'kuaishou' ? 1 : 0,
        platform === 'xiaohongshu' ? 1 : 0,
        new Date().toISOString()
      ]
    )
  }

  async syncHistoryFromStats (): Promise<void> {
    const historyCount = await this.getQuery<CountResult>('SELECT COUNT(*) as count FROM ParseHistory')
    if ((historyCount?.count ?? 0) > 0) return

    const allStats = await this.getAllStatistics()
    const dateMap = new Map<string, Record<StatisticsPlatform, number>>()
    for (const stat of allStats) {
      const date = stat.createdAt.split('T')[0] ?? stat.createdAt
      let platforms = dateMap.get(date)
      if (!platforms) {
        platforms = { douyin: 0, bilibili: 0, kuaishou: 0, xiaohongshu: 0 }
        dateMap.set(date, platforms)
      }
      platforms[stat.platform] += stat.parseCount
    }

    for (const [date, platforms] of dateMap.entries()) {
      const totalParses = PLATFORMS.reduce((sum, platform) => sum + platforms[platform], 0)
      await this.runQuery(
        'INSERT OR IGNORE INTO ParseHistory (date, totalParses, douyin, bilibili, kuaishou, xiaohongshu, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [date, totalParses, platforms.douyin, platforms.bilibili, platforms.kuaishou, platforms.xiaohongshu, new Date().toISOString()]
      )
    }
  }

  async getGroupStatistics (groupId: string): Promise<ParseStatisticsRow[]> {
    return await this.allQuery<ParseStatisticsRow>('SELECT * FROM ParseStatistics WHERE groupId = ? ORDER BY platform, userId', [groupId])
  }

  /**
   * 为什么走 SQL 聚合而不是拿 `getGroupStatistics()` 的结果在应用层 reduce：
   * - 建表时的 `UNIQUE(groupId, userId, platform)` 会带一个隐式索引，列序正好是
   *   「groupId 前缀 + userId」，所以 `WHERE groupId = ? GROUP BY userId` 能直接
   *   沿这个索引有序扫过去，SQLite 不用为分组另建临时 B 树。
   * - `LIMIT` 在 SQLite 里生效，跨进程边界只回 `limit` 行；应用层聚合要先把这个群
   *   的全部行读进 JS 堆，再建 Map、再排序，行数随群活跃度无上限增长。
   *
   * 四个平台的分布用 `SUM(CASE WHEN ...)` 一次查完，不再为每个用户补查一次。
   *
   * `ORDER BY` 补了 `userId ASC` 作次级键：次数打平时 SQLite 不保证行序，
   * 少了它同样的数据每次渲染可能排出不同的名次。
   *
   * @param groupId 群号
   * @param limit 取前几名，默认 10
   */
  async getGroupUserRanking (groupId: string, limit = 10): Promise<GroupUserRankingRow[]> {
    return await this.allQuery<GroupUserRankingRow>(
      `SELECT
         userId,
         SUM(parseCount) AS totalParses,
         SUM(CASE WHEN platform = 'douyin' THEN parseCount ELSE 0 END) AS douyin,
         SUM(CASE WHEN platform = 'bilibili' THEN parseCount ELSE 0 END) AS bilibili,
         SUM(CASE WHEN platform = 'kuaishou' THEN parseCount ELSE 0 END) AS kuaishou,
         SUM(CASE WHEN platform = 'xiaohongshu' THEN parseCount ELSE 0 END) AS xiaohongshu
       FROM ParseStatistics
       WHERE groupId = ?
       GROUP BY userId
       ORDER BY totalParses DESC, userId ASC
       LIMIT ?`,
      [groupId, limit]
    )
  }

  async getGroupUniqueUsers (groupId: string): Promise<number> {
    const result = await this.getQuery<CountResult>('SELECT COUNT(DISTINCT userId) as count FROM ParseStatistics WHERE groupId = ?', [groupId])
    return result?.count || 0
  }

  async getTotalUniqueUsers (): Promise<number> {
    const result = await this.getQuery<CountResult>('SELECT COUNT(DISTINCT userId) as count FROM ParseStatistics')
    return result?.count || 0
  }

  async getAllStatistics (): Promise<ParseStatisticsRow[]> {
    return await this.allQuery<ParseStatisticsRow>('SELECT * FROM ParseStatistics ORDER BY groupId, platform')
  }

  async getRecentHistory (days = 30): Promise<ParseHistoryRow[]> {
    return await this.allQuery<ParseHistoryRow>('SELECT * FROM ParseHistory ORDER BY date DESC LIMIT ?', [days])
  }

  async getGlobalGroupRecentHistory (): Promise<Pick<ParseHistoryRow, 'date' | 'totalParses' | StatisticsPlatform>[]> {
    return await this.allQuery<Pick<ParseHistoryRow, 'date' | 'totalParses' | StatisticsPlatform>>(
      `SELECT date, SUM(parseCount) AS totalParses,
         SUM(CASE WHEN platform = 'douyin' THEN parseCount ELSE 0 END) AS douyin,
         SUM(CASE WHEN platform = 'bilibili' THEN parseCount ELSE 0 END) AS bilibili,
         SUM(CASE WHEN platform = 'kuaishou' THEN parseCount ELSE 0 END) AS kuaishou,
         SUM(CASE WHEN platform = 'xiaohongshu' THEN parseCount ELSE 0 END) AS xiaohongshu
       FROM GroupParseHistory
       WHERE groupId != ?
         AND date >= date('now', '-29 days') AND date <= date('now')
       GROUP BY date
       ORDER BY date`,
      [PRIVATE_GROUP_ID]
    )
  }

  /**
   * 某个群最近 N 天的日粒度记录，按日期升序，可以直接喂折线图。
   *
   * 写入端取 `toISOString()` 的 UTC 日期，SQLite 的 `date('now')` 同样是 UTC，两边不会错位。
   * @param groupId 群号
   * @param days 天数，默认 30 天
   */
  async getGroupRecentHistory (groupId: string, days = 30): Promise<GroupParseHistoryRow[]> {
    return await this.allQuery<GroupParseHistoryRow>(
      `SELECT * FROM GroupParseHistory
       WHERE groupId = ? AND date >= date('now', ?)
       ORDER BY date`,
      [groupId, `-${Math.max(0, days - 1)} days`]
    )
  }

  /**
   * 某个群有解析记录的天数，不限于最近 N 天。
   * @param groupId 群号
   */
  async getGroupActiveDays (groupId: string): Promise<number> {
    const result = await this.getQuery<CountResult>(
      'SELECT COUNT(DISTINCT date) as count FROM GroupParseHistory WHERE groupId = ?',
      [groupId]
    )
    return result?.count || 0
  }

  /**
   * 某个群的小时粒度分布。只返回有数据的小时，缺的由调用方补零。
   * @param groupId 群号
   */
  async getGroupHourStats (groupId: string): Promise<ParseHourStatsRow[]> {
    return await this.allQuery<ParseHourStatsRow>('SELECT * FROM ParseHourStats WHERE groupId = ? ORDER BY hour', [groupId])
  }

  /**
   * 某个群的内容形态分布，按次数降序。
   * @param groupId 群号
   */
  async getGroupWorkTypeStats (groupId: string): Promise<ParseWorkTypeStatsRow[]> {
    return await this.allQuery<ParseWorkTypeStatsRow>(
      'SELECT * FROM ParseWorkTypeStats WHERE groupId = ? ORDER BY parseCount DESC',
      [groupId]
    )
  }

  /**
   * 全局群内容形态分布，按平台 × 形态聚合。
   *
   * 刻意不投影 groupId：它被 GROUP BY 折叠掉了，投影出来只是 SQLite 的 bare column
   * （组内任意一行），拿它当群号会得出错的结论。
   */
  async getGlobalWorkTypeStats (): Promise<GlobalWorkTypeStatsRow[]> {
    return await this.allQuery<GlobalWorkTypeStatsRow>(
      `SELECT platform, workType, SUM(parseCount) as parseCount
       FROM ParseWorkTypeStats
       WHERE groupId != ?
       GROUP BY platform, workType
       ORDER BY platform, parseCount DESC`,
      [PRIVATE_GROUP_ID]
    )
  }

  /**
   * 某个群的指标分桶分布。
   * @param groupId 群号
   */
  async getGroupMetricStats (groupId: string): Promise<ParseMetricBucketRow[]> {
    return await this.allQuery<ParseMetricBucketRow>(
      'SELECT metric, bucket, SUM(parseCount) as count FROM ParseMetricStats WHERE groupId = ? GROUP BY metric, bucket',
      [groupId]
    )
  }

  /** 全局群指标分桶分布 */
  async getGlobalMetricStats (): Promise<ParseMetricBucketRow[]> {
    return await this.allQuery<ParseMetricBucketRow>(
      'SELECT metric, bucket, SUM(parseCount) as count FROM ParseMetricStats WHERE groupId != ? GROUP BY metric, bucket',
      [PRIVATE_GROUP_ID]
    )
  }

  /**
   * 全局日粒度趋势里「数据可信」的起始日期。
   *
   * `syncHistoryFromStats()` 的老库回填会把用户的历史总次数全记在他首次解析那天，
   * 那批行的特征是 `date` 与写入时间 `createdAt` 不在同一天；增量写入的行两者必然同天
   * （都取 UTC）。据此切出可信区间的起点，否则趋势图开头会是一根假的尖峰。
   * @returns 可信起始日 YYYY-MM-DD；一行可信数据都没有时返回 undefined
   */
  async getHistoryCompleteFrom (): Promise<string | undefined> {
    const result = await this.getQuery<{ date: string | null }>(
      'SELECT MIN(date) as date FROM ParseHistory WHERE date = substr(createdAt, 1, 10)'
    )
    return result?.date || undefined
  }

  /**
   * 每个群首次被记录解析的时间，群增长曲线的数据源。
   *
   * 不在这里排除 `PRIVATE_GROUP_ID`：按群过滤统一交给 app 层，db 层原样返回。
   */
  async getGroupFirstSeen (): Promise<Array<{ groupId: string, firstSeen: string }>> {
    return await this.allQuery<{ groupId: string, firstSeen: string }>(
      'SELECT groupId, MIN(createdAt) as firstSeen FROM ParseStatistics GROUP BY groupId'
    )
  }

  async getPlatformTotalParses (platform: string): Promise<number> {
    const result = await this.getQuery<SumResult>('SELECT SUM(parseCount) as total FROM ParseStatistics WHERE platform = ?', [platform])
    return result?.total || 0
  }

  /**
   * 真实群数。
   *
   * 必须排除 `PRIVATE_GROUP_ID`：私聊解析在表里也占一行，
   * 直接 `COUNT(DISTINCT groupId)` 会把「私聊」当成一个群多算一个，
   * 让统计卡片上的「服务群组」比实际群数多 1。
   */
  async getTotalGroups (): Promise<number> {
    const result = await this.getQuery<CountResult>(
      'SELECT COUNT(DISTINCT groupId) as count FROM ParseStatistics WHERE groupId != ?',
      [PRIVATE_GROUP_ID]
    )
    return result?.count || 0
  }

  async getTotalParses (): Promise<number> {
    // 只投影 value 一列，用整行类型会让 key / updatedAt 在类型上存在、运行时却是 undefined
    const result = await this.getQuery<Pick<GlobalStatisticsRow, 'value'>>('SELECT value FROM GlobalStatistics WHERE key = ?', ['totalParses'])
    return Number.parseInt(result?.value || '0', 10)
  }

  async refreshTotalGroups (): Promise<void> {
    const totalGroups = await this.getTotalGroups()
    await this.runQuery('UPDATE GlobalStatistics SET value = ?, updatedAt = ? WHERE key = ?', [
      String(totalGroups),
      new Date().toISOString(),
      'totalGroups'
    ])
  }

  async incrementTotalParses (): Promise<void> {
    await this.runQuery('UPDATE GlobalStatistics SET value = value + 1, updatedAt = ? WHERE key = ?', [
      new Date().toISOString(),
      'totalParses'
    ])
  }

  async getGlobalSummary (): Promise<GlobalStatisticsSummary> {
    return {
      totalGroups: await this.getTotalGroups(),
      totalParses: await this.getTotalParses(),
      totalUsers: await this.getTotalUniqueUsers(),
      platformStats: {
        douyin: await this.getPlatformTotalParses('douyin'),
        bilibili: await this.getPlatformTotalParses('bilibili'),
        kuaishou: await this.getPlatformTotalParses('kuaishou'),
        xiaohongshu: await this.getPlatformTotalParses('xiaohongshu')
      }
    }
  }

  /**
   * 一次调用对应一次解析产出的全部媒体，所以先在应用层把这一批合成一组增量，
   * 再用一条 UPSERT 落库 —— 图集解析可能产出几十条媒体，逐条 UPDATE 就是几十次
   * 往返，而它们的目标行是同一行。
   *
   * `INSERT ... ON CONFLICT DO UPDATE` 而不是先 SELECT 再分支：那张表上有
   * `UNIQUE(groupId, platform)`，交给 SQLite 判冲突比应用层查一次再写一次少一趟，
   * 并发下也不会两个解析同时看到「行不存在」各插一条。
   *
   * 三个 `*Samples` 各自独立累加，不是都跟着 mediaCount 走：拿不到时长的平台
   * （快手、小红书）只增 mediaCount，平均时长的分母因此不被它们污染。
   *
   * @param groupId 群号，私聊是 PRIVATE_GROUP_ID
   * @param platform 平台
   * @param records 本次解析收集到的媒体记录
   * @param outcome 本次解析的成败，用于成功率
   * @param processingMs 本次解析耗时毫秒，拿不到时省略
   */
  async recordMediaMetrics (
    groupId: string,
    platform: string,
    records: readonly MediaRecord[],
    outcome: 'success' | 'failure',
    processingMs?: number
  ): Promise<void> {
    if (!isStatisticsPlatform(platform)) return
    // 无媒体又无耗时就不建行：否则纯图文解析会留一行全 0，「这个平台有没有媒体数据」就判不出来
    if (records.length === 0 && processingMs === undefined) return

    let videoCount = 0
    let audioCount = 0
    let videoDurationMs = 0
    let audioDurationMs = 0
    let durationSamples = 0
    let maxDurationMs = 0
    let totalBytes = 0
    let bytesSamples = 0

    for (const record of records) {
      if (record.kind === 'audio') audioCount += 1
      else videoCount += 1

      if (record.durationMs !== undefined) {
        durationSamples += 1
        if (record.kind === 'audio') audioDurationMs += record.durationMs
        else videoDurationMs += record.durationMs
        if (record.durationMs > maxDurationMs) maxDurationMs = record.durationMs
      }

      if (record.bytes !== undefined) {
        bytesSamples += 1
        totalBytes += record.bytes
      }
    }

    const now = new Date().toISOString()
    const hasProcessing = typeof processingMs === 'number' && Number.isFinite(processingMs) && processingMs >= 0
    await this.runQuery(
      `INSERT INTO MediaMetrics (
         groupId, platform, mediaCount, videoCount, audioCount,
         videoDurationMs, audioDurationMs, durationSamples, maxDurationMs,
         totalBytes, bytesSamples, processingMs, processingSamples,
         successCount, failureCount, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(groupId, platform) DO UPDATE SET
         mediaCount = mediaCount + excluded.mediaCount,
         videoCount = videoCount + excluded.videoCount,
         audioCount = audioCount + excluded.audioCount,
         videoDurationMs = videoDurationMs + excluded.videoDurationMs,
         audioDurationMs = audioDurationMs + excluded.audioDurationMs,
         durationSamples = durationSamples + excluded.durationSamples,
         maxDurationMs = MAX(maxDurationMs, excluded.maxDurationMs),
         totalBytes = totalBytes + excluded.totalBytes,
         bytesSamples = bytesSamples + excluded.bytesSamples,
         processingMs = processingMs + excluded.processingMs,
         processingSamples = processingSamples + excluded.processingSamples,
         successCount = successCount + excluded.successCount,
         failureCount = failureCount + excluded.failureCount,
         updatedAt = excluded.updatedAt`,
      [
        groupId,
        platform,
        records.length,
        videoCount,
        audioCount,
        videoDurationMs,
        audioDurationMs,
        durationSamples,
        maxDurationMs,
        totalBytes,
        bytesSamples,
        hasProcessing ? Math.round(processingMs) : 0,
        hasProcessing ? 1 : 0,
        outcome === 'success' ? 1 : 0,
        outcome === 'failure' ? 1 : 0,
        now,
        now
      ]
    )
  }

  async getGroupMediaMetrics (groupId: string): Promise<MediaMetricsRow[]> {
    return await this.allQuery<MediaMetricsRow>(
      'SELECT * FROM MediaMetrics WHERE groupId = ? ORDER BY platform',
      [groupId]
    )
  }

  /**
   * 不在这里排除 `PRIVATE_GROUP_ID`：私聊解析出去的媒体，时长是真实发生的，
   * 计入总时长有意义。按「群」聚合的 getGlobalMediaSummary 才排除，
   * 和 getTotalGroups 的口径一致。
   */
  async getAllMediaMetrics (): Promise<MediaMetricsRow[]> {
    return await this.allQuery<MediaMetricsRow>('SELECT * FROM MediaMetrics ORDER BY groupId, platform')
  }

  async getGroupMediaSummary (groupId: string): Promise<MediaMetricsSummary> {
    return summarizeMediaMetrics(await this.getGroupMediaMetrics(groupId))
  }

  async getGlobalMediaSummary (): Promise<MediaMetricsSummary> {
    return summarizeMediaMetrics(await this.allQuery<MediaMetricsRow>(
      'SELECT * FROM MediaMetrics WHERE groupId != ? ORDER BY groupId, platform',
      [PRIVATE_GROUP_ID]
    ))
  }
}

/** 分母为 0 时返回 undefined 而不是 0 —— 「没有数据」和「平均 0」在卡片上必须能区分 */
const average = (total: number, samples: number): number | undefined =>
  samples > 0 ? Math.round(total / samples) : undefined

/**
 * 导出是为了让读取端（apps/statistics.ts）和测试都用同一套口径，
 * 避免两边各写一遍平均值公式后悄悄漂移。
 */
export const summarizeMediaMetrics = (rows: readonly MediaMetricsRow[]): MediaMetricsSummary => {
  const platforms = {
    douyin: emptyPlatformSummary(),
    bilibili: emptyPlatformSummary(),
    kuaishou: emptyPlatformSummary(),
    xiaohongshu: emptyPlatformSummary()
  } satisfies Record<StatisticsPlatform, MediaMetricsPlatformSummary>

  let mediaCount = 0
  let videoCount = 0
  let audioCount = 0
  let videoDurationMs = 0
  let audioDurationMs = 0
  let durationSamples = 0
  let maxDurationMs = 0
  let totalBytes = 0
  let processingMs = 0
  let processingSamples = 0
  let successCount = 0
  let failureCount = 0

  for (const row of rows) {
    if (!isStatisticsPlatform(row.platform)) continue

    mediaCount += row.mediaCount
    videoCount += row.videoCount
    audioCount += row.audioCount
    videoDurationMs += row.videoDurationMs
    audioDurationMs += row.audioDurationMs
    durationSamples += row.durationSamples
    if (row.maxDurationMs > maxDurationMs) maxDurationMs = row.maxDurationMs
    totalBytes += row.totalBytes
    processingMs += row.processingMs
    processingSamples += row.processingSamples
    successCount += row.successCount
    failureCount += row.failureCount

    // 同一平台可能横跨多个群，累加而不是覆盖
    const platform = platforms[row.platform]
    platform.mediaCount += row.mediaCount
    platform.totalDurationMs += row.videoDurationMs + row.audioDurationMs
    platform.durationSamples += row.durationSamples
    platform.totalBytes += row.totalBytes
    if (row.maxDurationMs > (platform.maxDurationMs ?? 0)) platform.maxDurationMs = row.maxDurationMs
  }

  for (const platform of Object.values(platforms)) {
    platform.averageDurationMs = average(platform.totalDurationMs, platform.durationSamples)
  }

  const attempts = successCount + failureCount
  return {
    mediaCount,
    videoCount,
    audioCount,
    totalDurationMs: videoDurationMs + audioDurationMs,
    videoDurationMs,
    audioDurationMs,
    durationSamples,
    averageDurationMs: average(videoDurationMs + audioDurationMs, durationSamples),
    maxDurationMs: maxDurationMs > 0 ? maxDurationMs : undefined,
    totalBytes,
    averageProcessingMs: average(processingMs, processingSamples),
    successCount,
    failureCount,
    successRate: attempts > 0 ? successCount / attempts : undefined,
    platforms
  }
}

const emptyPlatformSummary = (): MediaMetricsPlatformSummary => ({
  mediaCount: 0,
  totalDurationMs: 0,
  durationSamples: 0,
  totalBytes: 0
})
