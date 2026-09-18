import { describe, expect, it } from 'vitest'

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
    const html = highlightStack('    at Render (E:\\Yunzai\\plugins\\kkkkkk-10086\\lib\\module\\utils\\Render.js:120:9)', true)

    expect(html).toContain(span(dark.dim, '    at '))
    expect(html).toContain(span(dark.fn, 'Render'))
    expect(html).toContain(span(dark.dim, 'E:\\Yunzai\\plugins\\kkkkkk-10086\\lib\\module\\utils\\'))
    expect(html).toContain(span(dark.file, 'Render.js'))
    expect(html).toContain(span(dark.num, ':120:9'))
  })

  it('async 修饰符压暗，不吃掉函数名', () => {
    const html = highlightStack('    at async Render (file:///E:/Yunzai/plugins/kkkkkk-10086/lib/module/utils/Render.js:120:9)', true)

    expect(html).toContain(span(dark.dim, 'async '))
    expect(html).toContain(span(dark.fn, 'Render'))
    expect(html).toContain(span(dark.num, ':120:9'))
  })

  it('node_modules 与 node 内部帧整行只用压暗色', () => {
    const stack = [
      '    at Render (E:\\Yunzai\\plugins\\kkkkkk-10086\\lib\\module\\utils\\Render.js:120:9)',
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

  it('行号-only 定位：行号进行列号色，不算进文件名', () => {
    const html = highlightStack('    at foo (E:\\a\\b.ts:12)', true)

    expect(html).toContain(span(dark.file, 'b.ts'))
    expect(html).toContain(span(dark.num, ':12'))
    expect(html).not.toContain(span(dark.file, 'b.ts:12'))
  })

  it('HTML 全程转义 —— 结果进 dangerouslySetInnerHTML', () => {
    const html = highlightStack('Error: <img src=x onerror="alert(1)"> failed', true)

    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('onerror="')
  })

  it('CJK 段落套上 HarmonyOSHans 字体', () => {
    const html = highlightStack('Error: 平台返回了反爬页面', true)

    expect(html).toContain('<span class="font-[HarmonyOSHans-Regular]">平台返回了反爬页面</span>')
  })
})

describe('stackPalette', () => {
  it('深浅两套每个键都取不同值', () => {
    const light = stackPalette(false)

    for (const key of Object.keys(dark) as Array<keyof typeof dark>) {
      expect(dark[key], key).not.toBe(light[key])
    }
  })
})
