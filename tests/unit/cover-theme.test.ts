import { deflateSync } from 'node:zlib'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const configMock = vi.hoisted(() => ({ app: { Theme: 0 as number } }))
const networksMock = vi.hoisted(() => ({
  construct: vi.fn(),
  getData: vi.fn<() => Promise<ArrayBuffer>>()
}))
const loggerMock = vi.hoisted(() => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()
}))

vi.mock('../../src/module/utils/index', () => ({
  Config: configMock,
  Common: { useDarkTheme: () => true },
  Networks: class NetworksMock {
    constructor (options: unknown) { networksMock.construct(options) }
    getData () { return networksMock.getData() }
  }
}))
vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: loggerMock }))
// 下面四个是 Common.js 真身在 vitest 里站起来所需的替身（同 theme.test.ts）
vi.mock('../../src/module/utils/host/Base', () => ({
  Base: { getBotAdapterName: () => '' }
}))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class NetworksMock {}
}))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { clientPath: process.cwd(), pluginName: 'cover-theme-test' }
}))

const {
  decodePngToPixels,
  getCoverUrl,
  buildProxyImageUrl,
  resolveRenderTheme
} = await import('../../src/module/utils/render/cover-theme')

const crc32 = (buf: Buffer): number => {
  let crc = -1
  for (const byte of buf) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ -1) >>> 0
}

const chunk = (type: string, data: Buffer): Buffer => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typeAndData))
  return Buffer.concat([length, typeAndData, crc])
}

/** 现场造一张 8bit、filter 0 的 PNG；`bitDepth` 可改成 16 用来测拒收 */
const makePng = (width: number, height: number, channels: 3 | 4, pixel: number[], bitDepth = 8): Buffer => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = bitDepth
  ihdr[9] = channels === 4 ? 6 : 2
  const rows: Buffer[] = []
  for (let y = 0; y < height; y++) {
    rows.push(Buffer.from([0, ...Array.from({ length: width }, () => pixel).flat()]))
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const toArrayBuffer = (buf: Buffer): ArrayBuffer =>
  buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer

beforeEach(() => {
  configMock.app.Theme = 0
  networksMock.construct.mockReset()
  networksMock.getData.mockReset()
  loggerMock.info.mockReset()
  loggerMock.warn.mockReset()
})

describe('decodePngToPixels', () => {
  it('decodes 4x4 RGBA and RGB PNGs into RGBA pixels', () => {
    const rgba = decodePngToPixels(makePng(4, 4, 4, [10, 20, 30, 40]))
    expect(rgba).toMatchObject({ width: 4, height: 4 })
    expect(rgba?.data.length).toBe(4 * 4 * 4)
    expect(Array.from(rgba!.data.subarray(0, 4))).toEqual([10, 20, 30, 40])
    expect(Array.from(rgba!.data.subarray(60, 64))).toEqual([10, 20, 30, 40])

    const rgb = decodePngToPixels(makePng(4, 4, 3, [200, 100, 50]))
    expect(rgb?.data.length).toBe(4 * 4 * 4)
    expect(Array.from(rgb!.data.subarray(0, 4))).toEqual([200, 100, 50, 255])
    expect(Array.from(rgb!.data.subarray(60, 64))).toEqual([200, 100, 50, 255])
  })

  it('rejects non-PNG buffers and 16bit PNGs', () => {
    expect(decodePngToPixels(Buffer.from('GIF89a'))).toBeNull()
    expect(decodePngToPixels(Buffer.alloc(0))).toBeNull()
    expect(decodePngToPixels(makePng(2, 2, 4, [0, 0, 0, 0, 0, 0, 0, 0], 16))).toBeNull()
  })
})

describe('getCoverUrl', () => {
  it('reads the cover field of each smart-theme route', () => {
    expect(getCoverUrl('douyin/video-work', { image_url: 'https://a/v.jpg' })).toBe('https://a/v.jpg')
    expect(getCoverUrl('bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD', { image_url: 'https://a/l.jpg' })).toBe('https://a/l.jpg')
    expect(getCoverUrl('douyin/image-work', {
      image_list: { images: [{ url: '' }, { url: 'https://a/i.jpg' }] }
    })).toBe('https://a/i.jpg')
  })

  it('returns an empty string for unknown routes or malformed data', () => {
    expect(getCoverUrl('other/help', { image_url: 'https://a/v.jpg' })).toBe('')
    expect(getCoverUrl('douyin/video-work', null)).toBe('')
    expect(getCoverUrl('douyin/video-work', { image_url: 1 })).toBe('')
  })

  it('builds a weserv 96x96 png proxy url', () => {
    expect(buildProxyImageUrl('https://a/v.jpg')).toBe('https://images.weserv.nl/?url=https%3A%2F%2Fa%2Fv.jpg&w=96&h=96&fit=cover&output=png')
    expect(buildProxyImageUrl('')).toBe('')
  })
})

describe('resolveRenderTheme', () => {
  const data = { image_url: 'https://a/v.jpg' }

  it('does not fetch anything unless Theme is 3', async () => {
    configMock.app.Theme = 1
    await expect(resolveRenderTheme('douyin/video-work', data)).resolves.toBe(true)
    expect(networksMock.construct).not.toHaveBeenCalled()
  })

  it('does not fetch for routes outside the smart set', async () => {
    configMock.app.Theme = 3
    await expect(resolveRenderTheme('other/help', data)).resolves.toBe(true)
    expect(networksMock.construct).not.toHaveBeenCalled()
  })

  it('picks dark for a black cover and light for a white cover', async () => {
    configMock.app.Theme = 3
    networksMock.getData.mockResolvedValueOnce(toArrayBuffer(makePng(4, 4, 4, [0, 0, 0, 255])))
    await expect(resolveRenderTheme('douyin/video-work', data)).resolves.toBe(true)
    expect(networksMock.construct).toHaveBeenCalledWith(expect.objectContaining({
      url: buildProxyImageUrl(data.image_url),
      type: 'arraybuffer'
    }))

    networksMock.getData.mockResolvedValueOnce(toArrayBuffer(makePng(4, 4, 3, [255, 255, 255])))
    await expect(resolveRenderTheme('douyin/video-work', data)).resolves.toBe(false)
    expect(loggerMock.info).toHaveBeenCalledTimes(2)
    expect(loggerMock.info.mock.calls[1][0]).toContain('douyin/video-work -> 浅色')
  })

  it('falls back to Common.useDarkTheme() with a warn when fetching fails', async () => {
    configMock.app.Theme = 3
    networksMock.getData.mockRejectedValue(new Error('boom'))
    await expect(resolveRenderTheme('douyin/video-work', data)).resolves.toBe(true)
    // 代理与原 URL 各试一次
    expect(networksMock.construct).toHaveBeenCalledTimes(2)
    expect(loggerMock.warn).toHaveBeenCalledTimes(1)
    expect(loggerMock.warn.mock.calls[0][0]).toContain('封面取色失败')
  })
})
