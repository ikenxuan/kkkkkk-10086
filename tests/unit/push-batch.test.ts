import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getHotReloadRuntime } from '../../src/module/hot-reload/index'
import { PUSH_HANDLED_WITHOUT_SEND, type PushBatchHooks, type PushBatchTarget, runPushBatch, sendToGroup } from '../../src/module/platform/common/push-send'

// pushSend 顶层引的这两个模块会连到宿主 lib/，批处理骨架本身用不到它们
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: { BotName: 'TRSS-Yunzai' } }))
vi.mock('../../src/runtime/common', () => ({ default: { makeForwardMsg: vi.fn() } }))

interface TestItem {
  name: string
  targets: PushBatchTarget[]
}

interface TestCard {
  skip: boolean
  id: string
}

type Hooks = PushBatchHooks<TestItem, TestCard>

const g1: PushBatchTarget = { groupId: 'g1', botId: 'b1' }
const g2: PushBatchTarget = { groupId: 'g2', botId: 'b1' }

const hostLogger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  mark: vi.fn()
}

/** 每个钩子都把「阶段 条目@群」记进同一条时间线，用来断言跨钩子的先后 */
const createHooks = (order: string[]) => ({
  render: vi.fn<Hooks['render']>(async (key, item) => {
    order.push(`render ${key}`)
    return { skip: false, id: `card-${item.name}` }
  }),
  deliver: vi.fn<Hooks['deliver']>(async ({ key, target }) => {
    order.push(`deliver ${key}@${target.groupId}`)
    return { message_id: `msg-${key}-${target.groupId}` }
  }),
  afterDeliver: vi.fn<Hooks['afterDeliver']>(async ({ key, target }) => {
    order.push(`afterDeliver ${key}@${target.groupId}`)
  }),
  markPushed: vi.fn<Hooks['markPushed']>(async ({ key, target }) => {
    order.push(`markPushed ${key}@${target.groupId}`)
  })
})

describe('runPushBatch', () => {
  let order: string[]
  let hooks: ReturnType<typeof createHooks>
  let restoreRuntime: () => void

  beforeEach(() => {
    const runtime = getHotReloadRuntime()
    const previous = {
      admittingNewTasks: runtime.admittingNewTasks,
      deactivated: runtime.deactivated,
      switchPhase: runtime.switchPhase,
      generation: runtime.generation
    }
    restoreRuntime = () => {
      Object.assign(runtime, previous)
    }
    Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
    vi.clearAllMocks()
    // 没有 Bot.makeLog 时 kkkLogger 原样转给全局 logger，error 能按原对象断言
    vi.stubGlobal('logger', hostLogger)
    order = []
    hooks = createHooks(order)
  })

  afterEach(() => {
    restoreRuntime()
  })

  it('二次处理 pending 时后续群与作品不启动，容量拒绝仍给已发卡片记账并继续', async () => {
    const { ParseQueueCapacityError } = await import('../../src/module/utils/parse/ParseScheduler')
    const pending = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const capacityError = new ParseQueueCapacityError('owner', 3)
    hooks.afterDeliver.mockImplementationOnce(async ({ key, target }) => {
      order.push(`afterDeliver ${key}@${target.groupId}`)
      entered.resolve()
      await pending.promise
    })
    const execution = runPushBatch({ a: { name: 'A', targets: [g1, g2] }, b: { name: 'B', targets: [g1] } }, hooks)
    try {
      await entered.promise
      expect(order).toEqual(['render a', 'deliver a@g1', 'afterDeliver a@g1'])
      expect(hooks.render).toHaveBeenCalledTimes(1)
      expect(hooks.deliver).toHaveBeenCalledTimes(1)
      expect(hooks.markPushed).not.toHaveBeenCalled()
      pending.reject(capacityError)
      await execution
      expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(capacityError)
      expect(order).toEqual([
        'render a', 'deliver a@g1', 'afterDeliver a@g1', 'markPushed a@g1',
        'deliver a@g2', 'afterDeliver a@g2', 'markPushed a@g2',
        'render b', 'deliver b@g1', 'afterDeliver b@g1', 'markPushed b@g1'
      ])
      expect(hooks.markPushed).toHaveBeenCalledTimes(3)
    } finally {
      pending.resolve()
      await execution
    }
  })

  it('每条只渲染一次，每个目标群按 投递 → 二次解析 → 写已推 的顺序走完', async () => {
    const itemA: TestItem = { name: 'A', targets: [g1, g2] }
    const itemB: TestItem = { name: 'B', targets: [g1] }

    await runPushBatch({ a: itemA, b: itemB }, hooks)

    expect(order).toEqual([
      'render a',
      'deliver a@g1',
      'afterDeliver a@g1',
      'markPushed a@g1',
      'deliver a@g2',
      'afterDeliver a@g2',
      'markPushed a@g2',
      'render b',
      'deliver b@g1',
      'afterDeliver b@g1',
      'markPushed b@g1'
    ])
    expect(hooks.render.mock.calls).toEqual([['a', itemA], ['b', itemB]])

    const cardA = { skip: false, id: 'card-A' }
    expect(hooks.deliver).toHaveBeenNthCalledWith(1, { key: 'a', item: itemA, card: cardA, target: g1 })
    expect(hooks.markPushed).toHaveBeenNthCalledWith(2, { key: 'a', item: itemA, card: cardA, target: g2 })
    expect(hooks.afterDeliver).toHaveBeenNthCalledWith(
      3,
      { key: 'b', item: itemB, card: { skip: false, id: 'card-B' }, target: g1 },
      { delivered: true, status: { message_id: 'msg-b-g1' } }
    )
    // 同一条推给多个群用的是同一张卡，target 也是原对象透传
    expect(hooks.deliver.mock.calls[1]?.[0].card).toBe(hooks.deliver.mock.calls[0]?.[0].card)
    expect(hooks.deliver.mock.calls[1]?.[0].target).toBe(g2)
  })

  it('render 返回 null 时这条不投递也不写已推，下一条照常推', async () => {
    hooks.render.mockImplementationOnce(async (key) => {
      order.push(`render ${key}`)
      return null
    })

    await runPushBatch({ a: { name: 'A', targets: [g1, g2] }, b: { name: 'B', targets: [g1] } }, hooks)

    expect(order).toEqual([
      'render a',
      'render b',
      'deliver b@g1',
      'afterDeliver b@g1',
      'markPushed b@g1'
    ])
  })

  it('被过滤跳过的卡不投递也不二次解析，但每个目标群都写已推', async () => {
    hooks.render.mockResolvedValue({ skip: true, id: 'skipped' })

    await runPushBatch({ a: { name: 'A', targets: [g1, g2] } }, hooks)

    expect(hooks.deliver).not.toHaveBeenCalled()
    expect(hooks.afterDeliver).not.toHaveBeenCalled()
    expect(order).toEqual(['markPushed a@g1', 'markPushed a@g2'])
  })

  it.each([
    { label: '空对象', status: {} },
    { label: 'false', status: false },
    { label: '空数组', status: [] },
    { label: '宿主吞掉的发送异常', status: { error: [new Error('send failed')] } }
  ])('投递返回 $label 时算没送达：二次解析拿到 delivered=false，不写已推', async ({ status }) => {
    hooks.deliver.mockResolvedValueOnce(status)

    await runPushBatch({ a: { name: 'A', targets: [g1] } }, hooks)

    expect(hooks.afterDeliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: 'a', target: g1 }),
      { delivered: false, status }
    )
    expect(hooks.markPushed).not.toHaveBeenCalled()
  })

  it('投递返回带 message_id 的回执时算送达：二次解析拿到 delivered=true 与原样回执，并写已推', async () => {
    const status = { message_id: 'x' }
    hooks.deliver.mockResolvedValueOnce(status)

    await runPushBatch({ a: { name: 'A', targets: [g1] } }, hooks)

    expect(hooks.afterDeliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: 'a', target: g1 }),
      { delivered: true, status }
    )
    expect(hooks.afterDeliver.mock.calls[0]?.[1].status).toBe(status)
    expect(hooks.markPushed).toHaveBeenCalledOnce()
  })

  it('投递抛错只记一条 error，这个群不二次解析也不写已推，下一个群照常推', async () => {
    const sendError = new Error('风控拦截')
    hooks.deliver.mockRejectedValueOnce(sendError)

    await runPushBatch({ a: { name: 'A', targets: [g1, g2] } }, hooks)

    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(sendError)
    expect(hooks.deliver).toHaveBeenCalledTimes(2)
    expect(order).toEqual([
      'render a',
      'deliver a@g2',
      'afterDeliver a@g2',
      'markPushed a@g2'
    ])
  })

  it('二次解析抛错只记一条 error，卡片已经发出去了所以照写已推', async () => {
    const parseError = new Error('视频下载失败')
    hooks.afterDeliver.mockRejectedValueOnce(parseError)

    await runPushBatch({ a: { name: 'A', targets: [g1] } }, hooks)

    expect(hostLogger.error).toHaveBeenCalledExactlyOnceWith(parseError)
    expect(hooks.markPushed).toHaveBeenCalledOnce()
  })

  it('render 抛错会中止整批，后面的条目不再渲染', async () => {
    const renderError = new Error('截图失败')
    hooks.render.mockRejectedValueOnce(renderError)

    await expect(runPushBatch({ a: { name: 'A', targets: [g1] }, b: { name: 'B', targets: [g1] } }, hooks)).rejects.toBe(renderError)

    expect(hooks.render).toHaveBeenCalledOnce()
    expect(hooks.deliver).not.toHaveBeenCalled()
    // 骨架不吞 render 的错，由平台外层 catch 记日志并返回 false
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('写已推抛错会中止整批，后面的群不再投递', async () => {
    const dbError = new Error('database is locked')
    hooks.markPushed.mockRejectedValueOnce(dbError)

    await expect(runPushBatch({ a: { name: 'A', targets: [g1, g2] } }, hooks)).rejects.toBe(dbError)

    expect(hooks.deliver).toHaveBeenCalledOnce()
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('投递返回 PUSH_HANDLED_WITHOUT_SEND 时算已处理：二次解析拿到 delivered=true 与原样哨兵，并写已推', async () => {
    hooks.deliver.mockResolvedValueOnce(PUSH_HANDLED_WITHOUT_SEND)

    await runPushBatch({ a: { name: 'A', targets: [g1] } }, hooks)

    expect(hooks.afterDeliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: 'a', target: g1 }),
      { delivered: true, status: PUSH_HANDLED_WITHOUT_SEND }
    )
    expect(hooks.markPushed).toHaveBeenCalledOnce()
  })

  it('CE05-T03 入口准入关闭时不启动任何作品渲染或目标群投递', async () => {
    getHotReloadRuntime().admittingNewTasks = false

    await runPushBatch({ a: { name: 'A', targets: [g1, g2] }, b: { name: 'B', targets: [g1] } }, hooks)

    expect(order).toEqual([])
    expect(hooks.render).not.toHaveBeenCalled()
    expect(hooks.deliver).not.toHaveBeenCalled()
    expect(hooks.markPushed).not.toHaveBeenCalled()
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('CE05-T03 二次解析抛 HOT_RELOAD_ADMISSION_CLOSED 时首张已送达卡片照常写已推且零 error，剩余群与后续作品停止', async () => {
    const closedError = Object.assign(new Error('HOT_RELOAD_ADMISSION_CLOSED'), { code: 'HOT_RELOAD_ADMISSION_CLOSED' })
    hooks.afterDeliver.mockImplementationOnce(async ({ key, target }) => {
      order.push(`afterDeliver ${key}@${target.groupId}`)
      getHotReloadRuntime().admittingNewTasks = false
      throw closedError
    })

    await runPushBatch({ a: { name: 'A', targets: [g1, g2] }, b: { name: 'B', targets: [g1] } }, hooks)

    expect(order).toEqual(['render a', 'deliver a@g1', 'afterDeliver a@g1', 'markPushed a@g1'])
    expect(hooks.render).toHaveBeenCalledTimes(1)
    expect(hooks.deliver).toHaveBeenCalledTimes(1)
    expect(hooks.markPushed).toHaveBeenCalledTimes(1)
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('CE05-T03 准入关闭后连 card.skip=true 的剩余目标群与后续作品也不再写已推', async () => {
    hooks.render.mockImplementation(async (key, item) => {
      order.push(`render ${key}`)
      return { skip: true, id: `skip-${item.name}` }
    })
    hooks.markPushed.mockImplementationOnce(async ({ key, target }) => {
      order.push(`markPushed ${key}@${target.groupId}`)
      getHotReloadRuntime().admittingNewTasks = false
    })

    await runPushBatch({ a: { name: 'A', targets: [g1, g2] }, b: { name: 'B', targets: [g1] } }, hooks)

    expect(order).toEqual(['render a', 'markPushed a@g1'])
    expect(hooks.markPushed).toHaveBeenCalledTimes(1)
    expect(hooks.render).toHaveBeenCalledTimes(1)
  })

  it('CE05-T03 HOT_RELOAD_ADMISSION_CLOSED 退出前若 markPushed 自身抛错仍向外 reject', async () => {
    const closedError = Object.assign(new Error('HOT_RELOAD_ADMISSION_CLOSED'), { code: 'HOT_RELOAD_ADMISSION_CLOSED' })
    const dbError = new Error('database is locked')
    hooks.afterDeliver.mockRejectedValueOnce(closedError)
    hooks.markPushed.mockRejectedValueOnce(dbError)

    await expect(runPushBatch({ a: { name: 'A', targets: [g1, g2] } }, hooks)).rejects.toBe(dbError)

    expect(hooks.deliver).toHaveBeenCalledTimes(1)
    expect(hostLogger.error).not.toHaveBeenCalled()
  })

  it('CE05-T04 HV10 首项二次解析期间关闭准入、换代并重开准入，已送达卡片照写已推但旧批次不复活', async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    hooks.afterDeliver.mockImplementationOnce(async ({ key, target }) => {
      order.push(`afterDeliver ${key}@${target.groupId}`)
      entered.resolve()
      await gate.promise
    })

    const execution = runPushBatch({ a: { name: 'A', targets: [g1, g2] }, b: { name: 'B', targets: [g1] } }, hooks)
    try {
      await entered.promise
      const runtime = getHotReloadRuntime()
      runtime.admittingNewTasks = false
      runtime.generation += 1
      runtime.admittingNewTasks = true
      gate.resolve()
      await execution

      expect(order).toEqual(['render a', 'deliver a@g1', 'afterDeliver a@g1', 'markPushed a@g1'])
      expect(hooks.render).toHaveBeenCalledTimes(1)
      expect(hooks.deliver).toHaveBeenCalledTimes(1)
      expect(hooks.markPushed).toHaveBeenCalledTimes(1)
      expect(hostLogger.error).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await execution
    }
  })

  it.each([false, true])('CE05-T04 HV10 首作品 render 期间关闭准入、换代并重开准入（skip=%s），渲染完成后不启动后续投递或记账', async skip => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    hooks.render.mockImplementationOnce(async (key, item) => {
      order.push(`render ${key}`)
      entered.resolve()
      await gate.promise
      return { skip, id: `card-${item.name}` }
    })

    const execution = runPushBatch({ a: { name: 'A', targets: [g1, g2] }, b: { name: 'B', targets: [g1] } }, hooks)
    try {
      await entered.promise
      const runtime = getHotReloadRuntime()
      runtime.admittingNewTasks = false
      runtime.generation += 1
      runtime.admittingNewTasks = true
      gate.resolve()
      await execution

      expect(order).toEqual(['render a'])
      expect(hooks.render).toHaveBeenCalledTimes(1)
      expect(hooks.deliver).not.toHaveBeenCalled()
      expect(hooks.afterDeliver).not.toHaveBeenCalled()
      expect(hooks.markPushed).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await execution
    }
  })
})

describe('sendToGroup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('logger', hostLogger)
  })

  it('bot 不存在时 warn 一条并返回哨兵，不虚构 message_id', async () => {
    vi.stubGlobal('Bot', {})

    const status = await sendToGroup('b1', 'g1', 'card')

    expect(status).toBe(PUSH_HANDLED_WITHOUT_SEND)
    expect(hostLogger.warn).toHaveBeenCalledExactlyOnceWith('botb1不存在或群g1不存在')
  })
})
