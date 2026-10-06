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

const importModule = async (file: string): Promise<Record<string, unknown>> => await import(pathToFileURL(file).href)

const mockFileOf = (route: string) => join(templateRoot, route, 'mock.ts')

const mockExportsOf = (mod: Record<string, unknown>) => Object.keys(mod).filter((name) => name !== 'default')

const isComponent = (value: unknown): value is ComponentType<{ data: unknown, ctx: PosterContext }> =>
  typeof value === 'function' || (typeof value === 'object' && value !== null)

describe('ktr 模板 mock 冒烟渲染', () => {
  it('扫到了模板路由', () => {
    expect(routes.length).toBeGreaterThan(0)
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
        for (const [mode, ctx] of contexts) {
          const label = `${route} · ${name} · ${mode}`
          // 部分模板（二维码等）渲染时会挂起，renderToStaticMarkup 同步渲染直接抛错，prerender 会等它们落定
          const { prelude } = await prerender(createElement(component, { data: mocks[name], ctx }))
          const html = await new Response(prelude).text()
          expect(html.length, `${label} 渲染为空`).toBeGreaterThan(0)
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
