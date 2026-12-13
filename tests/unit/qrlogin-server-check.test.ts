import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandEvent } from '../../src/types/message'

const Render = vi.fn<(route: string, payload: { share_url: string, serverUrl: string }) => Promise<string>>()
const pluginServerPort = vi.fn<() => number | undefined>()

/** Yunzai `plugin` 基类的最小替身：把构造参数原样挂到实例上 */
class PluginDouble {
  constructor (options: Record<string, unknown> = {}) {
    Object.assign(this, options)
  }
}

beforeEach(() => {
  vi.resetModules()
  Render.mockReset().mockResolvedValue('二维码消息')
  pluginServerPort.mockReset().mockReturnValue(undefined)
  vi.stubGlobal('plugin', PluginDouble)
  vi.stubGlobal('logger', { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn() })

  vi.doMock('@/module/utils/config/Config', () => ({
    default: { app: { APIServer: true, APIServerPort: 4567 } }
  }))
  vi.doMock('@/module/utils/render/Render', () => ({ Render }))
  vi.doMock('@/module/utils/primitives/send-result', () => ({
    wasMessageSent: (r: unknown) => r !== false
  }))
  vi.doMock('@/module/server/auth', () => ({ ensureAPIServerAuthKey: () => '' }))
  vi.doMock('@/module/server/address', () => ({ resolveQrLoginHost: () => '127.0.0.1' }))
  vi.doMock('@/module/server/index', () => ({ pluginServerPort }))
})

afterEach(() => {
  vi.doUnmock('@/module/utils/config/Config')
  vi.doUnmock('@/module/utils/render/Render')
  vi.doUnmock('@/module/utils/primitives/send-result')
  vi.doUnmock('@/module/server/auth')
  vi.doUnmock('@/module/server/address')
  vi.doUnmock('@/module/server/index')
  vi.restoreAllMocks()
  vi.resetModules()
  vi.unstubAllGlobals()
})

describe('APP 扫码登录的监听检查', () => {
  it('未监听时只提示重启，不渲染二维码', async () => {
    const { kkkQrLogin: KkkQrLogin } = await import('../../src/apps/qrlogin')
    const reply = vi.fn().mockResolvedValue(true)
    const event = { msg: '#kkk登录', isPrivate: true, isGroup: false, reply } as CommandEvent
    const app = new KkkQrLogin()

    expect(await app.appLogin(event)).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('API 服务没在监听，或插件命令还是旧版本，请重启 Bot')
    expect(Render).not.toHaveBeenCalled()
  })

  it('二维码和服务地址使用实际监听端口', async () => {
    pluginServerPort.mockReturnValue(5678)
    const { kkkQrLogin: KkkQrLogin } = await import('../../src/apps/qrlogin')
    const reply = vi.fn().mockResolvedValue(true)
    const event = { msg: '#kkk登录', isPrivate: true, isGroup: false, reply } as CommandEvent
    const app = new KkkQrLogin()

    expect(await app.appLogin(event)).toBe(true)
    expect(Render).toHaveBeenCalledTimes(1)
    const [call] = Render.mock.calls
    expect(call?.[0]).toBe('other/qrlogin')
    const data = call?.[1]
    const payload = JSON.parse(data?.share_url ?? '{}') as { port: number }
    expect(payload.port).toBe(5678)
    expect(payload.port).not.toBe(4567)
    expect(data?.serverUrl).toBe('http://127.0.0.1:5678')
  })
})
