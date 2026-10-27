/**
 * `src/module/server/index.ts` 交给 amagi `create*Routes` 的 cookie，以及路由工厂类型是不是从包上派生的。
 *
 * v7 的 `makeClientCtx` 收到非字符串 cookie 会同步抛 `TypeError`（小红书退到会话校验后同样抛），
 * 空串则照常建匿名路由：调用点传的值必须是 `Config` 归一化好的那个字符串，原样不动。
 */
import type { Server } from 'node:http'
import express from 'express'
import { beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'

// 绝不能 importOriginal 加载真 Config：initCfg 会静默改写用户的 config/config/*.yaml
const configMock = vi.hoisted(() => ({
  amagi: { cookies: { bilibili: '', douyin: '', kuaishou: '', xiaohongshu: '' } },
  cookies: {},
  app: { APIServerAuthKey: 'test-auth-key' } as Record<string, unknown>,
  modify: vi.fn(() => true)
}))

const fakeAmagi = vi.hoisted(() => ({
  createBilibiliRoutes: vi.fn(),
  createDouyinRoutes: vi.fn(),
  createKuaishouRoutes: vi.fn(),
  createXiaohongshuRoutes: vi.fn()
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: configMock
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    validateVideoRequest: () => null,
    getVideoPreview: () => undefined,
    markVideoPreviewRemoved: () => {}
  }
}))

// server/index.ts 用原生 require 取 amagi，vi.mock('@ikenxuan/amagi') 管不到；vitest worker 带 `--conditions development` 时真 require 还会解析到未发布的 src/index.ts。只替 server/index.ts 这一处
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<{ createRequire: (from: string | URL) => NodeJS.Require }>()
  return {
    ...actual,
    createRequire: (from: string | URL): NodeJS.Require => {
      const real = actual.createRequire(from)
      if (!String(from).replace(/\\/g, '/').endsWith('/module/server/index.ts')) return real
      return Object.assign(
        (id: string): unknown => (id === '@ikenxuan/amagi' ? fakeAmagi : real(id)),
        { resolve: real.resolve, cache: real.cache, main: real.main, extensions: real.extensions }
      ) as NodeJS.Require
    }
  }
})

type ServerModule = typeof import('../../src/module/server/index')
type InjectedRoutes = NonNullable<NonNullable<Parameters<ServerModule['createPluginServer']>[0]>['amagiRoutes']>
type AmagiPackage = typeof import('@ikenxuan/amagi')

const PLATFORMS = [
  ['bilibili', 'createBilibiliRoutes'],
  ['douyin', 'createDouyinRoutes'],
  ['kuaishou', 'createKuaishouRoutes'],
  ['xiaohongshu', 'createXiaohongshuRoutes']
] as const

const authHeaders = { Authorization: `Bearer ${String(configMock.app.APIServerAuthKey)}` }

let serverModule: ServerModule

/**
 * 起一个走默认 amagi 工厂（不注入 `amagiRoutes`）的服务，跑完关掉。
 * @param run 拿到端口后要做的请求
 */
const withDefaultServer = async (run: (port: number) => Promise<void>): Promise<void> => {
  const server: Server = serverModule.createPluginServer().listen(0)
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
    await run(address.port)
  } finally {
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()) })
  }
}

beforeAll(async () => {
  serverModule = await import('../../src/module/server/index')
})

beforeEach(() => {
  for (const [platform, factory] of PLATFORMS) {
    fakeAmagi[factory].mockReset()
    fakeAmagi[factory].mockImplementation(() => express.Router().get('/ping', (_req, res) => {
      res.json({ platform })
    }))
  }
})

describe('交给 amagi create*Routes 的 cookie', () => {
  it('每个平台只拿到自己那份 cookie 字符串，且只传这一个实参', async () => {
    configMock.amagi.cookies = {
      bilibili: 'bilibili-cookie-placeholder',
      douyin: 'douyin-cookie-placeholder',
      kuaishou: 'kuaishou-cookie-placeholder',
      xiaohongshu: 'xiaohongshu-cookie-placeholder'
    }

    await withDefaultServer(async port => {
      for (const [platform, factory] of PLATFORMS) {
        const response = await fetch(`http://127.0.0.1:${port}/api/${platform}/ping`, { headers: authHeaders })

        expect(response.status, platform).toBe(200)
        expect(await response.json()).toEqual({ platform })
        expect(fakeAmagi[factory].mock.calls, factory).toEqual([[`${platform}-cookie-placeholder`]])
      }
    })
  })

  it('没配置 cookie 时原样传空串，不改写成 null / undefined', async () => {
    // Config.cookies 把 yaml 的 null、空白串都归一成 ''；v7 收到 null / undefined 会同步抛 TypeError，空串才建得出匿名路由
    configMock.amagi.cookies = { bilibili: '', douyin: '', kuaishou: '', xiaohongshu: '' }

    await withDefaultServer(async port => {
      for (const [platform, factory] of PLATFORMS) {
        const response = await fetch(`http://127.0.0.1:${port}/amagi/api/${platform}/ping`, { headers: authHeaders })

        expect(response.status, platform).toBe(200)
        expect(fakeAmagi[factory].mock.calls, factory).toEqual([['']])
      }
    })
  })
})

// vitest 只转译不做类型检查，这一组的判据是 typecheck:test
describe('amagi 路由工厂的类型从包上派生', () => {
  it('注入口的工厂类型不是 any，返回值就是包里对应工厂的返回值', () => {
    expectTypeOf<AmagiPackage['createBilibiliRoutes']>().not.toBeAny()
    expectTypeOf<InjectedRoutes['createBilibiliRoutes']>().not.toBeAny()
    expectTypeOf<Parameters<InjectedRoutes['createBilibiliRoutes']>>().toEqualTypeOf<[cookie: string]>()
    expectTypeOf<ReturnType<InjectedRoutes['createBilibiliRoutes']>>().toEqualTypeOf<ReturnType<AmagiPackage['createBilibiliRoutes']>>()
    expectTypeOf<ReturnType<InjectedRoutes['createDouyinRoutes']>>().toEqualTypeOf<ReturnType<AmagiPackage['createDouyinRoutes']>>()
    expectTypeOf<ReturnType<InjectedRoutes['createKuaishouRoutes']>>().toEqualTypeOf<ReturnType<AmagiPackage['createKuaishouRoutes']>>()
    expectTypeOf<ReturnType<InjectedRoutes['createXiaohongshuRoutes']>>().toEqualTypeOf<ReturnType<AmagiPackage['createXiaohongshuRoutes']>>()
  })

  it('包里的真实工厂能直接当注入口的工厂用', () => {
    expectTypeOf<AmagiPackage['createBilibiliRoutes']>().toMatchTypeOf<InjectedRoutes['createBilibiliRoutes']>()
    expectTypeOf<AmagiPackage['createDouyinRoutes']>().toMatchTypeOf<InjectedRoutes['createDouyinRoutes']>()
    expectTypeOf<AmagiPackage['createKuaishouRoutes']>().toMatchTypeOf<InjectedRoutes['createKuaishouRoutes']>()
    expectTypeOf<AmagiPackage['createXiaohongshuRoutes']>().toMatchTypeOf<InjectedRoutes['createXiaohongshuRoutes']>()
  })

  it('cookie 形参不收 null', () => {
    // @ts-expect-error 自造签名 `(cookie?: string | null)` 回来时这一行不再报错，typecheck:test 会因此变红
    expectTypeOf<InjectedRoutes['createBilibiliRoutes']>().toBeCallableWith(null)
  })
})
