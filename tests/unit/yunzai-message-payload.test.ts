import { describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'

const networkCtor = vi.hoisted(() => vi.fn())

vi.stubGlobal('logger', { debug: vi.fn(), warn: vi.fn() })
vi.mock('@ikenxuan/qrcode', () => ({ scan: vi.fn(async (image: Buffer) => image.toString()) }))
vi.mock('../../src/module/utils/host/Base', () => ({ Base: class Base {} }))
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
  default: { clientPath: process.cwd(), pluginName: 'kkkkkk-10086' }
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
