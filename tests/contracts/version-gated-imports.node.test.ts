/**
 * 内置模块里晚于 engines 下限的导出不许具名导入。
 *
 * 原生 ESM 在链接期校验具名导出：engines 允许的最低版本上没有的导出，具名导入会让整张模块图链接失败，
 * 运行期的 `typeof` 降级判断根本轮不到。vitest 把内置模块的具名导入改写成命名空间对象上的属性访问，缺导出只得到 undefined，
 * 单测复现不了这种失败，只能静态扫源码。只扫 src/，不依赖 lib/。
 *
 * 门控表不手写：用 TS checker 从 `@types/node` 的 `@since` 现算，下限读 `package.json` 的 `engines.node`，两边升级都不会静默落后。
 * 必须走 checker：`module.d.ts` 是 `export =` + 合并命名空间的形状，只读语法树一个门控导出都找不到。
 * 盲区：没有 `@since` 的导出（几乎都是老 API）、以及 `@types/node` 自己写错的版本，都不受门控。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const sourceRoot = join(repositoryRoot, 'src')
const typeRoots = join(repositoryRoot, 'node_modules', '@types')

/**
 * 解析 `engines.node` 的下限。
 * 只认单个 `>=` 下限，缺的段补 0；别的写法直接抛错，不回落到某个默认值 —— 回落等于门禁静默换了判据。
 * @param range `engines.node` 原文，如 `>=22.12.0`、`>=24`
 * @returns `[major, minor, patch]`
 * @throws 不是单个 `>=` 下限时
 */
const parseEnginesFloor = (range: unknown): number[] => {
  const match = typeof range === 'string' ? /^\s*>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(range) : null
  if (!match) throw new Error(`engines.node 写法认不出：${JSON.stringify(range)}，门控表只认单个 >= 下限`)
  return match.slice(1, 4).map(part => Number(part ?? 0))
}

const compareVersions = (left: number[], right: number[]): number => left[0] - right[0] || left[1] - right[1] || left[2] - right[2]

/**
 * 一个导出按下限算出的门控版本。
 * 回移植的导出有多条 `@since`（`v23.5.0, v22.15.0`），要取下限所在发布线上的那条：
 * 同主版本的优先；没有就取高于下限主版本里最小的；全都更老就取最大的。
 * @param versions 这个导出全部 `@since` 版本
 * @param floor engines 下限
 * @returns 严格高于下限时为那个版本，否则 undefined
 */
const gatedSince = (versions: number[][], floor: number[]): number[] | undefined => {
  const sorted = [...versions].sort(compareVersions)
  const effective = sorted.find(version => version[0] === floor[0]) ??
    sorted.find(version => version[0] > floor[0]) ??
    sorted.at(-1)
  return effective && compareVersions(effective, floor) > 0 ? effective : undefined
}

const normalizePath = (file: string): string => file.replaceAll('\\', '/').toLowerCase()

/**
 * 用 TS checker 读出每个内置模块的值导出及其 `@since`。
 * 根文件是内存里的空文件：TS 没有根文件时连 `types` 都不加载。`node:x` 与 `x` 是同一份声明只算一次，
 * `node:test` 这类只有带前缀写法的模块照原名收。
 * @returns 模块 → 导出名 → `@since` 版本；以及全部内置说明符
 * @throws `@types/node` 不在时：缺了就是门禁没在守，不能跳过
 */
const readBuiltinSince = (): { exports: Map<string, Map<string, number[][]>>, specifiers: Set<string> } => {
  if (!existsSync(join(typeRoots, 'node', 'package.json'))) throw new Error('缺 node_modules/@types/node，门控表求不出来')
  const options: ts.CompilerOptions = { types: ['node'], typeRoots: [typeRoots], noEmit: true, skipLibCheck: true, lib: ['lib.es2023.d.ts'] }
  const rootName = join(repositoryRoot, '__version_gated_imports__.ts')
  const isRoot = (file: string): boolean => normalizePath(file) === normalizePath(rootName)
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile.bind(host)
  const fileExists = host.fileExists.bind(host)
  host.getSourceFile = (file, language, ...rest) => isRoot(file) ? ts.createSourceFile(file, '', language) : getSourceFile(file, language, ...rest)
  host.fileExists = file => isRoot(file) || fileExists(file)
  const checker = ts.createProgram([rootName], options, host).getTypeChecker()

  const modules = new Map(checker.getAmbientModules()
    .filter(symbol => symbol.declarations?.some(declaration => /\/@types\/node\//.test(normalizePath(declaration.getSourceFile().fileName))))
    .map(symbol => [symbol.name.replace(/^"|"$/g, ''), symbol]))
  const exports = new Map<string, Map<string, number[][]>>()
  for (const [name, symbol] of modules) {
    const bare = name.replace(/^node:/, '')
    if (name !== bare && modules.has(bare)) continue
    const byName = new Map<string, number[][]>()
    for (const exported of checker.getExportsOfModule(symbol)) {
      const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
      // 纯类型导出被 verbatimModuleSyntax 擦掉，不进链接
      if (!(target.flags & ts.SymbolFlags.Value)) continue
      const since = target.getJsDocTags(checker)
        .filter(tag => tag.name === 'since')
        .map(tag => ts.displayPartsToString(tag.text))
        .join(', ')
      byName.set(exported.name, [...since.matchAll(/v?(\d+)\.(\d+)\.(\d+)/g)].map(match => match.slice(1, 4).map(Number)))
    }
    exports.set(name, byName)
  }
  return { exports, specifiers: new Set(modules.keys()) }
}

/**
 * 按下限求门控表，键是源码里会出现的说明符（`zlib` 与 `node:zlib` 指向同一张表）。
 * @param since {@link readBuiltinSince} 的结果
 * @param floor engines 下限
 * @returns 说明符 → 导出名 → 首次出现的版本；只收严格高于下限的
 */
const gatedTable = (since: ReturnType<typeof readBuiltinSince>, floor: number[]): Map<string, Map<string, string>> => {
  const byModule = new Map<string, Map<string, string>>()
  for (const [name, byName] of since.exports) {
    const gated = new Map<string, string>()
    for (const [exportName, versions] of byName) {
      const version = gatedSince(versions, floor)
      if (version) gated.set(exportName, version.join('.'))
    }
    byModule.set(name, gated)
  }
  return new Map([...since.specifiers].map(specifier =>
    [specifier, byModule.get(specifier) ?? byModule.get(specifier.replace(/^node:/, '')) ?? new Map()]))
}

/** 门控表摊平成 `模块.导出@版本`，诊断与断言共用 */
const flattenTable = (table: Map<string, Map<string, string>>): string[] => [...new Set([...table].flatMap(([specifier, gated]) =>
  [...gated].map(([name, version]) => `${specifier.replace(/^node:/, '')}.${name}@${version}`)))].sort()

const collectSources = (directory: string, found: string[] = []): string[] => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) collectSources(file, found)
    else if (entry.isFile() && ['.ts', '.tsx'].includes(extname(entry.name)) && !entry.name.endsWith('.d.ts')) found.push(file)
  }
  return found
}

/**
 * 扫出一份源码对内置模块的静态导入与转出，以及其中链接期就要校验的版本门控具名绑定。
 * @param file 只用于语法种类和定位，不会加载模块
 * @param text 源码原文
 * @param table {@link gatedTable} 求出的门控表，它的键也决定哪些说明符算内置模块
 * @returns 内置模块静态导入/转出条数与命中描述
 */
const scanSource = (file: string, text: string, table: Map<string, Map<string, string>>): { imports: number, hits: string[] } => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const hits: string[] = []
  let imports = 0
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
    const specifier = statement.moduleSpecifier
    if (!specifier || !ts.isStringLiteral(specifier) || !table.has(specifier.text)) continue
    imports++
    // 上面刚判过 table.has
    const gated = table.get(specifier.text)!
    const isImport = ts.isImportDeclaration(statement)
    // 整条 `import type` / `export type` 与行内 `type` 都会被 verbatimModuleSyntax 擦掉，不进链接
    if (isImport ? statement.importClause?.isTypeOnly : statement.isTypeOnly) continue
    const bindings = isImport ? statement.importClause?.namedBindings : statement.exportClause
    if (!bindings || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) continue
    for (const element of bindings.elements) {
      const name = (element.propertyName ?? element.name).text
      if (element.isTypeOnly || !gated.has(name)) continue
      const { line } = source.getLineAndCharacterOfPosition(element.getStart(source))
      hits.push(`${file}:${line + 1} ${specifier.text} 的 ${name}（Node ${gated.get(name)} 起才有）`)
    }
  }
  return { imports, hits }
}

// 自测用固定的合成下限求表（真实下限提高后表可能为空，命中路径就没人验了）；过一遍解析函数，解析坏了自测跟着红
const SELF_TEST_FLOOR = parseEnginesFloor('>=22.12.0')
const sinceStarted = performance.now()
const builtinSince = readBuiltinSince()
const sinceCost = `${Math.round(performance.now() - sinceStarted)}ms，进程峰值 RSS ${Math.round(process.resourceUsage().maxRSS / 1024)}MB`

const selfTestCases: [name: string, text: string, hits: number, imports: number][] = [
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
  ['注释与字串', "// import { registerHooks } from 'node:module'\nconst s = \"import { registerHooks } from 'node:module'\"", 0, 0],
  ['别的内置模块的门控导出', "import { zstdCompressSync } from 'node:zlib'", 1, 1],
  ['别的内置模块、无前缀', "import { diff } from 'util'", 1, 1],
  ['子路径模块', "import { resolveTlsa } from 'node:dns/promises'", 1, 1],
  ['只有带前缀写法的模块', "import { assert } from 'node:test'", 1, 1],
  ['不带前缀的同名包不是内置模块', "import { assert } from 'test'", 0, 0],
  ['同一模块里的老导出', "import { inflateSync } from 'node:zlib'", 0, 1],
  ['命名空间导入别的内置模块', "import * as zlib from 'node:zlib'\nzlib.zstdCompressSync(buf)", 0, 1],
  ['名字对、模块不对', "import { registerHooks } from 'node:util'", 0, 1]
]

test('门禁自测：engines 下限只认单个 >=，缺的段补 0，认不出就失败', () => {
  assert.deepEqual(parseEnginesFloor('>=22.12.0'), [22, 12, 0])
  assert.deepEqual(parseEnginesFloor('>=24'), [24, 0, 0])
  assert.deepEqual(parseEnginesFloor('>=24.0.0'), [24, 0, 0])
  assert.deepEqual(parseEnginesFloor('>= 24.1'), [24, 1, 0])
  for (const range of ['^22.12.0', '22.x', '>=22.12.0 <25', '>=22 || >=24', '24', '', undefined]) {
    assert.throws(() => parseEnginesFloor(range), /engines\.node/, `${JSON.stringify(range)} 不该被当成某个下限`)
  }
})

test('门禁自测：多条 @since 取下限所在发布线上的那条', () => {
  const cases: [versions: string[], floor: string, gated: boolean][] = [
    [['22.15.0', '23.5.0'], '22.12.0', true],
    [['22.15.0', '23.5.0'], '24.0.0', false],
    [['22.19.0', '24.5.0'], '24.0.0', true],
    [['22.19.0', '24.5.0'], '22.20.0', false],
    [['24.0.0'], '24.0.0', false],
    [['23.9.0', '25.1.0'], '24.0.0', true],
    [[], '22.12.0', false]
  ]
  for (const [versions, floor, gated] of cases) {
    const result = gatedSince(versions.map(version => version.split('.').map(Number)), parseEnginesFloor(`>=${floor}`))
    assert.equal(result !== undefined, gated, `${versions.join(', ')} 在下限 ${floor}：门控应为 ${gated}，得到 ${result?.join('.')}`)
  }
})

test('门禁自测：门控表从 @types/node 现算，且不是空表', t => {
  const table = gatedTable(builtinSince, SELF_TEST_FLOOR)
  const flat = flattenTable(table)
  t.diagnostic(`since-checker 用时 ${sinceCost}；内置模块说明符 ${builtinSince.specifiers.size}`)
  t.diagnostic(`合成下限 ${SELF_TEST_FLOOR.join('.')} 的门控表 ${flat.length} 项：${flat.join(' ')}`)
  assert.equal(table.get('node:module')?.get('registerHooks'), '22.15.0')
  assert.equal(table.get('module')?.get('registerHooks'), '22.15.0')
  assert.equal(table.get('node:module')?.has('createRequire'), false)
  assert.ok(table.get('node:zlib')?.has('zstdCompressSync'), 'zlib.zstdCompressSync 应在表里')
  // 声明形状一变，checker 可能静默求出空表，第一版语法树探针就是这么一个都没找到
  assert.ok(flat.length >= 5, `门控表只有 ${flat.length} 项`)
})

test('门禁自测：版本门控导出只在静态具名绑定时命中', () => {
  const table = gatedTable(builtinSince, SELF_TEST_FLOOR)
  for (const [name, text, hits, imports] of selfTestCases) {
    const result = scanSource('sample.ts', text, table)
    assert.equal(result.hits.length, hits, `${name}：命中数不对 ${JSON.stringify(result.hits)}`)
    assert.equal(result.imports, imports, `${name}：内置模块静态导入计数不对`)
  }
})

test('src 不具名导入晚于 engines 下限的内置模块导出', t => {
  const range = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')).engines?.node
  const floor = parseEnginesFloor(range)
  const table = gatedTable(builtinSince, floor)
  const flat = flattenTable(table)
  const files = collectSources(sourceRoot)
  const results = files.map(file => scanSource(relative(repositoryRoot, file).split(sep).join('/'), readFileSync(file, 'utf8'), table))
  const imports = results.reduce((sum, result) => sum + result.imports, 0)
  t.diagnostic(`engines.node ${range} → 下限 ${floor.join('.')}，门控表 ${flat.length} 项：${flat.join(' ') || '（空）'}`)
  t.diagnostic(`扫描 src 文件 ${files.length}，内置模块静态导入 ${imports}`)
  assert.ok(files.length > 0, '扫描不能在没有找到任何 src 文件时空通过')
  assert.ok(imports > 0, '扫描不能在没有识别任何内置模块导入时空通过')
  assert.deepEqual(
    results.flatMap(result => result.hits),
    [],
    '这些导出晚于 engines 下限，具名导入会在旧版 Node 上链接期失败：改成 `import * as` 再判 `typeof`'
  )
})
