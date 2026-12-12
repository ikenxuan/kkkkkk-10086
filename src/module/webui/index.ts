import type { Request, Response } from 'express'

import { currentGeneration, tagUrl } from '@/module/hot-reload/index'

/** 双宿主（QQBot-Web-Adapter / guoba-plugin-next）共用的页面注册参数 */
export interface WebUiPageDescriptor {
  id: string
  title: string
  icon: string
  src: string
  priority: number
}

/** 双宿主传入 init(ctx) 的最小上下文契约 */
export interface WebUiHostContext {
  registerPage: (page: WebUiPageDescriptor) => void
  registerApi: (method: string, route: string, handler: (req: Request, res: Response) => unknown) => void
}

type RouteExportName = 'postWebSession' | 'getWebConfig' | 'patchWebConfig' | 'postRotateAuthKey' | 'getWebBots' | 'getWebBotGroups' | 'postWebGroupsBatch'

type RoutesModule = Record<RouteExportName, (req: Request, res: Response) => void | Promise<void>>

/** 仅用于单测注入的代次与动态导入依赖 */
export interface WebUiInitDeps {
  getGeneration?: () => number
  importRoutes?: (url: string) => Promise<RoutesModule>
}

const ROUTES_BASE_URL = new URL('./routes.js', import.meta.url).href

const ROUTE_TABLE: ReadonlyArray<readonly [method: string, route: string, exportName: RouteExportName]> = [
  ['POST', '/kkk/v1/session', 'postWebSession'],
  ['GET', '/kkk/v1/config', 'getWebConfig'],
  ['PATCH', '/kkk/v1/config', 'patchWebConfig'],
  ['POST', '/kkk/v1/auth-key/rotate', 'postRotateAuthKey'],
  ['GET', '/kkk/v1/bots', 'getWebBots'],
  ['GET', '/kkk/v1/bots/:botId/groups', 'getWebBotGroups'],
  ['POST', '/kkk/v1/groups/batch', 'postWebGroupsBatch']
]

const defaultImportRoutes = (url: string): Promise<RoutesModule> => import(url) as Promise<RoutesModule>

/**
 * 双宿主 WebUI 扩展页入口：同步注册页面与 7 条 `/kkk/v1` 接口。
 *
 * 每次调用都完整注册（不缓存已注册标记），以兼容 guoba-plugin-next 重新扫描清空路由表；
 * 处理器在每次请求到达时按当前热重载代次动态加载 `routes`，避免绑定到旧代次 Config。
 *
 * @param ctx 宿主提供的注册上下文
 * @param deps 可选测试注入依赖
 */
export function init (ctx: WebUiHostContext, deps: WebUiInitDeps = {}): void {
  const getGeneration = deps.getGeneration ?? currentGeneration
  const importRoutes = deps.importRoutes ?? defaultImportRoutes

  ctx.registerPage({
    id: 'kkkkkk-10086',
    title: 'kkk 配置',
    icon: '⚙️',
    src: 'kkk.html',
    priority: 100
  })

  for (const [method, route, exportName] of ROUTE_TABLE) {
    ctx.registerApi(method, route, async (req, res) => {
      const gen = getGeneration()
      const url = gen > 0 ? tagUrl(ROUTES_BASE_URL, gen) : ROUTES_BASE_URL
      const mod = await importRoutes(url)
      return mod[exportName](req, res)
    })
  }
}
