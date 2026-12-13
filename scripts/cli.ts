import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI_FILE = fileURLToPath(import.meta.url)
const REPOSITORY_ROOT = dirname(dirname(CLI_FILE))

export type CliStep =
  | { kind: 'bin', pkg: string, bin?: string, args: readonly string[] }
  | { kind: 'node', args: readonly string[] }
  | { kind: 'task', task: string, extraArgs?: readonly string[] }
  | { kind: 'watch-build' }
  | { kind: 'test-dist' }

/** `lint:ox` 与 `lint:es` 共用的受检路径表，单源维护防止两侧漏检目录。 */
export const LINT_TARGETS = [
  'src',
  'scripts',
  'tests',
  'contracts',
  'index.js',
  'guoba.support.js',
  'eslint.config.ts',
  'oxlint.config.ts',
  'karin.template.ts',
  'vitest.config.ts',
  'webadapter/index.js'
] as const

export const OXLINT_ARGS = ['-c', 'oxlint.config.ts', ...LINT_TARGETS] as const
export const ESLINT_ARGS = ['--flag', 'unstable_native_nodejs_ts_config', ...LINT_TARGETS, '--no-error-on-unmatched-pattern'] as const

export const TYPECHECK_CONFIGS = {
  typecheck: ['tsconfig.json'],
  'typecheck:test': ['tests/tsconfig.json'],
  'typecheck:render': ['contracts/tsconfig.json'],
  'typecheck:web': ['webadapter/web/tsconfig.json']
} as const

export const LINT_SEQUENCE = ['lint:ox', 'lint:es'] as const

export const CHECK_SEQUENCE = [
  'lint',
  'typecheck',
  'typecheck:render',
  'typecheck:test',
  'typecheck:web',
  'build',
  'audit:runtime-deps',
  'test',
  'test:dist'
] as const

export const BUILD_STEPS: readonly CliStep[] = [
  { kind: 'bin', pkg: 'rimraf', args: ['lib'] },
  { kind: 'bin', pkg: 'typescript7', bin: 'tsc', args: ['-p', 'tsconfig.json'] },
  { kind: 'bin', pkg: 'tsc-alias', args: ['-p', 'tsconfig.json'] },
  { kind: 'node', args: ['lib/module/tooling/build-metadata.js'] },
  { kind: 'task', task: 'template:build' },
  { kind: 'task', task: 'web:build' }
]

export const BUILD_WATCH_STEPS: readonly CliStep[] = [
  { kind: 'bin', pkg: 'rimraf', args: ['lib'] },
  { kind: 'task', task: 'template:build' },
  { kind: 'watch-build' }
]

const typecheckSteps = (configs: readonly string[]): readonly CliStep[] =>
  configs.map(config => ({ kind: 'bin', pkg: 'typescript7', bin: 'tsc', args: ['-p', config, '--noEmit'] }))

export const CLI_TASKS: Record<string, readonly CliStep[]> = {
  build: BUILD_STEPS,
  'build:watch': BUILD_WATCH_STEPS,
  'template:build': [{ kind: 'bin', pkg: 'tsx', args: ['scripts/template-build.ts'] }],
  'template:clean': [{ kind: 'bin', pkg: 'tsx', args: ['scripts/react-template/build-cleaner-cli.ts'] }],
  'template:dev': [{ kind: 'bin', pkg: '@karinjs/template-react', bin: 'ktr', args: ['dev', '--open'] }],
  'web:dev': [{ kind: 'bin', pkg: 'vite', args: ['--config', 'webadapter/web/vite.config.ts'] }],
  'web:build': [{ kind: 'bin', pkg: 'vite', args: ['build', '--config', 'webadapter/web/vite.config.ts'] }],
  typecheck: typecheckSteps(TYPECHECK_CONFIGS.typecheck),
  'typecheck:test': typecheckSteps(TYPECHECK_CONFIGS['typecheck:test']),
  'typecheck:render': typecheckSteps(TYPECHECK_CONFIGS['typecheck:render']),
  'typecheck:web': typecheckSteps(TYPECHECK_CONFIGS['typecheck:web']),
  'lint:ox': [{ kind: 'bin', pkg: 'oxlint', bin: 'oxlint', args: OXLINT_ARGS }],
  'lint:es': [{ kind: 'bin', pkg: 'eslint', bin: 'eslint', args: ESLINT_ARGS }],
  lint: LINT_SEQUENCE.map(task => ({ kind: 'task', task })),
  fix: [{ kind: 'task', task: 'lint:es', extraArgs: ['--fix'] }],
  'audit:runtime-deps': [{ kind: 'bin', pkg: 'tsx', args: ['scripts/audit-runtime-deps.ts'] }],
  'gen:emoji': [{ kind: 'bin', pkg: 'tsx', args: ['scripts/gen-emoji-assets.ts'] }],
  test: [{ kind: 'bin', pkg: 'vitest', bin: 'vitest', args: ['run'] }],
  'test:dist': [{ kind: 'test-dist' }],
  check: CHECK_SEQUENCE.map(task => ({ kind: 'task', task }))
}

/**
 * 仅从当前仓库的 `node_modules/<pkg>/package.json` 解析本地可执行入口，避免宿主 workspace `.bin` 穿透。
 * @param pkgName 本地包名
 * @param binName package.json 中 `bin` 对象的键名；单字符串入口可省略
 * @returns 本地可执行脚本的绝对路径
 */
export const resolveLocalBin = (pkgName: string, binName?: string): string => {
  const pkgDir = join(REPOSITORY_ROOT, 'node_modules', pkgName)
  const manifestPath = join(pkgDir, 'package.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`本地依赖缺失：找不到 ${manifestPath}，禁止回落到宿主根`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    bin?: string | Record<string, string>
  }
  const rel = typeof manifest.bin === 'string'
    ? manifest.bin
    : binName ? manifest.bin?.[binName] : Object.values(manifest.bin ?? {})[0]
  if (!rel) throw new Error(`${pkgName}/package.json 缺少可执行入口：${binName ?? '(default)'}`)
  const resolved = join(pkgDir, rel)
  if (!existsSync(resolved)) throw new Error(`可执行入口不存在：${resolved}`)
  return resolved
}

const runNode = (args: readonly string[]): void => {
  const result = spawnSync(process.execPath, [...args], {
    cwd: REPOSITORY_ROOT,
    stdio: 'inherit'
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const quoteForConcurrently = (value: string): string => `"${value.replaceAll('"', '\\"')}"`

export const listDistContractFiles = (): string[] =>
  readdirSync(join(REPOSITORY_ROOT, 'tests', 'contracts'))
    .filter(name => name.endsWith('.test.mjs') || name.endsWith('.node.test.ts') || name.endsWith('.node.test.mts'))
    .sort()
    .map(name => `tests/contracts/${name}`)

const runStep = (step: CliStep, forwardedArgs: readonly string[]): void => {
  if (step.kind === 'bin') {
    runNode([resolveLocalBin(step.pkg, step.bin), ...step.args, ...forwardedArgs])
    return
  }
  if (step.kind === 'node') {
    runNode([...step.args, ...forwardedArgs])
    return
  }
  if (step.kind === 'task') {
    runTask(step.task, [...(step.extraArgs ?? []), ...forwardedArgs])
    return
  }
  if (step.kind === 'test-dist') {
    runNode(['--test', ...listDistContractFiles(), ...forwardedArgs])
    return
  }
  const nodeBin = quoteForConcurrently(process.execPath)
  const tscBin = quoteForConcurrently(resolveLocalBin('typescript7', 'tsc'))
  const tscAliasBin = quoteForConcurrently(resolveLocalBin('tsc-alias', 'tsc-alias'))
  runNode([
    resolveLocalBin('concurrently', 'concurrently'),
    '--kill-others-on-fail',
    `${nodeBin} ${tscBin} -p tsconfig.json --watch`,
    `${nodeBin} ${tscAliasBin} -p tsconfig.json --watch`
  ])
}

/**
 * 执行指定任务名对应的本地工具链步骤。
 * @param taskName `CLI_TASKS` 中定义的任务名
 * @param extraArgs 透传给末端命令的额外参数
 */
export const runTask = (taskName: string, extraArgs: readonly string[] = []): void => {
  const steps = CLI_TASKS[taskName]
  if (!steps) {
    process.stderr.write(`未知任务：${taskName}\n可用任务：${Object.keys(CLI_TASKS).join(', ')}\n`)
    process.exit(1)
  }
  const normalizedExtra = extraArgs[0] === '--' ? extraArgs.slice(1) : extraArgs
  steps.forEach((step, index) => {
    const forwarded = index === steps.length - 1 ? normalizedExtra : []
    runStep(step, forwarded)
  })
}

const isMainModule = (): boolean => {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(resolve(entry)) === realpathSync(CLI_FILE)
  } catch {
    return resolve(entry) === CLI_FILE
  }
}

if (isMainModule()) {
  const [taskName, ...extraArgs] = process.argv.slice(2)
  if (!taskName) {
    process.stderr.write(`用法：node scripts/cli.ts <task> [...args]\n可用任务：${Object.keys(CLI_TASKS).join(', ')}\n`)
    process.exit(1)
  }
  runTask(taskName, extraArgs)
}
