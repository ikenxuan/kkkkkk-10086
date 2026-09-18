/**
 * 调用栈按结构上色。不复用 `handlerError.tsx` 的 `convertAnsiToHtml`：那个认 ANSI 转义，而
 * `ErrorHandler/render.ts` 传来的 `scrubStackPaths(error.stack)` 全程没有 ANSI，整段只会得到一个颜色。
 * 不带 JSX / React import 是为了能直接单测（`tests/unit/stack-highlight.test.ts`）。
 */

export const stackPalette = (isDark: boolean) => ({
  base: isDark ? 'rgba(255,255,255,0.82)' : 'rgba(127,29,29,0.88)',
  dim: isDark ? 'rgba(255,255,255,0.32)' : 'rgba(127,29,29,0.38)',
  errName: isDark ? '#f87171' : '#dc2626',
  tag: isDark ? '#c4b5fd' : '#6d28d9',
  fn: isDark ? '#fca5a5' : '#b91c1c',
  file: isDark ? '#fcd34d' : '#a16207',
  num: isDark ? '#7dd3fc' : '#0369a1'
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
    '<span class="font-[HarmonyOSHans-Regular]">$1</span>'
  )

/**
 * 按结构高亮 JS 调用栈。
 * @param text `error.stack` 原文（纯文本）
 * @param isDark 是否深色模式
 * @returns 可交给 dangerouslySetInnerHTML 的 HTML
 */
export const highlightStack = (text: string, isDark: boolean): string => {
  const c = stackPalette(isDark)
  const paint = (color: string, str: string, bold = false): string =>
    `<span style="color:${color}${bold ? ';font-weight:700' : ''}">${withCjkFont(str)}</span>`

  // 列号可选：转译产物与部分 node 帧只带行号，强求 `行:列` 会让整串退化成文件名一色
  const paintLocation = (loc: string, dimAll: boolean): string => {
    const pos = /^(.*?):(\d+(?::\d+)?)$/.exec(loc)
    const body = pos ? pos[1] : loc
    const tail = pos ? paint(dimAll ? c.dim : c.num, `:${pos[2]}`) : ''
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
        // 自己的代码才高亮；依赖与 node 内部整行压暗
        const foreign = /node_modules|^node:|\(node:/.test(rest)
        const prefix = paint(c.dim, `${frame[1]}at `)

        const named = /^(?:(async|new)\s+)?(.+?)\s+\((.+)\)$/.exec(rest)
        if (named) {
          const modifier = named[1] ? paint(c.dim, `${named[1]} `) : ''
          return (
            prefix +
            modifier +
            paint(foreign ? c.dim : c.fn, named[2]) +
            paint(c.dim, ' (') +
            paintLocation(named[3], foreign) +
            paint(c.dim, ')')
          )
        }
        return prefix + paintLocation(rest, foreign)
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
