import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const webadapterDir = join(repositoryRoot, 'webadapter')
const packageJson = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))

const isIgnoredByGit = (relativePath: string): boolean => spawnSync(
  'git',
  ['check-ignore', '--no-index', '--quiet', relativePath],
  { cwd: repositoryRoot }
).status === 0

test('webadapter 产物为单文件内联 kkk.html 且无额外分块资产', () => {
  const htmlPath = join(webadapterDir, 'kkk.html')
  assert.equal(existsSync(htmlPath), true, 'webadapter/kkk.html 必须存在（需先跑 pnpm web:build）')
  assert.equal(existsSync(join(webadapterDir, 'index.js')), true, 'webadapter/index.js 必须保留')

  const entries = readdirSync(webadapterDir).sort()
  assert.deepStrictEqual(entries, ['index.js', 'kkk.html', 'web'], 'webadapter/ 下只允许 index.js、kkk.html 与 web 源码目录，不许出现 page.js/pages.js/assets 等分块产物')

  const html = readFileSync(htmlPath, 'utf8')
  assert.match(html, /<script\b[^>]*>[\s\S]+<\/script>/i, 'kkk.html 必须包含内联脚本')
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc=/i, 'kkk.html 不得包含外链 script')
  assert.doesNotMatch(html, /<link\b[^>]*\brel=["']stylesheet["']/i, 'kkk.html 不得包含外链 stylesheet')
})

test('gitignore 忽略构建产物 webadapter/kkk.html 但跟踪入口 webadapter/index.js', () => {
  assert.equal(isIgnoredByGit('webadapter/kkk.html'), true, '/webadapter/kkk.html 必须被 .gitignore 忽略')
  assert.equal(isIgnoredByGit('webadapter/index.js'), false, 'webadapter/index.js 必须被 git 跟踪')
})

test('第五、六套 tsconfig 与 WebUI 构建脚本契约完整', () => {
  const webTsconfigPath = join(repositoryRoot, 'tsconfig.web.json')
  const webNodeTsconfigPath = join(repositoryRoot, 'tsconfig.web.node.json')
  assert.equal(existsSync(webTsconfigPath), true, 'tsconfig.web.json 必须存在')
  assert.equal(existsSync(webNodeTsconfigPath), true, 'tsconfig.web.node.json 必须存在')

  const webTsconfig = JSON.parse(readFileSync(webTsconfigPath, 'utf8'))
  const webNodeTsconfig = JSON.parse(readFileSync(webNodeTsconfigPath, 'utf8'))
  assert.equal(webTsconfig.compilerOptions?.noEmit, true)
  assert.equal(webTsconfig.compilerOptions?.strict, true)
  assert.equal(webNodeTsconfig.compilerOptions?.noEmit, true)
  assert.equal(webNodeTsconfig.compilerOptions?.strict, true)

  assert.equal(packageJson.scripts?.['web:dev'], 'pnpm exec vite --config webadapter/web/vite.config.ts')
  assert.equal(packageJson.scripts?.['web:build'], 'pnpm exec vite build --config webadapter/web/vite.config.ts')
  assert.equal(
    packageJson.scripts?.['typecheck:web'],
    'node ./node_modules/typescript7/bin/tsc -p tsconfig.web.json --noEmit && node ./node_modules/typescript7/bin/tsc -p tsconfig.web.node.json --noEmit'
  )
})

test('WebUI 发布接线与构建防清空契约', () => {
  const viteConfig = readFileSync(join(webadapterDir, 'web', 'vite.config.ts'), 'utf8')
  assert.match(viteConfig, /\bemptyOutDir\s*:\s*false\b/, 'webadapter/web/vite.config.ts 必须配置 emptyOutDir: false，避免清空 webadapter/index.js')

  const htmlPath = join(webadapterDir, 'kkk.html')
  if (process.env.CI && !existsSync(htmlPath)) {
    assert.fail('CI 环境下缺少 webadapter/kkk.html，构建链里的 web:build 没跑')
  }

  assert.equal(
    Array.isArray(packageJson.files) &&
      packageJson.files.includes('webadapter/index.js') &&
      packageJson.files.includes('webadapter/kkk.html'),
    true,
    'package.json 的 files 必须包含 webadapter/index.js 与 webadapter/kkk.html'
  )
  assert.equal(
    Array.isArray(packageJson.files) && packageJson.files.includes('webadapter'),
    false,
    'package.json 的 files 不得包含裸 webadapter（避免把 webadapter/web 源码打进发版包）'
  )
})
