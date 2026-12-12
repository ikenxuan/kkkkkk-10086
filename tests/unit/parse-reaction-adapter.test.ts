import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { MessageBot } from '../../src/types/message'
import { EmojiReactionManager } from '../../src/module/utils/host/emoji-reaction'
import { createEmojiParseReactionPort, type EmojiParseReactionOptions } from '../../src/module/utils/parse/parse-reaction-adapter'

vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { EmojiReply: true } }
}))

const messageId = '88'
const contact = { group_id: 10001 }
const accepted = { status: 'ok', retcode: 0 }
const refused = { status: 'failed', retcode: 1404 }

const nativeCall = (emojiId: number, isSet: boolean) => [contact, messageId, emojiId, isSet] as const

const createFixture = (options?: EmojiParseReactionOptions) => {
  const setMsgReaction = vi.fn<NonNullable<MessageBot['setMsgReaction']>>().mockResolvedValue(true)
  const sendApi = vi.fn<NonNullable<MessageBot['sendApi']>>().mockResolvedValue(accepted)
  const manager = new EmojiReactionManager({
    message_id: messageId,
    group_id: contact.group_id,
    isGroup: true,
    contact,
    bot: {
      adapter: 'OneBotv11',
      version: { id: 'NapCat', name: 'NapCat', version: '1', app_name: 'NapCat.Onebot' },
      setMsgReaction,
      sendApi
    }
  })
  const add = vi.spyOn(manager, 'add')
  const replace = vi.spyOn(manager, 'replace')
  const port = createEmojiParseReactionPort(manager, options)
  return { manager, port, setMsgReaction, sendApi, add, replace }
}

const expectTransitions = ({ add, replace }: ReturnType<typeof createFixture>, terminal: 'SUCCESS' | 'ERROR') => {
  expect(add.mock.calls.filter(([emoji]) => emoji === 'EYES')).toHaveLength(1)
  expect(replace.mock.calls.map(call => call.slice(0, 3))).toEqual([
    ['EYES', 'PROCESSING', 0],
    ['PROCESSING', terminal, 0]
  ])
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('createEmojiParseReactionPort', () => {
  it('按排队、处理、成功的顺序更新，调用方可以立即排入下一状态', async () => {
    const fixture = createFixture({ terminalDelayMs: 0 })
    const { port, setMsgReaction, replace } = fixture
    const queued = Promise.withResolvers<boolean>()
    setMsgReaction.mockReturnValueOnce(queued.promise)

    const updates = Promise.all([port.setState('queued'), port.setState('processing'), port.setState('succeeded')])

    expect(setMsgReaction.mock.calls).toEqual([nativeCall(424, true)])
    expect(replace).not.toHaveBeenCalled()

    queued.resolve(true)
    await vi.advanceTimersByTimeAsync(2)
    await updates

    // 顺序就是用户看到的那三格：排队中的 EYES 必须先落地，PROCESSING 才能顶掉它。
    expect(setMsgReaction.mock.calls).toEqual([
      nativeCall(424, true), nativeCall(366, true), nativeCall(424, false),
      nativeCall(389, true), nativeCall(366, false)
    ])
    expectTransitions(fixture, 'SUCCESS')
  })

  it('默认两次替换的撤下延时都是零', async () => {
    const fixture = createFixture()
    const { port, manager } = fixture
    const updates = Promise.all([port.setState('queued'), port.setState('processing'), port.setState('succeeded')])
    await vi.advanceTimersByTimeAsync(2)
    await updates

    expectTransitions(fixture, 'SUCCESS')
    expect(manager.has(389)).toBe(true)
    expect(manager.count()).toBe(1)
  })

  it('排队请求被拒后仍依次更新处理和失败状态', async () => {
    const fixture = createFixture({ terminalDelayMs: 0 })
    const { port, setMsgReaction, add } = fixture
    setMsgReaction.mockRejectedValueOnce(new Error('connection closed'))
    const updates = Promise.all([port.setState('queued'), port.setState('processing'), port.setState('failed')])
    await vi.advanceTimersByTimeAsync(2)
    await updates

    await expect(add.mock.results[0].value).resolves.toBe(false)
    expectTransitions(fixture, 'ERROR')
    expect(setMsgReaction.mock.calls).toEqual([
      nativeCall(424, true), nativeCall(366, true), nativeCall(424, false),
      nativeCall(379, true), nativeCall(366, false)
    ])
  })

  it('管理器首次 add 拒绝时，外层仍正常完成并依次执行后两次替换', async () => {
    const fixture = createFixture({ terminalDelayMs: 0 })
    const { add, replace, port, setMsgReaction } = fixture
    add.mockRejectedValueOnce(new Error('排队表情更新失败'))
    const updates = Promise.all([port.setState('queued'), port.setState('processing'), port.setState('failed')])
    expect(add).toHaveBeenCalledOnce()
    expect(replace).not.toHaveBeenCalled()

    await Promise.all([
      expect(updates).resolves.toEqual([undefined, undefined, undefined]),
      vi.advanceTimersByTimeAsync(2)
    ])
    expectTransitions(fixture, 'ERROR')
    expect(setMsgReaction.mock.calls).toEqual([
      nativeCall(366, true), nativeCall(424, false), nativeCall(379, true), nativeCall(366, false)
    ])
  })

  it('排队请求卡满 20 毫秒后放行后续状态，迟到成功不补登', async () => {
    const fixture = createFixture({ terminalDelayMs: 0, timeoutMs: 20 })
    const { port, manager, setMsgReaction, sendApi, add } = fixture
    const queued = Promise.withResolvers<boolean>()
    setMsgReaction.mockReturnValueOnce(queued.promise)
    const updates = Promise.all([port.setState('queued'), port.setState('processing'), port.setState('failed')])
    const settled = Promise.race([
      updates.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 200))
    ])

    await vi.advanceTimersByTimeAsync(19)
    expect(setMsgReaction.mock.calls).toEqual([nativeCall(424, true)])
    expect(fixture.replace).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(setMsgReaction).toHaveBeenNthCalledWith(2, ...nativeCall(366, true))
    expect(add).toHaveBeenCalledWith('EYES', expect.objectContaining({ aborted: true }))
    expect(fixture.replace).toHaveBeenNthCalledWith(1, 'EYES', 'PROCESSING', 0, expect.objectContaining({ aborted: false }))
    await vi.advanceTimersByTimeAsync(180)
    expect(await settled).toBe(true)
    expectTransitions(fixture, 'ERROR')
    expect(manager.has(424)).toBe(false)

    queued.resolve(true)
    await add.mock.results[0].value
    expect(manager.has(424)).toBe(false)
    expect(manager.has(379)).toBe(true)
    expect(manager.count()).toBe(1)
    expect(setMsgReaction.mock.calls).toEqual([
      nativeCall(424, true), nativeCall(366, true), nativeCall(424, false),
      nativeCall(379, true), nativeCall(366, false)
    ])
    expect(sendApi).not.toHaveBeenCalled()
  })

  it.each(['成功', '明确失败', '异常拒绝'] as const)('替换中的添加在途到期，迟到%s不登记、不补发也不撤旧', async outcome => {
    const { port, manager, replace, setMsgReaction, sendApi } = createFixture()
    await port.setState('queued')
    const pending = Promise.withResolvers<unknown>()
    setMsgReaction.mockRejectedValueOnce(new Error('not implemented'))
    sendApi.mockReturnValueOnce(pending.promise)
    const processing = port.setState('processing')
    const failed = port.setState('failed')

    await vi.advanceTimersByTimeAsync(9_999)
    expect(setMsgReaction.mock.calls).toEqual([nativeCall(424, true), nativeCall(366, true)])
    expect(sendApi).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(setMsgReaction).toHaveBeenNthCalledWith(3, ...nativeCall(379, true))
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all([processing, failed])
    const expectedNative = [nativeCall(424, true), nativeCall(366, true), nativeCall(379, true), nativeCall(366, false)]
    expect(setMsgReaction.mock.calls).toEqual(expectedNative)
    expect(manager.has(424)).toBe(true)
    expect(manager.has(366)).toBe(false)
    expect(manager.has(379)).toBe(true)
    expect(manager.count()).toBe(2)

    if (outcome === '异常拒绝') pending.reject(Object.assign(new Error('request failed'), { error: refused }))
    else pending.resolve(outcome === '成功' ? accepted : refused)
    await vi.advanceTimersByTimeAsync(1)
    await replace.mock.results[0].value

    expect(sendApi.mock.calls).toEqual([['set_msg_emoji_like', { message_id: messageId, emoji_id: '366', set: true }]])
    expect(setMsgReaction.mock.calls).toEqual(expectedNative)
    expect(manager.has(424)).toBe(true)
    expect(manager.has(366)).toBe(false)
    expect(manager.has(379)).toBe(true)
    expect(manager.count()).toBe(2)
  })

  it('添加已登记而替换延时尚未结束时到期，不再发出撤旧包', async () => {
    const { port, manager, replace, setMsgReaction, sendApi } = createFixture({ timeoutMs: 20, terminalDelayMs: 30 })
    await port.setState('queued')
    const processing = port.setState('processing')
    const succeeded = port.setState('succeeded')
    await vi.advanceTimersByTimeAsync(19)
    expect(manager.has(424)).toBe(true)
    expect(manager.has(366)).toBe(true)
    expect(setMsgReaction.mock.calls).toEqual([nativeCall(424, true), nativeCall(366, true)])

    await vi.advanceTimersByTimeAsync(1)
    const additions = [nativeCall(424, true), nativeCall(366, true), nativeCall(389, true)]
    expect(setMsgReaction.mock.calls).toEqual(additions)
    await processing
    await vi.advanceTimersByTimeAsync(10)
    await replace.mock.results[0].value
    expect(setMsgReaction.mock.calls).toEqual(additions)
    expect(manager.has(424)).toBe(true)

    await vi.advanceTimersByTimeAsync(20)
    await succeeded
    await replace.mock.results[1].value
    expect(setMsgReaction.mock.calls).toEqual(additions)
    expect(sendApi).not.toHaveBeenCalled()
    expect(manager.count()).toBe(3)
  })

  it.each([['成功', accepted], ['明确失败', refused]] as const)('撤下在途到期，迟到%s不删除旧 ID 也不再发包', async (_label, response) => {
    const { port, manager, replace, setMsgReaction, sendApi } = createFixture({ timeoutMs: 20, terminalDelayMs: 5 })
    await port.setState('queued')
    expect(manager.has(424)).toBe(true)
    const removal = Promise.withResolvers<unknown>()
    setMsgReaction.mockResolvedValueOnce(true).mockReturnValueOnce(removal.promise)
    const processing = port.setState('processing')
    const succeeded = port.setState('succeeded')
    const throughRemoval = [nativeCall(424, true), nativeCall(366, true), nativeCall(424, false)]

    await vi.advanceTimersByTimeAsync(5)
    expect(setMsgReaction.mock.calls).toEqual(throughRemoval)
    await vi.advanceTimersByTimeAsync(14)
    expect(setMsgReaction.mock.calls).toEqual(throughRemoval)
    await vi.advanceTimersByTimeAsync(1)
    expect(setMsgReaction.mock.calls).toEqual([...throughRemoval, nativeCall(389, true)])
    await vi.advanceTimersByTimeAsync(5)
    await Promise.all([processing, succeeded])
    const expectedNative = [...throughRemoval, nativeCall(389, true), nativeCall(366, false)]
    expect(setMsgReaction.mock.calls).toEqual(expectedNative)
    expect(sendApi).not.toHaveBeenCalled()
    expect(manager.has(424)).toBe(true)
    expect(manager.has(389)).toBe(true)
    expect(manager.count()).toBe(2)

    removal.resolve(response)
    await replace.mock.results[0].value
    expect(setMsgReaction.mock.calls).toEqual(expectedNative)
    expect(sendApi).not.toHaveBeenCalled()
    expect(manager.has(424)).toBe(true)
    expect(manager.has(389)).toBe(true)
    expect(manager.count()).toBe(2)
  })

  it('窗口内首个底层动作被拒后发出第二候选并登记', async () => {
    const { port, manager, setMsgReaction, sendApi } = createFixture({ timeoutMs: 20 })
    const pending = Promise.withResolvers<unknown>()
    setMsgReaction.mockRejectedValueOnce(new Error('not implemented'))
    sendApi.mockReturnValueOnce(pending.promise)
    const queued = port.setState('queued')

    await vi.advanceTimersByTimeAsync(19)
    expect(setMsgReaction.mock.calls).toEqual([nativeCall(424, true)])
    expect(sendApi).toHaveBeenCalledTimes(1)
    expect(manager.has(424)).toBe(false)
    pending.resolve(refused)
    await queued

    expect(sendApi.mock.calls).toEqual([
      ['set_msg_emoji_like', { message_id: messageId, emoji_id: '424', set: true }],
      ['set_group_reaction', { group_id: contact.group_id, message_id: messageId, code: '424', is_set: true, is_add: true }]
    ])
    expect(manager.has(424)).toBe(true)
    expect(manager.count()).toBe(1)
  })
})
