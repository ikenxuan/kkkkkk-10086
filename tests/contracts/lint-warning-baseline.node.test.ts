import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, relative, win32 } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import type { ESLint as ESLintApi, Linter } from 'eslint'

import { isInside, localPackage, type OxlintReport } from '../helpers/local-package.ts'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const scripts: Record<string, string> = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')).scripts ?? {}
const toPosix = (path: string): string => path.replaceAll('\\', '/')
const FIXTURE_PREFIX = 'tests/fixtures/oxlint-guards/'

/**
 * eslint 的 warning 基线，钉文件 × 规则 × 条数，不钉行号（行号随周边改动自然漂移）。
 * no-new-func 那条只因 legacy 降级区块才是 warning，indent 那 8 条来自主区块的 `indent: ['warn', ...]`。
 */
const ESLINT_WARNINGS: Record<string, number> = {
  'tests/fixtures/legacy-no-new-func.mjs no-new-func': 1,
  'tests/unit/douyin-regressions.test.ts indent': 8
}

/** oxlint 与 eslint 同一口径钉文件 × 规则 × 条数；多线程下连跑三次逐条相同，条数可以当基线。 */
const OXLINT_WARNINGS: Record<string, number> = {
  'src/module/platform/bilibili/gen-params.ts eslint(no-unused-expressions)': 1,
  'src/module/platform/bilibili/parse/bilibili.ts eslint(no-unused-expressions)': 1,
  'src/module/platform/kuaishou/parse/kuaishou.ts eslint(no-unused-expressions)': 1,
  'src/module/utils/host/Base.ts typescript(no-this-alias)': 1,
  'src/module/utils/media/ffmpeg.ts eslint(no-unused-expressions)': 4,
  'tests/contracts/react-template-theme.test.ts react(no-children-prop)': 1,
  'tests/integration/server.test.ts eslint(no-unused-expressions)': 1,
  'tests/unit/update-check-app.test.ts eslint(no-unsafe-optional-chaining)': 2
}

/**
 * 从生产脚本里取某一步 lint 的实参：受检路径以 package.json 为唯一事实来源，不在这里另抄一份子集。
 * @param scriptName package.json 里的脚本名
 * @param command 这一步的命令前缀，如 `pnpm exec eslint`
 * @returns 去掉命令前缀后的实参
 */
const productionArgs = (scriptName: string, command: string): string[] => {
  const steps = (scripts[scriptName] ?? '').split('&&').map(step => step.trim()).filter(step => step.startsWith(`${command} `))
  assert.equal(steps.length, 1, `${scriptName} 里必须恰好有一步 ${command}`)
  const args = steps[0].slice(command.length).trim().split(/\s+/)
  // 这里按空白切词、不经 shell，带引号的实参会被切歪，所以先拦下来。
  assert.deepEqual(args.filter(arg => /['"]/.test(arg)), [], `${scriptName} 的实参里有引号，按空白切词不再可靠`)
  for (const path of ['src', 'scripts', 'tests', 'contracts', 'eslint.config.ts', 'oxlint.config.ts']) {
    assert.ok(args.includes(path), `${scriptName} 的受检路径漏了 ${path}`)
  }
  return args
}

/**
 * 用本地包的 JS 入口跑生产命令并取 JSON 报告；不经 PATH 解析，宿主根或全局的同名副本顶替不进来。
 * @param name 包名（bin 与包同名）
 * @param args 生产实参加输出格式
 * @returns 解析后的报告、退出码与实际版本
 */
const runCli = <Report>(name: string, args: string[]): { report: Report, status: number | null, version: string } => {
  const { root, manifest } = localPackage(name)
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[name]
  assert.ok(bin, `${name} 的 package.json 里找不到同名 bin`)
  const binPath = join(root, bin)
  const result = spawnSync(process.execPath, [binPath, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: 600_000
  })
  assert.equal(result.error, undefined, `${name} 没跑起来：${result.error}`)
  try {
    return { report: JSON.parse(result.stdout), status: result.status, version: manifest.version }
  } catch {
    assert.fail(`${name} 没吐 JSON，EXIT=${result.status}\n${result.stderr.slice(-2000)}`)
  }
}

test('isInside 按 win32 语义判包含：盘符大小写不同仍在内，同前缀兄弟目录、.. 越界、别的盘、目录本身都在外', () => {
  const root = 'e:\\Yunzai\\plugins\\kkkkkk-10086\\node_modules'
  const cases: [string, string, boolean][] = [
    ['盘符大小写不同', 'E:\\Yunzai\\plugins\\kkkkkk-10086\\node_modules\\.pnpm\\eslint@10.12.0\\node_modules\\eslint\\lib\\api.js', true],
    ['同前缀兄弟目录', 'e:\\Yunzai\\plugins\\kkkkkk-10086\\node_modules-evil\\eslint\\lib\\api.js', false],
    ['.. 越界', 'e:\\Yunzai\\plugins\\kkkkkk-10086\\node_modules\\..\\..\\..\\node_modules\\eslint\\lib\\api.js', false],
    ['别的盘', 'D:\\Yunzai\\plugins\\kkkkkk-10086\\node_modules\\eslint\\lib\\api.js', false],
    ['目录本身', 'E:\\Yunzai\\plugins\\kkkkkk-10086\\node_modules', false]
  ]
  const wrong = cases.filter(([, target, inside]) => isInside(root, target, win32) !== inside).map(([label]) => label)
  assert.deepEqual(wrong, [], 'isInside 在 win32 语义下判错了这些情形')
})

test('eslint 跑生产受检路径：零 error，warning 恰好是基线的文件 × 规则 × 条数', t => {
  assert.ok(scripts.lint?.split('&&').map(step => step.trim()).includes('pnpm lint:ox'), 'pnpm lint 必须同时跑 lint:ox，否则 oxlint 侧不算生产门禁')
  const { report, status, version } = runCli<ESLintApi.LintResult[]>('eslint', [...productionArgs('lint:es', 'pnpm exec eslint'), '--format', 'json'])
  const tally: Record<string, number> = {}
  let errors = 0
  for (const result of report) {
    const file = toPosix(relative(repositoryRoot, result.filePath))
    errors += result.errorCount + result.fatalErrorCount
    for (const message of result.messages.filter(item => item.severity === 1)) {
      const key = `${file} ${message.ruleId}`
      tally[key] = (tally[key] ?? 0) + 1
    }
  }
  t.diagnostic(`eslint ${version}：${report.length} 个文件，warning ${Object.values(tally).reduce((sum, count) => sum + count, 0)} 条 ${JSON.stringify(tally)}`)
  assert.equal(errors, 0, 'eslint 报了 error')
  assert.deepEqual(tally, ESLINT_WARNINGS, 'eslint warning 偏离基线：新增的要修掉，基线条目消失说明降级机制或主区块规则变了')
  assert.equal(status, 0)
  const leaked = report.map(result => toPosix(relative(repositoryRoot, result.filePath))).filter(file => file.startsWith(FIXTURE_PREFIX))
  assert.deepEqual(leaked, [], '护栏 fixture 被当成生产代码 lint 了')
})

test('oxlint 跑生产受检路径：零 error，warning 恰好是基线的文件 × 规则 × 条数', t => {
  const { report, status, version } = runCli<OxlintReport>('oxlint', [...productionArgs('lint:ox', 'pnpm exec oxlint'), '--format', 'json'])
  const tally: Record<string, number> = {}
  const others: string[] = []
  for (const item of report.diagnostics) {
    const key = `${toPosix(item.filename)} ${item.code}`
    if (item.severity === 'warning') tally[key] = (tally[key] ?? 0) + 1
    else others.push(`${item.severity} ${key}`)
  }
  t.diagnostic(`oxlint ${version}：${report.number_of_files} 个文件、${report.number_of_rules} 条规则，warning ${Object.values(tally).reduce((sum, count) => sum + count, 0)} 条 ${JSON.stringify(tally)}`)
  assert.ok(report.number_of_files > 0 && report.number_of_rules > 0, 'oxlint 什么都没 lint')
  assert.deepEqual(others, [], 'oxlint 出现了 warning 以外的诊断')
  assert.deepEqual(tally, OXLINT_WARNINGS, 'oxlint warning 偏离基线：新增的要修掉，基线条目消失说明代码改好了或 oxlint 改了默认规则集，核实后同步改表')
  assert.equal(status, 0)
  const leaked = report.diagnostics.map(item => toPosix(item.filename)).filter(file => file.startsWith(FIXTURE_PREFIX))
  assert.deepEqual(leaked, [], '护栏 fixture 被当成生产代码 lint 了')
})

test('legacy 降级区块：命名块逐块非空、并集不低于 LEGACY_RULE_COUNT_FLOOR，且只对 js/mjs 生效', async t => {
  const config = readFileSync(join(repositoryRoot, 'eslint.config.ts'), 'utf8')
  const names = [.../const LEGACY_RULE_BLOCK_NAMES = \[([^\]]*)\]/.exec(config)?.[1]?.matchAll(/'([^']+)'/g) ?? []].map(match => match[1])
  const floor = Number(/const LEGACY_RULE_COUNT_FLOOR = (\d+)/.exec(config)?.[1])
  assert.ok(names.length > 0 && floor > 0, 'eslint.config.ts 里找不到 LEGACY_RULE_BLOCK_NAMES 或 LEGACY_RULE_COUNT_FLOOR')

  const { default: neostandard }: typeof import('neostandard') = await import(pathToFileURL(localPackage('neostandard').entry).href)
  const blocks = neostandard({ ts: true })
  const isOn = (setting: Linter.RuleEntry | undefined): boolean => {
    const value = Array.isArray(setting) ? setting[0] : setting
    return value !== 0 && value !== 'off'
  }
  // 加载期自检只看总数；两条规则的小块被掏空时总数照样够，所以逐块断言有启用的规则。
  const perBlock = names.map(name => {
    const matched = blocks.filter(block => block.name === name)
    assert.equal(matched.length, 1, `neostandard 里应恰好有一块叫 ${name}`)
    const rules = Object.entries(matched[0].rules ?? {})
    assert.ok(rules.some(([, setting]) => isOn(setting)), `${name} 被掏空了，降级区块在这一块上形同虚设`)
    return { name, rules }
  })
  const legacy = Object.fromEntries(blocks.filter(block => block.name !== undefined && names.includes(block.name)).flatMap(block => Object.entries(block.rules ?? {})))
  const total = perBlock.reduce((sum, { rules }) => sum + rules.length, 0)
  t.diagnostic(`legacy 区块 ${perBlock.map(({ name, rules }) => `${name}=${rules.length}`).join(' ')}；逐块求和 ${total}，并集 ${Object.keys(legacy).length}，下限 ${floor}`)
  assert.ok(Object.keys(legacy).length >= floor, `legacy 规则并集 ${Object.keys(legacy).length} 低于下限 ${floor}`)

  const { ESLint }: typeof import('eslint') = await import(pathToFileURL(localPackage('eslint').entry).href)
  // 与生产 lint 同一条加载路径：不带这个 flag，eslint.config.ts 会改走顺带装进来的 jiti
  const eslint = new ESLint({ cwd: repositoryRoot, flags: ['unstable_native_nodejs_ts_config'] })
  const level = (setting: Linter.RuleEntry | undefined): number => {
    const value = Array.isArray(setting) ? setting[0] : setting
    const levels: Record<string, number> = { off: 0, warn: 1, error: 2 }
    return typeof value === 'number' ? value : levels[value ?? ''] ?? 0
  }
  const mjs = (await eslint.calculateConfigForFile(join(repositoryRoot, 'tests/fixtures/legacy-no-new-func.mjs'))).rules
  const drifted = Object.entries(legacy).filter(([rule, setting]) => level(mjs[rule]) !== (isOn(setting) ? 1 : 0)).map(([rule]) => rule)
  assert.deepEqual(drifted, [], 'tests/ 的 mjs 上这些 legacy 规则没被降成 warn（或没关掉），降级区块不是最后生效的那块')
  const ts = (await eslint.calculateConfigForFile(join(repositoryRoot, 'tests/unit/douyin-regressions.test.ts'))).rules
  assert.equal(level(ts['no-new-func']), 2, '.ts 上 no-new-func 必须仍是 error：降级区块漏进 .ts 就是自废门禁')
})

test('B9 TS、TSX、MTS 禁止无说明的类型抑制，保留合法指令', async t => {
  const { ESLint }: typeof import('eslint') = await import(pathToFileURL(localPackage('eslint').entry).href)
  const eslint = new ESLint({ cwd: repositoryRoot, flags: ['unstable_native_nodejs_ts_config'] })
  const cases = [
    { directive: '@ts-expect-error', forbidden: true },
    { directive: '@ts-ignore', forbidden: true },
    { directive: '@ts-nocheck', forbidden: true },
    { directive: '@ts-expect-error: 上游类型尚未覆盖此输入', forbidden: false },
    { directive: '@ts-check', forbidden: false }
  ]
  for (const extension of ['ts', 'tsx', 'mts']) {
    for (const { directive, forbidden } of cases) {
      await t.test(`${extension} ${directive}`, async () => {
        const results = await eslint.lintText(`// ${directive}\nexport const value: number = 1\n`, {
          filePath: join(repositoryRoot, `tests/unit/b9-directive.${extension}`)
        })
        assert.equal(results.length, 1)
        const [result] = results
        assert.equal(result.fatalErrorCount, 0, '解析失败不算目标诊断')
        assert.deepEqual(result.messages.filter(message => message.ruleId === null), [], '样本不能被忽略或缺少配置')
        assert.deepEqual(
          result.messages.map(({ ruleId, severity }) => ({ ruleId, severity })),
          forbidden ? [{ ruleId: '@typescript-eslint/ban-ts-comment', severity: 2 }] : []
        )
      })
    }
  }
})

test('B9 ESLint 各扩展名的多余 disable 都是 error，有效 disable 保持合法', async t => {
  const { ESLint }: typeof import('eslint') = await import(pathToFileURL(localPackage('eslint').entry).href)
  const eslint = new ESLint({ cwd: repositoryRoot, flags: ['unstable_native_nodejs_ts_config'] })
  for (const extension of ['ts', 'tsx', 'mts', 'js', 'mjs', 'cjs']) {
    await t.test(extension, async () => {
      const filePath = join(repositoryRoot, `tests/unit/b9-disable.${extension}`)
      const config: Linter.Config | undefined = await eslint.calculateConfigForFile(filePath)
      assert.ok(config, '样本必须有有效配置')
      const valid = await eslint.lintText("// eslint-disable-next-line no-new-func\nglobalThis.b9Factory = new Function('return 1')\n", { filePath })
      assert.equal(valid.length, 1)
      assert.equal(valid[0].fatalErrorCount, 0)
      assert.deepEqual(valid[0].messages, [], '有实际作用的 disable 必须合法')

      const unused = await eslint.lintText('// eslint-disable-next-line no-new-func\nglobalThis.b9Value = 1\n', { filePath })
      assert.equal(unused.length, 1)
      assert.equal(unused[0].fatalErrorCount, 0)
      assert.equal(unused[0].messages.length, 1)
      const [message] = unused[0].messages
      assert.match(message.message, /^Unused eslint-disable directive/)
      assert.equal(message.severity, 2, '多余 disable 必须是 error')
      assert.equal(config.linterOptions?.reportUnusedDisableDirectives, 2, '配置必须把 unused 设为 error')
    })
  }
})

test('B9 ESLint 真实 CLI 让多余 disable 退出 1、合法控制退出 0', async t => {
  const { root, manifest } = localPackage('eslint')
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.eslint
  assert.ok(bin)
  const cases = [
    { name: '多余 disable', source: '// eslint-disable-next-line no-new-func\nglobalThis.b9Value = 1\n', status: 1 },
    { name: '有效 disable', source: "// eslint-disable-next-line no-new-func\nglobalThis.b9Factory = new Function('return 1')\n", status: 0 }
  ]
  for (const { name, source, status } of cases) {
    await t.test(name, subtest => {
      const result = spawnSync(process.execPath, [
        join(root, bin), '--flag', 'unstable_native_nodejs_ts_config',
        '--stdin', '--stdin-filename', 'tests/unit/b9-cli.ts', '--format', 'json'
      ], { cwd: repositoryRoot, input: source, encoding: 'utf8', timeout: 120_000 })
      assert.equal(result.error, undefined, result.stderr)
      assert.equal(result.signal, null, result.stderr)
      const report: ESLintApi.LintResult[] = JSON.parse(result.stdout)
      assert.equal(report.length, 1)
      assert.equal(report[0].fatalErrorCount, 0, result.stderr)
      subtest.diagnostic(`eslint ${manifest.version} EXIT=${result.status} ${JSON.stringify(report[0].messages)}`)
      if (status === 1) {
        assert.equal(report[0].messages.length, 1)
        assert.match(report[0].messages[0].message, /^Unused eslint-disable directive/)
        assert.equal(report[0].messages[0].severity, 2)
      } else {
        assert.deepEqual(report[0].messages, [])
      }
      assert.equal(result.status, status)
    })
  }
})

test('mts 使用 TypeScript parser 和插件，合法类型零诊断，通用与 TS 违规均为 error', async () => {
  const { ESLint }: typeof import('eslint') = await import(pathToFileURL(localPackage('eslint').entry).href)
  const eslint = new ESLint({ cwd: repositoryRoot, flags: ['unstable_native_nodejs_ts_config'] })
  const filePath = join(repositoryRoot, 'tests/contracts/workflow-alignment.node.test.mts')
  const config: Linter.Config | undefined = await eslint.calculateConfigForFile(filePath)
  assert.ok(config, '.mts 必须有有效配置，不能被忽略')
  assert.partialDeepStrictEqual(config.languageOptions?.parser, { meta: { name: 'typescript-eslint/parser' } })
  assert.equal(typeof config.plugins?.['@typescript-eslint']?.rules?.['no-unused-vars'], 'object')

  const cases = [
    { source: 'export const value: number = 1\n', expected: [] },
    { source: 'export const dynamic = new Function(\'return 1\')\n', expected: [{ ruleId: 'no-new-func', severity: 2 }] },
    { source: 'const unused: number = 1\n', expected: [{ ruleId: '@typescript-eslint/no-unused-vars', severity: 2 }] }
  ]
  for (const { source, expected } of cases) {
    const results = await eslint.lintText(source, { filePath })
    assert.equal(results.length, 1)
    assert.equal(results[0].fatalErrorCount, 0, source)
    assert.deepEqual(results[0].messages.map(({ ruleId, severity }) => ({ ruleId, severity })), expected, source)
  }
})
