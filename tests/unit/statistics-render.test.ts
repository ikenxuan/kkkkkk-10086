import { createElement } from 'react'
import { prerender } from 'react-dom/static'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GroupStatisticsData } from '../../ktr/template/statistics/group/components/types'
import { GroupStatistics } from '../../ktr/template/statistics/group/components/GroupStatistics'
import { groupFresh, groupFull, groupMinimal } from '../../ktr/template/statistics/group/mock'
import type { GlobalStatisticsData } from '../../ktr/template/statistics/global/components/types'
import { GlobalStatistics } from '../../ktr/template/statistics/global/components/GlobalStatistics'
import { statisticsGlobalBasic, statisticsGlobalLongText } from '../../ktr/template/statistics/global/mock'
import type { PosterContext } from '../../ktr/template/types/ctx'
import { buildDitherAvatar } from '../../src/module/utils/render/dither-avatar'
import { aggregateGlobal } from '../../src/module/utils/statistics/statistics-aggregate'

/**
 * 统计海报的整树 SSR 冒烟护栏。
 *
 * 存在的理由：ECharts 漏注册组件**不会抛错**，只是那一类图静默画不出来
 * （漏掉 `TreemapChart` → 「内容形态」整块空白，卡片和标题照常在）。
 * `template-mocks.test.ts` 只查渲染结果里有没有脏值，看不出「渲染成功但图是空的」，
 * 所以这里把「图表条数 + 每张图真画出了图形 + ECharts 告警算失败」绑在一起。
 */

const ctx: PosterContext = { scale: 1, theme: { mode: 'light' } }

const render = async (data: GroupStatisticsData): Promise<string> => {
  const { prelude } = await prerender(createElement(GroupStatistics, { data, ctx }))
  return await new Response(prelude).text()
}

const renderGlobal = async (data: GlobalStatisticsData): Promise<string> => {
  const { prelude } = await prerender(createElement(GlobalStatistics, { data, ctx }))
  return await new Response(prelude).text()
}

/**
 * 取出所有图表级 svg。
 *
 * 不用「宽度 ≥ N」这种阈值区分：半宽卡的画布只有 572px，而装饰性 svg
 * （杂色滤镜、页脚 logo、lucide 图标）本来就没写 width。ECharts 的 SVG 渲染器
 * 固定输出 `version="1.1" baseProfile="full"` 这组签名，认它最准，
 * 将来往海报里加装饰图也不会误伤。
 */
const extractChartSvgs = (html: string): string[] =>
  [...html.matchAll(/<svg[^>]*>[\s\S]*?<\/svg>/g)].map(match => match[0]).filter(block => /baseProfile="full"/.test(block))

/** 图形元素：每条 series 至少要留下这些东西之一 */
const hasGeometry = (svg: string): boolean => /<(path|rect|circle|polyline|polygon)\b/.test(svg)

/** React 把属性里的 `&` 转义成 `&amp;`，mock 里的 QQ 头像直链正好带查询串 */
const escapeAttribute = (value: string): string => value.replace(/&/g, '&amp;')

let consoleError: ReturnType<typeof vi.spyOn>
let consoleWarn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  consoleError.mockRestore()
  consoleWarn.mockRestore()
  vi.useRealTimers()
})

/** ECharts 缺注册时的告警文案，命中即视为失败 */
const echartsComplaints = (): string[] =>
  [...consoleError.mock.calls, ...consoleWarn.mock.calls]
    .map((args: unknown[]) => args.map(arg => String(arg)).join(' '))
    .filter(text => /not imported|Please import it first|is used but not imported/i.test(text))

describe('群统计海报', () => {
  it.each([
    // 七张图：平台分布 / 解析趋势 / 活跃时段 / 周内分布 / 内容形态 / 平台×时段 / 解析耗时。
    // 「活跃用户」不走 ECharts —— 那个版式（头像占一列、名字在进度条上方）类目轴表达不了
    ['完整形态', groupFull, 7],
    ['刚装几天的小群', groupMinimal, 7],
    // 老库升级当天只有累计量，按天/按小时的维度一条都没攒到，只画得出平台分布
    ['老库刚升级', groupFresh, 1]
  ])('%s：该出的图都出得来，且没有 ECharts 缺注册告警', async (_name, data, expected) => {
    const charts = extractChartSvgs(await render(data))

    expect(echartsComplaints()).toEqual([])
    expect(charts).toHaveLength(expected)
    for (const chart of charts) expect(hasGeometry(chart), '有图表只剩坐标轴，没画出任何图形').toBe(true)
  })

  it('空维度落到占位卡，而不是一张空图', async () => {
    const html = await render(groupFresh)

    expect(html).toContain('暂无数据')
    // 空维度必须说清是「还没攒到」而不是「这个群没人用」
    expect(html).toContain('该维度从本次升级开始累计，先攒几天再来看')
  })

  it('活跃用户排行里每个人的名字和头像都渲染出来了', async () => {
    const html = await render(groupFull)

    for (const user of groupFull.topUsers) {
      expect(html, `${user.userId} 的名字没渲染出来`).toContain(user.name)
      expect(html, `${user.userId} 的头像没渲染出来`).toContain(escapeAttribute(user.avatar))
    }
  })

  it('生产端现生成的 dither 头像能原样进 img', async () => {
    // mock 里那一格是同形态的占位 data URI（mock 不能 import src/），真货只有这里喂得进来
    const avatar = buildDitherAvatar('A1B2C3D4E5F60718293A4B5C6D7E8F90')
    const first = groupFull.topUsers[0]
    if (!first) throw new Error('groupFull 的 topUsers 为空，这条用例要跟着 mock 一起更新')
    const html = await render({ ...groupFull, topUsers: [{ ...first, avatar }] })

    expect(html).toContain(avatar)
  })

  it('群页眉使用对应群的 dither 头像，而不是用成员图代替', async () => {
    const avatar = buildDitherAvatar('guild-A')
    const html = await render({ ...groupFull, groupId: 'guild-A', groupAvatar: avatar })
    const headerAvatar = html.match(/<img\b[^>]*\balt="群头像"[^>]*>/)?.[0]

    expect(headerAvatar).toBeDefined()
    expect(headerAvatar).toContain(`src="${escapeAttribute(avatar)}"`)
  })

  it('媒体统计区块按 mediaMetrics 在不在决定渲不渲染', async () => {
    // 上游没有这张卡，同步上游时最容易被整块抹掉，用两份 mock 的差异钉住
    expect(await render(groupFull)).toContain('媒体统计')
    expect(await render(groupMinimal)).not.toContain('媒体统计')
  })
})

/**
 * 老库刚升级的全局形态：累计表在，按天 / 按形态 / 按耗时的维度一条都没攒到。
 *
 * 只覆盖旧累计表仍有数据、其余维度为空的兼容场景，不能代替真实空聚合。
 */
const globalFresh: GlobalStatisticsData = {
  ...statisticsGlobalBasic,
  trend: statisticsGlobalBasic.trend.map((point) => ({ ...point, count: 0 })),
  trendCompleteFrom: undefined,
  dailyAverage: 0,
  platformTrend: { dates: [], series: [] },
  weekday: [0, 0, 0, 0, 0, 0, 0],
  topGroups: [],
  sizeBuckets: statisticsGlobalBasic.sizeBuckets.map((bucket) => ({ ...bucket, count: 0 })),
  groupGrowth: [],
  userActivity: { ...statisticsGlobalBasic.userActivity, cells: [], max: 0 },
  groupActivity: [],
  silenceBuckets: statisticsGlobalBasic.silenceBuckets.map((bucket) => ({ ...bucket, count: 0 })),
  workTypes: [],
  metrics: [],
  mediaMetrics: undefined
}

describe('全局统计海报', () => {
  it.each([
    ['常规体量', statisticsGlobalBasic],
    ['大号数据 + 超长文本', statisticsGlobalLongText]
  ])('%s：主趋势显示固定群口径说明，不显示旧回填说明', async (_name, data) => {
    const html = await renderGlobal(data)

    expect(data.trendCompleteFrom).toBeUndefined()
    expect(html).toContain('仅统计已记录的群解析；无记录日期按 0 显示，不代表当天没有使用或记录完整。')
    expect(html).not.toContain('旧版回填数据')
    expect(echartsComplaints()).toEqual([])
  })

  it('真实空聚合仍显示趋势空态和固定群口径说明', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-03-15T12:00:00Z'))
    const aggregated = aggregateGlobal({
      allStats: [],
      historyData: [],
      firstSeen: [],
      workTypeRows: [],
      metricRows: []
    })
    const data: GlobalStatisticsData = {
      ...aggregated,
      generatedAt: '2026-03-15 12:00',
      topGroups: []
    }

    expect(aggregated.topGroupRows).toEqual([])
    expect(data).toMatchObject({
      totalGroups: 0,
      totalUsers: 0,
      totalParses: 0,
      activePlatforms: 0,
      platformData: [],
      dailyAverage: 0,
      workTypes: [],
      metrics: []
    })
    expect(data.trend).toHaveLength(30)
    expect(data.trend[0]).toEqual({ date: '2026-02-14', count: 0 })
    expect(data.trend[29]).toEqual({ date: '2026-03-15', count: 0 })
    expect(data.trend.map((point) => point.count)).toEqual(Array(30).fill(0))
    expect(data.trendCompleteFrom).toBeUndefined()
    expect(data.mediaMetrics).toBeUndefined()

    const html = await renderGlobal(data)

    expect(html).toContain('暂无趋势数据')
    expect(html).toContain('仅统计已记录的群解析；无记录日期按 0 显示，不代表当天没有使用或记录完整。')
    expect(html).not.toContain('旧版回填数据')
    expect(html).not.toContain('媒体统计')
    expect(echartsComplaints()).toEqual([])
  })

  it('旧调用方传完整起点时仍保留回填分段说明', async () => {
    const html = await renderGlobal({ ...statisticsGlobalBasic, trendCompleteFrom: '2026-09-07' })

    expect(html).toContain('旧版回填数据')
    expect(html).toContain('仅统计已记录的群解析；无记录日期按 0 显示，不代表当天没有使用或记录完整。')
    expect(echartsComplaints()).toEqual([])
  })

  it.each([
    // 十一张图：平台分布 / 解析趋势 / 平台趋势 / 内容形态 / 解析耗时 / 群规模 / 群组增长 / 用户活跃度 / 群组活跃度 / 周内分布 / 群沉默分布
    ['常规体量', statisticsGlobalBasic, 11],
    ['大号数据 + 超长文本', statisticsGlobalLongText, 11],
    // 只剩累计表撑得起的那一张
    ['老库刚升级', globalFresh, 1]
  ])('%s：该出的图都出得来，且没有 ECharts 缺注册告警', async (_name, data, expected) => {
    const charts = extractChartSvgs(await renderGlobal(data))

    expect(echartsComplaints()).toEqual([])
    expect(charts).toHaveLength(expected)
    for (const chart of charts) expect(hasGeometry(chart), '有图表只剩坐标轴，没画出任何图形').toBe(true)
  })

  it('趋势没数据时落到占位文案，而不是一张空图', async () => {
    expect(await renderGlobal(globalFresh)).toContain('暂无趋势数据')
  })

  it('群组排行里每个群的名字和头像都渲染出来了', async () => {
    const html = await renderGlobal(statisticsGlobalBasic)

    for (const group of statisticsGlobalBasic.topGroups) {
      expect(html, `${group.groupId} 的群名没渲染出来`).toContain(group.name)
      expect(html, `${group.groupId} 的头像没渲染出来`).toContain(escapeAttribute(group.avatar))
    }
  })

  it('生产端现生成的 dither 头像能原样进 img', async () => {
    // 群号取不到头像时调用点现生成一张，mock 里那格是同形态的占位 data URI，真货只有这里喂得进来
    const avatar = buildDitherAvatar('604218873')
    const first = statisticsGlobalBasic.topGroups[0]
    if (!first) throw new Error('statisticsGlobalBasic 的 topGroups 为空，这条用例要跟着 mock 一起更新')
    const html = await renderGlobal({ ...statisticsGlobalBasic, topGroups: [{ ...first, avatar }] })

    expect(html).toContain(avatar)
  })

  it('媒体统计区块按 mediaMetrics 在不在决定渲不渲染', async () => {
    // 上游没有这张卡，同步上游时最容易被整块抹掉
    expect(await renderGlobal(statisticsGlobalBasic)).toContain('媒体统计')
    expect(await renderGlobal(globalFresh)).not.toContain('媒体统计')
  })
})
