import { EventEmitter } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface Response extends Record<string, unknown> {
  retcode: number
  data?: Record<string, unknown>
}

interface Request {
  action: string
  params: Record<string, unknown>
  echo: string
}

class Socket extends EventEmitter {
  readyState = 1
  sendMsg = vi.fn<(request: Request) => void>()
  terminate = vi.fn(() => {
    this.readyState = 3
    this.emit('close')
  })
}

const videoParams = { group_id: 100, message: [{ type: 'video', data: { file: 'file:///video.mp4' } }] }
const fileParams = { group_id: 100, file: 'file:///video.mp4', name: 'video.mp4' }
const sockets: Socket[] = []
const disposers: Array<() => void> = []
let host: EventEmitter & { makeError: typeof makeError }
let bridge: typeof import('@/runtime/onebot-video')
let hostEcho = 0

const makeError = (message: string, request: Request, extra?: Record<string, unknown>) => Object.assign(
  new Error(message), { request, ...extra }
)

const createBot = (name = 'OneBotv11', echo = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>()) => {
  const socket = new Socket()
  sockets.push(socket)
  const adapter = { name, id: 'QQ', echo }
  const originalCalls: Array<{ receiver: unknown, args: unknown[] }> = []
  // 替身只保留 H01 的协议结果、echo 与 60 秒断连，观察点是实际 socket 发送。
  const original = function (this: unknown, ...args: [string, Record<string, unknown>?]): Promise<Response> {
    originalCalls.push({ receiver: this, args })
    const [action, params = {}] = args
    const request = { action, params, echo: `host-${++hostEcho}` }
    socket.sendMsg(request)
    const pending = Promise.withResolvers<Response>()
    echo.set(request.echo, pending)
    const timer = setTimeout(() => {
      pending.reject(makeError('请求超时', request, { timeout: 60_000 }))
      socket.terminate()
    }, 60_000)
    return pending.promise.then(response => {
      if (response.retcode !== 0 && response.retcode !== 1) {
        throw makeError(String(response.msg || response.wording), request, { error: response })
      }
      const data = response.data
      return data ? new Proxy(response, { get: (target, prop) => Reflect.get(data, prop) ?? Reflect.get(target, prop) }) : response
    }).finally(() => {
      clearTimeout(timer)
      echo.delete(request.echo)
    })
  }
  const bot = { adapter, ws: socket, sendApi: original }
  const respond = (response: Response, index = socket.sendMsg.mock.calls.length - 1) => {
    const request = socket.sendMsg.mock.calls[index]?.[0]
    if (!request) throw new Error('没有实际请求')
    echo.get(request.echo)?.resolve(response)
    return request
  }
  return { bot, socket, echo, original, originalCalls, respond }
}

const install = () => {
  const dispose = bridge.installOneBotVideoBridge()
  disposers.push(dispose)
  return dispose
}

const sendVideo = (sample: ReturnType<typeof createBot>, params: Record<string, unknown> = videoParams) => bridge.withOneBotVideoScope(
  sample.bot, 'video', () => sample.bot.sendApi('send_msg', params)
)

beforeEach(async () => {
  vi.useFakeTimers()
  host = Object.assign(new EventEmitter(), { makeError })
  vi.stubGlobal('Bot', host)
  const loaded = await import('@/runtime/onebot-video').catch(() => undefined)
  expect(loaded, '视频桥必须提供已冻结的公开接口').toBeDefined()
  if (!loaded) throw new Error('视频桥接口不存在')
  bridge = loaded
})

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose()
  for (const socket of sockets.splice(0)) socket.emit('close')
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('OneBot 视频定向等待', () => {
  it.each(['group', 'private'])('%s 视频超过 60 秒仍等待响应，响应后释放本 echo 和 close 监听', async kind => {
    const sample = createBot()
    const params = kind === 'group' ? videoParams : { user_id: 100, message: videoParams.message }
    Object.assign(host, { 1: sample.bot })
    install()
    let settled = false
    const sending = sendVideo(sample, params).finally(() => { settled = true })
    expect(sample.socket.sendMsg).toHaveBeenCalledTimes(1)
    expect(sample.originalCalls).toHaveLength(0)
    expect(sample.echo.size).toBe(1)
    expect(sample.socket.listenerCount('close')).toBe(1)
    await vi.advanceTimersByTimeAsync(60_001)
    expect(settled).toBe(false)
    expect(sample.socket.terminate).not.toHaveBeenCalled()
    sample.respond({ retcode: 0, data: { message_id: 20 } })
    expect((await sending).message_id).toBe(20)
    expect(sample.echo.size).toBe(0)
    expect(sample.socket.listenerCount('close')).toBe(0)
  })

  it.each([0, 1])('retcode %s 接受且保留 data 优先的 Proxy 语义', async retcode => {
    const sample = createBot()
    install()
    const sending = sendVideo(sample)
    sample.respond({ retcode, wording: '外层', data: { message_id: 30, retcode: 9, wording: null } })
    const result = await sending
    expect(result.message_id).toBe(30)
    expect(result.retcode).toBe(9)
    expect(result.wording).toBe('外层')
    expect(sample.echo.size).toBe(0)
  })

  it('没有 data 时保留协议响应对象', async () => {
    const sample = createBot()
    const sending = sendVideo(sample)
    const response = { retcode: 1, status: 'async' }
    sample.respond(response)
    await expect(sending).resolves.toBe(response)
  })

  it('协议错误经 Bot.makeError 保留 request 和原响应', async () => {
    const sample = createBot()
    const sending = sendVideo(sample)
    const rejected = expect(sending).rejects.toMatchObject({ message: '拒绝发送', error: { retcode: 100 }, request: { action: 'send_msg', params: videoParams } })
    sample.respond({ retcode: 100, wording: '拒绝发送' })
    await rejected
    expect(sample.echo.size).toBe(0)
    expect(sample.socket.listenerCount('close')).toBe(0)
  })

  it.each([0, 2, 3])('非 OPEN 状态 %s 在发送前拒绝且零协议副作用', async readyState => {
    const sample = createBot()
    sample.socket.readyState = readyState
    await expect(sendVideo(sample)).rejects.toMatchObject({ request: { action: 'send_msg', params: videoParams } })
    expect(sample.socket.sendMsg).not.toHaveBeenCalled()
    expect(sample.originalCalls).toHaveLength(0)
    expect(sample.echo.size).toBe(0)
    expect(sample.socket.listenerCount('close')).toBe(0)
  })

  it('同步发送抛错原样拒绝并清理协议状态', async () => {
    const sample = createBot()
    const error = new Error('socket 写入失败')
    sample.socket.sendMsg.mockImplementation(() => { throw error })
    await expect(sendVideo(sample)).rejects.toBe(error)
    expect(sample.echo.size).toBe(0)
    expect(sample.socket.listenerCount('close')).toBe(0)
    expect(sample.socket.terminate).not.toHaveBeenCalled()
  })

  it('close 拒绝等待，重复 close 与迟到响应不改变结果', async () => {
    const sample = createBot()
    const sending = sendVideo(sample)
    const request = sample.socket.sendMsg.mock.calls[0]?.[0]
    if (!request) throw new Error('没有实际请求')
    const resolver = sample.echo.get(request.echo)
    const settled = vi.fn()
    sending.then(settled, settled)
    sample.socket.emit('close')
    sample.socket.emit('close')
    resolver?.resolve({ retcode: 0, data: { message_id: 30 } })
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toHaveBeenCalledTimes(1)
    const rejected = expect(sending).rejects.toMatchObject({ request })
    await rejected
    expect(sample.echo.size).toBe(0)
    expect(sample.socket.listenerCount('close')).toBe(0)
  })

  it('响应后 close 不覆盖成功且不删除其他请求的监听', async () => {
    const sample = createBot()
    const otherClose = vi.fn()
    sample.socket.on('close', otherClose)
    const sending = sendVideo(sample)
    sample.respond({ retcode: 0, data: { message_id: 31 } })
    sample.socket.emit('close')
    expect((await sending).message_id).toBe(31)
    expect(otherClose).toHaveBeenCalledTimes(1)
    expect(sample.socket.listeners('close')).toEqual([otherClose])
  })

  it.each(['upload_group_file', 'upload_private_file'])('视频文件 scope 定向处理 %s', async action => {
    const sample = createBot()
    const params = action === 'upload_group_file' ? fileParams : { user_id: 100, file: 'file:///video.mp4', name: 'video.mp4' }
    let settled = false
    const sending = bridge.withOneBotVideoScope(sample.bot, 'video-file', () => sample.bot.sendApi(action, params))
      .finally(() => { settled = true })
    expect(sample.originalCalls).toHaveLength(0)
    expect(sample.socket.sendMsg).toHaveBeenCalledWith({ action, params, echo: expect.any(String) })
    await vi.advanceTimersByTimeAsync(60_001)
    expect(settled).toBe(false)
    expect(sample.socket.terminate).not.toHaveBeenCalled()
    sample.respond({ retcode: 0, data: { file_id: 'file-1' } })
    expect((await sending).file_id).toBe('file-1')
    expect(sample.echo.size).toBe(0)
  })

  it('同一适配器的两个视频请求使用独立 echo 并分别收尾', async () => {
    const first = createBot()
    const second = createBot('OneBotv11', first.echo)
    const sendingFirst = sendVideo(first)
    const sendingSecond = sendVideo(second)
    const firstEcho = first.socket.sendMsg.mock.calls[0]?.[0].echo
    const secondEcho = second.socket.sendMsg.mock.calls[0]?.[0].echo
    expect(firstEcho).toMatch(/^[0-9a-f-]{36}$/)
    expect(secondEcho).not.toBe(firstEcho)
    expect(first.echo.size).toBe(2)
    first.respond({ retcode: 0 })
    await sendingFirst
    expect(first.echo.size).toBe(1)
    second.respond({ retcode: 1 })
    await sendingSecond
    expect(first.echo.size).toBe(0)
  })
})

describe('scope 与已核 API 必须同时命中', () => {
  it.each([
    ['send_msg', { group_id: 100, message: [{ type: 'text', data: { text: '普通提示' } }] }, 'video'],
    ['upload_group_file', fileParams, 'video'],
    ['upload_private_file', { user_id: 100, file: 'file:///document.txt' }, 'video'],
    ['send_guild_channel_msg', { guild_id: 10, channel_id: 20, message: videoParams.message }, 'video'],
    ['send_msg', { guild_id: 10, channel_id: 20, message: videoParams.message }, 'video'],
    ['get_status', {}, 'video'],
    ['send_msg', videoParams, 'video-file']
  ] as const)('%s 的非视频请求透传原 this 和参数', async (action, params, kind) => {
    const sample = createBot()
    const sending = bridge.withOneBotVideoScope(sample.bot, kind, () => sample.bot.sendApi(action, params))
    expect(sample.originalCalls).toEqual([{ receiver: sample.bot, args: [action, params] }])
    expect(sample.socket.sendMsg).toHaveBeenCalledTimes(1)
    expect(sample.socket.sendMsg.mock.calls[0]?.[0].echo).toMatch(/^host-/)
    expect(sample.socket.listenerCount('close')).toBe(0)
    sample.respond({ retcode: 0 })
    await sending
  })

  it('只有 API、没有 scope 的视频和普通文件均保留原函数', async () => {
    const sample = createBot()
    Object.assign(host, { 1: sample.bot })
    install()
    const video = sample.bot.sendApi('send_msg', videoParams)
    sample.respond({ retcode: 0 })
    await video
    const file = sample.bot.sendApi('upload_group_file', fileParams)
    sample.respond({ retcode: 0 })
    await file
    expect(sample.originalCalls).toHaveLength(2)
    expect(sample.socket.sendMsg).toHaveBeenCalledTimes(2)
  })

  it('其他 Bot 的视频不借用本次 scope', async () => {
    const first = createBot()
    const second = createBot()
    Object.assign(host, { 1: first.bot, 2: second.bot })
    install()
    const sending = bridge.withOneBotVideoScope(first.bot, 'video', () => second.bot.sendApi('send_msg', videoParams))
    expect(second.originalCalls).toEqual([{ receiver: second.bot, args: ['send_msg', videoParams] }])
    expect(first.socket.sendMsg).not.toHaveBeenCalled()
    second.respond({ retcode: 0 })
    await sending
  })

  it.each(['OneBotv12', 'QQBot', 'icqq'])('未核协议 %s 即使 adapter.id 为 QQ 也不包装', async name => {
    const sample = createBot(name)
    Object.assign(host, { 1: sample.bot })
    install()
    expect(sample.bot.sendApi).toBe(sample.original)
    const sending = sendVideo(sample)
    expect(sample.originalCalls).toHaveLength(1)
    sample.respond({ retcode: 0 })
    await sending
  })

  it('缺必要 socket 能力的目标直接执行 operation', async () => {
    const operation = vi.fn(() => 42)
    const target = { adapter: { name: 'OneBotv11', echo: new Map() }, ws: { readyState: 1 }, sendApi: vi.fn() }
    await expect(bridge.withOneBotVideoScope(target, 'video', operation)).resolves.toBe(42)
    expect(operation).toHaveBeenCalledTimes(1)
    expect(target.sendApi).not.toHaveBeenCalled()
  })

  it('scope 结束后继承的异步上下文不再豁免新请求', async () => {
    const sample = createBot()
    Object.assign(host, { 1: sample.bot })
    install()
    const later = Promise.withResolvers<void>()
    let sending: Promise<Response> | undefined
    await bridge.withOneBotVideoScope(sample.bot, 'video', () => {
      later.promise.then(() => { sending = sample.bot.sendApi('send_msg', videoParams) })
    })
    later.resolve()
    await vi.waitFor(() => { expect(sample.socket.sendMsg).toHaveBeenCalledTimes(1) })
    expect(sample.originalCalls).toHaveLength(1)
    sample.respond({ retcode: 0 })
    await sending
  })

  it('scope 绑定的 socket 被替换后不能豁免另一个连接', async () => {
    const sample = createBot()
    const replacement = new Socket()
    const sending = bridge.withOneBotVideoScope(sample.bot, 'video', () => {
      sample.bot.ws = replacement
      return sample.bot.sendApi('send_msg', videoParams)
    })
    expect(sample.originalCalls).toHaveLength(1)
    expect(replacement.sendMsg).not.toHaveBeenCalled()
    sample.respond({ retcode: 0 })
    await sending
  })
})

describe('跨代挂接与独立请求收尾', () => {
  it('安装扫描现有实例，connect 挂新实例，多次安装不叠包装', async () => {
    const first = createBot()
    Object.assign(host, { 1: first.bot })
    const disposeFirst = install()
    const wrapper = first.bot.sendApi
    const disposeSecond = install()
    expect(first.bot.sendApi).toBe(wrapper)
    const second = createBot()
    Object.assign(host, { 2: second.bot })
    host.emit('connect', { bot: second.bot })
    expect(second.bot.sendApi).not.toBe(second.original)
    const sending = sendVideo(second)
    expect(second.originalCalls).toHaveLength(0)
    second.respond({ retcode: 0 })
    await sending
    disposeFirst()
    expect(first.bot.sendApi).toBe(wrapper)
    disposeSecond()
    expect(first.bot.sendApi).toBe(first.original)
    expect(second.bot.sendApi).toBe(second.original)
    expect(host.listenerCount('connect')).toBe(0)
  })

  it('disposer 不撤有旧 scope 的包装，旧 echo 独立收尾后恢复', async () => {
    const sample = createBot()
    Object.assign(host, { 1: sample.bot })
    const dispose = install()
    const sending = sendVideo(sample)
    const wrapper = sample.bot.sendApi
    dispose()
    expect(sample.bot.sendApi).toBe(wrapper)
    expect(sample.echo.size).toBe(1)
    expect(host.listenerCount('connect')).toBe(0)
    sample.respond({ retcode: 0 })
    await sending
    expect(sample.echo.size).toBe(0)
    expect(sample.bot.sendApi).toBe(sample.original)
  })

  it('旧代下载 pending 时 disposer，晚开始的发送自行恢复包装', async () => {
    const sample = createBot()
    Object.assign(host, { 1: sample.bot })
    const oldScope = bridge.withOneBotVideoScope
    const dispose = install()
    const downloaded = Promise.withResolvers<void>()
    const task = downloaded.promise.then(() => oldScope(sample.bot, 'video', () => sample.bot.sendApi('send_msg', videoParams)))
    dispose()
    expect(sample.bot.sendApi).toBe(sample.original)
    downloaded.resolve()
    await vi.waitFor(() => { expect(sample.socket.sendMsg).toHaveBeenCalledTimes(1) })
    expect(sample.originalCalls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_001)
    expect(sample.socket.terminate).not.toHaveBeenCalled()
    sample.respond({ retcode: 0 })
    await task
    expect(sample.bot.sendApi).toBe(sample.original)
  })

  it('模块重载复用 live scope，旧请求与新入口同一包装收口', async () => {
    const sample = createBot()
    Object.assign(host, { 1: sample.bot })
    const dispose = install()
    const ready = Promise.withResolvers<void>()
    const sending = bridge.withOneBotVideoScope(sample.bot, 'video', async () => {
      await ready.promise
      return sample.bot.sendApi('send_msg', videoParams)
    })
    const wrapper = sample.bot.sendApi
    dispose()
    vi.resetModules()
    bridge = await import('@/runtime/onebot-video')
    install()
    expect(sample.bot.sendApi).toBe(wrapper)
    ready.resolve()
    await vi.waitFor(() => { expect(sample.socket.sendMsg).toHaveBeenCalledTimes(1) })
    expect(sample.originalCalls).toHaveLength(0)
    sample.respond({ retcode: 0 })
    await sending
    expect(sample.echo.size).toBe(0)
  })

  it('disposer 不覆盖其他插件后装的函数', () => {
    const sample = createBot()
    Object.assign(host, { 1: sample.bot })
    const dispose = install()
    const wrapper = sample.bot.sendApi
    const other = function (this: unknown, ...args: Parameters<typeof wrapper>) { return wrapper.apply(this, args) }
    sample.bot.sendApi = other
    dispose()
    expect(sample.bot.sendApi).toBe(other)
  })

  it('其他 API 保留 60 秒断连，视频随同 socket 的 close 拒绝', async () => {
    const sample = createBot()
    Object.assign(host, { 1: sample.bot })
    install()
    const video = sendVideo(sample)
    const videoRejected = expect(video).rejects.toMatchObject({ request: { action: 'send_msg' } })
    const other = sample.bot.sendApi('get_status', {})
    const otherRejected = expect(other).rejects.toMatchObject({ timeout: 60_000, request: { action: 'get_status' } })
    expect(sample.originalCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60_000)
    await videoRejected
    await otherRejected
    expect(sample.socket.terminate).toHaveBeenCalledTimes(1)
    expect(sample.socket.sendMsg).toHaveBeenCalledTimes(2)
    expect(sample.echo.size).toBe(0)
    expect(sample.socket.listenerCount('close')).toBe(0)
  })
})
