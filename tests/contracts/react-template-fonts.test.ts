import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { templateFonts } from '@/module/utils/render/template-fonts'

const root = resolve(import.meta.dirname, '..', '..')
const ktrDir = resolve(root, 'ktr')
const stylesheetPath = resolve(ktrDir, 'template', 'style.css')
const fontEntryPath = resolve(ktrDir, 'template', 'font.css')
const fontEntry = readFileSync(fontEntryPath, 'utf8')

/** 由系统或 CSS 自身提供的族名：仓库和字体包里都不会有对应 @font-face，故意不校验来源 */
const SYSTEM_FAMILIES = new Set([
  'pingfang sc', 'pingfang hk', 'hiragino sans gb', 'microsoft yahei', 'simsun',
  'noto sans cjk sc', 'noto sans sc', 'source han sans sc',
  'arial', 'helvetica', 'helvetica neue', 'segoe ui', 'roboto', 'tahoma', 'verdana',
  'sfmono-regular', 'sf mono', 'menlo', 'monaco', 'consolas', 'courier new',
  'liberation mono', 'dejavu sans mono',
  'apple color emoji', 'segoe ui emoji', 'segoe ui symbol', 'noto color emoji',
  'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy',
  'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded',
  'inherit', 'initial', 'revert', 'unset'
])

/**
 * 递归收集 ktr 下所有样式表。
 *
 * 不按 style.css 的 @import 图派生：仓库里只要还留着本地 url()，哪怕挂在没被 import 的表上，
 * 也得跟着字体文件一起进退，否则删文件时不会有任何东西报错。
 *
 * @param dir 起始目录
 * @returns 目录下所有 `.css` 的绝对路径
 */
const collectStylesheets = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap(entry => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return collectStylesheets(full)
    return entry.isFile() && entry.name.endsWith('.css') ? [full] : []
  })

/**
 * 递归收集 ktr 下所有 TS/TSX 源码。
 *
 * @param dir 起始目录
 * @returns 目录下所有 `.ts` / `.tsx` 的绝对路径
 */
const collectSources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap(entry => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return collectSources(full)
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [full] : []
  })

const extractRelativeImports = (css: string): string[] => Array.from(
  css.matchAll(/@import\s+(?:url\(\s*)?(['"])([^'"]+)\1/g),
  match => match[2]
).filter((path): path is string => typeof path === 'string' && /^\.\.?\//.test(path))

const extractLocalFontUrls = (css: string): string[] => Array.from(
  css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g),
  match => match[2]
).filter((url): url is string => typeof url === 'string' && !/^(?:data:|https?:|\/\/)/i.test(url))

// style.css 的中文注释里提到过字体名，不先剥注释会把说明文字当成真的声明
const stripCssComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')

/**
 * 把一条 font-family 值切成族名。
 *
 * @param value 逗号分隔的字体链
 * @returns 去引号去空白后的族名，顺序不变
 */
const splitFontStack = (value: string): string[] => value.split(',')
  .map(part => part.trim().replace(/^(['"])(.*)\1$/, '$2').trim())
  .filter(part => part.length > 0)

/**
 * 取出 `@font-face` 里声明的族名。
 *
 * @param css 样式表内容
 * @returns 声明过的族名，可能重复
 */
const extractFontFaceFamilies = (css: string): string[] => Array.from(
  stripCssComments(css).matchAll(/@font-face\s*\{[^}]*?font-family\s*:\s*([^;}]+)/g),
  match => match[1]
).filter((value): value is string => typeof value === 'string')
  .flatMap(value => splitFontStack(value))

const ktrStylesheets = collectStylesheets(ktrDir)
const ktrSources = collectSources(ktrDir)
const importedSheets = extractRelativeImports(readFileSync(stylesheetPath, 'utf8'))
  .map(path => resolve(dirname(stylesheetPath), path))

/** `--font-*` 名 → 值；font.css 只写 var()，不建这张表所有护栏都会空跑 */
const fontVariables = new Map<string, string>()
for (const sheetPath of ktrStylesheets) {
  const css = stripCssComments(readFileSync(sheetPath, 'utf8'))
  for (const [, name, value] of css.matchAll(/(--font-[\w-]+)\s*:\s*([^;}]+)/g)) {
    if (name && value) fontVariables.set(name, value)
  }
}

/**
 * 展开字体链里的 `var(--font-*)`，得到真正的族名序列。
 *
 * @param value 一条 font-family 或 `--font-*` 的值
 * @param seen 已展开的变量名，挡住互相引用造成的死循环
 * @returns 展开后的族名，顺序与链上一致；解析不到的 var() 原样留下好让断言点名
 */
const expandFontStack = (value: string, seen: Set<string> = new Set()): string[] => splitFontStack(value)
  .flatMap(entry => {
    const name = /^var\(\s*(--[\w-]+)\s*\)$/.exec(entry)?.[1]
    if (!name) return [entry]
    const resolved = fontVariables.get(name)
    if (resolved === undefined || seen.has(name)) return [entry]
    return expandFontStack(resolved, new Set(seen).add(name))
  })

interface FamilyRef {
  /** 相对仓库根的文件路径，失败信息里点名用 */
  file: string
  /** 被引用的族名，原样写法 */
  family: string
}

const cssFamilyRefs: FamilyRef[] = []
for (const sheetPath of ktrStylesheets) {
  // @font-face 里的 font-family 是声明不是引用，整块摘掉再扫
  const css = stripCssComments(readFileSync(sheetPath, 'utf8')).replace(/@font-face\s*\{[^}]*\}/g, '')
  const file = relative(root, sheetPath)
  for (const [, value] of css.matchAll(/(?:font-family|--font-[\w-]+)\s*:\s*([^;}]+)/g)) {
    if (!value) continue
    for (const family of expandFontStack(value)) cssFamilyRefs.push({ file, family })
  }
}

/**
 * ktr 源码里 `const X = '族名'` 的表，供 `fontFamily: X` 这种写法回查。
 *
 * 图表的字号 / 配色都从 chartTheme 取，字体自然也被抽成了一个常量；只认引号字面量的话
 * 这条护栏会一个引用都扫不到，而不是报错。和 CSS 侧展开 `var(--font-*)` 是同一件事。
 */
const codeFontConstants = new Map<string, string>()
for (const sourcePath of ktrSources) {
  for (const [, name, , value] of readFileSync(sourcePath, 'utf8').matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"\n]+)\2/g)) {
    if (name && value) codeFontConstants.set(name, value)
  }
}

const codeFamilyRefs: FamilyRef[] = []
for (const sourcePath of ktrSources) {
  const file = relative(root, sourcePath)
  // 两种引号分开匹配：双引号串里常嵌单引号族名，共用 [^'"] 会让整条链漏检。第三支收 `fontFamily: CHART_FONT_FAMILY` 这种抽成常量的写法
  for (const [, single, double, ident] of readFileSync(sourcePath, 'utf8').matchAll(/fontFamily\s*:\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))/g)) {
    // 常量查不到就把标识符原样留下，让下面的断言点它的名 —— 那说明护栏看不穿这层间接了
    const value = single ?? double ?? (ident === undefined ? undefined : codeFontConstants.get(ident) ?? ident)
    if (!value) continue
    for (const family of splitFontStack(value)) codeFamilyRefs.push({ file, family })
  }
}

const cssReferencedFamilies = new Set(cssFamilyRefs.map(ref => ref.family.toLowerCase()))

describe('React template font distribution contract', () => {
  it('resolves every declared font package to a stylesheet whose font files are on disk', () => {
    // 字体包被误删/改名时 templateFonts 只会静默把它收进 missing，让模板悄悄回退系统字体
    expect(templateFonts.missing).toEqual([])
    expect(templateFonts.length).toBeGreaterThan(0)

    for (const font of templateFonts) {
      expect(isAbsolute(font.stylesheetPath), `${font.name} 的样式表路径不是绝对路径`).toBe(true)
      expect(existsSync(font.stylesheetPath), `missing stylesheet for ${font.name}`).toBe(true)

      const css = readFileSync(font.stylesheetPath, 'utf8')
      expect(css, `no @font-face declared by ${font.name}`).toMatch(/@font-face/)

      // 包内 url() 相对样式表所在目录解析，与渲染时 HtmlWrapper 的解析方式一致
      const urls = extractLocalFontUrls(css)
      expect(urls.length, `no font file referenced by ${font.name}`).toBeGreaterThan(0)
      for (const url of urls) {
        const assetPath = resolve(dirname(font.stylesheetPath), decodeURIComponent(url))
        expect(existsSync(assetPath), `missing font asset ${url} referenced by ${font.name}`).toBe(true)
      }
    }
  })

  it('keeps every font package mountable at exactly the url the preview page asks for', () => {
    for (const font of templateFonts) {
      // 静态路由挂的是包根，样式表必须落在它下面，包内 ../fonts/* 才解析得到
      expect(isAbsolute(font.root), `${font.name} 的包根不是绝对路径`).toBe(true)
      expect(font.stylesheetPath.startsWith(font.root), `${font.name} 的样式表不在包根下`).toBe(true)

      // 挂载点与页面引用地址对不上时 express 返 404、预览页静默回退系统字体，而成图一切正常，是最难发现的一种坏法
      expect(font.mountPath.startsWith('/'), `${font.name} 的挂载前缀不是绝对路径`).toBe(true)
      expect(font.stylesheetUrl.startsWith(`${font.mountPath}/`), `${font.name} 的样式表地址不在挂载前缀下`).toBe(true)

      const servedPath = resolve(font.root, font.stylesheetUrl.slice(font.mountPath.length + 1))
      expect(existsSync(servedPath), `${font.name} 的样式表地址按挂载点解析不到真实文件`).toBe(true)
      expect(servedPath).toBe(resolve(font.stylesheetPath))
    }
  })

  it('keeps every local font url in the repo resolvable and free of the Karin font proxy', () => {
    expect(importedSheets).toContain(fontEntryPath)
    expect(ktrStylesheets).toContain(fontEntryPath)

    for (const sheetPath of ktrStylesheets) {
      const css = readFileSync(sheetPath, 'utf8')
      expect(css, `Karin font proxy leaked into ${sheetPath}`).not.toMatch(/localhost:3780|\/config\/commonResource\/font/i)

      // url() 相对各自 css 所在目录解析，不是相对 style.css
      for (const url of extractLocalFontUrls(css)) {
        const assetPath = resolve(dirname(sheetPath), decodeURIComponent(url))
        expect(existsSync(assetPath), `missing local font asset ${url} referenced by ${sheetPath}`).toBe(true)
      }
    }
  })

  it('font.css 两条基础规则展开 var() 后末位仍是通用族，干净系统上有兜底', () => {
    const entryCss = stripCssComments(fontEntry)
    const sansValue = /html\s+body\s*\{[^}]*?font-family\s*:\s*([^;}]+)/.exec(entryCss)?.[1]
    const monoValue = /:where\([^)]*\)\s*\{[^}]*?font-family\s*:\s*([^;}]+)/.exec(entryCss)?.[1]

    expect(sansValue, 'font.css 的 html body 规则没有 font-family').toBeTruthy()
    expect(monoValue, 'font.css 的 code/pre/kbd/samp 规则没有 font-family').toBeTruthy()

    const sansStack = expandFontStack(sansValue ?? '')
    const monoStack = expandFontStack(monoValue ?? '')

    expect(sansStack.at(-1), `正文字体链末位不是 sans-serif：${sansStack.join(', ')}`).toBe('sans-serif')
    expect(monoStack.at(-1), `等宽字体链末位不是 monospace：${monoStack.join(', ')}`).toBe('monospace')
  })

  it('每个字体包声明的族名都至少被一条字体链引用', () => {
    for (const font of templateFonts) {
      const declared = new Set(extractFontFaceFamilies(readFileSync(font.stylesheetPath, 'utf8')))
      expect(declared.size, `${font.name} 的样式表里没有 font-family 声明`).toBeGreaterThan(0)

      for (const family of declared) {
        expect(
          cssReferencedFamilies.has(family.toLowerCase()),
          `${font.name} 声明的族名 ${family} 没被任何字体链引用，包里的 @font-face 每次都注入却一个都用不上`
        ).toBe(true)
      }
    }
  })

  it('字体链里引用的每个具名族都有来源', () => {
    const declaredFamilies = new Map<string, string>()
    for (const sheetPath of [...ktrStylesheets, ...templateFonts.map(font => font.stylesheetPath)]) {
      for (const family of extractFontFaceFamilies(readFileSync(sheetPath, 'utf8'))) {
        declaredFamilies.set(family.toLowerCase(), family)
      }
    }

    expect(cssFamilyRefs.length, 'ktr 下没扫到任何 font-family 引用，护栏在空跑').toBeGreaterThan(0)
    expect(codeFamilyRefs.length, 'ktr 下没扫到任何 fontFamily 字面量，护栏在空跑').toBeGreaterThan(0)

    for (const { file, family } of [...cssFamilyRefs, ...codeFamilyRefs]) {
      const key = family.toLowerCase()
      if (SYSTEM_FAMILIES.has(key)) continue
      expect(
        declaredFamilies.has(key),
        `${file} 引用的族名 ${family} 没有来源：既不在字体包也不在仓库的 @font-face 里，也不在系统字体白名单上`
      ).toBe(true)
    }
  })

  it('旧字体名 HarmonyOSHans 在 ktr 下零残留', () => {
    for (const file of [...ktrStylesheets, ...ktrSources]) {
      expect(
        readFileSync(file, 'utf8').includes('HarmonyOSHans'),
        `${relative(root, file)} 还在用旧字体名 HarmonyOSHans，包声明的族名是 HarmonyOS Sans SC`
      ).toBe(false)
    }
  })
})
