import type fs from 'node:fs'
import type { CacheManager } from '@/module/utils/cache/workspace'
import { createRequire } from 'node:module'
import type { Server } from 'node:http'
import cors from 'cors'
import express, {
  type Express,
  type Request,
  type RequestHandler,
  type Response
} from 'express'
import Config from '@/module/utils/config/Config'
import Common from '@/module/utils/host/Common'
import Version from '@/module/utils/diagnostics/Version'
import { KKK_PREFIX, templateFonts } from '@/module/utils/render/template-fonts'
import type { CookiesConfig } from '@/types/config'
import { createApiAuthGuard } from './auth'
import { getLocalIP } from './address'
import { sendNotFound } from './response'
import { renderVideoPreviewPage } from './video-preview'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { getErrorMessage } from '@/module/utils/primitives/error-message'

type VideoPreview = NonNullable<ReturnType<typeof Common.getVideoPreview>>

/** 方法的参数都是 `Common.registerVideoPreview` 签发的令牌，不是磁盘文件名 */
interface VideoPreviewDependencies {
  validateVideoRequest: (token: string, fallback?: VideoPreview) => string | null
  openVideoPreview: (token: string) => ReturnType<typeof Common.openVideoPreview>
  getVideoPreview: (token: string) => VideoPreview | undefined
  markVideoPreviewRemoved: (token: string) => void
}

/** require 拿到的是 any，类型只能从包身上取；手写一份签名会让上游改名、改签名拖到运行时才炸 */
type AmagiModule = Pick<typeof import('@ikenxuan/amagi'), 'createBilibiliRoutes' | 'createDouyinRoutes' | 'createKuaishouRoutes' | 'createXiaohongshuRoutes'>

/** 形参收窄成调用点实际传的 string：照抄包的形参（小红书还收会话对象）会把只收字符串的测试替身挡在注入口外 */
type AmagiRouteFactories = { [K in keyof AmagiModule]: (cookie: string) => ReturnType<AmagiModule[K]> }

interface PluginServerDependencies extends Partial<VideoPreviewDependencies> {
  amagiRoutes?: AmagiRouteFactories
  previewCacheManager?: CacheManager
  isPreviewAdmitted?: () => boolean
}

interface StartPluginServerOptions extends PluginServerDependencies {
  port?: number
}

const require = createRequire(import.meta.url)
let serverInstance: Server | null = null
let activePreviewContext: Pick<PluginServerDependencies, 'previewCacheManager' | 'isPreviewAdmitted'> = {}
let defaultAmagiRoutes: AmagiRouteFactories | undefined

const getDefaultAmagiRoutes = (): AmagiRouteFactories => {
  // 只断言成包自身的类型，再由赋值去对 AmagiRouteFactories：签名漂移在这里报 TS2322，直接断言成后者会把它盖住
  defaultAmagiRoutes ||= require('@ikenxuan/amagi') as typeof import('@ikenxuan/amagi')
  return defaultAmagiRoutes
}

const API_PREFIX = `${KKK_PREFIX}/v1`
const SSR_PREFIX = `${KKK_PREFIX}/ssr`

const getToken = (req: Request): string => {
  const raw = req.params.token
  return (Array.isArray(raw) ? raw[0] : raw) ?? ''
}

/**
 * 把视频文件流给响应，读盘出错时收尾。
 *
 * 不用 `stream.pipeline`：它在源出错时直接销毁响应，还没发头的那种错就没法回 404 了。
 * 不挂 error 监听的话，读盘错误会变成宿主的 uncaughtException，响应一直挂到客户端超时。
 * @param res 响应；200 分支的头在第一块数据写出前都还能改
 * @param stream 视频文件的读流
 * @param release 源流关闭 fd 后归还本次读取的租约
 */
const pipeVideo = (res: Response, stream: fs.ReadStream, release: () => Promise<void>): void => {
  stream.once('close', () => {
    release().catch(error => kkkLogger.warn(`[视频预览] 归还读取租约失败: ${getErrorMessage(error)}`))
  })
  stream.once('error', error => {
    kkkLogger.warn(`[视频预览] 读取视频文件失败: ${getErrorMessage(error)}`)
    if (res.destroyed) return
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.removeHeader('Content-Type')
    res.removeHeader('Content-Length')
    sendNotFound(res, '视频文件不存在或文件名非法')
  })
  // 客户端中途断开时 pipe 不会销毁源，fd 要等 GC 才放
  res.once('close', () => stream.destroy())
  stream.pipe(res)
}

const createStreamVideo = (dependencies: VideoPreviewDependencies) => async (
  req: Request,
  res: Response
): Promise<void> => {
  const opened = await dependencies.openVideoPreview(getToken(req))
  if (!opened) {
    if (!res.destroyed) sendNotFound(res, '视频文件不存在或文件名非法')
    return
  }
  const { handle, size, release } = opened
  let handedOff = false
  try {
    if (res.destroyed) return
    const range = req.headers.range
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Type', 'video/mp4')

    if (!range) {
      const stream = handle.createReadStream()
      res.setHeader('Content-Length', size)
      handedOff = true
      pipeVideo(res, stream, release)
      return
    }

    const [startText, endText] = range.replace(/bytes=/, '').split('-')
    const start = Number.parseInt(startText || '0', 10)
    const end = endText ? Number.parseInt(endText, 10) : size - 1
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || end >= size) {
      res.status(416).send('请求范围不满足')
      return
    }

    const stream = handle.createReadStream({ start, end })
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': end - start + 1,
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes'
    })
    handedOff = true
    pipeVideo(res, stream, release)
  } catch {
    if (!res.destroyed) {
      res.removeHeader('Content-Type')
      res.removeHeader('Content-Length')
      sendNotFound(res, '视频文件不存在或文件名非法')
    }
  } finally {
    if (!handedOff) {
      try { await handle.close() } finally { await release() }
    }
  }
}

const createRenderVideoPage = (dependencies: VideoPreviewDependencies) => (
  req: Request,
  res: Response
): void => {
  const token = getToken(req)
  const videoPath = dependencies.validateVideoRequest(token)
  const preview = dependencies.getVideoPreview(token)
  if (!videoPath || !preview) {
    sendNotFound(res, '视频文件不存在或文件名非法')
    return
  }

  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.send(renderVideoPreviewPage({
    filename: preview.filename,
    videoUrl: `${API_PREFIX}/stream/${encodeURIComponent(token)}`,
    removeCache: preview.removeCache,
    createdAt: preview.createdAt,
    expireAt: preview.expireAt ?? (preview.removeCache ? preview.createdAt + 10 * 60 * 1000 : undefined),
    eventsUrl: `${API_PREFIX}/video/${encodeURIComponent(token)}/events`,
    fontStylesheetUrls: templateFonts.map(font => font.stylesheetUrl)
  }))
}

const createVideoEvents = (dependencies: VideoPreviewDependencies) => (
  req: Request,
  res: Response
): void => {
  const token = getToken(req)
  const info = dependencies.getVideoPreview(token)
  if (!info) {
    sendNotFound(res, '预览信息不存在')
    return
  }

  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()

  const sendPayload = (): boolean => {
    const current = dependencies.getVideoPreview(token) || info
    const now = Date.now()
    const remainingMs = current.expireAt ? Math.max(current.expireAt - now, 0) : null
    const removed = Boolean(current.removedAt) || !dependencies.validateVideoRequest(token, current)
    if (removed && !current.removedAt) dependencies.markVideoPreviewRemoved(token)
    // 只发送公开字段，文件与工作区身份留在服务端
    const { filename, removeCache, createdAt, expireAt, removedAt } = current
    res.write(`data: ${JSON.stringify({ filename, removeCache, createdAt, expireAt, removedAt, remainingMs, removed, serverNow: now })}\n\n`)
    return removed
  }

  if (sendPayload()) {
    res.end()
    return
  }

  const timer = setInterval(() => {
    if (sendPayload()) {
      clearInterval(timer)
      res.end()
    }
  }, 1000)

  res.on('close', () => clearInterval(timer))
}

/**
 * 把 amagi 的路由工厂包成逐请求读 cookie 的 handler。
 *
 * 工厂把 cookie 烤进 Router，挂载时读一次就等于用户改完 cookies.yaml 还得重启 bot；
 * 而每次请求都 `createXxxRoutes` 又会逐请求新建一个 Express Router，所以按 cookie 字符串记一份，变了才重建。
 * @param platform 取哪个平台的 cookie
 * @param createRoutes 该平台的 amagi 路由工厂
 * @returns 可直接 `app.use` 的 handler；同一平台的两个前缀挂同一个，记忆共用
 */
const createAmagiHandler = (
  platform: keyof CookiesConfig,
  createRoutes: AmagiRouteFactories[keyof AmagiRouteFactories]
): RequestHandler => {
  let current: { cookie: string | undefined, router: RequestHandler } | undefined
  return (req, res, next) => {
    const cookies = Config.amagi?.cookies || Config.cookies || {}
    const cookie = cookies[platform]
    if (!current || current.cookie !== cookie) current = { cookie, router: createRoutes(cookie) }
    current.router(req, res, next)
  }
}

const mountAmagiRoutes = (
  app: Express,
  routes: AmagiRouteFactories
): void => {
  const bilibili = createAmagiHandler('bilibili', routes.createBilibiliRoutes)
  const douyin = createAmagiHandler('douyin', routes.createDouyinRoutes)
  const kuaishou = createAmagiHandler('kuaishou', routes.createKuaishouRoutes)
  const xiaohongshu = createAmagiHandler('xiaohongshu', routes.createXiaohongshuRoutes)

  app.use('/amagi/api/bilibili', bilibili)
  app.use('/amagi/api/douyin', douyin)
  app.use('/amagi/api/kuaishou', kuaishou)
  app.use('/amagi/api/xiaohongshu', xiaohongshu)

  app.use('/api/bilibili', bilibili)
  app.use('/api/douyin', douyin)
  app.use('/api/kuaishou', kuaishou)
  app.use('/api/xiaohongshu', xiaohongshu)
}

export const createPluginServer = (
  overrides: PluginServerDependencies = {}
): Express => {
  const {
    amagiRoutes = getDefaultAmagiRoutes(),
    previewCacheManager,
    isPreviewAdmitted,
    ...videoOverrides
  } = overrides
  const dependencies: VideoPreviewDependencies = {
    validateVideoRequest: (token, fallback) => Common.validateVideoRequest(token, previewCacheManager, fallback),
    openVideoPreview: token => Common.openVideoPreview(token, previewCacheManager),
    getVideoPreview: token => Common.getVideoPreview(token),
    markVideoPreviewRemoved: token => Common.markVideoPreviewRemoved(token),
    ...videoOverrides
  }
  const previewAdmissionGuard: RequestHandler = (_req, res, next) => {
    if (isPreviewAdmitted && !isPreviewAdmitted()) {
      const message = '插件热切换或部分停止期间暂不接纳新预览请求'
      res.status(503).json({ success: false, code: 503, message, error: message })
      return
    }
    next()
  }
  const app = express()
  app.use(cors())

  // 守卫必须在路由之前：这两组会把用户的 cookie 带去上游平台，而预览页与字体静态资源是给人点开看的，不加
  const authGuard = createApiAuthGuard()
  app.use('/api', authGuard)
  app.use('/amagi/api', authGuard)

  app.use(express.json({ limit: '10mb' }))
  app.use(express.urlencoded({ extended: true }))

  // 挂包根而不是 css 子目录：样式表里的 ../fonts/* 相对引用要靠包根才解析得出来
  for (const font of templateFonts) {
    app.use(font.mountPath, express.static(font.root, { maxAge: '1d' }))
  }

  mountAmagiRoutes(app, amagiRoutes)

  app.get(`${API_PREFIX}/stream/:token`, previewAdmissionGuard, createStreamVideo(dependencies))
  app.get(`${API_PREFIX}/video/:token/events`, previewAdmissionGuard, createVideoEvents(dependencies))
  app.get(`${SSR_PREFIX}/video/:token`, previewAdmissionGuard, createRenderVideoPage(dependencies))

  app.get(KKK_PREFIX, (_req, res) => {
    res.json({
      ok: true,
      plugin: Version.pluginName,
      version: Version.version,
      message: 'Web 配置面板已迁移到锅巴面板'
    })
  })

  app.get(`${KKK_PREFIX}/health`, (_req, res) => {
    res.json({ ok: true, plugin: Version.pluginName, version: Version.version })
  })

  return app
}

export const startPluginServer = (
  options: StartPluginServerOptions = {}
): Server => {
  if ('previewCacheManager' in options) activePreviewContext.previewCacheManager = options.previewCacheManager
  if ('isPreviewAdmitted' in options) activePreviewContext.isPreviewAdmitted = options.isPreviewAdmitted
  if (serverInstance) return serverInstance

  const {
    port = Number(Config.amagi?.APIServerPort || Config.app.APIServerPort || 4567),
    previewCacheManager: _previewCacheManager,
    isPreviewAdmitted: _isPreviewAdmitted,
    ...dependencies
  } = options
  const app = createPluginServer({
    ...dependencies,
    validateVideoRequest: dependencies.validateVideoRequest ?? ((token, fallback) => Common.validateVideoRequest(token, activePreviewContext.previewCacheManager, fallback)),
    openVideoPreview: dependencies.openVideoPreview ?? (token => Common.openVideoPreview(token, activePreviewContext.previewCacheManager)),
    isPreviewAdmitted: () => activePreviewContext.isPreviewAdmitted
      ? activePreviewContext.isPreviewAdmitted()
      : true
  })
  const server = app.listen(port, () => {
    // 取实际绑定的端口而不是入参：传 0 让系统分配时，入参那个 0 印出来是错的
    const bound = server.address()
    const boundPort = bound && typeof bound !== 'string' ? bound.port : port
    // `listen` 不传 host 绑的是全部网卡，只印 127.0.0.1 会让人以为外面连不上，而扫码登录正是要从局域网连
    kkkLogger.info(`[${Version.pluginName}] API 服务已启动：http://127.0.0.1:${boundPort}（局域网 http://${getLocalIP()}:${boundPort}）`)
    kkkLogger.info(`[${Version.pluginName}] 视频预览：http://127.0.0.1:${boundPort}${SSR_PREFIX}/video/<令牌>（每次上传视频时日志里会给出完整路径）`)
  })
  serverInstance = server
  server.on('error', error => {
    if (serverInstance === server && !server.listening) {
      serverInstance = null
      activePreviewContext = {}
    }
    kkkLogger.error(`[${Version.pluginName}] API 服务启动失败`, error)
  })
  return server
}

/**
 * 只认已经监听的实例，避免把配置端口或失败启动的实例编进二维码。
 * @returns 实际监听端口；未监听或不是 TCP 地址时为 undefined
 */
export const pluginServerPort = (): number | undefined => {
  const server = serverInstance
  if (!server?.listening) return undefined
  const bound = server.address()
  return bound && typeof bound !== 'string' ? bound.port : undefined
}

/**
 * 关掉 API 服务并放掉端口。
 *
 * 热重载要用：`serverInstance` 是模块级的，新一代拿到的是 `null`，
 * 于是 `startPluginServer` 会对同一个端口再 `listen` 一次并撞上 `EADDRINUSE`。
 * 所以换代前必须由这里把旧代的监听关掉。
 *
 * 等 `close` 回调而不是发完就走：`listen` 的句柄没真正释放时，
 * 新一代的 `listen` 依旧会撞端口。
 * @param timeoutMs 等 `close` 回调的最长时间；掐完连接只差一次 TCP 关闭往返，
 *   3 秒是留给半关闭 socket 的余量，比 livePreview 那种等业务收尾的短一个量级
 * @returns 关掉了监听时为 true（超时放手也算，此时端口未必已经放掉）；本来就没起服务时为 false
 */
export const stopPluginServer = async (timeoutMs = 3_000): Promise<boolean> => {
  const server = serverInstance
  if (!server) return false
  serverInstance = null
  activePreviewContext = {}

  const closed = new Promise<void>(resolve => { server.close(() => resolve()) })
  // close 的回调要等既有连接全断开，而 SSE 预览（createVideoEvents）只在预览被移除或文件消失时才 res.end()：不主动掐掉就永远等不到 resolve
  server.closeAllConnections()
  await Promise.race([
    closed,
    // 半关闭的 socket 也得放手：runDisposers 串行 await 且无超时，卡在这一条会让登记得更早的副作用全撤不掉
    new Promise<void>(resolve => { setTimeout(resolve, timeoutMs).unref?.() })
  ])
  return true
}
