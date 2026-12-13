/**
 * 平台层 `syncConfigToDatabase` 的三态：[]、null（含缺键）、pushlist.yaml 解析失败。
 *
 * 前两种都按空列表对账：配置清空就是订阅作废，与启动时 db init 的结果一致。
 * 解析失败时整份退回默认值 null，拿它对账会删光订阅、过滤词和推送去重缓存，所以必须跳过。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const config = vi.hoisted(() => ({
  pushlist: {} as Record<string, unknown[] | null>,
  pushlistParseFailed: vi.fn(() => false)
}))
const databases = vi.hoisted(() => ({
  douyin: { syncConfigSubscriptions: vi.fn() },
  bilibili: { syncConfigSubscriptions: vi.fn() }
}))
const getters = vi.hoisted(() => ({
  getDouyinDB: vi.fn(),
  getBilibiliDB: vi.fn()
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: config }))
vi.mock('../../src/module/db/index', () => getters)
// 抖音那份静态引了 amagi 取数器；真 amagi 在 vitest 下解析到不存在的 src/，这些用例也不该走到取数；其余导出留真身，只替一个时 subscription 调形状守卫会抛「No export defined on the mock」
vi.mock('../../src/module/platform/douyin/push/resolve-user', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/module/platform/douyin/push/resolve-user')>(),
  resolveDouyinUserByShortId: vi.fn()
}))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({ buildAmagiRequestConfig: vi.fn(() => ({})) }))

const { syncConfigToDatabase: syncDouyin } = await import('../../src/module/platform/douyin/push/subscription')
const { syncConfigToDatabase: syncBilibili } = await import('../../src/module/platform/bilibili/push/subscription')

const platforms = [
  { name: 'douyin', sync: syncDouyin, database: databases.douyin, getter: getters.getDouyinDB },
  { name: 'bilibili', sync: syncBilibili, database: databases.bilibili, getter: getters.getBilibiliDB }
]

beforeEach(() => {
  config.pushlist = {}
  config.pushlistParseFailed.mockReset().mockReturnValue(false)
  databases.douyin.syncConfigSubscriptions.mockReset()
  databases.bilibili.syncConfigSubscriptions.mockReset()
  getters.getDouyinDB.mockReset().mockResolvedValue(databases.douyin)
  getters.getBilibiliDB.mockReset().mockResolvedValue(databases.bilibili)
})

describe.each(platforms)('$name 平台层 syncConfigToDatabase', ({ name, sync, database, getter }) => {
  it('列表为 [] 时照样对账，删光的订阅不会留在库里', async () => {
    config.pushlist = { [name]: [] }

    await sync()

    expect(database.syncConfigSubscriptions).toHaveBeenCalledExactlyOnceWith([])
  })

  it('键为 null 时按空列表对账', async () => {
    config.pushlist = { [name]: null }

    await sync()

    expect(database.syncConfigSubscriptions).toHaveBeenCalledExactlyOnceWith([])
  })

  it('键缺失时按空列表对账', async () => {
    await sync()

    expect(database.syncConfigSubscriptions).toHaveBeenCalledExactlyOnceWith([])
  })

  it('pushlist.yaml 解析失败时不对账，库原样保留', async () => {
    config.pushlist = { [name]: null }
    config.pushlistParseFailed.mockReturnValue(true)

    await sync()

    expect(getter).not.toHaveBeenCalled()
    expect(database.syncConfigSubscriptions).not.toHaveBeenCalled()
  })

  it('非空列表原样交给数据库', async () => {
    const list = [{ switch: true, group_id: ['group-1:bot-1'] }]
    config.pushlist = { [name]: list }

    await sync()

    expect(database.syncConfigSubscriptions).toHaveBeenCalledExactlyOnceWith(list)
  })

  it('等库期间 yaml 被改坏，对账仍用 await 之前取到的列表，不按退回的 null 清库', async () => {
    const list = [{ switch: true, group_id: ['group-1:bot-1'] }]
    config.pushlist = { [name]: list }
    getter.mockImplementationOnce(async () => {
      config.pushlist = { [name]: null }
      config.pushlistParseFailed.mockReturnValue(true)
      return database
    })

    await sync()

    expect(database.syncConfigSubscriptions).toHaveBeenCalledExactlyOnceWith(list)
  })
})
