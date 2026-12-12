import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zlib from 'node:zlib'
import sharp from 'sharp'

import { loadSharp, readImageSize, readPngSize } from '../../src/module/utils/media/sharp-loader'
import { sliceTallImage } from '../../src/module/utils/render/image-slicer'

vi.mock(import('../../src/module/utils/media/sharp-loader'), async original => ({
  ...await original(),
  loadSharp: vi.fn(),
  readImageSize: vi.fn()
}))

/**
 * 分片必须留住 alpha。
 *
 * 卡片根元素带 `rounded-[5rem]` + `overflow-hidden`，圆角外那圈是**透明像素**；
 * 截图侧靠 `imgType: 'png'` + `omitBackground: true` 把它带出来。
 * 分片是这条链路的最后一环：重新编码时丢掉 alpha，四角就变成白三角
 * （宿主自带的分片正是这么坏的，理由见 `image-slicer.ts` 开头）。
 *
 * 这一条没有别的测试覆盖 —— 把 `.png()` 改成 `.jpeg()`，全套用例在此之前都是绿的。
 */
globalThis.segment = { image: (file: unknown) => ({ type: 'image', file }) } as unknown as typeof segment
globalThis.logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as typeof logger

const WIDTH = 60
const RADIUS = 8

/** 造一张四角透明的高图，正是圆角卡片被 multiPageHeight 切开时的形状 */
const roundedTallPng = async (height: number): Promise<Buffer> => {
  const raw = Buffer.alloc(WIDTH * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const index = (y * WIDTH + x) * 4
      const corner =
        (x < RADIUS && y < RADIUS) ||
        (x >= WIDTH - RADIUS && y < RADIUS) ||
        (x < RADIUS && y >= height - RADIUS) ||
        (x >= WIDTH - RADIUS && y >= height - RADIUS)
      raw[index] = 220
      raw[index + 1] = 40
      raw[index + 2] = 40
      raw[index + 3] = corner ? 0 : 255
    }
  }
  return await sharp(raw, { raw: { width: WIDTH, height, channels: 4 } }).png().toBuffer()
}

const alphaAt = async (buffer: Buffer, corner: 'tl' | 'tr' | 'bl' | 'br'): Promise<number> => {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const x = corner === 'tl' || corner === 'bl' ? 0 : info.width - 1
  const y = corner === 'tl' || corner === 'tr' ? 0 : info.height - 1
  return data[(y * info.width + x) * info.channels + 3] as number
}

const fileOf = (image: unknown): Buffer => (image as { file: Buffer }).file

beforeEach(() => vi.clearAllMocks())
afterEach(() => vi.restoreAllMocks())

describe('sliceTallImage 保留圆角的透明像素', () => {
  it('切出来的每片都还是 png', async () => {
    const slices = await sliceTallImage({ type: 'image', file: await roundedTallPng(300) }, 120)

    expect(slices.length).toBeGreaterThan(1)
    expect(slices).toHaveLength(3)
    for (const slice of slices) {
      const metadata = await sharp(fileOf(slice)).metadata()
      expect(metadata.format).toBe('png')
      expect(metadata.hasAlpha).toBe(true)
      expect([metadata.width, metadata.height]).toEqual([WIDTH, 100])
    }
  })

  it('首片留住上面两角、末片留住下面两角', async () => {
    const slices = await sliceTallImage({ type: 'image', file: await roundedTallPng(300) }, 120)
    const first = fileOf(slices[0])
    const last = fileOf(slices[slices.length - 1] as unknown)

    // 0 = 完全透明。jpeg 编码会把它合成成 255（纯白），也就是成图四角的白三角
    expect(await alphaAt(first, 'tl')).toBe(0)
    expect(await alphaAt(first, 'tr')).toBe(0)
    expect(await alphaAt(last, 'bl')).toBe(0)
    expect(await alphaAt(last, 'br')).toBe(0)
  })

  it('不需要分片时原样返回，那张图的四角一个都不动', async () => {
    const png = await roundedTallPng(100)
    const slices = await sliceTallImage({ type: 'image', file: png }, 120)

    expect(slices).toHaveLength(1)
    expect(await alphaAt(fileOf(slices[0]), 'tl')).toBe(0)
    expect(await alphaAt(fileOf(slices[0]), 'br')).toBe(0)
  })
})

type Chunk = readonly [string, Buffer]

const pack = ([type, data]: Chunk): Buffer => {
  const body = Buffer.concat([Buffer.from(type), data])
  const length = Buffer.alloc(4)
  const crc = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  crc.writeUInt32BE(zlib.crc32(body))
  return Buffer.concat([length, body, crc])
}

const chunksOf = (png: Buffer): Chunk[] => {
  const chunks: Chunk[] = []
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset)
    const end = offset + 8 + length
    expect(png.readUInt32BE(end)).toBe(zlib.crc32(png.subarray(offset + 4, end)))
    chunks.push([png.toString('ascii', offset + 4, offset + 8), png.subarray(offset + 8, end)])
    offset = end + 4
  }
  return chunks
}

const makePng = (options: {
  raw: Buffer
  color?: number
  width?: number
  height?: number
  extra?: Chunk[]
  idats?: Buffer[]
  editHeader?: (header: Buffer) => void
  headerName?: string
}): Buffer => {
  const { raw, color = 6, width = 2, height = 12, extra = [], idats = [zlib.deflateSync(raw)] } = options
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = color
  options.editHeader?.(header)
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), pack([options.headerName ?? 'IHDR', header]), ...extra.map(pack),
    ...idats.map(data => pack(['IDAT', data])), pack(['IEND', Buffer.alloc(0)])
  ])
}

const rgbaRows = [
  '1f68b1fa438cd51e', '4ea4fa50a6fc52a8', '7de043a6096ccf32', 'ac1c8cfc6cdc4cbc',
  'db58d552cf4cc946', '0a941ea832bc46d0', '39d067fe952cc35a', '680cb054f89c40e4',
  '9748f9aa5b0cbd6e', 'c6844200be7c3af8', 'f5c08b5621ecb782', '24fcd4ac845c340c'
].map(hex => Buffer.from(hex, 'hex'))
const filtered = Buffer.from([
  '011f68b1fa24242424', '004ea4fa50a6fc52a8', '017de043a68c8c8c8c', '022f3c495663707d8a',
  '00db58d552cf4cc946', '010a941ea828282828', '03348658aa60666d73', '01680cb05490909090',
  '009748f9aa5b0cbd6e', '042f3c49562734f8f8', '00f5c08b5621ecb782', '0124fcd4ac60606060'
].join(''), 'hex')
const sample = makePng({ raw: filtered })
const rgba = (png: Buffer) => sharp(png).ensureAlpha().raw().toBuffer()
const unfiltered = (rows: Buffer[]) => Buffer.concat(rows.flatMap(row => [Buffer.from([0]), row]))
const sliceFiles = async (png: Buffer, limit = 3) => (await sliceTallImage({ type: 'image', file: png }, limit)).map(fileOf)
const expectFour = (files: Buffer[]) => {
  expect(files).toHaveLength(4)
  expect(files.map(readPngSize)).toEqual(Array(4).fill({ width: 2, height: 3 }))
}
const expectPixels = async (files: Buffer[], source: Buffer, expected: Buffer) => {
  expectFour(files)
  const original = await rgba(source)
  expect(original).toEqual(expected)
  for (const [index, file] of files.entries()) {
    expect(await rgba(file)).toEqual(original.subarray(index * 24, (index + 1) * 24))
  }
  expect(logger.warn).not.toHaveBeenCalled()
  expect(logger.debug).not.toHaveBeenCalled()
}

describe('手编 PNG：颜色、滤波和段形状', () => {
  it.each([[0, 1], [2, 3], [4, 2], [6, 4]])('S2-B：颜色类型 %i 每行所有通道保持原值', async (color, channels) => {
    const pixels = rgbaRows.flatMap(row => [row.subarray(0, 4), row.subarray(4)])
    const raw = Buffer.concat(pixels.flatMap((pixel, index) => {
      const value = color === 4 ? Buffer.from([pixel[0]!, pixel[3]!]) : pixel.subarray(0, channels)
      return index % 2 === 0 ? [Buffer.from([0]), value] : [value]
    }))
    const expected = Buffer.concat(pixels.map(pixel => {
      const gray = pixel[0]!
      return Buffer.from([gray, color % 4 === 0 ? gray : pixel[1]!, color % 4 === 0 ? gray : pixel[2]!, color >= 4 ? pixel[3]! : 255])
    }))
    const png = makePng({ color, raw })
    await expectPixels(await sliceFiles(png), png, expected)
  })

  it('S2-C：边界行 2/3/4 还原为 filter 0，片内行保留原残差', async () => {
    const files = await sliceFiles(sample)
    await expectPixels(files, sample, Buffer.concat(rgbaRows))
    for (const [index, file] of files.entries()) {
      const data = chunksOf(file).filter(([type]) => type === 'IDAT').map(([, bytes]) => bytes)
      const raw = zlib.inflateSync(Buffer.concat(data))
      expect(raw).toEqual(Buffer.concat([Buffer.from([0]), rgbaRows[index * 3]!, filtered.subarray(index * 27 + 9, (index + 1) * 27)]))
    }
  })

  it('S2-D：10 行不建流，11 行切 6/5，22 行切 8/8/6', async () => {
    const create = vi.spyOn(zlib, 'createInflate')
    const image = { file: makePng({ height: 10, raw: Buffer.alloc(90) }) }
    const result = await sliceTallImage(image, 10)
    expect(result).toHaveLength(1)
    expect(result[0]).toBe(image)
    expect(create).not.toHaveBeenCalled()
    for (const [height, expected] of [[11, [6, 5]], [22, [8, 8, 6]]] as const) {
      const files = await sliceFiles(makePng({ height, raw: Buffer.alloc(9 * height) }), 10)
      const heights = files.map(file => readPngSize(file)?.height)
      expect(heights).toEqual(expected)
      expect(heights.reduce<number>((sum, value) => sum + value!, 0)).toBe(height)
    }
    expect(create).toHaveBeenCalledTimes(2)
  })

  it.each([0, 2])('S2-E：颜色类型 %i 的透明色块在 IDAT 前，只有匹配像素透明', async color => {
    const rgb = color === 2
    const transparent = Buffer.from(rgb ? [0, 13, 0, 77, 0, 239] : [0, 13])
    const rows = rgbaRows.map((_, index) => Buffer.from(rgb ? [13, 77, 239, 13, 77, index] : [13, index]))
    const expected = Buffer.concat(rows.map((_, index) => Buffer.from(rgb ? [13, 77, 239, 0, 13, 77, index, 255] : [13, 13, 13, 0, index, index, index, 255])))
    const png = makePng({ raw: unfiltered(rows), color, extra: [['tRNS', transparent]] })
    const files = await sliceFiles(png)
    await expectPixels(files, png, expected)
    for (const file of files) {
      const chunks = chunksOf(file)
      expect(chunks[1]).toEqual(['tRNS', transparent])
      expect(chunks[2]?.[0]).toBe('IDAT')
    }
  })

  it.each([false, true])('S2-F：色彩块按原顺序保留，iCCP=%s', async profile => {
    const gamma: Chunk = ['gAMA', Buffer.from('0000b18f', 'hex')]
    const colorChunks: Chunk[] = profile
      ? [['iCCP', Buffer.concat([Buffer.from('test\0\0'), zlib.deflateSync(Buffer.from('profile'))])], ['cHRM', Buffer.alloc(32, 1)], gamma]
      : [['sRGB', Buffer.from([0])], gamma]
    const png = makePng({ raw: filtered, extra: profile ? colorChunks : [...colorChunks, ['tEXt', Buffer.from('note\0omit')]] })
    const files = await sliceFiles(png)
    expectFour(files)
    for (const file of files) {
      const chunks = chunksOf(file)
      expect(chunks.slice(1, 1 + colorChunks.length)).toEqual(colorChunks)
      expect(chunks.slice(1 + colorChunks.length, -1).map(([type]) => type)).toEqual(expect.arrayContaining(['IDAT']))
      expect(chunks.slice(1 + colorChunks.length, -1).every(([type]) => type === 'IDAT')).toBe(true)
      expect(chunks.at(-1)).toEqual(['IEND', Buffer.alloc(0)])
    }
  })

  it('S2-G：不同 IDAT 边界切出的四片逐字节相同', async () => {
    const compressed = zlib.deflateSync(filtered)
    const split = makePng({ raw: filtered, idats: [compressed.subarray(0, 5), compressed.subarray(5, 24), compressed.subarray(24)] })
    const single = await sliceFiles(sample)
    const multiple = await sliceFiles(split)
    await expectPixels(single, sample, Buffer.concat(rgbaRows))
    await expectPixels(multiple, split, Buffer.concat(rgbaRows))
    expect(multiple).toEqual(single)
  })

  it.each(['file', 'data.file', 'data'])('S2-H：%s 保留字段、前缀和原始载荷', async shape => {
    const wrap = (png: Buffer) => {
      const base = { type: 'image', name: '圆角图' }
      if (shape === 'file') return { ...base, file: png }
      if (shape === 'data.file') return { ...base, data: { name: '附件', file: `base64://${png.toString('base64')}` } }
      return { ...base, data: `data:image/png;base64,${png.toString('base64')}` }
    }
    const image = wrap(Buffer.from(sample))
    const result = await sliceTallImage(image, 3)
    const files = result.map(part => {
      const wrapped = part as ReturnType<typeof wrap>
      if ('file' in wrapped) return wrapped.file
      const { data } = wrapped
      const text = typeof data === 'string' ? data.slice('data:image/png;base64,'.length) : data.file.slice('base64://'.length)
      return Buffer.from(text, 'base64')
    })
    await expectPixels(files, sample, Buffer.concat(rgbaRows))
    expect(result).toEqual(files.map(wrap))
    expect(image).toEqual(wrap(sample))
  })
})

const expectOriginal = async (image: object, limit: number) => {
  const result = await sliceTallImage(image, limit)
  expect(result).toHaveLength(1)
  expect(result[0]).toBe(image)
}

const expectFailure = async (png: Buffer, limit = 3) => {
  await expectOriginal({ type: 'image', file: png }, limit)
  expect(logger.warn).toHaveBeenCalledTimes(1)
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[Render] 成图分片失败，改为发送整张：'))
  expect(logger.debug).not.toHaveBeenCalled()
}

describe('早退和损坏的 PNG', () => {
  it('S2-I：无效高度和无载荷的段不建流', async () => {
    const create = vi.spyOn(zlib, 'createInflate')
    for (const limit of [0, -1, NaN, Infinity]) await expectOriginal({ file: sample }, limit)
    await expectOriginal({ type: 'image' }, 3)
    expect(create).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.debug).not.toHaveBeenCalled()
    expectFour(await sliceFiles(sample))
    expect(create).toHaveBeenCalledOnce()
  })

  it.each([
    [8, 16, '位深 16、颜色类型 6、隔行 0、压缩方法 0、滤波方法 0'],
    [9, 3, '位深 8、颜色类型 3、隔行 0、压缩方法 0、滤波方法 0'],
    [12, 1, '位深 8、颜色类型 6、隔行 1、压缩方法 0、滤波方法 0'],
    [10, 1, '位深 8、颜色类型 6、隔行 0、压缩方法 1、滤波方法 0'],
    [11, 1, '位深 8、颜色类型 6、隔行 0、压缩方法 0、滤波方法 1']
  ] as const)('S2-J：IHDR[%i]=%i 只报一条格式说明', async (offset, value, fields) => {
    const create = vi.spyOn(zlib, 'createInflate')
    await expectOriginal({ file: makePng({ raw: filtered, editHeader: header => { header[offset] = value } }) }, 3)
    expect(create).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.debug).toHaveBeenCalledTimes(1)
    expect(logger.debug).toHaveBeenCalledWith(`[Render] 成图 PNG ${fields}，不在可切范围内，整张发送`)
  })

  it('S2-K：JPEG、坏 CRC、IHDX 不建流，不调 loader', async () => {
    const create = vi.spyOn(zlib, 'createInflate')
    const badCrc = Buffer.from(sample)
    badCrc[32] = badCrc[32]! ^ 1
    for (const file of [await sharp(sample).jpeg().toBuffer(), badCrc, makePng({ raw: filtered, headerName: 'IHDX' })]) {
      await expectOriginal({ file }, 3)
    }
    expect(create).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.debug).not.toHaveBeenCalled()
    expectFour(await sliceFiles(sample))
    expect(create).toHaveBeenCalledOnce()
    expect(readImageSize).not.toHaveBeenCalled()
    expect(loadSharp).not.toHaveBeenCalled()
  })

  it.each([
    ['无 IDAT', () => makePng({ raw: filtered, idats: [] })],
    ['块长度越界', () => {
      const bad = Buffer.from(sample)
      bad.writeUInt32BE(bad.length, 33)
      return bad
    }],
    ['未写 IEND', () => sample.subarray(0, -12)]
  ] as const)('S2-L：%s 只交回原段', async (_name, fixture) => {
    await expectFailure(fixture())
  })

  it('S2-L：完整 IDAT 和 IEND 中的截断 zlib 由真实 inflate 报错', async () => {
    const create = vi.spyOn(zlib, 'createInflate')
    const truncated = zlib.deflateSync(filtered).subarray(0, -2)
    await expectFailure(makePng({ raw: filtered, idats: [truncated] }))
    expect(create).toHaveBeenCalledOnce()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unexpected end of file'))
  }, 5000)

  it.each([
    ['少一行', 12], ['多一行', 20], ['三行加半行', 14], ['四行加半行', 18]
  ] as const)('S2-M：有效 zlib，%s', async (_name, length) => {
    await expectFailure(makePng({ width: 3, height: 4, color: 0, raw: Buffer.alloc(length) }), 1)
  })

  it('S2-N：有效 zlib 中的 filter 5 不得当作无滤波', async () => {
    const raw = Buffer.from(filtered)
    raw[27] = 5
    await expectFailure(makePng({ raw }))
  })
})

const realInflate = zlib.createInflate
const realDeflate = zlib.createDeflate

const holdFirstWrite = (stream: zlib.Inflate | zlib.Deflate) => {
  const consumed = Promise.withResolvers<void>()
  const write = stream.write.bind(stream)
  const writes = vi.spyOn(stream, 'write').mockImplementationOnce((data, encoding, callback) => {
    const done = typeof encoding === 'function' ? encoding : callback
    write(data, typeof encoding === 'string' ? encoding : 'utf8', error => {
      done?.(error)
      consumed.resolve()
    })
    return false
  })
  return { consumed: consumed.promise, writes }
}

describe('真实 zlib 流的故障传播和背压', () => {
  it.each(['inflate', '第二片 deflate'])('S2-O：%s 报错，销毁活动双流且不交付首片', async side => {
    const compressed = zlib.deflateSync(filtered, { level: 0 })
    const boundary = 7 + 4 * 9
    const png = makePng({ raw: filtered, idats: [compressed.subarray(0, boundary), compressed.subarray(boundary)] })
    const inflate = realInflate()
    const blocked = holdFirstWrite(inflate)
    vi.spyOn(zlib, 'createInflate').mockReturnValue(inflate)
    const active = realDeflate({ level: 6 })
    const first = side === 'inflate' ? active : realDeflate({ level: 6 })
    const create = vi.spyOn(zlib, 'createDeflate').mockReturnValueOnce(first).mockReturnValueOnce(active)
    const waiting = holdFirstWrite(active)
    const result = expectFailure(png)
    await Promise.all([blocked.consumed, waiting.consumed])
    expect(inflate.destroyed).toBe(false)
    expect(inflate.bytesWritten).toBeLessThan(compressed.length)
    expect(active.destroyed).toBe(false)
    expect(active.listenerCount('drain')).toBeGreaterThan(0)
    expect(waiting.writes).toHaveBeenCalledOnce()
    if (side !== 'inflate') expect(first.readableEnded).toBe(true)
    const failing = side === 'inflate' ? inflate : active
    failing.destroy(new Error(`${side} 受控故障`))
    await result
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`${side} 受控故障`))
    expect(inflate.destroyed).toBe(true)
    expect(active.destroyed).toBe(true)
    expect(active.listenerCount('drain')).toBe(0)
    expect(create).toHaveBeenCalledTimes(side === 'inflate' ? 1 : 2)
  }, 5000)

  it('S2-P：已接受的行只写一次，drain 前不写下一行', async () => {
    const baseline = await sliceFiles(sample)
    expectFour(baseline)
    const stream = realDeflate({ level: 6 })
    const held = holdFirstWrite(stream)
    vi.spyOn(zlib, 'createDeflate').mockReturnValueOnce(stream)
    const result = sliceFiles(sample)
    await held.consumed
    const beforeDrain = held.writes.mock.calls.length
    expect(stream.listenerCount('drain')).toBeGreaterThan(0)
    expect(beforeDrain).toBe(1)
    expect(stream.writableEnded).toBe(false)
    stream.emit('drain')
    const files = await result
    expectFour(files)
    expect(held.writes.mock.calls.length).toBeGreaterThan(beforeDrain)
    expect(files).toEqual(baseline)
    expect(stream.listenerCount('drain')).toBe(0)
  }, 5000)

  it('S2-P：write 返回 true 后，消费者下一轮读到原来的首行', async () => {
    const rows = Array.from({ length: 12 }, (_, index) => Buffer.alloc(8, (index + 1) * 10))
    const png = makePng({ raw: unfiltered(rows) })
    const stream = realDeflate({ level: 6 })
    const transform = stream._transform.bind(stream)
    const observed = Promise.withResolvers<Buffer>()
    vi.spyOn(stream, '_transform').mockImplementationOnce((data: Buffer, encoding, callback) => {
      setImmediate(() => {
        observed.resolve(Buffer.from(data))
        transform(data, encoding, callback)
      })
    })
    const writes = vi.spyOn(stream, 'write')
    vi.spyOn(zlib, 'createDeflate').mockReturnValueOnce(stream)
    const result = sliceFiles(png)
    const first = await observed.promise
    const files = await result
    expect(first).toEqual(Buffer.from([0, 10, 10, 10, 10, 10, 10, 10, 10]))
    expect(writes.mock.results[0]?.value).toBe(true)
    await expectPixels(files, png, Buffer.concat(rows))
  }, 5000)
})
