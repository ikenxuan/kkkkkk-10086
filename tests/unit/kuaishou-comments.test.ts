import { describe, expect, it } from 'vitest'
import { trackedEmojiTable } from '../helpers/comment-emoji'
import type { RawKuaishouComment } from '../../src/module/platform/kuaishou/parse/comments'

/*
  `comments()` 不再自己读配置：条数由调用点用 `kuaishouCommentLimit()` 算好传进来，
  所以这份用例里也没有 Config 替身了。键的新旧兜底（numcomment / kuaishounumcomments）
  改由 `kuaishou-action.test.ts` 在真正的闸门那一侧钉。
*/
const { default: comments, buildKuaishouRichText } = await import('../../src/module/platform/kuaishou/parse/comments')

/** 大多数用例不关心条数，给一个不会截断的值 */
const NO_TRUNCATION = 30

const emojiData = [
  { name: '[大笑]', url: 'https://example.com/laugh.png' },
  { name: '[哭]', url: 'https://example.com/cry.png' },
  // 快手表情表里确实有不带中括号的名字，老实现遇到它会把整条评论替换成一张图
  { name: '奥特曼', url: 'https://example.com/ultraman.png' }
]

/** H5 `photo/comment/list` 的响应：条目就在顶层，没有 PC GraphQL 那两层 `data.visionCommentList` */
const wrap = (rootComments: RawKuaishouComment[]) => ({ result: 1, rootComments })

describe('buildKuaishouRichText', () => {
  it('emits a rich text document instead of an HTML string', async () => {
    const doc = buildKuaishouRichText('普通文字', emojiData)

    // 模板是 renderRichTextToReact(text, ...)，字符串会在 document.nodes.map() 上抛
    expect(doc.nodes).toEqual([expect.objectContaining({ type: 'text', text: '普通文字' })])
    expect(doc.platform).toBe('kuaishou')
  })

  it('keeps each emoji pointing at its own image', async () => {
    const doc = buildKuaishouRichText('前[大笑]中[哭]后', emojiData)

    // 老实现命中一个表情就把所有 [xxx] 换成同一张图
    expect(doc.nodes.filter(node => node.type === 'emoji')).toEqual([
      expect.objectContaining({ name: '[大笑]', src: 'https://example.com/laugh.png' }),
      expect.objectContaining({ name: '[哭]', src: 'https://example.com/cry.png' })
    ])
    expect(doc.nodes.map(node => node.type)).toEqual(['text', 'emoji', 'text', 'emoji', 'text'])
  })

  it('does not swallow the whole comment when an emoji name has no brackets', async () => {
    const doc = buildKuaishouRichText('我觉得奥特曼很强', emojiData)

    // 老实现在这种情况下把 text 整体替换成 <img src="ultraman.png"/>，正文全丢
    expect(doc.nodes.map(node => node.type)).toEqual(['text', 'emoji', 'text'])
    expect(doc.nodes[0]).toMatchObject({ text: '我觉得' })
    expect(doc.nodes[2]).toMatchObject({ text: '很强' })
  })

  it('drops emoji entries without a usable url instead of emitting an empty src', async () => {
    const doc = buildKuaishouRichText('前[大笑]后', [{ name: '[大笑]', url: '' }])

    expect(doc.nodes.map(node => node.type)).toEqual(['text'])
    expect(doc.nodes[0]).toMatchObject({ text: '前[大笑]后' })
  })

  it('turns @nickname(uid) into a mention node carrying the user id', async () => {
    const doc = buildKuaishouRichText('喊一下 @某个人(998877) 看看', emojiData)

    expect(doc.nodes).toEqual([
      expect.objectContaining({ type: 'text', text: '喊一下 ' }),
      expect.objectContaining({ type: 'mention', text: '@某个人', userId: '998877' }),
      expect.objectContaining({ type: 'text', text: ' 看看' })
    ])
  })

  it('does not let one mention pattern swallow the text between two mentions', async () => {
    const doc = buildKuaishouRichText('@甲(1) 中间的正文 @乙(2)', emojiData)

    // 老正则 /(@[\S\s]+?)\(\w+\)/g 是跨行懒匹配，这里会把「中间的正文」一起吃掉
    expect(doc.nodes.filter(node => node.type === 'mention')).toHaveLength(2)
    expect(doc.nodes.some(node => node.type === 'text' && node.text.includes('中间的正文'))).toBe(true)
  })

  it('splits newlines into line break nodes', async () => {
    const doc = buildKuaishouRichText('一行\r\n二行\n三行', emojiData)

    expect(doc.nodes.map(node => node.type)).toEqual(['text', 'lineBreak', 'text', 'lineBreak', 'text'])
  })

  it('returns an empty document for missing content', async () => {
    expect(buildKuaishouRichText(undefined, emojiData).nodes).toEqual([])
  })
})

describe('kuaishou comments payload', () => {
  it('hands the template raw numbers so its own formatters still work', () => {
    const now = 1700000000000
    const result = comments(wrap([
      { comment_id: 'c-1', author_name: '一号', headurl: 'a.png', content: '甲', timestamp: now, likedCount: 23456, subCommentCount: 7 }
    ]), emojiData, NO_TRUNCATION)

    // 点赞数转成 '2.3w' 字符串会让模板里的 `count >= 10000` 恒为 false，万位换算等于被废掉
    expect(result[0].digg_count).toBe(23456)
    // 时间戳必须是毫秒数字：老实现塞 '3分钟前'，模板 `if (!timestamp)` 拦不住非空字符串，
    // 一路走到 date-fns 的 format(Invalid Date) 抛 RangeError
    expect(result[0].create_time).toBe(now)
    expect(result[0].reply_comment_total).toBe(7)
    expect(result[0].nickname).toBe('一号')
  })

  it('同批评论只过滤、排序一次表情表，长名优先', () => {
    const { table, counts } = trackedEmojiTable()
    const result = comments(wrap([{ content: '大笑' }, { content: '大' }]), table, NO_TRUNCATION)

    expect(result.map(item => item.text.nodes)).toMatchObject([
      [{ type: 'emoji', name: '大笑', src: 'long.png' }],
      [{ type: 'emoji', name: '大', src: 'short.png' }]
    ])
    expect(counts).toEqual({ filters: 1, sorts: 1 })
  })

  it('falls back to 0 when likedCount is a display string', () => {
    // H5 的 likedCount 有时是「1.2万」这种展示值，Number() 得 NaN，要落回 0 而不是把 NaN 交给模板
    const result = comments(wrap([{ comment_id: 'c-1', content: '甲', likedCount: '1.2万' }]), emojiData, NO_TRUNCATION)

    expect(result[0].digg_count).toBe(0)
  })

  it('defaults every required contract field instead of leaking undefined', () => {
    const result = comments(wrap([{}]), emojiData, NO_TRUNCATION)

    expect(result[0]).toMatchObject({
      cid: '',
      aweme_id: '',
      nickname: '',
      userimageurl: '',
      digg_count: 0,
      create_time: 0,
      reply_comment_total: 0
    })
    expect(result[0].text.nodes).toEqual([])
  })

  it('sorts by like count and truncates to the limit it is handed', () => {
    const result = comments(wrap([
      { comment_id: 'low', content: '低', likedCount: 1 },
      { comment_id: 'high', content: '高', likedCount: '999' },
      { comment_id: 'mid', content: '中', likedCount: 50 }
    ]), emojiData, 2)

    expect(result.map(item => item.cid)).toEqual(['high', 'mid'])
  })

  // 0 的语义是「不发评论图」，调用点靠它决定整条支线要不要跑；真传进来也不该切出东西
  it.each([[0], [-1]])('limit 为 %p 时一条都不留', (limit) => {
    const result = comments(wrap([
      { comment_id: 'a', content: '甲', likedCount: 2 },
      { comment_id: 'b', content: '乙', likedCount: 1 }
    ]), emojiData, limit)

    expect(result).toEqual([])
  })

  it('returns an empty list when the payload carries no comments', () => {
    expect(comments(undefined, emojiData, NO_TRUNCATION)).toEqual([])
    expect(comments(wrap([]), emojiData, NO_TRUNCATION)).toEqual([])
  })

  it('emits root comments only and leaves subCommentsMap replies out', () => {
    // 子评论在 H5 这套里按根评论 ID 分组放在 subCommentsMap，不再嵌在根评论的 subComments 里
    const result = comments({
      result: 1,
      rootComments: [{ comment_id: 'root-1', content: '根', likedCount: 3, subCommentCount: 1 }],
      subCommentsMap: {
        'root-1': { subComments: [{ comment_id: 'sub-1', content: '回复', likedCount: 100 }], pcursor: 'no_more' }
      }
    }, emojiData, NO_TRUNCATION)

    expect(result.map(item => item.cid)).toEqual(['root-1'])
    expect(result[0].reply_comment_total).toBe(1)
  })

  it('no longer reads the PC GraphQL nesting', () => {
    // 带着 v6 那两层进来说明取数侧没跟上 H5，读空比从别的位置凑数更容易被发现
    const legacy = { data: { visionCommentList: { rootComments: [{ commentId: 'c-1', content: '甲' }] } } }

    expect(comments(legacy as unknown as Parameters<typeof comments>[0], emojiData, NO_TRUNCATION)).toEqual([])
  })
})

// 以下是内核合并前的现状快照；图源解析器是模块级状态，注册它的用例在 finally 里自己注销
const {
  createEmojiNode,
  createLineBreakNode,
  createMentionNode,
  createTextNode,
  setUnicodeEmojiSrcResolver
} = await import('../../src/richtext/parse/index')

describe('快手评论富文本 - 换行', () => {
  it('单独的 \\r 也切出换行节点', () => {
    expect(buildKuaishouRichText('a\rb').nodes).toEqual([
      createTextNode('a'),
      createLineBreakNode(),
      createTextNode('b')
    ])
  })

  it('\\r\\n 只产生一个换行节点', () => {
    expect(buildKuaishouRichText('a\r\nb').nodes).toEqual([
      createTextNode('a'),
      createLineBreakNode(),
      createTextNode('b')
    ])
  })

  it('\\n\\r 产生两个换行节点 —— 只有 \\r\\n 这一种顺序被合并', () => {
    expect(buildKuaishouRichText('a\n\rb').nodes.map(node => node.type))
      .toEqual(['text', 'lineBreak', 'lineBreak', 'text'])
  })

  it('连续换行不被折叠，三个 \\n 就是三个节点', () => {
    expect(buildKuaishouRichText('\n\n\n').nodes)
      .toEqual([createLineBreakNode(), createLineBreakNode(), createLineBreakNode()])
  })

  it('正文首尾的换行都保留成节点，不被 trim', () => {
    expect(buildKuaishouRichText('\n中\n').nodes)
      .toEqual([createLineBreakNode(), createTextNode('中'), createLineBreakNode()])
  })
})

describe('快手评论富文本 - @ 的边界', () => {
  it('@ 嵌在正文中间时前后文本各成节点，(用户ID) 不出现在任何文本节点里', () => {
    const doc = buildKuaishouRichText('你好@张三(12345)再见')

    expect(doc.nodes).toEqual([
      createTextNode('你好'),
      createMentionNode('@张三', '12345'),
      createTextNode('再见')
    ])
    // 前进长度是整段 `@昵称(用户ID)`，节点文本只有 `@昵称` —— 括号那段原文消失在输出里
    expect(doc.nodes.some(node => node.type === 'text' && node.text.includes('12345'))).toBe(false)
  })

  it('没有昵称的 @(123) 不成 @，整段按纯文本渲染', () => {
    expect(buildKuaishouRichText('@(123)').nodes).toEqual([createTextNode('@(123)')])
  })

  it('昵称 trim 后为空的 @  (123) 被丢掉，整段按纯文本渲染', () => {
    expect(buildKuaishouRichText('@  (123)').nodes).toEqual([createTextNode('@  (123)')])
  })

  it('昵称两侧空白被 trim 掉，括号前的空格不进 @ 文本', () => {
    expect(buildKuaishouRichText('@ 张三 (1)').nodes).toEqual([createMentionNode('@张三', '1')])
  })

  it('括号里是非 ASCII 时不成 @ —— \\w 只认 [A-Za-z0-9_]', () => {
    expect(buildKuaishouRichText('@甲(用户)').nodes).toEqual([createTextNode('@甲(用户)')])
  })

  it('昵称不能跨 \\n，跨了就不成 @', () => {
    expect(buildKuaishouRichText('@甲\n乙(1)').nodes).toEqual([
      createTextNode('@甲'),
      createLineBreakNode(),
      createTextNode('乙(1)')
    ])
  })

  it('昵称里的 \\r 不被排除，整段吞进 @ 文本而不切换行', () => {
    expect(buildKuaishouRichText('@甲\r乙(1)').nodes).toEqual([createMentionNode('@甲\r乙', '1')])
  })

  it('同一个 @ 出现两次只有带括号的那次成 @', () => {
    expect(buildKuaishouRichText('@甲(1)和@甲').nodes).toEqual([
      createMentionNode('@甲', '1'),
      createTextNode('和@甲')
    ])
  })

  it('两个紧挨的 @ 各自成节点', () => {
    expect(buildKuaishouRichText('@甲(1)@乙(2)').nodes).toEqual([
      createMentionNode('@甲', '1'),
      createMentionNode('@乙', '2')
    ])
  })

  it('前一个 @ 没括号时被后一个吞成同一段昵称', () => {
    expect(buildKuaishouRichText('@甲@乙(2)').nodes).toEqual([createMentionNode('@甲@乙', '2')])
  })
})

describe('快手评论富文本 - 表情匹配', () => {
  /**
   * 真前缀对必须是无括号的：`[大]` 与 `[大笑]` 第二个字就分叉，谁在前结论都一样，
   * 证不出降序排序。正反两种表格顺序都要长的胜出，才说明靠的是排序而不是输入顺序。
   */
  it('无括号表情名存在真前缀时长的先匹配，与表格顺序无关', () => {
    const nested = [
      { name: '奥特', url: 'https://example.com/short.png' },
      { name: '奥特曼', url: 'https://example.com/long.png' }
    ]
    const expected = [createEmojiNode('奥特曼', 'https://example.com/long.png'), createTextNode('来了')]

    expect(buildKuaishouRichText('奥特曼来了', nested).nodes).toEqual(expected)
    expect(buildKuaishouRichText('奥特曼来了', [...nested].reverse()).nodes).toEqual(expected)
  })

  it('[大] 与 [大笑] 不构成前缀，表格里有 [大] 也不影响 [大笑]', () => {
    const table = [{ name: '[大]', url: 'https://example.com/big.png' }, ...emojiData]

    expect(buildKuaishouRichText('[大笑][大]', table).nodes).toEqual([
      createEmojiNode('[大笑]', 'https://example.com/laugh.png'),
      createEmojiNode('[大]', 'https://example.com/big.png')
    ])
  })

  it('表情表里没有的名字按纯文本渲染', () => {
    expect(buildKuaishouRichText('前[不存在]后', emojiData).nodes).toEqual([createTextNode('前[不存在]后')])
  })

  it('两个紧挨的表情各自成节点', () => {
    expect(buildKuaishouRichText('[大笑][哭]', emojiData).nodes).toEqual([
      createEmojiNode('[大笑]', 'https://example.com/laugh.png'),
      createEmojiNode('[哭]', 'https://example.com/cry.png')
    ])
  })

  it('@ 紧跟表情、表情紧跟 @ 都不互相吞', () => {
    expect(buildKuaishouRichText('@甲(1)[大笑]', emojiData).nodes.map(node => node.type)).toEqual(['mention', 'emoji'])
    expect(buildKuaishouRichText('[大笑]@甲(1)', emojiData).nodes.map(node => node.type)).toEqual(['emoji', 'mention'])
  })

  it('表情紧跟换行、换行紧跟表情都不互相吞', () => {
    expect(buildKuaishouRichText('[大笑]\n[哭]', emojiData).nodes.map(node => node.type))
      .toEqual(['emoji', 'lineBreak', 'emoji'])
  })

  /**
   * 构造型输入：表情名只写一个孤立高位代理，命中后 `index += 1` 正好停在代理对中间。
   * 钉的是坏行为 —— 代理对被劈成两半，后半个孤立低位代理留在文本节点里。
   * 真实表情表不会有这种名字，但重构后若改成按码位推进，这条会变色。
   */
  it('表情名只有半个代理对时，代理对被劈开', () => {
    const doc = buildKuaishouRichText('a\u{1F600}b', [{ name: '\uD83D', url: 'https://example.com/half.png' }])

    expect(doc.nodes).toEqual([
      createTextNode('a'),
      createEmojiNode('\uD83D', 'https://example.com/half.png'),
      createTextNode('\uDE00b')
    ])
  })

  /** 两者同位置相撞只能靠「表情名正好以 @昵称 开头」来构造，这是唯一能观测到 @ > 表情的输入 */
  it('表情名与 @昵称 相撞时带括号的 @ 胜出，不带括号才轮到表情', () => {
    const table = [{ name: '@甲', url: 'https://example.com/at.png' }]

    expect(buildKuaishouRichText('@甲(1)', table).nodes).toEqual([createMentionNode('@甲', '1')])
    expect(buildKuaishouRichText('@甲', table).nodes).toEqual([createEmojiNode('@甲', 'https://example.com/at.png')])
  })
})

describe('快手评论富文本 - 四字节 emoji', () => {
  it('没注册图源解析器时，4 字节 emoji 原样留在文本节点里', () => {
    expect(buildKuaishouRichText('a\u{1F600}b').nodes).toEqual([createTextNode('a\u{1F600}b')])
  })

  it('逐码元累积不会切坏代理对 —— 注册解析器后仍能整段命中 emoji', () => {
    setUnicodeEmojiSrcResolver(filename => `https://cdn.example.com/${filename}.png`)
    try {
      expect(buildKuaishouRichText('a\u{1F600}b').nodes).toEqual([
        createTextNode('a'),
        createEmojiNode('\u{1F600}', 'https://cdn.example.com/1f600.png', { scale: 0.8 }),
        createTextNode('b')
      ])
    } finally {
      setUnicodeEmojiSrcResolver(null)
    }
  })

  it('昵称里的 4 字节 emoji 留在 @ 节点里，解析器只切文本节点', () => {
    setUnicodeEmojiSrcResolver(filename => `https://cdn.example.com/${filename}.png`)
    try {
      expect(buildKuaishouRichText('@甲\u{1F600}(1)').nodes).toEqual([createMentionNode('@甲\u{1F600}', '1')])
    } finally {
      setUnicodeEmojiSrcResolver(null)
    }
  })
})

describe('快手评论富文本 - 空与全空白', () => {
  it('空字符串给出零节点文档，platform 仍是 kuaishou', () => {
    expect(buildKuaishouRichText('')).toEqual({ version: 1, platform: 'kuaishou', nodes: [] })
  })

  it('全空白正文原样保留成一个文本节点，不被 trim', () => {
    expect(buildKuaishouRichText('   ').nodes).toEqual([createTextNode('   ')])
  })

  it('只有一个换行时只出换行节点，不补空文本节点', () => {
    expect(buildKuaishouRichText('\n').nodes).toEqual([createLineBreakNode()])
  })
})

// 内核直测：下面这些行为没有任何真实平台 matcher 能触发（consumed <= 0、空 matcher 数组），只能在这一层钉
const { matchRichTextLineBreak, scanRichText } = await import('../../src/richtext/parse/index')

type Matcher = Parameters<typeof scanRichText>[1][number]

describe('scanRichText 内核', () => {
  it('consumed <= 0 的命中不被采用，让位给后面的 matcher', () => {
    let calls = 0
    // 预算耗尽后改返回 null：防线一旦去掉，这条以节点和调用次数双双不符报红，而不是把 vitest worker 挂死
    const zeroWidth: Matcher = () => {
      calls += 1
      if (calls > 50) return null
      return { consumed: 0, node: createMentionNode('@零宽', 'x') }
    }
    const upper: Matcher = (text, index) => {
      if (text[index] !== 'B') return null
      return { consumed: 1, node: createEmojiNode('B', 'https://example.com/b.png') }
    }

    expect(scanRichText('aBc', [zeroWidth, upper])).toEqual([
      createTextNode('a'),
      createEmojiNode('B', 'https://example.com/b.png'),
      createTextNode('c')
    ])
    expect(calls).toBe(3)
  })

  it('matchRichTextLineBreak 合并 \\r\\n，\\n\\r 仍是两个换行节点', () => {
    expect(scanRichText('a\r\nb', [matchRichTextLineBreak])).toEqual([
      createTextNode('a'),
      createLineBreakNode(),
      createTextNode('b')
    ])
    expect(scanRichText('a\n\rb', [matchRichTextLineBreak]).map(node => node.type))
      .toEqual(['text', 'lineBreak', 'lineBreak', 'text'])
  })

  it('同一下标上数组靠前的 matcher 胜出，与命中长度无关', () => {
    const shortMention: Matcher = (text, index) => {
      if (!text.startsWith('@甲', index)) return null
      return { consumed: 2, node: createMentionNode('@甲', '1') }
    }
    const longMention: Matcher = (text, index) => {
      if (!text.startsWith('@甲乙', index)) return null
      return { consumed: 3, node: createMentionNode('@甲乙', '2') }
    }

    expect(scanRichText('@甲乙', [shortMention, longMention]))
      .toEqual([createMentionNode('@甲', '1'), createTextNode('乙')])
    expect(scanRichText('@甲乙', [longMention, shortMention]))
      .toEqual([createMentionNode('@甲乙', '2')])
  })

  it('consumed 大于节点文本长度时，被跳过的原文不进输出', () => {
    const mention: Matcher = (text, index) => {
      if (!text.startsWith('@甲(9)', index)) return null
      return { consumed: 5, node: createMentionNode('@甲', '9') }
    }

    expect(scanRichText('前@甲(9)后', [mention]))
      .toEqual([createTextNode('前'), createMentionNode('@甲', '9'), createTextNode('后')])
  })

  it('空 matcher 数组退化成一个文本节点，空正文给出零节点', () => {
    expect(scanRichText('纯文本', [])).toEqual([createTextNode('纯文本')])
    expect(scanRichText('', [matchRichTextLineBreak])).toEqual([])
  })

  it('内核不合并相邻文本节点，归一化留给 createRichTextDocument', () => {
    const bang: Matcher = (text, index) => {
      if (text[index] !== '!') return null
      return { consumed: 1, node: createTextNode('!') }
    }

    expect(scanRichText('a!b', [bang]))
      .toEqual([createTextNode('a'), createTextNode('!'), createTextNode('b')])
  })
})
