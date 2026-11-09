/**
 * `stopPluginServer` 的换代收口。
 *
 * `server.close()` 的回调要等既有连接全部断开才触发，而本服务的 SSE 路由
 * （`createVideoEvents`）刻意永不 `res.end()`。回调因此可能永远不来，而
 * `runDisposers` 是串行 await、逆序、无超时 —— 卡在这一条会让登记得更早的
 * 副作用全都撤不掉，`#kkk重载` 整个挂死。
 */
import type { Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn()
} as unknown as typeof logger

vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    amagi: { cookies: {} },
    cookies: {},
    app: {}
  }
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    validateVideoRequest: () => null,
    getVideoPreview: () => undefined,
    markVideoPreviewRemoved: () => {}
  }
}))

/**
 * `close` 回调受控的 server 替身。
 *
 * 不起真 server：这里要证的是「回调不来也得放手」，真 socket 恰恰做不到
 * 可靠地永久挂住（Node 会自己收空闲的 keep-alive 连接）。
 * @param autoClose true 时 `close` 立刻回调；false 时永不回调
 * @returns 替身及其调用计数
 */
const createFakeServer = (autoClose: boolean) => {
  const listeners = new Map<string, (error: Error) => void>()
  const fake = {
    listening: false,
    address: vi.fn<() => { port: number } | string | null>(() => null),
    listeners,
    close: vi.fn((callback?: () => void) => {
      if (autoClose) callback?.()
      return fake
    }),
    closeAllConnections: vi.fn(),
    on: vi.fn((event: string, listener: (error: Error) => void) => {
      listeners.set(event, listener)
      return fake
    })
  }
  return fake
}

let serverModule: typeof import('../../src/module/server/index')
let listenSpy: ReturnType<typeof vi.spyOn> | null = null

/**
 * 让 `startPluginServer` 把替身当成 `listen` 的产物收进模块级的 `serverInstance`。
 *
 * 只能经 `startPluginServer` 进去 —— 那个变量不导出。挡掉 `express.application.listen`
 * 比自己 new 一个 express app 省事，且顺带证明了没有真去 listen 端口。
 * express 只能在这里动态取：`vi.resetModules()` 之后被测模块 import 到的是新的 express
 * 实例，顶层 import 那份的 `application` 原型跟它不是同一个对象，spy 会脱靶。
 * @param fake `createFakeServer` 的产物
 * @param capture 需要核延迟 listen 回调时收下它；不传时保持原替身路径
 * @returns `startPluginServer` 交回的实例
 */
const startWithFake = async (
  fake: ReturnType<typeof createFakeServer>,
  capture?: (callback: unknown) => void
): Promise<Server> => {
  const express = (await import('express')).default
  // 复用同一个 spy：重开那条用例要数总共 listen 了几次
  listenSpy ??= vi.spyOn(express.application, 'listen')
  if (capture) {
    listenSpy.mockImplementation((_port: unknown, callback: unknown) => {
      capture(callback)
      return fake as unknown as Server
    })
  } else {
    listenSpy.mockReturnValue(fake as unknown as Server)
  }
  // amagiRoutes 必须注入：默认那条 require('@ikenxuan/amagi') 在 vitest 下会解析到
  // 包里不存在的 src/index.ts（development 条件），createPluginServer 直接抛
  return serverModule.startPluginServer({
    amagiRoutes: {
      createBilibiliRoutes: () => express.Router(),
      createDouyinRoutes: () => express.Router(),
      createKuaishouRoutes: () => express.Router(),
      createXiaohongshuRoutes: () => express.Router()
    },
    port: 0
  })
}

beforeEach(async () => {
  vi.clearAllMocks()
  vi.resetModules()
  serverModule = await import('../../src/module/server/index')
})

afterEach(async () => {
  listenSpy?.mockRestore()
  listenSpy = null
  // 别把这一代的 serverInstance 留给下个用例：它会让「没起服务」那条用例假绿
  await serverModule.stopPluginServer(0)
})

describe('stopPluginServer', () => {
  it('没起服务时是空操作，不会为了关服务先把服务起起来', async () => {
    const express = (await import('express')).default
    const spy = vi.spyOn(express.application, 'listen')

    await expect(serverModule.stopPluginServer()).resolves.toBe(false)

    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('掐掉既有连接后等到 close 回调才返回 true', async () => {
    const fake = createFakeServer(true)
    await startWithFake(fake)

    await expect(serverModule.stopPluginServer()).resolves.toBe(true)

    expect(fake.closeAllConnections).toHaveBeenCalledTimes(1)
    expect(fake.close).toHaveBeenCalledTimes(1)
  })

  it('close 回调永不触发时，超时后仍然放手返回', async () => {
    const fake = createFakeServer(false)
    await startWithFake(fake)

    // 真实时钟 + 极小超时：假时钟要靠「让 N 拍」推进，跟全套一起跑必偶发翻红
    await expect(serverModule.stopPluginServer(10)).resolves.toBe(true)

    expect(fake.closeAllConnections).toHaveBeenCalledTimes(1)
  })

  it('撤销两次不会对同一个 server 二次 close()', async () => {
    const fake = createFakeServer(true)
    await startWithFake(fake)

    await serverModule.stopPluginServer()
    await expect(serverModule.stopPluginServer()).resolves.toBe(false)

    expect(fake.close).toHaveBeenCalledTimes(1)
  })

  it('停掉之后 startPluginServer 会重新 listen，而不是交还已关的实例', async () => {
    const first = createFakeServer(true)
    await startWithFake(first)
    await serverModule.stopPluginServer()

    const second = createFakeServer(true)
    const restarted = await startWithFake(second)

    expect(restarted).toBe(second as unknown as Server)
    expect(listenSpy).toHaveBeenCalledTimes(2)
  })

  it('返回实例实际监听的端口', async () => {
    const fake = createFakeServer(true)
    fake.listening = true
    fake.address.mockReturnValue({ port: 5678 })
    await startWithFake(fake)

    expect(serverModule.pluginServerPort()).toBe(5678)
  })

  it('未监听实例不提供端口，启动失败后可以重开', async () => {
    const fake = createFakeServer(true)
    fake.address.mockReturnValue({ port: 5678 })
    await startWithFake(fake)
    fake.listening = false

    expect(serverModule.pluginServerPort()).toBeUndefined()

    const onError = fake.listeners.get('error')
    expect(onError).toBeDefined()
    onError?.(new Error('EADDRINUSE'))
    expect(serverModule.pluginServerPort()).toBeUndefined()

    await startWithFake(fake)
    expect(listenSpy).toHaveBeenCalledTimes(2)
  })

  it('旧实例迟到的 error 不清掉同代重开的实例', async () => {
    const first = createFakeServer(true)
    first.listening = true
    await startWithFake(first)
    await serverModule.stopPluginServer()

    const second = createFakeServer(true)
    second.listening = true
    second.address.mockReturnValue({ port: 6789 })
    await startWithFake(second)

    first.listening = false
    const onError = first.listeners.get('error')
    expect(onError).toBeDefined()
    onError?.(new Error('迟到的 error'))
    expect(serverModule.pluginServerPort()).toBe(6789)
  })

  it('listen 迟到回调仍读取自己的实际端口', async () => {
    const fake = createFakeServer(true)
    fake.listening = true
    fake.address.mockReturnValue({ port: 7001 })
    let captured: unknown
    await startWithFake(fake, callback => { captured = callback })
    await serverModule.stopPluginServer()

    expect(typeof captured).toBe('function')
    if (typeof captured === 'function') captured()
    expect(logger.info).toHaveBeenNthCalledWith(1, expect.stringContaining('127.0.0.1:7001'))
  })
})
