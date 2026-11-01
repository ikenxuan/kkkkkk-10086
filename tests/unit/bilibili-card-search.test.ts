import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * B站卡片标题搜索：归一化、wbi 签名、搜索、匹配、限频、缓存。
 *
 * 网络、签名、db、logger、600ms 空结果间隔全部替身，不碰真网络。每例 `vi.resetModules()` 后
 * 重新 import，让模块级 `lastSearchAt` 归零；`Date.now` 用假时钟推着走。
 */
const h = vi.hoisted(() => ({
  cookie: 'SESSDATA=<fixture>',
  timeout: 15000,
  now: 1_700_000_000_000,
  networks: [] as Array<{ url: string, options: Record<string, unknown> }>,
  sign: vi.fn(async (_url: string, _cookie: string): Promise<string> => '&wts=1&w_rid=fixture'),
  getData: vi.fn(async (): Promise<unknown> => ({ code: 0, message: 'OK', data: { result: [] } })),
  getAmagiClient: vi.fn(() => ({})),
  getBilibiliDB: vi.fn(),
  db: { getCardTitleCache: vi.fn(), putCardTitleCache: vi.fn() },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn() }
}))

// 风控判定要用真的 toAxiosError，替身只换掉会发请求的 Networks
vi.mock('../../src/module/utils/Network/index', async () => ({
  toAxiosError: (await import('../../src/module/utils/Network/errors')).toAxiosError,
  Networks: class {
    constructor (options: Record<string, unknown>) {
      h.networks.push({ url: String(options.url ?? ''), options })
    }

    async getData (): Promise<unknown> {
      return await h.getData()
    }
  }
}))

vi.mock('../../src/module/platform/bilibili/gen-params', () => ({
  getWbiSign: () => h.sign
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  getAmagiClient: h.getAmagiClient,
  buildAmagiRequestConfig: () => ({ timeout: h.timeout })
}))

// 只给 `cookies.bilibili` 一个可变出口，别的键本模块不读
vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    cookies: { get bilibili (): string { return h.cookie } },
    request: { timeout: 15000 }
  }
}))

vi.mock('../../src/module/db/index', () => ({ getBilibiliDB: h.getBilibiliDB }))

vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: h.logger }))

vi.mock('node:timers/promises', () => ({ setTimeout: async (): Promise<void> => {} }))

type CardSearchModule = typeof import('../../src/module/platform/bilibili/parse/card-search')
type ResolveResult = Awaited<ReturnType<CardSearchModule['resolveCardTitle']>>
type CandidateResult = Extract<ResolveResult, { kind: 'candidates' }>

const loadCardSearch = async (): Promise<CardSearchModule> => {
  vi.resetModules()
  return await import('../../src/module/platform/bilibili/parse/card-search')
}

const asCandidates = (result: ResolveResult): CandidateResult => {
  if (result.kind !== 'candidates') throw new Error(`期望 candidates，实际 ${result.kind}`)
  return result
}

const searchItem = (bvid: string, title: string, author = '示例UP主'): Record<string, unknown> => ({ bvid, title, author })

const okResponse = (items: unknown[]): unknown => ({ code: 0, message: 'OK', data: { result: items } })

const makeAxiosError = (status: number): AxiosError => {
  const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders({ Cookie: 'SESSDATA=<fixture>' }) }
  return new AxiosError(
    `Request failed with status code ${status}`,
    'ERR_BAD_REQUEST',
    config,
    undefined,
    { status, statusText: '', headers: {}, config, data: {} }
  )
}

const stringifyArg = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

const loggedText = (): string =>
  [...h.logger.debug.mock.calls, ...h.logger.warn.mock.calls].flat().map(stringifyArg).join('\n')

beforeEach(() => {
  h.cookie = 'SESSDATA=<fixture>'
  h.timeout = 15000
  h.now = 1_700_000_000_000
  h.networks.length = 0
  h.sign.mockReset()
  h.sign.mockImplementation(async () => '&wts=1&w_rid=fixture')
  h.getAmagiClient.mockReset()
  h.getAmagiClient.mockImplementation(() => ({}))
  h.getData.mockReset()
  h.getData.mockImplementation(async () => okResponse([]))
  h.getBilibiliDB.mockReset()
  h.getBilibiliDB.mockImplementation(() => h.db)
  h.db.getCardTitleCache.mockReset()
  h.db.getCardTitleCache.mockImplementation(async () => undefined)
  h.db.putCardTitleCache.mockReset()
  h.db.putCardTitleCache.mockImplementation(async () => undefined)
  for (const fn of [h.logger.debug, h.logger.info, h.logger.warn, h.logger.error, h.logger.mark]) fn.mockClear()
  vi.spyOn(Date, 'now').mockImplementation(() => h.now)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('normalizeCardTitle', () => {
  it('S1 NFKC、小写、删标点与空白', async () => {
    const { normalizeCardTitle } = await loadCardSearch()

    expect(normalizeCardTitle('【示例】视频 标题！')).toBe('示例视频标题')
    expect(normalizeCardTitle('ＡＢＣ')).toBe('abc')
    expect(normalizeCardTitle('A&B')).toBe('ab')
  })

  it('S1b 尖括号里的字留着：＜上＞ 与 ＜下＞ 归一化后不相等', async () => {
    const { normalizeCardTitle } = await loadCardSearch()

    expect(normalizeCardTitle('＜上＞示例视频标题甲')).toBe('上示例视频标题甲')
    expect(normalizeCardTitle('＜上＞示例视频标题甲')).not.toBe(normalizeCardTitle('＜下＞示例视频标题甲'))
    expect(normalizeCardTitle('<上>示例视频标题甲')).not.toBe(normalizeCardTitle('<下>示例视频标题甲'))
  })
})

describe('resolveCardTitle', () => {
  it('S2 唯一相等 → matched，写缓存，签名先于请求（getAmagiClient 在 getData 之前）', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([
      searchItem('BV1xx411c7mD', '<em class="keyword">示例视频标题甲</em>'),
      searchItem('BV2xx411c7mE', '示例视频标题乙'),
      searchItem('BV3xx411c7mF', '无关视频标题丙')
    ]))

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'matched', bvid: 'BV1xx411c7mD' })
    expect(h.db.putCardTitleCache).toHaveBeenCalledTimes(1)
    expect(h.db.putCardTitleCache).toHaveBeenCalledWith('示例视频标题甲', 'BV1xx411c7mD')
    // 没调用时取 Infinity：取 -1 的话「没钉代理」也会比 getData 早
    const amagiOrder = h.getAmagiClient.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    const dataOrder = h.getData.mock.invocationCallOrder[0] ?? -1
    expect(amagiOrder).toBeLessThan(dataOrder)
  })

  it('S2b 只高亮了一部分的结果标题去掉 em 后仍与卡片标题相等', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([searchItem('BV1xx411c7mD', '<em class="keyword">示例</em>视频标题甲')]))

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'matched', bvid: 'BV1xx411c7mD' })
  })

  it('S2c 只差尖括号里的字（＜上＞/＜下＞）不算相等：给候选，不写缓存', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([searchItem('BV1xx411c7mD', '＜下＞示例视频标题甲')]))

    const result = asCandidates(await resolveCardTitle('＜上＞示例视频标题甲'))

    expect(result.items.map(item => item.bvid)).toEqual(['BV1xx411c7mD'])
    expect(h.db.putCardTitleCache).not.toHaveBeenCalled()
  })

  it('S2d 结果标题先去标签后解实体：&lt;b&gt; 解出的 <b> 留着，展示与比对都不丢字', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([searchItem('BV1xx411c7mD', 'a &lt;b&gt; c示例标题')]))

    const result = asCandidates(await resolveCardTitle('a c示例标题'))

    expect(result.items.map(item => item.title)).toEqual(['a <b> c示例标题'])
    expect(h.db.putCardTitleCache).not.toHaveBeenCalled()
  })

  it('S3 缓存命中不搜索、不计限频', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.db.getCardTitleCache.mockResolvedValueOnce('BV1xx411c7mD')

    const first = await resolveCardTitle('示例视频标题甲')

    expect(first).toEqual({ kind: 'matched', bvid: 'BV1xx411c7mD' })
    expect(h.networks).toHaveLength(0)
    expect(h.sign).not.toHaveBeenCalled()

    h.getData.mockResolvedValue(okResponse([searchItem('BV2xx411c7mE', '示例视频标题乙')]))
    const second = await resolveCardTitle('示例视频标题乙')

    expect(second).toEqual({ kind: 'matched', bvid: 'BV2xx411c7mE' })
    expect(h.networks).toHaveLength(1)
  })

  it('S4 多条相等 → 只列相等的那几条，不写缓存', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([
      searchItem('BV1xx411c7mD', '示例视频标题甲'),
      searchItem('BV2xx411c7mE', '<em class="keyword">示例视频标题甲</em>'),
      searchItem('BV3xx411c7mF', '无关视频标题丙')
    ]))

    const result = asCandidates(await resolveCardTitle('示例视频标题甲'))

    expect(result.items.map(item => item.bvid)).toEqual(['BV1xx411c7mD', 'BV2xx411c7mE'])
    expect(h.db.putCardTitleCache).not.toHaveBeenCalled()
  })

  it('S5 零条相等 → 列搜索前 5 条、原序', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse(
      ['D', 'E', 'F', 'G', 'H', 'J', 'K'].map((suffix, index) => searchItem(`BV1xx411c7m${suffix}`, `无关视频标题${index + 1}`))
    ))

    const result = asCandidates(await resolveCardTitle('示例视频标题甲'))

    expect(result.items.map(item => item.bvid)).toEqual(['BV1xx411c7mD', 'BV1xx411c7mE', 'BV1xx411c7mF', 'BV1xx411c7mG', 'BV1xx411c7mH'])
    expect(h.db.putCardTitleCache).not.toHaveBeenCalled()
  })

  it('S6 归一化后 3 个字的短标题照搜、只给候选', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([searchItem('BV1xx411c7mD', '示例甲')]))

    const result = asCandidates(await resolveCardTitle('示例甲'))

    expect(h.sign).toHaveBeenCalledTimes(1)
    expect(result.items.map(item => item.bvid)).toEqual(['BV1xx411c7mD'])
    expect(h.db.putCardTitleCache).not.toHaveBeenCalled()
  })

  it('S6a 短标题唯一相等排在第 7 条：提到候选第 1 位，候选仍只 5 条，不写缓存', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([
      ...['D', 'E', 'F', 'G', 'H', 'J'].map((suffix, index) => searchItem(`BV1xx411c7m${suffix}`, `无关视频标题${index + 1}`)),
      searchItem('BV1xx411c7mK', '<em class="keyword">示例甲</em>')
    ]))

    const result = asCandidates(await resolveCardTitle('示例甲'))

    expect(result.items.map(item => item.bvid)).toEqual(['BV1xx411c7mK', 'BV1xx411c7mD', 'BV1xx411c7mE', 'BV1xx411c7mF', 'BV1xx411c7mG'])
    expect(h.db.putCardTitleCache).not.toHaveBeenCalled()
  })

  it('S6c 归一化后恰好 4 个字、唯一相等 → matched', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([searchItem('BV1xx411c7mD', '示例标题'), searchItem('BV2xx411c7mE', '无关视频标题乙')]))

    const result = await resolveCardTitle('示例·标题')

    expect(result).toEqual({ kind: 'matched', bvid: 'BV1xx411c7mD' })
    expect(h.db.putCardTitleCache).toHaveBeenCalledWith('示例标题', 'BV1xx411c7mD')
  })

  it('S6b 泛标题不搜、不发请求，直接回 none', async () => {
    const { resolveCardTitle } = await loadCardSearch()

    const result = await resolveCardTitle('哔哩哔哩')

    expect(result).toEqual({ kind: 'none' })
    expect(h.sign).not.toHaveBeenCalled()
    expect(h.networks).toHaveLength(0)
  })

  it('S6d 几个泛标题词拼起来（哔哩哔哩视频）同样不搜，直接回 none', async () => {
    const { resolveCardTitle } = await loadCardSearch()

    const result = await resolveCardTitle('哔哩哔哩视频')

    expect(result).toEqual({ kind: 'none' })
    expect(h.sign).not.toHaveBeenCalled()
    expect(h.networks).toHaveLength(0)
  })

  it('S7 空结果重试一次后仍为空 → none', async () => {
    const { resolveCardTitle } = await loadCardSearch()

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'none' })
    expect(h.sign).toHaveBeenCalledTimes(2)
    expect(h.networks).toHaveLength(2)
  })

  it('S7b 第一次空、重试命中 → matched', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData
      .mockResolvedValueOnce(okResponse([]))
      .mockResolvedValueOnce(okResponse([searchItem('BV1xx411c7mD', '示例视频标题甲')]))

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'matched', bvid: 'BV1xx411c7mD' })
    expect(h.networks).toHaveLength(2)
  })

  it('S8 未配置 B站 ck → no-cookie，不发请求', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.cookie = ''

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'no-cookie' })
    expect(h.sign).not.toHaveBeenCalled()
    expect(h.networks).toHaveLength(0)
  })

  it('S9 两次搜索间隔 1999ms → throttled，满 2000ms 正常', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([searchItem('BV1xx411c7mD', '示例视频标题甲')]))

    const first = await resolveCardTitle('示例视频标题甲')
    expect(first).toEqual({ kind: 'matched', bvid: 'BV1xx411c7mD' })
    expect(h.networks).toHaveLength(1)

    h.now += 1999
    const second = await resolveCardTitle('示例视频标题乙')
    expect(second).toEqual({ kind: 'throttled' })
    expect(h.networks).toHaveLength(1)

    h.now += 1
    const third = await resolveCardTitle('示例视频标题乙')
    expect(third.kind).not.toBe('throttled')
    expect(h.networks).toHaveLength(2)
  })

  it('S9b 同一时刻并发两次 → 恰好一个 throttled，网络只发一次', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    let released = false
    const waiters: Array<() => void> = []
    h.getData.mockImplementation(async () => {
      if (!released) await new Promise<void>(resolve => { waiters.push(resolve) })
      return okResponse([searchItem('BV1xx411c7mD', '示例视频标题甲')])
    })
    const releaseAll = (): void => {
      released = true
      for (const resolve of waiters.splice(0)) resolve()
    }

    let secondSettled = false
    const first = resolveCardTitle('示例视频标题甲')
    const second = resolveCardTitle('示例视频标题乙').finally(() => { secondSettled = true })
    // 等条件不等固定时长：重置模块后首次动态 import 慢于 20ms，固定等待会让两个调用都晚于放行，闸门根本没被并发考到
    await vi.waitFor(() => {
      expect(waiters.length >= 1 && (secondSettled || waiters.length >= 2)).toBe(true)
    })
    releaseAll()

    const results = await Promise.all([first, second])

    expect(results.filter(item => item.kind === 'throttled')).toHaveLength(1)
    expect(h.networks).toHaveLength(1)
  })

  it('S10 搜索那一跳 412 → risk，不重试', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockRejectedValue(makeAxiosError(412))

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'risk' })
    expect(h.networks).toHaveLength(1)
  })

  it('S10 响应 code -412 → risk，不重试', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue({ code: -412, message: '请求被拦截', data: null })

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'risk' })
    expect(h.networks).toHaveLength(1)
  })

  it('S10 响应 code -352 → risk，不重试', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue({ code: -352, message: '请求被拦截', data: null })

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'risk' })
    expect(h.networks).toHaveLength(1)
  })

  it('S10 code 0 但 data 里只有 v_voucher → risk，不按空结果重试', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue({ code: 0, message: 'OK', data: { v_voucher: 'voucher-fixture' } })

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'risk' })
    expect(h.networks).toHaveLength(1)
  })

  it('S10 签名那一跳 412 → risk，不发搜索请求', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.sign.mockRejectedValueOnce(makeAxiosError(412))

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'risk' })
    expect(h.networks).toHaveLength(0)
  })

  it('S10 普通异常 → failed 且 warn 一次', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockRejectedValue(new Error('搜索炸了'))

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'failed' })
    expect(h.logger.warn).toHaveBeenCalledTimes(1)
    expect(h.networks).toHaveLength(1)
  })

  it('S10 普通对象不是真 AxiosError：同一判定得 failed（fixture 必须真）', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockRejectedValue({ response: { status: 412 } })

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'failed' })
  })

  it('S10b 签名超时 → failed，不发搜索请求，warn 一次', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.timeout = 20
    h.sign.mockImplementation(() => new Promise<string>(() => {}))

    const result = await resolveCardTitle('示例视频标题甲')

    expect(result).toEqual({ kind: 'failed' })
    expect(h.networks).toHaveLength(0)
    expect(h.logger.warn).toHaveBeenCalledTimes(1)
  })

  it('S10c 两跳的 AxiosError 都不把 error 对象与 Cookie 交给日志', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    const signError = makeAxiosError(500)
    const dataError = makeAxiosError(500)

    h.sign.mockRejectedValueOnce(signError)
    const first = await resolveCardTitle('示例视频标题甲')
    expect(first).toEqual({ kind: 'failed' })

    h.now += 3000
    h.getData.mockRejectedValueOnce(dataError)
    const second = await resolveCardTitle('示例视频标题乙')
    expect(second).toEqual({ kind: 'failed' })

    const args = [...h.logger.debug.mock.calls, ...h.logger.warn.mock.calls].flat()
    expect(loggedText()).not.toContain('Cookie')
    expect(loggedText()).not.toContain('SESSDATA')
    expect(args).not.toContain(signError)
    expect(args).not.toContain(dataError)
  })

  it('S11 缓存读写失败不挡搜索', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    // db 全程不可用：开缓存句柄失败只 warn 一条，读、写都跳过，搜索照常
    h.getBilibiliDB.mockImplementation(() => { throw new Error('db 起不来') })
    h.getData.mockResolvedValue(okResponse([searchItem('BV1xx411c7mD', '示例视频标题甲')]))

    const first = await resolveCardTitle('示例视频标题甲')

    expect(first).toEqual({ kind: 'matched', bvid: 'BV1xx411c7mD' })
    expect(h.logger.warn).toHaveBeenCalledTimes(1)
    expect(h.db.putCardTitleCache).not.toHaveBeenCalled()

    // 只有读失败：warn 一条，写入照常
    h.logger.warn.mockClear()
    h.getBilibiliDB.mockImplementation(() => h.db)
    h.db.getCardTitleCache.mockRejectedValue(new Error('读缓存炸了'))
    h.getData.mockResolvedValue(okResponse([searchItem('BV2xx411c7mE', '示例视频标题乙')]))
    h.now += 3000

    const second = await resolveCardTitle('示例视频标题乙')

    expect(second).toEqual({ kind: 'matched', bvid: 'BV2xx411c7mE' })
    expect(h.logger.warn).toHaveBeenCalledTimes(1)
    expect(h.db.putCardTitleCache).toHaveBeenCalledWith('示例视频标题乙', 'BV2xx411c7mE')
  })

  it('S12 搜索请求的 query 编码、键序与签名串逐字一致（不删 ck 之外的东西）', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([searchItem('BV1xx411c7mD', '示例 视频标题甲')]))

    const result = await resolveCardTitle("示例 视频(标题)甲!'*")

    expect(result).toEqual({ kind: 'matched', bvid: 'BV1xx411c7mD' })
    const signUrl = h.sign.mock.calls[0]?.[0] ?? ''
    const signCookie = h.sign.mock.calls[0]?.[1]
    const expectedQuery = `keyword=${encodeURIComponent('示例 视频标题甲')}&page=1&search_type=video`

    expect(signUrl.slice(signUrl.indexOf('?') + 1)).toBe(expectedQuery)
    expect(signCookie).toBe('SESSDATA=<fixture>')
    expect(h.networks[0]?.url).toBe(`${signUrl}&wts=1&w_rid=fixture`)
    expect(signUrl).toContain('%20')
    expect(signUrl).not.toContain('+')
    for (const char of ['(', ')', '!', "'", '*']) expect(signUrl).not.toContain(char)
    expect(h.networks[0]?.options.headers).toEqual({
      Referer: 'https://www.bilibili.com/',
      Cookie: 'SESSDATA=<fixture>'
    })
    expect(h.networks[0]?.options.maxRetries).toBe(0)
    expect(h.networks[0]?.options.timeout).toBe(h.timeout)
  })

  it('S12b ~ 不被编码（URLSearchParams 会编成 %7E）', async () => {
    const { resolveCardTitle } = await loadCardSearch()

    await resolveCardTitle('a~b')

    expect(h.sign.mock.calls[0]?.[0]).toContain('keyword=a~b&page=1&search_type=video')
  })

  it('S12c 孤立代理项 → failed 不抛，不发请求', async () => {
    const { resolveCardTitle } = await loadCardSearch()

    const result = await resolveCardTitle('示例视频标题甲\uD83D')

    expect(result).toEqual({ kind: 'failed' })
    expect(h.sign).not.toHaveBeenCalled()
    expect(h.networks).toHaveLength(0)
    expect(h.logger.warn).toHaveBeenCalledTimes(1)
  })

  it('S13 非法 bvid 与缺字段的条目被丢掉', async () => {
    const { resolveCardTitle } = await loadCardSearch()
    h.getData.mockResolvedValue(okResponse([
      searchItem('BV1xx411c7mD', '无关视频标题一'),
      searchItem('av123', '无关视频标题二'),
      { title: '无关视频标题三', author: '示例UP主' },
      searchItem('BV2xx411c7mE', '无关视频标题四'),
      searchItem('BV3xx411c7mF', '无关视频标题五')
    ]))

    const result = asCandidates(await resolveCardTitle('示例视频标题甲'))

    expect(result.items.map(item => item.bvid)).toEqual(['BV1xx411c7mD', 'BV2xx411c7mE', 'BV3xx411c7mF'])
  })
})
