import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { localPackage, type OxlintReport } from '../helpers/local-package.ts'

/** 两套 lint 归一化后的一条诊断 */
interface Diagnostic {
  file: string
  line: number
  rule: string | null
}

/** CASES 的一项 */
interface GuardCase {
  target: string
  stripTypes: boolean
  forbidden: [specifier: string, label: string][]
  allowed: string[]
}

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const packageJson: { type?: string, scripts?: Record<string, string> } = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))
const toPosix = (path: string): string => path.replaceAll('\\', '/')

/**
 * 取 lint:ox 里 `-c` 指定的配置：自检必须跑生产实际加载的那一份，不能自己挑副本。
 * @param script lint:ox 的完整命令
 * @returns 仓库根下的配置文件名
 */
const configArgument = (script: string): string => {
  const tokens = script.split(/\s+/)
  const value = tokens[tokens.indexOf('-c') + 1]
  assert.ok(tokens.includes('-c') && value !== undefined && value !== '', `lint:ox 必须用 -c 显式指定配置：${script}`)
  assert.equal(basename(value), value, 'oxlint 配置必须在仓库根：overrides 的 glob 锚在 cwd 上，探针要原样复刻这个布局')
  return value
}

const oxlintConfigName = configArgument(packageJson.scripts?.['lint:ox'] ?? '')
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
    stripTypes: false,
    forbidden: [
      ['../escape-parent', 'ALIAS'],
      ['./../escape-dotted', 'ALIAS 等价写法'],
      ['./sibling-js.js', 'EXTENSION .js'],
      ['./sibling-ts.ts', 'EXTENSION .ts'],
      ['./sub/descendant', 'DESCENDANT'],
      ['./sub/descendant-named', 'DESCENDANT 具名'],
      ['./dynamic-sibling', '相对动态 import()'],
      ['../dynamic-escape', '相对动态 import() + ALIAS']
    ],
    allowed: ['./sibling', './data-file.json', './helper.mjs', '@/module/utils/primitives/logger', '@/module/utils/config/types', 'node:path', '@/module/utils/index']
  },
  {
    target: 'src/module/platform/douyin/parse/guard-sample.ts',
    stripTypes: false,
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
    stripTypes: false,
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
    stripTypes: false,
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
    stripTypes: false,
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
    stripTypes: false,
    forbidden: [
      ['@/module/platform/bilibili/getid', 'barrel 跨平台'],
      ['./parse/comments', 'barrel DESCENDANT'],
      ['@/module/platform/douyin/index', 'barrel 自引']
    ],
    allowed: ['./types', './getid', '@/module/platform/douyin/parse/douyin', '@/module/platform/douyin/push/push', '@/module/platform/douyin/shared/video-quality', '@/module/platform/douyin/parse/types']
  },
  {
    target: 'src/module/platform/live/guard-sample.ts',
    stripTypes: false,
    forbidden: [
      ['@/module/platform/douyin/index', 'PLATFORM_BARREL 非平台目录'],
      ['@/module/platform/bilibili', 'PLATFORM_BARREL 简写'],
      ['@/module/platform/kuaishou', '动态 barrel']
    ],
    allowed: ['@/module/platform/douyin/getid', '@/module/platform/bilibili/getid', '@/module/platform/douyin/shared/live', '@/module/platform/douyin/parse/live-room', '@/module/platform/bilibili/parse/live-stream', '@/module/platform/kuaishou/push/push', '@/module/platform/common/types', '@/module/platform/xiaohongshu/parse/xiaohongshu']
  },
  {
    target: 'src/module/platform/common/guard-sample.ts',
    stripTypes: false,
    forbidden: [
      ['@/module/platform/xiaohongshu', 'PLATFORM_BARREL'],
      ['../douyin/getid', 'ALIAS']
    ],
    allowed: ['./types', '@/module/platform/kuaishou/shared/emoji']
  },
  {
    target: 'src/module/platform/bilibili/guard-view.tsx',
    stripTypes: false,
    forbidden: [
      ['@/module/platform/douyin/push/push', '平台根 tsx 跨平台'],
      ['@/module/platform/bilibili/index', '平台根 tsx PLATFORM_BARREL'],
      ['./components/card', '平台根 tsx DESCENDANT'],
      ['@/module/platform/kuaishou/getid', '平台根 tsx 动态跨平台']
    ],
    allowed: ['./sibling-view', '@/module/utils/index']
  },
  {
    target: 'scripts/react-template/path-safety.ts',
    stripTypes: true,
    forbidden: [
      ['@/module/utils/index', 'STRIP_TYPES 禁 @/'],
      ['~/template/entry', 'STRIP_TYPES 禁 ~/'],
      ['./sibling', 'STRIP_TYPES 必须带 .ts'],
      ['./sibling-js.js', 'STRIP_TYPES 禁 .js'],
      ['..', 'STRIP_TYPES 裸 ..'],
      ['@/module/utils/index.ts', 'STRIP_TYPES 动态禁 @/']
    ],
    allowed: ['./explicit-ts.ts', '../template-build.ts', './typed-module.mts', 'node:path', '@ikenxuan/amagi', './dynamic-explicit.ts']
  },
  {
    target: 'scripts/gen-emoji-assets.ts',
    stripTypes: true,
    forbidden: [['@/module/utils/primitives/logger', 'STRIP_TYPES 禁 @/（顶层脚本）']],
    allowed: ['./react-template/cli-options.ts']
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
 * 从配置源码里抠 STRIP_TYPES_ENTRYPOINTS：oxlint 那份副本没有加载期自检，只能在这里逐条比。
 * @param file 仓库根下的配置文件名
 * @returns 名单原样顺序
 */
const stripEntrypoints = (file: string): (string | undefined)[] => {
  const list = /const STRIP_TYPES_ENTRYPOINTS = \[([^\]]*)\]/.exec(readFileSync(join(repositoryRoot, file), 'utf8'))?.[1]
  assert.ok(list, `${file} 里找不到 STRIP_TYPES_ENTRYPOINTS`)
  return [...list.matchAll(/'([^']+)'/g)].map(match => match[1])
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
  write(oxlintConfigName, config.replace(packageImport, `from '${pathToFileURL(oxlintEntry).href}'`))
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
const runOxlint = (root: string, bin: string): Diagnostic[] => {
  const result = spawnSync(process.execPath, [bin, '-c', oxlintConfigName, '--format', 'json', ...CASES.map(({ target }) => target)], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000
  })
  assert.equal(result.error, undefined, `oxlint 没跑起来：${result.error}`)
  let report: OxlintReport
  try {
    report = JSON.parse(result.stdout)
  } catch {
    assert.fail(`oxlint 没吐 JSON（配置没加载上？）EXIT=${result.status}\n${result.stdout}\n${result.stderr}`)
  }
  assert.equal(report.number_of_files, CASES.length, `oxlint 只 lint 了 ${report.number_of_files} 个样本`)
  return report.diagnostics.map(item => ({
    file: toPosix(/^[A-Za-z]:|^\//.test(item.filename) ? relative(root, item.filename) : item.filename),
    line: item.labels?.[0]?.span?.line ?? 0,
    rule: item.code
  }))
}

/**
 * 进程内跑 eslint：直接用仓库真配置，按 target 的虚拟路径喂样本文本，不需要复制配置。
 * @param entry 本地 eslint 包的入口
 * @returns 归一化后的诊断
 */
const runEslint = async (entry: string): Promise<Diagnostic[]> => {
  const { ESLint }: typeof import('eslint') = await import(pathToFileURL(entry).href)
  // 与生产 lint 同一条加载路径：不带这个 flag，eslint.config.ts 会改走顺带装进来的 jiti
  const eslint = new ESLint({ cwd: repositoryRoot, flags: ['unstable_native_nodejs_ts_config'] })
  const diagnostics: Diagnostic[] = []
  for (const { target } of CASES) {
    const [result] = await eslint.lintText(readFileSync(join(fixtureRoot, `${target}.fixture`), 'utf8'), { filePath: join(repositoryRoot, target) })
    // ruleId 为空是解析失败、文件被忽略或没有配置覆盖，这三种都说明样本根本没被规则看过。
    const unlinted = result.messages.filter(message => message.ruleId === null)
    assert.deepEqual(unlinted.map(message => message.message), [], `${target} 没被 eslint 正常 lint`)
    diagnostics.push(...result.messages.map(message => ({ file: target, line: message.line, rule: message.ruleId })))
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

test('fixture 清单与样本逐条对得上，strip-types 样本落在两份真实名单上', () => {
  const onDisk = readdirSync(fixtureRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => toPosix(relative(fixtureRoot, join(entry.parentPath, entry.name))))
    .sort()
  assert.deepEqual(onDisk, CASES.map(({ target }) => `${target}.fixture`).sort(), 'fixture 目录与 CASES 必须一一对应，散落的样本不会被任何人判')

  const eslintStrip = stripEntrypoints('eslint.config.ts')
  assert.deepEqual(stripEntrypoints(oxlintConfigName), eslintStrip, '两份 STRIP_TYPES_ENTRYPOINTS 必须逐条一致，否则两套门禁方向相反')
  const lintedRoots = new Set((packageJson.scripts?.['lint:ox'] ?? '').split(/\s+/))
  for (const entry of CASES) {
    assert.ok(lintedRoots.has(entry.target.split('/')[0]), `${entry.target} 不在 lint:ox 的受检路径里，样本守的是一块没人 lint 的地方`)
    assert.equal(eslintStrip.includes(entry.target), entry.stripTypes, `${entry.target} 的 stripTypes 标记与真实名单不符`)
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
  const root = mkdtempSync(join(tmpdir(), PROBE_PREFIX))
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
