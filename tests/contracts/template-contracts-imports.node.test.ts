/**
 * `src/module/utils/template-contracts/` 只许类型级依赖。
 *
 * ktr 模板经 `@/module/utils/template-contracts` 引它，独立构建是 `ssr.noExternal: true`，这里引到的模块会整份打进模板包。
 * import 只认声明级 `import type`：tsconfig 开着 `verbatimModuleSyntax`，vite 8 的 oxc 把 `import { type A } from 'x'`
 * 转成副作用 `import "x"`，SSR 打包实测会留下 x 的模块体。re-export 同样只认声明级 `export type`，
 * 唯一例外是同目录的值 re-export —— 目标文件本身也在本门禁扫描范围内。
 */
import assert from 'node:assert/strict'
import { extname } from 'node:path'
import test from 'node:test'

import ts from 'typescript'

import { parseDiagnosticsOf } from '../helpers/comment-ast.ts'
import { readWorkingSources } from '../helpers/source-files.ts'

const contractsDirectory = 'src/module/utils/template-contracts'
const sourceExtensions = new Set(['.ts', '.tsx', '.mts', '.cts'])
const isContractSource = (file: string): boolean => sourceExtensions.has(extname(file))

/**
 * @param specifier 模块说明符原文
 * @returns 是不是不出本目录的相对路径
 */
const isSameDirectory = (specifier: string): boolean => specifier.startsWith('./') && !specifier.split('/').includes('..')

/**
 * 找出一个文件里会在运行时求值别的模块的导入。
 * @param file 文件名，只用于定位与按扩展名选语法
 * @param text 源码正文
 * @returns 违规项与解析错误
 */
const auditTypeOnlyImports = (file: string, text: string): { violations: { line: number, kind: string, specifier: string }[], parseErrors: string[] } => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const parseErrors = parseDiagnosticsOf(source).map(error => `${file}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`)
  const violations: { line: number, kind: string, specifier: string }[] = []
  const report = (node: ts.Node, kind: string, specifierNode: ts.Node | undefined): number => violations.push({
    line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    kind,
    specifier: specifierNode && ts.isStringLiteralLike(specifierNode) ? specifierNode.text : '<非字面量>'
  })
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause) report(node, '副作用 import', node.moduleSpecifier)
      else if (!node.importClause.isTypeOnly) report(node, '值 import', node.moduleSpecifier)
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) report(node, 'import = require', node.moduleReference.expression)
    } else if (ts.isExportDeclaration(node)) {
      const target = node.moduleSpecifier
      if (target && !node.isTypeOnly && !(ts.isStringLiteralLike(target) && isSameDirectory(target.text))) report(node, '值 re-export', target)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      report(node, '动态 import()', node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { violations, parseErrors }
}

const kindsOf = (text: string): string[] => {
  const result = auditTypeOnlyImports('sample.ts', text)
  assert.deepEqual(result.parseErrors, [], '自测源码必须可完整解析')
  return result.violations.map(violation => violation.kind)
}

const selfTestCases: [name: string, text: string, expected: string[]][] = [
  ['值 import', "import { join } from 'node:path'", ['值 import']],
  ['默认值 import', "import x from 'y'", ['值 import']],
  ['命名空间值 import', "import * as ns from 'y'", ['值 import']],
  ['import type', "import type { A } from 'y'", []],
  ['import type 默认', "import type A from 'y'", []],
  ['元素级 type 也会留下副作用 import', "import { type A } from 'y'", ['值 import']],
  ['元素级 type 全部标注仍违规', "import { type A, type B } from 'y'", ['值 import']],
  ['元素级 type 混值', "import { type A, B } from 'y'", ['值 import']],
  ['副作用 import', "import 'y'", ['副作用 import']],
  ['同目录也不许值 import', "import { X } from './sibling'", ['值 import']],
  ['动态 import', "const load = () => import('y')", ['动态 import()']],
  ['非字面量动态 import', 'const load = (name: string) => import(name)', ['动态 import()']],
  ['import 类型节点', "type T = import('y').T", []],
  ['import.meta', 'const url = import.meta.url', []],
  ['import = require', "import x = require('y')", ['import = require']],
  ['import type = require', "import type x = require('y')", []],
  ['注释里的 import', "// import x from 'y'\n/* import('z') */\nexport type T = string", []],
  ['字串里的 import', "export const text = \"import x from 'y'\"", []],
  ['export type re-export', "export type { A } from 'y'", []],
  ['export type * re-export', "export type * from 'y'", []],
  ['值 re-export', "export { A } from 'y'", ['值 re-export']],
  ['元素级 type re-export', "export { type A } from 'y'", ['值 re-export']],
  ['export * re-export', "export * from 'y'", ['值 re-export']],
  ['跳出本目录的相对 re-export', "export { A } from '../y'", ['值 re-export']],
  ['./ 开头但含 .. 的 re-export', "export { A } from './sub/../../y'", ['值 re-export']],
  ['别名指回本目录也不豁免', "export { A } from '@/module/utils/template-contracts/sibling'", ['值 re-export']],
  ['同目录值 re-export', "export { PLATFORM_LABELS } from './labels'\nexport * from './rows'", []],
  ['本地 export 列表', 'const a = 1\nexport { a }', []],
  ['纯字面量值导出', "export const LABELS: Readonly<Record<string, string>> = { a: 'b' }", []],
  ['多处违规逐条报', "import a from 'a'\nimport 'b'\nexport * from 'c'\nconst d = () => import('d')", ['值 import', '副作用 import', '值 re-export', '动态 import()']]
]

for (const [name, text, expected] of selfTestCases) {
  test(`模板契约导入自测：${name}`, () => {
    assert.deepEqual(kindsOf(text), expected)
  })
}

test('模板契约导入自测：违规项带行号与说明符', () => {
  assert.deepEqual(auditTypeOnlyImports('sample.ts', "export type T = string\nimport { join } from 'node:path'").violations, [
    { line: 2, kind: '值 import', specifier: 'node:path' }
  ])
})

test('模板契约导入自测：语法错误要报出来，不能当零违规', () => {
  assert.ok(auditTypeOnlyImports('sample.ts', 'import {').parseErrors.length > 0)
})

test('模板契约导入自测：受检文件按 TS 家族扩展名收', () => {
  for (const file of ['x/a.ts', 'x/a.tsx', 'x/a.mts', 'x/a.cts', 'x/a.d.ts']) assert.equal(isContractSource(file), true, file)
  for (const file of ['x/a.js', 'x/a.mjs', 'x/a.json', 'x/a.md', 'x/ts']) assert.equal(isContractSource(file), false, file)
})

test('模板契约导入：本目录每个源码文件只有类型级依赖', t => {
  const { sources } = readWorkingSources(contractsDirectory, isContractSource)
  t.diagnostic(`扫描 ${sources.size} 个文件：${JSON.stringify([...sources.keys()].sort())}`)
  assert.ok(sources.size > 0, `${contractsDirectory} 下一个源码文件都没扫到，路径写错会让门禁恒绿`)
  assert.ok(sources.has('src/module/utils/template-contracts/index.ts'), '模板侧引用的出口 index.ts 必须在扫描范围内')
  const parseErrors: string[] = []
  const violations: string[] = []
  for (const [file, text] of sources) {
    const result = auditTypeOnlyImports(file, text)
    parseErrors.push(...result.parseErrors)
    violations.push(...result.violations.map(violation => `${file}:${violation.line} ${violation.kind} '${violation.specifier}'`))
  }
  assert.deepEqual(parseErrors, [], '源码必须可完整解析，不能把解析失败当零违规')
  assert.deepEqual(violations, [], '模板契约只许 import type / export type（同目录值 re-export 除外），值依赖会被打进 ktr 模板包')
})
