import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginPath, TempPath } from '../../src/dir'

const screenshotFileMock = vi.hoisted(() => vi.fn())
const screenshotsFileMock = vi.hoisted(() => vi.fn())
const sliceTallImageMock = vi.hoisted(() => vi.fn())
const renderReactTemplateMock = vi.hoisted(() => vi.fn())
const resolveReactTemplateRouteMock = vi.hoisted(() => vi.fn())
const cleanupMock = vi.hoisted(() => vi.fn())
const getCacheManagerMock = vi.hoisted(() => vi.fn())
const cacheManagerMock = vi.hoisted(() => ({ createWorkspace: vi.fn() }))

const configMock = vi.hoisted(() => ({
  app: {
    renderScale: 100,
    RenderWaitTime: 30,
    multiPageRender: true,
    multiPageHeight: 9000,
    ambientCover: {
      coverOpacity: 0.7,
      edge: 0.9,
      middle: 0.2
    },
    cache: { debugHours: 13 }
  }
}))

vi.mock('../../src/runtime/puppeteer', () => ({
  default: {
    screenshotFile: screenshotFileMock,
    screenshotsFile: screenshotsFileMock
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/host/Common', () => ({ default: { useDarkTheme: () => true } }))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: {
    pluginPath: 'C:/yunzai/plugins/kkkkkk-10086',
    pluginName: 'kkkkkk-10086',
    version: '2.36.0',
    BotName: 'TRSS-Yunzai',
    hostDisplayName: 'JiuLi',
    BotVersion: '3.1.0'
  }
}))

vi.mock('../../src/module/utils/render/image-payload', () => ({
  // imageSlicer 从这里取读写图片字节的 helper；不 mock 会 No "readImageBytes" export
  readImageBytes: () => null,
  replaceImageBytes: (image: unknown) => image
}))

vi.mock('../../src/module/utils/render/image-slicer', () => ({
  sliceTallImage: sliceTallImageMock
}))

vi.mock('../../src/module/utils/react-template/index', () => ({
  renderReactTemplate: renderReactTemplateMock,
  resolveReactTemplateRoute: resolveReactTemplateRouteMock
}))

vi.mock('../../src/module/utils/cache/runtime', async () => {
  const actual = await vi.importActual<typeof import('../../src/module/utils/cache/runtime')>('../../src/module/utils/cache/runtime')
  return { ...actual, getCacheManager: getCacheManagerMock }
})

globalThis.logger = {
  error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

const { Render } = await import('../../src/module/utils/render/Render')
type ReactTemplateRoute = import('../../src/module/utils/react-template/types').ReactTemplateRoute

/**
 * standalone 运行时把文档写进自己的一次性目录，再把路径和清理函数一起交回来。
 * Render 不再拿到 HTML 字符串，所以这里模拟的是路径 + cleanup 这一对。
 */
const RENDERED_HTML_PATH = 'E:/Yunzai/temp/html/kkkkkk-10086-ktr-a1b2c3/index.html'
const renderedTemplate = (route = 'other/help') => ({
  route,
  htmlPath: RENDERED_HTML_PATH,
  cleanup: cleanupMock
})

beforeEach(() => {
  screenshotFileMock.mockReset()
  screenshotsFileMock.mockReset()
  renderReactTemplateMock.mockReset()
  getCacheManagerMock.mockReset().mockReturnValue(cacheManagerMock)
  cacheManagerMock.createWorkspace.mockReset()
  resolveReactTemplateRouteMock.mockReset()
  cleanupMock.mockReset()
  configMock.app.multiPageRender = true
  cleanupMock.mockResolvedValue(undefined)
  screenshotFileMock.mockResolvedValue({ type: 'image', file: 'single-rendered' })
  screenshotsFileMock.mockResolvedValue([{ type: 'image', file: 'rendered' }])
  sliceTallImageMock.mockReset()
  sliceTallImageMock.mockImplementation(async (image: unknown) => [image])
})

describe('Render React template routing', () => {
  it('sends a standalone React HTML file to the Yunzai Puppeteer host', async () => {
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockResolvedValue(renderedTemplate())

    const params = { title: 'Help' }
    const result = await Render('other/help', params)

    expect(renderReactTemplateMock).toHaveBeenCalledWith(
      'other/help',
      params,
      expect.objectContaining({
        scale: 1,
        theme: { mode: 'dark' },
        // 页脚版本信息一律注入，没有开关能关掉它（上游 ac96199）。
        // pluginName 是写死的显示名 `kkk`，与下面截图路由里的目录名 `kkkkkk-10086` 故意不同：
        // 一个是印在图上的品牌，一个是真实安装目录，用户改了目录名不该改掉每张图的页脚。
        version: expect.objectContaining({ pluginName: 'kkk' })
      }),
      cacheManagerMock
    )
    expect(renderReactTemplateMock.mock.calls[0]?.[3]).toBe(cacheManagerMock)
    expect(getCacheManagerMock).toHaveBeenCalledOnce()
    expect(getCacheManagerMock).toHaveBeenCalledWith(expect.objectContaining({
      htmlRoot: join(TempPath, basename(PluginPath), 'cache-workspace', 'html'),
      mediaRoot: join(TempPath, basename(PluginPath), 'cache-workspace', 'media'),
      policy: expect.objectContaining({ debugTtlMs: 13 * 60 * 60 * 1000 })
    }))
    const rendererData = renderReactTemplateMock.mock.calls[0]?.[1]
    expect(rendererData).toBe(params)
    expect(rendererData).toEqual({ title: 'Help' })
    expect(rendererData).not.toHaveProperty('useDarkTheme')
    // 一律走单图接口且 multiPage 必须是 false：宿主见到它为真就把 imgType 覆盖成 jpeg，
    // 卡片圆角外那圈透明像素会被合成成纯白。分片改由 sliceTallImage 自己做。
    expect(screenshotFileMock).toHaveBeenCalledWith(
      'kkkkkk-10086/react/other/help',
      RENDERED_HTML_PATH,
      expect.objectContaining({
        saveId: expect.stringMatching(/^help-[0-9a-f-]{36}$/),
        imgType: 'png',
        omitBackground: true,
        multiPage: false,
        pageGotoParams: { waitUntil: 'load', timeout: 30000 }
      })
    )
    expect(screenshotsFileMock).not.toHaveBeenCalled()
    expect(sliceTallImageMock).toHaveBeenCalledWith({ type: 'image', file: 'single-rendered' }, 9000)
    expect(cleanupMock).toHaveBeenCalledTimes(1)
    expect(result).toEqual([{ type: 'image', file: 'single-rendered' }])
  })

  it('injects Config.app.ambientCover into the React template context', async () => {
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockResolvedValue(renderedTemplate())

    await Render('other/help')

    expect(renderReactTemplateMock).toHaveBeenCalledWith(
      'other/help',
      expect.any(Object),
      expect.objectContaining({ ambientCover: configMock.app.ambientCover }),
      cacheManagerMock
    )
  })

  it('skips slicing when pagination is disabled', async () => {
    configMock.app.multiPageRender = false
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockResolvedValue(renderedTemplate())

    const result = await Render('other/help')

    expect(screenshotFileMock).toHaveBeenCalledWith(
      'kkkkkk-10086/react/other/help',
      RENDERED_HTML_PATH,
      expect.objectContaining({ multiPage: false, imgType: 'png', omitBackground: true })
    )
    expect(screenshotsFileMock).not.toHaveBeenCalled()
    // multiPageRender: false 的语义是「不要分片」，整张发出去
    expect(sliceTallImageMock).not.toHaveBeenCalled()
    expect(result).toEqual([{ type: 'image', file: 'single-rendered' }])
  })

  it('sends every slice when the capture is taller than multiPageHeight', async () => {
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockResolvedValue(renderedTemplate())
    sliceTallImageMock.mockResolvedValue([
      { type: 'image', file: 'slice-0' },
      { type: 'image', file: 'slice-1' }
    ])

    const result = await Render('other/help')

    expect(result).toEqual([
      { type: 'image', file: 'slice-0' },
      { type: 'image', file: 'slice-1' }
    ])
  })

  it('uses a distinct Puppeteer save id for concurrent renders of one route', async () => {
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockResolvedValue(renderedTemplate())

    await Promise.all([Render('other/help'), Render('other/help')])

    const first = screenshotFileMock.mock.calls[0]?.[2] as { saveId: string }
    const second = screenshotFileMock.mock.calls[1]?.[2] as { saveId: string }
    expect(first.saveId).not.toBe(second.saveId)
    expect(cleanupMock).toHaveBeenCalledTimes(2)
  })

  it('rejects an unregistered route instead of falling back to art-template', async () => {
    resolveReactTemplateRouteMock.mockReturnValue(undefined)

    // 故意绕过类型：`Render` 的第一个参数现在收窄成 ReactTemplateRoute，写死的野路由
    // 编译期就会红。但运行时那道 `if (!reactRoute) throw` 仍然要留着 —— 纯 JS 调用方、
    // 或者路由从表里删了而调用点还在，都只能靠它兜住，所以这里 cast 一下继续测运行时行为。
    await expect(Render('admin/index' as ReactTemplateRoute, { data: { ok: true } })).rejects.toThrow(
      '[Render] 未注册 React 模板路由：admin/index'
    )

    expect(renderReactTemplateMock).not.toHaveBeenCalled()
    expect(screenshotsFileMock).not.toHaveBeenCalled()
  })

  it('propagates React HTML generation failures without a legacy fallback', async () => {
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockRejectedValue(new Error('registry unavailable'))

    await expect(Render('other/help', { title: 'Help' })).rejects.toThrow(
      '[Render] React SSR 渲染失败（other/help）：registry unavailable'
    )

    // 渲染自身失败时 registry 已在内部清理过临时目录，Render 拿不到 cleanup 也不该调用。
    expect(cleanupMock).not.toHaveBeenCalled()
    expect(screenshotsFileMock).not.toHaveBeenCalled()
  })

  it('preserves the screenshot error when workspace cleanup also fails', async () => {
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockResolvedValue(renderedTemplate())
    const screenshotError = new Error('puppeteer crashed')
    cleanupMock.mockRejectedValue(new Error('workspace removal failed'))
    screenshotFileMock.mockRejectedValue(screenshotError)
    vi.mocked(logger.warn).mockClear()

    await expect(Render('other/help')).rejects.toBe(screenshotError)

    expect(cleanupMock).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logger.warn).mock.calls.some(args => args.join(' ').includes('workspace removal failed'))).toBe(true)
  })

  it('still returns the capture and only warns when removing the temp directory fails', async () => {
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockResolvedValue(renderedTemplate())
    cleanupMock.mockRejectedValue(new Error('EBUSY'))
    vi.mocked(logger.warn).mockClear()

    const result = await Render('other/help')

    expect(result).toEqual([{ type: 'image', file: 'single-rendered' }])
    expect(cleanupMock).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logger.warn).mock.calls.some(args => args.join(' ').includes('EBUSY'))).toBe(true)
  })

  it('returns false without any legacy fallback when a React capture fails', async () => {
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockResolvedValue(renderedTemplate())
    screenshotFileMock.mockResolvedValue(false)
    cleanupMock.mockRejectedValue(new Error('workspace removal failed'))
    vi.mocked(logger.warn).mockClear()

    const result = await Render('other/help')

    expect(result).toBe(false)
    expect(screenshotFileMock).toHaveBeenCalledTimes(1)
    expect(screenshotFileMock.mock.calls[0]?.[0]).toBe('kkkkkk-10086/react/other/help')
    expect(cleanupMock).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logger.warn).mock.calls.some(args => args.join(' ').includes('workspace removal failed'))).toBe(true)
  })

  // 上游 ac96199 把页脚版本信息改成强制常显，本仓跟进后 `RemoveWatermark` 这个开关
  // 连同隐水印一起没了。这条钉的是「没有任何开关能再把 ctx.version 关掉」——
  // 那张图的用途之一是拿去报 bug，版本号不能少。
  it('always injects the footer version info and returns the capture untouched', async () => {
    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    renderReactTemplateMock.mockResolvedValue(renderedTemplate())

    const result = await Render('other/help', {})

    expect(renderReactTemplateMock).toHaveBeenCalledWith(
      'other/help',
      {},
      expect.objectContaining({
        version: expect.objectContaining({
          pluginName: 'kkk',
          poweredBy: 'JiuLi',
          frameworkVersion: '3.1.0'
        })
      }),
      cacheManagerMock
    )
    // 成图原样返回：中间再没有会重编码的环节，圆角外那圈透明像素才留得住
    expect(result).toEqual([{ type: 'image', file: 'single-rendered' }])
  })

  it('keeps concurrent same-route workspaces isolated while one screenshot is pending and cleaned up first', async () => {
    const { renderReactTemplate } = await vi.importActual<typeof import('../../src/module/utils/react-template/registry')>('../../src/module/utils/react-template/registry')
    const { CacheManager, createCacheLifecycle } = await import('../../src/module/utils/cache/workspace')
    const root = await mkdtemp(join(tmpdir(), 'kkk-render-concurrent-'))
    const realManager = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 1,
      policy: { minAgeMs: 0 }
    })
    const makeDeferred = () => {
      let resolveDeferred!: () => void
      const promise = new Promise<void>(resolve => { resolveDeferred = resolve })
      return { promise, resolve: resolveDeferred }
    }
    const bothCapturing = makeDeferred()
    const gates = [makeDeferred(), makeDeferred()]
    const htmlPaths: Array<string | undefined> = [undefined, undefined]

    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    getCacheManagerMock.mockReturnValue(realManager)
    renderReactTemplateMock.mockImplementation(renderReactTemplate)
    screenshotFileMock.mockImplementation(async (_name: string, htmlPath: string) => {
      // 按内容绑定 gate 序号，避免两个并发渲染完成倒序导致 gates[0] 解锁 second 而死锁
      const html = readFileSync(htmlPath, 'utf8')
      const index = html.includes('Concurrent-Help-A') ? 0 : 1
      htmlPaths[index] = htmlPath
      if (htmlPaths[0] && htmlPaths[1]) bothCapturing.resolve()
      await gates[index]!.promise
      return { type: 'image', file: index === 0 ? 'rendered-A' : 'rendered-B' }
    })

    try {
      const pendingFirst = Render('other/help', { title: 'Concurrent-Help-A', list: [], menu: [] })
      const pendingSecond = Render('other/help', { title: 'Concurrent-Help-B', list: [], menu: [] })

      await bothCapturing.promise
      expect(dirname(htmlPaths[0]!)).not.toBe(dirname(htmlPaths[1]!))

      await realManager.sweep()
      expect(existsSync(htmlPaths[0]!)).toBe(true)
      expect(existsSync(htmlPaths[1]!)).toBe(true)

      gates[0]!.resolve()
      const firstResult = await pendingFirst
      expect(firstResult).toEqual([{ type: 'image', file: 'rendered-A' }])
      expect(existsSync(dirname(htmlPaths[0]!))).toBe(false)
      expect(existsSync(htmlPaths[1]!)).toBe(true)
      expect(readFileSync(htmlPaths[1]!, 'utf8')).toContain('Concurrent-Help-B')

      await realManager.sweep()
      expect(existsSync(htmlPaths[1]!)).toBe(true)

      gates[1]!.resolve()
      const secondResult = await pendingSecond
      expect(secondResult).toEqual([{ type: 'image', file: 'rendered-B' }])
      expect(existsSync(dirname(htmlPaths[1]!))).toBe(false)
    } finally {
      gates[0]!.resolve()
      gates[1]!.resolve()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('retains explicit capture snapshots until debugTtlMs expires even when Puppeteer capture throws or returns false', async () => {
    const { renderReactTemplate } = await vi.importActual<typeof import('../../src/module/utils/react-template/registry')>('../../src/module/utils/react-template/registry')
    const { CacheManager, createCacheLifecycle } = await import('../../src/module/utils/cache/workspace')
    const root = await mkdtemp(join(tmpdir(), 'kkk-render-capture-retain-'))
    const previousCapture = process.env.KKK_TEMPLATE_CAPTURE
    process.env.KKK_TEMPLATE_CAPTURE = '1'
    let now = Date.now()
    const debugTtlMs = 13 * 60 * 60 * 1000
    const realManager = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 1,
      now: () => now,
      policy: { debugTtlMs, minAgeMs: 0 }
    })
    const htmlPaths: string[] = []

    resolveReactTemplateRouteMock.mockReturnValue('other/help')
    getCacheManagerMock.mockReturnValue(realManager)
    renderReactTemplateMock.mockImplementation(renderReactTemplate)
    screenshotFileMock.mockImplementation(async (_name: string, htmlPath: string) => {
      const index = htmlPaths.push(htmlPath) - 1
      if (index === 0) throw new Error('puppeteer crashed')
      return false
    })

    try {
      await expect(Render('other/help', { title: 'Capture-Throw', list: [], menu: [] })).rejects.toThrow('puppeteer crashed')
      await expect(Render('other/help', { title: 'Capture-False', list: [], menu: [] })).resolves.toBe(false)

      expect(htmlPaths).toHaveLength(2)
      const [throwHtml, falseHtml] = htmlPaths
      if (!throwHtml || !falseHtml) throw new Error('expected two captured html paths')
      const throwJson = join(dirname(throwHtml), 'capture', 'other', 'help', 'data', 'captured.json')
      const falseJson = join(dirname(falseHtml), 'capture', 'other', 'help', 'data', 'captured.json')
      expect(existsSync(throwHtml)).toBe(true)
      expect(existsSync(throwJson)).toBe(true)
      expect(existsSync(falseHtml)).toBe(true)
      expect(existsSync(falseJson)).toBe(true)

      now += debugTtlMs - 1
      await realManager.sweep()
      expect(existsSync(throwHtml)).toBe(true)
      expect(existsSync(throwJson)).toBe(true)
      expect(existsSync(falseHtml)).toBe(true)
      expect(existsSync(falseJson)).toBe(true)

      now += 2
      await realManager.sweep()
      expect(existsSync(dirname(throwHtml))).toBe(false)
      expect(existsSync(dirname(falseHtml))).toBe(false)
    } finally {
      if (previousCapture === undefined) delete process.env.KKK_TEMPLATE_CAPTURE
      else process.env.KKK_TEMPLATE_CAPTURE = previousCapture
      await rm(root, { recursive: true, force: true })
    }
  })
})
