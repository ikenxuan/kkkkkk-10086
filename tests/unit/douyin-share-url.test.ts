import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  fetchShortUrl: vi.fn(),
  debug: vi.fn()
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: { fetchShortUrl: mocks.fetchShortUrl },
  buildAmagiRequestConfig: vi.fn(() => ({ timeout: 15000 }))
}))

vi.mock('../../src/module/utils/primitives/logger', () => ({
  kkkLogger: { debug: mocks.debug, info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn() }
}))

const { AmagiError } = await import('../../src/module/utils/amagi/soft-error')
const { buildDouyinWorkShareUrl, toDouyinShortUrl } = await import('../../src/module/platform/douyin/shared/share-url')

const TARGET = 'https://www.douyin.com/video/work-1'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('toDouyinShortUrl', () => {
  it('签发成功：返回短链，端点收到 { target } 与请求配置', async () => {
    mocks.fetchShortUrl.mockResolvedValueOnce({ data: { data: 'https://v.douyin.com/abc/' } })

    await expect(toDouyinShortUrl(TARGET)).resolves.toBe('https://v.douyin.com/abc/')

    expect(mocks.fetchShortUrl).toHaveBeenCalledExactlyOnceWith({ target: TARGET }, { timeout: 15000 })
    expect(mocks.debug).not.toHaveBeenCalled()
  })

  it('抛 AmagiError：回退原链接，只打一条 debug', async () => {
    mocks.fetchShortUrl.mockRejectedValueOnce(new AmagiError({
      success: false,
      error: { kind: 'unavailable', code: 'PLATFORM_ERROR', message: '签名失败', retryable: false },
      message: '签名失败'
    }))

    await expect(toDouyinShortUrl(TARGET)).resolves.toBe(TARGET)

    expect(mocks.debug).toHaveBeenCalledOnce()
    expect(mocks.debug.mock.calls[0]?.[0]).toMatch(/^\[抖音短链\] 签发失败，二维码回退原链接：/)
  })

  const fallbackCases: Array<{ name: string, response: unknown }> = [
    { name: 'data.data 为空串', response: { data: { data: '' } } },
    { name: 'data 缺 data 字段', response: { data: {} } },
    { name: '外层缺 data', response: {} },
    { name: 'data.data 不是字符串', response: { data: { data: 123 } } }
  ]
  for (const { name, response } of fallbackCases) {
    it(`${name}：回退原链接`, async () => {
      mocks.fetchShortUrl.mockResolvedValueOnce(response)

      await expect(toDouyinShortUrl(TARGET)).resolves.toBe(TARGET)
    })
  }
})

describe('buildDouyinWorkShareUrl', () => {
  const playAddr = {
    uri: 'video-uri',
    url_list: ['https://v3-web.douyinvod.com/a.mp4', 'https://www.douyin.com/aweme/v1/play/?video_id=video-uri&file_id=FID-1']
  }

  it('文章用 /article/', () => {
    expect(buildDouyinWorkShareUrl({ aweme_type: 163, video: { play_addr: playAddr } }, 'work-1', 'download'))
      .toBe('https://www.douyin.com/article/work-1')
  })

  it('图文用 /note/', () => {
    expect(buildDouyinWorkShareUrl({ aweme_type: 68, images: [{ url_list: ['https://p.example.com/1.jpg'] }] }, 'work-1', 'download'))
      .toBe('https://www.douyin.com/note/work-1')
  })

  it('web 模式的视频用作品页', () => {
    expect(buildDouyinWorkShareUrl({ aweme_type: 0, video: { play_addr: playAddr } }, 'work-1', 'web'))
      .toBe('https://www.douyin.com/video/work-1')
  })

  it('默认模式的视频用播放直链，带上 file_id', () => {
    expect(buildDouyinWorkShareUrl({ aweme_type: 0, video: { play_addr: playAddr } }, 'work-1', undefined))
      .toBe('https://aweme.snssdk.com/aweme/v1/play/?video_id=video-uri&file_id=FID-1')
  })

  it('视频缺 play_addr 时退回作品页', () => {
    expect(buildDouyinWorkShareUrl({ aweme_type: 0, video: {} }, 'work-1', 'download'))
      .toBe('https://www.douyin.com/video/work-1')
  })
})
