import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 主人号必须按 Bot 取。
 *
 * 这组用例钉住一个真实故障：TRSS 的 `cfg.master` 是 `{ "botUin": ["masterId"] }`（宿主
 * `lib/config/config.js` 的 `get master()` 内部 `const masters = {}`），而我们曾把它的类型
 * 声明成扁平数组，于是 `Array.isArray(cfg.master)` 恒为假、那个分支成了死代码，一路退化
 * 去读不带 Bot 归属的 `cfg.masterQQ`。
 *
 * 后果是把 ICQQ 的 QQ 号配到 QQBot 的 self_id 上 —— QQBot 的 user_id 是 openid，
 * `POST /v2/users/<QQ号>/messages` 返回 11255「请求的资源不存在(用户/群已注销)」。
 * 而在那之前错误卡片已经渲染好、并被适配器走 markdown 上传过一次图床了。
 */

/** ICQQ Bot，登记在 master 表里 */
const BOT_REGISTERED = '1000000001'
/** 另一个登记过的 Bot，用来证明 master 表是按 Bot 分表的 */
const BOT_REGISTERED_2 = '1000000002'
/** 主人号 */
const MASTER_ID = '2000000001'
/** QQBot，故意不登记在 master 表里 —— 老 bug 就是给它配了 MASTER_ID */
const BOT_UNREGISTERED = '3000000001'

const cfgMock = vi.hoisted(() => ({
  masterQQ: [] as unknown[],
  master: {} as unknown
}))
const appConfigMock = vi.hoisted(() => ({
  app: { errorLogSendTo: [] as string[] },
  pushlist: { douyin: [] as unknown[], bilibili: [] as unknown[] }
}))

vi.mock('../../src/runtime/config', () => ({ default: cfgMock }))
vi.mock('../../src/module/utils/config/Config', () => ({ default: appConfigMock }))
// handler 经 ErrorHandler/render 引 Render，那条链会顶层 await 宿主 lib/puppeteer；用例断言的卡片内容也是这里给的 'card'
vi.mock('../../src/module/utils/ErrorHandler/render', () => ({ renderErrorReport: vi.fn(async () => 'card') }))

const { hasErrorReportTarget, resolveFirstMaster, sendErrorToAllMasters, sendErrorToMaster, sendErrorToTrigger, sendErrorToTriggerAsFallback } = await import('../../src/module/utils/ErrorHandler/sender')
const { wrapWithErrorHandler } = await import('../../src/module/utils/ErrorHandler/handler')

/** 造一个带 self_id 的最小事件；`ctx.event` 只需要被 getBotId 认出来 */
const ctxWith = (selfId?: string, reply?: (message: unknown) => Promise<unknown>) => ({
  error: new Error('boom'),
  options: {},
  logs: [],
  event: selfId === undefined && !reply ? undefined : { self_id: selfId, reply }
}) as unknown as Parameters<typeof hasErrorReportTarget>[0]

/** 定时推送的形状：没有事件，只有 businessName + platform */
const pushCtx = (platform: 'douyin' | 'bilibili') => ({
  error: new Error('boom'),
  options: { businessName: '抖音更新推送', platform },
  logs: []
}) as unknown as Parameters<typeof hasErrorReportTarget>[0]

/** pushlist 里的群号形如 `群号:botId`，冒号后半段才是 Bot */
const pushItem = (botId: string) => [{ group_id: [`123456789:${botId}`] }]

beforeEach(() => {
  // TRSS 的真实形状：对象而不是数组，键是 Bot 自己的 uin。
  // 关键是 BOT_UNREGISTERED 不在这张表里 —— 它就是当初报 11255 的那个 QQBot。
  cfgMock.master = {
    [BOT_REGISTERED]: [MASTER_ID],
    [BOT_REGISTERED_2]: [MASTER_ID],
    stdin: ['stdin']
  }
  cfgMock.masterQQ = [MASTER_ID, 'stdin']
  appConfigMock.pushlist.douyin = []
  appConfigMock.pushlist.bilibili = []
  appConfigMock.app.errorLogSendTo = ['master']
})

describe('hasErrorReportTarget', () => {
  it('登记过主人的 Bot 有收件人', async () => {
    expect(await hasErrorReportTarget(ctxWith(BOT_REGISTERED))).toBe(true)
  })

  it('没登记主人、又回不了话的 Bot 没有收件人 —— 不能退化去读 masterQQ', async () => {
    // 退化读 masterQQ 会拿到 ICQQ 那个主人号配给 QQBot，最终 11255
    expect(await hasErrorReportTarget(ctxWith(BOT_UNREGISTERED))).toBe(false)
  })

  it('没登记主人但事件回得了话时算有收件人 —— 兜底会把卡片退回触发者', async () => {
    // 真机常态：QQBot 的 self_id 不在宿主主人表里，而消息事件一定带 reply。
    // 原来这里返回 false，于是卡片压根不渲，用户只剩一行「处理失败：...」。
    expect(await hasErrorReportTarget(ctxWith(BOT_UNREGISTERED, async () => {}))).toBe(true)
  })

  it('errorLogSendTo 为空时没有收件人', async () => {
    appConfigMock.app.errorLogSendTo = []
    expect(await hasErrorReportTarget(ctxWith(BOT_REGISTERED))).toBe(false)
  })

  it('只配了 trigger 时，有 reply 的事件就算有收件人', async () => {
    appConfigMock.app.errorLogSendTo = ['trigger']
    expect(await hasErrorReportTarget(ctxWith(BOT_UNREGISTERED, async () => {}))).toBe(true)
  })

  it('只配了 trigger 但事件没有 reply 时没有收件人', async () => {
    appConfigMock.app.errorLogSendTo = ['trigger']
    expect(await hasErrorReportTarget(ctxWith(BOT_UNREGISTERED))).toBe(false)
  })

  it('定时推送没有事件、也没有 platform 时没有收件人', async () => {
    // 推送路径的兜底要 platform 才走得通（它决定去 pushlist 的哪个平台取 botId）。
    // 这条钉的是「连 platform 都没有」时不能瞎猜一个 Bot 出来
    expect(await hasErrorReportTarget(ctxWith(undefined))).toBe(false)
  })

  it('定时推送从 pushlist 推出 botId 后算有收件人', async () => {
    // 推送任务的 ctx.event 是 undefined，只按事件取 botId 会一路返回 undefined，
    // 于是「推送出错了」这件事在主人那边永远没有下文
    appConfigMock.pushlist.douyin = pushItem(BOT_REGISTERED)
    expect(await hasErrorReportTarget(pushCtx('douyin'))).toBe(true)
  })

  it('pushlist 里那个 bot 没登记主人时仍旧没有收件人', async () => {
    appConfigMock.pushlist.douyin = pushItem(BOT_UNREGISTERED)
    expect(await hasErrorReportTarget(pushCtx('douyin'))).toBe(false)
  })

  it('pushlist 里没有对应平台时不猜另一个平台的 Bot', async () => {
    appConfigMock.pushlist.douyin = pushItem(BOT_REGISTERED)
    expect(await hasErrorReportTarget(pushCtx('bilibili'))).toBe(false)
  })

  it('有事件时不会去看 pushlist', async () => {
    // 事件自带 self_id，走它；pushlist 里配的是另一个 Bot，拿错就是发错人
    appConfigMock.pushlist.douyin = pushItem(BOT_REGISTERED_2)
    expect(await hasErrorReportTarget(ctxWith(BOT_REGISTERED))).toBe(true)
  })

  it('只有 masterQQ 的宿主（Miao-Yunzai）行为不变', async () => {
    // master 为空对象时退回 masterQQ —— 那种宿主本来就没有按 Bot 分表
    cfgMock.master = {}
    expect(await hasErrorReportTarget(ctxWith(BOT_REGISTERED))).toBe(true)
  })

  it('master 真是数组时也能用（防御宿主实现变化）', async () => {
    cfgMock.master = [MASTER_ID]
    cfgMock.masterQQ = []
    expect(await hasErrorReportTarget(ctxWith(BOT_REGISTERED))).toBe(true)
  })
})

describe('resolveFirstMaster', () => {
  it('事件带 self_id 且该 Bot 登记了主人：返回 Bot 与第一个主人', async () => {
    expect(await resolveFirstMaster({ self_id: BOT_REGISTERED } as never)).toEqual({ botId: BOT_REGISTERED, master: MASTER_ID })
  })

  it('该 Bot 没登记主人：undefined，不退化去读 masterQQ', async () => {
    expect(await resolveFirstMaster({ self_id: BOT_UNREGISTERED } as never)).toBeUndefined()
  })

  it('推送路径（无事件）从 pushlist 推出 Bot', async () => {
    appConfigMock.pushlist.douyin = pushItem(BOT_REGISTERED_2)
    expect(await resolveFirstMaster(undefined, 'douyin')).toEqual({ botId: BOT_REGISTERED_2, master: MASTER_ID })
  })

  it('不看 errorLogSendTo：错误卡片关掉了也照样找得到主人', async () => {
    appConfigMock.app.errorLogSendTo = []
    expect(await resolveFirstMaster({ self_id: BOT_REGISTERED } as never)).toEqual({ botId: BOT_REGISTERED, master: MASTER_ID })
  })
})

describe('master 与 allMasters 的投递', () => {
  /** 第二个主人号，用来证明 allMasters 确实发给了整张表 */
  const MASTER_ID_2 = '2000000002'
  /** 记录每个 Bot 各发了哪些人，用来钉「这张卡是从哪个 Bot 出去的」 */
  let delivered: string[] = []
  let deliveredBy: Record<string, string[]> = {}
  /** 按收件人给 sendMsg 的返回值；没登记的走 OneBot 正常回执 */
  let sendResultFor: Record<string, unknown> = {}

  beforeEach(() => {
    delivered = []
    deliveredBy = {}
    sendResultFor = {}
    cfgMock.master = { [BOT_REGISTERED]: [MASTER_ID, MASTER_ID_2] }
    globalThis.Bot = Object.fromEntries(
      [BOT_REGISTERED, BOT_REGISTERED_2].map(botId => [
        botId,
        {
          pickFriend: (userId: string) => ({
            sendMsg: async () => {
              delivered.push(userId)
              ;(deliveredBy[botId] ??= []).push(userId)
              return userId in sendResultFor ? sendResultFor[userId] : { message_id: 1 }
            }
          })
        }
      ])
    ) as unknown as typeof Bot
  })

  describe('sendMsg 的返回值决定算不算送达', () => {
    it('宿主把异常吞成 { error } 时 master 不算送达', async () => {
      sendResultFor[MASTER_ID] = { error: [new Error('x')] }
      expect(await sendErrorToMaster(ctxWith(BOT_REGISTERED), 'card')).toBe(false)
      expect(delivered).toEqual([MASTER_ID])
    })

    it('QQBot 四次重试都失败（message_id/data 空、error 非空）时 master 不算送达', async () => {
      sendResultFor[MASTER_ID] = { message_id: [], data: [], error: [new Error('11255')] }
      expect(await sendErrorToMaster(ctxWith(BOT_REGISTERED), 'card')).toBe(false)
    })

    it('空消息返回 false 时 master 不算送达', async () => {
      sendResultFor[MASTER_ID] = false
      expect(await sendErrorToMaster(ctxWith(BOT_REGISTERED), 'card')).toBe(false)
    })

    it('正常回执时 master 算送达', async () => {
      sendResultFor[MASTER_ID] = { message_id: 'abc' }
      expect(await sendErrorToMaster(ctxWith(BOT_REGISTERED), 'card')).toBe(true)
    })

    it('allMasters 全部被吞成 { error } 时整体不算送达，handler 才会兜底退回触发者', async () => {
      appConfigMock.app.errorLogSendTo = ['allMasters']
      sendResultFor[MASTER_ID] = { error: [new Error('x')] }
      sendResultFor[MASTER_ID_2] = { error: [new Error('y')] }
      expect(await sendErrorToAllMasters(ctxWith(BOT_REGISTERED), 'card')).toBe(false)
      expect(delivered).toEqual([MASTER_ID, MASTER_ID_2])
    })

    it('allMasters 只要有一个真送达就算送达', async () => {
      appConfigMock.app.errorLogSendTo = ['allMasters']
      sendResultFor[MASTER_ID] = { error: [new Error('x')] }
      expect(await sendErrorToAllMasters(ctxWith(BOT_REGISTERED), 'card')).toBe(true)
    })
  })

  it('两项都勾时第一个主人只收到一张卡', async () => {
    appConfigMock.app.errorLogSendTo = ['master', 'allMasters']
    const ctx = ctxWith(BOT_REGISTERED)

    expect(await sendErrorToMaster(ctx, 'card')).toBe(false)
    expect(await sendErrorToAllMasters(ctx, 'card')).toBe(true)
    expect(delivered).toEqual([MASTER_ID, MASTER_ID_2])
  })

  it('B8C T5 allMasters 对同一主人去重并保留顺序', async () => {
    appConfigMock.app.errorLogSendTo = ['allMasters']
    cfgMock.master = { [BOT_REGISTERED]: [MASTER_ID, MASTER_ID, MASTER_ID_2] }

    expect(await sendErrorToAllMasters(ctxWith(BOT_REGISTERED), 'card')).toBe(true)
    expect(delivered).toEqual([MASTER_ID, MASTER_ID_2])
  })

  it('只勾 master 时照常发给第一个主人', async () => {
    appConfigMock.app.errorLogSendTo = ['master']
    const ctx = ctxWith(BOT_REGISTERED)

    expect(await sendErrorToMaster(ctx, 'card')).toBe(true)
    expect(await sendErrorToAllMasters(ctx, 'card')).toBe(false)
    expect(delivered).toEqual([MASTER_ID])
  })

  it('定时推送把卡发给 pushlist 里那个 Bot', async () => {
    appConfigMock.pushlist.douyin = pushItem(BOT_REGISTERED_2)
    cfgMock.master = { [BOT_REGISTERED_2]: [MASTER_ID] }

    expect(await sendErrorToMaster(pushCtx('douyin'), 'card')).toBe(true)
    // 走的是 pushlist 里那个 Bot，不是碰巧排在前面的 BOT_REGISTERED
    expect(deliveredBy[BOT_REGISTERED_2]).toEqual([MASTER_ID])
    expect(deliveredBy[BOT_REGISTERED]).toBeUndefined()
  })

  it('有事件时仍旧按事件的 self_id 投递', async () => {
    appConfigMock.pushlist.douyin = pushItem(BOT_REGISTERED_2)
    cfgMock.master = { [BOT_REGISTERED]: [MASTER_ID] }

    expect(await sendErrorToMaster(ctxWith(BOT_REGISTERED), 'card')).toBe(true)
    expect(deliveredBy[BOT_REGISTERED]).toEqual([MASTER_ID])
    expect(deliveredBy[BOT_REGISTERED_2]).toBeUndefined()
  })
})

describe('B8C T4/T5 真实配置桥按需加载', () => {
  const importHostMock = vi.fn(async (..._parts: string[]) => ({ default: cfgMock }))

  const withHostConfig = async (check: (sender: typeof import('../../src/module/utils/ErrorHandler/sender')) => Promise<void>) => {
    importHostMock.mockReset().mockResolvedValue({ default: cfgMock })
    vi.doMock('../../src/runtime/import-host', () => ({ importHost: importHostMock }))
    vi.doUnmock('../../src/runtime/config')
    vi.resetModules()
    try {
      await check(await import('../../src/module/utils/ErrorHandler/sender'))
    } finally {
      vi.doMock('../../src/runtime/config', () => ({ default: cfgMock }))
      vi.doUnmock('../../src/runtime/import-host')
      vi.resetModules()
    }
  }

  it('导入和既有早退不加载宿主，首次读取才加载且字段变更立即可见', async () => {
    await withHostConfig(async sender => {
      expect(importHostMock).toHaveBeenCalledTimes(0)
      appConfigMock.app.errorLogSendTo = []
      expect(await sender.hasErrorReportTarget(ctxWith(BOT_REGISTERED))).toBe(false)
      expect(await sender.sendErrorToMaster(ctxWith(BOT_REGISTERED), 'card')).toBe(false)
      expect(await sender.sendErrorToAllMasters(ctxWith(BOT_REGISTERED), 'card')).toBe(false)
      appConfigMock.app.errorLogSendTo = ['master', 'allMasters']
      expect(await sender.sendErrorToMaster(ctxWith(BOT_REGISTERED), 'card')).toBe(false)
      expect(await sender.sendErrorToAllMasters(ctxWith(), 'card')).toBe(false)
      expect(await sender.hasErrorReportTarget(ctxWith(BOT_REGISTERED, async () => true))).toBe(true)
      expect(await sender.hasErrorReportTarget(ctxWith())).toBe(false)
      expect(importHostMock).toHaveBeenCalledTimes(0)

      expect(await sender.resolveFirstMaster({ self_id: BOT_REGISTERED } as never)).toEqual({
        botId: BOT_REGISTERED, master: MASTER_ID
      })
      expect(importHostMock).toHaveBeenCalledExactlyOnceWith('lib', 'config', 'config.js')
      cfgMock.master = { [BOT_REGISTERED]: ['changed-master'] }
      expect(await sender.resolveFirstMaster({ self_id: BOT_REGISTERED } as never)).toEqual({
        botId: BOT_REGISTERED, master: 'changed-master'
      })
      cfgMock.master = { [BOT_REGISTERED_2]: [MASTER_ID] }
      expect(await sender.hasErrorReportTarget(ctxWith(BOT_REGISTERED))).toBe(false)
      expect(importHostMock).toHaveBeenCalledTimes(1)
    })
  })

  it.each(['resolveFirstMaster', 'hasErrorReportTarget', 'sendErrorToMaster', 'sendErrorToAllMasters'] as const)(
    '%s 保留 importHost 拒绝对象，不发送也不记成发送失败',
    async entry => {
      const failure = new Error('测试配置加载失败')
      const sendMsg = vi.fn(async () => ({ message_id: 1 }))
      const originalBot = globalThis.Bot
      const errorLog = vi.fn()
      globalThis.Bot = { makeLog: errorLog, [BOT_REGISTERED]: { pickFriend: () => ({ sendMsg }) } } as unknown as typeof Bot
      try {
        await withHostConfig(async sender => {
          importHostMock.mockRejectedValue(failure)
          appConfigMock.app.errorLogSendTo = [entry === 'sendErrorToAllMasters' ? 'allMasters' : 'master']
          const call = Promise.resolve().then<unknown>(() => entry === 'resolveFirstMaster'
            ? sender.resolveFirstMaster({ self_id: BOT_REGISTERED } as never)
            : entry === 'hasErrorReportTarget'
              ? sender.hasErrorReportTarget(ctxWith(BOT_REGISTERED))
              : sender[entry](ctxWith(BOT_REGISTERED), 'card'))
          await expect(call).rejects.toBe(failure)
          expect(sendMsg).not.toHaveBeenCalled()
          expect(errorLog).not.toHaveBeenCalled()
        })
      } finally {
        globalThis.Bot = originalBot
      }
    }
  )
})

describe('触发者那一路也按 e.reply 的返回值判送达', () => {
  beforeEach(() => {
    appConfigMock.app.errorLogSendTo = ['trigger']
  })

  it('e.reply 返回 { error } 时 trigger 与兜底出口都不算送达', async () => {
    const ctx = ctxWith(BOT_UNREGISTERED, async () => ({ error: [new Error('x')] }))
    expect(await sendErrorToTrigger(ctx, 'card')).toBe(false)
    // 配了 trigger 时兜底根本不发，这里要换成它真会去 reply 的配置，才量得到它对返回值的判断
    appConfigMock.app.errorLogSendTo = ['master']
    expect(await sendErrorToTriggerAsFallback(ctx, 'card')).toBe(false)
  })

  it('e.reply 正常回执时 trigger 算送达', async () => {
    expect(await sendErrorToTrigger(ctxWith(BOT_UNREGISTERED, async () => ({ message_id: 1 })), 'card')).toBe(true)
  })

  it('配了 trigger 而卡片被吞成 { error } 时，handler 不再兜底重发同一张卡，直接补发「处理失败」文字', async () => {
    // 图片发不出（例如图床上传失败）而纯文字发得出，是这条路径在真机上的样子
    const reply = vi.fn(async (message: unknown) =>
      typeof message === 'string' ? { message_id: 1 } : { error: [new Error('图床上传失败')] })
    const wrapped = wrapWithErrorHandler(() => { throw new Error('boom') }, { businessName: '测试解析', emojiReaction: false })

    await wrapped({ self_id: BOT_UNREGISTERED, reply } as never)

    expect(reply.mock.calls.map(([message]) => message)).toEqual([['card'], '处理失败：boom'])
  })

  it('只配 master 而这个 Bot 主人表为空时，兜底仍把卡片退回触发者，且不补文字', async () => {
    // BOT_UNREGISTERED 不在 cfg.master 里，getMasterList 返回空表 —— 真机上 QQBot 的常态
    appConfigMock.app.errorLogSendTo = ['master']
    const reply = vi.fn(async (_message: unknown) => ({ message_id: 1 }))
    const wrapped = wrapWithErrorHandler(() => { throw new Error('boom') }, { businessName: '测试解析', emojiReaction: false })

    await wrapped({ self_id: BOT_UNREGISTERED, reply } as never)

    expect(reply.mock.calls.map(([message]) => message)).toEqual([['card']])
  })

  it('只配 master 而主人真收到卡时，不走兜底，触发者只收到「处理失败」文字', async () => {
    appConfigMock.app.errorLogSendTo = ['master']
    const sendMsg = vi.fn(async (_message: unknown) => ({ message_id: 1 }))
    globalThis.Bot = { [BOT_REGISTERED]: { pickFriend: () => ({ sendMsg }) } } as unknown as typeof Bot
    const reply = vi.fn(async (_message: unknown) => ({ message_id: 1 }))
    const wrapped = wrapWithErrorHandler(() => { throw new Error('boom') }, { businessName: '测试解析', emojiReaction: false })

    await wrapped({ self_id: BOT_REGISTERED, reply } as never)

    expect(sendMsg.mock.calls.map(([message]) => message)).toEqual([['card']])
    expect(reply.mock.calls.map(([message]) => message)).toEqual(['处理失败：boom'])
  })

  it('卡片真送达时不再补发文字', async () => {
    const reply = vi.fn(async (_message: unknown) => ({ message_id: 1 }))
    const wrapped = wrapWithErrorHandler(() => { throw new Error('boom') }, { businessName: '测试解析', emojiReaction: false })

    await wrapped({ self_id: BOT_UNREGISTERED, reply } as never)

    expect(reply.mock.calls.map(([message]) => message)).toEqual([['card']])
  })
})
