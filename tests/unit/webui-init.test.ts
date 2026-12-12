import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'

import { init, type WebUiHostContext, type WebUiPageDescriptor } from '@/module/webui/index'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

interface RegisteredApi {
  method: string
  route: string
  handler: (req: Request, res: Response) => unknown
}

const createMockCtx = () => {
  const pages: WebUiPageDescriptor[] = []
  const apis: RegisteredApi[] = []
  const ctx: WebUiHostContext = {
    registerPage: vi.fn((page: WebUiPageDescriptor) => {
      pages.push(page)
    }),
    registerApi: vi.fn((method: string, route: string, handler: (req: Request, res: Response) => unknown) => {
      apis.push({ method, route, handler })
    })
  }
  return { ctx, pages, apis }
}

describe('webui host init', () => {
  it('同步注册 1 个页面与 7 条接口，且返回 undefined', () => {
    const { ctx, pages, apis } = createMockCtx()
    const result = init(ctx)

    expect(result).toBeUndefined()
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({
      id: 'kkkkkk-10086',
      src: 'kkk.html'
    })

    const expectedRoutes: Array<[string, string]> = [
      ['POST', '/kkk/v1/session'],
      ['GET', '/kkk/v1/config'],
      ['PATCH', '/kkk/v1/config'],
      ['POST', '/kkk/v1/auth-key/rotate'],
      ['GET', '/kkk/v1/bots'],
      ['GET', '/kkk/v1/bots/:botId/groups'],
      ['POST', '/kkk/v1/groups/batch']
    ]
    expect(apis.map(a => [a.method, a.route])).toEqual(expectedRoutes)
  })

  it('每次调用 init 都完整注册（兼容 guoba-plugin-next 重新扫描清空路由表）', () => {
    const first = createMockCtx()
    const second = createMockCtx()

    init(first.ctx)
    init(second.ctx)

    expect(first.ctx.registerPage).toHaveBeenCalledTimes(1)
    expect(first.ctx.registerApi).toHaveBeenCalledTimes(7)
    expect(second.ctx.registerPage).toHaveBeenCalledTimes(1)
    expect(second.ctx.registerApi).toHaveBeenCalledTimes(7)
  })

  it('仓库根不存在 guoba/ 目录（存在会导致 guoba-next 忽略 webadapter/）', () => {
    expect(existsSync(join(repoRoot, 'guoba'))).toBe(false)
  })

  it('每次请求按当前代次解析 routes URL，不缓存结果', async () => {
    let gen = 0
    const importedUrls: string[] = []
    const getWebConfig = vi.fn()
    const importRoutes = vi.fn(async (url: string) => {
      importedUrls.push(url)
      return {
        postWebSession: vi.fn(),
        getWebConfig,
        patchWebConfig: vi.fn(),
        postRotateAuthKey: vi.fn(),
        getWebBots: vi.fn(),
        getWebBotGroups: vi.fn(),
        postWebGroupsBatch: vi.fn()
      }
    })

    const { ctx, apis } = createMockCtx()
    init(ctx, { getGeneration: () => gen, importRoutes })

    const configApi = apis.find(a => a.method === 'GET' && a.route === '/kkk/v1/config')
    expect(configApi).toBeDefined()

    const req = {} as Request
    const res = {} as Response

    await configApi!.handler(req, res)
    gen = 3
    await configApi!.handler(req, res)

    expect(importRoutes).toHaveBeenCalledTimes(2)
    expect(importedUrls[0]).not.toContain('kkk=')
    expect(importedUrls[1]).toContain('kkk=3')
    expect(getWebConfig).toHaveBeenCalledTimes(2)
  })

  it('src/module/webui/index.ts 不包含 Config 或 utils/config 的静态 import', () => {
    const source = readFileSync(join(repoRoot, 'src', 'module', 'webui', 'index.ts'), 'utf8')
    expect(source).not.toMatch(/import\s+[^;]*from\s+['"][^'"]*utils\/config/)
    expect(source).not.toMatch(/import\s+[^;]*\bConfig\b[^;]*from/)
    expect(source).not.toMatch(/import\s+[^;]*from\s+['"]\.\/routes/)
  })
})
