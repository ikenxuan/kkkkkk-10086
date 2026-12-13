import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 抖音合集支线（短剧与普通合集）：payload 整理、选集会话、海报发送，以及 `DouYin.parse` 的分派。
 *
 * 会话表、scope、发起人用真的 episode-selection（与 tools.test.ts 同做法），
 * 只替掉 barrel、amagi-client 与 douyin.ts 静态闭包里会碰宿主或网络的模块。
 */

const mocks = vi.hoisted(() => ({
  fetchMixAweme: vi.fn(),
  render: vi.fn(),
  baseMkMsg: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn() },
  botadapter: { value: 'ICQQ' },
  buildAmagiRequestConfig: vi.fn(() => ({ timeout: 1 })),
  config: {
    getConfig: vi.fn(() => ({})),
    app: { parseTip: false, removeCache: true },
    cookies: { douyin: '' },
    douyin: { douyinTip: [] as string[], sendContent: [] as string[] },
    upload: { filelimit: 100 }
  }
}))

vi.mock('../../src/module/utils/host/Base', () => {
  class Base {
    e: Record<string, unknown>
    headers: Record<string, string> = {}
    amagi = { douyin: { fetchMixAweme: mocks.fetchMixAweme } }

    constructor (event: Record<string, unknown>) {
      this.e = event
    }

    get botadapter (): string {
      return mocks.botadapter.value
    }

    mkMsg (msg: unknown, btns: unknown[] = []): unknown[] {
      mocks.baseMkMsg(msg, btns)
      return [{ type: 'composed', msg, btns }]
    }
  }
  return {
    Base
  }
})
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: () => '2026-08-18 12:00:00',
    mkdir: vi.fn(),
    removeFile: vi.fn(async () => undefined),
    tempDri: { images: '', video: 'tmp/' }
  }
}))
vi.mock('../../src/module/utils/config/Config', () => ({ default: mocks.config }))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {},
  baseHeaders: {}
}))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.render }))
vi.mock('../../src/module/utils/media/UploadRecord', () => ({ default: vi.fn() }))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: vi.fn(),
  downloadVideo: vi.fn(),
  uploadFile: vi.fn()
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn() }))

// 具名替身而不是 Proxy：Proxy 每次取属性都是新的 vi.fn()，断言拿不到收到调用的那一份
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: { fetchMixAweme: mocks.fetchMixAweme },
  buildAmagiRequestConfig: mocks.buildAmagiRequestConfig
}))

vi.mock('../../src/module/utils/primitives/logger', () => ({
  kkkLogger: mocks.logger
}))
vi.mock('../../src/module/platform/douyin/parse/danmaku', () => ({
  burnDouyinDanmaku: vi.fn()
}))

vi.mock('../../src/module/platform/common/danmaku', () => ({
  burnDanmaku: vi.fn()
}))

vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: vi.fn(),
  buildLivePhotoTipMessage: vi.fn()
}))

vi.mock('../../src/module/platform/douyin/parse/comments', () => ({
  douyinComments: vi.fn()
}))

// 限时表情补充包会真下 1.9MB zip，合集支线用不到，整块换成透传
vi.mock('../../src/module/platform/douyin/parse/emoji-res', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/douyin/parse/emoji-res')>()),
  mergeDouyinEmojiList: <T> (base: readonly T[]): T[] => [...base],
  syncDouyinEmojiResourceOnce: vi.fn(async () => null)
}))

vi.mock('../../src/module/platform/douyin/work-type', () => ({
  getDouyinLiveVideoUrl: vi.fn(() => ''),
  getDouyinWorkCoverUrl: vi.fn(() => ''),
  isDouyinArticle: vi.fn(() => false),
  isDouyinImage: vi.fn(() => false),
  isDouyinVideo: vi.fn(() => false),
  normalizeArticleImages: vi.fn(() => []),
  parseJsonSafely: vi.fn(() => ({}))
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: vi.fn() }
}))

vi.mock('@karinjs/md-html', () => ({
  markdown: vi.fn((value: string) => value)
}))

import { DouYin } from '../../src/module/platform/douyin/parse/douyin'
import { buildDouyinMixPayload, runDouyinMixWork } from '../../src/module/platform/douyin/parse/mix-work'
import { EpisodeSession, episodeSelectionOwner, episodeSelectionScope } from '../../src/module/platform/common/episode-selection'
import type { DouyinMixResponse } from '../../src/module/platform/douyin/types'

type MixAweme = NonNullable<DouyinMixResponse['data']['aweme_list']>[number]
type MixIo = Parameters<typeof runDouyinMixWork>[1]

const MIX_ID = '7620377442435205166'
const MIX_NAME = '测试合集名'

/** 适配器汇报发送成功的形状；`wasMessageSent` 与 `getSentMessageIds` 都认它 */
const sentOk = (): Record<string, unknown> => ({ message_id: ['msg-1'], data: [{ id: 'msg-1' }], error: [] })

interface AwemeOptions {
  desc?: string
  /** 写了这个键才在 statis 里放 total_episode，没写就和普通合集一样缺键 */
  total?: unknown
  updated?: number
  author?: Partial<MixAweme['author']>
  video?: Partial<MixAweme['video']>
  statistics?: MixAweme['statistics']
}

const makeAweme = (episode: number, options: AwemeOptions = {}): MixAweme => ({
  aweme_id: `76000000000000${String(episode).padStart(5, '0')}`,
  desc: options.desc ?? `第${episode}集标题 #合集`,
  mix_info: {
    mix_name: MIX_NAME,
    cover_url: { url_list: ['https://p.example/mix-cover-1.jpg', 'https://p.example/mix-cover-2.jpg'] },
    statis: {
      current_episode: episode,
      updated_to_episode: options.updated ?? 3,
      ...(Object.hasOwn(options, 'total') ? { total_episode: options.total } : {})
    }
  },
  author: {
    nickname: '测试作者',
    avatar_thumb: { url_list: ['https://p.example/avatar.jpg'] },
    short_id: '12345678',
    unique_id: 'mix_author',
    follower_count: 4200,
    custom_verify: '',
    enterprise_verify_reason: '',
    ...options.author
  },
  statistics: options.statistics ?? { play_count: 100, digg_count: 10, collect_count: 1 },
  video: { duration: 60_000, ...options.video }
})

const listOf = (count: number, options: AwemeOptions = {}): MixAweme[] =>
  Array.from({ length: count }, (_, index) => makeAweme(index + 1, options))

/** ICQQ 群里的发起人；QQBot 用例另改 isGroup 与适配器名 */
const groupEvent = (): Record<string, unknown> => ({
  self_id: 10001,
  group_id: 20002,
  user_id: 30003,
  isGroup: true,
  reply: vi.fn(async () => sentOk())
})

const buildIo = (event: Record<string, unknown>, options: { botadapter?: string, forceBurnDanmaku?: boolean } = {}) => {
  const send = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => sentOk())
  const mkMsg = vi.fn((msg: unknown, btns: unknown[] = []): unknown[] => [{ type: 'composed', msg, btns }])
  const io: MixIo = {
    amagi: { douyin: { fetchMixAweme: mocks.fetchMixAweme } } as never,
    e: event as never,
    send,
    mkMsg,
    botadapter: options.botadapter ?? 'ICQQ',
    forceBurnDanmaku: options.forceBurnDanmaku ?? false
  }
  return { io, send, mkMsg }
}

const runMix = async (awemeList: MixAweme[], event = groupEvent(), options: { botadapter?: string, forceBurnDanmaku?: boolean } = {}) => {
  mocks.fetchMixAweme.mockResolvedValueOnce({ data: { aweme_list: awemeList } })
  const handles = buildIo(event, options)
  const result = await runDouyinMixWork({ type: 'mix_work', mix_id: MIX_ID }, handles.io)
  if (result.outcome !== 'succeeded') throw new Error(`合集支线没有成功：${result.reason}`)
  return { ...handles, event, result, session: result.value }
}

/** mkMsg 第一参是 `[...海报, 提示文字]`，取最后那段文字 */
const selectionText = (mkMsg: ReturnType<typeof buildIo>['mkMsg'], call = 0): string => {
  const parts = mkMsg.mock.calls[call]?.[0]
  if (!Array.isArray(parts)) throw new Error('mkMsg 第一参不是数组')
  const text = parts[parts.length - 1]
  if (typeof text !== 'string') throw new Error('mkMsg 第一参末尾不是提示文字')
  return text
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('logger', {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    mark: vi.fn(),
    warn: vi.fn(),
    green: (value: unknown) => String(value),
    yellow: (value: unknown) => String(value)
  })
  vi.stubGlobal('segment', { image: vi.fn((url: string) => ({ type: 'image', url })) })
  mocks.botadapter.value = 'ICQQ'
  mocks.config.getConfig.mockReturnValue({})
  mocks.buildAmagiRequestConfig.mockReturnValue({ timeout: 1 })
  mocks.render.mockResolvedValue([{ type: 'image', file: 'poster' }])
})
describe('buildDouyinMixPayload', () => {
  it('短剧（total_episode 80）：kind playlet，desc 是最新一集去掉话题后的文案，封面取首个', () => {
    const payload = buildDouyinMixPayload(listOf(3, { desc: '豪门千金逆袭归来 #短剧 #逆袭', total: 80, updated: 40 }), 'text')

    expect(payload.kind).toBe('playlet')
    expect(payload.total_episode).toBe(80)
    expect(payload.updated_to_episode).toBe(40)
    expect(payload.desc).toBe('豪门千金逆袭归来')
    expect(payload.image_url).toBe('https://p.example/mix-cover-1.jpg')
    expect(payload.mix_name).toBe('测试合集名')
    expect(payload.posterPage).toBe(1)
    expect(payload.selectionMode).toBe('text')
  })

  it('普通合集（没有 total_episode）：kind collection，total_episode 等于 updated_to_episode，desc 为空', () => {
    const payload = buildDouyinMixPayload(listOf(3, { updated: 12 }), 'button')

    expect(payload.kind).toBe('collection')
    expect(payload.total_episode).toBe(12)
    expect(payload.updated_to_episode).toBe(12)
    expect(payload.desc).toBe('')
    expect(payload.selectionMode).toBe('button')
  })

  it("total_episode 是字符串 '30'：按普通合集处理", () => {
    expect(buildDouyinMixPayload(listOf(2, { total: '30', updated: 2 }), 'text').kind).toBe('collection')
  })

  it('total_episode 是 0：仍是短剧，total_episode 原样为 0', () => {
    const payload = buildDouyinMixPayload(listOf(2, { total: 0, updated: 1006 }), 'text')

    expect(payload.kind).toBe('playlet')
    expect(payload.total_episode).toBe(0)
    expect(payload.updated_to_episode).toBe(1006)
  })

  it('集号乱序 [2, 5, 1] 排成 [5, 2, 1]；cover / originCover 有就取首个，没有是空串', () => {
    const payload = buildDouyinMixPayload([
      makeAweme(2, { desc: '第二集 #a', video: { origin_cover: { url_list: ['https://p.example/o2.jpg', 'https://p.example/o2b.jpg'] } } }),
      makeAweme(5, { desc: '第五集', video: { cover: { url_list: ['https://p.example/c5.jpg', 'https://p.example/c5b.jpg'] } } }),
      makeAweme(1, { desc: '第一集', video: { cover: { url_list: [] }, origin_cover: {} } })
    ], 'text')

    expect(payload.episodes.map(item => item.episode)).toEqual([5, 2, 1])
    expect(payload.episodes).toEqual([
      { episode: 5, aweme_id: '7600000000000000005', title: '第五集', duration: 60000, cover: 'https://p.example/c5.jpg', originCover: '' },
      { episode: 2, aweme_id: '7600000000000000002', title: '第二集', duration: 60000, cover: '', originCover: 'https://p.example/o2.jpg' },
      { episode: 1, aweme_id: '7600000000000000001', title: '第一集', duration: 60000, cover: '', originCover: '' }
    ])
  })

  it('作者：unique_id 为空时 short_id 回落 short_id，否则取 unique_id', () => {
    expect(buildDouyinMixPayload([makeAweme(1, { author: { unique_id: '' } })], 'text').author.short_id).toBe('12345678')
    expect(buildDouyinMixPayload([makeAweme(1)], 'text').author.short_id).toBe('mix_author')
  })

  it('作者：只有企业认证也算 verified，两项都空不算；头像列表为空时 avatar 是空串', () => {
    const enterprise = buildDouyinMixPayload([makeAweme(1, { author: { custom_verify: '', enterprise_verify_reason: '某企业' } })], 'text').author
    expect(enterprise.verified).toBe(true)

    const plain = buildDouyinMixPayload([makeAweme(1, { author: { avatar_thumb: { url_list: [] } } })], 'text').author
    expect(plain.verified).toBe(false)
    expect(plain.avatar).toBe('')
    expect(plain.nickname).toBe('测试作者')
    expect(plain.follower_count).toBe(4200)
  })

  it('statistics 三项是全部集的和', () => {
    const payload = buildDouyinMixPayload([
      makeAweme(1, { statistics: { play_count: 100, digg_count: 10, collect_count: 1 } }),
      makeAweme(2, { statistics: { play_count: 250, digg_count: 25, collect_count: 3 } }),
      makeAweme(3, { statistics: { play_count: 50, digg_count: 5, collect_count: 0 } })
    ], 'text')

    expect(payload.statistics).toEqual({ play_count: 400, digg_count: 40, collect_count: 4 })
  })

  it('作品列表为空：抛「合集已删或私密」', () => {
    expect(() => buildDouyinMixPayload([], 'text')).toThrow('获取合集作品列表失败，可能是因为该合集已被删除或设置为私密。')
  })
})
describe('runDouyinMixWork', () => {
  it('文字模式（ICQQ 群）：拉 200 集、渲染第 1 页、发一次，返回 douyin-mix 的文字会话', async () => {
    const { result, session, send, mkMsg, event } = await runMix(listOf(3))

    expect(mocks.fetchMixAweme).toHaveBeenCalledOnce()
    expect(mocks.fetchMixAweme).toHaveBeenCalledWith({ mix_id: '7620377442435205166', number: 200 }, { timeout: 1 })
    expect(mocks.render).toHaveBeenCalledOnce()
    expect(mocks.render.mock.calls[0]?.[0]).toBe('douyin/mix')
    expect(mocks.render.mock.calls[0]?.[1]).toMatchObject({ posterPage: 1, selectionMode: 'text' })
    expect(send).toHaveBeenCalledOnce()
    expect(result.outcome).toBe('succeeded')
    expect(session).toBeInstanceOf(EpisodeSession)
    expect(session.platform).toBe('douyin-mix')
    expect(session.mode).toBe('text')
    expect(session.ownerId).toBe('30003')
    expect(session.ownerId).toBe(episodeSelectionOwner(event))
    expect(session.scope).toBe('10001:group:20002')
    expect(session.scope).toBe(episodeSelectionScope(event))
    expect(session.title).toBe('测试合集名')
    expect(mkMsg.mock.calls[0]?.[1]).toEqual([])
    expect(selectionText(mkMsg)).toContain('仅发起人可操作')
  })

  it.each([[true], [false]])('io.forceBurnDanmaku=%s 原样记进会话', async (flag) => {
    const { session } = await runMix(listOf(3), groupEvent(), { forceBurnDanmaku: flag })

    expect(session.forceBurnDanmaku).toBe(flag)
  })

  it('短剧 total_episode 0、updated 1006、列出 3 集：totalEpisodes 取 1006，提示写「已列出」', async () => {
    const { session, mkMsg } = await runMix(listOf(3, { total: 0, updated: 1006 }))

    expect(session.totalEpisodes).toBe(1006)
    expect(selectionText(mkMsg)).toContain('（共 1006 集，已列出 3 集）')
  })

  it('普通合集 updated 3、列出 3 集：totalEpisodes 是 3，提示只写「共 3 集」', async () => {
    const { session, mkMsg } = await runMix(listOf(3, { updated: 3 }))

    expect(session.totalEpisodes).toBe(3)
    expect(selectionText(mkMsg)).toContain('（共 3 集）')
    expect(selectionText(mkMsg)).not.toContain('已列出')
  })

  it('普通合集每集 label 是去话题后的标题；短剧每集没有 label 键', async () => {
    const collection = await runMix([makeAweme(1, { desc: '开箱 #数码' }), makeAweme(2, { desc: '评测 #数码 #手机' })])
    expect(collection.session.episodes).toEqual([
      { episode: 2, target: '7600000000000000002', label: '评测' },
      { episode: 1, target: '7600000000000000001', label: '开箱' }
    ])

    const playlet = await runMix(listOf(2, { desc: '剧情简介 #短剧', total: 80 }))
    expect(playlet.session.episodes.map(entry => entry.target)).toEqual(['7600000000000000002', '7600000000000000001'])
    for (const entry of playlet.session.episodes) {
      expect('label' in entry).toBe(false)
    }
  })

  it('按钮模式（QQBot 群）：mode button，每个按钮只许发起人点', async () => {
    const { session, mkMsg } = await runMix(listOf(3), groupEvent(), { botadapter: 'QQBot' })

    expect(session.mode).toBe('button')
    const rows = mkMsg.mock.calls[0]?.[1]
    expect(Array.isArray(rows) && rows.length > 0).toBe(true)
    const buttons = (rows as Array<Array<{ permission?: string[] }>>).flat()
    expect(buttons.length).toBeGreaterThan(0)
    for (const button of buttons) {
      expect(button.permission).toEqual(['30003'])
    }
  })

  it('QQBot 私聊：仍是文字模式，不挂按钮', async () => {
    const event = { self_id: 10001, user_id: 30003, isGroup: false, reply: vi.fn(async () => sentOk()) }
    const { session, mkMsg } = await runMix(listOf(3), event, { botadapter: 'QQBot' })

    expect(session.mode).toBe('text')
    expect(mkMsg.mock.calls[0]?.[1]).toEqual([])
  })

  it('海报发送失败（reply 汇报 error）：照样返回会话，lastMessage.sentAt 记 0', async () => {
    mocks.fetchMixAweme.mockResolvedValueOnce({ data: { aweme_list: listOf(3) } })
    const { io, send } = buildIo(groupEvent())
    send.mockResolvedValueOnce({ error: [new Error('x')] })

    const result = await runDouyinMixWork({ type: 'mix_work', mix_id: MIX_ID }, io)

    expect(result.outcome).toBe('succeeded')
    if (result.outcome !== 'succeeded') return
    expect(result.value).toBeInstanceOf(EpisodeSession)
    expect(result.value.lastMessage).toEqual({ ids: [], sentAt: 0 })
  })

  it('截图失败（Render 返回 false）：照样发出只有提示文字的回复并返回会话', async () => {
    mocks.render.mockResolvedValueOnce(false)
    const { session, send, mkMsg } = await runMix(listOf(3))

    expect(session).toBeInstanceOf(EpisodeSession)
    expect(send).toHaveBeenCalledOnce()
    const parts = mkMsg.mock.calls[0]?.[0]
    expect(Array.isArray(parts) && parts.length).toBe(1)
    expect(selectionText(mkMsg)).toContain('《测试合集名》')
  })

  it('翻到第 2 页：Render 第二次的入参与第一次只差 posterPage', async () => {
    const { session } = await runMix(listOf(20))

    await session.buildReply(2)

    expect(mocks.render).toHaveBeenCalledTimes(2)
    const [firstRoute, firstData] = mocks.render.mock.calls[0] ?? []
    const [secondRoute, secondData] = mocks.render.mock.calls[1] ?? []
    expect(secondRoute).toBe(firstRoute)
    expect((firstData as { posterPage: number }).posterPage).toBe(1)
    expect((secondData as { posterPage: number }).posterPage).toBe(2)
    expect({ ...(secondData as object), posterPage: 1 }).toStrictEqual(firstData)
  })

  it('翻页中途失败（meta.incomplete）：照样成功，并 warn 一次写明 mix_id、实际集数与失败原因', async () => {
    mocks.fetchMixAweme.mockResolvedValueOnce({
      data: { aweme_list: listOf(3) },
      meta: { incomplete: { kind: 'risk', code: 'RISK_CONTROL', message: '第 3 页触发风控' } }
    })
    const { io } = buildIo(groupEvent())

    const result = await runDouyinMixWork({ type: 'mix_work', mix_id: MIX_ID }, io)

    expect(result.outcome).toBe('succeeded')
    expect(mocks.logger.warn).toHaveBeenCalledExactlyOnceWith('[抖音合集] 7620377442435205166 翻页中途失败，只拿到 3 集：kind=risk code=RISK_CONTROL 第 3 页触发风控')
  })

  it('结果完整（没有 meta）：不打 warn', async () => {
    await runMix(listOf(3))

    expect(mocks.logger.warn).not.toHaveBeenCalled()
  })

  it('选集超时：群聊经 io.send 引用海报并 @ 发起人，私聊不带 at', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
    try {
      const group = await runMix(listOf(3), groupEvent())
      const privateEvent = { self_id: 10001, user_id: 30003, isGroup: false, reply: vi.fn(async () => sentOk()) }
      const priv = await runMix(listOf(3), privateEvent)

      await vi.advanceTimersByTimeAsync(120_000)

      expect(group.send).toHaveBeenCalledTimes(2)
      expect(group.send).toHaveBeenNthCalledWith(2, [
        { type: 'reply', id: 'msg-1' },
        { type: 'at', qq: '30003' },
        '本次选集已超时，请重新发送原链接'
      ])
      expect(priv.send).toHaveBeenCalledTimes(2)
      expect(priv.send).toHaveBeenNthCalledWith(2, [
        { type: 'reply', id: 'msg-1' },
        '本次选集已超时，请重新发送原链接'
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('DouYin.parse 的 mix_work 分派', () => {
  it('交给合集支线：拉列表、返回会话、workType 记 bangumi、带上实例的 forceBurnDanmaku', async () => {
    mocks.fetchMixAweme.mockResolvedValueOnce({ data: { aweme_list: listOf(3) } })
    const event = groupEvent()
    const iddata = { type: 'mix_work', mix_id: MIX_ID }
    const parser = new DouYin(event as never, iddata, { forceBurnDanmaku: true })

    const result = await parser.parse(iddata)

    expect(mocks.fetchMixAweme).toHaveBeenCalledOnce()
    expect(mocks.fetchMixAweme).toHaveBeenCalledWith({ mix_id: '7620377442435205166', number: 200 }, { timeout: 1 })
    expect(result.outcome).toBe('succeeded')
    if (result.outcome !== 'succeeded') return
    expect(result.value).toBeInstanceOf(EpisodeSession)
    expect(parser.workType).toBe('bangumi')
    expect((result.value as EpisodeSession).forceBurnDanmaku).toBe(true)
    expect((result.value as EpisodeSession).platform).toBe('douyin-mix')
    expect(event.reply).toHaveBeenCalledOnce()
    expect(mocks.baseMkMsg).toHaveBeenCalledOnce()
  })
})
