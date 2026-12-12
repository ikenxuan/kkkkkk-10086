/**
 * 错误卡片的「解析库错误诊断」块。
 *
 * 数据侧钉白名单：卡片直接发回群里，`meta.trace` 的每条 URL 都带签名参数，`issues[].received`
 * 可能就是 cookie 本身，这两样漏进 `collectAmagiDetail` 的输出就等于发到群里。
 * 模板侧钉「同一句话不印两遍」：amagi 在场时标题下的 name: message 让位给块内的 reason，
 * 响应体原文与接口地址只出现在块内。
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

import type { AmagiError as AmagiErrorContract } from '@ikenxuan/amagi'
import { createElement, type ComponentType } from 'react'
import { prerender } from 'react-dom/static'
import { describe, expect, it, vi } from 'vitest'

import type { PosterContext } from '../../ktr/template/types/ctx'

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginPath: 'E:\\Yunzai\\plugins\\kkkkkk-10086', pluginName: 'kkkkkk-10086', version: 'test' }
}))

vi.mock('../../src/module/platform/bilibili/risk-voucher', () => ({ readRiskVoucher: vi.fn(() => undefined) }))

const { collectAmagiDetail, collectApiDiagnostics, collectRawBody } = await import('../../src/module/utils/ErrorHandler/diagnostics')
const { AmagiError } = await import('../../src/module/utils/amagi/soft-error')
const { readRiskVoucher } = await import('../../src/module/platform/bilibili/risk-voucher')

const SIGNED_URL = 'https://api.bilibili.com/x/web-interface/wbi/view?bvid=BV1&w_rid=3f9a0c1e7b2d4a6f&wts=1756132267'
const COOKIE_VALUE = 'SESSDATA=abcdef0123456789'
/** 内部错误的 message 夹着插件目录的绝对路径，与上面 mock 的 `Version.pluginPath` 对得上 */
const LEAKED_REASON = '读取 E:\\Yunzai\\plugins\\kkkkkk-10086\\lib\\module\\x.js 失败'

/**
 * 一个带 trace 与 received 的 v7 失败，两样都是不许上卡的东西。
 * @param overrides 覆盖契约里的字段
 * @returns 真的 `AmagiError` 实例
 */
const amagiFailure = (overrides: Partial<AmagiErrorContract> = {}) => new AmagiError({
  success: false,
  error: {
    kind: 'validation',
    code: 'PARAM_INVALID',
    message: '参数不合法',
    retryable: false,
    platform: { code: -400 },
    http: { status: 400, statusText: 'Bad Request' },
    issues: [
      { path: 'cookie', message: '格式不对', received: COOKIE_VALUE },
      { path: 'bvid', message: '缺失' }
    ],
    ...overrides
  },
  message: '参数不合法',
  meta: {
    platform: 'bilibili',
    endpoint: 'bilibili.videoInfo',
    requestId: 'req-1',
    attempts: 2,
    durationMs: 321,
    trace: [{ url: SIGNED_URL, method: 'GET', status: 400, durationMs: 120, reason: 'initial' }]
  }
})

describe('collectAmagiDetail', () => {
  it('从 AmagiError 实例取出白名单字段', () => {
    expect(collectAmagiDetail(amagiFailure())).toEqual({
      platform: 'bilibili',
      kind: 'validation',
      code: 'PARAM_INVALID',
      reason: '参数不合法',
      fromPlatform: false,
      retryable: false,
      platformCode: '-400',
      httpStatus: 400,
      requestId: 'req-1',
      attempts: 2,
      durationMs: 321,
      issues: [
        { path: 'cookie', message: '格式不对' },
        { path: 'bvid', message: '缺失' }
      ],
      endpoint: 'bilibili.videoInfo'
    })
  })

  it('输出里任何位置都没有 trace 的 URL', () => {
    const text = JSON.stringify(collectAmagiDetail(amagiFailure()))

    expect(text).not.toContain('w_rid')
    expect(text).not.toContain('api.bilibili.com')
    expect(text).not.toContain('trace')
  })

  it('issues 只剩 path 与 message，received 不上卡', () => {
    const issues = collectAmagiDetail(amagiFailure())?.issues ?? []

    for (const issue of issues) expect(Object.keys(issue).sort()).toEqual(['message', 'path'])
    expect(JSON.stringify(issues)).not.toContain(COOKIE_VALUE)
  })

  it('也认 Base.ts 拆好的记录（契约在 error、信封在 envelope）', () => {
    const error = amagiFailure()
    const detail = collectAmagiDetail({ code: error.code, message: error.message, data: error.data, error: error.rawError, envelope: error.envelope })

    expect(detail).toMatchObject({ kind: 'validation', code: 'PARAM_INVALID', requestId: 'req-1', attempts: 2 })
  })

  it('平台名取自信封 meta，不拿契约里的 platform 业务码对象', () => {
    const detail = collectAmagiDetail(amagiFailure({ platform: { code: 'douyin', message: 'x' } }))

    expect(detail?.platform).toBe('bilibili')
  })

  it('信封没带 meta 时没有平台，不填空串或占位', () => {
    // toFailureEnvelope 照传 result.meta，残缺形状下信封就是没有 meta
    const { rawError } = amagiFailure()
    const detail = collectAmagiDetail(new AmagiError({ success: false, error: rawError, message: rawError.message }))

    expect(detail).toBeDefined()
    expect(detail).toHaveProperty('platform', undefined)
    expect(collectAmagiDetail({ rawError, envelope: { meta: { platform: '' } } })?.platform).toBeUndefined()
  })

  it('信封没带 meta 时平台退回调用方给的值，有 meta 时仍以 meta 为准', () => {
    const { rawError } = amagiFailure()
    const withoutMeta = new AmagiError({ success: false, error: rawError, message: rawError.message })

    expect(collectAmagiDetail(withoutMeta, 'douyin')?.platform).toBe('douyin')
    expect(collectAmagiDetail(amagiFailure(), 'douyin')?.platform).toBe('bilibili')
  })

  it('reason 里的本机绝对路径先清洗再上卡', () => {
    expect(collectAmagiDetail(amagiFailure({ message: LEAKED_REASON }))?.reason).toBe('读取 ./lib/module/x.js 失败')
  })

  it('不是 amagi v7 失败时返回 undefined', () => {
    expect(collectAmagiDetail(new Error('boom'))).toBeUndefined()
    expect(collectAmagiDetail(undefined)).toBeUndefined()
    expect(collectAmagiDetail('not a record')).toBeUndefined()
    // v6 残缺形状：只有 responseCode / requestUrl，没有 kind / code / retryable
    expect(collectAmagiDetail({ code: -412, rawError: { responseCode: -412, requestUrl: 'https://x' } })).toBeUndefined()
  })

  it('认不出的 kind 返回 undefined，免得模板查处置表时整张卡崩掉', () => {
    expect(collectAmagiDetail({ rawError: { kind: 'antibot', code: 'ANTIBOT_PAGE', message: 'x', retryable: false } })).toBeUndefined()
  })

  it('缺失与非有限数字的格子留空，不印 NaN', () => {
    const detail = collectAmagiDetail({ rawError: { kind: 'unknown', code: 'UNKNOWN_ERROR', message: '', retryable: false }, envelope: { meta: { attempts: Number.NaN } } })

    expect(detail).toMatchObject({ platform: undefined, reason: '', platformCode: undefined, httpStatus: undefined, requestId: undefined, attempts: undefined, durationMs: undefined, issues: [] })
  })
})

/** 和 tests/unit/template-mocks.test.ts 一样走文件 URL 动态加载，模板树不进 tsconfig.test.json */
const templateRoot = resolve(import.meta.dirname, '..', '..', 'ktr', 'template', 'other', 'handlerError')
const importTemplate = async (file: string): Promise<Record<string, unknown>> => await import(pathToFileURL(resolve(templateRoot, file)).href)

const renderCard = async (data: unknown, ctx: PosterContext = { scale: 1, theme: { mode: 'light' } }): Promise<string> => {
  const definition = (await importTemplate('index.tsx')).default as { component: ComponentType<{ data: unknown, ctx: unknown }> }
  const { prelude } = await prerender(createElement(definition.component, { data, ctx }))
  return await new Response(prelude).text()
}

const countOf = (haystack: string, needle: string) => haystack.split(needle).length - 1

describe.each(['light', 'dark'] as const)('handlerError 框架图标（%s）', (mode) => {
  it.each([
    ['JiuLi', '/image/jiuli-logo.gif', '/image/frame-logo.png', 'h-17 w-auto object-contain', 'w-auto h-19'],
    ['TRSS-Yunzai', '/image/frame-logo.png', '/image/jiuli-logo.gif', 'h-16 w-16 object-contain rounded-[14px]', 'w-auto h-18 rounded-[16px]'],
    ['Miao-Yunzai', '/image/frame-logo.png', '/image/jiuli-logo.gif', 'h-16 w-16 object-contain rounded-[14px]', 'w-auto h-18 rounded-[16px]']
  ])('%s 的正文版本网格和页脚使用同一图标及对应尺寸', async (poweredBy, logo, otherLogo, bodyClass, footerClass) => {
    const mocks = await importTemplate('mock.ts')
    const html = await renderCard(mocks.errorBusinessPlain, {
      scale: 1,
      theme: { mode },
      version: {
        plugin: 'yunzai-plugin',
        pluginName: 'kkk',
        pluginVersion: '2.39.3',
        poweredBy,
        frameworkVersion: '3.1.6',
        releaseType: 'Local'
      }
    })
    const images = html.match(/<img\b[^>]*>/g) ?? []
    const frameworkImages = images.filter(image => image.includes('alt="Framework"'))
    const pluginMarks = (html.match(/<svg\b[^>]*>/g) ?? []).filter(svg => svg.includes('viewBox="0 0 230 221"'))

    expect(frameworkImages).toHaveLength(1)
    expect(frameworkImages[0]).toContain(`src="${logo}"`)
    expect(frameworkImages[0]).toContain(`class="${bodyClass}"`)
    expect(pluginMarks).toHaveLength(3)
    expect(pluginMarks.filter(svg => svg.includes('class="h-16 w-auto"'))).toHaveLength(1)
    expect(pluginMarks.filter(svg => svg.includes('class="w-auto h-18"'))).toHaveLength(2)
    expect(images.some(image => image.includes(`src="${logo}"`) && image.includes(`class="${footerClass}"`))).toBe(true)
    expect(html).not.toContain(otherLogo)
    expect(html).toContain('>Power By</span>')
  })

  it('没有版本上下文时保留正文旧图标，关闭品牌页脚', async () => {
    const mocks = await importTemplate('mock.ts')
    const html = await renderCard(mocks.errorBusinessPlain, { scale: 1, theme: { mode } })
    const images = html.match(/<img\b[^>]*>/g) ?? []

    expect(images.filter(image => image.includes('src="/image/frame-logo.png"'))).toHaveLength(1)
    expect(images.find(image => image.includes('alt="Framework"'))).toContain('class="h-16 w-16 object-contain rounded-[14px]"')
    expect(html).not.toContain('/image/jiuli-logo.gif')
    expect(html).not.toContain('Power By')
  })
})

describe('handlerError 模板的诊断块', () => {
  const SUMMARY_SENTINEL = '标题下那句摘要'

  it('amagi 在场：画诊断块，标题下不印 name: message，原文与接口地址只出现在块内', async () => {
    const mocks = await importTemplate('mock.ts')
    const base = mocks.errorAmagiDiagnosis as { error: Record<string, unknown> }
    const html = await renderCard({ ...base, error: { ...base.error, message: SUMMARY_SENTINEL } })

    expect(html).toContain('Amagi Diagnosis')
    expect(html).toContain('调用栈（结构化上下文见上）')
    expect(html).not.toContain(SUMMARY_SENTINEL)
    // 旧的「故障详情」列表与单独的 Response Body 一节都让位给块内
    expect(html).not.toContain('Failure Details')
    expect(html).not.toContain('Response Body')
    expect(countOf(html, '响应体原文')).toBe(1)
    expect(countOf(html, '接口地址')).toBe(1)
    // 有原文时那句是 amagi 的兜底句，标签必须叫「错误说明」
    expect(html).toContain('错误说明')
  })

  it('网格的平台格译成中文名，meta 缺失时用调用方的平台，两边都没有才整格不画', async () => {
    const mocks = await importTemplate('mock.ts')
    // 「平台」二字也出现在 chip 提示与「平台业务码」里，按格子的完整标签数
    const platformCell = '>平台</span>'

    const withPlatform = await renderCard(mocks.errorAmagiDiagnosis)
    expect(countOf(withPlatform, platformCell)).toBe(1)
    expect(withPlatform).toContain('>哔哩哔哩</span>')

    const withoutMeta = await renderCard(mocks.errorAmagiWithoutMeta)
    expect(countOf(withoutMeta, platformCell)).toBe(1)
    expect(withoutMeta).toContain('>抖音</span>')

    const base = mocks.errorAmagiWithoutMeta as { amagi: Record<string, unknown> }
    const withoutPlatform = await renderCard({ ...base, amagi: { ...base.amagi, platform: undefined } })
    expect(withoutPlatform).toContain('Amagi Diagnosis')
    expect(countOf(withoutPlatform, platformCell)).toBe(0)
    expect(withoutPlatform).not.toContain('>未知</span>')
  })

  it('真实失败的接口 / 接口地址 / 建议三项进 amagi 块，值与诊断行同源', async () => {
    const error = new AmagiError({
      success: false,
      error: { kind: 'rate_limit', code: 'RATE_LIMITED', message: '请求被拦截', retryable: true, platform: { code: -412 } },
      message: '请求被拦截',
      meta: { platform: 'bilibili', endpoint: 'bilibili.dynamicDetail', requestId: 'req-412', attempts: 1, durationMs: 10 }
    })
    // v7 契约不带 requestUrl，照 Base.ts 拆好的记录形状补上 v6 兼容键，三项才齐
    const failure = { code: error.code, message: error.message, data: error.data, error: { ...error.rawError, requestUrl: 'https://api.bilibili.com/x/polymer/web-dynamic/v1/detail?id=1' }, envelope: error.envelope }
    const diagnostics = collectApiDiagnostics('bilibili', undefined, failure)
    const amagi = collectAmagiDetail(failure, 'bilibili')
    const rows = ['接口', '接口地址', '建议'].map(label => diagnostics.find(item => item.label === label)?.value)

    for (const value of rows) expect(value).toBeTruthy()
    expect([amagi?.endpoint, amagi?.requestUrl, amagi?.advice]).toEqual(rows)

    const mocks = await importTemplate('mock.ts')
    const base = mocks.errorAmagiDiagnosis as { error: Record<string, unknown> }
    const html = await renderCard({ ...base, error: { ...base.error, diagnostics }, amagi })
    const block = html.slice(html.indexOf('Amagi Diagnosis'))
    for (const value of rows) {
      expect(countOf(html, String(value))).toBe(1)
      expect(block).toContain(String(value))
    }
  })

  it('卡片上的 reason 已清洗掉插件目录的绝对路径', async () => {
    const mocks = await importTemplate('mock.ts')
    const html = await renderCard({ ...(mocks.errorAmagiDiagnosis as object), amagi: collectAmagiDetail(amagiFailure({ message: LEAKED_REASON })) })

    expect(html).toContain('读取 ./lib/module/x.js 失败')
    expect(html).not.toContain('E:\\Yunzai')
  })

  it.each([
    ['errorAmagiPlatformMessage', '平台原文', '错误说明'],
    ['errorAmagiDiagnosis', '错误说明', '平台原文'],
    ['errorAmagiNetworkFailure', '错误说明', '平台原文'],
    // 没有响应体原文也不等于平台说过话：这张的 reason 是合成信封的兜底句
    ['errorAmagiWithoutMeta', '错误说明', '平台原文']
  ])('%s 的 reason 标签叫「%s」', async (name, shown, hidden) => {
    const mocks = await importTemplate('mock.ts')
    const html = await renderCard(mocks[name])

    expect(html).toContain(shown)
    expect(html).not.toContain(hidden)
  })

  it('amagi 不在场：标题下照旧印 name: message，故障详情与 Response Body 不退化', async () => {
    const mocks = await importTemplate('mock.ts')
    const base = mocks.errorVerificationWithDiagnostics as { error: Record<string, unknown> }
    const html = await renderCard({ ...base, error: { ...base.error, message: SUMMARY_SENTINEL, rawBody: '<html>拦截页</html>' } })

    expect(html).toContain(SUMMARY_SENTINEL)
    expect(html).not.toContain('Amagi Diagnosis')
    expect(html).toContain('Failure Details')
    expect(html).toContain('Response Body')
  })
})

/**
 * 按 amagi dist 的真实形状造一个失败，信封 meta 只带平台。
 * @param error amagi v7 的错误契约
 * @param platform 信封 `meta.platform`
 * @returns 真的 `AmagiError` 实例
 */
const failureOf = (error: AmagiErrorContract, platform: 'bilibili' | 'douyin') => new AmagiError({
  success: false,
  error,
  message: error.message,
  meta: { platform, requestId: 'req-src', attempts: 1, durationMs: 10 }
})

/** reason 从哪来的几条路：名字、fromPlatform 的期望值、失败对象 */
const REASON_SOURCES: Array<[string, boolean, InstanceType<typeof AmagiError>]> = [
  // fromVerdict：extractPlatformMessage 取到的那句同时进 message 与 platform.message；响应体是对象，collectRawBody 不收
  ['平台回了文案', true, failureOf({ kind: 'not_found', code: 'NOT_FOUND', message: '啥都木有', retryable: false, platform: { code: -404, message: '啥都木有' }, http: { status: 200 }, raw: { code: -404, message: '啥都木有', ttl: 1 } }, 'bilibili')],
  // 字符串响应体判成 ANTIBOT_PAGE，extractPlatformMessage 不认字符串，message 是 errorMessageFor 的兜底句
  ['有响应体原文、没有 platform.message', false, failureOf({ kind: 'risk', code: 'ANTIBOT_PAGE', message: '平台返回了反爬页面', retryable: true, http: { status: 403 }, raw: 'Blocked by ArgusSecurityPlugin Uifid Not Found' }, 'douyin')],
  // TransportError 没拿到响应：axios 没给 code 时连 platform 都没有
  ['网络失败、没有 platform 也没有 raw', false, failureOf({ kind: 'network', code: 'NETWORK_ERROR', message: '网络请求失败 [UNKNOWN]: socket hang up（已尝试 3 次）', retryable: true }, 'douyin')],
  // 超时带 errno 时 platform 只有 code、没有 message
  ['超时、platform 只有 errno', false, failureOf({ kind: 'timeout', code: 'TIMEOUT', message: '网络请求失败 [ECONNABORTED]: timeout of 10000ms exceeded（已尝试 3 次）', retryable: true, platform: { code: 'ECONNABORTED' } }, 'douyin')]
]

describe('reason 是不是平台原文', () => {
  it.each(REASON_SOURCES)('%s：fromPlatform 为 %s，reason 照抄契约的 message', (_name, fromPlatform, error) => {
    const detail = collectAmagiDetail(error)

    expect(detail?.fromPlatform).toBe(fromPlatform)
    expect(detail?.reason).toBe(error.rawError.message)
  })

  it.each(REASON_SOURCES)('%s：卡上的标签跟着 fromPlatform 走，不看有没有响应体原文', async (_name, fromPlatform, error) => {
    const mocks = await importTemplate('mock.ts')
    const base = mocks.errorAmagiDiagnosis as { error: Record<string, unknown> }
    const html = await renderCard({ ...base, error: { ...base.error, rawBody: collectRawBody(error) }, amagi: collectAmagiDetail(error) })

    expect(html).toContain(fromPlatform ? '平台原文' : '错误说明')
    expect(html).not.toContain(fromPlatform ? '错误说明' : '平台原文')
  })
})

/** token 是假值，只为让 collectRawBody 的脱敏有东西可吃 */
const ANTIBOT_HTML = '<html><head><title>412 Precondition Failed</title></head><body><h1>请求被拦截</h1><p>由于触发哔哩哔哩安全风控策略，该次访问请求被拒绝。</p><script>window.__risk={"token":"not-a-real-token","ts":1756132267}</script></body></html>'

/**
 * B站 HTTP 412 + HTML 拦截页在 amagi dist 里的真实形状：bilibiliJudge 先过 verdictFromNonJsonBody 判成 risk/ANTIBOT_PAGE，
 * extractPlatformCode / extractPlatformMessage 都不认字符串，于是没有 platform、message 落到 errorMessageFor 的兜底句；
 * ANTIBOT_PAGE 不在 videoInfo 的 retryOn 里，412 也不在传输层的重试状态里，只发一次。meta 与 mock 的值对齐。
 */
const antibotPageFailure = new AmagiError({
  success: false,
  error: { kind: 'risk', code: 'ANTIBOT_PAGE', message: '平台返回了反爬页面', retryable: true, http: { status: 412, statusText: 'Precondition Failed' }, raw: ANTIBOT_HTML },
  message: '平台返回了反爬页面',
  meta: { platform: 'bilibili', endpoint: 'bilibili.videoInfo', requestId: 'req_7f3c9d18', attempts: 1, durationMs: 2417 }
})

describe('errorAmagiDiagnosis 的错误形状对得上 amagi dist', () => {
  /** mock 为了一张图点到每一行补了 issues / requestUrl，只比这次失败真会产出的字段；advice 也比，免得 mock 画出生产给不出的建议 */
  const DIST_KEYS = ['platform', 'kind', 'code', 'reason', 'fromPlatform', 'retryable', 'platformCode', 'httpStatus', 'requestId', 'attempts', 'durationMs', 'endpoint', 'advice']
  const pickDistKeys = (value: object) => Object.fromEntries(Object.entries(value).filter(([key]) => DIST_KEYS.includes(key)))

  const loadMock = async () => (await importTemplate('mock.ts')).errorAmagiDiagnosis as {
    error: { message: string, stack: string, diagnostics: Array<{ label: string, value: string }>, rawBody: string }
    amagi: Record<string, unknown>
  }

  it('amagi 字段与 collectAmagiDetail 对同一个失败的输出一致', async () => {
    const mock = await loadMock()

    expect(pickDistKeys(mock.amagi)).toEqual(pickDistKeys(collectAmagiDetail(antibotPageFailure) ?? {}))
  })

  it('标题那句、调用栈首行、诊断行与响应体原文都跟着同一个 kind/code', async () => {
    const mock = await loadMock()

    expect(mock.error.message).toBe(antibotPageFailure.message)
    expect(mock.error.stack.split('\n')[0]).toBe(`AmagiError: ${antibotPageFailure.message}`)
    expect(mock.error.diagnostics).toEqual(expect.arrayContaining(collectApiDiagnostics('bilibili', undefined, antibotPageFailure)))
    expect(mock.error.rawBody).toBe(collectRawBody(antibotPageFailure))
  })
})

describe('B站 HTTP 412 拦截页的「建议」', () => {
  // 同一个 IP 风控处境：业务码 -412 的 JSON 那条现成就给这句，拦截页要拿到的是同一句
  const throttled = collectAmagiDetail(failureOf({ kind: 'rate_limit', code: 'RATE_LIMITED', message: '请求被拦截', retryable: true, platform: { code: -412 }, http: { status: 412 } }, 'bilibili'))?.advice

  /** 两处出口（amagi 块、诊断行）各自给的建议，必须同源 */
  const adviceOf = (error: unknown, platform: string) => ({
    amagi: collectAmagiDetail(error, platform)?.advice,
    row: collectApiDiagnostics(platform, undefined, error).find(item => item.label === '建议')?.value
  })

  it('412 + HTML 拦截页给 IP 风控那句', () => {
    expect(throttled).toContain('出口 IP')
    expect(adviceOf(antibotPageFailure, 'bilibili')).toEqual({ amagi: throttled, row: throttled })
  })

  it('502 的 HTML 网关页不给：那是平台故障，不是风控', () => {
    const gateway = failureOf({ kind: 'risk', code: 'ANTIBOT_PAGE', message: '平台返回了反爬页面', retryable: true, http: { status: 502, statusText: 'Bad Gateway' }, raw: '<html>502 Bad Gateway</html>' }, 'bilibili')

    expect(adviceOf(gateway, 'bilibili')).toEqual({ amagi: undefined, row: undefined })
  })

  it('装在 412 里回来的 -352 带 voucher 时不给，不能盖住 riskControl 发二维码', () => {
    const riskControl = failureOf({ kind: 'risk', code: 'RISK_CONTROL', message: '风控校验失败', retryable: false, platform: { code: -352 }, http: { status: 412 }, raw: { code: -352, data: { v_voucher: 'voucher_412' } } }, 'bilibili')
    // 文件顶部把 readRiskVoucher 钉成恒无 voucher，这条要的正是「有 voucher」那一支
    vi.mocked(readRiskVoucher).mockImplementation(() => 'voucher_412')
    try {
      expect(adviceOf(riskControl, 'bilibili')).toEqual({ amagi: undefined, row: undefined })
    } finally {
      vi.mocked(readRiskVoucher).mockImplementation(() => undefined)
    }
  })

  it('别的平台的 412 拦截页不给：抖音的反爬按单次请求的 token 判，换出口没用', () => {
    const douyin = failureOf({ kind: 'risk', code: 'ANTIBOT_PAGE', message: '平台返回了反爬页面', retryable: true, http: { status: 412 }, raw: 'Blocked by ArgusSecurityPlugin Uifid Not Found' }, 'douyin')

    expect(adviceOf(douyin, 'douyin')).toEqual({ amagi: undefined, row: undefined })
  })
})

describe('handlerError 模板的次要信息行', () => {
  /**
   * 从标记文字往前数第 `depth + 1` 个 `<div class="…">` 的类名，0 是包着这一项的 div。
   * @param html 渲染结果
   * @param marker 某一项的文字
   * @param depth 往外数几层
   * @returns 类名列表；找不到时为空数组
   */
  const classesBefore = (html: string, marker: string, depth = 0): string[] => {
    let at = html.indexOf(marker)
    for (let i = 0; i <= depth && at > 0; i++) at = html.lastIndexOf('<div class="', at - 1)
    if (at < 0) return []
    const start = at + '<div class="'.length
    return html.slice(start, html.indexOf('"', start)).split(/\s+/)
  }

  it('40 位哈希且没有 ctx.version 时四项都在，整行可换行、每项不折行', async () => {
    const mocks = await importTemplate('mock.ts')
    const html = await renderCard(mocks.errorFullCommitHash)
    const markers = ['Built Time: ', 'Commit Hash: ', 'Plugin: ', 'Framework: ']

    // 第一项往外第二层就是整行；Built Time 是首项，前面没有兄弟 div 挡着
    expect(classesBefore(html, markers[0], 1)).toContain('flex-wrap')
    for (const marker of markers) {
      expect(html).toContain(marker)
      expect(classesBefore(html, marker)).toContain('whitespace-nowrap')
    }
  })
})
