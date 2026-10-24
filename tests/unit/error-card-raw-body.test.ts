/**
 * 错误卡片的「响应体原文」块。
 *
 * 这一块的风险面和别处不同：卡片是直接发回群里的图片，而本仓的 amagi 客户端常开着
 * `debug: true`，`AmagiError.data` 在那种配置下带着平台原始响应 —— B站 `-352` 的
 * `v_voucher` 就挂在上面（见 `bilibili/riskVoucher.ts` 那张路径表）。
 *
 * 所以这里钉四件事，每一条都是「漏了就把凭据发到群里」级别的：
 *
 * - **对象形态的响应体一概不收。** 只有字符串 body 才进卡片，那是 amagi 判
 *   `ANTIBOT_PAGE` 的情形（反爬页 / Argus 拦截）。`v_voucher` 永远在对象里。
 * - **键名命中的值要脱敏。** 反爬页自己也可能嵌 token。
 * - **超长要截断。** 整份 HTML 会把卡片撑到几十屏。
 * - **本机路径要清洗**，且清洗不能改坏 body 里的 JSON 转义。
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginPath: 'E:\\Yunzai\\plugins\\kkkkkk-10086', pluginName: 'kkkkkk-10086', version: 'test' }
}))

vi.mock('../../src/module/platform/bilibili/risk-voucher', () => ({ readRiskVoucher: vi.fn(() => undefined) }))

const { collectRawBody } = await import('../../src/module/utils/ErrorHandler/diagnostics')

/** `AmagiError` 的形状：`data` 是构造时从 `error.raw` 归一过来的那份 */
const amagiLike = (data: unknown) => ({ data, rawError: { kind: 'antibot', code: 'ANTIBOT_PAGE' } })

describe('collectRawBody', () => {
  it('字符串响应体原样收下', () => {
    expect(collectRawBody(amagiLike('<html>验证中…</html>'))).toBe('<html>验证中…</html>')
  })

  it('对象响应体一概不收', () => {
    // 这一条是 v_voucher 的回归：它只出现在对象形态的 data 上，收下来就等于把凭据发进群
    expect(collectRawBody(amagiLike({ code: -352, data: { v_voucher: 'voucher_abcdef123456' } }))).toBeUndefined()
  })

  it('空串、空白串、缺字段都当没有', () => {
    expect(collectRawBody(amagiLike(''))).toBeUndefined()
    expect(collectRawBody(amagiLike('   \n '))).toBeUndefined()
    expect(collectRawBody(amagiLike(undefined))).toBeUndefined()
    expect(collectRawBody(undefined)).toBeUndefined()
    expect(collectRawBody('not a record')).toBeUndefined()
  })

  it('也认 v7 裸契约上的 rawError.raw', () => {
    expect(collectRawBody({ rawError: { raw: '反爬页面' } })).toBe('反爬页面')
  })

  it('键名命中的值被脱敏，键名本身留着', () => {
    const body = 'verify_fp=verify_abc123def&msToken=longtokenvalue1234&normal=keepme'
    const result = collectRawBody(amagiLike(body))

    expect(result).toContain('verify_fp=[已脱敏]')
    expect(result).toContain('msToken=[已脱敏]')
    // 非敏感键不能被连带吃掉，否则这一块就没信息量了
    expect(result).toContain('normal=keepme')
    expect(result).not.toContain('verify_abc123def')
    expect(result).not.toContain('longtokenvalue1234')
  })

  it('JSON 形态的敏感值同样脱敏', () => {
    const body = '{"ticket":"tk_9f8e7d6c5b4a","title":"正常字段"}'
    const result = collectRawBody(amagiLike(body))

    expect(result).not.toContain('tk_9f8e7d6c5b4a')
    expect(result).toContain('正常字段')
  })

  it('超过 500 字符就截断并标注总长', () => {
    const body = 'x'.repeat(900)
    const result = collectRawBody(amagiLike(body))

    expect(result).toMatch(/…（共 900 字符）$/)
    // 截断后的正文恰好 500 字，别把标注也算进预算
    expect(result?.startsWith('x'.repeat(500))).toBe(true)
  })

  it('恰好 500 字符不截断', () => {
    expect(collectRawBody(amagiLike('y'.repeat(500)))).toBe('y'.repeat(500))
  })

  it('清洗本机绝对路径', () => {
    const result = collectRawBody(amagiLike('读取 E:\\Yunzai\\plugins\\kkkkkk-10086\\lib\\x.js 失败'))

    expect(result).not.toContain('E:/Yunzai/plugins/kkkkkk-10086')
    expect(result).toContain('./lib/x.js')
  })

  it('没有本机路径时不碰 body 里的反斜杠转义', () => {
    // scrubStackPaths 会把所有反斜杠转成 `/`，没清掉路径还硬用就把 JSON 转义改坏了
    const body = '{"msg":"line1\\nline2","re":"\\\\d+"}'

    expect(collectRawBody(amagiLike(body))).toBe(body)
  })
})
