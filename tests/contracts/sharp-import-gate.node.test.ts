/**
 * sharp 的值引用只许出现在 `utils/media/sharp-loader.ts` 的 `import()` 里。
 *
 * Windows 上各版 sharp 的 libvips DLL 同名、同一进程里先载者赢：任何一条静态值导入都会把 sharp 拉回插件加载期，
 * 要么本仓在与别的插件并行加载时抛 ERR_DLOPEN_FAILED、8 个 app 全部载入失败，要么本仓先载、让旧版 sharp 的插件压图时段错误。
 * `verbatimModuleSyntax` 下只有声明级的 `import type` / `export type` 会被擦掉，`import { type X }` 编译后仍是 `import {} from 'sharp'`。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const LOADER = 'src/module/utils/media/sharp-loader.ts'

interface SharpReference {
  kind: 'import' | 'export' | 'import-equals' | 'dynamic-import' | 'require'
  line: number
}

const isSharpSpecifier = (node: ts.Node | undefined): boolean =>
  node !== undefined && ts.isStringLiteralLike(node) && (node.text === 'sharp' || node.text.startsWith('sharp/'))

/**
 * 收集一段源码里会在求值期加载 sharp 的引用。
 * @param fileName 只用来决定按 ts 还是 tsx 解析
 * @param source 源码
 * @returns 每条值引用的种类与行号；纯类型引用不计
 */
const scanSharpReferences = (fileName: string, source: string): SharpReference[] => {
  const parsed = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const found: SharpReference[] = []
  const lineOf = (node: ts.Node): number => parsed.getLineAndCharacterOfPosition(node.getStart()).line + 1
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && isSharpSpecifier(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      found.push({ kind: 'import', line: lineOf(node) })
    } else if (ts.isExportDeclaration(node) && isSharpSpecifier(node.moduleSpecifier) && !node.isTypeOnly) {
      found.push({ kind: 'export', line: lineOf(node) })
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) && isSharpSpecifier(node.moduleReference.expression)) {
      found.push({ kind: 'import-equals', line: lineOf(node) })
    } else if (ts.isCallExpression(node) && isSharpSpecifier(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) found.push({ kind: 'dynamic-import', line: lineOf(node) })
      // 不认被调者名字：createRequire(...)('sharp') 与改名的 require 别名都会在求值期载入，误报只会响亮地红
      else found.push({ kind: 'require', line: lineOf(node) })
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

const collectSources = (directory: string, found: string[] = []): string[] => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) collectSources(file, found)
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) found.push(file)
  }
  return found
}

test('扫描函数自测：只有声明级 type-only 与类型位置的 import() 放行', () => {
  const cases: [string, number][] = [
    ["import type S from 'sharp'", 0],
    ["import type { Metadata } from 'sharp'", 0],
    ["export type { Metadata } from 'sharp'", 0],
    ["import sharp from 'sharp'", 1],
    ["import { type Sharp } from 'sharp'", 1],
    ["export { type Metadata } from 'sharp'", 1],
    ["export * from 'sharp'", 1],
    ["import 'sharp'", 1],
    ["await import('sharp')", 1],
    ["const require = createRequire(import.meta.url); require('sharp')", 1],
    ["createRequire(import.meta.url)('sharp')", 1],
    ["const load = createRequire(import.meta.url); load('sharp/package.json')", 1],
    ["import x from 'sharp-foo'", 0],
    ["type T = typeof import('sharp')", 0]
  ]
  const actual = cases.map(([source]) => `${source} -> ${scanSharpReferences('probe.ts', source).length}`)
  assert.deepEqual(actual, cases.map(([source, expected]) => `${source} -> ${expected}`))
})

test('sharp 的值引用只在 sharp-loader.ts 里，且只用 import()', t => {
  const files = collectSources(join(repositoryRoot, 'src'))
  assert.ok(files.length > 0, '扫描不能在没有找到任何 src 文件时空通过')
  const hits = files.flatMap(file => {
    const path = relative(repositoryRoot, file).split(sep).join('/')
    return scanSharpReferences(file, readFileSync(file, 'utf8')).map(reference => ({ path, ...reference }))
  })
  t.diagnostic(`扫描 src 文件 ${files.length}，sharp 值引用 ${hits.length}`)

  const outside = hits.filter(hit => hit.path !== LOADER || hit.kind !== 'dynamic-import').map(hit => `${hit.path}:${hit.line} ${hit.kind}`)
  assert.deepEqual(outside, [], 'sharp 只许经 loadSharp 懒加载，别处的值引用会把它拉回插件加载期')
  assert.deepEqual([...new Set(hits.map(hit => hit.path))], [LOADER], 'sharp-loader.ts 里必须有那条 import()，否则门禁在空集上通过')
})
