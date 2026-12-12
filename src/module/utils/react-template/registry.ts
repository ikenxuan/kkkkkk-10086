import { existsSync, statSync } from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { RenderContext } from '@/template-sdk/index'
import { PluginPath, TempPath } from '@/dir'
import { getErrorCode, getErrorMessage } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import type { CacheManager } from '@/module/utils/cache/workspace'
import { templateFonts } from '@/module/utils/render/template-fonts'
import { resolveReactTemplateRoute } from './routes'
import type { ReactTemplateRoute } from './types'

interface StandaloneRenderResult {
  success: boolean
  htmlPath: string
  error?: string
}

interface StandaloneRenderer {
  (templatePath: string, data: unknown, context?: RenderContext): Promise<StandaloneRenderResult>
}

interface StandaloneModule {
  createTemplateRenderer: (options?: {
    outputDir?: string
    htmlFileName?: 'fixed' | 'timestamp' | ((templatePath: string) => string)
    captureDir?: string
    extraStylePaths?: string[]
  }) => StandaloneRenderer
}

const standaloneEntry = join(PluginPath, 'lib', 'react-template', 'index.mjs')
const renderOutputRoot = join(TempPath, 'html')
let standaloneModulePromise: Promise<StandaloneModule> | undefined

const loadStandaloneModule = async (): Promise<StandaloneModule> => {
  if (!existsSync(standaloneEntry)) {
    throw new Error(`React standalone 模板构建不存在：${standaloneEntry}，请先执行 pnpm build`)
  }

  if (templateFonts.missing.length > 0) {
    kkkLogger.warn(`[Render] 字体包未解析到：${templateFonts.missing.join('、')}，模板将回退系统字体`)
  }

  const version = statSync(standaloneEntry).mtimeMs
  const module = await import(`${pathToFileURL(standaloneEntry).href}?v=${version}`) as Partial<StandaloneModule>
  if (typeof module.createTemplateRenderer !== 'function') {
    throw new Error(`React standalone 模板入口缺少 createTemplateRenderer 导出：${standaloneEntry}`)
  }
  return module as StandaloneModule
}

const getStandaloneModule = (): Promise<StandaloneModule> => {
  if (!standaloneModulePromise) {
    standaloneModulePromise = loadStandaloneModule().catch(error => {
      standaloneModulePromise = undefined
      throw error
    })
  }
  return standaloneModulePromise
}

/** `renderOutputRoot` 是宿主共用的 temp/html，只认这个前缀，别的插件的目录不碰 */
const RENDER_DIR_PREFIX = 'kkkkkk-10086-ktr-'

interface RenderDirSweepResult { removed: number, failed: number, firstFailure?: { code: string, path: string } }

/**
 * 删掉超龄的 ktr 渲染目录：进程在截图途中退出时，`cleanup` 来不及跑，目录就一直留着。
 *
 * 活着的渲染目录只存在一次截图的时长（秒级），按 mtime 超龄判残留就够，不用维护活目录集合。
 * 根目录读不了也只计一个失败、不抛：手动清缓存时 video 与 danmaku 已经删完，抛出去会让回复丢掉删除数。
 * @param maxAgeMs mtime 早于这么久以前的目录算残留
 * @returns 删掉的目录数、删除失败数，以及第一个失败的错误码与路径；根目录不存在时为 0/0
 */
export const sweepStaleRenderDirs = async (maxAgeMs: number): Promise<RenderDirSweepResult> => {
  const result: RenderDirSweepResult = { removed: 0, failed: 0 }

  const fail = (path: string, error: unknown): void => {
    result.failed++
    result.firstFailure ??= { code: getErrorCode(error) ?? 'UNKNOWN', path }
    kkkLogger.debug(`[Render] 清理 ktr 残留目录失败 ${path}: ${getErrorMessage(error)}`)
  }

  let entries
  try {
    entries = await readdir(renderOutputRoot, { withFileTypes: true })
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') fail(renderOutputRoot, error)
    return result
  }

  const threshold = Date.now() - maxAgeMs
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(RENDER_DIR_PREFIX)) continue
    const dir = join(renderOutputRoot, entry.name)
    try {
      if ((await lstat(dir)).mtimeMs >= threshold) continue
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      result.removed++
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') fail(dir, error)
    }
  }
  return result
}

export interface RenderReactTemplateResult {
  route: ReactTemplateRoute
  htmlPath: string
  cleanup: () => Promise<void>
}

export const renderReactTemplate = async (
  path: string,
  data: unknown,
  context: RenderContext,
  manager: Pick<CacheManager, 'createWorkspace'>
): Promise<RenderReactTemplateResult> => {
  const route = resolveReactTemplateRoute(path)
  if (!route) throw new Error(`未注册 React 模板路由：${path}`)

  const explicitCapture = process.env.KKK_TEMPLATE_CAPTURE === '1'
  const captureDirEnabled = explicitCapture || process.env.NODE_ENV === 'development'
  const workspace = await manager.createWorkspace(explicitCapture ? 'debug' : 'render')
  const outputDir = workspace.path
  const captureDir = captureDirEnabled ? join(outputDir, 'capture') : undefined

  try {
    const module = await getStandaloneModule()
    const renderTemplate = module.createTemplateRenderer({
      outputDir,
      htmlFileName: 'fixed',
      captureDir,
      // 字体样式表留在 node_modules 里，由 ktr 在渲染时读进 HTML，不进构建产物
      extraStylePaths: templateFonts.map(font => font.stylesheetPath)
    })
    const result = await renderTemplate(route, data, context)
    if (!result.success || !result.htmlPath) {
      throw new Error(result.error || `React standalone 模板渲染失败：${route}`)
    }
    return { route, htmlPath: result.htmlPath, cleanup: workspace.cleanup }
  } catch (error) {
    // 清理失败不能盖掉渲染错误，调用方要看的是后者
    await (explicitCapture ? workspace.release(0) : workspace.cleanup()).catch((cleanupError: unknown) => {
      kkkLogger.warn(`[Render] 渲染失败后清理临时目录失败（${outputDir}）：${getErrorMessage(cleanupError)}`)
    })
    throw error
  }
}
