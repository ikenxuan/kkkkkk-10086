import { afterAll, afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import type { ProxyConfig, ResolvedProxy } from '../../src/types/config'

/**
 * 定时推送那条路上的接口错误卡片。
 *
 * 被测的三段逻辑（`parsePushTargets` / `getPushAdapterInfo` / `buildApiErrorImage` 的
 * 推送分支）在 `Base.ts` 里都是模块私有的，但它们唯一的调用点是 amagi 那层 Proxy ——
 * 而这个 Proxy 已经有现成的注入口（`new Base(e, overrides)` 的第二个参数，
 * 见 tests/unit/ffmpeg-options.test.ts）。所以这里不导出任何东西，直接从真实缝隙驱动：
 * 喂一个「业务码非 200」的假 fetcher，让 Proxy 自己走到出图那一步，
 * 再从 `Render()` 收到的 payload 上断言。这样连「Proxy 有没有把 pushContext
 * 当第 5 个参数传下去」也一并被钉住，导出私有函数是钉不到那一段的。
 */
const renderMock = vi.hoisted(() => vi.fn())

const configMock = vi.hoisted(() => ({
  cookies: {} as Record<string, string | null | undefined>,
  request: {} as Record<string, unknown>,
  pushlist: {},
  upload: {} as Record<string, unknown>,
  app: {} as Record<string, unknown>
}))

vi.mock('../../src/module/utils/render/Render', () => ({
  Render: renderMock
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: configMock,
  resolveProxy: (proxy: ProxyConfig | undefined): ResolvedProxy =>
    proxy?.switch
      ? { host: proxy.host, port: Number(proxy.port), protocol: proxy.protocol, auth: proxy.auth }
      : false
}))

vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {},
  baseHeaders: {}
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  bilibiliFetcher: new Proxy({}, { get: () => vi.fn() }),
  douyinFetcher: new Proxy({}, { get: () => vi.fn() }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/runtime/config', () => ({
  default: { masterQQ: [], master: [] }
}))

// BotName 必须是 TRSS-Yunzai：定时推送分支走 sendMasterMessage，
// 另一条分支会去 statBotId(Config.pushlist) 里翻推送统计，那跟本文件要验的事无关。
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: {
    BotName: 'TRSS-Yunzai',
    BotVersion: 'test-bot',
    version: 'test-plugin',
    pluginName: 'kkk',
    pluginPath: ''
  }
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { video: '' },
    removeFile: vi.fn(),
    getVideoFileSize: vi.fn(async () => 1),
    calculateBitrate: vi.fn(() => 100),
    registerVideoPreview: vi.fn()
  }
}))

const hotReloadMock = vi.hoisted(() => ({
  registrations: [] as Array<{ name: string, dispose: () => unknown }>
}))

vi.mock('../../src/module/hot-reload', () => ({
  registerDisposer: (name: string, dispose: () => unknown): void => {
    hotReloadMock.registrations.push({ name, dispose })
  }
}))

import type { AmagiError as AmagiErrorContract } from '@ikenxuan/amagi'
import { Base } from '../../src/module/utils/host/Base'
import type { AmagiFetchers } from '../../src/module/utils/primitives/types'
import { AmagiError } from '../../src/module/utils/amagi/soft-error'

/** `Bot` / `logger` / `segment` 在全局声明里都是必填，塞部分实现得先过一层 unknown */
const globalWithHost = globalThis as unknown as {
  Bot?: unknown
  logger?: unknown
  segment?: unknown
}

const originalBot = globalWithHost.Bot

/**
 * 一个「任何方法都抛同一个 error」的 fetcher 替身。
 *
 * 抛而不是返回失败信封：转信封那步在 `amagiClient` 的 Proxy 里，`Base.ts` 收到的
 * 已经是 `AmagiError`，它的 catch 只认 `instanceof`。所以这里必须抛真的那个类，
 * 换成本地同名 class 会让 Base 直接原样上抛、一张卡片都不出。
 */
const throwingFetcher = <T> (error: unknown): T =>
  new Proxy({}, {
    get: () => vi.fn().mockRejectedValue(error)
  }) as T

/** amagi 信封 `meta.endpoint` 记的是端点的 `def.name`，不是调用方的方法名 `fetchXxx` */
const ENDPOINT_OF = { douyin: 'douyin.videoWork', bilibili: 'bilibili.videoInfo' } as const

/**
 * 一个 amagi v7 失败信封抛出来的 `AmagiError`。
 *
 * 业务码写在 `error.platform.code`（v7 顶层已经没有 `code`），原始响应体写在 `error.raw`
 * —— 后者只有 `createClient({ debug: true })` 才会填，而 `-352` 的 `v_voucher` 只可能在那里。
 * @param platform 平台名，进 `meta.platform`，卡片的平台一格靠它；`meta.endpoint` 也按它取
 * @param code 平台业务码
 * @param message 平台原文
 * @param raw 原始响应体
 * @param classification amagi 判出来的大类与字符串码，默认按「平台侧报错」填
 */
const amagiError = (
  platform: keyof typeof ENDPOINT_OF,
  code: number,
  message: string,
  raw?: unknown,
  classification: { kind: AmagiErrorContract['kind'], code: AmagiErrorContract['code'] } =
  { kind: 'unavailable', code: 'PLATFORM_ERROR' }
): AmagiError => new AmagiError({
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
  meta: { platform, endpoint: ENDPOINT_OF[platform], requestId: 'req-card', attempts: 2, durationMs: 123 }
})

const failingFetcher = <T> (platform: keyof typeof ENDPOINT_OF, code: number, message: string, raw?: unknown): T =>
  throwingFetcher<T>(amagiError(platform, code, message, raw))

/**
 * 宿主 plugins/adapter/OneBotv11.js 的字段形状：适配器实例上只有 id / name，
 * id 是平台（"QQ"）、name 是协议标准（"OneBotv11"），协议端真名只在
 * get_version_info 的 app_name 里。`_isServer: true` 对应 TRSS 自己起
 * WebSocketServer、协议端反连进来那种挂法。
 */
const llOneBot = () => ({
  adapter: { id: 'QQ', name: 'OneBotv11' },
  version: { app_name: 'LLOneBot', app_version: '8.1.8', id: 'QQ', name: 'OneBotv11' },
  ws: { readyState: 1, send: () => {}, _isServer: true }
})

/** Karin 形状的适配器：几格结论都是现成的，用来和上面那个区分「信息是从哪来的」 */
const napCatBot = () => ({
  adapter: {
    name: 'NapCat.Onebot',
    version: '4.18.9',
    platform: 'qq',
    standard: 'onebot11',
    protocol: 'napcat',
    communication: 'webSocketServer'
  }
})

interface ErrorCardPayload {
  method?: string
  error?: { businessName?: string }
  logs?: Array<{ message: string }>
  amagi?: Record<string, unknown>
  adapterInfo?: {
    name: string
    version: string
    platform: string
    protocol: string
    standard: string
    communication: string
  }
}

/**
 * 把 `Bot[botId]` 摆成宿主那个形状：一个既能按账号索引、又带 sendMasterMsg 的对象
 * （TRSS-Yunzai 的 lib/bot.js 就是这么一个 Proxy）。
 */
const installBots = (bots: Record<string, unknown>): void => {
  globalWithHost.Bot = { sendMasterMsg: vi.fn(async () => undefined), ...bots }
}

/**
 * 驱动一次「抖音接口返回非 200」，返回 `Render()` 收到的卡片数据。
 *
 * 走抖音而不是 B站 只是因为它的触发条件更短（任何 AmagiError 都出卡片，
 * 不用过 B站公共码表）；两条分支传给 buildApiErrorImage 的第 5 个参数
 * 是同一个 `self.pushContext`。
 */
const errorCard = async (options: {
  pushContext?: { groupWithBot: string[] }
  event?: Record<string, unknown>
  bots?: Record<string, unknown>
} = {}): Promise<ErrorCardPayload> => {
  installBots(options.bots ?? {})

  const base = new Base(options.event as never, {
    douyinFetcher: failingFetcher<AmagiFetchers['douyin']>('douyin', 500, '抖音接口炸了')
  })
  base.pushContext = options.pushContext

  await expect(base.amagi.douyin.fetchVideoWork({ aweme_id: '1' })).rejects.toThrow('抖音接口炸了')

  // 不加这条的话，Render 压根没被调到时下面会拿到空 payload，
  // 「某一行不该出现」这类用例就会假通过。
  expect(renderMock).toHaveBeenCalledTimes(1)
  return renderMock.mock.calls[0][1] as ErrorCardPayload
}

/** 卡片上的上下文行。合成的群/用户两行就是 `logs` 里的条目，模板只是 data.logs.map */
const contextRows = async (
  options: Parameters<typeof errorCard>[0] = {}
): Promise<string[]> => {
  const payload = await errorCard(options)
  return (payload.logs ?? []).map(entry => entry.message)
}

/**
 * 同一件事走 B站那条分支。
 *
 * 两个分支各自独立调 buildApiErrorImage，第 5 个参数是分别写的两处 ——
 * 只驱动抖音的话，漏传 B站那一处的回归测不出来。
 */
const bilibiliErrorCard = async (
  pushContext: { groupWithBot: string[] },
  bots: Record<string, unknown> = {}
): Promise<ErrorCardPayload> => {
  installBots(bots)

  const base = new Base(undefined, {
    bilibiliFetcher: failingFetcher<AmagiFetchers['bilibili']>('bilibili', -352, 'B站接口炸了')
  })
  base.pushContext = pushContext

  await expect(base.amagi.bilibili.fetchVideoInfo({ bvid: 'BV1' })).rejects.toThrow('B站接口炸了')

  expect(renderMock).toHaveBeenCalledTimes(1)
  return renderMock.mock.calls[0][1] as ErrorCardPayload
}

const HOUR = 60 * 60 * 1000

/** 只往前走的假时钟：冷却表是模块级的，每例前跨过 1 小时，别的用例出过的卡才不会把这一例吞掉 */
let clock = Date.UTC(2030, 0, 1)
const advanceClock = (ms: number): void => {
  clock += ms
  vi.setSystemTime(clock)
}

beforeEach(() => {
  advanceClock(2 * HOUR)
  renderMock.mockReset()
  renderMock.mockResolvedValue(['image'])
  globalWithHost.logger = {
    warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn(), mark: vi.fn()
  }
  globalWithHost.segment = { image: vi.fn(file => ({ type: 'image', file })) }
  configMock.cookies = {}
  configMock.request = {}
})

afterEach(() => {
  vi.useRealTimers()
  globalWithHost.Bot = originalBot
})

afterAll(() => {
  hotReloadMock.registrations.length = 0
})

describe('push error card target rows', () => {
  it('shows the target group a scheduled push was aiming at', async () => {
    // 定时推送没有事件对象，但目标群号在推送配置里是有的（`群号:机器人账号`）。
    // 原来这条路上整张卡片一个群号都没有，只能看出「哪个接口挂了」。
    expect(await contextRows({ pushContext: { groupWithBot: ['114514:2854196310'] } }))
      .toEqual(['群: 114514'])
  })

  it('keeps the user row absent on the push path', async () => {
    // 这是刻意的不变量：cron 触发的推送确实没有触发者，
    // 所以走的是 buildContextLogEntries(groupId, undefined) 而不是让
    // buildEventContextLogEntries 去凭空造一行。
    // 同一口径在 tests/unit/error-handler.test.ts 里由 contextRows(undefined) 钉着。
    const rows = await contextRows({ pushContext: { groupWithBot: ['114514:2854196310'] } })

    expect(rows.some(row => row.startsWith('用户'))).toBe(false)
    // 占位串也不许出现 —— 旧实现在这条路上印的是「群: private / 用户: unknown」
    expect(rows.join('\n')).not.toContain('private')
    expect(rows.join('\n')).not.toContain('unknown')
  })

  it('lists one group row per target, in config order', async () => {
    // `group_id` 是 string[]，一个订阅推多个群是合法配置（见 config/default_config
    // 里那两份 pushlist 的注释），只是线上常见形态恰好是一群一订阅。
    // 顺序照配置原样，不排序：卡片是给人对着配置文件看的。
    expect(await contextRows({
      pushContext: { groupWithBot: ['114514:2854196310', '1919810:2854196310', '456:789'] }
    })).toEqual(['群: 114514', '群: 1919810', '群: 456'])
  })

  it('still shows the group when a config line omits the :botId half', async () => {
    // 两个平台自己的解析对这种残缺配置口径不一（douyin 直接丢掉、bilibili 留成空串），
    // 错误卡片这边一律保留：群号能显示就显示，机器人账号缺了只影响适配器那一区。
    const payload = await errorCard({ pushContext: { groupWithBot: ['114514'] } })

    expect((payload.logs ?? []).map(entry => entry.message)).toEqual(['群: 114514'])
    expect(payload.adapterInfo).toBeUndefined()
  })

  it('drops an entry that has no group id at all', async () => {
    // 只写了个冒号、或整行是空白的配置项不该在卡片上留一行「群: 」
    expect(await contextRows({ pushContext: { groupWithBot: ['', ':2854196310', '   '] } }))
      .toEqual([])
  })

  it('tolerates surrounding whitespace in a config line', async () => {
    expect(await contextRows({ pushContext: { groupWithBot: [' 114514 : 2854196310 '] } }))
      .toEqual(['群: 114514'])
  })

  it('carries the structured amagi detail for the diagnosis block', async () => {
    // 这条路拿到的是 toApiErrorRecord 拆好的记录，契约在 error、信封在 envelope，两样都得接上
    const payload = await errorCard({ pushContext: { groupWithBot: ['114514:2854196310'] } })

    expect(payload.amagi).toMatchObject({
      platform: 'douyin',
      kind: 'unavailable',
      code: 'PLATFORM_ERROR',
      reason: '抖音接口炸了',
      retryable: false,
      platformCode: '500',
      requestId: 'req-card',
      attempts: 2,
      durationMs: 123,
      // 接口格先认信封的 meta.endpoint，主人才能拿它去对 amagi 的 `api:error` 日志；方法名由标题承担
      endpoint: 'douyin.videoWork'
    })
  })

  it('keeps the caller method name in the card title', async () => {
    // 模板标题取 `businessName || method`：接口格改印 endpoint 之后，推送卡上只剩这里还能看出是哪个 fetcher 挂的
    const payload = await errorCard({ pushContext: { groupWithBot: ['114514:2854196310'] } })

    expect(payload.method).toBe('fetchVideoWork')
    expect(payload.error?.businessName).toBe('fetchVideoWork')
  })

  it('falls back to the caller platform when the envelope carries no meta', async () => {
    // toFailureEnvelope 的合成分支照传 result.meta，残缺信封到这里时 meta 是 undefined，平台名只剩调用方知道
    installBots({})
    const base = new Base(undefined, {
      douyinFetcher: throwingFetcher<AmagiFetchers['douyin']>(new AmagiError({
        success: false,
        error: { kind: 'unknown', code: 'UNKNOWN_ERROR', message: '请求失败', retryable: false, platform: { code: 500 } },
        message: '请求失败'
      }))
    })
    base.pushContext = { groupWithBot: ['114514:2854196310'] }

    await expect(base.amagi.douyin.fetchVideoWork({ aweme_id: '1' })).rejects.toThrow('请求失败')

    expect(renderMock).toHaveBeenCalledTimes(1)
    const { amagi } = renderMock.mock.calls[0][1] as ErrorCardPayload
    // 没有 meta.endpoint 可认，接口格退回调用方的方法名
    expect(amagi).toMatchObject({ platform: 'douyin', endpoint: 'fetchVideoWork' })
    expect(amagi?.advice).toContain('稍后再试')
  })

  it('adds no context rows at all when there is neither event nor push context', async () => {
    // 回归护栏：这是改动之前的表现，也是「用户主动命令但事件为空」等场景的兜底
    expect(await contextRows()).toEqual([])
  })

  it('carries the push context through the Bilibili branch too', async () => {
    // 两条分支各自调 buildApiErrorImage，漏传其中一处的话只测抖音是发现不了的
    const payload = await bilibiliErrorCard(
      { groupWithBot: ['114514:2854196310'] },
      { 2854196310: llOneBot() }
    )

    expect((payload.logs ?? []).map(entry => entry.message)).toEqual(['群: 114514'])
    expect(payload.adapterInfo?.name).toBe('LLOneBot')
  })

  it('repeats the group rows in the plain-text fallback when rendering fails', async () => {
    // 渲染挂掉时这段文字是唯一的信息载体，不该比卡片少一行
    renderMock.mockRejectedValue(new Error('puppeteer 超时'))
    installBots({})

    const base = new Base(undefined, {
      douyinFetcher: failingFetcher<AmagiFetchers['douyin']>('douyin', 500, '抖音接口炸了')
    })
    base.pushContext = { groupWithBot: ['114514:2854196310', '1919810:2854196310'] }

    await expect(base.amagi.douyin.fetchVideoWork({ aweme_id: '1' })).rejects.toThrow('抖音接口炸了')

    const sendMasterMsg = (globalWithHost.Bot as { sendMasterMsg: ReturnType<typeof vi.fn> }).sendMasterMsg
    const text = String((sendMasterMsg.mock.calls[0]?.[0] as unknown[])?.join('\n'))
    expect(text).toContain('群: 114514')
    expect(text).toContain('群: 1919810')
    expect(text).not.toContain('用户')
  })
})

describe('push error card adapter info', () => {
  it('resolves the adapter through globalThis.Bot[botId] when there is no event', async () => {
    // 事件里的 `event.bot` 就是 `Bot[self_id]`（宿主 lib/bot.js 用 Proxy 暴露 Bot），
    // 所以按配置里的机器人账号主动去查，getAdapterInfo 不用改就能吃同一个对象。
    const payload = await errorCard({
      pushContext: { groupWithBot: ['114514:2854196310'] },
      bots: { 2854196310: llOneBot() }
    })

    expect(payload.adapterInfo).toMatchObject({
      name: 'LLOneBot',
      version: '8.1.8',
      platform: 'QQ',
      protocol: 'llonebot',
      standard: 'onebot11',
      communication: 'webSocketServer'
    })
  })

  it('leaves the adapter section off when the configured bot is not online', async () => {
    // 配置里写着账号但 Bot[botId] 取不到是真实场景（bot 掉线、或配置里留着已删的账号），
    // sendMasterMessage 里也为它单独打过一条 warn。这时候该整区不显示，
    // 而不是印一堆 unknown 冒充「查到了」。
    const payload = await errorCard({
      pushContext: { groupWithBot: ['114514:2854196310'] },
      bots: {}
    })

    expect(payload.adapterInfo).toBeUndefined()
    // 群号那行不受影响：机器人离线不代表不知道推给谁
    expect((payload.logs ?? []).map(entry => entry.message)).toEqual(['群: 114514'])
  })

  it('skips unresolvable targets and takes the first bot that is actually up', async () => {
    const payload = await errorCard({
      pushContext: {
        groupWithBot: ['114514', '1919810:2854196310', '456:10000']
      },
      bots: { 10000: llOneBot() }
    })

    // 前两个目标一个没有 botId、一个 Bot 里查不到，都跳过
    expect(payload.adapterInfo?.name).toBe('LLOneBot')
    // 群号行不受适配器解析影响，三个目标里有群号的两个都在
    expect((payload.logs ?? []).map(entry => entry.message)).toEqual(['群: 114514', '群: 1919810', '群: 456'])
  })
})

describe('推送路径只有 B站公共码出卡、其余原样抛', () => {
  // 事件为空才走公共码判据；原样抛用 toBe 判同一性：判据一旦抛出别的错（如 TypeError）这里就红
  const drive = async (error: AmagiError): Promise<number> => {
    installBots({})
    const base = new Base(undefined, { bilibiliFetcher: throwingFetcher<AmagiFetchers['bilibili']>(error) })
    base.pushContext = { groupWithBot: ['114514:2854196310'] }
    await expect(base.amagi.bilibili.fetchUserDynamicList({ host_mid: 1 })).rejects.toBe(error)
    return renderMock.mock.calls.length
  }

  // 100000 是表里的正数码，钉住「正数码一律算专属」这种想当然的简化
  it.each([[-352], [-412], [-101], [-500], [100000]])('公共码 %i 出一张卡', async code => {
    expect(await drive(amagiError('bilibili', code, '公共码'))).toBe(1)
  })

  // 冻结自 amagi 6.6.0 `bilibiliErrorCodeMap` 的 51 个键，独立写一份不从 Base 取：判据删改任一个码这里才会红
  const V6_BILIBILI_ERROR_CODES = [
    -1, -2, -3, -4, -101, -102, -103, -104, -105, -106, -107, -108, -110, -111, -112, -113, -114, -115,
    -304, -307, -352, -400, -401, -403, -404, -405, -409, -412, -500, -503, -504, -509,
    -616, -617, -625, -626, -628, -629, -632, -643, -650, -652, -658, -662, -688, -689, -701, -799, -8888,
    100000, 100003
  ]

  it.each(V6_BILIBILI_ERROR_CODES)('v6 码表的 %i 出一张卡', async code => {
    expect(await drive(amagiError('bilibili', code, '公共码'))).toBe(1)
  })

  // 只是「表外数字」的代表，用例不依赖它们的平台含义
  it.each([[53013], [62002]])('接口专属码 %i 不出卡、原样抛', async code => {
    expect(await drive(amagiError('bilibili', code, '专属码'))).toBe(0)
  })

  it.each([
    ['传输层失败（无平台码、无 HTTP，code=0）', { kind: 'network', code: 'NETWORK_ERROR' }, undefined],
    ['只有 HTTP 状态（502 网关页）', { kind: 'unavailable', code: 'PLATFORM_UNAVAILABLE' }, 502]
  ] as const)('%s 不出卡、原样抛', async (_name, cls, status) => {
    const error = new AmagiError({
      success: false,
      error: { ...cls, message: '断了', retryable: true, ...(status === undefined ? {} : { http: { status } }) },
      message: '断了',
      meta: { platform: 'bilibili', endpoint: 'bilibili.userDynamicList', requestId: 'r', attempts: 1, durationMs: 1 }
    })
    expect(await drive(error)).toBe(0)
  })
})

/**
 * 有事件时 Base 必须**原样抛**、一个字都不发。
 *
 * 原来这里自己渲一张卡再 `event.reply`，然后照旧 throw —— 于是同一个失败被上报两次：
 * 这张（被动回复、只有接口信封、没有采集日志），加上 wrapWithErrorHandler 那张
 * （带日志与真实堆栈）。私聊里主人就是触发者，两条前后脚落地。
 * 现在卡片只有 ErrorHandler 一个出口；Base 只保留无事件的推送路径。
 */
const eventPathGate = async (error: unknown): Promise<{ rendered: number, replied: number }> => {
  installBots({})
  const reply = vi.fn(async () => undefined)
  const base = new Base({ group_id: 114514, user_id: 1919810, bot: napCatBot(), reply } as never, {
    bilibiliFetcher: throwingFetcher<AmagiFetchers['bilibili']>(error)
  })

  await expect(base.amagi.bilibili.fetchVideoInfo({ bvid: 'BV1' })).rejects.toBe(error)

  return { rendered: renderMock.mock.calls.length, replied: reply.mock.calls.length }
}

describe('有事件时一律原样抛、不出卡', () => {
  it.each([
    // -352 带 voucher：riskControl 策略要拿它去走验证码流程。v7 下 `error.raw` 只有 debug 模式才有，这是 voucher 唯一还可能出现的位置
    ['-352 带 voucher', amagiError('bilibili', -352, '风控', { data: { v_voucher: 'v' } }, { kind: 'unknown', code: 'PLATFORM_ERROR' })],
    // -352 不带 voucher 才是实测常态（信封只有 {code, message, ttl}）；beta.10 的 bilibiliJudge 不特判它，落 unknown/PLATFORM_ERROR
    ['-352 不带 voucher', amagiError('bilibili', -352, '风控', { ttl: 1 }, { kind: 'unknown', code: 'PLATFORM_ERROR' })],
    // -412 是 IP 级限流，没有 voucher 也没有验证码可过，riskControl 不认它；beta.10 只把它判成 risk/RISK_CONTROL
    ['-412 IP 风控', amagiError('bilibili', -412, '请求被拦截 (客户端 ip 被服务端风控)', { ttl: 1 }, { kind: 'risk', code: 'RISK_CONTROL' })],
    // 在 B站公共码表里但不是风控类的码，同样不再由 Base 出卡
    ['非风控的公共码', amagiError('bilibili', -500, '服务器错误')]
  ])('%s', async (_name, error) => {
    expect(await eventPathGate(error)).toEqual({ rendered: 0, replied: 0 })
  })
})

describe('有事件时连抖音那条也不出卡', () => {
  it('哪怕同时设了 pushContext，也是原样抛、一个字不发', async () => {
    // 原来这里验的是「事件的群/用户两行不被订阅配置顶掉」。现在有事件就压根不出卡，
    // 那套场景判定改由 renderErrorReport 承担；无事件的推送路径仍然出卡，
    // 由上面 push error card target rows 覆盖。
    installBots({ 2854196310: llOneBot() })
    const reply = vi.fn(async () => undefined)
    const base = new Base({ group_id: 114514, user_id: 1919810, bot: napCatBot(), reply } as never, {
      douyinFetcher: failingFetcher<AmagiFetchers['douyin']>('douyin', 500, '抖音接口炸了')
    })
    base.pushContext = { groupWithBot: ['999999:2854196310'] }

    await expect(base.amagi.douyin.fetchVideoWork({ aweme_id: '1' })).rejects.toThrow('抖音接口炸了')

    expect(renderMock).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })
})

/**
 * 定时推送的出卡去重：B站风控类与 -101 按「平台×码」，其余按「订阅×码」，冷却 1 小时、按第一张卡起算。
 *
 * 计数看 `Bot.sendMasterMsg`（主人真正收到几条）。每次失败都断言原样抛：去重只拦出卡，
 * 推送循环靠这个 throw 跳过当前订阅。
 */
describe('推送错误卡片去重', () => {
  const GROUP = ['114514:2854196310']
  const OTHER_GROUP = ['1919810:2854196310']

  const delivered = (): number =>
    (globalWithHost.Bot as { sendMasterMsg: ReturnType<typeof vi.fn> }).sendMasterMsg.mock.calls.length

  interface Subscription {
    groupWithBot?: string[]
    requestConfig?: { timeout: number, headers: { Cookie: string } }
  }

  const douyinFails = async (code: number, sec_uid: string, sub: Subscription = {}): Promise<void> => {
    const error = amagiError('douyin', code, '抖音推送失败')
    const base = new Base(undefined, { douyinFetcher: throwingFetcher<AmagiFetchers['douyin']>(error) })
    base.pushContext = sub.groupWithBot ? { groupWithBot: sub.groupWithBot } : undefined
    await expect(base.amagi.douyin.fetchUserProfile({ sec_uid }, sub.requestConfig)).rejects.toBe(error)
  }

  const bilibiliFails = async (code: number, host_mid: number, groupWithBot: string[]): Promise<void> => {
    const error = amagiError('bilibili', code, 'B站推送失败')
    const base = new Base(undefined, { bilibiliFetcher: throwingFetcher<AmagiFetchers['bilibili']>(error) })
    base.pushContext = { groupWithBot }
    await expect(base.amagi.bilibili.fetchUserDynamicList({ host_mid })).rejects.toBe(error)
  }

  beforeEach(() => {
    installBots({})
  })

  it('同一订阅同一个码一小时内只出一张卡', async () => {
    await douyinFails(500, 'a', { groupWithBot: GROUP })
    await douyinFails(500, 'a', { groupWithBot: GROUP })

    expect(delivered()).toBe(1)
    // 冷却命中时连渲染都跳过，不是渲完了不发
    expect(renderMock).toHaveBeenCalledTimes(1)
  })

  it('冷却按第一张卡起算，满一小时再出一张', async () => {
    await douyinFails(500, 'a', { groupWithBot: GROUP })
    advanceClock(HOUR - 1)
    await douyinFails(500, 'a', { groupWithBot: GROUP })
    expect(delivered()).toBe(1)

    // 被吞的那次不续期：距第一张整 1 小时就该再出
    advanceClock(1)
    await douyinFails(500, 'a', { groupWithBot: GROUP })
    expect(delivered()).toBe(2)
  })

  it('不同码、不同订阅互不吞', async () => {
    await douyinFails(500, 'a', { groupWithBot: GROUP })
    await douyinFails(400, 'a', { groupWithBot: GROUP })
    await douyinFails(500, 'a', { groupWithBot: OTHER_GROUP })

    expect(delivered()).toBe(3)
  })

  it('同一组群下两个博主报同一个码，各出一张', async () => {
    // pushContext 只有群号，键里没有 args[0] 的身份字段时，B 坏了会被 A 的冷却吞掉一小时
    await douyinFails(500, 'a', { groupWithBot: GROUP })
    await douyinFails(500, 'b', { groupWithBot: GROUP })

    expect(delivered()).toBe(2)
  })

  it('群的排列顺序不影响订阅键，也不改写调用方的数组', async () => {
    const config = ['2:20', '1:10']
    await douyinFails(500, 'a', { groupWithBot: config })
    await douyinFails(500, 'a', { groupWithBot: ['1:10', '2:20'] })

    expect(delivered()).toBe(1)
    // 这个数组就是用户配置里的 group_id，卡片上的群行按它原样排
    expect(config).toEqual(['2:20', '1:10'])
  })

  it('第二个参数（请求配置）不进订阅键', async () => {
    // Cookie 值是占位串；换了请求配置仍是同一个订阅，Cookie 也就不会出现在键里
    await douyinFails(500, 'a', { groupWithBot: GROUP, requestConfig: { timeout: 1, headers: { Cookie: 'fake-1' } } })
    await douyinFails(500, 'a', { groupWithBot: GROUP, requestConfig: { timeout: 2, headers: { Cookie: 'fake-2' } } })

    expect(delivered()).toBe(1)
  })

  // 期望码表手写一份不从 diagnostics 取：判据删掉任一个码这里才会红。-101 是账号级，Cookie 全局共用，与风控同按平台
  it.each([[-352], [-412], [-509], [-799], [-101]])('B站平台级码 %i 跨订阅只出一张（平台×码）', async code => {
    await bilibiliFails(code, 1, GROUP)
    await bilibiliFails(code, 2, OTHER_GROUP)

    expect(delivered()).toBe(1)
  })

  // -500 在公共码表里会出卡，但不是平台级：判据不能把整张公共码表都按平台去重
  it.each([[-500]])('B站普通公共码 %i 按订阅各出一张', async code => {
    await bilibiliFails(code, 1, GROUP)
    await bilibiliFails(code, 2, OTHER_GROUP)

    expect(delivered()).toBe(2)
  })

  it('同平台的 -101 与 -352 互不吞，各自跨订阅只出一张', async () => {
    await bilibiliFails(-101, 1, GROUP)
    await bilibiliFails(-352, 2, OTHER_GROUP)
    await bilibiliFails(-101, 3, OTHER_GROUP)
    await bilibiliFails(-352, 4, GROUP)

    expect(delivered()).toBe(2)
  })

  it('抖音没有风控码表，-352 也按订阅各出一张', async () => {
    await douyinFails(-352, 'a', { groupWithBot: GROUP })
    await douyinFails(-352, 'b', { groupWithBot: OTHER_GROUP })

    expect(delivered()).toBe(2)
  })

  it('-101 只对 B站算平台级，抖音 -101 按订阅各出一张', async () => {
    await douyinFails(-101, 'a', { groupWithBot: GROUP })
    await douyinFails(-101, 'b', { groupWithBot: OTHER_GROUP })

    expect(delivered()).toBe(2)
  })

  it('没有 pushContext、也取不到业务码时照样去重', async () => {
    // NaN 让 readAmagiFailureCode 返回 undefined；两段都落占位，不能因为 undefined 就绕过冷却
    await douyinFails(Number.NaN, 'a')
    await douyinFails(Number.NaN, 'a')

    expect(delivered()).toBe(1)
  })

  it('投递抛错不记冷却，下一次照常出卡', async () => {
    const sendMasterMsg = (globalWithHost.Bot as { sendMasterMsg: ReturnType<typeof vi.fn> }).sendMasterMsg
    sendMasterMsg.mockRejectedValueOnce(new Error('适配器断线'))
    const base = new Base(undefined, {
      douyinFetcher: failingFetcher<AmagiFetchers['douyin']>('douyin', 500, '抖音推送失败')
    })
    base.pushContext = { groupWithBot: GROUP }

    // 投递口自己的异常盖过原错误上抛，推送循环照样跳过这条订阅
    await expect(base.amagi.douyin.fetchUserProfile({ sec_uid: 'a' })).rejects.toThrow('适配器断线')
    await douyinFails(500, 'a', { groupWithBot: GROUP })

    expect(sendMasterMsg).toHaveBeenCalledTimes(2)
  })

  it('并发的同键失败只出一张卡', async () => {
    // 专栏推送用 Promise.all 同时取 info 与 content，同一个 id、同一份 pushContext；冷却等出卡完才记的话两张都会发
    const error = amagiError('bilibili', -500, '专栏取数失败')
    const base = new Base(undefined, { bilibiliFetcher: throwingFetcher<AmagiFetchers['bilibili']>(error) })
    base.pushContext = { groupWithBot: GROUP }

    const results = await Promise.allSettled([
      base.amagi.bilibili.fetchArticleInfo({ id: '1' }),
      base.amagi.bilibili.fetchArticleContent({ id: '1' })
    ])

    expect(results).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }])
    expect(delivered()).toBe(1)
  })

  describe('ERRMAP 过期回收', () => {
    const CAPTURE_KEY = '订阅:douyin:-:sec_uid=errmap-capture:500'
    const B_KEY = '订阅:douyin:-:sec_uid=errmap-b:500'
    const originalDescriptor = Object.getOwnPropertyDescriptor(Map.prototype, 'set')
    if (!originalDescriptor) throw new Error('ERRMAP_SET_DESCRIPTOR_MISSING')
    const nativeSet: (this: Map<unknown, unknown>, key: unknown, value: unknown) => Map<unknown, unknown> = Map.prototype.set
    let captured: Map<unknown, unknown> | undefined
    let setSpy: MockInstance<typeof nativeSet> | undefined

    const releaseObservation = (): void => {
      setSpy?.mockRestore()
      setSpy = undefined
      captured = undefined
    }

    const observePushErrorMap = async (
      start: () => Promise<void>,
      inspect: (map: Map<unknown, unknown>) => void | Promise<void>
    ): Promise<void> => {
      const captureAt = Date.now()
      let captures = 0
      const spy = vi.spyOn(Map.prototype, 'set')
      setSpy = spy
      spy.mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
        const result = nativeSet.call(this, key, value)
        if (key === CAPTURE_KEY && typeof value === 'number' && Number.isFinite(value) && value === captureAt) {
          captured = result
          captures++
          spy.mockRestore()
        }
        return result
      })
      try {
        await start()
        if (!captured) throw new Error('ERRMAP_TARGET_NOT_CAPTURED')
        expect(captures).toBe(1)
        expect(Object.getOwnPropertyDescriptor(Map.prototype, 'set')).toEqual(originalDescriptor)
        expect(Map.prototype.set).toBe(nativeSet)
        await inspect(captured)
      } finally {
        releaseObservation()
      }
    }

    const expectObservationReleased = (): void => {
      expect(captured).toBeUndefined()
      expect(setSpy).toBeUndefined()
      expect(Object.getOwnPropertyDescriptor(Map.prototype, 'set')).toEqual(originalDescriptor)
      expect(Map.prototype.set).toBe(nativeSet)
    }

    afterEach(() => {
      try {
        expectObservationReleased()
      } finally {
        releaseObservation()
      }
    })

    afterAll(() => {
      try {
        expectObservationReleased()
      } finally {
        releaseObservation()
      }
    })

    it('B 命中冷却前仍回收 A', async () => {
      await observePushErrorMap(() => douyinFails(500, 'errmap-capture'), async map => {
        advanceClock(1_800_000)
        await douyinFails(500, 'errmap-b')
        const tB = Date.now()
        advanceClock(1_800_000)
        await douyinFails(500, 'errmap-b')

        expect(map.has(CAPTURE_KEY), 'ERRMAP_EXPIRED_KEY_REMOVED').toBe(false)
        expect(map.get(B_KEY)).toBe(tB)
        expect(renderMock).toHaveBeenCalledTimes(2)
        expect(delivered()).toBe(2)
      })
    })

    it.each([
      { age: 3_599_999, present: true },
      { age: 3_600_000, present: false },
      { age: 3_600_001, present: false }
    ])('不同键触发 age=$age', async ({ age, present }) => {
      const t0 = Date.now()
      await observePushErrorMap(() => douyinFails(500, 'errmap-capture'), async map => {
        advanceClock(age)
        await douyinFails(500, 'errmap-trigger')

        expect(map.has(CAPTURE_KEY), `ERRMAP_BOUNDARY age=${age}`).toBe(present)
        expect(map.get(CAPTURE_KEY)).toBe(present ? t0 : undefined)
      })
    })

    it('只有墙钟前进不会回收旧键', async () => {
      const t0 = Date.now()
      await observePushErrorMap(() => douyinFails(500, 'errmap-capture'), async map => {
        advanceClock(3_600_001)
        expect(map.has(CAPTURE_KEY)).toBe(true)
        expect(map.get(CAPTURE_KEY)).toBe(t0)

        await douyinFails(500, 'errmap-trigger')
        expect(map.has(CAPTURE_KEY), 'ERRMAP_EXPIRED_KEY_REMOVED').toBe(false)
      })
    })

    it('窗口内保留在途占位且同键并发不重复出卡', async () => {
      const t0 = Date.now()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<string[]>()
      const work: Array<Promise<PromiseSettledResult<void>>> = []
      let results: Array<PromiseSettledResult<void>> = []
      const trackFailure = (sec_uid: string): Promise<PromiseSettledResult<void>> => {
        const result = douyinFails(500, sec_uid).then<PromiseSettledResult<void>, PromiseSettledResult<void>>(
          () => ({ status: 'fulfilled', value: undefined }),
          reason => ({ status: 'rejected', reason })
        )
        work.push(result)
        return result
      }
      renderMock.mockImplementationOnce(() => {
        entered.resolve()
        return release.promise
      })

      try {
        await observePushErrorMap(async () => {
          const first = trackFailure('errmap-capture')
          const state = await Promise.race([
            entered.promise.then(() => 'entered'),
            first.then(() => 'settled')
          ])
          expect(state, 'ERRMAP_RENDER_ENTERED').toBe('entered')
        }, async map => {
          advanceClock(1_800_000)
          await trackFailure('errmap-b')
          expect(map.get(CAPTURE_KEY)).toBe(t0)

          await trackFailure('errmap-capture')
          expect(map.get(CAPTURE_KEY)).toBe(t0)
          expect(renderMock).toHaveBeenCalledTimes(2)
          expect(delivered()).toBe(1)
        })
      } finally {
        release.resolve(['image'])
        results = await Promise.all(work)
        releaseObservation()
      }
      expect(results).toEqual([
        { status: 'fulfilled', value: undefined },
        { status: 'fulfilled', value: undefined },
        { status: 'fulfilled', value: undefined }
      ])
      expect(delivered()).toBe(2)
    })

    it('只执行本模块 disposer 并清空实际 Map', async () => {
      const registrations = hotReloadMock.registrations.filter(({ name }) => name === 'base:pushErrorCardSentAt')
      expect(registrations, 'ERRMAP_DISPOSER_REGISTERED_ONCE').toHaveLength(1)
      const registration = registrations[0]
      if (!registration) throw new Error('ERRMAP_DISPOSER_MISSING')

      await observePushErrorMap(() => douyinFails(500, 'errmap-capture'), async map => {
        await douyinFails(500, 'errmap-b')
        expect(map.has(CAPTURE_KEY)).toBe(true)
        expect(map.has(B_KEY)).toBe(true)

        await registration.dispose()
        expect(map.size, 'ERRMAP_DISPOSE_EMPTY').toBe(0)
      })
    })

    it('观测器捕获前失败仍恢复并释放', async () => {
      const abort = new Error('ERRMAP_ABORT_BEFORE_CAPTURE')
      const inspect = vi.fn()
      try {
        await expect(observePushErrorMap(async () => { throw abort }, inspect)).rejects.toBe(abort)
        expect(inspect).not.toHaveBeenCalled()
        expectObservationReleased()
      } finally {
        releaseObservation()
      }
    })

    it('观测器捕获后断言失败仍恢复并释放', async () => {
      let assertionError: unknown
      try {
        const rejection = await observePushErrorMap(() => douyinFails(500, 'errmap-capture'), map => {
          expect(Object.getOwnPropertyDescriptor(Map.prototype, 'set')).toEqual(originalDescriptor)
          expect(Map.prototype.set).toBe(nativeSet)
          try {
            expect(map.has(CAPTURE_KEY), 'ERRMAP_ASSERTION_SENTINEL').toBe(false)
          } catch (error: unknown) {
            assertionError = error
            throw error
          }
        }).then(() => undefined, (error: unknown) => error)

        expect(assertionError).toBeInstanceOf(Error)
        expect(rejection).toBe(assertionError)
        expect(rejection).toHaveProperty('message', expect.stringContaining('ERRMAP_ASSERTION_SENTINEL'))
        expectObservationReleased()
      } finally {
        releaseObservation()
      }
    })

    it('观测器透传非目标 Map 的原生行为', async () => {
      const otherMap = new Map<unknown, unknown>()
      const t0 = Date.now()
      await observePushErrorMap(async () => {
        expect(otherMap.set('other', 1)).toBe(otherMap)
        expect(otherMap.get('other')).toBe(1)
        expect(otherMap.size).toBe(1)
        otherMap.set(CAPTURE_KEY, 'not-a-timestamp')
        expect(captured).toBeUndefined()
        otherMap.set(CAPTURE_KEY, Date.now() - 1)
        expect(captured).toBeUndefined()
        expect(() => Reflect.apply(Map.prototype.set, {}, ['x', 1])).toThrow(TypeError)

        await douyinFails(500, 'errmap-capture')
      }, map => {
        expect(map).not.toBe(otherMap)
        expect(map.get(CAPTURE_KEY)).toBe(t0)
      })
    })
  })
})
