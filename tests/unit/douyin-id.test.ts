import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { DouyinDataType, DouyinIdData } from '@/module/platform/douyin/getid'
import type { ParseAttempt } from '@/module/utils/parse/parse-outcome'

const getLongLink = vi.hoisted(() => vi.fn())

vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    getLongLink = getLongLink
  }
}))

const loggerInfo = vi.fn()
const loggerWarn = vi.fn()
const loggerError = vi.fn()

globalThis.logger = {
  info: loggerInfo,
  warn: loggerWarn,
  error: loggerError,
  debug: vi.fn()
} as unknown as typeof logger

const { getDouyinID } = await import('../../src/module/platform/douyin/getid')

const fetchSpy = vi.spyOn(globalThis, 'fetch')
const unresolvedResult = {
  outcome: 'unresolved',
  reason: '无法识别的抖音链接，getid 判为 type: undefined（原始链接见 [抖音链接] 那条 warn）'
}

beforeEach(() => {
  getLongLink.mockReset()
  loggerInfo.mockClear()
  loggerWarn.mockClear()
  loggerError.mockClear()
  fetchSpy.mockReset()
  fetchSpy.mockResolvedValue({ url: '' } as Response)
})

describe('getDouyinID result contract', () => {
  it('约束成功动作与入口的状态信封类型', () => {
    expectTypeOf<ReturnType<typeof getDouyinID>>().toEqualTypeOf<Promise<ParseAttempt<DouyinIdData>>>()
    expectTypeOf<DouyinIdData['type']>().toEqualTypeOf<Exclude<DouyinDataType, 'undefined'>>()
    expectTypeOf<'undefined'>().toMatchTypeOf<DouyinDataType>()
    // @ts-expect-error 未解析动作不能混进成功载荷
    expectTypeOf<{ type: 'undefined' }>().toMatchTypeOf<DouyinIdData>()
    // @ts-expect-error 入口结果不能当作裸 ID 对象
    expectTypeOf<Awaited<ReturnType<typeof getDouyinID>>>().toMatchTypeOf<DouyinIdData>()
    // @ts-expect-error 成功信封必须携带有效载荷
    expectTypeOf<{ outcome: 'succeeded', value: undefined }>().toMatchTypeOf<ParseAttempt<DouyinIdData>>()
  })
})

describe('getDouyinID link patterns', () => {
  const cases = [
    {
      name: 'a webcast live room share link',
      longLink: 'https://webcast.amemv.com/webcast/reflow/123?sec_user_id=MS4wLjABAAAA&other=1',
      expected: { type: 'live_room_detail', sec_uid: 'MS4wLjABAAAA' }
    },
    {
      name: 'a direct live room link',
      longLink: 'https://live.douyin.com/987654321',
      expected: { type: 'live_room_detail', room_id: '987654321' }
    },
    {
      // 真实样本：`live.douyin.com/26139686?unique_k=2333`。
      // 旧实现取 `url.split('/').pop()`，会把整个 query 一起当成房间号
      name: 'a direct live room link carrying a query string',
      longLink: 'https://live.douyin.com/26139686?unique_k=2333',
      expected: { type: 'live_room_detail', room_id: '26139686' }
    },
    {
      // 旧实现在尾斜杠上 pop() 出空串，房间号静默变成 ''
      name: 'a direct live room link with a trailing slash',
      longLink: 'https://live.douyin.com/26139686/',
      expected: { type: 'live_room_detail', room_id: '26139686' }
    },
    {
      name: 'a video work link',
      longLink: 'https://www.douyin.com/video/7412345678901234567',
      expected: { type: 'one_work', aweme_id: '7412345678901234567' }
    },
    {
      name: 'a note work link',
      longLink: 'https://www.douyin.com/note/7412345678901234568',
      expected: { type: 'one_work', aweme_id: '7412345678901234568' }
    },
    {
      name: 'a slides work link',
      longLink: 'https://www.douyin.com/slides/7412345678901234569',
      expected: { type: 'one_work', aweme_id: '7412345678901234569', is_mp4: false }
    },
    {
      name: 'a modal id link',
      longLink: 'https://www.douyin.com/discover?modal_id=7412345678901234570',
      expected: { type: 'one_work', aweme_id: '7412345678901234570', is_mp4: true }
    },
    {
      name: 'a user profile link',
      longLink: 'https://www.douyin.com/user/MS4wLjABAAAAuser-id_1',
      expected: { type: 'user_dynamic', sec_uid: 'MS4wLjABAAAAuser-id_1' }
    },
    {
      name: 'a share user profile link',
      longLink: 'https://www.iesdouyin.com/share/user/MS4wLjABAAAAshared',
      expected: { type: 'user_dynamic', sec_uid: 'MS4wLjABAAAAshared' }
    },
    {
      name: 'a music work link',
      longLink: 'https://www.douyin.com/music/7412345678901234571',
      expected: { type: 'music_work', music_id: '7412345678901234571' }
    },
    {
      // 对口型挑战的分享链接（实测 v.douyin.com/8369PqNjPGo）：music_id 只在 query 里，
      // 路径是 share/trends/，`music/\d+` 够不着，旧实现整条链接报「无法识别」
      name: 'a lip-sync trends link carrying music_id in the query',
      longLink: 'https://www.iesdouyin.com/share/trends/?music_id=7610344979031821066&trends_id=7635599546831388715&utm_source=copy',
      expected: { type: 'music_work', music_id: '7610344979031821066' }
    },
    {
      name: 'a playlet share link',
      longLink: 'https://www.iesdouyin.com/share/playlet/detail/7663512469906425856/?schema_type=43&object_id=7663512469906425856&from_ssr=1',
      expected: { type: 'mix_work', mix_id: '7663512469906425856' }
    },
    {
      name: 'a mix share link',
      longLink: 'https://www.iesdouyin.com/share/mix/detail/7620377442435205166/?schema_type=24&object_id=7620377442435205166&from_ssr=1',
      expected: { type: 'mix_work', mix_id: '7620377442435205166' }
    },
    {
      name: 'a desktop collection link',
      longLink: 'https://www.douyin.com/collection/7620377442435205166?previous_page=app_code_link',
      expected: { type: 'mix_work', mix_id: '7620377442435205166' }
    }
  ]

  for (const { name, longLink, expected } of cases) {
    it(`recognises ${name}`, async () => {
      getLongLink.mockResolvedValue(longLink)

      expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual({ outcome: 'succeeded', value: expected })
      expect(getLongLink).toHaveBeenCalledTimes(1)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(loggerInfo).toHaveBeenCalledTimes(1)
      expect(loggerInfo.mock.calls[0]?.[1]).toStrictEqual(expected)
      expect(loggerWarn).not.toHaveBeenCalled()
    })
  }

  it.each([
    {
      link: 'https://webcast.amemv.com/webcast/reflow/123',
      value: { type: 'live_room_detail', sec_uid: undefined }
    },
    {
      link: 'https://live.douyin.com/',
      value: { type: 'live_room_detail', room_id: undefined }
    },
    {
      link: 'https://www.douyin.com/user/%E4%B8%AD',
      value: { type: 'user_dynamic', sec_uid: undefined }
    }
  ])('已匹配但缺可选 ID 时仍成功 $link', async ({ link, value }) => {
    getLongLink.mockResolvedValue(link)

    expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual({ outcome: 'succeeded', value })
    expect(loggerWarn).not.toHaveBeenCalled()
    expect(loggerInfo.mock.calls[0]?.[1]).toStrictEqual(value)
  })

  it.each([
    {
      link: 'https://webcast.amemv.com/webcast/reflow/123?sec_user_id=webcast&next=https://live.douyin.com/456/video/111',
      value: { type: 'live_room_detail', sec_uid: 'webcast' }
    },
    {
      link: 'https://live.douyin.com/456?next=/video/111',
      value: { type: 'live_room_detail', room_id: '456' }
    },
    {
      link: 'https://www.douyin.com/article/111?next=/slides/222&modal_id=333',
      value: { type: 'one_work', aweme_id: '111' }
    },
    {
      link: 'https://www.douyin.com/slides/222?modal_id=333',
      value: { type: 'one_work', aweme_id: '222', is_mp4: false }
    },
    {
      link: 'https://www.douyin.com/user/user-id?modal_id=333&music_id=444',
      value: { type: 'one_work', aweme_id: '333', is_mp4: true }
    },
    {
      link: 'https://www.douyin.com/user/user-id?music_id=444',
      value: { type: 'user_dynamic', sec_uid: 'user-id' }
    },
    {
      link: 'https://www.douyin.com/music/444?music_id=555',
      value: { type: 'music_work', music_id: '444' }
    }
  ])('保留直播、作品、用户、音乐的匹配优先级 $link', async ({ link, value }) => {
    getLongLink.mockResolvedValue(link)

    expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual({ outcome: 'succeeded', value })
  })

  it('matches the video pattern before the modal pattern', async () => {
    getLongLink.mockResolvedValue('https://www.douyin.com/video/111?modal_id=222')

    expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_work', aweme_id: '111' }
    })
  })

  it('matches the mix pattern before the modal pattern', async () => {
    getLongLink.mockResolvedValue('https://www.douyin.com/collection/7620377442435205166?modal_id=7600000000000000001')

    expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'mix_work', mix_id: '7620377442435205166' }
    })
  })

  it('keeps the work pattern ahead of a music_id query parameter', async () => {
    getLongLink.mockResolvedValue('https://www.douyin.com/video/111?music_id=7610344979031821066')

    expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_work', aweme_id: '111' }
    })
  })
})

describe('getDouyinID failure handling', () => {
  it('reports an empty long link without warning about the pattern', async () => {
    getLongLink.mockResolvedValue('')

    expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual(unresolvedResult)
    expect(loggerError).toHaveBeenCalledWith('获取抖音长链接失败，请稍后再试')
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  it('warns when the resolved link matches no known pattern', async () => {
    getLongLink.mockResolvedValue('https://www.douyin.com/unknown/path')

    expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual(unresolvedResult)
    expect(loggerWarn).toHaveBeenCalledWith('[抖音链接] 无法识别的链接: https://www.douyin.com/unknown/path')
  })

  it('follows a redirect when the long link equals the input url', async () => {
    const url = 'https://www.douyin.com/redirect-me'
    getLongLink.mockResolvedValue(url)
    fetchSpy.mockResolvedValue({ url: 'https://www.douyin.com/video/7000000000000000001' } as Response)

    expect(await getDouyinID(url)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_work', aweme_id: '7000000000000000001' }
    })
    expect(fetchSpy).toHaveBeenCalledWith(url, { redirect: 'follow' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('returns unresolved when resolving throws', async () => {
    const error = new Error('network down')
    getLongLink.mockRejectedValue(error)

    expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual(unresolvedResult)
    expect(loggerError).toHaveBeenCalledTimes(1)
    expect(loggerError).toHaveBeenCalledWith('[抖音链接] 解析失败:', error)
    expect(loggerWarn).toHaveBeenCalledWith('[抖音链接] 无法识别的链接: ')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('fetch 兜底失败仍吞异常并返回 unresolved', async () => {
    const url = 'https://www.douyin.com/redirect-me'
    const error = new Error('fetch down')
    getLongLink.mockResolvedValue(url)
    fetchSpy.mockRejectedValue(error)

    expect(await getDouyinID(url)).toStrictEqual(unresolvedResult)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(loggerError).toHaveBeenCalledWith('[抖音链接] 解析失败:', error)
    expect(loggerWarn).toHaveBeenCalledWith(`[抖音链接] 无法识别的链接: ${url}`)
  })

  it('stays silent when logging is disabled', async () => {
    getLongLink.mockResolvedValue('https://www.douyin.com/video/7000000000000000002')

    await getDouyinID('https://v.douyin.com/share', false)

    expect(loggerInfo).not.toHaveBeenCalled()
  })

  it('log=false 时未识别不追加 warn', async () => {
    getLongLink.mockResolvedValue('https://www.douyin.com/unknown/path')

    expect(await getDouyinID('https://v.douyin.com/share', false)).toStrictEqual(unresolvedResult)
    expect(loggerInfo).not.toHaveBeenCalled()
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  it('log=false 时网络异常仍保留 error', async () => {
    const error = new Error('network down')
    getLongLink.mockRejectedValue(error)

    expect(await getDouyinID('https://v.douyin.com/share', false)).toStrictEqual(unresolvedResult)
    expect(loggerError).toHaveBeenCalledWith('[抖音链接] 解析失败:', error)
    expect(loggerInfo).not.toHaveBeenCalled()
    expect(loggerWarn).not.toHaveBeenCalled()
  })
})

describe('getDouyinID host guard', () => {
  it('首次 host 合法后仍按展开结果解析，不新增重定向后守卫', async () => {
    getLongLink.mockResolvedValue('https://resolved.example.invalid/video/7000000000000000007')

    expect(await getDouyinID('https://v.douyin.com/share')).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_work', aweme_id: '7000000000000000007' }
    })
    expect(getLongLink).toHaveBeenCalledTimes(1)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  // 两跳请求都跟随重定向，主机不对就一跳都不能发（SSRF）
  it.each([
    'http://127.0.0.1:8080/video/7000000000000000003',
    'http://169.254.169.254/latest/meta-data',
    'https://evil-douyin.com/video/7000000000000000004',
    'https://evildouyin.com/video/7000000000000000004',
    'https://douyin.com.evil.example/video/7000000000000000005',
    'https://douyin.com.evil.invalid/video/7000000000000000005',
    'https://douyin.com@127.0.0.1/video/7000000000000000005',
    'https://user:douyin.com@evil.invalid/video/7000000000000000005',
    'douyin.com/video/7000000000000000005',
    'not a url'
  ])('does not request %s', async url => {
    expect(await getDouyinID(url)).toStrictEqual(unresolvedResult)
    expect(getLongLink).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(loggerWarn).toHaveBeenCalledWith(`[抖音链接] 不是抖音域名，不展开: ${url}`)
  })

  it('does not lift a work id out of a foreign url', async () => {
    // 不能拿原串去套模式：路径长得像 /video/<数字> 就会被当成作品号发给抖音接口
    expect(await getDouyinID('https://example.com/video/7000000000000000006')).toStrictEqual(unresolvedResult)
  })

  it.each([
    'https://v.douyin.com/share',
    'https://www.iesdouyin.com/share/video/1',
    'https://webcast.amemv.com/webcast/reflow/1',
    'https://aweme.snssdk.com/aweme/v1/play/?video_id=1',
    'https://DOUYIN.COM/video/1',
    'https://Sub.V.DOUYIN.COM/share',
    'https://user:{{PASSWORD_0gg6jkfp}}@v.douyin.com/share'
  ])('still expands %s', async url => {
    getLongLink.mockResolvedValue('https://www.douyin.com/video/7000000000000000007')

    expect(await getDouyinID(url, false)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_work', aweme_id: '7000000000000000007' }
    })
    expect(getLongLink).toHaveBeenCalledTimes(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('stays silent about a foreign host when logging is disabled', async () => {
    await getDouyinID('http://127.0.0.1/', false)

    expect(loggerWarn).not.toHaveBeenCalled()
  })
})
