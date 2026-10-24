import type { RichTextDocument, RichTextInlineStyle, RichTextNode } from '@kkk/richtext'

interface ArticleHtmlTextNode {
  kind: 'text'
  value: string
}

interface ArticleHtmlElementNode {
  kind: 'element'
  tag: string
  attrs: Record<string, string>
  children: ArticleHtmlTreeNode[]
}

type ArticleHtmlTreeNode = ArticleHtmlTextNode | ArticleHtmlElementNode

const ARTICLE_VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
])

const ARTICLE_IGNORED_HTML_TAGS = new Set(['script', 'style', 'noscript', 'template'])

const ARTICLE_BLOCK_HTML_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'div',
  'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header',
  'hgroup', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul'
])

export const createBilibiliArticleDocument = (
  nodes: RichTextNode[] = []
): RichTextDocument => ({
  version: 1,
  platform: 'bilibili',
  nodes
})

export const articleTextNode = (
  text: string,
  style?: RichTextInlineStyle
): RichTextNode => Object.keys(style || {}).length > 0
  ? { type: 'text', text, style }
  : { type: 'text', text }

const decodeArticleHtmlEntities = (value: string): string => {
  const named: Record<string, string> = {
    amp: '&', apos: "'", gt: '>', lt: '<', nbsp: '\u00a0', quot: '"'
  }

  return value.replace(/&(#x[\da-f]+|#\d+|[a-z][\da-z]+);/gi, (entity, body: string) => {
    if (body[0] === '#') {
      const hexadecimal = body[1]?.toLowerCase() === 'x'
      const source = body.slice(hexadecimal ? 2 : 1)
      const codePoint = Number.parseInt(source, hexadecimal ? 16 : 10)
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10FFFF) return entity
      if (codePoint >= 0xD800 && codePoint <= 0xDFFF) return '\uFFFD'
      try {
        return String.fromCodePoint(codePoint)
      } catch {
        return entity
      }
    }
    return named[body.toLowerCase()] ?? entity
  })
}

export const normalizeArticleImageUrl = (value: unknown): string => {
  const url = decodeArticleHtmlEntities(String(value || '')).trim()
  if (!url || /^(?:javascript|vbscript):/i.test(url)) return ''
  return url.startsWith('//') ? `https:${url}` : url
}

export const normalizeArticleLinkUrl = (value: unknown): string => {
  const url = decodeArticleHtmlEntities(String(value || '')).trim()
  if (!url || /^(?:javascript|vbscript):/i.test(url)) return ''
  return url.startsWith('//') ? `https:${url}` : url
}

const parseArticleHtmlAttributes = (source: string): Record<string, string> => {
  const attrs: Record<string, string> = {}
  const attrRegex = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let match: RegExpExecArray | null

  while ((match = attrRegex.exec(source)) !== null) {
    const key = (match[1] || '').toLowerCase()
    attrs[key] = decodeArticleHtmlEntities(match[2] ?? match[3] ?? match[4] ?? '')
  }
  return attrs
}

const parseArticleHtmlTree = (content: string): ArticleHtmlElementNode => {
  const root: ArticleHtmlElementNode = { kind: 'element', tag: '#root', attrs: {}, children: [] }
  const stack: ArticleHtmlElementNode[] = [root]
  const sanitized = content
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  const tokenRegex = /<![^>]*>|<\/?[a-z][^>]*>|[^<]+|</gi
  let tokenMatch: RegExpExecArray | null

  while ((tokenMatch = tokenRegex.exec(sanitized)) !== null) {
    const token = tokenMatch[0]
    const parent = stack[stack.length - 1] || root
    if (!token.startsWith('<') || token === '<') {
      parent.children.push({ kind: 'text', value: token })
      continue
    }
    if (/^<!/i.test(token)) continue

    const closing = /^<\s*\//.test(token)
    const tagMatch = /^<\s*\/?\s*([a-z][\w:-]*)/i.exec(token)
    if (!tagMatch) continue
    const tag = (tagMatch[1] || '').toLowerCase()

    if (closing) {
      for (let index = stack.length - 1; index > 0; index--) {
        if (stack[index]?.tag !== tag) continue
        stack.length = index
        break
      }
      continue
    }

    const attrStart = tagMatch[0].length
    const attrEnd = token.length - (token.endsWith('>') ? 1 : 0)
    const attrSource = token.slice(attrStart, attrEnd).replace(/\/\s*$/, '')
    const element: ArticleHtmlElementNode = {
      kind: 'element',
      tag,
      attrs: parseArticleHtmlAttributes(attrSource),
      children: []
    }
    parent.children.push(element)

    if (!ARTICLE_VOID_HTML_TAGS.has(tag) && !/\/\s*>$/.test(token)) {
      stack.push(element)
    }
  }

  return root
}

const articleHtmlTextContent = (node: ArticleHtmlTreeNode, preserveWhitespace = false): string => {
  if (node.kind === 'text') return decodeArticleHtmlEntities(node.value)
  if (node.tag === 'br') return '\n'
  if (ARTICLE_IGNORED_HTML_TAGS.has(node.tag)) return ''
  const text = node.children.map(child => articleHtmlTextContent(child, preserveWhitespace)).join('')
  return preserveWhitespace ? text : text.replace(/[\t\r\n\f ]+/g, ' ')
}

const articleStyleEquals = (
  left: RichTextInlineStyle | undefined,
  right: RichTextInlineStyle | undefined
): boolean => JSON.stringify(left || {}) === JSON.stringify(right || {})

const mergeArticleInlineStyle = (
  inherited: RichTextInlineStyle | undefined,
  element: ArticleHtmlElementNode
): RichTextInlineStyle | undefined => {
  const style: RichTextInlineStyle = { ...(inherited || {}) }
  const tag = element.tag
  if (tag === 'b' || tag === 'strong') style.bold = true
  if (tag === 'i' || tag === 'em') style.italic = true
  if (tag === 's' || tag === 'strike' || tag === 'del') style.strike = true
  if (tag === 'a') {
    const link = normalizeArticleLinkUrl(element.attrs.href)
    if (link) style.link = link
  }
  if (tag === 'font' && element.attrs.color) style.color = element.attrs.color.trim()

  const declarations = String(element.attrs.style || '').split(';')
  for (const declaration of declarations) {
    const separator = declaration.indexOf(':')
    if (separator < 0) continue
    const property = declaration.slice(0, separator).trim().toLowerCase()
    const value = declaration.slice(separator + 1).trim()
    if (!value) continue
    if (property === 'color') style.color = value
    if (property === 'font-size') style.fontSize = value
    if (property === 'font-style' && value.toLowerCase() === 'italic') style.italic = true
    if (property === 'font-weight' && (value.toLowerCase() === 'bold' || Number.parseInt(value, 10) >= 600)) {
      style.bold = true
    }
    if (property === 'text-decoration' && /line-through/i.test(value)) style.strike = true
  }

  return Object.keys(style).length > 0 ? style : undefined
}

const isArticleInlineRichTextNode = (node: RichTextNode): boolean => {
  switch (node.type) {
    case 'text':
    case 'emoji':
    case 'mention':
    case 'searchKeyword':
    case 'lineBreak':
    case 'topic':
    case 'at':
    case 'lottery':
    case 'webLink':
    case 'opusLink':
    case 'vote':
    case 'viewPicture':
    case 'hashtag':
      return true
    default:
      return false
  }
}

export const pushArticleInlineNode = (
  target: RichTextNode[],
  node: RichTextNode
): void => {
  if (node.type === 'text' && !node.text) return
  const previous = target[target.length - 1]
  if (
    node.type === 'text' && previous?.type === 'text' &&
    articleStyleEquals(previous.style, node.style)
  ) {
    previous.text += node.text
    return
  }
  target.push(node)
}

const trimArticleInlineNodes = (
  source: RichTextNode[]
): RichTextNode[] => {
  const nodes = source.map(node => node.type === 'text'
    ? { ...node, style: node.style ? { ...node.style } : undefined }
    : node)

  const firstText = nodes.find(node => node.type === 'text')
  if (firstText?.type === 'text') firstText.text = firstText.text.replace(/^\s+/, '')
  const lastText = [...nodes].reverse().find(node => node.type === 'text')
  if (lastText?.type === 'text') lastText.text = lastText.text.replace(/\s+$/, '')

  return nodes.filter(node => node.type !== 'text' || Boolean(node.text))
}

const normalizeArticleHtmlInlineText = (value: string): string => decodeArticleHtmlEntities(value)
  .replace(/\u00a0/g, ' ')
  .replace(/[\t\r\n\f ]+/g, ' ')

export const articleImageFallbackText = (alt?: string, caption?: string): string => {
  const normalizedAlt = String(alt || '').trim()
  const normalizedCaption = String(caption || '').trim()
  if (normalizedAlt && normalizedCaption && normalizedAlt !== normalizedCaption) {
    return `${normalizedAlt}（${normalizedCaption}）`
  }
  return normalizedAlt || normalizedCaption || '专栏图片'
}

const getArticleHtmlImageData = (
  element: ArticleHtmlElementNode,
  caption?: string
): { src: string, alt: string, caption?: string } => {
  const src = normalizeArticleImageUrl(
    element.attrs.src || element.attrs['data-src'] ||
    element.attrs['data-original'] || element.attrs['data-url']
  )
  const alt = String(element.attrs.alt || '专栏图片').trim() || '专栏图片'
  const normalizedCaption = String(caption || element.attrs['data-caption'] || '').trim()
  return normalizedCaption ? { src, alt, caption: normalizedCaption } : { src, alt }
}

const findArticleHtmlElements = (
  node: ArticleHtmlTreeNode,
  predicate: (element: ArticleHtmlElementNode) => boolean,
  result: ArticleHtmlElementNode[] = []
): ArticleHtmlElementNode[] => {
  if (node.kind === 'text') return result
  if (predicate(node)) result.push(node)
  for (const child of node.children) findArticleHtmlElements(child, predicate, result)
  return result
}

const getArticleCodeLanguage = (element: ArticleHtmlElementNode): string | undefined => {
  const codeElement = findArticleHtmlElements(element, child => child.tag === 'code')[0]
  const attrs = codeElement?.attrs || element.attrs
  const className = String(attrs.class || '')
  const classMatch = /(?:^|\s)(?:language|lang)-([^\s]+)/i.exec(className)
  const language = String(
    classMatch?.[1] || attrs['data-language'] || attrs['data-lang'] || attrs.lang || ''
  ).trim()
  return language || undefined
}

const collectArticleInlineNodes = (
  node: ArticleHtmlTreeNode,
  inheritedStyle: RichTextInlineStyle | undefined,
  target: RichTextNode[]
): void => {
  if (node.kind === 'text') {
    const text = normalizeArticleHtmlInlineText(node.value)
    if (text) pushArticleInlineNode(target, articleTextNode(text, inheritedStyle))
    return
  }
  if (ARTICLE_IGNORED_HTML_TAGS.has(node.tag)) return
  if (node.tag === 'br') {
    target.push({ type: 'lineBreak' })
    return
  }
  if (node.tag === 'img') {
    const image = getArticleHtmlImageData(node)
    if (!image.src) pushArticleInlineNode(target, articleTextNode(articleImageFallbackText(image.alt), inheritedStyle))
    return
  }

  const style = mergeArticleInlineStyle(inheritedStyle, node)
  for (const child of node.children) collectArticleInlineNodes(child, style, target)
}

const collectArticleMixedNodes = (
  node: ArticleHtmlTreeNode,
  inheritedStyle: RichTextInlineStyle | undefined,
  target: RichTextNode[]
): void => {
  if (node.kind === 'text') {
    const text = normalizeArticleHtmlInlineText(node.value)
    if (text) pushArticleInlineNode(target, articleTextNode(text, inheritedStyle))
    return
  }
  if (ARTICLE_IGNORED_HTML_TAGS.has(node.tag)) return
  if (node.tag === 'br') {
    target.push({ type: 'lineBreak' })
    return
  }
  if (node.tag === 'img') {
    const image = getArticleHtmlImageData(node)
    if (image.src) {
      target.push({
        type: 'image',
        src: image.src,
        alt: image.alt,
        ...(image.caption ? { caption: image.caption } : {})
      })
    } else {
      pushArticleInlineNode(
        target,
        articleTextNode(articleImageFallbackText(image.alt, image.caption), inheritedStyle)
      )
    }
    return
  }
  if (node.tag === 'hr') {
    target.push({ type: 'horizontalRule' })
    return
  }
  if (node.tag === 'pre') {
    const content = articleHtmlTextContent(node, true)
    const language = getArticleCodeLanguage(node)
    if (content) target.push({ type: 'codeBlock', content, ...(language ? { language } : {}) })
    return
  }

  const style = mergeArticleInlineStyle(inheritedStyle, node)
  for (const child of node.children) collectArticleMixedNodes(child, style, target)
}

const articleMixedNodesToBlocks = (
  mixedNodes: RichTextNode[]
): RichTextNode[] => {
  const result: RichTextNode[] = []
  let inlineBuffer: RichTextNode[] = []

  const flushInline = () => {
    const nodes = trimArticleInlineNodes(inlineBuffer)
    inlineBuffer = []
    if (nodes.length > 0) result.push({ type: 'paragraph', nodes })
  }

  for (const node of mixedNodes) {
    if (isArticleInlineRichTextNode(node)) {
      pushArticleInlineNode(inlineBuffer, node)
    } else {
      flushInline()
      result.push(node)
    }
  }
  flushInline()
  return result
}

const isArticleHtmlBlockElement = (element: ArticleHtmlElementNode): boolean =>
  ARTICLE_BLOCK_HTML_TAGS.has(element.tag) ||
  /^h[1-6]$/.test(element.tag) ||
  element.tag === 'img' || element.tag === 'pre' || element.tag === 'li'

const convertArticleHtmlFlow = (
  children: ArticleHtmlTreeNode[]
): RichTextNode[] => {
  const result: RichTextNode[] = []
  let inlineBuffer: RichTextNode[] = []

  const flushInline = () => {
    const nodes = trimArticleInlineNodes(inlineBuffer)
    inlineBuffer = []
    if (nodes.length > 0) result.push({ type: 'paragraph', nodes })
  }

  const appendMixed = (mixed: RichTextNode[]) => {
    for (const node of mixed) {
      if (isArticleInlineRichTextNode(node)) {
        pushArticleInlineNode(inlineBuffer, node)
      } else {
        flushInline()
        result.push(node)
      }
    }
  }

  for (const child of children) {
    if (child.kind === 'element' && isArticleHtmlBlockElement(child)) {
      flushInline()
      result.push(...convertArticleHtmlElement(child))
      continue
    }
    const mixed: RichTextNode[] = []
    collectArticleMixedNodes(child, undefined, mixed)
    appendMixed(mixed)
  }
  flushInline()
  return result
}

const convertArticleHtmlList = (
  element: ArticleHtmlElementNode
): RichTextNode[] => {
  const listElements = element.children.filter((child): child is ArticleHtmlElementNode =>
    child.kind === 'element' && child.tag === 'li')
  const items: Array<Extract<RichTextNode, { type: 'listItem' }>> = []

  for (const listElement of listElements) {
    const blocks = convertArticleHtmlFlow(listElement.children)
    let itemNodes: RichTextNode[] = blocks
    const firstBlock = blocks[0]
    if (blocks.length === 1 && firstBlock?.type === 'paragraph') itemNodes = firstBlock.nodes
    if (itemNodes.length > 0) items.push({ type: 'listItem', nodes: itemNodes })
  }

  if (items.length === 0) {
    const inline: RichTextNode[] = []
    for (const child of element.children) collectArticleInlineNodes(child, undefined, inline)
    const nodes = trimArticleInlineNodes(inline)
    if (nodes.length > 0) items.push({ type: 'listItem', nodes })
  }

  return items.length > 0 ? [{ type: 'list', ordered: element.tag === 'ol', items }] : []
}

const convertArticleHtmlFigure = (
  element: ArticleHtmlElementNode
): RichTextNode[] => {
  const captionElement = findArticleHtmlElements(element, child => child.tag === 'figcaption')[0]
  const caption = captionElement
    ? articleHtmlTextContent(captionElement).replace(/[\t\r\n\f ]+/g, ' ').trim()
    : undefined
  const images = findArticleHtmlElements(element, child => child.tag === 'img')

  if (images.length === 0) {
    return convertArticleHtmlFlow(element.children)
  }

  const result: RichTextNode[] = []
  for (const imageElement of images) {
    const image = getArticleHtmlImageData(imageElement, caption)
    if (!image.src) {
      result.push({
        type: 'paragraph',
        nodes: [articleTextNode(articleImageFallbackText(image.alt, image.caption))]
      })
    } else {
      result.push({
        type: 'image',
        src: image.src,
        alt: image.alt,
        ...(image.caption ? { caption: image.caption } : {})
      })
    }
  }
  return result
}

const convertArticleHtmlElement = (
  element: ArticleHtmlElementNode
): RichTextNode[] => {
  const tag = element.tag
  if (ARTICLE_IGNORED_HTML_TAGS.has(tag)) return []

  if (/^h[1-6]$/.test(tag)) {
    const inline: RichTextNode[] = []
    for (const child of element.children) collectArticleInlineNodes(child, undefined, inline)
    const nodes = trimArticleInlineNodes(inline)
    if (nodes.length === 0) return []
    const level = Number.parseInt(tag.slice(1), 10) as 1 | 2 | 3 | 4 | 5 | 6
    return [{ type: 'heading', level, nodes }]
  }

  if (tag === 'p' || tag === 'figcaption') {
    const mixed: RichTextNode[] = []
    for (const child of element.children) collectArticleMixedNodes(child, undefined, mixed)
    return articleMixedNodesToBlocks(mixed)
  }

  if (tag === 'blockquote') {
    const blocks = convertArticleHtmlFlow(element.children)
    if (blocks.length === 0) return []
    const firstBlock = blocks[0]
    const children = blocks.length === 1 && firstBlock?.type === 'paragraph'
      ? firstBlock.nodes
      : blocks
    return [{ type: 'blockquote', nodes: children }]
  }

  if (tag === 'ul' || tag === 'ol') return convertArticleHtmlList(element)

  if (tag === 'pre') {
    const content = articleHtmlTextContent(element, true)
    if (!content) return []
    const language = getArticleCodeLanguage(element)
    return [{ type: 'codeBlock', content, ...(language ? { language } : {}) }]
  }

  if (tag === 'hr') return [{ type: 'horizontalRule' }]

  if (tag === 'img') {
    const image = getArticleHtmlImageData(element)
    if (!image.src) {
      return [{
        type: 'paragraph',
        nodes: [articleTextNode(articleImageFallbackText(image.alt, image.caption))]
      }]
    }
    return [{
      type: 'image',
      src: image.src,
      alt: image.alt,
      ...(image.caption ? { caption: image.caption } : {})
    }]
  }

  if (tag === 'figure') return convertArticleHtmlFigure(element)

  if (tag === 'li') {
    const blocks = convertArticleHtmlFlow(element.children)
    const firstBlock = blocks[0]
    const nodes = blocks.length === 1 && firstBlock?.type === 'paragraph'
      ? firstBlock.nodes
      : blocks
    return nodes.length > 0 ? [{ type: 'listItem', nodes }] : []
  }

  return convertArticleHtmlFlow(element.children)
}

/** 将旧版专栏 HTML 尽力解析为宿主无关的富文本 JSON；不执行 HTML，不依赖 DOM 或任何宿主消息段 */
export const parseHtmlContentToRichText = (
  content: string | undefined = ''
): RichTextDocument => {
  if (!String(content || '').trim()) return createBilibiliArticleDocument()
  const tree = parseArticleHtmlTree(String(content))
  return createBilibiliArticleDocument(convertArticleHtmlFlow(tree.children))
}
