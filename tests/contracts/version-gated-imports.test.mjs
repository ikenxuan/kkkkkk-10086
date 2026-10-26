/**
 * 版本门控的 `node:module` 导出不许具名导入。
 *
 * 原生 ESM 在链接期校验具名导出：engines 允许的 22.12–22.14 没有 `registerHooks`，具名导入会让整张模块图链接失败，
 * 运行期的 `typeof` 降级判断根本轮不到。vitest 把内置模块的具名导入改写成命名空间对象上的属性访问，缺导出只得到 undefined，
 * 单测复现不了这种失败，只能静态扫源码。只扫 src/，不依赖 lib/。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const sourceRoot = join(repositoryRoot, 'src')
const moduleSpecifiers = new Set(['node:module', 'module'])
/** 导出名 → 首次出现的 Node 版本（`@types/node` module.d.ts 的 `@since`）；只收高于 engines 下限 22.12.0 的 */
const gatedExports = new Map([
  ['stripTypeScriptTypes', '22.13.0'],
  ['findPackageJSON', '22.14.0'],
  ['getSourceMapsSupport', '22.14.0'],
  ['setSourceMapsSupport', '22.14.0'],
  ['registerHooks', '22.15.0']
])

const collectSources = (directory, found = []) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) collectSources(file, found)
    else if (entry.isFile() && ['.ts', '.tsx'].includes(extname(entry.name)) && !entry.name.endsWith('.d.ts')) found.push(file)
  }
  return found
}

/**
 * 扫出一份源码对 `node:module` 的静态导入与转出，以及其中链接期就要校验的版本门控具名绑定。
 * @param {string} file 只用于语法种类和定位，不会加载模块
 * @param {string} text 源码原文
 * @returns {{ imports: number, hits: string[] }} `node:module` 静态导入/转出条数与命中描述
 */
const scanSource = (file, text) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const hits = []
  let imports = 0
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
    const specifier = statement.moduleSpecifier
    if (!specifier || !ts.isStringLiteral(specifier) || !moduleSpecifiers.has(specifier.text)) continue
    imports++
    const isImport = ts.isImportDeclaration(statement)
    // 整条 `import type` / `export type` 与行内 `type` 都会被 verbatimModuleSyntax 擦掉，不进链接
    if (isImport ? statement.importClause?.isTypeOnly : statement.isTypeOnly) continue
    const bindings = isImport ? statement.importClause?.namedBindings : statement.exportClause
    if (!bindings || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) continue
    for (const element of bindings.elements) {
      const name = (element.propertyName ?? element.name).text
      if (element.isTypeOnly || !gatedExports.has(name)) continue
      const { line } = source.getLineAndCharacterOfPosition(element.getStart(source))
      hits.push(`${file}:${line + 1} ${name}（Node ${gatedExports.get(name)} 起才有）`)
    }
  }
  return { imports, hits }
}

const selfTestCases = [
  ['具名导入', "import { registerHooks } from 'node:module'", 1, 1],
  ['别名导入', "import { registerHooks as install } from 'node:module'", 1, 1],
  ['无前缀说明符', "import { registerHooks } from 'module'", 1, 1],
  ['与 22.12 就有的导出并列', "import { createRequire, registerHooks } from 'node:module'", 1, 1],
  ['默认导入带具名', "import nodeModule, { registerHooks } from 'node:module'", 1, 1],
  ['具名转出', "export { registerHooks } from 'node:module'", 1, 1],
  ['其他门控导出', "import { findPackageJSON, stripTypeScriptTypes } from 'node:module'", 2, 1],
  ['命名空间导入', "import * as nodeModule from 'node:module'\nnodeModule.registerHooks({})", 0, 1],
  ['默认导入后取属性', "import nodeModule from 'node:module'\nnodeModule.registerHooks({})", 0, 1],
  ['22.12 就有的导出', "import { createRequire } from 'node:module'", 0, 1],
  ['整条纯类型导入', "import type { registerHooks } from 'node:module'", 0, 1],
  ['行内纯类型', "import { type registerHooks } from 'node:module'", 0, 1],
  ['动态导入后解构', "const { registerHooks } = await import('node:module')", 0, 0],
  ['别的模块的同名导出', "import { registerHooks } from './local'", 0, 0],
  ['注释与字串', "// import { registerHooks } from 'node:module'\nconst s = \"import { registerHooks } from 'node:module'\"", 0, 0]
]

test('门禁自测：版本门控导出只在静态具名绑定时命中', () => {
  for (const [name, text, hits, imports] of selfTestCases) {
    const result = scanSource('sample.ts', text)
    assert.equal(result.hits.length, hits, `${name}：命中数不对 ${JSON.stringify(result.hits)}`)
    assert.equal(result.imports, imports, `${name}：node:module 静态导入计数不对`)
  }
})

test('src 不具名导入版本门控的 node:module 导出', t => {
  const files = collectSources(sourceRoot)
  const results = files.map(file => scanSource(relative(repositoryRoot, file).split(sep).join('/'), readFileSync(file, 'utf8')))
  const imports = results.reduce((sum, result) => sum + result.imports, 0)
  t.diagnostic(`扫描 src 文件 ${files.length}，node:module 静态导入 ${imports}`)
  assert.ok(files.length > 0, '扫描不能在没有找到任何 src 文件时空通过')
  assert.ok(imports > 0, '扫描不能在没有识别任何 node:module 导入时空通过')
  assert.deepEqual(
    results.flatMap(result => result.hits),
    [],
    '这些导出晚于 engines 下限，具名导入会在旧版 Node 上链接期失败：改成 `import * as` 再判 `typeof`'
  )
})
