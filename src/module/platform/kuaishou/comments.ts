import {
  createEmojiNode,
  createLineBreakNode,
  createMentionNode,
  createRichTextDocument,
  createTextNode,
  type RichTextDocument,
  type RichTextNode
} from '@kkk/richtext'

/** 处理后的表情项 */
export interface KuaishouEmoji {
  name: string
  url: string
}

/** 渲染用的评论项，字段形状对齐 `kuaishou/comment` 契约 */
export interface KuaishouComment {
  id: number
  cid: string
  aweme_id: string
  nickname: string
  userimageurl: string
  text: RichTextDocument
  digg_count: number
  /** 毫秒时间戳，模板自己用 date-fns 转「x 分钟前」 */
  create_time: number
  reply_comment_total: number
}

/** 接口原样返回的评论项，字段名是 H5 REST 的 snake_case */
export interface RawKuaishouComment {
  comment_id?: string
  author_name?: string
  headurl?: string
  content?: string
  timestamp?: number
  /** 展示值，实测「1.2万」这种字符串也会出现 */
  likedCount?: string | number
  subCommentCount?: number
}

/** `subCommentsMap` 里的一组子评论，键是根评论的 `comment_id` */
export interface RawKuaishouSubCommentGroup {
  subComments?: RawKuaishouComment[]
  pcursor?: string
}

/** 评论接口响应（H5 `photo/comment/list`），条目与游标都在顶层 */
export interface RawCommentPayload {
  /** 接口状态码，`1` = 成功 */
  result: number
  /** 根评论；没有评论时是空数组 */
  rootComments: RawKuaishouComment[]
  /** 子评论按根评论 ID 分组。本函数只出根评论，留在类型里是为了标明回复串在 H5 这套里的位置 */
  subCommentsMap?: Record<string, RawKuaishouSubCommentGroup>
}

interface MentionToken {
  start: number
  end: number
  text: string
  userId: string
}

/**
 * `@昵称(用户ID)` —— 快手把被 at 的用户 ID 放在紧跟昵称的括号里。
 * 昵称不含左括号和换行，比老那版 `@[\S\s]+?\(\w+\)` 精确：那个是跨行懒匹配，
 * 一条评论里有两个 @ 时会把中间的正文一起吞掉。
 */
const KUAISHOU_MENTION_PATTERN = /@([^\n(]+)\((\w+)\)/g

const collectMentionTokens = (text: string): MentionToken[] => {
  const tokens: MentionToken[] = []
  for (const match of text.matchAll(KUAISHOU_MENTION_PATTERN)) {
    const nickname = (match[1] || '').trim()
    if (!nickname) continue
    tokens.push({
      start: match.index,
      end: match.index + match[0].length,
      text: `@${nickname}`,
      userId: match[2] || ''
    })
  }
  return tokens
}

/**
 * 评论正文 → 模板契约要的 {@link RichTextDocument}。
 *
 * 模板那边是 `renderRichTextToReact(props.text, ...)`，拿到字符串会直接在
 * `document.nodes.map()` 抛 `Cannot read properties of undefined (reading 'map')`，
 * 所以这里必须产出文档对象，不能再拼 HTML 字符串。
 *
 * 老实现是 art-template 时代留下的：把表情替换成 `<img src>`、换行换成 `<br>`、
 * @ 换成 `<span style>`，交给 React 只会被转义成可见的标签文本 —— 而且那段表情
 * 替换本身就是坏的：命中一个表情就把正文里所有 `[xxx]` 全换成同一张图，
 * 表情名不带中括号时更是把整条评论直接替换成一张图。
 */
export const buildKuaishouRichText = (
  text: string | undefined,
  emojiData: KuaishouEmoji[] = []
): RichTextDocument => {
  const raw = String(text || '')
  const nodes: RichTextNode[] = []
  const toDocument = (): RichTextDocument => createRichTextDocument(nodes, { platform: 'kuaishou' })
  if (!raw) return toDocument()

  // 长的排前面，避免 `[大笑]` 被 `[大]` 之类的短名抢先匹配
  const emojiTokens = emojiData
    .filter(item => Boolean(item?.name) && Boolean(item?.url))
    .sort((a, b) => b.name.length - a.name.length)
  const mentionTokens = collectMentionTokens(raw)

  let buffer = ''
  let index = 0
  const pushBuffer = (): void => {
    if (buffer) {
      nodes.push(createTextNode(buffer))
      buffer = ''
    }
  }

  while (index < raw.length) {
    const mention = mentionTokens.find(item => item.start === index)
    if (mention) {
      pushBuffer()
      nodes.push(createMentionNode(mention.text, mention.userId))
      index = mention.end
      continue
    }

    if (raw[index] === '\r' || raw[index] === '\n') {
      pushBuffer()
      index += raw[index] === '\r' && raw[index + 1] === '\n' ? 2 : 1
      nodes.push(createLineBreakNode())
      continue
    }

    const emoji = emojiTokens.find(item => raw.startsWith(item.name, index))
    if (emoji) {
      pushBuffer()
      nodes.push(createEmojiNode(emoji.name, emoji.url))
      index += emoji.name.length
      continue
    }

    buffer += raw[index]
    index += 1
  }

  pushBuffer()
  return toDocument()
}

/**
 * @param data 完整的评论数据
 * @param emojidata 处理过后的 emoji 列表
 * @param limit 保留几条，由调用点用 `kuaishouCommentLimit()` 算好传进来 ——
 *   取值和「要不要出评论图」的判断必须来自同一处，分头各读一次配置就会出现
 *   「面板设了 0，判断说不发、这里却切出 5 条」这种对不上的情况
 */
export default function comments (
  data: RawCommentPayload | null | undefined,
  emojidata: KuaishouEmoji[],
  limit: number
): KuaishouComment[] {
  const rootComments = data?.rootComments
  if (!Array.isArray(rootComments) || rootComments.length === 0) return []

  const jsonArray: KuaishouComment[] = rootComments
    .filter((item): item is RawKuaishouComment => Boolean(item))
    .map((item, index) => ({
      id: index + 1,
      cid: item.comment_id || '',
      aweme_id: item.comment_id || '',
      nickname: item.author_name || '',
      userimageurl: item.headurl || '',
      text: buildKuaishouRichText(item.content, emojidata),
      // H5 这条没有 PC GraphQL 独有的 realLikedCount，只剩展示用的 likedCount：解不出数字（「1.2万」这类）就沿用兜底 0，别拿字符串去喂模板的 formatKuaishouLikeCount(count: number)
      digg_count: Number(item.likedCount) || 0,
      // 快手给的是毫秒，模板 formatKuaishouCommentTime 要的也是毫秒；塞 '3分钟前' 这类文本会穿过模板的 `if (!timestamp)` 一路走到 date-fns 抛 RangeError
      create_time: Number(item.timestamp) || 0,
      reply_comment_total: item.subCommentCount || 0
    }))
    .sort((a, b) => b.digg_count - a.digg_count)

  return jsonArray.slice(0, Math.min(jsonArray.length, Math.max(0, limit)))
}
