import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { RuntimeReport } from '../../ktr/template/other/runtime/components/runtime'
import { runtimeCacheDisabled, runtimeConfigDegraded, runtimeIdle, runtimeLongValues, runtimePreview, runtimeStable } from '../../ktr/template/other/runtime/mock'
import type { RuntimeReportData } from '../../ktr/template/other/runtime/components/types'
import type { PosterContext } from '../../ktr/template/types/ctx'

/**
 * 诊断卡「配置告警」那一段的渲染护栏。
 *
 * 这一段的价值全在「平时不出现、坏了必须刺眼」这一对上，所以两个方向都要钉：
 * 正常那张卡不能凭空多出一句告警，而坏掉时文件名和原因都得真的印在图上
 * —— 少了文件名，用户看到告警也不知道该去改哪个文件。
 *
 * 顺带给 mock.ts 的两个导出上了个消费者：它们原本只有开发面板在用，
 * 契约加字段时漏改 mock 只有 `typecheck:template` 一道闸门看得见。
 */
const ctx = { scale: 1, theme: { mode: 'light' } } as unknown as PosterContext

const render = (data: RuntimeReportData) => renderToStaticMarkup(createElement(RuntimeReport, { data, ctx }))

/** 取英雄位版本号那格的行内字号：`tracking-[-0.08em]` 整张卡只此一处，用它定位就不依赖类名与 style 的先后 */
const heroFontSize = (html: string): number => {
  const tag = html.match(/<div class="[^"]*tracking-\[-0\.08em\][^"]*" style="[^"]*"/)?.[0] ?? ''
  return Number(tag.match(/font-size:(\d+)px/)?.[1] ?? -1)
}

/** 取参数格数值的行内字号：只有 SpecRow 数值位同时带 line-clamp-2 和 -0.02em 行内字距，按出现顺序返回 */
const specValueSizes = (html: string): number[] =>
  [...html.matchAll(/<div class="[^"]*line-clamp-2[^"]*" style="font-size:(\d+)px;letter-spacing:-0\.02em"/g)].map(m => Number(m[1]))

describe('运行诊断卡的配置告警', () => {
  it('一份配置都没坏时整段不画', () => {
    const html = render(runtimeStable)

    expect(html).not.toContain('退回默认值')
    expect(html).not.toContain('cookies.yaml')
  })

  it('坏掉时印出条数、每个文件名、来源和原因', () => {
    const html = render(runtimeConfigDegraded)

    expect(html).toContain('3 份配置正在退回默认值')
    for (const entry of runtimeConfigDegraded.configHealth.files) {
      expect(html).toContain(entry.file)
      expect(html).toContain(entry.reason)
    }
    expect(html).toContain('用户配置')
    expect(html).toContain('默认模板')
  })

  it('告警排在环境摘要之前 —— 这是整张卡上唯一一处要用户动手的信息', () => {
    const html = render(runtimeConfigDegraded)
    const warning = html.indexOf('退回默认值')
    const summary = html.indexOf('环境摘要')

    // 先钉两段都在：`indexOf` 找不到时是 -1，光比大小的话「告警整段没画出来」
    // 也会让这条通过 —— 那正是本文件第一个用例在防的相反情形
    expect(warning).toBeGreaterThan(-1)
    expect(summary).toBeGreaterThan(-1)
    expect(warning).toBeLessThan(summary)
  })

  it('说清插件不会自己改这些文件，否则用户会一直等它自愈', () => {
    const html = render(runtimeConfigDegraded)

    expect(html).toContain('不会自动覆盖')
  })
})

/**
 * 英雄位版本号的字号分档。
 *
 * 照上游按字符数分 200 / 152 / 112 / 80 四档（≤9 / ≤14 / ≤20 / 其余）。钉每档的边界：
 * 分档写错一位，图上没有任何报错，只是版本号莫名大一圈顶出画布或小一圈，光看渲染结果看不出来。
 */
describe('运行诊断卡的版本号字号', () => {
  const withVersion = (pluginVersion: string): RuntimeReportData => ({
    ...runtimeStable,
    identity: { ...runtimeStable.identity, pluginVersion }
  })

  it.each([
    ['2.39.3', 200],
    ['2.46.0-rc', 200],
    ['2.46.0-rc.1', 152],
    ['2.46.0-rc.1+b7', 152],
    ['2.46.0-rc.1+build.7', 112],
    ['2.46.0-rc.1+build.789', 80]
  ])('%s 落在 %ipx 档', (version, size) => {
    expect(heroFontSize(render(withVersion(version)))).toBe(size)
  })

  it('超长取值 mock 的开发版版本号落进最小档', () => {
    expect(heroFontSize(render(runtimeLongValues))).toBe(80)
  })
})

/**
 * 参数格数值的字号自适应：60px 起按估算宽度缩，到 32px 为止，再长交给 line-clamp-2。
 *
 * 钉的是「缩到下限」与「按比例缩」两段都真的生效：漏接 fitValueSize 时长 CPU 型号会以 60px
 * 两行截断，信息丢掉一半，而图上照样没有报错。
 */
describe('运行诊断卡的参数格字号', () => {
  it('正常取值的六格里只有偏长的系统串与 CPU 型号缩小', () => {
    expect(specValueSizes(render(runtimeStable)).slice(0, 6)).toEqual([53, 60, 60, 60, 33, 60])
  })

  it('超长取值缩到 32px 下限，宿主串停在下限之上', () => {
    const [os, , host, , cpu] = specValueSizes(render(runtimeLongValues))
    expect(os).toBe(32)
    expect(cpu).toBe(32)
    expect(host).toBe(36)
  })
})

describe('运行诊断卡的并发与缓存空状态', () => {
  it('刚启动时每一格都写清楚为什么没有数，而不是画 0', () => {
    const html = render(runtimeIdle)

    expect(html).toContain('尚未产生请求')
    expect(html).toContain('未初始化')
    expect(html).toContain('暂无下载任务')
    expect(html).toContain('没有节点在惩罚期')
    expect(html).not.toContain('CDN 测速缓存')
    expect(html).not.toContain('缓存档位')
    expect(html).toContain('当前构建没有可用的变更日志')
  })

  it('正常态的每个并发数字都印出来', () => {
    const html = render(runtimeStable)
    const { cache, download, cdn, parse } = runtimeStable.concurrency

    expect(html).toContain(`命中 ${cache.hits} · 合并 ${cache.coalesced} · 未命中 ${cache.misses}`)
    expect(html).toContain(`${cache.entries} / ${cache.capacity}`)
    expect(html).toContain(`失败缓存 ${cache.negativeEntries} · 进行中 ${cache.inflight}`)
    expect(html).toContain(`${parse.running} / ${parse.concurrency}`)
    expect(html).toContain(`排队 ${parse.queued} · 在办 ${parse.pending}`)
    expect(html).toContain(`每桶上限 ${download.limit}`)
    for (const bucket of download.buckets) expect(html).toContain(`${bucket.running} / ${download.limit}`)
    for (const tier of cache.tiers) expect(html).toContain(tier.detail)
    for (const entry of cdn.penalized) expect(html).toContain(`${entry.reason} ×${entry.failures} · 还避 ${entry.remaining}`)
    for (const probe of cdn.probes) expect(html).toContain(`TTFB ${probe.ttfb}`)
    expect(html).toContain(`CDN 测速缓存 · ${cdn.probedHosts} 个主机`)
    expect(html).toContain(`地址簿记着 ${cdn.resources} 份资源`)
  })

  it('不再画进度条：没有任何按百分比给宽度的元素', () => {
    // 画布根节点自带 width:1440px，进度条的特征是百分比宽度
    expect(render(runtimeStable)).not.toMatch(/style="[^"]*width:[\d.]+%/)
  })

  it('缓存关闭时命中率那格写「已关闭」，不印计数也不画档位', () => {
    const html = render(runtimeCacheDisabled)

    expect(html).toContain('已关闭')
    expect(html).not.toContain('尚未产生请求')
    expect(html).not.toContain('命中 0 · 合并 0 · 未命中 0')
    expect(html).not.toContain('缓存档位')
  })
})

describe('运行诊断卡的发布通道徽章', () => {
  it('预览通道印「预览版」，正式版那张不印', () => {
    expect(render(runtimePreview)).toContain('预览版')
    expect(render(runtimeStable)).not.toContain('预览版')
  })
})
