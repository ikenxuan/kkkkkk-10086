import { createRequire } from 'node:module'
import type { Database, RunResult as Sqlite3RunResult } from 'sqlite3'
import sqlite3 from 'sqlite3'
import path from 'node:path'
import fs from 'node:fs'
import Version from '@/module/utils/diagnostics/Version'
import Config from '@/module/utils/config/Config'
import type { BilibiliPushItem } from '@/types/config'
import type {
  BilibiliFilterConfig,
  BilibiliFilterTagRow,
  BilibiliFilterWordRow,
  BilibiliSubscriptionRow,
  BilibiliSubscriptionWithUser,
  BilibiliUserRow,
  BotRow,
  CountResult,
  DynamicCacheRow,
  FilterMode,
  GroupRow,
  RunResult
} from '@/types/database'
import { KEEP_PER_TARGET } from './retention'
import { kkkLogger } from '@/module/utils/primitives/logger'

type AmagiDynamicTypes = (typeof import('@ikenxuan/amagi'))['DynamicType']

const require = createRequire(import.meta.url)
let dynamicTypeCache: AmagiDynamicTypes | undefined

/** amagi 的 package exports 在 Vite 下解析失败，沿用 Base.ts 的 CommonJS 兜底 */
const getDynamicType = (): AmagiDynamicTypes => {
  dynamicTypeCache ||= (require('@ikenxuan/amagi') as typeof import('@ikenxuan/amagi')).DynamicType
  return dynamicTypeCache
}

interface DynamicRichTextNode {
  type?: string
  orig_text?: string
}

interface DynamicMajor {
  live_rcmd?: { content?: string }
  archive?: { title?: string }
  opus?: { summary?: { text?: string, rich_text_nodes?: DynamicRichTextNode[] } }
}

interface DynamicModule {
  desc?: { text?: string, rich_text_nodes?: DynamicRichTextNode[] }
  major?: DynamicMajor
}

/** 动态数据中被过滤逻辑读取的字段 */
export interface BilibiliDynamicPayload {
  type?: string
  id_str?: string
  modules?: { module_dynamic?: DynamicModule }
  orig?: BilibiliDynamicPayload
}

/** shouldFilter 读取的推送项字段 */
export interface BilibiliFilterPushItem {
  host_mid: number
  remark?: string
  dynamic_type?: string
  Dynamic_Data: BilibiliDynamicPayload
}

export type DynamicCacheWithDates = Omit<DynamicCacheRow, 'createdAt' | 'updatedAt'> & {
  createdAt: Date
  updatedAt: Date
  bilibiliUser?: BilibiliUserRow
}

interface DynamicCacheFindOptions {
  where?: {
    groupId?: string
    host_mid?: number
    dynamic_id?: string
  }
  order?: Record<string, 'ASC' | 'DESC'>
  take?: number
  relations?: string[]
}

interface DynamicCacheDeleteConditions {
  groupId?: string
  host_mid?: number
  dynamic_id?: string
}

export class BilibiliDBBase {
  db: Database | null = null
  dbPath: string

  /**
   * @param [dataPath] 数据目录，缺省时使用插件根目录下的 `data`
   */
  constructor (dataPath?: string) {
    this.dbPath = path.join(dataPath ?? path.join(Version.pluginPath, 'data'), 'bilibili.db')
  }

  async init (): Promise<this> {
    try {
      kkkLogger.debug(logger.green('--------------------------[BilibiliDB] 开始初始化数据库--------------------------'))
      kkkLogger.debug('[BilibiliDB] 正在连接数据库...')
      await fs.promises.mkdir(path.dirname(this.dbPath), { recursive: true })
      this.db = new sqlite3.Database(this.dbPath)
      await this.createTables()
      kkkLogger.debug('[BilibiliDB] 数据库模型同步成功')
      kkkLogger.debug('[BilibiliDB] 正在同步配置订阅...')
      kkkLogger.debug('[BilibiliDB] 配置项数量:', Config.pushlist.bilibili?.length || 0)
      if (!Config.pushlistParseFailed()) await this.syncConfigSubscriptions(Config.pushlist.bilibili || [])
      kkkLogger.debug('[BilibiliDB] 配置订阅同步成功')
      kkkLogger.debug(logger.green('--------------------------[BilibiliDB] 初始化数据库完成--------------------------'))
    } catch (error) {
      kkkLogger.error('[BilibiliDB] 数据库初始化失败:', error)
      throw error
    }
    return this
  }

  async createTables (): Promise<void> {
    const queries = [
      `CREATE TABLE IF NOT EXISTS Bots (
        id TEXT PRIMARY KEY,
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
      )`,

      `CREATE TABLE IF NOT EXISTS Groups (
        id TEXT PRIMARY KEY,
        botId TEXT NOT NULL,
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (botId) REFERENCES Bots(id)
      )`,

      `CREATE TABLE IF NOT EXISTS BilibiliUsers (
        host_mid INTEGER PRIMARY KEY,
        remark TEXT,
        filterMode TEXT DEFAULT 'blacklist',
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
      )`,

      `CREATE TABLE IF NOT EXISTS GroupUserSubscriptions (
        groupId TEXT,
        host_mid INTEGER,
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (groupId, host_mid),
        FOREIGN KEY (groupId) REFERENCES Groups(id),
        FOREIGN KEY (host_mid) REFERENCES BilibiliUsers(host_mid)
      )`,

      `CREATE TABLE IF NOT EXISTS DynamicCaches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dynamic_id TEXT NOT NULL,
        host_mid INTEGER NOT NULL,
        groupId TEXT NOT NULL,
        dynamic_type TEXT,
        createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
        updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (host_mid) REFERENCES BilibiliUsers(host_mid),
        FOREIGN KEY (groupId) REFERENCES Groups(id),
        UNIQUE(dynamic_id, host_mid, groupId)
      )`,

      `CREATE TABLE IF NOT EXISTS FilterWords (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        host_mid INTEGER NOT NULL,
        word TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        bilibiliUserHostMid INTEGER,
        FOREIGN KEY (bilibiliUserHostMid) REFERENCES BilibiliUsers(host_mid),
        UNIQUE(host_mid, word)
      )`,

      `CREATE TABLE IF NOT EXISTS FilterTags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        host_mid INTEGER NOT NULL,
        tag TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        bilibiliUserHostMid INTEGER,
        FOREIGN KEY (bilibiliUserHostMid) REFERENCES BilibiliUsers(host_mid),
        UNIQUE(host_mid, tag)
      )`,

      'CREATE TABLE IF NOT EXISTS CardTitleCaches (title TEXT PRIMARY KEY, bvid TEXT NOT NULL, expiresAt INTEGER NOT NULL)'
    ]
    for (const query of queries) {
      await this.runQuery(query)
    }
  }

  /**
   * 关闭连接，幂等。热重载换代前由 `db:connections` disposer 调用。
   *
   * 先摘 `this.db` 再 close：close 是异步的，这期间进来的查询要走包装器的 null 守卫
   * 快速失败，而不是排到一个正在关的句柄上。
   * @returns close 回调报错（未完成语句会给 SQLITE_BUSY）时 reject，不吞 —— 吞掉等于把没释放的文件锁藏起来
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
        reject(new Error('[BilibiliDB] 数据库连接已关闭或尚未初始化，查询被拒绝'))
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
        reject(new Error('[BilibiliDB] 数据库连接已关闭或尚未初始化，查询被拒绝'))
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
        reject(new Error('[BilibiliDB] 数据库连接已关闭或尚未初始化，查询被拒绝'))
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
   * 读卡片标题反查到的 BV 号。
   * @param title 归一化后的卡片标题
   * @param now 当前时间戳（毫秒）
   * @returns 未过期的 BV 号；没有或已过期时 undefined
   */
  async getCardTitleCache (title: string, now = Date.now()): Promise<string | undefined> {
    const row = await this.getQuery<{ bvid: string }>('SELECT bvid FROM CardTitleCaches WHERE title = ? AND expiresAt > ?', [title, now])
    return row?.bvid
  }

  /**
   * 写卡片标题反查结果，保留 1 天；过期行只在写入时顺手清掉，表不会无限长。
   * @param title 归一化后的卡片标题
   * @param bvid 反查到的 BV 号
   * @param now 当前时间戳（毫秒）
   */
  async putCardTitleCache (title: string, bvid: string, now = Date.now()): Promise<void> {
    await this.runQuery('DELETE FROM CardTitleCaches WHERE expiresAt <= ?', [now])
    await this.runQuery('INSERT OR REPLACE INTO CardTitleCaches (title, bvid, expiresAt) VALUES (?, ?, ?)', [title, bvid, now + 86_400_000])
  }

  async getOrCreateBot (botId: string): Promise<BotRow> {
    let bot = await this.getQuery<BotRow>('SELECT * FROM Bots WHERE id = ?', [botId])
    if (!bot) {
      const now = new Date().toISOString()
      await this.runQuery(
        'INSERT INTO Bots (id, createdAt, updatedAt) VALUES (?, ?, ?)',
        [botId, now, now]
      )
      bot = { id: botId, createdAt: now, updatedAt: now }
    }
    return bot
  }

  async getOrCreateGroup (groupId: string, botId: string): Promise<GroupRow> {
    await this.getOrCreateBot(botId)
    let group = await this.getQuery<GroupRow>('SELECT * FROM Groups WHERE id = ?', [groupId])
    if (!group) {
      const now = new Date().toISOString()
      await this.runQuery(
        'INSERT INTO Groups (id, botId, createdAt, updatedAt) VALUES (?, ?, ?, ?)',
        [groupId, botId, now, now]
      )
      group = { id: groupId, botId, createdAt: now, updatedAt: now }
    } else if (group.botId !== botId) {
      const now = new Date().toISOString()
      await this.runQuery(
        'UPDATE Groups SET botId = ?, updatedAt = ? WHERE id = ?',
        [botId, now, groupId]
      )
      group.botId = botId
      group.updatedAt = now
    }
    return group
  }

  async getOrCreateBilibiliUser (host_mid: number, remark = ''): Promise<BilibiliUserRow> {
    let user = await this.getQuery<BilibiliUserRow>('SELECT * FROM BilibiliUsers WHERE host_mid = ?', [host_mid])
    if (!user) {
      const now = new Date().toISOString()
      await this.runQuery(
        'INSERT INTO BilibiliUsers (host_mid, remark, filterMode, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
        [host_mid, remark, 'blacklist', now, now]
      )
      user = {
        host_mid,
        remark,
        filterMode: 'blacklist',
        createdAt: now,
        updatedAt: now
      }
    } else {
      if (remark && user.remark !== remark) {
        const now = new Date().toISOString()
        await this.runQuery(
          'UPDATE BilibiliUsers SET remark = ?, updatedAt = ? WHERE host_mid = ?',
          [remark, now, host_mid]
        )
        user.remark = remark
        user.updatedAt = now
      }
    }
    return user
  }

  async subscribeBilibiliUser (
    groupId: string,
    botId: string,
    host_mid: number,
    remark = ''
  ): Promise<BilibiliSubscriptionRow> {
    await this.getOrCreateGroup(groupId, botId)
    await this.getOrCreateBilibiliUser(host_mid, remark)
    let subscription = await this.getQuery<BilibiliSubscriptionRow>(
      'SELECT * FROM GroupUserSubscriptions WHERE groupId = ? AND host_mid = ?',
      [groupId, host_mid]
    )
    if (!subscription) {
      const now = new Date().toISOString()
      await this.runQuery(
        'INSERT INTO GroupUserSubscriptions (groupId, host_mid, createdAt, updatedAt) VALUES (?, ?, ?, ?)',
        [groupId, host_mid, now, now]
      )
      subscription = { groupId, host_mid, createdAt: now, updatedAt: now }
    }
    return subscription
  }

  async unsubscribeBilibiliUser (groupId: string, host_mid: number): Promise<boolean> {
    const result = await this.runQuery(
      'DELETE FROM GroupUserSubscriptions WHERE groupId = ? AND host_mid = ?',
      [groupId, host_mid]
    )
    await this.runQuery(
      'DELETE FROM DynamicCaches WHERE groupId = ? AND host_mid = ?',
      [groupId, host_mid]
    )
    return result.changes > 0
  }

  async addDynamicCache (
    dynamic_id: string,
    host_mid: number,
    groupId: string,
    dynamic_type = ''
  ): Promise<DynamicCacheRow> {
    let cache = await this.getQuery<DynamicCacheRow>(
      'SELECT * FROM DynamicCaches WHERE dynamic_id = ? AND host_mid = ? AND groupId = ?',
      [dynamic_id, host_mid, groupId]
    )
    if (!cache) {
      const now = new Date().toISOString()
      const result = await this.runQuery(
        'INSERT INTO DynamicCaches (dynamic_id, host_mid, groupId, dynamic_type, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
        [dynamic_id, host_mid, groupId, dynamic_type, now, now]
      )
      cache = {
        id: result.lastID,
        dynamic_id,
        host_mid,
        groupId,
        dynamic_type,
        createdAt: now,
        updatedAt: now
      }
    }
    return cache
  }

  async isDynamicPushed (dynamic_id: string, host_mid: number, groupId: string): Promise<boolean> {
    const result = await this.getQuery<CountResult>(
      'SELECT COUNT(*) as count FROM DynamicCaches WHERE dynamic_id = ? AND host_mid = ? AND groupId = ?',
      [dynamic_id, host_mid, groupId]
    )
    return (result?.count || 0) > 0
  }

  async getBotGroups (botId: string): Promise<GroupRow[]> {
    return await this.allQuery<GroupRow>('SELECT * FROM Groups WHERE botId = ?', [botId])
  }

  async getGroupSubscriptions (groupId: string): Promise<BilibiliSubscriptionWithUser[]> {
    const subscriptions = await this.allQuery<{
      groupId: string
      host_mid: number
      createdAt: string
      updatedAt: string
      remark?: string
      filterMode: FilterMode
      bu_createdAt: string
      bu_updatedAt: string
    }>(
      `SELECT
        gus.groupId, gus.host_mid, gus.createdAt, gus.updatedAt,
        bu.remark, bu.filterMode,
        bu.createdAt as bu_createdAt, bu.updatedAt as bu_updatedAt
      FROM GroupUserSubscriptions gus
      LEFT JOIN BilibiliUsers bu ON gus.host_mid = bu.host_mid
      WHERE gus.groupId = ?`,
      [groupId]
    )
    return subscriptions.map(sub => ({
      groupId: sub.groupId,
      host_mid: sub.host_mid,
      createdAt: sub.createdAt,
      updatedAt: sub.updatedAt,
      bilibiliUser: {
        host_mid: sub.host_mid,
        remark: sub.remark,
        filterMode: sub.filterMode,
        createdAt: sub.bu_createdAt,
        updatedAt: sub.bu_updatedAt
      }
    }))
  }

  async getUserSubscribedGroups (host_mid: number): Promise<GroupRow[]> {
    return await this.allQuery<GroupRow>(
      `SELECT g.* FROM Groups g
      INNER JOIN GroupUserSubscriptions gus ON g.id = gus.groupId
      WHERE gus.host_mid = ?`,
      [host_mid]
    )
  }

  async getGroupDynamicCache (groupId: string, host_mid?: number): Promise<DynamicCacheRow[]> {
    let sql = 'SELECT * FROM DynamicCaches WHERE groupId = ?'
    const params: unknown[] = [groupId]
    if (host_mid) {
      sql += ' AND host_mid = ?'
      params.push(host_mid)
    }
    sql += ' ORDER BY createdAt DESC'
    return await this.allQuery<DynamicCacheRow>(sql, params)
  }

  async isSubscribed (host_mid: number, groupId: string): Promise<boolean> {
    const result = await this.getQuery<CountResult>(
      'SELECT COUNT(*) as count FROM GroupUserSubscriptions WHERE host_mid = ? AND groupId = ?',
      [host_mid, groupId]
    )
    return (result?.count || 0) > 0
  }

  /**
   * 批量同步配置文件中的订阅到数据库
   */
  async syncConfigSubscriptions (configItems: BilibiliPushItem[]): Promise<void> {
    // 1. 收集配置文件中的所有订阅关系
    const configSubscriptions = new Map<string, Set<number>>()
    for (const item of configItems) {
      const host_mid = item.host_mid
      const remark = item.remark ?? ''
      await this.getOrCreateBilibiliUser(host_mid, remark)
      for (const groupWithBot of item.group_id) {
        const [groupId, botId] = groupWithBot.split(':')
        if (!groupId || !botId) continue
        await this.getOrCreateGroup(groupId, botId)
        if (!configSubscriptions.has(groupId)) {
          configSubscriptions.set(groupId, new Set())
        }
        configSubscriptions.get(groupId)?.add(host_mid)
        const isSubscribed = await this.isSubscribed(host_mid, groupId)
        if (!isSubscribed) {
          await this.subscribeBilibiliUser(groupId, botId, host_mid, remark)
        }
      }
    }
    // 2. 获取数据库中的所有订阅关系，并与配置文件比较，删除不在配置文件中的订阅
    const allGroups = await this.allQuery<GroupRow>('SELECT * FROM Groups')
    for (const group of allGroups) {
      const groupId = group.id
      const configUps = configSubscriptions.get(groupId) ?? new Set<number>()
      const dbSubscriptions = await this.getGroupSubscriptions(groupId)
      for (const subscription of dbSubscriptions) {
        const host_mid = subscription.host_mid
        if (!configUps.has(host_mid)) {
          await this.unsubscribeBilibiliUser(groupId, host_mid)
          kkkLogger.mark(`已删除群组 ${groupId} 对UP主 ${host_mid} 的订阅`)
        }
      }
    }
    // 3. 清理不再被任何群组订阅的UP主记录及其过滤词和过滤标签
    const allUsers = await this.allQuery<BilibiliUserRow>('SELECT * FROM BilibiliUsers')
    for (const user of allUsers) {
      const host_mid = user.host_mid
      const subscribedGroups = await this.getUserSubscribedGroups(host_mid)
      if (subscribedGroups.length === 0) {
        await this.runQuery('DELETE FROM FilterWords WHERE host_mid = ?', [host_mid])
        await this.runQuery('DELETE FROM FilterTags WHERE host_mid = ?', [host_mid])
        await this.runQuery('DELETE FROM BilibiliUsers WHERE host_mid = ?', [host_mid])
        kkkLogger.mark(`已删除UP主 ${host_mid} 的记录及相关过滤设置（不再被任何群组订阅）`)
      }
    }
  }

  async updateFilterMode (host_mid: number, filterMode: FilterMode): Promise<BilibiliUserRow> {
    const user = await this.getOrCreateBilibiliUser(host_mid)
    const now = new Date().toISOString()
    await this.runQuery(
      'UPDATE BilibiliUsers SET filterMode = ?, updatedAt = ? WHERE host_mid = ?',
      [filterMode, now, host_mid]
    )
    return { ...user, filterMode, updatedAt: now }
  }

  async addFilterWord (host_mid: number, word: string): Promise<BilibiliFilterWordRow> {
    await this.getOrCreateBilibiliUser(host_mid)
    let filterWord = await this.getQuery<BilibiliFilterWordRow>(
      'SELECT * FROM FilterWords WHERE host_mid = ? AND word = ?',
      [host_mid, word]
    )
    if (!filterWord) {
      const now = new Date().toISOString()
      const result = await this.runQuery(
        'INSERT INTO FilterWords (host_mid, bilibiliUserHostMid, word, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
        [host_mid, host_mid, word, now, now]
      )
      filterWord = {
        id: result.lastID,
        host_mid,
        bilibiliUserHostMid: host_mid,
        word,
        createdAt: now,
        updatedAt: now
      }
    }
    return filterWord
  }

  async removeFilterWord (host_mid: number, word: string): Promise<boolean> {
    const result = await this.runQuery(
      'DELETE FROM FilterWords WHERE host_mid = ? AND word = ?',
      [host_mid, word]
    )
    return result.changes > 0
  }

  async addFilterTag (host_mid: number, tag: string): Promise<BilibiliFilterTagRow> {
    await this.getOrCreateBilibiliUser(host_mid)
    let filterTag = await this.getQuery<BilibiliFilterTagRow>(
      'SELECT * FROM FilterTags WHERE host_mid = ? AND tag = ?',
      [host_mid, tag]
    )
    if (!filterTag) {
      const now = new Date().toISOString()
      const result = await this.runQuery(
        'INSERT INTO FilterTags (host_mid, bilibiliUserHostMid, tag, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
        [host_mid, host_mid, tag, now, now]
      )
      filterTag = {
        id: result.lastID,
        host_mid,
        bilibiliUserHostMid: host_mid,
        tag,
        createdAt: now,
        updatedAt: now
      }
    }
    return filterTag
  }

  async removeFilterTag (host_mid: number, tag: string): Promise<boolean> {
    const result = await this.runQuery(
      'DELETE FROM FilterTags WHERE host_mid = ? AND tag = ?',
      [host_mid, tag]
    )
    return result.changes > 0
  }

  async getFilterWords (host_mid: number): Promise<string[]> {
    const filterWords = await this.allQuery<BilibiliFilterWordRow>('SELECT * FROM FilterWords WHERE host_mid = ?', [host_mid])
    return filterWords.map(word => word.word)
  }

  async getFilterTags (host_mid: number): Promise<string[]> {
    const filterTags = await this.allQuery<BilibiliFilterTagRow>('SELECT * FROM FilterTags WHERE host_mid = ?', [host_mid])
    return filterTags.map(tag => tag.tag)
  }

  async getFilterConfig (host_mid: number): Promise<BilibiliFilterConfig> {
    const user = await this.getOrCreateBilibiliUser(host_mid)
    const filterWords = await this.getFilterWords(host_mid)
    const filterTags = await this.getFilterTags(host_mid)
    return {
      filterMode: user.filterMode,
      filterWords,
      filterTags
    }
  }

  extractTextAndTags (dynamicData: BilibiliDynamicPayload): { text: string, tags: string[] } {
    let text = ''
    const tags: string[] = []
    if (!dynamicData || !dynamicData.modules || !dynamicData.modules.module_dynamic) {
      return { text, tags }
    }
    const moduleDynamic = dynamicData.modules.module_dynamic
    const liveContent = moduleDynamic.major?.live_rcmd?.content
    if (liveContent) {
      const content = JSON.parse(liveContent) as {
        live_play_info: { title: string, area_name: string }
      }
      text += content.live_play_info.title + ' '
      tags.push(content.live_play_info.area_name)
    }
    if (moduleDynamic.desc && moduleDynamic.desc.text) {
      text += moduleDynamic.desc.text + ' '
    }
    if (moduleDynamic.major && moduleDynamic.major.archive && moduleDynamic.major.archive.title) {
      text += moduleDynamic.major.archive.title + ' '
    }
    if (moduleDynamic.desc && moduleDynamic.desc.rich_text_nodes) {
      for (const node of moduleDynamic.desc.rich_text_nodes) {
        if (node.type !== 'RICH_TEXT_NODE_TYPE_TEXT') {
          tags.push(node.orig_text as string)
        }
      }
    }
    const DynamicType = getDynamicType()
    if (dynamicData.type === DynamicType.FORWARD && 'orig' in dynamicData) {
      if (dynamicData.orig!.type === DynamicType.AV) {
        // 缺字段直接抛给调用方，不在这里兜底
        text += dynamicData.orig!.modules!.module_dynamic!.major!.archive!.title + ''
      } else {
        kkkLogger.debug(`提取子动态文本和tag：https://t.bilibili.com/${dynamicData.id_str}`)
        try {
          text += dynamicData.orig!.modules!.module_dynamic!.major!.opus!.summary!.text + ' '
          for (const node of dynamicData.orig!.modules!.module_dynamic!.major!.opus!.summary!.rich_text_nodes!) {
            tags.push(node.orig_text as string)
          }
        } catch (error) {
          kkkLogger.error(`提取子动态文本和tag失败：${error}`)
        }
      }
    }
    return { text: text.trim(), tags }
  }

  async shouldFilter (PushItem: BilibiliFilterPushItem, extraTags: string[] = []): Promise<boolean> {
    const { filterMode, filterWords, filterTags } = await this.getFilterConfig(PushItem.host_mid)
    kkkLogger.debug(`
      获取用户${PushItem.remark}（${PushItem.host_mid}）的过滤配置：
      过滤模式：${filterMode}
      过滤词：${filterWords}
      过滤标签：${filterTags}
      `)
    const { text: mainText, tags: mainTags } = this.extractTextAndTags(PushItem.Dynamic_Data)
    kkkLogger.debug(`
      提取主动态的文本和标签：
      文本：${mainText}
      标签：[${mainTags.join('][')}]
      `)
    let allTags = [...mainTags, ...extraTags]
    let allText = mainText
    const DynamicType = getDynamicType()
    if (PushItem.Dynamic_Data.type === DynamicType.FORWARD && 'orig' in PushItem.Dynamic_Data) {
      const { text: origText, tags: origTags } = this.extractTextAndTags(PushItem.Dynamic_Data.orig as BilibiliDynamicPayload)
      allText += ' ' + origText
      allTags = [...allTags, ...origTags]
    }
    const hasFilterWord = filterWords.some(word => allText.includes(word))
    const hasFilterTag = filterTags.some(
      filterTag => allTags.some(tag => tag.includes(filterTag))
    )
    kkkLogger.debug(`
    UP主UID：${PushItem.host_mid}
    检查内容：${allText}
    检查标签：${allTags.join(', ')}
    命中词：[${filterWords.join('], [')}]
    命中标签：[${filterTags.join('], [')}]
    过滤模式：${filterMode}
    是否过滤：${hasFilterWord || hasFilterTag ? logger.red(`${hasFilterWord || hasFilterTag}`) : logger.green(`${hasFilterWord || hasFilterTag}`)}
    动态地址：${logger.green(`https://t.bilibili.com/${PushItem.Dynamic_Data.id_str}`)}
    动态类型：${PushItem.dynamic_type}
    `)
    if (filterMode === 'blacklist') {
      if (hasFilterWord || hasFilterTag) {
        kkkLogger.warn(`
        动态内容命中黑名单规则，已过滤该动态不再推送
        动态地址：${logger.yellow(`https://t.bilibili.com/${PushItem.Dynamic_Data.id_str}`)}
        命中的黑名单词：[${filterWords.join('], [')}]
        命中的黑名单标签：[${filterTags.join('], [')}]
        `)
        return true
      }
      return false
    } else {
      // 白名单模式：未命中白名单就过滤，但白名单为空时一条都不过滤
      if (filterWords.length === 0 && filterTags.length === 0) {
        return false
      }
      if (hasFilterWord || hasFilterTag) {
        return false
      }
      kkkLogger.warn(`
        动态内容未命中白名单规则，已过滤该动态不再推送
        动态地址：${logger.yellow(`https://t.bilibili.com/${PushItem.Dynamic_Data.id_str}`)}
        当前白名单词：[${filterWords.join('], [')}]
        当前白名单标签：[${filterTags.join('], [')}]
      `)
      return true
    }
  }

  /**
   * 清理旧的动态缓存记录。
   *
   * 判据是「够老」**并且**「不在该订阅目标最新 N 条之内」，两个条件同时满足才删。
   *
   * 只按年龄删会重复推送：这张表里的行就是「这条内容对这个群推过了」的去重键，
   * 键一旦消失、而内容还出现在接口返回里，就会被当成新内容再推一遍。而有两条路径
   * 压根没有时间窗兜底：
   * - 直播场次（键是 host_mid + room_id + live_time）：一场播只有一行，播多久这行就得活多久。
   *   保留期调成 7 天也只是把引信拉长，长播/挂机直播间照样中招。
   * - 喜欢 / 推荐列表：接口只返回最新一页，没有「多久以前的不推」这道过滤。
   *
   * 所以改成按订阅目标分区保留最新 KEEP_PER_TARGET 条。接口一页远不到这个数，
   * 于是「内容还可能出现在列表里」的键绝不会被删掉；同时退订/换群留下的陈旧行
   * 仍然会随年龄被回收，表不会无界增长。
   *
   * @param days 年龄阈值（天）
   */
  async cleanOldDynamicCache (days = 7): Promise<number> {
    const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    const result = await this.runQuery(
      `DELETE FROM DynamicCaches
       WHERE datetime(createdAt) < datetime(?)
         AND id NOT IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (
               PARTITION BY host_mid, groupId
               ORDER BY datetime(createdAt) DESC, id DESC
             ) AS rn
             FROM DynamicCaches
           ) WHERE rn <= ?
         )`,
      [cutoffDate.toISOString(), KEEP_PER_TARGET]
    )
    return result.changes ?? 0
  }

  /** 为了向后兼容，保留groupRepository和dynamicCacheRepository属性 */
  get groupRepository (): { find: (options?: { where?: { botId?: string } }) => Promise<GroupRow[]> } {
    return {
      find: async options => {
        if (options?.where?.botId) {
          return await this.getBotGroups(options.where.botId)
        }
        return await this.allQuery<GroupRow>('SELECT * FROM Groups')
      }
    }
  }

  get dynamicCacheRepository (): { find: (options?: DynamicCacheFindOptions) => Promise<DynamicCacheWithDates[]>; delete: (conditions: DynamicCacheDeleteConditions) => Promise<{ affected: number }> } {
    return {
      find: async (options = {}) => {
        const { where = {}, order, take, relations } = options
        let sql = 'SELECT * FROM DynamicCaches'
        const params: unknown[] = []
        const conditions: string[] = []
        if (where.groupId) {
          conditions.push('groupId = ?')
          params.push(where.groupId)
        }
        if (where.host_mid) {
          conditions.push('host_mid = ?')
          params.push(where.host_mid)
        }
        if (where.dynamic_id) {
          conditions.push('dynamic_id = ?')
          params.push(where.dynamic_id)
        }
        if (conditions.length > 0) {
          sql += ' WHERE ' + conditions.join(' AND ')
        }
        if (order) {
          const orderClauses: string[] = []
          const allowedFields = ['id', 'dynamic_id', 'host_mid', 'groupId', 'dynamic_type', 'createdAt', 'updatedAt']
          const allowedDirections = ['ASC', 'DESC']
          for (const [field, direction] of Object.entries(order)) {
            if (allowedFields.includes(field) && allowedDirections.includes(direction)) {
              orderClauses.push(`${field} ${direction}`)
            }
          }
          if (orderClauses.length > 0) {
            sql += ' ORDER BY ' + orderClauses.join(', ')
          }
        }
        if (take) {
          sql += ' LIMIT ?'
          params.push(take.toString())
        }
        const caches = await this.allQuery<DynamicCacheRow>(sql, params)
        if (relations && relations.includes('bilibiliUser')) {
          const result: DynamicCacheWithDates[] = []
          for (const cache of caches) {
            const bilibiliUser = await this.getQuery<BilibiliUserRow>('SELECT * FROM BilibiliUsers WHERE host_mid = ?', [cache.host_mid])
            result.push({
              ...cache,
              bilibiliUser,
              createdAt: new Date(cache.createdAt),
              updatedAt: new Date(cache.updatedAt)
            })
          }
          return result
        }
        return caches.map(cache => ({
          ...cache,
          createdAt: new Date(cache.createdAt),
          updatedAt: new Date(cache.updatedAt)
        }))
      },
      delete: async conditions => {
        const { groupId, host_mid, dynamic_id } = conditions
        if (groupId && host_mid) {
          const result = await this.runQuery(
            'DELETE FROM DynamicCaches WHERE groupId = ? AND host_mid = ?',
            [groupId, host_mid]
          )
          return { affected: result.changes }
        }
        if (groupId) {
          const result = await this.runQuery(
            'DELETE FROM DynamicCaches WHERE groupId = ?',
            [groupId]
          )
          return { affected: result.changes }
        }
        if (host_mid) {
          const result = await this.runQuery(
            'DELETE FROM DynamicCaches WHERE host_mid = ?',
            [host_mid]
          )
          return { affected: result.changes }
        }
        if (dynamic_id) {
          const result = await this.runQuery(
            'DELETE FROM DynamicCaches WHERE dynamic_id = ?',
            [dynamic_id]
          )
          return { affected: result.changes }
        }
        return { affected: 0 }
      }
    }
  }
}
