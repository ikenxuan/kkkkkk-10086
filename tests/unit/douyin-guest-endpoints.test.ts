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
  fetchMusicAwemeList: vi.fn(),
  fetchEmojiResourceMeta: vi.fn(),
  fetchMusicInfo: vi.fn(),
  parseWork: vi.fn(),
  buildAmagiRequestConfig: vi.fn(() => ({ timeout: 1 }))
}))

// 只有 music-work 经 content-guard 引它；本文件其余被测模块都不碰这个 barrel
vi.mock('../../src/module/utils/host/Common', () => ({ default: { count: (value: unknown) => String(value ?? 0) } }))
vi.mock('../../src/module/utils/config/Config', () => ({ default: { douyin: { sendHDrecord: true } } }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: vi.fn() }))
vi.mock('../../src/module/utils/media/UploadRecord', () => ({ default: vi.fn() }))

// 写成具名替身而不是 Proxy：Proxy 每次属性访问都是一个新 `vi.fn()`，断言永远拿不到收到调用的那一份
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: {
    fetchGuestUserInfo: mocks.fetchGuestUserInfo,
    fetchGuestMusicInfo: mocks.fetchGuestMusicInfo,
    fetchGuestMusicAwemeList: mocks.fetchGuestMusicAwemeList,
    fetchMusicAwemeList: mocks.fetchMusicAwemeList,
    fetchEmojiResourceMeta: mocks.fetchEmojiResourceMeta,
    fetchMusicInfo: mocks.fetchMusicInfo,
    parseWork: mocks.parseWork
  },
  buildAmagiRequestConfig: mocks.buildAmagiRequestConfig
}))

import { syncDouyinEmojiResource } from '../../src/module/platform/douyin/parse/emoji-res'
import { fetchDouyinMusicPlayUrl, fetchGuestDouyinMusicAwemeIds, fetchGuestDouyinMusicInfo } from '../../src/module/platform/douyin/parse/music-info'
import { isDouyinProfileResponse, resolveDouyinUserByShortId } from '../../src/module/platform/douyin/push/resolve-user'
import { runDouyinMusicWork } from '../../src/module/platform/douyin/parse/music-work'
import { currentRiskChallengeHandler, runWithRiskChallengeHandler } from '../../src/module/utils/amagi/soft-error'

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

// 成功信封缺 data.user 时 wrapAmagiClient 不拦，推送侧五个调用点全靠这一个守卫分流
describe('isDouyinProfileResponse', () => {
  it('data.user 是对象才算主页信封', () => {
    expect(isDouyinProfileResponse({ data: { user: { nickname: '甲' } } })).toBe(true)
  })

  it.each([
    ['data 里缺 user', { data: {} }],
    ['user 不在 data 下', { user: {} }],
    ['user 是数组', { data: { user: [] } }],
    ['data 是 null', { data: null }],
    ['整个信封是 null', null],
    ['整个信封是字符串', 'x']
  ])('%s → false', (_label, response) => {
    expect(isDouyinProfileResponse(response)).toBe(false)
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

  it('游客接口取原声不走风控验证：外层装了处理器，取数时读到的是 undefined', async () => {
    let seen: unknown = 'not-run'
    mocks.fetchGuestMusicInfo.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: { music_info: { mid: '762', title: '歌' } } }
    })

    await runWithRiskChallengeHandler(async () => true, () => fetchGuestDouyinMusicInfo('762'))

    expect(seen).toBeUndefined()
  })

  it('原声解析的 music/detail 不走风控验证，最后那跳 io.amagi 主请求照旧带处理器', async () => {
    let detailSeen: unknown = 'not-run'
    let mainSeen: unknown = 'not-run'
    mocks.fetchMusicInfo.mockImplementationOnce(async () => {
      detailSeen = currentRiskChallengeHandler()
      throw new FakeAmagiError('风控')
    })
    mocks.fetchGuestMusicInfo.mockRejectedValueOnce(new FakeAmagiError('风控'))
    const io = {
      amagi: {
        douyin: {
          fetchMusicInfo: vi.fn(async () => {
            mainSeen = currentRiskChallengeHandler()
            throw new FakeAmagiError('主请求失败')
          })
        }
      }
    }

    await expect(runWithRiskChallengeHandler(async () => true, () => runDouyinMusicWork({ music_id: '762' } as never, io as never)))
      .rejects.toThrow('主请求失败')

    expect(detailSeen).toBeUndefined()
    expect(mainSeen).toBeTypeOf('function')
  })

  it('原声 mp3 那条腿（源作品 parseWork）照旧带处理器，撞风控能过码', async () => {
    let seen: unknown = 'not-run'
    mocks.fetchMusicInfo.mockRejectedValueOnce(new FakeAmagiError('风控'))
    mocks.fetchGuestMusicInfo.mockResolvedValueOnce({ data: { music_info: { mid: '762', title: '歌', extra: '{"extract_item_id":123}' } } })
    mocks.parseWork.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      throw new FakeAmagiError('源作品失败')
    })

    // 只钉处理器，后续渲染替身不全，结果不关心
    await runWithRiskChallengeHandler(async () => true, () => runDouyinMusicWork({ music_id: '762' } as never, {} as never)).catch(() => undefined)

    expect(mocks.parseWork).toHaveBeenCalledOnce()
    expect(seen).toBeTypeOf('function')
  })

  it('原声无音频时先发卡片再引用说明且不上传语音', async () => {
    const { Render } = await import('../../src/module/utils/render/Render')
    const { default: UploadRecord } = await import('../../src/module/utils/media/UploadRecord')
    mocks.fetchMusicInfo.mockResolvedValueOnce({ data: { music_info: { mid: '762', title: '歌', sec_uid: 'sec-1' } } })
    mocks.fetchMusicAwemeList.mockResolvedValueOnce({ data: { aweme_list: [] } })
    vi.mocked(Render).mockResolvedValueOnce([{ type: 'image', file: Buffer.from('music-card') }])
    const expectedCard = ['原声信息卡片']
    const send = vi.fn(async () => ({ message_id: 1 }))
    const finish = vi.fn(() => ({ outcome: 'succeeded' as const, value: undefined }))
    const io = {
      amagi: {
        douyin: {
          fetchUserProfile: vi.fn(async () => ({
            data: {
              user: {
                sec_uid: 'sec-1',
                nickname: '原声作者',
                avatar_larger: { url_list: [] },
                follower_count: 0,
                following_count: 0,
                total_favorited: 0,
                unique_id: 'musician'
              }
            }
          }))
        }
      },
      e: { reply: send },
      send,
      mkMsg: vi.fn(() => expectedCard),
      finish
    }

    const result = await runDouyinMusicWork({ type: 'music_work', music_id: '762' }, io as never)

    expect(result).toEqual({ outcome: 'succeeded', value: undefined })
    expect(finish).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenNthCalledWith(1, expectedCard)
    expect(send).toHaveBeenNthCalledWith(2, '该原声抖音未提供可下载的音频，已只发送原声信息', true)
    expect(UploadRecord).not.toHaveBeenCalled()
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

/**
 * `music/detail` 对个别原声回 `status_code: 0` 却不下发 `play_url`（实测
 * `7615190032671902464`，游客本体也没有），两条腿因此都交出 0 条候选、原声整条消失。
 * 签名版 `music/aweme` 列表里每条作品的 `music` 都带完整 `play_url`，这里钉的就是那条兜底。
 */
describe('本体缺 play_url 时走 fetchMusicAwemeList 补 mp3', () => {
  const playUrl = { uri: 'https://a/x.mp3', url_list: ['https://a/x.mp3', 'https://b/x.mp3'] }

  it('从 data.aweme_list[].music.play_url 捞第一条，默认取 10 条', async () => {
    mocks.fetchMusicAwemeList.mockResolvedValue({
      data: { aweme_list: [{ aweme_id: 'a1', music: { mid: '762', play_url: playUrl } }] }
    })

    await expect(fetchDouyinMusicPlayUrl('762')).resolves.toEqual(playUrl)
    expect(mocks.fetchMusicAwemeList).toHaveBeenCalledWith({ music_id: '762', number: 10 }, { timeout: 1 })
  })

  it('count 传了就按它取', async () => {
    mocks.fetchMusicAwemeList.mockResolvedValue({
      data: { aweme_list: [{ music: { play_url: playUrl } }] }
    })

    await expect(fetchDouyinMusicPlayUrl('762', { count: 3 })).resolves.toEqual(playUrl)
    expect(mocks.fetchMusicAwemeList).toHaveBeenCalledWith({ music_id: '762', number: 3 }, { timeout: 1 })
  })

  it('有 play_url 键但地址全是空串的条目要跳过，不能当成拿到了', async () => {
    mocks.fetchMusicAwemeList.mockResolvedValue({
      data: {
        aweme_list: [
          { music: {} },
          { music: { play_url: { uri: '', url_list: ['', '  '] } } },
          { music: { play_url: playUrl } }
        ]
      }
    })

    await expect(fetchDouyinMusicPlayUrl('762')).resolves.toEqual(playUrl)
  })

  it('整张列表一条地址都没有就给 undefined', async () => {
    mocks.fetchMusicAwemeList.mockResolvedValue({
      data: { aweme_list: [{ music: { play_url: { url_list: [] } } }, {}] }
    })

    await expect(fetchDouyinMusicPlayUrl('762')).resolves.toBeUndefined()
  })

  it('空 music_id 一个请求都不发', async () => {
    await expect(fetchDouyinMusicPlayUrl('')).resolves.toBeUndefined()
    expect(mocks.fetchMusicAwemeList).not.toHaveBeenCalled()
  })

  it('这条要登录态，没 cookie 时抛错——吞掉给 undefined，卡片照出', async () => {
    mocks.fetchMusicAwemeList.mockRejectedValue(new FakeAmagiError('风控'))
    await expect(fetchDouyinMusicPlayUrl('762')).resolves.toBeUndefined()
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

  it('进程内那份同步不走风控验证：首次调用的解析装了处理器，取元信息时读到的也是 undefined', async () => {
    // pendingSync 是模块级单例，重新 import 一份，免得被别的用例先占住
    vi.resetModules()
    const { currentRiskChallengeHandler, runWithRiskChallengeHandler } = await import('../../src/module/utils/amagi/soft-error')
    const { syncDouyinEmojiResourceOnce } = await import('../../src/module/platform/douyin/parse/emoji-res')
    let seen: unknown = 'not-run'
    mocks.fetchEmojiResourceMeta.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: {} }
    })

    await expect(runWithRiskChallengeHandler(async () => true, () => syncDouyinEmojiResourceOnce())).resolves.toBeNull()

    expect(seen).toBeUndefined()
  })
})
