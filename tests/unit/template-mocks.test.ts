import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createRichTextDocument, createTextNode } from '@kkk/richtext'
import { createElement, type ComponentType } from 'react'
import { prerender } from 'react-dom/static'
import { describe, expect, it, vi } from 'vitest'

import type { DouyinArticleWorkData } from '../../ktr/template/douyin/article-work/components/types'
import type { DouyinCommentData } from '../../ktr/template/douyin/comment/components/types'
import type { DouyinDynamicData } from '../../ktr/template/douyin/dynamic/components/types'
import type { PosterContext } from '../../ktr/template/types/ctx'

/**
 * 全部 ktr 模板 mock 的冒烟渲染护栏。
 *
 * mock 只有开发面板在消费，契约加字段时漏改、字段填错类型的值，
 * `typecheck:template` 之外没有任何东西会去真渲染一遍。这里逐条路由喂亮/暗两种 ctx，
 * 把 `undefined` / `NaN` 这类「填错了但碰巧不崩」的痕迹钉成红。
 */
// vitest 沿用 src 侧别名把 @kkk/richtext 指到无 React 的核心，模板侧（tsconfig.template.json）还要叠上 React 渲染器
vi.mock('@kkk/richtext', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  ...await import('../../ktr/richtext/react/index')
}))

const templateRoot = fileURLToPath(new URL('../../ktr/template', import.meta.url))

const routes = readdirSync(templateRoot, { recursive: true, encoding: 'utf8' })
  .map((file) => file.split(/[\\/]/))
  .filter((parts) => parts.at(-1) === 'index.tsx' && !parts.includes('components') && !parts.includes('_preview'))
  .map((parts) => parts.slice(0, -1).join('/'))
  .sort()

const contexts: Array<[string, PosterContext]> = [
  ['light', { scale: 1, theme: { mode: 'light' } }],
  ['dark', { scale: 1, theme: { mode: 'dark' } }]
]

const forbidden = ['undefined', 'NaN', '[object Object]', 'Invalid Date']

/**
 * 深度收集 mock 数据里的全部字符串值。
 *
 * 判据不能是「渲染结果出现过这个词」：other/handlerError 的错误文案本身就是
 * `Cannot read properties of undefined (...)`，绝对禁止会把这条 mock 有意提供的内容钉成红。
 * 拿这些字符串算出每个 token 的允许配额，超额才是真的字段没填。
 *
 * @param value 任意层级的 mock 值
 * @param out 递归累积用的收集器
 * @returns 遍历到的所有字符串值
 */
const collectStrings = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out)
  else if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) collectStrings(item, out)
  return out
}

/**
 * 数 token 在 haystack 里的出现次数（不重叠）。
 *
 * 配额侧与渲染侧必须用同一个数法，否则两边对「重叠算几次」的理解一差就是假阳性/假阴性。
 *
 * @param haystack 被搜索的文本
 * @param token 被统计的子串
 * @returns 出现次数
 */
const countOf = (haystack: string, token: string) => {
  let count = 0
  for (let at = haystack.indexOf(token); at !== -1; at = haystack.indexOf(token, at + token.length)) count++
  return count
}

/**
 * 定位 token 第 `skip + 1` 次出现的下标，用来指出超额那一次的位置。
 *
 * @param haystack 被搜索的文本
 * @param token 被定位的子串
 * @param skip 先跳过的出现次数（即配额）
 * @returns 下标，不足 `skip + 1` 次时为 -1
 */
const indexAfter = (haystack: string, token: string, skip: number) => {
  let at = haystack.indexOf(token)
  for (let seen = 0; seen < skip && at !== -1; seen++) at = haystack.indexOf(token, at + token.length)
  return at
}

/**
 * 判断 mock 里的字符串是不是「要显示的文本」，只有它们才查有没有画出来。
 *
 * 排除的都是画不画都无从判断、或模板必然改写过形状的值：不含空白的纯 ASCII 串（枚举键、richtext 节点类型、
 * 平台键、id、URL、版本号）；多行源串（markdown、ANSI、按分隔符拆开的名单，模板会改写形状）；
 * handlerError 的 `[时间][级别] 正文` 日志行（时间、级别、正文分格画）；URL、颜色函数、纯数字；单个字符。
 *
 * @param value mock 里的一个字符串值
 * @returns 是要显示的文本时为 true
 */
const isDisplayText = (value: string) => {
  const s = value.trim()
  return s.length >= 2 &&
    !/^[\x21-\x7e]+$/.test(s) &&
    !s.includes('\n') &&
    !/^\[\d{2}:\d{2}:\d{2}\.\d{3}\]\[[A-Z]+\]/.test(s) &&
    !/^(?:[a-z][a-z\d+.-]*:|\/\/|\.{0,2}\/)/i.test(s) &&
    !/^(?:rgba?|hsla?)\(/i.test(s) &&
    !/^[\d\s.,:+\-%/]+$/.test(s)
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/**
 * 取渲染结果里肉眼可见的文本：去掉 style/script 与标签、解码实体、删光空白。
 *
 * 空白直接删光而不是折叠成一个空格：React 在相邻文本节点间插 `<!-- -->`、块级元素之间没有空白，
 * 折叠法会让「标签切开的一句话」两边对不上。
 *
 * @param html prerender 出的 HTML
 * @returns 无空白的可见文本
 */
const visibleTextOf = (html: string) => html
  .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '')
  .replace(/<[^>]*>/g, '')
  .replace(/&(?:#x([\da-f]+)|#(\d+)|([a-z]+));/gi, (raw, hex: string | undefined, dec: string | undefined, name: string | undefined) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : entities[name ?? ''] ?? raw)
  .replace(/\s+/g, '')

/**
 * 找出 mock 里像是要显示、却没出现在渲染文本里的字符串。
 *
 * @param data 一条 mock 的数据
 * @param html 这条 mock 的渲染结果
 * @param exempt 已登记理由、允许不出现的字符串
 * @returns 未画出来的字符串（去重、保持 mock 里的先后顺序）
 */
const unrenderedStrings = (data: unknown, html: string, exempt: ReadonlySet<string> = new Set()) => {
  const text = visibleTextOf(html)
  return [...new Set(collectStrings(data))]
    .filter((s) => isDisplayText(s) && !exempt.has(s) && countOf(text, s.replace(/\s+/g, '')) === 0)
}

const dynamicTypeNotDrawn = '上游 db1a3fc2 同名模板也不画 dynamicTYPE（只有 LIVE_RCMD 画），契约与 core 照上游保留'

/** 已归因、允许不出现的字符串；每条写清模板为什么不画它，模板改了就该回来删 */
const textExemptions: Record<string, Array<{ strings: string[], reason: string }>> = {
  'bilibili/bangumi': [
    { strings: ['912.3万追番', '9876追番', '1158.7万系列追番'], reason: 'follow_text 拆成标签与「数值 + 单位」上下两行画，原串不连续出现' },
    { strings: ['限时免费'], reason: '徽标优先画 badge，badge_info.text 只在 badge 为空时兜底' },
    { strings: ['已完结, 全28话', '连载中, 更新至第3话', '已完结, 全45话'], reason: 'subtitle 在模板零引用；newEP.desc 按逗号拆成眉题的几段、用「·」隔开画，原串不连续出现' },
    { strings: ['年度大会员'], reason: 'UPInfo 只画 uname 与 follower，vip_label 在模板零引用' }
  ],
  'bilibili/comment': [{ strings: ['动态分享链接'], reason: 'shareurl 在全 ktr 零引用' }],
  'bilibili/dynamic/DYNAMIC_TYPE_ARTICLE': [
    { strings: ['科技', '数码'], reason: 'categories 在全 ktr 零引用' },
    { strings: ['机柜第一版，后来重新理了线'], reason: 'mockCover 产出 SVG data URI，richtext 的 sanitizeImageSource 只放行 http(s) 与 base64 位图，整个 image 节点连 caption 一起不画' },
    { strings: ['专栏动态解析'], reason: dynamicTypeNotDrawn }
  ],
  'bilibili/dynamic/DYNAMIC_TYPE_AV': [{ strings: ['视频动态'], reason: dynamicTypeNotDrawn }],
  'bilibili/dynamic/DYNAMIC_TYPE_DRAW': [{ strings: ['图文动态'], reason: dynamicTypeNotDrawn }],
  'bilibili/dynamic/DYNAMIC_TYPE_FORWARD': [{ strings: ['转发动态解析'], reason: dynamicTypeNotDrawn }],
  'bilibili/dynamic/DYNAMIC_TYPE_WORD': [{ strings: ['纯文动态'], reason: dynamicTypeNotDrawn }],
  'douyin/dynamic': [{ strings: ['抖音作品推送'], reason: dynamicTypeNotDrawn }],
  'douyin/image-work': [
    { strings: ['作者'], reason: '共创列表按 nickname 滤掉与 username 同名的订阅者本人，那一项的 role_title 不画' },
    { strings: ['图文作品'], reason: dynamicTypeNotDrawn }
  ],
  'douyin/live': [{ strings: ['直播动态推送'], reason: dynamicTypeNotDrawn }],
  'douyin/video-work': [
    { strings: ['作者'], reason: '共创列表按 nickname 滤掉与 username 同名的订阅者本人，那一项的 role_title 与 subscriber_role 都不画' },
    { strings: ['策划'], reason: '共创列表只画前 8 人，mock 故意放到第 10 项来露出「剩余 N 个」' }
  ],
  'douyin/user_profile': [{ strings: ['周杰伦'], reason: '作品卡片只画 music.title，不画 music.author' }],
  'douyin/comment': [{ strings: ['猫咪洗澡教程', '布偶猫怕水怎么办', '宠物吹水机推荐'], reason: 'suggestWrod 每次渲染用 Math.random 随机选一个，其余必然缺席，亮暗两次也可能选中不同的词' }],
  'other/handlerError': [{ strings: ['业务码', '错误分类', '错误描述', '可重试', '200 OK'], reason: '在途 mock：handlerError 的 mock 与诊断块是别人正在改的写集，落定后重量再定' }],
  'statistics/global/statisticsGlobalGroupEmpty': [{
    strings: ['1 个群', '2-3 个群', '4-6 个群', '7-9 个群', '10+ 个群', '今天', '1-7天', '8-30天', '31-90天', '90天+'],
    reason: '全零时群规模与沉默分布图整块不渲染，坐标轴标签随图表一起省略'
  }],
  'other/runtime': [{
    strings: ['3天 7小时 12分钟', '5小时 41分钟', '5小时 39分钟', '60秒', '412.68 MB', '186.24 MB'],
    reason: '上游 runtime.tsx 自首版 782cf58d 起就不画这六项，契约与 collectRuntimeReport 照上游保留'
  }]
}

const importModule = async (file: string): Promise<Record<string, unknown>> => await import(pathToFileURL(file).href)

const mockFileOf = (route: string) => join(templateRoot, route, 'mock.ts')

const mockExportsOf = (mod: Record<string, unknown>) => Object.keys(mod).filter((name) => name !== 'default')

const isComponent = (value: unknown): value is ComponentType<{ data: unknown, ctx: PosterContext }> =>
  typeof value === 'function' || (typeof value === 'object' && value !== null)

describe('ktr 模板 mock 冒烟渲染', () => {
  it('扫到了模板路由', () => {
    expect(routes.length).toBeGreaterThan(0)
  })

  it('文本可达性判定：画了的不报、没画的报出、各条筛选与豁免各自生效', async () => {
    // 除 shown/hidden/exempted 外每个字段只命中一条筛选规则，删掉任一条规则，丢字段那一例就会多报出对应字段
    const data = {
      shown: '画出来 & <的> 标题',
      hidden: '没画出来',
      exempted: '豁免的串',
      asciiToken: 'lineBreak',
      multiLine: '第一行\n第二行',
      logLine: '[22:23:41.880][ERRO] [抖音] 一条日志',
      urlWithCjk: 'https://例子.测试/路径 带空格',
      color: 'rgba(0, 0, 0, .5)',
      number: '1 024',
      single: '字'
    }
    const Card = ({ drop }: { drop: boolean }) => createElement('div', null,
      createElement('style', null, '.x::after{content:"没画出来"}'),
      createElement('h1', null, '画出来 ', createElement('b', null, '& <的>'), ' 标题'),
      drop ? null : createElement('p', null, data.hidden))
    const render = async (drop: boolean) => await new Response((await prerender(createElement(Card, { drop }))).prelude).text()

    expect(unrenderedStrings(data, await render(false), new Set(['豁免的串']))).toEqual([])
    expect(unrenderedStrings(data, await render(true), new Set(['豁免的串']))).toEqual(['没画出来'])
    expect(unrenderedStrings(data, await render(true))).toEqual(['没画出来', '豁免的串'])
  })

  for (const route of routes) {
    // 全套并发起 150 个 worker，这条用例单跑 7-11s、并发下涨到 31-33s，30s 默认超时不够
    it(`${route} 的每个 mock 都能亮/暗两种主题渲染且无脏值`, async () => {
      const mockFile = mockFileOf(route)
      expect(existsSync(mockFile), `${route} 缺 mock.ts`).toBe(true)

      const mocks = await importModule(mockFile)
      const names = mockExportsOf(mocks)
      expect(names.length, `${route}/mock.ts 没有非 default 导出`).toBeGreaterThan(0)

      const definition = (await importModule(join(templateRoot, route, 'index.tsx'))).default
      expect(definition, `${route}/index.tsx 没有 default 导出`).toBeTypeOf('object')
      const component: unknown = (definition as { component?: unknown }).component
      if (!isComponent(component)) throw new Error(`${route}/index.tsx 的 default 导出缺 component`)
      for (const name of names) {
        const mockText = collectStrings(mocks[name]).join('\n')
        const exempt = new Set([
          ...(textExemptions[route] ?? []),
          ...(textExemptions[`${route}/${name}`] ?? [])
        ].flatMap((entry) => entry.strings))
        for (const [mode, ctx] of contexts) {
          const label = `${route} · ${name} · ${mode}`
          // 部分模板（二维码等）渲染时会挂起，renderToStaticMarkup 同步渲染直接抛错，prerender 会等它们落定
          const { prelude } = await prerender(createElement(component, { data: mocks[name], ctx }))
          const html = await new Response(prelude).text()
          expect(html.length, `${label} 渲染为空`).toBeGreaterThan(0)
          // 删掉一条视觉分支时，上面几道检查全绿，只有「数据没画出来」能把它钉红；DOM 天天在对齐上游，不拿整页快照
          expect(unrenderedStrings(mocks[name], html, exempt), `${label} 有 mock 文本没画出来（确属不画就登记进 textExemptions 并写理由）`).toEqual([])
          // 占位图与二维码是 base64 data URI，随机字节里会碰巧拼出 NaN，先剔掉再查
          const text = html.replace(/data:[^"')\s]+/g, 'data:')
          for (const token of forbidden) {
            // 四个 token 都不含 HTML 需要转义的字符，mock 文案进 HTML 后仍是原样子串，不必反转义
            const quota = countOf(mockText, token)
            const seen = countOf(text, token)
            const at = seen > quota ? indexAfter(text, token, quota) : -1
            // 断言超额那一次附近的片段而不是整页 HTML，报错时能直接看出是哪个字段
            expect(
              at === -1 ? '' : text.slice(Math.max(0, at - 120), at + 40),
              `${label} 出现 ${token} ${seen} 次，超出 mock 自带的 ${quota} 次`
            ).toBe('')
          }
        }
      }
    }, 60000)
  }

  it('所有 mock 的导出名全局唯一', async () => {
    // .ktr/mock-registry.ts 对每个 mock 做 export *，重名会静默互相覆盖；.ktr/ 被 gitignore 且不在任何 tsconfig 里，别的门禁抓不到
    const owners = new Map<string, string[]>()
    for (const route of routes) {
      if (!existsSync(mockFileOf(route))) continue
      for (const name of mockExportsOf(await importModule(mockFileOf(route)))) {
        owners.set(name, [...(owners.get(name) ?? []), route])
      }
    }
    const duplicates = [...owners].filter(([, where]) => where.length > 1)
    expect(duplicates).toEqual([])
  })
})

const articleUrls = {
  fe: 'https://mock.invalid/article/fe.png',
  content: 'https://mock.invalid/article/content.png',
  body: 'https://mock.invalid/article/body.png',
  secondBody: 'https://mock.invalid/article/body-second.png'
}

const articleAuthorData = {
  avater_url: '/image/article/avatar.png',
  username: '文章作者',
  create_time: '2026-11-28 10:00:00',
  dianzan: '101',
  pinglun: '12',
  shouchang: '23',
  share: '34',
  抖音号: 'article-author',
  获赞: '567',
  关注: '8',
  粉丝: '90',
  share_url: 'https://mock.invalid/article/share'
}

const articleDataOf = (markdown: string, images: DouyinArticleWorkData['images'] = []) => ({
  ...articleAuthorData,
  title: '文章封面与正文',
  read_time: 3,
  markdown,
  images
} satisfies DouyinArticleWorkData)

const renderSourceTemplate = async (
  route: string,
  data: DouyinArticleWorkData | DouyinDynamicData | DouyinCommentData,
  mode: 'light' | 'dark' = 'light'
) => {
  const definition = (await importModule(join(templateRoot, route, 'index.tsx'))).default
  expect(definition, `${route}/index.tsx 没有 default 导出`).toBeTypeOf('object')
  const component: unknown = (definition as { component?: unknown }).component
  if (!isComponent(component)) throw new Error(`${route}/index.tsx 的 default 导出缺 component`)
  const ctx: PosterContext = { scale: 1, theme: { mode } }
  const { prelude } = await prerender(createElement(component, { data, ctx }))
  return await new Response(prelude).text()
}

const articleBodyOf = (html: string) => {
  const body = html.match(/<section class="mt-12 select-text">([\s\S]*?)<\/section>/)?.[1]
  if (body === undefined) throw new Error('未定位到文章正文 section')
  return body
}

const imageTagsOf = (html: string, alt: string) =>
  (html.match(/<img\b[^>]*>/g) ?? []).filter((tag) => tag.includes(`alt="${alt}"`))

const expectArticleIdentity = (html: string, avatarCount: number) => {
  const avatars = imageTagsOf(html, '头像')
  expect(avatars).toHaveLength(avatarCount)
  for (const avatar of avatars) expect(avatar).toContain(`src="${articleAuthorData.avater_url}"`)
  expect(imageTagsOf(html, '二维码')).toEqual([
    expect.stringMatching(/\bsrc="data:image\/webp;base64,[^"]+"/)
  ])
}

describe('A1 文章换行', () => {
  it.each(['<br>', '<br/>', '<br />', '<BR />'])('A1-T01 裸标签 %s 生成一个换行并保留前后文字', async (tag) => {
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf(`甲${tag}乙`)))
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(1)
    expect(visibleTextOf(body)).toBe('甲乙')
    expect(body).toMatch(/甲[\s\S]*<br\s*\/?>[\s\S]*乙/)
    expect(body).not.toMatch(/&lt;br\s*\/?&gt;/i)
  })

  it('A1-T02 连续裸标签保留两个换行和尾部文字', async () => {
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf('甲<br><br>乙')))
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(2)
    expect(visibleTextOf(body)).toBe('甲乙')
    expect(body).toMatch(/甲[\s\S]*<br\s*\/?>[\s\S]*<br\s*\/?>[\s\S]*乙/)
  })

  it('A1-T03 行首及连续裸标签保留三个换行和后续两行', async () => {
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf('<br/>\n第二行<br/><br/>第三行')))
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(3)
    expect(visibleTextOf(body)).toBe('第二行第三行')
    expect(body).toMatch(/<br\s*\/?>[\s\S]*第二行[\s\S]*<br\s*\/?>[\s\S]*<br\s*\/?>[\s\S]*第三行/)
    expect(body).not.toMatch(/&lt;br\s*\/?&gt;/i)
  })

  it('A1-T04 普通单换行保留在同一段落且不生成 br', async () => {
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf('甲\n乙')))
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(0)
    expect(body.match(/<p\b[^>]*>/g) ?? []).toHaveLength(1)
    expect(body).toContain('甲\n乙')
    expect(visibleTextOf(body)).toBe('甲乙')
  })

  it.each([
    ['行内代码', '`<br/>`'],
    ['围栏代码', '```html\n<br/>\n```'],
    ['缩进代码', '    <br/>'],
    ['实体转义', '&lt;br/&gt;'],
    ['反斜杠转义', '\\<br/>']
  ])('A1-T05 %s 中的 br 保持字面量', async (_label, markdown) => {
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf(markdown)))
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(0)
    expect(body).toContain('&lt;br/&gt;')
    expect(visibleTextOf(body)).toBe('<br/>')
  })

  it.each([
    ['事件属性', '<br onclick="alert(1)">'],
    ['属性内伪标签', '<span title="<br/>">正文</span>']
  ])('A1-T06 %s 保持文本且不生成事件属性或伪换行', async (_label, markdown) => {
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf(markdown)))
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(0)
    expect(body).not.toMatch(/<span\b|<[^>]+\sonclick\s*=/i)
    expect(body).toContain('&lt;')
    expect(visibleTextOf(body)).toBe(markdown.replace(/\s+/g, ''))
  })

  it('A1-T07 HTML 注释中的 br 保持字面量', async () => {
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf('<!-- <br/> -->')))
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(0)
    expect(body).toContain('&lt;br/&gt;')
    expect(visibleTextOf(body)).toBe('<!--<br/>-->')
  })

  it.each(['script', 'style', 'pre', 'textarea'])('A1-T07 独占块 %s 内的 br 保持字面量', async (tag) => {
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf(`<${tag}>\n<br/>\n</${tag}>`)))
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(0)
    expect(body).not.toMatch(/<(?:script|style|pre|textarea)\b/i)
    expect(body).toContain('&lt;br/&gt;')
    expect(visibleTextOf(body)).toBe(`<${tag}><br/></${tag}>`)
  })

  it.each(['script', 'style', 'pre', 'textarea'])('A1-T07 行内 %s 跨 raw 节点隔离且闭合后恢复换行', async (tag) => {
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf(`甲<${tag}><br/></${tag}>乙<br/>丙`)))
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(1)
    expect(body).not.toMatch(/<(?:script|style|pre|textarea)\b/i)
    expect(body).toContain('&lt;br/&gt;')
    expect(visibleTextOf(body)).toBe(`甲<${tag}><br/></${tag}>乙丙`)
    expect(body).toMatch(/乙[\s\S]*<br\s*\/?>[\s\S]*丙/)
  })

  describe.each(['script', 'style', 'pre', 'textarea'])('A1-T07 %s 完整标记边界', (tag) => {
    it.each([
      ['行内属性', '甲', '属性'],
      ['行内注释', '甲', '注释'],
      ['整块属性', '', '属性'],
      ['整块注释', '', '注释']
    ])('%s 中的伪闭标签不解除隔离', async (_label, prefix, kind) => {
      const content = kind === '属性'
        ? `<span title="</${tag}><br/>">正文</span>`
        : `<!-- </${tag}><br/> -->`
      const isolated = `<${tag}>${content}<br/></${tag}>`
      const markdown = `${prefix}${isolated}乙<br/>丙`
      const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf(markdown)))
      expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(1)
      expect(body).not.toMatch(/<(?:script|style|pre|textarea|span)\b/i)
      expect(body.match(/&lt;br\/&gt;/g) ?? []).toHaveLength(2)
      expect(body).toContain(kind === '属性'
        ? `&lt;span title=&quot;&lt;/${tag}&gt;&lt;br/&gt;&quot;&gt;`
        : `&lt;!-- &lt;/${tag}&gt;&lt;br/&gt; --&gt;`)
      expect(visibleTextOf(body)).toBe(`${prefix}${isolated}乙丙`.replace(/\s+/g, ''))
      expect(body).toMatch(/乙[\s\S]*<br\s*\/?>[\s\S]*丙/)
    })
  })

  describe.each(['script', 'style', 'pre', 'textarea'])('A1-T07 %s 普通小于号闭合恢复', (tag) => {
    it.each([
      ['同 raw', ''],
      ['跨 raw', '甲']
    ])('%s 的比较正文保留且仅外部 br 换行', async (_label, prefix) => {
      const isolated = `<${tag}>1 < 2</${tag}>`
      const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf(`${prefix}${isolated}乙<br/>丙`)))
      expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(1)
      expect(body).not.toMatch(/<(?:script|style|pre|textarea)\b/i)
      expect(body).toContain(`&lt;${tag}&gt;`)
      expect(body).toContain('1 &lt; 2')
      expect(body).toContain(`&lt;/${tag}&gt;`)
      expect(visibleTextOf(body)).toBe(`${prefix}${isolated}乙丙`.replace(/\s+/g, ''))
      expect(body).toMatch(/乙[\s\S]*<br\s*\/?>[\s\S]*丙/)
    })
  })

  it.each(['script', 'style', 'pre', 'textarea'])('A1-T07 未闭合 %s 保护余下正文且不污染下一次渲染', async (tag) => {
    const isolated = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf(`甲<${tag}><br/>乙\n\n丙<br/>丁`)))
    expect(isolated.match(/<br\b[^>]*>/g) ?? []).toHaveLength(0)
    expect(isolated).not.toMatch(/<(?:script|style|pre|textarea)\b/i)
    expect(visibleTextOf(isolated)).toBe(`甲<${tag}><br/>乙丙<br/>丁`)

    const next = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf('戊<br/>己')))
    expect(next.match(/<br\b[^>]*>/g) ?? []).toHaveLength(1)
    expect(visibleTextOf(next)).toBe('戊己')
    expect(next).toMatch(/戊[\s\S]*<br\s*\/?>[\s\S]*己/)
  })

  it('A1-T08 段落列表和正文图位置保留，尺寸清理后使用高清映射', async () => {
    const markdown = `第一段\n\n第二段\n\n- 列表甲\n- 列表乙\n\n图前文字\n\n![正文图](${articleUrls.body} width=600 height=400)\n\n图后文字`
    const images = [{
      markdown_url: articleUrls.body,
      ai_high_image_url: 'https://mock.invalid/article/body-ai.png',
      high_image_url: 'https://mock.invalid/article/body-high.png',
      origin_image_url: 'https://mock.invalid/article/body-origin.png'
    }]
    const body = articleBodyOf(await renderSourceTemplate('douyin/article-work', articleDataOf(markdown, images)))
    expect(body).toMatch(/<p\b[^>]*>第一段<\/p>/)
    expect(body).toMatch(/<p\b[^>]*>第二段<\/p>/)
    expect(body).toMatch(/<ul\b[\s\S]*<li\b[^>]*>列表甲<\/li>[\s\S]*<li\b[^>]*>列表乙<\/li>[\s\S]*<\/ul>/)
    expect(body.match(/<br\b[^>]*>/g) ?? []).toHaveLength(0)
    expect(imageTagsOf(body, '正文图')).toEqual([
      expect.stringContaining('src="https://mock.invalid/article/body-ai.png"')
    ])
    expect(body).toMatch(/图前文字[\s\S]*<figure\b[\s\S]*alt="正文图"[\s\S]*<\/figure>[\s\S]*图后文字/)
    expect(body).not.toMatch(/width=600|height=400/)
  })
})

describe('A2 文章与 dynamic 模板消费', () => {
  it.each([
    { name: 'A2-T01/T10 F 优先且正文两图保留', cover: articleUrls.fe, hasBody: true, expected: articleUrls.fe },
    { name: 'A2-T02 消费 C 且正文两图保留', cover: articleUrls.content, hasBody: true, expected: articleUrls.content },
    { name: 'A2-T03/T10 空头图回退 B 且正文首图仍在原位', cover: '', hasBody: true, expected: articleUrls.body },
    { name: 'A2-07 未提供头图时回退 B', cover: undefined, hasBody: true, expected: articleUrls.body },
    { name: 'A2-T04 头图正文图全缺仍保留标题正文', cover: '', hasBody: false, expected: '' },
    { name: 'A2-07 只有 F 头图不插入正文', cover: articleUrls.fe, hasBody: false, expected: articleUrls.fe }
  ])('$name', async ({ cover, hasBody, expected }) => {
    const images = (hasBody ? [articleUrls.body, articleUrls.secondBody] : []).map((url) => ({
      markdown_url: url,
      ai_high_image_url: '',
      high_image_url: '',
      origin_image_url: ''
    }))
    const markdown = hasBody
      ? `图前文字\n\n![正文首图](${articleUrls.body})\n\n图间文字\n\n![正文次图](${articleUrls.secondBody})\n\n图后文字`
      : '图前文字\n\n图后文字'
    const data = { ...articleDataOf(markdown, images), ...(cover === undefined ? {} : { cover_url: cover }) }
    const original = structuredClone(data)
    const html = await renderSourceTemplate('douyin/article-work', data)
    const body = articleBodyOf(html)
    const backgrounds = imageTagsOf(html, '').filter((tag) => tag.includes('blur-[120px]'))
    expect(backgrounds).toEqual(expected ? [expect.stringContaining(`src="${expected}"`)] : [])
    expect(html).toMatch(/<h1\b[^>]*>文章封面与正文<\/h1>/)
    expect(visibleTextOf(body)).toContain('图前文字')
    expect(visibleTextOf(body)).toContain('图后文字')
    expectArticleIdentity(html, 2)
    expect(data).toEqual(original)

    if (hasBody) {
      expect(body.match(/<figure\b/g) ?? []).toHaveLength(2)
      expect(imageTagsOf(body, '正文首图')).toEqual([expect.stringContaining(`src="${articleUrls.body}"`)])
      expect(imageTagsOf(body, '正文次图')).toEqual([expect.stringContaining(`src="${articleUrls.secondBody}"`)])
      expect(body).toMatch(/图前文字[\s\S]*<figure\b[\s\S]*alt="正文首图"[\s\S]*<\/figure>[\s\S]*图间文字[\s\S]*<figure\b[\s\S]*alt="正文次图"[\s\S]*<\/figure>[\s\S]*图后文字/)
    } else {
      expect(body.match(/<img\b[^>]*>/g) ?? []).toHaveLength(0)
    }
    expect(body).not.toContain(articleUrls.fe)
    expect(body).not.toContain(articleUrls.content)
  })

  it.each([
    { name: 'AI 高清', ai_high_image_url: 'https://mock.invalid/article/body-ai.png', high_image_url: 'https://mock.invalid/article/body-high.png', origin_image_url: 'https://mock.invalid/article/body-origin.png', expected: 'https://mock.invalid/article/body-ai.png' },
    { name: '高清', ai_high_image_url: '', high_image_url: 'https://mock.invalid/article/body-high.png', origin_image_url: 'https://mock.invalid/article/body-origin.png', expected: 'https://mock.invalid/article/body-high.png' },
    { name: '原图', ai_high_image_url: '', high_image_url: '', origin_image_url: 'https://mock.invalid/article/body-origin.png', expected: 'https://mock.invalid/article/body-origin.png' },
    { name: 'Markdown 原地址', ai_high_image_url: '', high_image_url: '', origin_image_url: '', expected: articleUrls.body }
  ])('A2-07 正文回退沿用 $name 的质量顺序', async ({ ai_high_image_url, high_image_url, origin_image_url, expected }) => {
    const data = {
      ...articleDataOf(`![正文首图](${articleUrls.body})`, [{
        markdown_url: articleUrls.body,
        ai_high_image_url,
        high_image_url,
        origin_image_url
      }]),
      cover_url: ''
    }
    const html = await renderSourceTemplate('douyin/article-work', data)
    expect(imageTagsOf(html, '').filter((tag) => tag.includes('blur-[120px]'))).toEqual([
      expect.stringContaining(`src="${expected}"`)
    ])
    expect(imageTagsOf(articleBodyOf(html), '正文首图')).toEqual([expect.stringContaining(`src="${expected}"`)])
  })

  it.each([
    { name: 'A2-T01 dynamic 消费 F 且优先于 B', cover: articleUrls.fe, bodyImage: articleUrls.body, expected: articleUrls.fe },
    { name: 'A2-T02 dynamic 消费 C 且优先于 B', cover: articleUrls.content, bodyImage: articleUrls.body, expected: articleUrls.content },
    { name: 'A2-T03 dynamic 空头图回退 B', cover: '', bodyImage: articleUrls.body, expected: articleUrls.body },
    { name: 'A2-T04 dynamic 全缺时不生成封面区', cover: '', bodyImage: '', expected: '' },
    { name: 'A2-07 dynamic 只有 F 头图仍生成封面', cover: articleUrls.fe, bodyImage: '', expected: articleUrls.fe }
  ])('$name', async ({ cover, bodyImage, expected }) => {
    const data = {
      ...articleAuthorData,
      desc: '文章推送摘要',
      image_url: cover,
      dynamicTYPE: '抖音作品推送'
    } satisfies DouyinDynamicData
    const payload = { ...data, article_body_image_url: bodyImage }
    const original = structuredClone(payload)
    const html = await renderSourceTemplate('douyin/dynamic', payload)
    expect(imageTagsOf(html, '封面')).toEqual(expected ? [expect.stringContaining(`src="${expected}"`)] : [])
    if (!expected) expect(html).not.toContain('class="flex flex-col items-center my-5"')
    expect(visibleTextOf(html)).toContain('文章推送摘要')
    expectArticleIdentity(html, 1)
    expect(payload).toEqual(original)
  })

  it.each([articleUrls.fe, ''])('A2-T12 dynamic 未提供正文候选时保留原封面行为：%s', async (imageUrl) => {
    const data = {
      ...articleAuthorData,
      desc: '既有动态摘要',
      image_url: imageUrl
    } satisfies DouyinDynamicData
    const html = await renderSourceTemplate('douyin/dynamic', data)
    const covers = imageTagsOf(html, '封面')
    expect(data).not.toHaveProperty('article_body_image_url')
    expect(covers).toHaveLength(1)
    expect(html).toContain('class="flex flex-col items-center my-5"')
    if (imageUrl) expect(covers).toEqual([expect.stringContaining(`src="${imageUrl}"`)])
    else expect(covers[0]).not.toMatch(/\bsrc=/)
    expect(visibleTextOf(html)).toContain('既有动态摘要')
    expectArticleIdentity(html, 1)
  })
})

const commentUrls = {
  a: 'https://mock.invalid/comment/A.png',
  b: 'https://mock.invalid/comment/B.png',
  c: 'https://mock.invalid/comment/C.png',
  d: 'https://mock.invalid/comment/D.png',
  e: 'https://mock.invalid/comment/E.png',
  s: 'https://mock.invalid/comment/S.png',
  u: 'https://mock.invalid/comment/U.png'
}

const commentAuthorData = {
  userimageurl: '/image/comment/avatar.png',
  nickname: '评论用户',
  create_time: 1789650000,
  ip_label: '浙江',
  digg_count: 10
}

const commentDataOf = (comments: DouyinCommentData['CommentsData']) => ({
  Type: '视频',
  CommentLength: comments.length,
  VideoSize: '1.00',
  VideoFPS: 30,
  Region: 'CN',
  suggestWrod: [],
  Resolution: '1080 x 1920',
  share_url: 'https://mock.invalid/comment/share',
  Author: '作品作者',
  AuthorAvatar: '/image/comment/author.png',
  Statistics: { digg_count: 100, comment_count: 10, share_count: 3, collect_count: 4 },
  CreateTime: 1789647960,
  CommentsData: comments
} satisfies DouyinCommentData)

describe.each(['light', 'dark'] as const)('B1 评论源模板 %s', (mode) => {
  it('B1-T06 混合样例逐张显示 E、A、B、C、D、U 并保留后续正文', async () => {
    const data = commentDataOf([
      {
        ...commentAuthorData,
        id: 2,
        cid: 'comment-2',
        digg_count: 20,
        text: createRichTextDocument([createTextNode('第二楼正文')], { platform: 'douyin' }),
        commentimage: [commentUrls.e]
      },
      {
        ...commentAuthorData,
        id: 1,
        cid: 'comment-1',
        text: createRichTextDocument([createTextNode('第一楼正文')], { platform: 'douyin' }),
        commentimage: [commentUrls.a, commentUrls.b],
        sticker: commentUrls.s,
        replyComment: [
          {
            ...commentAuthorData,
            cid: 'reply-cd',
            reply_to_reply_id: 'comment-1',
            reply_to_username: '',
            text: createRichTextDocument([createTextNode('第一条回复正文')], { platform: 'douyin' }),
            text_extra: [],
            label_text: '',
            image_list: [commentUrls.c, commentUrls.d]
          },
          {
            ...commentAuthorData,
            cid: 'reply-u',
            reply_to_reply_id: 'comment-1',
            reply_to_username: '',
            text: createRichTextDocument([createTextNode('纯贴纸回复正文')], { platform: 'douyin' }),
            text_extra: [],
            label_text: '',
            image_list: [commentUrls.u]
          }
        ]
      }
    ])
    const original = structuredClone(data)
    const html = await renderSourceTemplate('douyin/comment', data, mode)
    const sources = imageTagsOf(html, '评论图片').map((tag) => tag.match(/\ssrc="([^"]*)"/)?.[1])
    expect(sources).toEqual([
      'https://mock.invalid/comment/E.png',
      'https://mock.invalid/comment/A.png',
      'https://mock.invalid/comment/B.png',
      'https://mock.invalid/comment/C.png',
      'https://mock.invalid/comment/D.png',
      'https://mock.invalid/comment/U.png'
    ])
    expect(sources).not.toContain('https://mock.invalid/comment/S.png')
    expect(sources).not.toContain('https://mock.invalid/comment/T.png')
    expect(visibleTextOf(html)).toMatch(/第二楼正文.*第一楼正文.*第一条回复正文.*纯贴纸回复正文/)
    expect(data).toEqual(original)
  })

  it.each([
    {
      name: '主评与回复单图',
      commentimage: [commentUrls.a],
      sticker: undefined,
      replyImages: [commentUrls.c],
      expected: ['https://mock.invalid/comment/A.png', 'https://mock.invalid/comment/C.png'],
      mainBlocks: 1,
      replyBlocks: 1
    },
    {
      name: '空图片数组回退主评贴纸',
      commentimage: [],
      sticker: commentUrls.s,
      replyImages: null,
      expected: ['https://mock.invalid/comment/S.png'],
      mainBlocks: 1,
      replyBlocks: 0
    },
    {
      name: '未提供图片回退主评贴纸',
      commentimage: undefined,
      sticker: commentUrls.s,
      replyImages: null,
      expected: ['https://mock.invalid/comment/S.png'],
      mainBlocks: 1,
      replyBlocks: 0
    },
    {
      name: '主评无图无贴纸且回复图片为 null',
      commentimage: undefined,
      sticker: undefined,
      replyImages: null,
      expected: [],
      mainBlocks: 0,
      replyBlocks: 0
    },
    {
      name: '主评空图片数组且无贴纸',
      commentimage: [],
      sticker: undefined,
      replyImages: null,
      expected: [],
      mainBlocks: 0,
      replyBlocks: 0
    },
    {
      name: '主评纯文字且回复只有贴纸',
      commentimage: undefined,
      sticker: undefined,
      replyImages: [commentUrls.u],
      expected: ['https://mock.invalid/comment/U.png'],
      mainBlocks: 0,
      replyBlocks: 1
    }
  ])('B1-T07 $name 不生成空图或额外图片块', async ({ commentimage, sticker, replyImages, expected, mainBlocks, replyBlocks }) => {
    const data = commentDataOf([
      {
        ...commentAuthorData,
        id: 1,
        cid: 'fallback-root',
        text: createRichTextDocument([createTextNode('回退主评正文')], { platform: 'douyin' }),
        commentimage,
        sticker,
        replyComment: [{
          ...commentAuthorData,
          cid: 'fallback-reply',
          reply_to_reply_id: 'fallback-root',
          reply_to_username: '',
          text: createRichTextDocument([createTextNode('回退回复正文')], { platform: 'douyin' }),
          text_extra: [],
          label_text: '',
          image_list: replyImages
        }]
      },
      {
        ...commentAuthorData,
        id: 2,
        cid: 'following-root',
        text: createRichTextDocument([createTextNode('后续楼层正文')], { platform: 'douyin' })
      }
    ])
    const html = await renderSourceTemplate('douyin/comment', data, mode)
    const sources = imageTagsOf(html, '评论图片').map((tag) => tag.match(/\ssrc="([^"]*)"/)?.[1])
    expect(sources).toEqual(expected)
    expect(html).not.toMatch(/<img\b[^>]*\ssrc=""/)
    const mainImageBlocks = html.match(/<div class="my-6 overflow-hidden shadow-sm rounded-2xl max-w-200">[\s\S]*?<\/div>/g) ?? []
    expect(mainImageBlocks).toHaveLength(mainBlocks)
    for (const block of mainImageBlocks) {
      expect(imageTagsOf(block, '评论图片')).toEqual([
        expect.stringContaining('class="object-contain w-full h-auto rounded-2xl"')
      ])
    }
    expect(html.match(/<div class="my-4 overflow-hidden shadow-sm rounded-xl max-w-150">/g) ?? []).toHaveLength(replyBlocks)
    expect(visibleTextOf(html)).toMatch(/回退主评正文.*回退回复正文.*后续楼层正文/)
  })
})
