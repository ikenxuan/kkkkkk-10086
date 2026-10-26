import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

/**
 * 校验构建产物里的运行时导入都声明在 `dependencies` 里。
 *
 * 起因：`src/module/platform/douyin/parse/render.ts` 从 39b5980 起 `import { format,
 * fromUnixTime } from 'date-fns'`，而 date-fns 一直挂在 devDependencies 下。
 * 本地和 CI 都装全量依赖，所以 lint / typecheck / build / 全量测试全绿；
 * 但发布流水线（build-push-preview.yml、release-and-push-build.yml）在推分支前会跑
 * `pnpm pkg delete devDependencies`，用户装到的 package.json 里根本没有 date-fns，
 * 于是线上 bot 一加载就 ERR_MODULE_NOT_FOUND，push.js 和 tools.js 全部载入失败。
 *
 * 这类问题在开发机上不可能自己暴露，只能靠这道检查在发布前拦住。
 */

const repositoryRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')

/**
 * Node 内置模块。带 `node:` 前缀的直接放过，这里列的是可以裸写的那批。
 * 只需覆盖本仓库真正用到的，多写无害、少写会被误报出来，不会漏放。
 */
const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'crypto', 'events', 'fs', 'http', 'https', 'module', 'net',
  'os', 'path', 'perf_hooks', 'querystring', 'readline', 'stream', 'string_decoder', 'timers',
  'tls', 'url', 'util', 'worker_threads', 'zlib'
])

/** 认出 `require()`、`require.resolve()`、`import()`、`import.meta.resolve()` 四种调用，其余返回 null */
const moduleCallKind = (call: ts.CallExpression): string | null => {
  const callee = call.expression
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return 'import()'
  if (ts.isIdentifier(callee)) return callee.text === 'require' ? 'require()' : null
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'resolve') return null
  if (ts.isIdentifier(callee.expression) && callee.expression.text === 'require') return 'require.resolve()'
  return ts.isMetaProperty(callee.expression) && callee.expression.keywordToken === ts.SyntaxKind.ImportKeyword
    ? 'import.meta.resolve()'
    : null
}

/**
 * 取出产物文件里的全部模块说明符：静态 import/export，以及出现在任意位置（`return` 后、函数体内）的上面四种调用。
 *
 * 走语法树而不是正则：注释、`@typedef {import('highlight.js').X}` 这类 JSDoc 和字符串内容都不是节点，
 * 天然不计入；也不会因为字符串里含 `/*` 就把后面一整段代码当注释剥掉。
 *
 * **只认字面量说明符**（含无插值的模板串），所以「由宿主提供、本插件刻意不声明」的模块要把说明符写成
 * `string` 变量来绕开——目前只有 `utils/media/UploadRecord.ts` 的 icqq 是这种情况，理由写在那里。
 * 加这类例外时务必在调用点写清楚，否则跟「忘了声明」在产物里长得一模一样。
 * 非字面量的调用只记行号和种类，由调用方计数，不判红。
 *
 * @param sourceFile 已解析的产物文件
 * @returns 字面量说明符，以及非字面量调用的行号与种类
 */
const readSpecifiers = (sourceFile: ts.SourceFile) => {
  const specifiers: string[] = []
  const nonLiteral: Array<{ line: number, kind: string }> = []
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node)) {
      const kind = moduleCallKind(node)
      const argument = node.arguments[0]
      if (kind && argument && ts.isStringLiteralLike(argument)) specifiers.push(argument.text)
      else if (kind) nonLiteral.push({ line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1, kind })
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return { specifiers, nonLiteral }
}

/** `date-fns/locale/zh-CN` -> `date-fns`；`@scope/pkg/sub` -> `@scope/pkg` */
const toPackageName = (specifier: string): string => {
  const segments = specifier.split('/')
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]!
}

const collectFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) collectFiles(full, out)
    else if (full.endsWith('.js') || full.endsWith('.mjs') || full.endsWith('.cjs')) out.push(full)
  }
  return out
}

/**
 * 扫描 `<root>/lib` 下的构建产物，找出没有声明在 `dependencies` 里的运行时导入。
 *
 * 全部文件建一个 Program，因为语法诊断的公开 API 只在 Program 上（`createSourceFile` 那份不在公开声明里）。
 * 有语法错误的文件记进 `parseErrors` 且不再取说明符：残缺的语法树会静默少报导入，必须让调用方判红。
 *
 * @param root 仓库根目录，读它的 `package.json` 与 `lib/`
 * @returns 扫描文件数、未声明的包（包名 -> 引用它的产物文件）、devDependencies 名单、语法错误与非字面量调用（都带 `文件:行`）
 */
export const auditRuntimeDeps = (root: string) => {
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    name?: string
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const dependencies = new Set(Object.keys(packageJson.dependencies ?? {}))
  const devDependencies = new Set(Object.keys(packageJson.devDependencies ?? {}))

  /** 包名 -> 引用它的产物文件 */
  const offenders = new Map<string, Set<string>>()
  const parseErrors: string[] = []
  const nonLiteral: string[] = []
  const files = collectFiles(join(root, 'lib'))
  const program = ts.createProgram(files, { allowJs: true, noResolve: true, noLib: true, noEmit: true, types: [] })

  for (const file of files) {
    const relative = file.slice(root.length + 1).replaceAll('\\', '/')
    const sourceFile = program.getSourceFile(file)
    if (!sourceFile) {
      parseErrors.push(`${relative} TypeScript 没有收录这个文件`)
      continue
    }
    const diagnostics = program.getSyntacticDiagnostics(sourceFile)
    if (diagnostics.length > 0) {
      for (const diagnostic of diagnostics) {
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0)
        parseErrors.push(`${relative}:${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`)
      }
      continue
    }
    const extracted = readSpecifiers(sourceFile)
    for (const call of extracted.nonLiteral) nonLiteral.push(`${relative}:${call.line} ${call.kind}`)
    for (const specifier of extracted.specifiers) {
      if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) continue
      const name = toPackageName(specifier)
      if (NODE_BUILTINS.has(name) || name === packageJson.name) continue
      if (dependencies.has(name)) continue
      const bucket = offenders.get(name) ?? new Set<string>()
      bucket.add(relative)
      offenders.set(name, bucket)
    }
  }

  return { scanned: files.length, offenders, devDependencies, parseErrors, nonLiteral }
}

/**
 * 命令行入口：打印审计结果，有未声明的运行时导入或解析失败的产物就以退出码 1 结束。
 *
 * @param root 仓库根目录，默认是本脚本所在仓库
 */
export const main = (root: string = repositoryRoot): void => {
  const libRoot = join(root, 'lib')
  if (!existsSync(libRoot)) {
    console.error(`[audit:runtime-deps] 找不到构建产物：${libRoot}，请先执行 pnpm build`)
    process.exit(1)
  }

  const { scanned, offenders, devDependencies, parseErrors, nonLiteral } = auditRuntimeDeps(root)
  console.log(`[audit:runtime-deps] 非字面量说明符的 import()/require()/resolve() 调用共 ${nonLiteral.length} 处（读不出说明符，只计数不判红）`)

  if (offenders.size === 0 && parseErrors.length === 0) {
    console.log(`[audit:runtime-deps] ${scanned} 个产物文件，运行时导入全部声明在 dependencies 中`)
    return
  }

  if (parseErrors.length > 0) {
    console.error('[audit:runtime-deps] 以下产物文件解析失败，无法确认它们的运行时导入：')
    for (const error of parseErrors) console.error(`  ${error}`)
  }
  if (offenders.size > 0) {
    console.error('[audit:runtime-deps] 以下运行时导入没有声明在 dependencies 中：')
    console.error('  发布流水线会执行 `pnpm pkg delete devDependencies`，用户装不到这些包。')
    for (const [name, files] of [...offenders].sort(([a], [b]) => a.localeCompare(b))) {
      console.error(`\n  ${name}  [${devDependencies.has(name) ? 'devDependencies' : '未声明'}]`)
      for (const file of [...files].sort()) console.error(`      ${file}`)
    }
  }
  process.exit(1)
}

/** 入口比较前统一路径形状：`resolve` 收掉相对路径，但不折叠盘符大小写，Windows 上要另外转小写 */
const comparablePath = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)

// 被测试 import 时不能跑 main()；不用 import.meta.main，engines 的下限 22.12 不保证有它。
if (process.argv[1] && comparablePath(process.argv[1]) === comparablePath(fileURLToPath(import.meta.url))) main()
