import {
  createAtNode,
  createEmojiNode,
  createLineBreakNode,
  createLotteryNode,
  createOpusLinkNode,
  createRichTextDocument,
  createTextNode,
  createTopicNode,
  createViewPictureNode,
  createVoteNode,
  createWebLinkNode,
  type RichTextDocument,
  type RichTextInlineStyle,
  type RichTextNode
} from '@kkk/richtext'
import {
  articleImageFallbackText,
  articleTextNode,
  createBilibiliArticleDocument,
  normalizeArticleImageUrl,
  normalizeArticleLinkUrl,
  parseHtmlContentToRichText,
  pushArticleInlineNode
} from './article-html'

const urlRegex = /https?:\/\/[-\w._~:/?#[\]@!$&'()*+,;=%]+/g

/** B站表情节点，仅声明本文件读取的字段 */
export interface BilibiliRichTextEmoji {
  gif_url?: string
  icon_url?: string
  size?: number
}

/** B站富文本节点，仅声明本文件读取的字段 */
export interface BilibiliRichTextNode {
  type?: string
  text?: string
  orig_text?: string
  emoji?: BilibiliRichTextEmoji
}

/** 视频简介 desc_v2 节点，仅声明本文件读取的字段 */
export interface BilibiliDescV2Item {
  type?: number
  raw_text?: string
}

/** 弹幕条目，仅声明本文件读取的字段 */
export interface BilibiliDanmakuItem {
  content?: string
}

/** React 模板使用的用户名元数据，避免把带 HTML 的旧 username 字符串传入模板。 */
export const getUsernameMetadata = (member: {
  name?: string
  vip?: {
    status?: number
    nickname_color?: string
  }
}) => {
  const vipStatus = member.vip?.status ?? 0
  const nicknameColor = vipStatus === 1 && member.vip?.nickname_color
    ? member.vip.nickname_color
    : null

  return {
    name: member.name ?? '',
    vipStatus,
    nicknameColor
  }
}

const normalizeInputText = (text: string | undefined): string => String(text || '').replace(/<br\s*\/?>/gi, '\n')

/** 纯文本 → 富文本节点；链接节点只标类型不塞颜色，配色是模板的事（`renderRichTextToReact` 按节点类型上样式） */
const buildPlainTextNodes = (text: string | undefined): RichTextNode[] => {
  const nodes: RichTextNode[] = []
  const parts = String(text || '').split(/(\r?\n)/)

  for (const part of parts) {
    if (part === '\n' || part === '\r\n') {
      nodes.push(createLineBreakNode())
      continue
    }
    if (!part) continue

    let lastIndex = 0
    for (const match of part.matchAll(urlRegex)) {
      if (match.index > lastIndex) nodes.push(createTextNode(part.slice(lastIndex, match.index)))
      const url = match[0]
      nodes.push(createWebLinkNode(url, url))
      lastIndex = match.index + url.length
    }
    if (lastIndex < part.length) nodes.push(createTextNode(part.slice(lastIndex)))
  }

  return nodes
}

/** B 站富文本节点 → 富文本节点，按 `type` 逐类映射 */
const buildRichTextNodes = (node: BilibiliRichTextNode | undefined): RichTextNode[] => {
  const matchText = node?.orig_text || node?.text || ''
  if (!matchText) return []

  switch (node?.type) {
    case 'topic':
    case 'RICH_TEXT_NODE_TYPE_TOPIC':
      return [createTopicNode(matchText)]
    case 'RICH_TEXT_NODE_TYPE_AT':
      return [createAtNode(matchText)]
    case 'RICH_TEXT_NODE_TYPE_LOTTERY':
      return [createLotteryNode(matchText)]
    case 'RICH_TEXT_NODE_TYPE_WEB':
      // B 站这类节点把跳转地址放 orig_text（即 matchText）、展示文字放 text，和 createWebLinkNode(text, jumpUrl) 的顺序正好相反
      return [createWebLinkNode(node?.text || matchText, matchText)]
    case 'RICH_TEXT_NODE_TYPE_EMOJI': {
      const url = node?.emoji?.gif_url || node?.emoji?.icon_url
      // 拿不到图就退回文字
      if (!url) return [createTextNode(matchText)]
      return [createEmojiNode(matchText, url, {
        scale: node?.emoji?.size === 2 || node?.emoji?.size === 3 ? 2 : 1
      })]
    }
    case 'RICH_TEXT_NODE_TYPE_VOTE':
      return [createVoteNode(node?.text || matchText)]
    case 'RICH_TEXT_NODE_TYPE_VIEW_PICTURE':
      return [createViewPictureNode(matchText)]
    case 'RICH_TEXT_NODE_TYPE_TEXT':
    default:
      return buildPlainTextNodes(matchText)
  }
}

/**
 * 动态正文 + rich_text_nodes -> React 模板要的 {@link RichTextDocument}；模板对它做 `document.nodes.map()`，传字符串会当场抛。
 * @param text 动态正文，允许传入已替换过的 `<br>`
 * @param richTextNodes B 站 rich_text_nodes
 */
export const formatBilibiliDynamicRichText = (
  text: string | undefined,
  richTextNodes: BilibiliRichTextNode[] | undefined = []
): RichTextDocument => {
  const rawText = normalizeInputText(text)
  const nodes = Array.isArray(richTextNodes) ? richTextNodes : []
  const toDocument = (result: RichTextNode[]): RichTextDocument =>
    createRichTextDocument(result, { platform: 'bilibili' })

  if (!nodes.length) return toDocument(buildPlainTextNodes(rawText))
  if (!rawText) return toDocument(nodes.flatMap(node => buildRichTextNodes(node)))

  const result: RichTextNode[] = []
  let currentPos = 0

  for (const node of nodes) {
    const matchText = node?.orig_text || node?.text || ''
    if (!matchText) continue

    const matchPos = rawText.indexOf(matchText, currentPos)
    if (matchPos === -1) continue

    if (matchPos > currentPos) {
      result.push(...buildPlainTextNodes(rawText.slice(currentPos, matchPos)))
    }

    result.push(...buildRichTextNodes(node))
    currentPos = matchPos + matchText.length
  }

  if (currentPos < rawText.length) {
    result.push(...buildPlainTextNodes(rawText.slice(currentPos)))
  }

  return toDocument(result)
}

/**
 * 视频简介 desc_v2 -> {@link RichTextDocument}；`bilibili/videoInfo` 契约要的就是这个类型
 * @param descV2 视频简介节点列表
 * @param fallback desc_v2 缺失时使用的纯文本简介
 */
export const formatBilibiliVideoDescRichText = (
  descV2: BilibiliDescV2Item[] | undefined = [],
  fallback = ''
): RichTextDocument => {
  if (!Array.isArray(descV2) || descV2.length === 0) {
    return formatBilibiliDynamicRichText(fallback, [])
  }

  return formatBilibiliDynamicRichText('', descV2.map(item => {
    const rawText = item?.raw_text || ''
    // type 2 是 @ 用户，B 站这里的 raw_text 有时带 @ 有时不带
    if (item?.type === 2) {
      const atText = rawText.startsWith('@') ? rawText : `@${rawText}`
      return { type: 'RICH_TEXT_NODE_TYPE_AT', orig_text: atText, text: atText }
    }
    return { type: 'RICH_TEXT_NODE_TYPE_TEXT', orig_text: rawText, text: rawText }
  }))
}

/** 表情表条目，`push/deliver.ts` 的 `extractEmojisData` 的产物 */
export interface BilibiliEmojiTableItem {
  text?: string
  url?: string
}

/**
 * 用表情表把富文本里残留的 `[表情名]` 字面量换成 emoji 节点，兜的是只给纯文本、没有 `RICH_TEXT_NODE_TYPE_EMOJI` 的响应；命中不了表情表就原样返回。
 * 按 `[名字]` 逐个查表而不是一把 `replace(/\[[^\]]*\]/g)`：后者会把所有方括号片段换成同一个表情。
 * @param document 已构建好的富文本文档
 * @param emojis 表情表
 */
export const applyBilibiliEmojiTable = (
  document: RichTextDocument,
  emojis: BilibiliEmojiTableItem[] | undefined
): RichTextDocument => {
  const table = new Map<string, string>()
  for (const item of emojis ?? []) {
    if (item?.text && item?.url) table.set(item.text, item.url)
  }
  if (table.size === 0) return document

  const nodes: RichTextNode[] = []
  for (const node of document.nodes) {
    if (node.type !== 'text' || !node.text.includes('[')) {
      nodes.push(node)
      continue
    }

    const replaced: RichTextNode[] = []
    let lastIndex = 0
    for (const match of node.text.matchAll(/\[[^[\]]+\]/g)) {
      const url = table.get(match[0])
      if (!url) continue
      if (match.index > lastIndex) replaced.push(createTextNode(node.text.slice(lastIndex, match.index), node.style))
      replaced.push(createEmojiNode(match[0], url))
      lastIndex = match.index + match[0].length
    }

    // 一个都没命中就别拆，保留原节点连带它的样式
    if (!replaced.length) {
      nodes.push(node)
      continue
    }
    if (lastIndex < node.text.length) replaced.push(createTextNode(node.text.slice(lastIndex), node.style))
    nodes.push(...replaced)
  }

  return createRichTextDocument(nodes, { platform: document.platform })
}

/** 专栏分类原始条目，B站 `viewinfo` 给的是对象，老代码也可能拿到裸字符串 */
export type BilibiliArticleCategoryInput =
  | { id?: number | string, name?: string, parent_id?: number | string }
  | string

/** 专栏分类，`DYNAMIC_TYPE_ARTICLE` 契约要的形状 */
export interface BilibiliArticleCategory {
  id: number
  name: string
  parent_id: number
}

/**
 * 把专栏分类整理成契约要的 `{id, name, parent_id}[]`；B站接口本来就返回带 id 的对象，直接留着，别在调用点各 map 一份
 * @param categories 接口返回的分类列表
 */
export const buildBilibiliArticleCategories = (
  categories: BilibiliArticleCategoryInput[] | undefined
): BilibiliArticleCategory[] => {
  if (!Array.isArray(categories)) return []

  const result: BilibiliArticleCategory[] = []
  for (const item of categories) {
    if (typeof item === 'string') {
      if (item) result.push({ id: 0, name: item, parent_id: 0 })
      continue
    }
    if (!item?.name) continue
    result.push({
      id: Number(item.id) || 0,
      name: item.name,
      parent_id: Number(item.parent_id) || 0
    })
  }
  return result
}

/**
 * 按出现次数取热门弹幕，最多 `limit` 条
 * @param danmakuList 弹幕列表
 * @param limit 返回条数
 */
export const getHotBilibiliDanmaku = (
  danmakuList: BilibiliDanmakuItem[] = [],
  limit = 20
): Array<{ content: string, count: number }> => {
  const countMap = new Map<string, number>()
  for (const item of danmakuList) {
    const content = String(item?.content || '').trim()
    if (!content) continue
    countMap.set(content, (countMap.get(content) || 0) + 1)
  }

  return [...countMap.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, limit)
    .map(([content, count]) => ({ content, count }))
}

/** 专栏解析用的富文本类型直接取自 `@kkk/richtext` 核心，不另留一族平行声明：两族之间没有编译期约束，核心加节点时平台侧不会跟着改 */

/** B 站 opus 文字样式；只声明解析层会读取的字段。 */
export interface BilibiliArticleOpusWordStyle extends RichTextInlineStyle {
  list?: string | number | boolean
  header?: number | boolean
}

/** B 站 opus 文字节点；保持结构宽松以兼容接口字段增减。 */
export interface BilibiliArticleOpusWord {
  words?: string
  style?: BilibiliArticleOpusWordStyle
  color?: string
  dark_color?: string
  font_size?: number | string
  font_level?: string
  [key: string]: unknown
}

export interface BilibiliArticleOpusTextNode {
  node_type?: number
  word?: BilibiliArticleOpusWord
  /** `node_type` 为 4 时的高亮链接：站内图文 */
  link?: {
    show_text?: string
    link?: string
  }
  [key: string]: unknown
}

export interface BilibiliArticleOpusPic {
  url?: string
  alt?: string
  comment?: string
  [key: string]: unknown
}

export interface BilibiliArticleOpusParagraph {
  para_type?: number
  pic?: { pics?: BilibiliArticleOpusPic[] }
  link_card?: {
    default_text?: string
    card?: {
      link?: string
      show_text?: string
      link_type?: string | number
      biz_id?: unknown
      content_card?: unknown
    }
  }
  code?: { content?: string, lang?: string }
  text?: { nodes?: BilibiliArticleOpusTextNode[] }
  format?: { heading_type?: number }
  [key: string]: unknown
}

export interface BilibiliArticleOpus {
  content?: { paragraphs?: BilibiliArticleOpusParagraph[] }
  [key: string]: unknown
}

/** 主代理可直接映射为 segment.text / segment.image 的消息节点。 */
export type BilibiliRichTextForwardNode =
  | { type: 'text', text: string }
  | { type: 'image', src: string, alt?: string, caption?: string }

export interface BilibiliRichTextForwardOptions {
  title?: string
  summary?: string
  shareUrl?: string
  maxTextLength?: number
  imageResolver?: (
    src: string,
    index: number
  ) => Promise<string | null | undefined> | string | null | undefined
}

const opusTextStyle = (
  word: BilibiliArticleOpusWord,
  useDarkTheme: boolean
): RichTextInlineStyle | undefined => {
  const source = word.style || {}
  const style: RichTextInlineStyle = {}
  if (source.bold) style.bold = true
  if (source.italic) style.italic = true
  if (source.strike) style.strike = true
  if (typeof source.link === 'string' && source.link) style.link = normalizeArticleLinkUrl(source.link)

  const color = useDarkTheme ? word.dark_color : word.color
  if (!style.color && typeof color === 'string' && color) style.color = color
  if (typeof source.color === 'string' && source.color) style.color = source.color
  return Object.keys(style).length > 0 ? style : undefined
}

const opusWordLinesToNodes = (
  word: BilibiliArticleOpusWord,
  useDarkTheme: boolean
): RichTextNode[] => {
  const words = String(word.words || '')
  if (!words) return []
  const style = opusTextStyle(word, useDarkTheme)
  const result: RichTextNode[] = []
  for (const part of words.split(/(\r?\n)/)) {
    if (part === '\n' || part === '\r\n') result.push({ type: 'lineBreak' })
    else if (part) pushArticleInlineNode(result, articleTextNode(part, style))
  }
  return result
}

const isOrderedOpusList = (value: unknown): boolean => {
  if (typeof value === 'number') return value === 1
  const normalized = String(value || '').toLowerCase()
  return ['ordered', 'order', 'ol', 'number', 'numbered', 'decimal'].includes(normalized)
}

const opusHeadingLevel = (
  paragraphs: BilibiliArticleOpusTextNode[],
  headingType: unknown
): 1 | 2 | 3 | 4 | 5 | 6 => {
  const explicit = Number(headingType)
  if (Number.isInteger(explicit) && explicit >= 1 && explicit <= 6) return explicit as 1 | 2 | 3 | 4 | 5 | 6

  const header = paragraphs.find(node => typeof node.word?.style?.header === 'number')?.word?.style?.header
  if (typeof header === 'number' && header >= 1 && header <= 6) return header as 1 | 2 | 3 | 4 | 5 | 6

  const sizes = paragraphs
    .map(node => Number(node.word?.font_size))
    .filter(size => Number.isFinite(size) && size > 0)
  const maxSize = sizes.length > 0 ? Math.max(...sizes) : 0
  if (maxSize >= 26) return 1
  if (maxSize >= 22) return 2
  if (maxSize >= 20) return 3
  return 2
}

const opusParagraphFallbackText = (paragraph: BilibiliArticleOpusParagraph): string => {
  const card = paragraph.link_card?.card
  if (paragraph.para_type === 7) return card?.show_text || paragraph.link_card?.default_text || '链接卡片'
  return ''
}

/** 将 B 站 opus 段落结构转换为宿主无关富文本文档。 */
export const parseOpusToRichText = (
  opus: BilibiliArticleOpus | null | undefined,
  useDarkTheme = false
): RichTextDocument => {
  const paragraphs = opus?.content?.paragraphs
  if (!Array.isArray(paragraphs)) return createBilibiliArticleDocument()

  const result: RichTextNode[] = []
  let listBuffer: {
    ordered: boolean
    items: Array<Extract<RichTextNode, { type: 'listItem' }>>
  } | undefined

  const flushList = () => {
    if (!listBuffer) return
    if (listBuffer.items.length > 0) {
      result.push({ type: 'list', ordered: listBuffer.ordered, items: listBuffer.items })
    }
    listBuffer = undefined
  }

  for (const paragraph of paragraphs) {
    const paraType = Number(paragraph?.para_type)

    if (paraType === 2) {
      flushList()
      const pictures = paragraph.pic?.pics
      if (!Array.isArray(pictures) || pictures.length === 0) continue
      for (const picture of pictures) {
        const src = normalizeArticleImageUrl(picture?.url)
        const alt = String(picture?.alt || '专栏图片').trim() || '专栏图片'
        const caption = String(picture?.comment || '').trim()
        if (src) {
          result.push({
            type: 'image',
            src,
            alt,
            ...(caption ? { caption } : {})
          })
        } else {
          result.push({
            type: 'paragraph',
            nodes: [articleTextNode(articleImageFallbackText(alt, caption))]
          })
        }
      }
      continue
    }

    if (paraType === 3) {
      flushList()
      result.push({ type: 'horizontalRule' })
      continue
    }

    if (paraType === 7) {
      flushList()
      const card = paragraph.link_card?.card
      const url = normalizeArticleLinkUrl(card?.link)
      if (url) {
        const title = card?.show_text || paragraph.link_card?.default_text || '链接卡片'
        result.push({
          type: 'linkCard',
          title,
          url,
          ...(card?.link_type !== undefined ? { cardType: String(card.link_type) } : {}),
          meta: { bizId: card?.biz_id, contentCard: card?.content_card }
        })
      } else {
        const fallback = opusParagraphFallbackText(paragraph)
        if (fallback) result.push({ type: 'paragraph', nodes: [articleTextNode(fallback)] })
      }
      continue
    }

    if (paraType === 8) {
      flushList()
      const content = paragraph.code?.content
      if (typeof content === 'string' && content.length > 0) {
        const language = String(paragraph.code?.lang || '').trim()
        result.push({ type: 'codeBlock', content, ...(language ? { language } : {}) })
      }
      continue
    }

    const textNodes = Array.isArray(paragraph.text?.nodes) ? paragraph.text.nodes : []
    const inlineNodes = textNodes.flatMap(node => {
      // node_type 4：站内图文高亮链接，缺跳转地址时退化成普通文本，至少不丢正文
      if (node?.node_type === 4) {
        const showText = node.link?.show_text
        if (!showText) return []
        const url = node.link?.link
        return [url ? createOpusLinkNode(showText, url) : articleTextNode(showText)]
      }
      if (node?.node_type !== undefined && node.node_type !== 1) return []
      return node?.word ? opusWordLinesToNodes(node.word, useDarkTheme) : []
    })
    if (inlineNodes.length === 0) {
      flushList()
      continue
    }

    const headingType = paragraph.format?.heading_type
    const hasHeadingStyle = textNodes.some(node => Boolean(node.word?.style?.header))
    const hasLargeFont = textNodes.some(node => {
      const size = Number(node.word?.font_size)
      return Number.isFinite(size) && size >= 20
    })
    const levelValue = String(textNodes.find(node => node.word?.font_level)?.word?.font_level || '')
    const isHeading = paraType === 9 ||
      (typeof headingType === 'number' && headingType >= 1 && headingType <= 6) ||
      hasHeadingStyle || hasLargeFont || /^(?:xlarge|large)$/i.test(levelValue)
    const listStyle = textNodes.find(node => node.word?.style?.list)?.word?.style?.list
    const hasList = listStyle !== undefined && listStyle !== null && listStyle !== false && listStyle !== ''

    if (isHeading) {
      flushList()
      result.push({
        type: 'heading',
        level: opusHeadingLevel(textNodes, headingType),
        nodes: inlineNodes
      })
      continue
    }

    if (paraType === 4) {
      flushList()
      result.push({ type: 'blockquote', nodes: inlineNodes })
      continue
    }

    if (hasList) {
      const ordered = isOrderedOpusList(listStyle)
      if (!listBuffer || listBuffer.ordered !== ordered) {
        flushList()
        listBuffer = { ordered, items: [] }
      }
      listBuffer.items.push({ type: 'listItem', nodes: inlineNodes })
      continue
    }

    flushList()
    result.push({ type: 'paragraph', nodes: inlineNodes })
  }

  flushList()
  return createBilibiliArticleDocument(result)
}

/**
 * opus 存在 paragraphs（包括空数组）时优先使用 opus；否则回退到旧版 HTML。
 */
export const buildBilibiliArticleRichText = (
  opus: BilibiliArticleOpus | null | undefined,
  content?: string,
  useDarkTheme = false
): RichTextDocument => {
  if (Array.isArray(opus?.content?.paragraphs)) return parseOpusToRichText(opus, useDarkTheme)
  return parseHtmlContentToRichText(content)
}

const MAX_BILIBILI_FORWARD_TEXT_LENGTH = 1800

const normalizeBilibiliForwardText = (text: string): string => text
  .replace(/\r\n/g, '\n')
  .replace(/[ \t]+\n/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim()

/** 按消息文本上限拆分，同时尽量在段落/换行边界切分并保留所有字符。 */
export const splitBilibiliRichText = (
  text: string,
  limit = MAX_BILIBILI_FORWARD_TEXT_LENGTH
): string[] => {
  if (!text) return []
  const safeLimit = Number.isFinite(limit) && limit > 0
    ? Math.max(1, Math.floor(limit))
    : MAX_BILIBILI_FORWARD_TEXT_LENGTH
  const chunks: string[] = []
  let rest = text

  while (rest.length > safeLimit) {
    let splitAt = -1
    const blankLine = rest.lastIndexOf('\n\n', safeLimit)
    if (blankLine >= 0 && blankLine + 2 <= safeLimit) splitAt = blankLine + 2
    if (splitAt < Math.floor(safeLimit / 2)) {
      const newline = rest.lastIndexOf('\n', safeLimit - 1)
      if (newline >= Math.floor(safeLimit / 2)) splitAt = newline + 1
    }
    if (splitAt < Math.floor(safeLimit / 2)) {
      const whitespace = Math.max(
        rest.lastIndexOf(' ', safeLimit - 1),
        rest.lastIndexOf('\t', safeLimit - 1)
      )
      if (whitespace >= Math.floor(safeLimit / 2)) splitAt = whitespace + 1
    }
    if (splitAt <= 0 || splitAt > safeLimit) splitAt = safeLimit

    // 尽量不把 UTF-16 surrogate pair 拆开。
    const previousCodeUnit = rest.charCodeAt(splitAt - 1)
    const nextCodeUnit = rest.charCodeAt(splitAt)
    if (
      splitAt > 1 && splitAt < rest.length &&
      previousCodeUnit >= 0xD800 && previousCodeUnit <= 0xDBFF &&
      nextCodeUnit >= 0xDC00 && nextCodeUnit <= 0xDFFF
    ) splitAt -= 1

    chunks.push(rest.slice(0, splitAt))
    rest = rest.slice(splitAt)
  }
  if (rest) chunks.push(rest)
  return chunks
}

const formatBilibiliForwardLink = (text: string, url?: string): string => {
  if (!url || url === text) return text
  return `${text} (${url})`
}

const bilibiliInlineNodeToForwardText = (
  node: RichTextNode
): string => {
  switch (node.type) {
    case 'text':
      return node.style?.link ? formatBilibiliForwardLink(node.text, node.style.link) : node.text
    case 'mention':
    case 'searchKeyword':
    case 'topic':
    case 'at':
    case 'lottery':
    case 'vote':
    case 'viewPicture':
    case 'hashtag':
      return node.text
    case 'emoji':
      return node.name
    case 'webLink':
      return formatBilibiliForwardLink(node.text, node.jumpUrl)
    case 'opusLink':
      return formatBilibiliForwardLink(node.text, node.url)
    case 'lineBreak':
      return '\n'
    default:
      return ''
  }
}

/** 富文本文档 -> 不绑定宿主的 text/image 节点；图片解析失败时把 alt/caption 放回文本，继续处理后续节点 */
export const buildBilibiliRichTextForwardNodes = async (
  document: RichTextDocument,
  options: BilibiliRichTextForwardOptions = {}
): Promise<BilibiliRichTextForwardNode[]> => {
  const result: BilibiliRichTextForwardNode[] = []
  let textBuffer = ''
  let imageIndex = 0
  const maxTextLength = Number.isFinite(options.maxTextLength) && (options.maxTextLength || 0) > 0
    ? Math.max(1, Math.floor(options.maxTextLength as number))
    : MAX_BILIBILI_FORWARD_TEXT_LENGTH

  const appendText = (text: string) => {
    if (text) textBuffer += text
  }

  const ensureBlockBreak = () => {
    if (!textBuffer || textBuffer.endsWith('\n\n')) return
    textBuffer += textBuffer.endsWith('\n') ? '\n' : '\n\n'
  }

  const flushText = () => {
    const text = normalizeBilibiliForwardText(textBuffer)
    textBuffer = ''
    for (const chunk of splitBilibiliRichText(text, maxTextLength)) result.push({ type: 'text', text: chunk })
  }

  const appendChildren = async (nodes: RichTextNode[]): Promise<void> => {
    for (const node of nodes) await appendNode(node)
  }

  const appendImage = async (
    node: Extract<RichTextNode, { type: 'image' }>
  ): Promise<void> => {
    flushText()
    const index = imageIndex++
    let resolved: string | null = node.src || null
    let failed = !resolved
    if (resolved && options.imageResolver) {
      try {
        const candidate = await options.imageResolver(resolved, index)
        if (typeof candidate === 'string' && candidate.trim()) resolved = candidate
        else {
          resolved = null
          failed = true
        }
      } catch {
        resolved = null
        failed = true
      }
    }

    if (!failed && resolved) {
      result.push({
        type: 'image',
        src: resolved,
        ...(node.alt !== undefined ? { alt: node.alt } : {}),
        ...(node.caption !== undefined ? { caption: node.caption } : {})
      })
      if (node.caption) {
        appendText(node.caption)
        ensureBlockBreak()
      }
      return
    }

    appendText(articleImageFallbackText(node.alt, node.caption))
    ensureBlockBreak()
  }

  const appendNode = async (node: RichTextNode): Promise<void> => {
    const inlineText = bilibiliInlineNodeToForwardText(node)
    if (inlineText) {
      appendText(inlineText)
      return
    }

    switch (node.type) {
      case 'heading':
      case 'paragraph':
      case 'blockquote':
      case 'listItem':
        ensureBlockBreak()
        await appendChildren(node.nodes)
        ensureBlockBreak()
        return
      case 'image':
        await appendImage(node)
        return
      case 'list':
        ensureBlockBreak()
        for (const [index, item] of node.items.entries()) {
          appendText(node.ordered ? `${index + 1}. ` : '- ')
          await appendChildren(item.nodes)
          appendText('\n')
        }
        ensureBlockBreak()
        return
      case 'codeBlock':
        ensureBlockBreak()
        appendText(node.content)
        ensureBlockBreak()
        return
      case 'linkCard':
        ensureBlockBreak()
        appendText(formatBilibiliForwardLink(node.title, node.url))
        ensureBlockBreak()
        return
      case 'horizontalRule':
        ensureBlockBreak()
        appendText('---')
        ensureBlockBreak()
        break
    }
  }

  const headers: string[] = []
  if (options.title) headers.push(`标题：${options.title}`)
  if (options.summary) headers.push(`简介：${options.summary}`)
  if (options.shareUrl) headers.push(`链接：${options.shareUrl}`)
  if (headers.length > 0) {
    appendText(headers.join('\n'))
    ensureBlockBreak()
  }

  await appendChildren(Array.isArray(document?.nodes) ? document.nodes : [])
  flushText()
  return result
}
