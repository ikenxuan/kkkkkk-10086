import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isParseUnresolved, parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'

const axiosGet = vi.hoisted(() => vi.fn())

vi.mock('axios', () => ({
  default: { get: axiosGet }
}))

const loggerDebug = vi.fn()

globalThis.logger = {
  debug: loggerDebug,
  warn: vi.fn()
} as unknown as typeof logger

const { getXiaohongshuID } = await import('../../src/module/platform/xiaohongshu/getid')

/** 模拟 axios 跟随重定向后的最终地址 */
const respondWith = (responseUrl?: string): void => {
  axiosGet.mockResolvedValue(responseUrl === undefined
    ? {}
    : { request: { res: { responseUrl } } })
}

beforeEach(() => {
  axiosGet.mockReset()
  loggerDebug.mockClear()
})

describe('getXiaohongshuID', () => {
  const cases = [
    {
      name: 'an explore link with a lowercase token',
      responseUrl: 'https://www.xiaohongshu.com/explore/abc123?xsec_token=TOKEN1&xsec_source=pc',
      expected: { type: 'note', note_id: 'abc123', xsec_token: 'TOKEN1' }
    },
    {
      name: 'a discovery item link with an uppercase token',
      responseUrl: 'https://www.xiaohongshu.com/discovery/item/def456?XSEC_TOKEN=TOKEN2',
      expected: { type: 'note', note_id: 'def456', xsec_token: 'TOKEN2' }
    },
    {
      name: 'an explore link without any token',
      responseUrl: 'https://www.xiaohongshu.com/explore/ghi789',
      expected: { type: 'note', note_id: 'ghi789', xsec_token: undefined }
    },
    {
      name: 'a 404 page carrying an encoded redirectPath',
      responseUrl: 'https://www.xiaohongshu.com/404?redirectPath=https%3A%2F%2Fwww.xiaohongshu.com%2Fexplore%2Fjkl012%3Fxsec_token%3DTOKEN3',
      expected: { type: 'note', note_id: 'jkl012', xsec_token: 'TOKEN3' }
    }
  ]

  for (const { name, responseUrl, expected } of cases) {
    it(`extracts the note id from ${name}`, async () => {
      respondWith(responseUrl)

      expect(await getXiaohongshuID('https://xhslink.com/share')).toEqual(parseSucceeded(expected))
    })
  }

  it('falls back to the requested url when the response exposes no final url', async () => {
    respondWith(undefined)

    expect(await getXiaohongshuID('https://www.xiaohongshu.com/explore/mno345?xsec_token=TOKEN4')).toEqual(parseSucceeded({
      type: 'note',
      note_id: 'mno345',
      xsec_token: 'TOKEN4'
    }))
  })

  it('returns unresolved with note id and input context when no note id can be extracted', async () => {
    respondWith('https://www.xiaohongshu.com/user/profile/abc')

    await expect(getXiaohongshuID('https://xhslink.com/share')).resolves.toEqual(parseUnresolved(
      '无法从链接中提取小红书笔记ID；note_id=missing；input=https://xhslink.com/share；resolved=https://www.xiaohongshu.com/user/profile/abc'
    ))
  })

  it('redacts tokens from unresolved input and redirect context', async () => {
    respondWith('https://www.xiaohongshu.com/user/profile/abc?xsec_token=REDIRECT_SECRET&xsec_source=pc')

    const result = await getXiaohongshuID('https://xhslink.com/share?xsec_token=INPUT_SECRET')

    expect(isParseUnresolved(result)).toBe(true)
    if (!isParseUnresolved(result)) throw new Error('expected unresolved result')
    expect(result.reason).toContain('note_id=missing')
    expect(result.reason).toContain('https://xhslink.com/share')
    expect(result.reason).toContain('https://www.xiaohongshu.com/user/profile/abc')
    expect(result.reason).not.toContain('INPUT_SECRET')
    expect(result.reason).not.toContain('REDIRECT_SECRET')
    expect(result.reason).not.toContain('xsec_token')
  })

  it('logs the parsed result unless logging is disabled', async () => {
    respondWith('https://www.xiaohongshu.com/explore/pqr678')

    await getXiaohongshuID('https://xhslink.com/share')
    expect(loggerDebug).toHaveBeenCalledTimes(1)

    await getXiaohongshuID('https://xhslink.com/share', false)
    expect(loggerDebug).toHaveBeenCalledTimes(1)
  })
})

describe('getXiaohongshuID host guard', () => {
  // axios 跟随重定向，主机不对就不能发这一跳（SSRF）
  it.each([
    'http://127.0.0.1:8080/explore/abc123',
    'http://169.254.169.254/latest/meta-data',
    'https://evil-xiaohongshu.com/explore/abc123',
    'https://xhslink.com.evil.example/share',
    'https://example.com/?target_note_id=abc123',
    'not a url'
  ])('does not request %s', async url => {
    const result = await getXiaohongshuID(url)

    expect(axiosGet).not.toHaveBeenCalled()
    expect(isParseUnresolved(result)).toBe(true)
  })

  it('keeps tokens out of the rejection reason', async () => {
    const result = await getXiaohongshuID('http://127.0.0.1/explore/abc?xsec_token=GUARD_SECRET')

    if (!isParseUnresolved(result)) throw new Error('expected unresolved result')
    expect(result.reason).toContain('http://127.0.0.1/explore/abc')
    expect(result.reason).not.toContain('GUARD_SECRET')
  })

  it.each([
    'https://xhslink.com/share',
    'https://xhslink.cn/o/abc',
    'https://www.xiaohongshu.com/explore/abc123',
    'https://XHSLINK.COM/share'
  ])('still expands %s', async url => {
    respondWith('https://www.xiaohongshu.com/explore/stu901')

    await getXiaohongshuID(url, false)

    expect(axiosGet).toHaveBeenCalledTimes(1)
  })
})
