import fs, { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import express from 'express'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// 提到 hoisted 里是为了让用例能直接改 cookie；绝不能 importOriginal 加载真 Config，initCfg 会静默改写用户的 config/config/*.yaml
const configMock = vi.hoisted(() => ({
  amagi: { cookies: {} as Record<string, string | undefined> },
  cookies: {},
  app: { APIServerAuthKey: 'test-auth-key' } as Record<string, unknown>,
  modify: vi.fn(() => true)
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

const routeFactories = {
  createBilibiliRoutes: () => express.Router(),
  createDouyinRoutes: () => express.Router(),
  createKuaishouRoutes: () => express.Router(),
  createXiaohongshuRoutes: () => express.Router()
}

// 路由把建造时收到的 cookie 回显出来，用例才能证明请求真落到了按当前 cookie 建的那份 Router 上
const createEchoRoutes = (cookie?: string | null) => express.Router().get('/ping', (_req, res) => {
  res.json({ cookie: cookie ?? null })
})

const createCountingRoutes = () => ({
  createBilibiliRoutes: vi.fn(createEchoRoutes),
  createDouyinRoutes: vi.fn(createEchoRoutes),
  createKuaishouRoutes: vi.fn(createEchoRoutes),
  createXiaohongshuRoutes: vi.fn(createEchoRoutes)
})

let serverModule: typeof import('../../src/module/server/index')
const temporaryDirectories: string[] = []

/** `/api` 与 `/amagi/api` 都挂了鉴权守卫，取数路由的用例一律要带上密钥 */
const authHeaders = { Authorization: `Bearer ${String(configMock.app.APIServerAuthKey)}` }

const closeServer = async (server: Server): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  })
}

const createVideoApp = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kkkkkk-server-'))
  temporaryDirectories.push(directory)
  const videoPath = join(directory, 'preview.mp4')
  await writeFile(videoPath, Buffer.from('0123456789'))

  return serverModule.createPluginServer({
    amagiRoutes: routeFactories,
    validateVideoRequest: filename => filename === 'preview.mp4' ? videoPath : null,
    getVideoPreview: () => undefined,
    markVideoPreviewRemoved: () => {}
  })
}

const PREVIEW_TOKEN = '0123456789abcdef'

/** 按令牌登记了一份预览的服务，依赖形状同 `Common` 那三个方法 */
const createTokenPreviewApp = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kkkkkk-server-'))
  temporaryDirectories.push(directory)
  const videoPath = join(directory, 'tmp_1700000000000.mp4')
  await writeFile(videoPath, Buffer.from('0123456789'))
  const preview = {
    token: PREVIEW_TOKEN,
    filename: 'tmp_1700000000000.mp4',
    filePath: videoPath,
    removeCache: false,
    createdAt: Date.now()
  }

  const app = serverModule.createPluginServer({
    amagiRoutes: routeFactories,
    validateVideoRequest: token => token === PREVIEW_TOKEN ? videoPath : null,
    getVideoPreview: token => token === PREVIEW_TOKEN ? preview : undefined,
    markVideoPreviewRemoved: () => {}
  })
  return { app, videoPath }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(async directory => {
    await rm(directory, { recursive: true, force: true })
  }))
})

beforeAll(async () => {
  serverModule = await import('../../src/module/server/index')
})

describe('createPluginServer', () => {
  it('creates an app without listening and serves the health route', async () => {
    const app = serverModule.createPluginServer({ amagiRoutes: routeFactories })
    const listenSpy = vi.spyOn(app, 'listen')

    expect(listenSpy).not.toHaveBeenCalled()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/health`)

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        ok: true,
        plugin: 'kkkkkk-10086',
        // 不写死版本号：这里要证明的是 health 路由把插件版本报出来了，
        // 不是某个具体版本。写死会让每次 release-please 撞版本号都挂一次。
        version: JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
      })
      expect(listenSpy).toHaveBeenCalledTimes(1)
    } finally {
      await closeServer(server)
    }
  })

  it('serves the complete registered video without a Range header', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/preview.mp4`)

      expect(response.status).toBe(200)
      expect(response.headers.get('accept-ranges')).toBe('bytes')
      expect(response.headers.get('content-length')).toBe('10')
      expect(await response.text()).toBe('0123456789')
    } finally {
      await closeServer(server)
    }
  })

  it('serves an isolated registered video through byte ranges', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/preview.mp4`, {
        headers: { Range: 'bytes=2-5' }
      })

      expect(response.status).toBe(206)
      expect(response.headers.get('content-range')).toBe('bytes 2-5/10')
      expect(await response.text()).toBe('2345')
    } finally {
      await closeServer(server)
    }
  })

  it('rejects a byte range that extends beyond the video', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/preview.mp4`, {
        headers: { Range: 'bytes=8-12' }
      })

      expect(response.status).toBe(416)
      expect(await response.text()).toBe('请求范围不满足')
    } finally {
      await closeServer(server)
    }
  })

  it('returns 404 for an unregistered filename', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/not-registered.mp4`)

      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({
        success: false,
        code: 404,
        message: '视频文件不存在或文件名非法'
      })
    } finally {
      await closeServer(server)
    }
  })

  // 令牌还在、文件已被 uploadFile 的 10 分钟定时器删掉：这是正常时序，不该是 500
  it('令牌有效但文件已被删掉时回 404', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'kkkkkk-server-'))
    temporaryDirectories.push(directory)
    const app = serverModule.createPluginServer({
      amagiRoutes: routeFactories,
      validateVideoRequest: token => token === PREVIEW_TOKEN ? join(directory, 'removed.mp4') : null,
      getVideoPreview: () => undefined,
      markVideoPreviewRemoved: () => {}
    })
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${PREVIEW_TOKEN}`)

      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ success: false, code: 404 })
    } finally {
      await closeServer(server)
    }
  })

  it('读盘在发出任何字节前就出错时回 404 JSON，不挂起也不带 video/mp4 头', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)
    const readSpy = vi.spyOn(fs, 'createReadStream').mockImplementation(() => {
      const stream = new Readable({ read () {} })
      setImmediate(() => stream.destroy(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })))
      return stream as fs.ReadStream
    })

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/preview.mp4`)

      expect(response.status).toBe(404)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(await response.json()).toMatchObject({ success: false, code: 404 })
    } finally {
      readSpy.mockRestore()
      await closeServer(server)
    }
  })

  it('传到一半读盘出错时掐断连接，客户端收到中断而不是等到超时', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)
    const readSpy = vi.spyOn(fs, 'createReadStream').mockImplementation(() => {
      const stream = new Readable({ read () {} })
      stream.push(Buffer.from('01234'))
      setImmediate(() => stream.destroy(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })))
      return stream as fs.ReadStream
    })

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/preview.mp4`)

      expect(response.status).toBe(200)
      // Content-Length 是 10、只到了 5 个字节：连接被掐断，读 body 必须报错
      await expect(response.text()).rejects.toThrow()
    } finally {
      readSpy.mockRestore()
      await closeServer(server)
    }
  })

  it('预览页用令牌拼视频流与 SSE 地址，不把磁盘文件名放进 URL', async () => {
    const { app } = await createTokenPreviewApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/ssr/video/${PREVIEW_TOKEN}`)
      const html = await response.text()

      expect(response.status).toBe(200)
      expect(html).toContain(`/kkk/v1/stream/${PREVIEW_TOKEN}`)
      expect(html).toContain(`/kkk/v1/video/${PREVIEW_TOKEN}/events`)
      expect(html).not.toContain('/kkk/v1/stream/tmp_1700000000000.mp4')
    } finally {
      await closeServer(server)
    }
  })

  it('预览页拿文件名访问是 404', async () => {
    const { app } = await createTokenPreviewApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/ssr/video/tmp_1700000000000.mp4`)

      expect(response.status).toBe(404)
    } finally {
      await closeServer(server)
    }
  })

  it('SSE 推送不带服务器本地路径与令牌', async () => {
    const { app, videoPath } = await createTokenPreviewApp()
    const server = app.listen(0)
    const controller = new AbortController()

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/video/${PREVIEW_TOKEN}/events`, {
        signal: controller.signal
      })
      const reader = response.body?.getReader()
      if (!reader) throw new Error('SSE response has no body')
      const { value } = await reader.read()
      const chunk = new TextDecoder().decode(value)
      const payload = JSON.parse(chunk.replace(/^data: /, '').trim()) as Record<string, unknown>

      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(payload).toMatchObject({ filename: 'tmp_1700000000000.mp4', removed: false })
      expect(payload).not.toHaveProperty('filePath')
      expect(payload).not.toHaveProperty('token')
      expect(chunk).not.toContain(videoPath.replaceAll('\\', '\\\\'))
    } finally {
      controller.abort()
      await closeServer(server)
    }
  })

  it('rebuilds a platform router when its cookie changes, and again when it changes back (only the current cookie is remembered)', async () => {
    const routes = createCountingRoutes()
    const app = serverModule.createPluginServer({ amagiRoutes: routes })
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const ping = async (prefix: string) => {
        const response = await fetch(`http://127.0.0.1:${address.port}${prefix}/bilibili/ping`, {
          headers: authHeaders
        })
        return response.json()
      }

      configMock.amagi.cookies.bilibili = 'SESSDATA=first'
      expect(await ping('/api')).toEqual({ cookie: 'SESSDATA=first' })
      expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
      expect(routes.createBilibiliRoutes).toHaveBeenLastCalledWith('SESSDATA=first')

      expect(await ping('/amagi/api')).toEqual({ cookie: 'SESSDATA=first' })
      expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)

      configMock.amagi.cookies.bilibili = 'SESSDATA=second'
      expect(await ping('/api')).toEqual({ cookie: 'SESSDATA=second' })
      expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(2)
      expect(routes.createBilibiliRoutes).toHaveBeenLastCalledWith('SESSDATA=second')

      configMock.amagi.cookies.bilibili = 'SESSDATA=first'
      expect(await ping('/amagi/api')).toEqual({ cookie: 'SESSDATA=first' })
      expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(3)
      expect(routes.createBilibiliRoutes).toHaveBeenLastCalledWith('SESSDATA=first')
      expect(routes.createDouyinRoutes).not.toHaveBeenCalled()
    } finally {
      delete configMock.amagi.cookies.bilibili
      await closeServer(server)
    }
  })
})

describe('API 鉴权守卫', () => {
  /**
   * 起一个带回显路由的服务，返回取数端点与预览端点各自的状态码取法。
   *
   * 两组端点必须在同一个 app 上测：守卫是 `app.use('/api', ...)` 挂的，
   * 分开起服务就证明不了「预览页没被这个守卫波及」。
   */
  const withServer = async (run: (port: number) => Promise<void>): Promise<void> => {
    const app = serverModule.createPluginServer({ amagiRoutes: createCountingRoutes() })
    const server = app.listen(0)
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      await run(address.port)
    } finally {
      await closeServer(server)
    }
  }

  it('没有密钥的取数请求一律 401，并带上 WWW-Authenticate', async () => {
    await withServer(async port => {
      for (const prefix of ['/api', '/amagi/api']) {
        const response = await fetch(`http://127.0.0.1:${port}${prefix}/bilibili/ping`)

        expect(response.status, prefix).toBe(401)
        expect(response.headers.get('www-authenticate')).toBe('Bearer')
        expect(await response.json()).toMatchObject({ success: false, code: 401 })
      }
    })
  })

  it('密钥不对也是 401', async () => {
    await withServer(async port => {
      const response = await fetch(`http://127.0.0.1:${port}/api/bilibili/ping`, {
        headers: { Authorization: 'Bearer wrong-key' }
      })

      expect(response.status).toBe(401)
    })
  })

  it('同长度但不相等的密钥同样 401', async () => {
    // 等长是刻意的：timingSafeEqual 要求两段等长，先各自 sha256 再比才不会在这里抛
    await withServer(async port => {
      const sameLength = 'x'.repeat(String(configMock.app.APIServerAuthKey).length)
      const response = await fetch(`http://127.0.0.1:${port}/api/bilibili/ping`, {
        headers: { Authorization: `Bearer ${sameLength}` }
      })

      expect(response.status).toBe(401)
    })
  })

  it('配置里没有密钥时拒绝访问，而不是放行', async () => {
    // 空密钥放行是最坏的失效方式：用户清掉配置后端口就对全网敞开，而且没有任何征兆
    const saved = configMock.app.APIServerAuthKey
    configMock.app.APIServerAuthKey = ''
    try {
      await withServer(async port => {
        const response = await fetch(`http://127.0.0.1:${port}/api/bilibili/ping`, {
          headers: { Authorization: 'Bearer anything' }
        })

        expect(response.status).toBe(401)
      })
    } finally {
      configMock.app.APIServerAuthKey = saved
    }
  })

  it('视频预览与健康检查不受守卫影响', async () => {
    // 这几条是发在聊天里给人直接点开的，挂上鉴权等于预览功能整个报废
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')

      const stream = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/preview.mp4`)
      expect(stream.status).toBe(200)

      const health = await fetch(`http://127.0.0.1:${address.port}/kkk/health`)
      expect(health.status).toBe(200)
    } finally {
      await closeServer(server)
    }
  })

  it('改了配置里的密钥立即生效，不用重启服务', async () => {
    // 守卫逐请求读配置就是为了这个：锅巴面板改完密钥，旧密钥必须马上失效
    await withServer(async port => {
      const ping = async (key: string) => (await fetch(`http://127.0.0.1:${port}/api/bilibili/ping`, {
        headers: { Authorization: `Bearer ${key}` }
      })).status

      expect(await ping('test-auth-key')).toBe(200)

      configMock.app.APIServerAuthKey = 'rotated-key'
      expect(await ping('test-auth-key')).toBe(401)
      expect(await ping('rotated-key')).toBe(200)

      configMock.app.APIServerAuthKey = 'test-auth-key'
    })
  })
})

describe('startPluginServer', () => {
  it('returns the same listener and only builds each platform router on first request, shared by both prefixes', async () => {
    const singletonRoutes = createCountingRoutes()

    const first = serverModule.startPluginServer({
      amagiRoutes: singletonRoutes,
      port: 0
    })

    try {
      const second = serverModule.startPluginServer({
        amagiRoutes: singletonRoutes,
        port: 0
      })

      expect(second).toBe(first)
      expect(singletonRoutes.createBilibiliRoutes).not.toHaveBeenCalled()
      expect(singletonRoutes.createDouyinRoutes).not.toHaveBeenCalled()
      expect(singletonRoutes.createKuaishouRoutes).not.toHaveBeenCalled()
      expect(singletonRoutes.createXiaohongshuRoutes).not.toHaveBeenCalled()

      await new Promise<void>(resolve => { first.listening ? resolve() : first.once('listening', resolve) })
      const address = first.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')

      const viaApi = await fetch(`http://127.0.0.1:${address.port}/api/bilibili/ping`, { headers: authHeaders })
      expect(await viaApi.json()).toEqual({ cookie: null })
      expect(singletonRoutes.createBilibiliRoutes).toHaveBeenCalledTimes(1)

      const viaAmagi = await fetch(`http://127.0.0.1:${address.port}/amagi/api/bilibili/ping`, { headers: authHeaders })
      expect(await viaAmagi.json()).toEqual({ cookie: null })
      expect(singletonRoutes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
      expect(singletonRoutes.createDouyinRoutes).not.toHaveBeenCalled()
    } finally {
      await serverModule.stopPluginServer()
    }
  })
})
