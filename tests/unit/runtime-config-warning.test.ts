import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { RuntimeReport } from '../../ktr/template/other/runtime/components/runtime'
import { runtimeConfigDegraded, runtimeStable } from '../../ktr/template/other/runtime/mock'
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

/** 取英雄位版本号那格的行内字号：-0.08em 的字距整张卡只此一处，用它定位就不依赖 style 里两条声明的先后 */
const heroFontSize = (html: string): number => {
  const style = html.match(/style="[^"]*letter-spacing:-0\.08em[^"]*"/)?.[0] ?? ''
  return Number(style.match(/font-size:(\d+)px/)?.[1] ?? -1)
}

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
 * 英雄位版本号的字号自适应。
 *
 * 钉的是「负字距要算进宽度估算」：这一格印着 -0.08em 的负字距，漏算它就把实占 1144px 的
 * 11 字预发布版本号估成 1320px、判成顶破 1200px 的格子，于是白降一档字号 —— 图上没有任何
 * 报错，只是版本号莫名比该有的小一圈，光看渲染结果看不出来，所以只能在这里按像素钉死。
 */
describe('运行诊断卡的版本号字号', () => {
  const withVersion = (pluginVersion: string): RuntimeReportData => ({
    ...runtimeStable,
    identity: { ...runtimeStable.identity, pluginVersion }
  })

  it('11 字的预发布版本号算上负字距仍放得下，不许降档', () => {
    expect(heroFontSize(render(withVersion('2.46.0-rc.1')))).toBe(200)
  })

  it('真放不下时按带字距的宽度缩，不多缩一截', () => {
    // 19 字：带字距估 1976px 缩到 121px；漏算字距会估成 2280px，一路多缩到 105px
    expect(heroFontSize(render(withVersion('2.46.0-rc.1+build.7')))).toBe(121)
  })
})
