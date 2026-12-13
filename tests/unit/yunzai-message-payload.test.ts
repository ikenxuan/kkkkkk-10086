import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'

const networkCtor = vi.hoisted(() => vi.fn())
const debugMock = vi.hoisted(() => vi.fn())
const warnMock = vi.hoisted(() => vi.fn())
const scanMock = vi.hoisted(() => vi.fn(async (image: Buffer): Promise<string | null> => image.toString()))

vi.stubGlobal('logger', { debug: debugMock, warn: warnMock })
vi.mock('@ikenxuan/qrcode', () => ({ scan: scanMock }))
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { removeCache: false, Theme: 0 } }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class Networks {
    constructor (options: unknown) { networkCtor(options) }
    async getData () { return new TextEncoder().encode('fetched').buffer }
  }
}))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginName: 'kkkkkk-10086' }
}))

const { default: Common } = await import('../../src/module/utils/host/Common')

describe('Yunzai message payload compatibility', () => {
  it('extracts a link from a single message segment', async () => {
    const event = {
      message: { type: 'text', text: 'https://v.douyin.com/video/123' },
      msg: ''
    } as any

    await expect(Common.getReplyMessage(event)).resolves.toBe('https://v.douyin.com/video/123')
  })

  it('当前消息的粗筛跟注册表路由同口径：无 URL 的快手文案、webcast 域、裸 BV、t.bilibili 都放行，陌生域名不放行', async () => {
    const eventOf = (text: string) => ({ message: { type: 'text', text }, msg: '' }) as any

    for (const text of [
      '快手\n看看这个视频\n快手',
      'https://webcast.amemv.com/webcast/reflow/1',
      'BV1xxxxxxxxx',
      'https://t.bilibili.com/123'
    ]) {
      await expect(Common.getReplyMessage(eventOf(text))).resolves.toBe(text)
    }
    await expect(Common.getReplyMessage(eventOf('https://example.com/x'))).resolves.toBe('')
  })

  it('accepts a Buffer from an image segment as an already decoded image', async () => {
    const image = Buffer.from('image-payload')

    await expect(Common.getImageBuffer(image as unknown as string)).resolves.toEqual(image)
  })

  it('falls back to a usable image URL when file is a Readable stream', async () => {
    const event = {
      message: {
        type: 'image',
        file: Readable.from('stream-payload'),
        url: Buffer.from('https://v.douyin.com/video/456')
      },
      msg: ''
    } as any

    await expect(Common.getReplyMessage(event)).resolves.toBe('https://v.douyin.com/video/456')
  })

  it('图片地址指向本机/内网字面量时不发请求', async () => {
    networkCtor.mockClear()
    for (const url of [
      'http://127.0.0.1/a.png',
      'http://localhost:8080/a.png',
      'http://10.0.0.2/a.png',
      'http://172.16.0.1/a.png',
      'http://192.168.1.1/a.png',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1/a.png',
      'http://0.0.0.0/a.png',
      'http://nas.local/a.png',
      'http://[::1]/a.png',
      'http://[::ffff:127.0.0.1]/a.png',
      'http://[fe80::1]/a.png',
      'http://[fd00::1]/a.png'
    ]) {
      await expect(Common.getImageBuffer(url)).resolves.toBeNull()
    }
    expect(networkCtor).not.toHaveBeenCalled()
  })

  it('公网 http(s) 图片照常拉取', async () => {
    networkCtor.mockClear()
    await expect(Common.getImageBuffer('https://p3.douyinpic.com/a.png')).resolves.toEqual(Buffer.from('fetched'))
    expect(networkCtor).toHaveBeenCalledTimes(1)
  })
})

describe('图片扫码前的内存预算、串行排队与候选去重', () => {
  const ORIGINAL = 'https://v.douyin.com/original/'
  const TWO_GIB = 2 ** 31
  const toBase64 = (input: string | Buffer) => `base64://${(typeof input === 'string' ? Buffer.from(input) : input).toString('base64')}`

  const makePngHeader = (width: number, height: number): Buffer => {
    const header = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
    header.writeUInt32BE(13, 8)
    header.write('IHDR', 12, 'latin1')
    header.writeUInt32BE(width, 16)
    header.writeUInt32BE(height, 20)
    header.writeUInt32BE(zlib.crc32(header.subarray(12, 29)), 29)
    return header
  }

  const makeVp8xHeader = (width: number, height: number): Buffer => {
    const header = Buffer.alloc(30)
    header.write('RIFF', 0, 'latin1')
    header.writeUInt32LE(22, 4)
    header.write('WEBP', 8, 'latin1')
    header.write('VP8X', 12, 'latin1')
    header.writeUInt32LE(10, 16)
    header.writeUIntLE(width - 1, 24, 3)
    header.writeUIntLE(height - 1, 27, 3)
    return header
  }

  const makeJpegHeader = (width: number, height: number): Buffer => {
    const header = Buffer.alloc(21)
    header[0] = 0xff
    header[1] = 0xd8
    header[2] = 0xff
    header[3] = 0xc0
    header.writeUInt16BE(17, 4)
    header[6] = 8
    header.writeUInt16BE(height, 7)
    header.writeUInt16BE(width, 9)
    header[11] = 3
    return header
  }

  beforeEach(() => {
    scanMock.mockReset().mockImplementation(async (image: Buffer) => image.toString())
    debugMock.mockClear()
    warnMock.mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('长边 4000 的图原样交给 scan', async () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(TWO_GIB)
    const png = makePngHeader(4000, 3000)
    scanMock.mockResolvedValueOnce(ORIGINAL)

    await expect(Common.tryScanImageQrCode(toBase64(png))).resolves.toBe(ORIGINAL)
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(png)
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('长边正好 1600 时原样交给扫码', async () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(TWO_GIB)
    const png = makePngHeader(1200, 1600)
    scanMock.mockResolvedValueOnce(ORIGINAL)

    await expect(Common.tryScanImageQrCode(toBase64(png))).resolves.toBe(ORIGINAL)
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(png)
  })

  it('不是图片的字节也交给 scan，scan 返回 null 时不报错、结果为 null', async () => {
    const raw = Buffer.from('not-an-image')
    scanMock.mockResolvedValueOnce(null)

    await expect(Common.tryScanImageQrCode(toBase64(raw), '引用图片')).resolves.toBeNull()
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(raw)
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('S3-4a：PNG 预计占用等于总内存一半时照常扫码，超过时跳过并打 warn（×32）', async () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(TWO_GIB)
    const atLimit = makePngHeader(33554432, 1)
    scanMock.mockResolvedValueOnce(ORIGINAL)

    await expect(Common.tryScanImageQrCode(toBase64(atLimit), '引用图片')).resolves.toBe(ORIGINAL)
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(atLimit)
    expect(warnMock).not.toHaveBeenCalled()

    scanMock.mockClear()
    const overLimit = makePngHeader(33554433, 1)
    await expect(Common.tryScanImageQrCode(toBase64(overLimit), '引用图片')).resolves.toBeNull()
    expect(scanMock).not.toHaveBeenCalled()
    expect(warnMock).toHaveBeenCalledTimes(1)
    const message = String(warnMock.mock.calls[0]?.[0])
    expect(message).toContain('引用图片')
    expect(message).toContain('33554433×1')
    expect(message).toContain('跳过识别')
  })

  it('S3-4b：内存阈值随 os.totalmem 动态变化', async () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(64 * 1024 ** 3)
    const png = makePngHeader(33554433, 1)
    scanMock.mockResolvedValueOnce(ORIGINAL)

    await expect(Common.tryScanImageQrCode(toBase64(png), '引用图片')).resolves.toBe(ORIGINAL)
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(png)
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('S3-4c：按总内存一半而非可用内存判断，freemem 极低仍照常扫码', async () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(TWO_GIB)
    vi.spyOn(os, 'freemem').mockReturnValue(1024 * 1024)
    const png = makePngHeader(4000, 3000)
    scanMock.mockResolvedValueOnce(ORIGINAL)

    await expect(Common.tryScanImageQrCode(toBase64(png))).resolves.toBe(ORIGINAL)
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(png)
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('S3-4d：WebP 阈值上下各一例（×32）', async () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(TWO_GIB)
    const atLimit = makeVp8xHeader(8192, 4096)
    scanMock.mockResolvedValueOnce(ORIGINAL)

    await expect(Common.tryScanImageQrCode(toBase64(atLimit), '引用图片')).resolves.toBe(ORIGINAL)
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(atLimit)
    expect(warnMock).not.toHaveBeenCalled()

    scanMock.mockClear()
    const overLimit = makeVp8xHeader(11184811, 3)
    await expect(Common.tryScanImageQrCode(toBase64(overLimit), '引用图片')).resolves.toBeNull()
    expect(scanMock).not.toHaveBeenCalled()
    expect(warnMock).toHaveBeenCalledTimes(1)
  })

  it('S3-4e：JPEG 阈值上下各一例（×17，区别于 PNG 的 ×32）', async () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(TWO_GIB)
    const underLimit = makeJpegHeader(65535, 963)
    scanMock.mockResolvedValueOnce(ORIGINAL)

    await expect(Common.tryScanImageQrCode(toBase64(underLimit), '引用图片')).resolves.toBe(ORIGINAL)
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(underLimit)
    expect(warnMock).not.toHaveBeenCalled()

    scanMock.mockClear()
    const overLimit = makeJpegHeader(65535, 964)
    await expect(Common.tryScanImageQrCode(toBase64(overLimit), '引用图片')).resolves.toBeNull()
    expect(scanMock).not.toHaveBeenCalled()
    expect(warnMock).toHaveBeenCalledTimes(1)
  })

  it('S3-5a：并发扫码串行执行，前一次未完成前不启动第二次', async () => {
    let releaseFirst!: () => void
    scanMock
      .mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { releaseFirst = resolve })
        return null
      })
      .mockResolvedValueOnce(ORIGINAL)

    const first = Common.tryScanImageQrCode(toBase64('img-1'))
    const second = Common.tryScanImageQrCode(toBase64('img-2'))

    await vi.waitFor(() => expect(scanMock).toHaveBeenCalledTimes(1))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(scanMock).toHaveBeenCalledTimes(1)

    releaseFirst()
    await vi.waitFor(() => expect(scanMock).toHaveBeenCalledTimes(2))
    await expect(Promise.all([first, second])).resolves.toEqual([null, ORIGINAL])
  })

  it('S3-5b：前一次扫码抛错不阻塞后续排队调用', async () => {
    scanMock
      .mockRejectedValueOnce(new Error('decode crashed'))
      .mockResolvedValueOnce(ORIGINAL)

    const first = Common.tryScanImageQrCode(toBase64('bad'))
    const second = Common.tryScanImageQrCode(toBase64('good'))

    await expect(Promise.all([first, second])).resolves.toEqual([null, ORIGINAL])
    expect(scanMock).toHaveBeenCalledTimes(2)
    expect(warnMock).toHaveBeenCalledTimes(1)
    expect(String(warnMock.mock.calls[0]?.[0])).toContain('识别消息图片二维码失败')
  })

  it('S3-5c：同时到 10 份时 1 个在扫 + 8 个排队、第 10 份直接跳过，完成后恢复空闲', async () => {
    let releaseFirst!: () => void
    let callIndex = 0
    scanMock.mockImplementation(async () => {
      if (callIndex++ === 0) {
        await new Promise<void>(resolve => { releaseFirst = resolve })
      }
      return null
    })

    const calls = Array.from({ length: 10 }, (_, index) => Common.tryScanImageQrCode(toBase64(`fake-${index}`)))
    await expect(calls[9]).resolves.toBeNull()
    expect(debugMock.mock.calls.filter(call => String(call[0]).includes('排队已满'))).toHaveLength(1)
    expect(scanMock).toHaveBeenCalledTimes(1)

    releaseFirst()
    await vi.waitFor(async () => {
      const settled = await Promise.all(calls)
      expect(settled).toEqual(Array(10).fill(null))
    })
    expect(scanMock).toHaveBeenCalledTimes(9)

    await Common.tryScanImageQrCode(toBase64('fake-11'))
    expect(scanMock).toHaveBeenCalledTimes(10)
    expect(debugMock.mock.calls.filter(call => String(call[0]).includes('排队已满'))).toHaveLength(1)
  })

  it('S3-5d：两轮全部失败时每次都正确释放排队名额与队尾', async () => {
    for (let round = 1; round <= 2; round++) {
      let rejectFirst!: (error: Error) => void
      let callIndex = 0
      scanMock.mockImplementation(async () => {
        if (callIndex++ === 0) {
          await new Promise<void>((_resolve, reject) => { rejectFirst = reject })
        }
        throw new Error(`round-${round}-fail`)
      })

      const calls = Array.from({ length: 10 }, (_, index) => Common.tryScanImageQrCode(toBase64(`fail-${round}-${index}`)))
      await expect(calls[9]).resolves.toBeNull()
      rejectFirst(new Error(`round-${round}-first-fail`))

      await expect(Promise.all(calls)).resolves.toEqual(Array(10).fill(null))
      expect(scanMock).toHaveBeenCalledTimes(round * 9)
      expect(debugMock.mock.calls.filter(call => String(call[0]).includes('排队已满'))).toHaveLength(round)
      expect(warnMock.mock.calls.filter(call => String(call[0]).includes('识别消息图片二维码失败'))).toHaveLength(round * 9)
    }
  })

  it('file 与 url 是同一个地址时只扫码一次', async () => {
    const same = toBase64('no-qr-here')

    await expect(Common.extractMessageText([{ type: 'image', file: same, url: same, data: { file: '' } }] as any)).resolves.toBe('')
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(Buffer.from('no-qr-here'))
  })

  it('第一个候选认出链接后不再试后面的', async () => {
    const segment = { type: 'image', file: toBase64(ORIGINAL), url: toBase64('https://v.douyin.com/second/'), data: { file: toBase64('third') } }

    await expect(Common.extractMessageText([segment] as any)).resolves.toBe(ORIGINAL)
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(Buffer.from(ORIGINAL))
  })
})
