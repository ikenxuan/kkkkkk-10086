import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  authKey: 'unit-test-key-v1',
  modifyReturn: true,
  modifyCalls: [] as Array<[string, string, unknown]>,
  modifyLeaves: vi.fn(),
  syncConfigToDatabase: vi.fn(),
  buildConfigView: vi.fn(),
  planConfigPatch: vi.fn()
}))

vi.mock('@/module/utils/config/Config', () => ({
  default: {
    get app () {
      return { APIServerAuthKey: mockState.authKey }
    },
    modify: (name: string, key: string, value: unknown) => {
      mockState.modifyCalls.push([name, key, value])
      if (mockState.modifyReturn && name === 'app' && key === 'APIServerAuthKey' && typeof value === 'string') {
        mockState.authKey = value
      }
      return mockState.modifyReturn
    },
    modifyLeaves: mockState.modifyLeaves,
    syncConfigToDatabase: mockState.syncConfigToDatabase
  }
}))

vi.mock('@/module/webui/config-view', () => ({
  buildConfigView: mockState.buildConfigView,
  planConfigPatch: mockState.planConfigPatch
}))

import { issueWebSession, resolveAPIServerAuthKey, verifyWebSession } from '@/module/server/auth'
import {
  getWebBotGroups,
  getWebBots,
  getWebConfig,
  patchWebConfig,
  postRotateAuthKey,
  postWebGroupsBatch,
  postWebSession
} from '@/module/webui/routes'

interface MockResponse {
  statusCode: number
  body: unknown
  status: ReturnType<typeof vi.fn>
  json: ReturnType<typeof vi.fn>
}

const createMockRes = (): MockResponse => {
  const res: MockResponse = {
    statusCode: 200,
    body: undefined,
    status: vi.fn((code: number) => {
      res.statusCode = code
      return res
    }),
    json: vi.fn((payload: unknown) => {
      res.body = payload
      return res
    })
  }
  return res
}

const createMockReq = (options: {
  body?: unknown
  headers?: Record<string, string>
  params?: Record<string, string>
} = {}): Request => ({
  body: options.body,
  headers: options.headers ?? {},
  params: options.params ?? {}
}) as unknown as Request

const bearerHeader = (): Record<string, string> => ({
  authorization: `Bearer ${issueWebSession().token}`
})

describe('webui routes', () => {
  const originalBot = (globalThis as Record<string, unknown>).Bot

  beforeEach(() => {
    mockState.authKey = 'unit-test-key-v1'
    mockState.modifyReturn = true
    mockState.modifyCalls = []
    mockState.modifyLeaves.mockReset()
    mockState.syncConfigToDatabase.mockReset()
    mockState.buildConfigView.mockReset()
    mockState.planConfigPatch.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    if (originalBot === undefined) {
      delete (globalThis as Record<string, unknown>).Bot
    } else {
      (globalThis as Record<string, unknown>).Bot = originalBot
    }
  })

  it('A0: 有密钥时错密钥返回 401 KKK_LOGIN、空密钥返回 400、正确密钥返回 200；未配置密钥时允许空密钥直接登录', async () => {
    const resBadParam = createMockRes()
    postWebSession(createMockReq({ body: { authKey: 123 } }), resBadParam as unknown as Response)
    expect(resBadParam.statusCode).toBe(400)

    const resEmptyWithKey = createMockRes()
    postWebSession(createMockReq({ body: { authKey: '' } }), resEmptyWithKey as unknown as Response)
    expect(resEmptyWithKey.statusCode).toBe(400)

    const resWrong = createMockRes()
    postWebSession(createMockReq({ body: { authKey: 'wrong-key' } }), resWrong as unknown as Response)
    expect(resWrong.statusCode).toBe(401)
    expect(resWrong.body).toMatchObject({ ok: false, code: 'KKK_LOGIN' })

    const resOk = createMockRes()
    postWebSession(createMockReq({ body: { authKey: mockState.authKey } }), resOk as unknown as Response)
    expect(resOk.statusCode).toBe(200)
    const okBody = resOk.body as { ok: boolean; data: { token: string; expiresAt: number } }
    expect(okBody.ok).toBe(true)
    expect(verifyWebSession(okBody.data.token)).toBe(true)

    mockState.authKey = ''
    const resOpenLogin = createMockRes()
    postWebSession(createMockReq({ body: { authKey: '' } }), resOpenLogin as unknown as Response)
    expect(resOpenLogin.statusCode).toBe(200)
    const openBody = resOpenLogin.body as { ok: boolean; data: { token: string; expiresAt: number } }
    expect(openBody.ok).toBe(true)
    expect(openBody.data.token).toBe('open')
    expect(verifyWebSession(openBody.data.token)).toBe(true)

    mockState.buildConfigView.mockResolvedValue({ app: { priority: 100 }, meta: { authKeySet: false } })
    const resOpenConfig = createMockRes()
    await getWebConfig(createMockReq(), resOpenConfig as unknown as Response)
    expect(resOpenConfig.statusCode).toBe(200)

    // 后续配置了真实密钥后，旧的 open 令牌必须立刻失效
    mockState.authKey = 'newly-configured-key'
    expect(verifyWebSession(openBody.data.token)).toBe(false)
    const resLockedConfig = createMockRes()
    await getWebConfig(
      createMockReq({ headers: { authorization: `Bearer ${openBody.data.token}` } }),
      resLockedConfig as unknown as Response
    )
    expect(resLockedConfig.statusCode).toBe(401)
    expect(resLockedConfig.body).toMatchObject({ ok: false, code: 'KKK_SESSION' })
  })

  it('会话守卫：缺令牌返回 401 KKK_SESSION，原始密钥不可当 Bearer，有效令牌放行', async () => {
    mockState.buildConfigView.mockResolvedValue({ app: { priority: 100 }, meta: { authKeySet: true } })

    const resNoAuth = createMockRes()
    await getWebConfig(createMockReq(), resNoAuth as unknown as Response)
    expect(resNoAuth.statusCode).toBe(401)
    expect(resNoAuth.body).toMatchObject({ ok: false, code: 'KKK_SESSION' })
    expect(mockState.buildConfigView).not.toHaveBeenCalled()

    const resRawKey = createMockRes()
    await getWebConfig(
      createMockReq({ headers: { authorization: `Bearer ${mockState.authKey}` } }),
      resRawKey as unknown as Response
    )
    expect(resRawKey.statusCode).toBe(401)
    expect(resRawKey.body).toMatchObject({ ok: false, code: 'KKK_SESSION' })
    expect(mockState.buildConfigView).not.toHaveBeenCalled()

    const resLogin = createMockRes()
    postWebSession(createMockReq({ body: { authKey: mockState.authKey } }), resLogin as unknown as Response)
    const token = (resLogin.body as { data: { token: string } }).data.token

    const resAuthed = createMockRes()
    await getWebConfig(
      createMockReq({ headers: { authorization: `Bearer ${token}` } }),
      resAuthed as unknown as Response
    )
    expect(resAuthed.statusCode).toBe(200)
    expect(mockState.buildConfigView).toHaveBeenCalledTimes(1)
  })

  it('verifyWebSession 拒绝篡改 expiresAt、超过 7 天过期与密钥变更后的旧令牌', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-28T00:00:00.000Z'))

    const { token, expiresAt } = issueWebSession()
    expect(verifyWebSession(token)).toBe(true)

    const [, sig] = token.split('.')
    expect(verifyWebSession(`${expiresAt + 60_000}.${sig}`)).toBe(false)

    vi.setSystemTime(new Date(expiresAt + 1))
    expect(verifyWebSession(token)).toBe(false)

    vi.setSystemTime(new Date('2026-10-28T01:00:00.000Z'))
    expect(verifyWebSession(token)).toBe(true)
    mockState.authKey = 'unit-test-key-v2'
    expect(verifyWebSession(token)).toBe(false)
  })

  it('A1 响应体不包含 APIServerAuthKey', async () => {
    mockState.buildConfigView.mockResolvedValue({
      amagi: { timeout: 10000 },
      app: { priority: 100 },
      meta: { version: '1.0.0', channel: 'dev', authKeySet: true }
    })

    const res = createMockRes()
    await getWebConfig(createMockReq({ headers: bearerHeader() }), res as unknown as Response)
    expect(res.statusCode).toBe(200)
    expect(JSON.stringify(res.body)).not.toContain('APIServerAuthKey')
    expect(JSON.stringify(res.body)).not.toContain(mockState.authKey)
  })

  it('A2 校验失败返回 400 且 modifyLeaves 零调用', async () => {
    mockState.planConfigPatch.mockReturnValue({
      ok: false,
      errors: [{ path: ['app', 'priority'], message: '必须是数字' }]
    })

    const res = createMockRes()
    await patchWebConfig(
      createMockReq({
        headers: bearerHeader(),
        body: { changes: [{ path: ['app', 'priority'], value: 'bad' }] }
      }),
      res as unknown as Response
    )

    expect(res.statusCode).toBe(400)
    expect(mockState.modifyLeaves).not.toHaveBeenCalled()
    expect(res.body).toMatchObject({
      ok: false,
      invalid: [{ path: 'app.priority', reason: '必须是数字' }]
    })
  })

  it('A2 第二个文件拒写返回 500，带 written 与 failed 且不含 error 键', async () => {
    mockState.planConfigPatch.mockReturnValue({
      ok: true,
      plans: new Map<string, Record<string, unknown>>([
        ['app', { priority: 120 }],
        ['douyin', { switch: false }]
      ])
    })
    mockState.modifyLeaves
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false)

    const res = createMockRes()
    await patchWebConfig(
      createMockReq({
        headers: bearerHeader(),
        body: {
          changes: [
            { path: ['app', 'priority'], value: 120 },
            { path: ['douyin', 'switch'], value: false }
          ]
        }
      }),
      res as unknown as Response
    )

    expect(res.statusCode).toBe(500)
    const body = res.body as Record<string, unknown>
    expect(body).not.toHaveProperty('error')
    expect(body.written).toEqual(['app.priority'])
    expect(body.failed).toEqual([{ path: 'douyin.switch', reason: '写入 douyin.yaml 失败' }])
  })

  it('A2 仅在改动 pushlist 时调用 syncConfigToDatabase', async () => {
    mockState.planConfigPatch.mockReturnValue({
      ok: true,
      plans: new Map<string, Record<string, unknown>>([['app', { priority: 90 }]])
    })
    mockState.modifyLeaves.mockReturnValue(true)

    const resNoPush = createMockRes()
    await patchWebConfig(
      createMockReq({
        headers: bearerHeader(),
        body: { changes: [{ path: ['app', 'priority'], value: 90 }] }
      }),
      resNoPush as unknown as Response
    )
    expect(resNoPush.statusCode).toBe(200)
    expect(mockState.syncConfigToDatabase).not.toHaveBeenCalled()

    mockState.planConfigPatch.mockReturnValue({
      ok: true,
      plans: new Map<string, Record<string, unknown>>([['pushlist', { douyin: [] }]])
    })
    const resPush = createMockRes()
    await patchWebConfig(
      createMockReq({
        headers: bearerHeader(),
        body: { changes: [{ path: ['pushlist', 'douyin'], value: [] }] }
      }),
      resPush as unknown as Response
    )
    expect(resPush.statusCode).toBe(200)
    expect(mockState.syncConfigToDatabase).toHaveBeenCalledTimes(1)
  })

  it('A3 写失败返回 500 并保留原密钥；写成功不回传新密钥并返回可用新令牌', async () => {
    const oldKey = resolveAPIServerAuthKey()
    mockState.modifyReturn = false

    const resFail = createMockRes()
    await postRotateAuthKey(createMockReq({ headers: bearerHeader() }), resFail as unknown as Response)
    expect(resFail.statusCode).toBe(500)
    expect(resolveAPIServerAuthKey()).toBe(oldKey)

    mockState.modifyReturn = true
    mockState.modifyCalls = []
    const resOk = createMockRes()
    await postRotateAuthKey(createMockReq({ headers: bearerHeader() }), resOk as unknown as Response)
    expect(resOk.statusCode).toBe(200)

    const rotatedKey = String(mockState.modifyCalls[0]?.[2] ?? '')
    expect(rotatedKey.length).toBeGreaterThan(0)
    expect(JSON.stringify(resOk.body)).not.toContain(rotatedKey)

    const newToken = (resOk.body as { data: { token: string } }).data.token
    expect(verifyWebSession(newToken)).toBe(true)
  })

  it('A4 跳过 Bot.uin 里找不到实例的项且不抛错', async () => {
    (globalThis as Record<string, unknown>).Bot = {
      uin: ['10001', '99999'],
      10001: { nickname: '测试Bot', avatar: 'https://example.com/a.png' }
    }

    const res = createMockRes()
    await getWebBots(createMockReq({ headers: bearerHeader() }), res as unknown as Response)
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      ok: true,
      data: [{ id: '10001', name: '测试Bot', avatar: 'https://example.com/a.png', isOnline: true }]
    })
  })

  it('A5 在 pickGroup().getAvatarUrl 不存在时走 QQ 群头像直链兜底', async () => {
    const gl = new Map<number | string, { group_name: string }>([
      [123456, { group_name: '测试群' }]
    ])
    ;(globalThis as Record<string, unknown>).Bot = {
      10001: {
        gl,
        pickGroup: () => ({})
      }
    }

    const res = createMockRes()
    await getWebBotGroups(
      createMockReq({ headers: bearerHeader(), params: { botId: '10001' } }),
      res as unknown as Response
    )
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      ok: true,
      data: [{ id: '123456', name: '测试群', avatar: 'https://p.qlogo.cn/gh/123456/123456/640' }]
    })
  })

  it('A6 超过 200 条返回 400，不在线 Bot 回落为 isOnline: false', async () => {
    const tooMany = Array.from({ length: 201 }, (_, i) => ({ groupId: String(10000 + i), botId: '10001' }))
    const resTooMany = createMockRes()
    await postWebGroupsBatch(
      createMockReq({ headers: bearerHeader(), body: { groups: tooMany } }),
      resTooMany as unknown as Response
    )
    expect(resTooMany.statusCode).toBe(400)

    ;(globalThis as Record<string, unknown>).Bot = {}
    const resOffline = createMockRes()
    await postWebGroupsBatch(
      createMockReq({ headers: bearerHeader(), body: { groups: [{ groupId: '123456', botId: '10001' }] } }),
      resOffline as unknown as Response
    )
    expect(resOffline.statusCode).toBe(200)
    expect(resOffline.body).toEqual({
      ok: true,
      data: [{
        groupId: '123456',
        botId: '10001',
        groupName: '123456',
        groupAvatar: 'https://p.qlogo.cn/gh/123456/123456/640',
        botName: '10001',
        botAvatar: 'https://q1.qlogo.cn/g?b=qq&nk=10001&s=640',
        isOnline: false
      }]
    })
  })
})
