import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sqlite3 from 'sqlite3'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginPath: join(tmpdir(), 'kkkkkk-pushdb-unused') }
}))

const config = vi.hoisted(() => ({
  pushlist: { douyin: [], bilibili: [] } as Record<string, unknown[] | null>,
  pushlistParseFailed: (): boolean => false
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: config }))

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

const { DouyinDBBase } = await import('../../src/module/db/douyin')
const { BilibiliDBBase } = await import('../../src/module/db/bilibili')
const { KEEP_PER_TARGET } = await import('../../src/module/db/retention')

type PushDatabase = InstanceType<typeof DouyinDBBase> | InstanceType<typeof BilibiliDBBase>

const repoDataPath = join(process.cwd(), 'data')
const temporaryDirectories: string[] = []
const openDatabases: PushDatabase[] = []
let repoDataSnapshot = ''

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

/** 关闭连接，Windows 下未关闭的 SQLite 句柄会阻止删除临时目录 */
const closeDatabase = async (instance: Pick<PushDatabase, 'db'>): Promise<void> => {
  const connection = instance.db
  if (!connection) return
  await new Promise<void>((resolve, reject) => {
    connection.close(error => error ? reject(error) : resolve())
  })
}

const createDataDir = async (): Promise<string> => {
  const dataPath = await mkdtemp(join(tmpdir(), 'kkkkkk-pushdb-'))
  temporaryDirectories.push(dataPath)
  return dataPath
}

const createDouyinDB = async (existingDataPath?: string) => {
  const dataPath = existingDataPath ?? await createDataDir()
  const db = await new DouyinDBBase(dataPath).init()
  openDatabases.push(db)
  return { db, dataPath }
}

const createBilibiliDB = async () => {
  const dataPath = await createDataDir()
  const db = await new BilibiliDBBase(dataPath).init()
  openDatabases.push(db)
  return { db, dataPath }
}

/** 关掉旧连接模拟进程退出，之后在同一目录上重新 init，让启动对账真跑一遍 */
const closeForRestart = async (db: PushDatabase): Promise<void> => {
  const index = openDatabases.indexOf(db)
  if (index !== -1) openDatabases.splice(index, 1)
  await closeDatabase(db)
}

beforeAll(async () => {
  repoDataSnapshot = await snapshotRepoData()
})

afterEach(async () => {
  await Promise.all(openDatabases.splice(0).map(closeDatabase))
  await Promise.all(temporaryDirectories.splice(0).map(async directory => {
    await rm(directory, { recursive: true, force: true })
  }))
})

afterAll(async () => {
  expect(await snapshotRepoData()).toBe(repoDataSnapshot)
})

describe('DouyinDBBase', () => {
  it('creates the database inside the injected data directory', async () => {
    const { db, dataPath } = await createDouyinDB()

    expect(existsSync(join(dataPath, 'douyin.db'))).toBe(true)
    expect(db.dbPath).toBe(join(dataPath, 'douyin.db'))
  })

  it('subscribes a group to a user and reports the subscription', async () => {
    const { db } = await createDouyinDB()

    await db.subscribeDouyinUser('group-1', 'bot-1', 'sec-1', '12345', '测试用户')

    expect(await db.isSubscribed('sec-1', 'group-1')).toBe(true)
    expect(await db.getGroupSubscriptions('group-1')).toMatchObject([
      {
        groupId: 'group-1',
        sec_uid: 'sec-1',
        douyinUser: { sec_uid: 'sec-1', short_id: '12345', remark: '测试用户', living: false, filterMode: 'blacklist' }
      }
    ])
    expect(await db.getUserSubscribedGroups('sec-1')).toMatchObject([{ id: 'group-1', botId: 'bot-1' }])
  })

  it('updates the stored bot when a group moves to another bot', async () => {
    const { db } = await createDouyinDB()

    await db.subscribeDouyinUser('group-1', 'bot-1', 'sec-1')
    const group = await db.getOrCreateGroup('group-1', 'bot-2')

    expect(group.botId).toBe('bot-2')
    expect(await db.getUserSubscribedGroups('sec-1')).toMatchObject([{ id: 'group-1', botId: 'bot-2' }])
  })

  it('separates the pushed-work cache per push type', async () => {
    const { db } = await createDouyinDB()

    await db.addAwemeCache('aweme-1', 'sec-1', 'group-1', 'post')

    expect(await db.isAwemePushed('aweme-1', 'sec-1', 'group-1', 'post')).toBe(true)
    expect(await db.isAwemePushed('aweme-1', 'sec-1', 'group-1', 'favorite')).toBe(false)
    expect(await db.hasHistory('sec-1', 'group-1', 'post')).toBe(true)
    expect(await db.hasHistory('sec-1', 'group-1', 'favorite')).toBe(false)
  })

  it('reuses the existing cache row instead of inserting duplicates', async () => {
    const { db } = await createDouyinDB()

    const first = await db.addAwemeCache('aweme-1', 'sec-1', 'group-1')
    const second = await db.addAwemeCache('aweme-1', 'sec-1', 'group-1')

    expect(second.id).toBe(first.id)
    expect(await db.allQuery('SELECT id FROM AwemeCaches')).toHaveLength(1)
  })

  it('drops the cached works when a subscription is removed', async () => {
    const { db } = await createDouyinDB()
    await db.subscribeDouyinUser('group-1', 'bot-1', 'sec-1')
    await db.addAwemeCache('aweme-1', 'sec-1', 'group-1')

    expect(await db.unsubscribeDouyinUser('group-1', 'sec-1')).toBe(true)

    expect(await db.isSubscribed('sec-1', 'group-1')).toBe(false)
    expect(await db.isAwemePushed('aweme-1', 'sec-1', 'group-1')).toBe(false)
    expect(await db.unsubscribeDouyinUser('group-1', 'sec-1')).toBe(false)
  })

  it('keeps an old row while it is still among the newest per target', async () => {
    // 清理判据从「够老」改成了「够老 **且** 不在该目标最新 KEEP_PER_TARGET 条之内」。
    // 这条用例原来断言 stale 会被删 —— 现在两行都在保留窗口内，一行都不该删。
    // 为什么要这样改：这张表的行就是去重键，键消失而作品还在接口列表里就会重复推送。
    const { db } = await createDouyinDB()
    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
    await db.addAwemeCache('fresh', 'sec-1', 'group-1')
    await db.runQuery(
      'INSERT INTO AwemeCaches (aweme_id, sec_uid, groupId, pushType, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
      ['stale', 'sec-1', 'group-1', 'post', old, old]
    )

    expect(await db.cleanOldAwemeCache(7)).toBe(0)

    expect(await db.isAwemePushed('fresh', 'sec-1', 'group-1')).toBe(true)
    expect(await db.isAwemePushed('stale', 'sec-1', 'group-1')).toBe(true)
  })

  it('recycles rows that fell out of the newest window', async () => {
    // 保留策略是上界不是永久保留：超出 KEEP_PER_TARGET 的陈旧行仍要回收，否则表无界增长。
    const { db } = await createDouyinDB()
    const total = KEEP_PER_TARGET + 20
    // 一条 INSERT 塞完 120 行，不要 for 循环逐条 await：本地 sqlite 快（半秒），
    // 但 CI 的 windows runner 磁盘慢得多，逐条提交会跑到 60 秒、撞上 30 秒超时。
    const rows = Array.from({ length: total }, (_, index) => {
      const stamp = new Date(Date.now() - (total - index) * 24 * 60 * 60 * 1000).toISOString()
      return [`aweme-${index}`, 'sec-1', 'group-1', 'post', stamp, stamp]
    })
    await db.runQuery(
      `INSERT INTO AwemeCaches (aweme_id, sec_uid, groupId, pushType, createdAt, updatedAt) VALUES ${rows.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`,
      rows.flat()
    )

    expect(await db.cleanOldAwemeCache(1)).toBe(20)

    // 最老的 20 条被回收，最新的一条必须还在
    expect(await db.isAwemePushed('aweme-0', 'sec-1', 'group-1')).toBe(false)
    expect(await db.isAwemePushed(`aweme-${total - 1}`, 'sec-1', 'group-1')).toBe(true)
  })

  it('counts each push type as its own target when recycling', async () => {
    // AwemeCaches 的 UNIQUE 是 (aweme_id, sec_uid, groupId, pushType)：同一条作品在
    // post / favorite / recommend 下是三个独立去重键。分区不带 pushType 的话，
    // 一种类型的行会挤掉另一种的，导致那一种重复推送。
    const { db } = await createDouyinDB()
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    for (const pushType of ['post', 'favorite', 'recommend']) {
      await db.runQuery(
        'INSERT INTO AwemeCaches (aweme_id, sec_uid, groupId, pushType, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
        ['shared-aweme', 'sec-1', 'group-1', pushType, old, old]
      )
    }

    // 三个分区各只有 1 行，都在保留窗口内
    expect(await db.cleanOldAwemeCache(1)).toBe(0)
  })

  it('tracks the live status of a subscribed user', async () => {
    const { db } = await createDouyinDB()
    await db.getOrCreateDouyinUser('sec-1')

    expect(await db.updateLiveStatus('sec-1', true)).toBe(true)
    expect(await db.getLiveStatus('sec-1')).toEqual({ living: true })

    await db.updateLiveStatus('sec-1', false)
    expect(await db.getLiveStatus('sec-1')).toEqual({ living: false })
    expect(await db.updateLiveStatus('missing', true)).toBe(false)
  })

  it('stores filter words, tags and the filter mode per user', async () => {
    const { db } = await createDouyinDB()

    await db.addFilterWord('sec-1', '广告')
    await db.addFilterTag('sec-1', '带货')
    await db.updateFilterMode('sec-1', 'whitelist')

    expect(await db.getFilterConfig('sec-1')).toEqual({
      filterMode: 'whitelist',
      filterWords: ['广告'],
      filterTags: ['带货']
    })

    expect(await db.removeFilterWord('sec-1', '广告')).toBe(true)
    expect(await db.removeFilterTag('sec-1', '带货')).toBe(true)
    expect(await db.getFilterConfig('sec-1')).toEqual({
      filterMode: 'whitelist',
      filterWords: [],
      filterTags: []
    })
  })

  it('keeps rows from a legacy cache table that predates the push type column', async () => {
    const dataPath = await createDataDir()
    const dbPath = join(dataPath, 'douyin.db')

    // 用独立连接写入旧结构后关闭，避免与 init() 的连接争用同一文件
    const seed = new sqlite3.Database(dbPath)
    await new Promise<void>((resolve, reject) => {
      seed.serialize(() => {
        seed.run(`CREATE TABLE AwemeCaches (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          aweme_id TEXT NOT NULL,
          sec_uid TEXT NOT NULL,
          groupId TEXT NOT NULL,
          createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
          updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(aweme_id, sec_uid, groupId)
        )`)
        seed.run(
          'INSERT INTO AwemeCaches (aweme_id, sec_uid, groupId) VALUES (?, ?, ?)',
          ['legacy-aweme', 'sec-legacy', 'group-legacy'],
          error => error ? reject(error) : resolve()
        )
      })
    })
    await new Promise<void>((resolve, reject) => {
      seed.close(error => error ? reject(error) : resolve())
    })

    const migrated = await new DouyinDBBase(dataPath).init()
    openDatabases.push(migrated)

    // 旧记录被保留并归入默认推送类型
    expect(await migrated.isAwemePushed('legacy-aweme', 'sec-legacy', 'group-legacy', 'post')).toBe(true)
    const columns = await migrated.allQuery<{ name: string }>('PRAGMA table_info(AwemeCaches)')
    expect(columns.map(column => column.name)).toContain('pushType')

    // 迁移后仍可写入新记录
    await migrated.addAwemeCache('new-aweme', 'sec-legacy', 'group-legacy', 'favorite')
    expect(await migrated.isAwemePushed('new-aweme', 'sec-legacy', 'group-legacy', 'favorite')).toBe(true)
    expect(await migrated.allQuery('SELECT id FROM AwemeCaches')).toHaveLength(2)
  })
})

describe('抖音直播待发周期（隔离 SQLite）', () => {
  type DouyinDB = InstanceType<typeof DouyinDBBase>
  type Subscription = Parameters<DouyinDB['syncConfigSubscriptions']>[0][number]
  const first = { groupId: 'group-a', botId: 'bot-1' }
  const second = { groupId: 'group-b', botId: 'bot-1' }
  const third = { groupId: 'group-c', botId: 'bot-2' }
  const otherBot = { ...first, botId: 'bot-2' }

  const subscription = (sec_uid: string, ...targets: (typeof first)[]): Subscription => ({
    switch: true, sec_uid, group_id: targets.map(({ groupId, botId }) => `${groupId}:${botId}`)
  })

  const sync = async (db: DouyinDB, ...items: Subscription[]) => {
    config.pushlist.douyin = items
    await db.syncConfigSubscriptions(items)
  }

  const restart = async (db: DouyinDB, dataPath: string) => {
    await closeForRestart(db)
    return (await createDouyinDB(dataPath)).db
  }

  const state = async (db: DouyinDB, sec_uid = 'sec-1') => ({
    living: (await db.getQuery<{ living: number }>('SELECT living FROM DouyinUsers WHERE sec_uid = ?', [sec_uid]))?.living ?? null,
    cycles: (await db.allQuery('SELECT sec_uid FROM DouyinLivePushCycles WHERE sec_uid = ?', [sec_uid])).length,
    targets: await db.allQuery<typeof first>(
      'SELECT groupId, botId FROM DouyinLivePushTargets WHERE sec_uid = ? ORDER BY groupId, botId', [sec_uid]
    )
  })

  const faultRows = {
    prepare: "BEFORE INSERT ON DouyinLivePushTargets WHEN NEW.sec_uid = 'sec-1' AND NEW.groupId = 'group-b' AND NEW.botId = 'bot-1'",
    complete: "BEFORE DELETE ON DouyinLivePushTargets WHEN OLD.sec_uid = 'sec-1' AND OLD.groupId = 'group-a' AND OLD.botId = 'bot-1'",
    clear: "BEFORE DELETE ON DouyinLivePushCycles WHEN OLD.sec_uid = 'sec-1'",
    unsubscribe: "BEFORE DELETE ON DouyinUsers WHEN OLD.sec_uid = 'sec-1'"
  }

  const withFault = async (db: DouyinDB, operation: keyof typeof faultRows, check: () => Promise<void>) => {
    await db.runQuery(`CREATE TRIGGER fail_live_row ${faultRows[operation]} BEGIN SELECT RAISE(ABORT, 'fail_live_${operation}'); END`)
    try {
      await check()
    } finally {
      await db.runQuery('DROP TRIGGER fail_live_row')
    }
  }

  afterEach(() => {
    config.pushlist.douyin = []
  })

  it('D01 从无直播表的旧库迁移，重复建表不改旧记录或已初始化名单', async () => {
    const { db } = await createDouyinDB()
    await sync(db, subscription('legacy-on', first), subscription('legacy-off', second))
    await db.updateLiveStatus('legacy-on', true)
    await db.addAwemeCache('existing-post', 'legacy-on', first.groupId)
    await db.runQuery('DROP TABLE IF EXISTS DouyinLivePushTargets')
    await db.runQuery('DROP TABLE IF EXISTS DouyinLivePushCycles')
    const legacyRows = async () => ({
      users: await db.allQuery('SELECT * FROM DouyinUsers ORDER BY sec_uid'),
      subscriptions: await db.allQuery('SELECT * FROM GroupUserSubscriptions ORDER BY sec_uid'),
      caches: await db.allQuery('SELECT * FROM AwemeCaches ORDER BY id')
    })
    const before = await legacyRows()

    await db.createTables()
    expect(await db.allQuery('PRAGMA table_info(DouyinLivePushCycles)')).toMatchObject([
      { name: 'sec_uid', type: 'TEXT', notnull: 1, pk: 1 }
    ])
    expect(await db.allQuery('PRAGMA table_info(DouyinLivePushTargets)')).toMatchObject([
      { name: 'sec_uid', type: 'TEXT', notnull: 1, pk: 1 },
      { name: 'groupId', type: 'TEXT', notnull: 1, pk: 2 },
      { name: 'botId', type: 'TEXT', notnull: 1, pk: 3 }
    ])
    expect(await state(db, 'legacy-on')).toEqual({ living: 1, cycles: 0, targets: [] })
    expect(await state(db, 'legacy-off')).toEqual({ living: 0, cycles: 0, targets: [] })
    expect(await db.prepareLivePushTargets('legacy-on', [first])).toEqual([])
    expect(await db.prepareLivePushTargets('legacy-off', [second])).toEqual([second])
    await db.createTables()
    expect(await state(db, 'legacy-on')).toEqual({ living: 1, cycles: 0, targets: [] })
    expect(await state(db, 'legacy-off')).toEqual({ living: 0, cycles: 1, targets: [second] })
    expect(await legacyRows()).toEqual(before)

    await db.runQuery('DROP TABLE DouyinLivePushTargets')
    await db.createTables()
    expect(await state(db, 'legacy-off')).toEqual({ living: 0, cycles: 1, targets: [] })
    expect(await legacyRows()).toEqual(before)
  })

  it('D02 第二个目标插入失败，重开仍没有标记或半份名单', async () => {
    const { db, dataPath } = await createDouyinDB()
    await sync(db, subscription('sec-1', first, second))
    await withFault(db, 'prepare', async () => {
      await expect(db.prepareLivePushTargets('sec-1', [first, second])).rejects.toThrow('fail_live_prepare')
    })
    const empty = { living: 0, cycles: 0, targets: [] }
    expect(await state(db)).toEqual(empty)
    const reopened = await restart(db, dataPath)
    expect(await state(reopened)).toEqual(empty)
    expect(await reopened.prepareLivePushTargets('sec-1', [first, second])).toEqual([first, second])
  })

  it('D03 只初始化有效订阅一次，去重后按本轮输入顺序返回交集', async () => {
    const { db } = await createDouyinDB()
    await sync(db, subscription('sec-1', first, second, third))
    expect(await db.prepareLivePushTargets('missing', [first])).toEqual([])
    expect(await state(db, 'missing')).toEqual({ living: null, cycles: 0, targets: [] })
    expect(await db.prepareLivePushTargets('sec-1', [otherBot, { ...first, groupId: '' }])).toEqual([])
    expect(await state(db)).toEqual({ living: 0, cycles: 0, targets: [] })

    expect(await db.prepareLivePushTargets('sec-1', [second, first, otherBot, first])).toEqual([second, first])
    const initial = { living: 0, cycles: 1, targets: [first, second] }
    expect(await state(db)).toEqual(initial)
    expect(await db.prepareLivePushTargets('sec-1', [first, second, third])).toEqual([first, second])
    expect(await db.prepareLivePushTargets('sec-1', [third, second])).toEqual([second])
    expect(await state(db)).toEqual(initial)
  })

  it.each([
    { id: 'D04', fails: false, living: 1, remaining: [otherBot, second] },
    { id: 'D05', fails: true, living: 0, remaining: [first, otherBot, second] }
  ])('$id 精确完成三元组（删除失败：$fails），重开核对相邻三元组', async ({ fails, living, remaining }) => {
    const { db, dataPath } = await createDouyinDB()
    await sync(db, subscription('sec-1', first, second), subscription('sec-2', first))
    await db.prepareLivePushTargets('sec-1', [first, second])
    await db.prepareLivePushTargets('sec-2', [first])
    await db.runQuery('INSERT INTO DouyinLivePushTargets (sec_uid, groupId, botId) VALUES (?, ?, ?)',
      ['sec-1', otherBot.groupId, otherBot.botId])

    if (fails) {
      await withFault(db, 'complete', async () => {
        await expect(db.completeLivePushTarget('sec-1', first)).rejects.toThrow('fail_live_complete')
      })
    } else {
      await db.completeLivePushTarget('sec-1', first)
      await db.completeLivePushTarget('sec-1', first)
    }
    const checkControls = async (reader: DouyinDB) => {
      expect(await state(reader)).toEqual({ living, cycles: 1, targets: remaining })
      expect(await state(reader, 'sec-2')).toEqual({ living: 0, cycles: 1, targets: [first] })
    }
    const valid = fails ? [first, second] : [second]
    expect(await db.prepareLivePushTargets('sec-1', [otherBot, first, second])).toEqual(valid)
    await checkControls(db)
    await closeForRestart(db)
    const reader = new DouyinDBBase(dataPath)
    reader.db = new sqlite3.Database(reader.dbPath, sqlite3.OPEN_READONLY)
    openDatabases.push(reader)
    await checkControls(reader)

    const reopened = await restart(reader, dataPath)
    expect(await reopened.prepareLivePushTargets('sec-1', [first, second, otherBot])).toEqual(valid)
    expect(await state(reopened)).toEqual({ living, cycles: 1, targets: valid })
    expect(await state(reopened, 'sec-2')).toEqual({ living: 0, cycles: 1, targets: [first] })
  })

  it('D05 有标记和精确待发但无用户时，完成必须拒绝，不删待发也不补造用户', async () => {
    const { db } = await createDouyinDB()
    await db.runQuery('INSERT INTO DouyinLivePushCycles (sec_uid) VALUES (?)', ['sec-1'])
    await db.runQuery('INSERT INTO DouyinLivePushTargets (sec_uid, groupId, botId) VALUES (?, ?, ?)',
      ['sec-1', first.groupId, first.botId])
    const orphan = { living: null, cycles: 1, targets: [first] }
    expect(await state(db)).toEqual(orphan)
    await expect(db.completeLivePushTarget('sec-1', first)).rejects.toThrow(/无法更新抖音用户 sec-1 的直播状态/)
    expect(await state(db)).toEqual(orphan)
    expect(await db.getDouyinUser('sec-1')).toBeNull()
  })

  it('D06 全部未送达，旧待发删空后停用的剩余订阅仍保留周期', async () => {
    const { db, dataPath } = await createDouyinDB()
    await sync(db, subscription('sec-1', first))
    await db.prepareLivePushTargets('sec-1', [first])
    expect(await state(db)).toEqual({ living: 0, cycles: 1, targets: [first] })
    await sync(db, { ...subscription('sec-1', second), switch: false, pushTypes: ['post'] })
    expect(await db.isSubscribed('sec-1', second.groupId)).toBe(true)
    const drained = { living: 0, cycles: 1, targets: [] }
    expect(await state(db)).toEqual(drained)
    const reopened = await restart(db, dataPath)
    for (let poll = 0; poll < 3; poll++) {
      expect(await reopened.prepareLivePushTargets('sec-1', [second])).toEqual([])
      expect(await state(reopened)).toEqual(drained)
    }
  })

  it('D07 完整配置同轮更换唯一 Bot，不让新 Bot 接手旧周期', async () => {
    const { db } = await createDouyinDB()
    await sync(db, subscription('sec-1', first))
    await db.prepareLivePushTargets('sec-1', [first])
    await sync(db, subscription('sec-1', otherBot))
    expect(await db.getUserSubscribedGroups('sec-1')).toMatchObject([{ id: first.groupId, botId: otherBot.botId }])
    expect(await state(db)).toEqual({ living: 0, cycles: 1, targets: [] })
    expect(await db.prepareLivePushTargets('sec-1', [otherBot])).toEqual([])
  })

  it.each([
    { living: false, pending: false }, { living: false, pending: true },
    { living: true, pending: false }, { living: true, pending: true }
  ])('D08 全退订删除用户、过滤项和周期（living=$living，pending=$pending）', async ({ living, pending }) => {
    const { db, dataPath } = await createDouyinDB()
    await sync(db, subscription('sec-1', first))
    await db.prepareLivePushTargets('sec-1', [first])
    if (!pending) await db.completeLivePushTarget('sec-1', first)
    await db.updateLiveStatus('sec-1', living)
    await db.addFilterWord('sec-1', '测试词')
    await db.addFilterTag('sec-1', '测试标签')
    expect(await state(db)).toEqual({ living: Number(living), cycles: 1, targets: pending ? [first] : [] })
    expect(await db.getFilterWords('sec-1')).toEqual(['测试词'])
    expect(await db.getFilterTags('sec-1')).toEqual(['测试标签'])

    await sync(db)
    const checkRemoved = async (reader: DouyinDB) => {
      expect(await state(reader)).toEqual({ living: null, cycles: 0, targets: [] })
      expect(await reader.isSubscribed('sec-1', first.groupId)).toBe(false)
      expect(await reader.getFilterWords('sec-1')).toEqual([])
      expect(await reader.getFilterTags('sec-1')).toEqual([])
    }
    await checkRemoved(db)
    await checkRemoved(await restart(db, dataPath))
  })

  it('D08 重开时删除退订用户失败，收尾事务回滚且初始化释放主连接', async () => {
    const { db, dataPath } = await createDouyinDB()
    await sync(db, subscription('sec-1', first))
    await db.prepareLivePushTargets('sec-1', [first])
    await db.updateLiveStatus('sec-1', true)
    await db.addFilterWord('sec-1', '测试词')
    await db.addFilterTag('sec-1', '测试标签')
    const user = await db.getDouyinUser('sec-1')
    config.pushlist.douyin = []

    await withFault(db, 'unsubscribe', async () => {
      const reopening = new DouyinDBBase(dataPath)
      const main = { db: reopening.db }
      const closed = vi.fn()
      const configRead = vi.spyOn(config, 'pushlistParseFailed').mockImplementationOnce(() => {
        main.db = reopening.db
        main.db?.once('close', closed)
        return false
      })
      try {
        await expect(reopening.init()).rejects.toThrow('fail_live_unsubscribe')
        expect(await db.isSubscribed('sec-1', first.groupId)).toBe(false)
        expect(await state(db)).toEqual({ living: 1, cycles: 1, targets: [first] })
        expect(await db.getDouyinUser('sec-1')).toEqual(user)
        expect(await db.getFilterWords('sec-1')).toEqual(['测试词'])
        expect(await db.getFilterTags('sec-1')).toEqual(['测试标签'])
        expect(closed).toHaveBeenCalledOnce()
      } finally {
        configRead.mockRestore()
        if (!closed.mock.calls.length) await closeDatabase(main.db ? main : reopening)
      }
    })
  })

  it('D09 全退订后同场重新订阅，只用当前目标初始化新周期', async () => {
    const { db } = await createDouyinDB()
    await sync(db, subscription('sec-1', first, second))
    await db.prepareLivePushTargets('sec-1', [first, second])
    await db.completeLivePushTarget('sec-1', first)
    await sync(db)
    expect(await state(db)).toEqual({ living: null, cycles: 0, targets: [] })
    await sync(db, subscription('sec-1', third))
    expect(await state(db)).toEqual({ living: 0, cycles: 0, targets: [] })
    expect(await db.prepareLivePushTargets('sec-1', [first, second, third])).toEqual([third])
    expect(await state(db)).toEqual({ living: 0, cycles: 1, targets: [third] })
  })

  it('D10 所有投递未完成也能明确关播，重复关播后可按新名单开播', async () => {
    const { db } = await createDouyinDB()
    await sync(db, subscription('sec-1', first, second, third), subscription('sec-2', first, second))
    await db.prepareLivePushTargets('sec-1', [first, second])
    await db.prepareLivePushTargets('sec-2', [first, second])
    await db.completeLivePushTarget('sec-2', second)
    const otherStreamer = { living: 1, cycles: 1, targets: [first] }
    expect(await state(db)).toEqual({ living: 0, cycles: 1, targets: [first, second] })
    await db.clearLivePushCycle('sec-1')
    expect(await state(db)).toEqual({ living: 0, cycles: 0, targets: [] })
    expect(await state(db, 'sec-2')).toEqual(otherStreamer)
    await db.clearLivePushCycle('sec-1')
    expect(await state(db, 'sec-2')).toEqual(otherStreamer)
    await db.completeLivePushTarget('sec-1', first)
    expect(await state(db)).toEqual({ living: 0, cycles: 0, targets: [] })
    expect(await db.prepareLivePushTargets('sec-1', [third])).toEqual([third])
    expect(await state(db)).toEqual({ living: 0, cycles: 1, targets: [third] })
  })

  it.each([
    { operation: 'prepare', fails: false }, { operation: 'prepare', fails: true },
    { operation: 'complete', fails: false }, { operation: 'complete', fails: true },
    { operation: 'clear', fails: false }, { operation: 'clear', fails: true }
  ] as const)('D11 $operation（触发故障：$fails）不初始化临时实例，不占用共享事务或遗留 WAL 连接', async ({ operation, fails }) => {
    const { db } = await createDouyinDB()
    expect(await db.getQuery('PRAGMA journal_mode=WAL')).toEqual({ journal_mode: 'wal' })
    await sync(db, subscription('sec-1', first, second))
    if (operation !== 'prepare') await db.prepareLivePushTargets('sec-1', [first, second])
    if (operation === 'clear') await db.updateLiveStatus('sec-1', true)
    const before = await state(db)
    const configRead = vi.spyOn(config, 'pushlistParseFailed')
    const operations = {
      prepare: () => db.prepareLivePushTargets('sec-1', [first, second]),
      complete: () => db.completeLivePushTarget('sec-1', first),
      clear: () => db.clearLivePushCycle('sec-1')
    }
    const exercise = async () => {
      await db.runQuery('BEGIN DEFERRED')
      try {
        const result = operations[operation]()
        if (fails) await expect(result).rejects.toThrow(`fail_live_${operation}`)
        else await result
      } finally {
        await db.runQuery('ROLLBACK')
      }
    }
    try {
      if (fails) await withFault(db, operation, exercise)
      else await exercise()
      expect(configRead).not.toHaveBeenCalled()
    } finally {
      configRead.mockRestore()
    }
    const committed = {
      prepare: { living: 0, cycles: 1, targets: [first, second] },
      complete: { living: 1, cycles: 1, targets: [second] },
      clear: { living: 0, cycles: 0, targets: [] }
    }
    expect(await state(db)).toEqual(fails ? before : committed[operation])
    expect(existsSync(`${db.dbPath}-wal`)).toBe(true)
    await closeForRestart(db)
    expect(existsSync(`${db.dbPath}-wal`)).toBe(false)
    expect(existsSync(`${db.dbPath}-shm`)).toBe(false)
  })
})

describe('BilibiliDBBase', () => {
  it('creates the database inside the injected data directory', async () => {
    const { db, dataPath } = await createBilibiliDB()

    expect(existsSync(join(dataPath, 'bilibili.db'))).toBe(true)
    expect(db.dbPath).toBe(join(dataPath, 'bilibili.db'))
  })

  it('subscribes a group to a user and reports the subscription', async () => {
    const { db } = await createBilibiliDB()

    await db.subscribeBilibiliUser('group-1', 'bot-1', 1234, 'UP主')

    expect(await db.isSubscribed(1234, 'group-1')).toBe(true)
    expect(await db.getGroupSubscriptions('group-1')).toMatchObject([
      {
        groupId: 'group-1',
        host_mid: 1234,
        bilibiliUser: { host_mid: 1234, remark: 'UP主', filterMode: 'blacklist' }
      }
    ])
  })

  it('records pushed dynamics and reports them once cached', async () => {
    const { db } = await createBilibiliDB()

    await db.addDynamicCache('dynamic-1', 1234, 'group-1', 'DYNAMIC_TYPE_AV')

    expect(await db.isDynamicPushed('dynamic-1', 1234, 'group-1')).toBe(true)
    expect(await db.isDynamicPushed('dynamic-2', 1234, 'group-1')).toBe(false)
    expect(await db.getGroupDynamicCache('group-1', 1234)).toMatchObject([
      { dynamic_id: 'dynamic-1', host_mid: 1234, groupId: 'group-1', dynamic_type: 'DYNAMIC_TYPE_AV' }
    ])
  })

  it('drops the cached dynamics when a subscription is removed', async () => {
    const { db } = await createBilibiliDB()
    await db.subscribeBilibiliUser('group-1', 'bot-1', 1234)
    await db.addDynamicCache('dynamic-1', 1234, 'group-1')

    expect(await db.unsubscribeBilibiliUser('group-1', 1234)).toBe(true)

    expect(await db.isSubscribed(1234, 'group-1')).toBe(false)
    expect(await db.isDynamicPushed('dynamic-1', 1234, 'group-1')).toBe(false)
  })

  it('keeps an old dynamic row while it is still among the newest per target', async () => {
    // 同 douyin 侧：判据改成「够老 **且** 不在最新 KEEP_PER_TARGET 条之内」，两行都该留下
    const { db } = await createBilibiliDB()
    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
    await db.addDynamicCache('fresh', 1234, 'group-1')
    await db.runQuery(
      'INSERT INTO DynamicCaches (dynamic_id, host_mid, groupId, dynamic_type, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
      ['stale', 1234, 'group-1', '', old, old]
    )

    expect(await db.cleanOldDynamicCache(7)).toBe(0)

    expect(await db.isDynamicPushed('fresh', 1234, 'group-1')).toBe(true)
    expect(await db.isDynamicPushed('stale', 1234, 'group-1')).toBe(true)
  })

  it('keeps a long-running live session key no matter how old it gets', async () => {
    // 这是改动的正题：直播场次键是 host_mid + room_id + live_time，一场播只有一行。
    // 只按年龄删的话，播满保留期后这行被回收，下一轮直播推送会把同一场当成新场次再推一遍。
    // 一个长播 30 天的直播间在该 (host_mid, group) 下只有这一行，必须活着。
    const { db } = await createBilibiliDB()
    const veryOld = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    await db.runQuery(
      'INSERT INTO DynamicCaches (dynamic_id, host_mid, groupId, dynamic_type, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
      ['live_100_room1_1690000000', 100, 'group-1', 'live', veryOld, veryOld]
    )

    expect(await db.cleanOldDynamicCache(1)).toBe(0)
    expect(await db.isDynamicPushed('live_100_room1_1690000000', 100, 'group-1')).toBe(true)
  })

  it('recycles dynamic rows that fell out of the newest window', async () => {
    const { db } = await createBilibiliDB()
    const total = KEEP_PER_TARGET + 20
    // 单条批量 INSERT，理由同 douyin 侧那条：逐条 await 在 CI 的慢磁盘上会撞超时
    const rows = Array.from({ length: total }, (_, index) => {
      const stamp = new Date(Date.now() - (total - index) * 24 * 60 * 60 * 1000).toISOString()
      return [`dyn-${index}`, 1234, 'group-1', '', stamp, stamp]
    })
    await db.runQuery(
      `INSERT INTO DynamicCaches (dynamic_id, host_mid, groupId, dynamic_type, createdAt, updatedAt) VALUES ${rows.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`,
      rows.flat()
    )

    expect(await db.cleanOldDynamicCache(1)).toBe(20)

    expect(await db.isDynamicPushed('dyn-0', 1234, 'group-1')).toBe(false)
    expect(await db.isDynamicPushed(`dyn-${total - 1}`, 1234, 'group-1')).toBe(true)
  })

  it('stores filter words, tags and the filter mode per user', async () => {
    const { db } = await createBilibiliDB()

    await db.addFilterWord(1234, '恰饭')
    await db.addFilterTag(1234, '广告')
    await db.updateFilterMode(1234, 'whitelist')

    expect(await db.getFilterConfig(1234)).toEqual({
      filterMode: 'whitelist',
      filterWords: ['恰饭'],
      filterTags: ['广告']
    })
  })

  it('stores and reads the card title cache before it expires', async () => {
    const { db } = await createBilibiliDB()
    const now = 1_700_000_000_000

    await db.putCardTitleCache('示例视频标题甲', 'BV1xx411c7mD', now)

    expect(await db.getCardTitleCache('示例视频标题甲', now)).toBe('BV1xx411c7mD')
    expect(await db.getCardTitleCache('示例视频标题甲', now + 86_400_000 - 1)).toBe('BV1xx411c7mD')
    expect(await db.getCardTitleCache('示例视频标题乙', now)).toBeUndefined()
  })

  it('treats the card title cache as expired once its TTL elapsed', async () => {
    const { db } = await createBilibiliDB()
    const now = 1_700_000_000_000
    await db.putCardTitleCache('示例视频标题甲', 'BV1xx411c7mD', now)

    expect(await db.getCardTitleCache('示例视频标题甲', now + 86_400_001)).toBeUndefined()
  })

  it('prunes expired card title rows on the next write', async () => {
    const { db } = await createBilibiliDB()
    const now = 1_700_000_000_000
    await db.putCardTitleCache('示例视频标题甲', 'BV1xx411c7mD', now)

    await db.putCardTitleCache('示例视频标题乙', 'BV2xx411c7mE', now + 86_400_000 + 1)

    expect(await db.allQuery('SELECT COUNT(*) AS n FROM CardTitleCaches')).toEqual([{ n: 1 }])
    expect(await db.getCardTitleCache('示例视频标题乙', now + 86_400_000 + 1)).toBe('BV2xx411c7mE')
  })
})

describe('syncConfigSubscriptions 的空配置清理', () => {
  it('抖音配置清空后取消订阅并删掉无人订阅的用户与过滤项', async () => {
    const { db } = await createDouyinDB()
    await db.syncConfigSubscriptions([
      { switch: true, sec_uid: 'sec-1', short_id: '123', group_id: ['group-1:bot-1'], remark: '博主' }
    ])
    await db.addFilterWord('sec-1', '恰饭')
    await db.addFilterTag('sec-1', '广告')
    expect(await db.isSubscribed('sec-1', 'group-1')).toBe(true)

    await db.syncConfigSubscriptions([])

    expect(await db.isSubscribed('sec-1', 'group-1')).toBe(false)
    expect(await db.getGroupSubscriptions('group-1')).toEqual([])
    expect(await db.getDouyinUser('sec-1')).toBeNull()
    expect(await db.getFilterWords('sec-1')).toEqual([])
    expect(await db.getFilterTags('sec-1')).toEqual([])
  })

  it('B站配置清空后取消订阅并删掉无人订阅的 UP 主与过滤项', async () => {
    const { db } = await createBilibiliDB()
    await db.syncConfigSubscriptions([
      { switch: true, host_mid: 42, group_id: ['group-1:bot-1'], remark: 'UP主' }
    ])
    await db.addFilterWord(42, '恰饭')
    await db.addFilterTag(42, '广告')
    expect(await db.isSubscribed(42, 'group-1')).toBe(true)

    await db.syncConfigSubscriptions([])

    expect(await db.isSubscribed(42, 'group-1')).toBe(false)
    expect(await db.getGroupSubscriptions('group-1')).toEqual([])
    expect(await db.getFilterWords(42)).toEqual([])
    expect(await db.getFilterTags(42)).toEqual([])
    expect(await db.getQuery('SELECT host_mid FROM BilibiliUsers WHERE host_mid = ?', [42])).toBeUndefined()
  })
})

describe('init 遇解析失败的 pushlist 保留订阅', () => {
  afterEach(() => {
    config.pushlist = { douyin: [], bilibili: [] }
    config.pushlistParseFailed = () => false
  })

  // 与真实 Config 读到坏文件时一致：整份退回默认值 null，登记报解析失败
  const breakPushlist = (): void => {
    config.pushlist = { douyin: null, bilibili: null }
    config.pushlistParseFailed = () => true
  }

  const seedDouyin = async (): Promise<string> => {
    const { db, dataPath } = await createDouyinDB()
    await db.syncConfigSubscriptions([
      { switch: true, sec_uid: 'sec-1', short_id: '123', group_id: ['group-1:bot-1'], remark: '博主' }
    ])
    await db.addAwemeCache('aweme-1', 'sec-1', 'group-1')
    await db.addFilterWord('sec-1', '恰饭')
    await db.addFilterTag('sec-1', '广告')
    await closeForRestart(db)
    return dataPath
  }

  const seedBilibili = async (): Promise<string> => {
    const { db, dataPath } = await createBilibiliDB()
    await db.syncConfigSubscriptions([
      { switch: true, host_mid: 42, group_id: ['group-1:bot-1'], remark: 'UP主' }
    ])
    await db.addDynamicCache('dynamic-1', 42, 'group-1')
    await db.addFilterWord(42, '恰饭')
    await db.addFilterTag(42, '广告')
    await closeForRestart(db)
    return dataPath
  }

  it('抖音：解析失败时订阅、推送缓存、过滤词都还在', async () => {
    const dataPath = await seedDouyin()
    breakPushlist()

    const db = await new DouyinDBBase(dataPath).init()
    openDatabases.push(db)

    expect(await db.isSubscribed('sec-1', 'group-1')).toBe(true)
    expect(await db.isAwemePushed('aweme-1', 'sec-1', 'group-1')).toBe(true)
    expect(await db.getFilterWords('sec-1')).toEqual(['恰饭'])
    expect(await db.getFilterTags('sec-1')).toEqual(['广告'])
  })

  it('抖音对照：解析成功、键为 null 时按空列表清掉', async () => {
    const dataPath = await seedDouyin()
    config.pushlist = { douyin: null, bilibili: null }

    const db = await new DouyinDBBase(dataPath).init()
    openDatabases.push(db)

    expect(await db.isSubscribed('sec-1', 'group-1')).toBe(false)
    expect(await db.isAwemePushed('aweme-1', 'sec-1', 'group-1')).toBe(false)
    expect(await db.getDouyinUser('sec-1')).toBeNull()
    expect(await db.getFilterWords('sec-1')).toEqual([])
    expect(await db.getFilterTags('sec-1')).toEqual([])
  })

  it('B站：解析失败时订阅、推送缓存、过滤词都还在', async () => {
    const dataPath = await seedBilibili()
    breakPushlist()

    const db = await new BilibiliDBBase(dataPath).init()
    openDatabases.push(db)

    expect(await db.isSubscribed(42, 'group-1')).toBe(true)
    expect(await db.isDynamicPushed('dynamic-1', 42, 'group-1')).toBe(true)
    expect(await db.getFilterWords(42)).toEqual(['恰饭'])
    expect(await db.getFilterTags(42)).toEqual(['广告'])
  })

  it('B站对照：解析成功、键为 null 时按空列表清掉', async () => {
    const dataPath = await seedBilibili()
    config.pushlist = { douyin: null, bilibili: null }

    const db = await new BilibiliDBBase(dataPath).init()
    openDatabases.push(db)

    expect(await db.isSubscribed(42, 'group-1')).toBe(false)
    expect(await db.isDynamicPushed('dynamic-1', 42, 'group-1')).toBe(false)
    expect(await db.getFilterWords(42)).toEqual([])
    expect(await db.getFilterTags(42)).toEqual([])
    expect(await db.getQuery('SELECT host_mid FROM BilibiliUsers WHERE host_mid = ?', [42])).toBeUndefined()
  })
})

describe('database singletons', () => {
  it('initialises each database once across repeated getters', async () => {
    vi.resetModules()
    const initialised: string[] = []

    class CountingDB {
      db = null
      readonly label: string

      constructor (label: string) {
        this.label = label
      }

      async init (): Promise<this> {
        initialised.push(this.label)
        await new Promise(resolve => setTimeout(resolve, 30))
        return this
      }
    }

    vi.doMock('../../src/module/db/statistics', () => ({
      StatisticsDBBase: class extends CountingDB {
        constructor () {
          super('statistics')
        }
      }
    }))
    vi.doMock('../../src/module/db/douyin', () => ({
      DouyinDBBase: class extends CountingDB {
        constructor () {
          super('douyin')
        }
      }
    }))
    vi.doMock('../../src/module/db/bilibili', () => ({
      BilibiliDBBase: class extends CountingDB {
        constructor () {
          super('bilibili')
        }
      }
    }))
    vi.doMock('../../src/module/db/livePreview', () => ({
      LivePreviewDBBase: class extends CountingDB {
        constructor () {
          super('livePreview')
        }
      }
    }))

    const db = await import('../../src/module/db/index')

    const [statisticsA, statisticsB] = await Promise.all([db.getStatisticsDB(), db.getStatisticsDB()])
    const [douyinA, douyinB] = await Promise.all([db.getDouyinDB(), db.getDouyinDB()])
    const [bilibiliA, bilibiliB] = await Promise.all([db.getBilibiliDB(), db.getBilibiliDB()])
    const [livePreviewA, livePreviewB] = await Promise.all([db.getLivePreviewDB(), db.getLivePreviewDB()])
    const all = await db.initAllDatabases()

    expect(statisticsA).not.toBeNull()
    expect(statisticsB).toBe(statisticsA)
    expect(douyinB).toBe(douyinA)
    expect(bilibiliB).toBe(bilibiliA)
    expect(livePreviewB).toBe(livePreviewA)
    expect(all).toEqual({
      douyinDB: douyinA,
      bilibiliDB: bilibiliA,
      statisticsDB: statisticsA,
      livePreviewDB: livePreviewA
    })
    expect(initialised.sort()).toEqual(['bilibili', 'douyin', 'livePreview', 'statistics'])
    expect(db.getDouyinDB.peek()).toBe(douyinA)
    expect(db.getBilibiliDB.peek()).toBe(bilibiliA)
    expect(db.getStatisticsDB.peek()).toBe(statisticsA)
    expect(db.getLivePreviewDB.peek()).toBe(livePreviewA)

    vi.doUnmock('../../src/module/db/statistics')
    vi.doUnmock('../../src/module/db/douyin')
    vi.doUnmock('../../src/module/db/bilibili')
    vi.doUnmock('../../src/module/db/livePreview')
    vi.resetModules()
  })
})
