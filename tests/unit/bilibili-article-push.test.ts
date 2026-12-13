import { lstatSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { getHotReloadRuntime } from '../../src/module/hot-reload/index'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'
import type { AmagiFetchers } from '../../src/module/utils/primitives/types'
import type { AppConfig } from '../../src/types/config'
import type { Cfg } from '../../src/module/utils/config/Config'

/**
 * 方法名取自生产代码用的同一份 fetcher 声明。下面的假 handle 与期望数组都靠 `satisfies` 钉在它上面，
 * 上游改名或塞回中文旧名会在 typecheck 报错 —— 而不是留下一个谁也不会调用的替身让断言假绿。
 */
type BilibiliApiMethod = keyof AmagiFetchers['bilibili']

const mocks = vi.hoisted(() => ({
  app: {} as AppConfig,
  disk: undefined as Cfg | undefined,
  render: vi.fn(),
  processImageUrl: vi.fn(),
  makeForwardMsg: vi.fn(),
  addDynamicCache: vi.fn(),
  formatBilibiliArticleBody: vi.fn(),
  version: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' },
  /** 按 getdata 的调用顺序声明，下面用它的键序当「实际调用了哪些方法」的期望 */
  bilibiliApi: {
    fetchUserCard: vi.fn(),
    fetchEmojiList: vi.fn(),
    fetchArticleInfo: vi.fn(),
    fetchArticleContent: vi.fn()
  } satisfies Partial<Record<BilibiliApiMethod, Mock>>
}))

vi.mock('../../src/module/utils/host/Base', () => ({ Base: class {} }))
vi.mock('../../src/module/utils/Network/index', () => ({ baseHeaders: {} }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { images: '', video: '' },
    useDarkTheme: () => false,
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: () => '2026-08-18 08:00:00',
    getCurrentTime: () => '2026-08-18 08:01:00',
    removeFile: vi.fn()
  }
}))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: vi.fn(),
  uploadFile: vi.fn()
}))
vi.mock('../../src/module/utils/media/ffmpeg', () => ({ mergeFile: vi.fn() }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.render }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: mocks.version }))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: mocks.processImageUrl }))

vi.mock('../../src/module/db/index', () => ({
  cleanOldDynamicCache: vi.fn(),
  getBilibiliDB: async () => ({
    shouldFilter: vi.fn(async () => false),
    addDynamicCache: mocks.addDynamicCache
  })
}))

vi.mock('../../src/module/platform/bilibili/shared/dynamic-card', () => ({
  buildBilibiliAdditionalCard: vi.fn(),
  cover: vi.fn(() => []),
  generateDecorationCard: vi.fn(),
  replacetext: vi.fn()
}))

vi.mock('../../src/module/platform/bilibili/shared/stream', () => ({
  getBilibiliDash: vi.fn(),
  getBilibiliPayload: vi.fn(),
  dedupeBilibiliVideoStreams: vi.fn()
}))

vi.mock('../../src/module/platform/bilibili/shared/video-quality', () => ({
  bilibiliProcessVideos: vi.fn(),
  getvideosize: vi.fn()
}))

vi.mock('../../src/module/platform/bilibili/parse/article', () => ({
  formatBilibiliArticleBody: mocks.formatBilibiliArticleBody
}))

// 取数一律走注入的 this.amagi.bilibili；模块级 fetcher 被碰到就是接线错了，所以让它直接抛
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: new Proxy({}, {
    get: (_target, prop) => {
      throw new Error(`不该读模块级 bilibiliFetcher.${String(prop)}，取数应走 this.amagi.bilibili`)
    }
  }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  // 批量入口的默认返回：results 为空 => 每张图都走普通图片回退分支。
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn()
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: vi.fn() }
}))
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { get app () { return mocks.disk?.app ?? mocks.app } }
}))

import { Bilibilipush } from '../../src/module/platform/bilibili/push/push'
import * as articleLoader from '../../src/module/platform/bilibili/shared/article-loader'
import { buildDynamicImageMessages } from '../../src/module/platform/bilibili/shared/dynamic-images'
import { buildLivePhotoMessagesBatch, buildLivePhotoTipMessage } from '../../src/module/platform/common/live-photo'
import { makeGroupForwardMsg, sendToGroup } from '../../src/module/platform/common/push-send'

let restoreRuntime: () => void

beforeEach(() => {
  const runtime = getHotReloadRuntime()
  const previous = {
    admittingNewTasks: runtime.admittingNewTasks,
    deactivated: runtime.deactivated,
    switchPhase: runtime.switchPhase,
    generation: runtime.generation
  }
  restoreRuntime = () => {
    Object.assign(runtime, previous)
  }
  Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
})

afterEach(() => {
  restoreRuntime()
})

const userProfile = {
  data: {
    data: {
      card: {
        name: '测试UP',
        face: 'https://i.example.com/avatar.jpg',
        mid: 10086,
        attention: 12,
        vip: { status: 1, nickname_color: '#FB7299' }
      },
      follower: 34,
      like_num: 56
    }
  }
}

const articleInfo = {
  data: {
    data: {
      title: '专栏标题',
      summary: '专栏摘要',
      banner_url: 'https://i.example.com/banner.jpg',
      categories: ['开发'],
      words: 321,
      stats: {
        view: 101,
        like: 102,
        favorite: 103,
        reply: 104,
        share: 105,
        dynamic: 106,
        coin: 107
      }
    }
  }
}

const articleContent = {
  data: {
    data: {
      id: 42,
      content: '<p>第一段</p><img src="https://i.example.com/body.jpg" alt="正文插图"><p>第二段</p>'
    }
  }
}

const articlePushList = {
  'dynamic-999': {
    remark: '测试UP',
    host_mid: 10086,
    create_time: 1_723_900_000,
    targets: [
      { groupId: 'group-1', botId: 'bot-1' },
      { groupId: 'group-2', botId: 'bot-1' }
    ],
    avatar_img: 'https://i.example.com/avatar.jpg',
    dynamic_type: 'DYNAMIC_TYPE_ARTICLE',
    Dynamic_Data: {
      id_str: 'dynamic-999',
      type: 'DYNAMIC_TYPE_ARTICLE',
      basic: { rid_str: '42' },
      modules: {
        module_author: {
          mid: 10086,
          name: '测试UP',
          face: 'https://i.example.com/avatar.jpg',
          pendant: { image: 'https://i.example.com/frame.png' },
          pub_time: '刚刚',
          pub_ts: 1_723_900_000
        },
        module_dynamic: {
          major: {
            type: 'MAJOR_TYPE_ARTICLE',
            article: { id: 42, title: '动态中的标题' }
          }
        },
        module_stat: {
          like: { count: 8 },
          comment: { count: 7 },
          forward: { count: 6 }
        }
      }
    }
  }
}

/** 同批两条专栏动态：前一条取数出问题，后一条必须照常推出去 */
const buildArticleBatch = () => {
  const broken = structuredClone(articlePushList['dynamic-999'])
  broken.targets = [{ groupId: 'group-1', botId: 'bot-1' }]
  const healthy = structuredClone(articlePushList['dynamic-999'])
  healthy.targets = [{ groupId: 'group-1', botId: 'bot-1' }]
  healthy.Dynamic_Data.id_str = 'dynamic-1000'
  healthy.Dynamic_Data.basic.rid_str = '43'
  return { 'dynamic-999': broken, 'dynamic-1000': healthy }
}

type BodyPart = string | { type: 'text' | 'image' | 'video'; text?: string; file?: string; summary?: string }
type SdkNode = { user_id: number; nickname: string; message: BodyPart | BodyPart[]; preview?: string }
type SdkCard = {
  type: 'json'
  data: { meta: { detail: { news: Array<{ text: string }>; resid: string; uniseq: string } }; extra: string }
}

function useInstalledSource (root: URL): boolean {
  const mode = process.env.KKK_TEST_FORWARD_SOURCE ?? 'auto'
  if (!['auto', 'real', 'double'].includes(mode)) throw new Error(`未知的 KKK_TEST_FORWARD_SOURCE：${mode}`)
  const installed = mode !== 'double' && lstatSync(root, { throwIfNoEntry: false }) !== undefined
  if (!installed && mode === 'real') throw new Error(`严格实物验证缺少来源：${fileURLToPath(root)}`)
  console.info(`[专栏转发测试] ${installed ? '读取实物' : '使用替身'}：${fileURLToPath(root)}`)
  return installed
}

async function offlineIcqq (miao: boolean) {
  const host = new URL(miao ? '../../../../../Miao-Yunzai/' : '../../../ICQQ-Plugin/', import.meta.url)
  const root = new URL('node_modules/icqq/', host)
  const local = useInstalledSource(miao ? root : host) ? createRequire(new URL('package.json', root)) : undefined
  local?.(fileURLToPath(root))
  type ContactableClass = new (client: object) => { makeForwardMsg: (nodes: SdkNode[]) => Promise<SdkCard> }
  const Contactable: ContactableClass | undefined = local && local('./lib/internal/contactable.js').Contactable
  if (local && typeof Contactable !== 'function') throw new Error(`ICQQ SDK 缺少 Contactable：${fileURLToPath(root)}`)
  const sdk = {
    uin: 202,
    useQQNT: true,
    gml: new Map(),
    fl: new Map(),
    sl: new Map(),
    uin2uidMap: new Map(),
    pickMember: () => ({ update_time: Date.now() / 1000 })
  }
  const sdkContact = Contactable && new Contactable(sdk)
  const brief = (parts: BodyPart[]) => parts.map(part => {
    if (typeof part === 'string') return part
    if (part.type === 'text') return part.text
    if (part.type === 'image') return part.summary || '[图片]'
    if (part.type === 'video') return '[视频]'
    throw new Error('SDK 离线媒体替身不认识该消息段')
  }).join('')
  let resource = ''
  const raw = Object.assign(sdkContact ?? { c: sdk }, {
    gid: 601,
    _newUploadMultiMsg: vi.fn(async () => `res-${resource}`),
    _preprocess: async (message: BodyPart | BodyPart[]) => {
      const parts = [message].flat()
      return { rich: {}, content: parts, brief: brief(parts) }
    }
  })
  const makeSdkCard = sdkContact
    ? sdkContact.makeForwardMsg.bind(sdkContact)
    : async (nodes: SdkNode[]) => ({
      type: 'json',
      data: {
        app: 'com.tencent.multimsg',
        view: 'contact',
        ver: '0.0.0.5',
        prompt: '[聊天记录]',
        desc: '[聊天记录]',
        config: { autosize: 1, forward: 1, round: 1, type: 'normal', width: 300 },
        meta: {
          detail: {
            news: nodes.slice(0, 4).map(node => ({
              text: !miao && node.preview !== undefined ? node.preview : `${node.nickname || node.user_id}: ${brief([node.message].flat()).slice(0, 50)}`
            })),
            source: '转发的聊天记录',
            summary: `查看${nodes.length}条转发消息`,
            resid: await raw._newUploadMultiMsg()
          }
        }
      }
    })
  const seen: SdkNode[][] = []
  const pack = vi.fn(async (nodes: SdkNode[]) => {
    seen.push(structuredClone(nodes))
    const card = await makeSdkCard(structuredClone(nodes))
    Object.assign(card.data.meta.detail, { uniseq: `seq-${resource}` })
    Object.assign(card.data, { extra: `扩展-${resource}` })
    return card
  })
  Object.assign(raw, { makeForwardMsg: pack })
  type Envelope = { type: 'node', data: SdkNode[] }
  let convert: (message: Envelope) => Promise<SdkNode[][]>
  if (!miao && local) {
    const source = await readFile(new URL('index.js', host), 'utf8')
    const start = source.indexOf('  async makeMsg(id, pick, msg) {')
    const end = source.indexOf('  async sendMsg(', start)
    if (start < 0 || end <= start) throw new Error('无法定位 ICQQ 适配器的 makeMsg')
    const adapter = runInNewContext(`({${source.slice(start, end)}})`, {
      icqq: { Converter: local('./lib/message/converter.js').Converter }
    }) as { makeMsg: (id: string, target: unknown, message: Envelope) => Promise<SdkNode[][]> }
    convert = message => adapter.makeMsg('bot-1', raw, message)
  } else {
    convert = async message => [message.data.map(node => ({ ...node, type: 'node', message: [node.message].flat() }))]
  }
  const received = vi.fn()
  const contact = {
    raw,
    makeForwardMsg: (data: SdkNode[]) => ({ type: 'node', data }),
    sendMsg: vi.fn(async (message: Envelope | { type: 'json' | 'poster' }) => {
      if (message.type === 'node') {
        if (miao) throw new Error('Miao 群应收到订阅机器人已制成的卡片')
        const converted = await convert(message)
        for (const nodes of converted) received(await pack(nodes))
      } else received(message)
      return { message_id: '乙群回执' }
    })
  }
  const elsewhere = { sendMsg: vi.fn(), makeForwardMsg: vi.fn() }
  const bot = {
    uin: 202,
    sdk,
    adapter: {
      id: 'QQ',
      name: 'ICQQ',
      makeMsg: (id: string, target: unknown, message: Envelope) => {
        expect(id).toBe('bot-1')
        expect(target).toBe(raw)
        return convert(message)
      }
    },
    makeForwardMsg: pack,
    pickGroup: (id: string) => id === 'group-1' ? contact : elsewhere
  }
  vi.stubGlobal('Bot', { 'bot-1': bot, makeForwardMsg: vi.fn(), pickGroup: () => elsewhere })
  return { seen, received, contact, elsewhere, raw, setResource: (value: string) => { resource = value } }
}

const pushOneArticle = () => {
  const item = structuredClone(articlePushList['dynamic-999'])
  item.targets.length = 1
  const subject = Object.assign(Object.create(Bilibilipush.prototype) as Bilibilipush, { amagi: { bilibili: mocks.bilibiliApi }, headers: {} })
  return subject.getdata({ 'dynamic-999': item } as never)
}

describe('Bilibili article push integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.app = {}
    mocks.version.BotName = 'TRSS-Yunzai'
    vi.stubGlobal('logger', {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      mark: vi.fn(),
      blue: (value: unknown) => String(value),
      cyan: (value: unknown) => String(value),
      green: (value: unknown) => String(value),
      yellow: (value: unknown) => String(value)
    })
    vi.stubGlobal('segment', {
      text: vi.fn((text: string) => ({ type: 'text', text })),
      image: vi.fn((url: string) => ({ type: 'image', url }))
    })

    const sendMsg = vi.fn(async (message: unknown) => ({ message_id: String(message) }))
    const bot = {
      pickGroup: vi.fn(() => ({ sendMsg, makeForwardMsg: mocks.makeForwardMsg }))
    }
    vi.stubGlobal('Bot', {
      'bot-1': bot,
      makeForwardMsg: vi.fn()
    })

    mocks.processImageUrl.mockImplementation(async (url: string) => `processed:${url}`)
    mocks.makeForwardMsg.mockImplementation((nodes: unknown[]) => ({ type: 'forward', nodes }))
    mocks.render.mockResolvedValue({ type: 'poster' })
    mocks.bilibiliApi.fetchUserCard.mockResolvedValue(userProfile)
    mocks.bilibiliApi.fetchEmojiList.mockResolvedValue({ data: { data: { packages: [] } } })
    mocks.bilibiliApi.fetchArticleInfo.mockResolvedValue(articleInfo)
    mocks.bilibiliApi.fetchArticleContent.mockResolvedValue(articleContent)
  })

  it('builds article content once, sends a forward before each poster, and uses the React contract', async () => {
    const subject = Object.create(Bilibilipush.prototype) as Bilibilipush
    Object.assign(subject, {
      amagi: { bilibili: mocks.bilibiliApi },
      headers: {}
    })

    await subject.getdata(articlePushList as never)

    expect(mocks.bilibiliApi.fetchArticleInfo).toHaveBeenCalledWith({ id: '42' }, {})
    expect(mocks.bilibiliApi.fetchArticleContent).toHaveBeenCalledWith({ id: '42' }, {})
    const invokedMethods = (Object.keys(mocks.bilibiliApi) as Array<keyof typeof mocks.bilibiliApi>)
      .filter(method => mocks.bilibiliApi[method].mock.calls.length > 0)
    expect(invokedMethods).toEqual([
      'fetchUserCard',
      'fetchEmojiList',
      'fetchArticleInfo',
      'fetchArticleContent'
    ] satisfies BilibiliApiMethod[])
    expect(mocks.processImageUrl).toHaveBeenCalledTimes(1)
    expect(mocks.makeForwardMsg).toHaveBeenCalledTimes(2)
    expect(mocks.makeForwardMsg).toHaveBeenCalledWith([
      { user_id: 2854196310, nickname: 'Q群管家', message: '专栏内容' },
      { user_id: 2854196310, nickname: 'Q群管家', message: { type: 'text', text: expect.stringMatching(/标题：专栏标题[\s\S]*第一段$/) } },
      { user_id: 2854196310, nickname: 'Q群管家', message: { type: 'image', url: 'processed:https://i.example.com/body.jpg' } },
      { user_id: 2854196310, nickname: 'Q群管家', message: { type: 'text', text: expect.stringContaining('第二段') } }
    ])

    const bot = (globalThis as unknown as { Bot: Record<string, { pickGroup: ReturnType<typeof vi.fn> }> }).Bot['bot-1']
    const firstGroup = bot.pickGroup.mock.results[0]?.value as { sendMsg: ReturnType<typeof vi.fn> }
    expect(firstGroup.sendMsg).toHaveBeenCalledTimes(4)
    expect(firstGroup.sendMsg.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ type: 'forward' }))
    expect(firstGroup.sendMsg.mock.calls[1]?.[0]).toEqual({ type: 'poster' })
    expect(firstGroup.sendMsg.mock.calls[2]?.[0]).toEqual(expect.objectContaining({ type: 'forward' }))
    expect(firstGroup.sendMsg.mock.calls[3]?.[0]).toEqual({ type: 'poster' })

    expect(mocks.render).toHaveBeenCalledWith(
      'bilibili/dynamic/DYNAMIC_TYPE_ARTICLE',
      expect.objectContaining({
        usernameMeta: {
          name: '测试UP',
          vipStatus: 1,
          nicknameColor: '#FB7299'
        },
        body: expect.objectContaining({ version: 1, nodes: expect.any(Array) }),
        stats: {
          view: 101,
          like: 102,
          favorite: 103,
          reply: 104,
          share: 106,
          dynamic: 106,
          coin: 107
        }
      })
    )
    const renderData = mocks.render.mock.calls[0]?.[1] as Record<string, unknown>
    expect(renderData).not.toHaveProperty('username')
    expect(renderData).not.toHaveProperty('view')
  })

  it.each(['TRSS-Yunzai', 'Miao-Yunzai'].flatMap(host =>
    ['trigger', 'manager', 'custom'].map(mode => ({ host, mode } as const))
  ))('S03-T6 订阅机器人独立制卡：$host $mode 两群分别先收正文再收海报', async ({ host, mode }) => {
    mocks.version.BotName = host
    Object.assign(mocks.app, { forwardAuthorMode: mode, forwardAuthorAccount: '809', forwardAuthorNickname: '编辑: 小林' })
    const author = mode === 'custom' ? { user_id: 809, nickname: '编辑: 小林' } : { user_id: 2854196310, nickname: 'Q群管家' }
    const entered = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()]
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let builds = 0
    const make = vi.fn(async function (this: unknown, _nodes: unknown[]) {
      const index = builds++
      entered[index]?.resolve(this)
      await gates[index]?.promise
      return { type: 'forward', resid: `正文-${index}`, uniseq: `资源-${index}` }
    })
    const groups = Array.from({ length: 6 }, () => ({
      sendMsg: vi.fn().mockResolvedValue({ message_id: '已发送' }), makeForwardMsg: make
    }))
    const bots = [0, 1, 2].map(index => ({
      sendApi: vi.fn(),
      makeForwardMsg: make,
      pickGroup: vi.fn((id: string) => {
        if (id === 'group-1') return groups[index * 2]
        if (id === 'group-2') return groups[index * 2 + 1]
        throw new Error(`未知订阅群：${id}`)
      })
    }))
    const defaultBot = Object.assign(bots[2], { 'bot-1': bots[0], 'bot-2': bots[1] })
    vi.stubGlobal('Bot', defaultBot)
    const items = structuredClone(articlePushList)
    items['dynamic-999'].targets[1].botId = 'bot-2'
    const subject = Object.create(Bilibilipush.prototype) as Bilibilipush
    Object.assign(subject, { amagi: { bilibili: mocks.bilibiliApi }, headers: {} })
    const work = subject.getdata(items as never)
    const messages = [
      { type: 'text', text: expect.stringMatching(/标题：专栏标题[\s\S]*第一段$/) },
      { type: 'image', url: 'processed:https://i.example.com/body.jpg' },
      { type: 'text', text: expect.stringContaining('第二段') }
    ]
    const nodes = (host === 'Miao-Yunzai' ? messages : ['专栏内容', ...messages]).map(message => ({ ...author, message }))
    try {
      for (const [index, group] of [groups[0], groups[3]].entries()) {
        const first = await Promise.race([entered[index].promise, work.then(() => '任务已结束但未进入制卡')])
        expect(first).toBe(host === 'Miao-Yunzai' ? bots[index] : group)
        expect(group.sendMsg).not.toHaveBeenCalled()
        gates[index].resolve()
      }
      expect(await work).toBe(true)
      expect(make.mock.calls).toEqual([[nodes], [nodes]])
      for (const [index, group] of [groups[0], groups[3]].entries()) {
        expect(group.sendMsg.mock.calls).toEqual([[{ type: 'forward', resid: `正文-${index}`, uniseq: `资源-${index}` }], [{ type: 'poster' }]])
        expect(group.sendMsg.mock.calls[0]?.[0]).not.toHaveProperty('then')
      }
      for (const group of [groups[1], groups[2], groups[4], groups[5]]) expect(group.sendMsg).not.toHaveBeenCalled()
      expect(defaultBot.pickGroup).not.toHaveBeenCalled()
      for (const bot of bots) expect(bot.sendApi).not.toHaveBeenCalled()
      expect(mocks.bilibiliApi.fetchArticleContent).toHaveBeenCalledOnce()
      expect(mocks.processImageUrl).toHaveBeenCalledOnce()
    } finally {
      for (const gate of gates) gate.resolve()
      await work
    }
  })

  it.each([
    { host: 'Miao-Yunzai', label: 'Miao保留旧封面' },
    { host: 'TRSS-Yunzai', label: 'TRSS保留旧封面' }
  ])('$label：同群两场含冒号昵称，各自保留 SDK 的四行摘要与本场资源', async ({ host }) => {
    mocks.version.BotName = host
    const miao = host === 'Miao-Yunzai'
    const fixture = await offlineIcqq(miao)
    const longTitle = '0123456789'.repeat(6)
    mocks.bilibiliApi.fetchArticleInfo.mockResolvedValue({ data: { data: { ...articleInfo.data.data, title: longTitle } } })
    mocks.bilibiliApi.fetchArticleContent.mockResolvedValue({
      data: {
        data: {
          id: 42, content: '<p>开头</p><img src="https://i.example.com/1.jpg"><p>编辑: 甲与校对: 乙</p><img src="https://i.example.com/2.jpg"><p>尾段</p>'
        }
      }
    })
    vi.stubGlobal('segment', {
      text: (text: string) => ({ type: 'text', text }),
      image: (file: string) => ({ type: 'image', file, ...(file.endsWith('1.jpg') ? { summary: '编者配图' } : {}) })
    })
    const body = [
      { type: 'text', text: `标题：${longTitle}\n简介：专栏摘要\n链接：https://www.bilibili.com/read/cv42\n\n开头` },
      { type: 'image', file: 'processed:https://i.example.com/1.jpg', summary: '编者配图' },
      { type: 'text', text: '编辑: 甲与校对: 乙' },
      { type: 'image', file: 'processed:https://i.example.com/2.jpg' },
      { type: 'text', text: '尾段' }
    ]
    const miaoNews = [
      '2854196310: 标题：01234567890123456789012345678901234567890123456',
      '2854196310: 编者配图', '2854196310: 编辑: 甲与校对: 乙', '2854196310: [图片]'
    ]
    const trssNews = [
      '匿名消息: 专栏内容', '匿名消息: 标题：01234567890123456789012345678901234567890123456',
      '匿名消息: 编者配图', '匿名消息: 编辑: 甲与校对: 乙'
    ]
    const oldNews = miao ? miaoNews : trssNews
    for (const [index, nickname] of ['编辑: 甲', '校对: 乙'].entries()) {
      Object.assign(mocks.app, { forwardAuthorMode: 'custom', forwardAuthorAccount: '809', forwardAuthorNickname: nickname })
      const resource = `${host}-${index}`
      fixture.setResource(resource)
      expect(await pushOneArticle()).toBe(true)
      expect(fixture.raw._newUploadMultiMsg).toHaveBeenCalledTimes(index + 1)
      expect(fixture.seen).toHaveLength(index + 1)
      const nodes = fixture.seen[index]
      expect(nodes.map(node => ({ user_id: node.user_id, nickname: node.nickname, message: [node.message].flat() })))
        .toEqual((miao ? body : ['专栏内容', ...body]).map(part => ({ user_id: 809, nickname, message: [part] })))
      for (const node of nodes.slice(4)) expect(node).not.toHaveProperty('preview')
      expect(fixture.received).toHaveBeenCalledTimes((index + 1) * 2)
      expect(fixture.received).toHaveBeenNthCalledWith(index * 2 + 2, { type: 'poster' })
      const card = fixture.received.mock.calls[index * 2][0] as SdkCard
      expect(card).toMatchObject({
        type: 'json',
        data: {
          app: 'com.tencent.multimsg',
          config: { autosize: 1, forward: 1, round: 1, type: 'normal', width: 300 },
          desc: '[聊天记录]',
          prompt: '[聊天记录]',
          view: 'contact',
          ver: '0.0.0.5',
          extra: `扩展-${resource}`,
          meta: {
            detail: {
              source: '转发的聊天记录',
              summary: miao ? '查看5条转发消息' : '查看6条转发消息',
              resid: `res-${resource}`,
              uniseq: `seq-${resource}`
            }
          }
        }
      })
      expect(card.data.meta.detail.news).toEqual(oldNews.map(text => ({ text })))
      expect(fixture.elsewhere.sendMsg).not.toHaveBeenCalled()
    }
  })

  it('TRSS 实况提示分片：一个节点保留两张图，封面沿用匿名摘要', async () => {
    Object.assign(mocks.app, { forwardAuthorMode: 'custom', forwardAuthorAccount: '809', forwardAuthorNickname: '编辑: 甲' })
    const fixture = await offlineIcqq(false)
    fixture.setResource('分片')
    const photo = { type: 'image', file: '实况图' }
    const tip = [{ type: 'image', file: '提示上半张' }, { type: 'image', file: '提示下半张' }]
    vi.mocked(buildLivePhotoMessagesBatch).mockResolvedValueOnce({
      results: [{ generatedLivePhoto: true, messages: [photo] }], generatedLivePhoto: true, tempFiles: []
    })
    vi.mocked(buildLivePhotoTipMessage).mockResolvedValueOnce(tip)
    const messages = await buildDynamicImageMessages([{ src: '静态图', live_url: '实况视频' }], {
      pickUrl: item => item.src, livePhotoHeaders: {}, imageHeaders: {}, title: '动态图片', tempFiles: []
    })
    const card = await makeGroupForwardMsg('bot-1', 'group-1', messages, '动态图片')
    await sendToGroup('bot-1', 'group-1', card)

    expect(fixture.seen.map(nodes => nodes.map(({ user_id, nickname, message }) => [user_id, nickname, message]))).toEqual([[
      [809, '编辑: 甲', ['动态图片']], [809, '编辑: 甲', [photo]], [809, '编辑: 甲', tip]
    ]])
    expect(fixture.raw._newUploadMultiMsg).toHaveBeenCalledTimes(1)
    expect(fixture.contact.sendMsg).toHaveBeenCalledTimes(1)
    expect(fixture.received).toHaveBeenCalledExactlyOnceWith(card)
    const detail = (card as SdkCard).data.meta.detail
    expect(detail).toMatchObject({ resid: 'res-分片', uniseq: 'seq-分片' })
    expect(detail.news.map(line => line.text)).toEqual(['匿名消息: 动态图片', '匿名消息: [图片]', '匿名消息: [图片][图片]'])
    expect(fixture.elsewhere.sendMsg).not.toHaveBeenCalled()
  })

  it('D3 临时 YAML 的自定义账号无效：含标题的全部 SDK 节点用固定身份，磁盘字节不变', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kkk-article-author-'))
    try {
      const dir = join(root, 'config/config')
      const defaults = join(root, 'config/default_config')
      await mkdir(dir, { recursive: true })
      await mkdir(defaults, { recursive: true })
      await writeFile(join(defaults, 'app.yaml'), '{}\n')
      const file = join(dir, 'app.yaml')
      const original = Buffer.from('forwardAuthorMode: custom\nforwardAuthorAccount: "809坏"\nforwardAuthorNickname: 有效昵称\n')
      await writeFile(file, original)
      const { Cfg } = await vi.importActual<typeof import('../../src/module/utils/config/Config')>('../../src/module/utils/config/Config')
      mocks.disk = new Cfg(root)
      await mocks.disk.closeWatchers()
      mocks.disk.initCfg()
      expect(mocks.disk.app).toMatchObject({ forwardAuthorMode: 'custom', forwardAuthorAccount: '809坏', forwardAuthorNickname: '有效昵称' })
      const fixture = await offlineIcqq(false)
      fixture.setResource('坏账号')
      expect(await pushOneArticle()).toBe(true)
      expect(fixture.seen).toHaveLength(1)
      expect(fixture.seen[0].map(node => [node.user_id, node.nickname, [node.message].flat()])).toEqual([
        [2854196310, 'Q群管家', ['专栏内容']],
        [2854196310, 'Q群管家', [{ type: 'text', text: expect.stringMatching(/标题：专栏标题[\s\S]*第一段$/) }]],
        [2854196310, 'Q群管家', [{ type: 'image', url: 'processed:https://i.example.com/body.jpg' }]],
        [2854196310, 'Q群管家', [{ type: 'text', text: expect.stringContaining('第二段') }]]
      ])
      expect(fixture.received.mock.calls).toEqual([[expect.objectContaining({ type: 'json' })], [{ type: 'poster' }]])
      expect(fixture.elsewhere.sendMsg).not.toHaveBeenCalled()
      expect(await readFile(file)).toEqual(original)
    } finally {
      await mocks.disk?.closeWatchers()
      mocks.disk = undefined
      await rm(root, { recursive: true, force: true })
    }
  })

  it('TRSS 裸群联系人：只在 B 发给乙群时由 OneBot 转换一次', async () => {
    const api = vi.fn().mockResolvedValue({ message_id: '乙群回执' })
    type GroupMessage = { type: 'node', data: SdkNode[] } | { type: 'poster' }
    type Adapter = {
      sendGroupMsg: (target: { group_id: number, self_id: number, bot: { sendApi: typeof api } }, message: GroupMessage) => Promise<unknown>
      makeForwardMsg: (nodes: SdkNode[]) => Promise<unknown>
    }
    const file = new URL('../../../adapter/OneBotv11.js', import.meta.url)
    let adapter: Adapter
    if (useInstalledSource(file)) {
      const source = await readFile(file, 'utf8')
      const start = source.indexOf('Bot.adapter.push(')
      if (start < 0) throw new Error('无法定位 OneBotv11 的注册入口')
      const adapters: Adapter[] = []
      runInNewContext(source.slice(start), { Bot: { adapter: adapters, makeLog: vi.fn(), String }, Buffer })
      adapter = adapters[0]
    } else {
      adapter = {
        async makeForwardMsg (nodes) {
          return nodes.map(({ user_id, nickname, message }) => ({
            type: 'node',
            data: {
              uin: String(user_id),
              name: nickname,
              content: [message].flat().map(part => {
                if (typeof part === 'string') return { type: 'text', data: { text: part } }
                const { type, ...data } = part
                return { type, data }
              })
            }
          }))
        },
        async sendGroupMsg ({ group_id, bot }, message) {
          if (message.type === 'node') return bot.sendApi('send_group_forward_msg', { group_id, messages: await this.makeForwardMsg(message.data) })
          return bot.sendApi('send_msg', { group_id, message: [message] })
        }
      }
    }
    const other = { sendMsg: vi.fn() }
    const contact = { sendMsg: vi.fn((message: GroupMessage): Promise<unknown> => adapter.sendGroupMsg({ group_id: 601, self_id: 202, bot }, message)) }
    const bot = { uin: 202, sendApi: api, pickGroup: (id: string) => id === 'group-1' ? contact : other }
    const defaultSend = vi.fn()
    vi.stubGlobal('Bot', { 'bot-1': bot, makeForwardMsg: (data: SdkNode[]) => ({ type: 'node', data }), sendApi: defaultSend })
    const convert = vi.spyOn(adapter, 'makeForwardMsg')
    Object.assign(mocks.app, { forwardAuthorMode: 'custom', forwardAuthorAccount: '809', forwardAuthorNickname: '编辑: 小林' })
    expect(await pushOneArticle()).toBe(true)
    expect(convert).toHaveBeenCalledOnce()
    expect(api.mock.calls.map(call => call[0])).toEqual(['send_group_forward_msg', 'send_msg'])
    expect(api.mock.calls[0][1]).toEqual({
      group_id: 601,
      messages: [
        [{ type: 'text', data: { text: '专栏内容' } }],
        [{ type: 'text', data: { text: expect.stringMatching(/标题：专栏标题[\s\S]*第一段$/) } }],
        [{ type: 'image', data: { url: 'processed:https://i.example.com/body.jpg' } }],
        [{ type: 'text', data: { text: expect.stringContaining('第二段') } }]
      ].map(content => ({ type: 'node', data: { uin: '809', name: '编辑: 小林', content } }))
    })
    expect(api.mock.calls[1][1]).toMatchObject({ group_id: 601, message: [{ type: 'poster' }] })
    expect(defaultSend).not.toHaveBeenCalled()
    expect(other.sendMsg).not.toHaveBeenCalled()
  })

  it('S03-T6 专栏有海报但没有可转发正文时不发送空卡，同批下一条照发', async () => {
    const load = articleLoader.loadBilibiliArticle
    const spy = vi.spyOn(articleLoader, 'loadBilibiliArticle').mockImplementationOnce(async (...args) => ({
      ...await load(...args), forwardNodes: []
    }))
    const sendMsg = vi.fn().mockResolvedValue({ message_id: '已发送' })
    const sendApi = vi.fn()
    vi.stubGlobal('Bot', { 'bot-1': { pickGroup: () => ({ sendMsg, makeForwardMsg: mocks.makeForwardMsg }), sendApi } })
    try {
      const subject = Object.create(Bilibilipush.prototype) as Bilibilipush
      Object.assign(subject, { amagi: { bilibili: mocks.bilibiliApi }, headers: {} })
      await subject.getdata(buildArticleBatch() as never)
      expect(sendMsg.mock.calls).toEqual([[{ type: 'poster' }], [expect.objectContaining({ type: 'forward' })], [{ type: 'poster' }]])
      expect(mocks.makeForwardMsg).toHaveBeenCalledOnce()
      expect(sendApi).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('专栏正文为空时只跳过这一条，同批后面的动态照常推送', async () => {
    mocks.bilibiliApi.fetchArticleContent.mockResolvedValueOnce({ data: { data: null } })

    const subject = Object.create(Bilibilipush.prototype) as Bilibilipush
    Object.assign(subject, {
      amagi: { bilibili: mocks.bilibiliApi },
      headers: {}
    })

    const result = await subject.getdata(buildArticleBatch() as never)

    expect(result).toBe(true)
    // 后一条动态的取数、渲染、发送都没被前一条带走
    expect(mocks.bilibiliApi.fetchArticleInfo).toHaveBeenNthCalledWith(2, { id: '43' }, {})
    expect(mocks.render).toHaveBeenCalledTimes(1)
    const bot = (globalThis as unknown as { Bot: Record<string, { pickGroup: ReturnType<typeof vi.fn> }> }).Bot['bot-1']
    const group = bot.pickGroup.mock.results[0]?.value as { sendMsg: ReturnType<typeof vi.fn> }
    expect(group.sendMsg).toHaveBeenCalledTimes(2)
    expect(group.sendMsg.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ type: 'forward' }))
    expect(group.sendMsg.mock.calls[1]?.[0]).toEqual({ type: 'poster' })
    // 跳过的那条也要落已推缓存，否则下一轮还会撞同一个坏专栏
    expect(mocks.addDynamicCache.mock.calls.map(call => call[0])).toEqual(['dynamic-999', 'dynamic-1000'])
    const hostLogger = (globalThis as unknown as { logger: Record<string, Mock> }).logger
    expect(hostLogger.warn.mock.calls.some(call => String(call[0]).includes('跳过本次推送'))).toBe(true)
  })

  it('专栏取数抛错时只跳过这一条，同批后面的动态照常推送', async () => {
    mocks.bilibiliApi.fetchArticleInfo.mockRejectedValueOnce(new Error('403 风控拦截'))

    const subject = Object.create(Bilibilipush.prototype) as Bilibilipush
    Object.assign(subject, {
      amagi: { bilibili: mocks.bilibiliApi },
      headers: {}
    })

    const result = await subject.getdata(buildArticleBatch() as never)

    expect(result).toBe(true)
    expect(mocks.bilibiliApi.fetchArticleInfo).toHaveBeenNthCalledWith(2, { id: '43' }, {})
    expect(mocks.render).toHaveBeenCalledTimes(1)
    const bot = (globalThis as unknown as { Bot: Record<string, { pickGroup: ReturnType<typeof vi.fn> }> }).Bot['bot-1']
    const group = bot.pickGroup.mock.results[0]?.value as { sendMsg: ReturnType<typeof vi.fn> }
    expect(group.sendMsg).toHaveBeenCalledTimes(2)
    expect(group.sendMsg.mock.calls[1]?.[0]).toEqual({ type: 'poster' })
    expect(mocks.addDynamicCache.mock.calls.map(call => call[0])).toEqual(['dynamic-999', 'dynamic-1000'])
    const hostLogger = (globalThis as unknown as { logger: Record<string, Mock> }).logger
    expect(hostLogger.warn.mock.calls.some(call => String(call[0]).includes('跳过本次推送'))).toBe(true)
  })
})
