import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { XiaohongshuComment } from '../../src/module/platform/xiaohongshu/types'
import type { XiaohongshuSubCommentRequest } from '../../src/module/platform/xiaohongshu/parse/xiaohongshu'

const configMock = vi.hoisted(() => ({
  cookies: { xiaohongshu: 'xhs-ck' },
  xiaohongshu: {} as Record<string, unknown>
}))
const amagiMock = vi.hoisted(() => ({
  fetchSubComments: vi.fn(),
  buildAmagiRequestConfig: vi.fn(() => ({ marker: 'request-config' }))
}))

// comments.ts 不读 Config；这些桩是给 parse/xiaohongshu（楼中楼取数与闸门）的，Config 两条路径须共用同一份 configMock
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/index', () => ({ Config: configMock }))
vi.mock('../../src/module/utils/Network/index', () => ({ baseHeaders: {} }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: vi.fn() }))
vi.mock('../../src/module/utils/host/Common', () => ({ default: { removeFile: vi.fn() } }))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn() }))
vi.mock('../../src/runtime/common', () => ({ default: { makeForwardMsg: vi.fn() } }))
vi.mock('../../src/module/platform/xiaohongshu/parse/live-photo', () => ({
  buildLivePhotoMessagesBatch: vi.fn(),
  buildLivePhotoTipMessage: vi.fn(),
  pickXiaohongshuImageUrl: vi.fn()
}))
vi.mock('../../src/module/utils/host/Base', () => ({ Base: class {} }))
vi.mock('../../src/module/utils/host/upload', () => ({ downloadVideo: vi.fn() }))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  xiaohongshuFetcher: { fetchSubComments: amagiMock.fetchSubComments },
  buildAmagiRequestConfig: amagiMock.buildAmagiRequestConfig
}))

const loggerDebug = vi.fn()
vi.stubGlobal('logger', { debug: loggerDebug, error: vi.fn() })

const { buildRenderComments } = await import('../../src/module/platform/xiaohongshu/parse/comments')
const { fetchNoteSubComments, fetchRenderedSubReplies } = await import('../../src/module/platform/xiaohongshu/parse/xiaohongshu')
const { xiaohongshuSubCommentLimit } = await import('../../src/module/platform/common/comment-limit')
const { currentRiskChallengeHandler, runWithRiskChallengeHandler } = await import('../../src/module/utils/amagi/soft-error')

/**
 * `xiaohongshu/comment` 模板把 ip_location 原样插进 JSX（`{props.ip_location}`），
 * 没有任何空值分支，所以这里给空串就是评论头上一段突兀的留白。
 * 上游兜的是「未知」—— 这组用例把主评论、子评论两处对齐钉住。
 */
describe('buildRenderComments ip_location 兜底', () => {
  const comment = (overrides: Record<string, unknown> = {}) => ({
    id: 'c1',
    user_info: { nickname: '张三' },
    show_tags: [],
    ...overrides
  })

  it('主评论缺少 ip_location 时兜「未知」而不是空串', () => {
    const [rendered] = buildRenderComments([comment()], [], 'note-1', 10)

    expect(rendered?.ip_location).toBe('未知')
  })

  it('主评论 ip_location 为空串时同样兜「未知」', () => {
    const [rendered] = buildRenderComments([comment({ ip_location: '' })], [], 'note-1', 10)

    expect(rendered?.ip_location).toBe('未知')
  })

  it('子评论缺少 ip_location 时兜「未知」', () => {
    const [rendered] = buildRenderComments(
      [comment({ sub_comments: [{ id: 'sub1', user_info: { nickname: '李四' } }] })],
      [],
      'note-1',
      10
    )

    expect(rendered?.sub_comments[0]?.ip_location).toBe('未知')
  })

  it('有真实归属地时原样保留', () => {
    const [rendered] = buildRenderComments([comment({ ip_location: '广东' })], [], 'note-1', 10)

    expect(rendered?.ip_location).toBe('广东')
  })
})

/**
 * 渲染列表按调用点传进来的条数截断，模板头部的「评论数量」必须跟截断后的卡片数一致。
 * 这里钉住截断本身，条数怎么从配置算出来由 handler-guard 那组用例覆盖。
 */
describe('buildRenderComments 渲染条数受 limit 约束', () => {
  const comments = Array.from({ length: 5 }, (_, index) => ({
    id: `c${index}`,
    user_info: { nickname: `u${index}` },
    show_tags: []
  }))

  it('抓回来的条数超过 limit 时只渲染前 N 条', () => {
    expect(buildRenderComments(comments, [], 'note-1', 2)).toHaveLength(2)
  })

  // limit 为 0 时调用点压根不会建评论支线，这里只钉住「真传进来也不会漏出卡片」
  it('limit 为 0 时渲染空列表', () => {
    expect(buildRenderComments(comments, [], 'note-1', 0)).toHaveLength(0)
  })
})

const note = { type: 'note' as const, note_id: 'note-9', xsec_token: 'xsec-9' }
const top = (id: string, overrides: Partial<XiaohongshuComment> = {}): XiaohongshuComment => ({
  id,
  user_info: { nickname: `u-${id}` },
  sub_comment_count: 3,
  ...overrides
})
const reply = (id: string): XiaohongshuComment => ({ id, user_info: { nickname: `r-${id}` } })
const respond = (comments: unknown[]) => ({ data: { data: { comments } } })

beforeEach(() => {
  configMock.cookies.xiaohongshu = 'xhs-ck'
  configMock.xiaohongshu = { subCommentLimit: 10 }
  amagiMock.fetchSubComments.mockReset()
  amagiMock.buildAmagiRequestConfig.mockClear()
  loggerDebug.mockClear()
})

describe('xiaohongshuSubCommentLimit', () => {
  it('缺键回落 2，不是一级评论的 5', () => {
    configMock.xiaohongshu = {}
    expect(xiaohongshuSubCommentLimit()).toBe(2)
  })

  it('小数向下取整', () => {
    configMock.xiaohongshu = { subCommentLimit: 2.9 }
    expect(xiaohongshuSubCommentLimit()).toBe(2)
  })

  it('3 原样返回', () => {
    configMock.xiaohongshu = { subCommentLimit: 3 }
    expect(xiaohongshuSubCommentLimit()).toBe(3)
  })
})

describe('fetchRenderedSubReplies 闸门', () => {
  it('默认配置（缺键 = 2）有 ck 也不发请求', async () => {
    configMock.xiaohongshu = {}
    const fetcher = vi.fn(async () => respond([]))

    await expect(fetchRenderedSubReplies([top('a')], note, fetcher)).resolves.toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('显式配 2 同样不发请求', async () => {
    configMock.xiaohongshu = { subCommentLimit: 2 }
    const fetcher = vi.fn(async () => respond([]))

    await expect(fetchRenderedSubReplies([top('a')], note, fetcher)).resolves.toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('没配小红书 ck 时不发请求', async () => {
    configMock.cookies.xiaohongshu = ''
    const fetcher = vi.fn(async () => respond([]))

    await expect(fetchRenderedSubReplies([top('a')], note, fetcher)).resolves.toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('sub_comment_count 为 0、缺失、非数字或没有 id 的一级评论不请求', async () => {
    const fetcher = vi.fn(async (_options: XiaohongshuSubCommentRequest) => respond([reply('x')]))
    const result = await fetchRenderedSubReplies([
      top('a', { sub_comment_count: 0 }),
      top('b', { sub_comment_count: undefined }),
      top('c', { sub_comment_count: 'abc' }),
      top('', { sub_comment_count: 5 }),
      top('d', { sub_comment_count: '4' })
    ], note, fetcher)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0].root_comment_id).toBe('d')
    expect([...(result?.keys() ?? [])]).toEqual(['d'])
  })
})

describe('fetchNoteSubComments 请求与容错', () => {
  it('请求参数的条数键是 number 而不是 num', async () => {
    const fetcher = vi.fn(async (_options: XiaohongshuSubCommentRequest) => respond([]))
    await fetchNoteSubComments(top('a'), note, 10, fetcher)

    expect(fetcher.mock.calls[0]?.[0]).toStrictEqual({
      note_id: 'note-9',
      root_comment_id: 'a',
      xsec_token: 'xsec-9',
      number: 10
    })
  })

  it('条数截到端点上限 500', async () => {
    const fetcher = vi.fn(async (_options: XiaohongshuSubCommentRequest) => respond([]))
    await fetchNoteSubComments(top('a'), note, 900, fetcher)

    expect(fetcher.mock.calls[0]?.[0].number).toBe(500)
  })

  it('默认 fetcher 走 xiaohongshuFetcher.fetchSubComments 并带上请求配置', async () => {
    amagiMock.fetchSubComments.mockResolvedValue(respond([reply('s1')]))
    const fetched = await fetchNoteSubComments(top('a'), note, 10)

    expect(amagiMock.fetchSubComments).toHaveBeenCalledWith(
      { note_id: 'note-9', root_comment_id: 'a', xsec_token: 'xsec-9', number: 10 },
      { marker: 'request-config' }
    )
    expect(fetched.map(item => item.id)).toEqual(['s1'])
  })

  it('默认 fetcher 取楼中楼不走风控验证：外层装了处理器，取数时读到的也是 undefined', async () => {
    let seen: unknown = 'not-run'
    amagiMock.fetchSubComments.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return respond([])
    })

    await runWithRiskChallengeHandler(async () => true, () => fetchNoteSubComments(top('a'), note, 10))

    expect(seen).toBeUndefined()
  })

  it('响应里非对象的条目被丢掉', async () => {
    const fetcher = vi.fn(async () => respond([reply('s1'), null, 'junk', [1], reply('s2')]))

    const fetched = await fetchNoteSubComments(top('a'), note, 10, fetcher)
    expect(fetched.map(item => item.id)).toEqual(['s1', 's2'])
  })

  it('一条失败不影响其它条，并只记一次 debug', async () => {
    const fetcher = vi.fn(async (options: XiaohongshuSubCommentRequest) => {
      if (options.root_comment_id === 'b') throw new Error('boom')
      return respond([reply(`${options.root_comment_id}-1`)])
    })
    const result = await fetchRenderedSubReplies([top('a'), top('b'), top('c')], note, fetcher)

    expect(fetcher).toHaveBeenCalledTimes(3)
    expect([...(result?.keys() ?? [])]).toEqual(['a', 'c'])
    expect(result?.get('c')?.map(item => item.id)).toEqual(['c-1'])
    expect(loggerDebug).toHaveBeenCalledTimes(1)
    expect(loggerDebug).toHaveBeenCalledWith('[xiaohongshu] 取子评论失败（b）: Error: boom')
  })
})

describe('fetchRenderedSubReplies 分批并发', () => {
  it('12 条一级评论按 5 / 5 / 2 三批发，同时在途不超过 5', async () => {
    const pending: Array<() => void> = []
    const started: string[] = []
    let inFlight = 0
    let maxInFlight = 0
    const fetcher = vi.fn((options: XiaohongshuSubCommentRequest) => new Promise<ReturnType<typeof respond>>(resolve => {
      started.push(options.root_comment_id)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      pending.push(() => {
        inFlight -= 1
        resolve(respond([reply(`${options.root_comment_id}-r`)]))
      })
    }))
    const ids = Array.from({ length: 12 }, (_, index) => `c${index}`)
    const running = fetchRenderedSubReplies(ids.map(id => top(id)), note, fetcher)
    const releaseAll = () => pending.splice(0).forEach(release => release())

    await vi.waitFor(() => expect(started).toHaveLength(5))
    // 真等一段：第 6 条若不受批次约束，这段时间里早就发出去了
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(started).toHaveLength(5)
    releaseAll()
    await vi.waitFor(() => expect(started).toHaveLength(10))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(started).toHaveLength(10)
    releaseAll()
    await vi.waitFor(() => expect(started).toHaveLength(12))
    releaseAll()
    const result = await running

    expect(maxInFlight).toBe(5)
    expect(started).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9', 'c10', 'c11'])
    expect(result?.size).toBe(12)
  })
})

describe('buildRenderComments 合并楼中楼', () => {
  // 一级评论条数取 20、与楼中楼条数错开：两个都配 10 时，误把一级条数当楼中楼条数截也测不出来
  const rendered = (comments: XiaohongshuComment[], byCommentId: Map<string, XiaohongshuComment[]>, limit: number) =>
    buildRenderComments(comments, [], 'note-9', 20, byCommentId, limit)

  it('去掉与预览重复、与本次一级评论重复的子评论，预览在前', () => {
    const [first] = rendered(
      [top('a', { sub_comments: [reply('p1'), reply('p2')] }), top('b')],
      new Map([['a', [reply('p2'), reply('b'), reply('n1'), { user_info: {} }, reply('n2')]]]),
      10
    )

    expect(first?.sub_comments.map(item => item.id)).toEqual(['p1', 'p2', 'n1', 'n2'])
  })

  it('预览 2 + 接口 10（重 1 条）、配 10 条时只画 10 条', () => {
    const fetched = ['p2', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9'].map(reply)
    const [first] = rendered(
      [top('a', { sub_comments: [reply('p1'), reply('p2')] })],
      new Map([['a', fetched]]),
      10
    )

    expect(first?.sub_comments.map(item => item.id)).toEqual(['p1', 'p2', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'])
  })

  it('没取到楼中楼的一级评论照旧只画预览前 3 条', () => {
    const preview = ['p1', 'p2', 'p3', 'p4'].map(reply)
    const withoutFetch = buildRenderComments([top('a', { sub_comments: preview })], [], 'note-9', 10)
    const [unregistered] = rendered([top('a', { sub_comments: preview })], new Map(), 10)

    expect(withoutFetch[0]?.sub_comments.map(item => item.id)).toEqual(['p1', 'p2', 'p3'])
    expect(unregistered?.sub_comments.map(item => item.id)).toEqual(['p1', 'p2', 'p3'])
  })

  it('楼中楼条数配 0 / 1 时预览也截到配置值，负数按 0', () => {
    const preview = ['p1', 'p2', 'p3'].map(reply)
    const withLimit = (subCommentLimit: number) =>
      buildRenderComments([top('a', { sub_comments: preview })], [], 'note-9', 10, undefined, subCommentLimit)[0]?.sub_comments.map(item => item.id)

    expect(withLimit(0)).toEqual([])
    expect(withLimit(1)).toEqual(['p1'])
    expect(withLimit(2)).toEqual(['p1', 'p2'])
    expect(withLimit(-1)).toEqual([])
  })

  it('target_comment 规整后透传给模板，没有时为 undefined', () => {
    const [first] = rendered(
      [top('a')],
      new Map([['a', [
        { ...reply('n1'), target_comment: { id: 't1', user_info: { user_id: 'uid-1', nickname: '王五', image: 'https://img/1' } } },
        reply('n2')
      ]]]),
      10
    )

    expect(first?.sub_comments[0]?.target_comment).toStrictEqual({
      id: 't1',
      user_info: { user_id: 'uid-1', nickname: '王五', image: 'https://img/1', xsec_token: '' }
    })
    expect(first?.sub_comments[1]?.target_comment).toBeUndefined()
  })
})
