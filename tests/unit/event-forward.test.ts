import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppConfig } from '@/types/config'
import type { Cfg } from '@/module/utils/config/Config'
import type { MessageEvent } from '@/types/message'
import { sendEventForward } from '@/module/utils/host/event-forward'

const { app, disk, legacy, disposers } = vi.hoisted(() => ({
  app: { fakeForward: false } as AppConfig,
  disk: { cfg: undefined as Cfg | undefined },
  legacy: vi.fn<(event: unknown, messages: unknown[], title: string) => unknown>(),
  disposers: new Map<string, () => unknown>()
}))
vi.mock('@/module/utils/config/Config', () => ({
  default: {
    get app () { return disk.cfg?.app ?? app },
    ModifyPro: (...args: Parameters<Cfg['ModifyPro']>) => disk.cfg?.ModifyPro(...args),
    modify: (...args: Parameters<Cfg['modify']>) => disk.cfg?.modify(...args)
  }
}))
vi.mock('@/module/hot-reload/index', () => ({ registerDisposer: vi.fn() }))
vi.mock('@/module/hot-reload/host-reload', () => ({ scheduleConfigRebuild: vi.fn() }))
vi.mock('@/runtime/common', () => ({ default: { makeForwardMsg: legacy } }))
vi.mock('@/module/hot-reload/disposers', () => ({
  registerDisposer: (name: string, dispose: () => unknown) => disposers.set(name, dispose)
}))

const preview = { title: '图片合集', preview: ['点击查看解析结果'], summary: '查看2张图片消息', prompt: '图集解析结果' }
const oneBotCard = { source: '图片合集', news: [{ text: '点击查看解析结果' }], summary: '查看2张图片消息', prompt: '图集解析结果' }
const ok = (data: unknown) => ({ status: 'ok', retcode: 0, data })
const image = { type: 'image', file: 'C:/media/第二张.png' }
const messages = ['第一条', [image, '题注']]
const legacyCard = { type: 'node', data: ['旧标题', ...messages] }
const globalSend = vi.fn()
const globalBuild = vi.fn()
const globalPick = vi.fn()
type NodeInput = { user_id: string | number; nickname: string; message: unknown }
type ProtocolName = 'OneBotv11' | 'Milky'
type TestSegment = { type: 'text'; text: string } | { type: 'image' | 'video' | 'file'; file: string }
const authorModes = [
  ['trigger', 303, '触发者'], ['custom', 808, '自定义署名'], ['manager', 2854196310, 'Q群管家']
] as const

function expectedMilkyNode (account: number, nickname: string, segments: unknown[]) {
  return {
    user_id: account,
    uin: String(account),
    nickname,
    sender_name: nickname,
    avatar_url: `https://q.qlogo.cn/g?b=qq&s=0&nk=${account}`,
    segments,
    message: segments,
    time: 123
  }
}

function host (name: ProtocolName, uin = 202, brand = '') {
  const adapter = {
    id: name === 'Milky' ? 'Milky' : 'QQ',
    name,
    makeForwardMsg: vi.fn(async function (this: unknown, nodes: NodeInput[]): Promise<unknown> {
      expect(this).toBe(adapter)
      const converted = nodes.map(node => {
        const parts: unknown[] = Array.isArray(node.message) ? node.message : [node.message]
        const segments = parts.map(part => {
          if (typeof part === 'string') return { type: 'text', data: { text: part } }
          const segment = part as TestSegment
          if (segment.type === 'text') return { type: 'text', data: { text: segment.text } }
          const { type, file } = segment
          if (name === 'OneBotv11') return { type, data: { file } }
          const uri = /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(file) ? `file://${file}` : file
          return { type, data: type === 'image' ? { uri, sub_type: 'normal' } : { uri, thumb_uri: undefined } }
        })
        if (name === 'Milky') {
          return {
            user_id: Number(node.user_id),
            uin: String(Number(node.user_id)),
            sender_name: node.nickname,
            nickname: node.nickname,
            avatar_url: `https://q.qlogo.cn/g?b=qq&s=0&nk=${Number(node.user_id)}`,
            segments,
            message: segments,
            time: 123
          }
        }
        return { type: 'node', data: { uin: String(node.user_id), name: node.nickname, content: segments, time: 123 } }
      })
      return name === 'Milky' ? [{ type: 'forward', data: { messages: converted } }] : converted
    })
  }
  const bot = {
    adapter,
    uin,
    nickname: `机器人${uin}`,
    version: { app_name: brand, version: '9.9' },
    sendApi: vi.fn(async function (this: unknown, action: string, _params: Record<string, unknown>): Promise<unknown> {
      expect(this).toBe(bot)
      return action === 'get_impl_info' ? ok({ milky_version: '1.2' }) : ok(name === 'Milky' ? { message_seq: 17, time: 1 } : { message_id: 71 })
    })
  }
  return bot
}

function eventFor (bot: ReturnType<typeof host>, group = true) {
  return {
    bot,
    self_id: bot.uin,
    user_id: '303',
    sender: { user_id: '304', nickname: '触发者', card: '群名片' },
    message_type: group ? 'group' : 'private',
    group_id: group ? '404' : undefined,
    reply: vi.fn()
  }
}

const send = (event: object, body: unknown[] = messages, signal?: AbortSignal, deadline?: number) =>
  sendEventForward(event as MessageEvent, body, '旧标题', preview, signal, deadline)

async function withDiskApp (yaml: string, run: (file: string, reopen: () => Promise<void>) => Promise<void>) {
  const { Cfg } = await vi.importActual<typeof import('@/module/utils/config/Config')>('@/module/utils/config/Config')
  const root = await mkdtemp(join(tmpdir(), 'kkk-event-author-'))
  try {
    const defaults = join(root, 'config', 'default_config')
    const user = join(root, 'config', 'config')
    await mkdir(defaults, { recursive: true })
    await mkdir(user, { recursive: true })
    await writeFile(join(defaults, 'app.yaml'), '{}\n')
    const file = join(user, 'app.yaml')
    await writeFile(file, yaml)
    const reopen = async () => {
      const cfg = new Cfg(root)
      await cfg.closeWatchers()
      disk.cfg = cfg.initCfg()
    }
    await reopen()
    await run(file, reopen)
  } finally {
    disk.cfg = undefined
    await rm(root, { recursive: true, force: true })
  }
}

beforeEach(() => {
  delete app.forwardAuthorMode
  delete app.forwardAuthorAccount
  delete app.forwardAuthorNickname
  app.fakeForward = false
  legacy.mockReset().mockResolvedValue(legacyCard)
  globalBuild.mockClear()
  globalSend.mockClear()
  globalPick.mockClear()
  const accountA = {
    uin: 101,
    nickname: '全局101',
    makeForwardMsg: globalBuild,
    sendApi: globalSend,
    sendMsg: globalSend,
    pickGroup: globalPick,
    pickFriend: globalPick
  }
  vi.stubGlobal('Bot', { ...accountA, uin: [101], 101: accountA })
})
afterEach(() => {
  expect(globalPick).not.toHaveBeenCalled()
  expect(globalBuild).not.toHaveBeenCalled()
  expect(globalSend).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('事件转发的最终投递', () => {
  for (const name of ['OneBotv11', 'Milky'] as const) {
    for (const group of [true, false]) {
      it.each([
        ...authorModes,
        ['继承旧 true', 303, '触发者'],
        ['继承旧 false', 2854196310, 'Q群管家'],
        ['新模式为空且旧 true', 303, '触发者'],
        ['两个键都缺失', 2854196310, 'Q群管家']
      ] as const)(`${name} ${group ? '群' : '好友'}：%s 只切换各节点署名`, async (mode, author, nickname) => {
        app.fakeForward = mode === '继承旧 true' || mode === '新模式为空且旧 true' || mode === 'manager' || mode === 'custom'
        if (mode === '两个键都缺失') delete app.fakeForward
        if (mode === '新模式为空且旧 true') app.forwardAuthorMode = ''
        if (mode === 'trigger' || mode === 'custom' || mode === 'manager') app.forwardAuthorMode = mode
        Object.assign(app, { forwardAuthorAccount: '808', forwardAuthorNickname: '自定义署名' })
        const bot = host(name)
        const event = eventFor(bot, group)
        expect(await send(event)).toEqual({ kind: 'confirmed' })
        const text = { type: 'text', data: { text: '第一条' } }
        const caption = { type: 'text', data: { text: '题注' } }
        const target = group ? 'group_id' : 'user_id'
        if (name === 'OneBotv11') {
          expect(bot.sendApi.mock.calls).toEqual([[group ? 'send_group_forward_msg' : 'send_private_forward_msg', {
            [target]: group ? '404' : '303',
            ...oneBotCard,
            messages: [
              { type: 'node', data: { uin: String(author), name: nickname, content: [text], time: 123, ...oneBotCard } },
              { type: 'node', data: { uin: String(author), name: nickname, content: [{ type: 'image', data: { file: image.file } }, caption], time: 123 } }
            ]
          }]])
        } else {
          expect(bot.sendApi.mock.calls).toEqual([['get_impl_info', {}], [group ? 'send_group_message' : 'send_private_message', {
            [target]: group ? 404 : 303,
            message: [{
              type: 'forward',
              data: {
                ...preview,
                messages: [
                  expectedMilkyNode(author, nickname, [text]),
                  expectedMilkyNode(author, nickname, [{ type: 'image', data: { uri: `file://${image.file}`, sub_type: 'normal' } }, caption])
                ]
              }
            }]
          }]])
        }
        expect(bot.adapter.makeForwardMsg).toHaveBeenCalledOnce()
        expect(event.reply).not.toHaveBeenCalled()
        expect(legacy).not.toHaveBeenCalled()
      })
    }
  }

  it.each([true, false])('SnowLuma 群=%s：四项只放顶层，文件留在首节点', async group => {
    const bot = host('OneBotv11', 505, 'SnowLuma')
    const file = { type: 'file', file: 'C:/media/附件.zip' }
    await send(eventFor(bot, group), [file])
    expect(bot.sendApi.mock.calls).toEqual([[group ? 'send_group_forward_msg' : 'send_private_forward_msg', {
      [group ? 'group_id' : 'user_id']: group ? '404' : '303',
      ...oneBotCard,
      messages: [{ type: 'node', data: { uin: '2854196310', name: 'Q群管家', time: 123, content: [{ type: 'file', data: { file: file.file } }] } }]
    }]])
  })

  it('OneBot 同一用户的群临时会话只构造原节点，好友才原生投递', async () => {
    const bot = host('OneBotv11')
    const temporary = { ...eventFor(bot, false), sub_type: 'group' }
    const friend = { ...temporary, sub_type: 'friend' }
    expect(await send(temporary)).toEqual({ kind: 'legacy', message: legacyCard })
    expect(legacy.mock.calls).toEqual([[temporary, messages, '旧标题']])
    expect(bot.adapter.makeForwardMsg).not.toHaveBeenCalled()
    expect(bot.sendApi).not.toHaveBeenCalled()
    expect(await send(friend)).toEqual({ kind: 'confirmed' })
    expect(bot.sendApi.mock.calls).toMatchObject([['send_private_forward_msg', { user_id: '303' }]])
    expect(legacy).toHaveBeenCalledOnce()
    expect(temporary.reply).not.toHaveBeenCalled()
  })

  it.each([
    ['SnowLuma', 'NapCat', false],
    ['NapCat', 'SnowLuma', true]
  ] as const)('混合品牌以 app_name=%s 为准：app_full_name 含 %s，首节点复制=%s', async (name, other, copy) => {
    const bot = host('OneBotv11', 202, name)
    Object.assign(bot.version, { app_full_name: `${name} (${other})` })
    expect(await send(eventFor(bot), ['正文'])).toEqual({ kind: 'confirmed' })
    expect(bot.sendApi.mock.calls).toStrictEqual([['send_group_forward_msg', {
      group_id: '404',
      ...oneBotCard,
      messages: [{
        type: 'node',
        data: {
          uin: '2854196310',
          name: 'Q群管家',
          time: 123,
          content: [{ type: 'text', data: { text: '正文' } }],
          ...(copy ? oneBotCard : {})
        }
      }]
    }]])
  })

  it('频道即使有合法自定义作者和群号，也只由宿主构造一次', async () => {
    Object.assign(app, { forwardAuthorMode: 'custom', forwardAuthorAccount: 808, forwardAuthorNickname: '自定义署名' })
    const bot = host('OneBotv11')
    const event = { ...eventFor(bot), message_type: 'guild' }
    expect(await send(event)).toEqual({ kind: 'legacy', message: legacyCard })
    expect(legacy).toHaveBeenCalledExactlyOnceWith(event, messages, '旧标题')
    expect(bot.adapter.makeForwardMsg).not.toHaveBeenCalled()
    expect(bot.sendApi).not.toHaveBeenCalled()
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('D3 自定义账号有效但 YAML 昵称空白：群内每个节点都用固定身份，文件逐字节不变', async () => {
    const yaml = '# 手改的署名\nforwardAuthorMode: custom\nforwardAuthorAccount: "808"\nforwardAuthorNickname: "  "\n'
    await withDiskApp(yaml, async file => {
      const before = await readFile(file)
      expect(before).toEqual(Buffer.from(yaml))
      const bot = host('OneBotv11')
      const event = eventFor(bot)
      expect(await send(event)).toEqual({ kind: 'confirmed' })
      expect(bot.sendApi.mock.calls).toStrictEqual([['send_group_forward_msg', {
        group_id: '404',
        ...oneBotCard,
        messages: [
          { type: 'node', data: { uin: '2854196310', name: 'Q群管家', time: 123, ...oneBotCard, content: [{ type: 'text', data: { text: '第一条' } }] } },
          {
            type: 'node',
            data: {
              uin: '2854196310',
              name: 'Q群管家',
              time: 123,
              content: [
                { type: 'image', data: { file: image.file } }, { type: 'text', data: { text: '题注' } }
              ]
            }
          }
        ]
      }]])
      expect(event.reply).not.toHaveBeenCalled()
      expect(legacy).not.toHaveBeenCalled()
      expect(await readFile(file)).toEqual(before)
    })
  })

  it.each(['OneBotv11', 'Milky'] as const)('%s 最终请求保留对象文本正文和视频原 URI', async name => {
    const bot = host(name)
    const file = 'file:///media/live.mp4'
    expect(await send(eventFor(bot), [{ type: 'text', text: '实况说明' }, { type: 'video', file }])).toEqual({ kind: 'confirmed' })
    const text = { type: 'text', data: { text: '实况说明' } }
    if (name === 'Milky') {
      expect(bot.sendApi.mock.calls).toMatchObject([['get_impl_info', {}], ['send_group_message', {
        group_id: 404,
        message: [{
          type: 'forward',
          data: {
            messages: [
              { segments: [text] }, { segments: [{ type: 'video', data: { uri: file } }] }
            ]
          }
        }]
      }]])
    } else {
      expect(bot.sendApi.mock.calls).toMatchObject([['send_group_forward_msg', {
        group_id: '404',
        messages: [
          { data: { content: [text] } }, { data: { content: [{ type: 'video', data: { file } }] } }
        ]
      }]])
    }
  })

  it('首元素为引用时不改引用，也不把预览移到第二个节点', async () => {
    const bot = host('OneBotv11')
    const reference = { type: 'node', data: { id: '42' } }
    const custom = { type: 'node', data: { uin: '202', name: '机器人202', content: [{ type: 'text', data: { text: '二' } }] } }
    const original = structuredClone([reference, custom])
    bot.adapter.makeForwardMsg.mockResolvedValue([reference, custom])
    await send(eventFor(bot))
    expect(bot.sendApi.mock.calls).toEqual([['send_group_forward_msg', { group_id: '404', messages: original, ...oneBotCard }]])
  })

  it.each(['QQ/WS', '品牌', '冲突', '实现冲突', 'v12', 'SDK', '字符串', '无转换', '无接口', '无群号', '无身份', '未知段', '嵌套转发', 'Milky 内嵌 data'])('%s：原消息与旧标题只交给宿主一次', async scenario => {
    const bot = host(scenario === 'Milky 内嵌 data' ? 'Milky' : 'OneBotv11')
    const event = eventFor(bot)
    const overrides: Record<string, unknown> = {}
    let body: unknown[] = messages
    switch (scenario) {
      case 'QQ/WS': Object.assign(bot, { ws: {} }); Object.assign(bot.adapter, { name: 'QQ' }); break
      case '品牌': Object.assign(bot.adapter, { name: 'NapCat' }); break
      case '冲突': overrides.adapter_name = 'Milky'; break
      case '实现冲突': bot.version.app_name = 'Milky'; break
      case 'v12': Object.assign(bot.adapter, { name: 'OneBot v12' }); break
      case 'SDK': Object.assign(bot.adapter, { name: 'ICQQ' }); break
      case '字符串': Object.assign(bot, { adapter: 'OneBotv11' }); break
      case '无转换': Object.assign(bot.adapter, { makeForwardMsg: undefined }); break
      case '无接口': Object.assign(bot, { sendApi: undefined }); break
      case '无群号': overrides.group_id = undefined; break
      case '无身份': app.forwardAuthorMode = 'trigger'; overrides.user_id = ''; overrides.sender = { user_id: 0 }; break
      case '未知段': body = [image, [{ type: 'button', text: '不可丢' }]]; break
      case '嵌套转发': body = [image, { type: 'node', data: [] }]; break
      case 'Milky 内嵌 data': body = [image, { type: 'image', data: { file: image.file } }]; break
    }
    const input = { ...event, ...overrides }
    expect(await send(input, body)).toEqual({ kind: 'legacy', message: legacyCard })
    expect(legacy.mock.calls).toEqual([[input, body, '旧标题']])
    if (scenario !== '无接口') expect(bot.sendApi).not.toHaveBeenCalled()
    expect(event.reply).not.toHaveBeenCalled()
  })

  it.each(['OneBotv11', 'Milky'] as const)('%s：空正文或空转换结果不投递', async name => {
    const bot = host(name)
    const event = eventFor(bot)
    expect(await send(event, [])).toEqual({ kind: 'skipped' })
    expect(bot.sendApi).not.toHaveBeenCalled()
    bot.adapter.makeForwardMsg.mockResolvedValue(name === 'Milky' ? [{ type: 'forward', data: { messages: [] } }] : [])
    expect(await send(event)).toEqual({ kind: 'skipped' })
    expect(bot.sendApi.mock.calls.filter(([action]) => action !== 'get_impl_info')).toEqual([])
    expect(legacy).not.toHaveBeenCalled()
  })

  it('转换异常保留原错误，零次投递', async () => {
    const bot = host('OneBotv11')
    const error = new Error('宿主转换异常')
    bot.adapter.makeForwardMsg.mockRejectedValue(error)
    await expect(send(eventFor(bot))).rejects.toBe(error)
    expect(bot.sendApi).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
  })

  it.each([true, false])('事件账号无效、昵称空白：继承触发者用备选账号文本，否则用固定身份，fakeForward=%s', async fake => {
    const bot = host('OneBotv11')
    const event = { ...eventFor(bot), self_id: 0, user_id: '', sender: { user_id: 303, nickname: '  ' } }
    bot.nickname = ''
    app.fakeForward = fake
    expect(await send(event, ['正文'])).toEqual({ kind: 'confirmed' })
    const author = fake ? 303 : 2854196310
    expect(bot.adapter.makeForwardMsg).toHaveBeenCalledWith([{ user_id: author, nickname: fake ? '303' : 'Q群管家', message: '正文' }])
  })

  it('只有 reply 的旧事件：同步卡原样交还，异步构造到期不交还', async () => {
    const event = { reply: vi.fn() }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10)
    legacy.mockReturnValueOnce(legacyCard)
    expect(await send(event)).toEqual({ kind: 'legacy', message: legacyCard })
    const started = Promise.withResolvers<void>()
    const card = Promise.withResolvers<unknown>()
    legacy.mockImplementationOnce(() => { started.resolve(); return card.promise })
    const sending = send(event, messages, undefined, 20)
    await started.promise
    clock.mockReturnValue(20)
    card.resolve(legacyCard)
    expect(await sending).toEqual({ kind: 'skipped' })
    expect(legacy.mock.calls).toEqual([[event, messages, '旧标题'], [event, messages, '旧标题']])
    expect(event.reply).not.toHaveBeenCalled()
  })
})

describe('ICQQ 事件联系人的制卡入参', () => {
  for (const group of [true, false]) {
    it.each([
      ['触发者', 'trigger', 303, '触发者'],
      ['固定身份', 'manager', 2854196310, 'Q群管家'],
      ['文本账号进入ICQQ：锅巴保存', 'custom', 808, '面板署名'],
      ['文本账号进入ICQQ：YAML 引号', 'custom', 809, '手写署名']
    ] as const)(`${group ? '群' : '好友'} %s`, async (source, mode, account, nickname) => {
      const sdk = { uin: 202 }
      const bot = { uin: 202, nickname: '机器人202', sdk, adapter: { id: 'QQ', name: 'ICQQ' }, sendApi: vi.fn() }
      const contact = (id: number) => ({
        raw: {
          c: sdk,
          makeForwardMsg: vi.fn<(_nodes: NodeInput[]) => Promise<unknown>>().mockResolvedValue({
            type: 'json', data: { app: 'com.tencent.multimsg', meta: { detail: { resid: `res-${id}`, uniseq: `seq-${id}` } } }
          })
        },
        sendMsg: vi.fn().mockResolvedValue({ message_id: '已发送' })
      })
      const groupContact = contact(404)
      const friendContact = contact(303)
      const [target, wrong] = group ? [groupContact, friendContact] : [friendContact, groupContact]
      const event = {
        bot,
        self_id: 202,
        user_id: '303',
        sender: { user_id: '304', nickname: '触发者' },
        message_type: group ? 'group' : 'private',
        sub_type: group ? 'normal' : 'friend',
        group_id: group ? 404 : undefined,
        group: groupContact,
        friend: friendContact,
        reply: vi.fn()
      }
      const check = async () => {
        expect(await send(event)).toEqual({ kind: 'confirmed' })
        expect(target.raw.c).toBe(event.bot.sdk)
        expect(target.raw.makeForwardMsg).toHaveBeenCalledOnce()
        expect(target.raw.makeForwardMsg.mock.contexts[0]).toBe(target.raw)
        const nodes = target.raw.makeForwardMsg.mock.calls[0]?.[0] ?? []
        expect(nodes).toHaveLength(2)
        for (const node of nodes) {
          expect(typeof node.user_id).toBe('number')
          expect(node.user_id).toBe(account)
        }
        expect(nodes.map(node => [node.nickname, node.message])).toEqual([[nickname, '第一条'], [nickname, [image, '题注']]])
        const id = group ? 404 : 303
        expect(target.sendMsg).toHaveBeenCalledExactlyOnceWith({
          type: 'json',
          data: {
            app: 'com.tencent.multimsg',
            prompt: preview.prompt,
            desc: preview.prompt,
            meta: {
              detail: {
                resid: `res-${id}`, uniseq: `seq-${id}`, source: preview.title, news: [{ text: '点击查看解析结果' }], summary: preview.summary
              }
            }
          }
        })
        expect(target.sendMsg.mock.contexts[0]).toBe(target)
        expect(wrong.raw.makeForwardMsg).not.toHaveBeenCalled()
        expect(wrong.sendMsg).not.toHaveBeenCalled()
        expect(event.reply).not.toHaveBeenCalled()
        expect(bot.sendApi).not.toHaveBeenCalled()
        expect(legacy).not.toHaveBeenCalled()
      }
      if (mode !== 'custom') {
        app.forwardAuthorMode = mode
        await check()
      } else if (source === '文本账号进入ICQQ：锅巴保存') {
        await withDiskApp('forwardAuthorMode: manager\n', async (_file, reopen) => {
          const { supportGuoba } = await import('@/module/guoba/index')
          const save = supportGuoba().configInfo?.setConfigData
          if (!save) throw new Error('锅巴缺少保存入口')
          const Result = { ok: vi.fn(), error: vi.fn() }
          const data = { app: { forwardAuthorMode: 'custom', forwardAuthorAccount: '808', forwardAuthorNickname: '面板署名' } }
          await save(data as Parameters<typeof save>[0], { Result } as unknown as Parameters<typeof save>[1])
          expect(Result.ok).toHaveBeenCalledOnce()
          expect(Result.error).not.toHaveBeenCalled()
          await reopen()
          await check()
        })
      } else {
        await withDiskApp('forwardAuthorMode: custom\nforwardAuthorAccount: "809"\nforwardAuthorNickname: 手写署名\n', async () => {
          expect(disk.cfg?.app.forwardAuthorAccount).toBe('809')
          await check()
        })
      }
    })
  }
})

describe('Milky 实例能力', () => {
  const adapterFile = new URL('../../../adapter/Milky.js', import.meta.url)
  it.skipIf(!existsSync(adapterFile))('本机 Milky 原转换：最终动作保留两项署名、头像及图文分段', async () => {
    const source = await readFile(adapterFile, 'utf8')
    const registration = source.indexOf('Bot.adapter.push(')
    expect(registration).toBeGreaterThanOrEqual(0)
    const adapters: Array<{ makeForwardMsg: (nodes: NodeInput[]) => Promise<unknown> }> = []
    vi.spyOn(Date, 'now').mockReturnValue(123000)
    runInNewContext(source.slice(registration), { Bot: { adapter: adapters, uin: [101] }, Buffer, Date })
    const [original] = adapters
    if (!original) throw new Error('本机 Milky 适配器没有注册')
    const bot = host('Milky')
    bot.adapter.makeForwardMsg.mockImplementation(nodes => original.makeForwardMsg(nodes))
    Object.assign(app, { forwardAuthorMode: 'custom', forwardAuthorAccount: '808', forwardAuthorNickname: '自定义署名' })
    const event = eventFor(bot, false)
    expect(await send(event)).toEqual({ kind: 'confirmed' })
    expect(bot.sendApi.mock.calls).toEqual([['get_impl_info', {}], ['send_private_message', {
      user_id: 303,
      message: [{
        type: 'forward',
        data: {
          ...preview,
          messages: [
            expectedMilkyNode(808, '自定义署名', [{ type: 'text', data: { text: '第一条' } }]),
            expectedMilkyNode(808, '自定义署名', [
              { type: 'image', data: { uri: 'file://C:/media/第二张.png', sub_type: 'normal' } }, { type: 'text', data: { text: '题注' } }
            ])
          ]
        }
      }]
    }]])
    expect(event.reply).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
  })

  it.each([
    ['1.1', ok({ milky_version: '1.1' }), false], ['1.2', ok({ milky_version: '1.2' }), true],
    ['1.3', ok({ milky_version: '1.3' }), true], ['1.10', ok({ milky_version: '1.10' }), true],
    ['主版未知', ok({ milky_version: '2.0' }), false], ['坏格式', ok({ milky_version: '1.2坏' }), false],
    ['实现版本', ok({ impl_version: '9.9' }), false],
    ['失败', { status: 'failed', retcode: 0, data: { milky_version: '1.3' } }, false],
    ['查询异常', new Error('查询失败'), false]
  ] as const)('%s：只查一次，旧端仍由事件机器人发送固定署名的节点', async (_label, response, supports) => {
    const bot = host('Milky')
    if (response instanceof Error) bot.sendApi.mockRejectedValueOnce(response)
    else bot.sendApi.mockResolvedValueOnce(response)
    for (const group of [true, false]) expect(await send(eventFor(bot, group), ['正文'])).toEqual({ kind: 'confirmed' })
    const node = expectedMilkyNode(2854196310, 'Q群管家', [{ type: 'text', data: { text: '正文' } }])
    const message = [{ type: 'forward', data: { ...(supports ? preview : {}), messages: [node] } }]
    expect(bot.sendApi.mock.calls).toEqual([
      ['get_impl_info', {}], ['send_group_message', { group_id: 404, message }], ['send_private_message', { user_id: 303, message }]
    ])
    expect(legacy).not.toHaveBeenCalled()
  })

  it.each(['查询前取消', '取消', '到期'])('同一实例并发：首个等待者%s，另一个仍按自己的期限投递', async mode => {
    const bot = host('Milky', 707)
    const controller = new AbortController()
    const friend = new AbortController()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10)
    const info = Promise.withResolvers<unknown>()
    bot.sendApi.mockImplementation(async action => action === 'get_impl_info' ? info.promise : ok({ message_seq: 17 }))
    const first = send(eventFor(bot), ['群正文'], controller.signal, 20)
    const second = send(eventFor(bot, false), ['好友正文'], friend.signal, 30)
    if (mode !== '查询前取消') {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(bot.sendApi.mock.calls).toEqual([['get_impl_info', {}]])
    }
    if (mode === '到期') clock.mockReturnValue(20)
    else controller.abort()
    info.resolve(ok({ milky_version: '1.3' }))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(bot.sendApi.mock.calls).toStrictEqual([['get_impl_info', {}], ['send_private_message', {
      user_id: 303,
      message: [{
        type: 'forward',
        data: {
          ...preview,
          messages: [
            expectedMilkyNode(2854196310, 'Q群管家', [{ type: 'text', data: { text: '好友正文' } }])
          ]
        }
      }]
    }]])
    expect(await Promise.all([first, second])).toEqual([{ kind: 'skipped' }, { kind: 'confirmed' }])
    expect(bot.adapter.makeForwardMsg).toHaveBeenCalledTimes(1)
    expect(legacy).not.toHaveBeenCalled()
  })

  it('同账号不同实例先后完成：旧实例发普通卡，新实例独立查询后发预览卡', async () => {
    const first = host('Milky', 606)
    const replacement = host('Milky', 606)
    replacement.adapter = first.adapter
    first.sendApi.mockImplementation(async action => action === 'get_impl_info' ? ok({ milky_version: '1.1' }) : ok({ message_seq: 16 }))
    const node = expectedMilkyNode(2854196310, 'Q群管家', [{ type: 'text', data: { text: '正文' } }])
    expect(await send(eventFor(first), ['正文'])).toEqual({ kind: 'confirmed' })
    expect(await send(eventFor(replacement, false), ['正文'])).toEqual({ kind: 'confirmed' })
    expect(first.sendApi.mock.calls).toStrictEqual([['get_impl_info', {}], ['send_group_message', {
      group_id: 404, message: [{ type: 'forward', data: { messages: [node] } }]
    }]])
    expect(replacement.sendApi.mock.calls).toStrictEqual([['get_impl_info', {}], ['send_private_message', {
      user_id: 303, message: [{ type: 'forward', data: { ...preview, messages: [node] } }]
    }]])
    expect(legacy).not.toHaveBeenCalled()
  })

  it('另一账号独立投递；换代后旧查询不能回写', async () => {
    const first = host('Milky')
    const other = host('Milky', 505)
    const pending = Promise.withResolvers<unknown>()
    first.sendApi.mockReturnValueOnce(pending.promise)
    const older = send(eventFor(first))
    await send(eventFor(other))
    expect(disposers.size).toBe(1)
    for (const dispose of disposers.values()) dispose()
    await send(eventFor(first))
    pending.resolve(ok({ milky_version: '1.1' }))
    await older
    await send(eventFor(first))
    expect(first.sendApi.mock.calls.map(([action]) => action)).toEqual(['get_impl_info', 'get_impl_info', 'send_group_message', 'send_group_message', 'send_group_message'])
    expect(first.sendApi.mock.calls[4]?.[1]).toMatchObject({ message: [{ data: preview }] })
    expect(other.sendApi.mock.calls.map(([action]) => action)).toEqual(['get_impl_info', 'send_group_message'])
    const otherNode = expect.objectContaining({ user_id: 2854196310, sender_name: 'Q群管家' })
    expect(other.sendApi.mock.calls[1]?.[1]).toMatchObject({ message: [{ data: { ...preview, messages: [otherNode, otherNode] } }] })
  })
})

describe('投递与回执的截止线', () => {
  it('读取转换能力时取消，不开始版本查询、转换或旧构造', async () => {
    const bot = host('Milky')
    const controller = new AbortController()
    const convert = bot.adapter.makeForwardMsg
    Object.defineProperty(bot.adapter, 'makeForwardMsg', {
      get: () => { controller.abort(); return convert }
    })
    expect(await send(eventFor(bot), messages, controller.signal)).toEqual({ kind: 'skipped' })
    expect(convert).not.toHaveBeenCalled()
    expect(bot.sendApi).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
  })

  it.each(['取消', '到期'])('转换完成时%s：不直发也不回退', async mode => {
    const controller = new AbortController()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10)
    const bot = host('OneBotv11')
    const ready = Promise.withResolvers<unknown>()
    bot.adapter.makeForwardMsg.mockReturnValueOnce(ready.promise)
    const sending = send(eventFor(bot), messages, controller.signal, 20)
    expect(bot.adapter.makeForwardMsg).toHaveBeenCalledOnce()
    expect(bot.sendApi).not.toHaveBeenCalled()
    if (mode === '取消') controller.abort()
    else clock.mockReturnValue(20)
    ready.resolve([{ type: 'node', data: { uin: '202', name: '机器人202', content: ['正文'] } }])
    expect(await sending).toEqual({ kind: 'skipped' })
    expect(bot.sendApi).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
  })

  it.each(['取消', '到期'])('已投递后%s：等待实际回执，但不确认或重试', async mode => {
    const bot = host('OneBotv11')
    const controller = new AbortController()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10)
    const started = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<unknown>()
    bot.sendApi.mockImplementationOnce(() => { started.resolve(); return receipt.promise })
    const sending = send(eventFor(bot), messages, controller.signal, 20)
    await started.promise
    if (mode === '取消') controller.abort()
    else clock.mockReturnValue(20)
    receipt.resolve(ok({ message_id: 71 }))
    expect(await sending).toEqual({ kind: 'unconfirmed' })
    expect(bot.sendApi).toHaveBeenCalledOnce()
    expect(legacy).not.toHaveBeenCalled()
  })

  it.each([
    ['OneBotv11', { status: 'async', retcode: 1, data: { message_id: 71 } }, 'unconfirmed'],
    ['OneBotv11', ok({}), 'unconfirmed'], ['OneBotv11', {}, 'unconfirmed'],
    ['OneBotv11', { status: 'ok', retcode: 0, message_id: -71 }, 'confirmed'],
    ['OneBotv11', { status: 'failed', retcode: 0, data: { message_id: 71 } }, 'failed'],
    ['Milky', { status: 'failed', retcode: 57 }, 'failed'],
    ['Milky', { status: 'failed', retcode: -1, data: { message_seq: 17 } }, 'failed'],
    ['Milky', { status: 'failed', retcode: 0, data: null }, 'failed'],
    ['Milky', { ...ok({}), message_seq: 17 }, 'unconfirmed'], ['Milky', {}, 'unconfirmed'],
    ['Milky', ok({ message_seq: 0 }), 'unconfirmed']
  ] as const)('%s 回执 %j → %s，投递仅一次', async (name, receipt, kind) => {
    const bot = host(name)
    if (name === 'Milky') bot.sendApi.mockResolvedValueOnce(ok({ milky_version: '1.2' }))
    bot.sendApi.mockResolvedValueOnce(receipt)
    const result = await send(eventFor(bot))
    expect(result).toEqual(kind === 'failed' ? { kind, error: receipt } : { kind })
    expect(bot.sendApi.mock.calls.filter(([action]) => action !== 'get_impl_info')).toHaveLength(1)
    expect(legacy).not.toHaveBeenCalled()
  })

  it('宿主超时不确认，其他投递异常交回原错误边界，均不补发', async () => {
    const bot = host('OneBotv11')
    const error = new Error('连接中断')
    bot.sendApi.mockRejectedValueOnce(Object.assign(new Error('请求超时'), { timeout: 60000 })).mockRejectedValueOnce(error)
    expect(await send(eventFor(bot))).toEqual({ kind: 'unconfirmed' })
    await expect(send(eventFor(bot))).rejects.toBe(error)
    expect(bot.sendApi).toHaveBeenCalledTimes(2)
    expect(legacy).not.toHaveBeenCalled()
  })
})
