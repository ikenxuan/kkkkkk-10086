import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createElement, type ComponentType } from 'react'
import { prerender } from 'react-dom/static'
import { describe, expect, it, vi } from 'vitest'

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
      const exempt = new Set((textExemptions[route] ?? []).flatMap((entry) => entry.strings))

      for (const name of names) {
        const mockText = collectStrings(mocks[name]).join('\n')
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
