import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const databases = vi.hoisted(() => {
  const events: string[] = []
  const createDatabase = (name: string) => {
    const initialize = vi.fn<() => Promise<void>>()
    const close = vi.fn<() => Promise<void>>()
    class Database {
      constructor () {
        events.push(`construct:${name}`)
      }

      async init (): Promise<this> {
        events.push(`init:${name}`)
        await initialize()
        return this
      }

      async close (): Promise<void> {
        events.push(`close:${name}`)
        await close()
      }
    }
    return { Database, initialize, close }
  }
  return {
    events,
    douyin: createDatabase('douyin'),
    bilibili: createDatabase('bilibili'),
    statistics: createDatabase('statistics'),
    livePreview: createDatabase('livePreview')
  }
})

vi.mock('../../src/module/db/douyin', () => ({ DouyinDBBase: databases.douyin.Database }))
vi.mock('../../src/module/db/bilibili', () => ({ BilibiliDBBase: databases.bilibili.Database }))
vi.mock('../../src/module/db/statistics', () => ({ StatisticsDBBase: databases.statistics.Database }))
vi.mock('../../src/module/db/livePreview', () => ({ LivePreviewDBBase: databases.livePreview.Database }))

// 只截掉热重载 barrel 的宿主依赖，登记与逆序调度仍走真实实现。
vi.mock('../../src/module/hot-reload/index', async () => await import('@/module/hot-reload/disposers'))
vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: { error: vi.fn() } }))

const runtimeKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
const getterCases = [
  { name: 'douyin', getter: 'getDouyinDB' },
  { name: 'bilibili', getter: 'getBilibiliDB' },
  { name: 'statistics', getter: 'getStatisticsDB' },
  { name: 'livePreview', getter: 'getLivePreviewDB' }
] as const

beforeEach(() => {
  vi.resetModules()
  delete (globalThis as Record<PropertyKey, unknown>)[runtimeKey]
  databases.events.length = 0
  for (const { name } of getterCases) {
    databases[name].initialize.mockReset().mockResolvedValue(undefined)
    databases[name].close.mockReset().mockResolvedValue(undefined)
  }
})

afterEach(async () => {
  const { runDisposers } = await import('@/module/hot-reload/disposers')
  try {
    await runDisposers()
  } finally {
    delete (globalThis as Record<PropertyKey, unknown>)[runtimeKey]
  }
})

describe('数据库单例的惰性初始化', () => {
  it('导入 barrel 只登记撤销，不构造或初始化数据库', async () => {
    const db = await import('@/module/db/index')
    const { listDisposers } = await import('@/module/hot-reload/disposers')

    expect(databases.events).toEqual([])
    for (const { getter } of getterCases) {
      expect(db[getter].peek()).toBeNull()
    }
    expect(databases.events).toEqual([])
    expect(listDisposers()).toEqual(['db:connections'])
  })

  it.each(getterCases)('$name 并发调用共享一次初始化，完成后复用实例', async ({ name, getter }) => {
    const db = await import('@/module/db/index')
    const initialization = Promise.withResolvers<void>()
    databases[name].initialize.mockReturnValueOnce(initialization.promise)

    const firstRequest = db[getter]()
    const secondRequest = db[getter]()
    expect(databases[name].initialize).toHaveBeenCalledTimes(1)
    expect(db[getter].peek()).toBeNull()

    initialization.resolve()
    const [first, second] = await Promise.all([firstRequest, secondRequest])

    expect(first).not.toBeNull()
    expect(second).toBe(first)
    expect(db[getter].peek()).toBe(first)
    await expect(db[getter]()).resolves.toBe(first)
    expect(databases[name].initialize).toHaveBeenCalledTimes(1)
  })

  it.each(getterCases)('$name 初始化失败让所有等待者 reject，后续调用可以重试', async ({ name, getter }) => {
    const db = await import('@/module/db/index')
    const failure = new Error('SQLITE_CANTOPEN')
    databases[name].initialize.mockRejectedValueOnce(failure)

    await Promise.all([
      expect(db[getter]()).rejects.toBe(failure),
      expect(db[getter]()).rejects.toBe(failure)
    ])

    expect(databases[name].initialize).toHaveBeenCalledTimes(1)
    expect(db[getter].peek()).toBeNull()
    const recovered = await db[getter]()
    expect(recovered).not.toBeNull()
    expect(db[getter].peek()).toBe(recovered)
    expect(databases[name].initialize).toHaveBeenCalledTimes(2)
  })

  it('peek 和 reset 不初始化，reset 后下一次调用建立新实例', async () => {
    const db = await import('@/module/db/index')
    db.getDouyinDB.reset()
    expect(db.getDouyinDB.peek()).toBeNull()
    expect(databases.douyin.initialize).not.toHaveBeenCalled()

    const first = await db.getDouyinDB()
    db.getDouyinDB.reset()

    expect(db.getDouyinDB.peek()).toBeNull()
    expect(databases.douyin.initialize).toHaveBeenCalledTimes(1)
    expect(databases.douyin.close).not.toHaveBeenCalled()
    const second = await db.getDouyinDB()
    expect(second).not.toBe(first)
    expect(db.getDouyinDB.peek()).toBe(second)
    expect(databases.douyin.initialize).toHaveBeenCalledTimes(2)
  })

  it('撤销只关闭已创建实例，不为了清理初始化其他数据库', async () => {
    const db = await import('@/module/db/index')
    const { runDisposers } = await import('@/module/hot-reload/disposers')
    await db.getDouyinDB()
    databases.events.length = 0

    await expect(runDisposers()).resolves.toEqual({ disposed: 1, failed: 0 })

    expect(databases.events).toEqual(['close:douyin'])
    for (const { getter } of getterCases) {
      expect(db[getter].peek()).toBeNull()
    }
    expect(databases.bilibili.initialize).not.toHaveBeenCalled()
    expect(databases.statistics.initialize).not.toHaveBeenCalled()
    expect(databases.livePreview.initialize).not.toHaveBeenCalled()
  })

  it('关闭一个实例失败仍关闭其余实例并重置所有单例', async () => {
    const db = await import('@/module/db/index')
    const { runDisposers } = await import('@/module/hot-reload/disposers')
    await Promise.all([db.getDouyinDB(), db.getBilibiliDB(), db.getStatisticsDB()])
    databases.douyin.close.mockRejectedValueOnce(new Error('SQLITE_BUSY'))
    databases.events.length = 0

    await expect(runDisposers()).resolves.toEqual({ disposed: 0, failed: 1 })

    expect(databases.events).toEqual(['close:douyin', 'close:bilibili', 'close:statistics'])
    for (const { getter } of getterCases) {
      expect(db[getter].peek()).toBeNull()
    }
  })

  it('数据库先登记、队列后登记，实际撤销先停队列再关闭连接', async () => {
    const db = await import('@/module/db/index')
    const { listDisposers, registerDisposer, runDisposers } = await import('@/module/hot-reload/disposers')
    await db.getDouyinDB()
    registerDisposer('livePreview:queue', () => {
      databases.events.push('stop:livePreview')
      expect(db.getDouyinDB.peek()).not.toBeNull()
    })
    expect(listDisposers()).toEqual(['db:connections', 'livePreview:queue'])
    databases.events.length = 0

    await expect(runDisposers()).resolves.toEqual({ disposed: 2, failed: 0 })

    expect(databases.events).toEqual(['stop:livePreview', 'close:douyin'])
    expect(db.getDouyinDB.peek()).toBeNull()
    expect(listDisposers()).toEqual([])
  })
})
