/**
 * 同目录相对导入的「不带扩展名」约定，以及它赖以成立的 `tsc → tsc-alias resolveFullPaths` 这条链。
 *
 * 安全性不在 src 这一侧：ESM 运行时要求显式扩展名，`./x` 能跑完全靠构建期补出 `./x.js`。
 * 所以两头都要钉 —— src 里一个扩展名都不许带，lib 里一个相对说明符都不许缺 `.js`。
 * 用 AST 取说明符而不是正则：注释掉的 import 不是节点，天然不计入；模板串与字串里的路径也不会被误抓。
 * 按目录遍历而不是写死名单，新加的文件自动进扫描范围。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const sourceRoot = join(repositoryRoot, 'src')
const builtRoot = join(repositoryRoot, 'lib')
const sourceExtensions = new Set(['.ts', '.tsx'])
const builtExtensions = new Set(['.js', '.mjs', '.cjs'])

const collectFiles = (directory: string, extensions: Set<string>, found: string[] = []): string[] => {
  if (!existsSync(directory)) return found
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) collectFiles(file, extensions, found)
    else if (entry.isFile() && extensions.has(extname(entry.name))) found.push(file)
  }
  return found
}

/** 取一个文件里的全部模块说明符：静态 import/export 与 `import()` 分开收，动态的那批要单独判 */
const readSpecifiers = (file: string, source: string) => {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true)
  const statics: { specifier: string, typeOnly: boolean, location: string }[] = []
  const dynamics: { specifier: string | null, location: string }[] = []
  const describe = (node: ts.Node): string => `${relative(repositoryRoot, file).split(sep).join('/')}:${parsed.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly = ts.isImportDeclaration(node) ? Boolean(node.importClause?.isTypeOnly) : node.isTypeOnly
      statics.push({ specifier: node.moduleSpecifier.text, typeOnly, location: describe(node) })
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0]
      // 非字串实参（变量拼出来的路径）也要收：它同样可能是相对路径，只是拿不到字面值
      dynamics.push({ specifier: argument && ts.isStringLiteral(argument) ? argument.text : null, location: describe(node) })
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return { statics, dynamics }
}

const isRelative = (specifier: string | null): specifier is string => typeof specifier === 'string' && specifier.startsWith('.')
const hasExtension = (specifier: string): boolean => /\.[A-Za-z0-9]+$/.test(specifier)

const sourceFiles = collectFiles(sourceRoot, sourceExtensions)
const sourceScan = sourceFiles.map(file => ({ file, ...readSpecifiers(file, readFileSync(file, 'utf8')) }))

test('src 的相对说明符一律同目录、不带扩展名', t => {
  const relativeSpecifiers = sourceScan.flatMap(entry => entry.statics.filter(item => isRelative(item.specifier)))
  const escaping = relativeSpecifiers.filter(item => item.specifier.startsWith('..'))
  const extensionBearing = relativeSpecifiers.filter(item => hasExtension(item.specifier))
  t.diagnostic(`扫描 src 文件 ${sourceFiles.length}，静态说明符 ${sourceScan.reduce((sum, entry) => sum + entry.statics.length, 0)}，其中相对 ${relativeSpecifiers.length}`)
  assert.ok(sourceFiles.length > 0, '扫描不能在没有找到任何 src 文件时空通过')
  assert.ok(relativeSpecifiers.length > 0, '扫描不能在没有识别任何相对说明符时空通过')
  assert.deepStrictEqual(escaping.map(item => `${item.location} ${item.specifier}`), [], '跨目录一律走 `@/...`，相对路径不许向上跳')
  assert.deepStrictEqual(extensionBearing.map(item => `${item.location} ${item.specifier}`), [], '同目录相对导入不带扩展名，`.js` 也不行（由 tsc-alias 在 lib 里补）')
})

test('动态 import() 不许用相对路径', t => {
  const dynamics = sourceScan.flatMap(entry => entry.dynamics)
  const relativeDynamics = dynamics.filter(item => isRelative(item.specifier))
  t.diagnostic(`动态 import() 共 ${dynamics.length}，非字面量 ${dynamics.filter(item => item.specifier === null).length}`)
  assert.ok(dynamics.length > 0, '扫描不能在没有识别任何动态 import() 时空通过')
  assert.deepStrictEqual(
    relativeDynamics.map(item => `${item.location} ${item.specifier}`),
    [],
    '动态 import() 一律 `@/...`：相对路径在产物里不经 tsc-alias 补扩展名的那条链，运行时才炸'
  )
})

test('lib 里每个相对说明符都带 .js', t => {
  const builtFiles = collectFiles(builtRoot, builtExtensions)
  assert.ok(builtFiles.length > 0, `lib/ 为空或不存在，先跑 pnpm build：${builtRoot}`)
  const observed = []
  const missingExtension = []
  for (const file of builtFiles) {
    const { statics, dynamics } = readSpecifiers(file, readFileSync(file, 'utf8'))
    for (const item of [...statics, ...dynamics]) {
      if (!isRelative(item.specifier)) continue
      observed.push(item)
      if (!item.specifier.endsWith('.js')) missingExtension.push(item)
    }
  }
  t.diagnostic(`扫描 lib 文件 ${builtFiles.length}，相对说明符 ${observed.length}`)
  assert.ok(observed.length > 0, '扫描不能在没有识别任何相对说明符时空通过')
  assert.deepStrictEqual(
    missingExtension.map(item => `${item.location} ${item.specifier}`),
    [],
    'tsc-alias 的 resolveFullPaths 没补上扩展名，产物在 ESM 下会 ERR_MODULE_NOT_FOUND'
  )
})

test('src 的每个同目录说明符都能在 lib 里找到带 .js 的那一份', t => {
  const verified = []
  const erased = []
  const unpaired = []
  const unbuilt = []
  for (const entry of sourceScan) {
    const expected = entry.statics.filter(item => isRelative(item.specifier))
    if (expected.length === 0) continue
    const counterpart = join(builtRoot, relative(sourceRoot, entry.file)).replace(/\.tsx?$/, '.js')
    if (!existsSync(counterpart)) { unbuilt.push(relative(repositoryRoot, entry.file).split(sep).join('/')); continue }
    const built = readSpecifiers(counterpart, readFileSync(counterpart, 'utf8'))
    const builtSpecifiers = new Set([...built.statics, ...built.dynamics].map(item => item.specifier))
    for (const item of expected) {
      if (builtSpecifiers.has(`${item.specifier}.js`)) verified.push(item)
      // tsconfig 开着 verbatimModuleSyntax：`import type` 必被擦、其余必被保留，所以只有前者许缺席
      else if (item.typeOnly) erased.push(item)
      else unpaired.push(`${item.location} ${item.specifier}`)
    }
  }
  t.diagnostic(`已配对校验 ${verified.length} 个说明符；纯类型导入被擦 ${erased.length}`)
  assert.ok(verified.length > 0, '一个配对都没校验到，说明 lib/ 与 src/ 完全脱节')
  assert.deepStrictEqual(unbuilt, [], 'lib 里缺这些 src 文件的产物，构建落后于源码，先跑 pnpm build')
  assert.deepStrictEqual(unpaired, [], '这些值导入在 lib 对应文件里没有带 .js 的那一份：tsc-alias 那条链断了，或 lib 落后于源码')
})
