import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { BaseEvent } from '../../src/module/utils/primitives/types'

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
  default: { app: { removeCache: false }, upload: {}, request: {} },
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

    await expect(client.downloadStream(() => {})).rejects.toBe(reason)

    expect(adapter).not.toHaveBeenCalled()
  })
})
