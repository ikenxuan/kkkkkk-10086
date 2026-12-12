import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'

import type { ProxyConfig, ResolvedProxy } from '../../src/types/config'

/**
 * amagi 本体走 `createRequire`，`vi.mock` 包名拦不到 CommonJS 加载。
 * B8E 加载契约只替换 amagi-client 自己的 createRequire，其他测试不解引用惰性 fetcher。
 *
 * `resolveProxy` 手抄一份而不走 `importOriginal`：加载真 Config 会触发 `initCfg`，
 * 静默改写用户真实的 `config/config/*.yaml`（含 `cookies.yaml` 里的凭据）。
 */
const configMock = vi.hoisted(() => ({
  request: {} as Record<string, unknown> | undefined,
  cookies: { bilibili: '', douyin: '', kuaishou: '', xiaohongshu: '' }
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: configMock,
  resolveProxy: (proxy: ProxyConfig | undefined): ResolvedProxy =>
    proxy?.switch
      ? { host: proxy.host, port: Number(proxy.port), protocol: proxy.protocol, auth: proxy.auth }
      : false
}))

const {
  AmagiError,
  bilibiliFetcher,
  buildAmagiRequestConfig,
  ensureAmagiEventBridge,
  softFetch,
  wrapAmagiClient
} = await import('../../src/module/utils/amagi/amagi-client')

const softErrorModule = await import('../../src/module/utils/amagi/soft-error')
const { listDisposers, runDisposers } = await import('../../src/module/hot-reload/index')

/** amagi 6.5.0 四平台内置 UA 的最高 Chrome 主版本号（bilibili 的 142） */
const SHARED_UA_THRESHOLD = 142

const chromeUA = (major: number): string =>
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`

/** 造一个失败信封，形状照 amagi 的 `createErrorResponse(error, message, code, data)` */
const failureEnvelope = (code: number, message = '业务失败') => ({
  success: false as const,
  code,
  message,
  data: { rawData: { code } },
  error: { amagiError: 'BILIBILI_ERROR', code, amagiMessage: `amagi:${code}` }
})

/**
 * 造一个 v7 失败信封：顶层没有 `code`，业务码沉到 `error.platform.code`，HTTP 状态在 `error.http.status`。
 *
 * 四个契约必填键给默认值、由 `error` 参数覆盖：生产里 amagi 一定带全，这样走的是 v7 真实的原样透传路径；
 * 少一个键就不算契约、改走合成分支，那条路另有一条用例守着。
 * @param error v7 的结构化错误对象
 * @param message 顶层 message
 */
const v7FailureEnvelope = (error: Record<string, unknown>, message = '业务失败') => ({
  success: false as const,
  message,
  data: undefined,
  error: { kind: 'unknown', code: 'UNKNOWN_ERROR', message: '平台返回失败', retryable: false, ...error },
  meta: { platform: 'bilibili', methodType: 'comments' }
})

/** 造一个成功信封 */
const successEnvelope = <T> (data: T) => ({
  success: true as const,
  code: 200,
  message: 'ok',
  data
})

beforeEach(() => {
  configMock.request = { timeout: 4321 }
})

describe('AmagiError 是重导出而不是本地新定义', () => {
  it('和 softError 导出的是同一个类对象', () => {
    // 定义第二个类会让 instanceof 跨模块失效，而 riskControl.ts 的 match 依赖它
    expect(AmagiError).toBe(softErrorModule.AmagiError)
  })

  it('softFetch 也是同一个函数对象', () => {
    expect(softFetch).toBe(softErrorModule.softFetch)
  })
})

describe('wrapAmagiClient 把失败信封抛成 AmagiError', () => {
  it('code / data 逐字段取自信封，v6 的 error 原样落在 rawError.cause', async () => {
    const envelope = failureEnvelope(12061)
    const client = wrapAmagiClient({ fetchComments: async () => envelope })

    const error = await client.fetchComments().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(AmagiError)
    const amagiError = error as InstanceType<typeof AmagiError>
    expect(amagiError.code).toBe(12061)
    expect(amagiError.data).toStrictEqual(envelope.data)
    // rawError 是归一后的 v7 契约，不成契约的 v6 对象只在 cause 上（v7 规定它只用于日志）
    expect(amagiError.rawError.cause).toStrictEqual(envelope.error)
    expect(amagiError.name).toBe('AmagiError')
  })

  it('message 取信封的 message，不是 util.inspect 的彩色 dump', () => {
    // 上游把带 ANSI 转义的 inspect 结果塞进 message，那串东西会流进错误卡片的 HTML
    const client = wrapAmagiClient({ f: async () => failureEnvelope(500, 'UP主已关闭评论区') })

    return expect(client.f()).rejects.toThrow('UP主已关闭评论区')
  })

  it('message 为空时退到 error.amagiMessage', async () => {
    const client = wrapAmagiClient({ f: async () => failureEnvelope(500, '') })

    const error = await client.f().catch((err: unknown) => err) as Error

    // 不能判等：describeFailure 还要在外面套 [大类/码] 前缀与括号里的端点 / 平台码，那串是纯文本兜底唯一的来源
    expect(error.message).toContain('amagi:500')
  })

  it('message 和 amagiMessage 都没有时退到「请求失败」', async () => {
    const client = wrapAmagiClient({
      f: async () => ({ success: false, code: 500, message: '', data: null, error: null })
    })

    const error = await client.f().catch((err: unknown) => err) as Error

    expect(error.message).toContain('请求失败')
  })

  it('success 是 false 之外的非 true 值同样抛（判据是 !== true）', async () => {
    const client = wrapAmagiClient({
      f: async () => ({ success: false as boolean, code: 7, message: 'x', data: 1, error: 2 })
    })

    await expect(client.f()).rejects.toBeInstanceOf(AmagiError)
  })
})

describe('失败信封的业务码分层回退', () => {
  const codeOf = async (envelope: unknown): Promise<number> => {
    const client = wrapAmagiClient({ f: async () => envelope })
    const error = await client.f().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(AmagiError)
    return (error as InstanceType<typeof AmagiError>).code
  }

  it('v6 信封取顶层 code', async () => {
    await expect(codeOf(failureEnvelope(12061))).resolves.toBe(12061)
  })

  it('v7 信封顶层没有 code，取 error.platform.code', async () => {
    // 判别一旦要求顶层有 code，这条信封就会被当成功值原样透传，上层 try/catch 全部失效
    await expect(codeOf(v7FailureEnvelope({
      code: 'PLATFORM_ERROR',
      platform: { code: 12061, message: 'UP主已关闭评论区' },
      http: { status: 200 }
    }))).resolves.toBe(12061)
  })

  it('platform.code 是字符串数字时归一成数字', async () => {
    await expect(codeOf(v7FailureEnvelope({ platform: { code: '-352' } }))).resolves.toBe(-352)
  })

  it('platform.code 缺席时退到 error.http.status', async () => {
    await expect(codeOf(v7FailureEnvelope({ code: 'HTTP_ERROR', http: { status: 403 } }))).resolves.toBe(403)
  })

  it('platform.code 不是数字时跳过它、继续退到 http.status', async () => {
    await expect(codeOf(v7FailureEnvelope({
      platform: { code: 'NOT_A_NUMBER' },
      http: { status: 503 }
    }))).resolves.toBe(503)
  })

  it('一个都取不到时是 0', async () => {
    await expect(codeOf(v7FailureEnvelope({ code: 'NETWORK_ERROR' }))).resolves.toBe(0)
  })

  it('error 残缺到不成契约时，platform.code / http.status 照样捞得出来', async () => {
    // 少一个契约必填键就改走合成分支，那条路漏掉这两处捞取会让业务码变成 0，软错误白名单与 -352 风控判定同时静默失配
    await expect(codeOf({
      success: false as const,
      message: '风控校验失败',
      error: { platform: { code: 12061 } }
    })).resolves.toBe(12061)

    await expect(codeOf({
      success: false as const,
      message: '',
      error: { http: { status: 403 } }
    })).resolves.toBe(403)
  })

  it('v7 信封的失败文案取自 error.message，顶层 message 盖不住它', async () => {
    // describeFailure 只读 error.message，别照 v6 的 message / amagiMessage 链去想
    const client = wrapAmagiClient({
      f: async () => v7FailureEnvelope({ platform: { code: 12002 }, message: '评论区已关闭' }, '顶层文案')
    })

    const error = await client.f().catch((err: unknown) => err) as Error

    expect(error.message).toContain('评论区已关闭')
    expect(error.message).not.toContain('顶层文案')
  })

  it('v7 的 -352 同样记得下风控信封形状', async () => {
    globalThis.logger = { warn: vi.fn() } as unknown as typeof logger

    await expect(codeOf(v7FailureEnvelope({ platform: { code: -352 } }))).resolves.toBe(-352)

    expect(vi.mocked(globalThis.logger.warn).mock.calls[0]?.[0]).toContain('-352')
  })
})

describe('wrapAmagiClient 的放行路径', () => {
  it('成功信封原样返回', async () => {
    const envelope = successEnvelope({ aweme_id: '123' })
    const client = wrapAmagiClient({ f: async () => envelope })

    await expect(client.f()).resolves.toStrictEqual(envelope)
  })

  it('不是信封的返回值原样透传', async () => {
    // `success`(boolean) 和 `message` 缺一就不算信封：顶层 code 不参与判别，v7 信封上没有它
    const shapes = [
      { ok: true },
      { success: false },
      { code: 500, message: 'x' },
      { success: 'false', code: 500, message: 'x' },
      'plain string',
      42,
      null,
      undefined,
      [1, 2, 3]
    ]

    for (const shape of shapes) {
      const client = wrapAmagiClient({ f: async () => shape })

      await expect(client.f()).resolves.toStrictEqual(shape)
    }
  })

  it('同步方法被包成 async，返回值透传', async () => {
    // 声明类型保留原签名，但运行期每个方法都变成 async —— 上游同样如此。
    // 这个 as 就是那处不一致的显式记录：真实 fetcher 全是 async，所以线上不暴露。
    const client = wrapAmagiClient({ f: () => ({ ok: 'sync' }) })
    const returned = client.f() as unknown as Promise<unknown>

    expect(returned).toBeInstanceOf(Promise)
    await expect(returned).resolves.toStrictEqual({ ok: 'sync' })
  })

  it('非函数、非对象的属性原样读出', () => {
    const client = wrapAmagiClient({ version: '6.5.0', retries: 3 })

    expect(client.version).toBe('6.5.0')
    expect(client.retries).toBe(3)
  })

  it('参数原样转交底层方法', async () => {
    const inner = vi.fn(async (
      _options: Record<string, unknown>,
      _config: Record<string, unknown>
    ) => successEnvelope(null))
    const client = wrapAmagiClient({ f: inner })

    await client.f({ bvid: 'BV1' }, { timeout: 1 })

    expect(inner).toHaveBeenCalledWith({ bvid: 'BV1' }, { timeout: 1 })
  })
})

describe('wrapAmagiClient 递归到嵌套对象', () => {
  it('嵌套一层的方法也被包到', async () => {
    const client = wrapAmagiClient({ bilibili: { fetcher: { f: async () => failureEnvelope(12002) } } })

    await expect(client.bilibili.fetcher.f()).rejects.toBeInstanceOf(AmagiError)
  })

  it('嵌套三层依然生效，且成功信封仍原样返回', async () => {
    const client = wrapAmagiClient({
      a: { b: { c: { fail: async () => failureEnvelope(1), pass: async () => successEnvelope('ok') } } }
    })

    await expect(client.a.b.c.fail()).rejects.toBeInstanceOf(AmagiError)
    await expect(client.a.b.c.pass()).resolves.toStrictEqual(successEnvelope('ok'))
  })

  it('数组属性不被当成嵌套对象递归', async () => {
    const client = wrapAmagiClient({ codes: [12061, 12002] })

    expect(Array.isArray(client.codes)).toBe(true)
    expect(client.codes).toStrictEqual([12061, 12002])
  })

  it('方法内部的 this 仍指向原对象', async () => {
    const client = wrapAmagiClient({
      base: 'https://api.bilibili.com',
      buildUrl (this: { base: string }) {
        return `${this.base}/x`
      }
    })

    await expect(client.buildUrl() as unknown as Promise<string>).resolves.toBe('https://api.bilibili.com/x')
  })
})

describe('softFetch 在包装后的客户端上放行白名单码', () => {
  const bilibiliWhitelist = softErrorModule.SOFT_ERROR_CODES.bilibili

  it('白名单锁在 [12061, 12002]', () => {
    expect(bilibiliWhitelist).toStrictEqual([12061, 12002])
  })

  it.each([12061, 12002])('白名单内的 %i 还原成失败 Result 而不是抛', async code => {
    const client = wrapAmagiClient({ fetchComments: async () => failureEnvelope(code) })

    const result = await softFetch(() => client.fetchComments(), bilibiliWhitelist)

    expect(result).toMatchObject({ success: false, code, soft: true })
  })

  it('还原出的结果带 soft 标记，能和 amagi 原样返回的失败区分开', async () => {
    const client = wrapAmagiClient({ f: async () => failureEnvelope(12061, 'UP主已关闭评论区') })

    const result = await softFetch(() => client.f(), bilibiliWhitelist) as Record<string, unknown>

    expect(result.soft).toBe(true)
    expect(result.message).toBe('UP主已关闭评论区')
    expect(result.data).toStrictEqual({ rawData: { code: 12061 } })
  })

  it.each([500, -352, -404, 12009])('白名单外的 %i 继续抛 AmagiError', async code => {
    const client = wrapAmagiClient({ f: async () => failureEnvelope(code) })

    await expect(softFetch(() => client.f(), bilibiliWhitelist)).rejects.toBeInstanceOf(AmagiError)
  })

  it('成功信封在 softFetch 下原样返回', async () => {
    const envelope = successEnvelope([{ rpid: 1 }])
    const client = wrapAmagiClient({ f: async () => envelope })

    await expect(softFetch(() => client.f(), bilibiliWhitelist)).resolves.toStrictEqual(envelope)
  })

  it('空白名单的平台一律不放行', async () => {
    const client = wrapAmagiClient({ f: async () => failureEnvelope(500) })

    expect(softErrorModule.SOFT_ERROR_CODES.douyin).toStrictEqual([])
    await expect(softFetch(() => client.f(), softErrorModule.SOFT_ERROR_CODES.douyin)).rejects.toBeInstanceOf(AmagiError)
  })
})

describe('buildAmagiRequestConfig 的 UA 守卫', () => {
  it('配置值比所有平台内置都旧时不覆盖，把 UA 交回 amagi', () => {
    // 差一版就不覆盖：141 < 142(bilibili)。透传会让 UA 降级、Sec-Ch-Ua 跟着降，
    // 那正是 B站 gaia 风控（-352）看的信号。
    configMock.request = { timeout: 4321, 'User-Agent': chromeUA(SHARED_UA_THRESHOLD - 1) }

    const headers = buildAmagiRequestConfig().headers

    expect(headers).toStrictEqual({})
    // 断言 key 不存在而不是值 falsy：`{ 'User-Agent': undefined }` 照样会在 amagi 的
    // spread 里把内置 UA 打掉，axios 于是发自己的 UA
    expect('User-Agent' in headers).toBe(false)
    expect({ 'User-Agent': 'amagi-builtin', ...headers }['User-Agent']).toBe('amagi-builtin')
  })

  it('配置值比所有平台内置都新时才覆盖', () => {
    const ua = chromeUA(SHARED_UA_THRESHOLD + 1)
    configMock.request = { timeout: 4321, 'User-Agent': ua }

    expect(buildAmagiRequestConfig().headers).toStrictEqual({ 'User-Agent': ua })
  })

  it('阈值取四平台最高的 142，抖音会覆盖的 Chrome/130 在这里不覆盖', () => {
    // 共用客户端不知道这次请求走哪个平台，所以只有比所有内置都新才敢覆盖
    configMock.request = { timeout: 4321, 'User-Agent': chromeUA(130) }

    expect(buildAmagiRequestConfig().headers).toStrictEqual({})
  })

  it.each([
    ['undefined', undefined],
    ['空串', ''],
    ['纯空白', '   '],
    ['非字符串', 142]
  ])('配置值无效（%s）时不覆盖', (_label, value) => {
    configMock.request = { timeout: 4321, 'User-Agent': value }

    expect(buildAmagiRequestConfig().headers).toStrictEqual({})
  })

  it('headers 是新对象，改一次的结果不会污染下一次', () => {
    const ua = chromeUA(999)
    configMock.request = { timeout: 4321, 'User-Agent': ua }

    const first = buildAmagiRequestConfig().headers
    first['User-Agent'] = 'tampered'

    expect(buildAmagiRequestConfig().headers).toStrictEqual({ 'User-Agent': ua })
  })
})

describe('buildAmagiRequestConfig 每次调用现算', () => {
  it('读的是 mock 过的 Config（确认 mock 命中，没打到真实配置）', () => {
    expect(buildAmagiRequestConfig().timeout).toBe(4321)
  })

  it('timeout 缺失或为 0 时回落到 15000', () => {
    configMock.request = {}
    expect(buildAmagiRequestConfig().timeout).toBe(15000)

    configMock.request = { timeout: 0 }
    expect(buildAmagiRequestConfig().timeout).toBe(15000)
  })

  it('Config.request 整体缺失时不抛', () => {
    configMock.request = undefined

    expect(() => buildAmagiRequestConfig()).not.toThrow()
    expect(buildAmagiRequestConfig()).toStrictEqual({ timeout: 15000, headers: {}, proxy: false })
  })

  it('配置改动立刻反映到下一次调用，实例的重建签名靠它察觉配置变了', () => {
    // 实例在构造期把请求配置快照进去，currentClient 把这一步的结果算进签名才知道该换实例，所以它必须每次现算
    configMock.request = { timeout: 1000 }
    expect(buildAmagiRequestConfig().timeout).toBe(1000)

    configMock.request = { timeout: 2000 }
    expect(buildAmagiRequestConfig().timeout).toBe(2000)
  })

  it('传了 cookie 就单次写进 Cookie 头，空串也照写；不传则不碰 Cookie', () => {
    // amagi 取 headers.get('cookie') ?? 实例 cookie，空串不是 nullish —— 三处匿名调用点正是靠它顶掉实例那份
    expect(buildAmagiRequestConfig('').headers).toStrictEqual({ Cookie: '' })
    expect(buildAmagiRequestConfig('SESSDATA=x').headers).toStrictEqual({ Cookie: 'SESSDATA=x' })
    expect('Cookie' in buildAmagiRequestConfig().headers).toBe(false)
  })

  it('proxy 关闭时是 false', () => {
    configMock.request = { timeout: 4321, proxy: { switch: false, host: 'h', port: '1', protocol: 'http', auth: null } }

    expect(buildAmagiRequestConfig().proxy).toBe(false)
  })

  it('proxy 开启时 port 归一成数字', () => {
    const auth = { username: 'u', password: 'p' }
    configMock.request = {
      timeout: 4321,
      proxy: { switch: true, host: '127.0.0.1', port: '7890', protocol: 'http', auth }
    }

    expect(buildAmagiRequestConfig().proxy).toStrictEqual({
      host: '127.0.0.1',
      port: 7890,
      protocol: 'http',
      auth
    })
  })
})

/**
 * 这四个导出在 vitest 里**不能**被解引用。
 *
 * 它们是每次属性访问才去当前实例上现取的代理，一解引用就会 `createRequire` 加载 amagi 并建实例；
 * `createRequire` 用的是 Node 的条件解析，而 vitest 会带上 `development` 条件，
 * amagi 的 exports map 里 `development` 指向 `./src/index.ts`，那个路径不在发布产物里
 * （package.json 的 `files` 只有 `dist/*`），于是必然 ERR_MODULE_NOT_FOUND。
 * 纯 Node 下（也就是线上）同一句 require 解析到 `dist/default/index.cjs`，四个实例 fetcher 齐全 ——
 * 已用独立脚本对 `createClient()` 建出的实例核对过：27 / 23 / 8 / 7 个方法。
 *
 * 所以这里只断言「导入这个模块没有加载期副作用」，真实 fetcher 的形状不在 vitest 覆盖范围内。
 */
describe('四平台 fetcher 导出是惰性的', () => {
  it('import 本模块不触发 amagi 加载', () => {
    // 模块级若 require 了 amagi，本文件在 import 阶段就整体炸掉；这条把它固化成显式断言
    expect(typeof bilibiliFetcher).toBe('object')
  })
})

describe('ensureAmagiEventBridge 把实例总线接到插件日志上', () => {
  const BRIDGED_EVENTS = ['api:error', 'log:debug', 'log:info', 'log:mark', 'log:warn', 'log:error']

  /** 假总线：只记账，装上的 handler 靠 `on.mock.calls` 按事件名取回来手动触发 */
  const createFakeClient = () => ({ events: { on: vi.fn(), off: vi.fn() } })

  /**
   * 取装在某个事件上的那个 handler。
   * @param client 假客户端
   * @param event 事件名
   * @returns 桥装上去的监听器
   */
  const handlerOf = (client: ReturnType<typeof createFakeClient>, event: string): ((payload: unknown) => void) => {
    const call = client.events.on.mock.calls.find(([name]) => name === event)
    if (!call) throw new Error(`没装 ${event} 的监听器`)
    return call[1] as (payload: unknown) => void
  }

  beforeEach(() => {
    // Bot 在场时 kkkLogger 改走 Bot.makeLog，这里断言的是回落到全局 logger 的那一份
    vi.stubGlobal('Bot', undefined)
    globalThis.logger = {
      debug: vi.fn(), info: vi.fn(), mark: vi.fn(), warn: vi.fn(), error: vi.fn()
    } as unknown as typeof logger
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('api:error 与五个 log:* 各装一个监听器', () => {
    const client = createFakeClient()

    ensureAmagiEventBridge(client)

    expect(client.events.on.mock.calls.map(([name]) => name)).toEqual(BRIDGED_EVENTS)
  })

  it('同一个实例装两次只装一遍，否则每条 amagi 日志记两行', () => {
    const client = createFakeClient()

    ensureAmagiEventBridge(client)
    ensureAmagiEventBridge(client)

    expect(client.events.on).toHaveBeenCalledTimes(BRIDGED_EVENTS.length)
  })

  it('api:error 落成一条带 [amagi] 前缀的 warn，error.raw 与 meta.trace 不进日志', () => {
    const client = createFakeClient()
    ensureAmagiEventBridge(client)

    handlerOf(client, 'api:error')({
      meta: { endpoint: 'bilibili.comments', requestId: 'req-1', attempts: 2, trace: [{ url: 'https://x/?w_rid=SECRET-TRACE' }] },
      error: { kind: 'platform', code: 'PLATFORM_ERROR', message: '风控校验失败', retryable: false, platform: { code: -352 }, raw: '<html>SECRET-RAW</html>' }
    })

    const line = vi.mocked(globalThis.logger.warn).mock.calls[0]?.[0] as string
    expect(line).toBe('[amagi] api:error bilibili.comments requestId=req-1 attempts=2 kind=platform code=-352 风控校验失败')
    expect(line).not.toContain('SECRET')
  })

  it('log:* 按订阅的事件名定级别，附加参数压成一行并截断', () => {
    const client = createFakeClient()
    ensureAmagiEventBridge(client)

    // payload.level 故意填错：级别只看事件名
    handlerOf(client, 'log:error')({ level: 'debug', message: '请求失败', args: ['x'.repeat(600), { a: 1 }] })

    expect(globalThis.logger.debug).not.toHaveBeenCalled()
    const line = vi.mocked(globalThis.logger.error).mock.calls[0]?.[0] as string
    expect(line.startsWith('[amagi] 请求失败 ')).toBe(true)
    expect(line).toContain('…(已截断)')
    expect(line).toContain('{ a: 1 }')
  })

  it('换代撤销时按装上去的那个函数对象逐个 off，撤完同一实例能重新装', async () => {
    const client = createFakeClient()
    ensureAmagiEventBridge(client)
    expect(listDisposers()).toContain('amagi:eventBridge')

    await runDisposers()

    // toEqual 对函数比的是引用：重写一遍同样的箭头函数 off 不掉
    expect(client.events.off.mock.calls).toEqual(client.events.on.mock.calls)
    ensureAmagiEventBridge(client)
    expect(client.events.on).toHaveBeenCalledTimes(BRIDGED_EVENTS.length * 2)
  })
})

describe('-352 记下风控信封的形状', () => {
  const callWith = async (envelope: unknown): Promise<unknown> => {
    const client = wrapAmagiClient({ fetch: async () => envelope })
    return await client.fetch().catch((error: unknown) => error)
  }

  beforeEach(() => {
    globalThis.logger = { warn: vi.fn() } as unknown as typeof logger
  })

  it('记的是键名，不是值', async () => {
    await callWith({
      success: false as const,
      code: -352,
      message: '风控校验失败',
      data: { rawData: { code: -352 } },
      error: { amagiError: 'BILIBILI_ERROR', cookieFingerprint: 'a1b2c3' }
    })

    const line = vi.mocked(globalThis.logger.warn).mock.calls[0]?.[0] as string
    expect(line).toContain('error.raw={rawData}')
    expect(line).toContain('error={kind,code,message,retryable,platform,raw,cause}')
    // 值里可能带 cookie 指纹一类东西，只能出现键名
    expect(line).not.toContain('a1b2c3')
  })

  it('实测的 -352 形状（没有 data 键）也记得下来', async () => {
    // 真机探针拿到的响应体就是 `{code, message, ttl}`，data 是 undefined
    await callWith({ success: false as const, code: -352, message: '风控校验失败', ttl: 1 })

    expect(vi.mocked(globalThis.logger.warn).mock.calls[0]?.[0]).toContain('error.raw={(无)}')
  })

  it('别的错误码不记', async () => {
    await callWith(failureEnvelope(12061))

    expect(globalThis.logger.warn).not.toHaveBeenCalled()
  })

  it('logger 缺席时照旧抛 AmagiError，不被日志带崩', async () => {
    // @ts-expect-error 故意抹掉宿主注入的全局 logger
    delete globalThis.logger

    const error = await callWith({ success: false as const, code: -352, message: '风控校验失败' })

    expect(error).toBeInstanceOf(AmagiError)
    expect((error as InstanceType<typeof AmagiError>).code).toBe(-352)
  })
})

describe('风控挑战钩子接线', () => {
  const { runWithRiskChallengeHandler } = softErrorModule
  const CHALLENGE_URL = 'https://verify.example.invalid/x'
  const douyinMeta = { platform: 'douyin', methodType: 'videoWork' }

  /** 带 challenge 的抖音风控失败 */
  const riskEnvelope = () => ({
    ...v7FailureEnvelope({ kind: 'risk', code: 'RISK_CONTROL', message: '触发风控', challenge: { url: CHALLENGE_URL } }),
    meta: douyinMeta
  })

  /** 与首次可区分的非风控失败（过码期间作品被删） */
  const deletedEnvelope = () => ({
    ...v7FailureEnvelope({ kind: 'not_found', code: 'DELETED', message: '作品已删除' }),
    meta: douyinMeta
  })

  /** 放行：handler 调一次 probe，把它的结论当自己的结论 */
  const probeOnce = async (_failure: unknown, probe: () => Promise<boolean>): Promise<boolean> => await probe()

  it('无 challenge 的失败：handler 零调用，抛的就是首次的 AmagiError', async () => {
    const handler = vi.fn(async () => true)
    const inner = vi.fn(async () => ({ ...v7FailureEnvelope({ kind: 'risk', code: 'RISK_CONTROL' }), meta: douyinMeta }))
    const client = wrapAmagiClient({ f: inner })

    const error = await runWithRiskChallengeHandler(handler, () => client.f()).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(AmagiError)
    expect(handler).not.toHaveBeenCalled()
    expect(inner).toHaveBeenCalledTimes(1)
  })

  it('handler 调一次 probe 放行后返回 true：原方法共调 3 次，返回第三次的成功结果', async () => {
    const third = successEnvelope({ id: 'third' })
    const inner = vi.fn()
      .mockResolvedValueOnce(riskEnvelope())
      .mockResolvedValueOnce(successEnvelope({ id: 'probe' }))
      .mockResolvedValueOnce(third)
    const handler = vi.fn(probeOnce)
    const client = wrapAmagiClient({ f: inner })

    await expect(runWithRiskChallengeHandler(handler, () => client.f('aweme-1'))).resolves.toBe(third)

    expect(handler).toHaveBeenCalledTimes(1)
    expect(inner).toHaveBeenCalledTimes(3)
    // 重放用的是同一组参数
    expect(inner.mock.calls).toEqual([['aweme-1'], ['aweme-1'], ['aweme-1']])
  })

  it('probe 仍撞风控时返回 false', async () => {
    const inner = vi.fn().mockResolvedValueOnce(riskEnvelope()).mockResolvedValueOnce(riskEnvelope())
    const probeResults: boolean[] = []
    const handler = vi.fn(async (_failure: unknown, probe: () => Promise<boolean>) => {
      probeResults.push(await probe())
      return false
    })
    const client = wrapAmagiClient({ f: inner })

    await expect(runWithRiskChallengeHandler(handler, () => client.f())).rejects.toBeInstanceOf(AmagiError)

    expect(probeResults).toEqual([false])
  })

  it('handler 返回 false：抛首次的 AmagiError，原方法只调 1 次', async () => {
    const inner = vi.fn(async () => riskEnvelope())
    let seen: unknown
    const handler = vi.fn(async (failure: unknown) => {
      seen = failure
      return false
    })
    const client = wrapAmagiClient({ f: inner })

    const error = await runWithRiskChallengeHandler(handler, () => client.f()).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(AmagiError)
    expect(error).toBe(seen)
    expect(inner).toHaveBeenCalledTimes(1)
  })

  it('probe 那次是非风控失败：probe 抛出那次的 AmagiError，并原样冒到调用方', async () => {
    const inner = vi.fn().mockResolvedValueOnce(riskEnvelope()).mockResolvedValueOnce(deletedEnvelope())
    let probeError: unknown
    const handler = vi.fn(async (_failure: unknown, probe: () => Promise<boolean>) => {
      try {
        return await probe()
      } catch (error) {
        probeError = error
        throw error
      }
    })
    const client = wrapAmagiClient({ f: inner })

    const error = await runWithRiskChallengeHandler(handler, () => client.f()).catch((err: unknown) => err)

    expect(probeError).toBeInstanceOf(AmagiError)
    expect((probeError as InstanceType<typeof AmagiError>).reason).toBe('作品已删除')
    expect(error).toBe(probeError)
    expect(inner).toHaveBeenCalledTimes(2)
  })

  it('放行后那次重放仍失败：抛重放那次的 AmagiError', async () => {
    const inner = vi.fn()
      .mockResolvedValueOnce(riskEnvelope())
      .mockResolvedValueOnce(successEnvelope(null))
      .mockResolvedValueOnce(deletedEnvelope())
    const client = wrapAmagiClient({ f: inner })

    const error = await runWithRiskChallengeHandler(probeOnce, () => client.f()).catch((err: unknown) => err)

    expect((error as InstanceType<typeof AmagiError>).reason).toBe('作品已删除')
  })

  it('不进 run（没有 store）：行为同现状，直接抛、只调 1 次', async () => {
    const inner = vi.fn(async () => riskEnvelope())
    const client = wrapAmagiClient({ f: inner })

    const error = await client.f().catch((err: unknown) => err)

    expect((error as InstanceType<typeof AmagiError>).reason).toBe('触发风控')
    expect(inner).toHaveBeenCalledTimes(1)
  })

  it('runWithRiskChallengeHandler(undefined) 内同上，且盖住外层装的 handler', async () => {
    const outer = vi.fn(async () => true)
    const inner = vi.fn(async () => riskEnvelope())
    const client = wrapAmagiClient({ f: inner })

    const error = await runWithRiskChallengeHandler(outer, () => runWithRiskChallengeHandler(undefined, () => client.f()))
      .catch((err: unknown) => err)

    expect((error as InstanceType<typeof AmagiError>).reason).toBe('触发风控')
    expect(outer).not.toHaveBeenCalled()
    expect(inner).toHaveBeenCalledTimes(1)
  })

  it('handler 收到的 failure 带 meta.platform 与 challenge.url', async () => {
    let seen: InstanceType<typeof AmagiError> | undefined
    const handler = vi.fn(async (failure: InstanceType<typeof AmagiError>) => {
      seen = failure
      return false
    })
    const client = wrapAmagiClient({ f: async () => riskEnvelope() })

    await runWithRiskChallengeHandler(handler, () => client.f()).catch(() => undefined)

    expect(seen?.envelope.meta?.platform).toBe('douyin')
    expect(seen?.rawError.challenge?.url).toBe(CHALLENGE_URL)
  })
})

describe('B8E require、缓存、代理和枚举失败路径保持', () => {
  const operations: string[] = []
  const writes: ResolvedProxy[] = []
  const fakeRequire = Object.assign(vi.fn<(id: string) => unknown>(), {
    resolve: vi.fn<(id: string) => string>()
  })
  const createClient = vi.fn(() => {
    operations.push('createClient')
    return {
      events: { on: vi.fn(), off: vi.fn() },
      bilibili: { fetcher: {} },
      douyin: { fetcher: {} },
      kuaishou: { fetcher: {} },
      xiaohongshu: { fetcher: {} }
    }
  })
  const rootModule = { createClient }
  const axiosModule = { defaults: { get proxy () { return writes.at(-1) ?? false }, set proxy (value: ResolvedProxy) { writes.push(value); operations.push('proxy') } } }
  const axiosEntry = resolve('node_modules/@ikenxuan/amagi/dist/exports/axios.cjs')
  const fallbackEntry = resolve(axiosEntry, '../../default/index.cjs')
  let subject: typeof import('../../src/module/utils/amagi/amagi-client')
  let dispose: typeof runDisposers

  beforeEach(async () => {
    vi.resetModules()
    operations.length = 0
    writes.length = 0
    fakeRequire.mockReset().mockImplementation(id => {
      operations.push(`require:${id}`)
      return id === '@ikenxuan/amagi/axios' ? axiosModule : rootModule
    })
    fakeRequire.resolve.mockReset().mockImplementation(id => {
      operations.push(`resolve:${id}`)
      return axiosEntry
    })
    createClient.mockClear()
    vi.stubGlobal('Bot', undefined)
    vi.stubGlobal('logger', { warn: vi.fn() })
    vi.doMock('node:module', async importOriginal => {
      const actual = await importOriginal<typeof import('node:module')>()
      return {
        ...actual,
        createRequire: (filename: string | URL) =>
          String(filename).replaceAll('\\', '/').endsWith('/src/module/utils/amagi/amagi-client.ts')
            ? fakeRequire
            : actual.createRequire(filename)
      }
    })
    subject = await import('../../src/module/utils/amagi/amagi-client')
    dispose = (await import('../../src/module/hot-reload/index')).runDisposers
  })

  afterEach(async () => {
    try {
      await dispose()
    } finally {
      vi.doUnmock('node:module')
      vi.unstubAllGlobals()
      vi.resetModules()
    }
  })

  it('根模块和实例成功后缓存，相同配置仍先写 proxy', () => {
    const first = subject.getAmagiClient()
    expect(subject.getAmagiClient()).toBe(first)
    expect(createClient).toHaveBeenCalledTimes(1)
    expect(fakeRequire.mock.calls).toEqual([
      ['@ikenxuan/amagi'], ['@ikenxuan/amagi/axios'], ['@ikenxuan/amagi/axios']
    ])
    expect(writes).toEqual([false, false])
    expect(operations).toEqual([
      'require:@ikenxuan/amagi', 'require:@ikenxuan/amagi/axios', 'proxy', 'createClient',
      'require:@ikenxuan/amagi/axios', 'proxy'
    ])
  })

  it('代理关闭、开启、关闭都现算现写，配置相同不重建实例', () => {
    const first = subject.getAmagiClient()
    configMock.request = { timeout: 4321, proxy: { switch: true, host: '127.0.0.1', port: '7890', protocol: 'http', auth: null } }
    const second = subject.getAmagiClient()
    expect(second).not.toBe(first)
    expect(subject.getAmagiClient()).toBe(second)
    configMock.request = { timeout: 4321 }
    expect(subject.getAmagiClient()).not.toBe(second)
    expect(writes).toEqual([
      false,
      { host: '127.0.0.1', port: 7890, protocol: 'http', auth: null },
      { host: '127.0.0.1', port: 7890, protocol: 'http', auth: null },
      false
    ])
    expect(createClient).toHaveBeenCalledTimes(3)
    expect(fakeRequire.mock.calls.filter(([id]) => id === '@ikenxuan/amagi')).toHaveLength(1)
    expect(fakeRequire.mock.calls.filter(([id]) => id === '@ikenxuan/amagi/axios')).toHaveLength(4)
  })

  it('axios 加载失败只告警一次，后续调用不重试', () => {
    const failure = new Error('B8E axios 加载失败')
    fakeRequire.mockImplementation(id => {
      if (id === '@ikenxuan/amagi/axios') throw failure
      return rootModule
    })
    const first = subject.getAmagiClient()
    expect(subject.getAmagiClient()).toBe(first)
    configMock.request = { timeout: 9000 }
    subject.getAmagiClient()
    expect(fakeRequire.mock.calls).toEqual([['@ikenxuan/amagi'], ['@ikenxuan/amagi/axios']])
    expect(globalThis.logger.warn).toHaveBeenCalledExactlyOnceWith(
      `[amagi] 钉 amagi 的 axios 代理默认值失败，B站接口可能被代理环境变量劫持：${String(failure)}`
    )
    expect(writes).toEqual([])
    expect(createClient).toHaveBeenCalledTimes(2)
  })

  it('根模块加载失败原样抛出，下次重试且此前不写代理', () => {
    const failure = new Error('B8E 根模块加载失败')
    fakeRequire.mockImplementationOnce(() => { throw failure })
    let caught: unknown
    try {
      subject.getAmagiClient()
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(failure)
    expect(writes).toEqual([])
    expect(createClient).not.toHaveBeenCalled()
    subject.getAmagiClient()
    expect(fakeRequire.mock.calls).toEqual([
      ['@ikenxuan/amagi'], ['@ikenxuan/amagi'], ['@ikenxuan/amagi/axios']
    ])
  })

  it('枚举根入口成功时直接返回且不加缓存或 fallback', () => {
    expect(subject.loadAmagiEnums()).toBe(rootModule)
    expect(subject.loadAmagiEnums()).toBe(rootModule)
    expect(fakeRequire.mock.calls).toEqual([['@ikenxuan/amagi'], ['@ikenxuan/amagi']])
    expect(fakeRequire.resolve).not.toHaveBeenCalled()
  })

  it('枚举首级失败后按 axios 路径加载 fallback', () => {
    fakeRequire.mockImplementation(id => {
      operations.push(`require:${id}`)
      if (id === '@ikenxuan/amagi') throw new Error('B8E 首级失败')
      return rootModule
    })
    expect(subject.loadAmagiEnums()).toBe(rootModule)
    expect(operations).toEqual([
      'require:@ikenxuan/amagi', 'resolve:@ikenxuan/amagi/axios', `require:${fallbackEntry}`
    ])
  })

  it('枚举两级失败时抛出的仍是第二级原异常', () => {
    const failure = new Error('B8E 次级失败')
    fakeRequire.mockImplementation(id => {
      if (id === '@ikenxuan/amagi') throw new Error('B8E 首级失败')
      throw failure
    })
    let caught: unknown
    try {
      subject.loadAmagiEnums()
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(failure)
    expect(fakeRequire.mock.calls).toEqual([['@ikenxuan/amagi'], [fallbackEntry]])
    expect(fakeRequire.resolve).toHaveBeenCalledExactlyOnceWith('@ikenxuan/amagi/axios')
  })
})
