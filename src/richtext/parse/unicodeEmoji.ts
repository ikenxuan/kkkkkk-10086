/**
 * Unicode emoji 文本分词。
 *
 * 要解决的是：评论正文里的 Unicode emoji（含肤色修饰、ZWJ 组合、国旗、keycap、tag 序列）
 * 在渲染容器里没有系统 emoji 字体，纯字体渲染会显示成方格。切成 emoji 节点才能上图。
 *
 * 职责边界只有一件事：**哪些字符是 emoji、对应数据集里哪个文件**。图源 src 的具体形态
 * （`data:` URL 等）由宿主通过 {@link setUnicodeEmojiSrcResolver} 注入 —— richtext 要保持零
 * Node 依赖，ktr 开发面板跑在浏览器里、不注册解析器，于是自动退化成纯文本。
 *
 * 匹配本身刻意宽松（`Extended_Pictographic`），有没有图由文件清单与解析器双重把关：
 * 两道里任一道不认就回退文本，宁可不上图也不出死图。
 *
 * 源码里一律用 `\u{...}` 写不可见码位（VS16 / ZWJ / VS15 / keycap），不写字面量 ——
 * 字面量在 diff 和编辑器里都看不见，改错了无从察觉。
 */
import { APPLE_EMOJI_64_FILES } from './appleEmojiFiles'

/** 变体选择符 16：要求表情呈现 */
const VS16 = '\u{FE0F}'

/** 变体选择符 15：要求文本呈现 */
const VS15 = '\u{FE0E}'

/** 裸用时保持文本呈现的字符：™ © ® 在正文里几乎总是符号而非表情；带显式 VS16 时仍按 emoji 处理 */
const BARE_TEXT_SEQUENCE = new Set(['™', '©', '®'])

/**
 * emoji 序列：keycap（`#*0-9` + VS16? + U+20E3）、成对区域指示符（国旗）、
 * `Extended_Pictographic` 主体 + 肤色/VS16/VS15 修饰 + ZWJ 链 + 可选 tag 序列（英格兰等旗）。
 *
 * 主体后面那组修饰符必须连 VS15 一起吃进来，否则 `❤︎` 会被切成「❤ + 单独的 VS15」，
 * {@link isBareTextSequence} 和下面那句 `includes(VS15)` 都看不到它，文本呈现意图整条失效。
 */
const EMOJI_SEQUENCE_RE =
  /(?:[#*0-9]\u{FE0F}?\u{20E3})|(?:\p{Regional_Indicator}{2})|(?:\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}]|\u{FE0F}|\u{FE0E})?(?:\u{200D}\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}]|\u{FE0F})?)*(?:[\u{E0020}-\u{E007E}]+\u{E007F})?)/gu

/** emoji-data 的命名规则：小写十六进制、至少 4 位、`-` 连接 */
const toFilename = (codePoints: number[]): string =>
  codePoints.map(codePoint => codePoint.toString(16).padStart(4, '0')).join('-')

/**
 * 依次尝试的文件名形态：原样 → 补 VS16 → 去 VS16。
 *
 * 数据集里 ❤ 只落盘为 `2764-fe0f`、keycap 只落盘为 `0039-fe0f-20e3`，而评论原文大量是裸 ❤
 * （不带 VS16），补 VS16 这一步专门兜住这类高频裸序列。
 * @param sequence 原文里匹配到的 emoji 序列
 * @returns 候选文件名，按尝试顺序排列
 */
const filenameCandidates = (sequence: string): string[] => {
  const codePoints = Array.from(sequence).map(char => char.codePointAt(0) as number)
  const candidates = [toFilename(codePoints)]

  if (codePoints.includes(0xfe0f)) {
    candidates.push(toFilename(codePoints.filter(codePoint => codePoint !== 0xfe0f)))
    return candidates
  }

  // keycap 的 VS16 固定在 U+20E3 之前，其余序列追加在尾部
  const insertAt = codePoints[codePoints.length - 1] === 0x20e3 ? codePoints.length - 1 : codePoints.length
  candidates.push(toFilename([...codePoints.slice(0, insertAt), 0xfe0f, ...codePoints.slice(insertAt)]))
  return candidates
}

/** 文件名（不含扩展名）→ 可直接用于 `<img src>` 的 URL；没有图时返回 null */
export type UnicodeEmojiSrcResolver = (filename: string) => string | null

let emojiSrcResolver: UnicodeEmojiSrcResolver | null = null

/**
 * 注册 emoji 图源解析器。由宿主运行时在启动时注册，传 `null` 注销。
 *
 * 未注册时 emoji 一律保持文本 —— 这是浏览器端（ktr 开发面板）的默认状态，
 * 那里既读不到 node_modules 也不该为此打包 103 MB 图源。
 * @param resolver 解析器；`null` 表示注销
 */
export const setUnicodeEmojiSrcResolver = (resolver: UnicodeEmojiSrcResolver | null): void => {
  emojiSrcResolver = resolver
}

export type UnicodeEmojiPart =
  | { kind: 'text', text: string }
  | {
    kind: 'emoji'
    /** 原文里的序列，用作 alt */
    sequence: string
    /** 数据集内命中的文件名（不含扩展名） */
    filename: string
    /** 解析出的图源 URL */
    src: string
  }

/**
 * 判断裸序列是否该保持文本呈现（™ © ® 这类符号在正文里按文字渲染）。
 * @param sequence 匹配到的序列
 * @returns 该按文本渲染时为 true；带显式 VS16 的序列不受此限
 */
export const isBareTextSequence = (sequence: string): boolean =>
  !sequence.includes(VS16) && BARE_TEXT_SEQUENCE.has(sequence)

/**
 * 把文本切成文本段与 emoji 段。
 *
 * emoji 段保证已经解析出 src，命不中图源的序列一律回退成文本段，并与相邻文本合并 ——
 * 不合并会把一句话碎成一堆单字节点，渲染侧的行内换行就乱了。
 * @param text 待切分的文本
 * @returns 文本段与 emoji 段；没注册解析器时整段原样返回
 */
export const splitUnicodeEmoji = (text: string): UnicodeEmojiPart[] => {
  if (!emojiSrcResolver) return [{ kind: 'text', text }]

  const parts: UnicodeEmojiPart[] = []
  let lastIndex = 0

  EMOJI_SEQUENCE_RE.lastIndex = 0
  for (let match = EMOJI_SEQUENCE_RE.exec(text); match !== null; match = EMOJI_SEQUENCE_RE.exec(text)) {
    if (match.index > lastIndex) parts.push({ kind: 'text', text: text.slice(lastIndex, match.index) })

    const sequence = match[0]
    // 显式文本呈现选择符（VS15）：尊重调用方写明的文本意图，不替它上图
    const filename = sequence.includes(VS15) || isBareTextSequence(sequence)
      ? null
      : filenameCandidates(sequence).find(candidate => APPLE_EMOJI_64_FILES.has(candidate)) ?? null
    const src = filename ? emojiSrcResolver(filename) : null

    parts.push(filename && src ? { kind: 'emoji', sequence, filename, src } : { kind: 'text', text: sequence })
    lastIndex = match.index + sequence.length
  }
  if (lastIndex < text.length) parts.push({ kind: 'text', text: text.slice(lastIndex) })

  const merged: UnicodeEmojiPart[] = []
  for (const part of parts) {
    const previous = merged[merged.length - 1]
    if (part.kind === 'text' && previous?.kind === 'text') previous.text += part.text
    else merged.push(part)
  }
  return merged
}
