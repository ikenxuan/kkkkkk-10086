import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { BilibiliDataType, BilibiliIdData } from '@/module/platform/bilibili/getid'
import type { ParseAttempt } from '@/module/utils/parse/parse-outcome'

const getLongLink = vi.hoisted(() => vi.fn())
const getLocation = vi.hoisted(() => vi.fn())
const convertAvToBvFetcher = vi.hoisted(() => vi.fn())
/** 记录 Networks 实际收到的 url，用来断言协议补全发生在发请求之前 */
const networksUrls = vi.hoisted(() => [] as string[])

vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    constructor (options: { url: string }) {
      networksUrls.push(options.url)
    }

    getLongLink = getLongLink
    getLocation = getLocation
  }
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  bilibiliFetcher: { convertAvToBv: convertAvToBvFetcher },
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

// getid.ts 自己 import Config 取 cookie，真实 Config 构造时读写宿主 yaml
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { cookies: { bilibili: '' } }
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

const { getBilibiliID } = await import('../../src/module/platform/bilibili/getid')

const convertAvToBv = vi.fn()
/** 注入替代真实 amagi 的 av -> BV 转换 */
const dependencies = { convertAvToBv }

const fetchSpy = vi.spyOn(globalThis, 'fetch')
const unresolvedResult = {
  outcome: 'unresolved',
  reason: '无法识别的B站链接，getid 判为 type: undefined（原始链接见 [B站链接] 那条 warn）'
}

beforeEach(() => {
  getLongLink.mockReset()
  getLocation.mockReset()
  // 真实 getLocation 拿不到 Location 头时原样返回构造时的 url，既有的 b23 用例因此落回 getLongLink
  getLocation.mockImplementation(async () => networksUrls[networksUrls.length - 1])
  networksUrls.length = 0
  loggerInfo.mockClear()
  loggerWarn.mockClear()
  loggerError.mockClear()
  // mockReset() 在 vitest 4 会把 spy 恢复成真实实现，所以必须紧接着装一个默认返回，
  // 否则命中 `longLink === absoluteUrl` 分支的用例会真的去请求 bilibili.com。
  // `url: ''` 等价于「没发现更终点的地址」，longLink 保持不变。
  fetchSpy.mockReset()
  fetchSpy.mockResolvedValue({ url: '' } as Response)
  convertAvToBv.mockReset()
  convertAvToBvFetcher.mockReset()
})

describe('getBilibiliID result contract', () => {
  it('约束成功动作与入口的状态信封类型', () => {
    expectTypeOf<ReturnType<typeof getBilibiliID>>().toEqualTypeOf<Promise<ParseAttempt<BilibiliIdData>>>()
    expectTypeOf<BilibiliIdData['type']>().toEqualTypeOf<Exclude<BilibiliDataType, 'undefined'>>()
    expectTypeOf<'undefined'>().toMatchTypeOf<BilibiliDataType>()
    // @ts-expect-error 未解析动作不能混进成功载荷
    expectTypeOf<{ type: 'undefined' }>().toMatchTypeOf<BilibiliIdData>()
    // @ts-expect-error 入口结果不能当作裸 ID 对象
    expectTypeOf<Awaited<ReturnType<typeof getBilibiliID>>>().toMatchTypeOf<BilibiliIdData>()
    // @ts-expect-error 成功信封必须携带有效载荷
    expectTypeOf<{ outcome: 'succeeded', value: undefined }>().toMatchTypeOf<ParseAttempt<BilibiliIdData>>()
  })
})

describe('getBilibiliID link patterns', () => {
  it('保留无首次 hostname 守卫的展开边界', async () => {
    const input = 'https://share.example.invalid/redirect'
    const value = { type: 'one_video', bvid: 'BV1redirect' }
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/BV1redirect')

    expect(await getBilibiliID(input, true, dependencies)).toStrictEqual({ outcome: 'succeeded', value })
    expect(networksUrls).toStrictEqual([input])
    expect(getLongLink).toHaveBeenCalledTimes(1)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(convertAvToBv).not.toHaveBeenCalled()
    expect(loggerInfo).toHaveBeenCalledWith('[B站链接] 类型: video', value)
  })

  const cases = [
    {
      name: 'a BV video link',
      longLink: 'https://www.bilibili.com/video/BV1xx411c7mD',
      expected: { type: 'one_video', bvid: 'BV1xx411c7mD' }
    },
    {
      name: 'a BV video link with a page number',
      longLink: 'https://www.bilibili.com/video/BV1xx411c7mD?p=3',
      expected: { type: 'one_video', bvid: 'BV1xx411c7mD', p: 3 }
    },
    {
      name: 'a mobile BV video link',
      longLink: 'https://m.bilibili.com/video/BV1GJ411x7h7',
      expected: { type: 'one_video', bvid: 'BV1GJ411x7h7' }
    },
    {
      name: 'a festival activity link',
      longLink: 'https://www.bilibili.com/festival/2021bnj?bvid=BV1b5411h7ug',
      expected: { type: 'one_video', id: 'BV1b5411h7ug' }
    },
    {
      name: 'a bangumi season link',
      longLink: 'https://www.bilibili.com/bangumi/play/ss12345',
      expected: { type: 'bangumi_video_info', isEpid: false, realid: 'ss12345' }
    },
    {
      name: 'a bangumi episode link',
      longLink: 'https://www.bilibili.com/bangumi/play/ep654321',
      expected: { type: 'bangumi_video_info', isEpid: true, realid: 'ep654321' }
    },
    {
      name: 'a bare play season link as a placeholder id',
      longLink: 'https://www.bilibili.com/play/ss12345',
      expected: { type: 'bangumi_video_info', isEpid: false, realid: 'season_id' }
    },
    {
      name: 'a bare play episode link as a placeholder id',
      longLink: 'https://www.bilibili.com/play/ep654321',
      expected: { type: 'bangumi_video_info', isEpid: true, realid: 'ep_id' }
    },
    {
      name: 'a dynamic link',
      longLink: 'https://t.bilibili.com/857012345678901234',
      expected: { type: 'dynamic_info', dynamic_id: '857012345678901234' }
    },
    {
      name: 'an opus dynamic link',
      longLink: 'https://www.bilibili.com/opus/912345678901234567',
      expected: { type: 'dynamic_info', dynamic_id: '912345678901234567' }
    },
    {
      name: 'a live room link',
      longLink: 'https://live.bilibili.com/22625027',
      expected: { type: 'live_room_detail', room_id: '22625027' }
    },
    {
      name: 'an h5 live room link, the shape QQ and 空间 share',
      longLink: 'https://live.bilibili.com/h5/1933932414?unique_k=2333&share_source=qzone',
      expected: { type: 'live_room_detail', room_id: '1933932414' }
    },
    {
      name: 'a blanc live room link',
      longLink: 'https://live.bilibili.com/blanc/22625027?liteVersion=true',
      expected: { type: 'live_room_detail', room_id: '22625027' }
    },
    {
      name: 'a live room link with a trailing slash',
      longLink: 'https://live.bilibili.com/22625027/',
      expected: { type: 'live_room_detail', room_id: '22625027' }
    }
  ]

  for (const { name, longLink, expected } of cases) {
    it(`recognises ${name}`, async () => {
      getLongLink.mockResolvedValue(longLink)

      expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual({ outcome: 'succeeded', value: expected })
      expect(getLongLink).toHaveBeenCalledTimes(1)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(convertAvToBv).not.toHaveBeenCalled()
      expect(loggerInfo).toHaveBeenCalledTimes(1)
      expect(loggerInfo.mock.calls[0]?.[1]).toStrictEqual(expected)
      expect(loggerWarn).not.toHaveBeenCalled()
    })
  }

  it.each([
    {
      link: 'https://www.bilibili.com/video/BV1page?p=',
      value: { type: 'one_video', bvid: 'BV1page' }
    },
    {
      link: 'https://www.bilibili.com/video/BV1page?p=0',
      value: { type: 'one_video', bvid: 'BV1page', p: 0 }
    },
    {
      link: 'https://www.bilibili.com/video/BV1page?p=3tail',
      value: { type: 'one_video', bvid: 'BV1page', p: 3 }
    },
    {
      link: 'https://www.bilibili.com/video/BV1page?p=invalid',
      value: { type: 'one_video', bvid: 'BV1page', p: NaN }
    }
  ])('保留分P真值与 parseInt 规则 $link', async ({ link, value }) => {
    getLongLink.mockResolvedValue(link)

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual({ outcome: 'succeeded', value })
  })

  it.each([
    {
      link: 'https://live.bilibili.com/festival/event/video/BVpriority?go=/bangumi/play/ep2',
      value: { type: 'one_video', bvid: 'BVpriority' }
    },
    {
      link: 'https://live.bilibili.com/festival/event?bvid=BVfestival&go=/bangumi/play/ep2',
      value: { type: 'one_video', id: 'BVfestival' }
    },
    {
      link: 'https://t.bilibili.com/123?go=/bangumi/play/ep2',
      value: { type: 'bangumi_video_info', isEpid: true, realid: 'ep2' }
    },
    {
      link: 'https://t.bilibili.com/123?go=https://live.bilibili.com/456',
      value: { type: 'dynamic_info', dynamic_id: '123' }
    }
  ])('保留 video→festival→bangumi→dynamic→live 顺序 $link', async ({ link, value }) => {
    getLongLink.mockResolvedValue(link)

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual({ outcome: 'succeeded', value })
  })

  it('活动页已匹配但缺少 bvid 时仍成功', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/festival/event')

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', id: undefined }
    })
  })

  it('never treats a video-quick link as a video', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video-quick/abcdef')

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual(unresolvedResult)
  })

  // 分区页、活动页也在 live.bilibili.com 下。这里不能猜出一个房间号交给取数层，
  // `bilibili.ts` 的 live_room_detail 分支就是靠 room_id 为空回「缺少房间号」
  const roomlessLivePages = [
    'https://live.bilibili.com/p/eden/area-tags?areaId=86&parentAreaId=9',
    'https://live.bilibili.com/p/html/live-app-hotrank/index.html?clientType=1',
    'https://live.bilibili.com/all'
  ]

  for (const longLink of roomlessLivePages) {
    it(`leaves the room number empty for ${longLink}`, async () => {
      getLongLink.mockResolvedValue(longLink)

      expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual({
        outcome: 'succeeded',
        value: { type: 'live_room_detail', room_id: undefined }
      })
    })
  }
})

describe('getBilibiliID av conversion', () => {
  it('routes the default av conversion through the guarded Bilibili API wrapper', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/av170001')
    // amagi v7 信封：bvid 直接在 data 上，按 v6 的 data.data.bvid 读会抛 TypeError 落成 undefined 类型
    convertAvToBvFetcher.mockResolvedValue({ success: true, data: { bvid: 'BV17x411w7KC' } })

    const result = await getBilibiliID('https://b23.tv/share')

    // 只钉 options：cookie 与 requestConfig 由 getDefaultDependencies 现算，不是本用例的被测面
    expect(convertAvToBvFetcher.mock.calls[0]?.[0]).toEqual({ avid: 170001 })
    expect(result).toStrictEqual({ outcome: 'succeeded', value: { type: 'one_video', bvid: 'BV17x411w7KC' } })
    expect(convertAvToBvFetcher).toHaveBeenCalledTimes(1)
    expect(loggerError).not.toHaveBeenCalled()
  })

  it('converts an av number to a BV id', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/av170001')
    convertAvToBv.mockResolvedValue('BV17x411w7KC')

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV17x411w7KC' }
    })
    expect(convertAvToBv).toHaveBeenCalledWith({ avid: 170001 })
    expect(convertAvToBv).toHaveBeenCalledTimes(1)
  })

  it('converts an uppercase AV number as well', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/AV170001?p=2')
    convertAvToBv.mockResolvedValue('BV17x411w7KC')

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV17x411w7KC', p: 2 }
    })
    expect(convertAvToBv).toHaveBeenCalledWith({ avid: 170001 })
    expect(convertAvToBv).toHaveBeenCalledTimes(1)
  })

  it('AV 转换返回空 bvid 时保留已匹配成功', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/av170001')
    convertAvToBv.mockResolvedValue(undefined)

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: undefined }
    })
    expect(convertAvToBv).toHaveBeenCalledTimes(1)
    expect(loggerInfo).toHaveBeenCalledWith('[B站链接] 类型: video', { type: 'one_video', bvid: undefined })
    expect(loggerWarn).not.toHaveBeenCalled()
    expect(loggerError).not.toHaveBeenCalled()
  })

  it('reports unresolved when the conversion fails', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/av170001')
    const error = new Error('amagi down')
    convertAvToBv.mockRejectedValue(error)

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual(unresolvedResult)
    expect(loggerError).toHaveBeenCalledWith('[B站链接] 解析失败:', error)
    expect(loggerWarn).toHaveBeenCalledWith('[B站链接] 无法识别的链接:', 'https://www.bilibili.com/video/av170001')
    expect(loggerInfo).not.toHaveBeenCalled()
  })
})

describe('getBilibiliID failure handling', () => {
  it('reports an empty long link without warning about the pattern', async () => {
    getLongLink.mockResolvedValue('')

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual(unresolvedResult)
    expect(loggerError).toHaveBeenCalledWith('获取B站长链接失败，请稍后再试')
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  it('warns when the resolved link matches no known pattern', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/unknown/path')

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual(unresolvedResult)
    expect(loggerWarn).toHaveBeenCalledWith('[B站链接] 无法识别的链接:', 'https://www.bilibili.com/unknown/path')
  })

  it('follows a redirect when the long link equals the input url', async () => {
    const url = 'https://b23.tv/redirect-me'
    getLongLink.mockResolvedValue(url)
    fetchSpy.mockResolvedValue({ url: 'https://www.bilibili.com/video/BV1redirect' } as Response)

    expect(await getBilibiliID(url, true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1redirect' }
    })
    expect(fetchSpy).toHaveBeenCalledWith(url, { redirect: 'follow' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('returns unresolved when resolving throws', async () => {
    const error = new Error('network down')
    getLongLink.mockRejectedValue(error)

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual(unresolvedResult)
    expect(loggerError).toHaveBeenCalledTimes(1)
    expect(loggerError).toHaveBeenCalledWith('[B站链接] 解析失败:', error)
    expect(loggerWarn).toHaveBeenCalledWith('[B站链接] 无法识别的链接:', '')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('fetch 兜底失败仍吞异常并返回 unresolved', async () => {
    const url = 'https://b23.tv/redirect-me'
    const error = new Error('fetch down')
    getLongLink.mockResolvedValue(url)
    fetchSpy.mockRejectedValue(error)

    expect(await getBilibiliID(url, true, dependencies)).toStrictEqual(unresolvedResult)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(loggerError).toHaveBeenCalledWith('[B站链接] 解析失败:', error)
    expect(loggerWarn).toHaveBeenCalledWith('[B站链接] 无法识别的链接:', url)
  })

  it('returns unresolved for a value that is not a url', async () => {
    getLongLink.mockResolvedValue('definitely not a url')

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual(unresolvedResult)
  })

  it('stays silent when logging is disabled', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/BV1silent')

    await getBilibiliID('https://b23.tv/share', false, dependencies)

    expect(loggerInfo).not.toHaveBeenCalled()
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  it('log=false 时未识别不追加 warn', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/unknown/path')

    expect(await getBilibiliID('https://b23.tv/share', false, dependencies)).toStrictEqual(unresolvedResult)
    expect(loggerInfo).not.toHaveBeenCalled()
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  it('log=false 时网络异常仍保留 error', async () => {
    const error = new Error('network down')
    getLongLink.mockRejectedValue(error)

    expect(await getBilibiliID('https://b23.tv/share', false, dependencies)).toStrictEqual(unresolvedResult)
    expect(loggerError).toHaveBeenCalledWith('[B站链接] 解析失败:', error)
    expect(loggerInfo).not.toHaveBeenCalled()
    expect(loggerWarn).not.toHaveBeenCalled()
  })
})

describe('getBilibiliID scheme-less links', () => {
  // `src/apps/tools.ts` 的提取正则把 `https?://` 写成可选，所以裸域名会原样传进来。
  // 补协议必须发生在发请求之前，否则 axios 白跑三次重试、`new URL()` 再抛 Invalid URL。
  const bareCases = [
    ['www.bilibili.com/video/BV1xx411c7mD', 'https://www.bilibili.com/video/BV1xx411c7mD'],
    ['m.bilibili.com/video/BV1GJ411x7h7', 'https://m.bilibili.com/video/BV1GJ411x7h7'],
    ['bili2233.cn/abc123', 'https://bili2233.cn/abc123'],
    ['t.bilibili.com/857012345678901234', 'https://t.bilibili.com/857012345678901234']
  ]

  for (const [bare, absolute] of bareCases) {
    it(`prefixes https:// before requesting ${bare}`, async () => {
      getLongLink.mockResolvedValue(absolute)

      await getBilibiliID(bare as string, true, dependencies)

      expect(networksUrls).toEqual([absolute])
    })
  }

  it('keeps an existing scheme untouched, http included', async () => {
    getLongLink.mockResolvedValue('http://www.bilibili.com/video/BV1xx411c7mD')

    await getBilibiliID('http://www.bilibili.com/video/BV1xx411c7mD', true, dependencies)

    expect(networksUrls).toEqual(['http://www.bilibili.com/video/BV1xx411c7mD'])
  })

  it('resolves a scheme-less video link to its bvid', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/BV1xx411c7mD')

    expect(await getBilibiliID('www.bilibili.com/video/BV1xx411c7mD', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1xx411c7mD' }
    })
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  it('resolves a scheme-less dynamic link, which needs hostname parsing', async () => {
    getLongLink.mockResolvedValue('https://t.bilibili.com/857012345678901234')

    expect(await getBilibiliID('t.bilibili.com/857012345678901234', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'dynamic_info', dynamic_id: '857012345678901234' }
    })
  })

  it('still runs the redirect fallback for a bare input, comparing against the normalized url', async () => {
    // getLongLink 回显了传进去的地址，等于「没跟到重定向」，此时才 fetch 一次兜底。
    // 拿原始裸域名去比，这个条件对裸输入永远不成立 —— 兜底会被静默跳过。
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/BV1xx411c7mD')
    fetchSpy.mockResolvedValue({ url: 'https://www.bilibili.com/video/BV1redirected' } as Response)

    expect(await getBilibiliID('www.bilibili.com/video/BV1xx411c7mD', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1redirected' }
    })
    expect(fetchSpy).toHaveBeenCalledWith('https://www.bilibili.com/video/BV1xx411c7mD', { redirect: 'follow' })
  })

  it('strips leading slashes from a protocol-relative link', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/BV1xx411c7mD')

    await getBilibiliID('//www.bilibili.com/video/BV1xx411c7mD', true, dependencies)

    expect(networksUrls).toEqual(['https://www.bilibili.com/video/BV1xx411c7mD'])
  })

  it('passes an empty input through without inventing a host', async () => {
    getLongLink.mockResolvedValue('')

    expect(await getBilibiliID('', true, dependencies)).toStrictEqual(unresolvedResult)
    expect(networksUrls).toEqual([''])
  })
})

describe('getBilibiliID malformed long links', () => {
  // 长链接是网络返回的，不在本模块控制内。匹配函数里裸调 `new URL()` 时，
  // test() 抛异常会中断整张模式表，把排在后面的类型一起废掉。
  it('still recognises a live room after a malformed link would have thrown', async () => {
    getLongLink.mockResolvedValue('live.bilibili.com/22625027')

    expect(await getBilibiliID('live.bilibili.com/22625027', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'live_room_detail', room_id: '22625027' }
    })
  })

  it('takes the room number out of a scheme-less h5 link too', async () => {
    getLongLink.mockResolvedValue('live.bilibili.com/h5/1933932414')

    expect(await getBilibiliID('live.bilibili.com/h5/1933932414', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'live_room_detail', room_id: '1933932414' }
    })
  })

  it('falls back to a regex for the page number when the url will not parse', async () => {
    // getLongLink 直接回一条解析不了的地址：仍然要拿到 bvid 和分P，不能整条丢掉
    getLongLink.mockResolvedValue('https://bilibili.com:port/video/BV1xx411c7mD?p=4')

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1xx411c7mD', p: 4 }
    })
  })

  it('reports unresolved instead of throwing on a malformed dynamic link', async () => {
    getLongLink.mockResolvedValue('https://bilibili.com:port/opus/912345678901234567')

    expect(await getBilibiliID('https://b23.tv/share', true, dependencies)).toStrictEqual(unresolvedResult)
    expect(loggerError).not.toHaveBeenCalled()
  })
})

describe('getBilibiliID short-link first hop', () => {
  it('第一跳已是 bilibili.com 时直接用它，不再跟到终页', async () => {
    getLocation.mockResolvedValue('https://www.bilibili.com/video/BV1hop411c7mD?share_source=copy')

    expect(await getBilibiliID('https://b23.tv/abc', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1hop411c7mD' }
    })
    expect(networksUrls).toStrictEqual(['https://b23.tv/abc'])
    expect(getLocation).toHaveBeenCalledTimes(1)
    expect(getLongLink).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('完整 bilibili.com 链接不读第一跳', async () => {
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/BV1full11c7mD')

    expect(await getBilibiliID('https://www.bilibili.com/video/BV1full11c7mD', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1full11c7mD' }
    })
    expect(getLocation).not.toHaveBeenCalled()
    expect(getLongLink).toHaveBeenCalledTimes(1)
  })

  it('第一跳原样回显入参时落回 getLongLink 与 fetch 兜底', async () => {
    getLocation.mockResolvedValue('https://b23.tv/abc')
    getLongLink.mockResolvedValue('https://b23.tv/abc')
    fetchSpy.mockResolvedValue({ url: 'https://www.bilibili.com/video/BV1echo11c7mD' } as Response)

    expect(await getBilibiliID('https://b23.tv/abc', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1echo11c7mD' }
    })
    expect(getLongLink).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalledWith('https://b23.tv/abc', { redirect: 'follow' })
  })

  it('第一跳仍是短链主机时落回 getLongLink', async () => {
    getLocation.mockResolvedValue('https://www.b23.tv/xyz')
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/BV1again1c7mD')

    expect(await getBilibiliID('https://b23.tv/abc', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1again1c7mD' }
    })
    expect(getLongLink).toHaveBeenCalledTimes(1)
  })

  it('相对路径的 Location 按短链主机补全，仍是短链所以落回 getLongLink', async () => {
    getLocation.mockResolvedValue('/video/BV1rel411c7mD')
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/BV1long11c7mD')

    expect(await getBilibiliID('https://b23.tv/abc', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1long11c7mD' }
    })
    expect(getLongLink).toHaveBeenCalledTimes(1)
  })

  it('协议相对的 Location 补成 https 后命中', async () => {
    getLocation.mockResolvedValue('//www.bilibili.com/video/BV1proto1c7mD')

    expect(await getBilibiliID('https://b23.tv/abc', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1proto1c7mD' }
    })
    expect(getLongLink).not.toHaveBeenCalled()
  })

  it('第一跳是别的域名时落回 getLongLink', async () => {
    getLocation.mockResolvedValue('https://evil.example/www.bilibili.com/video/BV1evil11c7mD')
    getLongLink.mockResolvedValue('https://www.bilibili.com/video/BV1safe11c7mD')

    expect(await getBilibiliID('https://b23.tv/abc', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1safe11c7mD' }
    })
    expect(getLongLink).toHaveBeenCalledTimes(1)
  })

  it('裸域名短链先补协议再读第一跳', async () => {
    getLocation.mockResolvedValue('https://m.bilibili.com/video/BV1bare11c7mD')

    expect(await getBilibiliID('b23.tv/abc', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1bare11c7mD' }
    })
    expect(networksUrls).toStrictEqual(['https://b23.tv/abc'])
    expect(getLocation).toHaveBeenCalledTimes(1)
    expect(getLongLink).not.toHaveBeenCalled()
  })

  it('bili2233.cn 的子域同样读第一跳', async () => {
    getLocation.mockResolvedValue('https://www.bilibili.com/video/BV1sub411c7mD')

    expect(await getBilibiliID('https://www.bili2233.cn/abc', true, dependencies)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_video', bvid: 'BV1sub411c7mD' }
    })
    expect(getLocation).toHaveBeenCalledTimes(1)
    expect(getLongLink).not.toHaveBeenCalled()
  })
})
