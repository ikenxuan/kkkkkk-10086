import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginContextDouble } from '../helpers/plugin-context'

const mocks = vi.hoisted(() => ({
  douyinCtor: vi.fn(),
  douyinAction: vi.fn<() => Promise<void>>(),
  bilibiliAction: vi.fn<() => Promise<void>>(),
  warn: vi.fn()
}))

const config = vi.hoisted(() => ({
  app: { defaulttool: false, priority: 500 },
  douyin: { push: { switch: true, cron: '*/10 * * * *', log: false } },
  bilibili: { push: { switch: true, cron: '*/10 * * * *', log: false } },
  pushlist: { douyin: [], bilibili: [] }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: config }))
vi.mock('../../src/module/utils/ErrorHandler/index', () => ({ wrapWithErrorHandler: (fn: unknown) => fn }))
vi.mock('../../src/module/platform/douyin/index', () => ({
  DouYinpush: class {
    action = mocks.douyinAction
    constructor () { mocks.douyinCtor() }
  },
  getDouyinID: vi.fn()
}))
vi.mock('../../src/module/platform/bilibili/index', () => ({
  Bilibilipush: class { action = mocks.bilibiliAction },
  getBilibiliID: vi.fn()
}))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: {},
  bilibiliFetcher: {},
  buildAmagiRequestConfig: () => ({})
}))
vi.mock('../../src/module/db/index', () => ({
  getDouyinDB: vi.fn(),
  getBilibiliDB: vi.fn()
}))
vi.mock('../../src/module/utils/primitives/logger', () => ({
  kkkLogger: { warn: mocks.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn(), mark: vi.fn() }
}))

Object.assign(globalThis, { plugin: PluginContextDouble as unknown as typeof plugin })

// 手写字面量，不从被测模块取键名
const RUNNING_KEY = Symbol.for('kkkkkk-10086.push.running')

type KkkPushClass = typeof import('../../src/apps/push')['kkkPush']

const loadKkkPush = async (): Promise<KkkPushClass> => (await import('../../src/apps/push')).kkkPush

const pending: Array<() => void> = []
// 挂住的那一轮不在用例里 await，留给 afterEach 放行后收口，免得它的 finally 落到下一条用例里
const inflight: Array<Promise<void>> = []

const taskFnc = (instance: InstanceType<KkkPushClass>, name: string): (() => Promise<void>) => {
  const task = [instance.task ?? []].flat().find(item => item.name === name)
  if (!task) throw new Error(`没有注册定时任务 ${name}`)
  return task.fnc as () => Promise<void>
}

let KkkPush: KkkPushClass

beforeEach(async () => {
  vi.resetAllMocks()
  mocks.douyinAction.mockResolvedValue(undefined)
  mocks.bilibiliAction.mockResolvedValue(undefined)
  KkkPush = await loadKkkPush()
})

afterEach(async () => {
  for (const resolve of pending.splice(0)) resolve()
  await Promise.allSettled(inflight.splice(0))
  delete (globalThis as Record<symbol, unknown>)[RUNNING_KEY]
})

/** 让 action 下一次调用挂住，直到用例或 afterEach 手动放行 */
const holdAction = (action: typeof mocks.douyinAction): (() => void) => {
  let resolve!: () => void
  const promise = new Promise<void>(_resolve => { resolve = _resolve })
  pending.push(resolve)
  action.mockReturnValueOnce(promise)
  return resolve
}

describe('推送防重叠锁', () => {
  it('同平台重叠只跑一轮，上一轮结束后才放行', async () => {
    const release = holdAction(mocks.douyinAction)
    const fnc = taskFnc(new KkkPush(), '抖音更新推送')

    const first = fnc()
    await fnc()

    expect(mocks.douyinAction).toHaveBeenCalledTimes(1)
    expect(mocks.warn).toHaveBeenCalledTimes(1)
    expect(String(mocks.warn.mock.calls[0]?.[0])).toContain('本轮跳过')

    release()
    await first
    await fnc()
    expect(mocks.douyinAction).toHaveBeenCalledTimes(2)
  })

  it('两个平台互不阻塞', async () => {
    holdAction(mocks.douyinAction)
    const instance = new KkkPush()

    inflight.push(taskFnc(instance, '抖音更新推送')())
    await taskFnc(instance, '哔哩哔哩更新推送')()

    expect(mocks.bilibiliAction).toHaveBeenCalledTimes(1)
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  it('action 抛错也放锁', async () => {
    mocks.douyinAction.mockRejectedValueOnce(new Error('boom'))
    const fnc = taskFnc(new KkkPush(), '抖音更新推送')

    await fnc().catch(() => {})
    await fnc()

    expect(mocks.douyinAction).toHaveBeenCalledTimes(2)
  })

  it('构造推送实例时抛错也放锁', async () => {
    mocks.douyinCtor.mockImplementationOnce(() => { throw new Error('ctor boom') })
    const fnc = taskFnc(new KkkPush(), '抖音更新推送')

    await expect(fnc()).rejects.toThrow('ctor boom')
    await fnc()

    expect(mocks.douyinAction).toHaveBeenCalledTimes(1)
  })

  it('热重载换代后仍与旧代那一轮互斥', async () => {
    holdAction(mocks.douyinAction)
    inflight.push(taskFnc(new KkkPush(), '抖音更新推送')())

    vi.resetModules()
    const NextKkkPush = await loadKkkPush()
    expect(NextKkkPush).not.toBe(KkkPush)
    await taskFnc(new NextKkkPush(), '抖音更新推送')()

    expect(mocks.douyinAction).toHaveBeenCalledTimes(1)
  })

  it('强制推送与定时轮共用锁，被跳过时回一句', async () => {
    holdAction(mocks.douyinAction)
    const instance = new KkkPush()
    inflight.push(taskFnc(instance, '抖音更新推送')())
    const reply = vi.fn()

    await expect(instance.forcePush({ msg: '#抖音强制推送', user_id: 1, reply })).resolves.toBe(true)

    expect(mocks.douyinAction).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledExactlyOnceWith('上一轮抖音推送还没跑完，这次没有执行')
  })

  it('B站强制推送同样共用锁', async () => {
    holdAction(mocks.bilibiliAction)
    const instance = new KkkPush()
    inflight.push(taskFnc(instance, '哔哩哔哩更新推送')())
    const reply = vi.fn()

    await expect(instance.forcePush({ msg: '#B站强制推送', user_id: 1, reply })).resolves.toBe(true)

    expect(mocks.bilibiliAction).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledExactlyOnceWith('上一轮B站推送还没跑完，这次没有执行')
  })
})
