import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  appendLog,
  createLogContext,
  parseLogsToStructured
} from '../../src/module/utils/ErrorHandler/log-context'
import {
  getAdapterInfo,
  getAdapterLogoPath,
  resolveBotAdapter
} from '../../src/module/utils/ErrorHandler/adapter'
import { kkkLogger } from '../../src/module/utils/primitives/logger'
import { formatBuildTime } from '../../src/module/tooling/build-metadata'

const versionState = vi.hoisted(() => ({ BotName: 'TRSS-Yunzai' as 'Miao-Yunzai' | 'TRSS-Yunzai' }))
// 真 Version 按 Bot.uin 判宿主，这里要两种宿主各跑一遍
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { get BotName () { return versionState.BotName } }
}))

// globalThis.logger 在全局声明里是必填的 Logger，所以只能先转成 unknown 再转成
// 带可选 logger 的形状，否则塞部分实现的 mock 会报 TS2740。
const globalWithLogger = globalThis as unknown as { logger?: unknown }

const originalLogger = globalWithLogger.logger

afterEach(() => {
  globalWithLogger.logger = originalLogger
})

describe('error handler context logs', () => {
  // 采集入口是 kkkLogger，不是全局 logger：`Bot.makeLog` 打的是内层 `logger.logger[level]`，
  // 包外层采不到（CLAUDE.md「宿主 Yunzai 的语义」），所以这里必须经插件自己的日志出口。
  it('captures logs from concurrent async contexts without mixing entries', async () => {
    const hostLogger = {
      info: (...args: unknown[]) => args,
      warn: (...args: unknown[]) => args
    }
    globalWithLogger.logger = hostLogger

    const first = createLogContext()
    const second = createLogContext()

    await Promise.all([
      first.run(async () => {
        kkkLogger.info('first:start')
        await new Promise(resolve => setTimeout(resolve, 5))
        kkkLogger.warn('first:end')
      }),
      second.run(async () => {
        kkkLogger.info('second:start')
        await new Promise(resolve => setTimeout(resolve, 1))
        kkkLogger.warn('second:end')
      })
    ])

    expect(first.logs().map(log => log.message)).toEqual(['first:start', 'first:end'])
    expect(second.logs().map(log => log.message)).toEqual(['second:start', 'second:end'])
  })

  // 没有宿主 Bot 时 kkkLogger 要回落到全局 logger，否则这些日志在宿主启动早期整段消失
  it('falls back to the global logger when the host Bot is not ready', () => {
    const calls: Array<[string, unknown[]]> = []
    globalWithLogger.logger = {
      info: (...args: unknown[]) => calls.push(['info', args]),
      warn: (...args: unknown[]) => calls.push(['warn', args])
    }
    const originalBot = (globalThis as unknown as { Bot?: unknown }).Bot
    delete (globalThis as unknown as { Bot?: unknown }).Bot

    try {
      kkkLogger.info('宿主未就绪', 42)
      expect(calls).toEqual([['info', ['宿主未就绪', 42]]])
    } finally {
      if (originalBot !== undefined) (globalThis as unknown as { Bot?: unknown }).Bot = originalBot
    }
  })

  // 宿主就绪时必须走 Bot.makeLog，才能拿到 [kkk] 对齐前缀和宿主的 Loging 序列化
  it('routes through Bot.makeLog with the plugin log id once the host is ready', () => {
    const makeLog = vi.fn()
    const originalBot = (globalThis as unknown as { Bot?: unknown }).Bot
    ;(globalThis as unknown as { Bot?: unknown }).Bot = { makeLog }

    try {
      kkkLogger.error('渲染失败', new Error('boom'))
      expect(makeLog).toHaveBeenCalledWith('error', ['渲染失败', expect.any(Error)], 'kkk')
    } finally {
      if (originalBot === undefined) delete (globalThis as unknown as { Bot?: unknown }).Bot
      else (globalThis as unknown as { Bot?: unknown }).Bot = originalBot
    }
  })

  it('converts host log lines into handler error entries', () => {
    expect(parseLogsToStructured([
      '[12:00:00.123][INFO] 请求开始',
      '[12:00:00.124][ERRO] 请求失败',
      '[12:00:00.125][TRAC] 不应显示'
    ])).toEqual([
      { timestamp: '12:00:00.123', level: 'INFO', message: '请求开始', raw: '[12:00:00.123][INFO] 请求开始' },
      { timestamp: '12:00:00.124', level: 'ERRO', message: '请求失败', raw: '[12:00:00.124][ERRO] 请求失败' }
    ])
  })

  it('drops captured entries and the dropped count on destroy', () => {
    const ctx = createLogContext({ maxEntries: 1 })
    ctx.run(() => {
      appendLog('INFO', ['a'])
      appendLog('INFO', ['b'])
    })
    expect(ctx.logs().map(entry => entry.message)).toEqual(['……更早的 1 条日志超出采集预算已丢弃', 'b'])

    ctx.destroy()
    expect(ctx.logs()).toEqual([])
  })

  it('stops capturing after destroy', () => {
    const ctx = createLogContext()
    ctx.destroy()
    ctx.run(() => appendLog('INFO', ['c']))

    expect(ctx.logs()).toEqual([])
  })

  it('leaves snapshots taken before destroy intact', () => {
    const ctx = createLogContext({ maxEntries: 1 })
    ctx.run(() => {
      appendLog('INFO', ['a'])
      appendLog('INFO', ['b'])
    })
    const before = ctx.logs()
    ctx.destroy()

    expect(before).toHaveLength(2)
  })
})

describe('adapter metadata', () => {
  // TRSS-Yunzai 的 ws 适配器在 connect 时把连接对象挂到 `bot.ws`。`ws` 包只在客户端实例上写
  // `url`（lib/websocket.js 的 initAsClient），服务端 accept 出来的连接没有这个属性
  // —— 「通信方式」那格就是靠这一点分方向的，两个 mock 各代表一个方向。
  const acceptedSocket = { readyState: 1, send: () => {} }
  const dialedSocket = { readyState: 1, send: () => {}, url: 'ws://127.0.0.1:8080/Milky' }

  it('reads the implementation name, protocol and transport off a TRSS-Yunzai OneBot v11 event', () => {
    // 字段形状照抄宿主 plugins/adapter/OneBotv11.js：适配器实例上只有 id / name，
    // id 是平台（"QQ"）、name 是协议标准（"OneBotv11"），协议端真名只在
    // get_version_info 的 app_name 里。之前 name 取 adapter.name，于是接 LLOneBot、
    // 接 NapCat、接 Lagrange 全都显示成 "OneBotv11"，protocol 又拿 adapter.id 兜底成了 "QQ"。
    const info = getAdapterInfo({
      adapter_id: 'QQ',
      adapter_name: 'OneBotv11',
      bot: {
        adapter: { id: 'QQ', name: 'OneBotv11' },
        version: { app_name: 'LLOneBot', app_version: '8.1.8', id: 'QQ', name: 'OneBotv11' },
        ws: acceptedSocket
      }
    })

    expect(info?.name).toBe('LLOneBot')
    expect(info?.version).toBe('8.1.8')
    expect(info?.platform).toBe('QQ')
    expect(info?.protocol).toBe('llonebot')
    expect(info?.standard).toBe('onebot11')
    expect(info?.communication).toBe('webSocketServer')
    // name 停在 "OneBotv11" 上时这里只能命中通用的 onebot.png
    expect(info ? getAdapterLogoPath(info) : undefined).toBe('/image/other/handlerError/llonebot.webp')
  })

  it('keeps the adapter-provided fields when the host already resolved them', () => {
    // Karin 的 bot.adapter 自带 platform/standard/protocol/communication，上游卡片直接读它，
    // 抹平逻辑不能把这些现成结论盖掉。
    const info = getAdapterInfo({
      bot: {
        adapter: {
          id: 'QQ',
          name: 'NapCat.Onebot',
          version: '4.18.9',
          platform: 'qq',
          standard: 'onebot11',
          protocol: 'napcat',
          communication: 'webSocketServer'
        }
      }
    })

    expect(info).toMatchObject({
      name: 'NapCat.Onebot',
      version: '4.18.9',
      platform: 'qq',
      standard: 'onebot11',
      protocol: 'napcat',
      communication: 'webSocketServer'
    })
  })

  it('tells an outbound WebSocket client apart from a socket our own server accepted', () => {
    // Milky 适配器是 `new WebSocket(url)` 主动外连（宿主 plugins/adapter/Milky.js），
    // 且 bot.version.id 放的是 impl_name —— Milky 只是协议标准，真正的实现在那里面。
    const info = getAdapterInfo({
      adapter_id: 'Milky',
      adapter_name: 'Milky',
      bot: {
        adapter: { id: 'Milky', name: 'Milky' },
        version: { id: 'Lagrange.Milky', name: 'Milky', version: 'Lagrange.Milky v1.0.0' },
        ws: dialedSocket
      }
    })

    expect(info?.communication).toBe('webSocketClient')
    expect(info?.standard).toBe('milky')
    expect(info?.protocol).toBe('lagrange')
  })

  it('leaves the protocol unknown instead of falling back to the platform id', () => {
    // get_version_info 没拿到（协议端不支持或超时）时 bot.version 只剩宿主塞的 id/name，
    // 这时候认不出协议实现就该照实说 unknown，而不是把平台名摆到「协议实现」那格去。
    // 适配器名取 ICQQ（宿主 plugins/ICQQ-Plugin/index.js:64）：它是唯一一个名字里不含
    // 任何协议标识的适配器，换成 OneBotv11 会被 PROTOCOL_RULES 直接认出来，验不到这条。
    const info = getAdapterInfo({
      adapter_id: 'QQ',
      bot: { adapter: { id: 'QQ', name: 'ICQQ' } }
    })

    expect(info?.platform).toBe('QQ')
    expect(info?.protocol).toBe('unknown')
    expect(info?.communication).toBe('unknown')
  })

  it.each([
    ['无内部连接', {}],
    ['有内部 WebSocket', { ws: dialedSocket }]
  ] as const)('ICQQ 直调 SDK 时显示 sdk：%s', (_, sdk) => {
    const info = getAdapterInfo({ bot: { adapter: { id: 'QQ', name: 'ICQQ' }, sdk } })

    expect(info?.communication).toBe('sdk')
  })

  it.each(['communication', 'transport'])('ICQQ 显式声明的 %s 优先于 SDK 推断', field => {
    const info = getAdapterInfo({
      bot: { adapter: { id: 'QQ', name: 'ICQQ', [field]: 'RPC' }, sdk: { ws: dialedSocket } }
    })

    expect(info?.communication).toBe('RPC')
  })

  it('只有 QQ 平台、只有 sendApi 或没有通信信息时保持 unknown', () => {
    expect(getAdapterInfo({ adapter_id: 'QQ' })?.communication).toBe('unknown')
    expect(getAdapterInfo({ bot: { sendApi: async () => ({}) } })?.communication).toBe('unknown')
    expect(getAdapterInfo({ bot: {} })?.communication).toBe('unknown')
  })

  it.each([
    ['readline SDK', {}],
    ['SDK 带 WebSocket', { ws: dialedSocket }]
  ] as const)('标准输入按 stdin 识别：%s', (_, sdk) => {
    const info = getAdapterInfo({ bot: { adapter: { id: 'stdin', name: '标准输入' }, sdk } })

    expect(info?.communication).toBe('stdin')
  })

  it('Milky 明确将 ws 置为 null 时识别为 webhook', () => {
    const info = getAdapterInfo({ bot: { adapter: { id: 'Milky', name: 'Milky' }, ws: null } })

    expect(info?.communication).toBe('webhook')
  })

  it('Milky 缺少 ws 时保持 unknown', () => {
    const info = getAdapterInfo({ bot: { adapter: { id: 'Milky', name: 'Milky' } } })

    expect(info?.communication).toBe('unknown')
  })

  it('QQBot 当前实例命中 appid 登记表时识别为 webhook', () => {
    const adapter = { id: 'QQBot', name: 'QQBot', appid: {} as Record<string, unknown> }
    const bot = { adapter, sdk: {}, info: { id: '10001', appid: '20001' } }
    adapter.appid[bot.info.appid] = bot

    expect(getAdapterInfo({ bot })?.communication).toBe('webhook')
  })

  it('QQBot 的 appid 登记了另一个 bot 时保持 unknown', () => {
    const adapter = { id: 'QQBot', name: 'QQBot', appid: {} as Record<string, unknown> }
    const bot = { adapter, sdk: {}, info: { id: '10001', appid: '20001' } }
    adapter.appid[bot.info.appid] = { ...bot }

    expect(getAdapterInfo({ bot })?.communication).toBe('unknown')
  })

  it.each(['communication', 'transport', 'mode'])('显式 %s 的 grpc 优先于 stdin、webhook 与 WebSocket 推断', field => {
    const adapter = { id: 'QQBot', name: 'QQBot', [field]: 'grpc', appid: {} as Record<string, unknown> }
    const qqbot = { adapter, sdk: {}, info: { id: '10001', appid: '20001' } }
    adapter.appid[qqbot.info.appid] = qqbot
    const bots = [
      { adapter: { id: 'stdin', name: '标准输入', [field]: 'grpc' }, sdk: { ws: dialedSocket } },
      { adapter: { id: 'Milky', name: 'Milky', [field]: 'grpc' }, ws: null },
      { adapter: { id: 'QQ', name: 'OneBotv11', [field]: 'grpc' }, ws: acceptedSocket },
      qqbot
    ]

    for (const bot of bots) expect(getAdapterInfo({ bot })?.communication).toBe('grpc')
  })

  it('Satori 挂在 adapter.ws 上的连接仍识别为 WebSocket', () => {
    const info = getAdapterInfo({ bot: { adapter: { id: 'Satori', name: 'Satori', ws: dialedSocket } } })

    expect(info?.communication).toBe('webSocketClient')
  })

  it('normalizes QQBot to the lowercase id runtime-report keys its multiPage guard on', () => {
    // runtime-report.ts 里 renderer.multiPage 判的是 `protocol !== 'qqbot'`，
    // 而宿主 QQBot 适配器自称 id/name 都是 "QQBot"，不归一的话那个判断永远不成立。
    const info = getAdapterInfo({
      adapter_id: 'QQBot',
      adapter_name: 'QQBot',
      bot: { adapter: { id: 'QQBot', name: 'QQBot' } }
    })

    expect(info?.protocol).toBe('qqbot')
    expect(info?.standard).toBe('qqbot')
    expect(info?.communication).toBe('unknown')
  })

  it('finds the QQBot socket inside the SDK instead of reporting unknown', () => {
    // QQBot-Plugin 的 socket 不在 `bot.ws`（那个键从头到尾没被赋值过），而在 SDK 里：
    // @windtrace/qq-group-bot 的 SessionManager.connect 写的是 `this.bot.ws = new WebSocket(...)`，
    // 那个 `this.bot` 指的是 sdk 自己，所以路径是 `bot.sdk.ws`。少探这一位，
    // 「通信方式」那格在 QQBot 上永远是 unknown —— 这就是卡片上那个 unknown 的来历。
    //
    // 版本字段形状也照抄宿主：QQBot-Plugin 的 bot.version 只有 id/name/version，
    // 没有 app_name（那几乎是 OneBotv11 独有的），所以名字得落到 adapter.name。
    const info = getAdapterInfo({
      adapter_id: 'QQBot',
      adapter_name: 'QQBot',
      bot: {
        adapter: { id: 'QQBot', name: 'QQBot' },
        version: { id: 'QQBot', name: 'QQBot', version: '@windtrace/qq-group-bot v1.0.32' },
        // 官方网关是 bot 主动外连（gateway 地址还是先 GET /gateway/bot 问来的）
        sdk: { ws: { readyState: 1, send: () => {}, _isServer: false, url: 'wss://api.sgroup.qq.com/websocket' } }
      }
    })

    expect(info?.communication).toBe('webSocketClient')
    expect(info?.name).toBe('QQBot')
    expect(info?.standard).toBe('qqbot')
  })

  it('prefers the _isServer flag over the presence of url when telling direction apart', () => {
    // `ws` 包两侧都会写 `_isServer`（lib/websocket.js 客户端 false、服务端 true），
    // 而 `_url` 只在 initAsClient 里赋值（同文件 719 行）—— 是个单向信号。
    // 一个还没连上的客户端 socket 此刻没有 url，只看 url 会把它误报成服务端连接。
    const connectingClient = { readyState: 0, send: () => {}, _isServer: false }
    const info = getAdapterInfo({ bot: { adapter: { id: 'QQ', name: 'OneBotv11' }, ws: connectingClient } })

    expect(info?.communication).toBe('webSocketClient')
  })

  it('never lets adapter credentials or endpoints into labels', () => {
    // 这条不变量原先只有仓库根一个临时探针脚本在验，没进测试树。
    // 为什么重要：labels 是 getAdapterInfo 的返回字段，会跟着 adapterInfo 一起进错误卡片，
    // 而这张卡片的用途正是让用户截图去报 bug —— 适配器实例上挂的 token / 端点
    // 一旦被 Object.values 扫进来，就等于把凭证印在图上到处传。
    // 形状照抄宿主 plugins/adapter/Satori.js：适配器实例上确实带着 token 和两个端点。
    const info = getAdapterInfo({
      bot: {
        adapter: {
          id: 'Satori',
          name: 'Satori',
          token: 'sk-live-SUPERSECRET',
          httpEndpoint: 'http://127.0.0.1:5140/satori/v1',
          wsEndpoint: 'ws://127.0.0.1:5140/satori/v1/events',
          platform: 'chronocat'
        },
        version: { id: 'Satori', name: 'Satori', version: '1.0.0' }
      }
    })

    const serialized = JSON.stringify(info?.labels)
    expect(serialized).not.toContain('SUPERSECRET')
    expect(serialized).not.toContain('ws://')
    expect(serialized).not.toContain('http://')
    // 过滤不能把识别用的标识一起丢掉，否则协议判定就瞎了
    expect(info?.protocol).toBe('chronocat')
    expect(info?.standard).toBe('satori')
  })

  it('matches protocol logos using all adapter metadata fields', () => {
    expect(getAdapterLogoPath({ name: 'Milky', version: '1.0', standard: 'unknown' })).toBe(
      '/image/other/handlerError/Milky.png'
    )
    expect(getAdapterLogoPath({ name: 'Lagrange.OneBot', version: '1.0', standard: 'onebot11' })).toBe(
      '/image/other/handlerError/lagrange.webp'
    )
    // 宿主适配器自称 ComWeChat，资源名却是 Karin 的 conwechat 拼写
    expect(getAdapterLogoPath({ name: 'ComWeChat', version: '0.0.8', standard: 'onebot12' })).toBe(
      '/image/other/handlerError/conwechat.webp'
    )
  })
})

describe('build metadata', () => {
  it('formats ISO build timestamps for the error report', () => {
    expect(formatBuildTime('2026-08-19T06:30:00.000Z')).toMatch(/^2026年08月19日 /)
  })
})

describe('resolveBotAdapter', () => {
  afterEach(() => {
    versionState.BotName = 'TRSS-Yunzai'
  })

  it('TRSS-Yunzai 按适配器对象的 name 分', () => {
    versionState.BotName = 'TRSS-Yunzai'
    expect(resolveBotAdapter({ bot: { adapter: { id: 'QQ', name: 'ICQQ' } } })).toBe('ICQQ')
    expect(resolveBotAdapter({ bot: { adapter: { id: 'QQ', name: 'QQBot' } } })).toBe('QQBot')
    expect(resolveBotAdapter({ bot: { adapter: { id: 'QQ', name: 'Lagrange' } } })).toBe('LagrangeCore')
    expect(resolveBotAdapter({ bot: { adapter: { id: 'KOOK', name: 'KOOKBot' } } })).toBe('KOOKBot')
  })

  it('TRSS-Yunzai 的 OneBotv11 再按协议端 app_name 分出 Lagrange.OneBot', () => {
    versionState.BotName = 'TRSS-Yunzai'
    const oneBot = (appName: string) => ({
      bot: { adapter: { id: 'QQ', name: 'OneBotv11' }, version: { id: 'QQ', name: 'OneBotv11', app_name: appName } }
    })
    expect(resolveBotAdapter(oneBot('Lagrange.OneBot'))).toBe('Lagrange.OneBot')
    expect(resolveBotAdapter(oneBot('NapCat.Onebot'))).toBe('OneBotv11')
  })

  it('TRSS-Yunzai 认不出的适配器与没有事件都回落 ICQQ', () => {
    versionState.BotName = 'TRSS-Yunzai'
    expect(resolveBotAdapter({ bot: { adapter: { id: 'WeChat', name: 'ComWeChat' } } })).toBe('ICQQ')
    expect(resolveBotAdapter(undefined)).toBe('ICQQ')
  })

  it('Miao-Yunzai 先看 online_status，离线再按字符串适配器分', () => {
    versionState.BotName = 'Miao-Yunzai'
    expect(resolveBotAdapter({ bot: { online_status: 11 } })).toBe('ICQQ')
    expect(resolveBotAdapter({ bot: { online_status: 0, adapter: 'LagrangeCore' } })).toBe('LagrangeCore')
    expect(resolveBotAdapter({ bot: { online_status: 0, adapter: 'QQBot' } })).toBe('QQBot')
    expect(resolveBotAdapter({ bot: { online_status: 0, adapter: 'OneBotv11' } })).toBe('OneBotv11')
    expect(resolveBotAdapter({ bot: { online_status: 0, adapter: 'Unknown' } })).toBe('ICQQ')
  })

  it('Miao-Yunzai 不走 Lagrange.OneBot 那条 TRSS 专用分支', () => {
    versionState.BotName = 'Miao-Yunzai'
    expect(resolveBotAdapter({
      bot: { adapter: { id: 'QQ', name: 'OneBotv11' }, version: { id: 'QQ', name: 'OneBotv11', app_name: 'Lagrange.OneBot' } }
    })).toBe('ICQQ')
  })
})
