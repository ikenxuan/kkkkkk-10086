import { processImageUrl } from '@/module/utils/media/image-helper'
import type { ImageProcessingContext } from '@/module/utils/media/image-helper'
import { buildLivePhotoMessagesBatch, buildLivePhotoTipMessage } from '@/module/platform/common/live-photo'
import type { LivePhotoBatchItem } from '@/module/platform/common/types'
import type { AxiosRequestConfig } from 'axios'

/** 动态图片条目，只声明本模块读取的字段 */
interface DynamicImageItem {
  url?: string
  src?: string
  live_url?: string
}

/**
 * 动态配图 → 消息段数组：实况图批量生成 + 普通图回退 + 实况图提示。
 *
 * **只负责造消息，不负责发送与清理。** 发送方式两边本来就不同（解析走 `this.e.reply` 且
 * QQBot/KOOK 不打包，推送走群发），而 `tempFiles` 必须等发完再删 —— 非 base64 模式的实况图
 * 消息段只带 `file://` 路径（见 `common/live-photo.ts`），文件删了路径就失效。
 *
 * `tempFiles` 用传入的数组累加而不是靠返回值带出：推送侧把整段逻辑包在 `try/finally` 里，
 * 中途抛错也要删掉已落盘的临时文件，返回值在那条路径上根本拿不到。
 *
 * @param images - 动态配图数组
 * @param options.pickUrl - 从图片条目里取 URL；解析侧只认 `url`，推送侧是 `src ?? url`，两边各传各的
 * @param options.livePhotoHeaders - 实况图下载用的请求头
 * @param options.imageHeaders - 普通图 `processImageUrl` 用的请求头
 * @param options.title - 图片落盘的文件名前缀
 * @param options.tempFiles - 累加实况图临时文件的数组，由调用方在发送后清理
 * @param [options.signal] - 超时守卫的 signal：abort 后停下剩余转码并杀掉在跑的 ffmpeg，推送路径没有守卫所以不传
 * @returns 可直接发送的消息段数组
 */
export const buildDynamicImageMessages = async (
  images: DynamicImageItem[],
  options: {
    pickUrl: (item: DynamicImageItem) => string | undefined
    livePhotoHeaders: AxiosRequestConfig['headers']
    imageHeaders: AxiosRequestConfig['headers']
    title: string
    tempFiles: Array<{ filepath?: string }>
    signal?: AbortSignal
    itemTimeoutMs?: { download: number, compose: number }
    imageContext?: ImageProcessingContext
  }
): Promise<unknown[]> => {
  options.signal?.throwIfAborted()
  const imgArray: unknown[] = []

  // 非实况图的位置传空条目，让结果和 images 逐位对齐 —— imgArray 的顺序就是转发消息里图片的顺序。
  const livePhotoItems: LivePhotoBatchItem[] = images.map(item => {
    const imageSrc = options.pickUrl(item)
    return imageSrc && item.live_url
      ? { staticUrl: imageSrc, liveVideoUrl: item.live_url }
      : {}
  })
  const livePhotoBatch = await buildLivePhotoMessagesBatch(livePhotoItems, {
    platform: 'bilibili',
    headers: options.livePhotoHeaders,
    signal: options.signal,
    itemTimeoutMs: options.itemTimeoutMs
  })
  options.tempFiles.push(...livePhotoBatch.tempFiles)
  options.signal?.throwIfAborted()

  for (const [index, item] of images.entries()) {
    options.signal?.throwIfAborted()
    const imageSrc = options.pickUrl(item)
    if (!imageSrc) continue

    const livePhoto = livePhotoBatch.results[index]
    if (livePhoto?.timedOut) {
      imgArray.push(segment.image(imageSrc))
      continue
    }
    if (livePhoto !== undefined && livePhoto.messages.length > 0) {
      imgArray.push(...livePhoto.messages)
      continue
    }

    const imageUrl = await processImageUrl(imageSrc, options.title, index, options.imageHeaders, options.imageContext)
    options.signal?.throwIfAborted()
    imgArray.push(segment.image(imageUrl))
  }

  if (livePhotoBatch.generatedLivePhoto) {
    options.signal?.throwIfAborted()
    imgArray.push(await buildLivePhotoTipMessage())
    options.signal?.throwIfAborted()
  }

  return imgArray
}
