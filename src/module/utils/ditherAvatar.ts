/**
 * 确定性头像生成（dither 图案），唯一消费方是统计海报的排行榜。
 *
 * 不并进 `./avatar`：那个模块只是拼 QQ 头像直链、被登录二维码和推送列表静态引用，
 * 把 `@outpacelabs/avatars` 和 PNG 编码器塞进去等于让那两条链也一起加载它们。
 *
 * ## 为什么不用库自带的 `<GradientAvatar>`
 *
 * 那是 `<canvas>` + effect 的 React 组件、库自己标了 "Browser only"，而海报产物是
 * 纯静态 HTML 不含任何 `<script>`，加载后没有 JS 去跑那个 effect，canvas 里是一片空白。
 * 所以走库的底层 API `drawDither` —— 它只用 `fillStyle` + `fillRect`，而库把绘制接口
 * 抽象成了 `GradientContext`（注释写明 canvas 2D context 满足它），是公开的扩展点。
 */
import { deflateSync } from 'node:zlib'

import { drawDither } from '@outpacelabs/avatars'

/**
 * 喂给库的渲染尺寸，**决定的是图案精细度而不是画多大**：
 * 库按 `clamp(floor(size/3), 8, 64)` 算格数、按 `log2(size/16)/log2(160/16)` 算颜色数，
 * 传 40 只得到 13×13 格 3 色的粗马赛克，160 才是调色板拉满（53 格 4 色）的档位。
 */
const RENDER_SIZE = 160

/** 录下来的一个填充矩形 */
interface RecordedRect {
  x: number
  y: number
  w: number
  h: number
  /** `#RRGGBB` 或 `#RRGGBBAA` */
  color: string
}

/**
 * 跑一遍库的 dither 绘制，把方块录下来。
 * @param seed 种子
 * @param size 渲染尺寸
 * @returns 录到的矩形，按绘制顺序
 */
const recordDither = (seed: string, size: number): RecordedRect[] => {
  const rects: RecordedRect[] = []
  const context = {
    fillStyle: '#000000',
    fillRect (x: number, y: number, w: number, h: number) {
      rects.push({ x, y, w, h, color: context.fillStyle })
    },
    // mesh 路径才需要它，dither 用不到；真被调到说明库的用法变了
    createRadialGradient (): never {
      throw new Error('dither 路径不应调用 createRadialGradient')
    }
  }
  drawDither(context as unknown as Parameters<typeof drawDither>[0], seed, size)
  return rects
}

/**
 * 把录到的方块画进一张 RGBA 位图，并裁成圆形。
 * @param rects 录到的矩形
 * @param size 位图边长
 * @returns `size × size` 的 RGBA 字节缓冲
 */
const rasterize = (rects: RecordedRect[], size: number): Buffer => {
  // 起点全透明，圆形之外的部分自然留空
  const rgba = Buffer.alloc(size * size * 4)
  for (const rect of rects) {
    const raw = rect.color.replace('#', '')
    const r = parseInt(raw.slice(0, 2), 16)
    const g = parseInt(raw.slice(2, 4), 16)
    const b = parseInt(raw.slice(4, 6), 16)
    const a = raw.length >= 8 ? parseInt(raw.slice(6, 8), 16) : 255
    for (let y = rect.y; y < rect.y + rect.h && y < size; y++) {
      for (let x = rect.x; x < rect.x + rect.w && x < size; x++) {
        const offset = (y * size + x) * 4
        rgba[offset] = r
        rgba[offset + 1] = g
        rgba[offset + 2] = b
        rgba[offset + 3] = a
      }
    }
  }

  // 圆形裁切。边缘不做抗锯齿 —— 海报里头像是缩小显示的，降采样本身就会把边缘磨平
  const half = size / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - half
      const dy = y + 0.5 - half
      if (dx * dx + dy * dy > half * half) rgba[(y * size + x) * 4 + 3] = 0
    }
  }
  return rgba
}

/** PNG 的 CRC32 查表 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/**
 * 算一段字节的 CRC32。
 * @param buffer 字节
 * @returns 无符号 32 位校验值
 */
const crc32 = (buffer: Buffer): number => {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * 拼一个 PNG 数据块：长度 + 类型 + 内容 + CRC。
 * @param type 四字母块类型
 * @param data 块内容
 * @returns 完整的块字节
 */
const pngChunk = (type: string, data: Buffer): Buffer => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeBuffer = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])))
  return Buffer.concat([length, typeBuffer, data, crc])
}

/**
 * 把 RGBA 位图编码成 PNG。手写不引依赖：只要最朴素的 8 位真彩 + 无滤波，压缩交给自带 zlib，**无损**。
 * @param rgba RGBA 字节缓冲
 * @param size 边长
 * @returns PNG 文件字节
 */
const encodePng = (rgba: Buffer, size: number): Buffer => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8 // 位深
  header[9] = 6 // 颜色类型：真彩 + alpha
  // 剩下三个字节保持 0：deflate 压缩、自适应滤波、非隔行

  // 每一行前面要加一个滤波类型字节（0 = 不滤波）
  const stride = size * 4
  const raw = Buffer.alloc((stride + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/**
 * 生成一个确定性头像。
 *
 * 部分适配器（QQBot 等）拿不到头像，榜单里就会空出一排位置、看着像数据缺了；
 * 种子取自群号/用户 ID，同一个人每次渲染出的图案稳定，不会刷一次变一个样。
 *
 * @param seed 种子，传群号或用户 ID
 * @returns `data:image/png;base64,` 开头的 data URI
 */
export const buildDitherAvatar = (seed: string): string =>
  `data:image/png;base64,${encodePng(rasterize(recordDither(seed, RENDER_SIZE), RENDER_SIZE), RENDER_SIZE).toString('base64')}`
