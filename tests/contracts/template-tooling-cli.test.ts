import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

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
    expect(packageJson.scripts?.['template:clean']).toBe(
      'pnpm exec tsx scripts/react-template/build-cleaner-cli.ts'
    )
    expect(packageJson.scripts?.['template:build']).toBe('pnpm exec tsx scripts/template-build.ts')
    expect(packageJson.scripts?.['audit:runtime-deps']).toBe('pnpm exec tsx scripts/audit-runtime-deps.ts')
    expect(packageJson.scripts?.['gen:emoji']).toBe('pnpm exec tsx scripts/gen-emoji-assets.ts')
    // scripts/ 必须留在 lint:es / lint:ox 的路径列表里：本仓判门禁覆盖面只认这份列表，漏了就是静默脱靶。
    expect(packageJson.scripts?.['lint:es']).toContain(' scripts ')
    expect(packageJson.scripts?.['lint:ox']).toContain(' scripts ')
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
