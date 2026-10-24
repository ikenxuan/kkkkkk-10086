import { describe, expect, it, vi } from 'vitest'

import { highlightStack, stackPalette } from '../../ktr/template/other/handlerError/components/stackHighlight'

const dark = stackPalette(true)

/** 复刻 highlightStack 内部的 paint()，只用于纯 ASCII 片段（不触发 CJK 包裹） */
const span = (color: string, text: string, bold = false): string =>
  `<span style="color:${color}${bold ? ';font-weight:700' : ''}">${text}</span>`

const lineOf = (html: string, needle: string): string =>
  html.split('\n').find((l) => l.includes(needle)) ?? ''

describe('highlightStack', () => {
  it('首行错误名、[kind/CODE] 标签、正文各一色，错误名与标签加粗', () => {
    const html = highlightStack('AmagiError: [risk/ANTIBOT_PAGE] 平台返回了反爬页面（请稍后再试）', true)

    expect(html).toContain(span(dark.errName, 'AmagiError', true))
    expect(html).toContain(span(dark.dim, ': '))
    expect(html).toContain(span(dark.tag, '[risk/ANTIBOT_PAGE]', true))
    expect(html).toContain(dark.base)
  })

  it('项目帧：目录压暗、文件名一色、行列号另一色', () => {
    const html = highlightStack('    at Render (E:\\Yunzai\\plugins\\kkkkkk-10086\\lib\\module\\utils\\render\\Render.js:120:9)', true)

    expect(html).toContain(span(dark.dim, '    at '))
    expect(html).toContain(span(dark.fn, 'Render'))
    expect(html).toContain(span(dark.dim, 'E:\\Yunzai\\plugins\\kkkkkk-10086\\lib\\module\\utils\\render\\'))
    expect(html).toContain(span(dark.file, 'Render.js'))
    expect(html).toContain(span(dark.num, ':120:9'))
  })

  it('async 修饰符压暗，不吃掉函数名', () => {
    const html = highlightStack('    at async Render (file:///E:/Yunzai/plugins/kkkkkk-10086/lib/module/utils/render/Render.js:120:9)', true)

    expect(html).toContain(span(dark.dim, 'async '))
    expect(html).toContain(span(dark.fn, 'Render'))
    expect(html).toContain(span(dark.num, ':120:9'))
  })

  it('node_modules 与 node 内部帧整行只用压暗色', () => {
    const stack = [
      '    at Render (E:\\Yunzai\\plugins\\kkkkkk-10086\\lib\\module\\utils\\render\\Render.js:120:9)',
      '    at Client.request (E:\\Yunzai\\node_modules\\.pnpm\\axios\\lib\\core\\Axios.js:45:12)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)'
    ].join('\n')
    const html = highlightStack(stack, true)

    for (const needle of ['node_modules', 'node:internal']) {
      const line = lineOf(html, needle)
      expect(line).toContain(dark.dim)
      for (const bright of [dark.fn, dark.file, dark.num]) expect(line).not.toContain(bright)
    }

    // 同一段里项目帧仍然是高亮的，压暗不是全局降级
    expect(lineOf(html, 'Render.js')).toContain(dark.fn)
  })

  it('只带行号的定位不拆出行列号色，整串按文件名上色', () => {
    const html = highlightStack('    at foo (E:\\a\\b.ts:12)', true)

    expect(html).toContain(span(dark.file, 'b.ts:12'))
    expect(html).not.toContain(dark.num)
  })

  it('匿名帧：带行列号照常高亮，裸文件名无从判归属、整行压暗', () => {
    const withPos = highlightStack('    at E:\\a\\b.ts:3:4', true)
    expect(withPos).toContain(span(dark.file, 'b.ts'))
    expect(withPos).toContain(span(dark.num, ':3:4'))

    const bare = highlightStack('    at <anonymous>', true)
    expect(bare).toContain(span(dark.dim, '&lt;anonymous&gt;'))
    for (const bright of [dark.fn, dark.file, dark.num]) expect(bare).not.toContain(bright)
  })

  it('isOwnFrame 覆盖默认判定：装在 node_modules 里的本插件帧照样高亮', () => {
    const frame = '    at Render (/srv/node_modules/karin-plugin-kkk/lib/main.js:84860:65)'

    expect(highlightStack(frame, true)).not.toContain(dark.fn)

    const isOwnFrame = vi.fn(() => true)
    const html = highlightStack(frame, true, { isOwnFrame })
    expect(isOwnFrame).toHaveBeenCalledWith('/srv/node_modules/karin-plugin-kkk/lib/main.js:84860:65')
    expect(html).toContain(span(dark.fn, 'Render'))
    expect(html).toContain(span(dark.file, 'main.js'))
    expect(html).toContain(span(dark.num, ':84860:65'))
  })

  it('HTML 全程转义 —— 结果进 dangerouslySetInnerHTML', () => {
    const html = highlightStack('Error: <img src=x onerror="alert(1)"> failed', true)

    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('onerror="')
  })

  it('CJK 段落套上正文字体', () => {
    const html = highlightStack('Error: 平台返回了反爬页面', true)

    expect(html).toContain('<span class="font-[HarmonyOS_Sans_SC]">平台返回了反爬页面</span>')
  })
})

describe('stackPalette', () => {
  it('深浅两套每个键都取不同值', () => {
    const light = stackPalette(false)

    for (const key of Object.keys(dark) as Array<keyof typeof dark>) {
      expect(dark[key], key).not.toBe(light[key])
    }
  })

  it('十六进制色全落在暖红底的邻近色相（玫瑰到琥珀），不混入蓝紫', () => {
    const hueOf = (hex: string): number => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      const max = Math.max(r, g, b)
      const d = max - Math.min(r, g, b)
      const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
      return (h * 60 + 360) % 360
    }

    for (const palette of [dark, stackPalette(false)]) {
      for (const [key, color] of Object.entries(palette)) {
        if (!color.startsWith('#')) continue
        const hue = hueOf(color)
        expect(hue >= 330 || hue <= 60, `${key} ${color} hue=${hue.toFixed(0)}`).toBe(true)
      }
    }
  })
})
