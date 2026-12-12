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
import { isBuiltin } from 'node:module'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

import { parseDiagnosticsOf } from '../helpers/comment-ast.ts'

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
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
      statics.push({ specifier: node.moduleReference.expression.text, typeOnly: node.isTypeOnly, location: describe(node) })
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0]
      // 非字串实参（变量拼出来的路径）也要收：它同样可能是相对路径，只是拿不到字面值
      dynamics.push({ specifier: argument && ts.isStringLiteral(argument) ? argument.text : null, location: describe(node) })
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return { source, parsed, statics, dynamics }
}

const isRelative = (specifier: string | null): specifier is string => typeof specifier === 'string' && specifier.startsWith('.')
const hasExtension = (specifier: string): boolean => /\.[A-Za-z0-9]+$/.test(specifier)

const sourceFiles = collectFiles(sourceRoot, sourceExtensions)
const sourceScan = sourceFiles.map(file => ({ file, ...readSpecifiers(file, readFileSync(file, 'utf8')) }))

const runtimeSource = (file: string): boolean => /\.tsx?$/.test(file) && !/\.d\.ts$/.test(file)
const repositoryPath = (file: string): string => relative(repositoryRoot, file).split(sep).join('/')

const staticRoots = (files: string[]): string[] => {
  const runtimeFiles = files.filter(runtimeSource)
  const fixed = ['src/module/utils/media/ffmpeg.ts', 'src/module/db/index.ts']
  for (const file of fixed) assert.ok(runtimeFiles.includes(file), `缺少固定根：${file}`)
  const live = runtimeFiles.filter(file => file.startsWith('src/module/platform/live/')).sort()
  assert.ok(live.length > 0, 'live 运行时根为空')
  for (const file of ['src/module/platform/live/preview.ts', 'src/module/platform/live/record.ts']) {
    assert.ok(live.includes(file), `缺少 live 根：${file}`)
  }
  return [...fixed, ...live]
}

const staticPathsToConfig = (scan: typeof sourceScan, roots: string[], options: ts.CompilerOptions): string[] => {
  const snapshot = new Map(scan.map(entry => [resolve(entry.file), entry]))
  const host: ts.ModuleResolutionHost = {
    fileExists: file => snapshot.has(resolve(file)),
    readFile: file => snapshot.get(resolve(file))?.source,
    getCurrentDirectory: () => repositoryRoot
  }
  const aliases = Object.keys(options.paths ?? {})
  const edges = new Map<string, string[]>()
  for (const entry of scan) {
    if (!runtimeSource(entry.file)) continue
    const diagnostics = parseDiagnosticsOf(entry.parsed)
    assert.deepEqual(diagnostics.map(diagnostic =>
      `${repositoryPath(entry.file)}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`), [], '源码解析失败')
    const targets: string[] = []
    for (const item of entry.statics) {
      if (item.typeOnly || isBuiltin(item.specifier)) continue
      const localAlias = aliases.some(alias => {
        const wildcard = alias.indexOf('*')
        return wildcard < 0
          ? item.specifier === alias
          : item.specifier.startsWith(alias.slice(0, wildcard)) && item.specifier.endsWith(alias.slice(wildcard + 1))
      })
      if (!localAlias && !isRelative(item.specifier) && !isAbsolute(item.specifier)) continue
      const target = ts.resolveModuleName(item.specifier, entry.file, options, host).resolvedModule?.resolvedFileName
      assert.ok(target, `本地模块缺失：${item.location} → ${item.specifier}`)
      if (runtimeSource(target)) targets.push(repositoryPath(target))
    }
    edges.set(repositoryPath(entry.file), targets)
  }
  const paths: string[] = []
  for (const root of roots) {
    assert.ok(edges.has(root), `缺少运行时根：${root}`)
    const visited = new Set<string>()
    const visit = (file: string): string[] | undefined => {
      if (file === 'src/runtime/config.ts') return [file]
      if (visited.has(file)) return undefined
      visited.add(file)
      for (const target of edges.get(file) ?? []) {
        const path = visit(target)
        if (path) return [file, ...path]
      }
      return undefined
    }
    const path = visit(root)
    if (path) paths.push(path.join(' → '))
  }
  return paths
}

const configFile = ts.readConfigFile(join(repositoryRoot, 'tsconfig.json'), file => readFileSync(file, 'utf8'))
assert.equal(configFile.error, undefined, '根 tsconfig 读取失败')
const parsedConfig = ts.parseJsonConfigFileContent(configFile.config, {
  useCaseSensitiveFileNames: true,
  fileExists: file => sourceFiles.includes(file),
  readFile: file => sourceScan.find(entry => entry.file === file)?.source,
  readDirectory: () => sourceFiles
}, repositoryRoot)
assert.deepEqual(parsedConfig.errors, [], '根 tsconfig 解析失败')

const samplePaths = (sources: Record<string, string>): string[] => staticPathsToConfig(
  Object.entries(sources).map(([file, source]) => {
    const absolute = join(repositoryRoot, file)
    return { file: absolute, ...readSpecifiers(absolute, source) }
  }),
  ['src/entry.ts'],
  parsedConfig.options
)

test('B8C T1 ffmpeg、db 与全部 live 根的静态闭包不加载宿主配置', () => {
  const roots = staticRoots(sourceFiles.map(repositoryPath))
  assert.deepEqual(staticPathsToConfig(sourceScan, roots, parsedConfig.options), [], '静态路径到达宿主配置')
})

test('B8C T2 根集合包含嵌套 tsx，不含声明文件', () => {
  assert.deepEqual(staticRoots([
    'src/module/utils/media/ffmpeg.ts',
    'src/module/db/index.ts',
    'src/module/platform/live/record.ts',
    'src/module/platform/live/preview.ts',
    'src/module/platform/live/nested/panel.tsx',
    'src/module/platform/live/types.d.ts'
  ]), [
    'src/module/utils/media/ffmpeg.ts',
    'src/module/db/index.ts',
    'src/module/platform/live/nested/panel.tsx',
    'src/module/platform/live/preview.ts',
    'src/module/platform/live/record.ts'
  ])
})

for (const [missing, message] of [
  ['src/module/utils/media/ffmpeg.ts', '缺少固定根：src/module/utils/media/ffmpeg.ts'],
  ['src/module/db/index.ts', '缺少固定根：src/module/db/index.ts'],
  ['src/module/platform/live/preview.ts', '缺少 live 根：src/module/platform/live/preview.ts'],
  ['src/module/platform/live/record.ts', '缺少 live 根：src/module/platform/live/record.ts']
]) {
  test(`B8C T2 缺少 ${missing} 不得空通过`, () => {
    const files = [
      'src/module/utils/media/ffmpeg.ts', 'src/module/db/index.ts',
      'src/module/platform/live/preview.ts', 'src/module/platform/live/record.ts'
    ].filter(file => file !== missing)
    assert.throws(() => staticRoots(files), { message })
  })
}

test('B8C T2 只有 live 声明文件仍算空目录', () => {
  assert.throws(() => staticRoots([
    'src/module/utils/media/ffmpeg.ts', 'src/module/db/index.ts', 'src/module/platform/live/types.d.ts'
  ]), { message: 'live 运行时根为空' })
})

for (const statement of [
  "import cfg from '@/runtime/config'",
  "import '@/runtime/config'",
  "export { cfg } from '@/runtime/config'",
  "export * from '@/runtime/config'",
  "import cfg = require('@/runtime/config')",
  "import { type Config } from '@/runtime/config'",
  "export { type Config } from '@/runtime/config'"
]) {
  test(`B8C T3 静态边 ${statement}`, () => {
    assert.deepEqual(samplePaths({
      'src/entry.ts': statement,
      'src/runtime/config.ts': 'export const cfg = {}'
    }), ['src/entry.ts → src/runtime/config.ts'])
  })
}

for (const statement of [
  "import type { Config } from '@/runtime/config'",
  "export type { Config } from '@/runtime/config'",
  "export type * from '@/runtime/config'",
  "import type cfg = require('@/runtime/config')",
  "const load = () => import('@/runtime/config')",
  "// import '@/runtime/config'\nconst text = \"import '@/runtime/config'\"",
  "import 'node:fs'; import 'fs'; import 'external-package'"
]) {
  test(`B8C T3 非运行时本地边 ${statement}`, () => {
    assert.deepEqual(samplePaths({ 'src/entry.ts': statement }), [])
  })
}

test('B8C T3 相对、目录 index、本地 paths 别名形成逐跳路径', () => {
  assert.deepEqual(samplePaths({
    'src/entry.ts': "import './bridge'",
    'src/bridge/index.ts': "export * from '@kkk/richtext'",
    'src/richtext/index.ts': "export { cfg } from '@/runtime/config'",
    'src/runtime/config.ts': 'export const cfg = {}'
  }), ['src/entry.ts → src/bridge/index.ts → src/richtext/index.ts → src/runtime/config.ts'])
})

for (const specifier of ['./missing', '@/missing', '@kkk/richtext']) {
  test(`B8C T3 本地缺失 ${specifier} 单独失败`, () => {
    assert.throws(() => samplePaths({ 'src/entry.ts': `import '${specifier}'` }), {
      message: `本地模块缺失：src/entry.ts:1 → ${specifier}`
    })
  })
}

test('B8C T3 坏语法单独失败', () => {
  assert.throws(() => samplePaths({ 'src/entry.ts': 'const broken =' }), /源码解析失败/)
})

test('B8C T3 声明文件不作为运行时中转', () => {
  assert.deepEqual(samplePaths({
    'src/entry.ts': "import './types'",
    'src/types.d.ts': "export * from '@/runtime/config'",
    'src/runtime/config.ts': 'export const cfg = {}'
  }), [])
})

test('B8C T3 纯环结束，环后通向目标仍报告完整路径', () => {
  const sources = {
    'src/entry.ts': "import './bridge'",
    'src/bridge.ts': "import './entry'"
  }
  assert.deepEqual(samplePaths(sources), [])
  assert.deepEqual(samplePaths({
    ...sources,
    'src/bridge.ts': "import './entry'; export * from '@/runtime/config'",
    'src/runtime/config.ts': 'export const cfg = {}'
  }), ['src/entry.ts → src/bridge.ts → src/runtime/config.ts'])
})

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
