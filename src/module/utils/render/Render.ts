import { randomUUID } from 'node:crypto'
import puppeteer from '@/runtime/puppeteer'
import { getBuildMetadata } from '@/module/tooling/build-metadata'
import { sliceTallImage } from './image-slicer'
import { getInstallState, getReleaseChannel } from '@/module/tooling/release-channel'
import { getCacheManager, resolveProductionCacheOptions } from '@/module/utils/cache/runtime'
import { Config } from '@/module/utils/index'
import { resolveRenderTheme } from './cover-theme'
import { renderReactTemplate, resolveReactTemplateRoute } from '@/module/utils/react-template/index'
import type { ReactTemplateRoute, TemplateParams } from '@/module/utils/react-template/types'
import Version from '@/module/utils/diagnostics/Version'
import { readImageBytes, type ImageMessage } from './image-payload'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { readImageSize } from '@/module/utils/media/sharp-loader'
import { getUpdateState } from '@/module/utils/diagnostics/update-check'
// 只为副作用：import 即给 richtext 注册 Unicode emoji 图源解析器，见 ./emojiAssets
import './emoji-assets'

const getRenderScale = (pct = 1): number => {
  const renderScale = Math.min(2, Math.max(0.5, Number(Config.app.renderScale) / 100))
  return pct * renderScale
}

const getRenderTimeout = (): number => {
  const seconds = Number(Config.app.RenderWaitTime)
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000
}

const getMultiPageHeight = (): number => {
  const height = Number(Config.app.multiPageHeight)
  return Number.isFinite(height) && height > 0 ? height : 12000
}

/**
 * 截一张成图，超高时自己切片。
 *
 * 一律走宿主的单图接口，不用它的 `screenshots`：宿主只要看到 `multiPage` 为真就把编码
 * 强制改成 jpeg（renderers/puppeteer/lib/puppeteer.js:212-215，我们传的 imgType: 'png'
 * 被直接覆盖），jpeg 没有 alpha，卡片圆角外那圈透明像素会被合成成纯白 —— 实测
 * rgba(255,255,255,255)，也就是成图四角的白三角。而它的分片路径还会从截元素改成截视口，
 * 把卡片没盖住的区域一起拍进去。
 *
 * 所以分片改成自己做：拿单张 png，再按 `multiPageHeight` 用 sharp 纵向切，
 * alpha 全程留得住，圆角在首片和末片上照常成立。
 * `multiPageRender: false` 的语义不变 —— 那是「不要分片」，此时整张发出去。
 */
const captureImages = async (
  name: string,
  htmlPath: string,
  data: Record<string, unknown>
): Promise<ImageMessage[] | false> => {
  const image = await puppeteer.screenshotFile(name, htmlPath, data)
  if (!image) return false
  if (Config.app.multiPageRender === false) return [image]
  return await sliceTallImage(image, getMultiPageHeight())
}

/**
 * 尺寸先读 PNG 头，非 PNG 或头校验不过才回落 sharp：每次渲染都走这里，PNG 成图读 33 字节头就不用加载 sharp；
 * 换了编码也不会静默读成 unknown，因为非 PNG 交给 sharp 去认。
 *
 * 一条日志不值一次渲染失败：读不到字节或 sharp 不可用时跳过那一片，sharp 抛错则整条日志不打。
 *
 * @param images 成图消息段；`false`（截图失败）时什么都不打
 */
const logImageStats = async (images: ImageMessage[] | false): Promise<void> => {
  if (!images) return
  try {
    const lines: string[] = []
    for (const [index, image] of images.entries()) {
      const bytes = readImageBytes(image)
      if (!bytes) continue
      const size = await readImageSize(bytes)
      if (!size) continue
      const { format, width, height } = size
      const sizeMb = (bytes.length / (1024 * 1024)).toFixed(3)
      const dimensions = width && height ? `${width}x${height}` : 'unknown'
      lines.push(`  [${index + 1}] 类型: ${format ?? 'unknown'}, 大小: ${sizeMb}MB, 尺寸: ${dimensions}`)
    }
    if (!lines.length) return
    kkkLogger.debug(`[Render] 图片处理完成，准备入队发送:\n共 ${images.length} 张图片:\n${lines.join('\n')}`)
  } catch (error: unknown) {
    kkkLogger.debug(`[Render] 成图统计失败，跳过入队日志：${getErrorMessage(error)}`)
  }
}

/**
 * 渲染一张模板图。
 *
 * `templatePath` 收窄成 {@link ReactTemplateRoute}，写错路由名不用等运行时抛错；
 * `params` 按路由查 {@link TemplateParams}，登记过契约的路由少传、多传、类型不对都会红。
 * 契约表只在 `pnpm typecheck:render` 那个 program 里填满，构建时是空表、退回宽松校验，
 * 原因见 `react-template/types.ts`。
 */
export const Render = async <R extends ReactTemplateRoute> (
  templatePath: R,
  params: TemplateParams<R> = {} as TemplateParams<R>
): Promise<ImageMessage[] | false> => {
  const reactRoute = resolveReactTemplateRoute(templatePath)
  if (!reactRoute) {
    throw new Error(`[Render] 未注册 React 模板路由：${templatePath}`)
  }
  const useDarkTheme = await resolveRenderTheme(reactRoute, params)
  // 页脚的版本信息一律带上（上游 ac96199：所有图片强制展示底部版本信息）；短提交号取构建时烘进 build-metadata.json 的源码提交 —— master / preview 分支的 git 历史是产物历史、问本地 git 拿不到源码提交号，而 lib/ 就是那次构建出来的，这个号描述的正是「现在跑的是哪份代码」；'unknown' 是 build-metadata 在没有 git 时写下的占位，别让它印成 -gunknown
  const buildMetadata = getBuildMetadata()
  const commitId = buildMetadata?.shortCommitHash && buildMetadata.shortCommitHash !== 'unknown'
    ? buildMetadata.shortCommitHash
    : undefined
  // 工作区状态来自安装目录自己的 git 仓库；测不出来时两个字段都是 null，页脚对应那两段就不显示（见 release-channel.ts 里为什么 null 不等于干净）
  const installState = getInstallState()
  const version: Record<string, unknown> = {
    plugin: 'yunzai-plugin',
    // 页脚显示名写死成 `kkk`（照搬上游）：Version.pluginName 是 basename(pluginPath)，拿它当显示名会让「用户把目录改了名」直接印到每张图上，而它同时还在拼临时目录与截图模板路由
    pluginName: 'kkk',
    pluginVersion: Version.version,
    commitId,
    commitsAhead: installState.ahead ?? undefined,
    dirty: installState.dirty === true,
    releaseType: getReleaseChannel(),
    poweredBy: Version.hostDisplayName,
    frameworkVersion: Version.BotVersion,
    hasUpdate: getUpdateState().hasUpdate
  }

  let rendered: Awaited<ReturnType<typeof renderReactTemplate>>
  try {
    rendered = await renderReactTemplate(
      reactRoute,
      params,
      {
        scale: getRenderScale(params.scale ?? 1),
        theme: { mode: useDarkTheme ? 'dark' : 'light' },
        ambientCover: Config.app.ambientCover,
        version
      },
      getCacheManager(resolveProductionCacheOptions(Config.app))
    )
  } catch (error: unknown) {
    const message = getErrorMessage(error)
    throw new Error(`[Render] React SSR 渲染失败（${reactRoute}）：${message}`, { cause: error })
  }

  const saveStem = reactRoute.split('/').pop()?.replace(/[^a-zA-Z0-9_-]/g, '-') || 'template'
  const screenshotData: Record<string, unknown> = {
    saveId: `${saveStem}-${randomUUID()}`,
    imgType: 'png',
    omitBackground: true,
    // 一定要是 false：宿主见到它为真就把 imgType 覆盖成 jpeg，alpha 就没了；分片由 captureImages 自己用 sharp 做，宿主的 multiPageHeight 因此也不需要
    multiPage: false,
    pageGotoParams: {
      waitUntil: 'load',
      timeout: getRenderTimeout()
    }
  }

  let images: ImageMessage[] | false
  try {
    images = await captureImages(
      `${Version.pluginName}/react/${reactRoute}`,
      rendered.htmlPath,
      screenshotData
    )
  } finally {
    await rendered.cleanup().catch((error: unknown) => {
      // 图已经截好，删不掉临时目录只记一笔，残留由定时清扫兜底
      kkkLogger.warn(`[Render] 删除渲染临时目录失败（${rendered.htmlPath}）：${getErrorMessage(error)}`)
    })
  }

  await logImageStats(images)

  // 成图原样返回：`captureImages` 拿到的就是带 alpha 的 png，圆角外那圈透明像素到这里为止没有任何再编码的环节。以后要在这条线上加后处理，先确认它保得住 alpha，否则四角会变成白三角（`image-slicer.ts` 开头记了宿主分片是怎么把它弄没的）
  return images
}
