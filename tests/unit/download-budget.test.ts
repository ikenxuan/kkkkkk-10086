import { Readable } from 'node:stream'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_DOWNLOAD_BUCKET,
  type DownloadSlot,
  acquireDownloadSlot,
  getCurrentDownloadBucket,
  getDownloadBudgetSnapshot,
  resetDownloadBudget,
  runWithDownloadSlot,
  setDownloadBudgetLimitResolver,
  tryAcquireDownloadSlots,
  withDownloadBucket
} from '../../src/module/utils/Network/DownloadBudget'
import { createRanges, downloadMultipart } from '../../src/module/utils/Network/MultipartDownloader'

const budgetDisposers = vi.hoisted(() => new Map<string, () => unknown>())

vi.mock('../../src/module/hot-reload/disposers', () => ({
  registerDisposer: (name: string, dispose: () => unknown) => { budgetDisposers.set(name, dispose) }
}))

// 额度由测试显式提供，隔离新求值模块时不触碰用户配置。
vi.mock('../../src/module/utils/config/Config', () => ({ default: {} }))

globalThis.logger = {
  warn: vi.fn(),
  debug: vi.fn(),
  mark: vi.fn(),
  error: vi.fn(),
  info: vi.fn()
} as unknown as typeof logger

const workspace = mkdtempSync(join(tmpdir(), 'kkkkkk-budget-'))

/** 让排队中的 acquire 有机会推进 */
const flush = async (): Promise<void> => {
  for (let round = 0; round < 8; round += 1) await Promise.resolve()
}

beforeEach(() => {
  resetDownloadBudget()
})

afterEach(() => {
  resetDownloadBudget()
})

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('下载预算信号量', () => {
  it('额度耗尽时排队，释放后按 FIFO 继续，并发数不超上限', async () => {
    setDownloadBudgetLimitResolver(() => 2)
    const started: string[] = []
    let running = 0
    let maxRunning = 0
    const release: Array<() => void> = []

    const task = (name: string): Promise<void> => runWithDownloadSlot(async () => {
      started.push(name)
      running += 1
      maxRunning = Math.max(maxRunning, running)
      await new Promise<void>(resolve => {
        release.push(resolve)
      })
      running -= 1
    }, { bucket: 'douyin' })

    const all = [task('a'), task('b'), task('c'), task('d')]
    await flush()

    // 额度 2：前两个跑起来，后两个必须还在排队
    expect(started).toEqual(['a', 'b'])
    expect(getDownloadBudgetSnapshot().buckets).toEqual([
      { bucket: 'douyin', limit: 2, running: 2, queued: 2 }
    ])

    release[0]?.()
    await flush()
    expect(started).toEqual(['a', 'b', 'c'])

    release[1]?.()
    await flush()
    expect(started).toEqual(['a', 'b', 'c', 'd'])

    for (const resolve of release) resolve()
    await Promise.all(all)

    expect(maxRunning).toBe(2)
    expect(getDownloadBudgetSnapshot().buckets).toEqual([
      { bucket: 'douyin', limit: 2, running: 0, queued: 0 }
    ])
  })

  it('release 幂等，重复调用不会把额度还多', async () => {
    setDownloadBudgetLimitResolver(() => 1)
    const slot = await acquireDownloadSlot({ bucket: 'douyin' })
    slot.release()
    slot.release()
    slot.release()

    expect(getDownloadBudgetSnapshot().buckets).toEqual([
      { bucket: 'douyin', limit: 1, running: 0, queued: 0 }
    ])
  })
})

describe('按平台分桶', () => {
  it('不同平台互不影响：一个桶排满时另一个桶照样立刻拿到额度', async () => {
    setDownloadBudgetLimitResolver(() => 1)
    const started: string[] = []
    const release: Array<() => void> = []

    const task = (bucket: string, name: string): Promise<void> => runWithDownloadSlot(async () => {
      started.push(name)
      await new Promise<void>(resolve => {
        release.push(resolve)
      })
    }, { bucket })

    const all = [
      task('douyin', 'douyin-1'),
      task('douyin', 'douyin-2'),
      task('bilibili', 'bilibili-1')
    ]
    await flush()

    // 抖音桶满了，B站那条不该被连带堵住
    expect(started).toEqual(['douyin-1', 'bilibili-1'])
    expect(getDownloadBudgetSnapshot()).toEqual({
      limit: 1,
      buckets: [
        { bucket: 'bilibili', limit: 1, running: 1, queued: 0 },
        { bucket: 'douyin', limit: 1, running: 1, queued: 1 }
      ]
    })

    for (const resolve of release) resolve()
    await flush()
    for (const resolve of release) resolve()
    await Promise.all(all)
  })

  it('withDownloadBucket 的标签被链内的下载继承，跨 await 也不丢', async () => {
    setDownloadBudgetLimitResolver(() => 4)
    expect(getCurrentDownloadBucket()).toBeUndefined()

    const buckets = await withDownloadBucket('DouYin', async () => {
      await new Promise(resolve => setTimeout(resolve, 1))
      const outer = getCurrentDownloadBucket()
      // 深层 helper 不传任何参数也该记到同一个桶
      const slot = await acquireDownloadSlot()
      const inner = slot.bucket
      slot.release()
      return { outer, inner }
    })

    // 桶名归一化成小写，免得 'DouYin' 和 'douyin' 变成两个桶、把上限放宽一倍
    expect(buckets).toEqual({ outer: 'douyin', inner: 'douyin' })
    expect(getCurrentDownloadBucket()).toBeUndefined()
  })

  it('上下文缺失时落 default 桶并记一条 debug，而不是抛错', async () => {
    setDownloadBudgetLimitResolver(() => 2)
    const debug = vi.spyOn(logger, 'debug')

    const slot = await acquireDownloadSlot()
    expect(slot.bucket).toBe(DEFAULT_DOWNLOAD_BUCKET)
    expect(debug).toHaveBeenCalled()
    slot.release()
  })

  it('显式 bucket 覆盖 AsyncLocalStorage 上下文', async () => {
    setDownloadBudgetLimitResolver(() => 2)
    const bucket = await withDownloadBucket('douyin', async () => {
      const slot = await acquireDownloadSlot({ bucket: 'bilibili' })
      const name = slot.bucket
      slot.release()
      return name
    })
    expect(bucket).toBe('bilibili')
  })
})

const cancellationReasons = [
  { label: 'Error', reason: new Error('取消下载额度等待') },
  { label: '对象', reason: { cause: '调用方取消' } },
  { label: 'null', reason: null },
  { label: '0', reason: 0 },
  { label: 'false', reason: false },
  { label: '字符串', reason: '调用方取消' },
  { label: '默认 AbortError', reason: undefined }
]

const createBudgetCase = (api = {
  acquireDownloadSlot,
  runWithDownloadSlot,
  getDownloadBudgetSnapshot,
  setDownloadBudgetLimitResolver,
  resetDownloadBudget
}) => {
  const bucket = 'cancel-test'
  const slots: DownloadSlot[] = []
  const pending: Promise<void>[] = []
  const gates: Array<ReturnType<typeof Promise.withResolvers<void>>> = []
  let cleaning = false
  api.setDownloadBudgetLimitResolver(() => 1)

  const observe = <T>(promise: Promise<T>) => {
    const result = { settled: false, fulfilled: false, value: undefined as T | undefined, reason: undefined as unknown }
    const done = promise.then(value => {
      Object.assign(result, { settled: true, fulfilled: true, value })
    }, reason => {
      Object.assign(result, { settled: true, reason })
    })
    pending.push(done)
    return { result, done }
  }
  const acquire = (options: { bucket?: string, signal?: AbortSignal } = {}) => observe(
    api.acquireDownloadSlot({ bucket, ...options }).then(slot => {
      slots.push(slot)
      if (cleaning) slot.release()
      return slot
    })
  )
  const run = <T>(fn: () => T | PromiseLike<T>, options: { signal?: AbortSignal } = {}) => observe(
    api.runWithDownloadSlot(fn, { bucket, ...options })
  )
  const gate = () => {
    const deferred = Promise.withResolvers<void>()
    gates.push(deferred)
    return deferred
  }
  const snapshot = () => api.getDownloadBudgetSnapshot().buckets.find(item => item.bucket === bucket)
  const cleanup = async () => {
    // 红测也要逐项收口，不能 reset 掉仍在等待的 Promise。
    cleaning = true
    for (const deferred of gates) deferred.resolve()
    for (const slot of slots) slot.release()
    await Promise.all(pending)
    expect(api.getDownloadBudgetSnapshot().buckets.every(item => item.running === 0 && item.queued === 0)).toBe(true)
    api.resetDownloadBudget()
  }
  return { bucket, acquire, run, gate, snapshot, cleanup }
}

const expectCancelled = async <T>(observation: {
  result: { settled: boolean, fulfilled: boolean, reason: unknown, value: T | undefined }
  done: Promise<void>
}, reason: unknown) => {
  await vi.waitFor(() => expect(observation.result.settled).toBe(true))
  expect(observation.result.fulfilled).toBe(false)
  expect(observation.result.reason).toBe(reason)
}

const freshBudget = async () => {
  vi.resetModules()
  // 先求值依赖，再捕获预算模块自身的登记，不执行其他模块的 disposer。
  await import('../../src/module/utils/primitives/logger')
  budgetDisposers.clear()
  const api = await import('../../src/module/utils/Network/DownloadBudget')
  return { api, callbacks: [...budgetDisposers.values()] }
}

const closeBudget = async (callbacks: Array<() => unknown>) => {
  expect(callbacks, '预算模块必须登记且只登记一个 disposer').toHaveLength(1)
  for (const callback of callbacks) await callback()
}

describe('下载额度取消窗口', () => {
  for (const occupied of [false, true]) {
    it.each(cancellationReasons)(`入队前已取消，${occupied ? '满额' : '空额'}不变：$label`, async ({ reason }) => {
      const c = createBudgetCase()
      try {
        if (occupied) await c.acquire().done
        const before = c.snapshot()
        const controller = new AbortController()
        controller.abort(reason)
        const add = vi.spyOn(controller.signal, 'addEventListener')
        const fn = vi.fn()
        const acquisition = c.acquire({ signal: controller.signal })
        const task = c.run(fn, { signal: controller.signal })
        expect(c.snapshot()).toEqual(before)
        await expectCancelled(acquisition, controller.signal.reason)
        await expectCancelled(task, controller.signal.reason)
        expect(fn).not.toHaveBeenCalled()
        expect(add.mock.calls.filter(([type]) => type === 'abort')).toHaveLength(0)
      } finally {
        await c.cleanup()
        vi.restoreAllMocks()
      }
    })
  }

  it.each(cancellationReasons)('等待中取消，不释放持槽也移除 waiter：$label', async ({ reason }) => {
    const c = createBudgetCase()
    try {
      await c.acquire().done
      const controller = new AbortController()
      const fn = vi.fn()
      const task = c.run(fn, { signal: controller.signal })
      expect(c.snapshot()).toMatchObject({ running: 1, queued: 1 })
      controller.abort(reason)
      expect(c.snapshot()?.queued).toBe(0)
      expect(c.snapshot()?.running).toBe(1)
      await expectCancelled(task, controller.signal.reason)
      expect(fn).not.toHaveBeenCalled()
    } finally {
      await c.cleanup()
    }
  })

  it.each([0, 1])('先取消队列第 %i 项，保留项仍按 FIFO 单格接续', async cancelled => {
    const c = createBudgetCase()
    try {
      const held = c.acquire()
      await held.done
      const controllers = [new AbortController(), new AbortController(), new AbortController()]
      const gates = controllers.map(() => c.gate())
      const started: number[] = []
      const functions = controllers.map((_, index) => vi.fn(async () => {
        started.push(index)
        await gates[index]?.promise
      }))
      const tasks = controllers.map((controller, index) => c.run(functions[index]!, { signal: controller.signal }))
      expect(c.snapshot()).toMatchObject({ running: 1, queued: 3 })
      controllers[cancelled]?.abort('取消队列项')
      expect(c.snapshot()?.queued).toBe(2)
      held.result.value?.release()
      const survivors = [0, 1, 2].filter(index => index !== cancelled)
      await vi.waitFor(() => expect(started).toEqual(survivors.slice(0, 1)))
      expect(c.snapshot()).toMatchObject({ running: 1, queued: 1 })
      gates[survivors[0]!]!.resolve()
      await vi.waitFor(() => expect(started).toEqual(survivors))
      expect(c.snapshot()).toMatchObject({ running: 1, queued: 0 })
      gates[survivors[1]!]!.resolve()
      await Promise.all(tasks.map(task => task.done))
      expect(functions[cancelled]).not.toHaveBeenCalled()
      expect(tasks[cancelled]?.result.reason).toBe('取消队列项')
      expect(c.snapshot()?.running).toBe(0)
    } finally {
      await c.cleanup()
    }
  })

  it.each(cancellationReasons)('drain 预占未交付时取消，后继接续：$label', async ({ reason }) => {
    const c = createBudgetCase()
    const nextController = new AbortController()
    try {
      const held = c.acquire()
      await held.done
      const controller = new AbortController()
      const acquisition = c.acquire({ signal: controller.signal })
      const next = c.acquire({ signal: nextController.signal })
      expect(c.snapshot()).toMatchObject({ running: 1, queued: 2 })
      held.result.value?.release()
      controller.abort(reason)
      await acquisition.done
      expect(acquisition.result.fulfilled).toBe(false)
      expect(acquisition.result.reason).toBe(controller.signal.reason)
      expect(acquisition.result.value).toBeUndefined()
      await vi.waitFor(() => expect(next.result.settled).toBe(true))
      expect(next.result.fulfilled).toBe(true)
      expect(c.snapshot()).toMatchObject({ running: 1, queued: 0 })
      next.result.value?.release()
      expect(c.snapshot()?.running).toBe(0)
    } finally {
      nextController.abort()
      await c.cleanup()
    }
  })

  it.each(cancellationReasons)('runWith 已取槽但 fn 前取消：$label', async ({ reason }) => {
    const c = createBudgetCase()
    try {
      const controller = new AbortController()
      const fn = vi.fn()
      const task = c.run(fn, { signal: controller.signal })
      expect(c.snapshot()?.running).toBe(1)
      controller.abort(reason)
      await task.done
      expect(fn).not.toHaveBeenCalled()
      await expectCancelled(task, controller.signal.reason)
      expect(c.snapshot()?.running).toBe(0)
    } finally {
      await c.cleanup()
    }
  })

  it.each(['成功', '失败'])('fn 开工后取消，%s收口前不早释槽', async completion => {
    const c = createBudgetCase()
    try {
      const gate = c.gate()
      const controller = new AbortController()
      const error = new Error('fn 原错误')
      const fn = vi.fn(async () => {
        await gate.promise
        if (completion === '失败') throw error
        return 42
      })
      const task = c.run(fn, { signal: controller.signal })
      await vi.waitFor(() => expect(fn).toHaveBeenCalledOnce())
      const nextFn = vi.fn()
      const next = c.run(nextFn)
      controller.abort('开工后取消')
      // 让 abort 触发的续跑走完，受控任务仍未放行。
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(c.snapshot()).toMatchObject({ running: 1, queued: 1 })
      expect(nextFn).not.toHaveBeenCalled()
      expect(task.result.settled).toBe(false)
      gate.resolve()
      await Promise.all([task.done, next.done])
      expect(task.result.fulfilled).toBe(completion === '成功')
      if (completion === '失败') expect(task.result.reason).toBe(error)
      else expect(task.result.value).toBe(42)
      expect(nextFn).toHaveBeenCalledOnce()
      expect(c.snapshot()).toMatchObject({ running: 0, queued: 0 })
    } finally {
      await c.cleanup()
    }
  })

  it.each(['正常交付', '取消'])('%s卸除唯一 abort 监听，迟到 abort 和重复 release 不重结算', async ending => {
    const c = createBudgetCase()
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, 'addEventListener')
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    try {
      const held = c.acquire()
      await held.done
      const acquisition = c.acquire({ signal: controller.signal })
      const registrations = add.mock.calls.filter(([type]) => type === 'abort')
      expect(registrations).toHaveLength(1)
      if (ending === '取消') controller.abort('取消监听')
      else held.result.value?.release()
      await vi.waitFor(() => expect(acquisition.result.settled).toBe(true))
      expect(remove.mock.calls.filter(([type]) => type === 'abort')).toHaveLength(1)
      expect(remove.mock.calls.find(([type]) => type === 'abort')?.[1]).toBe(registrations[0]?.[1])
      if (ending === '取消') await expectCancelled(acquisition, controller.signal.reason)
      else expect(acquisition.result.fulfilled).toBe(true)
      const before = c.snapshot()
      controller.abort('交付后取消')
      expect(c.snapshot()).toEqual(before)
      acquisition.result.value?.release()
      acquisition.result.value?.release()
      held.result.value?.release()
      held.result.value?.release()
      expect(c.snapshot()).toMatchObject({ running: 0, queued: 0 })
    } finally {
      await c.cleanup()
      add.mockRestore()
      remove.mockRestore()
    }
  })
})

describe('下载预算旧代关闭', () => {
  it.each(['成功', '失败'])('关闭清空两类 waiter，已开工 fn %s后才归还旧槽', async completion => {
    const { api, callbacks } = await freshBudget()
    const c = createBudgetCase(api)
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, 'addEventListener')
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    try {
      const gate = c.gate()
      const error = new Error('旧代任务错误')
      const fn = vi.fn(async () => {
        await gate.promise
        if (completion === '失败') throw error
        return 42
      })
      const active = c.run(fn)
      await vi.waitFor(() => expect(fn).toHaveBeenCalledOnce())
      const waitingFn = vi.fn()
      const signalled = c.run(waitingFn, { signal: controller.signal })
      const plain = c.acquire()
      expect(c.snapshot()).toMatchObject({ running: 1, queued: 2 })
      await closeBudget(callbacks)
      expect(c.snapshot()).toMatchObject({ running: 1, queued: 0 })
      await vi.waitFor(() => expect(signalled.result.settled && plain.result.settled).toBe(true))
      expect(signalled.result.fulfilled).toBe(false)
      expect(signalled.result.reason).toBeInstanceOf(Error)
      expect(plain.result.reason).toBe(signalled.result.reason)
      expect(waitingFn).not.toHaveBeenCalled()
      expect(controller.signal.aborted).toBe(false)
      const registrations = add.mock.calls.filter(([type]) => type === 'abort')
      expect(registrations).toHaveLength(1)
      expect(remove.mock.calls.filter(([type]) => type === 'abort')).toHaveLength(1)
      expect(remove.mock.calls.find(([type]) => type === 'abort')?.[1]).toBe(registrations[0]?.[1])
      expect(active.result.settled).toBe(false)
      await closeBudget(callbacks)
      const before = api.getDownloadBudgetSnapshot()
      const rejected = c.acquire({ bucket: 'new-after-close' })
      await expectCancelled(rejected, signalled.result.reason)
      expect(api.getDownloadBudgetSnapshot()).toEqual(before)
      controller.abort('关闭后取消')
      gate.resolve()
      await active.done
      if (completion === '失败') expect(active.result.reason).toBe(error)
      else expect(active.result.value).toBe(42)
      expect(c.snapshot()).toMatchObject({ running: 0, queued: 0 })
    } finally {
      await c.cleanup()
      add.mockRestore()
      remove.mockRestore()
    }
  })

  it('drain 预占未交付时关闭，不交付 slot、不恢复后继', async () => {
    const { api, callbacks } = await freshBudget()
    const c = createBudgetCase(api)
    try {
      const held = c.acquire()
      await held.done
      const acquisition = c.acquire()
      const fn = vi.fn()
      const next = c.run(fn)
      expect(callbacks, '预算模块必须登记且只登记一个 disposer').toHaveLength(1)
      held.result.value?.release()
      for (const callback of callbacks) callback()
      await Promise.all([acquisition.done, next.done])
      expect(acquisition.result.fulfilled).toBe(false)
      expect(acquisition.result.value).toBeUndefined()
      expect(acquisition.result.reason).toBeInstanceOf(Error)
      expect(next.result.reason).toBe(acquisition.result.reason)
      expect(fn).not.toHaveBeenCalled()
      held.result.value?.release()
      await closeBudget(callbacks)
      expect(c.snapshot()).toMatchObject({ running: 0, queued: 0 })
    } finally {
      await c.cleanup()
    }
  })

  it('runWith 取槽后 fn 前关闭，由 finally 单次还槽', async () => {
    const { api, callbacks } = await freshBudget()
    const c = createBudgetCase(api)
    try {
      expect(callbacks, '预算模块必须登记且只登记一个 disposer').toHaveLength(1)
      const fn = vi.fn()
      const task = c.run(fn)
      for (const callback of callbacks) callback()
      await task.done
      expect(fn).not.toHaveBeenCalled()
      expect(task.result.fulfilled).toBe(false)
      expect(task.result.reason).toBeInstanceOf(Error)
      await closeBudget(callbacks)
      expect(c.snapshot()).toMatchObject({ running: 0, queued: 0 })
    } finally {
      await c.cleanup()
    }
  })

  it.each(['排队', '预占', 'fn 前', '关闭后入口'])('关闭不覆盖已取消 signal 的原 reason：%s', async window => {
    const { api, callbacks } = await freshBudget()
    const c = createBudgetCase(api)
    try {
      expect(callbacks, '预算模块必须登记且只登记一个 disposer').toHaveLength(1)
      const controller = new AbortController()
      const reason = { window }
      if (window === '关闭后入口') {
        await closeBudget(callbacks)
        controller.abort(reason)
        const before = api.getDownloadBudgetSnapshot()
        await expectCancelled(c.acquire({ signal: controller.signal }), reason)
        expect(api.getDownloadBudgetSnapshot()).toEqual(before)
      } else {
        const held = window === 'fn 前' ? undefined : c.acquire()
        if (held) await held.done
        const fn = vi.fn()
        const task = window === 'fn 前'
          ? c.run(fn, { signal: controller.signal })
          : c.acquire({ signal: controller.signal })
        if (window === '预占') held?.result.value?.release()
        controller.abort(reason)
        for (const callback of callbacks) callback()
        await expectCancelled(task, reason)
        expect(fn).not.toHaveBeenCalled()
        expect(c.snapshot()).toMatchObject({ running: window === '排队' ? 1 : 0, queued: 0 })
        held?.result.value?.release()
        held?.result.value?.release()
        await closeBudget(callbacks)
        expect(c.snapshot()).toMatchObject({ running: 0, queued: 0 })
      }
    } finally {
      await c.cleanup()
    }
  })
})

describe('分片下载与文件级下载共享同一份额度', () => {
  const total = 4096
  const payload = Buffer.alloc(total, 7)

  const createRequest = (): {
    request: (config: { headers?: Record<string, unknown> }) => Promise<{
      status: number
      headers: Record<string, string>
      data: Readable
    }>
    ranges: Array<[number, number]>
  } => {
    const ranges: Array<[number, number]> = []
    const request = async (config: { headers?: Record<string, unknown> }): Promise<{
      status: number
      headers: Record<string, string>
      data: Readable
    }> => {
      const match = String(config.headers?.Range ?? '').match(/bytes=(\d+)-(\d+)/)
      const start = Number(match?.[1] ?? 0)
      const end = Number(match?.[2] ?? total - 1)
      ranges.push([start, end])
      return {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${total}` },
        data: Readable.from([payload.subarray(start, end + 1)])
      }
    }
    return { request, ranges }
  }

  const runMultipart = async (
    filename: string,
    request: ReturnType<typeof createRequest>['request']
  ): Promise<string> => {
    const filepath = join(workspace, filename)
    const info = await downloadMultipart({
      filepath,
      // downloadMultipart 只要求返回 status / headers / data 三个字段
      request: request as unknown as Parameters<typeof downloadMultipart>[0]['request'],
      headers: {},
      total,
      validator: null,
      concurrency: 4,
      bucket: 'douyin',
      maxRetries: 0,
      onProgress: () => {}
    })
    return info.filepath
  }

  it('额度充足时按 额度-1 开分片（文件级已占一格）', async () => {
    setDownloadBudgetLimitResolver(() => 4)
    const { request, ranges } = createRequest()
    // 模拟文件级已经占住的那一格
    const fileSlot = await acquireDownloadSlot({ bucket: 'douyin' })

    const filepath = await runMultipart('plenty.bin', request)

    expect(readFileSync(filepath)).toEqual(payload)
    // 额度 4，文件级占 1、分片再抢 3 => 4 条 range
    expect(ranges).toHaveLength(4)
    fileSlot.release()
  })

  it('抢不到额度时退化成单线程（一条 range），不报错', async () => {
    setDownloadBudgetLimitResolver(() => 2)
    // 把桶占满：文件级那一格 + 另一个平行下载
    const fileSlot = await acquireDownloadSlot({ bucket: 'douyin' })
    const rivalSlot = await acquireDownloadSlot({ bucket: 'douyin' })
    const { request, ranges } = createRequest()

    const filepath = await runMultipart('starved.bin', request)

    // 关键：不是抛错，而是只开一条覆盖全文件的 range
    expect(ranges).toEqual([[0, total - 1]])
    expect(readFileSync(filepath)).toEqual(payload)

    fileSlot.release()
    rivalSlot.release()
  })

  it('分片结束后把额度全部还回桶里', async () => {
    setDownloadBudgetLimitResolver(() => 4)
    const { request } = createRequest()
    await runMultipart('released.bin', request)

    expect(getDownloadBudgetSnapshot().buckets).toEqual([
      { bucket: 'douyin', limit: 4, running: 0, queued: 0 }
    ])
  })

  it('createRanges 不再把 1 抬回 2，否则「退化成单线程」失效', () => {
    expect(createRanges(4096, 1)).toEqual([{ start: 0, end: 4095 }])
    expect(createRanges(4096, 2)).toHaveLength(2)
  })
})

describe('只读快照', () => {
  it('还没有任何下载时是空桶列表，且带上当前额度', () => {
    setDownloadBudgetLimitResolver(() => 6)
    expect(getDownloadBudgetSnapshot()).toEqual({ limit: 6, buckets: [] })
  })

  it('tryAcquireDownloadSlots 要不到就少要，不排队', () => {
    setDownloadBudgetLimitResolver(() => 3)
    const slots = tryAcquireDownloadSlots(10, { bucket: 'douyin' })

    expect(slots).toHaveLength(3)
    expect(getDownloadBudgetSnapshot().buckets).toEqual([
      { bucket: 'douyin', limit: 3, running: 3, queued: 0 }
    ])

    for (const slot of slots) slot.release()
    expect(tryAcquireDownloadSlots(0, { bucket: 'douyin' })).toEqual([])
  })
})
