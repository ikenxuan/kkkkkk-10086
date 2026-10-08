import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 四条免鉴权接口（ikenxuan/amagi#188）的用法契约：**取数一律走 amagi，读响应全留在插件**。
 *
 * 免鉴权体现在 amagi 侧：这四条的 spec 带 `dropHeaders`，cookie 在发请求前被摘掉，
 * 所以插件这边与别的 fetcher 同形、一个字都不用为「游客」特判。本文件钉的是
 * 「参数怎么传、信封怎么剥」，以及另一半 —— 取数失败时各条路必须退回自己的兜底，
 * 而不是把 `undefined(...)` 炸在用户面前。
 */

const mocks = vi.hoisted(() => ({
  fetchGuestUserInfo: vi.fn(),
  fetchGuestMusicInfo: vi.fn(),
  fetchGuestMusicAwemeList: vi.fn(),
  fetchEmojiResourceMeta: vi.fn(),
  buildAmagiRequestConfig: vi.fn(() => ({ timeout: 1 }))
}))

// 写成具名替身而不是 Proxy：Proxy 每次属性访问都是一个新 `vi.fn()`，断言永远拿不到收到调用的那一份
vi.mock('../../src/module/utils/amagiClient', () => ({
  douyinFetcher: {
    fetchGuestUserInfo: mocks.fetchGuestUserInfo,
    fetchGuestMusicInfo: mocks.fetchGuestMusicInfo,
    fetchGuestMusicAwemeList: mocks.fetchGuestMusicAwemeList,
    fetchEmojiResourceMeta: mocks.fetchEmojiResourceMeta
  },
  buildAmagiRequestConfig: mocks.buildAmagiRequestConfig
}))

import { syncDouyinEmojiResource } from '../../src/module/platform/douyin/parse/emoji-res'
import { fetchGuestDouyinMusicAwemeIds, fetchGuestDouyinMusicInfo } from '../../src/module/platform/douyin/parse/music-info'
import { resolveDouyinUserByShortId } from '../../src/module/platform/douyin/push/resolve-user'

/** `wrapAmagiClient` 把失败信封抛成 AmagiError；这里只需要「会抛」这一点 */
class FakeAmagiError extends Error {}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  mocks.buildAmagiRequestConfig.mockReturnValue({ timeout: 1 })
})

describe('抖音号 → sec_uid 走 fetchGuestUserInfo', () => {
  it('按 unique_id 取数，从 data.user_info 里读四个字段', async () => {
    mocks.fetchGuestUserInfo.mockResolvedValue({
      data: { user_info: { sec_uid: 'sec-1', nickname: '张三', unique_id: 'ubb_up', short_id: '123' } }
    })

    await expect(resolveDouyinUserByShortId('ubb_up')).resolves.toEqual({
      sec_uid: 'sec-1', nickname: '张三', unique_id: 'ubb_up', short_id: '123'
    })
    // cookie 不占实参位：实例自己持有，这条接口由 amagi 的 dropHeaders 摘掉
    expect(mocks.fetchGuestUserInfo).toHaveBeenCalledWith({ unique_id: 'ubb_up' }, { timeout: 1 })
  })

  it('接口回的 unique_id 与输入不一致就退回 null，绝不交出「差不多的那个人」', async () => {
    mocks.fetchGuestUserInfo.mockResolvedValue({ data: { user_info: { sec_uid: 'sec-2', unique_id: 'someone_else' } } })
    await expect(resolveDouyinUserByShortId('ubb_up')).resolves.toBeNull()
  })

  it('只有大小写不同算同一个号', async () => {
    mocks.fetchGuestUserInfo.mockResolvedValue({ data: { user_info: { sec_uid: 'sec-3', unique_id: 'UBB_UP' } } })
    await expect(resolveDouyinUserByShortId('ubb_up')).resolves.toMatchObject({ sec_uid: 'sec-3' })
  })

  it('号不存在（status_code 5 → AmagiError）是干净的失败信号，吞掉给 null', async () => {
    mocks.fetchGuestUserInfo.mockRejectedValue(new FakeAmagiError('参数不合法'))
    await expect(resolveDouyinUserByShortId('nope')).resolves.toBeNull()
  })
})

describe('原声走 fetchGuestMusicInfo / fetchGuestMusicAwemeList', () => {
  it('本体从 data.music_info 里读', async () => {
    mocks.fetchGuestMusicInfo.mockResolvedValue({ data: { music_info: { mid: '7662028782940850971', title: '歌' } } })

    await expect(fetchGuestDouyinMusicInfo('7662028782940850971'))
      .resolves.toEqual({ mid: '7662028782940850971', title: '歌' })
    expect(mocks.fetchGuestMusicInfo).toHaveBeenCalledWith({ music_id: '7662028782940850971' }, { timeout: 1 })
  })

  it('没有 mid 就当没认出这条原声', async () => {
    mocks.fetchGuestMusicInfo.mockResolvedValue({ data: { music_info: { title: '歌' } } })
    await expect(fetchGuestDouyinMusicInfo('762')).resolves.toBeNull()
  })

  it('原声取数失败时给 null，不把 AmagiError 抛给调用方', async () => {
    mocks.fetchGuestMusicInfo.mockRejectedValue(new FakeAmagiError('风控'))
    await expect(fetchGuestDouyinMusicInfo('762')).resolves.toBeNull()
  })

  it('作品列表按 number 取，只收字符串 aweme_id', async () => {
    mocks.fetchGuestMusicAwemeList.mockResolvedValue({ data: { aweme_list: [{ aweme_id: 'a1' }, { aweme_id: 2 }, {}] } })

    await expect(fetchGuestDouyinMusicAwemeIds('762', { count: 5 })).resolves.toEqual(['a1'])
    expect(mocks.fetchGuestMusicAwemeList).toHaveBeenCalledWith({ music_id: '762', number: 5 }, { timeout: 1 })
  })

  it('缺 count 时用默认的 10', async () => {
    mocks.fetchGuestMusicAwemeList.mockResolvedValue({ data: { aweme_list: [] } })
    await expect(fetchGuestDouyinMusicAwemeIds('762')).resolves.toEqual([])
    expect(mocks.fetchGuestMusicAwemeList).toHaveBeenCalledWith({ music_id: '762', number: 10 }, { timeout: 1 })
  })

  it('amagi 抛错时给空数组，不影响原声本体那一半', async () => {
    mocks.fetchGuestMusicAwemeList.mockRejectedValue(new FakeAmagiError('风控'))
    await expect(fetchGuestDouyinMusicAwemeIds('762')).resolves.toEqual([])
  })
})

describe('表情资源包走 fetchEmojiResourceMeta', () => {
  it('包地址从 data.android_emoji_resource 里剥', async () => {
    const download = vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(8) }))
    vi.stubGlobal('fetch', download)

    // md5 对不上所以结果是 null —— 这里要的是「地址确实剥出来了」
    await expect(syncDouyinEmojiResource(async () => ({
      data: { android_emoji_resource: { md5: 'deadbeef', resource_url: 'https://example.com/pack.zip' } }
    }))).resolves.toBeNull()
    expect(download).toHaveBeenCalledWith('https://example.com/pack.zip', expect.anything())
  })

  it('信封里没有 android_emoji_resource 就整轮跳过，一个字节都不下', async () => {
    const download = vi.fn()
    vi.stubGlobal('fetch', download)

    await expect(syncDouyinEmojiResource(async () => ({ data: {} }))).resolves.toBeNull()
    expect(download).not.toHaveBeenCalled()
  })

  it('缺省的取数口走 fetchEmojiResourceMeta，接口失败时整轮跳过', async () => {
    const download = vi.fn()
    vi.stubGlobal('fetch', download)
    mocks.fetchEmojiResourceMeta.mockRejectedValue(new FakeAmagiError('风控'))

    await expect(syncDouyinEmojiResource()).resolves.toBeNull()
    expect(mocks.fetchEmojiResourceMeta).toHaveBeenCalledWith({}, { timeout: 1 })
    expect(download).not.toHaveBeenCalled()
  })
})
