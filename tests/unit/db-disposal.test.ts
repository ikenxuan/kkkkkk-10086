/**
 * 四个 sqlite 连接的换代撤销。
 *
 * 热重载换代后旧代的 `Database` 句柄没人关，连着文件锁一起悬着，所以 `db/index.ts`
 * 在模块体里登记了 `db:connections`。这里盯三条最容易写错的：
 * 撤销只能关「已经建起来的」连接（没用过直播预览时它根本没连过库，为了关它先把它建起来
 * 等于每次重载都白开一个文件句柄）、关完要重置单例、一条关不掉不能挡住其余三条。
 */
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

/** db/index.ts 的顶层 await 会真建三个库，绝不能落在真实插件根的 data/ 下 */
const pluginRoot = join(tmpdir(), `kkkkkk-db-disposal-${process.pid}`)

vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: { pluginPath: pluginRoot } }))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: { pushlist: { douyin: [], bilibili: [] }, pushlistParseFailed: () => false }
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

const { getBilibiliDB, getDouyinDB, getLivePreviewDB, getStatisticsDB } =
  await import('../../src/module/db/index')
const { listDisposers, runDisposers } = await import('../../src/module/hot-reload/index')
const { getRuntime } = await import('../../src/module/hot-reload/runtime')

const runtimeKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
const livePreviewFile = join(pluginRoot, 'data', 'livePreview.db')

/**
 * 捕一份登记表里的撤销函数直接调。
 *
 * 不走 `runDisposers()`：它跑完就清空登记表，后面的用例再想撤一次就没得撤了。
 * 捕下来的引用不受清表影响，最后那条用例正是靠这一点在 `runDisposers()` 之后继续用。
 */
const disposeConnections = getRuntime().disposers.get('db:connections')?.dispose

const runDbDisposer = async (): Promise<void> => {
  if (!disposeConnections) throw new Error('db:connections 没有登记，后面的断言无从谈起')
  await disposeConnections()
}

beforeEach(async () => {
  // 上一条用例撤完之后单例是空的，这里把三个常驻连接重新建起来
  await Promise.all([getDouyinDB(), getBilibiliDB(), getStatisticsDB()])
})

afterAll(async () => {
  try {
    await runDbDisposer()
  } catch {
    // 用例里已经断言过失败形态，这里只为放掉句柄 —— Windows 下没关的 sqlite 句柄会挡住 rm
  }
  await rm(pluginRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  delete (globalThis as Record<PropertyKey, unknown>)[runtimeKey]
})

describe('db:connections 的撤销路径', () => {
  it('模块级登记了 db:connections', () => {
    expect(listDisposers()).toContain('db:connections')
  })

  it('撤销关掉三个常驻连接并重置单例', async () => {
    const [douyin, bilibili, statistics] = await Promise.all([
      getDouyinDB(), getBilibiliDB(), getStatisticsDB()
    ])

    await runDbDisposer()

    expect(douyin?.db).toBeNull()
    expect(bilibili?.db).toBeNull()
    expect(statistics?.db).toBeNull()
    expect(getDouyinDB.peek()).toBeNull()
    expect(getBilibiliDB.peek()).toBeNull()
    expect(getStatisticsDB.peek()).toBeNull()
  })

  // 这条必须排在任何 getLivePreviewDB() 之前：一旦初始化过，库文件就留在磁盘上，
  // 「没被建起来」再也证不出来了
  it('没用过直播预览时，撤销不会为了关连接先把它建起来', async () => {
    expect(getLivePreviewDB.peek()).toBeNull()
    expect(existsSync(livePreviewFile)).toBe(false)

    await runDbDisposer()

    expect(getLivePreviewDB.peek()).toBeNull()
    expect(existsSync(livePreviewFile)).toBe(false)
  })

  it('撤销之后再调 getter 会拿到新实例', async () => {
    const before = await getDouyinDB()
    await runDbDisposer()

    const after = await getDouyinDB()

    expect(after).not.toBe(before)
    expect(after?.db).not.toBeNull()
  })

  it('一条关不掉不挡其余三条，最后整体 reject', async () => {
    const statistics = await getStatisticsDB()
    const douyin = await getDouyinDB()
    const bilibili = await getBilibiliDB()
    if (!statistics) throw new Error('statistics 连接没建起来')
    const closeSpy = vi.spyOn(statistics, 'close').mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))

    await expect(runDbDisposer()).rejects.toThrow(/statistics/)

    expect(douyin?.db).toBeNull()
    expect(bilibili?.db).toBeNull()
    // 关失败的那个也要重置，否则下一代拿到的还是这个再也用不了的实例
    expect(getStatisticsDB.peek()).toBeNull()

    // 单例已经重置，这份句柄再没人关得到；不自己收口的话 Windows 下临时目录删不掉
    closeSpy.mockRestore()
    await statistics.close()
  })

  it('全部关完之后再撤一次是空操作', async () => {
    await runDbDisposer()
    await expect(runDbDisposer()).resolves.toBeUndefined()
  })

  it('runDisposers 会跑到它并在跑完后清空登记表', async () => {
    const result = await runDisposers()

    expect(result.failed).toBe(0)
    expect(result.disposed).toBeGreaterThanOrEqual(1)
    expect(listDisposers()).not.toContain('db:connections')
  })

  it('直播预览连接建起来之后一样会被关掉', async () => {
    const livePreview = await getLivePreviewDB()
    expect(livePreview?.db).not.toBeNull()

    await runDbDisposer()

    expect(livePreview?.db).toBeNull()
    expect(getLivePreviewDB.peek()).toBeNull()
  })
})
