import { createElement, type ComponentProps } from 'react'
import { prerender } from 'react-dom/static'
import { describe, expect, it } from 'vitest'

import { DefaultLayout } from '../../ktr/template/components/DefaultLayout'
import type { PosterContext } from '../../ktr/template/types/ctx'

/**
 * 页脚发布渠道徽章的渲染护栏。
 *
 * 开发面板的普通 mock 不带 ctx，画不出页脚，「本地版徽章」这条分支只有这里在守。
 * 期望值写字面量，不引 `RELEASE_TYPE_LABEL`：拿被测常量当答案，常量改错了也照样绿。
 */
type FooterVersion = NonNullable<PosterContext['version']>

const baseVersion = {
  plugin: 'yunzai-plugin',
  pluginName: 'kkk',
  pluginVersion: '2.41.0',
  poweredBy: 'TRSS-Yunzai',
  frameworkVersion: '3.1.6',
  releaseType: 'Local'
} satisfies FooterVersion

const CHANNEL_LABELS = ['正式版', '预览版', '开发版', '本地版']

/**
 * 渲染只带页脚的 DefaultLayout。
 *
 * @param version 页脚版本信息
 * @param mode 明暗主题
 * @returns 去掉 React 文本分隔注释后的 HTML
 */
const renderFooter = async (version: FooterVersion, mode: 'light' | 'dark'): Promise<string> => {
  const ctx: PosterContext = { scale: 1, theme: { mode }, version }
  // children 走第三个参数（oxlint no-children-prop），createElement 的重载看不见它，只好断 props
  const props = { ctx } as ComponentProps<typeof DefaultLayout>
  const { prelude } = await prerender(createElement(DefaultLayout, props, createElement('main', null, '正文')))
  // React 在相邻文本节点间插 `<!-- -->`，`v{pluginVersion}` 会被切成两段
  return (await new Response(prelude).text()).replaceAll('<!-- -->', '')
}

describe.each(['light', 'dark'] as const)('页脚渠道徽章（%s）', (mode) => {
  it('本地版印「本地版」并带 Laptop 图标，没有设计署名', async () => {
    const html = await renderFooter({ ...baseVersion, hasUpdate: false }, mode)

    expect(html).toContain('本地版')
    expect(html).toContain('lucide-laptop')
    for (const label of CHANNEL_LABELS.filter(label => label !== '本地版')) expect(html).not.toContain(label)
    expect(html).not.toContain('lucide-info')
    expect(html).not.toContain('有可用更新')
    expect(html).not.toContain('Design By')
    expect(html).toContain('v2.41.0')
    // 品牌名与版本号之间恰好两个 <span>：徽章文字那个加版本号自己；多出来就是徽章行里画了别的东西
    const between = html.slice(html.indexOf('>kkk</span>'), html.indexOf('v2.41.0'))
    expect(between.match(/<span\b/g)).toHaveLength(2)
  })

  it('Dev 印「开发版」并带 Info 图标', async () => {
    const html = await renderFooter({ ...baseVersion, releaseType: 'Dev' }, mode)

    expect(html).toContain('开发版')
    expect(html).toContain('lucide-info')
  })

  it('本地版但有更新时印「有可用更新」，不出 Laptop 图标', async () => {
    const html = await renderFooter({ ...baseVersion, hasUpdate: true }, mode)

    expect(html).toContain('有可用更新')
    expect(html).not.toContain('lucide-laptop')
    for (const label of CHANNEL_LABELS) expect(html).not.toContain(label)
  })

  it('Stable 印「正式版」与设计署名，本地版没有署名', async () => {
    const stable = await renderFooter({ ...baseVersion, releaseType: 'Stable' }, mode)
    expect(stable).toContain('正式版')
    expect(stable).toContain('lucide-circle-check-big')
    expect(stable).toContain('Design By')

    const local = await renderFooter(baseVersion, mode)
    expect(local).not.toContain('Design By')
  })

  it('master 带本地改动时同时印「正式版」与 -dirty 后缀', async () => {
    const html = await renderFooter({ ...baseVersion, releaseType: 'Stable', dirty: true }, mode)

    expect(html).toContain('正式版')
    expect(html).toContain('-dirty')
    expect(html).not.toContain('开发版')
  })
})
