import { readFile } from 'node:fs/promises'
import ts from 'typescript'
import { expect, expectTypeOf, it, vi } from 'vitest'

const dependencyLoads = vi.hoisted(() => vi.fn())

// 单独隔离，避免注册表测试的 Config 替身掩盖 hosts 的加载期回边。
vi.mock('@/module/utils/config/Config', () => {
  dependencyLoads('Config')
  throw new Error('纯 hosts 不应加载 Config')
})
vi.mock('@/runtime/import-host', () => {
  dependencyLoads('host')
  throw new Error('纯 hosts 不应加载宿主')
})
vi.mock('@/module/platform/supported-links', () => {
  dependencyLoads('registry')
  throw new Error('纯 hosts 不应加载注册表')
})
vi.mock('axios', () => {
  dependencyLoads('axios')
  throw new Error('纯 hosts 不应加载网络客户端')
})

it('hosts 只声明字符串常量，不留未隔离的依赖或加载期执行', async () => {
  const content = await readFile(new URL('../../src/module/platform/link-hosts.ts', import.meta.url), 'utf8')
  const source = ts.createSourceFile('link-hosts.ts', content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

  expect(source.statements).toHaveLength(4)
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) throw new Error('hosts 只能声明常量')
    expect(statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)).toBe(true)
    expect(statement.declarationList.flags & ts.NodeFlags.Const).not.toBe(0)
    expect(statement.declarationList.declarations).toHaveLength(1)
    const declaration = statement.declarationList.declarations[0]
    if (!declaration || !ts.isIdentifier(declaration.name)) throw new Error('hosts 不能使用有副作用的解构声明')
    const initializer = declaration.initializer
    if (!initializer || !ts.isArrayLiteralExpression(initializer)) throw new Error('hosts 必须是字符串数组')
    expect(initializer.elements.length).toBeGreaterThan(0)
    expect(initializer.elements.every(ts.isStringLiteral)).toBe(true)
  }
})

it('独立导入 hosts 不加载 Config、宿主或网络，也不发请求', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('纯 hosts 不应发送请求')
  })
  try {
    const hosts = await import('@/module/platform/link-hosts')

    expect(Object.keys(hosts).sort()).toStrictEqual([
      'BILIBILI_HOST_SUFFIXES',
      'DOUYIN_HOST_SUFFIXES',
      'KUAISHOU_HOST_SUFFIXES',
      'XIAOHONGSHU_HOST_SUFFIXES'
    ])
    expect(Object.values(hosts).flat()).toHaveLength(11)
    expectTypeOf(hosts.DOUYIN_HOST_SUFFIXES).toEqualTypeOf<readonly string[]>()
    expectTypeOf(hosts.BILIBILI_HOST_SUFFIXES).toEqualTypeOf<readonly string[]>()
    expectTypeOf(hosts.KUAISHOU_HOST_SUFFIXES).toEqualTypeOf<readonly string[]>()
    expectTypeOf(hosts.XIAOHONGSHU_HOST_SUFFIXES).toEqualTypeOf<readonly string[]>()
    expect(dependencyLoads).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  } finally {
    fetchSpy.mockRestore()
  }
})
