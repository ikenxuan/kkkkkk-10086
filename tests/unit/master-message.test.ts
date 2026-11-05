import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { sendMasterMessage, sendToMasters } from '../../src/module/utils/host/master-message'

const loggerMock = vi.hoisted(() => ({
  trace: vi.fn(), debug: vi.fn(), mark: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn()
}))
vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: loggerMock }))

const hostConfig = vi.hoisted(() => ({ masterQQ: [] as Array<string | number> }))
vi.mock('../../src/runtime/config', () => ({ default: hostConfig }))

const pluginConfig = vi.hoisted(() => ({ pushlist: {} as Record<string, unknown> }))
vi.mock('../../src/module/utils/config/Config', () => ({ default: pluginConfig }))

/** 形参不能省：`vi.fn(async () => …)` 的 `mock.calls` 是空元组 */
const sentOk = () => vi.fn(async (_message: unknown) => ({ message_id: 'm1' }))

/**
 * Miao 形状的好友选择器：10001 用传进来的 sendMsg，其余号一律成功。
 * @param first 10001 的 sendMsg
 * @returns pickFriend 与 10002 的 sendMsg
 */
const miaoPicker = (first: (message: unknown) => Promise<unknown>) => {
  const second = sentOk()
  const pickFriend = vi.fn((qq: unknown) => ({ sendMsg: qq === '10001' ? first : second }))
  return { pickFriend, second }
}

beforeEach(() => {
  vi.clearAllMocks()
  hostConfig.masterQQ = ['10001', '10002']
  pluginConfig.pushlist = {}
})

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'Bot')
})

describe('sendToMasters', () => {
  it('TRSS：有 sendMasterMsg 就整条交给宿主，不逐个 pickFriend', async () => {
    const sendMasterMsg = vi.fn(async (_message: unknown) => ({}))
    const pickFriend = vi.fn()
    Reflect.set(globalThis, 'Bot', { sendMasterMsg, pickFriend })

    await expect(sendToMasters('hi')).resolves.toEqual([])
    expect(sendMasterMsg).toHaveBeenCalledWith('hi')
    expect(pickFriend).not.toHaveBeenCalled()
  })

  it('Miao：第一个主人 reject，第二个照样收到，失败的号返回给调用方', async () => {
    const { pickFriend, second } = miaoPicker(async () => { throw new Error('不是好友') })
    Reflect.set(globalThis, 'Bot', { pickFriend })

    await expect(sendToMasters('hi')).resolves.toEqual(['10001'])
    expect(pickFriend.mock.calls.map(call => call[0])).toEqual(['10001', '10002'])
    expect(second).toHaveBeenCalledWith('hi')
  })

  it('Miao：第一个主人的发送挂住，不耽误第二个', async () => {
    const { pickFriend, second } = miaoPicker(() => new Promise(() => {}))
    Reflect.set(globalThis, 'Bot', { pickFriend })

    // 不 await：第一个主人永远不回，这次调用本身也就永远不 resolve
    sendToMasters('hi')

    await vi.waitFor(() => { expect(second).toHaveBeenCalledTimes(1) }, { timeout: 1000 })
  })

  it('没装全局 Bot 时返回 undefined，不抛 ReferenceError', async () => {
    await expect(sendToMasters('hi')).resolves.toBeUndefined()
  })

  it('全局 Bot 既没有 sendMasterMsg 也没有 pickFriend 时返回 undefined，不算主人发送失败', async () => {
    Reflect.set(globalThis, 'Bot', {})

    await expect(sendToMasters('hi')).resolves.toBeUndefined()
  })

  it('pickBot 返回 undefined 时不发、返回 undefined', async () => {
    const pickFriend = vi.fn()
    Reflect.set(globalThis, 'Bot', { pickFriend })

    await expect(sendToMasters('hi', () => undefined)).resolves.toBeUndefined()
    expect(pickFriend).not.toHaveBeenCalled()
  })
})

describe('sendMasterMessage', () => {
  const card = [{ type: 'image', file: 'base64://x' }]

  it('TRSS：图片段摊平后交给 sendMasterMsg', async () => {
    const sendMasterMsg = vi.fn(async (_message: unknown) => ({}))
    Reflect.set(globalThis, 'Bot', { sendMasterMsg })

    await sendMasterMessage('douyin', card)

    expect(sendMasterMsg).toHaveBeenCalledWith(['推送任务出错！请即时解决以消除警告', ...card])
  })

  it('Miao：按推送统计挑 Bot 逐个私聊，失败的主人打进 warn', async () => {
    pluginConfig.pushlist = { douyin: [{ group_id: ['114514:bot1'] }] }
    const { pickFriend, second } = miaoPicker(async () => { throw new Error('不是好友') })
    Reflect.set(globalThis, 'Bot', { pickFriend: vi.fn(), bot1: { pickFriend } })

    await sendMasterMessage('douyin', card)

    expect(pickFriend.mock.calls.map(call => call[0])).toEqual(['10001', '10002'])
    expect(second).toHaveBeenCalledWith(['推送任务出错！请即时解决以消除警告', ...card])
    expect(loggerMock.warn).toHaveBeenCalledWith('[Base] douyin 的推送错误告警没能私聊到主人 10001')
  })

  it('Miao：找不到推送机器人时只打这一条 warn', async () => {
    pluginConfig.pushlist = { douyin: [{ group_id: ['114514:bot1'] }] }
    Reflect.set(globalThis, 'Bot', { pickFriend: vi.fn() })

    await sendMasterMessage('douyin', card)

    expect(loggerMock.warn).toHaveBeenCalledTimes(1)
    expect(loggerMock.warn).toHaveBeenCalledWith('[Base] 找不到推送机器人 bot1，douyin 的推送错误告警未能发出')
  })

  it('只看 Bot[botId]：全局 Bot 自己没有 pickFriend 也照发', async () => {
    pluginConfig.pushlist = { douyin: [{ group_id: ['114514:bot1'] }] }
    const { pickFriend, second } = miaoPicker(async () => ({ message_id: 'm0' }))
    Reflect.set(globalThis, 'Bot', { bot1: { pickFriend } })

    await sendMasterMessage('douyin', card)

    expect(second).toHaveBeenCalledTimes(1)
    expect(loggerMock.warn).not.toHaveBeenCalled()
  })

  it('Bot[botId] 没有 pickFriend 时算没私聊到，打进 warn，不抛', async () => {
    pluginConfig.pushlist = { douyin: [{ group_id: ['114514:bot1'] }] }
    Reflect.set(globalThis, 'Bot', { bot1: {} })

    await expect(sendMasterMessage('douyin', card)).resolves.toBeUndefined()

    expect(loggerMock.warn).toHaveBeenCalledWith('[Base] douyin 的推送错误告警没能私聊到主人 10001、10002')
  })

  it('没装全局 Bot 时打「找不到推送机器人」那条 warn，不抛', async () => {
    pluginConfig.pushlist = { douyin: [{ group_id: ['114514:bot1'] }] }

    await expect(sendMasterMessage('douyin', card)).resolves.toBeUndefined()

    expect(loggerMock.warn).toHaveBeenCalledWith('[Base] 找不到推送机器人 bot1，douyin 的推送错误告警未能发出')
  })
})

// 放最后：撤掉 runtime/config 的替身后不再装回
describe('导入图', () => {
  it('静态引本模块不会把顶层 await 宿主配置的 @/runtime/config 带进来', async () => {
    vi.resetModules()
    vi.doUnmock('../../src/runtime/config')

    await expect(import('../../src/module/utils/host/master-message')).resolves.toHaveProperty('sendToMasters')
  })
})
