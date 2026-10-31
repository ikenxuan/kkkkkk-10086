import { isRecord } from '@/module/utils/primitives/record'
import { hasPngSignature, loadSharp } from '@/module/utils/media/sharp-loader'

type ScreenshotRecord = Record<string, unknown>
type ScreenshotValue = ScreenshotRecord | Uint8Array | string

const toBuffer = (value: unknown): Buffer | null => {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value !== 'string') return null

  const base64 = value.replace(/^base64:\/\//, '').replace(/^data:image\/\w+;base64,/, '')
  if (base64 === value && !value.startsWith('data:image/')) return null

  try {
    return Buffer.from(base64, 'base64')
  } catch {
    return null
  }
}

const encodeLike = (source: string, payload: Buffer): string => {
  if (source.startsWith('base64://')) {
    return `base64://${payload.toString('base64')}`
  }
  if (source.startsWith('data:image/')) {
    return `data:image/png;base64,${payload.toString('base64')}`
  }
  return source
}

const getPayload = (image: ScreenshotValue): unknown => {
  if (!isRecord(image)) return image
  if ('file' in image) return image.file
  if (isRecord(image.data) && 'file' in image.data) return image.data.file
  if (typeof image.data === 'string') return image.data
  return image
}

const setPayload = <T extends ScreenshotValue>(image: T, payload: Buffer): T => {
  if (typeof image === 'string') return encodeLike(image, payload) as T
  if (!isRecord(image)) return payload as unknown as T
  if ('file' in image) {
    return {
      ...image,
      file: typeof image.file === 'string' ? encodeLike(image.file, payload) : payload
    } as unknown as T
  }
  if (isRecord(image.data) && 'file' in image.data) {
    return {
      ...image,
      data: {
        ...image.data,
        file: typeof image.data.file === 'string' ? encodeLike(image.data.file, payload) : payload
      }
    } as unknown as T
  }
  if (typeof image.data === 'string') {
    return { ...image, data: encodeLike(image.data, payload) } as unknown as T
  }
  return { ...image, file: payload } as unknown as T
}

/** 让宿主给 KKK 产出的所有截图都编码成 PNG */
export const withPngScreenshot = <T extends Record<string, unknown>> (
  data: T
): T & { imgType: 'png' } => ({
    ...data,
    imgType: 'png'
  })

/** 裸图片载荷：宿主截图接口真正会返回的东西。Buffer 继承 Uint8Array，所以一并覆盖 */
const isBareImagePayload = (value: unknown): value is Uint8Array | string =>
  typeof value === 'string' || value instanceof Uint8Array

/**
 * 给宿主返回的裸载荷补上 `segment.image()` 包裹。
 *
 * 宿主的截图接口在注释里就写明「不做segment包裹」
 * （renderers/puppeteer/lib/puppeteer.js:166），返回的是 `ret[0]`，一个裸 Buffer。
 * 而适配器归一化消息段用的是这一句：
 *
 * ```js
 * if (!i.data) i = { type: i.type, data: { ...i, type: undefined } }
 * ```
 *
 * Buffer `typeof` 是 object，又没有 `data` 键，于是被当成一个「缺 data 的消息段」展开：
 * `i.type` 取到 undefined，`{ ...buffer }` 把每个字节摊成一个数字键
 * （一张 500KB 的图会变成 50 万个键、序列化后放大约 10 倍）。
 * 接着 `switch (item.type)` 落到 `default`，图片再也不会被当图片处理 ——
 * 协议端收到的是个既不是文本也不是图片的段，只能报格式不兼容/不支持。
 *
 * 包裹放在宿主边界这一层，而不是各个 `e.reply()` 调用点：
 * 越过这条线之后内部一律按消息段处理，`imagePayload` 的读写、`imageSlicer` 的分片
 * 都已经是照着消息段形状写的（`getImagePayload` 认 `file`），
 * 不必让四十多个 `Render()` 调用点各自记得包一次。
 *
 * 已经是消息段的（别的渲染器可能直接返回段）原样放过。
 */
export const ensureImageSegment = <T extends ScreenshotValue> (image: T): T => {
  if (!isBareImagePayload(image)) return image
  // segment 是宿主 loader 挂的全局（lib/plugins/loader.js:15），单测里可能没有，缺了就原样返回，别把渲染整条链打断
  const toImageSegment = globalThis.segment?.image
  if (typeof toImageSegment !== 'function') return image
  // 宿主 `screenshot()` 实际总给 Buffer，但类型放开到了 Uint8Array；真来个普通 Uint8Array 时 `segment.image` 拿不到 Buffer 的方法，这里做零拷贝视图转换
  const payload = typeof image === 'string' || Buffer.isBuffer(image)
    ? image
    : Buffer.from(image.buffer, image.byteOffset, image.byteLength)
  return toImageSegment(payload) as unknown as T
}

/**
 * 宿主的多页渲染器会把 imgType 强改成 JPEG，所以渲染完再转一次，
 * 不动宿主渲染器也能保证插件对外输出始终是 PNG。
 */
export const convertScreenshotToPng = async <T extends ScreenshotValue> (image: T): Promise<T> => {
  const input = toBuffer(getPayload(image))
  if (!input || hasPngSignature(input)) return image
  // 签名早返回之后才加载：宿主单页截图本来就给 PNG，这条常见路径不该触发 sharp 加载
  const sharp = await loadSharp()
  if (!sharp) return image
  try {
    const output = await sharp(input).png().toBuffer()
    return setPayload(image, output)
  } catch {
    // 协议端可能在图片段旁边塞非图片载荷，兼容层不该让本来成功的渲染失败
    return image
  }
}
