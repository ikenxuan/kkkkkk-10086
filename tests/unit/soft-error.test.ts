import { describe, expect, it, vi } from 'vitest'

import type { AmagiError as AmagiErrorContract } from '@ikenxuan/amagi'
import {
  AmagiError,
  SOFT_ERROR_CODES,
  isSoftFailure,
  readAmagiFailureCode,
  softFetch
} from '../../src/module/utils/amagi/soft-error'
import type { AmagiFailureEnvelope } from '../../src/module/utils/amagi/soft-error'
import { RequestTimeoutError } from '../../src/module/utils/Network/request-guard'

/** amagi 抛出来的失败对象形状：`Object.assign(new Error(...), { code, data, amagiError })` */
const amagiThrown = (code: number) => Object.assign(new Error('获取响应数据失败！'), {
  code,
  data: { code, message: 'UP主已关闭评论区', data: null },
  amagiError: { errorDescription: '获取响应数据失败！', requestType: 'comments' }
})

/** amagi 返回的失败 Result：`createErrorResponse(amagiError, message, rawData.code, rawData)` */
const amagiFailureResult = (code: number) => ({
  success: false as const,
  error: { errorDescription: '获取响应数据失败！' },
  message: 'B站数据获取失败',
  code,
  data: { code, message: 'UP主已关闭评论区', data: null }
})

/**
 * amagi v7 的失败信封：平台业务码挪进了 `error.platform.code`，顶层只剩 success / error / message / meta。
 * @param code 平台业务码
 * @param message 平台原文
 * @param classification amagi 自己判出来的大类与字符串码
 * @param raw 原始响应体。v7 只在 `createClient({ debug: true })` 且确实收到响应时才填它
 */
const amagiEnvelope = (
  code: number,
  message: string,
  classification: { kind: AmagiErrorContract['kind'], code: AmagiErrorContract['code'] },
  raw?: unknown
): AmagiFailureEnvelope => ({
  success: false,
  error: {
    kind: classification.kind,
    code: classification.code,
    message,
    retryable: false,
    platform: { code },
    raw
  },
  message,
  meta: { platform: 'bilibili', endpoint: 'comments', requestId: 'req-soft', attempts: 1 }
})

describe('SOFT_ERROR_CODES', () => {
  it('only whitelists the two provable bilibili comment-refusal codes', () => {
    expect(SOFT_ERROR_CODES.bilibili).toEqual([12061, 12002])
  })

  it('keeps the other three platforms empty because no first-hand code table exists', () => {
    // v7 的 `error.platform.code` 四个平台都透传了，但抖音 / 快手 / 小红书没有能划出
    // 「哪些码属于正常业务拒绝」的一手依据，猜一个放进白名单等于把真故障吞成静默无反应。
    expect(SOFT_ERROR_CODES.douyin).toEqual([])
    expect(SOFT_ERROR_CODES.kuaishou).toEqual([])
    expect(SOFT_ERROR_CODES.xiaohongshu).toEqual([])
  })

  it('never whitelists the generic amagi failure code 500', () => {
    for (const codes of Object.values(SOFT_ERROR_CODES)) {
      expect(codes).not.toContain(500)
    }
  })
})

describe('readAmagiFailureCode', () => {
  it('reads the top level code first', () => {
    expect(readAmagiFailureCode(amagiFailureResult(12061))).toBe(12061)
  })

  it('reads the v7 error.platform.code when the envelope never went through the wrapper', () => {
    // 没经过 `wrapAmagiClient` 的裸 v7 信封顶层没有 code，业务码只在这里
    expect(readAmagiFailureCode({ error: { kind: 'risk', code: 'RISK_CONTROL', platform: { code: -352 } } })).toBe(-352)
  })

  it('falls back to error.code then rawError.code', () => {
    expect(readAmagiFailureCode({ error: { code: -352 } })).toBe(-352)
    expect(readAmagiFailureCode({ rawError: { code: -111 } })).toBe(-111)
  })

  it('normalizes the string literal codes from amagi enums', () => {
    expect(readAmagiFailureCode({ code: '-111' })).toBe(-111)
  })

  it('returns undefined for a non-numeric code', () => {
    expect(readAmagiFailureCode({ code: 'INVALID_COOKIE' })).toBeUndefined()
    expect(readAmagiFailureCode(new RequestTimeoutError(10))).toBeUndefined()
    expect(readAmagiFailureCode(undefined)).toBeUndefined()
    expect(readAmagiFailureCode('boom')).toBeUndefined()
  })
})

describe('softFetch', () => {
  it('returns the value untouched on success', async () => {
    const fn = vi.fn().mockResolvedValue({ success: true, data: { ok: true } })

    expect(await softFetch(fn, SOFT_ERROR_CODES.bilibili)).toEqual({ success: true, data: { ok: true } })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('turns a whitelisted thrown code into a Result instead of throwing', async () => {
    const result = await softFetch(async () => { throw amagiThrown(12061) }, SOFT_ERROR_CODES.bilibili)

    expect(result).toMatchObject({
      success: false,
      code: 12061,
      soft: true,
      data: { code: 12061 }
    })
  })

  it('softens 12002 as well', async () => {
    const result = await softFetch(async () => { throw amagiThrown(12002) }, SOFT_ERROR_CODES.bilibili)

    expect(result).toMatchObject({ success: false, code: 12002, soft: true })
  })

  it('rethrows a code that is not whitelisted', async () => {
    const error = amagiThrown(12009)

    await expect(softFetch(async () => { throw error }, SOFT_ERROR_CODES.bilibili)).rejects.toBe(error)
  })

  it('rethrows an AmagiError whose code is not whitelisted, unchanged', async () => {
    const error = new AmagiError(
      amagiEnvelope(-352, '风控校验失败', { kind: 'risk', code: 'RISK_CONTROL' }, { v_voucher: 'v' })
    )

    await expect(softFetch(async () => { throw error }, SOFT_ERROR_CODES.bilibili)).rejects.toBe(error)
  })

  it('softens an AmagiError whose code is whitelisted', async () => {
    const error = new AmagiError(
      amagiEnvelope(12061, 'UP主已关闭评论区', { kind: 'unavailable', code: 'PLATFORM_ERROR' }, { replies: null })
    )

    const result = await softFetch(async () => { throw error }, SOFT_ERROR_CODES.bilibili)

    expect(result).toMatchObject({
      success: false,
      code: 12061,
      // 对齐 amagi 信封的 `message`（也就是平台原文），不是 `Error.message` 上那串带端点与 requestId 的描述
      message: 'UP主已关闭评论区',
      data: { replies: null },
      soft: true
    })
  })

  it('never swallows a RequestGuard timeout, so its identity survives for the retry logic', async () => {
    const timeout = new RequestTimeoutError(10)

    await expect(softFetch(async () => { throw timeout }, SOFT_ERROR_CODES.bilibili)).rejects.toBe(timeout)
  })

  it('never softens anything when the whitelist is empty', async () => {
    const error = amagiThrown(12061)

    await expect(softFetch(async () => { throw error }, SOFT_ERROR_CODES.kuaishou)).rejects.toBe(error)
  })
})

describe('isSoftFailure', () => {
  it('recognizes a whitelisted failure Result that amagi returned rather than threw', async () => {
    // amagi 表达业务拒绝的主要方式是**返回**失败 Result，softFetch 只软化抛出来的那一半，
    // 剩下这一半由调用点用这个判据识别
    expect(isSoftFailure(amagiFailureResult(12061), SOFT_ERROR_CODES.bilibili)).toBe(true)
    expect(isSoftFailure(amagiFailureResult(12002), SOFT_ERROR_CODES.bilibili)).toBe(true)
  })

  it('rejects a failure whose code is not whitelisted', () => {
    expect(isSoftFailure(amagiFailureResult(-352), SOFT_ERROR_CODES.bilibili)).toBe(false)
    expect(isSoftFailure(amagiFailureResult(500), SOFT_ERROR_CODES.bilibili)).toBe(false)
  })

  it('rejects a successful Result even when its data carries a whitelisted code', () => {
    expect(isSoftFailure({ success: true, code: 200, data: { code: 12061 } }, SOFT_ERROR_CODES.bilibili)).toBe(false)
  })

  it('rejects non-Result values', () => {
    expect(isSoftFailure(undefined, SOFT_ERROR_CODES.bilibili)).toBe(false)
    expect(isSoftFailure({ code: 12061 }, SOFT_ERROR_CODES.bilibili)).toBe(false)
  })

  it('recognizes the SoftFailureResult that softFetch produces', async () => {
    const result = await softFetch(async () => { throw amagiThrown(12061) }, SOFT_ERROR_CODES.bilibili)

    expect(isSoftFailure(result, SOFT_ERROR_CODES.bilibili)).toBe(true)
  })
})
