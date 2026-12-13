import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import Common from '@/module/utils/host/Common'
import { downloadFile } from '@/module/utils/host/upload'
import { Networks } from '@/module/utils/Network/index'
import { processImageUrl } from '@/module/utils/media/image-helper'
import type { ImageProcessingContext } from '@/module/utils/media/image-helper'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isHeicImageUrl, pickChromiumImageUrl } from '@/module/utils/template-contracts/image-url'
import { buildLivePhotoMessagesBatch, buildLivePhotoTipMessage, type LivePhotoMergeMode } from '@/module/platform/common/live-photo'
import type { LivePhotoBatchItem } from '@/module/platform/common/types'
import { getDouyinMusicUrl } from './music-url'
import { getDouyinLiveVideoUrl, getWorkCoverCandidates, type DouyinAweme, type DouyinLiveImageVideo } from '@/module/platform/douyin/work-type'
import { at } from '@/module/utils/primitives/record'
import type { FileInfo } from '@/types/platform'
import type { AxiosRequestConfig } from 'axios'

/** 图集 / 合辑 / 推送三条路共用的图片形状，只声明这里真正读到的字段 */
export interface DouyinWorkImage {
  clip_type?: number
  /** 同 `UrlResource.url_list`：接口字段，可能整个不下发 */
  url_list?: string[]
  video?: DouyinLiveImageVideo
}

/**
 * 一张图回退成普通图片时的取值规则。
 * 静态图优先 `url_list[2]`、实况图失败后的回退只认 `[0]`，两条下标顺序不能合并掉，
 * 所以静态图与实况图回退各带一份规则。
 */
export interface DouyinStaticImageRule {
  /** `url_list` 的下标顺序，即优先级；逐个取第一个非空的 */
  urlOrder: readonly number[]
  /** 一个地址都取不到时跳过这张图，而不是塞一条空的 `segment.image` */
  skipWhenMissing: boolean
  /** 传给 `processImageUrl` 的文件名前缀 */
  title: string
}

export interface BuildDouyinWorkImageOptions {
  /** `clip_type` 为 2 或缺省的那一类 */
  staticRule: DouyinStaticImageRule
  /** 实况图没生成出来、回退成普通图片的那一类 */
  liveFallbackRule: DouyinStaticImageRule
  /** BGM 下载与实况图批量入口共用的请求头，调用方给终值 */
  headers: AxiosRequestConfig['headers']
  /** `processImageUrl` 的请求头，与上面那份不同：解析路径带作品 Cookie，推送路径带基础头 */
  imageHeaders: AxiosRequestConfig['headers']
  mergeMode: LivePhotoMergeMode
  /** 作品的 music 节点；给了才下 BGM，下到的文件一并进 `tempFiles` */
  bgmMusic?: Parameters<typeof getDouyinMusicUrl>[0]
  /** 只有图集的「无实况图」那条路要它：另存一份原图到磁盘 */
  onStaticImage?: (url: string, index: number) => Promise<void>
  /**
   * 调用方自备的临时文件收集数组，本函数产出多少就往里推多少。
   * 推送路径把清理写在 `finally` 里，靠它在本函数中途抛错时仍拿得到已落盘的文件。
   */
  tempFileSink?: FileInfo[]
  /** 超时守卫的 signal：abort 后停下剩余转码并杀掉在跑的 ffmpeg，推送路径没有守卫所以不传 */
  signal?: AbortSignal
  itemTimeoutMs?: { download: number, compose: number }
  imageContext?: ImageProcessingContext
}

export interface BuildDouyinWorkImageResult {
  messages: unknown[]
  /** 含 BGM 与实况图中间产物，调用方发完自己删 */
  tempFiles: FileInfo[]
  generatedLivePhoto: boolean
}

/** `url_list` 整条可能缺失，守卫表达式自己不能抛，所以逐个下标走 `at` */
const pickUrl = (urlList: string[] | undefined, order: readonly number[]): string => {
  for (const index of order) {
    const url = at(urlList, index)
    if (url) return url
  }
  return ''
}

/**
 * 图集、合辑、推送三条路共用的图片消息构建：下 BGM、跑一次实况图批量入口，
 * 再逐位把实况图结果与普通图片拼成消息序列。发送与临时文件清理留给调用方。
 * @param images - 作品的图片数组，实况图与静态图混排，顺序即结果顺序
 * @param options - 三条路的差异全部参数化在这里
 * @returns 消息序列、待清理的临时文件、以及这一批有没有真的生成过实况图
 */
export const buildDouyinWorkImageMessages = async (
  images: readonly DouyinWorkImage[],
  options: BuildDouyinWorkImageOptions
): Promise<BuildDouyinWorkImageResult> => {
  const messages: unknown[] = []
  const tempFiles: FileInfo[] = options.tempFileSink ?? []
  options.signal?.throwIfAborted()

  const musicUrl = options.bgmMusic ? getDouyinMusicUrl(options.bgmMusic) : ''
  let bgm: FileInfo | null = null
  if (musicUrl) {
    const title = `Douyin_tmp_A_${Date.now()}_${randomUUID()}.mp3`
    // 写入前先按 downloadFile 的落盘规则登记：下载中途抛错时半截文件已在盘上，调用方的 finally 要靠 tempFileSink 拿到它
    const entry: FileInfo = { filepath: join(Common.tempDri.video, title), totalBytes: 0 }
    tempFiles.push(entry)
    bgm = Object.assign(entry, await downloadFile(musicUrl, { title, headers: options.headers, signal: options.signal }))
    options.signal?.throwIfAborted()
  }

  // 静态图的位置传空条目，让结果与 images 逐位对齐；连续 BGM 模式的 context 链由批量入口在内部按序串下去
  const items: LivePhotoBatchItem[] = images.map(imageItem => {
    if (imageItem.clip_type === 2 || imageItem.clip_type === undefined) return {}
    return {
      staticUrl: imageItem.url_list?.[0] || imageItem.url_list?.[2] || imageItem.url_list?.[1],
      liveVideoUrl: getDouyinLiveVideoUrl(imageItem),
      loopCount: imageItem.clip_type === 4 ? 1 : 3,
      // 只有 clip_type=5 是实况图；4 是短片，其余未知类型照上游也不拼动态照片
      livePhotoCapable: imageItem.clip_type === 5
    }
  })

  const batch = await buildLivePhotoMessagesBatch(items, {
    platform: 'douyin',
    headers: options.headers,
    bgmPath: bgm?.filepath,
    mergeMode: options.mergeMode,
    signal: options.signal,
    itemTimeoutMs: options.itemTimeoutMs
  })
  tempFiles.push(...batch.tempFiles)
  options.signal?.throwIfAborted()

  for (const [index, imageItem] of images.entries()) {
    options.signal?.throwIfAborted()
    const livePhoto = batch.results[index]
    if (livePhoto !== undefined && livePhoto.messages.length > 0) {
      messages.push(...livePhoto.messages)
      continue
    }

    const rule = imageItem.clip_type === 2 || imageItem.clip_type === undefined
      ? options.staticRule
      : options.liveFallbackRule
    const imageUrl = pickUrl(imageItem.url_list, rule.urlOrder)
    if (!imageUrl && rule.skipWhenMissing) continue

    if (livePhoto?.timedOut) {
      if (imageUrl) messages.push(segment.image(imageUrl))
      continue
    }
    let downloadTimedOut = false
    const imageContext = options.imageContext && {
      ...options.imageContext,
      onDownloadTimeout: () => {
        downloadTimedOut = true
        options.imageContext?.onDownloadTimeout?.()
      }
    }
    const processed = await processImageUrl(imageUrl, rule.title, index, options.imageHeaders, imageContext)
    options.signal?.throwIfAborted()
    messages.push(segment.image(processed))
    if (!downloadTimedOut && options.onStaticImage) await options.onStaticImage(imageUrl, index)
    options.signal?.throwIfAborted()
  }

  options.signal?.throwIfAborted()
  if (batch.generatedLivePhoto) messages.push(await buildLivePhotoTipMessage())
  options.signal?.throwIfAborted()
  return { messages, tempFiles, generatedLivePhoto: batch.generatedLivePhoto }
}

const HEIC_CONTENT_TYPE = /^image\/(?:x-)?(?:heic|heif)(?:\s*;|$)/i

/**
 * 将抖音 HEIC/HEIF 图片转为 Chromium 可渲染的 JPEG data URL；非 HEIC 原样返回。
 * 失败记录 warn 并返回空串，避免把无法渲染的 HEIC 地址传给截图模板。
 */
export const processDouyinImageUrl = async (
  imageUrl: string,
  options?: { forceKnownHeic?: boolean }
): Promise<string> => {
  if (!imageUrl || imageUrl.startsWith('data:')) {
    return isHeicImageUrl(imageUrl) ? '' : imageUrl
  }

  const knownHeic = options?.forceKnownHeic === true || isHeicImageUrl(imageUrl)
  const headers = { Referer: 'https://www.douyin.com/', Cookie: '' }

  try {
    if (!knownHeic) {
      const responseHeaders = await new Networks({
        url: imageUrl,
        headers,
        headersTimeout: 8000,
        maxRetries: 0
      }).getHeaders()
      const contentType = String(responseHeaders?.['content-type'] ?? '').trim()
      if (!HEIC_CONTENT_TYPE.test(contentType)) return imageUrl
    }

    const response = await new Networks({
      url: imageUrl,
      type: 'arraybuffer',
      headers,
      headersTimeout: 8000,
      maxRetries: 0
    }).request()

    const { default: convert } = await import('heic-convert')
    const jpegBuffer = await convert({
      buffer: response.data as never,
      format: 'JPEG'
    })

    return `data:image/jpeg;base64,${Buffer.from(jpegBuffer).toString('base64')}`
  } catch (error: unknown) {
    kkkLogger.warn(`[抖音] 封面图片 HEIC 转换失败：${getErrorMessage(error)}`)
    return ''
  }
}

/**
 * 解析抖音作品封面 URL：有非 HEIC 候选直接返回（零网络请求）；
 * 全为 HEIC 候选时按顺序串行转换，首条成功即返回，全失败返回空串。
 */
export const resolveDouyinWorkCoverUrl = async (aweme: DouyinAweme | undefined): Promise<string> => {
  const candidates = getWorkCoverCandidates(aweme)
  const direct = pickChromiumImageUrl(candidates)
  if (direct) return direct

  for (const candidate of candidates) {
    const converted = await processDouyinImageUrl(candidate, { forceKnownHeic: true })
    if (converted) return converted
  }
  return ''
}
