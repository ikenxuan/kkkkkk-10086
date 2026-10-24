import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { KuaishouWorkId } from '@/module/platform/kuaishou/getid'
import type { ParseAttempt } from '@/module/utils/parse/parse-outcome'

const getLongLink = vi.hoisted(() => vi.fn())
const networksUrls = vi.hoisted(() => [] as string[])

vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {
    constructor (options: { url: string }) {
      networksUrls.push(options.url)
    }

    getLongLink = getLongLink
  },
  baseHeaders: {}
}))

const loggerWarn = vi.fn()
const loggerDebug = vi.fn()

globalThis.logger = {
  warn: loggerWarn,
  debug: loggerDebug
} as unknown as typeof logger

const { default: GetKuaishouID } = await import('../../src/module/platform/kuaishou/getid')
const unresolvedResult = {
  outcome: 'unresolved',
  reason: '快手链接里取不到作品ID: https://v.kuaishou.com/share'
}

beforeEach(() => {
  getLongLink.mockReset()
  networksUrls.length = 0
  loggerWarn.mockClear()
  loggerDebug.mockClear()
})

describe('GetKuaishouID', () => {
  it('约束入口的状态信封类型', () => {
    expectTypeOf<ReturnType<typeof GetKuaishouID>>().toEqualTypeOf<Promise<ParseAttempt<KuaishouWorkId>>>()
    // @ts-expect-error 未解析不能以 undefined 混进入口返回值
    expectTypeOf<undefined>().toMatchTypeOf<Awaited<ReturnType<typeof GetKuaishouID>>>()
    // @ts-expect-error 成功信封必须携带有效载荷
    expectTypeOf<{ outcome: 'succeeded', value: undefined }>().toMatchTypeOf<ParseAttempt<KuaishouWorkId>>()
  })

  it('保留无首次 hostname 守卫的展开边界', async () => {
    const input = 'https://share.example.invalid/redirect'
    const value = { type: 'one_work', id: 'queryId', photoId: 'queryId', P: '快手' }
    getLongLink.mockResolvedValue('https://www.kuaishou.com/fw/photo/abc?photoId=queryId')

    expect(await GetKuaishouID(input)).toStrictEqual({ outcome: 'succeeded', value })
    expect(networksUrls).toStrictEqual([input])
    expect(getLongLink).toHaveBeenCalledTimes(1)
    expect(loggerDebug).toHaveBeenCalledTimes(1)
    expect(loggerDebug).toHaveBeenCalledWith(value)
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  const cases = [
    {
      name: 'a short-video link with a query string',
      longLink: 'https://www.kuaishou.com/short-video/3xabc123?authorId=1&streamSource=find',
      expected: { type: 'one_work', id: '3xabc123', photoId: '3xabc123', P: '快手' }
    },
    {
      name: 'a short-video link without a query string',
      longLink: 'https://www.kuaishou.com/short-video/3xdef456',
      expected: { type: 'one_work', id: '3xdef456', photoId: '3xdef456', P: '快手' }
    },
    {
      name: 'a resolved share link carrying photoId',
      longLink: 'https://www.kuaishou.com/fw/photo/abc?photoId=3xghi789&fid=1',
      expected: { type: 'one_work', id: '3xghi789', photoId: '3xghi789', P: '快手' }
    },
    {
      name: 'a photoId parameter placed last',
      longLink: 'https://www.kuaishou.com/fw/photo/abc?fid=1&photoId=3xjkl012',
      expected: { type: 'one_work', id: '3xjkl012', photoId: '3xjkl012', P: '快手' }
    }
  ]

  for (const { name, longLink, expected } of cases) {
    it(`extracts the work id from ${name}`, async () => {
      getLongLink.mockResolvedValue(longLink)

      expect(await GetKuaishouID('https://v.kuaishou.com/share')).toStrictEqual({ outcome: 'succeeded', value: expected })
      expect(getLongLink).toHaveBeenCalledTimes(1)
      expect(loggerDebug).toHaveBeenCalledWith(expected)
      expect(loggerWarn).not.toHaveBeenCalled()
    })
  }

  it('prefers the photoId parameter over the short-video path', async () => {
    getLongLink.mockResolvedValue('https://www.kuaishou.com/short-video/pathId?photoId=queryId')

    expect(await GetKuaishouID('https://v.kuaishou.com/share')).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_work', id: 'queryId', photoId: 'queryId', P: '快手' }
    })
  })

  it('空 photoId 不继续尝试 short-video 路径', async () => {
    const longLink = 'https://www.kuaishou.com/short-video/pathId?photoId=&fid=1'
    getLongLink.mockResolvedValue(longLink)

    expect(await GetKuaishouID('https://v.kuaishou.com/share')).toStrictEqual(unresolvedResult)
    expect(loggerWarn).toHaveBeenCalledWith(`[快手链接] 无法获取作品ID，无法识别的链接: ${longLink}`)
    expect(loggerDebug).toHaveBeenCalledWith(undefined)
  })

  it('short-video 继续保留问号前的尾斜杠与 hash', async () => {
    getLongLink.mockResolvedValue('https://www.kuaishou.com/short-video/pathId/#fragment?authorId=1')

    expect(await GetKuaishouID('https://v.kuaishou.com/share')).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'one_work', id: 'pathId/#fragment', photoId: 'pathId/#fragment', P: '快手' }
    })
  })

  it('展开请求失败继续 reject，不伪装成 unresolved', async () => {
    const error = new Error('network down')
    getLongLink.mockRejectedValue(error)

    await expect(GetKuaishouID('https://v.kuaishou.com/share')).rejects.toBe(error)
    expect(loggerWarn).not.toHaveBeenCalled()
    expect(loggerDebug).not.toHaveBeenCalled()
  })

  it('未解析理由保留原输入而不是展开后的地址', async () => {
    getLongLink.mockResolvedValue('https://www.kuaishou.com/unknown')

    expect(await GetKuaishouID('https://v.kuaishou.com/other')).toStrictEqual({
      outcome: 'unresolved',
      reason: '快手链接里取不到作品ID: https://v.kuaishou.com/other'
    })
    expect(loggerWarn).toHaveBeenCalledWith('[快手链接] 无法获取作品ID，无法识别的链接: https://www.kuaishou.com/unknown')
  })

  it('returns unresolved and warns for a link without any work id', async () => {
    getLongLink.mockResolvedValue('https://example.com/not-kuaishou')

    expect(await GetKuaishouID('https://v.kuaishou.com/share')).toStrictEqual(unresolvedResult)
    expect(loggerDebug).toHaveBeenCalledWith(undefined)
    expect(loggerDebug).toHaveBeenCalledTimes(1)
    // 日志要带平台前缀和长链：这条 warn 是「快手链接没解析出作品」唯一的排查线索
    expect(loggerWarn).toHaveBeenCalledWith('[快手链接] 无法获取作品ID，无法识别的链接: https://example.com/not-kuaishou')
  })

  it('returns unresolved and warns for an empty photoId parameter', async () => {
    const longLink = 'https://www.kuaishou.com/fw/photo/abc?photoId=&fid=1'
    getLongLink.mockResolvedValue(longLink)

    expect(await GetKuaishouID('https://v.kuaishou.com/share')).toStrictEqual(unresolvedResult)
    expect(loggerDebug).toHaveBeenCalledWith(undefined)
    expect(loggerDebug).toHaveBeenCalledTimes(1)
    expect(loggerWarn).toHaveBeenCalledWith(`[快手链接] 无法获取作品ID，无法识别的链接: ${longLink}`)
  })

  it('returns unresolved and warns when a photo link has no photoId parameter', async () => {
    const longLink = 'https://www.kuaishou.com/fw/photo/abc?fid=1'
    getLongLink.mockResolvedValue(longLink)

    expect(await GetKuaishouID('https://v.kuaishou.com/share')).toStrictEqual(unresolvedResult)
    expect(loggerDebug).toHaveBeenCalledWith(undefined)
    expect(loggerDebug).toHaveBeenCalledTimes(1)
    expect(loggerWarn).toHaveBeenCalledWith(`[快手链接] 无法获取作品ID，无法识别的链接: ${longLink}`)
  })
})
