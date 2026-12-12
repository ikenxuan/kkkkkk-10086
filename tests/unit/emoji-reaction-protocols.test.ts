import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MessageEvent, MessageId } from '../../src/types/message'

const configMock = vi.hoisted(() => ({ app: { EmojiReply: true } }))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))

const { EmojiReactionManager, getEmojiId, setEmojiReaction } = await import('../../src/module/utils/host/emoji-reaction')

const oneBot = { id: 'QQ', name: 'OneBotv11' }
const qqUnknown = { id: 'QQ', name: 'unknown' }
const napCat = { app_name: 'NapCat.Onebot', app_full_name: 'NapCat' }
const ok = { status: 'ok', retcode: 0 }
const failed = { status: 'failed', retcode: 1404 }
const msg = 'set_msg_emoji_like'
const group = 'set_group_reaction'
const unset = 'unset_msg_emoji_like'
const milky = 'send_group_message_reaction'

interface EventOptions {
  adapter?: unknown
  adapter_id?: string
  adapter_name?: string
  version?: Record<string, unknown>
  apk?: { display: string }
  group_id?: MessageId
  message_id?: MessageId
  message_seq?: MessageId
  message?: MessageEvent['message']
  isPrivate?: boolean
  is_private?: boolean
  contact?: unknown
  group?: unknown
  friend?: unknown
  sendApi?: ReturnType<typeof vi.fn>
  setMsgReaction?: ReturnType<typeof vi.fn>
}

const createEvent = ({ adapter = oneBot, version, apk, sendApi, setMsgReaction, ...fields }: EventOptions = {}): MessageEvent => ({
  group_id: '10001',
  message_id: -17,
  ...fields,
  bot: { adapter, version, apk, sendApi, setMsgReaction }
} as unknown as MessageEvent)

type OneBotAction = typeof msg | typeof group | typeof unset

function oneBotPacket (action: OneBotAction, isSet: boolean, emoji = '389') {
  switch (action) {
    case msg: return [msg, { message_id: -17, emoji_id: emoji, set: isSet }]
    case group: return [group, { group_id: 10001, message_id: -17, code: emoji, is_set: isSet, is_add: isSet }]
    case unset: return [unset, { message_id: -17, emoji_id: emoji }]
  }
}

const milkyPacket = (seq: number, reaction: string, isAdd: boolean) =>
  [milky, { group_id: 10001, message_seq: seq, reaction, reaction_type: 'face', is_add: isAdd }]

const target = '10001/-17/389'

function oneBotRemote (accepted: readonly OneBotAction[], present: boolean, groupField: 'is_set' | 'is_add', fixedAdd = false) {
  const reactions = new Set(present ? [target] : [])
  const sendApi = vi.fn((action: OneBotAction, params: Record<string, unknown>) => {
    if (!accepted.includes(action)) return failed
    const key = action === group
      ? `${params.group_id}/${params.message_id}/${params.code}`
      : `10001/${params.message_id}/${params.emoji_id}`
    const add = action === group ? params[groupField] !== false : action === msg && (fixedAdd || params.set !== false)
    if (add) reactions.add(key)
    else reactions.delete(key)
    return ok
  })
  return { sendApi, reactions }
}

beforeEach(() => {
  configMock.app.EmojiReply = true
  globalThis.logger = {
    debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
  } as unknown as typeof logger
})

describe('T1 入口、协议和消息定位', () => {
  it.each([
    ['关闭开关', false, {}], ['isPrivate', true, { isPrivate: true }],
    ['is_private', true, { is_private: true }], ['缺消息 ID', true, { message_id: undefined }],
    ['空消息 ID', true, { message_id: '' }]
  ] as const)('%s 时不调用原生或底层', async (_label, enabled, fields) => {
    configMock.app.EmojiReply = enabled
    const setMsgReaction = vi.fn().mockResolvedValue(true)
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ contact: {}, version: napCat, setMsgReaction, sendApi, ...fields })
    expect(await setEmojiReaction(event, 389)).toBe(false)
    expect(setMsgReaction).not.toHaveBeenCalled()
    expect(sendApi).not.toHaveBeenCalled()
  })

  it('事件缺失或没有可用方法时返回 false', async () => {
    expect(await setEmojiReaction(undefined, 389)).toBe(false)
    expect(await setEmojiReaction(createEvent(), 389)).toBe(false)
  })

  it.each([
    ['仅 QQ', { adapter: 'QQ' }],
    ['v12', { adapter: { id: 'QQ', name: 'OneBotv12' }, version: { id: 'Lagrange' } }],
    ['Discord', { adapter: 'Discord', version: { id: 'Lagrange' } }],
    ['同级协议冲突', { adapter: {}, adapter_id: 'OneBotv11', adapter_name: 'Milky' }]
  ] as const)('%s 不发送底层请求', async (_label, metadata) => {
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ ...metadata, message_id: '88', message_seq: 91, sendApi })
    expect(await setEmojiReaction(event, 389)).toBe(false)
    expect(sendApi).not.toHaveBeenCalled()
  })

  it('Discord 原生返回空对象仍登记自己的表情', async () => {
    const contact = {}
    const setMsgReaction = vi.fn().mockResolvedValue({})
    const sendApi = vi.fn().mockResolvedValue(ok)
    const manager = new EmojiReactionManager(createEvent({
      adapter: 'Discord', version: { id: 'Lagrange' }, contact, setMsgReaction, sendApi
    }))
    expect(await manager.add('SUCCESS')).toBe(true)
    expect(manager.has('✅')).toBe(true)
    expect(setMsgReaction.mock.calls).toEqual([[contact, -17, '✅', true]])
    expect(sendApi).not.toHaveBeenCalled()
  })

  it.each([
    ['{}', {}, true], ['false', false, false]
  ] as const)('TRSS 原生 Lagrange 返回 %s 时按原生结果登记，不走 OneBot', async (_label, response, accepted) => {
    const contact = {}
    const setMsgReaction = vi.fn().mockResolvedValue(response)
    const sendApi = vi.fn().mockResolvedValue(ok)
    const manager = new EmojiReactionManager(createEvent({ adapter: { id: 'QQ', name: 'Lagrange' }, contact, setMsgReaction, sendApi }))
    const result = await manager.add(389)
    expect(setMsgReaction.mock.calls).toEqual([[contact, -17, 389, true]])
    expect(sendApi).not.toHaveBeenCalled()
    expect(result).toBe(accepted)
    expect(manager.has(389)).toBe(accepted)
  })

  it('按协议取四态表情，同时保留仅有 app_name 的 Discord 和未知平台的表情', () => {
    const stages = ['EYES', 'PROCESSING', 'SUCCESS', 'ERROR'] as const
    expect(stages.map(stage => getEmojiId(createEvent(), stage))).toEqual([424, 366, 389, 379])
    const discord = createEvent({ adapter: {}, version: { app_name: 'Discord' } })
    expect(stages.map(stage => getEmojiId(discord, stage))).toEqual(['👀', '⏳', '✅', '❌'])
    expect(getEmojiId(createEvent({ adapter: {}, version: { app_name: 'some-unknown-chat' } }), 'EYES')).toBe(128064)
  })

  it.each([
    { message_id: -17 }, { message_id: undefined, message: { message_id: -17 } },
    { message_id: undefined, message: { id: -17 } }
  ])('v11 保留短 ID 的符号，不用群内序号替换：%j', async fields => {
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ ...fields, adapter: {}, adapter_name: 'OneBotv11', message_seq: 91, sendApi })
    expect(await setEmojiReaction(event, 128064)).toBe(true)
    expect(sendApi.mock.calls).toEqual([oneBotPacket(msg, true, '128064')])
  })

  it.each([undefined, ' ', -1, 1.25, Number.MAX_SAFE_INTEGER + 1])('群号 %s 无效时只略过群动作', async groupId => {
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ group_id: groupId, version: { version: 'Lagrange.OneBot v1.0.0' }, sendApi })
    expect(await setEmojiReaction(event, 389)).toBe(true)
    expect(await setEmojiReaction(event, 389, false)).toBe(true)
    expect(sendApi.mock.calls).toEqual([oneBotPacket(msg, true), oneBotPacket(unset, false)])
  })
})

describe('T2 OneBot 同方向候选顺序与实际效果', () => {
  const routes = [
    { name: 'NapCat', metadata: { version: napCat }, add: [msg, group], remove: [msg, group, unset] },
    { name: 'SnowLuma', metadata: { version: { app_full_name: 'SnowLuma v1.0.0' } }, add: [group, msg], remove: [group, msg, unset] },
    { name: 'Lagrange', metadata: { version: { version: 'Lagrange.OneBot v1.0.0' } }, add: [group, msg], remove: [group, unset] },
    { name: 'LLOneBot', metadata: { version: { app_name: 'LLOneBot' } }, add: [msg, group], remove: [unset, group] },
    { name: 'LLOneBot 8.3.2', metadata: { version: { app_name: 'LLOneBot', app_version: '8.3.2' } }, add: [msg, group], remove: [unset, group, msg] },
    { name: '未知实现', metadata: { version: { app_name: 'go-cqhttp' } }, add: [msg, group], remove: [unset, group] },
    { name: '品牌混杂', metadata: { version: { app_name: 'NapCat', app_full_name: 'SnowLuma' } }, add: [msg, group], remove: [unset, group] }
  ] as const

  describe.each(routes)('$name', ({ name, metadata, add, remove }) => {
    for (const isSet of [true, false]) {
      const order: readonly OneBotAction[] = isSet ? add : remove
      it.each([...order, undefined])(`${isSet ? '添加' : '撤下'}：首个可用动作 %s`, async accepted => {
        const available = accepted ? order.slice(order.indexOf(accepted)) : []
        const remote = oneBotRemote(available, !isSet, name === 'Lagrange' ? 'is_add' : 'is_set')
        const event = createEvent({ ...metadata, sendApi: remote.sendApi })
        const result = await setEmojiReaction(event, 389, isSet)
        expect(remote.reactions).toEqual(new Set((accepted ? isSet : !isSet) ? [target] : []))
        const attempted = accepted ? order.slice(0, order.indexOf(accepted) + 1) : order
        expect(remote.sendApi.mock.calls).toEqual(attempted.map(action => oneBotPacket(action, isSet)))
        expect(result).toBe(accepted !== undefined)
      })
    }
  })

  it('仅有 apk.display 也能选到 SnowLuma 的群动作', async () => {
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ adapter: qqUnknown, apk: { display: 'SnowLuma' }, sendApi })
    expect(await setEmojiReaction(event, '389')).toBe(true)
    expect(sendApi.mock.calls).toEqual([oneBotPacket(group, true)])
  })
})

describe('T3 LLOneBot 版本决定能否用添加接口撤下', () => {
  it.each([
    ['3.34.1', { app_name: 'LLOneBot', app_version: '3.34.1' }],
    ['4.9.4 撤下接口失败', { app_name: 'LLOneBot', app_version: '4.9.4' }],
    ['未报版本', { app_name: 'LLOneBot' }],
    ['更高版本', { app_name: 'LLOneBot', app_version: '8.3.3' }],
    ['非精确版本', { app_name: 'LLOneBot', app_version: '8.3.2-beta' }],
    ['仅全名和版本相符', { app_full_name: 'LLOneBot', app_version: '8.3.2' }],
    ['品牌冲突', { app_name: 'LLOneBot', app_version: '8.3.2', id: 'NapCat' }]
  ] as const)('%s：撤下时不碰固定添加动作', async (_label, version) => {
    const remote = oneBotRemote([msg], false, 'is_set', true)
    const event = createEvent({ version, sendApi: remote.sendApi })
    expect(await setEmojiReaction(event, 389)).toBe(true)
    expect(remote.reactions.has(target)).toBe(true)
    remote.sendApi.mockClear()
    const removed = await setEmojiReaction(event, 389, false)
    expect(remote.sendApi.mock.calls).toEqual([oneBotPacket(unset, false), oneBotPacket(group, false)])
    expect(remote.reactions.has(target)).toBe(true)
    expect(removed).toBe(false)
  })

  it.each([
    ['4.9.4', [msg, unset], [unset]],
    ['8.3.2', [msg], [unset, group, msg]], ['v8.3.2', [msg], [unset, group, msg]]
  ] as const)('%s：已存在的表情能被实际撤下', async (version, accepted, order) => {
    const remote = oneBotRemote(accepted, true, 'is_set', version === '4.9.4')
    const event = createEvent({ version: { app_name: 'LLOneBot', app_version: version }, sendApi: remote.sendApi })
    expect(await setEmojiReaction(event, 389, false)).toBe(true)
    expect(remote.reactions.size).toBe(0)
    expect(remote.sendApi.mock.calls).toEqual(order.map(action => oneBotPacket(action, false)))
  })
})

describe('T4 Milky 只向正确群和序号发 face', () => {
  const profiles = [
    { name: '字符串适配器', adapter: 'Milky', mapsId: true },
    { name: '适配器 id', adapter: { id: 'Milky' }, mapsId: true },
    { name: '本机 Milky + Lagrange', adapter: { id: 'QQ', name: 'Milky' }, version: { name: 'Milky', id: 'Lagrange' }, mapsId: true },
    { name: '扁平 id', adapter: {}, adapter_id: 'mILKy', mapsId: true },
    { name: '扁平 name', adapter: {}, adapter_name: 'Milky', mapsId: true },
    { name: '仅 app_name', adapter: qqUnknown, version: { app_name: 'Milky' }, mapsId: false },
    { name: '仅 apk.display', adapter: qqUnknown, apk: { display: 'LLOneBot Milky' }, mapsId: false },
    { name: '仅 app_full_name', adapter: qqUnknown, version: { app_full_name: 'Lagrange.Milky v1.0.0' }, mapsId: false },
    { name: '仅 version.name + id', adapter: qqUnknown, version: { name: 'Milky', id: 'Lagrange' }, mapsId: false }
  ] as const

  describe.each(profiles)('$name', ({ name: _name, mapsId, ...metadata }) => {
    it('同一 ID 88 仅在宿主适配器映射下可用', async () => {
      const sendApi = vi.fn().mockResolvedValue(ok)
      const setMsgReaction = vi.fn().mockResolvedValue(true)
      const event = createEvent({ ...metadata, message_id: '88', sendApi, setMsgReaction })
      expect(await setEmojiReaction(event, 389, false)).toBe(mapsId)
      expect(sendApi.mock.calls).toEqual(mapsId ? [milkyPacket(88, '389', false)] : [])
      expect(setMsgReaction).not.toHaveBeenCalled()
    })

    it.each(['88', undefined])('消息 ID %s：只对显式序号 91 操作', async messageId => {
      const sendApi = vi.fn().mockResolvedValue(ok)
      const setMsgReaction = vi.fn().mockResolvedValue(true)
      const event = createEvent({ ...metadata, message_id: messageId, message_seq: '91', contact: {}, setMsgReaction, sendApi })
      const states = [['EYES', '424', true], ['PROCESSING', '366', true], ['SUCCESS', '389', true], ['ERROR', '379', false]] as const
      for (const [stage, , isSet] of states) {
        expect(await setEmojiReaction(event, getEmojiId(event, stage), isSet)).toBe(true)
      }
      expect(sendApi.mock.calls).toEqual(states.map(([, emoji, isSet]) => milkyPacket(91, emoji, isSet)))
      expect(setMsgReaction).not.toHaveBeenCalled()
    })

    it('显式序号无效时不能退回消息 ID', async () => {
      const sendApi = vi.fn().mockResolvedValue(ok)
      const setMsgReaction = vi.fn().mockResolvedValue(true)
      const event = createEvent({ ...metadata, message_id: '88', message_seq: ' ', contact: {}, setMsgReaction, sendApi })
      expect(await setEmojiReaction(event, 389)).toBe(false)
      expect(setMsgReaction).not.toHaveBeenCalled()
      expect(sendApi).not.toHaveBeenCalled()
    })
  })

  it('扁平 adapter_id 为 Milky 时将数字消息 ID 88 映射为群内序号', async () => {
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ adapter: {}, adapter_id: 'Milky', group_id: 10001, message_id: 88, sendApi })
    expect(await setEmojiReaction(event, 389)).toBe(true)
    expect(sendApi.mock.calls).toEqual([milkyPacket(88, '389', true)])
  })

  it('仅品牌为 LLOneBot Milky 时，即使有原生接点也不能从 ID 猜序号', async () => {
    const setMsgReaction = vi.fn().mockResolvedValue(true)
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ adapter: qqUnknown, apk: { display: 'LLOneBot Milky' }, message_id: '88', contact: {}, setMsgReaction, sendApi })
    expect(await setEmojiReaction(event, 389)).toBe(false)
    expect(setMsgReaction).not.toHaveBeenCalled()
    expect(sendApi).not.toHaveBeenCalled()
  })

  it.each([
    { group_id: undefined }, { group_id: ' ' }, { group_id: -1 }, { group_id: 1.25 }, { group_id: Number.MAX_SAFE_INTEGER + 1 },
    { message_seq: '' }, { message_seq: -1 }, { message_seq: '1.25' }, { message_seq: Number.MAX_SAFE_INTEGER + 1 },
    { message_id: undefined, message_seq: undefined }
  ])('群号或序号不可用时零发：%j', async fields => {
    const setMsgReaction = vi.fn().mockResolvedValue(true)
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ adapter: 'Milky', contact: {}, message_id: '88', message_seq: 88, setMsgReaction, sendApi, ...fields })
    expect(await setEmojiReaction(event, 389)).toBe(false)
    expect(setMsgReaction).not.toHaveBeenCalled()
    expect(sendApi).not.toHaveBeenCalled()
  })
})

describe('T5 原生和底层回执', () => {
  const timeout = Object.assign(new Error('请求超时'), { action: msg, timeout: 60000 })
  const rejected = Object.assign(new Error('请求被拒绝'), { error: failed })

  describe.each(['原生', '底层'])('%s 首项', entry => {
    const native = entry === '原生'
    it.each([
      ['false', false, '换'], ['success:false', { success: false }, '换'], ['ok:false', { ok: false }, '换'],
      ['failed/1', { status: 'failed', retcode: 1 }, '换'], ['failed/200', { status: 'failed', retcode: 200 }, '换'],
      ['failed/1404', failed, '换'], ['协议失败码', { retcode: 1404 }, '换'], ['宿主抛出 .error', rejected, '换'],
      ['ok/0', ok, '受理'], ['retcode:0', { retcode: 0 }, '受理'], ['async/1', { status: 'async', retcode: 1 }, '受理'],
      ['无返回值', undefined, native ? '受理' : '停止'], ['空对象', {}, '停止'], ['仅 retcode:1', { retcode: 1 }, '停止'],
      ['断线', new Error('network timeout'), '停止'], ['未知异常', new Error('unexpected reply'), '停止'],
      ['宿主超时', timeout, '停止'], ['错误文案含 unsupported 的宿主超时', Object.assign(new Error('unsupported'), { timeout: 60000, action: msg }), '停止']
    ] as const)('%s', async (_label, receipt, next) => {
      const sendApi = vi.fn().mockResolvedValue(ok)
      const setMsgReaction = native ? vi.fn() : undefined
      const first = setMsgReaction ?? sendApi
      if (receipt instanceof Error) first.mockRejectedValueOnce(receipt)
      else first.mockResolvedValueOnce(receipt)
      const contact = {}
      const event = createEvent({ contact, version: napCat, setMsgReaction, sendApi })
      const result = await setEmojiReaction(event, 389)
      if (setMsgReaction) expect(setMsgReaction.mock.calls).toEqual([[contact, -17, 389, true]])
      const raw = native ? [] : [oneBotPacket(msg, true)]
      if (next === '换') raw.push(oneBotPacket(native ? msg : group, true))
      expect(sendApi.mock.calls).toEqual(raw)
      expect(result).toBe(next !== '停止')
    })
  })

  it.each(['setMsgReaction is unsupported', 'setMsgReaction is not implemented', 'setMsgReaction 未实现'])('原生报告 %s 时尝试首个底层动作', async reason => {
    const contact = {}
    const setMsgReaction = vi.fn().mockRejectedValue(new Error(reason))
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ version: napCat, contact, setMsgReaction, sendApi })
    expect(await setEmojiReaction(event, 389)).toBe(true)
    expect(setMsgReaction.mock.calls).toEqual([[contact, -17, 389, true]])
    expect(sendApi.mock.calls).toEqual([oneBotPacket(msg, true)])
  })

  it('NapCat 原生报 unsupported response encoding 时结果不明，不再发包', async () => {
    const contact = {}
    const setMsgReaction = vi.fn().mockRejectedValue(new Error('unsupported response encoding'))
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ version: napCat, contact, setMsgReaction, sendApi })
    const result = await setEmojiReaction(event, 389)
    expect(setMsgReaction.mock.calls).toEqual([[contact, -17, 389, true]])
    expect(sendApi).not.toHaveBeenCalled()
    expect(result).toBe(false)
  })

  it.each(['contact', 'group', 'friend'] as const)('原生使用 %s 接点成功即停', async field => {
    const contact = {}
    const setMsgReaction = vi.fn().mockResolvedValue(true)
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ version: napCat, [field]: contact, setMsgReaction, sendApi })
    expect(await setEmojiReaction(event, 389, false)).toBe(true)
    expect(setMsgReaction.mock.calls).toEqual([[contact, -17, 389, false]])
    expect(sendApi).not.toHaveBeenCalled()
  })

  it.each(['协议拒绝', 'unsupported'])('原生异常带实际动作和失败回执时不重复发：%s', async reason => {
    const contact = {}
    const error = Object.assign(new Error(reason), { action: msg, error: failed })
    const setMsgReaction = vi.fn().mockRejectedValue(error)
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ contact, version: napCat, setMsgReaction, sendApi })
    expect(await setEmojiReaction(event, 389, false)).toBe(true)
    expect(setMsgReaction.mock.calls).toEqual([[contact, -17, 389, false]])
    expect(sendApi.mock.calls).toEqual([oneBotPacket(group, false)])
  })

  it('没有 contact、group 或 friend 时跳过原生', async () => {
    const setMsgReaction = vi.fn().mockResolvedValue(true)
    const sendApi = vi.fn().mockResolvedValue(ok)
    expect(await setEmojiReaction(createEvent({ version: napCat, setMsgReaction, sendApi }), 389)).toBe(true)
    expect(setMsgReaction).not.toHaveBeenCalled()
    expect(sendApi.mock.calls).toEqual([oneBotPacket(msg, true)])
  })

  it.each([
    ['原生明确拒绝', { status: 'failed', retcode: -400 }, true],
    ['原生断线', { status: 'failed', retcode: -1, action: milky, data: null, wording: '断线', error: '断线' }, false]
  ] as const)('Milky 序号与 ID 一致：%s', async (_label, receipt, retry) => {
    const contact = {}
    const setMsgReaction = vi.fn().mockResolvedValue(receipt)
    const sendApi = vi.fn().mockResolvedValue(ok)
    const event = createEvent({ adapter: 'Milky', message_id: '88', message_seq: 88, contact, setMsgReaction, sendApi })
    expect(await setEmojiReaction(event, 389)).toBe(retry)
    expect(setMsgReaction.mock.calls).toEqual([[contact, '88', 389, true]])
    expect(sendApi.mock.calls).toEqual(retry ? [milkyPacket(88, '389', true)] : [])
  })

  it('Milky 的 async/1 不能按 OneBot 的异步受理登记', async () => {
    const sendApi = vi.fn().mockResolvedValue({ status: 'async', retcode: 1 })
    const manager = new EmojiReactionManager(createEvent({ adapter: 'Milky', message_id: '88', sendApi }))
    expect(await manager.add('EYES')).toBe(false)
    expect(manager.count()).toBe(0)
    expect(sendApi.mock.calls).toEqual([milkyPacket(88, '424', true)])
  })

  it.each([
    ['有协议拒绝正文', { status: 'failed', retcode: -400 }, true],
    ['没有正文', null, false], ['未识别的正文', { detail: 'bad request' }, false]
  ] as const)('Milky 同一 HTTP 400 和 failed/-1 外壳：%s', async (_label, data, clearOld) => {
    const sendApi = vi.fn().mockResolvedValue(ok)
    const manager = new EmojiReactionManager(createEvent({ adapter: 'Milky', message_id: '88', sendApi }))
    expect(await manager.add('EYES')).toBe(true)
    sendApi.mockClear().mockResolvedValueOnce({ status: 'failed', retcode: -1, action: milky, error: 'HTTP 400', wording: 'HTTP 400', http_status: 400, data })
    const result = await manager.replace('EYES', 'PROCESSING', 0, new AbortController().signal)
    const packets = [milkyPacket(88, '366', true)]
    if (clearOld) packets.push(milkyPacket(88, '424', false))
    expect(sendApi.mock.calls).toEqual(packets)
    expect(result).toBe(false)
    expect(manager.has('EYES')).toBe(!clearOld)
    expect(manager.has('PROCESSING')).toBe(false)
    expect(manager.count()).toBe(clearOld ? 0 : 1)
  })
})

describe('T6 管理器只登记和移除已受理的表情', () => {
  it('添加穷尽不登记，撤下失败保留，撤下确认后才移除', async () => {
    const sendApi = vi.fn().mockResolvedValue(failed)
    const manager = new EmojiReactionManager(createEvent({ version: napCat, sendApi }))
    expect(await manager.add('SUCCESS')).toBe(false)
    expect(manager.has('SUCCESS')).toBe(false)
    expect(manager.count()).toBe(0)
    expect(sendApi.mock.calls).toEqual([oneBotPacket(msg, true), oneBotPacket(group, true)])

    sendApi.mockClear().mockResolvedValueOnce({ status: 'async', retcode: 1 })
    expect(await manager.add('SUCCESS')).toBe(true)
    expect(await manager.remove('SUCCESS')).toBe(false)
    expect(manager.has(389)).toBe(true)
    expect(manager.count()).toBe(1)
    expect(sendApi.mock.calls).toEqual([oneBotPacket(msg, true), oneBotPacket(msg, false), oneBotPacket(group, false), oneBotPacket(unset, false)])

    sendApi.mockClear().mockResolvedValueOnce({})
    expect(await manager.remove('SUCCESS')).toBe(false)
    expect(manager.has(389)).toBe(true)
    expect(manager.count()).toBe(1)
    sendApi.mockResolvedValueOnce({ status: 'async', retcode: 1 })
    expect(await manager.remove('SUCCESS')).toBe(true)
    expect(manager.has(389)).toBe(false)
    expect(manager.count()).toBe(0)
    expect(sendApi.mock.calls).toEqual([oneBotPacket(msg, false), oneBotPacket(msg, false)])
  })

  it.each([
    ['明确失败', failed, true], ['无法识别的回执', {}, false], ['断线', new Error('network disconnected'), false]
  ] as const)('不传信号替换：添加%s时按结果决定是否清旧', async (_label, receipt, clearOld) => {
    const sendApi = vi.fn().mockResolvedValue(ok)
    const manager = new EmojiReactionManager(createEvent({ version: napCat, sendApi }))
    expect(await manager.add('EYES')).toBe(true)
    sendApi.mockClear()
    if (receipt instanceof Error) sendApi.mockRejectedValueOnce(receipt)
    else sendApi.mockResolvedValueOnce(receipt)
    if (clearOld) sendApi.mockResolvedValueOnce(failed)
    const packets = [oneBotPacket(msg, true, '366')]
    if (clearOld) packets.push(oneBotPacket(group, true, '366'))
    vi.useFakeTimers()
    try {
      const settled = vi.fn()
      const replacing = manager.replace('EYES', 'PROCESSING', 2000).then(settled)
      await vi.advanceTimersByTimeAsync(1999)
      expect(sendApi.mock.calls).toEqual(packets)
      expect(settled.mock.calls).toEqual(clearOld ? [] : [[false]])
      await vi.advanceTimersByTimeAsync(1)
      await replacing
      expect(settled.mock.calls).toEqual([[false]])
    } finally {
      vi.useRealTimers()
    }
    if (clearOld) packets.push(oneBotPacket(msg, false, '424'))
    expect(sendApi.mock.calls).toEqual(packets)
    expect(manager.has('EYES')).toBe(!clearOld)
    expect(manager.has('PROCESSING')).toBe(false)
    expect(manager.count()).toBe(clearOld ? 0 : 1)
  })

  it('替换返回添加结果，旧表情撤下失败时两者都保留', async () => {
    const sendApi = vi.fn().mockResolvedValue(ok)
    const manager = new EmojiReactionManager(createEvent({ version: napCat, sendApi }))
    expect(await manager.add('EYES')).toBe(true)
    sendApi.mockClear().mockResolvedValue(failed).mockResolvedValueOnce(ok)
    expect(await manager.replace('EYES', 'SUCCESS', 0)).toBe(true)
    expect(sendApi.mock.calls).toEqual([
      oneBotPacket(msg, true), oneBotPacket(msg, false, '424'), oneBotPacket(group, false, '424'), oneBotPacket(unset, false, '424')
    ])
    expect(manager.has('EYES')).toBe(true)
    expect(manager.has('SUCCESS')).toBe(true)
    expect(manager.count()).toBe(2)
  })
})
