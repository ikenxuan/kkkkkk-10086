/**
 * 调用栈按结构上色。不复用 `handlerError.tsx` 的 `convertAnsiToHtml`：那个认 ANSI 转义，而
 * `ErrorHandler/render.ts` 传来的 `scrubStackPaths(error.stack)` 全程没有 ANSI，整段只会得到一个颜色。
 * 不带 JSX / React import 是为了能直接单测（`tests/unit/stack-highlight.test.ts`）。
 */

/** 错误页是暖红底，只用邻近色（玫瑰 → 红 → 橙 → 琥珀）靠色相小步加明度差分层；蓝紫压在红底上会跳出来抢戏 */
export const stackPalette = (isDark: boolean) => ({
  base: isDark ? 'rgba(255,255,255,0.82)' : 'rgba(127,29,29,0.88)',
  dim: isDark ? 'rgba(255,255,255,0.32)' : 'rgba(127,29,29,0.38)',
  errName: isDark ? '#f87171' : '#dc2626',
  tag: isDark ? '#fb923c' : '#9a3412',
  fn: isDark ? '#fda4af' : '#be123c',
  file: isDark ? '#fcd34d' : '#a16207',
  num: isDark ? '#fdba74' : '#c2410c'
})

const escapeHtmlText = (str: string): string =>
  str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;')

/**
 * CJK 区间与 `handlerError.tsx` 的 `formatLogContent` 逐字一致，也照它写成 `\u` 转义：
 * 全角标点与 CJK 扩展 A 的端点写成字面量后肉眼分辨不出彼此，而带中文的源码有被写坏的先例，
 * 转义形式坏了才看得出来。
 */
const withCjkFont = (str: string): string =>
  escapeHtmlText(str).replace(
    /([\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]+)/g,
    // 必须下划线形：带空格的任意值 Tailwind 扫不出候选，就算生成了 class 属性也会按空白切词
    '<span class="font-[HarmonyOS_Sans_SC]">$1</span>'
  )

/**
 * 兜底的归属判定，只看文本特征：分不清第三方依赖与装在 `node_modules` 里跑的本插件（那种形态下每帧都会被压暗），
 * 所以只给单测这类没有调用方上下文的场景用，真实渲染由调用方给 {@link HighlightStackOptions.isOwnFrame}。
 * @param location 帧里的位置原文
 * @returns 是否属于本插件自己的代码
 */
const defaultIsOwnFrame = (location: string): boolean => !/node_modules|^node:|\(node:/.test(location)

/** {@link highlightStack} 的选项 */
export interface HighlightStackOptions {
  /**
   * 判断调用帧的位置是否属于本插件自己的代码；返回 false 的帧整行压暗。
   * @param location 帧里的位置原文，形如 `路径:行:列` 或 `node:internal/…`
   */
  isOwnFrame?: (location: string) => boolean
}

/**
 * 按结构高亮 JS 调用栈。
 * @param text `error.stack` 原文（纯文本）
 * @param isDark 是否深色模式
 * @param options 可选覆盖项；不给 `isOwnFrame` 时退回文本特征判定
 * @returns 可交给 dangerouslySetInnerHTML 的 HTML
 */
export const highlightStack = (text: string, isDark: boolean, options: HighlightStackOptions = {}): string => {
  const isOwnFrame = options.isOwnFrame ?? defaultIsOwnFrame
  const c = stackPalette(isDark)
  const paint = (color: string, str: string, bold = false): string =>
    `<span style="color:${color}${bold ? ';font-weight:700' : ''}">${withCjkFont(str)}</span>`

  /**
   * `路径:行:列`：目录压暗、文件名高亮、行列号另一色。
   * @param loc 位置原文
   * @param foreign 外部帧，整行压暗
   * @param ownFrame 有路径可判归属的帧；裸文件名无从判断，按外部保守处理
   */
  const paintLocation = (loc: string, foreign: boolean, ownFrame: boolean): string => {
    const dimAll = foreign || !ownFrame
    const pos = /^(.*?):(\d+):(\d+)$/.exec(loc)
    const body = pos ? pos[1] : loc
    const tail = pos ? paint(dimAll ? c.dim : c.num, `:${pos[2]}:${pos[3]}`) : ''
    const cut = Math.max(body.lastIndexOf('/'), body.lastIndexOf('\\'))
    if (cut < 0) return paint(dimAll ? c.dim : c.file, body) + tail
    return paint(c.dim, body.slice(0, cut + 1)) + paint(dimAll ? c.dim : c.file, body.slice(cut + 1)) + tail
  }

  return text
    .split('\n')
    .map((line) => {
      // 调用帧：`    at [async |new ]名字 (位置)` 或 `    at 位置`
      const frame = /^(\s*)at\s+(.*)$/.exec(line)
      if (frame) {
        const rest = frame[2]
        const prefix = paint(c.dim, `${frame[1]}at `)

        const named = /^(?:(async|new)\s+)?(.+?)\s+\((.+)\)$/.exec(rest)
        if (named) {
          const foreign = !isOwnFrame(named[3])
          const modifier = named[1] ? paint(c.dim, `${named[1]} `) : ''
          return (
            prefix +
            modifier +
            paint(foreign ? c.dim : c.fn, named[2]) +
            paint(c.dim, ' (') +
            paintLocation(named[3], foreign, true) +
            paint(c.dim, ')')
          )
        }
        // 匿名帧整段就是位置；没有行列号的多半是裸文件名，无从判归属，按外部处理
        const hasPosition = /^(.*?):(\d+):(\d+)$/.test(rest)
        return prefix + paintLocation(rest, !isOwnFrame(rest), hasPosition)
      }

      // 首行：`AmagiError: [risk/ANTIBOT_PAGE] 平台返回了反爬页面 (...)`
      const head = /^([A-Za-z_$][\w$]*):\s([\s\S]*)$/.exec(line)
      if (head) {
        const tagMatch = /^(\[[^\]]+\])\s?([\s\S]*)$/.exec(head[2])
        const body = tagMatch ? paint(c.tag, tagMatch[1], true) + paint(c.base, ` ${tagMatch[2]}`) : paint(c.base, head[2])
        return paint(c.errName, head[1], true) + paint(c.dim, ': ') + body
      }

      return paint(c.base, line)
    })
    .join('\n')
}
