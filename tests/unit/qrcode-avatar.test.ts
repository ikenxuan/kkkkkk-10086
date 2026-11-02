import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loadQRCodeAvatar } from '../../ktr/utils/QRCodeAvatar'

// 样本自己写字面量，不从 _mock/media 引：期望不能取自被测常量
const PNG_DATA_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mPo8b9IU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAFhUsFso2TXFAAAAAElFTkSuQmCC'
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

describe('loadQRCodeAvatar 的 data URI 分支', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('png data URI 本地解码，不发请求', async () => {
    expect([...(await loadQRCodeAvatar(PNG_DATA_URI))!.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('svg data URI 照旧丢弃', async () => {
    await expect(loadQRCodeAvatar('data:image/svg+xml,%3Csvg%3E')).resolves.toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('声明 png、内容不是 png 时丢弃', async () => {
    await expect(loadQRCodeAvatar('data:image/png;base64,' + btoa('<svg/>'))).resolves.toBeUndefined()
  })

  it('超过 2MB 时丢弃', async () => {
    // 开头写真 PNG 签名，让魔数校验放行，只剩大小上限挡它
    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1)
    oversized.set(PNG_SIGNATURE)
    await expect(loadQRCodeAvatar('data:image/png;base64,' + oversized.toString('base64'))).resolves.toBeUndefined()
  })

  it('恰好 2MB 时放行，带 76 列换行也放行', async () => {
    // 守住预检阈值写得过紧：合法大图被错杀时不会有任何报错，只是退回普通二维码
    const max = Buffer.alloc(2 * 1024 * 1024)
    max.set(PNG_SIGNATURE)
    const body = max.toString('base64')
    expect((await loadQRCodeAvatar('data:image/png;base64,' + body))!.byteLength).toBe(2 * 1024 * 1024)
    const wrapped = body.match(/.{1,76}/g)!.join('\r\n')
    expect((await loadQRCodeAvatar('data:image/png;base64,' + wrapped))!.byteLength).toBe(2 * 1024 * 1024)
  })

  it('正文长度明显超限时不解码', async () => {
    const atobSpy = vi.spyOn(globalThis, 'atob')
    // 4M 个字符解出 3MB，远超余量；'A' 是合法 base64，没有预检的话 atob 会照常解完
    await expect(loadQRCodeAvatar('data:image/png;base64,' + 'A'.repeat(4 * 1024 * 1024))).resolves.toBeUndefined()
    expect(atobSpy).not.toHaveBeenCalled()
  })

  it('前缀大小写不敏感', async () => {
    const upper = 'DATA:IMAGE/PNG;BASE64,' + PNG_DATA_URI.slice(PNG_DATA_URI.indexOf(',') + 1)
    expect([...(await loadQRCodeAvatar(upper))!.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
  })

  it('jpeg data URI 放行', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
    expect([...(await loadQRCodeAvatar('data:image/jpeg;base64,' + jpeg.toString('base64')))!.slice(0, 3)]).toEqual([0xff, 0xd8, 0xff])
  })

  it('webp data URI 放行', async () => {
    const webp = Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')
    expect([...(await loadQRCodeAvatar('data:image/webp;base64,' + webp.toString('base64')))!.slice(8, 12)]).toEqual([0x57, 0x45, 0x42, 0x50])
  })

  it('坏 base64 不抛', async () => {
    await expect(loadQRCodeAvatar('data:image/png;base64,***')).resolves.toBeUndefined()
  })
})
