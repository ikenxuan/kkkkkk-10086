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

const { AmagiError, currentRiskChallengeHandler, runWithRiskChallengeHandler } = await import('../../src/module/utils/amagi/soft-error')
const { buildAmagiRequestConfig } = await import('../../src/module/utils/amagi/amagi-client')
const { buildDouyinWorkShareUrl, toDouyinShortUrl } = await import('../../src/module/platform/douyin/shared/share-url')

const TARGET = 'https://www.douyin.com/video/work-1'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('toDouyinShortUrl', () => {
  it('签发成功：返回短链，端点收到 { target } 与压到 5 秒的请求配置', async () => {
    mocks.fetchShortUrl.mockResolvedValueOnce({ data: { data: 'https://v.douyin.com/abc/' } })

    await expect(toDouyinShortUrl(TARGET)).resolves.toBe('https://v.douyin.com/abc/')

    expect(mocks.fetchShortUrl).toHaveBeenCalledExactlyOnceWith({ target: TARGET }, { timeout: 5000 })
    expect(mocks.debug).not.toHaveBeenCalled()
  })

  // 短链只为降二维码密度，签发挂起时不能拖着整张卡片等满配置的请求超时
  const timeoutCases: Array<{ name: string, config: Record<string, unknown>, expected: number }> = [
    { name: '配置 15000 压到 5000', config: { timeout: 15000 }, expected: 5000 },
    { name: '配置 3000 比上限短，照用 3000', config: { timeout: 3000 }, expected: 3000 },
    { name: '配置里没有 timeout 时用 5000', config: {}, expected: 5000 }
  ]
  for (const { name, config, expected } of timeoutCases) {
    it(`短链超时：${name}`, async () => {
      vi.mocked(buildAmagiRequestConfig).mockReturnValueOnce(config as never)
      mocks.fetchShortUrl.mockResolvedValueOnce({ data: { data: 'https://v.douyin.com/abc/' } })

      await toDouyinShortUrl(TARGET)

      expect(mocks.fetchShortUrl.mock.calls[0]?.[1]).toMatchObject({ timeout: expected })
    })
  }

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

  it('短链签发不走风控验证：外层装了处理器，签发时读到的也是 undefined', async () => {
    let seen: unknown = 'not-run'
    mocks.fetchShortUrl.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: { data: 'https://v.douyin.com/abc/' } }
    })

    await runWithRiskChallengeHandler(async () => true, () => toDouyinShortUrl(TARGET))

    expect(seen).toBeUndefined()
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
