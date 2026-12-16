import type {
  RichTextDocument,
  RichTextEmojiDefinition,
  RichTextEmojiNode,
  RichTextHashtagNode,
  RichTextLineBreakNode,
  RichTextMentionNode,
  RichTextNode,
  RichTextSearchKeywordNode,
  RichTextTextNode,
  RichTextTopicNode,
  RichTextAtNode,
  RichTextLotteryNode,
  RichTextWebLinkNode,
  RichTextOpusLinkNode,
  RichTextVoteNode,
  RichTextViewPictureNode,
  RichTextInlineStyle
// 必须保持 type-only：本目录也被 ktr 的 vite 构建拉进去，而 karin.template.ts 只配了 @kkk/richtext 没有 "@/"，type-only 会被 esbuild 整条擦掉、说明符到不了 resolver，改成值导入模板构建立刻解析失败（走别名是因为 src/ 的 lint 禁止跳出当前目录的相对导入）
} from '@/richtext/types'
import { splitUnicodeEmoji } from './unicodeEmoji'

export const createTextNode = (text: string, style?: RichTextInlineStyle): RichTextTextNode => ({
  type: 'text',
  text,
  style
})

export const createEmojiNode = (
  name: string,
  src: string,
  options: {
    scale?: number
  } = {}
): RichTextEmojiNode => ({
  type: 'emoji',
  name,
  src,
  scale: options.scale
})

export const createMentionNode = (text: string, userId?: string): RichTextMentionNode => ({
  type: 'mention',
  text,
  userId
})

export const createSearchKeywordNode = (text: string, queryId?: string): RichTextSearchKeywordNode => ({
  type: 'searchKeyword',
  text,
  queryId
})

export const createLineBreakNode = (): RichTextLineBreakNode => ({
  type: 'lineBreak'
})

export const createTopicNode = (text: string): RichTextTopicNode => ({
  type: 'topic',
  text
})

export const createAtNode = (text: string, userId?: string): RichTextAtNode => ({
  type: 'at',
  text,
  userId
})

export const createLotteryNode = (text: string): RichTextLotteryNode => ({
  type: 'lottery',
  text
})

export const createWebLinkNode = (text: string, jumpUrl: string): RichTextWebLinkNode => ({
  type: 'webLink',
  text,
  jumpUrl
})

export const createOpusLinkNode = (text: string, url: string): RichTextOpusLinkNode => ({
  type: 'opusLink',
  text,
  url
})

export const createVoteNode = (text: string): RichTextVoteNode => ({
  type: 'vote',
  text
})

export const createViewPictureNode = (text: string): RichTextViewPictureNode => ({
  type: 'viewPicture',
  text
})

// block 级节点不设构造函数：唯一生产者 bilibili/dynamicText.ts 从 HTML 树递归转换，需在一处同时决定 type 和字段，直接按对象字面量造；渲染侧按 node.type 判别，不关心谁构造的

/**
 * 创建 hashtag 节点。
 *
 * 纯文本高亮，不带任何图标。适用于抖音等平台的 #话题# 展示。
 */
export const createHashtagNode = (text: string): RichTextHashtagNode => ({
  type: 'hashtag',
  text
})

/** 扫描器在某个下标上的命中结果 */
export interface RichTextMatch {
  /** 游标前进的码元数，必须大于 0 */
  consumed: number
  /** 这次命中产出的节点 */
  node: RichTextNode
}

/**
 * 单个 token 匹配器：认领 `index` 处的一段正文，不认就返回 `null`。
 *
 * `consumed` 不必等于 `node` 的文本长度 —— 快手的 `@昵称(用户ID)` 整段跳过、
 * 节点里只留 `@昵称`，括号那段原文不进输出。
 */
export type RichTextMatcher = (text: string, index: number) => RichTextMatch | null

export const createEmojiMatcher = (emojiData: RichTextEmojiDefinition[]): RichTextMatcher => {
  // 长名优先，避免同一前缀的短名先命中。
  const emojiTokens = emojiData
    .filter(item => Boolean(item?.name) && Boolean(item?.url))
    .sort((a, b) => b.name.length - a.name.length)

  return (source, index) => {
    const emoji = emojiTokens.find(item => source.startsWith(item.name, index))
    if (!emoji) return null

    return { consumed: emoji.name.length, node: createEmojiNode(emoji.name, emoji.url) }
  }
}

/**
 * 换行 matcher。平台把它插进自己的 matcher 顺序里，CRLF 合并就只有这一处实现。
 *
 * 只有 `\r\n` 这一种顺序被合并，`\n\r` 仍是两个换行节点。
 */
export const matchRichTextLineBreak: RichTextMatcher = (text, index) => {
  const char = text[index]
  if (char !== '\r' && char !== '\n') return null

  return {
    consumed: char === '\r' && text[index + 1] === '\n' ? 2 : 1,
    node: createLineBreakNode()
  }
}

/**
 * 按 matcher 顺序逐码元扫描正文，切成富文本节点。
 *
 * `matchers` 是有序的：同一下标上多个 matcher 都能命中时，数组里靠前的胜出 ——
 * 各平台的 token 优先级就落在这个顺序上，内核不替它们排。
 * 游标只按 `consumed` 推进，不去数节点文本，于是「前进长度 ≠ 节点文本长度」的平台也能用同一套循环。
 * @param text 正文；内核不做空值兜底，要不要早退由平台侧决定
 * @param matchers 按优先级从高到低排列的 matcher
 * @returns 扫描出的节点，未被任何 matcher 认领的码元累积成文本节点
 */
export const scanRichText = (text: string, matchers: RichTextMatcher[]): RichTextNode[] => {
  const nodes: RichTextNode[] = []
  let buffer = ''
  let index = 0

  const pushBuffer = (): void => {
    if (buffer.length > 0) {
      nodes.push(createTextNode(buffer))
      buffer = ''
    }
  }

  while (index < text.length) {
    let matched: RichTextMatch | null = null

    for (const matcher of matchers) {
      const candidate = matcher(text, index)
      // consumed <= 0 一律不采用：采了游标不动，下一轮同一个 matcher 还会命中，当场死循环
      if (candidate && candidate.consumed > 0) {
        matched = candidate
        break
      }
    }

    if (matched) {
      pushBuffer()
      nodes.push(matched.node)
      index += matched.consumed
      continue
    }

    buffer += text[index]
    index += 1
  }

  pushBuffer()

  return nodes
}

/**
 * 合并相邻文本节点并丢弃空文本节点。
 *
 * 这样 core 可以按匹配过程简单 push 节点，最后统一整理，避免前端拿到碎片过多的数据。
 */
export const normalizeRichTextNodes = (nodes: RichTextNode[]): RichTextNode[] => {
  const normalized: RichTextNode[] = []

  for (const node of nodes) {
    if (node.type === 'text') {
      if (node.text.length === 0) {
        continue
      }

      const previousNode = normalized[normalized.length - 1]
      if (previousNode?.type === 'text') {
        previousNode.text += node.text
        continue
      }
    }

    normalized.push(node)
  }

  return normalized
}

/**
 * 从富文本文档中提取纯文本内容。
 *
 * lineBreak 节点映射为空字符串（不参与长度计数），图片节点被忽略。
 */
export const extractRichTextPlainText = (document: RichTextDocument): string => {
  const extractFromNode = (node: RichTextNode): string => {
    switch (node.type) {
      case 'text':
      case 'mention':
      case 'searchKeyword':
      case 'topic':
      case 'at':
      case 'lottery':
      case 'webLink':
      case 'opusLink':
      case 'vote':
      case 'viewPicture':
      case 'hashtag':
      case 'emoji':
        return 'text' in node ? ((node as any).text ?? '') : ((node as any).name ?? '')
      case 'heading':
      case 'paragraph':
      case 'blockquote':
      case 'listItem':
        return node.nodes.map(extractFromNode).join('')
      case 'list':
        return node.items.map(extractFromNode).join('')
      case 'lineBreak':
      case 'horizontalRule':
        return ''
      case 'image':
        return ''
      case 'codeBlock':
        return node.content
      case 'linkCard':
        return node.title
      default:
        return ''
    }
  }

  return document.nodes.map(extractFromNode).join('')
}

/**
 * 把单个文本节点按 emoji 序列切成文本/表情节点。
 *
 * 没注册图源解析器、或整段没有可上图的 emoji 时原样返回同一个节点引用 ——
 * 浏览器端（ktr 开发面板）走的就是这条路，不该为此多生成一层等价节点。
 * @param node 文本节点
 * @returns 切分后的节点；无需切分时是只含原节点的单元素数组
 */
const applyUnicodeEmoji = (node: RichTextNode & { type: 'text' }): RichTextNode[] => {
  const parts = splitUnicodeEmoji(node.text)
  if (parts.every(part => part.kind === 'text')) return [node]

  return parts.map(part => part.kind === 'emoji'
    ? createEmojiNode(part.sequence, part.src, { scale: 0.8 })
    : createTextNode(part.text, node.style))
}

/**
 * 创建富文本文档。
 *
 * 这里不会生成任何 HTML，只返回可序列化 JSON，适合作为 core 到 template 的数据边界。
 */
export const createRichTextDocument = (nodes: RichTextNode[], options: { platform?: string } = {}): RichTextDocument => ({
  version: 1,
  platform: options.platform,
  // 文本节点内的 Unicode emoji 图片化：宿主注册了解析器才生效，命不中图源的序列保持文本
  nodes: normalizeRichTextNodes(nodes.flatMap(node => node.type === 'text' ? applyUnicodeEmoji(node) : [node]))
})

export * from './unicodeEmoji'
export { APPLE_EMOJI_64_FILES } from './appleEmojiFiles'
