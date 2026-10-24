/**
 * `this.db` 为 null 时查询包装器必须 reject。
 *
 * 原来写的是 `this.db?.run(...)`：连接不在时 run 根本不被调用，回调永不触发，
 * 返回的 Promise 既不 resolve 也不 reject，调用方永远 await 下去。
 * 热重载的 `db:connections` disposer 会把连接关掉，而 `stopLivePreviewQueue()` 超时后
 * 只是放手不等、drain 跑完还要回来写账本 —— 那条链正好撞上它。守卫是 disposer 安全的前提。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginPath: join(tmpdir(), 'kkkkkk-db-guard-unused') }
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: { pushlist: { douyin: [], bilibili: [] } }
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

const { BilibiliDBBase } = await import('../../src/module/db/bilibili')
const { DouyinDBBase } = await import('../../src/module/db/douyin')
const { LivePreviewDBBase } = await import('../../src/module/db/livePreview')
const { StatisticsDBBase } = await import('../../src/module/db/statistics')

/** 只进构造函数不进 init()，这条路径不碰磁盘，所以这个目录永远不会被建出来 */
const unusedPath = join(tmpdir(), 'kkkkkk-db-guard-never-written')

const temporaryDirectories: string[] = []

/** 构造后不 init：`db` 还是 null，与连接被 disposer 关掉之后是同一个形态 */
const wrapperCases = [
  { name: 'DouyinDB.runQuery', call: async () => await new DouyinDBBase(unusedPath).runQuery('SELECT 1') },
  { name: 'DouyinDB.getQuery', call: async () => await new DouyinDBBase(unusedPath).getQuery('SELECT 1') },
  { name: 'DouyinDB.allQuery', call: async () => await new DouyinDBBase(unusedPath).allQuery('SELECT 1') },
  { name: 'BilibiliDB.runQuery', call: async () => await new BilibiliDBBase(unusedPath).runQuery('SELECT 1') },
  { name: 'BilibiliDB.getQuery', call: async () => await new BilibiliDBBase(unusedPath).getQuery('SELECT 1') },
  { name: 'BilibiliDB.allQuery', call: async () => await new BilibiliDBBase(unusedPath).allQuery('SELECT 1') },
  { name: 'StatisticsDB.runQuery', call: async () => await new StatisticsDBBase(unusedPath).runQuery('SELECT 1') },
  { name: 'StatisticsDB.getQuery', call: async () => await new StatisticsDBBase(unusedPath).getQuery('SELECT 1') },
  { name: 'StatisticsDB.allQuery', call: async () => await new StatisticsDBBase(unusedPath).allQuery('SELECT 1') },
  { name: 'LivePreviewDB.runQuery', call: async () => await new LivePreviewDBBase(unusedPath).runQuery('SELECT 1') },
  { name: 'LivePreviewDB.allQuery', call: async () => await new LivePreviewDBBase(unusedPath).allQuery('SELECT 1') }
]

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(async directory =>
    rm(directory, { recursive: true, force: true })
  ))
})

describe('查询包装器在连接缺席时的行为', () => {
  it('四个类一共有 11 个包装器要守', () => {
    expect(wrapperCases).toHaveLength(11)
  })

  // rejects 断言而不是「等 N 毫秒看有没有 settle」：挂起的 Promise 只能靠超时判定，
  // 那种用例在慢机器上必然偶发翻红
  it.each(wrapperCases)('$name 在 db 为 null 时 reject 而不是挂起', async ({ call }) => {
    await expect(call()).rejects.toThrow(/数据库连接已关闭或尚未初始化/)
  })

  it('close() 在从未 init 过时是空操作', async () => {
    await expect(new LivePreviewDBBase(unusedPath).close()).resolves.toBeUndefined()
  })

  it('close() 之后查询立刻 reject，且再 close 一次仍是空操作', async () => {
    const dataPath = await mkdtemp(join(tmpdir(), 'kkkkkk-db-guard-'))
    temporaryDirectories.push(dataPath)

    const db = await new LivePreviewDBBase(dataPath).init()
    await expect(db.allQuery('SELECT 1 AS ok')).resolves.toEqual([{ ok: 1 }])

    await db.close()
    expect(db.db).toBeNull()
    await expect(db.close()).resolves.toBeUndefined()
    await expect(db.allQuery('SELECT 1 AS ok')).rejects.toThrow(/数据库连接已关闭或尚未初始化/)
  })
})
