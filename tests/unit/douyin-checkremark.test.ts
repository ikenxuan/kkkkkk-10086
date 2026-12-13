/**
 * checkremark 逐条兜错：一条缺备注的订阅取不到资料，不能拖垮整轮推送。
 *
 * push.ts 的 action 外层 try 包着 checkremark，它一抛整轮推送就跳过；
 * 而取不到资料的订阅每轮都还在，于是每轮都停摆。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { DouyinPushItem } from '../../src/types/config'

const config = vi.hoisted(() => ({
  pushlist: { douyin: [] as unknown[] },
  /** 模拟磁盘上的当前值，update 的改动函数拿到的就是它 */
  disk: [] as unknown[],
  update: vi.fn()
}))
const loggerMock = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }))

vi.mock('../../src/module/utils/config/Config', () => ({ default: config }))
vi.mock('../../src/module/db/index', () => ({ getDouyinDB: vi.fn() }))
vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: loggerMock }))
// 真 amagi 在 vitest 下解析到不存在的 src/，取数全部由用例里的替身提供；形状守卫留真身，替身漏了它，checkremark 每条都会被 catch 吞成「本轮跳过」
vi.mock('../../src/module/platform/douyin/push/resolve-user', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/module/platform/douyin/push/resolve-user')>(),
  resolveDouyinUserByShortId: vi.fn()
}))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({ buildAmagiRequestConfig: vi.fn(() => ({})) }))

const { checkremark } = await import('../../src/module/platform/douyin/push/subscription')

type Amagi = Parameters<typeof checkremark>[0]

const item = (sec_uid: string, remark = ''): DouyinPushItem => ({ sec_uid, remark } as DouyinPushItem)

beforeEach(() => {
  loggerMock.warn.mockReset()
  config.update.mockReset().mockImplementation((_name: string, _key: string, mutate: (current: unknown) => unknown) => {
    const next = mutate(config.disk)
    if (next !== undefined) config.disk = next as unknown[]
    return next !== undefined
  })
})

describe('checkremark', () => {
  it('第二条取资料抛错、第三条缺 user 时，第一条的备注照样写回，函数不抛', async () => {
    const list = [item('sec_ok'), item('sec_throw'), item('sec_no_user')]
    config.pushlist.douyin = list
    config.disk = structuredClone(list)

    const fetchUserProfile = vi.fn(async ({ sec_uid }: { sec_uid: string }) => {
      if (sec_uid === 'sec_ok') return { data: { user: { nickname: '甲' } } }
      if (sec_uid === 'sec_throw') throw new Error('网络超时')
      return { data: {} }
    })
    const amagi = { douyin: { fetchUserProfile } } as unknown as Amagi

    await expect(checkremark(amagi)).resolves.toBe(false)

    expect(fetchUserProfile).toHaveBeenCalledTimes(3)
    expect(loggerMock.warn).toHaveBeenCalledTimes(2)
    expect(String(loggerMock.warn.mock.calls[0]?.[0])).toContain('sec_throw')
    expect(String(loggerMock.warn.mock.calls[1]?.[0])).toContain('sec_no_user')
    expect(String(loggerMock.warn.mock.calls[1]?.[0])).toContain('获取用户信息失败')
    expect(config.update).toHaveBeenCalledTimes(1)
    expect(config.disk).toEqual([item('sec_ok', '甲'), item('sec_throw'), item('sec_no_user')])
  })

  it('全部取不到时不写盘', async () => {
    const list = [item('sec_throw')]
    config.pushlist.douyin = list
    config.disk = structuredClone(list)
    const amagi = { douyin: { fetchUserProfile: vi.fn(async () => { throw new Error('x') }) } } as unknown as Amagi

    await expect(checkremark(amagi)).resolves.toBe(false)

    expect(loggerMock.warn).toHaveBeenCalledTimes(1)
    expect(config.update).not.toHaveBeenCalled()
  })
})
