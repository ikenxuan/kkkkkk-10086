import type { EChartsCoreOption } from 'echarts/core'
import React from 'react'
import { renderToReadableStream } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import {
  buildBoxplotOption,
  buildBucketOption,
  buildDurationCurveOption,
  buildHeatmapOption,
  buildPlatformDonutOption,
  buildPlatformHourOption,
  buildPlatformLegend,
  buildSilenceBucketsOption,
  buildTrendLineOption,
  buildWeekdayOption,
  buildWorkTypeLegend
} from '../../ktr/template/statistics/components/chartPresets'
import { axisLabelStyle, CHART_FONT_FAMILY, getChartPalette, renderChartToSVG, withAlpha, WORK_TYPE_META } from '../../ktr/template/statistics/components/chartTheme'
import { SSRChart } from '../../ktr/template/statistics/components/SSRChart'

/** 一份最小的饼图配置，够触发真实的布局与文本渲染 */
const pieOption = (color: string) => ({
  series: [
    {
      type: 'pie',
      radius: ['40%', '60%'],
      label: { show: true, formatter: '{b} {d}%' },
      data: [
        { name: '抖音', value: 12, itemStyle: { color } },
        { name: '哔哩哔哩', value: 7, itemStyle: { color: '#fb7299' } }
      ]
    }
  ]
})

const renderReact = async (element: React.ReactElement): Promise<string> => {
  const stream = await renderToReadableStream(element)
  await stream.allReady
  return await new Response(stream).text()
}

describe('图表基座', () => {
  it('纯 Node 无 DOM 下能出 SVG', () => {
    expect(typeof document).toBe('undefined')
    const svg = renderChartToSVG(pieOption('#8b5cf6'), 1200, 900)
    expect(svg).toMatch(/^<svg /)
    expect(svg).toContain('</svg>')
  })

  it('产物是静态图形：没有脚本、没有 foreignObject', () => {
    const svg = renderChartToSVG(pieOption('#8b5cf6'), 1200, 900)
    expect(svg).not.toMatch(/<script/i)
    expect(svg).not.toMatch(/<foreignObject/i)
    // 文字必须是真 <text>，否则海报里的字体不会生效
    expect(svg).toMatch(/<text/i)
    expect(svg).toMatch(/font-family/i)
  })

  it('配色按明暗切换，且都是 hex —— zrender 不认 oklch', () => {
    for (const dark of [true, false]) {
      const palette = getChartPalette(dark)
      for (const value of Object.values(palette)) {
        expect(value, `${dark ? 'dark' : 'light'} 色板含非 hex 值`).toMatch(/^#[0-9a-fA-F]{3,8}$/)
      }
    }
    expect(getChartPalette(true).text).not.toBe(getChartPalette(false).text)
  })

  it('同一份 option 反复渲染结果稳定，且不残留实例', () => {
    const first = renderChartToSVG(pieOption('#8b5cf6'), 600, 400)
    for (let i = 0; i < 30; i++) renderChartToSVG(pieOption('#8b5cf6'), 600, 400)
    const last = renderChartToSVG(pieOption('#8b5cf6'), 600, 400)

    // ECharts 的 class 前缀走全局自增计数，会随渲染次数变化，
    // 所以比较形状而不是整串；几何数据必须完全一致。
    const strip = (svg: string) => svg.replace(/zr\d+-cls-\d+/g, 'zrN-cls-N')
    expect(strip(last)).toBe(strip(first))
  })
})

describe('SSRChart 组件', () => {
  it('React 19 SSR 下注入完整 SVG，且页面里没有脚本', async () => {
    const html = await renderReact(
      React.createElement(SSRChart, { option: pieOption('#8b5cf6'), width: 600, height: 400, className: 'my-chart' })
    )

    expect(html).not.toMatch(/<script/i)
    expect(html).toContain('<svg')
    expect(html).toContain('my-chart')
    expect(html).toContain('font-family')
    // ECharts 的多行标签是拆成多个 <text> 出的，这里只验证文本确实落地了
    expect(html).toContain('抖音')
  })

  it('同页两张图互不干扰（无 id 冲突，class 前缀各自独立）', async () => {
    const html = await renderReact(
      React.createElement(
        'div',
        null,
        React.createElement(SSRChart, { option: pieOption('#8b5cf6'), width: 600, height: 400 }),
        React.createElement(SSRChart, { option: pieOption('#fb7299'), width: 600, height: 400 })
      )
    )

    expect((html.match(/<svg/g) ?? []).length).toBe(2)
    // ECharts 不给根节点写 id，所以不存在同页 id 撞车
    expect(html).not.toMatch(/<svg[^>]*\sid="/)
  })
})

/**
 * 每个 preset 都真渲染一遍。
 *
 * 判据比「不抛错」严两档：漏注册的图表/组件不会抛错，只会静默画不出图形，
 * 所以既要断言产物里有真实图元（`<path` / `<rect` / `<text`），
 * 也要把 ECharts 的 console.error/warn 当成失败 —— 缺组件的告警只从那条路出来。
 */
describe('chartPresets 全量渲染', () => {
  const palette = getChartPalette(false)

  const cases: Array<[string, () => EChartsCoreOption]> = [
    ['平台环形图', () => buildPlatformDonutOption([{ platform: 'douyin', count: 12 }, { platform: 'bilibili', count: 7 }], false, { width: 600, height: 600 }, '次解析')],
    ['趋势折线', () => buildTrendLineOption([{ date: '2026-09-01', count: 3 }, { date: '2026-09-02', count: 9 }], false, { baseline: 5, baselineLabel: '日均', splitFrom: '2026-09-02' })],
    ['分桶直方图', () => buildBucketOption([{ label: '1-10', count: 4 }, { label: '11-50', count: 9 }], false, { yName: '群数' })],
    ['星期柱状图', () => buildWeekdayOption([3, 5, 0, 8, 2, 9, 1], false)],
    ['沉默分档', () => buildSilenceBucketsOption([{ label: '≤1天', count: 6 }, { label: '2-7天', count: 3 }, { label: '8-30天', count: 2 }, { label: '>30天', count: 1 }], false)],
    ['平台×时段堆叠柱', () => buildPlatformHourOption([{ platform: 'douyin', values: Array.from({ length: 24 }, (_, h) => h) }], false)],
    ['热力图', () => buildHeatmapOption({ xLabels: ['A', 'B'], yLabels: ['X', 'Y'], cells: [[0, 0, 3], [1, 1, 7]], max: 7 }, false)],
    ['箱线图', () => buildBoxplotOption([{ label: '小群', count: 120, box: [1, 3, 5, 9, 14] }], false, '人均次数')],
    ['耗时累计曲线', () => buildDurationCurveOption({ buckets: [{ label: '0-1s', upper: '≤1s', count: 5 }, { label: '1-3s', upper: '≤3s', count: 8 }] }, false)]
  ]

  it.each(cases)('%s 能画出真实图元且 ECharts 零告警', (_name, build) => {
    const errors: unknown[][] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { errors.push(args) })

    let svg: string
    try {
      svg = renderChartToSVG(build(), 1200, 800)
    } finally {
      errorSpy.mockRestore()
      warnSpy.mockRestore()
    }

    expect(errors, `ECharts 告警视为失败：${JSON.stringify(errors)}`).toHaveLength(0)
    expect(svg).toMatch(/^<svg /)
    expect(svg).toMatch(/<(path|rect)/)
    expect(svg).toMatch(/<text/)
  })

  it('两个 HTML 图例构造器给出可直接渲染的行', () => {
    const platformRows = buildPlatformLegend([{ platform: 'douyin', count: 12 }, { platform: 'bilibili', count: 4 }], false)
    expect(platformRows).toHaveLength(2)
    for (const row of platformRows) {
      expect(row.color).toMatch(/^#[0-9a-fA-F]{3,8}$/)
      expect(row.logo).toMatch(/^\/image\//)
      expect(row.percent).toMatch(/^\d+\.\d$/)
    }
    expect(platformRows[0]!.name).toBe('抖音')

    // 同一形态出现多次只保留第一行，否则图例会重复列同一个标签
    const workTypeRows = buildWorkTypeLegend([{ workType: 'video', count: 9 }, { workType: 'video', count: 3 }, { workType: 'gallery', count: 2 }])
    expect(workTypeRows.map((row) => row.key)).toEqual(['video', 'gallery'])
    expect(workTypeRows[0]!.label).toBe('视频')
  })

  it('色板与形态色表全是 hex，且轴样式带上海报字体', () => {
    for (const value of Object.values(WORK_TYPE_META)) {
      expect(value.color, `${value.label} 的色值不是 hex`).toMatch(/^#[0-9a-fA-F]{3,8}$/)
    }
    expect(axisLabelStyle(palette).fontFamily).toBe(CHART_FONT_FAMILY)
    // withAlpha 刻意不产出 8 位 hex：zrender 只认 #RGB / #RRGGBB
    expect(withAlpha('#8b5cf6', 0.5)).toBe('rgba(139, 92, 246, 0.5)')
    expect(withAlpha('#abc', 1)).toBe('rgba(170, 187, 204, 1)')
  })
})
