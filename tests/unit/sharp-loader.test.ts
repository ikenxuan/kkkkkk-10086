import { describe, expect, it, vi } from 'vitest'
import zlib from 'node:zlib'
import sharp from 'sharp'

import { hasPngSignature, pngChunk, readImageSize, readPngSize } from '../../src/module/utils/media/sharp-loader'

globalThis.logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as typeof logger

const WIDTH = 37
const HEIGHT = 1234

const canvas = (channels: 3 | 4) => sharp({ create: { width: WIDTH, height: HEIGHT, channels, background: { r: 200, g: 40, b: 40, alpha: 0.5 } } })

const sharpSize = async (bytes: Buffer) => {
  const { format, width, height } = await sharp(bytes).metadata()
  return { format, width, height }
}

const sharpError = async (bytes: Buffer): Promise<string> => await sharp(bytes).metadata().then(
  () => { throw new Error('sharp 竟然读出了这份坏头') },
  (error: Error) => error.message
)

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

describe('readImageSize 与 sharp 读出的尺寸一致', () => {
  it.each([
    ['RGBA PNG', async () => rgbaPng],
    ['RGB PNG', async () => await canvas(3).png().toBuffer()],
    ['灰度 PNG', async () => await canvas(3).toColourspace('b-w').png().toBuffer()],
    ['调色板 PNG', async () => await canvas(4).png({ palette: true }).toBuffer()],
    ['16 位 PNG', async () => await canvas(4).toColourspace('rgb16').png().toBuffer()],
    ['JPEG', async () => await canvas(3).jpeg().toBuffer()],
    ['WebP', async () => await canvas(4).webp().toBuffer()]
  ])('%s', async (_name, make) => {
    const bytes = await make()

    await expect(readImageSize(bytes)).resolves.toEqual(await sharpSize(bytes))
  })

  it('JPEG 与 WebP 走回落，format 是各自的格式', async () => {
    await expect(readImageSize(await canvas(3).jpeg().toBuffer())).resolves.toEqual({ format: 'jpeg', width: WIDTH, height: HEIGHT })
    await expect(readImageSize(await canvas(4).webp().toBuffer())).resolves.toEqual({ format: 'webp', width: WIDTH, height: HEIGHT })
  })

  it('PNG 头读出的是宽在前、高在后', async () => {
    await expect(readImageSize(rgbaPng)).resolves.toEqual({ format: 'png', width: WIDTH, height: HEIGHT })
  })

  it('IHDR 的 CRC 不对时回落 sharp，尺寸照样正确', async () => {
    const bytes = corrupt(buffer => { buffer[32] = buffer[32]! ^ 1 })

    await expect(readImageSize(bytes)).resolves.toEqual(await sharpSize(bytes))
  })
})

describe('头不可信时 sharp 的报错原样上抛', () => {
  it.each([
    ['只剩 8 字节签名', () => rgbaPng.subarray(0, 8)],
    ['宽为 0、CRC 重算', () => corrupt(buffer => buffer.writeUInt32BE(0, 16), true)],
    ['IHDR 长度字段改成 14', () => corrupt(buffer => buffer.writeUInt32BE(14, 8))],
    ['签名下标 1 改坏', () => corrupt(buffer => { buffer[1] = 0x51 })],
    ['签名下标 5 改坏', () => corrupt(buffer => { buffer[5] = 0x0b })],
    ['截断到 32 字节', () => rgbaPng.subarray(0, 32)]
  ])('%s', async (_name, make) => {
    const bytes = make()
    const message = await sharpError(bytes)

    await expect(readImageSize(bytes)).rejects.toThrow(message)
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
