import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginPath: join(tmpdir(), 'kkkkkk-livepreviewdb-unused') }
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

const { LivePreviewDBBase } = await import('../../src/module/db/livePreview')
type LivePreviewDB = InstanceType<typeof LivePreviewDBBase>
type LivePreviewRow = Awaited<ReturnType<LivePreviewDB['pending']>>[number]

const temporaryDirectories: string[] = []
const openDatabases: LivePreviewDB[] = []

/** 关闭连接：Windows 下未关闭的 SQLite 句柄会阻止删除临时目录 */
const closeDatabase = async (instance: LivePreviewDB): Promise<void> => {
  const connection = instance.db
  if (!connection) return
  await new Promise<void>((resolve, reject) => {
    connection.close((error: Error | null) => error ? reject(error) : resolve())
  })
}

/** 每个用例一个独立的临时库，避免用例间互相看见对方的行 */
const openDB = async (directory?: string): Promise<LivePreviewDB> => {
  if (!directory) {
    directory = await mkdtemp(join(tmpdir(), 'kkkkkk-livepreviewdb-'))
    temporaryDirectories.push(directory)
  }
  const instance = await new LivePreviewDBBase(directory).init()
  openDatabases.push(instance)
  return instance
}

const ticket = (options: Partial<Parameters<LivePreviewDB['enqueue']>[0]> = {}): Parameters<LivePreviewDB['enqueue']>[0] => ({
  selfId: '10001',
  sessionType: 'group',
  sessionId: '999',
  platform: 'douyin',
  roomKey: 'douyin:123456',
  roomUrl: 'https://live.douyin.com/123456',
  ...options
})

// 旧账可能超过新配额，只在测试临时库直接造行，事务避免逐行同步磁盘。
const seedRows = async (db: LivePreviewDB, roomKey: string, count: number): Promise<void> => {
  await db.runQuery('BEGIN')
  try {
    for (let index = 0; index < count; index++) {
      const row = ticket({ roomKey, sessionId: `seed-${index}` })
      await db.runQuery(
        'INSERT INTO LivePreviewQueue (selfId, sessionType, sessionId, platform, roomKey, roomUrl, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [row.selfId, row.sessionType, row.sessionId, row.platform, row.roomKey, row.roomUrl, '2026-11-16T00:00:00.000Z']
      )
    }
    await db.runQuery('COMMIT')
  } catch (error) {
    await db.runQuery('ROLLBACK')
    throw error
  }
}

afterEach(async () => {
  while (openDatabases.length > 0) await closeDatabase(openDatabases.pop()!)
  while (temporaryDirectories.length > 0) {
    await rm(temporaryDirectories.pop()!, { recursive: true, force: true })
  }
})

describe('LivePreviewDBBase', () => {
  it('落盘的字段能原样读回来', async () => {
    const db = await openDB()
    await db.enqueue(ticket())

    const rows = await db.subscribers('douyin:123456')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      selfId: '10001',
      sessionType: 'group',
      sessionId: '999',
      platform: 'douyin',
      roomKey: 'douyin:123456',
      roomUrl: 'https://live.douyin.com/123456'
    })
    expect(rows[0].createdAt).toBeTruthy()
  })

  /*
    UNIQUE 落在 selfId + sessionType + sessionId + roomKey 四列上：同一个会话把同一条
    链接连转三次不该排三份，而 INSERT OR IGNORE 让这件事不用先查后写。
  */
  it('同一个会话对同一房间重复入队只留一行', async () => {
    const db = await openDB()
    await db.enqueue(ticket())
    await db.enqueue(ticket())
    await db.enqueue(ticket())

    expect(await db.subscribers('douyin:123456')).toHaveLength(1)
  })

  it('同一房间的不同会话各占一行', async () => {
    const db = await openDB()
    await db.enqueue(ticket({ sessionId: '999' }))
    await db.enqueue(ticket({ sessionId: '888' }))
    await db.enqueue(ticket({ sessionType: 'private', sessionId: '777' }))

    const rows = await db.subscribers('douyin:123456')
    expect(rows.map(row => `${row.sessionType}:${row.sessionId}`)).toEqual([
      'group:999',
      'group:888',
      'private:777'
    ])
  })

  // 多 bot 实例在线时，同一个群同一个房间在两个实例上是两条独立的订阅
  it('不同 bot 实例算不同订阅者', async () => {
    const db = await openDB()
    await db.enqueue(ticket({ selfId: '10001' }))
    await db.enqueue(ticket({ selfId: '10002' }))

    expect(await db.subscribers('douyin:123456')).toHaveLength(2)
  })

  it('subscribers 只给指定房间的行', async () => {
    const db = await openDB()
    await db.enqueue(ticket())
    await db.enqueue(ticket({ platform: 'bilibili', roomKey: 'bilibili:654', roomUrl: 'https://live.bilibili.com/654' }))

    expect(await db.subscribers('douyin:123456')).toHaveLength(1)
    expect(await db.subscribers('bilibili:654')).toHaveLength(1)
    expect(await db.pending()).toHaveLength(2)
  })

  it('release 按房间号清掉它的所有订阅者', async () => {
    const db = await openDB()
    await db.enqueue(ticket({ sessionId: '999' }))
    await db.enqueue(ticket({ sessionId: '888' }))
    await db.enqueue(ticket({ platform: 'bilibili', roomKey: 'bilibili:654', roomUrl: 'https://live.bilibili.com/654' }))

    expect(await db.release('douyin:123456')).toBe(2)
    expect(await db.subscribers('douyin:123456')).toEqual([])
    // 别的房间不受影响
    expect(await db.pending()).toHaveLength(1)
  })

  // 重启恢复读的就是这个：库文件里剩下的行必须能跨连接读回来
  it('账本跨连接存活', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'kkkkkk-livepreviewdb-'))
    temporaryDirectories.push(directory)

    const first = await new LivePreviewDBBase(directory).init()
    await first.enqueue(ticket())
    await closeDatabase(first)

    const second = await new LivePreviewDBBase(directory).init()
    openDatabases.push(second)
    const rows = await second.pending()

    expect(rows).toHaveLength(1)
    expect(rows[0].roomUrl).toBe('https://live.douyin.com/123456')
  })

  it('enqueue 返回本次落盘 ID，重复四键不改写旧行', async () => {
    const db = await openDB()
    const input = ticket({ selfId: "bot'甲", sessionId: "群'1", roomKey: "douyin:房间'1", roomUrl: "https://live.douyin.com/room?name='甲'" })
    const accepted = await db.enqueue(input)
    const [original] = await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue WHERE roomKey = ?', [input.roomKey])
    expect(accepted).toEqual({ status: 'accepted', id: original.id })
    expect(original).toMatchObject(input)
    expect(original.createdAt).toBeTruthy()

    await db.enqueue(ticket({ sessionId: 'later' }))
    expect(await db.enqueue({ ...input, platform: 'bilibili', roomUrl: 'https://live.bilibili.com/changed' })).toEqual({ status: 'duplicate', row: original })
    expect(await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue WHERE roomKey = ?', [input.roomKey])).toEqual([original])
    expect(await db.allQuery('SELECT id FROM LivePreviewQueue')).toHaveLength(2)
  })

  it('D1：按房间与 ID 窄读窄删，重复 ID 不扩大范围且保留后来订阅', async () => {
    const db = await openDB()
    const roomKey = ticket().roomKey
    await db.enqueue(ticket({ sessionId: 'A' }))
    const [a] = await db.subscribers(roomKey)
    await db.enqueue(ticket({ sessionId: 'B' }))
    await db.enqueue(ticket({ roomKey: 'douyin:other', sessionId: 'C' }))
    const [b, other] = await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue WHERE id > ? ORDER BY id', [a.id])
    const ids: readonly number[] = [b.id, other.id, a.id, a.id]

    expect(await db.rowsByIds(roomKey, [])).toEqual([])
    expect(await db.rowsByIds(roomKey, [other.id])).toEqual([])
    expect(await db.rowsByIds(roomKey, ids)).toEqual([a, b])
    expect(await db.releaseRows(roomKey, [])).toBe(0)
    expect(await db.releaseRows(roomKey, [other.id])).toBe(0)
    expect(await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue ORDER BY id')).toEqual([a, b, other])

    expect(await db.releaseRows(roomKey, [other.id, a.id, a.id])).toBe(1)
    expect(await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue ORDER BY id')).toEqual([b, other])
    expect(await db.releaseRows(roomKey, [a.id, a.id])).toBe(0)
    expect(await db.release(roomKey)).toBe(1)
    expect(await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue ORDER BY id')).toEqual([other])
  })

  it.each([
    { scope: 'room', connections: 1, total: 100 },
    { scope: 'room', connections: 2, total: 100 },
    { scope: 'global', connections: 1, total: 2000 },
    { scope: 'global', connections: 2, total: 2000 }
  ])('D2：$scope 配额最后一个名额，$connections 个连接竞争只准入一人', async ({ scope, connections, total }) => {
    const db = await openDB()
    const roomKey = ticket().roomKey
    if (scope === 'room') {
      await seedRows(db, roomKey, 99)
    } else {
      for (let room = 0; room < 20; room++) {
        await seedRows(db, `douyin:seed-room-${room}`, room === 19 ? 99 : 100)
      }
    }
    expect(await db.allQuery('SELECT COUNT(*) AS count FROM LivePreviewQueue')).toEqual([{ count: total - 1 }])
    const duplicateRoom = scope === 'room' ? roomKey : 'douyin:seed-room-0'
    const [original] = await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue WHERE roomKey = ? AND sessionId = ?', [duplicateRoom, 'seed-0'])
    const rival = connections === 2 ? await openDB(dirname(db.dbPath)) : db
    const requests = [ticket({ sessionId: 'candidate-A' }), ticket({ sessionId: 'candidate-B' })]
    // 两条调用都结算后才进入断言和清理，不能让另一连接还在写临时库。
    const results = await Promise.allSettled([db.enqueue(requests[0]), rival.enqueue(requests[1])])
    const admitted = await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue WHERE sessionId IN (?, ?) ORDER BY id', ['candidate-A', 'candidate-B'])

    expect(admitted).toHaveLength(1)
    expect(results).toEqual(requests.map(request => ({
      status: 'fulfilled',
      value: request.sessionId === admitted[0].sessionId ? { status: 'accepted', id: admitted[0].id } : { status: 'rejected' }
    })))
    expect(await db.allQuery('SELECT COUNT(*) AS count FROM LivePreviewQueue')).toEqual([{ count: total }])
    expect(await rival.enqueue(ticket({ roomKey: duplicateRoom, sessionId: 'seed-0', platform: 'bilibili', roomUrl: 'https://live.bilibili.com/changed' }))).toEqual({ status: 'duplicate', row: original })
    expect(await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue WHERE id = ?', [original.id])).toEqual([original])
    expect(await db.allQuery('SELECT COUNT(*) AS count FROM LivePreviewQueue')).toEqual([{ count: total }])
  })

  it('D3：历史 201 人与全库 2001 行不丢失，删前页并重连后仍按固定 H 分页', async () => {
    let db = await openDB()
    const roomKey = ticket().roomKey
    const directory = dirname(db.dbPath)
    await seedRows(db, roomKey, 201)
    await seedRows(db, 'douyin:other-history', 1800)
    const original = await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue ORDER BY id')
    expect(original).toHaveLength(2001)
    expect(original.filter(row => row.roomKey === roomKey)).toHaveLength(201)
    const highWater = await db.maxPendingId()
    expect(highWater).toBe(original[2000].id)
    expect(await db.enqueue(ticket({ sessionId: 'new-in-overfull-room' }))).toEqual({ status: 'rejected' })
    expect(await db.enqueue(ticket({ roomKey: 'douyin:new-room' }))).toEqual({ status: 'rejected' })
    expect(await db.enqueue(ticket({ sessionId: 'seed-0', roomUrl: 'https://live.douyin.com/changed' }))).toEqual({ status: 'duplicate', row: original[0] })
    expect(await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue ORDER BY id')).toEqual(original)

    const firstPage = await db.pendingPage(0, highWater, 100)
    expect(firstPage).toEqual(original.slice(0, 100))
    expect(firstPage).toHaveLength(100)
    expect(await db.releaseRows(roomKey, firstPage.map(row => row.id))).toBe(100)
    await db.close()
    db = await openDB(directory)
    expect(await db.maxPendingId()).toBe(highWater)
    expect(await db.allQuery('SELECT COUNT(*) AS count FROM LivePreviewQueue')).toEqual([{ count: 1901 }])

    const newTicket = ticket({ roomKey: 'douyin:after-H' })
    const accepted = await db.enqueue(newTicket)
    const [newRow] = await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue WHERE roomKey = ?', [newTicket.roomKey])
    expect(accepted).toEqual({ status: 'accepted', id: newRow.id })
    expect(newRow.id).toBeGreaterThan(highWater)
    expect(await db.maxPendingId()).toBe(newRow.id)

    let afterId = firstPage[99].id
    for (let offset = 100; offset < original.length; offset += 100) {
      const page = await db.pendingPage(afterId, highWater, 100)
      expect(page.length).toBeLessThanOrEqual(100)
      expect(page).toEqual(original.slice(offset, offset + 100))
      afterId = page[page.length - 1].id
    }
    expect(afterId).toBe(highWater)
    expect(await db.pendingPage(afterId, highWater, 100)).toEqual([])
    expect(await db.pendingPage(highWater, newRow.id, 1)).toEqual([newRow])
    expect(await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue ORDER BY id')).toEqual([...original.slice(100), newRow])
  })

  it('空库 H 为零，页游标下界排除、上界包含，合法安全整数边界可读', async () => {
    const db = await openDB()
    expect(await db.maxPendingId()).toBe(0)
    expect(await db.pendingPage(0, 0, 1)).toEqual([])
    await seedRows(db, ticket().roomKey, 3)
    const rows = await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue ORDER BY id')
    expect(await db.pendingPage(0, rows[2].id, 1)).toEqual([rows[0]])
    expect(await db.pendingPage(rows[0].id, rows[1].id, 100)).toEqual([rows[1]])
    expect(await db.pendingPage(rows[1].id, rows[1].id, 1)).toEqual([])
    expect(await db.pendingPage(rows[2].id, rows[0].id, 1)).toEqual([])
    expect(await db.pendingPage(0, Number.MAX_SAFE_INTEGER, 100)).toEqual(rows)
    expect(await db.pendingPage(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 100)).toEqual([])
  })

  it.each(['afterId', 'maxId', 'limit'] as const)('pendingPage 拒绝非法 %s，查询失败不伪装空页', async (field) => {
    const db = await openDB()
    await seedRows(db, ticket().roomKey, 1)
    const before = await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue')
    const invalidValues = field === 'limit' ? [-1, 0, 0.5, 101, NaN, Infinity] : [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]
    for (const value of invalidValues) {
      await expect(db.pendingPage(field === 'afterId' ? value : 0, field === 'maxId' ? value : 1, field === 'limit' ? value : 1)).rejects.toThrow()
    }
    expect(await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue')).toEqual(before)
  })

  describe.each(['rowsByIds', 'releaseRows'] as const)('%s ID 边界', (method) => {
    it('接受只读的 100 个正安全整数，包含最大安全整数', async () => {
      const db = await openDB()
      const ids: readonly number[] = [...Array.from({ length: 99 }, (_, index) => index + 1), Number.MAX_SAFE_INTEGER]
      expect(await db[method](ticket().roomKey, ids)).toEqual(method === 'rowsByIds' ? [] : 0)
    })

    it('非法 ID 或超过 100 项必须拒绝，不能先处理合法成员', async () => {
      const db = await openDB()
      await db.enqueue(ticket())
      const before = await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue')
      for (const invalid of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(db[method](ticket().roomKey, [before[0].id, invalid])).rejects.toThrow()
      }
      await expect(db[method](ticket().roomKey, Array.from({ length: 101 }, (_, index) => index + 1))).rejects.toThrow()
      expect(await db.allQuery<LivePreviewRow>('SELECT * FROM LivePreviewQueue')).toEqual(before)
    })
  })

  it.each([
    { name: 'enqueue', query: (db: LivePreviewDB) => db.enqueue(ticket()) },
    { name: 'maxPendingId', query: (db: LivePreviewDB) => db.maxPendingId() },
    { name: 'pendingPage', query: (db: LivePreviewDB) => db.pendingPage(0, 1, 1) },
    { name: 'rowsByIds 非空', query: (db: LivePreviewDB) => db.rowsByIds(ticket().roomKey, [1]) },
    { name: 'rowsByIds 空集', query: (db: LivePreviewDB) => db.rowsByIds(ticket().roomKey, []) },
    { name: 'releaseRows 非空', query: (db: LivePreviewDB) => db.releaseRows(ticket().roomKey, [1]) },
    { name: 'releaseRows 空集', query: (db: LivePreviewDB) => db.releaseRows(ticket().roomKey, []) }
  ])('D4：关闭后的 $name reject 原关闭错误', async ({ query }) => {
    const db = await openDB()
    await db.close()
    await expect(query(db)).rejects.toThrow('[LivePreviewDB] 数据库连接已关闭或尚未初始化，查询被拒绝')
  })
})
