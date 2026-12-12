import zlib from 'node:zlib'
import type Sharp from 'sharp'

import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** 签名 8 + IHDR 长度 4 + 类型 4 + 内容 13 + CRC 4 */
const PNG_HEADER_LENGTH = 33
const MAX_PNG_DIMENSION = 2 ** 31 - 1
/** 扫码前的长边上限：再缩到 1024 时 400 px 的码就认不出了 */
export const QR_SCAN_MAX_EDGE = 1600

let pending: Promise<typeof Sharp | null> | undefined

/**
 * 首次用到时才加载 sharp，失败就降级。
 *
 * Windows 上各版 sharp 的 `libvips-42.dll` 同名，同一进程里先载者赢：别的插件（如 QQBot-Plugin 的 0.32.6）先载了，
 * 本仓的原生绑定就报 `ERR_DLOPEN_FAILED`。所以不在模块顶层 import，也不在启动时预热，否则加载会落进插件并行加载的竞争窗口。
 * 结果只取一次：失败是进程级的，ESM 缓存住失败的 import，重试 0ms 抛同一个错。
 *
 * @returns sharp 的默认导出；加载失败时为 `null`
 */
export const loadSharp = (): Promise<typeof Sharp | null> => {
  pending ??= (async () => {
    try {
      return (await import('sharp')).default
    } catch (error: unknown) {
      kkkLogger.warn(`[sharp] 加载失败，本次运行内长图分片、JPEG 转 PNG、非 PNG 成图的尺寸日志与非 PNG 或超过 ${QR_SCAN_MAX_EDGE} 像素图片的二维码识别停用，图片照常整张发送：${getErrorMessage(error)}`)
      return null
    }
  })()
  return pending
}

/**
 * @param bytes 图片字节
 * @returns 前 8 字节是否为 PNG 签名
 */
export const hasPngSignature = (bytes: Buffer): boolean => bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)

const isPngDimension = (value: number): boolean => value >= 1 && value <= MAX_PNG_DIMENSION

export const pngChunk = (type: string, data: Buffer): Buffer => {
  const chunk = Buffer.allocUnsafe(data.length + 12)
  chunk.writeUInt32BE(data.length)
  chunk.write(type, 4, 4, 'latin1')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(zlib.crc32(data, zlib.crc32(chunk.subarray(4, 8))), data.length + 8)
  return chunk
}

/**
 * 同步读 PNG 头里的宽高，不碰 sharp。
 *
 * 签名、IHDR 长度与类型任一不符，说明它不是按标准排布的 PNG，不能按 PNG 的偏移去读；头的 CRC 不对就不信这份头。
 * @param bytes 图片字节
 * @returns 宽高；不是可信的 PNG 头、或宽高不在 PNG 规定的 1 到 2^31-1 之间时为 `null`
 */
export const readPngSize = (bytes: Buffer): { width: number, height: number } | null => {
  if (
    bytes.length < PNG_HEADER_LENGTH ||
    !hasPngSignature(bytes) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('latin1', 12, 16) !== 'IHDR' ||
    zlib.crc32(bytes.subarray(12, 29)) !== bytes.readUInt32BE(29)
  ) return null
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  return isPngDimension(width) && isPngDimension(height) ? { width, height } : null
}

/**
 * 读图片的格式与宽高，PNG 只读头、不加载 sharp。
 *
 * 宿主单图截图固定给 PNG，量尺寸是每次渲染都走的路径；读头就不用加载 sharp（降级到 wasm 时峰值 RSS 约是原生的 2.5 倍）。
 * 读不出可信 PNG 头的都交给 sharp，换了编码也不会读成 unknown；坏头的图 sharp 会抛错，由调用方既有的 catch 接住。
 *
 * @param bytes 图片字节
 * @returns 格式与宽高；不是可信的 PNG 头且 sharp 不可用时为 `null`。sharp 的 `metadata()` 抛的错原样上抛
 */
export const readImageSize = async (bytes: Buffer): Promise<{ format: string | undefined, width: number | undefined, height: number | undefined } | null> => {
  const png = readPngSize(bytes)
  if (png) return { format: 'png', ...png }
  const sharp = await loadSharp()
  if (!sharp) return null
  const { format, width, height } = await sharp(bytes).metadata()
  return { format, width, height }
}
