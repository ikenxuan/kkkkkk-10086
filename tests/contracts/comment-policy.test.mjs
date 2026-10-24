import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { extname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { analyzeSource, auditCommentPolicy, historyCoverage, sameSyntax } from '../helpers/comment-ast.mjs'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const codeDirectories = new Set(['src', 'scripts', 'contracts', 'tests', 'ktr'])
const codeExtensions = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const excludedDirectories = new Set(['lib', 'node_modules', 'data', 'temp', 'logs', '.git'])
const isExcluded = file => file.split('/').some(part => excludedDirectories.has(part)) || /(^|\/)config\/config(?:\/|$)/.test(file)
const isCodeFile = file => !isExcluded(file) && codeExtensions.has(extname(file)) &&
  (!file.includes('/') || codeDirectories.has(file.split('/')[0]))

const readWorkingSources = () => {
  const sources = new Map()
  const skipped = []
  const visit = directory => {
    for (const entry of readdirSync(join(repositoryRoot, directory), { withFileTypes: true })) {
      const file = directory ? `${directory}/${entry.name}` : entry.name
      if (isExcluded(file)) {
        skipped.push(file)
        continue
      }
      if (entry.isDirectory() && (directory || codeDirectories.has(entry.name))) visit(file)
      else if (entry.isFile() && isCodeFile(file)) sources.set(file, readFileSync(join(repositoryRoot, file), 'utf8'))
    }
  }
  visit('')
  return { sources: new Map([...sources].sort(([a], [b]) => a.localeCompare(b))), skipped }
}

const readHistorySources = requestedBase => {
  let baseCommit
  try {
    baseCommit = execFileSync('git', ['-C', repositoryRoot, 'rev-parse', '--verify', '--end-of-options', `${requestedBase}^{commit}`], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  } catch {
    return { sources: new Map(), history: { requestedBase, unavailableReason: '指定比较提交在本地不可读；不会 fetch/pull' } }
  }
  const paths = execFileSync('git', ['-C', repositoryRoot, 'ls-tree', '-r', '-z', '--name-only', baseCommit], { encoding: 'utf8' })
    .split('\0').filter(isCodeFile)
  const sources = new Map(paths.map(file => [file, execFileSync('git', ['-C', repositoryRoot, 'show', `${baseCommit}:${file}`], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
  })]))
  return { sources, history: { requestedBase, baseCommit } }
}

const auditFixture = (before, after, options) => auditCommentPolicy(
  new Map(Object.entries(before)), new Map(Object.entries(after)), options
)

const assertCommentPolicy = result => {
  assert.deepEqual(result.parseErrors, [], '源码必须可完整解析')
  assert.deepEqual(result.mappingErrors, [], '迁移或注释归属映射必须有明确端点和理由')
  assert.deepEqual(result.losses, [], '仍存在的归属不得丢失单行 JSDoc 或原标签')
  assert.deepEqual(result.styleViolations, [], '新写或改写的声明前非 JSDoc 注释只能占一行')
}

const syntaxCases = [
  ['标识符变化', 'const a = 1', 'const b = 1', false],
  ['只改注释', '// why\nconst a = 1', '/* reason */\nconst a = 1', true],
  ['反引号注释', 'const a = 1', '// `code` 不得变成模板\nconst a = 1', true],
  ['纯类型字段改名', 'interface T { old: string }', 'interface T { next: string }', false],
  ['纯类型字段改类型', 'type T = { a: string }', 'type T = { a: number }', false],
  ['字面量内空格', "const a = 'a b'", "const a = 'ab'", false],
  ['空 import', "import {} from 'pkg'", "import 'pkg'", false],
  ['import attributes', "import x from 'pkg' with { type: 'json' }", "import x from 'pkg'", false],
  ['import attributes 内容', "import x from 'pkg' with { type: 'json' }", "import x from 'pkg' with { type: 'css' }", false],
  ['default 修饰符', 'export default function f() {}', 'export function f() {}', false],
  ['正则中的伪注释', 'const re = /https?:\\/\\/a/', 'const re = /https?:\\/\\/b/', false],
  ['字符串里的伪注释', "const x = '/* a */'", "const x = '/* b */'", false],
  ['模板纯文本', 'const x = `// a`', 'const x = `// b`', false],
  ['CRLF 注释换写', '// why\r\nconst x = 1', '/* reason */\r\nconst x = 1', true],
  ['尾部注释', 'const x = 1 // why\n', 'const x = 1 /* reason */\n', true]
]

for (const [name, before, after, expected] of syntaxCases) {
  test(`注释自测：完整语法比较守住${name}`, () => {
    assert.equal(sameSyntax(before, after), expected)
  })
}

test('注释自测：独立反例一，挖空注释不能合并一元运算符', () => {
  assert.equal(sameSyntax('const x = +/**/+a', 'const x = ++a'), false)
  assert.equal(sameSyntax('const x = +/**/+a', 'const x = +    +a'), true)
})

test('注释自测：独立反例二，完整 AST 保留 return 的 ASI 结构', () => {
  assert.equal(sameSyntax('function a(){return\n1}', 'function a(){return 1}'), false)
  assert.equal(sameSyntax('function a(){return/* why\n */1}', 'function a(){return\n1}'), true)
})

test('注释自测：挖空保留原长、换行和真实字面量', () => {
  const source = 'const x = +/**/+a\r\n// `why`\r\nconst s = "/* x */"'
  const analysis = analyzeSource('sample.ts', source)
  assert.equal(analysis.masked, 'const x = +    +a\r\n        \r\nconst s = "/* x */"')
  assert.equal(analysis.masked.length, source.length)
  assert.equal(analysis.comments.length, 2)
  assert.deepEqual(analysis.parseErrors, [])
})

for (const tag of ['param', 'returns', 'throws']) {
  test(`注释自测：删除 @${tag} 不能被其它注释抵消`, () => {
    const result = auditFixture(
      { 'a.ts': `/**\n * @${tag} value 原因\n */\nfunction f(value: string) { return value }` },
      { 'a.ts': '/** 仍有解释 */\nfunction f(value: string) { return value }' }
    )
    assert.deepEqual(result.losses.map(item => item.rule), [`tag:${tag}`])
    assert.throws(() => assertCommentPolicy(result), { code: 'ERR_ASSERTION' })
  })
}

test('注释自测：改写三种标签描述不触发保持性错误', () => {
  const before = '/**\n * @param x old\n * @returns old\n * @throws old\n */\nfunction f(x: string) {}'
  const after = '/**\n * @param x 新描述\n * @returns 新描述\n * @throws 新描述\n */\nfunction f(x: string) {}'
  const result = auditFixture({ 'a.ts': before }, { 'a.ts': after })
  assert.equal(result.pairs.length, 2)
  assertCommentPolicy(result)
})

test('注释自测：独立反例三，调用前 @returns 删除必须失败', () => {
  const result = auditFixture({ 'a.ts': '/** @returns why */\nf()' }, { 'a.ts': 'f()' })
  assert.deepEqual(result.losses.map(item => item.rule), ['tag:returns'])
  assert.match(result.losses[0].key, /ExpressionStatement.*f/)
  assert.throws(() => assertCommentPolicy(result), { code: 'ERR_ASSERTION' })
})

test('注释自测：非命名调用的归属不随其它调用插入漂移', () => {
  const result = auditFixture(
    { 'a.ts': 'function outer() {\n/** @returns why */\nf(1)\n}' },
    { 'a.ts': 'function outer() {\ng()\nf(2)\n/** @returns unrelated */\nh()\n}' }
  )
  assert.deepEqual(result.losses.map(item => item.rule), ['tag:returns'])
  assert.match(result.losses[0].key, /FunctionDeclaration:outer#1/)
})

test('注释自测：独立反例四，合法新增 @param 不得误拒', () => {
  const result = auditFixture(
    { 'a.ts': '/**\n * @returns why\n */\nfunction f(x: string) {}' },
    { 'a.ts': '/**\n * @param x 合法补充\n * @returns why\n */\nfunction f(x: string) {}' }
  )
  assert.equal(result.pairs.length, 2)
  assertCommentPolicy(result)
})

test('注释自测：一个归属新增标签不能抵消另一个归属删除', () => {
  const result = auditFixture(
    { 'a.ts': '/**\n * @param x why\n */\nfunction f(x: string) {}\nfunction g(x: string) {}' },
    { 'a.ts': 'function f(x: string) {}\n/**\n * @param x new\n */\nfunction g(x: string) {}' }
  )
  assert.deepEqual(result.losses.map(item => [item.key, item.rule]), [['FunctionDeclaration:f#1', 'tag:param']])
})

test('注释自测：单行 JSDoc 的声明仍在就不能清空注释', () => {
  const result = auditFixture({ 'a.ts': '/** why */\nconst a = 1' }, { 'a.ts': 'const a = 1' })
  assert.deepEqual(result.losses.map(item => item.rule), ['single-line-jsdoc'])
  assert.throws(() => assertCommentPolicy(result), { code: 'ERR_ASSERTION' })
})

test('注释自测：单行 JSDoc 可以改写为同归属的中文注释', () => {
  assertCommentPolicy(auditFixture({ 'a.ts': '/** why */\nconst a = 1' }, { 'a.ts': '// 原因\nconst a = 1' }))
})

test('注释自测：声明整体删除不报注释丢失', () => {
  const result = auditFixture({ 'a.ts': '/** @returns why */\nfunction removed() {}' }, { 'a.ts': '' })
  assert.equal(result.removedDeclarations.length, 1)
  assertCommentPolicy(result)
})

test('注释自测：整声明跨文件迁移会配对未跟踪目标', () => {
  const text = '/** @returns why */\nfunction moved() { return 1 }'
  const result = auditFixture({ 'old.ts': text }, { 'new.ts': text })
  assert.equal(result.pairs.length, 1)
  assert.deepEqual(result.pairs.map(pair => [pair.before.file, pair.after.file]), [['old.ts', 'new.ts']])
  assertCommentPolicy(result)
})

test('注释自测：迁移到新文件时删除标签仍会失败', () => {
  const result = auditFixture(
    { 'old.ts': '/**\n * @returns why\n */\nfunction moved() { return 1 }' },
    { 'new.ts': 'function moved() { return 1 }' }
  )
  assert.equal(result.pairs.length, 1)
  assert.deepEqual(result.losses.map(item => item.rule), ['tag:returns'])
})

test('注释自测：路径迁移允许实现变化但不放过标签删除', () => {
  const result = auditFixture(
    { 'old.ts': '/**\n * @returns why\n */\nfunction moved() { return 1 }' },
    { 'new.ts': 'function moved() { return 2 }' },
    { fileMoves: [{ from: 'old.ts', to: 'new.ts', reason: '整文件职责迁移' }] }
  )
  assert.equal(result.pairs.length, 1)
  assert.deepEqual(result.losses.map(item => item.rule), ['tag:returns'])
})

test('注释自测：一对多拆分按声明根配对并保住类型成员', () => {
  const result = auditFixture(
    { 'old.ts': 'interface DTO {\n/** why */\nvalue: string\n}\n/** @returns why */\nfunction f() {}' },
    { 'types.ts': 'export interface DTO {\nvalue: string\n}', 'fn.ts': '/** @returns why */\nexport function f() {}' },
    {
      declarationMoves: [
        { from: { file: 'old.ts', key: 'InterfaceDeclaration:DTO#1' }, to: { file: 'types.ts', key: 'InterfaceDeclaration:DTO#1' }, reason: 'DTO 拆出' },
        { from: { file: 'old.ts', key: 'FunctionDeclaration:f#1' }, to: { file: 'fn.ts', key: 'FunctionDeclaration:f#1' }, reason: '函数拆出' }
      ]
    }
  )
  assert.equal(result.pairs.length, 3)
  assert.deepEqual(result.losses.map(item => [item.key, item.rule]), [['InterfaceDeclaration:DTO#1/PropertySignature:value#1', 'single-line-jsdoc']])
})

test('注释自测：邻居注释归位必须显式指向原 key 与正主', () => {
  const before = { 'a.ts': '/** @returns belongs to right */\nfunction left() {}\nfunction right() {}' }
  const after = { 'a.ts': 'function left() {}\n/** @returns belongs to right */\nfunction right() {}' }
  assert.throws(() => assertCommentPolicy(auditFixture(before, after)), { code: 'ERR_ASSERTION' })
  const result = auditFixture(before, after, {
    commentMoves: [{
      from: { file: 'a.ts', key: 'FunctionDeclaration:left#1', comment: 0 },
      to: { file: 'a.ts', key: 'FunctionDeclaration:right#1' },
      reason: '旧 JSDoc 错挂在相邻声明上，归回有返回值的正主'
    }]
  })
  assert.equal(result.appliedCommentMoves.length, 1)
  assertCommentPolicy(result)
})

test('注释自测：归位映射不能吞掉同 key 的其它标签', () => {
  const result = auditFixture(
    { 'a.ts': '/** @param x own */\n/** @returns belongs to right */\nfunction left(x: string) {}\nfunction right() {}' },
    { 'a.ts': 'function left(x: string) {}\n/** @returns belongs to right */\nfunction right() {}' },
    {
      commentMoves: [{
        from: { file: 'a.ts', key: 'FunctionDeclaration:left#1', comment: 1 },
        to: { file: 'a.ts', key: 'FunctionDeclaration:right#1' },
        reason: '仅第二条错挂'
      }]
    }
  )
  assert.ok(result.losses.some(item => item.key === 'FunctionDeclaration:left#1' && item.rule === 'tag:param'))
})

test('注释自测：归位映射缺理由或缺目标不能成为豁免', () => {
  const result = auditFixture(
    { 'a.ts': '/** @returns why */\nfunction f() {}' }, { 'a.ts': 'function f() {}' },
    { commentMoves: [{ from: { file: 'a.ts', key: 'FunctionDeclaration:f#1', comment: 0 }, to: { file: 'a.ts', key: 'FunctionDeclaration:missing#1' }, reason: '' }] }
  )
  assert.ok(result.mappingErrors.length > 0)
  assert.throws(() => assertCommentPolicy(result), { code: 'ERR_ASSERTION' })
})

test('注释自测：同名重载按出现序号而不是注释文本配对', () => {
  const before = '/** @param value why */\nfunction f(value: string): string\n/** @returns why */\nfunction f(value: number): number\nfunction f(value: unknown) { return value }'
  const after = '/** @returns why */\nfunction f(value: string): string\n/** @param value why */\nfunction f(value: number): number\nfunction f(value: unknown) { return value }'
  const result = auditFixture({ 'a.ts': before }, { 'a.ts': after })
  assert.deepEqual(result.losses.map(item => [item.key, item.rule]), [
    ['FunctionDeclaration:f#1', 'tag:param'], ['FunctionDeclaration:f#2', 'tag:returns']
  ])
})

test('注释自测：同名成员按命名祖先链隔离', () => {
  const result = auditFixture(
    { 'a.ts': 'class A {\n/** @returns why */\nf() {}\n}\nclass B { f() {} }' },
    { 'a.ts': 'class A { f() {} }\nclass B {\n/** @returns why */\nf() {}\n}' }
  )
  assert.ok(result.losses.some(item => item.key === 'ClassDeclaration:A#1/MethodDeclaration:f#1' && item.rule === 'tag:returns'))
})

test('注释自测：for 与 catch 变量不能借外层函数 JSDoc', () => {
  const result = analyzeSource('a.ts', '/** @returns why */\nfunction outer() { for (const item of items) {} try {} catch (error) {}\n/** local */\nconst local = 1\n}')
  assert.deepEqual(result.parseErrors, [])
  const variables = result.declarations.filter(item => item.key.includes('/VariableDeclaration:'))
  assert.deepEqual(variables.map(item => [item.name, item.comments.length]), [['item', 0], ['error', 0], ['local', 1]])
})

test('注释自测：含 NUL 的源码仍解析并守住注释', () => {
  const result = auditFixture(
    { 'a.ts': "const separator = '\0'\n/** @returns why */\nfunction f() {}" },
    { 'a.ts': "const separator = '\0'\nfunction f() {}" }
  )
  assert.deepEqual(result.parseErrors, [])
  assert.ok(result.losses.some(item => item.rule === 'tag:returns'))
})

for (const comment of ['/* why\n * reason */', '// why\n// reason']) {
  test(`注释自测：声明前多行非 JSDoc 受限 ${JSON.stringify(comment)}`, () => {
    const result = auditFixture({ 'a.ts': 'const a = 1' }, { 'a.ts': `${comment}\nconst a = 1` })
    assert.equal(result.styleViolations.length, 1)
    assert.throws(() => assertCommentPolicy(result), { code: 'ERR_ASSERTION' })
  })
}

test('注释自测：实参与语句处历史多行解释不强删', () => {
  const source = 'function f() {\n// why\n// reason\ng(\n/* why\n * reason */\n1)\n}'
  const result = auditFixture({ 'a.ts': '' }, { 'a.ts': source })
  assert.equal(result.afterFiles, 1)
  assertCommentPolicy(result)
})

test('注释自测：未改写的旧声明解释单独报告而不是自动清空', () => {
  const before = '// why\n// reason\nconst a = 1'
  const result = auditFixture({ 'a.ts': before }, { 'a.ts': before.replace('= 1', '= 2') })
  assert.equal(result.existingStyleViolations.length, 1)
  assertCommentPolicy(result)
})

test('注释自测：缺历史时明确未覆盖而不是伪造历史通过', () => {
  const result = auditFixture({}, { 'a.ts': '/** why */\nfunction f() {}' })
  const coverage = historyCoverage(result, { requestedBase: 'missing', unavailableReason: '本地没有这个提交' })
  assert.equal(coverage.status, 'unavailable')
  assert.match(coverage.message, /历史注释丢失检查未覆盖.*本地没有这个提交/)
  assert.equal(coverage.afterFiles, 1)
})

test('注释自测：HEAD 自比即使有配对也不能冒称历史保护', () => {
  const text = '/** why */\nfunction f() {}'
  const coverage = historyCoverage(auditFixture({ 'a.ts': text }, { 'a.ts': text }), { requestedBase: 'HEAD', baseCommit: 'abc' })
  assert.equal(coverage.status, 'no-difference')
  assert.equal(coverage.pairedDeclarations, 1)
  assert.equal(coverage.changedFiles, 0)
  assert.match(coverage.message, /历史注释丢失检查未覆盖.*没有实际差分/)
})

test('注释自测：有效差分报告基准、文件数、声明配对数', () => {
  const result = auditFixture({ 'a.ts': '/** why */\nfunction f() {}' }, { 'a.ts': 'function f() {}' })
  const coverage = historyCoverage(result, { requestedBase: 'HEAD', baseCommit: 'abc' })
  assert.equal(coverage.status, 'covered')
  assert.equal(coverage.baseCommit, 'abc')
  assert.equal(coverage.beforeFiles, 1)
  assert.equal(coverage.afterFiles, 1)
  assert.equal(coverage.changedFiles, 1)
  assert.equal(coverage.pairedDeclarations, 1)
  assert.equal(result.losses.length, 1)
})

test('注释自测：空行隔开的独立单行解释不能合算为多行块', () => {
  const result = auditFixture({ 'a.ts': '' }, { 'a.ts': '// 文件原因\n\n// 声明原因\nconst a = 1' })
  assertCommentPolicy(result)
})

test('注释自测：匿名回调内同名变量以调用归属隔离', () => {
  const result = auditFixture(
    { 'a.ts': 'it("a", () => { const first = 1 });\nit("b", () => {\n// why\n// reason\nconst first = 2\n})' },
    { 'a.ts': 'it("inserted", () => { const first = 0 });\nit("a", () => { const first = 1 });\nit("b", () => {\n// why\n// reason\nconst first = 2\n})' }
  )
  assert.equal(result.existingStyleViolations.length, 1)
  assertCommentPolicy(result)
})

test('注释自测：链式调用改实参不能隐藏原标签删除', () => {
  const result = auditFixture(
    { 'a.ts': '/** @returns why */\nservice(1).send()' },
    { 'a.ts': 'service(2).send()' }
  )
  assert.deepEqual(result.losses.map(item => item.rule), ['tag:returns'])
  assert.throws(() => assertCommentPolicy(result), { code: 'ERR_ASSERTION' })
})

test('注释自测：链式测试工厂参数变化不打乱匿名回调里的声明归属', () => {
  const result = auditFixture(
    { 'a.ts': 'it.each([1])("case", () => {\n/** local */\nconst first = 1\n})' },
    { 'a.ts': 'it.each([1, 2])("case", () => {\nconst first = 1\n})' }
  )
  assert.deepEqual(result.losses.map(item => item.rule), ['single-line-jsdoc'])
})

test('注释自测：合法新增标签确实保留在被测结果中', () => {
  const result = analyzeSource('a.ts', '/**\n * @param x reason\n * @returns reason\n */\nfunction f(x: string) {}')
  assert.deepEqual(result.declarations[0].comments[0].tags, { param: 1, returns: 1, throws: 0 })
})

test('注释自测：有效声明迁移找不到目标时不能当作整体删除', () => {
  const result = auditFixture(
    { 'a.ts': '/** @returns why */\nfunction f() {}' }, { 'b.ts': 'function renamed() {}' },
    {
      declarationMoves: [{
        from: { file: 'a.ts', key: 'FunctionDeclaration:f#1' },
        to: { file: 'b.ts', key: 'FunctionDeclaration:missing#1' },
        reason: '必须验证目标'
      }]
    }
  )
  assert.ok(result.mappingErrors.some(message => message.includes('目标不存在')))
  assert.throws(() => assertCommentPolicy(result), { code: 'ERR_ASSERTION' })
})

test('注释自测：同一声明根不能被两条映射认领', () => {
  const move = {
    from: { file: 'a.ts', key: 'FunctionDeclaration:f#1' },
    to: { file: 'b.ts', key: 'FunctionDeclaration:f#1' },
    reason: '重复配置'
  }
  const result = auditFixture(
    { 'a.ts': '/** why */\nfunction f() {}' }, { 'b.ts': '/** why */\nfunction f() {}' },
    { declarationMoves: [move, move] }
  )
  assert.ok(result.mappingErrors.some(message => message.includes('重复')))
})

test('注释自测：完成迁移后的历史表只报告不适用，不重定向当前声明', () => {
  const text = '/** why */\nfunction f() {}'
  const result = auditFixture({ 'b.ts': text }, { 'b.ts': text }, {
    declarationMoves: [{
      from: { file: 'a.ts', key: 'FunctionDeclaration:f#1' },
      to: { file: 'b.ts', key: 'FunctionDeclaration:f#1' },
      reason: '旧迁移已提交'
    }]
  })
  assert.equal(result.inactiveDeclarationMoves?.length, 1)
  assert.equal(result.pairs.length, 1)
  assertCommentPolicy(result)
})

test('注释自测：归位序号越界不能静默忽略', () => {
  const text = '/** why */\nfunction f() {}\nfunction g() {}'
  const result = auditFixture({ 'a.ts': text }, { 'a.ts': text }, {
    commentMoves: [{
      from: { file: 'a.ts', key: 'FunctionDeclaration:f#1', comment: 9 },
      to: { file: 'a.ts', key: 'FunctionDeclaration:g#1' },
      reason: '必须验证原注释'
    }]
  })
  assert.ok(result.mappingErrors.some(message => message.includes('序号')))
})

test('注释自测：原样旧块与独立单行解释分组比较，不因邻块变化误报', () => {
  const before = '// first\n// second\n\n// local\nconst a = 1'
  const after = before.replace('// local', '// 局部说明')
  const result = auditFixture({ 'a.ts': before }, { 'a.ts': after })
  assert.equal(result.existingStyleViolations.length, 1)
  assertCommentPolicy(result)
})

test('注释自测：未知历史不能把所有现有解释块当作新写违规', () => {
  const result = auditFixture({}, { 'a.ts': '// first\n// second\nconst a = 1' }, { comparisonAvailable: false })
  assert.equal(result.uncoveredStyleViolations?.length, 1)
  assertCommentPolicy(result)
})

test('注释自测：源码集合排除任何层级的产物、依赖与运行数据', () => {
  for (const file of ['src/a.ts', 'src/new-untracked/a.ts', 'tests/contracts/a.mjs', 'index.js']) {
    assert.equal(isCodeFile(file), true, file)
  }
  for (const file of ['src/lib/a.ts', 'tests/node_modules/a.ts', 'ktr/data/a.ts', 'src/config/config/secret.ts', 'lib/a.ts', 'node_modules/a.ts']) {
    assert.equal(isCodeFile(file), false, file)
  }
})

test('注释仓库：真实代码集合的注释保持、风格差分与历史覆盖', t => {
  const { sources: after, skipped } = readWorkingSources()
  const { sources: before, history } = readHistorySources(process.env.COMMENT_POLICY_BASE || 'HEAD')
  const moves = JSON.parse(readFileSync(new URL('../fixtures/baseline/comment-policy-moves.json', import.meta.url), 'utf8'))
  const result = auditCommentPolicy(before, after, { ...moves, comparisonAvailable: Boolean(history.baseCommit) })
  const coverage = historyCoverage(result, history)
  t.diagnostic('代码范围：根目录代码文件，以及 src/scripts/contracts/tests/ktr 下全部 TS/JS 家族文件；不加载业务模块，不读 lib、node_modules、真实用户配置或运行数据。')
  t.diagnostic(`按产物/依赖/运行数据跳过的路径：${JSON.stringify(skipped)}`)
  t.diagnostic(`before 文件集合：${JSON.stringify([...before.keys()])}`)
  t.diagnostic(`after 文件集合：${JSON.stringify([...after.keys()])}`)
  t.diagnostic(`覆盖：${JSON.stringify(coverage)}`)
  t.diagnostic(`差分文件：${JSON.stringify(result.changedFiles)}；仅注释差分：${JSON.stringify(result.commentOnlyFiles)}`)
  t.diagnostic(`跨文件声明配对 ${result.pairs.filter(pair => pair.before.file !== pair.after.file).length}；保留原样的旧多行解释 ${result.existingStyleViolations.length}；无历史无法判定新旧的多行解释 ${result.uncoveredStyleViolations.length}`)
  t.diagnostic(`生效声明迁移：${JSON.stringify(result.appliedDeclarationMoves)}；不适用声明迁移：${JSON.stringify(result.inactiveDeclarationMoves)}`)
  t.diagnostic(`逐 key 注释归位：${JSON.stringify(result.appliedCommentMoves)}；不适用归位：${JSON.stringify(result.inactiveCommentMoves)}`)
  t.diagnostic(`映射错误：${JSON.stringify(result.mappingErrors)}`)
  t.diagnostic(`保持性失败：${JSON.stringify(result.losses)}`)
  t.diagnostic(`风格失败：${JSON.stringify(result.styleViolations)}`)
  assert.ok(after.size > 0, '不能在没有代码文件时空通过')
  assert.ok([...after.keys()].some(file => file.startsWith('src/')), 'src 不得漏扫')
  assertCommentPolicy(result)
})
