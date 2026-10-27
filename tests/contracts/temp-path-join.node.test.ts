import assert from 'node:assert/strict'
import test from 'node:test'

import ts from 'typescript'

import { parseDiagnosticsOf } from '../helpers/comment-ast.ts'
import { isSourceFile, readWorkingSources } from '../helpers/source-files.ts'

/** 放行表：只剩日志文案靠 tempDri 的尾分隔符拼字串，路径一律走 join；按「文件 × 条数」完全相等判 */
const allowlist: { file: string, count: number, reason: string }[] = [
  { file: 'src/apps/admin.ts', count: 1, reason: 'deltemp 的日志文案，不是路径' }
]

const tempDirKeys = new Set(['video', 'images', 'default'])

const unwrap = (node: ts.Expression): ts.Expression => {
  let inner = node
  while (ts.isParenthesizedExpression(inner) || ts.isNonNullExpression(inner)) inner = inner.expression
  return inner
}
// 只认 `x.tempDri.<key>` 本身做字串拼接的操作数；作为 join/resolve 的实参、或先进了别的调用再拼，都不算
const isTempDirAccess = (node: ts.Expression): boolean => {
  const inner = unwrap(node)
  if (!ts.isPropertyAccessExpression(inner) || !tempDirKeys.has(inner.name.text)) return false
  const receiver = unwrap(inner.expression)
  return ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'tempDri'
}

const auditTempPathConcat = (sources: Map<string, string>) => {
  const counts: Record<string, number> = {}
  const occurrences: string[] = []
  const parseErrors: string[] = []
  for (const [file, text] of sources) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    for (const error of parseDiagnosticsOf(source)) {
      const { line, character } = source.getLineAndCharacterOfPosition(error.start ?? 0)
      parseErrors.push(`${file}:${line + 1}:${character + 1}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`)
    }
    const record = (operand: ts.Expression): void => {
      if (!isTempDirAccess(operand)) return
      counts[file] = (counts[file] ?? 0) + 1
      occurrences.push(`${file}:${source.getLineAndCharacterOfPosition(operand.getStart(source)).line + 1}`)
    }
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        record(node.left)
        record(node.right)
      } else if (ts.isTemplateExpression(node)) {
        for (const span of node.templateSpans) record(span.expression)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { counts, occurrences, parseErrors }
}

const assertTempPathConcat = (result: ReturnType<typeof auditTempPathConcat>, entries: { file: string, count: number, reason: string }[]): void => {
  assert.deepEqual(result.parseErrors, [], '源码必须可完整解析，不能把解析失败当零处手拼')
  const expected: Record<string, number> = {}
  for (const entry of entries) {
    assert.ok(typeof entry.file === 'string' && entry.file.startsWith('src/'), '放行表必须指向 src 文件')
    assert.ok(Number.isInteger(entry.count) && entry.count > 0, `放行表计数必须为正整数：${entry.file}`)
    assert.ok(typeof entry.reason === 'string' && entry.reason.length > 0, `放行表必须写明理由：${entry.file}`)
    assert.ok(!Object.hasOwn(expected, entry.file), `放行表路径重复：${entry.file}`)
    expected[entry.file] = entry.count
  }
  const differences = [...new Set([...Object.keys(expected), ...Object.keys(result.counts)])].sort()
    .filter(file => (expected[file] ?? 0) !== (result.counts[file] ?? 0))
    .map(file => `${file}: 放行 ${expected[file] ?? 0}，实际 ${result.counts[file] ?? 0}（${result.occurrences.filter(hit => hit.startsWith(`${file}:`)).join('、')}）`)
  assert.deepEqual(differences, [], 'tempDri 路径必须用 join 构造：字串拼接按文件完全相等放行，增加、减少和迁移都须显式更新放行表')
}

const fixture = (files: Record<string, string>) => auditTempPathConcat(new Map(Object.entries(files)))
// 夹具里要真的写出模板插值，拆开拼是为了不让 no-template-curly-in-string 把被测源码当成笔误
const interp = (expression: string): string => '$' + '{' + expression + '}'

const countCases: [name: string, files: Record<string, string>, expected: Record<string, number>][] = [
  ['左侧拼接', { 'src/a.ts': 'const p = a + Common.tempDri.video' }, { 'src/a.ts': 1 }],
  ['模板串插值', { 'src/a.ts': 'const p = `' + interp('Common.tempDri.images') + 'x`' }, { 'src/a.ts': 1 }],
  ['右侧接模板串', { 'src/a.ts': 'const p = Common.tempDri.video + `x`' }, { 'src/a.ts': 1 }],
  ['join 实参', { 'src/a.ts': "const p = join(Common.tempDri.video, 'x')" }, {}],
  ['resolve 实参', { 'src/a.ts': 'const p = path.resolve(this.tempDri.video)' }, {}],
  ['注释伪拼接', { 'src/a.ts': '// tempDri.video + x\n/* `' + interp('Common.tempDri.images') + '` */\nconst y = 1' }, {}],
  ['字串伪拼接', { 'src/a.ts': "const p = 'Common.tempDri.video + x'" }, {}],
  ['default 键与 this 接收者', { 'src/a.ts': "const p = this.tempDri.default + 'qr.png'" }, { 'src/a.ts': 1 }],
  ['括号与非空断言不能逃逸', { 'src/a.ts': "const p = (Common.tempDri!.video!) + 'x'" }, { 'src/a.ts': 1 }],
  ['连加只计 tempDri 那一个操作数', { 'src/a.ts': "const p = a + Common.tempDri.video + 'x' + b" }, { 'src/a.ts': 1 }],
  ['同一模板串两处插值', { 'src/a.ts': 'const p = `' + interp('Common.tempDri.video') + interp('Common.tempDri.images') + '`' }, { 'src/a.ts': 2 }],
  ['插值外再包调用不算', { 'src/a.ts': 'const p = `' + interp('String(Common.tempDri.video)') + 'x`' }, {}],
  ['只用目录本身不算', { 'src/a.ts': 'await Common.mkdir(Common.tempDri.images)' }, {}],
  ['不是 tempDri 的同名键不算', { 'src/a.ts': "const p = cfg.dirs.video + 'x'" }, {}],
  ['TSX 表达式', { 'src/a.tsx': "const x = <img src={Common.tempDri.images + 'a.png'} />" }, { 'src/a.tsx': 1 }]
]

for (const [name, files, expected] of countCases) {
  test(`tempDri 手拼自测：${name}`, () => {
    const result = fixture(files)
    assert.deepEqual(result.parseErrors, [])
    assert.deepEqual(result.counts, expected)
  })
}

test('tempDri 手拼自测：命中报出文件与行号', () => {
  assert.deepEqual(fixture({ 'src/a.ts': "const x = 1\nconst p = Common.tempDri.video + 'x'" }).occurrences, ['src/a.ts:2'])
})

const one = [{ file: 'src/a.ts', count: 1, reason: '日志文案' }]

test('tempDri 手拼自测：与放行表完全相等通过', () => {
  assert.doesNotThrow(() => assertTempPathConcat(fixture({ 'src/a.ts': "log(Common.tempDri.video + '已删除')" }), one))
  assert.doesNotThrow(() => assertTempPathConcat(fixture({ 'src/a.ts': 'const x = 1' }), []))
})

const mismatchCases: [name: string, files: Record<string, string>][] = [
  ['新文件出现手拼', { 'src/a.ts': "log(Common.tempDri.video + 'x')", 'src/b.ts': "const p = Common.tempDri.images + 'y'" }],
  ['同文件增加', { 'src/a.ts': "log(Common.tempDri.video + 'x'); const p = Common.tempDri.video + 'y'" }],
  ['同文件减少', { 'src/a.ts': 'const x = 1' }],
  ['跨文件迁移但总数不变', { 'src/a.ts': '', 'src/b.ts': "log(Common.tempDri.video + 'x')" }]
]

for (const [name, files] of mismatchCases) {
  test(`tempDri 手拼自测：${name}必须显式更新放行表`, () => {
    assert.throws(() => assertTempPathConcat(fixture(files), one), { code: 'ERR_ASSERTION' })
  })
}

test('tempDri 手拼自测：语法错误不能当零处通过', () => {
  const result = fixture({ 'src/a.ts': 'const p =' })
  assert.ok(result.parseErrors.length > 0)
  assert.throws(() => assertTempPathConcat(result, []), { code: 'ERR_ASSERTION' })
})

test('tempDri 手拼自测：放行表项必须唯一、正整数并写明理由', () => {
  const result = fixture({ 'src/a.ts': "log(Common.tempDri.video + 'x')" })
  for (const entries of [
    [...one, ...one],
    [{ file: 'src/a.ts', count: 0, reason: '日志文案' }],
    [{ file: 'src/a.ts', count: 1.5, reason: '日志文案' }],
    [{ file: 'src/a.ts', count: 1, reason: '' }]
  ]) assert.throws(() => assertTempPathConcat(result, entries), { code: 'ERR_ASSERTION' })
})

test('tempDri 手拼仓库：当前全部 src 文件与放行表逐文件完全相等', t => {
  const { sources } = readWorkingSources('src', isSourceFile)
  const result = auditTempPathConcat(sources)
  t.diagnostic(`实际扫描 ${sources.size} 个 src 文件（含未跟踪文件）；${Object.keys(result.counts).length} 个文件共 ${result.occurrences.length} 处手拼`)
  t.diagnostic(`命中：${JSON.stringify(result.occurrences)}`)
  assert.ok(sources.size > 0, '不能在没有扫描任何 src 文件时空通过')
  assertTempPathConcat(result, allowlist)
})
