import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Config 是唯一的替身。amagi 本体不 mock —— 那四个 fetcher 走 `createRequire`，
 * `vi.mock` 拦不到 CommonJS 加载，写了只会给出「已隔离」的假象。
 */
const configMock = vi.hoisted(() => ({
  request: {} as Record<string, unknown> | undefined
}))

vi.mock('../../src/module/utils/Config', () => ({
  default: configMock
}))

const {
  AmagiError,
  bilibiliFetcher,
  buildAmagiRequestConfig,
  ensureAmagiEventBridge,
  softFetch,
  wrapAmagiClient
} = await import('../../src/module/utils/amagiClient')

const softErrorModule = await import('../../src/module/platform/common/softError')

const { listDisposers, runDisposers } = await import('../../src/module/hot-reload/index')

/** 跨代运行时挂在 globalThis 上（`hot-reload/runtime.ts:22`），撤销用例靠这个键把每一代隔开 */
const runtimeKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')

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
  it('code / data / rawError 逐字段取自信封', async () => {
    const envelope = failureEnvelope(12061)
    const client = wrapAmagiClient({ fetchComments: async () => envelope })

    const error = await client.fetchComments().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(AmagiError)
    const amagiError = error as InstanceType<typeof AmagiError>
    expect(amagiError.code).toBe(12061)
    expect(amagiError.data).toStrictEqual(envelope.data)
    expect(amagiError.rawError).toStrictEqual(envelope.error)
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

    expect(error.message).toBe('amagi:500')
  })

  it('message 和 amagiMessage 都没有时退到「请求失败」', async () => {
    const client = wrapAmagiClient({
      f: async () => ({ success: false, code: 500, message: '', data: null, error: null })
    })

    const error = await client.f().catch((err: unknown) => err) as Error

    expect(error.message).toBe('请求失败')
  })

  it('success 是 false 之外的非 true 值同样抛（判据是 !== true）', async () => {
    const client = wrapAmagiClient({
      f: async () => ({ success: false as boolean, code: 7, message: 'x', data: 1, error: 2 })
    })

    await expect(client.f()).rejects.toBeInstanceOf(AmagiError)
  })
})

describe('wrapAmagiClient 的放行路径', () => {
  it('成功信封原样返回', async () => {
    const envelope = successEnvelope({ aweme_id: '123' })
    const client = wrapAmagiClient({ f: async () => envelope })

    await expect(client.f()).resolves.toStrictEqual(envelope)
  })

  it('不是信封的返回值原样透传', async () => {
    // 三键缺一就不算信封：只有 success、或只有 code+message，都不该被当成失败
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
      _cookie: string,
      _config: Record<string, unknown>
    ) => successEnvelope(null))
    const client = wrapAmagiClient({ f: inner })

    await client.f({ bvid: 'BV1' }, 'cookie', { timeout: 1 })

    expect(inner).toHaveBeenCalledWith({ bvid: 'BV1' }, 'cookie', { timeout: 1 })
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

  it('配置改动立刻反映到下一次调用 —— 所以不需要 reloadConfig 那套', () => {
    // 上游的 reloadConfig / configSignature / registerAmagiReloadListener 是为
    // 「模块级单例 + 构造时读一次配置」服务的。这里没有陈旧快照，那套没有对应的问题可解。
    configMock.request = { timeout: 1000 }
    expect(buildAmagiRequestConfig().timeout).toBe(1000)

    configMock.request = { timeout: 2000 }
    expect(buildAmagiRequestConfig().timeout).toBe(2000)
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
 * `createRequire` 用的是 Node 的条件解析，而 vitest 会带上 `development` 条件；
 * amagi 的 exports map 里 `development` 指向 `./src/index.ts`，那个路径不在发布产物里
 * （package.json 的 `files` 只有 `dist/*`），于是必然 ERR_MODULE_NOT_FOUND。
 * 纯 Node 下（也就是线上）同一句 require 解析到 `dist/default/index.cjs`，四个导出齐全 ——
 * 已用独立脚本核对过：27 / 19 / 6 / 7 个方法。
 *
 * 所以这里只断言「导入这个模块没有加载期副作用」，真实 fetcher 的形状不在 vitest 覆盖范围内。
 */
describe('四平台 fetcher 导出是惰性的', () => {
  it('import 本模块不触发 amagi 加载', () => {
    // 上面 40 条用例全部通过本身就是证据：如果模块级就 require 了 amagi，
    // 这个文件在 import 阶段就会整体炸掉。这条把它固化成显式断言。
    expect(typeof bilibiliFetcher).toBe('object')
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
    expect(line).toContain('data={rawData}')
    expect(line).toContain('amagiError,cookieFingerprint')
    // 值里可能带 cookie 指纹一类东西，只能出现键名
    expect(line).not.toContain('a1b2c3')
  })

  it('实测的 -352 形状（没有 data 键）也记得下来', async () => {
    // 真机探针拿到的响应体就是 `{code, message, ttl}`，data 是 undefined
    await callWith({ success: false as const, code: -352, message: '风控校验失败', ttl: 1 })

    expect(vi.mocked(globalThis.logger.warn).mock.calls[0]?.[0]).toContain('data={undefined}')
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

describe('amagi 事件旁路日志', () => {
  type Listener = (data: unknown) => void

  /**
   * 假 emitter：按事件名存监听器，好手动触发并数装了几次。
   * @param listeners 监听器表，原地被改
   * @param withOff 传 false 复现老版本 amagi —— emitter 上只有 `on`
   */
  const fakeModule = (listeners: Map<string, Listener[]>, withOff = true) => {
    const on = (event: string, listener: Listener): void => {
      const bucket = listeners.get(event) ?? []
      bucket.push(listener)
      listeners.set(event, bucket)
    }
    const off = (event: string, listener: Listener): void => {
      const bucket = listeners.get(event) ?? []
      const at = bucket.indexOf(listener)
      // 按函数对象身份删：摘错了这里就找不到，等于把「重新构造箭头函数」那种写法钉住
      if (at >= 0) bucket.splice(at, 1)
      listeners.set(event, bucket)
    }

    return (withOff ? { amagiEvents: { on, off } } : { amagiEvents: { on } }) as never
  }

  /** 装好桥并返回监听器表 */
  const bridge = (): Map<string, Listener[]> => {
    const listeners = new Map<string, Listener[]>()
    ensureAmagiEventBridge(fakeModule(listeners))
    return listeners
  }

  const fire = (listeners: Map<string, Listener[]>, event: string, data: unknown): void => {
    for (const listener of listeners.get(event) ?? []) listener(data)
  }

  beforeEach(() => {
    globalThis.logger = {
      trace: vi.fn(), debug: vi.fn(), mark: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn()
    } as unknown as typeof logger
  })

  /*
    这里只能验「拿到事件之后怎么记」和「装几次」。「订阅对了哪一个 emitter」在 vitest 下
    验不了：`require('@ikenxuan/amagi')` 会命中 exports 的 `development` 条件、去找未发布的
    `src/index.ts` 而直接抛。生产上那条约束靠 amagiClient 里的注释和 `loadAmagiModule`
    这唯一取值口守着 —— 静态 import 会拿到 index.mjs 里另一个空 emitter。
  */
  it('把真实业务码记成一行，而不是打成对象', () => {
    const listeners = bridge()

    fire(listeners, 'api:error', {
      platform: 'douyin',
      methodType: 'videoWork',
      // 抖音失败信封的 code 恒为 500，真码只在这个字段上出现过一次
      errorCode: 2154,
      errorMessage: '抖音数据获取失败'
    })

    const line = vi.mocked(globalThis.logger.warn).mock.calls.at(-1)?.[0] as string
    expect(line).toContain('douyin/videoWork')
    expect(line).toContain('errorCode=2154')
    expect(line).not.toContain('[object Object]')
  })

  it('errorCode 缺席时写「无」而不是 undefined', () => {
    // 网络错误 / ck 失效 / 内容过滤三条路的 payload 上没有 status_code
    const listeners = bridge()

    fire(listeners, 'api:error', { platform: 'douyin', methodType: 'videoWork', errorMessage: '抖音数据获取失败' })

    expect(vi.mocked(globalThis.logger.warn).mock.calls.at(-1)?.[0]).toContain('errorCode=无')
  })

  it('装一次就够：同一个 emitter 不会让失败记两行', () => {
    const listeners = new Map<string, Listener[]>()
    const module = fakeModule(listeners)

    ensureAmagiEventBridge(module)
    ensureAmagiEventBridge(module)

    // 每个事件都只能有一个监听器，否则同一条 amagi 日志会被记成两行
    for (const [event, bucket] of listeners) {
      expect(bucket, `${event} 装了不止一次`).toHaveLength(1)
    }
  })

  it('这个 amagi 版本没有 emitter 时静默跳过', () => {
    expect(() => ensureAmagiEventBridge({} as never)).not.toThrow()
  })

  describe('log:* 五条转发', () => {
    // amagi 内部的日志全走事件总线，不订阅等于插件侧完全看不见它在干什么
    it.each([
      ['log:debug', 'debug'],
      ['log:info', 'info'],
      ['log:mark', 'mark'],
      ['log:warn', 'warn'],
      ['log:error', 'error']
    ] as const)('%s 转发到 kkkLogger.%s', (event, level) => {
      const listeners = bridge()

      fire(listeners, event, { level: level === 'error' ? 'error' : 'info', message: '请求已发出', timestamp: new Date() })

      const line = vi.mocked(globalThis.logger[level]).mock.calls.at(-1)?.[0] as string
      expect(line).toContain('请求已发出')
      // 上下文进消息体：LOG_ID 是定宽的，塞进去会被宿主 makeLogID 截断
      expect(line).toContain('[amagi]')
    })

    it('级别按事件名定，不看 data.level', () => {
      // 事件名才是订阅时就确定的事实；payload 里的 level 是上游另写的一份，可能对不上
      const listeners = bridge()

      fire(listeners, 'log:error', { level: 'info', message: '上游写岔了', timestamp: new Date() })

      expect(vi.mocked(globalThis.logger.error)).toHaveBeenCalled()
      expect(vi.mocked(globalThis.logger.info)).not.toHaveBeenCalled()
    })

    it('老版本只有 api:error、从不 emit log:* 时照样能用', async () => {
      // amagiEvents 是真 EventEmitter：订阅一个没人 emit 的事件名不会抛，
      // 那些监听器只是永不触发。所以「老版本没有 log:*」不需要额外的兼容分支
      const { EventEmitter } = await import('node:events')
      const events = new EventEmitter()

      expect(() => ensureAmagiEventBridge({ amagiEvents: events } as never)).not.toThrow()

      events.emit('api:error', { platform: 'douyin', methodType: 'videoWork', errorMessage: '还能记' })

      expect(vi.mocked(globalThis.logger.warn).mock.calls.at(-1)?.[0]).toContain('douyin/videoWork')
    })

    it('args 超大时被节流，不把采集窗口冲垮', () => {
      // log-context 的环形缓冲丢最旧的，一条整响应体会把离故障最近的几行全挤掉
      const listeners = bridge()
      const huge = 'x'.repeat(50_000)

      fire(listeners, 'log:info', { level: 'info', message: '响应体', args: [huge], timestamp: new Date() })

      const line = vi.mocked(globalThis.logger.info).mock.calls.at(-1)?.[0] as string
      expect(line.length).toBeLessThan(2000)
      expect(line).toContain('已截断')
    })

    it('args 项数超限时记成条数', () => {
      const listeners = bridge()

      fire(listeners, 'log:info', { level: 'info', message: '多参数', args: [1, 2, 3, 4, 5], timestamp: new Date() })

      expect(vi.mocked(globalThis.logger.info).mock.calls.at(-1)?.[0]).toContain('另有 2 项')
    })

    it('没有 args 时不拖个空尾巴', () => {
      const listeners = bridge()

      fire(listeners, 'log:info', { level: 'info', message: '干净一行', timestamp: new Date() })

      expect(vi.mocked(globalThis.logger.info).mock.calls.at(-1)?.[0]).toBe('[amagi] 干净一行')
    })

    it('循环引用的 args 不把日志本身炸掉', () => {
      const listeners = bridge()
      const circular: Record<string, unknown> = { name: '自引用' }
      circular.self = circular

      expect(() => fire(listeners, 'log:warn', { level: 'warn', message: '带环', args: [circular], timestamp: new Date() })).not.toThrow()
      expect(vi.mocked(globalThis.logger.warn)).toHaveBeenCalled()
    })

    it('listener 内部抛错不外溢给业务', () => {
      // 日志失败不能替换业务错误：emit 触发点在 amagi 的请求链路里
      const listeners = bridge()
      globalThis.logger = {
        info: () => { throw new Error('logger 自己炸了') }
      } as unknown as typeof logger

      expect(() => fire(listeners, 'log:info', { level: 'info', message: '随便', timestamp: new Date() })).not.toThrow()
    })
  })

  describe('跨代撤销', () => {
    /**
     * 换代等于换一张模块缓存表，`resetModules` 是最接近的替身：amagiClient 重新求值后拿到空的
     * `bridgedEmitters` / `activeBridges`，并把 disposer 重新登记进当代 runtime。
     * 每个用例各自换代是必须的 —— `runDisposers()` 会清空整张登记表，共用一份的话第二个用例就没得跑。
     * @returns 重新求值后的 amagiClient 导出
     */
    const reloadAmagiClient = async (): Promise<typeof import('../../src/module/utils/amagiClient')> => {
      vi.resetModules()
      return await import('../../src/module/utils/amagiClient')
    }

    const apiError = { platform: 'douyin', methodType: 'videoWork', errorMessage: '抖音数据获取失败' }

    afterEach(() => {
      // 跨代状态挂 globalThis，不清会把这里登记 / 清空的那张表串给别的用例
      delete (globalThis as Record<PropertyKey, unknown>)[runtimeKey]
    })

    it('模块级登记了 amagi:eventBridge', async () => {
      await reloadAmagiClient()

      expect(listDisposers()).toContain('amagi:eventBridge')
    })

    it('跑 disposer 真把监听摘了，重载后不会同一条记两行', async () => {
      const listeners = new Map<string, Listener[]>()
      const events = fakeModule(listeners)
      const { ensureAmagiEventBridge: install } = await reloadAmagiClient()
      install(events)

      fire(listeners, 'api:error', apiError)
      expect(vi.mocked(globalThis.logger.warn)).toHaveBeenCalledTimes(1)

      expect((await runDisposers()).failed).toBe(0)
      fire(listeners, 'api:error', apiError)

      // 摘的必须是装上去的那个函数对象：改成重新构造一遍同样的箭头函数，这里就是两行
      expect(vi.mocked(globalThis.logger.warn)).toHaveBeenCalledTimes(1)
      expect(listeners.get('api:error')).toHaveLength(0)
    })

    it('撤销之后同一个 emitter 还能重新装上', async () => {
      const listeners = new Map<string, Listener[]>()
      const events = fakeModule(listeners)
      const { ensureAmagiEventBridge: install } = await reloadAmagiClient()

      install(events)
      expect((await runDisposers()).failed).toBe(0)

      // 少掉 bridgedEmitters.delete 的话守卫还记着这个 emitter，重装变成空操作、事件从此全丢
      install(events)
      fire(listeners, 'api:error', apiError)

      expect(vi.mocked(globalThis.logger.warn)).toHaveBeenCalledTimes(1)
    })

    it('emitter 上没有 off 时撤销不算失败，只是摘不掉', async () => {
      const listeners = new Map<string, Listener[]>()
      const { ensureAmagiEventBridge: install } = await reloadAmagiClient()
      install(fakeModule(listeners, false))

      // runDisposers 自己 try/catch，抛错只体现在 failed 上，不会真扔出来
      expect((await runDisposers()).failed).toBe(0)
      // 老版本 amagi 没有 off：退化成摘不掉，重载后仍会重复记行，插件侧无解
      expect(listeners.get('api:error')).toHaveLength(1)
    })
  })
})
