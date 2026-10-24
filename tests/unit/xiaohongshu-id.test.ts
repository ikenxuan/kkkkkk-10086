import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { XiaohongshuNoteId } from '@/module/platform/xiaohongshu/types'
import type { ParseAttempt } from '@/module/utils/parse/parse-outcome'
import { isParseUnresolved } from '@/module/utils/parse/parse-outcome'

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
  it('入口只包一层状态信封并保留原载荷类型', () => {
    expectTypeOf<ReturnType<typeof getXiaohongshuID>>().toEqualTypeOf<Promise<ParseAttempt<XiaohongshuNoteId>>>()
    // @ts-expect-error 成功信封必须携带有效载荷
    expectTypeOf<{ outcome: 'succeeded', value: undefined }>().toMatchTypeOf<ParseAttempt<XiaohongshuNoteId>>()
    // @ts-expect-error 原始笔记 ID 不能替代状态信封
    expectTypeOf<XiaohongshuNoteId>().toMatchTypeOf<Awaited<ReturnType<typeof getXiaohongshuID>>>()
  })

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

      expect(await getXiaohongshuID('https://xhslink.com/share')).toStrictEqual({ outcome: 'succeeded', value: expected })
      expect(axiosGet).toHaveBeenCalledTimes(1)
      expect(axiosGet).toHaveBeenCalledWith('https://xhslink.com/share', {
        maxRedirects: 5,
        headers: { 'User-Agent': 'Apifox/1.0.0 (https://apifox.com)' }
      })
    })
  }

  it('falls back to the requested url when the response exposes no final url', async () => {
    respondWith(undefined)

    expect(await getXiaohongshuID('https://www.xiaohongshu.com/explore/mno345?xsec_token=TOKEN4')).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'note', note_id: 'mno345', xsec_token: 'TOKEN4' }
    })
  })

  it('returns unresolved with note id and input context when no note id can be extracted', async () => {
    respondWith('https://www.xiaohongshu.com/user/profile/abc')

    await expect(getXiaohongshuID('https://xhslink.com/share')).resolves.toStrictEqual({
      outcome: 'unresolved',
      reason: '无法从链接中提取小红书笔记ID；note_id=missing；input=https://xhslink.com/share；resolved=https://www.xiaohongshu.com/user/profile/abc'
    })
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

  it('请求失败继续 reject，不转换为 unresolved', async () => {
    const error = new Error('network down')
    axiosGet.mockRejectedValue(error)

    await expect(getXiaohongshuID('https://xhslink.com/share')).rejects.toBe(error)
    expect(axiosGet).toHaveBeenCalledTimes(1)
    expect(loggerDebug).not.toHaveBeenCalled()
  })

  it.each([
    {
      input: 'https://xhslink.cn/share?xsec_token=INPUT_TOKEN',
      resolved: 'https://www.xiaohongshu.com/404?redirectPath=https%3A%2F%2Fwww.xiaohongshu.com%2Fexplore%2Fabc123%3Fxsec_token%3DEFFECTIVE_TOKEN&xsec_token=FINAL_TOKEN',
      token: 'EFFECTIVE_TOKEN'
    },
    {
      input: 'https://xhslink.cn/share?xsec_token=INPUT_TOKEN',
      resolved: 'https://www.xiaohongshu.com/404?redirectPath=https%3A%2F%2Fwww.xiaohongshu.com%2Fexplore%2Fabc123&xsec_token=FINAL_TOKEN',
      token: 'FINAL_TOKEN'
    },
    {
      input: 'https://xhslink.com/share?xsec_token=INPUT_TOKEN',
      resolved: 'https://www.xiaohongshu.com/explore/abc123?xsec_token=FINAL_TOKEN',
      token: 'FINAL_TOKEN'
    },
    {
      input: 'https://xhslink.com/share?xsec_token=INPUT_TOKEN',
      resolved: 'https://www.xiaohongshu.com/explore/abc123',
      token: 'INPUT_TOKEN'
    },
    {
      input: 'https://xhslink.com/share',
      resolved: 'https://www.xiaohongshu.com/explore/abc123#xsec_token=HASH_TOKEN',
      token: 'HASH_TOKEN'
    }
  ])('保留展开链接、原输入与 hash 的 token 来源 $resolved', async ({ input, resolved, token }) => {
    respondWith(resolved)

    expect(await getXiaohongshuID(input, false)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'note', note_id: 'abc123', xsec_token: token }
    })
    expect(axiosGet).toHaveBeenCalledTimes(1)
    expect(loggerDebug).not.toHaveBeenCalled()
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
  it('首次 host 合法后仍读取展开结果，不新增重定向后守卫', async () => {
    respondWith('https://resolved.example.invalid/landing?target_note_id=abc123')

    expect(await getXiaohongshuID('https://xhslink.cn/share', false)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'note', note_id: 'abc123', xsec_token: undefined }
    })
    expect(axiosGet).toHaveBeenCalledTimes(1)
    expect(loggerDebug).not.toHaveBeenCalled()
  })

  // axios 跟随重定向，主机不对就不能发这一跳（SSRF）
  it.each([
    'http://127.0.0.1:8080/explore/abc123',
    'http://169.254.169.254/latest/meta-data',
    'https://evil-xiaohongshu.com/explore/abc123',
    'https://evilxiaohongshu.com/explore/abc123',
    'https://xhslink.com.evil.example/share',
    'https://xhslink.cn.evil.invalid/share',
    'https://xiaohongshu.com.evil.invalid/explore/abc123',
    'https://xiaohongshu.com@127.0.0.1/explore/abc123',
    'https://user:xhslink.com@evil.invalid/share',
    'xiaohongshu.com/explore/abc123',
    'https://example.com/?target_note_id=abc123',
    'not a url'
  ])('does not request %s', async url => {
    const result = await getXiaohongshuID(url)

    expect(axiosGet).not.toHaveBeenCalled()
    expect(isParseUnresolved(result)).toBe(true)
    expect(result).toStrictEqual({ outcome: 'unresolved', reason: expect.any(String) })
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
    'https://XHSLINK.COM/share',
    'https://Sub.XIAOHONGSHU.COM/share',
    'https://user:{{PASSWORD_0gg6jkfp}}@xhslink.cn/o/abc'
  ])('still expands %s', async url => {
    respondWith('https://www.xiaohongshu.com/explore/stu901')

    expect(await getXiaohongshuID(url, false)).toStrictEqual({
      outcome: 'succeeded',
      value: { type: 'note', note_id: 'stu901', xsec_token: undefined }
    })
    expect(axiosGet).toHaveBeenCalledTimes(1)
  })
})
