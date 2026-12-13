import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getHeaders: vi.fn(),
  request: vi.fn(),
  networksArgs: [] as unknown[],
  heicConvert: vi.fn(),
  warn: vi.fn()
}))

vi.mock('../../src/module/utils/host/Common', () => ({ default: {} }))
vi.mock('../../src/module/utils/host/upload', () => ({ downloadFile: vi.fn() }))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn() }))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {
    constructor (options: unknown) {
      mocks.networksArgs.push(options)
    }

    getHeaders () {
      return mocks.getHeaders()
    }

    request () {
      return mocks.request()
    }
  }
}))

vi.mock('heic-convert', () => ({
  default: mocks.heicConvert
}))

vi.mock('../../src/module/utils/primitives/logger', () => ({
  kkkLogger: {
    warn: mocks.warn,
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn()
  }
}))

import { isHeicImageUrl, pickChromiumImageUrl } from '../../src/module/utils/template-contracts/image-url'
import { isHeicImageUrl as ktrIsHeicImageUrl, pickChromiumImageUrl as ktrPickChromiumImageUrl } from '../../ktr/utils/imageUrl'
import { processDouyinImageUrl, resolveDouyinWorkCoverUrl } from '../../src/module/platform/douyin/shared/work-images'

describe('image-url 与抖音 HEIC 封面处理', () => {
  beforeEach(() => {
    mocks.getHeaders.mockReset()
    mocks.request.mockReset()
    mocks.networksArgs.length = 0
    mocks.heicConvert.mockReset()
    mocks.warn.mockReset()
  })

  it('ktr/utils/imageUrl 透传 template-contracts 实现', () => {
    expect(ktrIsHeicImageUrl).toBe(isHeicImageUrl)
    expect(ktrPickChromiumImageUrl).toBe(pickChromiumImageUrl)
  })

  it('isHeicImageUrl 识别扩展名、data URL、查询参数与编码链接', () => {
    expect(isHeicImageUrl('')).toBe(false)
    expect(isHeicImageUrl('https://p3.douyinpic.com/cover.jpeg')).toBe(false)
    expect(isHeicImageUrl('https://p3.douyinpic.com/cover.heic')).toBe(true)
    expect(isHeicImageUrl('https://p3.douyinpic.com/cover.HEIF?x=1')).toBe(true)
    expect(isHeicImageUrl('data:image/heic;base64,AAAA')).toBe(true)
    expect(isHeicImageUrl('data:image/heif,AAAA')).toBe(true)
    expect(isHeicImageUrl('https://p3.douyinpic.com/img?format=heic')).toBe(true)
    expect(isHeicImageUrl('https://p3.douyinpic.com/img?mime_type=image%2Fheif')).toBe(true)
    expect(isHeicImageUrl('https://p3.douyinpic.com/img?fmt=jpeg')).toBe(false)
  })

  it('pickChromiumImageUrl 跳过空项与 HEIC 并保持候选顺序', () => {
    expect(pickChromiumImageUrl(
      ['', '  ', 'https://p3.douyinpic.com/a.heic', 'https://p3.douyinpic.com/b.jpeg'],
      'https://p3.douyinpic.com/c.png'
    )).toBe('https://p3.douyinpic.com/b.jpeg')

    expect(pickChromiumImageUrl(
      ['https://p3.douyinpic.com/a.heic'],
      'https://p3.douyinpic.com/c.heif'
    )).toBeUndefined()
  })

  it('processDouyinImageUrl 对非 HEIC 响应头原样返回并带 headersTimeout: 8000 与 maxRetries: 0', async () => {
    mocks.getHeaders.mockResolvedValue({ 'content-type': 'image/jpeg' })
    const url = 'https://p3.douyinpic.com/cover'
    await expect(processDouyinImageUrl(url)).resolves.toBe(url)
    expect(mocks.networksArgs).toEqual([
      expect.objectContaining({ url, headersTimeout: 8000, maxRetries: 0 })
    ])
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('processDouyinImageUrl 支持 image/heic 与 image/heif 转换并返回 JPEG data URL', async () => {
    mocks.getHeaders.mockResolvedValue({ 'content-type': 'image/heif; charset=binary' })
    mocks.request.mockResolvedValue({ data: Buffer.from('raw-heif') })
    mocks.heicConvert.mockResolvedValue(Buffer.from('jpeg-bytes'))

    const result = await processDouyinImageUrl('https://p3.douyinpic.com/cover')
    expect(result).toBe(`data:image/jpeg;base64,${Buffer.from('jpeg-bytes').toString('base64')}`)
    expect(mocks.heicConvert).toHaveBeenCalledTimes(1)
  })

  it('processDouyinImageUrl 失败时记录 warn 并返回空串', async () => {
    mocks.request.mockRejectedValue(new Error('network boom'))
    const result = await processDouyinImageUrl('https://p3.douyinpic.com/cover.heic', { forceKnownHeic: true })
    expect(result).toBe('')
    expect(mocks.getHeaders).not.toHaveBeenCalled()
    expect(mocks.warn).toHaveBeenCalledTimes(1)
  })

  it('resolveDouyinWorkCoverUrl 有非 HEIC 候选直接返回且零网络请求', async () => {
    const cover = await resolveDouyinWorkCoverUrl({
      aweme_type: 0,
      video: {
        cover: {
          url_list: ['https://p3.douyinpic.com/a.heic', 'https://p3.douyinpic.com/b.jpeg']
        }
      }
    })
    expect(cover).toBe('https://p3.douyinpic.com/b.jpeg')
    expect(mocks.networksArgs).toHaveLength(0)
  })

  it('resolveDouyinWorkCoverUrl 全 HEIC 候选串行转换，首条成功返回，全失败返回空串', async () => {
    mocks.request
      .mockRejectedValueOnce(new Error('first fail'))
      .mockResolvedValueOnce({ data: Buffer.from('second-heic') })
    mocks.heicConvert.mockResolvedValue(Buffer.from('ok-jpeg'))

    const cover = await resolveDouyinWorkCoverUrl({
      aweme_type: 0,
      video: {
        cover: {
          url_list: ['https://p3.douyinpic.com/1.heic', 'https://p3.douyinpic.com/2.heic']
        }
      }
    })
    expect(cover).toBe(`data:image/jpeg;base64,${Buffer.from('ok-jpeg').toString('base64')}`)
    expect(mocks.request).toHaveBeenCalledTimes(2)

    mocks.request.mockRejectedValue(new Error('all fail'))
    const empty = await resolveDouyinWorkCoverUrl({
      aweme_type: 0,
      video: { cover: { url_list: ['https://p3.douyinpic.com/only.heic'] } }
    })
    expect(empty).toBe('')
  })
})
