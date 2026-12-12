import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement, type ComponentProps } from 'react'
import { prerender } from 'react-dom/static'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { templateFonts } from '@/module/utils/render/template-fonts'

import { DefaultLayout } from '../../ktr/template/components/DefaultLayout'
import type { PosterContext } from '../../ktr/template/types/ctx'
import { readAdvances } from '../helpers/font-metrics'
import { readWorkingSources } from '../helpers/source-files'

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
const renderFooter = async (version: FooterVersion | undefined, mode: 'light' | 'dark'): Promise<string> => {
  const ctx: PosterContext = { scale: 1, theme: { mode }, version }
  // children 走第三个参数（oxlint no-children-prop），createElement 的重载看不见它，只好断 props
  const props = { ctx } as ComponentProps<typeof DefaultLayout>
  const { prelude } = await prerender(createElement(DefaultLayout, props, createElement('main', null, '正文')))
  // React 在相邻文本节点间插 `<!-- -->`，`v{pluginVersion}` 会被切成两段
  return (await new Response(prelude).text()).replaceAll('<!-- -->', '')
}

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const layoutPath = join(repositoryRoot, 'ktr/template/components/DefaultLayout.tsx')

/** 缩放档样本：p-31…p-42 照面板数据；p-43 守「· 本地已修改」估宽，p-44 守 JiuLi 图标的额外宽度 */
const SAMPLES = {
  'p-31': ['Stable', false, '2.41.0', 2, false, '20cff95c', 'TRSS-Yunzai', '3.1.3'],
  'p-32': ['Stable', false, '2.41.10', 0, true, '20cff95c', 'Miao-Yunzai', '3.1.10'],
  'p-33': ['Stable', true, '2.41.10', 2, true, '20cff95c', 'Yunzai-NG', '3.1.10'],
  'p-34': ['Stable', true, '2.41.0', 0, false, '20cff95c', 'Yunzai-NG', '3.1.3'],
  'p-35': ['Preview', false, '2.42.0-rc.12', 0, true, '20cff95c', 'Miao-Yunzai', '3.1.10'],
  'p-36': ['Local', false, '2.41.0', 0, false, undefined, 'Karin', '3.1.3'],
  'p-37': ['Stable', false, '2.41.10', 2, true, '20cff95c', 'TRSS-Yunzai-NG', '3.1.10'],
  'p-38': ['Stable', false, '2.42.0-rc.123', 2, true, '20cff95c', 'Miao-Yunzai', '3.1.10'],
  'p-39': ['Stable', false, '2.42.0-beta.100', 2, true, '20cff95c', 'Miao-Yunzai', '3.1.10'],
  'p-40': ['Stable', false, '2.42.0-beta.10.20.30.40.50.60', 2, true, '20cff95c', 'Miao-Yunzai', '3.1.10'],
  'p-41': ['Stable', false, '2.41.10', 2, true, '20cff95c', 'Super-Long-Fork-X-Yunzai', '3.1.10'],
  'p-42': ['Dev', true, '2.41.0', 0, true, undefined, 'TRSS-Yunzai', '3.1.3'],
  'p-43': ['Stable', true, '2.41.0', 2, true, undefined, 'TRSS-Yunzai-NG', '3.1.3'],
  'p-44': ['Stable', true, '2.42.0-rc.1', 2, true, '20cff95c', 'JiuLi', '3.1.10']
} satisfies Record<string, [FooterVersion['releaseType'], boolean, string, number, boolean, string | undefined, string, string]>

/**
 * 把样本表的一行展开成页脚版本信息。
 * @param name 样本名
 * @returns 公共字段与 r0/gen.cjs 一致的版本信息
 */
const sample = (name: keyof typeof SAMPLES): FooterVersion => {
  const [releaseType, hasUpdate, pluginVersion, commitsAhead, dirty, commitId, poweredBy, frameworkVersion] = SAMPLES[name]
  return { plugin: 'yunzai-plugin', pluginName: 'kkk', pluginVersion, poweredBy, frameworkVersion, hasUpdate, dirty, releaseType, commitsAhead, ...(commitId ? { commitId } : {}) }
}

const FOOTER_ROW = /<div class="flex relative justify-center items-center space-x-8([^"]*)"(?: style="([^"]*)")?>/g

/** 缩放类：scale-*、transform*、任意值写法的 zoom/transform；按空白分隔的整个 token 判，`origin-top`、`shrink-0` 不算 */
const SCALE_CLASS = /(^|\s)-?(scale(-[xyz])?-\S+|transform(-\S+)?|\[(zoom|transform):[^\]]*\])(?=\s|$)/

/**
 * 断言值存在并收窄类型；不用非空断言，缺了就让用例带着名字红。
 * @param value 要检查的值
 * @param what 缺失时报错里的名字
 * @returns 原值
 */
const must = <T>(value: T | undefined | null, what: string): T => {
  if (value === undefined || value === null) throw new Error(`没找到 ${what}`)
  return value
}

/**
 * 页脚行在 HTML 里恰好一处，取它的类名尾巴与 style。
 * @param html renderFooter 的输出
 * @returns 类名里 `space-x-8` 之后的部分，与 style 属性值（没有就是 undefined）
 */
const footerRow = (html: string): { tail: string, style: string | undefined } => {
  const matches = [...html.matchAll(FOOTER_ROW)]
  expect(matches).toHaveLength(1)
  return { tail: matches[0][1], style: matches[0][2] }
}

/**
 * 取根元素的开标签。prerender 会把 `<img>` 的 `<link rel="preload">` 提到最前，先跳过它们再锚开头。
 * @param html renderFooter 的输出
 * @returns 根 div 的开标签
 */
const rootOpeningTag = (html: string): string => must(html.replace(/^(?:<link [^>]*>)*/, '').match(/^<div[^>]*>/)?.[0], '根开标签')

/**
 * 解析 DefaultLayout.tsx 源码，按名字取模块级 const 的初始值；被测常量不导出，只能从源码抠。
 * @param name 变量名
 * @returns 初始值表达式与所在源文件
 */
const layoutConstant = (name: string): { init: ts.Expression, source: ts.SourceFile } => {
  const source = ts.createSourceFile('DefaultLayout.tsx', readFileSync(layoutPath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return { init: must(declaration.initializer, `${name} 的初始值`), source }
    }
  }
  throw new Error(`DefaultLayout.tsx 里没有模块级 const ${name}`)
}

/**
 * 取 `FOOTER_CHAR_EM` 字宽表：每项必须是单字符字符串键配数字字面量，形状不符直接抛。
 * @returns 按源码顺序的「字符 → em」条目（不去重，删一项条数就少一）
 */
const charTable = (): [string, number][] => {
  const { init } = layoutConstant('FOOTER_CHAR_EM')
  if (!ts.isObjectLiteralExpression(init)) throw new Error('FOOTER_CHAR_EM 不是对象字面量')
  return init.properties.map(property => {
    if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name) || !ts.isNumericLiteral(property.initializer)) throw new Error(`FOOTER_CHAR_EM 有不是「字符串键: 数字」的项：${property.getText()}`)
    return [property.name.text, Number(property.initializer.text)]
  })
}

/**
 * 取值为数字字面量的模块级常量。
 * @param name 变量名
 * @returns 常量值
 */
const numericConstant = (name: string): number => {
  const { init } = layoutConstant(name)
  if (!ts.isNumericLiteral(init)) throw new Error(`${name} 不是数字字面量`)
  return Number(init.text)
}

/**
 * 按包名取字体包里的文件；包改名时 find 落空、用例大声红。
 * @param name 字体包名
 * @param file 包内相对路径
 * @returns 字体文件绝对路径
 */
const fontFile = (name: string, file: string): string => join(must(templateFonts.find(font => font.name === name), `字体包 ${name}`).root, file)
const harmonyBold = fontFile('@lobehub/webfont-harmony-sans-sc', 'fonts/HarmonyOS_Sans_SC_Bold.woff')
const geistMonoRegular = fontFile('@lobehub/webfont-geist-mono', 'fonts/GeistMono-Regular.otf')
const geistMonoBold = fontFile('@lobehub/webfont-geist-mono', 'fonts/GeistMono-Bold.otf')
const HEX_DIGITS = [...'0123456789abcdef'].map(char => char.charCodeAt(0))

describe.each(['light', 'dark'] as const)('页脚渠道徽章（%s）', (mode) => {
  it.each([
    ['JiuLi', '/image/jiuli-logo.gif', '/image/frame-logo.png', 'w-auto h-19'],
    ['TRSS-Yunzai', '/image/frame-logo.png', '/image/jiuli-logo.gif', 'w-auto h-18 rounded-[16px]'],
    ['Miao-Yunzai', '/image/frame-logo.png', '/image/jiuli-logo.gif', 'w-auto h-18 rounded-[16px]']
  ])('%s 使用对应的本地图标，插件保留上游留白', async (poweredBy, logo, otherLogo, logoClass) => {
    const html = await renderFooter({ ...baseVersion, poweredBy }, mode)
    const images = html.match(/<img\b[^>]*>/g) ?? []
    const frameworkImages = images.filter(image => image.includes(`src="${logo}"`) && !image.includes('aria-hidden="true"'))
    const pluginMarks = (html.match(/<svg\b[^>]*>/g) ?? []).filter(svg => svg.includes('viewBox="0 0 230 221"'))

    expect(frameworkImages).toHaveLength(1)
    expect(frameworkImages[0]).toContain(`class="${logoClass}"`)
    expect(pluginMarks).toHaveLength(2)
    for (const mark of pluginMarks) expect(mark).toContain('class="w-auto h-18"')
    expect(html).toContain('class="flex items-end h-18 space-x-8"')
    expect(html).not.toContain(otherLogo)
    expect(html).toContain('>Power By</span>')
    if (poweredBy === 'JiuLi') expect(html).toContain('>JiuLi</span>')
  })

  it('没有版本信息时关闭品牌页脚', async () => {
    const html = await renderFooter(undefined, mode)

    expect(html).toContain('正文')
    expect(html).toContain('<div class="h-24"></div>')
    expect(html).not.toContain('Power By')
    expect(html).not.toContain('/image/frame-logo.png')
    expect(html).not.toContain('/image/jiuli-logo.gif')
  })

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

  it.each([
    ['只有领先', { commitsAhead: 2 }],
    ['只有未提交改动', { dirty: true }],
    ['两者都有', { commitsAhead: 12, dirty: true }]
  ])('%s时状态行追加琥珀色「本地已修改」，不印数字', async (_name, state) => {
    const html = await renderFooter({ ...baseVersion, releaseType: 'Stable', ...state }, mode)

    expect(html).toContain('正式版')
    expect(html).not.toContain('开发版')
    // 圆点与提示要紧跟渠道名、落在版本号之前，换到别处或换了颜色都要红
    const statusRow = html.slice(html.indexOf('>正式版</span>'), html.indexOf('v2.41.0'))
    expect(statusRow).toContain('<span class="opacity-90">·</span><span class="text-warning">本地已修改</span>')
    // 没有哈希时版本号后面什么都不接：describe 风格的 -N / -dirty 不再出现
    expect(html).toContain('v2.41.0</span>')
    expect(html).not.toMatch(/-dirty|\+\d/)
  })

  it.each([
    ['都没给', {}],
    ['领先为 0 且没有改动', { commitsAhead: 0, dirty: false }]
  ])('%s时不出「本地已修改」也不出圆点', async (_name, state) => {
    const html = await renderFooter({ ...baseVersion, releaseType: 'Stable', ...state }, mode)

    expect(html).not.toContain('本地已修改')
    const statusRow = html.slice(html.indexOf('>正式版</span>'), html.indexOf('v2.41.0'))
    expect(statusRow).not.toContain('·')
  })

  it('只有哈希时版本号后跟淡色哈希，不带 -g 前缀、不出「本地已修改」', async () => {
    const html = await renderFooter({ ...baseVersion, releaseType: 'Preview', commitId: '841b167' }, mode)

    // 哈希必须压回前景色与正常字距，否则 Preview 的琥珀与外层 tracking-wide 会传进来
    expect(html).toContain('v2.41.0<span class="ml-2 align-baseline font-mono text-[15px] font-bold tracking-normal text-foreground/80">841b167</span>')
    expect(html).not.toContain('g841b167')
    expect(html).not.toContain('本地已修改')
  })

  it.each([
    ['TRSS-Yunzai', 'TRSS'],
    ['Miao-Yunzai', 'Miao'],
    ['Yunzai-NG', 'NG']
  ])('%s 拆成标签行的 %s 与主名 Yunzai', async (poweredBy, mark) => {
    const html = await renderFooter({ ...baseVersion, poweredBy }, mode)

    // uppercase 只在样式层，DOM 文本仍是原文大小写
    expect(html).toContain(`<span class="text-foreground">${mark}</span>`)
    expect(html).toContain('>Yunzai<')
    expect(html).not.toContain(poweredBy)
    // 圆点、标识、主名、版本号各一个 <span>；标识换了元素或不出，计数就对不上
    const frameworkRow = html.slice(html.indexOf('>Power By</span>'), html.indexOf('v3.1.6'))
    expect(frameworkRow.match(/<span\b/g)?.length ?? 0).toBe(4)
    expect(frameworkRow).toContain('>·<')
  })

  it('不含 Yunzai、两边都带标识或某一边为空时整串照印，不出圆点', async () => {
    for (const poweredBy of ['Karin', 'TRSS-Yunzai-NG', '-Yunzai', 'Yunzai-', 'Yunzai']) {
      const html = await renderFooter({ ...baseVersion, poweredBy }, mode)

      expect(html).toContain(`>${poweredBy}<`)
      // 只剩主名与版本号两个 <span>：空标识或残留圆点都会让它变多
      const frameworkRow = html.slice(html.indexOf('>Power By</span>'), html.indexOf('v3.1.6'))
      expect(frameworkRow.match(/<span\b/g)?.length ?? 0).toBe(2)
      expect(frameworkRow).not.toContain('·')
    }
  })

  it('版本号回 text-5xl，插件标签行带 leading-5（四列同为 72px、标签行齐平）', async () => {
    const html = await renderFooter(baseVersion, mode)

    expect(html).toContain('text-5xl font-bold tracking-wide')
    expect(html).not.toContain('text-4xl font-bold tracking-wide')
    expect(html).toContain('text-xs leading-5 font-bold')
  })

  // 主名带上紧跟的文本一起断：署名块 ikenxuan 也是 text-4xl font-bold leading-none，只比类名会空过
  it.each([
    ['p-31', 'text-5xl', 'Yunzai'],
    ['p-37', 'text-4xl', 'TRSS-Yunzai-NG']
  ] as const)('%s 框架主行带 h-12，主名字号 %s', async (name, size, hostName) => {
    const html = await renderFooter(sample(name), mode)

    expect(html).toContain(`<div class="flex items-end h-12 space-x-2"><span class="${size} font-bold leading-none whitespace-nowrap opacity-90">${hostName}</span>`)
  })

  it('页脚行恰好一处，子元素一律不收缩', async () => {
    expect(footerRow(await renderFooter(baseVersion, mode)).tail).toBe(' *:shrink-0')
  })

  it.each(['p-31', 'p-32', 'p-33', 'p-34', 'p-35', 'p-36', 'p-42'] as const)('%s 估宽不超 1344，页脚行不出 style', async (name) => {
    expect(footerRow(await renderFooter(sample(name), mode)).style).toBeUndefined()
  })

  // 整串相等而不是 toContain 前缀：k * 0.05 会印出 scale(0.8500000000000001)
  it.each([
    ['p-37', 'transform:scale(0.9);transform-origin:center top;margin-bottom:-7.2px'],
    ['p-38', 'transform:scale(0.9);transform-origin:center top;margin-bottom:-7.2px'],
    ['p-41', 'transform:scale(0.95);transform-origin:center top;margin-bottom:-3.6px'],
    ['p-43', 'transform:scale(0.95);transform-origin:center top;margin-bottom:-3.6px'],
    ['p-44', 'transform:scale(0.95);transform-origin:center top;margin-bottom:-3.6px'],
    ['p-39', 'transform:scale(0.85);transform-origin:center top;margin-bottom:-10.8px'],
    ['p-40', 'transform:scale(0.85);transform-origin:center top;margin-bottom:-10.8px']
  ] as const)('%s 页脚行按档缩放并用负边距补回高度', async (name, style) => {
    expect(footerRow(await renderFooter(sample(name), mode)).style).toBe(style)
  })

  it.each(['p-38', 'p-31', 'p-44'] as const)('%s 根开标签不含 zoom / transform', async (name) => {
    const openingTag = rootOpeningTag(await renderFooter(sample(name), mode))

    expect(openingTag).not.toContain('zoom')
    expect(openingTag).not.toContain('transform')
  })

  it.each(['p-38', 'p-31', 'p-44'] as const)('%s 根元素 class 没有缩放类', async (name) => {
    const openingTag = rootOpeningTag(await renderFooter(sample(name), mode))

    expect(must(/ class="([^"]*)"/.exec(openingTag)?.[1], '根元素 class')).not.toMatch(SCALE_CLASS)
  })

  // 只看 style：SVG 的 transform="matrix(…)" 是图形几何，不是布局缩放
  it.each(['p-38', 'p-31', 'p-44'] as const)('%s 页脚行之外 style 带 transform 的只有辉光层', async (name) => {
    const html = await renderFooter(sample(name), mode)
    const transformed = (html.match(/<[a-z][^>]*>/g) ?? []).filter(tag => / style="[^"]*transform/.test(tag))

    // 辉光层恒写 transform，一个都没有说明正则或渲染路径变了，下面的 every 会空过
    expect(transformed.length).toBeGreaterThan(0)
    for (const tag of transformed) {
      const isFooterRow = tag.startsWith('<div class="flex relative justify-center items-center space-x-8 *:shrink-0" style="')
      const isGlowLayer = tag.includes('aria-hidden="true"') && tag.includes('filter:blur(')
      expect(isFooterRow || isGlowLayer, tag).toBe(true)
    }
  })

  // 估宽常量按这些类名折算：mb-1 与 leading-5、h-12、h-18 一起决定负边距里的 72，改成 mb-2 列高就是 76
  it('估宽依赖的类名都在', async () => {
    const html = await renderFooter({ ...baseVersion, commitId: '20cff95c' }, mode)

    for (const className of [
      'mb-1 space-x-2 text-xs leading-5',
      'text-5xl font-bold tracking-wide',
      'ml-2 align-baseline font-mono text-[15px]',
      'w-auto h-18',
      'rounded-[16px]',
      'flex items-end h-18 space-x-8',
      'text-5xl font-bold leading-none',
      'pb-1 text-2xl',
      'flex items-end h-12 space-x-2',
      'space-x-8',
      'w-1 h-14'
    ]) expect(html).toContain(className)
    expect(html.split('mb-1 space-x-2 text-sm font-bold tracking-widest uppercase')).toHaveLength(3)
  })
})

describe('页脚缩放只在页脚行', () => {
  it('缩放类正则自测', () => {
    for (const token of ['scale-95', '-scale-x-50', 'transform', 'transform-gpu', '[zoom:.9]', '[transform:scale(.9)]']) expect(token).toMatch(SCALE_CLASS)
    for (const token of ['w-360', 'bg-clip-padding', 'origin-top', '*:shrink-0', 'shrink-0']) expect(token).not.toMatch(SCALE_CLASS)
  })

  // 计数写死：新模板、展开透传或非字面量 className 一出现就逼人回来审，展开里带的 style 这里看不到
  it('模板调用 DefaultLayout 时不传缩放 style / className', () => {
    const { sources } = readWorkingSources('ktr/template', file => file.endsWith('.tsx'))
    const files = new Set<string>()
    const offenders: string[] = []
    const counts = { tags: 0, styleObjects: 0, styleOther: 0, classLiterals: 0, classOther: 0, spreads: 0 }
    for (const [file, text] of sources) {
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
      const visit = (node: ts.Node): void => {
        if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === 'DefaultLayout') {
          counts.tags++
          files.add(file)
          for (const attribute of node.attributes.properties) {
            if (ts.isJsxSpreadAttribute(attribute)) {
              counts.spreads++
              continue
            }
            const name = attribute.name.getText(source)
            const value = attribute.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : attribute.initializer
            if (name === 'style') {
              if (value && ts.isObjectLiteralExpression(value)) {
                counts.styleObjects++
                for (const property of value.properties) {
                  const key = property.name?.getText(source).replace(/['"]/g, '')
                  if (key === 'zoom' || key === 'transform' || key === 'scale') offenders.push(`${file}: style.${key}`)
                }
              } else counts.styleOther++
            }
            if (name === 'className') {
              if (value && ts.isStringLiteral(value)) {
                counts.classLiterals++
                if (SCALE_CLASS.test(value.text)) offenders.push(`${file}: className "${value.text}"`)
              } else counts.classOther++
            }
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }

    expect(offenders).toEqual([])
    expect({ files: files.size, ...counts }).toEqual({ files: 41, tags: 41, styleObjects: 15, styleOther: 0, classLiterals: 28, classOther: 0, spreads: 7 })
  })

  it('DefaultLayout.tsx 里 transform / zoom 只写在页脚行的 style 上', () => {
    const source = ts.createSourceFile('DefaultLayout.tsx', readFileSync(layoutPath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const hits: ts.ObjectLiteralElementLike[] = []
    const visit = (node: ts.Node): void => {
      if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ['transform', 'zoom'].includes(node.name.getText(source).replace(/['"]/g, ''))) hits.push(node)
      ts.forEachChild(node, visit)
    }
    visit(source)

    expect(hits).toHaveLength(1)
    let attribute: ts.Node = hits[0]
    while (!ts.isJsxAttribute(attribute)) attribute = must(attribute.parent, 'transform 所在的 JSX 属性')
    expect(attribute.name.getText(source)).toBe('style')
    const className = attribute.parent.properties.find(property => ts.isJsxAttribute(property) && property.name.getText(source) === 'className')
    const classValue = className && ts.isJsxAttribute(className) ? className.initializer : undefined
    expect(classValue && ts.isStringLiteral(classValue) ? classValue.text : undefined).toBe('flex relative justify-center items-center space-x-8 *:shrink-0')
  })
})

describe('页脚估宽常量对得上字体实物', () => {
  it('图标固定宽度覆盖尺寸、原图宽高比和 32px 间距', () => {
    const { init } = layoutConstant('FOOTER_PX')
    if (!ts.isObjectLiteralExpression(init)) throw new Error('FOOTER_PX 不是对象字面量')
    const values = Object.fromEntries(init.properties.map(property => {
      if (!ts.isPropertyAssignment(property) || !ts.isNumericLiteral(property.initializer)) throw new Error('FOOTER_PX 的值必须是数字字面量')
      return [property.name.getText(), Number(property.initializer.text)]
    }))

    expect(values.pluginLogo).toBeCloseTo(72 * 230 / 221 + 32, 2)
    expect(values.pluginLogo).toBeGreaterThanOrEqual(72 * 230 / 221 + 32)
    expect(values.frameLogo).toBe(72 + 32)
    expect(values.jiuliLogo).toBeCloseTo(76 * 320 / 293 + 32, 2)
    expect(values.jiuliLogo).toBeGreaterThanOrEqual(76 * 320 / 293 + 32)
  })

  it('字宽表 95 项，值在 (0, 2) 内且 ×1000 是整数', () => {
    const table = charTable()

    expect(table).toHaveLength(95)
    for (const [char, em] of table) {
      expect(char).toHaveLength(1)
      expect(em).toBeGreaterThan(0)
      expect(em).toBeLessThan(2)
      expect(Number.isInteger(em * 1000), `${char}: ${em}`).toBe(true)
    }
  })

  it('字宽表的键恰好是 0x20–0x7E 的可见 ASCII', () => {
    const expected = Array.from({ length: 0x7e - 0x20 + 1 }, (_, index) => String.fromCharCode(0x20 + index))

    expect(charTable().map(([char]) => char).sort()).toEqual(expected.sort())
  })

  it('字宽表逐项不小于 HarmonyOS Sans SC Bold 的推进宽度', () => {
    const table = charTable()
    const { upem, advances } = readAdvances(harmonyBold, table.map(([char]) => char.charCodeAt(0)))

    for (const [char, em] of table) expect(em * upem, char).toBeGreaterThanOrEqual(must(advances.get(char.charCodeAt(0)), `${char} 的推进宽度`))
  })

  it('表外回退不小于表内最大值、1em 与中文和圆点的推进宽度', () => {
    const fallback = numericConstant('FOOTER_FALLBACK_EM')
    const probes = [...'一中文·'].map(char => char.codePointAt(0) ?? 0)
    const { upem, advances } = readAdvances(harmonyBold, probes)

    expect(fallback).toBeGreaterThanOrEqual(Math.max(...charTable().map(([, em]) => em)))
    expect(fallback).toBeGreaterThanOrEqual(1)
    for (const codePoint of probes) expect(fallback * upem, String.fromCodePoint(codePoint)).toBeGreaterThanOrEqual(must(advances.get(codePoint), `U+${codePoint.toString(16)} 的推进宽度`))
  })

  // 哈希现印粗体，Regular 一并量：字重再改回来时常量仍要成立
  it.each([
    ['Regular', geistMonoRegular],
    ['Bold', geistMonoBold]
  ])('哈希等宽常量不小于 Geist Mono %s 的 0–9、a–f', (_weight, font) => {
    const mono = numericConstant('FOOTER_MONO_EM')
    const { upem, advances } = readAdvances(font, HEX_DIGITS)

    for (const codePoint of HEX_DIGITS) expect(mono * upem, String.fromCharCode(codePoint)).toBeGreaterThanOrEqual(must(advances.get(codePoint), `${String.fromCharCode(codePoint)} 的推进宽度`))
  })

  it('字体 helper 自测：HarmonyOS 的「一」是整 1em', () => {
    const { upem, advances } = readAdvances(harmonyBold, [0x4e00])

    expect(upem).toBe(1000)
    expect(advances.get(0x4e00)).toBe(1000)
  })

  it('字体 helper 自测：Geist Mono 的 0–9、a–f 都是 600', () => {
    const { advances } = readAdvances(geistMonoRegular, HEX_DIGITS)

    expect(HEX_DIGITS.map(codePoint => advances.get(codePoint))).toEqual(HEX_DIGITS.map(() => 600))
  })

  it('哈希字号收在 FOOTER_PX.hash = 15，估宽函数里不另写一份', () => {
    const { init } = layoutConstant('FOOTER_PX')
    if (!ts.isObjectLiteralExpression(init)) throw new Error('FOOTER_PX 不是对象字面量')
    const hash = init.properties.find(property => ts.isPropertyAssignment(property) && property.name.getText() === 'hash')
    const hashValue = hash && ts.isPropertyAssignment(hash) ? hash.initializer : undefined

    expect(hashValue && ts.isNumericLiteral(hashValue) ? Number(hashValue.text) : undefined).toBe(15)
    const fifteens: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isNumericLiteral(node) && Number(node.text) === 15) fifteens.push(node.getText())
      ts.forEachChild(node, visit)
    }
    visit(layoutConstant('footerScaleTier').init)
    expect(fifteens).toEqual([])
  })
})
