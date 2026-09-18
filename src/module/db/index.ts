import { registerDisposer } from '@/module/hot-reload/index'
import { BilibiliDBBase } from './bilibili'
import { DouyinDBBase } from './douyin'
import { LivePreviewDBBase } from './livePreview'
import { StatisticsDBBase } from './statistics'

export * from './bilibili'
export * from './douyin'
export * from './livePreview'
export * from './statistics'
export * from './retention'

/** 单例 getter，外挂两个不经过初始化的操作面 */
interface SingletonGetter<T> {
  (): Promise<T | null>
  /** 读当前实例，**不触发初始化** —— disposer 只能关已经建起来的连接 */
  peek: () => T | null
  /** 丢掉当前实例，下次调用重新走一遍 factory */
  reset: () => void
}

/**
 * 构造单例 getter：并发调用共享同一次初始化，失败后清空以允许重试
 * @param factory 初始化函数
 */
const createSingletonGetter = <T>(factory: () => Promise<T>): SingletonGetter<T> => {
  let instance: T | null = null
  let pending: Promise<T> | null = null

  const getter = async (): Promise<T | null> => {
    if (instance) return instance
    pending ??= factory()
      .then(value => {
        instance = value
        return value
      })
      .finally(() => {
        pending = null
      })
    return await pending
  }

  return Object.assign(getter, {
    peek: () => instance,
    reset: () => {
      instance = null
    }
  })
}

export const getDouyinDB = createSingletonGetter(async () => await new DouyinDBBase().init())

export const getBilibiliDB = createSingletonGetter(async () => await new BilibiliDBBase().init())

export const getStatisticsDB = createSingletonGetter(async () => await new StatisticsDBBase().init())

export const getLivePreviewDB = createSingletonGetter(async () => await new LivePreviewDBBase().init())

/*
  换代时把这一代的四个 sqlite 句柄关掉，否则旧代的连接和它占着的文件锁一直悬着。

  登记必须留在模块体里：`platform/common/livePreview.ts` 静态 import 本模块，所以本条
  先于 `livePreview:queue` 登记，而 `runDisposers` 逆序执行 —— 于是换代时队列先停、连接后关。
  把这句挪进函数里、或改掉那边的 import，顺序就翻过来了，而翻了不会有任何报错。
*/
registerDisposer('db:connections', async () => {
  // 只关已经建起来的：livePreview 那个在没用过直播预览时根本没连过库，调 getter 等于为了关它先把它建起来
  const connections: Array<[string, SingletonGetter<{ close: () => Promise<void> }>]> = [
    ['douyin', getDouyinDB],
    ['bilibili', getBilibiliDB],
    ['statistics', getStatisticsDB],
    ['livePreview', getLivePreviewDB]
  ]

  const failures: string[] = []
  for (const [name, getter] of connections) {
    const instance = getter.peek()
    if (!instance) continue
    try {
      await instance.close()
    } catch (error) {
      failures.push(`${name}（${error instanceof Error ? error.message : String(error)}）`)
    }
    getter.reset()
  }

  // 一条关不掉不挡其余三条，但最后要抛出去让 runDisposers 记一行：吞掉等于把没释放的文件锁藏起来
  if (failures.length > 0) {
    throw new Error(`[DB] sqlite 连接关闭失败：${failures.join('、')}`)
  }
})

export const initAllDatabases = async (): Promise<{
  douyinDB: DouyinDBBase | null
  bilibiliDB: BilibiliDBBase | null
  statisticsDB: StatisticsDBBase | null
  livePreviewDB: LivePreviewDBBase | null
}> => {
  const [douyin, bilibili, statistics, livePreview] = await Promise.all([
    getDouyinDB(),
    getBilibiliDB(),
    getStatisticsDB(),
    getLivePreviewDB()
  ])

  return {
    douyinDB: douyin,
    bilibiliDB: bilibili,
    statisticsDB: statistics,
    livePreviewDB: livePreview
  }
}

const douyinDBInstance = await getDouyinDB()
const bilibiliDBInstance = await getBilibiliDB()
const statisticsDBInstance = await getStatisticsDB()

/**
 * 清理旧的动态缓存记录
 * @param platform 指定数据库，'douyin' | 'bilibili'
 * @param days 保留最近几天的记录，默认为7天
 * @returns 删除的记录数量
 */
export const cleanOldDynamicCache = async (
  platform: 'douyin' | 'bilibili',
  days = 7
): Promise<number> => {
  if (platform === 'douyin') {
    const db = await getDouyinDB()
    if (db) return await db.cleanOldAwemeCache(days)
  } else {
    const db = await getBilibiliDB()
    if (db) return await db.cleanOldDynamicCache(days)
  }
  return 0
}

// 为了保持向后兼容性，保留原有的导出名称
export { bilibiliDBInstance as bilibiliDB, douyinDBInstance as douyinDB, statisticsDBInstance as statisticsDB }
