import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const scripts = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')).scripts ?? {}
const toPosix = path => path.replaceAll('\\', '/')
const FIXTURE_PREFIX = 'tests/fixtures/oxlint-guards/'

/**
 * eslint 的 warning 基线，钉文件 × 规则 × 条数，不钉行号（行号随周边改动自然漂移）。
 * no-new-func 那条只因 legacy 降级区块才是 warning，indent 那 8 条来自主区块的 `indent: ['warn', ...]`。
 */
const ESLINT_WARNINGS = {
  'tests/contracts/workflow-alignment.test.mjs no-new-func': 1,
  'tests/unit/douyin-regressions.test.ts indent': 8
}

/** oxlint 与 eslint 同一口径钉文件 × 规则 × 条数；多线程下连跑三次逐条相同，条数可以当基线。 */
const OXLINT_WARNINGS = {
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
 * 解析插件本地安装的包：宿主根 .bin 与全局副本都可能静默顶替，所以入口必须落在本仓 node_modules 里。
 * @param {string} name 包名
 * @returns {{ entry: string, root: string, manifest: Record<string, any> }} 入口文件、包目录与它的 package.json
 */
const localPackage = name => {
  const entry = realpathSync(fileURLToPath(import.meta.resolve(name)))
  const localModules = realpathSync(join(repositoryRoot, 'node_modules'))
  assert.ok(toPosix(entry).startsWith(`${toPosix(localModules)}/`), `${name} 必须解析到插件本地 node_modules，实际是 ${entry}`)
  for (let root = dirname(entry); ; root = dirname(root)) {
    const manifestPath = join(root, 'package.json')
    const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : undefined
    if (manifest?.name === name) return { entry, root, manifest }
    assert.notEqual(dirname(root), root, `找不到 ${name} 自己的 package.json`)
  }
}

/**
 * 从生产脚本里取某一步 lint 的实参：受检路径以 package.json 为唯一事实来源，不在这里另抄一份子集。
 * @param {string} scriptName package.json 里的脚本名
 * @param {string} command 这一步的命令前缀，如 `pnpm exec eslint`
 * @returns {string[]} 去掉命令前缀后的实参
 */
const productionArgs = (scriptName, command) => {
  const steps = (scripts[scriptName] ?? '').split('&&').map(step => step.trim()).filter(step => step.startsWith(`${command} `))
  assert.equal(steps.length, 1, `${scriptName} 里必须恰好有一步 ${command}`)
  const args = steps[0].slice(command.length).trim().split(/\s+/)
  // 这里按空白切词、不经 shell，带引号的实参会被切歪，所以先拦下来。
  assert.deepEqual(args.filter(arg => /['"]/.test(arg)), [], `${scriptName} 的实参里有引号，按空白切词不再可靠`)
  for (const path of ['src', 'scripts', 'tests', 'contracts', 'eslint.config.js', 'oxlint.config.ts']) {
    assert.ok(args.includes(path), `${scriptName} 的受检路径漏了 ${path}`)
  }
  return args
}

/**
 * 用本地包的 JS 入口跑生产命令并取 JSON 报告；不经 PATH 解析，宿主根或全局的同名副本顶替不进来。
 * @param {string} name 包名（bin 与包同名）
 * @param {string[]} args 生产实参加输出格式
 * @returns {{ report: any, status: number | null, version: string }} 解析后的报告、退出码与实际版本
 */
const runCli = (name, args) => {
  const { root, manifest } = localPackage(name)
  const bin = join(root, typeof manifest.bin === 'string' ? manifest.bin : manifest.bin[name])
  const result = spawnSync(process.execPath, [bin, ...args], {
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

test('eslint 跑生产受检路径：零 error，warning 恰好是基线的文件 × 规则 × 条数', t => {
  assert.ok(scripts.lint?.split('&&').map(step => step.trim()).includes('pnpm lint:ox'), 'pnpm lint 必须同时跑 lint:ox，否则 oxlint 侧不算生产门禁')
  const { report, status, version } = runCli('eslint', [...productionArgs('lint', 'pnpm exec eslint'), '--format', 'json'])
  const tally = {}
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
  const { report, status, version } = runCli('oxlint', [...productionArgs('lint:ox', 'pnpm exec oxlint'), '--format', 'json'])
  const tally = {}
  const others = []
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
  const config = readFileSync(join(repositoryRoot, 'eslint.config.js'), 'utf8')
  const names = [.../const LEGACY_RULE_BLOCK_NAMES = \[([^\]]*)\]/.exec(config)?.[1].matchAll(/'([^']+)'/g) ?? []].map(match => match[1])
  const floor = Number(/const LEGACY_RULE_COUNT_FLOOR = (\d+)/.exec(config)?.[1])
  assert.ok(names.length > 0 && floor > 0, 'eslint.config.js 里找不到 LEGACY_RULE_BLOCK_NAMES 或 LEGACY_RULE_COUNT_FLOOR')

  const { default: neostandard } = await import(pathToFileURL(localPackage('neostandard').entry).href)
  const blocks = neostandard({ ts: true })
  const isOn = setting => ![0, 'off'].includes(Array.isArray(setting) ? setting[0] : setting)
  // 加载期自检只看总数；两条规则的小块被掏空时总数照样够，所以逐块断言有启用的规则。
  const perBlock = names.map(name => {
    const matched = blocks.filter(block => block.name === name)
    assert.equal(matched.length, 1, `neostandard 里应恰好有一块叫 ${name}`)
    const rules = Object.entries(matched[0].rules ?? {})
    assert.ok(rules.some(([, setting]) => isOn(setting)), `${name} 被掏空了，降级区块在这一块上形同虚设`)
    return { name, rules }
  })
  const legacy = Object.fromEntries(blocks.filter(block => names.includes(block.name)).flatMap(block => Object.entries(block.rules ?? {})))
  const total = perBlock.reduce((sum, { rules }) => sum + rules.length, 0)
  t.diagnostic(`legacy 区块 ${perBlock.map(({ name, rules }) => `${name}=${rules.length}`).join(' ')}；逐块求和 ${total}，并集 ${Object.keys(legacy).length}，下限 ${floor}`)
  assert.ok(Object.keys(legacy).length >= floor, `legacy 规则并集 ${Object.keys(legacy).length} 低于下限 ${floor}`)

  const { ESLint } = await import(pathToFileURL(localPackage('eslint').entry).href)
  const eslint = new ESLint({ cwd: repositoryRoot })
  const level = setting => {
    const value = Array.isArray(setting) ? setting[0] : setting
    return typeof value === 'number' ? value : ({ off: 0, warn: 1, error: 2 })[value] ?? 0
  }
  const mjs = (await eslint.calculateConfigForFile(join(repositoryRoot, 'tests/contracts/workflow-alignment.test.mjs'))).rules
  const drifted = Object.entries(legacy).filter(([rule, setting]) => level(mjs[rule]) !== (isOn(setting) ? 1 : 0)).map(([rule]) => rule)
  assert.deepEqual(drifted, [], 'tests/ 的 mjs 上这些 legacy 规则没被降成 warn（或没关掉），降级区块不是最后生效的那块')
  const ts = (await eslint.calculateConfigForFile(join(repositoryRoot, 'tests/unit/douyin-regressions.test.ts'))).rules
  assert.equal(level(ts['no-new-func']), 2, '.ts 上 no-new-func 必须仍是 error：降级区块漏进 .ts 就是自废门禁')
})
