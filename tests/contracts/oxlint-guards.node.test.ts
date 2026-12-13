import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import ts from 'typescript'

import { localPackage, type OxlintReport } from '../helpers/local-package.ts'

/** 两套 lint 归一化后的一条诊断 */
interface Diagnostic {
  file: string
  line: number
  rule: string | null
  severity: number
  message: string
}

/** CASES 的一项 */
interface GuardCase {
  target: string
  forbidden: [specifier: string, label: string][]
  allowed: string[]
}

import { CLI_TASKS } from '../../scripts/cli.ts'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const packageJson: { type?: string } = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))
const toPosix = (path: string): string => path.replaceAll('\\', '/')

const oxlintProductionArgs = (): readonly string[] => {
  const step = CLI_TASKS['lint:ox']?.[0]
  assert.ok(step && step.kind === 'bin' && step.pkg === 'oxlint', 'CLI_TASKS["lint:ox"] 必须调用本地 oxlint')
  return step.args
}

/**
 * 取 lint:ox 里 `-c` 指定的配置：自检必须跑生产实际加载的那一份，不能自己挑副本。
 * @param args lint:ox 的完整实参
 * @returns 仓库根下的配置文件名
 */
const configArgument = (args: readonly string[]): string => {
  const value = args[args.indexOf('-c') + 1]
  assert.ok(args.includes('-c') && value !== undefined && value !== '', `lint:ox 必须用 -c 显式指定配置：${args.join(' ')}`)
  assert.equal(basename(value), value, 'oxlint 配置必须在仓库根：overrides 的 glob 锚在 cwd 上，探针要原样复刻这个布局')
  return value
}

const oxlintConfigName = configArgument(oxlintProductionArgs())
const oxlintConfigSource = join(repositoryRoot, oxlintConfigName)
const fixtureRoot = join(repositoryRoot, 'tests/fixtures/oxlint-guards')
const PROBE_PREFIX = 'kkk-oxlint-guards-'
const OWNER_MARKER = '.kkk-oxlint-guards-owner'
const CONTROL_LINE = 'const lintControl = 0'
// 只认导入护栏规则；同一行上 no-unused-vars、import-x 之类的噪声不参与应拦/合法判定。
const GUARD_RULES: Record<'oxlint' | 'eslint', Set<string | null>> = {
  oxlint: new Set(['eslint(no-restricted-imports)', 'kkk(no-relative-dynamic-import)']),
  eslint: new Set(['no-restricted-imports', 'no-restricted-syntax'])
}
const CONTROL_RULES: Record<'oxlint' | 'eslint', Set<string | null>> = {
  oxlint: new Set(['eslint(no-unused-vars)']),
  eslint: new Set(['@typescript-eslint/no-unused-vars'])
}

/**
 * 样本复制到 target（去掉 .fixture 后缀）再交给两套 lint。forbidden 的标签只进命中表，
 * 判定只看「这一行有没有护栏命中」，不看 message：文案随 oxlint 版本变，说明符不变。
 */
const CASES: GuardCase[] = [
  {
    target: 'src/module/utils/guard-sample.ts',
    forbidden: [
      ['../escape-parent', 'ALIAS'],
      ['./../escape-dotted', 'ALIAS 等价写法'],
      ['./sibling-js.js', 'EXTENSION .js'],
      ['./sibling-ts.ts', 'EXTENSION .ts'],
      ['./sibling-css.css', 'EXTENSION .css'],
      ['./sibling-svg.svg', 'EXTENSION .svg'],
      ['./sub/descendant', 'DESCENDANT'],
      ['./sub/descendant-named', 'DESCENDANT 具名'],
      ['./dynamic-sibling', '相对动态 import()'],
      ['../dynamic-escape', '相对动态 import() + ALIAS']
    ],
    allowed: ['./sibling', './data-file.json', './helper.mjs', './helper.cjs', '@/module/utils/primitives/logger', '@/module/utils/config/types', 'node:path', '@/module/utils/config/Config']
  },
  {
    target: 'src/module/platform/douyin/parse/guard-sample.ts',
    forbidden: [
      ['@/module/platform/douyin/push/push', 'PLATFORM_LAYER parse→push'],
      ['@/module/platform/kuaishou/parse/kuaishou', '跨平台'],
      ['@/module/platform/kuaishou/push/push', '跨平台 + parse→push'],
      ['@/module/platform/bilibili/index', 'PLATFORM_BARREL 跨平台'],
      ['@/module/platform/bilibili', 'PLATFORM_BARREL 跨平台简写'],
      ['@/module/platform/bilibili/types', '跨平台 type'],
      ['@/module/platform/douyin', 'PLATFORM_BARREL 自引简写'],
      ['@/module/platform/douyin/index', 'PLATFORM_BARREL 自引'],
      ['@/module/platform/xiaohongshu/getid', '跨平台 export *'],
      ['@/module/platform/douyin/push/push-preview', '动态 parse→push'],
      ['@/module/platform/xiaohongshu', '动态 barrel'],
      ['@/module/platform/bilibili/getid', '动态跨平台']
    ],
    allowed: ['./sibling', '@/module/platform/douyin/parse/comments', '@/module/platform/douyin/shared/video-quality', '@/module/platform/douyin/getid', '@/module/platform/supported-links', '@/module/platform/common/types', '@/module/platform/douyin/shared/live']
  },
  {
    target: 'src/module/platform/bilibili/push/guard-sample.ts',
    forbidden: [
      ['@/module/platform/bilibili/parse/bilibili', 'PLATFORM_LAYER push→parse'],
      ['@/module/platform/bilibili/parse/types', 'push→parse type'],
      ['@/module/platform/douyin/push/push', '跨平台'],
      ['@/module/platform/xiaohongshu/index', 'PLATFORM_BARREL 跨平台'],
      ['@/module/platform/bilibili/index', 'PLATFORM_BARREL 自引'],
      ['@/module/platform/bilibili/parse/video-page', '动态 push→parse']
    ],
    allowed: ['./sibling', '@/module/platform/bilibili/push/push', '@/module/platform/bilibili/shared/emoji', '@/module/platform/bilibili/getid', '@/module/platform/bilibili/shared/live']
  },
  {
    target: 'src/module/platform/kuaishou/shared/guard-sample.ts',
    forbidden: [
      ['@/module/platform/kuaishou/parse/kuaishou', 'PLATFORM_LAYER shared→parse'],
      ['@/module/platform/kuaishou/push/push', 'PLATFORM_LAYER shared→push'],
      ['@/module/platform/douyin/shared/live', '跨平台'],
      ['@/module/platform/kuaishou/index', 'PLATFORM_BARREL 自引'],
      ['@/module/platform/kuaishou/parse/comments', '动态 shared→parse'],
      ['@/module/platform/kuaishou/push/push-preview', '动态 shared→push']
    ],
    allowed: ['./sibling', '@/module/platform/kuaishou/shared/emoji', '@/module/platform/kuaishou/getid']
  },
  {
    target: 'src/module/platform/xiaohongshu/guard-root.ts',
    forbidden: [
      ['@/module/platform/xiaohongshu/parse/xiaohongshu', '平台根→parse'],
      ['@/module/platform/xiaohongshu/shared/types', '平台根→shared type'],
      ['@/module/platform/xiaohongshu/push/push', '平台根 export type→push'],
      ['@/module/platform/xiaohongshu/push/push-preview', '平台根 export *→push'],
      ['@/module/platform/xiaohongshu/parse', '平台根→parse 目录'],
      ['@/module/platform/douyin/getid', '跨平台'],
      ['./parse/comments', 'DESCENDANT'],
      ['@/module/platform/xiaohongshu/index', 'PLATFORM_BARREL 自引'],
      ['@/module/platform/xiaohongshu/shared/live', '动态 平台根→shared']
    ],
    allowed: ['./sibling', '@/module/platform/xiaohongshu/types', '@/module/platform/xiaohongshu/login', '@/module/platform/link-hosts']
  },
  {
    target: 'src/module/platform/douyin/index.ts',
    forbidden: [
      ['@/module/platform/bilibili/getid', 'barrel 跨平台'],
      ['./parse/comments', 'barrel DESCENDANT'],
      ['@/module/platform/douyin/index', 'barrel 自引']
    ],
    allowed: ['./types', './getid', '@/module/platform/douyin/parse/douyin', '@/module/platform/douyin/push/push', '@/module/platform/douyin/shared/video-quality', '@/module/platform/douyin/parse/types']
  },
  {
    target: 'src/module/platform/live/guard-sample.ts',
    forbidden: [
      ['@/module/platform/douyin/index', 'PLATFORM_BARREL 非平台目录'],
      ['@/module/platform/bilibili', 'PLATFORM_BARREL 简写'],
      ['@/module/platform/kuaishou', '动态 barrel']
    ],
    allowed: ['@/module/platform/douyin/getid', '@/module/platform/bilibili/getid', '@/module/platform/douyin/shared/live', '@/module/platform/douyin/parse/live-room', '@/module/platform/bilibili/parse/live-stream', '@/module/platform/kuaishou/push/push', '@/module/platform/common/types', '@/module/platform/xiaohongshu/parse/xiaohongshu']
  },
  {
    target: 'src/module/platform/common/guard-sample.ts',
    forbidden: [
      ['@/module/platform/xiaohongshu', 'PLATFORM_BARREL'],
      ['../douyin/getid', 'ALIAS']
    ],
    allowed: ['./types', '@/module/platform/kuaishou/shared/emoji']
  },
  {
    target: 'src/module/platform/bilibili/guard-view.tsx',
    forbidden: [
      ['@/module/platform/douyin/push/push', '平台根 tsx 跨平台'],
      ['@/module/platform/bilibili/index', '平台根 tsx PLATFORM_BARREL'],
      ['@/module/platform/bilibili/parse/bilibili', '平台根 tsx→parse'],
      ['./components/card', '平台根 tsx DESCENDANT'],
      ['@/module/platform/kuaishou/getid', '平台根 tsx 动态跨平台']
    ],
    allowed: ['./sibling-view', '@/module/utils/config/Config']
  },
  {
    target: 'src/module/platform/douyin/parse/guard-view.tsx',
    forbidden: [['@/module/platform/douyin/push/push', 'PLATFORM_LAYER tsx parse→push']],
    allowed: ['./sibling', '@/module/platform/douyin/shared/live']
  },
  {
    target: 'src/module/platform/live/guard-view.tsx',
    forbidden: [['@/module/platform/douyin', 'PLATFORM_BARREL tsx 非平台目录']],
    allowed: ['@/module/platform/douyin/getid']
  },
  {
    target: 'scripts/react-template/guard-sample.ts',
    forbidden: [
      ['./sibling.ts', 'scripts EXTENSION .ts'],
      ['./sibling-js.js', 'scripts EXTENSION .js'],
      ['./sibling.css', 'scripts EXTENSION .css'],
      ['@/module/utils/config/Config', 'scripts 禁 @/'],
      ['./dyn.ts', 'scripts 相对动态 import()']
    ],
    allowed: ['./sibling', '../template-build', 'node:path', './data.json']
  }
]

/**
 * 读样本并记下每个说明符所在行：判定按行归属，同一说明符出现两次或一行塞两个都会让归属失真。
 * @param entry CASES 里的一项
 * @returns 说明符到行号的映射与 control 行号
 */
const readSample = ({ target }: Pick<GuardCase, 'target'>): { lines: Map<string, number>, controlLine: number | undefined } => {
  const lines = new Map<string, number>()
  const controlLines: number[] = []
  readFileSync(join(fixtureRoot, `${target}.fixture`), 'utf8').split(/\r?\n/).forEach((text, index) => {
    if (text.trim() === CONTROL_LINE) controlLines.push(index + 1)
    const specifier = /^(?:import|export)\b[^'"]*['"]([^'"]+)['"]/.exec(text)?.[1] ?? /\bimport\(\s*['"]([^'"]+)['"]/.exec(text)?.[1]
    if (specifier === undefined) return
    assert.ok(!lines.has(specifier), `${target} 里 ${specifier} 出现了两次`)
    assert.equal((text.match(/['"]/g) ?? []).length, 2, `${target}:${index + 1} 一行只能有一个说明符`)
    lines.set(specifier, index + 1)
  })
  assert.equal(controlLines.length, 1, `${target} 必须恰好有一行 ${CONTROL_LINE}`)
  return { lines, controlLine: controlLines[0] }
}

/**
 * 只删本次新建的探针：父目录、前缀、owner 标记三者都对上才动手；目录里有任何链接就拒删，免得顺着它删到仓库外。
 * @param root 探针目录
 * @param owner 建目录时写进标记文件的随机值
 */
const removeProbe = (root: string, owner: string): void => {
  assert.equal(realpathSync(dirname(root)), realpathSync(tmpdir()), `探针不在系统临时目录：${root}`)
  assert.ok(basename(root).startsWith(PROBE_PREFIX), `探针目录名不对：${root}`)
  assert.equal(readFileSync(join(root, OWNER_MARKER), 'utf8'), owner, `探针 owner 对不上，拒删：${root}`)
  const links = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(name => lstatSync(join(root, name)).isSymbolicLink())
  assert.deepEqual(links, [], `探针里出现了链接，拒删：${root}`)
  rmSync(root, { recursive: true })
}

/**
 * 在临时目录复刻 lint:ox 的布局：配置在根、样本按 target 落位，overrides 的 glob 才锚得上；不建 junction。
 * 配置里 `from 'oxlint'` 改指本地包入口，其余逐字不变，jsPlugins 引到的文件原样复制。
 * @param root 已建好且写了 owner 标记的探针目录
 * @param oxlintEntry 插件本地 oxlint 包的入口文件
 */
const populateProbe = (root: string, oxlintEntry: string): void => {
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  write('package.json', `${JSON.stringify({ type: packageJson.type })}\n`)
  const config = readFileSync(oxlintConfigSource, 'utf8')
  const packageImport = "from 'oxlint'"
  assert.equal(config.split(packageImport).length, 2, `${oxlintConfigName} 里 ${packageImport} 必须恰好一处`)
  const foreign = [...config.matchAll(/\bfrom '([^']+)'/g)].map(match => match[1]).filter(name => name !== 'oxlint')
  assert.deepEqual(foreign, [], `${oxlintConfigName} 多了别的导入，探针没复制它们`)
  write(oxlintConfigName, config.replace(packageImport, () => `from '${pathToFileURL(oxlintEntry).href}'`))
  const plugins = [.../jsPlugins:\s*\[([^\]]*)\]/.exec(config)?.[1]?.matchAll(/'([^']+)'/g) ?? []].map(match => match[1])
  assert.ok(plugins.length > 0, `${oxlintConfigName} 的 jsPlugins 为空，kkk(no-relative-dynamic-import) 无从加载`)
  for (const plugin of plugins) {
    assert.ok(plugin.startsWith('./') && !plugin.includes('..'), `jsPlugins 只能是仓库内相对路径：${plugin}`)
    const pluginSource = readFileSync(join(repositoryRoot, plugin), 'utf8')
    assert.doesNotMatch(pluginSource, /^\s*(?:import|export)\b[^\n]*['"]\.\.?\//m, `${plugin} 有相对导入，探针没复制它们`)
    write(plugin, pluginSource)
  }
  for (const { target } of CASES) write(target, readFileSync(join(fixtureRoot, `${target}.fixture`), 'utf8'))
}

/**
 * 在探针根跑 oxlint：cwd 必须是配置所在目录，否则 overrides 一条都不生效而退出码照样好看。
 * @param root 探针目录
 * @param bin 本地 oxlint 包的 JS 入口
 * @returns 归一化后的诊断
 */
const runOxlint = (root: string, bin: string, targets = CASES.map(({ target }) => target)): Diagnostic[] => {
  const result = spawnSync(process.execPath, [bin, '-c', oxlintConfigName, '--format', 'json', ...targets], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000
  })
  assert.equal(result.error, undefined, `oxlint 没跑起来：${result.error}`)
  let report: Omit<OxlintReport, 'diagnostics'> & { diagnostics: (OxlintReport['diagnostics'][number] & { message: string })[] }
  try {
    report = JSON.parse(result.stdout)
  } catch {
    assert.fail(`oxlint 没吐 JSON（配置没加载上？）EXIT=${result.status}\n${result.stdout}\n${result.stderr}`)
  }
  assert.equal(report.number_of_files, targets.length, `oxlint 只 lint 了 ${report.number_of_files} 个样本`)
  return report.diagnostics.map(item => ({
    file: toPosix(/^[A-Za-z]:|^\//.test(item.filename) ? relative(root, item.filename) : item.filename),
    line: item.labels?.[0]?.span?.line ?? 0,
    rule: item.code,
    severity: item.severity === 'error' ? 2 : 1,
    message: item.message
  }))
}

/**
 * 进程内跑 eslint：直接用仓库真配置，按 target 的虚拟路径喂样本文本，不需要复制配置。
 * @param entry 本地 eslint 包的入口
 * @returns 归一化后的诊断
 */
const runEslint = async (entry: string, samples = CASES.map(({ target }) => ({
  target,
  source: readFileSync(join(fixtureRoot, `${target}.fixture`), 'utf8')
}))): Promise<Diagnostic[]> => {
  const { ESLint }: typeof import('eslint') = await import(pathToFileURL(entry).href)
  // 与生产 lint 同一条加载路径：不带这个 flag，eslint.config.ts 会改走顺带装进来的 jiti
  const eslint = new ESLint({ cwd: repositoryRoot, flags: ['unstable_native_nodejs_ts_config'] })
  const diagnostics: Diagnostic[] = []
  for (const { target, source } of samples) {
    const [result] = await eslint.lintText(source, { filePath: join(repositoryRoot, target) })
    // ruleId 为空是解析失败、文件被忽略或没有配置覆盖，这三种都说明样本根本没被规则看过。
    const unlinted = result.messages.filter(message => message.ruleId === null)
    assert.deepEqual(unlinted.map(message => message.message), [], `${target} 没被 eslint 正常 lint`)
    diagnostics.push(...result.messages.map(message => ({
      file: target, line: message.line, rule: message.ruleId, severity: message.severity, message: message.message
    })))
  }
  return diagnostics
}

/**
 * 按「样本文件 + 说明符所在行」判一侧的结论：应拦 ≥1、合法 0、control 行必须有未用变量诊断。
 * re-export 可能报两次，所以只判 ≥1；落在没登记行上的护栏命中只计数不判，它不会掩盖任何一条漏拦。
 * @param side 哪一套 lint
 * @param diagnostics 该侧的全部诊断
 * @returns 判定失败项与每个样本一行的命中摘要
 */
const judge = (side: 'oxlint' | 'eslint', diagnostics: Diagnostic[]): { failures: string[], rows: string[] } => {
  const failures: string[] = []
  const rows: string[] = []
  for (const entry of CASES) {
    const { lines, controlLine } = readSample(entry)
    const own = diagnostics.filter(item => item.file === entry.target)
    const guardHits = (line: number | undefined): number => own.filter(item => item.line === line && GUARD_RULES[side].has(item.rule)).length
    const forbiddenHits = entry.forbidden.map(([specifier, label]) => {
      const hits = guardHits(lines.get(specifier))
      if (hits < 1) failures.push(`${side} 漏拦 ${entry.target}:${lines.get(specifier)} ${specifier}（${label}）`)
      return hits
    })
    const allowedHits = entry.allowed.map(specifier => {
      const hits = guardHits(lines.get(specifier))
      if (hits > 0) failures.push(`${side} 误拦 ${entry.target}:${lines.get(specifier)} ${specifier}`)
      return hits
    })
    const control = own.filter(item => item.line === controlLine && CONTROL_RULES[side].has(item.rule)).length
    if (control < 1) failures.push(`${side} 的 control 没命中，${entry.target} 可能根本没被 lint`)
    const known = new Set([...lines.values()])
    const stray = own.filter(item => GUARD_RULES[side].has(item.rule) && !known.has(item.line)).length
    rows.push(`${side} ${entry.target} 应拦[${forbiddenHits.join(',')}] 合法[${allowedHits.join(',')}] control=${control} 未登记行护栏=${stray}`)
  }
  return { failures, rows }
}

const extractMessages = (source: string): Map<string, string> => {
  const parsed = ts.createSourceFile('config.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const messages = new Map<string, string>()
  for (const statement of parsed.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || !name.text.endsWith('_MESSAGE') || !initializer || !ts.isStringLiteral(initializer)) continue
      messages.set(name.text, initializer.text)
    }
  }
  return messages
}

const assertMessageParity = (eslint: ReadonlyMap<string, string>, oxlint: ReadonlyMap<string, string>): void => {
  assert.ok(eslint.size > 0, 'eslint 的 *_MESSAGE 不能为空')
  assert.ok(oxlint.size > 0, 'oxlint 的 *_MESSAGE 不能为空')
  assert.deepEqual([...oxlint.keys()].sort(), [...eslint.keys()].sort(), 'eslint 与 oxlint 的 *_MESSAGE 常量名必须一致，不允许独有项')
  for (const [name, message] of eslint) {
    assert.equal(oxlint.get(name), message, `${name}: eslint 与 oxlint 的消息必须逐字相同`)
  }
}

test('eslint 与 oxlint 配置及插件的 MESSAGE 非空、无独有项且逐字一致', () => {
  const eslint = extractMessages(readFileSync(join(repositoryRoot, 'eslint.config.ts'), 'utf8'))
  const oxlint = extractMessages(readFileSync(oxlintConfigSource, 'utf8'))
  const plugin = extractMessages(readFileSync(join(repositoryRoot, 'scripts/oxlint-plugin.ts'), 'utf8'))
  assertMessageParity(eslint, new Map([...oxlint, ...plugin]))
  assert.equal(eslint.size, 9, 'eslint.config.ts 必须有 9 条 MESSAGE')
  assert.equal(oxlint.size, 7, `${oxlintConfigName} 必须有 7 条 MESSAGE`)
  assert.equal(plugin.size, 2, 'scripts/oxlint-plugin.ts 必须有 2 条 MESSAGE')
})

test('B7 自测：只提取顶层 const 字符串 MESSAGE', () => {
  const messages = extractMessages(`
    const ALIAS_MESSAGE: string = '跨目录导入', EXTENSION_MESSAGE = "不要写扩展名"
    const NUMBER_MESSAGE = 1
    const OTHER_TEXT = '普通字符串'
    let LET_MESSAGE = '可变声明'
    var VAR_MESSAGE = '可变声明'
    function nested() { const NESTED_MESSAGE = '函数内部' }
    { const BLOCK_MESSAGE = '块内部' }
    const options = { OBJECT_MESSAGE: '对象属性' }
  `)
  assert.deepEqual([...messages], [
    ['ALIAS_MESSAGE', '跨目录导入'],
    ['EXTENSION_MESSAGE', '不要写扩展名']
  ])
})

test('B7 自测：相同 MESSAGE 通过', () => {
  const source = "const ALIAS_MESSAGE = '跨目录导入'"
  assert.doesNotThrow(() => assertMessageParity(extractMessages(source), extractMessages(source)))
})

test('B7 自测：两侧 MESSAGE 都不能为空', () => {
  const empty = extractMessages('')
  const messages = extractMessages("const ALIAS_MESSAGE = '跨目录导入'")
  assert.throws(() => assertMessageParity(empty, empty), { name: 'AssertionError', message: /eslint.*MESSAGE/ })
  assert.throws(() => assertMessageParity(empty, messages), { name: 'AssertionError', message: /eslint.*MESSAGE/ })
  assert.throws(() => assertMessageParity(messages, empty), { name: 'AssertionError', message: /oxlint.*MESSAGE/ })
})

test('B7 自测：MESSAGE 改一个字必须点名常量', () => {
  const eslint = extractMessages("const ALIAS_MESSAGE = '跨目录导入'")
  const oxlint = extractMessages("const ALIAS_MESSAGE = '跨目录导出'")
  assert.throws(() => assertMessageParity(eslint, oxlint), { name: 'AssertionError', message: /ALIAS_MESSAGE/ })
})

test('B7 自测：MESSAGE 不允许任一侧有独有项', () => {
  const shared = extractMessages("const ALIAS_MESSAGE = '跨目录导入'")
  const extra = extractMessages("const ALIAS_MESSAGE = '跨目录导入'; const EXTRA_MESSAGE = '独有项'")
  assert.throws(() => assertMessageParity(shared, extra), { name: 'AssertionError', message: /EXTRA_MESSAGE/ })
  assert.throws(() => assertMessageParity(extra, shared), { name: 'AssertionError', message: /EXTRA_MESSAGE/ })
})

test('fixture 清单与样本逐条对得上', () => {
  const onDisk = readdirSync(fixtureRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => toPosix(relative(fixtureRoot, join(entry.parentPath, entry.name))))
    .sort()
  assert.deepEqual(onDisk, CASES.map(({ target }) => `${target}.fixture`).sort(), 'fixture 目录与 CASES 必须一一对应，散落的样本不会被任何人判')

  const lintedRoots = new Set(oxlintProductionArgs())
  for (const entry of CASES) {
    assert.ok(lintedRoots.has(entry.target.split('/')[0]), `${entry.target} 不在 lint:ox 的受检路径里，样本守的是一块没人 lint 的地方`)
    const { lines } = readSample(entry)
    const declared = [...entry.forbidden.map(([specifier]) => specifier), ...entry.allowed]
    assert.equal(new Set(declared).size, declared.length, `${entry.target} 的清单里有重复说明符`)
    assert.deepEqual([...lines.keys()].sort(), [...declared].sort(), `${entry.target} 样本里的说明符必须全部登记为应拦或合法`)
  }
})

test('oxlint 与 eslint 对每条护栏结论一致：应拦全命中、合法零命中、control 证明真的 lint 过', async t => {
  const oxlint = localPackage('oxlint')
  const eslint = localPackage('eslint')
  const oxlintBinName = typeof oxlint.manifest.bin === 'string' ? oxlint.manifest.bin : oxlint.manifest.bin?.oxlint
  assert.ok(oxlintBinName, 'oxlint 的 package.json 里找不到 oxlint bin')
  const oxlintBin = join(oxlint.root, oxlintBinName)
  const owner = randomUUID()
  const root = realpathSync(mkdtempSync(join(tmpdir(), PROBE_PREFIX)))
  writeFileSync(join(root, OWNER_MARKER), owner)
  let oxlintDiagnostics: Diagnostic[] = []
  try {
    populateProbe(root, oxlint.entry)
    oxlintDiagnostics = runOxlint(root, oxlintBin)
  } finally {
    removeProbe(root, owner)
  }
  assert.equal(existsSync(root), false, `探针没删干净：${root}`)

  const verdicts = [judge('oxlint', oxlintDiagnostics), judge('eslint', await runEslint(eslint.entry))]
  t.diagnostic(`oxlint ${oxlint.manifest.version} / eslint ${eslint.manifest.version}`)
  for (const row of verdicts.flatMap(verdict => verdict.rows)) t.diagnostic(row)
  assert.deepEqual(verdicts.flatMap(verdict => verdict.failures), [])
})

test('B9 oxlint 原生 disable 检查与 ESLint 指令互不干扰', { timeout: 120_000 }, async t => {
  const oxlint = localPackage('oxlint')
  const bin = typeof oxlint.manifest.bin === 'string' ? oxlint.manifest.bin : oxlint.manifest.bin?.oxlint
  assert.ok(bin)
  const samples: [target: string, source: string, expected: 'clean' | 'unused-directive' | 'unused-variable', status: number][] = [
    ['src/b9-native-used.ts', '// oxlint-disable-next-line no-unused-vars\nconst unused = 1\n', 'clean', 0],
    ['src/b9-native-unused.ts', '// oxlint-disable-next-line no-unused-vars\nexport const value = 1\n', 'unused-directive', 1],
    ['src/b9-eslint-used.ts', '// eslint-disable-next-line no-unused-vars\nconst unused = 1\n', 'unused-variable', 1],
    ['src/b9-eslint-unused.ts', '// eslint-disable-next-line no-unused-vars\nexport const value = 1\n', 'clean', 0]
  ]
  const owner = randomUUID()
  const root = realpathSync(mkdtempSync(join(tmpdir(), PROBE_PREFIX)))
  writeFileSync(join(root, OWNER_MARKER), owner)
  try {
    populateProbe(root, oxlint.entry)
    for (const [target, source, expected, status] of samples) {
      writeFileSync(join(root, target), source)
      await t.test(target, subtest => {
        const result = spawnSync(process.execPath, [
          join(oxlint.root, bin), '-c', oxlintConfigName, '--format', 'json', target
        ], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 })
        assert.equal(result.error, undefined, result.stderr)
        assert.equal(result.signal, null, result.stderr)
        const report: Omit<OxlintReport, 'diagnostics'> & { diagnostics: (OxlintReport['diagnostics'][number] & { message: string })[] } = JSON.parse(result.stdout)
        assert.equal(report.number_of_files, 1, '必须实际检查目标样本')
        subtest.diagnostic(`oxlint ${oxlint.manifest.version} EXIT=${result.status} ${JSON.stringify(report.diagnostics)}`)
        if (expected === 'clean') {
          assert.deepEqual(report.diagnostics, [])
        } else {
          assert.equal(report.diagnostics.length, 1)
          const [diagnostic] = report.diagnostics
          assert.equal(toPosix(/^[A-Za-z]:|^\//.test(diagnostic.filename) ? relative(root, diagnostic.filename) : diagnostic.filename), target)
          assert.equal(diagnostic.severity, 'error')
          if (expected === 'unused-directive') {
            assert.match(diagnostic.message, /unused.*(?:disable|directive)/i)
          } else {
            assert.equal(diagnostic.code, 'eslint(no-unused-vars)')
          }
        }
        assert.equal(result.status, status)
      })
    }
  } finally {
    removeProbe(root, owner)
  }
  assert.equal(existsSync(root), false, `探针没删干净：${root}`)
})

test('ESLint 语法门禁逐路径、逐行验证 A1/A2 与单文件豁免', { timeout: 120_000 }, async t => {
  const { ESLint }: typeof import('eslint') = await import(pathToFileURL(localPackage('eslint').entry).href)
  const eslint = new ESLint({ cwd: repositoryRoot, flags: ['unstable_native_nodejs_ts_config'] })
  const platforms = ['bilibili', 'douyin', 'kuaishou', 'xiaohongshu']
  const directories = [
    'src/module/utils',
    'src/module/platform/live',
    'src/module/platform/common',
    'src/module/platform/unlisted/parse',
    'src/module/platform/unlisted/push',
    'src/module/platform/unlisted/shared',
    ...platforms.flatMap(platform => ['', '/nested', '/parse', '/push', '/shared'].map(layer => `src/module/platform/${platform}${layer}`))
  ]
  const targets = [
    ...directories.flatMap(directory => ['ts', 'tsx'].map(extension => `${directory}/syntax-guard.${extension}`)),
    ...platforms.map(platform => `src/module/platform/${platform}/index.ts`),
    'src/types/trss-yunzai.d.ts',
    'src/types/syntax-guard.d.ts',
    'src/module/utils/trss-yunzai.d.ts'
  ]
  const inputs = [
    'export type Nonempty = [string, ...string[]]',
    'declare global { const extraGlobal: string }',
    'declare const logger: unknown',
    'declare var logger: unknown',
    'declare const Bot: unknown',
    'declare var Bot: unknown',
    'export type List = string[]',
    'export type Pair = [string, number]',
    "export function localNames () { const logger = 'local'; const Bot = 'local'; return [logger, Bot] }",
    'declare const otherConstant: unknown',
    'declare var otherVariable: unknown',
    "declare module 'guard-package' { interface Extension { label: string } }",
    "import '../guard-relative'",
    "import('./guard-dynamic')"
  ]
  for (const target of targets) {
    await t.test(target, async () => {
      const results = await eslint.lintText(`${inputs.join('\n')}\n`, { filePath: join(repositoryRoot, target) })
      assert.equal(results.length, 1, `${target} 必须返回一个 lint 结果`)
      const [result] = results
      assert.ok(result, `${target} 没有 lint 结果`)
      assert.equal(result.fatalErrorCount, 0, `${target} 不能用解析失败代替语法门禁`)
      assert.deepEqual(result.messages.filter(message => message.ruleId === null), [], `${target} 不能被忽略或缺少配置`)
      assert.equal(
        result.messages.filter(message => message.line === 13 && message.ruleId === 'no-restricted-imports' && message.severity === 2).length,
        1,
        `${target}:13 的静态导入 control 必须证明配置已加载`
      )
      const syntaxLines = target === 'src/types/trss-yunzai.d.ts' ? [1, 14] : [1, 2, 3, 4, 5, 6, 14]
      const expected = [
        ...syntaxLines.map(line => ({ file: target, line, rule: 'no-restricted-syntax', severity: 2 })),
        { file: target, line: 13, rule: 'no-restricted-imports', severity: 2 }
      ].sort((left, right) => left.line - right.line)
      const actual = result.messages
        .filter(message => message.ruleId === 'no-restricted-syntax' || message.ruleId === 'no-restricted-imports')
        .map(message => ({ file: target, line: message.line, rule: message.ruleId, severity: message.severity }))
        .sort((left, right) => left.line - right.line)
      assert.deepEqual(actual, expected, `${target} 语法门禁漏拦或误拦：\n${inputs.map((input, index) => `${index + 1}: ${input}`).join('\n')}`)
    })
  }
})

for (const side of ['eslint', 'oxlint'] as const) {
  test(`B8E ${side} require 断言逐路径、逐行与文案契约`, { timeout: 120_000 }, async t => {
    const platforms = ['bilibili', 'douyin', 'kuaishou', 'xiaohongshu']
    const directories = [
      'src/module/utils',
      'src/module/platform/live',
      'src/module/platform/common',
      'src/module/platform/unlisted/parse',
      'src/module/platform/unlisted/push',
      'src/module/platform/unlisted/shared',
      ...platforms.flatMap(platform => ['', '/nested', '/parse', '/push', '/shared'].map(layer => `src/module/platform/${platform}${layer}`))
    ]
    const targets = [
      ...directories.flatMap(directory => ['ts', 'tsx'].map(extension => `${directory}/require-guard.${extension}`)),
      ...platforms.map(platform => `src/module/platform/${platform}/index.ts`),
      'src/types/trss-yunzai.d.ts',
      'src/types/require-guard.d.ts',
      'src/module/utils/trss-yunzai.d.ts',
      'scripts/require-guard.ts'
    ]
    const inputs = [
      "export const handwritten = require('node:path') as { sep: string }",
      "type Local = typeof import('node:path')",
      "export const aliased = require('node:path') as Local",
      "export const inline = require('node:path') as typeof import('node:path')",
      "export const indexed = require('node:path') as (typeof import('node:path'))['posix']",
      "export const nested = require('node:fs') as (typeof import('node:fs'))['constants']['F_OK']",
      'export const other = readValue() as Local',
      'export const text = "require(\'node:path\') as Local"',
      "// require('node:path') as Local",
      "export const member = loader.require('node:path') as Local",
      "export const importType = require('node:path') as import('node:path').ParsedPath",
      "export const localQuery = require('node:path') as typeof inline",
      "export const union = require('node:path') as typeof import('node:path') | Local",
      "export const localIndex = require('node:path') as Local['posix']",
      "export const qualified = require('node:path') as typeof import('node:path').posix",
      "import '../b8e-control'",
      "type IndexKey = { name: 'posix' }",
      "export const derivedIndex = require('node:path') as (typeof import('node:path'))[IndexKey['name']]"
    ]
    const samples = targets.map(target => ({
      target,
      source: `${inputs.join('\n').replace("import '../b8e-control'", target.startsWith('src/') ? "import '../b8e-control'" : "import '@/b8e-control'")}\n`
    }))
    let diagnostics: Diagnostic[]
    if (side === 'eslint') {
      diagnostics = await runEslint(localPackage('eslint').entry, samples)
    } else {
      const oxlint = localPackage('oxlint')
      const bin = typeof oxlint.manifest.bin === 'string' ? oxlint.manifest.bin : oxlint.manifest.bin?.oxlint
      assert.ok(bin)
      const owner = randomUUID()
      const root = realpathSync(mkdtempSync(join(tmpdir(), PROBE_PREFIX)))
      writeFileSync(join(root, OWNER_MARKER), owner)
      try {
        populateProbe(root, oxlint.entry)
        for (const { target, source } of samples) {
          mkdirSync(dirname(join(root, target)), { recursive: true })
          writeFileSync(join(root, target), source)
        }
        diagnostics = runOxlint(root, join(oxlint.root, bin), targets)
      } finally {
        removeProbe(root, owner)
      }
      assert.equal(existsSync(root), false)
    }
    const rule = side === 'eslint' ? 'no-restricted-syntax' : 'kkk(no-handwritten-require-type)'
    const message = 'require() 的类型断言必须直接使用包的 typeof import() 或其索引派生，不要手写对象或使用本地类型别名。'
    for (const target of targets) {
      await t.test(target, () => {
        const own = diagnostics.filter(item => item.file === target)
        const controlRule = side === 'eslint' ? 'no-restricted-imports' : 'eslint(no-restricted-imports)'
        assert.equal(own.filter(item => item.line === 16 && item.rule === controlRule && item.severity === 2).length, 1, `${target} control 未命中`)
        assert.deepEqual(own.filter(item => item.rule === null || /parse|syntax-error/.test(item.rule)), [], `${target} 解析失败不算目标红`)
        assert.deepEqual(
          own.filter(item => item.rule === rule).sort((left, right) => left.line - right.line),
          (target.startsWith('src/') ? [1, 3, 11, 12, 13, 14] : []).map(line => ({ file: target, line, rule, severity: 2, message })),
          `${side} ${target} require 断言漏拦或误拦`
        )
      })
    }
  })
}
