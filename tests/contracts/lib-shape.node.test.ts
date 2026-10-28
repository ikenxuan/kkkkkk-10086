/**
 * lib/ 形状契约：`lib/` 就是 `src/` 的 ts 结构，逐文件一一对应。
 *
 * 换脚本运行器（strip-types → tsx）、改 build 步骤、移植上游构建配置都可能悄悄改变产物形状，
 * 而「打成单文件」「多出 template-chunks/」这类回归在类型检查与单测里都看不见，只有比对两侧清单才抓得住。
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const root = path.resolve(import.meta.dirname, '..', '..')

/**
 * tsc 逐文件产不出、必须显式放行的三个文件，除此之外 lib/ 不该多任何东西：
 * - build-metadata.json：构建元数据，由 build 步骤单独写入。
 * - react-template/index.mjs：karin.template.ts 的 singleChunk 唯一 bundle，registry.ts 直接 import 它。
 * - react-template/index.d.mts：上面那个 bundle 给 tsc 看的类型面。
 */
const ALLOWED_LIB_EXTRAS = [
  'lib/build-metadata.json',
  'lib/react-template/index.mjs',
  'lib/react-template/index.d.mts'
]

/** 递归列出目录下所有文件，路径相对仓库根、以 `/` 分隔。 */
const walkFiles = (dir: string, base = root): string[] => {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(absolute, base))
    else out.push(path.relative(base, absolute).split(path.sep).join('/'))
  }
  return out
}

const listOrEmpty = (relativeDir: string): string[] => {
  const absolute = path.join(root, relativeDir)
  return existsSync(absolute) ? walkFiles(absolute) : []
}

const formatDiff = (paths: string[]): string => {
  const shown = paths.slice(0, 10).map(item => `  ${item}`).join('\n')
  return `${paths.length} 条：\n${shown}`
}

// 期望由 src/ 侧现算，不写死数字也不读外部基线 —— 拿被测常量当答案等于自己对自己。
const expectedLibPaths = listOrEmpty('src')
  .filter(file => /\.(ts|tsx)$/.test(file) && !/\.d\.ts$/.test(file))
  .map(file => file.replace(/^src\//, 'lib/').replace(/\.tsx?$/, '.js'))
const expectedLibSet = new Set(expectedLibPaths)

const libPath = path.join(root, 'lib')

test('lib/ 已构建：缺产物时直接失败，不 skip', () => {
  // 跑 test:dist 的三条 workflow 都先跑构建，此时缺 lib/ 只能是构建链坏了，skip 会把这种坏当成绿。
  assert.ok(existsSync(libPath), 'lib/ 不存在，先跑 pnpm build')
})

test('src/ 每个模块在 lib/ 同相对路径都有对应的 .js（不缺）', () => {
  const libFiles = new Set(listOrEmpty('lib'))
  const missing = expectedLibPaths.filter(file => !libFiles.has(file)).sort()
  assert.deepEqual(missing, [], `src/ 有而 lib/ 缺的产物：${formatDiff(missing)}`)
})

test('lib/ 里没有多余的 .js（不多）', () => {
  const extra = listOrEmpty('lib').filter(file => file.endsWith('.js') && !expectedLibSet.has(file)).sort()
  assert.deepEqual(extra, [], `lib/ 多出的 .js：${formatDiff(extra)}`)
})

test('除三个既定例外，lib/ 没有别的文件（含非 .js，堵住 template-chunks/ 那类回归）', () => {
  // 只统计 .js 会漏掉 template-chunks/ 这种非 .js 的回归，所以这一条按全部文件算。
  const allowed = new Set([...expectedLibSet, ...ALLOWED_LIB_EXTRAS])
  const unexpected = listOrEmpty('lib').filter(file => !allowed.has(file)).sort()
  assert.deepEqual(unexpected, [], `lib/ 多出的非预期文件：${formatDiff(unexpected)}`)
})
