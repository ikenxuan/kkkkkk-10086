import { tmpdir } from 'node:os'
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { EventEmitter, getEventListeners } from 'node:events'
import { Readable } from 'node:stream'
import { AxiosError, type AxiosAdapter } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  acquireDownloadSlot,
  getDownloadBudgetSnapshot,
  resetDownloadBudget,
  setDownloadBudgetLimitResolver
} from '../../src/module/utils/Network/DownloadBudget'

import type { BaseEvent } from '../../src/module/utils/primitives/types'
import type { DownloadPipelineContext } from '../../src/module/utils/Network/download-pipeline'
import type { FileInfo } from '../../src/types/platform'

const clientSeams = vi.hoisted(() => ({
  upload: {} as Record<string, unknown>,
  tool: undefined as 'curl' | 'wget' | undefined,
  attempt: undefined as typeof import('../../src/module/utils/Network/download-pipeline').attemptDownloadStream | undefined,
  slotGate: undefined as Promise<void> | undefined,
  slotCalls: [] as Array<{ bucket?: string, signal?: AbortSignal } | undefined>,
  budget: undefined as typeof import('../../src/module/utils/Network/DownloadBudget') | undefined,
  disposers: [] as Array<{ name: string, dispose: () => unknown }>,
  spawn: vi.fn(),
  execFile: vi.fn()
}))

vi.mock('../../src/module/utils/Network/download-pipeline', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/module/utils/Network/download-pipeline')>()
  return {
    ...actual,
    attemptDownloadStream: (...args: Parameters<typeof actual.attemptDownloadStream>) =>
      (clientSeams.attempt ?? actual.attemptDownloadStream)(...args)
  }
})

vi.mock('../../src/module/utils/Network/DownloadBudget', async importOriginal => {
  const actual = clientSeams.budget ?? await importOriginal<typeof import('../../src/module/utils/Network/DownloadBudget')>()
  clientSeams.budget = actual
  return {
    ...actual,
    runWithDownloadSlot: async <T>(task: () => Promise<T>, options?: Parameters<typeof actual.runWithDownloadSlot>[1]): Promise<T> => {
      clientSeams.slotCalls.push(options)
      if (clientSeams.slotGate) await clientSeams.slotGate
      return await actual.runWithDownloadSlot(task, options)
    }
  }
})

vi.mock('../../src/module/hot-reload/index', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/module/hot-reload/index')>()),
  registerDisposer: (name: string, dispose: () => unknown) => { clientSeams.disposers.push({ name, dispose }) }
}))

vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: clientSeams.spawn,
  execFile: clientSeams.execFile
}))

vi.mock('../../src/module/utils/Network/ExternalDownloader', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/module/utils/Network/ExternalDownloader')>()
  return {
    ...actual,
    resolveDownloadTool: async (configured: unknown) => clientSeams.tool ?? await actual.resolveDownloadTool(configured)
  }
})

vi.mock('../../src/module/utils/Network/errors', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/module/utils/Network/errors')>()),
  delay: async () => {}
}))

/**
 * `downloadVideo` / `downloadFile` 收到的取消信号。
 *
 * 信号是媒体支线守卫超时时 abort 的那一个：进来时已取消就一个请求都不发；
 * 下完的那一刻正好超时，也不能再交给上传 —— 守卫已经判了失败，晚到的视频再发出去就是一条孤儿消息。
 */

const state = vi.hoisted(() => ({
  /** 每次 `new Networks(...)` 收到的参数，探体积那次和下载那次都记 */
  constructed: [] as Array<{ url: string, filepath?: string, signal?: AbortSignal }>,
  /** 下载替身落定之前调一下，用来摆「刚好下完就超时」 */
  afterDownload: undefined as (() => void) | undefined
}))

const common = vi.hoisted(() => ({
  registerVideoPreview: vi.fn(() => ({ token: 'preview-token' })),
  removeFile: vi.fn(async () => true)
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { video: 'tmp-video/', images: 'tmp-images/' },
    registerVideoPreview: common.registerVideoPreview,
    removeFile: common.removeFile
  }
}))

// removeCache 关掉：开着的话 uploadFile 会挂一个 10 分钟的真实定时器去删文件
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { removeCache: false }, get upload () { return clientSeams.upload }, request: {} },
  resolveProxy: () => false
}))

vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    private readonly filepath: string | undefined

    constructor (options: { url: string, filepath?: string, signal?: AbortSignal }) {
      state.constructed.push(options)
      this.filepath = options.filepath
    }

    // 探不到体积是允许的常态，走「未知体积」那条路
    async getHeaders (): Promise<never> { throw new Error('探体积替身：不回答') }

    async downloadStream (): Promise<{ filepath: string, totalBytes: number }> {
      state.afterDownload?.()
      return { filepath: this.filepath ?? '', totalBytes: 2 * 1024 * 1024 }
    }
  }
}))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', pluginName: 'kkk' }
}))

const { downloadFile, downloadVideo } = await import('../../src/module/utils/host/upload')
// 上面替身的是 Network/index 那个出口，直接引 client 拿到的是真客户端
const { Networks: RealNetworks } = await import('../../src/module/utils/Network/client')

const createEvent = (): BaseEvent & { reply: ReturnType<typeof vi.fn> } => ({
  isGroup: false,
  reply: vi.fn(async () => ({ message_id: ['msg-1'] }))
}) as unknown as BaseEvent & { reply: ReturnType<typeof vi.fn> }

const VIDEO = {
  video_url: 'https://cdn.example.test/v.mp4',
  title: { timestampTitle: 'tmp_1.mp4', originTitle: 'video.mp4' }
}

const reason = new Error('media task timed out')

beforeEach(() => {
  state.constructed.length = 0
  state.afterDownload = undefined
  common.registerVideoPreview.mockClear()
  common.removeFile.mockClear()
  clientSeams.upload = {}
  clientSeams.tool = undefined
  clientSeams.attempt = undefined
  clientSeams.slotGate = undefined
  clientSeams.slotCalls.length = 0
  clientSeams.spawn.mockReset()
  clientSeams.execFile.mockReset()
  vi.stubGlobal('segment', { video: vi.fn((file: string) => ({ type: 'video', file })) })
})

describe('进来时已经取消', () => {
  it('downloadVideo 直接返回 false，连探体积的请求都不发', async () => {
    const controller = new AbortController()
    controller.abort(reason)
    const event = createEvent()

    await expect(downloadVideo(event, { ...VIDEO, signal: controller.signal })).resolves.toBe(false)

    expect(state.constructed).toEqual([])
    expect(common.registerVideoPreview).not.toHaveBeenCalled()
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('downloadFile 抛出调用方的取消原因，不建下载客户端', async () => {
    const controller = new AbortController()
    controller.abort(reason)

    await expect(downloadFile(VIDEO.video_url, { title: 'tmp_2.mp4', signal: controller.signal })).rejects.toBe(reason)

    expect(state.constructed).toEqual([])
  })
})

describe('下载途中', () => {
  it('signal 原样交给真正下载的那个客户端', async () => {
    const controller = new AbortController()

    await downloadFile(VIDEO.video_url, { title: 'tmp_3.mp4', signal: controller.signal })

    expect(state.constructed).toHaveLength(1)
    expect(state.constructed[0]?.signal).toBe(controller.signal)
  })

  it('downloadVideo 下载那一步也带着同一个 signal', async () => {
    const controller = new AbortController()

    await downloadVideo(createEvent(), { ...VIDEO, signal: controller.signal })

    const download = state.constructed.find(options => options.filepath !== undefined)
    expect(download?.signal).toBe(controller.signal)
  })

  it('刚下完就超时：不再交给上传，返回 false', async () => {
    const controller = new AbortController()
    state.afterDownload = () => controller.abort(reason)
    const event = createEvent()

    await expect(downloadVideo(event, { ...VIDEO, signal: controller.signal })).resolves.toBe(false)

    expect(common.registerVideoPreview).not.toHaveBeenCalled()
    expect(event.reply).not.toHaveBeenCalled()
  })

  // 对照：同一套替身下不传 signal 时确实一路走到上传，上面那条的「没上传」才有意义
  it('不传 signal 时照常下载并上传', async () => {
    const event = createEvent()

    await expect(downloadVideo(event, VIDEO)).resolves.toBe(true)

    expect(common.registerVideoPreview).toHaveBeenCalledOnce()
    expect(event.reply).toHaveBeenCalledOnce()
  })
})

// 字段类型含 undefined，构造函数漏掉赋值 tsc 不报，只能拿真客户端看 signal 有没有交到 pipeline
describe('真实下载客户端', () => {
  it.each([
    { label: '原 Error', reason: new Error('满额等待取消') },
    { label: '非 Error', reason: false }
  ])('满额排队中取消：持槽未释放就退出（$label）', async ({ reason }) => {
    const workspace = mkdtempSync(join(tmpdir(), 'kkk-download-queued-cancel-'))
    try {
      const bucket = 'queued-cancel'
      const controller = new AbortController()
      setDownloadBudgetLimitResolver(() => 1)
      const held = await acquireDownloadSlot({ bucket })
      const client = new RealNetworks({
        url: VIDEO.video_url,
        filepath: join(workspace, 'never-written.mp4'),
        downloadBucket: bucket,
        maxRetries: 0,
        signal: controller.signal
      })
      const adapter = vi.fn(async () => { throw new Error('不该发出的请求') })
      const originalAdapter = client.axiosInstance.defaults.adapter
      client.axiosInstance.defaults.adapter = adapter
      const result = { settled: false, fulfilled: false, reason: undefined as unknown }
      const download = client.downloadStream(() => {}).then(() => {
        Object.assign(result, { settled: true, fulfilled: true })
      }, reason => {
        Object.assign(result, { settled: true, reason })
      })
      try {
        await vi.waitFor(() => expect(getDownloadBudgetSnapshot().buckets.find(item => item.bucket === bucket)?.queued).toBe(1))
        controller.abort(reason)
        expect(getDownloadBudgetSnapshot().buckets.find(item => item.bucket === bucket)?.queued).toBe(0)
        await vi.waitFor(() => expect(result.settled).toBe(true))
        expect(result.fulfilled).toBe(false)
        expect(result.reason).toBe(reason)
        expect(adapter).not.toHaveBeenCalled()
        expect(readdirSync(workspace)).toEqual([])
        expect(getDownloadBudgetSnapshot().buckets.find(item => item.bucket === bucket)?.running).toBe(1)
      } finally {
        held.release()
        await download
        client.axiosInstance.defaults.adapter = originalAdapter
        expect(getDownloadBudgetSnapshot().buckets.every(item => item.running === 0 && item.queued === 0)).toBe(true)
        resetDownloadBudget()
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('构造时收下的 signal 已取消：downloadStream 抛它的 reason，一个请求都不发', async () => {
    const controller = new AbortController()
    controller.abort(reason)
    const client = new RealNetworks({
      url: VIDEO.video_url,
      filepath: join(tmpdir(), 'kkk-download-cancel-never-written.mp4'),
      maxRetries: 0,
      signal: controller.signal
    })
    // 换掉适配器：漏接 signal 时请求会真的发出去，这里只记账、不出网
    const adapter = vi.fn(async () => { throw new Error('不该发出的请求') })
    client.axiosInstance.defaults.adapter = adapter

    await expect(client.downloadStream(() => {}, 1)).rejects.toBe(reason)

    expect(adapter).not.toHaveBeenCalled()
  })
})

const activePathKey = Symbol.for('kkk.network.active-download-paths')
const activePaths = (): Map<string, symbol> | undefined => Reflect.get(globalThis, activePathKey)
const pathKey = (filepath: string): string => process.platform === 'win32' ? resolve(filepath).toLowerCase() : resolve(filepath)

const observeDownload = (promise: Promise<FileInfo>) => {
  const state = { settled: false, value: undefined as FileInfo | undefined, error: undefined as unknown }
  const done = promise.then(
    value => { Object.assign(state, { settled: true, value }) },
    error => { Object.assign(state, { settled: true, error }) }
  )
  return { state, done }
}

describe('SDS T8–T14：真实 client 的任务身份与路径互斥', () => {
  let workspace: string
  const clients: InstanceType<typeof RealNetworks>[] = []
  const pending: Array<ReturnType<typeof observeDownload>> = []
  const releases: Array<() => void> = []

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'kkk-download-identity-'))
    expect(activePaths()?.size ?? 0).toBe(0)
    setDownloadBudgetLimitResolver(() => 8)
  })

  afterEach(async () => {
    for (const release of releases.splice(0)) release()
    await Promise.all(pending.splice(0).map(download => download.done))
    for (const client of clients.splice(0)) {
      client.httpAgent.destroy()
      client.httpsAgent.destroy()
    }
    vi.restoreAllMocks()
    clientSeams.attempt = undefined
    clientSeams.slotGate = undefined
    try {
      expect(activePaths()?.size ?? 0).toBe(0)
      expect(getDownloadBudgetSnapshot().buckets.every(item => item.running === 0 && item.queued === 0)).toBe(true)
    } finally {
      resetDownloadBudget()
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  const clientAt = (
    filepath: string,
    Client = RealNetworks,
    signal?: AbortSignal
  ): InstanceType<typeof RealNetworks> => {
    const client = new Client({ url: VIDEO.video_url, filepath, maxRetries: 1, downloadBucket: 'identity', signal })
    client.axiosInstance.defaults.adapter = vi.fn(async () => { throw new Error('本用例不应发请求') })
    clients.push(client)
    return client
  }

  const start = (client: InstanceType<typeof RealNetworks>, retryCount = 0) => {
    const download = observeDownload(client.downloadStream(() => {}, retryCount, { lastUrl: VIDEO.video_url }))
    pending.push(download)
    return download
  }

  const gate = () => {
    const control = Promise.withResolvers<void>()
    releases.push(() => control.resolve())
    return control
  }

  const currentDisposer = (): (() => unknown) => {
    const entry = clientSeams.disposers.at(-1)
    expect(entry).toBeDefined()
    if (!entry) throw new Error('client 未登记路径表 disposer')
    return entry.dispose
  }

  it.each(['成功', '失败'] as const)('T8/T14：内部 retry 共用 task，%s 后同实例非零计数仍创建新任务', async ending => {
    const filepath = join(workspace, 'same.bin')
    const controller = new AbortController()
    const client = clientAt(filepath, RealNetworks, controller.signal)
    const contexts: Array<DownloadPipelineContext & { task: { ownedUrl: string | undefined } }> = []
    const initialOwnership: Array<string | undefined> = []
    const pathCounts: Array<number | undefined> = []
    const failure = new Error('第二次尝试失败')
    clientSeams.attempt = async (context, _progress, retryCount, options) => {
      const captured = context as DownloadPipelineContext & { task: { ownedUrl: string | undefined } }
      contexts.push(captured)
      initialOwnership.push(captured.task?.ownedUrl)
      pathCounts.push(activePaths()?.size)
      if (contexts.length === 1) return await context.retry(retryCount + 1, options)
      if (contexts.length === 2 && ending === '失败') throw failure
      return { filepath, totalBytes: 1 }
    }
    const first = start(client)
    try {
      await first.done
      expect(contexts).toHaveLength(2)
      expect(contexts[0]?.task).toBeDefined()
      expect(contexts[1]?.task).toBe(contexts[0]?.task)
      expect(initialOwnership).toEqual([undefined, undefined])
      expect(pathCounts).toEqual([1, 1])
      expect(first.state.error).toBe(ending === '失败' ? failure : undefined)
      expect(clientSeams.slotCalls).toHaveLength(1)
      expect(activePaths()?.size).toBe(0)
      const next = start(client, 2)
      await next.done
      expect(next.state.error).toBeUndefined()
      expect(contexts).toHaveLength(3)
      expect(contexts[2]?.task).toBeDefined()
      expect(contexts[2]?.task).not.toBe(contexts[0]?.task)
      expect(contexts[2]?.task?.ownedUrl).toBeUndefined()
      expect(clientSeams.slotCalls).toHaveLength(2)
      expect(clientSeams.slotCalls.every(options => options?.signal === controller.signal)).toBe(true)
      expect(activePaths()?.size).toBe(0)
    } finally {
      await first.done
    }
  })

  it('T8：同实例两次真实下载，第二次带旧 lastUrl 与非零计数也从零写 B', async () => {
    const filepath = join(workspace, 'repeat.bin')
    const client = clientAt(filepath)
    const oldBytes = Buffer.alloc(400 * 1024, 0xA1)
    const newBytes = Buffer.alloc(600 * 1024, 0xB2)
    const ranges: unknown[] = []
    client.axiosInstance.defaults.adapter = async config => {
      ranges.push(config.headers.get('Range'))
      const bytes = ranges.length === 1 ? oldBytes : newBytes
      const offset = Number(String(config.headers.get('Range') ?? '').match(/^bytes=(\d+)-$/)?.[1] ?? 0)
      return {
        config,
        status: offset > 0 ? 206 : 200,
        statusText: 'OK',
        headers: {
          'content-length': String(bytes.length - offset),
          ...(offset > 0 ? { 'content-range': `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : {})
        },
        data: Readable.from([bytes.subarray(offset)])
      }
    }
    const first = start(client)
    await first.done
    expect(first.state.error).toBeUndefined()
    expect(readFileSync(filepath)).toEqual(oldBytes)
    const next = start(client, 2)
    await next.done
    expect(next.state.error).toBeUndefined()
    expect(ranges).toEqual([undefined, undefined])
    expect(readFileSync(filepath)).toEqual(newBytes)
    expect(clientSeams.slotCalls).toHaveLength(2)
  })

  it('T9：额度 gate 未释放前，同实例和另实例同路径都 busy，不申请额度或碰文件', async () => {
    const filepath = join(workspace, 'held.bin')
    const firstClient = clientAt(filepath)
    const otherClient = clientAt(filepath)
    const budgetGate = gate()
    clientSeams.slotGate = budgetGate.promise
    const open = vi.spyOn(fs, 'createWriteStream')
    const truncate = vi.spyOn(fs, 'truncateSync')
    const unlink = vi.spyOn(fs, 'unlinkSync')
    const prepare = vi.spyOn(fs.promises, 'writeFile')
    const attempt = vi.fn(async () => ({ filepath, totalBytes: 1 }))
    clientSeams.attempt = attempt
    const first = start(firstClient)
    try {
      await vi.waitFor(() => expect(clientSeams.slotCalls).toHaveLength(1))
      expect(activePaths()?.size).toBe(1)
      const same = start(firstClient)
      const other = start(otherClient)
      await vi.waitFor(() => expect((same.state.settled && other.state.settled) || clientSeams.slotCalls.length > 1).toBe(true))
      expect(same.state.error).toMatchObject({ code: 'KKK_DOWNLOAD_PATH_BUSY', message: '下载目标正被其他任务占用' })
      expect(other.state.error).toMatchObject({ code: 'KKK_DOWNLOAD_PATH_BUSY', message: '下载目标正被其他任务占用' })
      expect(clientSeams.slotCalls).toHaveLength(1)
      expect(first.state.settled).toBe(false)
      expect(attempt).not.toHaveBeenCalled()
      expect(firstClient.axiosInstance.defaults.adapter).not.toHaveBeenCalled()
      expect(otherClient.axiosInstance.defaults.adapter).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
      expect(truncate).not.toHaveBeenCalled()
      expect(unlink).not.toHaveBeenCalled()
      expect(prepare).not.toHaveBeenCalled()
      expect(readdirSync(workspace)).toEqual([])
      expect(activePaths()?.size).toBe(1)
      budgetGate.resolve()
      await first.done
      expect(first.state.error).toBeUndefined()
    } finally {
      budgetGate.resolve()
      await Promise.all(pending.map(download => download.done))
    }
  })

  it.each(process.platform === 'win32' ? ['相对与绝对', 'Windows 大小写'] : ['相对与绝对'])('T10：%s 归为同一键，不同路径可同时进入', async label => {
    const filepath = join(workspace, 'Target.bin')
    const equivalent = label === 'Windows 大小写' ? filepath.toUpperCase() : relative(process.cwd(), filepath)
    const release = gate()
    const entered: string[] = []
    clientSeams.attempt = async context => {
      entered.push(context.filepath ?? '')
      await release.promise
      return { filepath: context.filepath ?? '', totalBytes: 1 }
    }
    const first = start(clientAt(filepath))
    try {
      await vi.waitFor(() => expect(entered).toHaveLength(1))
      const collision = start(clientAt(equivalent))
      await vi.waitFor(() => expect(collision.state.settled || entered.length > 1).toBe(true))
      expect(collision.state.error).toMatchObject({ code: 'KKK_DOWNLOAD_PATH_BUSY' })
      expect(activePaths()?.has(pathKey(filepath))).toBe(true)
      const different = start(clientAt(join(workspace, 'different.bin')))
      await vi.waitFor(() => expect(entered).toHaveLength(2))
      expect(different.state.settled).toBe(false)
      expect(activePaths()?.size).toBe(2)
      expect(clientSeams.slotCalls).toHaveLength(2)
    } finally {
      release.resolve()
      await Promise.all(pending.map(download => download.done))
      expect(first.state.error).toBeUndefined()
    }
  })

  it('T12/T14：活动表经过 disposer 与模块换代仍互斥，旧任务结束后新代才能获取', async () => {
    const filepath = join(workspace, 'generation.bin')
    const release = gate()
    let entered = 0
    clientSeams.attempt = async context => {
      entered++
      await release.promise
      return { filepath: context.filepath ?? '', totalBytes: 1 }
    }
    const first = start(clientAt(filepath))
    try {
      await vi.waitFor(() => expect(entered).toBe(1))
      const table = activePaths()
      expect(table?.size).toBe(1)
      const disposeOld = currentDisposer()
      await disposeOld()
      expect(activePaths()).toBe(table)
      expect(table?.size).toBe(1)
      vi.resetModules()
      const { Networks: NextNetworks } = await import('../../src/module/utils/Network/client')
      const nextClient = clientAt(filepath, NextNetworks)
      const collision = start(nextClient)
      await vi.waitFor(() => expect(collision.state.settled || entered > 1).toBe(true))
      expect(collision.state.error).toMatchObject({ code: 'KKK_DOWNLOAD_PATH_BUSY' })
      expect(clientSeams.slotCalls).toHaveLength(1)
      expect(table?.size).toBe(1)
      release.resolve()
      await first.done
      expect(table?.size).toBe(0)
      const next = start(nextClient)
      await next.done
      expect(next.state.error).toBeUndefined()
      expect(entered).toBe(2)
      expect(activePaths()?.size).toBe(0)
    } finally {
      release.resolve()
      await Promise.all(pending.map(download => download.done))
    }
  })

  it('T13：空表回收后两代重读当前表，迟到旧 disposer 与重复收场不能删新 owner', async () => {
    const filepath = join(workspace, 'recycled.bin')
    clientSeams.attempt = async context => ({ filepath: context.filepath ?? '', totalBytes: 1 })
    const oldClient = clientAt(filepath)
    const initial = start(oldClient)
    await initial.done
    expect(initial.state.error).toBeUndefined()
    const retired = activePaths()
    const disposeOld = currentDisposer()
    expect(retired?.size).toBe(0)
    await disposeOld()
    expect(activePaths()).toBeUndefined()
    vi.resetModules()
    const { Networks: NextNetworks } = await import('../../src/module/utils/Network/client')
    const nextClient = clientAt(filepath, NextNetworks)
    const oldGate = gate()
    let entered = 0
    clientSeams.attempt = async context => {
      entered++
      await oldGate.promise
      return { filepath: context.filepath ?? '', totalBytes: 1 }
    }
    const oldTask = start(oldClient)
    try {
      await vi.waitFor(() => expect(entered).toBe(1))
      const current = activePaths()
      expect(current).not.toBe(retired)
      const collision = start(nextClient)
      await vi.waitFor(() => expect(collision.state.settled || entered > 1).toBe(true))
      expect(collision.state.error).toMatchObject({ code: 'KKK_DOWNLOAD_PATH_BUSY' })
      await disposeOld()
      expect(activePaths()).toBe(current)
      expect(current?.size).toBe(1)
      oldGate.resolve()
      await oldTask.done
      expect(current?.size).toBe(0)
      const nextGate = gate()
      clientSeams.attempt = async context => {
        entered++
        await nextGate.promise
        return { filepath: context.filepath ?? '', totalBytes: 1 }
      }
      const nextTask = start(nextClient)
      try {
        await vi.waitFor(() => expect(entered).toBe(2))
        const owner = current?.get(pathKey(filepath))
        expect(owner).toBeDefined()
        oldGate.resolve()
        await initial.done
        await oldTask.done
        await disposeOld()
        expect(activePaths()).toBe(current)
        expect(current?.get(pathKey(filepath))).toBe(owner)
        const refused = start(oldClient)
        await vi.waitFor(() => expect(refused.state.settled || entered > 2).toBe(true))
        expect(refused.state.error).toMatchObject({ code: 'KKK_DOWNLOAD_PATH_BUSY' })
        expect(current?.size).toBe(1)
      } finally {
        nextGate.resolve()
        await nextTask.done
      }
      expect(current?.size).toBe(0)
      await currentDisposer()()
      expect(activePaths()).toBeUndefined()
    } finally {
      oldGate.resolve()
      for (const release of releases) release()
      await Promise.all(pending.map(download => download.done))
    }
  })

  it.each(['成功', '失败'] as const)('T14：无效路径不占用，正常任务%s后释放，后来者可再次申请', async ending => {
    const failure = new Error('受控失败')
    const filepath = join(workspace, 'release.bin')
    let fail = ending === '失败'
    clientSeams.attempt = async context => {
      expect(activePaths()?.size).toBe(1)
      if (fail) throw failure
      return { filepath: context.filepath ?? '', totalBytes: 1 }
    }
    const invalid = start(clientAt(''))
    await invalid.done
    expect(invalid.state.error).toBeInstanceOf(TypeError)
    expect(invalid.state.error).toMatchObject({ message: '下载文件路径不能为空' })
    expect(clientSeams.slotCalls).toEqual([])
    expect(activePaths()?.size ?? 0).toBe(0)
    const first = start(clientAt(filepath))
    await first.done
    expect(first.state.error).toBe(ending === '失败' ? failure : undefined)
    expect(activePaths()?.size).toBe(0)
    fail = false
    const next = start(clientAt(filepath))
    await next.done
    expect(next.state.error).toBeUndefined()
    expect(activePaths()?.size).toBe(0)
    expect(clientSeams.slotCalls).toHaveLength(2)
  })

  it.each(['error', 'abort', 'retry'] as const)('T11/T13/§8.3：真实外部 Promise 的 %s 必须等 close，迟到 close 不删新代 owner', async mode => {
    const filepath = join(workspace, 'external.bin')
    const newBytes = Buffer.alloc(600 * 1024, 0xB2)
    writeFileSync(filepath, Buffer.alloc(400 * 1024, 0xA1))
    clientSeams.tool = 'curl'
    clientSeams.upload = { downloadExternalMinSize: 0.1, downloadSlowRestart: false }
    const controller = new AbortController()
    const firstError = new AxiosError('受控子进程失败', 'EIO')
    const client = new RealNetworks({
      url: VIDEO.video_url, filepath, downloadBucket: 'identity', maxRetries: mode === 'retry' ? 1 : 0, signal: controller.signal
    })
    clients.push(client)
    const requests: unknown[] = []
    const intervals = vi.spyOn(globalThis, 'setInterval')
    const cleared = vi.spyOn(globalThis, 'clearInterval')
    const adapter: AxiosAdapter = async config => {
      requests.push(config.headers.get('Range'))
      return {
        config,
        status: 206,
        statusText: 'Partial Content',
        headers: { 'content-range': `bytes 0-0/${newBytes.length}` },
        data: Readable.from([Buffer.alloc(1)])
      }
    }
    client.axiosInstance.defaults.adapter = adapter
    const children: Array<EventEmitter & { stderr: Readable, kill: ReturnType<typeof vi.fn>, args: string[] }> = []
    let draining = false
    let holdNext = false
    let bytesAtSpawn: Buffer | undefined
    clientSeams.spawn.mockImplementation((_command: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        stderr: new Readable({ read () {} }),
        kill: vi.fn(() => true),
        args
      })
      children.push(child)
      bytesAtSpawn = readFileSync(filepath)
      if (draining || (children.length > 1 && !holdNext)) {
        writeFileSync(filepath, newBytes)
        queueMicrotask(() => child.emit('close', 0))
      }
      return child
    })
    releases.push(() => {
      draining = true
      for (const child of children) child.emit('close', 1)
    })
    const first = start(client)
    try {
      await vi.waitFor(() => expect(children[0]?.listenerCount('close')).toBe(1))
      const child = children[0]
      if (!child) throw new Error('未取得受控子进程')
      writeFileSync(filepath, newBytes.subarray(0, 400 * 1024))
      if (mode === 'abort') {
        controller.abort(firstError)
        expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
      } else {
        child.emit('error', firstError)
      }
      const contender = clientAt(filepath)
      contender.axiosInstance.defaults.adapter = adapter
      const collision = start(contender)
      await vi.waitFor(() => expect(collision.state.settled || children.length > 1).toBe(true))
      expect(collision.state.error).toMatchObject({ code: 'KKK_DOWNLOAD_PATH_BUSY' })
      expect(first.state.settled).toBe(false)
      expect(children).toHaveLength(1)
      expect(requests).toHaveLength(1)
      expect(clientSeams.slotCalls).toHaveLength(1)
      expect(activePaths()?.size).toBe(1)
      expect(bytesAtSpawn).toEqual(Buffer.alloc(0))
      child.emit('close', 7)
      await first.done
      expect(first.state.error).toBe(mode === 'retry' ? undefined : firstError)
      expect(children).toHaveLength(mode === 'retry' ? 2 : 1)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      expect(activePaths()?.size).toBe(0)
      await currentDisposer()()
      expect(activePaths()).toBeUndefined()
      vi.resetModules()
      const { Networks: NextNetworks } = await import('../../src/module/utils/Network/client')
      const nextClient = clientAt(filepath, NextNetworks)
      nextClient.axiosInstance.defaults.adapter = adapter
      holdNext = true
      const next = start(nextClient, 2)
      const nextIndex = mode === 'retry' ? 2 : 1
      try {
        await vi.waitFor(() => expect(children[nextIndex]?.listenerCount('close')).toBe(1))
        expect(bytesAtSpawn).toEqual(Buffer.alloc(0))
        expect(children[nextIndex]?.args).not.toContain('--continue-at')
        const table = activePaths()
        const owner = table?.get(pathKey(filepath))
        expect(owner).toBeDefined()
        child.emit('close', 0)
        await first.done
        expect(table?.get(pathKey(filepath))).toBe(owner)
        const countBeforeRefusal = children.length
        const refused = start(clientAt(filepath))
        await vi.waitFor(() => expect(refused.state.settled || children.length > countBeforeRefusal).toBe(true))
        expect(refused.state.error).toMatchObject({ code: 'KKK_DOWNLOAD_PATH_BUSY' })
        expect(next.state.settled).toBe(false)
        writeFileSync(filepath, newBytes)
        children[nextIndex]?.emit('close', 0)
        await next.done
        expect(next.state.error).toBeUndefined()
        expect(readFileSync(filepath)).toEqual(newBytes)
        expect(activePaths()?.size).toBe(0)
        for (const interval of intervals.mock.results) expect(cleared).toHaveBeenCalledWith(interval.value)
      } finally {
        draining = true
        for (const closingChild of children) closingChild.emit('close', 1)
        await next.done
      }
    } finally {
      draining = true
      for (const child of children) {
        child.emit('close', 1)
        child.stderr.destroy()
      }
      await Promise.all(pending.map(download => download.done))
    }
  })

  it.each(['error', 'abort'] as const)('T7/T11：内建 %s 的真实 writer 未 close 时路径继续占用', async mode => {
    const filepath = join(workspace, 'builtin-close.bin')
    const controller = new AbortController()
    const firstError = new AxiosError('受控流失败', 'EIO')
    const client = new RealNetworks({
      url: VIDEO.video_url, filepath, downloadBucket: 'identity', maxRetries: 0, signal: controller.signal
    })
    clients.push(client)
    const source = new Readable({ read () {} })
    const newBytes = Buffer.alloc(600 * 1024, 0xB2)
    const close = gate()
    const create = fs.createWriteStream
    const writerClosures: Promise<void>[] = []
    let writer: fs.WriteStream | undefined
    let closing = false
    vi.spyOn(fs, 'createWriteStream').mockImplementation((filename, options) => {
      const stream = create(filename, options)
      writerClosures.push(new Promise<void>(resolve => stream.once('close', resolve)))
      if (!writer) {
        writer = stream
        const destroy = stream._destroy
        stream._destroy = (error, callback) => {
          closing = true
          if (error) stream.emit('error', error)
          close.promise.then(() => destroy.call(stream, error, callback)).catch(callback)
        }
      }
      return stream
    })
    let requests = 0
    const adapter: AxiosAdapter = async config => {
      requests++
      if (requests === 1) {
        const abort = (): void => { source.destroy(firstError) }
        config.signal?.addEventListener?.('abort', abort)
        source.once('close', () => config.signal?.removeEventListener?.('abort', abort))
      }
      return {
        config,
        status: 200,
        statusText: 'OK',
        headers: { 'content-length': String(newBytes.length) },
        data: requests === 1 ? source : Readable.from([newBytes])
      }
    }
    client.axiosInstance.defaults.adapter = adapter
    const first = start(client)
    try {
      await vi.waitFor(() => expect(writer).toBeDefined())
      source.push(newBytes.subarray(0, 1024))
      await vi.waitFor(() => expect(writer?.bytesWritten).toBe(1024))
      if (mode === 'abort') controller.abort(firstError)
      else source.destroy(firstError)
      await vi.waitFor(() => expect(closing).toBe(true))
      const nextClient = clientAt(filepath)
      nextClient.axiosInstance.defaults.adapter = adapter
      const collision = start(nextClient)
      await collision.done
      expect(collision.state.error).toMatchObject({ code: 'KKK_DOWNLOAD_PATH_BUSY' })
      expect(first.state.settled).toBe(false)
      expect(writer?.closed).toBe(false)
      expect(requests).toBe(1)
      expect(activePaths()?.size).toBe(1)
      close.resolve()
      await first.done
      expect(first.state.error).toBe(firstError)
      expect(writer?.closed).toBe(true)
      expect(activePaths()?.size).toBe(0)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      const next = start(nextClient, 2)
      await next.done
      expect(next.state.error).toBeUndefined()
      expect(readFileSync(filepath)).toEqual(newBytes)
      expect(activePaths()?.size).toBe(0)
    } finally {
      close.resolve()
      source.destroy()
      await Promise.all(pending.map(download => download.done))
      await Promise.all(writerClosures)
    }
  })
})
