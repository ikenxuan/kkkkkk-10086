import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearAuthTokens, getAccessToken, setAuthTokens } from '../../webadapter/web/src/auth/token'
import { detectHost } from '../../webadapter/web/src/host/detect'
import { hostRequest, loginWithAuthKey, type ApiRequestError } from '../../webadapter/web/src/host/request'

const createMemoryStorage = (): Storage => {
  const store = new Map<string, string>()
  return {
    get length () {
      return store.size
    },
    clear () {
      store.clear()
    },
    getItem (key: string) {
      return store.get(key) ?? null
    },
    key (index: number) {
      return Array.from(store.keys())[index] ?? null
    },
    removeItem (key: string) {
      store.delete(key)
    },
    setItem (key: string, value: string) {
      store.set(key, String(value))
    }
  }
}

describe('webui host detect & request', () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const originalLocalStorage = globalThis.localStorage

  beforeEach(() => {
    const storage = createMemoryStorage()
    const eventTarget = new EventTarget()
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true
    })
    Object.defineProperty(globalThis, 'window', {
      value: {
        location: { search: '' },
        dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget),
        addEventListener: eventTarget.addEventListener.bind(eventTarget),
        removeEventListener: eventTarget.removeEventListener.bind(eventTarget)
      },
      configurable: true,
      writable: true
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true
    })
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true
    })
  })

  it('按 __apiBase 优先识别 guoba，其次 __webBase 识别 qqbot，缺省为 dev', () => {
    const guoba = detectHost('?__apiBase=http://127.0.0.1:50831/api/&token=fake-guoba-token')
    expect(guoba.kind).toBe('guoba')
    expect(guoba.apiBase).toBe('http://127.0.0.1:50831/api')
    expect(guoba.headers['guoba-access-token']).toBe('fake-guoba-token')

    const both = detectHost('?__apiBase=/guoba/api&__webBase=/qqbot')
    expect(both.kind).toBe('guoba')
    expect(both.apiBase).toBe('/guoba/api')

    const qqbot = detectHost('?__webBase=/web/')
    expect(qqbot.kind).toBe('qqbot')
    expect(qqbot.apiBase).toBe('/web/api')
    expect(qqbot.headers).toEqual({})

    const dev = detectHost('')
    expect(dev.kind).toBe('dev')
    expect(dev.apiBase).toBe('')
    expect(dev.headers).toEqual({})
  })

  it('每次调用动态读取 globalThis.fetch，不缓存旧引用', async () => {
    const firstFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { step: 1 } }), { status: 200 })
    )
    const secondFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { step: 2 } }), { status: 200 })
    )

    globalThis.fetch = firstFetch
    const r1 = await hostRequest<{ step: number }>('GET', '/kkk/v1/config')
    expect(r1.step).toBe(1)
    expect(firstFetch).toHaveBeenCalledTimes(1)

    globalThis.fetch = secondFetch
    const r2 = await hostRequest<{ step: number }>('GET', '/kkk/v1/config')
    expect(r2.step).toBe(2)
    expect(secondFetch).toHaveBeenCalledTimes(1)
  })

  it('401 区分 KKK_SESSION 与宿主 401：前者清令牌，后者保留令牌', async () => {
    setAuthTokens({ accessToken: 'fake-session-token', expiresAt: Date.now() + 60_000 })
    expect(localStorage.getItem('kkkkkk-10086:accessToken')).toBe('fake-session-token')
    expect(localStorage.getItem('accessToken')).toBeNull()

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: '未登录' }), { status: 401 })
    )
    await expect(hostRequest('GET', '/kkk/v1/config')).rejects.toThrow('宿主登录已失效')
    expect(getAccessToken()).toBe('fake-session-token')

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, code: 'KKK_SESSION', message: '会话已失效' }), { status: 401 })
    )
    await expect(hostRequest('GET', '/kkk/v1/config')).rejects.toThrow('会话已失效')
    expect(getAccessToken()).toBeNull()
  })

  it('500 部分失败在错误对象上保留 written 与 failed', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          message: '部分配置文件写入失败',
          written: ['amagi.timeout'],
          failed: [{ path: 'amagi.APIServerPort', reason: '写入失败' }]
        }),
        { status: 500 }
      )
    )

    let caught: ApiRequestError | null = null
    try {
      await hostRequest('PATCH', '/kkk/v1/config', { changes: [] })
    } catch (error) {
      caught = error as ApiRequestError
    }

    expect(caught).not.toBeNull()
    expect(caught?.written).toEqual(['amagi.timeout'])
    expect(caught?.failed).toEqual([{ path: 'amagi.APIServerPort', reason: '写入失败' }])
  })

  it('loginWithAuthKey 成功后写入命名空间键，失败文案不泄露密钥原文', async () => {
    clearAuthTokens()
    const secretInput = 'placeholder-secret-auth-key-value'

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, code: 'KKK_LOGIN', message: 'API 服务密钥无效' }), { status: 401 })
    )
    try {
      await loginWithAuthKey(secretInput)
      expect.unreachable('should reject on KKK_LOGIN')
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      expect(msg).not.toContain(secretInput)
    }

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { token: 'new-session-token', expiresAt: Date.now() + 60_000 } }), { status: 200 })
    )
    await loginWithAuthKey(secretInput)
    expect(localStorage.getItem('kkkkkk-10086:accessToken')).toBe('new-session-token')
  })

  it('detectHost 的非请求头字段与序列化不包含敏感 token', () => {
    const fakeToken = 'fake-guoba-secret-token-xyz'
    const ctx = detectHost(`?__apiBase=/api&token=${fakeToken}`)
    expect(ctx.apiBase).not.toContain(fakeToken)
    expect(ctx.kind).toBe('guoba')
    expect(ctx.headers['guoba-access-token']).toBe(fakeToken)
  })
})
