type ScreenshotRecord = Record<string, unknown>
type ScreenshotValue = ScreenshotRecord | Uint8Array | string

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
