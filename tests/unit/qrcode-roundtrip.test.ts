// 本文件真跑 WASM 与 worker，不许给 @ikenxuan/qrcode 挂模块替身：替身会提升到整个文件，往返就全被吞掉。
import { generateSync, scan } from '@ikenxuan/qrcode'
import { describe, expect, it } from 'vitest'

import { createQrImage } from '@/module/utils/render/qr-image'

import { generateQRCode } from '../../ktr/utils/QRcode'

const BILI_URL = 'https://www.bilibili.com/video/BV1xx411c7mD'
const WEBP_DATA_URL_PREFIX = 'data:image/webp;base64,'

const decodeDataUrl = (dataUrl: string) => {
  expect(dataUrl.startsWith(WEBP_DATA_URL_PREFIX)).toBe(true)
  return Buffer.from(dataUrl.slice(WEBP_DATA_URL_PREFIX.length), 'base64')
}

// scan 每次起一个 worker 并实例化一份 WASM，用例逐条 await，不并发。
describe('@ikenxuan/qrcode generate → scan 往返', () => {
  it('R1 模板浅色二维码是 webp，scan 读回原文', async () => {
    const buf = decodeDataUrl(generateQRCode(BILI_URL))
    expect(buf.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(buf.subarray(8, 12).toString('ascii')).toBe('WEBP')
    expect(await scan(buf)).toBe('https://www.bilibili.com/video/BV1xx411c7mD')
  })

  // 深色码是白点 + 透明底，只在叠到深色卡片上才可读；解码器把透明当白，单独扫读不出（白点配实色深底能读）。
  it('R2 模板深色码单独扫 resolve null', async () => {
    const buf = decodeDataUrl(generateQRCode(BILI_URL, true))
    await expect(scan(buf)).resolves.toBeNull()
  })

  it('R3 createQrImage 在没有 segment 时给 base64:// 串，scan 读回原文', async () => {
    const out = await createQrImage('https://v.douyin.com/abc/')
    expect(typeof out).toBe('string')
    const text = String(out)
    expect(text.startsWith('base64://')).toBe(true)
    const buf = Buffer.from(text.slice('base64://'.length), 'base64')
    expect(await scan(buf)).toBe('https://v.douyin.com/abc/')
  })

  it('R4 中文文本按 UTF-8 往返', async () => {
    const buf = decodeDataUrl(generateQRCode('中文二维码 测试'))
    expect(await scan(buf)).toBe('中文二维码 测试')
  })

  it('R5 空 Buffer resolve null 而不是抛', async () => {
    await expect(scan(Buffer.alloc(0))).resolves.toBeNull()
  })

  it('R6 不是图片的字节 resolve null', async () => {
    await expect(scan(Buffer.from('not an image at all'))).resolves.toBeNull()
  })

  it('R7 截断一半的二维码图 resolve null', async () => {
    const buf = decodeDataUrl(generateQRCode(BILI_URL))
    await expect(scan(buf.subarray(0, Math.floor(buf.length / 2)))).resolves.toBeNull()
  })

  it('R8 空 data 同步抛包内错误', () => {
    expect(() => generateSync({ data: '' }, 'png')).toThrow('No data provided for QR code')
  })
})
