import { isAbsolute, relative, sep } from 'node:path'

import { kkkLogger } from '@/module/utils/primitives/logger'
import { importHost } from './import-host'
import { convertScreenshotToPng, ensureImageSegment, withPngScreenshot } from './screenshot-options'

const STATIC_HTML_FILE_KEY = '__kkkStaticHtmlFile'

export interface ScreenshotResult {
  [key: string]: unknown
}

export interface HostPuppeteer {
  screenshot(name: string, data: Record<string, unknown>): Promise<ScreenshotResult | false>
  screenshots(name: string, data: Record<string, unknown>): Promise<ScreenshotResult[] | false>
  screenshotFile(
    name: string,
    htmlPath: string,
    data: Record<string, unknown>
  ): Promise<ScreenshotResult | false>
  screenshotsFile(
    name: string,
    htmlPath: string,
    data: Record<string, unknown>
  ): Promise<ScreenshotResult[] | false>
}

interface HostPuppeteerModule {
  default: HostPuppeteerBase
}

interface HostPuppeteerBase {
  screenshot(name: string, data: Record<string, unknown>): Promise<ScreenshotResult | false>
  screenshots(name: string, data: Record<string, unknown>): Promise<ScreenshotResult[] | false>
}

type DealTemplate = (name: string, data: Record<string, unknown>) => string | false

interface TemplateRenderer {
  dealTpl?: DealTemplate
}

interface YunzaiPuppeteer extends HostPuppeteerBase, TemplateRenderer {
  renderers?: Map<string, TemplateRenderer>
}

const { default: hostPuppeteer } = await importHost<HostPuppeteerModule>('lib', 'puppeteer', 'puppeteer.js')
  .catch((error: unknown) => {
    kkkLogger.error('[puppeteer] 宿主渲染器 lib/puppeteer/puppeteer.js 加载失败，KKK 的截图功能完全不可用', error)
    throw error
  })
// 宿主 `getRenderer()` 取不到具名后端时的回落值随版本变（lib/renderer/loader.js，2d1652a 前是 `|| {}`，之后是调度器本身 `|| this`），不能假定拿到的就是带截图接口的后端
const yunzaiPuppeteer = hostPuppeteer as YunzaiPuppeteer | undefined
if (typeof yunzaiPuppeteer?.screenshot !== 'function' || typeof yunzaiPuppeteer.screenshots !== 'function') {
  kkkLogger.error('[puppeteer] 宿主渲染后端没有 screenshot/screenshots 接口，截图会在调用时报错。常见成因：renderers/ 下的后端加载失败，或配置里 renderer.name 和实际后端对不上')
}

/**
 * 宿主旧渲染器会拿 art-template 预处理每一个 `tplFile`。
 * 这里只拦 KKK 显式标记过的独立文档，原样返回相对渲染器的路径；
 * 普通 Yunzai 模板仍走宿主自己的 `dealTpl`。
 */
// 调度模式下拿到的调度器自己没有 dealTpl（宿主 lib/renderer/loader.js 的 `|| this`），真正预处理模板的是 renderers 里的每个后端，所以两层都要装
const templateRenderers = new Set<TemplateRenderer>([
  ...(yunzaiPuppeteer ? [yunzaiPuppeteer] : []),
  ...(yunzaiPuppeteer?.renderers?.values() ?? [])
])
let staticHtmlBypassInstalled = false
for (const renderer of templateRenderers) {
  const originalDealTemplate = renderer.dealTpl
  if (typeof originalDealTemplate !== 'function') continue
  staticHtmlBypassInstalled = true
  renderer.dealTpl = (name, data) => {
    const staticHtmlPath = data[STATIC_HTML_FILE_KEY]
    if (typeof staticHtmlPath === 'string') {
      const relativePath = relative(process.cwd(), staticHtmlPath)
      const escapesRoot = relativePath === '..' ||
        relativePath.startsWith(`..${sep}`) ||
        isAbsolute(relativePath)
      if (relativePath && !escapesRoot) {
        return `./${relativePath.split(sep).join('/')}`
      }
      return false
    }
    return originalDealTemplate.call(renderer, name, data)
  }
}
if (!staticHtmlBypassInstalled) {
  kkkLogger.error('[puppeteer] 宿主渲染后端缺少 dealTpl，KKK 的静态文档拦截没能装上：截图会被宿主 art-template 重新编译并另存到 temp/html/<name>/ 下，相对路径的样式表与字体随之失效，成图没有样式')
}

const withStaticHtml = (
  htmlPath: string,
  data: Record<string, unknown>
): Record<string, unknown> => ({
  ...withPngScreenshot(data),
  tplFile: htmlPath,
  [STATIC_HTML_FILE_KEY]: htmlPath
})

/**
 * 转 png 之后再补 segment 包裹。
 *
 * 顺序不能反：`convertScreenshotToPng` 认得裸 Buffer，也认得消息段，两种都能处理；
 * 但先包裹的话 `setPayload` 会把结果写回 `file` 字段，多绕一圈没有好处。
 * 反过来说包裹必须发生在返回给调用方之前 —— 宿主给的是裸 Buffer，
 * 适配器不认（详见 `ensureImageSegment` 的注释）。
 */
const toSendableImage = async (image: ScreenshotResult): Promise<ScreenshotResult> =>
  ensureImageSegment(await convertScreenshotToPng(image))

const puppeteer: HostPuppeteer = {
  screenshot: async (name, data) => {
    const image = await hostPuppeteer.screenshot(name, withPngScreenshot(data))
    return image ? await toSendableImage(image) : image
  },
  screenshots: async (name, data) => {
    const images = await hostPuppeteer.screenshots(name, withPngScreenshot(data))
    return images ? await Promise.all(images.map(toSendableImage)) : images
  },
  screenshotFile: async (name, htmlPath, data) => {
    const image = await hostPuppeteer.screenshot(name, withStaticHtml(htmlPath, data))
    return image ? await toSendableImage(image) : image
  },
  screenshotsFile: async (name, htmlPath, data) => {
    const images = await hostPuppeteer.screenshots(name, withStaticHtml(htmlPath, data))
    return images ? await Promise.all(images.map(toSendableImage)) : images
  }
}

export default puppeteer
