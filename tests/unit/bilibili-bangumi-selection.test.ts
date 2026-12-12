import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'

const configMock = vi.hoisted(() => ({
  bilibili: {} as Record<string, unknown>,
  cookies: {} as Record<string, unknown>,
  app: {} as Record<string, unknown>,
  upload: {} as Record<string, unknown>,
  request: {} as Record<string, unknown>,
  getConfig: () => ({})
}))
/** Networks#getData 的固定响应，番剧取流那一跳读它 */
const networksData = vi.hoisted(() => ({ value: {} as unknown }))
const removeVideoMock = vi.hoisted(() => vi.fn())
const streamTarget = vi.hoisted(() => ({ filepath: 'q8-v-bangumi.mp4' }))
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: { BotName: 'TRSS-Yunzai' } }))
vi.mock('../../src/module/utils/ErrorHandler/adapter', () => ({ resolveBotAdapter: () => 'ICQQ' }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { video: 'q8-v-video' },
    registerVideoPreview: () => undefined,
    removeFile: removeVideoMock
  }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    async getHeaders () { return {} }
    async downloadStream () { return { filepath: streamTarget.filepath, totalBytes: 1048576 } }
  }
}))

vi.mock('../../src/module/utils/index', async () => {
  const { sanitizeFilenameSegment } = await import('../../src/module/utils/media/filename')
  const { wasMessageSent } = await import('../../src/module/utils/primitives/send-result')
  return {
    sanitizeFilenameSegment,
    wasMessageSent,
    Base: class {
      e: unknown
      headers: Record<string, string> = {}
    },
    baseHeaders: {},
    Config: configMock,
    Common: {
      tempDri: { images: '', video: '', default: '' },
      useDarkTheme: () => false,
      count: (value: unknown) => String(value ?? 0),
      getCurrentTime: () => '2026-09-10 12:00:00',
      removeFile: vi.fn(),
      getVideoFileSize: vi.fn(async () => 1)
    },
    Render: vi.fn(),
    Networks: class {
      async getHeaders (): Promise<Record<string, string>> {
        return {}
      }

      async getData (): Promise<unknown> {
        return networksData.value
      }
    },
    mergeFile: vi.fn(),
    downloadFile: vi.fn(),
    downloadVideo: vi.fn(),
    uploadFile: vi.fn(),
    processImageUrl: vi.fn(),
    Version: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
  }
})

vi.mock('../../src/module/platform/bilibili/gen-params', () => ({
  checkCk: vi.fn(),
  genParams: vi.fn(async () => '')
}))

vi.mock('../../src/module/platform/bilibili/parse/comments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/platform/bilibili/parse/comments')>()),
  bilibiliComments: vi.fn()
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: new Proxy({}, { get: () => vi.fn() }),
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))

vi.mock('../../src/module/platform/common/danmaku', () => ({
  burnDanmaku: vi.fn()
}))

vi.mock('../../src/module/platform/common/live-photo', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn()
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: vi.fn() }
}))

globalThis.logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  mark: vi.fn()
} as unknown as typeof logger

const { Bilibili } = await import('../../src/module/platform/bilibili/parse/bilibili')
const { Render, downloadVideo } = await import('../../src/module/utils/index')
const { checkCk, genParams } = await import('../../src/module/platform/bilibili/gen-params')
const { EpisodeSession, episodeSelectionScope, getEpisodeSession } = await import('../../src/module/platform/common/episode-selection')
const { getSentMessageIds } = await import('../../src/module/utils/primitives/send-result')

/** 接口原序（升序）的 n 集，第 i 集 ep_id = 1000 + i、cid = 2000 + i */
const sourceEpisodes = (count: number) => Array.from({ length: count }, (_, index) => ({
  ep_id: 1000 + index + 1,
  cid: 2000 + index + 1,
  badge: '',
  share_copy: `第${index + 1}话`
}))

const ICQQ_GROUP = { self_id: 10001, group_id: 20001, user_id: 30001, isGroup: true }
const QQBOT_GROUP = { self_id: 'bot', group_id: 'bot:g1', user_id: 'bot:u1', isGroup: true }
const QQBOT_PRIVATE = { self_id: 'bot', user_id: 'bot:u2', isGroup: false }

interface ButtonSegment { type: 'button', rows: Array<Array<{ callback?: string, input?: string, permission?: string[] }>> }

const isButtonSegment = (value: unknown): value is ButtonSegment =>
  typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'button'

const subject = (options: { event: Record<string, unknown>, adapter: string, episodes: unknown[], reply?: ReturnType<typeof vi.fn>, forceBurnDanmaku?: boolean }) => {
  const reply = options.reply ?? vi.fn(async () => ({ message_id: 'm1' }))
  const fetchBangumiInfo = vi.fn(async () => ({
    data: { result: { episodes: options.episodes, season_id: 1, season_title: '测试番剧', title: '测试番剧', stat: {}, new_ep: {} } }
  }))
  // Bilibili 自己的 botadapter getter 读 e.bot.adapter；mkMsg 要保留第二参的按钮，否则按钮断言写不出来
  const instance = new Bilibili(
    { ...options.event, bot: { adapter: options.adapter }, reply } as never,
    { type: 'bangumi_video_info' },
    options.forceBurnDanmaku === undefined ? undefined : { forceBurnDanmaku: options.forceBurnDanmaku }
  )
  Object.assign(instance, {
    amagi: { bilibili: { fetchBangumiInfo } },
    mkMsg: (msg: unknown[], rows: unknown[] = []) => rows.length > 0 ? [...msg, { type: 'button', rows }] : msg
  })
  return { instance, reply }
}

const sessionOf = (result: Awaited<ReturnType<InstanceType<typeof Bilibili>['parse']>>): InstanceType<typeof EpisodeSession> => {
  if (result.outcome !== 'succeeded' || !(result.value instanceof EpisodeSession)) throw new Error(`没有拿到选集会话: ${JSON.stringify(result)}`)
  return result.value
}

const renderedPayload = (): Record<string, unknown> => {
  const call = vi.mocked(Render).mock.calls[0]
  if (!call) throw new Error('Render 没被调')
  return call[1] as Record<string, unknown>
}

const firstReply = (reply: ReturnType<typeof vi.fn>): unknown[] => {
  const message = reply.mock.calls[0]?.[0]
  if (!Array.isArray(message)) throw new Error(`第一条回复不是数组: ${JSON.stringify(message)}`)
  return message
}

beforeEach(() => {
  vi.clearAllMocks()
  configMock.app = { parseTip: false }
  configMock.upload = {}
  vi.mocked(downloadVideo).mockReset()
  configMock.bilibili = {}
  vi.mocked(checkCk).mockResolvedValue({ Status: 'notLogin', isVIP: false } as never)
  vi.mocked(Render).mockResolvedValue(['poster'] as never)
})

describe('番剧首解析', () => {
  it('ICQQ 群走文字模式：海报最新在前、第 1 页、120 秒，不带按钮，返回发起人的会话', async () => {
    const { instance, reply } = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: sourceEpisodes(3) })

    const session = sessionOf(await instance.parse({ type: 'bangumi_video_info', realid: '1' }))

    expect(Render).toHaveBeenCalledOnce()
    expect(vi.mocked(Render).mock.calls[0]?.[0]).toBe('bilibili/bangumi')
    const payload = renderedPayload()
    expect((payload.Episodes as Array<{ episode: number }>).map(item => item.episode)).toEqual([3, 2, 1])
    expect(payload).toMatchObject({ selectionMode: 'text', posterPage: 1, timeoutSeconds: 120 })
    const message = firstReply(reply)
    expect(message.some(isButtonSegment)).toBe(false)
    expect(reply.mock.calls.flat().join('\n')).not.toContain('匹配内容失败')
    expect(session.ownerId).toBe('30001')
    expect(session.mode).toBe('text')
  })

  it('#强制烧弹幕 构造的实例：会话带上 forceBurnDanmaku，选中那集沿用', async () => {
    const { instance } = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: sourceEpisodes(3), forceBurnDanmaku: true })

    expect(sessionOf(await instance.parse({ type: 'bangumi_video_info', realid: '1' })).forceBurnDanmaku).toBe(true)
  })

  it('不传 options：会话的 forceBurnDanmaku 是 false', async () => {
    const { instance } = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: sourceEpisodes(3) })

    expect(sessionOf(await instance.parse({ type: 'bangumi_video_info', realid: '1' })).forceBurnDanmaku).toBe(false)
  })
})

describe('初始页按链接里的那一集定位（共 45 集，每页 15 集，最新在前）', () => {
  const posterPageFor = async (realid: string) => {
    const { instance } = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: sourceEpisodes(45) })
    const session = sessionOf(await instance.parse({ type: 'bangumi_video_info', realid, isEpid: true }))
    return { session, posterPage: renderedPayload().posterPage }
  }

  it('第 5 集（展示下标 40）→ 第 3 页', async () => {
    expect((await posterPageFor('ep1005')).posterPage).toBe(3)
  })

  it('第 45 集（展示下标 0）→ 第 1 页', async () => {
    expect((await posterPageFor('ep1045')).posterPage).toBe(1)
  })

  it('第 20 集 → 第 2 页', async () => {
    expect((await posterPageFor('ep1020')).posterPage).toBe(2)
  })

  it('认不出的 ep → 第 1 页', async () => {
    expect((await posterPageFor('ep9999')).posterPage).toBe(1)
  })

  it("非 play 格式链接 getid 给字面量 'ep_id' → 第 1 页、不抛错", async () => {
    expect((await posterPageFor('ep_id')).posterPage).toBe(1)
  })
})

describe('QQBot', () => {
  it('群里挂按钮：不超过 5 行、每个按钮带同一个 token 和发起人 permission，提示仅发起人可操作', async () => {
    const { instance, reply } = subject({ event: QQBOT_GROUP, adapter: 'QQBot', episodes: sourceEpisodes(45) })

    const session = sessionOf(await instance.parse({ type: 'bangumi_video_info', realid: '1' }))

    expect(session.mode).toBe('button')
    const message = firstReply(reply)
    const buttons = message.find(isButtonSegment)
    if (!buttons) throw new Error('没有按钮段')
    expect(buttons.rows.length).toBeGreaterThan(0)
    expect(buttons.rows.length).toBeLessThanOrEqual(5)
    for (const button of buttons.rows.flat()) {
      const data = button.callback ?? button.input ?? ''
      expect(data.split(' ')[1]).toMatch(/^[A-Za-z0-9_-]{8}$/)
      expect(data.split(' ')[1]).toBe(session.token)
      expect(button.permission).toEqual(['bot:u1'])
    }
    expect(message.filter(item => typeof item === 'string').join('')).toContain('仅发起人可操作')
  })

  it('私聊是文字模式、没有按钮段', async () => {
    const { instance, reply } = subject({ event: QQBOT_PRIVATE, adapter: 'QQBot', episodes: sourceEpisodes(3) })

    const session = sessionOf(await instance.parse({ type: 'bangumi_video_info', realid: '1' }))

    expect(session.mode).toBe('text')
    expect(firstReply(reply).some(isButtonSegment)).toBe(false)
  })

  it('会话在发海报之前就进了表；记下的消息 id 取自 reply 的返回值', async () => {
    let liveAtReply: unknown
    const reply = vi.fn(async (message: unknown) => {
      const first = Array.isArray(message) ? message.find(isButtonSegment)?.rows.flat()[0] : undefined
      const token = (first?.callback ?? first?.input)?.split(' ')[1]
      liveAtReply = token === undefined ? undefined : getEpisodeSession(token, episodeSelectionScope(QQBOT_GROUP))
      return { message_id: ['a', 'b'] }
    })
    const { instance } = subject({ event: QQBOT_GROUP, adapter: 'QQBot', episodes: sourceEpisodes(3), reply })

    const session = sessionOf(await instance.parse({ type: 'bangumi_video_info', realid: '1' }))

    expect(liveAtReply).toBe(session)
    expect(session.lastMessage.ids).toEqual(getSentMessageIds({ message_id: ['a', 'b'] }))
    expect(session.lastMessage.ids).toEqual(['a', 'b'])
  })
})

describe('海报发送失败', () => {
  it('照上游保留会话：outcome succeeded、会话仍在表里、没记到消息', async () => {
    const reply = vi.fn(async () => ({ error: [new Error('send failed')] }))
    const { instance } = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: sourceEpisodes(3), reply })

    const result = await instance.parse({ type: 'bangumi_video_info', realid: '1' })

    expect(result).toMatchObject({ outcome: 'succeeded' })
    const session = sessionOf(result)
    expect(getEpisodeSession(session.token, session.scope)).toBe(session)
    expect(session.lastMessage).toEqual({ ids: [], sentAt: 0 })
  })
})

describe('带集号（选集进来的）', () => {
  it('获准所选一集的视频实际 reply pending 时不重复发送，结算后释放作业槽并清理', async () => {
    const actual = await import('../../src/module/utils/host/upload')
    const { ParseScheduler } = await import('../../src/module/utils/parse/ParseScheduler')
    const scheduler = new ParseScheduler({ concurrency: 1, timeoutMs: 100 })
    const pending = Promise.withResolvers<{ message_id: string }>()
    const entered = Promise.withResolvers<void>()
    let videos = 0
    const reply = vi.fn((message: unknown) => {
      if ((message as { type?: string }).type !== 'video') return Promise.resolve({ message_id: 'm1' })
      videos++
      entered.resolve()
      return pending.promise
    })
    vi.stubGlobal('segment', { video: (file: string) => ({ type: 'video', file }) })
    configMock.app = { parseTip: false, removeCache: true }
    configMock.upload = { videoSendMode: 'local' }
    vi.mocked(checkCk).mockResolvedValue({ Status: 'isLogin', isVIP: false } as never)
    vi.mocked(downloadVideo).mockImplementation(actual.downloadVideo)
    networksData.value = { result: { durl: [{ url: 'https://example.com/ep.mp4' }] } }
    const tempDir = mkdtempSync(join(tmpdir(), 'kkk-bangumi-sel-'))
    const tempFile = join(tempDir, 'q8-v-bangumi.mp4')
    writeFileSync(tempFile, 'mp4')
    streamTarget.filepath = tempFile
    const { instance } = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: sourceEpisodes(45), reply })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const execution = scheduler.submit('q8-v-bangumi-ep1012', () => instance.parse({ type: 'bangumi_video_info', realid: '1', Episode: '十二' }), 'owner-1')
    let settled = false
    const observed = execution.finally(() => { settled = true }).catch(() => undefined)
    const next = vi.fn()
    let queued: Promise<unknown> | undefined
    try {
      await entered.promise
      queued = scheduler.submit('q8-v-bangumi-next', next, 'owner-2')
      await vi.advanceTimersByTimeAsync(1000)
      expect(videos).toBe(1)
      expect(settled).toBe(false)
      expect(next).not.toHaveBeenCalled()
      expect(scheduler.getSnapshot()).toMatchObject({ running: 1, queued: 1 })
      expect(removeVideoMock).not.toHaveBeenCalled()
      pending.resolve({ message_id: 'm1' })
      await expect(execution).resolves.toMatchObject({ outcome: 'succeeded' })
      await queued
      expect(videos).toBe(1)
      expect(next).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(600000)
      expect(removeVideoMock).toHaveBeenCalledExactlyOnceWith(tempFile, false, expect.objectContaining({
        dev: expect.any(BigInt),
        ino: expect.any(BigInt),
        birthtimeNs: expect.any(BigInt),
        ctimeNs: expect.any(BigInt),
        mtimeNs: expect.any(BigInt),
        size: expect.any(BigInt)
      }))
      expect(scheduler.getSnapshot()).toMatchObject({ running: 0, queued: 0 })
    } finally {
      pending.resolve({ message_id: 'm1' })
      await observed
      await queued
      vi.useRealTimers()
      streamTarget.filepath = 'q8-v-bangumi.mp4'
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it("集号 '十二'：不渲染海报，按第 12 集取流，进度提示第12集", async () => {
    vi.mocked(checkCk).mockResolvedValue({ Status: 'isLogin', isVIP: false } as never)
    vi.mocked(downloadVideo).mockResolvedValue(false as never)
    networksData.value = { result: { durl: [{ url: 'https://example.com/ep.mp4' }] } }
    const { instance, reply } = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: sourceEpisodes(45) })

    await instance.parse({ type: 'bangumi_video_info', realid: '1', Episode: '十二' })

    expect(Render).not.toHaveBeenCalled()
    expect(genParams).toHaveBeenCalledWith('https://api.bilibili.com/pgc/player/web/playurl?cid=2012&ep_id=1012')
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('收到请求，第12集'))
  })

  it("集号 '99'（共 45 集）：unresolved，不取流", async () => {
    const { instance } = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: sourceEpisodes(45) })

    await expect(instance.parse({ type: 'bangumi_video_info', realid: '1', Episode: '99' }))
      .resolves.toMatchObject({ outcome: 'unresolved' })
    expect(genParams).not.toHaveBeenCalled()
    expect(Render).not.toHaveBeenCalled()
  })
})

describe('空剧集', () => {
  it('回提示、unresolved，不建会话', async () => {
    const { instance, reply } = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: [] })

    const result = await instance.parse({ type: 'bangumi_video_info', realid: '1' })

    expect(result).toMatchObject({ outcome: 'unresolved' })
    expect(reply).toHaveBeenCalledWith('未获取到可解析的剧集，请稍后重试')
    expect(reply).toHaveBeenCalledOnce()
    expect(Render).not.toHaveBeenCalled()
  })
})

describe('选集超时提醒', () => {
  it('群聊超时经 e.reply 引用海报并 @ 发起人，私聊不带 at', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
    try {
      const groupReply = vi.fn(async () => ({ message_id: 'poster-g1' }))
      const groupSubject = subject({ event: ICQQ_GROUP, adapter: 'ICQQ', episodes: sourceEpisodes(3), reply: groupReply })
      await groupSubject.instance.parse({ type: 'bangumi_video_info', realid: '1' })

      const privateReply = vi.fn(async () => ({ message_id: 'poster-p1' }))
      const privateSubject = subject({ event: QQBOT_PRIVATE, adapter: 'QQBot', episodes: sourceEpisodes(3), reply: privateReply })
      await privateSubject.instance.parse({ type: 'bangumi_video_info', realid: '1' })

      await vi.advanceTimersByTimeAsync(120_000)

      expect(groupReply).toHaveBeenCalledTimes(2)
      expect(groupReply).toHaveBeenNthCalledWith(2, [
        { type: 'reply', id: 'poster-g1' },
        { type: 'at', qq: '30001' },
        '本次选集已超时，请重新发送原链接'
      ])
      expect(privateReply).toHaveBeenCalledTimes(2)
      expect(privateReply).toHaveBeenNthCalledWith(2, [
        { type: 'reply', id: 'poster-p1' },
        '本次选集已超时，请重新发送原链接'
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})
