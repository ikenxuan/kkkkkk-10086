import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { auditRuntimeDeps, main } from '../../scripts/audit-runtime-deps'

const repositoryRoot = resolve(import.meta.dirname, '..', '..')
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli')
const temporaryRoots: string[] = []

const createTemporaryRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'kkkkkk-runtime-deps-'))
  temporaryRoots.push(root)
  return root
}

/** 造最小仓库：只声明 declared、@scope/declared 与 devDependencies 里的 dev-only，`lib/` 按给定内容落盘 */
const createFixture = (files: Record<string, string>): string => {
  const root = createTemporaryRoot()
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'kkkkkk-fixture',
    dependencies: { declared: '1.0.0', '@scope/declared': '1.0.0' },
    devDependencies: { 'dev-only': '1.0.0' }
  }), 'utf8')
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, 'lib', path)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content, 'utf8')
  }
  return root
}

const offenderNames = (root: string): string[] => [...auditRuntimeDeps(root).offenders.keys()].sort()

class ExitSignal extends Error {
  exitCode: string | number | null | undefined
  constructor (exitCode: string | number | null | undefined) {
    super(`process.exit(${exitCode})`)
    this.exitCode = exitCode
  }
}

/** 把 process.exit 换成抛错：退出码可断言，又不会真的结束测试进程 */
const runMain = (root: string) => {
  const stdout: string[] = []
  const stderr: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout.push(args.join(' ')) })
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr.push(args.join(' ')) })
  vi.spyOn(process, 'exit').mockImplementation((code) => { throw new ExitSignal(code) })
  let exitCode: string | number | null | undefined
  try {
    main(root)
  } catch (error) {
    if (!(error instanceof ExitSignal)) throw error
    exitCode = error.exitCode
  }
  return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('auditRuntimeDeps：正则实现漏掉的说明符', () => {
  it('R1 函数体内 return import() 也算运行时导入', () => {
    const root = createFixture({ 'a.js': 'export function f () { return import("x") }\n' })
    expect(offenderNames(root)).toEqual(['x'])
  })

  it('R2 函数体内 return require() 也算运行时导入', () => {
    const root = createFixture({ 'a.cjs': 'exports.g = function g () { return require("x") }\n' })
    expect(offenderNames(root)).toEqual(['x'])
  })

  it('R3 字符串里的 /* 不会把后面的 import 当注释剥掉', () => {
    const root = createFixture({ 'a.js': 'const a = "/*"\nimport "x"\nconst b = "*/"\n' })
    expect(offenderNames(root)).toEqual(['x'])
  })

  it('R4 无插值模板串的 import() 按字面量计入', () => {
    const root = createFixture({ 'a.js': 'export const load = () => import(`x`)\n' })
    expect(offenderNames(root)).toEqual(['x'])
  })

  it('R5 字面量的 require.resolve() 与 import.meta.resolve() 计入', () => {
    const root = createFixture({
      'a.cjs': 'exports.p = require.resolve("x/package.json")\n',
      'b.mjs': 'export const p = import.meta.resolve("@scope/y/sub")\n'
    })
    expect(offenderNames(root)).toEqual(['@scope/y', 'x'])
  })

  it('R6 语法错误的产物记进 parseErrors 并点名文件，不静默跳过', () => {
    const root = createFixture({
      'broken.js': 'export const = import("hidden")\n',
      'ok.js': 'import "declared"\n'
    })
    const result = auditRuntimeDeps(root)
    expect(result.scanned).toBe(2)
    expect(result.parseErrors.length).toBeGreaterThan(0)
    for (const error of result.parseErrors) expect(error).toMatch(/^lib\/broken\.js:1:\d+ /)
    expect(result.offenders.size).toBe(0)
  })

  it('R7 只在 devDependencies 里的包照样报出', () => {
    const root = createFixture({ 'a.js': 'import { x } from "dev-only"\n' })
    const result = auditRuntimeDeps(root)
    expect([...result.offenders.keys()]).toEqual(['dev-only'])
    expect(result.devDependencies.has('dev-only')).toBe(true)
  })
})

// 每个用例都带一条未声明的对照包，证明文件真被扫到了，而不是整份漏掉也算绿。
describe('auditRuntimeDeps：必须保持绿的合法路径', () => {
  it('已声明包的静态 import 与 export * from', () => {
    const root = createFixture({
      'a.js': 'import { a } from "declared"\nexport * from "declared/sub"\nexport { b } from "@scope/declared"\nimport "control"\n'
    })
    expect(offenderNames(root)).toEqual(['control'])
  })

  it('await import 已声明的包不报', () => {
    const root = createFixture({ 'a.mjs': 'await import("declared")\nconst m = await import("control")\n' })
    expect(offenderNames(root)).toEqual(['control'])
  })

  it('只出现在注释与 JSDoc 里的导入不计入', () => {
    const root = createFixture({
      'a.js': [
        '// import x from "in-line-comment"',
        '/* const y = require("in-block-comment") */',
        '/** @typedef {import("in-jsdoc").T} T */',
        'import "control"',
        ''
      ].join('\n')
    })
    expect(offenderNames(root)).toEqual(['control'])
  })

  it('node: 前缀与裸写的内置模块不计入', () => {
    const root = createFixture({
      'a.js': 'import fs from "node:fs"\nimport path from "path"\nimport { readFile } from "fs/promises"\nimport "control"\n'
    })
    expect(offenderNames(root)).toEqual(['control'])
  })

  it('相对路径、绝对路径与自引包名不计入', () => {
    const root = createFixture({
      'a.js': 'import "./b.js"\nimport "../c.js"\nimport "/abs/d.js"\nimport "kkkkkk-fixture/lib/e.js"\nimport "control"\n'
    })
    expect(offenderNames(root)).toEqual(['control'])
  })

  it('@scope/pkg/sub 归并到 @scope/pkg', () => {
    const root = createFixture({
      'a.js': 'import "@scope/declared/sub/deep.js"\nimport "@scope/undeclared/sub"\nimport "@scope/undeclared/other"\n'
    })
    expect(offenderNames(root)).toEqual(['@scope/undeclared'])
  })

  it('非字面量的 import(variable) / require(variable) 不判红', () => {
    const root = createFixture({
      // eslint-disable-next-line no-template-curly-in-string -- ${ 是被测产物的源码文本，要让 TS 解析出带插值的模板串
      'a.mjs': 'const name = "x"\nawait import(name)\nawait import(`./${name}.js`)\n',
      'b.cjs': 'const name = "y"\nrequire(name)\nrequire("control")\n'
    })
    expect(offenderNames(root)).toEqual(['control'])
  })

  it('多行模板串里形如 import 语句的文本不误报', () => {
    const root = createFixture({
      'a.js': ['export const doc = `', "import x from 'not-a-dep'", '`', 'import "control"', ''].join('\n')
    })
    expect(offenderNames(root)).toEqual(['control'])
  })
})

describe('auditRuntimeDeps：非字面量调用计数', () => {
  it('四种调用的非字面量实参都按 文件:行 种类 记下', () => {
    const root = createFixture({
      // eslint-disable-next-line no-template-curly-in-string -- ${ 是被测产物的源码文本，要让 TS 解析出带插值的模板串
      'a.mjs': 'const name = "x"\nawait import(name)\nawait import(`./${name}.js`)\nimport.meta.resolve(name)\n',
      'b.cjs': 'const name = "y"\nrequire(name)\nrequire.resolve(name)\n'
    })
    expect([...auditRuntimeDeps(root).nonLiteral].sort()).toEqual([
      'lib/a.mjs:2 import()',
      'lib/a.mjs:3 import()',
      'lib/a.mjs:4 import.meta.resolve()',
      'lib/b.cjs:2 require()',
      'lib/b.cjs:3 require.resolve()'
    ])
  })
})

describe('main：命令行退出码与输出', () => {
  it('R6 解析失败时退出码 1，错误输出点名文件', () => {
    const root = createFixture({ 'broken.js': 'export const = 1\n', 'ok.js': 'import "declared"\n' })
    const run = runMain(root)
    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('lib/broken.js:1:')
    expect(run.stdout).not.toContain('运行时导入全部声明在 dependencies 中')
  })

  it('R7 只在 devDependencies 里的包退出码 1，并标 [devDependencies]', () => {
    const root = createFixture({ 'a.js': 'import "dev-only"\nimport "control"\n' })
    const run = runMain(root)
    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('dev-only  [devDependencies]')
    expect(run.stderr).toContain('control  [未声明]')
    expect(run.stderr).toContain('      lib/a.js')
  })

  it('全部声明时正常返回，打印文件数与非字面量个数', () => {
    const root = createFixture({ 'a.js': 'import "declared"\n', 'sub/b.mjs': 'export * from "@scope/declared"\n' })
    const run = runMain(root)
    expect(run.exitCode).toBeUndefined()
    expect(run.stdout).toContain('调用共 0 处')
    expect(run.stdout).toContain('2 个产物文件，运行时导入全部声明在 dependencies 中')
    expect(run.stderr).toBe('')
  })

  it('找不到 lib/ 时退出码 1 并提示先构建', () => {
    const run = runMain(createTemporaryRoot())
    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('找不到构建产物')
  })
})

describe('入口守卫', () => {
  it('被 import 时不执行 main()', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.resetModules()
    await import('../../scripts/audit-runtime-deps')
    expect(log).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('照 package.json 的相对路径直接运行时执行 main()', () => {
    const run = spawnSync(
      process.execPath,
      [tsxCli, 'scripts/audit-runtime-deps.ts'],
      { cwd: repositoryRoot, encoding: 'utf8' }
    )
    // 只认前缀不认退出码：lib/ 可能落后于源码，这里只证明守卫放行了 main()。
    expect(`${run.stdout}${run.stderr}`).toContain('[audit:runtime-deps]')
  })
})
