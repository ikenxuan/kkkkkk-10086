import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zlib from 'node:zlib'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * sharp 加载失败时的降级：Windows 上别的插件先载了另一个 minor 的 libvips，本仓再 import sharp 会抛 ERR_DLOPEN_FAILED。
 * 断言只看行为，不比错误原文：vitest 会把工厂抛的错再包一层。
 */
vi.mock('sharp', () => {
  throw new Error('Could not load the "sharp" module using the win32-x64 runtime\nERR_DLOPEN_FAILED: The specified procedure could not be found.')
})

const screenshotFileMock = vi.hoisted(() => vi.fn())
const renderReactTemplateMock = vi.hoisted(() => vi.fn())
const resolveReactTemplateRouteMock = vi.hoisted(() => vi.fn())
const getCacheManagerMock = vi.hoisted(() => vi.fn())
const scanMock = vi.hoisted(() => vi.fn(async (_image: Buffer): Promise<string | null> => null))
const renderConfig = vi.hoisted(() => ({
  app: { renderScale: 100, RenderWaitTime: 30, multiPageRender: true, multiPageHeight: 100, ambientCover: { coverOpacity: 0.7, edge: 0.9, middle: 0.2 }, cache: { debugHours: 13 } }
}))

vi.mock('../../src/runtime/puppeteer', () => ({
  default: { screenshotFile: screenshotFileMock, screenshotsFile: vi.fn() }
}))
vi.mock('../../src/module/utils/host/Common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/module/utils/host/Common')>()
  return {
    ...actual,
    default: Object.assign(Object.create(Object.getPrototypeOf(actual.default)), actual.default, { useDarkTheme: () => true })
  }
})
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { removeCache: false, Theme: 0, ...renderConfig.app } }
}))
vi.mock('@/module/utils/cache/runtime', async importOriginal => ({
  ...await importOriginal<typeof import('@/module/utils/cache/runtime')>(),
  getCacheManager: getCacheManagerMock
}))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginPath: 'C:/yunzai/plugins/kkkkkk-10086', pluginName: 'kkkkkk-10086', version: '2.36.0', BotName: 'TRSS-Yunzai', BotVersion: '3.1.0' }
}))
vi.mock('../../src/module/utils/react-template/index', () => ({
  renderReactTemplate: renderReactTemplateMock,
  resolveReactTemplateRoute: resolveReactTemplateRouteMock
}))
vi.mock('@ikenxuan/qrcode', () => ({ scan: scanMock }))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class Networks {
    async getData () { return new ArrayBuffer(0) }
  }
}))

const loggerSpies = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), mark: vi.fn() }
globalThis.logger = loggerSpies as unknown as typeof logger
globalThis.segment = { image: (file: unknown) => ({ type: 'image', file }) } as unknown as typeof segment
const cacheRoot = { current: undefined as string | undefined }

/**
 * 拼一个 PNG 数据块。
 * @param type 四字母块类型
 * @param data 块内容
 * @returns 长度 + 类型 + 内容 + CRC
 */
const pngChunk = (type: string, data: Buffer): Buffer => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(body))
  return Buffer.concat([length, body, crc])
}

/**
 * 8 位 RGBA、无滤波的 PNG；sharp 被替身成抛错，夹具只能手拼。
 * @param width 宽
 * @param height 高
 * @param raw 含每行滤波字节的像素数据，默认全透明
 * @returns PNG 字节
 */
const makePng = (width: number, height: number, raw = Buffer.alloc((width * 4 + 1) * height)): Buffer => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

const TALL_PNG = makePng(1, 500, Buffer.concat([1, 2, 3, 4, 5].map(red => Buffer.alloc(500, Buffer.from([0, red, 0, 0, 255])))))
const SHORT_PNG = makePng(1, 1)
const OVERSIZED_PNG = makePng(1, 2000)
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

const SHORT_PNG_BAD_CRC = Buffer.from(SHORT_PNG)
SHORT_PNG_BAD_CRC[32] = SHORT_PNG_BAD_CRC[32]! ^ 1

const SHORT_PNG_IHDX = Buffer.from(SHORT_PNG)
SHORT_PNG_IHDX.write('IHDX', 12, 'latin1')
SHORT_PNG_IHDX.writeUInt32BE(zlib.crc32(SHORT_PNG_IHDX.subarray(12, 29)), 29)

const sharpWarnings = () => loggerSpies.warn.mock.calls.filter(call => String(call[0]).includes('[sharp]'))

const expectFiveSlices = (result: unknown) => {
  expect(Array.isArray(result)).toBe(true)
  const heights = (result as { file: Buffer }[]).map(({ file }, index) => {
    expect(file.subarray(0, 8)).toEqual(TALL_PNG.subarray(0, 8))
    expect(file.toString('ascii', 12, 16)).toBe('IHDR')
    expect(file.readUInt32BE(16)).toBe(1)
    const idats: Buffer[] = []
    for (let offset = 33; offset < file.length;) {
      const length = file.readUInt32BE(offset)
      if (file.toString('ascii', offset + 4, offset + 8) === 'IDAT') idats.push(file.subarray(offset + 8, offset + 8 + length))
      offset += length + 12
    }
    const expectedRow = Buffer.from([0, index + 1, 0, 0, 255])
    expect(zlib.inflateSync(Buffer.concat(idats))).toEqual(Buffer.alloc(100 * expectedRow.length, expectedRow))
    return file.readUInt32BE(20)
  })
  expect(heights).toEqual([100, 100, 100, 100, 100])
  expect(sharpWarnings()).toHaveLength(0)
  expect(loggerSpies.warn).not.toHaveBeenCalled()
}

const renderOnce = async (file: Buffer) => {
  const image = { type: 'image', file }
  screenshotFileMock.mockResolvedValue(image)
  resolveReactTemplateRouteMock.mockReturnValue('other/help')
  renderReactTemplateMock.mockResolvedValue({ route: 'other/help', htmlPath: 'E:/tmp/kkk-ktr/index.html', cleanup: async () => undefined })
  const root = await mkdtemp(join(tmpdir(), 'kkk-sharp-degrade-'))
  cacheRoot.current = root
  const { CacheManager, createCacheLifecycle } = await import('../../src/module/utils/cache/workspace')
  getCacheManagerMock.mockReturnValue(new CacheManager({
    htmlRoot: join(root, 'html'),
    mediaRoot: join(root, 'media'),
    lifecycle: createCacheLifecycle(),
    generation: 1,
    policy: { minAgeMs: 0 }
  }))
  const { Render } = await import('../../src/module/utils/render/Render')
  return { image, result: await Render('other/help', { title: 'Help' }) }
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  scanMock.mockImplementation(async () => null)
})

afterEach(async () => {
  if (cacheRoot.current) await rm(cacheRoot.current, { recursive: true, force: true })
  cacheRoot.current = undefined
})

describe('sharp 加载失败时降级', () => {
  it('image-slicer 照样 import 得动', async () => {
    await expect(import('../../src/module/utils/render/image-slicer')).resolves.toBeDefined()
  })

  it('超高 PNG 不用 sharp 也能切出五片', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const image = { type: 'image', file: TALL_PNG }

    expectFiveSlices(await sliceTallImage(image, 100))
  })

  it('同一代连续两次切出五片，JPEG 截图原样返回，均无 warn', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const { ensureImageSegment } = await import('../../src/runtime/screenshot-options')
    const jpeg = { type: 'image', file: JPEG }

    expectFiveSlices(await sliceTallImage({ type: 'image', file: TALL_PNG }, 100))
    expectFiveSlices(await sliceTallImage({ type: 'image', file: TALL_PNG }, 100))
    const result = ensureImageSegment(jpeg)
    expect(result).toBe(jpeg)
    expect(result.file).toBe(JPEG)
    expect(loggerSpies.warn).not.toHaveBeenCalled()
  })

  it('screenshot-options 照样 import 得动', async () => {
    await expect(import('../../src/runtime/screenshot-options')).resolves.toBeDefined()
  })

  it('Render 在超高 PNG 上返回五片', async () => {
    const { result } = await renderOnce(TALL_PNG)

    expectFiveSlices(result)
  })

  it('JPEG 和 PNG 截图各自保留原段和字节，不触发 sharp 加载', async () => {
    for (const file of [JPEG, SHORT_PNG]) {
      vi.resetModules()
      vi.clearAllMocks()
      const { ensureImageSegment } = await import('../../src/runtime/screenshot-options')
      const image = { type: 'image', file }

      const result = ensureImageSegment(image)

      expect(result).toBe(image)
      expect(result.file).toBe(file)
      expect(sharpWarnings()).toHaveLength(0)
      expect(loggerSpies.warn).not.toHaveBeenCalled()
    }
  })

  it('JPEG 引用图照常交扫码，零条 [sharp] warn', async () => {
    const { default: Common } = await import('../../src/module/utils/host/Common')
    const input = `base64://${JPEG.toString('base64')}`

    await expect(Common.tryScanImageQrCode(input, '引用图片')).resolves.toBeNull()
    expect(scanMock).toHaveBeenCalledTimes(1)
    expect(scanMock.mock.calls[0]?.[0]).toEqual(JPEG)
    expect(sharpWarnings()).toHaveLength(0)
    expect(loggerSpies.warn).not.toHaveBeenCalled()
  })

  it('不超上限的 PNG 引用图照常识别', async () => {
    const { default: Common } = await import('../../src/module/utils/host/Common')

    await expect(Common.tryScanImageQrCode(`base64://${SHORT_PNG.toString('base64')}`, '引用图片')).resolves.toBeNull()
    expect(scanMock).toHaveBeenCalledTimes(1)
    expect(scanMock.mock.calls[0]?.[0]).toEqual(SHORT_PNG)
    expect(loggerSpies.warn).not.toHaveBeenCalled()
  })

  it('长边超过 1600 的 PNG 原样交扫码，零条 warn', async () => {
    const { default: Common } = await import('../../src/module/utils/host/Common')

    await expect(Common.tryScanImageQrCode(`base64://${OVERSIZED_PNG.toString('base64')}`, '引用图片')).resolves.toBeNull()
    expect(scanMock).toHaveBeenCalledTimes(1)
    expect(scanMock.mock.calls[0]?.[0]).toEqual(OVERSIZED_PNG)
    expect(loggerSpies.warn).not.toHaveBeenCalled()
  })

  it('不超高的 PNG 读头判断，不加载 sharp', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const image = { type: 'image', file: SHORT_PNG }

    const result = await sliceTallImage(image, 100)
    expect(result).toHaveLength(1)
    expect(result[0]).toBe(image)
    expect(loggerSpies.warn).not.toHaveBeenCalled()
  })

  it('Render 的入队日志尺寸来自 PNG 头', async () => {
    const { image, result } = await renderOnce(SHORT_PNG)

    expect(result).toEqual([image])
    expect(loggerSpies.warn).not.toHaveBeenCalled()
    expect(loggerSpies.debug.mock.calls.some(call => String(call[0]).includes('类型: png') && String(call[0]).includes('尺寸: 1x1'))).toBe(true)
  })

  it('IHDR 的 CRC 不对时原段返回，无格式或失败日志', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const image = { type: 'image', file: SHORT_PNG_BAD_CRC }

    const result = await sliceTallImage(image, 100)
    expect(result).toHaveLength(1)
    expect(result[0]).toBe(image)
    expect(loggerSpies.warn).not.toHaveBeenCalled()
    expect(loggerSpies.debug).not.toHaveBeenCalled()
  })

  it('首块类型不是 IHDR 时原段返回，无格式或失败日志', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const image = { type: 'image', file: SHORT_PNG_IHDX }

    const result = await sliceTallImage(image, 100)
    expect(result).toHaveLength(1)
    expect(result[0]).toBe(image)
    expect(loggerSpies.warn).not.toHaveBeenCalled()
    expect(loggerSpies.debug).not.toHaveBeenCalled()
  })
})
