import { describe, expect, it } from 'vitest'
import zlib from 'node:zlib'
import sharp from 'sharp'

import { hasPngSignature, pngChunk, readImageSize, readPngSize } from '../../src/module/utils/media/image-header'

const WIDTH = 37
const HEIGHT = 1234

const canvas = (channels: 3 | 4) => sharp({ create: { width: WIDTH, height: HEIGHT, channels, background: { r: 200, g: 40, b: 40, alpha: 0.5 } } })

const sharpSize = async (bytes: Buffer) => {
  const { format, width, height } = await sharp(bytes).metadata()
  return { format, width, height }
}

const rgbaPng = await canvas(4).png().toBuffer()

it('S2-A：IHDR 写入大端长度、原数据及类型和数据的 CRC', () => {
  const payload = Buffer.from('000000020000000c0806000000', 'hex')
  const type = Buffer.from('IHDR')
  const chunk = pngChunk('IHDR', payload)

  expect(chunk.length).toBe(25)
  expect(chunk.readUInt32BE(0)).toBe(13)
  expect(chunk.subarray(4, 8)).toEqual(type)
  expect(chunk.subarray(8, 21)).toEqual(payload)
  expect(chunk.readUInt32BE(21)).toBe(zlib.crc32(Buffer.concat([type, payload])))
  expect(readPngSize(Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk]))).toEqual({ width: 2, height: 12 })
})

/**
 * 从 37×1234 RGBA PNG 拷一份再改字节。
 * @param edit 就地改拷贝
 * @param recrc 改完是否按新内容重算 IHDR 的 CRC
 * @returns 改过的拷贝
 */
const corrupt = (edit: (bytes: Buffer) => void, recrc = false): Buffer => {
  const bytes = Buffer.from(rgbaPng)
  edit(bytes)
  if (recrc) bytes.writeUInt32BE(zlib.crc32(bytes.subarray(12, 29)), 29)
  return bytes
}

const SHARP_SAMPLES: [string, () => Promise<Buffer>][] = [
  ['RGBA PNG', async () => rgbaPng],
  ['RGB PNG', async () => await canvas(3).png().toBuffer()],
  ['灰度 PNG', async () => await canvas(3).toColourspace('b-w').png().toBuffer()],
  ['调色板 PNG', async () => await canvas(4).png({ palette: true }).toBuffer()],
  ['16 位 PNG', async () => await canvas(4).toColourspace('rgb16').png().toBuffer()],
  ['JPEG', async () => await canvas(3).jpeg().toBuffer()],
  ['progressive JPEG（SOF2）', async () => await canvas(3).jpeg({ progressive: true }).toBuffer()],
  ['WebP（有损带 alpha / VP8X）', async () => await canvas(4).webp().toBuffer()],
  ['WebP（有损不带 alpha / VP8 ）', async () => await canvas(3).webp().toBuffer()],
  ['WebP（无损 / VP8L）', async () => await canvas(4).webp({ lossless: true }).toBuffer()]
]

describe('readImageSize 与 sharp 读出的尺寸一致', () => {
  it.each(SHARP_SAMPLES)('%s', async (_name, make) => {
    const bytes = await make()

    expect(readImageSize(bytes)).toEqual(await sharpSize(bytes))
  })

  it('三种 WebP 样本分别落在 VP8X / VP8  / VP8L', async () => {
    expect((await canvas(4).webp().toBuffer()).toString('latin1', 12, 16)).toBe('VP8X')
    expect((await canvas(3).webp().toBuffer()).toString('latin1', 12, 16)).toBe('VP8 ')
    expect((await canvas(4).webp({ lossless: true }).toBuffer()).toString('latin1', 12, 16)).toBe('VP8L')
  })

  it('JPEG 与 WebP 的 format 是各自的格式', async () => {
    expect(readImageSize(await canvas(3).jpeg().toBuffer())).toEqual({ format: 'jpeg', width: WIDTH, height: HEIGHT })
    expect(readImageSize(await canvas(4).webp().toBuffer())).toEqual({ format: 'webp', width: WIDTH, height: HEIGHT })
  })

  it('PNG 头读出的是宽在前、高在后', () => {
    expect(readImageSize(rgbaPng)).toEqual({ format: 'png', width: WIDTH, height: HEIGHT })
  })

  it('IHDR 的 CRC 不对时返回 null', () => {
    const bytes = corrupt(buffer => { buffer[32] = buffer[32]! ^ 1 })

    expect(readImageSize(bytes)).toBeNull()
  })
})

describe('readImageSize JPEG / WebP 边界与截断扫描', () => {
  it('S3-1：跳过 EXIF APP1 里的缩略图 SOF，读出主图尺寸', async () => {
    const mainJpeg = await sharp({ create: { width: 1200, height: 900, channels: 3, background: { r: 10, g: 20, b: 30 } } }).jpeg().toBuffer()
    const thumbJpeg = await sharp({ create: { width: 160, height: 120, channels: 3, background: { r: 30, g: 20, b: 10 } } }).jpeg().toBuffer()
    const exifPayload = Buffer.concat([
      Buffer.from('Exif\0\0', 'latin1'),
      Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]),
      thumbJpeg
    ])
    const app1Header = Buffer.alloc(4)
    app1Header[0] = 0xff
    app1Header[1] = 0xe1
    app1Header.writeUInt16BE(exifPayload.length + 2, 2)
    const combined = Buffer.concat([mainJpeg.subarray(0, 2), app1Header, exifPayload, mainJpeg.subarray(2)])

    expect(readImageSize(combined)).toEqual({ format: 'jpeg', width: 1200, height: 900 })
  })

  it('S3-2：SOF 前段间插 3 个非 FF 杂字节仍读出真实宽高', async () => {
    const jpeg = await canvas(3).jpeg().toBuffer()
    const withGarbage = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0x12, 0x34, 0x56]), jpeg.subarray(2)])

    expect(readImageSize(withGarbage)).toEqual({ format: 'jpeg', width: WIDTH, height: HEIGHT })
  })

  it('JPEG SOF 高为 0 或 SOS 先于 SOF 返回 null', () => {
    const zeroHeight = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
      0x00, 0x00, 0x01, 0x00, 0x03,
      0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00
    ])
    const sosBeforeSof = Buffer.from([
      0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x64, 0x00, 0x64, 0x03,
      0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00
    ])

    expect(readImageSize(zeroHeight)).toBeNull()
    expect(readImageSize(sosBeforeSof)).toBeNull()
  })

  it('VP8  头忽略宽高字段高 2 位缩放位', () => {
    const header = Buffer.alloc(30)
    header.write('RIFF', 0, 'latin1')
    header.writeUInt32LE(22, 4)
    header.write('WEBP', 8, 'latin1')
    header.write('VP8 ', 12, 'latin1')
    header.writeUInt32LE(10, 16)
    header[23] = 0x9d
    header[24] = 0x01
    header[25] = 0x2a
    header.writeUInt16LE(0xc000 | 321, 26)
    header.writeUInt16LE(0xc000 | 654, 28)

    expect(readImageSize(header)).toEqual({ format: 'webp', width: 321, height: 654 })
  })

  it('VP8X 24 位宽高上限返回 16777216×16777216', () => {
    const header = Buffer.alloc(30)
    header.write('RIFF', 0, 'latin1')
    header.writeUInt32LE(22, 4)
    header.write('WEBP', 8, 'latin1')
    header.write('VP8X', 12, 'latin1')
    header.writeUInt32LE(10, 16)
    header.fill(0xff, 24, 30)

    expect(readImageSize(header)).toEqual({ format: 'webp', width: 16777216, height: 16777216 })
  })

  it.each(SHARP_SAMPLES)('S3-3 截断扫描：%s', async (_name, make) => {
    const bytes = await make()
    const expected = await sharpSize(bytes)
    let firstHit = -1

    for (let length = 0; length <= bytes.length; length++) {
      const actual = readImageSize(bytes.subarray(0, length))
      if (actual !== null) {
        expect(actual).toEqual(expected)
        if (firstHit === -1) firstHit = length
      }
      if (firstHit !== -1 && length >= firstHit + 64) break
    }
    expect(firstHit).toBeGreaterThan(0)
  })

  it('非三种格式与随机/空字节返回 null', async () => {
    expect(readImageSize(await canvas(3).gif().toBuffer())).toBeNull()
    expect(readImageSize(await canvas(3).tiff().toBuffer())).toBeNull()
    expect(readImageSize(Buffer.from('not-an-image-payload-0123456789'))).toBeNull()
    expect(readImageSize(Buffer.alloc(0))).toBeNull()
  })
})

describe('头不可信时返回 null', () => {
  it.each([
    ['只剩 8 字节签名', () => rgbaPng.subarray(0, 8)],
    ['宽为 0、CRC 重算', () => corrupt(buffer => buffer.writeUInt32BE(0, 16), true)],
    ['IHDR 长度字段改成 14', () => corrupt(buffer => buffer.writeUInt32BE(14, 8))],
    ['签名下标 1 改坏', () => corrupt(buffer => { buffer[1] = 0x51 })],
    ['签名下标 5 改坏', () => corrupt(buffer => { buffer[5] = 0x0b })],
    ['截断到 32 字节', () => rgbaPng.subarray(0, 32)]
  ])('%s', (_name, make) => {
    expect(readImageSize(make())).toBeNull()
  })
})

describe('hasPngSignature', () => {
  it('PNG 为真', () => {
    expect(hasPngSignature(rgbaPng)).toBe(true)
  })

  it('JPEG、空 Buffer、7 字节签名前缀为假', async () => {
    expect(hasPngSignature(await canvas(3).jpeg().toBuffer())).toBe(false)
    expect(hasPngSignature(Buffer.alloc(0))).toBe(false)
    expect(hasPngSignature(rgbaPng.subarray(0, 7))).toBe(false)
  })
})
