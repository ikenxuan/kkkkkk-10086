import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { RichTextDocument, RichTextEmojiDefinition } from '@kkk/richtext'
import { trackedEmojiTable } from '../helpers/comment-emoji'

/**
 * 抖音评论富文本扫描器的现状快照（内核合并前的安全网）。
 *
 * `buildDouyinRichText` 没导出，只能经 `douyinComments` 观测 —— 这是刻意的：要钉的是
 * 公开接口上看得见的行为，而不是即将被重塑的内部形状。
 *
 * 每条用例都按「这份实现现在实际产出什么」写。其中两条钉的是坏行为
 * （surrogate pair 被 token 边界切成两半、正文为 undefined 时抛 TypeError），
 * 重构不许顺手改掉它们 —— 要改得单独立项。
 */
const hostLogger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn()
}
vi.stubGlobal('logger', hostLogger)

const fetchUserProfileMock = vi.hoisted(() => vi.fn())
const fetchCommentRepliesMock = vi.hoisted(() => vi.fn())

vi.mock('../../src/module/utils/config/Config', () => ({ default: { douyin: { subCommentLimit: 3 }, cookies: { douyin: '' } } }))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class Networks {
    getHeaders = vi.fn()
    request = vi.fn()
  }
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  buildAmagiRequestConfig: () => ({}),
  douyinFetcher: {
    fetchUserProfile: fetchUserProfileMock,
    fetchCommentReplies: fetchCommentRepliesMock
  }
}))

vi.mock('heic-convert', () => ({ default: vi.fn(async () => Buffer.from('jpeg-bytes')) }))

const { douyinComments } = await import('../../src/module/platform/douyin/parse/comments')
const { currentRiskChallengeHandler, runWithRiskChallengeHandler } = await import('../../src/module/utils/amagi/soft-error')
const {
  createEmojiNode,
  createLineBreakNode,
  createMentionNode,
  createSearchKeywordNode,
  createTextNode,
  setUnicodeEmojiSrcResolver
} = await import('../../src/richtext/parse/index')

const emojiTable: RichTextEmojiDefinition[] = [
  { name: '[大笑]', url: 'https://example.com/laugh.png' },
  { name: '[哭]', url: 'https://example.com/cry.png' }
]

/** 按 sec_uid 发昵称；没登记的一律抛，走「该 @ 按纯文本渲染」那条路 */
const profiles = (table: Record<string, string>): void => {
  fetchUserProfileMock.mockImplementation(async ({ sec_uid: secUid }: { sec_uid: string }) => {
    const nickname = table[secUid]
    if (nickname === undefined) throw new Error(`no profile for ${secUid}`)
    return { data: { user: { nickname, sec_uid: secUid } } }
  })
}

interface ParseOptions {
  emoji?: RichTextEmojiDefinition[]
  /** 故意收成宽类型：过滤器的用例要塞 start 是字符串这类非法形状 */
  textExtra?: Array<Record<string, unknown>>
}

/** 跑一条评论取回它的正文富文本。不给 cid / aweme_id，子评论那条路会当场返回 [] */
const parse = async (text: string, options: ParseOptions = {}): Promise<RichTextDocument> => {
  const result = await douyinComments({
    data: {
      comments: [{
        user: { nickname: '甲' },
        text,
        create_time: 1,
        digg_count: 1,
        text_extra: options.textExtra
      }]
    }
  } as never, options.emoji ?? [])

  return result.CommentsData[0].text
}

/** 节点类型序列，断言切分结构时比整条对象好读 */
const types = (doc: RichTextDocument): string[] => doc.nodes.map(node => node.type)

beforeEach(() => {
  fetchUserProfileMock.mockReset()
  fetchCommentRepliesMock.mockReset()
  fetchCommentRepliesMock.mockResolvedValue({ data: { comments: null } })
  hostLogger.warn.mockClear()
  // 图源解析器是模块级状态，逐个用例清掉，免得注册它的那条用例漏进后面
  setUnicodeEmojiSrcResolver(null)
})

describe('抖音评论富文本 - 换行', () => {
  it('单独的 \\r 也切出换行节点', async () => {
    const doc = await parse('a\rb')

    expect(doc.nodes).toEqual([createTextNode('a'), createLineBreakNode(), createTextNode('b')])
  })

  it('\\r\\n 只产生一个换行节点', async () => {
    const doc = await parse('a\r\nb')

    expect(doc.nodes).toEqual([createTextNode('a'), createLineBreakNode(), createTextNode('b')])
  })

  it('\\n\\r 产生两个换行节点 —— 只有 \\r\\n 这一种顺序被合并', async () => {
    const doc = await parse('a\n\rb')

    expect(types(doc)).toEqual(['text', 'lineBreak', 'lineBreak', 'text'])
  })

  it('连续换行不被折叠，三个 \\n 就是三个节点', async () => {
    const doc = await parse('\n\n\n')

    expect(doc.nodes).toEqual([createLineBreakNode(), createLineBreakNode(), createLineBreakNode()])
  })

  it('正文首尾的换行都保留成节点，不被 trim', async () => {
    const doc = await parse('\n中\n')

    expect(doc.nodes).toEqual([createLineBreakNode(), createTextNode('中'), createLineBreakNode()])
  })
})

describe('抖音评论富文本 - 游标必须前进', () => {
  it('name 为空串的表情被过滤掉 —— 留下它会让 startsWith 每轮命中且零前进', async () => {
    const doc = await parse('abc', { emoji: [{ name: '', url: 'https://example.com/x.png' }] })

    expect(doc.nodes).toEqual([createTextNode('abc')])
  })

  it('url 为空串的表情被过滤掉，表情名按纯文本渲染', async () => {
    const doc = await parse('看[大笑]', { emoji: [{ name: '[大笑]', url: '' }] })

    expect(doc.nodes).toEqual([createTextNode('看[大笑]')])
  })

  it('start 等于 end 的搜索词被过滤掉，不会凭空插出一个搜索词节点', async () => {
    const doc = await parse('abc', {
      textExtra: [{ start: 1, end: 1, search_text: 'b', search_query_id: 'q' }]
    })

    expect(doc.nodes).toEqual([createTextNode('abc')])
  })

  it('start 是字符串的搜索词被过滤掉，正文原样', async () => {
    const doc = await parse('abc', {
      textExtra: [{ start: '0', end: 3, search_text: 'abc', search_query_id: 'q' }]
    })

    expect(doc.nodes).toEqual([createTextNode('abc')])
  })

  it('end 超出正文长度的搜索词被过滤掉', async () => {
    const doc = await parse('abc', {
      textExtra: [{ start: 0, end: 99, search_text: 'abc', search_query_id: 'q' }]
    })

    expect(doc.nodes).toEqual([createTextNode('abc')])
  })
})

describe('抖音评论富文本 - 相邻 token', () => {
  it('两个紧挨的 @ 各自成节点，中间不吞字', async () => {
    profiles({ s1: '甲', s2: '乙' })
    const doc = await parse('@甲@乙', { textExtra: [{ sec_uid: 's1' }, { sec_uid: 's2' }] })

    expect(doc.nodes).toEqual([
      createMentionNode('@甲', 's1'),
      createMentionNode('@乙', 's2')
    ])
  })

  it('两个紧挨的表情各自成节点', async () => {
    const doc = await parse('[大笑][哭]', { emoji: emojiTable })

    expect(doc.nodes).toEqual([
      createEmojiNode('[大笑]', 'https://example.com/laugh.png'),
      createEmojiNode('[哭]', 'https://example.com/cry.png')
    ])
  })

  it('@ 紧跟表情、表情紧跟 @ 都不互相吞', async () => {
    profiles({ s1: '甲' })
    const extra = { textExtra: [{ sec_uid: 's1' }], emoji: emojiTable }

    expect(types(await parse('@甲[大笑]', extra))).toEqual(['mention', 'emoji'])
    expect(types(await parse('[大笑]@甲', extra))).toEqual(['emoji', 'mention'])
  })

  it('表情紧跟换行、换行紧跟表情都不互相吞', async () => {
    const doc = await parse('[大笑]\n[哭]', { emoji: emojiTable })

    expect(types(doc)).toEqual(['emoji', 'lineBreak', 'emoji'])
  })

  it('两个紧挨的搜索词各自成节点', async () => {
    const doc = await parse('abcd', {
      textExtra: [
        { start: 0, end: 2, search_text: 'ab' },
        { start: 2, end: 4, search_text: 'cd' }
      ]
    })

    expect(doc.nodes).toEqual([
      createSearchKeywordNode('ab', ''),
      createSearchKeywordNode('cd', '')
    ])
  })
})

describe('抖音评论富文本 - 前缀冲突按长度降序', () => {
  it('@甲 是 @甲乙 的前缀时，长的先匹配，不会把长昵称截成两半', async () => {
    profiles({ s1: '甲', s2: '甲乙' })
    const doc = await parse('@甲乙在', { textExtra: [{ sec_uid: 's1' }, { sec_uid: 's2' }] })

    expect(doc.nodes).toEqual([createMentionNode('@甲乙', 's2'), createTextNode('在')])
  })

  it('textExtra 顺序颠倒结论不变 —— 排序不靠输入顺序', async () => {
    profiles({ s1: '甲', s2: '甲乙' })
    const doc = await parse('@甲乙在', { textExtra: [{ sec_uid: 's2' }, { sec_uid: 's1' }] })

    expect(doc.nodes).toEqual([createMentionNode('@甲乙', 's2'), createTextNode('在')])
  })

  it('只认得短昵称时照样命中更长词的前缀 —— 文本型匹配不看词边界', async () => {
    profiles({ s1: '甲' })
    const doc = await parse('@甲乙在', { textExtra: [{ sec_uid: 's1' }] })

    expect(doc.nodes).toEqual([createMentionNode('@甲', 's1'), createTextNode('乙在')])
  })

  it('[大] 与 [大笑] 不构成前缀，表格里有 [大] 也不影响 [大笑]，顺序打乱亦然', async () => {
    const table = [{ name: '[大]', url: 'https://example.com/big.png' }, ...emojiTable]
    const expected = [
      createEmojiNode('[大笑]', 'https://example.com/laugh.png'),
      createEmojiNode('[大]', 'https://example.com/big.png')
    ]

    expect((await parse('[大笑][大]', { emoji: table })).nodes).toEqual(expected)
    expect((await parse('[大笑][大]', { emoji: [...table].reverse() })).nodes).toEqual(expected)
  })

  it('表情表里没有的名字按纯文本渲染', async () => {
    const doc = await parse('前[不存在]后', { emoji: emojiTable })

    expect(doc.nodes).toEqual([createTextNode('前[不存在]后')])
  })

  /**
   * 真前缀对必须是无括号的：`[大]` 与 `[大笑]` 第二个字就分叉，谁在前结论都一样，
   * 证不出降序排序。无括号名在快手是现实形状（表情表里有 `奥特曼`）。
   */
  it('无括号表情名存在真前缀时，长的先匹配', async () => {
    const nested: RichTextEmojiDefinition[] = [
      { name: '奥特', url: 'https://example.com/short.png' },
      { name: '奥特曼', url: 'https://example.com/long.png' }
    ]

    expect((await parse('奥特曼来了', { emoji: nested })).nodes).toEqual([
      createEmojiNode('奥特曼', 'https://example.com/long.png'),
      createTextNode('来了')
    ])

    // 表格顺序反过来再跑一遍，排序不靠输入顺序
    expect((await parse('奥特曼来了', { emoji: [...nested].reverse() })).nodes).toEqual([
      createEmojiNode('奥特曼', 'https://example.com/long.png'),
      createTextNode('来了')
    ])
  })
})

describe('抖音评论富文本 - 四字节 emoji', () => {
  it('没注册图源解析器时，4 字节 emoji 原样留在文本节点里', async () => {
    const doc = await parse('a\u{1F600}b')

    expect(doc.nodes).toEqual([createTextNode('a\u{1F600}b')])
  })

  it('逐码元累积不会切坏代理对 —— 注册解析器后仍能整段命中 emoji', async () => {
    setUnicodeEmojiSrcResolver(filename => `https://cdn.example.com/${filename}.png`)
    const doc = await parse('a\u{1F600}b')

    expect(doc.nodes).toEqual([
      createTextNode('a'),
      createEmojiNode('\u{1F600}', 'https://cdn.example.com/1f600.png', { scale: 0.8 }),
      createTextNode('b')
    ])
  })

  /**
   * 钉的是坏行为：搜索词范围按码元给，边界落在代理对中间就把它劈成两半 ——
   * 搜索词节点尾部留一个孤立高位代理，文本节点头部留一个孤立低位代理。
   * 重构不许顺手改掉它，要改得单独立项。
   */
  it('搜索词边界落在代理对中间时，代理对被劈成两半', async () => {
    const doc = await parse('a\u{1F600}b', {
      textExtra: [{ start: 0, end: 2, search_text: 'a\uD83D' }]
    })

    expect(doc.nodes).toEqual([
      createSearchKeywordNode('a\uD83D', ''),
      createTextNode('\uDE00b')
    ])
  })
})

describe('抖音评论富文本 - 搜索词范围', () => {
  it('范围重叠时后一条被单调游标丢掉，不会重复渲染', async () => {
    const doc = await parse('abcde', {
      textExtra: [
        { start: 0, end: 3, search_text: 'abc', search_query_id: 'q1' },
        { start: 1, end: 4, search_text: 'bcd', search_query_id: 'q2' }
      ]
    })

    expect(doc.nodes).toEqual([createSearchKeywordNode('abc', 'q1'), createTextNode('de')])
  })

  it('同一 start 上长的先用 —— 排序第二键是长度降序', async () => {
    const doc = await parse('abcde', {
      textExtra: [
        { start: 0, end: 2, search_text: 'ab', search_query_id: 'short' },
        { start: 0, end: 4, search_text: 'abcd', search_query_id: 'long' }
      ]
    })

    expect(doc.nodes).toEqual([createSearchKeywordNode('abcd', 'long'), createTextNode('e')])
  })

  it('textExtra 乱序给也按 start 升序扫', async () => {
    const doc = await parse('abcd', {
      textExtra: [
        { start: 2, end: 4, search_text: 'cd', search_query_id: 'q2' },
        { start: 0, end: 2, search_text: 'ab', search_query_id: 'q1' }
      ]
    })

    expect(doc.nodes).toEqual([
      createSearchKeywordNode('ab', 'q1'),
      createSearchKeywordNode('cd', 'q2')
    ])
  })

  it('范围内原文与 search_text 不一致的整条丢掉', async () => {
    const doc = await parse('abcde', {
      textExtra: [{ start: 0, end: 3, search_text: 'xyz', search_query_id: 'q' }]
    })

    expect(doc.nodes).toEqual([createTextNode('abcde')])
  })
})

describe('抖音评论富文本 - search_text 透传与扫描是两套过滤器', () => {
  /** 扫描器丢掉的条目仍会出现在透传字段里，两个过滤器互不参照 */
  it('范围不符被扫描器丢掉，search_text 照样透传给模板', async () => {
    const result = await douyinComments({
      data: {
        comments: [{
          user: { nickname: '甲' },
          text: 'abcde',
          create_time: 1,
          digg_count: 1,
          text_extra: [{ start: 0, end: 3, search_text: 'xyz', search_query_id: 'q' }]
        }]
      }
    } as never, [])

    expect(result.CommentsData[0].text.nodes).toEqual([createTextNode('abcde')])
    expect(result.CommentsData[0].search_text).toEqual([{ search_text: 'xyz', search_query_id: 'q' }])
  })

  it('缺 search_query_id 时透传成空串，节点侧也是空串', async () => {
    const result = await douyinComments({
      data: {
        comments: [{
          user: { nickname: '甲' },
          text: 'ab',
          create_time: 1,
          digg_count: 1,
          text_extra: [{ start: 0, end: 2, search_text: 'ab' }]
        }]
      }
    } as never, [])

    expect(result.CommentsData[0].text.nodes).toEqual([createSearchKeywordNode('ab', '')])
    expect(result.CommentsData[0].search_text).toEqual([{ search_text: 'ab', search_query_id: '' }])
  })
})

describe('抖音评论富文本 - 同一位置的优先级', () => {
  it('搜索词盖住 @ 时搜索词胜出，@ 一个节点都不出', async () => {
    profiles({ s1: '甲' })
    const doc = await parse('@甲乙', {
      textExtra: [{ sec_uid: 's1' }, { start: 0, end: 2, search_text: '@甲' }]
    })

    expect(doc.nodes).toEqual([createSearchKeywordNode('@甲', ''), createTextNode('乙')])
  })

  it('搜索词盖住表情时搜索词胜出', async () => {
    const doc = await parse('[大笑]', {
      emoji: emojiTable,
      textExtra: [{ start: 0, end: 4, search_text: '[大笑]' }]
    })

    expect(doc.nodes).toEqual([createSearchKeywordNode('[大笑]', '')])
  })

  it('@ 落在搜索词范围中间时被整段搜索词吞掉', async () => {
    profiles({ s1: '甲' })
    const doc = await parse('看@甲吧', {
      textExtra: [{ sec_uid: 's1' }, { start: 0, end: 4, search_text: '看@甲吧' }]
    })

    expect(doc.nodes).toEqual([createSearchKeywordNode('看@甲吧', '')])
  })

  it('从 @ 中间起头的搜索词被 @ 吞掉 —— 单调游标已越过它的 start', async () => {
    profiles({ s1: '甲乙' })
    const doc = await parse('@甲乙', {
      textExtra: [{ sec_uid: 's1' }, { start: 1, end: 2, search_text: '甲' }]
    })

    expect(doc.nodes).toEqual([createMentionNode('@甲乙', 's1')])
  })

  it('@昵称 落在表情名内部时整段出表情 —— 表情起点更早', async () => {
    profiles({ s1: '甲' })
    const doc = await parse('[喊@甲]', {
      emoji: [{ name: '[喊@甲]', url: 'https://example.com/call.png' }],
      textExtra: [{ sec_uid: 's1' }]
    })

    expect(doc.nodes).toEqual([createEmojiNode('[喊@甲]', 'https://example.com/call.png')])
  })

  /** 两者同位置相撞只能靠「表情名正好等于 @昵称」来构造，这是唯一能观测到 @ > 表情的输入 */
  it('表情名与 @昵称 完全相同时 @ 胜出', async () => {
    profiles({ s1: '甲' })
    const doc = await parse('@甲', {
      emoji: [{ name: '@甲', url: 'https://example.com/at.png' }],
      textExtra: [{ sec_uid: 's1' }]
    })

    expect(doc.nodes).toEqual([createMentionNode('@甲', 's1')])
  })

  /**
   * 换行分支排在 @ 之前，但两者永远不可能在同一下标相撞（@ 要求 `@`、换行要求 `\r`/`\n`），
   * 所以这个顺序经公开接口观测不到。能观测到的是下面这条：昵称内部的 `\r` 被吞进 @ 文本。
   */
  it('昵称内部的 \\r 被吞进 @ 节点，不切成换行', async () => {
    profiles({ s1: '甲\r乙' })
    const doc = await parse('@甲\r乙丙', { textExtra: [{ sec_uid: 's1' }] })

    expect(doc.nodes).toEqual([createMentionNode('@甲\r乙', 's1'), createTextNode('丙')])
  })
})

describe('抖音评论富文本 - @ 的前置条件', () => {
  it('重复 sec_uid 只查一次接口', async () => {
    profiles({ s1: '甲' })
    const doc = await parse('@甲和@甲', { textExtra: [{ sec_uid: 's1' }, { sec_uid: 's1' }] })

    expect(fetchUserProfileMock).toHaveBeenCalledTimes(1)
    expect(types(doc)).toEqual(['mention', 'text', 'mention'])
  })

  it('接口回的 sec_uid 与请求的不一致时整条弃用，按纯文本渲染', async () => {
    fetchUserProfileMock.mockResolvedValue({ data: { user: { nickname: '甲', sec_uid: 'other' } } })
    const doc = await parse('@甲在', { textExtra: [{ sec_uid: 's1' }] })

    expect(doc.nodes).toEqual([createTextNode('@甲在')])
    expect(hostLogger.warn).not.toHaveBeenCalled()
  })

  it('昵称 trim 后为空时弃用，不会生成 @ 空节点', async () => {
    fetchUserProfileMock.mockResolvedValue({ data: { user: { nickname: '   ', sec_uid: 's1' } } })
    const doc = await parse('@在', { textExtra: [{ sec_uid: 's1' }] })

    expect(doc.nodes).toEqual([createTextNode('@在')])
  })

  it('查用户信息抛错时按纯文本渲染并留一条 warn', async () => {
    fetchUserProfileMock.mockRejectedValue(new Error('boom'))
    const doc = await parse('@甲在', { textExtra: [{ sec_uid: 's1' }] })

    expect(doc.nodes).toEqual([createTextNode('@甲在')])
    expect(hostLogger.warn).toHaveBeenCalledTimes(1)
  })

  it('正文里没有 @ 也照样查接口 —— sec_uid 来自 textExtra 而非正文扫描', async () => {
    profiles({ s1: '甲' })
    const doc = await parse('没有艾特', { textExtra: [{ sec_uid: 's1' }] })

    expect(fetchUserProfileMock).toHaveBeenCalledTimes(1)
    expect(doc.nodes).toEqual([createTextNode('没有艾特')])
  })

  it('查 @ 昵称不走风控验证：外层装了处理器，取数时读到的也是 undefined', async () => {
    let seen: unknown = 'not-run'
    fetchUserProfileMock.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: { user: { nickname: '甲', sec_uid: 's1' } } }
    })

    await runWithRiskChallengeHandler(async () => true, () => parse('@甲在', { textExtra: [{ sec_uid: 's1' }] }))

    expect(seen).toBeUndefined()
  })
})

describe('抖音评论富文本 - 空与全空白', () => {
  it('空正文给出零节点文档，platform 仍是 douyin', async () => {
    const doc = await parse('')

    expect(doc).toEqual({ version: 1, platform: 'douyin', nodes: [] })
  })

  it('空正文不短路 @ 查询 —— 接口照样被调用一次', async () => {
    profiles({ s1: '甲' })
    await parse('', { textExtra: [{ sec_uid: 's1' }] })

    expect(fetchUserProfileMock).toHaveBeenCalledTimes(1)
  })

  it('全空白正文原样保留成一个文本节点，不被 trim', async () => {
    const doc = await parse('   ')

    expect(doc.nodes).toEqual([createTextNode('   ')])
  })

  it('只有一个换行时只出换行节点，不补空文本节点', async () => {
    const doc = await parse('\n')

    expect(doc.nodes).toEqual([createLineBreakNode()])
  })

  /**
   * 钉的是坏行为：正文为 undefined 时当场抛 TypeError（`text.length` 读在 undefined 上），
   * 快手侧有 `String(text || '')` 兜底，抖音侧没有。重构不许顺手加兜底，要改得单独立项。
   */
  it('正文为 undefined 时抛 TypeError', async () => {
    await expect(douyinComments({
      data: { comments: [{ user: { nickname: '甲' }, create_time: 1, digg_count: 1 }] }
    } as never, [])).rejects.toThrow(TypeError)
  })
})

describe('抖音评论富文本 - 子评论走同一套扫描', () => {
  /** 子评论只在 aweme_id 与 cid 都有时才拉，缺一个直接返回 [] */
  const parseWithReply = async (
    replyText: string,
    replyExtra?: Array<Record<string, unknown>>
  ): Promise<RichTextDocument | undefined> => {
    fetchCommentRepliesMock.mockResolvedValue({
      data: {
        comments: [{
          user: { nickname: '乙' },
          text: replyText,
          create_time: 2,
          digg_count: 0,
          text_extra: replyExtra
        }]
      }
    })

    const result = await douyinComments({
      data: {
        comments: [{
          user: { nickname: '甲' },
          text: '主',
          create_time: 1,
          digg_count: 1,
          aweme_id: 'a1',
          cid: 'c1'
        }]
      }
    } as never, emojiTable)

    return result.CommentsData[0].replyComment?.[0].text
  }

  it('同批主评论和子评论只过滤、排序一次表情表，长名优先', async () => {
    const { table, counts } = trackedEmojiTable()
    const root = { user: { nickname: '甲' }, text: '大笑', create_time: 1, digg_count: 1, aweme_id: 'a1', cid: 'c1' }
    fetchCommentRepliesMock.mockResolvedValue({ data: { comments: [{ ...root, text: '大' }] } })
    const result = await douyinComments({ data: { comments: [root] } }, table)

    expect(result.CommentsData[0].text.nodes).toEqual([createEmojiNode('大笑', 'long.png')])
    expect(result.CommentsData[0].replyComment?.[0].text.nodes).toEqual([createEmojiNode('大', 'short.png')])
    expect(counts).toEqual({ filters: 1, sorts: 1 })
  })

  it('子评论的换行与表情与主评论结论一致', async () => {
    const doc = await parseWithReply('abc\n[哭]')

    expect(doc?.nodes).toEqual([
      createTextNode('abc'),
      createLineBreakNode(),
      createEmojiNode('[哭]', 'https://example.com/cry.png')
    ])
  })

  it('子评论的搜索词也按范围切', async () => {
    const doc = await parseWithReply('abcd', [{ start: 0, end: 2, search_text: 'ab', search_query_id: 'q' }])

    expect(doc?.nodes).toEqual([createSearchKeywordNode('ab', 'q'), createTextNode('cd')])
  })

  it('子评论取数不走风控验证：外层装了处理器，取数时读到的也是 undefined', async () => {
    let seen: unknown = 'not-run'
    fetchCommentRepliesMock.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: { comments: null } }
    })

    await runWithRiskChallengeHandler(async () => true, () => douyinComments({
      data: { comments: [{ user: { nickname: '甲' }, text: '主', create_time: 1, digg_count: 1, aweme_id: 'a1', cid: 'c1' }] }
    } as never, emojiTable))

    expect(seen).toBeUndefined()
  })
})
