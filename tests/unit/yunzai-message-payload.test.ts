import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'

const networkCtor = vi.hoisted(() => vi.fn())
const warnMock = vi.hoisted(() => vi.fn())
const scanMock = vi.hoisted(() => vi.fn(async (image: Buffer) => image.toString()))
/** 假图解不出尺寸，sharp 替身按这里报宽高；`fail` 置真时 `metadata()` 抛错 */
const sharpState = vi.hoisted(() => ({ width: 100, height: 100, fail: false }))
const resizeMock = vi.hoisted(() => vi.fn())

vi.stubGlobal('logger', { debug: vi.fn(), warn: warnMock })
vi.mock('@ikenxuan/qrcode', () => ({ scan: scanMock }))
vi.mock('sharp', () => ({
  default: vi.fn(() => {
    const pipeline = {
      metadata: async () => {
        if (sharpState.fail) throw new Error('unsupported image format')
        return { width: sharpState.width, height: sharpState.height }
      },
      resize: (...args: unknown[]) => {
        resizeMock(...args)
        return pipeline
      },
      png: () => pipeline,
      toBuffer: async () => Buffer.from('https://v.douyin.com/resized/')
    }
    return pipeline
  })
}))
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

describe('图片扫码前的缩图与候选去重', () => {
  const ORIGINAL = 'https://v.douyin.com/original/'
  const toBase64 = (text: string) => `base64://${Buffer.from(text).toString('base64')}`

  beforeEach(() => {
    Object.assign(sharpState, { width: 100, height: 100, fail: false })
    resizeMock.mockClear()
    scanMock.mockClear()
    warnMock.mockClear()
  })

  it('长边超过 1600 时先缩到 1600 以内再扫', async () => {
    Object.assign(sharpState, { width: 4000, height: 3000 })

    await expect(Common.tryScanImageQrCode(toBase64(ORIGINAL))).resolves.toBe('https://v.douyin.com/resized/')
    expect(resizeMock).toHaveBeenCalledExactlyOnceWith(1600, 1600, { fit: 'inside' })
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(Buffer.from('https://v.douyin.com/resized/'))
  })

  it('长边正好 1600 时不转码，原图直接交给扫码', async () => {
    Object.assign(sharpState, { width: 1200, height: 1600 })

    await expect(Common.tryScanImageQrCode(toBase64(ORIGINAL))).resolves.toBe(ORIGINAL)
    expect(resizeMock).not.toHaveBeenCalled()
    expect(scanMock).toHaveBeenCalledExactlyOnceWith(Buffer.from(ORIGINAL))
  })

  it('sharp 解不了这张图时跳过识别，不回退扫原图', async () => {
    sharpState.fail = true

    await expect(Common.tryScanImageQrCode(toBase64(ORIGINAL), '引用图片')).resolves.toBeNull()
    expect(scanMock).not.toHaveBeenCalled()
    expect(warnMock).toHaveBeenCalledTimes(1)
    expect(String(warnMock.mock.calls[0]?.[0])).toContain('引用图片')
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
