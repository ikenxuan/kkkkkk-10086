import { setImmediate as nextTurn } from 'node:timers/promises'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import axios from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'
import type { AmagiFetchers } from '../../src/module/utils/primitives/types'

/**
 * 方法名取自生产代码用的同一份 fetcher 声明。下面的假 handle 与期望数组都靠 `satisfies` 钉在它上面，
 * 上游改名或塞回中文旧名会在 typecheck 报错 —— 而不是留下一个谁也不会调用的替身让断言假绿。
 */
type BilibiliApiMethod = keyof AmagiFetchers['bilibili']

const mocks = vi.hoisted(() => ({
  render: vi.fn(),
  processImageUrl: vi.fn(),
  makeForwardMsg: vi.fn(),
  extractBilibiliArticleImages: vi.fn(),
  formatBilibiliArticleBody: vi.fn(),
  removeFile: vi.fn(),
  imageDirectories: { images: '' },
  /** 按 parse 的调用顺序声明，下面用它的键序当「实际调用了哪些方法」的期望 */
  bilibiliApi: {
    fetchDynamicDetail: vi.fn(),
    fetchUserCard: vi.fn(),
    fetchArticleInfo: vi.fn(),
    fetchArticleContent: vi.fn(),
    fetchComments: vi.fn()
  } satisfies Partial<Record<BilibiliApiMethod, Mock>>,
  config: {
    getConfig: vi.fn(),
    app: { parseTip: false, removeCache: true, fakeForward: false },
    upload: { imageSendMode: 'url' },
    bilibili: {
      bilibiliTip: ['动态'] as string[],
      sendContent: [] as string[],
      bilibilinumcomments: 0
    },
    cookies: { bilibili: 'SESSDATA=test' }
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: mocks.config, resolveProxy: () => false }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: mocks.imageDirectories,
    mkdir: async (directory: string) => fs.mkdir(directory, { recursive: true }),
    removeFile: mocks.removeFile,
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: () => '2026-08-18 08:00:00',
    getCurrentTime: () => '2026-08-18 08:01:00',
    useDarkTheme: () => false
  }
}))

vi.mock('../../src/module/utils/host/Base', () => {
  class Base {}
  return {
    Base
  }
})
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.render }))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {},
  baseHeaders: {}
}))
vi.mock('../../src/module/utils/media/ffmpeg', () => ({ mergeFile: vi.fn() }))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
  downloadVideo: vi.fn()
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: mocks.processImageUrl }))
vi.mock('../../src/module/utils/primitives/send-result', () => ({
  wasMessageSent: (status: unknown): boolean => {
    if (typeof status !== 'object' || status === null) return false
    const { message_id, data, error } = status as Record<string, unknown>
    if (typeof message_id === 'string' || typeof message_id === 'number') return Boolean(message_id)
    if (Array.isArray(message_id) && message_id.length > 0) return true
    if (Array.isArray(data) && data.length > 0) return true
    if (Array.isArray(error) || (error !== undefined && error !== null)) return false
    return true
  }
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

vi.mock('../../src/module/platform/bilibili/gen-params', () => ({
  checkCk: vi.fn(),
  genParams: vi.fn()
}))

// 只替 bilibiliComments：同模块的 mapping_table / oid 是纯映射，动态那条路要用真实现
vi.mock('../../src/module/platform/bilibili/parse/comments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/bilibili/parse/comments')>()),
  bilibiliComments: vi.fn(() => [])
}))

vi.mock('../../src/module/platform/bilibili/parse/article', () => ({
  extractBilibiliArticleImages: mocks.extractBilibiliArticleImages,
  formatBilibiliArticleBody: mocks.formatBilibiliArticleBody
}))

vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  // 批量入口的默认返回：results 为空 => 每张图都走普通图片回退分支。
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn()
}))

vi.mock('../../src/module/platform/common/danmaku', () => ({
  burnDanmaku: vi.fn()
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: mocks.makeForwardMsg }
}))

import { Bilibili } from '../../src/module/platform/bilibili/parse/bilibili'

const dynamicInfo = {
  data: {
    data: {
      item: {
        id_str: '999',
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
}

const userProfile = {
  data: {
    data: {
      card: {
        name: '测试UP',
        face: 'https://i.example.com/avatar.jpg',
        mid: 10086,
        attention: 12,
        pendant: { image: '' },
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

describe('Bilibili article dynamic integration', () => {
  const createSubject = (reply = vi.fn().mockResolvedValue({ message_id: 'sent' })) => {
    const subject = Object.create(Bilibili.prototype) as Bilibili
    Object.assign(subject, {
      Type: 'dynamic_info',
      e: { reply },
      amagi: { bilibili: mocks.bilibiliApi },
      headers: {}
    })
    return { subject, reply }
  }

  afterEach(() => vi.useRealTimers())

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.config.bilibili.bilibilinumcomments = 0
    mocks.config.bilibili.bilibiliTip = ['动态']
    mocks.config.app.removeCache = true
    mocks.config.app.fakeForward = false
    mocks.config.upload.imageSendMode = 'url'
    mocks.removeFile.mockResolvedValue(true)
    vi.stubGlobal('logger', {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      mark: vi.fn(),
      green: (value: unknown) => String(value),
      yellow: (value: unknown) => String(value)
    })
    vi.stubGlobal('segment', {
      text: vi.fn((text: string) => ({ type: 'text', text })),
      image: vi.fn((url: string) => ({ type: 'image', url }))
    })

    mocks.config.getConfig.mockReturnValue({})
    mocks.extractBilibiliArticleImages.mockReturnValue(['https://i.example.com/body.jpg'])
    mocks.processImageUrl.mockImplementation(async (url: string) => `processed:${url}`)
    mocks.makeForwardMsg.mockImplementation(async (_event: unknown, messages: unknown[], title: string) => ({
      type: 'forward',
      messages,
      title
    }))
    mocks.render.mockResolvedValue({ type: 'poster' })
    mocks.bilibiliApi.fetchDynamicDetail.mockResolvedValue(dynamicInfo)
    mocks.bilibiliApi.fetchUserCard.mockResolvedValue(userProfile)
    mocks.bilibiliApi.fetchArticleInfo.mockResolvedValue(articleInfo)
    mocks.bilibiliApi.fetchArticleContent.mockResolvedValue(articleContent)
    mocks.bilibiliApi.fetchComments.mockResolvedValue({ data: { data: { replies: [] } } })
  })

  describe('A8 ICQQ 专栏', () => {
    const imageFile = 'https://i.example.com/article-a.jpg'
    const segments = [
      { type: 'text', text: '标题：专栏标题\n简介：专栏摘要\n链接：https://www.bilibili.com/read/cv42\n\n文甲' },
      { type: 'image', file: imageFile },
      { type: 'text', text: '文乙' }
    ]
    const sdkCard = {
      type: 'json',
      data: {
        app: 'com.tencent.multimsg',
        ver: '1.0.0.35',
        desc: 'SDK 描述',
        prompt: 'SDK 提示',
        meta: {
          detail: {
            resid: 'resource-42',
            uniseq: 'bundle-76',
            extra: { retained: true },
            source: 'SDK 标题',
            news: [{ text: 'SDK 预览' }],
            summary: 'SDK 摘要'
          }
        }
      }
    }
    const contact = (sdk: { uin: number }) => ({
      raw: { c: sdk, makeForwardMsg: vi.fn().mockResolvedValue(structuredClone(sdkCard)), sendMsg: vi.fn(), sendFile: vi.fn() },
      sendMsg: vi.fn().mockResolvedValue({ message_id: 'sent-card' }),
      sendFile: vi.fn(),
      makeForwardMsg: vi.fn(),
      sendForwardMsg: vi.fn()
    })
    const articleEvent = (uin: number, groupEvent: boolean) => {
      const sdk = { uin }
      const group = contact(sdk)
      const friend = contact(sdk)
      const bot = {
        adapter: { id: 'QQ', name: 'ICQQ', makeMsg: vi.fn() },
        sdk,
        uin,
        nickname: `机器人${uin}`,
        sendApi: vi.fn()
      }
      const { subject, reply } = createSubject(vi.fn().mockResolvedValue(false))
      Object.assign(subject.e, {
        bot,
        self_id: uin,
        user_id: 303,
        sender: { user_id: 303, nickname: '触发者' },
        message_type: groupEvent ? 'group' : 'private',
        sub_type: groupEvent ? 'normal' : 'friend',
        ...(groupEvent ? { group_id: 404, group } : {}),
        friend
      })
      return { parse: () => subject.parse({ type: 'dynamic_info', dynamic_id: '999' }), event: subject.e, reply, bot, group, friend }
    }

    beforeEach(() => {
      mocks.bilibiliApi.fetchArticleContent.mockResolvedValue({
        data: {
          data: {
            id: 42, content: `<p>文甲</p><img src="${imageFile}"><p>文乙</p>`
          }
        }
      })
      mocks.processImageUrl.mockResolvedValue(imageFile)
      vi.stubGlobal('segment', { text: (text: string) => ({ type: 'text', text }), image: (file: string) => ({ type: 'image', file }) })
    })
    afterEach(() => vi.unstubAllGlobals())

    it.each([
      [true, false], [true, true], [false, false], [false, true]
    ] as const)('T1/T2 当前群=%s、fakeForward=%s：两个机器人各自打包投递，只改五个预览字段', async (groupEvent, fake) => {
      const other = contact({ uin: 101 })
      const globalBot = { uin: 101, nickname: '全局101', pickGroup: vi.fn(() => other), pickFriend: vi.fn(() => other) }
      vi.stubGlobal('Bot', { 101: globalBot, uin: [101] })
      mocks.config.app.fakeForward = fake
      const expectedCard = structuredClone(sdkCard)
      Object.assign(expectedCard.data.meta.detail, { source: '专栏内容', news: [{ text: '点击查看解析结果' }], summary: '查看3条专栏内容' })
      Object.assign(expectedCard.data, { prompt: 'B站专栏动态解析结果', desc: 'B站专栏动态解析结果' })
      const events = [articleEvent(202, groupEvent), articleEvent(205, groupEvent)]
      const outcomes = []
      for (const event of events) outcomes.push(await event.parse())
      for (const { bot, group, friend, reply } of events) {
        const [target, wrong] = groupEvent ? [group, friend] : [friend, group]
        const nodes = segments.map(message => ({ user_id: fake ? 303 : 2854196310, nickname: fake ? '触发者' : 'Q群管家', message }))
        expect(target.raw.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(nodes)
        expect(target.raw.makeForwardMsg.mock.contexts[0]).toBe(target.raw)
        expect(target.sendMsg).toHaveBeenCalledTimes(1)
        expect(target.sendMsg.mock.calls).toStrictEqual([[expectedCard]])
        expect(target.sendMsg.mock.contexts[0]).toBe(target)
        expect(wrong.raw.makeForwardMsg).not.toHaveBeenCalled()
        expect(wrong.sendMsg).not.toHaveBeenCalled()
        expect(target.raw.sendMsg).not.toHaveBeenCalled()
        expect(target.makeForwardMsg).not.toHaveBeenCalled()
        expect(target.sendForwardMsg).not.toHaveBeenCalled()
        expect(bot.sendApi).not.toHaveBeenCalled()
        expect(reply).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
      }
      expect(globalBot.pickGroup).not.toHaveBeenCalled()
      expect(globalBot.pickFriend).not.toHaveBeenCalled()
      expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
      expect(outcomes.map(result => result.outcome)).toEqual(['succeeded', 'succeeded'])
    })

    it.each(['文件段', '宿主图片段', 'data:image 内嵌图', '缺 raw', '缺代理投递', '只有 QQ 标识', '仅方法同名', '缺 SDK', '其他 SDK', '群临时私聊'] as const)(
      'T3 %s：整份正文交给旧路径，只回复一次转发', async scenario => {
        const { event, bot, group, friend, reply, parse } = articleEvent(202, scenario !== '群临时私聊')
        const { makeMsg } = bot.adapter
        const messages: unknown[] = [...segments]
        if (scenario === 'data:image 内嵌图') {
          const file = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
          mocks.bilibiliApi.fetchArticleContent.mockResolvedValueOnce({
            data: {
              data: {
                id: 42, content: `<p>文甲</p><img src="${file}"><p>文乙</p>`
              }
            }
          })
          const { processImageUrl } = await vi.importActual<typeof import('../../src/module/utils/media/image-helper')>('../../src/module/utils/media/image-helper')
          mocks.processImageUrl.mockImplementationOnce(processImageUrl)
          messages[1] = { type: 'image', file }
        }
        if (scenario === '文件段' || scenario === '宿主图片段') {
          const unsupported = scenario === '文件段' ? { type: 'file', file: imageFile } : { type: 'image', url: imageFile }
          vi.stubGlobal('segment', { text: (text: string) => ({ type: 'text', text }), image: () => unsupported })
          messages[1] = unsupported
        }
        if (scenario === '缺 raw') Object.assign(event, { group: { ...group, raw: undefined } })
        if (scenario === '缺代理投递') Object.assign(event, { group: { ...group, sendMsg: undefined } })
        if (scenario === '只有 QQ 标识') Object.assign(bot, { adapter: { id: 'QQ' } })
        if (scenario === '仅方法同名') Object.assign(bot, { adapter: {} })
        if (scenario === '缺 SDK') Object.assign(bot, { sdk: undefined })
        if (scenario === '其他 SDK') group.raw.c = { uin: 205 }
        if (scenario === '群临时私聊') Object.assign(event, { sub_type: 'group', group_id: 404, group })
        reply.mockResolvedValue({ message_id: 'sent-legacy' })
        await expect(parse()).resolves.toMatchObject({ outcome: 'succeeded' })
        expect(mocks.makeForwardMsg).toHaveBeenCalledExactlyOnceWith(event, messages, '专栏内容')
        expect(reply).toHaveBeenCalledWith({ type: 'forward', messages, title: '专栏内容' })
        expect(reply).toHaveBeenCalledWith({ type: 'poster' })
        expect(reply).toHaveBeenCalledTimes(2)
        for (const pick of [group, friend]) {
          expect(pick.raw.makeForwardMsg).not.toHaveBeenCalled()
          expect(pick.raw.sendMsg).not.toHaveBeenCalled()
          expect(pick.sendMsg).not.toHaveBeenCalled()
          expect(pick.raw.sendFile).not.toHaveBeenCalled()
          expect(pick.sendFile).not.toHaveBeenCalled()
        }
        expect(makeMsg).not.toHaveBeenCalled()
        expect(bot.sendApi).not.toHaveBeenCalled()
      }
    )

    it.each(['陌生卡', '空值'] as const)('T3 打包返回%s：不走原节点退路', async scenario => {
      const { parse, group, reply } = articleEvent(202, true)
      const card = structuredClone(sdkCard)
      card.data.app = 'example.other'
      const original = structuredClone(card)
      group.raw.makeForwardMsg.mockResolvedValue(scenario === '陌生卡' ? card : null)
      const outcome = await parse()
      expect(group.raw.makeForwardMsg).toHaveBeenCalledOnce()
      if (scenario === '陌生卡') {
        expect(group.sendMsg).toHaveBeenCalledExactlyOnceWith(original)
        expect(group.sendMsg.mock.calls[0][0]).toBe(card)
        expect(outcome.outcome).toBe('succeeded')
      } else {
        expect(group.sendMsg).not.toHaveBeenCalled()
        expect(outcome.outcome).not.toBe('succeeded')
      }
      expect(group.raw.sendMsg).not.toHaveBeenCalled()
      expect(reply).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
      expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
    })

    it('T3 空正文不打包、不投递，海报仍独立回复', async () => {
      const { parse, group, reply } = articleEvent(202, true)
      mocks.bilibiliApi.fetchArticleContent.mockResolvedValue({ data: { data: { id: 42, content: '' } } })
      vi.stubGlobal('segment', { text: () => '', image: vi.fn() })
      const outcome = await parse()
      expect(group.raw.makeForwardMsg).not.toHaveBeenCalled()
      expect(group.sendMsg).not.toHaveBeenCalled()
      expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
      expect(reply).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
      expect(outcome.outcome).not.toBe('succeeded')
    })
  })

  it.each([false, true])('S03-T1/T4 专栏正文按原序转发，海报独立回复，纯文字=%s', async textOnly => {
    const url = 'https://i.example.com/body.jpg'
    mocks.bilibiliApi.fetchArticleContent.mockResolvedValueOnce({
      data: {
        data: {
          id: 42, content: textOnly ? '<p>第一段</p>' : `<p> </p><p>第一段</p><img src="${url}"><p>第二段</p><p> </p>`
        }
      }
    })
    const processedUrl = 'https://i.example.com/processed-body.jpg'
    mocks.processImageUrl.mockResolvedValue(processedUrl)
    vi.stubGlobal('segment', { text: (text: string) => ({ type: 'text', text }), image: (file: string) => ({ type: 'image', file }) })
    const adapter = {
      name: 'OneBotv11',
      id: 'QQ',
      makeForwardMsg: (nodes: Array<{ user_id: number, nickname: string, message: { type: string, file?: string, text?: string } }>) =>
        nodes.map(({ user_id, nickname, message: { type, ...data } }) => ({ type: 'node', data: { uin: String(user_id), name: nickname, content: [{ type, data }] } }))
    }
    const sendApi = vi.fn().mockResolvedValue({ status: 'ok', retcode: 0, data: { message_id: 71 } })
    const { subject, reply } = createSubject(vi.fn().mockResolvedValue(false))
    Object.assign(subject.e, { bot: { adapter, uin: 202, nickname: '机器人', sendApi }, self_id: 202, user_id: 303, group_id: 404, isGroup: true, message_type: 'group' })
    await expect(subject.parse({ type: 'dynamic_info', dynamic_id: '999' })).resolves.toMatchObject({ outcome: 'succeeded' })
    const segments = [
      { type: 'text', data: { text: expect.stringMatching(/标题：专栏标题[\s\S]*第一段$/) } },
      ...(textOnly ? [] : [{ type: 'image', data: { file: processedUrl } }, { type: 'text', data: { text: '第二段' } }])
    ]
    expect(sendApi).toHaveBeenCalledExactlyOnceWith('send_group_forward_msg', expect.objectContaining({
      group_id: 404,
      source: '专栏内容',
      news: [{ text: '点击查看解析结果' }],
      summary: textOnly ? '查看1条专栏内容' : '查看3条专栏内容',
      prompt: 'B站专栏动态解析结果',
      messages: segments.map(part => expect.objectContaining({
        type: 'node', data: expect.objectContaining({ content: [part] })
      }))
    }))
    expect(reply).toHaveBeenCalledExactlyOnceWith({ type: 'poster' })
    expect(mocks.processImageUrl).toHaveBeenCalledTimes(textOnly ? 0 : 1)
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
  })

  it('sends rich text and poster independently and passes the React article contract', async () => {
    const reply = vi.fn()

    const subject = Object.create(Bilibili.prototype) as Bilibili
    Object.assign(subject, {
      Type: 'dynamic_info',
      e: { reply },
      amagi: { bilibili: mocks.bilibiliApi },
      headers: {}
    })

    await subject.parse({ type: 'dynamic_info', dynamic_id: '999' })

    expect(mocks.bilibiliApi.fetchDynamicDetail).toHaveBeenCalledWith({ dynamic_id: '999' }, {})
    expect(mocks.bilibiliApi.fetchArticleInfo).toHaveBeenCalledWith({ id: '42' }, {})
    expect(mocks.bilibiliApi.fetchArticleContent).toHaveBeenCalledWith({ id: '42' }, {})
    // bilibilinumcomments: 0 ⇒ 不该取评论；这里顺带盯住「专栏链路只碰这几个方法」
    const invokedMethods = (Object.keys(mocks.bilibiliApi) as Array<keyof typeof mocks.bilibiliApi>)
      .filter(method => mocks.bilibiliApi[method].mock.calls.length > 0)
    expect(invokedMethods).toEqual([
      'fetchDynamicDetail',
      'fetchUserCard',
      'fetchArticleInfo',
      'fetchArticleContent'
    ] satisfies BilibiliApiMethod[])

    expect(mocks.makeForwardMsg).toHaveBeenCalledOnce()
    expect(mocks.makeForwardMsg).toHaveBeenCalledWith(
      subject.e,
      expect.arrayContaining([
        expect.objectContaining({ type: 'text' }),
        { type: 'image', url: 'processed:https://i.example.com/body.jpg' }
      ]),
      '专栏内容'
    )
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ type: 'forward' }))
    expect(reply).toHaveBeenCalledWith({ type: 'poster' })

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
          coin: 107,
          dynamic: 106
        }
      })
    )

    const articleRenderData = mocks.render.mock.calls.find(([route]) => route === 'bilibili/dynamic/DYNAMIC_TYPE_ARTICLE')?.[1]
    expect(articleRenderData).not.toHaveProperty('username')
    expect(articleRenderData).not.toHaveProperty('view')
    expect(mocks.processImageUrl).toHaveBeenCalledTimes(1)
  })

  it('专栏正文为空时回一句人话，不炸成错误卡', async () => {
    mocks.bilibiliApi.fetchArticleContent.mockResolvedValue({ data: { data: null } })
    const reply = vi.fn()

    const subject = Object.create(Bilibili.prototype) as Bilibili
    Object.assign(subject, {
      Type: 'dynamic_info',
      e: { reply },
      amagi: { bilibili: mocks.bilibiliApi },
      headers: {}
    })

    const outcome = await subject.parse({ type: 'dynamic_info', dynamic_id: '999' })

    expect(reply).toHaveBeenCalledWith('这篇专栏可能已被删除或设为私密，暂时无法解析')
    expect(outcome).toEqual({ outcome: 'unresolved', reason: expect.stringContaining('42') })
    expect(mocks.render).not.toHaveBeenCalled()
    expect(mocks.makeForwardMsg).not.toHaveBeenCalled()
  })

  it.each(['图片', '名片', '海报', '评论'] as const)('S4-T03：%s仍 pending 时另一支线已经发送', async (blocked) => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let original: Promise<unknown> | undefined
    const wait = (value: unknown) => {
      entered.resolve()
      original = release.promise.then(() => value)
      return original
    }
    if (blocked === '图片') mocks.processImageUrl.mockImplementationOnce(() => wait('processed:body'))
    if (blocked === '名片') mocks.bilibiliApi.fetchUserCard.mockImplementationOnce(() => wait(userProfile))
    if (blocked === '海报') mocks.render.mockImplementationOnce(() => wait({ type: 'poster' }))
    if (blocked === '评论') {
      mocks.config.bilibili.bilibilinumcomments = 1
      mocks.config.bilibili.bilibiliTip.push('评论图')
      mocks.bilibiliApi.fetchComments.mockImplementationOnce(() => wait({ data: { data: { replies: [] } } }))
    }
    const { subject, reply } = createSubject()
    const operation = subject.parse({ type: 'dynamic_info', dynamic_id: '999' })
    try {
      await entered.promise
      await nextTurn()
      const types = reply.mock.calls.map(([message]) => message.type)
      if (blocked === '图片' || blocked === '评论') {
        expect(mocks.bilibiliApi.fetchUserCard).toHaveBeenCalledOnce()
        expect(types.filter(type => type === 'poster')).toHaveLength(1)
      }
      if (blocked !== '图片') expect(types.filter(type => type === 'forward')).toHaveLength(1)
    } finally {
      release.resolve()
      await original
      await operation
    }
  })

  it.each(['正文构造', '名片', '海报', '正文reject', '正文false', '正文error', '海报reject', '海报false', '海报error'])(
    'S4-T04：%s失败保留另一条有效内容',
    async (failure) => {
      if (failure === '正文构造') mocks.makeForwardMsg.mockRejectedValueOnce(new Error('forward failed'))
      if (failure === '名片') mocks.bilibiliApi.fetchUserCard.mockRejectedValueOnce(new Error('card failed'))
      if (failure === '海报') mocks.render.mockRejectedValueOnce(new Error('render failed'))
      const reply = vi.fn(async (message: { type: string }) => {
        const target = failure.startsWith('正文') ? 'forward' : 'poster'
        if (message.type !== target) return { message_id: 'sent' }
        if (failure.endsWith('reject')) throw new Error('reply failed')
        if (failure.endsWith('false')) return false
        if (failure.endsWith('error')) return { error: ['reply failed'] }
        return { message_id: 'sent' }
      })
      const { subject } = createSubject(reply)
      await expect(subject.parse({ type: 'dynamic_info', dynamic_id: '999' })).resolves.toMatchObject({ outcome: 'succeeded' })
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ type: failure.startsWith('正文') ? 'poster' : 'forward' }))
    }
  )

  it('S4-T04：正文配图普通失败保留前后文字和alt', async () => {
    mocks.processImageUrl.mockRejectedValueOnce(new Error('image failed'))
    const { subject } = createSubject()
    await subject.parse({ type: 'dynamic_info', dynamic_id: '999' })
    const text = mocks.makeForwardMsg.mock.calls[0]?.[1].map((node: { text?: string }) => node.text ?? '').join('\n')
    expect(text).toContain('第一段')
    expect(text).toContain('正文插图')
    expect(text).toContain('第二段')
  })

  it.each(['forward', 'poster'])('S4-T05：%s回执到绝对截止但timer未派发时不记成功', async (target) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(0)
    const reply = vi.fn(async (message: { type: string }) => {
      if (message.type !== target) throw new Error('other branch failed')
      vi.setSystemTime(60_000)
      return { message_id: 'late' }
    })
    const { subject } = createSubject(reply)
    const outcome = await subject.parse({ type: 'dynamic_info', dynamic_id: '999' }).catch(error => error)
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ type: target }))
    expect(outcome).not.toMatchObject({ outcome: 'succeeded' })
  })

  it('S4-T05：转发构造与reply共用60秒，构造到期不再reply', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(0)
    mocks.makeForwardMsg.mockImplementationOnce(async () => {
      vi.setSystemTime(60_000)
      return { type: 'forward' }
    })
    const { subject, reply } = createSubject()
    await subject.parse({ type: 'dynamic_info', dynamic_id: '999' }).catch(() => undefined)
    expect(reply).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'forward' }))
  })

  it('S4-T06：99个重复URL按99次准备登记一次，展示仍用去重图数', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(0)
    mocks.config.bilibili.bilibilinumcomments = 1
    mocks.config.bilibili.bilibiliTip.push('评论图')
    mocks.bilibiliApi.fetchArticleContent.mockResolvedValue({
      data: { data: { id: 42, content: '<img src="https://i.example.com/body.jpg">'.repeat(99) } }
    })
    const registerDeadline = vi.fn(() => true)
    const { subject } = createSubject()
    await subject.parse({ type: 'dynamic_info', dynamic_id: '999' }, { signal: new AbortController().signal, registerDeadline })
    expect(mocks.processImageUrl).toHaveBeenCalledTimes(99)
    expect(registerDeadline).toHaveBeenCalledExactlyOnceWith(3_150_000)
    expect(mocks.render).toHaveBeenCalledWith('bilibili/comment', expect.objectContaining({ ImageLength: 1 }))
  })

  it.each([600001, 2970000])('S4-T02/T06：ARTICLE 99图准备耗时%i，截止后不再准备后图或发送正文', async elapsed => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    mocks.bilibiliApi.fetchArticleContent.mockResolvedValue({
      data: { data: { id: 42, content: '<img src="https://i.example.com/body.jpg">'.repeat(99) } }
    })
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    mocks.processImageUrl.mockImplementationOnce(async () => {
      entered.resolve()
      await gate.promise
      return 'processed:first'
    })
    const { subject, reply } = createSubject()
    const operation = subject.parse({ type: 'dynamic_info', dynamic_id: '999' })
    const settled = operation.catch(error => error)
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(elapsed)
      gate.resolve()
      await operation
      expect(mocks.processImageUrl).toHaveBeenCalledTimes(elapsed < 2970000 ? 99 : 1)
      expect(reply.mock.calls.filter(([message]) => message.type === 'forward')).toHaveLength(elapsed < 2970000 ? 1 : 0)
    } finally {
      gate.resolve()
      await Promise.allSettled([operation, settled, ...mocks.processImageUrl.mock.results.map(result => result.value)])
    }
  })

  it('S4-T05：正文reply超时后的成功，不掩盖随后失败的海报', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(0)
    const entered = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<void>()
    const renderEntered = Promise.withResolvers<void>()
    const renderGate = Promise.withResolvers<void>()
    const posterEntered = Promise.withResolvers<void>()
    const posterReceipt = Promise.withResolvers<void>()
    const posterError = new Error('poster failed after late receipt')
    mocks.render.mockImplementationOnce(async () => {
      renderEntered.resolve()
      await renderGate.promise
      return { type: 'poster' }
    })
    const reply = vi.fn(async (message: { type: string }) => {
      if (message.type === 'poster') {
        posterEntered.resolve()
        await posterReceipt.promise
        throw posterError
      }
      entered.resolve()
      await receipt.promise
      return { message_id: 'late' }
    })
    const { subject } = createSubject(reply)
    const operation = subject.parse({ type: 'dynamic_info', dynamic_id: '999' })
    const settled = operation.catch(error => error)
    const finished = vi.fn()
    const observed = settled.then(finished)
    try {
      await Promise.all([entered.promise, renderEntered.promise])
      await vi.advanceTimersByTimeAsync(30_000)
      renderGate.resolve()
      await posterEntered.promise
      await vi.advanceTimersByTimeAsync(30_000)
      await nextTurn()
      expect(finished).not.toHaveBeenCalled()
      receipt.resolve()
      const bodyReply = reply.mock.results[reply.mock.calls.findIndex(([message]) => message.type === 'forward')].value
      await bodyReply
      await nextTurn()
      expect(finished).not.toHaveBeenCalled()
      expect(reply.mock.calls.map(([message]) => message.type)).toEqual(['forward', 'poster'])
      posterReceipt.resolve()
      expect(await settled).not.toMatchObject({ outcome: 'succeeded' })
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('动态正文卡渲染与发送任务失败'), posterError)
    } finally {
      receipt.resolve()
      renderGate.resolve()
      posterReceipt.resolve()
      await Promise.allSettled([operation, settled, observed, ...mocks.render.mock.results.map(result => result.value), ...reply.mock.results.map(result => result.value)])
    }
  })

  it('S4-T05：海报Render准备超时的迟到图片不发送，正文仍成功', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    mocks.render.mockImplementationOnce(async () => {
      entered.resolve()
      await gate.promise
      return { type: 'poster' }
    })
    const { subject, reply } = createSubject()
    const operation = subject.parse({ type: 'dynamic_info', dynamic_id: '999' })
    try {
      await entered.promise
      await vi.advanceTimersByTimeAsync(60000)
      expect(await operation).toMatchObject({ outcome: 'succeeded' })
      expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'forward' }))
    } finally {
      gate.resolve()
      await Promise.allSettled([operation, ...mocks.render.mock.results.map(result => result.value)])
    }
    expect(reply).not.toHaveBeenCalledWith({ type: 'poster' })
  })

  it.each([true, false])('S4-T07：正文真实文件发送pending及超时不删，removeCache=%s', async removeCache => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    mocks.config.app.removeCache = removeCache
    mocks.config.upload.imageSendMode = 'file'
    const root = await fs.mkdtemp(join(tmpdir(), 'kkk-s4-article-'))
    mocks.imageDirectories.images = root
    const download = vi.spyOn(axios, 'get').mockResolvedValue({ data: Buffer.from('image fixture') })
    const actual = await vi.importActual<typeof import('../../src/module/utils/media/image-helper')>('../../src/module/utils/media/image-helper')
    mocks.processImageUrl.mockImplementation(actual.processImageUrl)
    mocks.removeFile.mockImplementation(async (file: string) => fs.rm(file, { force: true }))
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const reply = vi.fn(async (message: { type: string }) => {
      if (message.type === 'forward') {
        entered.resolve()
        await gate.promise
      }
      return { message_id: 'sent' }
    })
    const { subject } = createSubject(reply)
    const operation = subject.parse({ type: 'dynamic_info', dynamic_id: '999' })
    const settled = operation.catch(error => error)
    let files: string[] = []
    try {
      await entered.promise
      files = await fs.readdir(root)
      expect(files).toHaveLength(1)
      expect(mocks.removeFile).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(60_000)
      await nextTurn()
      expect(await fs.readdir(root)).toEqual(files)
      expect(mocks.removeFile).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await Promise.allSettled([operation, settled, ...reply.mock.results.map(result => result.value)])
      await nextTurn()
      await Promise.allSettled(mocks.removeFile.mock.results.map(result => result.value))
      download.mockRestore()
      vi.useRealTimers()
      await fs.rm(root, { recursive: true, force: true })
    }
    expect(mocks.removeFile).toHaveBeenCalledTimes(removeCache ? 1 : 0)
    if (removeCache) expect(mocks.removeFile).toHaveBeenCalledWith(join(root, files[0]), true)
  })

  it('S4-T07：正文准备已写文件后父取消，先等原图片操作结束再清理', async () => {
    const controller = new AbortController()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const root = await fs.mkdtemp(join(tmpdir(), 'kkk-s4-partial-'))
    const file = join(root, 'partial.jpg')
    let original: Promise<unknown> | undefined
    mocks.processImageUrl.mockImplementationOnce((_url, _title, _index, _headers, context) => {
      original = (async () => {
        context.onTempFile(file)
        await fs.writeFile(file, 'partial fixture')
        entered.resolve()
        await gate.promise
        context.signal.throwIfAborted()
        return `file://${file}`
      })()
      return original
    })
    mocks.removeFile.mockImplementation(async (path: string) => fs.rm(path, { force: true }))
    const { subject } = createSubject()
    const operation = subject.parse({ type: 'dynamic_info', dynamic_id: '999' }, { signal: controller.signal })
    const settled = operation.catch(error => error)
    try {
      await entered.promise
      controller.abort(new Error('cancelled'))
      await nextTurn()
      expect(mocks.removeFile).not.toHaveBeenCalled()
      expect(await fs.readFile(file, 'utf8')).toBe('partial fixture')
    } finally {
      gate.resolve()
      await Promise.allSettled([operation, settled, original])
      await nextTurn()
      await Promise.allSettled(mocks.removeFile.mock.results.map(result => result.value))
      await fs.rm(root, { recursive: true, force: true })
    }
    expect(mocks.removeFile).toHaveBeenCalledExactlyOnceWith(file, true)
  })
})
