import assert from 'node:assert/strict'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import { SOFT_ALLOWLIST, classifySpec, findPinViolations } from '../../scripts/check-dependency-pins.ts'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const scriptPath = join(repositoryRoot, 'scripts/check-dependency-pins.ts')
// 合成用的预览 pin 不取真实名单：AM1 删掉 amagi 那条之后，这批自测照样有东西可测
const PREVIEW = { name: '@scope/preview', spec: 'https://pkg.pr.new/@scope/preview@abc1234', reason: '自测用的临时预览包', since: '2026-10-26' }
const kinds = (result: ReturnType<typeof findPinViolations>): unknown[][] => result.violations.map(item => [item.field, item.name, item.kind])

/**
 * 在系统临时目录里写一份 package.json 跑 CLI；不 fetch，只读这一个文件。
 * @param t 当前用例，用来登记清理
 * @param manifest 写进去的 package.json 内容
 * @param flags 放在路径前面的 CLI 实参
 * @returns 退出码与输出
 */
const runOnManifest = (t: TestContext, manifest: unknown, flags: string[] = []): SpawnSyncReturns<string> => {
  const root = mkdtempSync(join(tmpdir(), 'kkk-dependency-pins-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'package.json')
  writeFileSync(path, typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  return spawnSync(process.execPath, [scriptPath, ...flags, path], { encoding: 'utf8' })
}

test('registry 写法一律放过：精确版本、范围、dist-tag、npm: 别名', () => {
  for (const spec of [
    '16.0.0', '0.14.1', '7.0.0-beta.10', '^19.3.1', '~1.2.3', '>=1 <2', '1.x || 2.x', '1.2.3 - 2.3.4', '*', 'latest', 'beta',
    'npm:@karinjs/axios@^1.13.2', 'npm:@karinjs/sqlite3@^0.4.3', 'npm:@kaguyajs/trss-yunzai-types@1.3.3', 'npm:lodash', 'npm:@scope/pkg'
  ]) {
    assert.equal(classifySpec(spec), 'registry', spec)
  }
})

test('URL、tarball、git 与托管仓库简写都判成远端 pin', () => {
  for (const spec of [
    'https://pkg.pr.new/@ikenxuan/amagi@094238d', 'https://pkg.pr.new/@ikenxuan/amagi@36bd223', 'http://example.com/x.tgz',
    'https://registry.npmjs.org/foo/-/foo-1.0.0.tgz', 'git+https://github.com/o/r.git', 'git+ssh://git@github.com/o/r.git#v1',
    'git://github.com/o/r.git', 'git@github.com:o/r.git', 'o/r', 'o/r#semver:^1', 'github:o/r', 'gitlab:o/r', 'bitbucket:o/r',
    'gist:abc123', 'jsr:@std/path'
  ]) {
    assert.equal(classifySpec(spec), 'remote', spec)
  }
})

test('本地路径与认不出的写法都不算 registry', () => {
  for (const spec of ['file:../x', 'link:../x', 'workspace:*', 'workspace:^', 'portal:../x', './x', '../x', '..', '~/x', '/abs/x', 'C:\\x']) {
    assert.equal(classifySpec(spec), 'local', spec)
  }
  for (const spec of ['', ' ', ' ^1.0.0', '^1.0.0 ', 'npm:', 'npm:foo@', 'npm:@scope', 'npm:Foo@1', 'npm:foo@npm:bar@1', 'npm:foo@https://x/y.tgz', 'npm:foo@file:../x', 'a\\b', 1, null, undefined, {}]) {
    assert.equal(classifySpec(spec), 'malformed', JSON.stringify(spec) ?? String(spec))
  }
})

test('精确放行只在显式传名单时生效：软模式放过、硬模式照样拦', () => {
  const manifest = { dependencies: { [PREVIEW.name]: PREVIEW.spec, react: '^19.3.1' } }

  const soft = findPinViolations(manifest, [PREVIEW])
  assert.deepEqual(soft.violations, [])
  assert.deepEqual(soft.allowed.map(item => [item.field, item.name, item.spec]), [['dependencies', PREVIEW.name, PREVIEW.spec]])
  assert.equal(soft.checked, 2)

  assert.deepEqual(kinds(findPinViolations(manifest)), [['dependencies', PREVIEW.name, 'remote']])
})

test('放行只认「包名 + pin」逐字相同：陌生 URL、同包换 URL、同 URL 换包、只写 hostname 都拦', () => {
  assert.deepEqual(
    kinds(findPinViolations({ dependencies: { [PREVIEW.name]: PREVIEW.spec, stranger: 'https://example.com/stranger.tgz' } }, [PREVIEW])),
    [['dependencies', 'stranger', 'remote']]
  )
  // 换了 pin 之后旧条目一并判失效，不会永久放行这个包的任意 URL
  assert.deepEqual(
    kinds(findPinViolations({ dependencies: { [PREVIEW.name]: 'https://pkg.pr.new/@scope/preview@fffffff' } }, [PREVIEW])),
    [['dependencies', PREVIEW.name, 'remote'], ['allowlist', PREVIEW.name, 'stale-allowlist']]
  )
  assert.deepEqual(
    kinds(findPinViolations({ dependencies: { '@scope/other': PREVIEW.spec } }, [PREVIEW])),
    [['dependencies', '@scope/other', 'remote'], ['allowlist', PREVIEW.name, 'stale-allowlist']]
  )
  const hostOnly = { ...PREVIEW, spec: 'https://pkg.pr.new/' }
  assert.deepEqual(
    kinds(findPinViolations({ dependencies: { [PREVIEW.name]: PREVIEW.spec } }, [hostOnly])),
    [['dependencies', PREVIEW.name, 'remote'], ['allowlist', PREVIEW.name, 'stale-allowlist']]
  )
})

test('放行条目必须写全且只许放远端 pin：缺理由、日期不对、放 registry 或本地路径、重复，都不生效', () => {
  const manifest = { dependencies: { [PREVIEW.name]: PREVIEW.spec } }
  for (const entry of [
    { ...PREVIEW, reason: undefined },
    { ...PREVIEW, reason: '  ' },
    { ...PREVIEW, since: '2026/10/26' },
    { ...PREVIEW, since: undefined },
    { ...PREVIEW, name: '' },
    { ...PREVIEW, spec: '^1.0.0' },
    { ...PREVIEW, spec: '*' },
    { ...PREVIEW, spec: 'file:../x' },
    'https://pkg.pr.new/',
    null
  ]) {
    const result = findPinViolations(manifest, [entry])
    assert.deepEqual(result.violations.map(item => item.kind).sort(), ['invalid-allowlist', 'remote'], JSON.stringify(entry))
    assert.deepEqual(result.allowed, [])
  }
  const duplicated = findPinViolations(manifest, [PREVIEW, { ...PREVIEW }])
  assert.deepEqual(duplicated.violations.map(item => item.kind).sort(), ['invalid-allowlist', 'invalid-allowlist', 'remote'])
})

test('查 dependencies / optionalDependencies / peerDependencies；devDependencies 发布前已删，不查', () => {
  const result = findPinViolations({
    dependencies: { react: '^19.3.1' },
    optionalDependencies: { optional: 'git+https://github.com/o/optional.git' },
    peerDependencies: { peer: 'https://example.com/peer.tgz' },
    devDependencies: { dev: 'https://example.com/dev.tgz' }
  })
  assert.deepEqual(kinds(result), [['optionalDependencies', 'optional', 'remote'], ['peerDependencies', 'peer', 'remote']])
  assert.equal(result.checked, 3)
})

test('结构不对不算通过：顶层不是对象、字段不是对象、依赖值不是字符串', () => {
  for (const manifest of [null, [], 'x']) {
    assert.deepEqual(kinds(findPinViolations(manifest)), [['(root)', '', 'invalid-field']], JSON.stringify(manifest))
  }
  assert.deepEqual(kinds(findPinViolations({ dependencies: [] })), [['dependencies', '', 'invalid-field']])
  assert.deepEqual(kinds(findPinViolations({ peerDependencies: null })), [['peerDependencies', '', 'invalid-field']])
  assert.deepEqual(kinds(findPinViolations({ dependencies: { a: 1 } })), [['dependencies', 'a', 'malformed']])
})

test('本仓 package.json 过软门禁：只放过名单上的临时条目，新增任何非 registry 写法都红', t => {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))
  const result = findPinViolations(manifest, SOFT_ALLOWLIST)
  assert.deepEqual(result.violations, [], '出现了名单外的非 registry 依赖写法，或名单里有条目已经失效')
  for (const item of result.allowed) {
    t.diagnostic(`临时放行 ${item.field}.${item.name} = ${item.spec}（${item.entry.since}：${item.entry.reason}）；硬模式不认它`)
  }
  // npm: 别名是 registry：本仓的 axios / sqlite3 / trss-yunzai 类型包都走它，误判成远端就会把它们一起拦掉
  const aliases = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies }).filter(([, spec]) => String(spec).startsWith('npm:'))
  assert.ok(aliases.length > 0, '本仓应当至少有一条 npm: 别名依赖，自测前提不成立')
  for (const [name, spec] of aliases) assert.equal(classifySpec(spec), 'registry', `${name}: ${spec}`)
})

test('CLI 默认硬模式：名单上的条目照样拦、退出码非 0；只有显式 --soft 才放', t => {
  const manifest = { dependencies: Object.fromEntries(SOFT_ALLOWLIST.map(entry => [entry.name, entry.spec])) }
  if (SOFT_ALLOWLIST.length > 0) {
    const hard = runOnManifest(t, manifest)
    assert.equal(hard.status, 1, hard.stderr)
    for (const entry of SOFT_ALLOWLIST) assert.ok(hard.stderr.includes(entry.spec), `硬模式输出里应点名 ${entry.spec}`)
    const soft = runOnManifest(t, manifest, ['--soft'])
    assert.equal(soft.status, 0, soft.stderr)
  } else {
    t.diagnostic('SOFT_ALLOWLIST 已清空：硬软两种模式对本仓结论一致，这一段没有可测的放行条目')
  }

  const unlisted = { dependencies: { 'unlisted-package': 'https://example.com/unlisted.tgz' } }
  for (const flags of [[], ['--soft']] as string[][]) {
    const result = runOnManifest(t, unlisted, flags)
    assert.equal(result.status, 1, `${flags.join(' ') || '硬模式'}：${result.stderr}`)
    assert.match(result.stderr, /unlisted-package/)
  }
  assert.equal(runOnManifest(t, { dependencies: { react: '^19.3.1', axios: 'npm:@karinjs/axios@^1.13.2' } }).status, 0)
})

test('CLI 参数写错、文件读不了、JSON 坏了都是非 0，不会退化成通过', t => {
  const manifest = { dependencies: { react: '^19.3.1' } }
  assert.equal(runOnManifest(t, manifest, ['--sfot']).status, 2)
  assert.equal(runOnManifest(t, manifest, ['--soft=false']).status, 2)
  assert.equal(runOnManifest(t, '{ not json').status, 2)
  assert.equal(spawnSync(process.execPath, [scriptPath, join(tmpdir(), 'kkk-dependency-pins-missing', 'package.json')]).status, 2)
  // 默认路径是仓库根的 package.json：硬模式结论必须与进程内的同一判定一致
  const expected = findPinViolations(JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))).violations.length > 0 ? 1 : 0
  assert.equal(spawnSync(process.execPath, [scriptPath], { cwd: tmpdir() }).status, expected)
})

test('脚本不读环境变量：没有任何开关能把硬模式降成软模式', () => {
  assert.doesNotMatch(readFileSync(scriptPath, 'utf8'), /\benv\b/, '只有显式 --soft 能切软模式，CI 缺席或环境变量都不许改变结论')
})

// 发布前 devDependencies 被删除，点名单的精确度由本地契约守。
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/

test('点名单依赖一律钉精确版本', () => {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))
  for (const name of ['@ikenxuan/amagi', 'neostandard', 'oxlint', 'eslint-plugin-oxlint', 'typescript', '@ikenxuan/qrcode']) {
    const spec = { ...manifest.dependencies, ...manifest.devDependencies }[name]
    assert.match(String(spec), EXACT, `${name} 必须钉精确版本，现在是 ${spec}`)
  }
})

test('精确版本判据自测', () => {
  for (const spec of ['6.0.3', '0.14.1', '7.0.0-beta.10', '1.90.0', '1.8.1']) {
    assert.match(spec, EXACT, `${spec} 应当算精确版本`)
  }
  for (const spec of ['^6.0.3', '~6.0.3', '>=6.0.3', '6.x', '6', 'latest', '*', 'npm:typescript@6.0.3', '6.0.3 ', '']) {
    assert.doesNotMatch(spec, EXACT, `${spec} 不该算精确版本`)
  }
})
