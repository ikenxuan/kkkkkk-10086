import { beforeEach, describe, expect, it, vi } from 'vitest'
import zlib from 'node:zlib'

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
const scanMock = vi.hoisted(() => vi.fn(async (_image: Buffer): Promise<string | null> => null))
const renderConfig = vi.hoisted(() => ({
  app: { renderScale: 100, RenderWaitTime: 30, multiPageRender: true, multiPageHeight: 100, ambientCover: { coverOpacity: 0.7, edge: 0.9, middle: 0.2 } }
}))

vi.mock('../../src/runtime/puppeteer', () => ({
  default: { screenshotFile: screenshotFileMock, screenshotsFile: vi.fn() }
}))
// Render 经 barrel 取 Config；Common 直接引 utils/config/Config，两份替身按路径各自保留
vi.mock('../../src/module/utils/index', () => ({
  Config: renderConfig,
  Common: { useDarkTheme: () => true }
}))
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { removeCache: false, Theme: 0 } }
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
 * 8 位 RGBA、无滤波的透明 PNG；sharp 被替身成抛错，夹具只能手拼。
 * @param width 宽
 * @param height 高
 * @returns PNG 字节
 */
const makePng = (width: number, height: number): Buffer => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc((width * 4 + 1) * height)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

const TALL_PNG = makePng(1, 500)
const SHORT_PNG = makePng(1, 1)
const OVERSIZED_PNG = makePng(1, 2000)
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

const SHORT_PNG_BAD_CRC = Buffer.from(SHORT_PNG)
SHORT_PNG_BAD_CRC[32] = SHORT_PNG_BAD_CRC[32]! ^ 1

const SHORT_PNG_IHDX = Buffer.from(SHORT_PNG)
SHORT_PNG_IHDX.write('IHDX', 12, 'latin1')
SHORT_PNG_IHDX.writeUInt32BE(zlib.crc32(SHORT_PNG_IHDX.subarray(12, 29)), 29)

const sharpWarnings = () => loggerSpies.warn.mock.calls.filter(call => String(call[0]).includes('[sharp]'))

const renderOnce = async (file: Buffer) => {
  const image = { type: 'image', file }
  screenshotFileMock.mockResolvedValue(image)
  resolveReactTemplateRouteMock.mockReturnValue('other/help')
  renderReactTemplateMock.mockResolvedValue({ route: 'other/help', htmlPath: 'E:/tmp/kkk-ktr/index.html', cleanup: async () => undefined })
  const { Render } = await import('../../src/module/utils/render/Render')
  return { image, result: await Render('other/help', { title: 'Help' }) }
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  scanMock.mockImplementation(async () => null)
})

describe('sharp 加载失败时降级', () => {
  it('image-slicer 照样 import 得动', async () => {
    await expect(import('../../src/module/utils/render/image-slicer')).resolves.toBeDefined()
  })

  it('超高 PNG 不分片，原样返回整张', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const image = { type: 'image', file: TALL_PNG }

    await expect(sliceTallImage(image, 100)).resolves.toEqual([image])
  })

  it('同一代模块里只打一条 [sharp] warn，JPEG 截图原样返回', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const { convertScreenshotToPng } = await import('../../src/runtime/screenshot-options')
    const jpeg = { type: 'image', file: JPEG }

    await sliceTallImage({ type: 'image', file: TALL_PNG }, 100)
    await sliceTallImage({ type: 'image', file: TALL_PNG }, 100)
    await expect(convertScreenshotToPng(jpeg)).resolves.toBe(jpeg)

    expect(loggerSpies.warn).toHaveBeenCalledTimes(1)
    expect(String(loggerSpies.warn.mock.calls[0]?.[0])).toContain('[sharp]')
  })

  it('screenshot-options 照样 import 得动', async () => {
    await expect(import('../../src/runtime/screenshot-options')).resolves.toBeDefined()
  })

  it('Render 在超高 PNG 上仍出整张图', async () => {
    const { image, result } = await renderOnce(TALL_PNG)

    expect(result).toEqual([image])
    expect(loggerSpies.warn).toHaveBeenCalledTimes(1)
    expect(sharpWarnings()).toHaveLength(1)
  })

  it('PNG 截图不触发 sharp 加载', async () => {
    const { convertScreenshotToPng } = await import('../../src/runtime/screenshot-options')
    const png = { type: 'image', file: SHORT_PNG }

    await expect(convertScreenshotToPng(png)).resolves.toBe(png)
    expect(loggerSpies.warn).not.toHaveBeenCalled()
  })

  it('JPEG 引用图跳过二维码识别，warn 来自 loader 且只打一次', async () => {
    const { default: Common } = await import('../../src/module/utils/host/Common')
    const input = `base64://${JPEG.toString('base64')}`

    await expect(Common.tryScanImageQrCode(input, '引用图片')).resolves.toBeNull()
    expect(scanMock).not.toHaveBeenCalled()
    expect(loggerSpies.warn).toHaveBeenCalledTimes(1)
    expect(String(loggerSpies.warn.mock.calls[0]?.[0])).toContain('[sharp]')

    await Common.tryScanImageQrCode(input, '引用图片')
    expect(loggerSpies.warn).toHaveBeenCalledTimes(1)
  })

  it('不超上限的 PNG 引用图照常识别，不加载 sharp', async () => {
    const { default: Common } = await import('../../src/module/utils/host/Common')

    await expect(Common.tryScanImageQrCode(`base64://${SHORT_PNG.toString('base64')}`, '引用图片')).resolves.toBeNull()
    expect(scanMock).toHaveBeenCalledTimes(1)
    expect(scanMock.mock.calls[0]?.[0]).toEqual(SHORT_PNG)
    expect(loggerSpies.warn).not.toHaveBeenCalled()
  })

  it('长边超过 1600 的 PNG 要缩图，sharp 不可用时跳过识别', async () => {
    const { default: Common } = await import('../../src/module/utils/host/Common')

    await expect(Common.tryScanImageQrCode(`base64://${OVERSIZED_PNG.toString('base64')}`, '引用图片')).resolves.toBeNull()
    expect(scanMock).not.toHaveBeenCalled()
    expect(loggerSpies.warn).toHaveBeenCalledTimes(1)
    expect(String(loggerSpies.warn.mock.calls[0]?.[0])).toContain('[sharp]')
  })

  it('不超高的 PNG 读头判断，不加载 sharp', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const image = { type: 'image', file: SHORT_PNG }

    await expect(sliceTallImage(image, 100)).resolves.toEqual([image])
    expect(loggerSpies.warn).not.toHaveBeenCalled()
  })

  it('Render 的入队日志尺寸来自 PNG 头', async () => {
    const { image, result } = await renderOnce(SHORT_PNG)

    expect(result).toEqual([image])
    expect(loggerSpies.warn).not.toHaveBeenCalled()
    expect(loggerSpies.debug.mock.calls.some(call => String(call[0]).includes('类型: png') && String(call[0]).includes('尺寸: 1x1'))).toBe(true)
  })

  it('IHDR 的 CRC 不对时不信这份头，回落 sharp', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const image = { type: 'image', file: SHORT_PNG_BAD_CRC }

    await expect(sliceTallImage(image, 100)).resolves.toEqual([image])
    expect(loggerSpies.warn).toHaveBeenCalledTimes(1)
    expect(sharpWarnings()).toHaveLength(1)
  })

  it('首块类型不是 IHDR 时不信这份头，回落 sharp', async () => {
    const { sliceTallImage } = await import('../../src/module/utils/render/image-slicer')
    const image = { type: 'image', file: SHORT_PNG_IHDX }

    await expect(sliceTallImage(image, 100)).resolves.toEqual([image])
    expect(loggerSpies.warn).toHaveBeenCalledTimes(1)
    expect(sharpWarnings()).toHaveLength(1)
  })
})
