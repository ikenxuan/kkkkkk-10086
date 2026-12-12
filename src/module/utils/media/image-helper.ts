import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import axios, { type AxiosRequestConfig } from 'axios'
import { currentMediaCacheManager, resolveEffectiveRemoveCache } from '@/module/utils/cache/media-scope'
import { getCurrentCacheManager } from '@/module/utils/cache/runtime'
import Common, { type LegacyFileIdentity } from '@/module/utils/host/Common'
import Config, { resolveProxy } from '@/module/utils/config/Config'
import { runWithDownloadSlot } from '@/module/utils/Network/DownloadBudget'
import { RequestTimeoutError, runWithRequestGuard } from '@/module/utils/Network/request-guard'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { sanitizeFilenameSegment } from './filename'
import { baseHeaders } from '@/module/utils/Network/index'
import { kkkLogger } from '@/module/utils/primitives/logger'

const IMAGE_EXT_RE = /\.(jpg|jpeg|png|gif|webp|bmp)$/i

export interface ImageProcessingContext {
  signal: AbortSignal
  onTempFile?: (path: string) => void
  onDownloadTimeout?: () => void
}

// 这里只清洗标题本身，扩展名由 getExtension 单独决定，所以用 segment 版；清洗规则（含 shell 元字符）统一在 utils/media/filename.ts，理由见那里的说明
const sanitizeFilename = (filename: string): string => sanitizeFilenameSegment(filename, 50, 'image')

const getExtension = (imageUrl: string): string => {
  try {
    const ext = path.extname(new URL(imageUrl).pathname)
    if (IMAGE_EXT_RE.test(ext)) return ext
  } catch {
    // URL 解析失败时使用默认扩展名。
  }
  return '.jpg'
}

const buildImageFilePath = (imageUrl: string, title: string, index?: number): string => {
  const ext = getExtension(imageUrl)
  const suffix = index === undefined ? '' : `_${index}`
  const basename = resolveEffectiveRemoveCache()
    ? `tmp_${Date.now()}_${randomUUID()}${suffix}`
    : `${sanitizeFilename(title)}${suffix}`
  return path.join(Common.tempDri.images, `${basename}${ext}`)
}

const downloadImageBuffer = async (
  imageUrl: string,
  headers: AxiosRequestConfig['headers'] = {},
  context?: ImageProcessingContext
): Promise<Buffer> => {
  if (imageUrl.startsWith('base64://')) return Buffer.from(imageUrl.replace(/^base64:\/\//, ''), 'base64')
  if (/^data:image\/\w+;base64,/.test(imageUrl)) {
    return Buffer.from(imageUrl.replace(/^data:image\/\w+;base64,/, ''), 'base64')
  }
  if (fs.existsSync(imageUrl)) return await fs.promises.readFile(imageUrl)

  // 记入所属平台的连接预算：processImageUrls 是 Promise.all 全量展开的，一个 30 图的图集在这里会一次性开 30 条连接，额度由桶统一压住
  const download = async (signal?: AbortSignal): Promise<Buffer> => {
    const response = await runWithDownloadSlot(async () => await axios.get<ArrayBuffer>(imageUrl, {
      responseType: 'arraybuffer',
      timeout: Config.request?.timeout || 30000,
      maxRedirects: 5,
      headers: { ...baseHeaders, ...headers },
      proxy: resolveProxy(Config.request?.proxy),
      signal
    }), { signal })
    signal?.throwIfAborted()
    return Buffer.from(response.data)
  }
  if (!context) return await download()
  let pending: Promise<Buffer> | undefined
  let requestSignal: AbortSignal | undefined
  try {
    return await runWithRequestGuard(signal => {
      requestSignal = signal
      pending = download(signal)
      return pending
    }, { timeoutMs: 120000, maxRetries: 0, signal: context.signal })
  } catch (error) {
    await pending?.catch(() => {})
    context.signal.throwIfAborted()
    if (requestSignal?.aborted && requestSignal.reason === error && error instanceof RequestTimeoutError) context.onDownloadTimeout?.()
    throw error
  }
}

const scheduleImageDelete = (filePath: string): void => {
  if (!resolveEffectiveRemoveCache()) return
  if (
    currentMediaCacheManager()?.isManaged(filePath) ||
    getCurrentCacheManager()?.isManaged(filePath) ||
    (typeof Common.isOrphanManagedMediaFile === 'function' && Common.isOrphanManagedMediaFile(filePath))
  ) {
    return
  }
  let expectedIdentity: LegacyFileIdentity | undefined
  if (typeof Common.captureLegacyFileIdentity === 'function') {
    expectedIdentity = Common.captureLegacyFileIdentity(filePath)
  } else {
    const stat = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
    if (!stat?.isFile()) return
    const { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size } = stat
    expectedIdentity = { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size }
  }
  if (!expectedIdentity) return
  setTimeout(() => {
    Common.removeFile(filePath, true, expectedIdentity).catch((error: unknown) => {
      kkkLogger.debug(`[ImageHelper] 删除临时图片失败: ${getErrorMessage(error)}`)
    })
  }, 10 * 60 * 1000)
}

/** 图片发送方式：`upload` 节优先，`app` 节是旧位置，都没配按 `url` */
export const resolveImageSendMode = () => Config.upload?.imageSendMode || Config.app?.imageSendMode || 'url'

export const processImageUrl = async (
  imageUrl: string,
  title: string,
  index?: number,
  headers: AxiosRequestConfig['headers'] = {},
  context?: ImageProcessingContext
): Promise<string> => {
  context?.signal.throwIfAborted()
  if (!imageUrl) return imageUrl
  const mode = resolveImageSendMode()
  if (mode === 'url' || imageUrl.startsWith('base64://') || imageUrl.startsWith('file://')) return imageUrl

  try {
    if (mode === 'base64' && fs.existsSync(imageUrl)) {
      const stats = await fs.promises.stat(imageUrl)
      context?.signal.throwIfAborted()
      if (!Common.canEncodeBase64(stats.size)) {
        kkkLogger.warn('[ImageHelper] 图片 base64 编码将超过字符串长度上限，尝试使用本地文件路径')
        return `file://${imageUrl}`
      }
    }
    const buffer = await downloadImageBuffer(imageUrl, headers, context)
    context?.signal.throwIfAborted()
    if (mode === 'base64') {
      if (Common.canEncodeBase64(buffer.length)) return `base64://${buffer.toString('base64')}`
      kkkLogger.warn('[ImageHelper] 图片 base64 编码将超过字符串长度上限，尝试使用本地文件路径')
    }
    const filePath = buildImageFilePath(imageUrl, title, index)
    context?.signal.throwIfAborted()
    await Common.mkdir(path.dirname(filePath))
    context?.signal.throwIfAborted()
    const managed = resolveEffectiveRemoveCache() && Boolean(context?.onTempFile)
    if (managed) context?.onTempFile?.(filePath)
    if (mode === 'base64') {
      try {
        await fs.promises.writeFile(filePath, buffer)
      } finally {
        if (!managed) scheduleImageDelete(filePath)
      }
    } else {
      await fs.promises.writeFile(filePath, buffer)
      if (!managed) scheduleImageDelete(filePath)
    }
    context?.signal.throwIfAborted()
    return `file://${filePath}`
  } catch (error: unknown) {
    context?.signal.throwIfAborted()
    kkkLogger.warn(`[ImageHelper] 图片处理失败，回退原始地址: ${getErrorMessage(error)}`)
    return imageUrl
  }
}

export const processImageUrls = async (
  imageUrls: string[] | null | undefined,
  title: string,
  headers: AxiosRequestConfig['headers'] = {},
  context?: ImageProcessingContext
): Promise<string[]> => {
  context?.signal.throwIfAborted()
  const pending = (imageUrls || []).map(async (url, index) => await processImageUrl(url, title, index, headers, context))
  if (!context) return await Promise.all(pending)
  const results = await Promise.allSettled(pending)
  context.signal.throwIfAborted()
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}
