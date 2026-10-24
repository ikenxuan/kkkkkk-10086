import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { extname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

const sourceExtensions = new Set(['.ts', '.tsx', '.mts', '.cts'])
const excludedDirectories = new Set(['lib', 'node_modules', 'data', 'temp', 'logs', '.git'])
const isExcluded = file => file.split('/').some(part => excludedDirectories.has(part)) || /(^|\/)config\/config(?:\/|$)/.test(file)
const isSourceFile = file => file.startsWith('src/') && !isExcluded(file) && sourceExtensions.has(extname(file))

const auditDoubleAssertions = sources => {
  const counts = {}
  const occurrences = []
  const parseErrors = []
  for (const [file, text] of sources) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    for (const error of source.parseDiagnostics) {
      const { line, character } = source.getLineAndCharacterOfPosition(error.start ?? 0)
      parseErrors.push(`${file}:${line + 1}:${character + 1}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`)
    }
    const visit = node => {
      if (ts.isAsExpression(node)) {
        let inner = node.expression
        while (ts.isParenthesizedExpression(inner)) inner = inner.expression
        if (ts.isAsExpression(inner)) {
          let middleType = inner.type
          while (ts.isParenthesizedTypeNode(middleType)) middleType = middleType.type
          if (middleType.kind === ts.SyntaxKind.UnknownKeyword) {
            counts[file] = (counts[file] ?? 0) + 1
            const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
            occurrences.push({ file, line: line + 1, column: character + 1 })
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { counts, occurrences, parseErrors }
}

const assertDoubleAssertions = (result, entries) => {
  assert.deepEqual(result.parseErrors, [], '源码必须可完整解析，不能把解析失败当零次双断言')
  const expected = {}
  for (const entry of entries) {
    assert.ok(typeof entry.file === 'string' && entry.file.startsWith('src/'), '存量表必须指向 src 文件')
    assert.ok(Number.isInteger(entry.count) && entry.count > 0, `存量表计数必须为正整数：${entry.file}`)
    assert.ok(typeof entry.reason === 'string' && entry.reason.includes('历史存量'), `存量表必须说明历史存量：${entry.file}`)
    assert.ok(!Object.hasOwn(expected, entry.file), `存量表路径重复：${entry.file}`)
    expected[entry.file] = entry.count
  }
  const differences = [...new Set([...Object.keys(expected), ...Object.keys(result.counts)])].sort()
    .filter(file => (expected[file] ?? 0) !== (result.counts[file] ?? 0))
    .map(file => `${file}: 表内 ${expected[file] ?? 0}，实际 ${result.counts[file] ?? 0}`)
  assert.deepEqual(differences, [], '双断言按文件完全相等：增加、减少和迁移都须显式更新存量表；同文件等量替换不在此表能力内')
}

const fixture = files => auditDoubleAssertions(new Map(Object.entries(files)))
const one = [{ file: 'src/a.ts', count: 1, reason: '历史存量' }]

const countCases = [
  ['无双断言', { 'src/a.ts': 'const x = value as string' }, {}],
  ['既有双断言', { 'src/a.ts': 'const x = value as unknown as string' }, { 'src/a.ts': 1 }],
  ['括号包裹不能逃逸', { 'src/a.ts': 'const x = ((value as (unknown))) as string' }, { 'src/a.ts': 1 }],
  ['两个独立表达式', { 'src/a.ts': 'const x = a as unknown as A; const y = b as unknown as B' }, { 'src/a.ts': 2 }],
  ['中间不是 unknown', { 'src/a.ts': 'const x = a as any as A' }, {}],
  ['注释伪断言', { 'src/a.ts': '// a as unknown as A\n/* b as unknown as B */' }, {}],
  ['字串伪断言', { 'src/a.ts': 'const x = "a as unknown as A"' }, {}],
  ['模板纯文本伪断言', { 'src/a.ts': 'const x = `a as unknown as A`' }, {}],
  // eslint-disable-next-line no-template-curly-in-string -- 这里的 ${ 是被测源码文本，夹具要让 TS 解析出真实的模板插值
  ['模板插值真断言', { 'src/a.ts': 'const x = `' + '${a as unknown as A}' + '`' }, { 'src/a.ts': 1 }],
  ['NUL 仍扫描', { 'src/a.ts': 'const key = "\0"; const x = a as unknown as A' }, { 'src/a.ts': 1 }],
  ['ImportType 自身不计', { 'src/a.ts': "type T = import('pkg').T" }, {}],
  ['ImportType 目标仍计', { 'src/a.ts': "const x = a as unknown as import('pkg').T" }, { 'src/a.ts': 1 }],
  ['TSX 表达式', { 'src/a.tsx': 'const x = <div>{a as unknown as string}</div>' }, { 'src/a.tsx': 1 }]
]

for (const [name, files, expected] of countCases) {
  test(`双断言自测：${name}`, () => {
    const result = fixture(files)
    assert.deepEqual(result.parseErrors, [])
    assert.deepEqual(result.counts, expected)
  })
}

test('双断言自测：空表与没有双断言匹配', () => {
  assert.doesNotThrow(() => assertDoubleAssertions(fixture({ 'src/a.ts': 'const x = 1' }), []))
})

test('双断言自测：既有表完全相等通过', () => {
  const result = fixture({ 'src/a.ts': 'const x = a as unknown as A' })
  assert.deepEqual(result.counts, { 'src/a.ts': 1 })
  assert.doesNotThrow(() => assertDoubleAssertions(result, one))
})

const mismatchCases = [
  ['新文件', { 'src/a.ts': 'a as unknown as A', 'src/b.ts': 'b as unknown as B' }],
  ['同文件增加', { 'src/a.ts': 'a as unknown as A; b as unknown as B' }],
  ['同文件减少', { 'src/a.ts': 'const a = 1' }],
  ['跨文件迁移但总数不变', { 'src/a.ts': '', 'src/b.ts': 'a as unknown as A' }],
  ['旧文件消失', {}]
]

for (const [name, files] of mismatchCases) {
  test(`双断言自测：${name}必须显式更新逐文件表`, () => {
    assert.throws(() => assertDoubleAssertions(fixture(files), one), { code: 'ERR_ASSERTION' })
  })
}

test('双断言自测：同文件替换表达式但计数不变不在此表能力内', () => {
  const result = fixture({ 'src/a.ts': 'const y = another as unknown as B' })
  assert.deepEqual(result.counts, { 'src/a.ts': 1 })
  assert.doesNotThrow(() => assertDoubleAssertions(result, one))
})

test('双断言自测：语法错误不能当零次通过', () => {
  const result = fixture({ 'src/a.ts': 'const x =' })
  assert.ok(result.parseErrors.length > 0)
  assert.throws(() => assertDoubleAssertions(result, []), { code: 'ERR_ASSERTION' })
})

test('双断言自测：表项必须唯一、正整数并说明历史存量', () => {
  const result = fixture({ 'src/a.ts': 'a as unknown as A' })
  for (const entries of [
    [...one, ...one],
    [{ file: 'src/a.ts', count: 0, reason: '历史存量' }],
    [{ file: 'src/a.ts', count: 1.5, reason: '历史存量' }],
    [{ file: 'src/a.ts', count: 1, reason: '' }]
  ]) assert.throws(() => assertDoubleAssertions(result, entries), { code: 'ERR_ASSERTION' })
})

test('双断言自测：源码文件范围不含产物、依赖或运行数据', () => {
  for (const file of ['src/a.ts', 'src/new-untracked/a.tsx']) assert.equal(isSourceFile(file), true, file)
  for (const file of ['src/lib/a.ts', 'src/node_modules/a.ts', 'src/data/a.ts', 'src/config/config/a.ts', 'lib/a.ts', 'tests/a.ts']) {
    assert.equal(isSourceFile(file), false, file)
  }
})

test('双断言仓库：当前全部 src 文件与历史存量表逐文件完全相等', t => {
  const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
  const sources = new Map()
  const skipped = []
  const visit = directory => {
    for (const entry of readdirSync(join(repositoryRoot, directory), { withFileTypes: true })) {
      const file = `${directory}/${entry.name}`
      if (entry.isDirectory()) {
        if (isExcluded(file)) skipped.push(file)
        else visit(file)
      } else if (entry.isFile() && isSourceFile(file)) sources.set(file, readFileSync(join(repositoryRoot, file), 'utf8'))
    }
  }
  visit('src')
  const baseline = JSON.parse(readFileSync(new URL('../fixtures/baseline/double-assertions.json', import.meta.url), 'utf8'))
  const result = auditDoubleAssertions(sources)
  t.diagnostic(`实际扫描 ${sources.size} 个 src 文件（含未跟踪文件）；${Object.keys(result.counts).length} 个文件共 ${result.occurrences.length} 处双断言；表按文件完全相等，不检测同文件等量替换。`)
  t.diagnostic(`按产物/依赖/运行数据跳过的目录：${JSON.stringify(skipped)}`)
  t.diagnostic(`源码集合：${JSON.stringify([...sources.keys()].sort())}`)
  t.diagnostic(`逐文件计数：${JSON.stringify(result.counts)}`)
  assert.ok(sources.size > 0, '不能在没有扫描任何 src 文件时空通过')
  assertDoubleAssertions(result, baseline.entries)
})
