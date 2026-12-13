import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CLI_TASKS } from '../../scripts/cli'

interface PackageJson {
  scripts?: Record<string, string>
  devDependencies?: Record<string, string>
}

const repositoryRoot = resolve(import.meta.dirname, '..', '..')
const cleanerCli = join(repositoryRoot, 'scripts', 'react-template', 'build-cleaner-cli.ts')
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli')
const packageJson = JSON.parse(
  readFileSync(join(repositoryRoot, 'package.json'), 'utf8')
) as PackageJson
const temporaryRoots: string[] = []

const createTemporaryRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'kkkkkk-template-cli-'))
  temporaryRoots.push(root)
  return root
}

const writeTemplateEntry = (root: string, route: string): void => {
  const entry = join(root, 'ktr', 'template', ...route.split('/'), 'index.tsx')
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(entry, 'export default {}\n', 'utf8')
}

const runCli = (script: string, args: string[] = []) => spawnSync(
  process.execPath,
  [tsxCli, script, ...args],
  { cwd: repositoryRoot, encoding: 'utf8' }
)

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('template tooling CLI contract', () => {
  it('通过 tsx 运行四个 TypeScript 脚本入口', () => {
    expect(packageJson.scripts?.['template:clean']).toBe('node scripts/cli.ts template:clean')
    expect(packageJson.scripts?.['template:build']).toBe('node scripts/cli.ts template:build')
    expect(packageJson.scripts?.['audit:runtime-deps']).toBe('node scripts/cli.ts audit:runtime-deps')
    expect(packageJson.scripts?.['gen:emoji']).toBe('node scripts/cli.ts gen:emoji')
    expect(CLI_TASKS['template:clean']).toEqual([
      { kind: 'bin', pkg: 'tsx', args: ['scripts/react-template/build-cleaner-cli.ts'] }
    ])
    expect(CLI_TASKS['template:build']).toEqual([
      { kind: 'bin', pkg: 'tsx', args: ['scripts/template-build.ts'] }
    ])
    expect(CLI_TASKS['audit:runtime-deps']).toEqual([
      { kind: 'bin', pkg: 'tsx', args: ['scripts/audit-runtime-deps.ts'] }
    ])
    expect(CLI_TASKS['gen:emoji']).toEqual([
      { kind: 'bin', pkg: 'tsx', args: ['scripts/gen-emoji-assets.ts'] }
    ])
    // scripts/ 必须留在 lint:es / lint:ox 的路径列表里：本仓判门禁覆盖面只认这份列表，漏了就是静默脱靶。
    const lintEsStep = CLI_TASKS['lint:es'][0]
    const lintOxStep = CLI_TASKS['lint:ox'][0]
    expect(lintEsStep?.kind === 'bin' && lintEsStep.args.includes('scripts')).toBe(true)
    expect(lintOxStep?.kind === 'bin' && lintOxStep.args.includes('scripts')).toBe(true)
    expect(existsSync(join(repositoryRoot, 'scripts', 'generate-template-registry.mjs'))).toBe(false)
    expect(existsSync(join(repositoryRoot, 'scripts', 'clean-template-build.mjs'))).toBe(false)
  })

  it('does not depend on art-template or the removed raw bridge', () => {
    expect(packageJson.devDependencies?.['art-template']).toBeUndefined()
    expect(existsSync(join(repositoryRoot, 'resources', 'react-template', 'bridge.html'))).toBe(false)
  })

  it('rejects a missing root argument instead of silently using the repository', () => {
    const cleaner = runCli(cleanerCli, ['--root'])

    expect(cleaner.status).not.toBe(0)
    expect(cleaner.stderr).toContain('--root 需要一个目录参数')
  })

  it('rejects option tokens as root values, unknown options, and duplicate roots', () => {
    const root = createTemporaryRoot()
    writeTemplateEntry(root, 'section/card')

    const optionAsValue = runCli(cleanerCli, ['--root', '--check'])
    const unknown = runCli(cleanerCli, ['--root', root, '--unknown'])
    const duplicate = runCli(cleanerCli, ['--root', root, '--root', root])

    expect(optionAsValue.status).not.toBe(0)
    expect(optionAsValue.stderr).toContain('--root 需要一个目录参数')
    expect(unknown.status).not.toBe(0)
    expect(unknown.stderr).toContain('未知参数：--unknown')
    expect(duplicate.status).not.toBe(0)
    expect(duplicate.stderr).toContain('--root 不能重复')
  })
})
