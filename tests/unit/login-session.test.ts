import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createLoginMessageTracker, scanWindow } from '../../src/module/platform/common/login-session'

/**
 * `platform/common/login-session.ts` 的护栏：扫码登录发出的消息怎么登记、什么时候还能撤回。
 *
 * 撤回决策线按发出时刻的墙钟算，所以只拨 `Date.now()`，不上假时钟：模块里没有定时器，
 * 假时钟只会把 reply / recallMsg 这两个 Promise 的调度一起搅进来。
 */

globalThis.logger = {
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
} as unknown as typeof logger

/** 用例的墙钟起点，取个整数便于读断言 */
const T0 = 1_700_000_000_000

let now = T0

/**
 * 回复与撤回都记账的事件替身
 * @param replyResult 每次 reply 的返回值，缺省按序号给 `{ message_id: 'msg-N' }`
 */
const createEvent = (replyResult?: (n: number) => unknown) => {
  const recalled: unknown[] = []
  let n = 0
  return {
    recalled,
    // 不写形参类型：宿主声明的返回值是 Promise<MessageRet>，用例要故意回非标准形状
    reply: vi.fn().mockImplementation(async () => {
      n++
      return replyResult ? replyResult(n) : { message_id: `msg-${n}` }
    }),
    bot: {
      recallMsg: vi.fn().mockImplementation(async (_event: unknown, id: unknown) => {
        recalled.push(id)
      })
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  now = T0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createLoginMessageTracker', () => {
  it('send 以引用方式回复，recallAll 撤回登记过的全部消息', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    expect(await tracker.send('免责声明')).toBe('msg-1')
    expect(await tracker.send('二维码')).toBe('msg-2')
    await tracker.recallAll()

    expect(e.reply).toHaveBeenNthCalledWith(1, '免责声明', true)
    expect(e.recalled).toEqual(['msg-1', 'msg-2'])
  })

  it('发出满 110 秒的消息仍在决策线内，照样撤回', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('二维码')
    now = T0 + 110_000
    await tracker.recallAll()

    expect(e.recalled).toEqual(['msg-1'])
  })

  it('发出超过 110 秒的消息直接丢掉，不再调用 recallMsg', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('二维码')
    now = T0 + 110_001
    await tracker.recallAll()

    expect(e.bot.recallMsg).not.toHaveBeenCalled()
  })

  it('决策线逐条按各自的发出时刻判', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('免责声明')
    now = T0 + 30_000
    await tracker.send('扫码提示')
    now = T0 + 120_000
    await tracker.recallAll()

    expect(e.recalled).toEqual(['msg-2'])
  })

  it('recall 单条撤回后从登记表摘掉，recallAll 不会再撤一次', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('免责声明')
    const qrcodeId = await tracker.send('二维码')
    await tracker.recall(qrcodeId)
    await tracker.recallAll()

    expect(e.recalled).toEqual(['msg-2', 'msg-1'])
  })

  it('recall 同样受决策线约束，没登记过的 id 什么都不做', async () => {
    const e = createEvent()
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    const qrcodeId = await tracker.send('二维码')
    await tracker.recall('msg-unknown')
    now = T0 + 110_001
    await tracker.recall(qrcodeId)

    expect(e.bot.recallMsg).not.toHaveBeenCalled()
  })

  it('撤回失败只记一条带前缀的 debug，不抛出，也不连累其他消息', async () => {
    const e = createEvent()
    e.bot.recallMsg.mockImplementationOnce(async () => {
      throw new Error('message not found')
    })
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    await tracker.send('免责声明')
    await tracker.send('二维码')
    await expect(tracker.recallAll()).resolves.toBeUndefined()

    const debug = vi.mocked(globalThis.logger.debug)
    expect(debug).toHaveBeenCalledTimes(1)
    expect(String(debug.mock.calls[0]?.[0])).toBe('[测试登录] 撤回消息失败: message not found')
    expect(e.recalled).toEqual(['msg-2'])
  })

  it('回复里没有 message_id 时退回 messageId', async () => {
    const e = createEvent(n => ({ messageId: `web-${n}` }))
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    expect(await tracker.send('二维码')).toBe('web-1')
    await tracker.recallAll()

    expect(e.recalled).toEqual(['web-1'])
  })

  it('回复里取不到 id 时返回 undefined，也不登记', async () => {
    const e = createEvent(() => false)
    const tracker = createLoginMessageTracker(e, '[测试登录]')

    expect(await tracker.send('二维码')).toBeUndefined()
    await tracker.recallAll()

    expect(e.bot.recallMsg).not.toHaveBeenCalled()
  })
})

describe('scanWindow', () => {
  it('二维码有效期长于决策线时截到 110 秒', () => {
    expect(scanWindow(600)).toEqual({ ms: 110_000, expiresHint: '此二维码 110 秒内有效，请及时扫码登录。' })
  })

  it('二维码有效期短于决策线时按有效期', () => {
    expect(scanWindow(60)).toEqual({ ms: 60_000, expiresHint: '此二维码 60 秒内有效，请及时扫码登录。' })
  })

  it('没给有效期或给了非正数时按决策线', () => {
    expect(scanWindow(0)).toEqual({ ms: 110_000, expiresHint: '此二维码 110 秒内有效，请及时扫码登录。' })
    expect(scanWindow(-5)).toEqual({ ms: 110_000, expiresHint: '此二维码 110 秒内有效，请及时扫码登录。' })
  })
})
