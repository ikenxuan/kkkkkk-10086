import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin } from 'vite'
import { MOCK_BOT_GROUPS, MOCK_BOTS, MOCK_CONFIG, MOCK_SCENARIOS } from './fixtures.ts'

const readJsonBody = (req: IncomingMessage): Promise<unknown> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    if (!raw) {
      resolve({})
      return
    }
    try {
      resolve(JSON.parse(raw))
    } catch (error) {
      reject(error)
    }
  })
  req.on('error', reject)
})

const sendJson = (res: ServerResponse, statusCode: number, payload: unknown): void => {
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

const applyLeafChange = (target: Record<string, unknown>, path: string[], value: unknown): void => {
  let cursor: Record<string, unknown> = target
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i]
    if (!key) return
    const next = cursor[key]
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cursor[key] = {}
    }
    cursor = cursor[key] as Record<string, unknown>
  }
  const leaf = path[path.length - 1]
  if (leaf) {
    cursor[leaf] = value
  }
}

/** 本地 `pnpm web:dev` 用的宿主 API 替身中间件，对齐真实后端 `/kkk/v1/*` 7 条接口 */
export const mockHostPlugin = (): Plugin => {
  let currentConfig: Record<string, unknown> = structuredClone(MOCK_CONFIG)

  return {
    name: 'kkk-web-mock-host',
    apply: 'serve',
    configureServer (server) {
      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url ?? ''
        const [pathname = '', queryString = ''] = rawUrl.split('?')
        if (!pathname.startsWith('/kkk/v1/')) {
          next()
          return
        }

        const params = new URLSearchParams(queryString)
        const scenario = params.get('scenario') as keyof typeof MOCK_SCENARIOS | null

        if (req.method === 'POST' && pathname === '/kkk/v1/session') {
          if (scenario === 'login-fail') {
            sendJson(res, MOCK_SCENARIOS['login-fail'].status, MOCK_SCENARIOS['login-fail'].body)
            return
          }
          const body = await readJsonBody(req) as { authKey?: unknown }
          if (typeof body?.authKey !== 'string' || !body.authKey.trim()) {
            sendJson(res, MOCK_SCENARIOS['login-fail'].status, MOCK_SCENARIOS['login-fail'].body)
            return
          }
          sendJson(res, 200, {
            ok: true,
            data: { token: 'mock-session-token', expiresAt: Date.now() + 86_400_000 }
          })
          return
        }

        if (scenario === 'session-expired') {
          sendJson(res, MOCK_SCENARIOS['session-expired'].status, MOCK_SCENARIOS['session-expired'].body)
          return
        }
        if (scenario === 'host-401') {
          sendJson(res, MOCK_SCENARIOS['host-401'].status, MOCK_SCENARIOS['host-401'].body)
          return
        }

        if (req.method === 'GET' && pathname === '/kkk/v1/config') {
          if (scenario === 'load-fail') {
            sendJson(res, MOCK_SCENARIOS['load-fail'].status, MOCK_SCENARIOS['load-fail'].body)
            return
          }
          sendJson(res, 200, { ok: true, data: currentConfig })
          return
        }

        if (req.method === 'PATCH' && pathname === '/kkk/v1/config') {
          if (scenario === 'save-partial' || scenario === 'save-invalid') {
            sendJson(res, MOCK_SCENARIOS[scenario].status, MOCK_SCENARIOS[scenario].body)
            return
          }
          const body = await readJsonBody(req) as { changes?: Array<{ path: string[]; value: unknown }> }
          const written: string[] = []
          for (const item of body?.changes ?? []) {
            if (Array.isArray(item?.path) && item.path.length > 0) {
              applyLeafChange(currentConfig, item.path, item.value)
              written.push(item.path.join('.'))
            }
          }
          sendJson(res, 200, { ok: true, data: { written } })
          return
        }

        if (req.method === 'POST' && pathname === '/kkk/v1/auth-key/rotate') {
          sendJson(res, 200, {
            ok: true,
            data: { token: 'mock-rotated-session-token', expiresAt: Date.now() + 86_400_000 }
          })
          return
        }

        if (req.method === 'GET' && pathname === '/kkk/v1/bots') {
          sendJson(res, 200, { ok: true, data: MOCK_BOTS })
          return
        }

        if (req.method === 'GET' && /^\/kkk\/v1\/bots\/[^/]+\/groups$/.test(pathname)) {
          sendJson(res, 200, { ok: true, data: MOCK_BOT_GROUPS })
          return
        }

        if (req.method === 'POST' && pathname === '/kkk/v1/groups/batch') {
          const body = await readJsonBody(req) as { items?: Array<{ groupId: string; botId: string }> }
          const mappings = (body?.items ?? []).map((item) => ({
            groupId: item.groupId,
            botId: item.botId,
            groupName: `群聊 ${item.groupId}`,
            groupAvatar: '',
            botName: `Bot ${item.botId}`,
            botAvatar: '',
            isOnline: true
          }))
          sendJson(res, 200, { ok: true, data: mappings })
          return
        }

        sendJson(res, 404, { ok: false, message: `未实现的 mock 路由：${req.method} ${pathname}` })
      })
    }
  }
}
