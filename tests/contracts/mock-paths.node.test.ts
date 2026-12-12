import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { configDefaults } from 'vitest/config'

import { parseDiagnosticsOf } from '../helpers/comment-ast.ts'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const testExtensions = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mjsx', '.mts', '.mtsx', '.cjs', '.cjsx', '.cts', '.ctsx'])
/** auditMockPaths 碰磁盘只经这两个方法：自测给内存表，仓库扫描给真实 fs */
interface FileSystemView {
  fileExists: (file: string) => boolean
  readFile: (file: string) => string | undefined
}
/** 一次真实的 vi.mock / vi.doMock 调用；后几个字段按分类逐步补上 */
interface MockCall {
  file: string
  location: string
  callee: string
  expression?: string
  specifier?: string
  packageName?: string
  target?: string | undefined
}

const normalizePath = (file: string): string => resolve(file).replaceAll('\\', '/')

const unwrapExpression = (node: ts.Node | undefined): ts.Node | undefined => {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression
  return node
}

const memberAccess = (node: ts.Node | undefined): { object: ts.Expression, name: string } | undefined => {
  node = unwrapExpression(node)
  if (node && ts.isPropertyAccessExpression(node)) return { object: node.expression, name: node.name.text }
  if (node && ts.isElementAccessExpression(node)) {
    const argument = unwrapExpression(node.argumentExpression)
    if (argument && ts.isStringLiteralLike(argument)) return { object: node.expression, name: argument.text }
  }
}

const auditMockPaths = (sources: Map<string, string>, root: string, fileSystem: FileSystemView) => {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    allowJs: true,
    resolveJsonModule: true,
    noLib: true,
    noResolve: true,
    noEmit: true
  }
  // TS 不认 .mjsx/.ctsx 这类 vitest 照收的扩展名，根文件会被 createProgram 静默丢掉、调用数记 0；借名进程序，位置与解析仍用原名。
  const originalNames = new Map<string, string>()
  const sourceFiles = new Map([...sources].map(([file, text]): [string, ts.SourceFile] => {
    const programName = /\.[cm][jt]sx$/.test(file) ? `${file}.${file.endsWith('jsx') ? 'jsx' : 'tsx'}` : file
    originalNames.set(normalizePath(programName), file)
    return [normalizePath(programName), ts.createSourceFile(programName, text, ts.ScriptTarget.Latest, true)]
  }))
  // 只绑定传入测试的作用域，不加载被 mock 的模块或宿主配置。
  const program = ts.createProgram([...sourceFiles.keys()], options, {
    getSourceFile: file => sourceFiles.get(normalizePath(file)),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => root,
    getDirectories: () => [],
    fileExists: file => sourceFiles.has(normalizePath(file)),
    readFile: file => sourceFiles.get(normalizePath(file))?.text,
    getCanonicalFileName: normalizePath,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n'
  })
  const checker = program.getTypeChecker()
  const isVitestImport = (node: ts.Node | undefined, names: string[]): boolean => {
    node = unwrapExpression(node)
    if (!node || !ts.isIdentifier(node)) return false
    return checker.getSymbolAtLocation(node)?.declarations?.some(declaration => {
      let statement: ts.Node | undefined = declaration
      while (statement && !ts.isImportDeclaration(statement)) statement = statement.parent
      if (!statement || !ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'vitest' || statement.importClause?.isTypeOnly) return false
      if (ts.isNamespaceImport(declaration)) return names.includes('*')
      return ts.isImportSpecifier(declaration) && !declaration.isTypeOnly &&
        names.includes((declaration.propertyName ?? declaration.name).text)
    }) ?? false
  }
  const isMockCall = (node: ts.Node): node is ts.CallExpression => {
    if (!ts.isCallExpression(node)) return false
    const method = memberAccess(node.expression)
    if (!method || !['mock', 'doMock'].includes(method.name)) return false
    if (isVitestImport(method.object, ['vi', 'vitest'])) return true
    const owner = memberAccess(method.object)
    return owner !== undefined && ['vi', 'vitest'].includes(owner.name) && isVitestImport(owner.object, ['*'])
  }
  const resolutionHost: ts.ModuleResolutionHost = {
    // 声明文件没有可 mock 的运行时实现，不能替失效源码路径兜底。
    fileExists: (file: string) => !/\.d\.(?:ts|mts|cts)$/.test(file) && fileSystem.fileExists(file),
    readFile: fileSystem.readFile,
    getCurrentDirectory: () => root
  }
  /**
   * 从测试文件目录逐级向上找包清单，止于 root：依赖装在插件本地，宿主根的同名包不算数。
   * 不走 ts.resolveModuleName：resolutionHost 排除了 .d.ts，裸包会被它误判成找不到。
   * @param fromFile 发起 mock 的测试文件
   * @param packageName 包名（scoped 包为 `@scope/name`）
   * @returns 找到的 package.json 路径
   */
  const findPackageManifest = (fromFile: string, packageName: string): string | undefined => {
    const stop = normalizePath(root)
    for (let directory = dirname(fromFile); ; directory = dirname(directory)) {
      const manifest = join(directory, 'node_modules', packageName, 'package.json')
      if (fileSystem.fileExists(manifest)) return manifest
      if (normalizePath(directory) === stop || dirname(directory) === directory) return undefined
    }
  }
  const result = {
    calls: [] as MockCall[],
    checked: [] as MockCall[],
    missing: [] as MockCall[],
    skipped: [] as (MockCall & { reason: 'node' | 'virtual' | 'external' })[],
    dynamic: [] as MockCall[],
    parseErrors: [] as string[]
  }
  for (const [programName, sourceFile] of sourceFiles) {
    // sourceFiles 的每个键在建表时都登记过原名
    const fileName = originalNames.get(programName)!
    const location = (position: number): string => {
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(position)
      return `${normalizePath(fileName)}:${line + 1}:${character + 1}`
    }
    for (const error of parseDiagnosticsOf(sourceFile)) {
      result.parseErrors.push(`${location(error.start ?? 0)}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`)
    }
    const visit = (node: ts.Node): void => {
      if (isMockCall(node)) {
        const argument = unwrapExpression(node.arguments[0])
        const value = argument && ts.isCallExpression(argument) && argument.expression.kind === ts.SyntaxKind.ImportKeyword
          ? unwrapExpression(argument.arguments[0])
          : argument
        const call: MockCall = { file: fileName, location: location(node.getStart(sourceFile)), callee: node.expression.getText(sourceFile) }
        result.calls.push(call)
        if (!value || !ts.isStringLiteralLike(value)) {
          call.expression = argument?.getText(sourceFile) ?? '<缺少参数>'
          result.dynamic.push(call)
        } else {
          const specifier = value.text
          call.specifier = specifier
          let reason: 'node' | 'virtual' | 'external' | undefined
          if (isBuiltin(specifier)) reason = 'node'
          else if (specifier.startsWith('\0') || specifier.startsWith('virtual:')) reason = 'virtual'
          else if (!specifier.startsWith('@/') && specifier !== '@kkk/richtext' &&
            !/^\.{1,2}(?:\/|$)/.test(specifier) && !isAbsolute(specifier)) reason = 'external'
          if (reason === 'external') {
            // 拼错的包名（axois）同样长得像外部包，只放行 node_modules 里真有清单的；子路径只验包本身。
            const segments = specifier.split(/[?#]/)[0].split('/')
            const packageName = segments.slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
            call.packageName = packageName
            call.target = findPackageManifest(fileName, packageName)
            if (!call.target) result.missing.push(call)
          }
          if (reason) result.skipped.push({ ...call, reason })
          else {
            const path = specifier.split(/[?#]/)[0]
            let target = path
            if (path.startsWith('@/')) target = join(root, 'src', path.slice(2))
            else if (path === '@kkk/richtext') target = join(root, 'src', 'richtext', 'index.ts')
            call.target = ts.resolveModuleName(target, fileName, options, resolutionHost).resolvedModule?.resolvedFileName
            result.checked.push(call)
            if (!call.target) result.missing.push(call)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  return result
}

const assertMockPaths = (result: ReturnType<typeof auditMockPaths>): void => {
  assert.deepEqual(result.parseErrors, [], '测试源码必须可完整解析')
  assert.equal(result.missing.length, 0, result.missing.map(call => {
    const problem = call.packageName
      ? `找不到外部包 ${call.packageName}（从测试文件目录逐级查到仓库根的 node_modules 都没有它的 package.json）`
      : '找不到本地目标'
    return `${call.location}: ${call.callee}(${JSON.stringify(call.specifier)}) ${problem}`
  }).join('\n'))
}

const fixtureRoot = join(repositoryRoot, '__mock_paths_fixture__')
// fixture 源码要含字面 `${`，普通字符串直写会触发 no-template-curly-in-string。
const dollar = '$'
const auditFixture = (source: string, files: Record<string, string> = { 'src/existing.ts': '' }, extension = '.ts') => {
  const targets = new Map(Object.entries(files).map(([file, text]) => [normalizePath(join(fixtureRoot, file)), text]))
  return auditMockPaths(new Map([[join(fixtureRoot, `tests/sample.test${extension}`), source]]), fixtureRoot, {
    fileExists: (file: string) => targets.has(normalizePath(file)),
    readFile: (file: string) => targets.get(normalizePath(file))
  })
}
/**
 * 把 include glob 末段的扩展名语法（`?(a|b)`、`[ab]`、`{a,b}`、字面字符）展开成扩展名列表。
 * @param glob vitest include 项，如 `**\/*.{test,spec}.?(c|m)[jt]s?(x)`
 * @returns 带前导点的扩展名
 * @throws 遇到未支持的语法（嵌套、区间、取反）时抛出：少算一种扩展名会让门禁静默漏扫
 */
const globExtensions = (glob: string): string[] => {
  const expand = (tail: string): string[] => {
    if (!tail) return ['']
    const group = /^([?@])\(([\w|]*)\)|^\[(\w*)\]|^\{([\w,]*)\}/.exec(tail)
    let options = [tail[0]]
    if (group?.[3] !== undefined) options = [...group[3]]
    else if (group?.[4] !== undefined) options = group[4].split(',')
    else if (group) options = [...group[2].split('|'), ...(group[1] === '?' ? [''] : [])]
    else if (!/^\w/.test(tail)) throw new Error(`include glob 含未支持的扩展名语法：${tail}`)
    const rest = expand(tail.slice(group?.[0].length ?? 1))
    return options.flatMap(option => rest.map(suffix => option + suffix))
  }
  return expand(glob.slice(glob.lastIndexOf('.') + 1)).map(extension => `.${extension}`)
}
/** 真实磁盘适配器；statSync 跟随 pnpm 符号链接，包清单解析到 .pnpm 里的实体。 */
const realFileSystem: FileSystemView = {
  fileExists: file => statSync(file, { throwIfNoEntry: false })?.isFile() ?? false,
  readFile: file => readFileSync(file, 'utf8')
}

test('路径门禁自测：存在的相对源码目标通过', () => {
  const result = auditFixture("import { vi } from 'vitest'\nvi.mock('../src/existing')")
  assert.equal(result.calls.length, 1)
  assert.equal(result.checked.length, 1)
  assertMockPaths(result)
})

test('路径门禁自测：错一个字母会报告调用位置与说明符', () => {
  const result = auditFixture("import { vi } from 'vitest'\nvi.mock('../src/existinh')")
  assert.equal(result.missing.length, 1)
  assert.equal(result.missing[0].specifier, '../src/existinh')
  assert.match(result.missing[0].location, /sample\.test\.ts:2:1$/)
  assert.throws(() => assertMockPaths(result), /vi\.mock\("\.\.\/src\/existinh"\) 找不到本地目标/)
})

test('路径门禁自测：注释、字符串、模板文本和其它对象的 mock 不算调用', () => {
  const source = [
    "import { vi } from 'vitest'",
    "// vi.mock('../src/missing-comment')",
    "/* vi.mock('../src/missing-block') */",
    'const text = "vi.mock(\'../src/missing-string\')"',
    "const template = `vi.mock('../src/missing-template')`",
    "other.mock('../src/missing-other')",
    "vi.mocked('../src/missing-mocked')",
    "vi.mock('../src/existing')"
  ].join('\n')
  const result = auditFixture(source)
  assert.equal(result.calls.length, 1)
  assert.equal(result.checked.length, 1)
  assertMockPaths(result)
})

test('路径门禁自测：识别 Vitest 导入别名但不误认同名局部变量', () => {
  const source = [
    "import { vi, vi as testVi, vitest } from 'vitest'",
    "import * as testing from 'vitest'",
    "testVi.mock('../src/existing')",
    "vitest.mock('../src/existing')",
    "testing.vi.mock('../src/existing')",
    "vi['mock']('../src/existing')",
    "function shadow(vi) { vi.mock('../src/missing-shadow') }",
    "{ const vi = other; vi.mock('../src/missing-local') }"
  ].join('\n')
  const result = auditFixture(source)
  assert.equal(result.calls.length, 4)
  assert.equal(result.checked.length, 4)
  assertMockPaths(result)
  assert.equal(auditFixture("import { vi } from 'another-package'\nvi.mock('../src/missing')").calls.length, 0)
})

test('路径门禁自测：源码别名正确解析且拼错仍会失败', () => {
  const result = auditFixture([
    "import { vi } from 'vitest'",
    "vi.mock('@/existing')",
    "vi.mock('@/existinh')",
    "vi.mock('@kkk/richtext')"
  ].join('\n'), { 'src/existing.ts': '', 'src/richtext/index.ts': '' })
  assert.equal(result.calls.length, 3)
  assert.equal(result.checked.length, 3)
  assert.deepEqual(result.missing.map(call => call.specifier), ['@/existinh'])
})

test('路径门禁自测：显式扩展名映射源码，目录必须有入口', () => {
  const specifiers = [
    '../src/existing.ts', '../src/existing.js', '../src/view.jsx',
    '../src/esm.mjs', '../src/common.cjs', '../src/native.js',
    '../src/barrel', '../src/package', '../src/data.json', '../src/existing.ts?raw',
    '../src/empty', '../src/existing.mjs', '../src/types-only'
  ]
  const result = auditFixture([
    "import { vi } from 'vitest'",
    ...specifiers.map(specifier => `vi.mock(${JSON.stringify(specifier)})`)
  ].join('\n'), {
    'src/existing.ts': '',
    'src/view.tsx': '',
    'src/esm.mts': '',
    'src/common.cts': '',
    'src/native.js': '',
    'src/barrel/index.ts': '',
    'src/package/package.json': '{"main":"entry.js"}',
    'src/package/entry.ts': '',
    'src/data.json': '{}',
    'src/empty/not-an-entry.ts': '',
    'src/types-only.d.ts': ''
  })
  assert.equal(result.checked.length, specifiers.length)
  assert.deepEqual(result.missing.map(call => call.specifier), [
    '../src/empty', '../src/existing.mjs', '../src/types-only'
  ])
})

test('路径门禁自测：点号相对目录不能被当作外部包跳过', () => {
  const source = "import { vi } from 'vitest'\nvi.mock('.')\nvi.doMock('..')"
  const result = auditFixture(source, { 'tests/index.ts': '', 'index.ts': '' })
  assert.equal(result.checked.length, 2)
  assert.equal(result.skipped.length, 0)
  assertMockPaths(result)
  assert.deepEqual(auditFixture(source, {}).missing.map(call => call.specifier), ['.', '..'])
})

test('路径门禁自测：绝对路径按本地目标检查，不能被当作外部包跳过', () => {
  const existing = normalizePath(join(fixtureRoot, 'src', 'existing.ts'))
  const missing = normalizePath(join(fixtureRoot, 'src', 'existinh.ts'))
  const result = auditFixture([
    "import { vi } from 'vitest'",
    `vi.mock(${JSON.stringify(existing)})`,
    `vi.mock(${JSON.stringify(missing)})`
  ].join('\n'))
  assert.equal(result.calls.length, 2)
  assert.equal(result.checked.length, 2)
  assert.equal(result.skipped.length, 0)
  assert.equal(normalizePath(result.checked[0].target!), existing)
  assert.deepEqual(result.missing.map(call => call.specifier), [missing])
  assert.throws(() => assertMockPaths(result), /找不到本地目标/)
})

test('路径门禁自测：外部包、node: 与虚拟模块分别计数而不查本地目标', () => {
  const source = [
    "import { vi } from 'vitest'",
    "vi.mock('axios')",
    "vi.mock('@scope/package')",
    "vi.mock('node:fs')",
    "vi.mock('virtual:generated')",
    `vi.mock(${JSON.stringify('\0virtual:generated')})`
  ].join('\n')
  const result = auditFixture(source, {
    'node_modules/axios/package.json': '{}',
    'node_modules/@scope/package/package.json': '{}'
  })
  assert.equal(result.calls.length, 5)
  assert.equal(result.checked.length, 0)
  assert.deepEqual(result.skipped.map(call => call.reason), ['external', 'external', 'node', 'virtual', 'virtual'])
  assertMockPaths(result)
})

test('路径门禁自测：裸内置模块和 node: 入口不查外部包', () => {
  const result = auditFixture([
    "import { vi } from 'vitest'",
    "vi.mock('fs')",
    "vi.mock('fs/promises')",
    "vi.mock('node:fs')",
    "vi.mock('node:fs/promises')"
  ].join('\n'), {})
  assert.equal(result.calls.length, 4)
  assert.equal(result.checked.length, 0)
  assert.deepEqual(result.skipped.map(call => [call.specifier, call.reason]), [
    ['fs', 'node'], ['fs/promises', 'node'], ['node:fs', 'node'], ['node:fs/promises', 'node']
  ])
  assertMockPaths(result)
})

test('路径门禁自测：拼错内置名称仍按缺失外部包报错', () => {
  const result = auditFixture("import { vi } from 'vitest'\nvi.mock('fss')", {})
  assert.deepEqual(result.missing.map(call => call.specifier), ['fss'])
  assert.deepEqual(result.skipped.map(call => call.reason), ['external'])
  assert.throws(() => assertMockPaths(result), /vi\.mock\("fss"\) 找不到外部包 fss/)
})

test('路径门禁自测：外部包按首段（scoped 取两段）逐级查 node_modules，拼错会失败', () => {
  const result = auditFixture([
    "import { vi } from 'vitest'",
    "vi.mock('axios')",
    "vi.mock('axios/lib/core')",
    "vi.mock('axois')",
    "vi.mock('@ikenxuan/amagi')",
    "vi.mock('@ikenxuan/amagi/sub?x')",
    "vi.mock('@ikenxuan/amagl')",
    "vi.mock('@ikenxuan')",
    "vi.mock('nested-only')",
    "vi.mock('host-only')"
  ].join('\n'), {
    'node_modules/axios/package.json': '{}',
    'node_modules/@ikenxuan/amagi/package.json': '{}',
    'tests/node_modules/nested-only/package.json': '{}',
    '../node_modules/host-only/package.json': '{}'
  })
  assert.equal(result.skipped.length, 9)
  assert.ok(result.skipped.every(call => call.reason === 'external'))
  assert.deepEqual(result.missing.map(call => call.specifier), ['axois', '@ikenxuan/amagl', '@ikenxuan', 'host-only'])
  assert.deepEqual(result.missing.map(call => call.packageName), ['axois', '@ikenxuan/amagl', '@ikenxuan', 'host-only'])
  assert.match(normalizePath(result.skipped[1].target!), /__mock_paths_fixture__\/node_modules\/axios\/package\.json$/)
  assert.match(normalizePath(result.skipped[4].target!), /__mock_paths_fixture__\/node_modules\/@ikenxuan\/amagi\/package\.json$/)
  assert.match(normalizePath(result.skipped[7].target!), /__mock_paths_fixture__\/tests\/node_modules\/nested-only\/package\.json$/)
  assert.throws(() => assertMockPaths(result), /vi\.mock\("axois"\) 找不到外部包 axois/)
})

test('路径门禁自测：真实 fs 适配器能区分存在与不存在', () => {
  // 存在侧锚在插件入口：模块重构搬得动 utils/ 里任何文件，搬动入口就是改插件形态了。
  const result = auditMockPaths(new Map([[join(repositoryRoot, 'tests', '__sentinel__.test.ts'), [
    "import { vi } from 'vitest'",
    "vi.mock('@/index')",
    "vi.mock('@/__definitely_missing__')",
    "vi.mock('typescript')",
    "vi.mock('__definitely_missing_package__')"
  ].join('\n')]]), repositoryRoot, realFileSystem)
  assert.equal(result.calls.length, 4)
  assert.match(normalizePath(result.checked[0].target!), /src\/index\.ts$/)
  assert.match(normalizePath(result.skipped[0].target!), /node_modules\/typescript\/package\.json$/)
  assert.deepEqual(result.missing.map(call => call.specifier), ['@/__definitely_missing__', '__definitely_missing_package__'])
})

test('路径门禁自测：静态模板和 import 字面量可检查，动态参数单列', () => {
  const result = auditFixture([
    "import { vi } from 'vitest'",
    'vi.mock(`../src/existing`)',
    "vi.mock(import('../src/existing'))",
    'vi.mock(modulePath)',
    `vi.mock(\`../src/${dollar}{name}\`)`,
    'vi.mock(import(modulePath))'
  ].join('\n'))
  assert.equal(result.calls.length, 5)
  assert.equal(result.checked.length, 2)
  assert.equal(result.dynamic.length, 3)
  assert.deepEqual(result.dynamic.map(call => call.expression), ['modulePath', `\`../src/${dollar}{name}\``, 'import(modulePath)'])
  assertMockPaths(result)
})

test('路径门禁自测：vi.doMock 的字符串、静态模板与 import 说明符同样受检', () => {
  const result = auditFixture([
    "import { vi } from 'vitest'",
    "vi.doMock('../src/existing')",
    'vi.doMock(`@/existing`)',
    "vi.doMock(import('../src/existing.js'))",
    'vi.doMock(import(`../src/existing`))',
    "vi.doMock('../src/existinh')",
    'vi.doMock(modulePath)',
    "other.doMock('../src/missing-other')"
  ].join('\n'))
  assert.equal(result.calls.length, 6)
  assert.equal(result.checked.length, 5)
  assert.deepEqual(result.missing.map(call => call.specifier), ['../src/existinh'])
  assert.equal(result.dynamic.length, 1)
  assert.throws(() => assertMockPaths(result), /vi\.doMock\("\.\.\/src\/existinh"\) 找不到本地目标/)
})

test('路径门禁自测：语法错误必须报出位置，不能空通过', () => {
  const result = auditFixture("import { vi } from 'vitest'\nvi.mock('../src/existing'")
  assert.ok(result.parseErrors.length > 0)
  assert.match(result.parseErrors[0], /sample\.test\.ts:2:/)
  assert.throws(() => assertMockPaths(result), /测试源码必须可完整解析/)
})

test('路径门禁自测：TS 包装表达式和模板插值中的真实调用仍受检', () => {
  const result = auditFixture([
    "import { vi as mocker } from 'vitest'",
    "(mocker as unknown).mock(('../src/existing' as string))",
    'mocker!.doMock((import(`../src/existing`) satisfies unknown))',
    `const text = \`ignored mocker.mock('../src/not-a-call') ${dollar}{mocker.doMock('../src/existing')}\``
  ].join('\n'))
  assert.equal(result.calls.length, 3)
  assert.equal(result.checked.length, 3)
  assertMockPaths(result)
})

test('路径门禁自测：扫描的扩展名覆盖 vitest 默认 include 的每一种', () => {
  // 期望取自 vitest 而不是 testExtensions 本身，否则常量漏一种扩展名永远对得上。
  const expected = [...new Set(configDefaults.include.flatMap(globExtensions))]
  assert.ok(expected.includes('.ts') && expected.includes('.mjs'), `include 解析结果异常：${expected.join(' ')}`)
  assert.deepEqual(expected.filter(extension => !testExtensions.has(extension)), [], `include：${configDefaults.include.join(' ')}`)
  assert.deepEqual(globExtensions('**/*.{test,spec}.?(c|m)[jt]s?(x)'), [
    '.cjsx', '.cjs', '.ctsx', '.cts', '.mjsx', '.mjs', '.mtsx', '.mts', '.jsx', '.js', '.tsx', '.ts'
  ])
  assert.throws(() => globExtensions('**/*.test.[!j]s'), /未支持的扩展名语法/)
})

test('路径门禁自测：全部测试扩展名与含 NUL 的 UTF-8 源码均能解析', () => {
  for (const extension of testExtensions) {
    const source = `import { vi } from 'vitest'\nconst value = '${String.fromCharCode(0)}'\nvi.mock('../src/existing')`
    const result = auditFixture(source, undefined, extension)
    assert.equal(result.calls.length, 1, extension)
    assert.equal(result.checked.length, 1, extension)
    assertMockPaths(result)
  }
})

test('tests/ 中 vi.mock / vi.doMock 的静态本地说明符必须指向现存目标', t => {
  const sources = new Map<string, string>()
  const visitDirectory = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name)
      if (entry.isDirectory()) visitDirectory(file)
      else if (entry.isFile() && testExtensions.has(extname(entry.name))) sources.set(file, readFileSync(file, 'utf8'))
    }
  }
  visitDirectory(join(repositoryRoot, 'tests'))
  const result = auditMockPaths(sources, repositoryRoot, realFileSystem)
  const skippedCount = (reason: string): number => result.skipped.filter(call => call.reason === reason).length
  const externalPackages = Map.groupBy(result.skipped.filter(call => call.reason === 'external'), call => call.packageName)
  const callsByTopDirectory = Map.groupBy(result.calls, call => relative(join(repositoryRoot, 'tests'), call.file).split(/[\\/]/)[0])
  t.diagnostic(`扫描文件 ${sources.size}，含 NUL ${[...sources.values()].filter(source => source.includes('\0')).length}；真实 mock 调用 ${result.calls.length}，静态本地 ${result.checked.length}，失效 ${result.missing.length}`)
  t.diagnostic(`外部包 ${skippedCount('external')}（已逐条核对 node_modules 包清单：${[...externalPackages].map(([name, calls]) => `${name}×${calls.length}`).join('、')}）、跳过 node: ${skippedCount('node')}、虚拟模块 ${skippedCount('virtual')}；动态说明符 ${result.dynamic.length}（仅计数，未验证目标，不执行表达式）`)
  t.diagnostic(`各顶层目录 mock 调用：${[...callsByTopDirectory].map(([directory, calls]) => `${directory} ${calls.length}`).join('、')}`)
  for (const call of result.dynamic) t.diagnostic(`${call.location}: 未验证动态说明符 ${call.expression}`)
  assert.ok(result.calls.length > 0, '扫描不能在没有识别任何 mock 调用时空通过')
  // 只看总数时把扫描根缩到某个子目录照样能过，所以按目录各要一个下限，不钉会随增删漂移的精确数。
  for (const directory of ['unit', 'integration']) {
    assert.ok((callsByTopDirectory.get(directory) ?? []).length > 0, `tests/${directory} 下必须扫到 mock 调用，扫描范围不能被缩小`)
  }
  assert.equal(result.calls.length, result.checked.length + result.skipped.length + result.dynamic.length)
  assertMockPaths(result)
})
