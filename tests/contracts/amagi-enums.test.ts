import { readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

/**
 * amagi 枚举的契约基线。
 *
 * 本仓库按名字读 amagi 的枚举常量（`DynamicType` / `MajorType` / `AdditionalType`），
 * 走的是 `require(...) as typeof import('@ikenxuan/amagi')`（见 `utils/amagi/amagi-client.ts` 的
 * `loadAmagiEnums`）。那个 `as` 是断言、不是校验：上游运行时导出与声明脱节时，
 * `require` 照样成功、类型检查照样全绿，运行时拿到的是 `undefined`，
 * 而 `undefined === item.type` 永远为假 —— 于是对应的那类动态从推送里静默消失，
 * 日志上一个字都没有。这个测试是唯一能拦住它的东西。
 *
 * 读取清单不手写，直接扫源码得出 —— 手写清单迟早和代码脱节，而这个测试存在的
 * 意义就是拦住脱节。
 */

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')
const sourceRoot = join(repoRoot, 'src')

/** 递归列出 `src` 下的 .ts/.tsx。不用 readdirSync 的 recursive 选项，那个在旧 Node 上没有。 */
const listSourceFiles = (directory: string): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry)
    if (statSync(full).isDirectory()) {
      found.push(...listSourceFiles(full))
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      found.push(full)
    }
  }
  return found
}

/**
 * 扫出 `<枚举>.<成员>` 形式的读取点。
 *
 * 只认全大写成员名：`DynamicType` 这类标识符本身也会出现在 import、类型标注和
 * 注释里（`Record<string, string>`、`@param {DynamicType}`），而真正的取值一定是
 * 大写下划线的常量名。
 */
const ENUM_READ_PATTERN = /\b(DynamicType|MajorType|AdditionalType)\.([A-Z][A-Z0-9_]*)\b/g

interface EnumRead {
  enumName: string
  member: string
  file: string
}

const collectEnumReads = (files: string[]): EnumRead[] => {
  const reads: EnumRead[] = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(ENUM_READ_PATTERN)) {
      reads.push({
        enumName: match[1] as string,
        member: match[2] as string,
        file: relative(repoRoot, file).replace(/\\/g, '/')
      })
    }
  }
  return reads
}

const sourceFiles = listSourceFiles(sourceRoot)
const enumReads = collectEnumReads(sourceFiles)

/**
 * 真包，直接 require，不经过被测代码自己的加载器。
 *
 * 用被测代码的 `loadAmagiRuntime()` 会毁掉这个测试：amagi 缺失时它返回兜底副本，
 * 「副本 == 副本」永远成立。这里拿不到真包就让测试直接失败 —— amagi 是
 * dependencies 里的运行时依赖，装不上本身就是要修的事。
 *
 * 裸 `require('@ikenxuan/amagi')` 在 vitest 里解析到 amagi 的开发入口
 * `src/index.ts`（发布包里没有这个文件），所以照 `bilibili.ts` 的路子，
 * 从稳定导出的 `axios` 子路径反推 CJS 产物。
 */
const require = createRequire(import.meta.url)
const loadUpstreamAmagi = (): Record<string, Record<string, string> | undefined> => {
  const axiosEntry = require.resolve('@ikenxuan/amagi/axios')
  return require(resolve(axiosEntry, '../../default/index.cjs')) as Record<string, Record<string, string> | undefined>
}
const amagi = loadUpstreamAmagi()

/** 真包里某个枚举的成员表，枚举本身缺失时给出可读的失败信息 */
const upstreamEnum = (enumName: string): Record<string, string> => {
  const table = amagi[enumName]
  expect(table, `@ikenxuan/amagi 没有导出 ${enumName}`).toBeTypeOf('object')
  return table as Record<string, string>
}

describe('全仓库读到的 amagi 枚举成员都真实存在', () => {
  it('扫到了枚举读取点', () => {
    // 正则失效时上面那些遍历会退化成空循环、静默全绿，所以先钉住扫描本身有效
    expect(enumReads.length).toBeGreaterThan(0)
    expect(new Set(enumReads.map(read => read.enumName))).toEqual(
      new Set(['DynamicType', 'MajorType', 'AdditionalType'])
    )
  })

  it('每个成员在真包里都有非空字符串取值', () => {
    for (const { enumName, member, file } of enumReads) {
      const upstream = upstreamEnum(enumName)
      expect(
        upstream[member],
        `${file} 读了 ${enumName}.${member}，真包里没有这一项（上游改名了）`
      ).toBeTypeOf('string')
      expect(upstream[member]).not.toBe('')
    }
  })
})

describe('B8E 真实包类型与 CommonJS 加载', () => {
  it('包派生类型相等，错误成员、参数和返回值必须产生类型诊断', () => {
    const filename = join(repoRoot, 'tests/contracts/b8e-type-probe.ts')
    const lines = [
      "import type { getWbiSign, genParams } from '../../src/module/platform/bilibili/gen-params'",
      "import type { AmagiClient, AmagiEnumRuntime } from '../../src/module/utils/amagi/amagi-client'",
      "import type { ResolvedProxy } from '../../src/types/config'",
      "type Package = typeof import('@ikenxuan/amagi')",
      'type Equal<Left, Right> = (<Value>() => Value extends Left ? 1 : 2) extends (<Value>() => Value extends Right ? 1 : 2) ? true : false',
      'type Assert<Value extends true> = Value',
      "type Enums = Assert<Equal<AmagiEnumRuntime, Pick<Package, 'bilibiliApiUrls' | 'DynamicType' | 'MajorType' | 'AdditionalType'>>>",
      "type Sign = Assert<Equal<ReturnType<typeof getWbiSign>, Package['wbi_sign']>>",
      'type PublicParams = Assert<Equal<Parameters<typeof genParams>, [apiURL: string]>>',
      'type PublicResult = Assert<Equal<ReturnType<typeof genParams>, Promise<string>>>',
      "type Client = Assert<Equal<AmagiClient, ReturnType<Package['createClient']>>>",
      'declare const enums: AmagiEnumRuntime',
      'declare const sign: ReturnType<typeof getWbiSign>',
      'declare const params: typeof genParams',
      'declare const proxy: ResolvedProxy',
      "declare const axios: (typeof import('@ikenxuan/amagi/axios'))['default']",
      'axios.defaults.proxy = proxy',
      "const signed: Promise<string> = sign(new URL('https://example.invalid/'), '')",
      "const stream: string = enums.bilibiliApiUrls.getBangumiStream({ cid: 1, ep_id: '2' })",
      "type LegacyReturn = Assert<Equal<ReturnType<AmagiEnumRuntime['bilibiliApiUrls']['getBangumiStream']>, string>>",
      "type LegacyParams = Assert<Equal<Parameters<AmagiEnumRuntime['bilibiliApiUrls']['getBangumiStream']>[0], Parameters<Package['bilibiliApiUrls']['getBangumiStream']>[0]>>",
      'declare const client: AmagiClient',
      "type CommandTransReturn = Assert<Equal<ReturnType<AmagiClient['douyin']['apiUrls']['getCommandTrans']>, string>>",
      "const commandTrans: string = client.douyin.apiUrls.getCommandTrans({ command: 'SampleShareCode123', clipboard_timestamp: 1234567890000 })"
    ]
    const invalid = [
      { source: 'enums.DynamicType.B8E_MISSING', code: 2339 },
      { source: 'enums.MajorType.B8E_MISSING', code: 2339 },
      { source: 'enums.AdditionalType.B8E_MISSING', code: 2339 },
      { source: "sign(123, '')", code: 2345 },
      { source: "const badSign: Promise<number> = sign('https://example.invalid/', '')", code: 2322 },
      { source: "params(new URL('https://example.invalid/'))", code: 2345 },
      { source: "enums.bilibiliApiUrls.getBangumiStream({ cid: '1', ep_id: '2' })", code: 2322 },
      { source: 'enums.bilibiliApiUrls.getBangumiStream({ cid: 1, ep_id: 2 })', code: 2322 },
      { source: "const badStream: number = enums.bilibiliApiUrls.getBangumiStream({ cid: 1, ep_id: '2' })", code: 2322 },
      { source: 'axios.defaults.proxy = 1', code: 2322 },
      { source: 'client.bilibili.fetcher.B8E_MISSING', code: 2339 },
      { source: "const badCommandTrans: Promise<string> = client.douyin.apiUrls.getCommandTrans({ command: 'SampleShareCode123', clipboard_timestamp: 1234567890000 })", code: 2322 }
    ]
    const source = [...lines, ...invalid.map(sample => sample.source)].join('\n')
    const config = ts.readConfigFile(join(repoRoot, 'tests', 'tsconfig.json'), ts.sys.readFile)
    expect(config.error).toBeUndefined()
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, join(repoRoot, 'tests'))
    expect(parsed.errors).toEqual([])
    const options = { ...parsed.options, noEmit: true, incremental: false, noUnusedLocals: false, noUnusedParameters: false }
    const host = ts.createCompilerHost(options)
    const readSource = host.getSourceFile.bind(host)
    host.getSourceFile = (path, languageVersion, onError, shouldCreateNewSourceFile) =>
      resolve(path) === filename
        ? ts.createSourceFile(filename, source, languageVersion, true)
        : readSource(path, languageVersion, onError, shouldCreateNewSourceFile)
    const program = ts.createProgram([filename], options, host)
    const diagnostics = ts.getPreEmitDiagnostics(program)
    const actual = diagnostics.map(diagnostic => ({
      file: diagnostic.file ? relative(repoRoot, diagnostic.file.fileName).replaceAll('\\', '/') : '',
      line: diagnostic.file && diagnostic.start !== undefined ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1 : 0,
      code: diagnostic.code
    }))
    expect(actual, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: path => path,
      getCurrentDirectory: () => repoRoot,
      getNewLine: () => '\n'
    })).toEqual(invalid.map((sample, index) => ({
      file: 'tests/contracts/b8e-type-probe.ts', line: lines.length + index + 1, code: sample.code
    })))
  }, 60_000)

  it.each(['root', 'fallback', 'axios'])('%s 的真实 require 形状保持', entry => {
    const source = `
      const assert = require('node:assert/strict')
      const { resolve } = require('node:path')
      if (${JSON.stringify(entry)} === 'axios') {
        const axios = require('@ikenxuan/amagi/axios')
        assert.ok(axios.defaults)
        const previous = axios.defaults.proxy
        try {
          axios.defaults.proxy = false
          assert.equal(axios.defaults.proxy, false)
          const proxy = { host: '127.0.0.1', port: 7890, protocol: 'http' }
          axios.defaults.proxy = proxy
          assert.equal(axios.defaults.proxy, proxy)
        } finally {
          axios.defaults.proxy = previous
        }
      } else {
        const amagi = ${entry === 'fallback' ? "require(resolve(require.resolve('@ikenxuan/amagi/axios'), '../../default/index.cjs'))" : "require('@ikenxuan/amagi')"}
        for (const key of ['createClient', 'wbi_sign', 'createBilibiliRoutes', 'createDouyinRoutes', 'createKuaishouRoutes', 'createXiaohongshuRoutes']) {
          assert.equal(typeof amagi[key], 'function', key)
        }
        for (const key of ['DynamicType', 'MajorType', 'AdditionalType']) assert.equal(typeof amagi[key], 'object', key)
        assert.equal(typeof amagi.bilibiliApiUrls.getBangumiStream, 'function')
        if (${JSON.stringify(entry)} === 'root') {
          const client = amagi.createClient({
            cookies: { bilibili: '', douyin: '', kuaishou: '', xiaohongshu: '' }
          })
          for (const platform of ['bilibili', 'douyin', 'kuaishou', 'xiaohongshu']) {
            assert.ok(client[platform].fetcher, platform)
          }
          for (const method of ['parseWork', 'fetchWorkComments', 'fetchCommentReplies', 'fetchShortUrl']) {
            assert.equal(typeof client.douyin.fetcher[method], 'function', method)
          }
          for (const factory of ['createBilibiliRoutes', 'createDouyinRoutes', 'createKuaishouRoutes', 'createXiaohongshuRoutes']) {
            const router = amagi[factory]('')
            assert.equal(typeof router, 'function', factory)
            assert.equal(typeof router.handle, 'function', factory)
          }
          assert.equal(typeof client.douyin.apiUrls.getCommandTrans, 'function')
          const commandTrans = client.douyin.apiUrls.getCommandTrans({
            command: 'SampleShareCode123',
            clipboard_timestamp: 1234567890000
          })
          assert.equal(typeof commandTrans, 'string')
          const url = new URL(commandTrans)
          assert.equal(url.protocol, 'https:')
          assert.equal(url.host, 'aweme.snssdk.com')
          assert.equal(url.pathname, '/aweme/v2/platform/share/command/trans/')
          assert.equal(url.searchParams.get('command'), 'SampleShareCode123')
          assert.equal(url.searchParams.get('clipboard_timestamp'), '1234567890000')
          assert.equal(url.searchParams.get('support_type'), '16')
          assert.equal(url.searchParams.get('patterns'), '["email","datetime"]')
          assert.equal(url.searchParams.has('start_from'), true)
          assert.equal(url.searchParams.get('start_from'), '')
          assert.equal(url.searchParams.has('a_bogus'), false)
          assert.equal(url.searchParams.has('msToken'), false)
          assert.equal(url.searchParams.has('verifyFp'), false)
        }
      }
      process.stdout.write('B8E ${entry} OK')
    `
    const child = spawnSync(process.execPath, ['--input-type=commonjs', '-e', source], {
      cwd: repoRoot,
      env: { ...process.env, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 15_000
    })
    expect(child.error).toBeUndefined()
    expect(child.signal).toBeNull()
    expect(child.status, child.stderr).toBe(0)
    expect(child.stdout).toContain(`B8E ${entry} OK`)
  })
})
