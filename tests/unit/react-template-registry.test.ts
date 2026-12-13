import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, test, vi } from 'vitest'

import type { RuntimeReportData } from '../../ktr/template/other/runtime/components/types'

const state = vi.hoisted(() => ({
  failStandaloneLookup: true
}))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    existsSync: (value: Parameters<typeof actual.existsSync>[0]): boolean => {
      const normalized = String(value).replaceAll('\\', '/')
      if (state.failStandaloneLookup && normalized.endsWith('/lib/react-template/index.mjs')) {
        state.failStandaloneLookup = false
        return false
      }
      return actual.existsSync(value)
    }
  }
})

/*
  标注成 RuntimeReportData 而不是让它自由推断：renderReactTemplate 的 data 形参是
  `unknown`，所以这份 fixture 和模板契约之间原本没有任何编译期联系 —— 契约加字段时
  这里不会红，只会在这个用例真的去渲染时炸成运行期 TypeError（`parse` 那次就是这样，
  报错还落在 registry.ts 的 throw 行上，看不出是 fixture 缺字段）。
  标上类型后，契约变动当场在 typecheck:test 里失败。
*/
const runtimeData: RuntimeReportData = {
  snapshotAt: '2026-08-19T00:00:00.000Z',
  identity: {
    pluginName: 'kkkkkk-10086',
    pluginVersion: '2.36.0',
    karinVersion: '4.0.0',
    releaseType: 'Stable',
    requiredNodeVersion: '>=22',
    requiredKarinVersion: '>=4'
  },
  build: { state: 'matched', version: '2.36.0', buildTime: 'now', shortCommitHash: 'local' },
  configHealth: { degraded: false, files: [] },
  runtime: {
    nodeVersion: 'v22.18.0',
    nodeEnv: 'test',
    os: 'Windows',
    platform: 'win32',
    arch: 'x64',
    timezone: 'Asia/Shanghai',
    container: false,
    systemUptime: '1h',
    processUptime: '1m'
  },
  adapter: {
    name: 'TestAdapter',
    version: '1.0.0',
    platform: 'test',
    protocol: 'test',
    standard: 'test',
    communication: 'test',
    connectedFor: '1m'
  },
  renderer: { scale: '100%', timeout: '60s', multiPage: true },
  resources: {
    cpuModel: 'Test CPU',
    cpuCores: 8,
    totalMemory: '16 GB',
    usedMemory: '4 GB',
    memoryUsagePercent: '25%',
    processRss: '100 MB',
    heapUsed: '50 MB'
  },
  // 形状照抄 collectRuntimeReport() 的输出（src/module/utils/diagnostics/runtime-report.ts）。
  // 这个用例只验「构建产物缺失后能重试加载」，但模板会真的读这些字段，
  // 少一层就是渲染期 TypeError，而不是断言失败——所以这里必须给全。
  concurrency: {
    cache: {
      enabled: true,
      sampled: true,
      hitRate: '78.4%',
      hits: 132,
      coalesced: 47,
      misses: 49,
      entries: 63,
      capacity: 128,
      negativeEntries: 2,
      inflight: 1,
      tiers: [
        { label: '准静态接口', hitRate: '96.2%', detail: '命中 48 · 合并 2 · 未命中 2 · 缓存 4 条' }
      ]
    },
    download: {
      limit: 8,
      buckets: [{ label: '抖音', running: 3, queued: 0 }]
    },
    cdn: {
      resources: 2,
      hosts: 2,
      probedHosts: 1,
      penalized: [{ host: 'upos-sz-mirror08c.bilivideo.com', failures: 1, reason: '持续低速', remaining: '4.2分钟' }],
      probes: [{ host: 'upos-sz-mirrorcos.bilivideo.com', speed: '8.4MB/s', ttfb: '96ms', ok: true }]
    },
    parse: {
      available: true,
      concurrency: 2,
      running: 1,
      queued: 0,
      pending: 1
    }
  },
  releaseNotes: { markdown: 'Build works.', available: true }
}

const context = {
  scale: 1,
  theme: { mode: 'light' as const },
  version: {
    plugin: 'yunzai-plugin',
    // 照抄 Render.ts 真正注入的那份：页脚显示名是写死的 `kkk`，不是安装目录名
    pluginName: 'kkk',
    pluginVersion: '2.36.0',
    releaseType: 'Stable' as const,
    poweredBy: 'Yunzai',
    frameworkVersion: '4.0.0',
    hasUpdate: false
  }
}

const pathExists = async (path: string): Promise<boolean> => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

test('V1/V2：同进程原生 ESM 按每代首次渲染的 mtime 加载模板', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kkk-template-generation-'))
  const project = fileURLToPath(new URL('../../', import.meta.url))
  const failStandaloneLookup = state.failStandaloneLookup
  const script = String.raw`
    import assert from 'node:assert/strict'
    import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
    import { registerHooks, stripTypeScriptTypes } from 'node:module'
    import { dirname, join } from 'node:path'
    import { pathToFileURL } from 'node:url'

    const [root, project] = process.argv.slice(1)
    const tempPath = join(root, 'temp')
    const outputRoot = join(tempPath, 'html')
    const bundlePath = join(root, 'lib', 'react-template', 'index.mjs')
    const sourcePath = join(root, 'ktr', 'template', 'other', 'runtime', 'index.tsx')
    const codeURL = pathToFileURL(join(root, 'lib') + '/').href
    const registryURL = new URL('module/utils/react-template/registry.js', codeURL).href
    const bundleURL = pathToFileURL(bundlePath).href
    const bundlePathname = new URL(bundleURL).pathname
    const fsProbeURL = pathToFileURL(join(root, 'registry-fs-probe.mjs')).href
    const ioProbeURL = pathToFileURL(join(root, 'registry-io-probe.mjs')).href
    const versionOne = Date.UTC(2026, 0, 1)
    const versionTwo = Date.UTC(2026, 0, 3)
    const expectedOneURL = bundleURL + '?v=' + versionOne
    const expectedTwoURL = bundleURL + '?v=' + versionTwo
    process.env.NODE_ENV = 'production'
    delete process.env.KKK_TEMPLATE_CAPTURE
    const probe = { statCalls: 0, pendingIO: new Set(), warnings: [], failError: undefined }
    globalThis.registryProbe = probe
    const renders = []
    let nextWorkspaceId = 0
    const workspaces = []
    const cleanupCalls = []
    const releaseCalls = []
    let failRelease = false
    const manager = {
      createWorkspace: async kind => {
        const path = join(outputRoot, kind + '-' + nextWorkspaceId++)
        mkdirSync(path, { recursive: true })
        const cleanup = async () => {
          cleanupCalls.push(path)
          if (kind === 'debug') {
            releaseCalls.push({ kind, retainMs: 24 * 60 * 60 * 1000, path })
            return
          }
          rmSync(path, { recursive: true, force: true })
        }
        const release = async retainMs => {
          releaseCalls.push({ kind, retainMs, path })
          if (failRelease) throw new Error('release failed')
        }
        const workspace = { kind, path, cleanup, release }
        workspaces.push(workspace)
        return workspace
      }
    }
    const stubs = new Map([
      ['dir.js', 'export const PluginPath=' + JSON.stringify(root) + ';export const TempPath=' + JSON.stringify(tempPath)],
      ['module/utils/primitives/logger.js', 'export const kkkLogger={warn(...args){globalThis.registryProbe.warnings.push(args)},debug(){}}'],
      ['module/utils/render/template-fonts.js', 'export const templateFonts=Object.assign([],{missing:[]})']
    ])
    const mapping = registerHooks({
      resolve(specifier, context, next) {
        const registryImport = context.parentURL?.split('?')[0] === registryURL
        if (registryImport && specifier === 'node:fs') return { url: fsProbeURL, shortCircuit: true }
        if (registryImport && specifier === 'node:fs/promises') return { url: ioProbeURL, shortCircuit: true }
        if (specifier.startsWith('@/')) return { url: new URL(specifier.slice(2) + '.js', codeURL).href, shortCircuit: true }
        if (specifier.startsWith('.') || specifier.startsWith('file:')) {
          const url = new URL(specifier, context.parentURL)
          if (url.href.startsWith(codeURL) && url.pathname !== bundlePathname) {
            if (!url.pathname.endsWith('.js')) url.pathname += '.js'
            return { url: url.href, shortCircuit: true }
          }
        }
        return next(specifier, context)
      },
      load(url, context, next) {
        if (url === fsProbeURL) return {
          format: 'module',
          shortCircuit: true,
          source: [
            'export { existsSync } from "node:fs"',
            'import { statSync as realStatSync } from "node:fs"',
            'export const statSync = (...args) => {',
            '  if (args[0] === ' + JSON.stringify(bundlePath) + ') globalThis.registryProbe.statCalls++',
            '  return realStatSync(...args)',
            '}'
          ].join('\n')
        }
        if (url === ioProbeURL) return {
          format: 'module',
          shortCircuit: true,
          source: [
            'import * as fs from "node:fs/promises"',
            'const track = promise => {',
            '  const pending = globalThis.registryProbe.pendingIO',
            '  pending.add(promise)',
            '  promise.then(() => pending.delete(promise), () => pending.delete(promise))',
            '  return promise',
            '}',
            ...['lstat', 'mkdir', 'mkdtemp', 'readdir', 'rm'].map(name =>
              'export const ' + name + ' = (...args) => track(fs.' + name + '(...args))')
          ].join('\n')
        }
        if (url.startsWith(codeURL) && new URL(url).pathname !== bundlePathname) {
          const relative = new URL(url).pathname.slice(new URL(codeURL).pathname.length)
          if (stubs.has(relative)) return { format: 'module', shortCircuit: true, source: stubs.get(relative) }
          const source = readFileSync(join(project, 'src', relative.replace(/\.js$/, '.ts')), 'utf8')
          return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(source) }
        }
        return next(url, context)
      }
    })
    const bundleSource = version => [
      'import { mkdir, writeFile } from "node:fs/promises"',
      'import { dirname, join } from "node:path"',
      'export const createTemplateRenderer = ({ outputDir, captureDir }) => async (route, data) => {',
      '  if (data.failSSR) throw globalThis.registryProbe.failError',
      '  const htmlPath = join(outputDir, "index.html")',
      '  await writeFile(htmlPath, "<html><body>" + JSON.stringify({version:' + JSON.stringify(version) + ',url:import.meta.url,label:data.label,...(captureDir ? {captureDir} : {})}) + "</body></html>")',
      '  if (captureDir) {',
      '    const jsonPath = join(captureDir, route, "data", "captured.json")',
      '    await mkdir(dirname(jsonPath), { recursive: true })',
      '    if (data.failCapture) throw globalThis.registryProbe.failError',
      '    await writeFile(jsonPath, JSON.stringify(data))',
      '  }',
      '  if (data.failResult) return { success: false, htmlPath: "", error: "render rejected" }',
      '  return { success: true, htmlPath }',
      '}'
    ].join('\n')
    const render = async (registry, label, version, url, statCalls, extra = {}) => {
      const pending = registry.renderReactTemplate('other/runtime', { label, ...extra }, ${JSON.stringify(context)}, manager)
      renders.push(pending)
      const result = await pending
      const workspace = workspaces.at(-1)
      assert.equal(workspace?.kind, process.env.KKK_TEMPLATE_CAPTURE === '1' ? 'debug' : 'render', label + ': workspace kind')
      assert.equal(dirname(result.htmlPath), workspace?.path, label + ': workspace path')
      assert.equal(existsSync(result.htmlPath), true, label)
      const captureDir = process.env.KKK_TEMPLATE_CAPTURE === '1' || process.env.NODE_ENV === 'development'
        ? join(workspace.path, 'capture')
        : undefined
      assert.equal(readFileSync(result.htmlPath, 'utf8'), '<html><body>' + JSON.stringify({ version, url, label, ...(captureDir ? { captureDir } : {}) }) + '</body></html>', label)
      assert.equal(probe.statCalls, statCalls, label + ': registry stat 次数')
      return result
    }

    try {
      mkdirSync(dirname(bundlePath), { recursive: true })
      mkdirSync(dirname(sourcePath), { recursive: true })
      writeFileSync(sourcePath, 'export const version = "A"\n')
      writeFileSync(bundlePath, bundleSource('A'))
      utimesSync(bundlePath, versionOne / 1000, versionOne / 1000)
      assert.equal(statSync(bundlePath).mtimeMs, versionOne)

      const generationOne = await import(registryURL + '?kkk=1')
      assert.equal(probe.statCalls, 0)
      const first = await render(generationOne, '代一首次', 'A', expectedOneURL, 1)
      const second = await render(generationOne, '代一再次', 'A', expectedOneURL, 1)
      assert.notEqual(first.htmlPath, second.htmlPath)
      assert.notEqual(readFileSync(first.htmlPath, 'utf8'), readFileSync(second.htmlPath, 'utf8'))

      writeFileSync(sourcePath, 'export const version = "B"\n')
      assert.equal(statSync(bundlePath).mtimeMs, versionOne)
      await render(generationOne, '只改模板源', 'A', expectedOneURL, 1)

      writeFileSync(bundlePath, bundleSource('B'))
      utimesSync(bundlePath, versionOne / 1000, versionOne / 1000)
      assert.equal(statSync(bundlePath).mtimeMs, versionOne)
      const generationTwo = await import(registryURL + '?kkk=2')
      assert.equal(probe.statCalls, 1)
      await render(generationTwo, '代二同 mtime 仍命中 A', 'A', expectedOneURL, 2)

      utimesSync(bundlePath, versionTwo / 1000, versionTwo / 1000)
      assert.equal(statSync(bundlePath).mtimeMs, versionTwo)
      assert.notEqual(versionTwo, versionOne)
      await render(generationTwo, '代二不重读 mtime', 'A', expectedOneURL, 2)

      const generationThree = await import(registryURL + '?kkk=3')
      assert.equal(probe.statCalls, 2)
      await render(generationThree, '代三首次才加载 B', 'B', expectedTwoURL, 3)

      process.env.NODE_ENV = 'development'
      const development = await render(generationThree, '开发模式捕获隔离到工作区', 'B', expectedTwoURL, 3)
      const developmentWorkspace = workspaces.at(-1)
      const developmentJson = join(developmentWorkspace.path, 'capture', 'other', 'runtime', 'data', 'captured.json')
      assert.equal(existsSync(developmentJson), true)
      await development.cleanup()
      assert.equal(existsSync(developmentJson), false)

      process.env.NODE_ENV = 'production'
      process.env.KKK_TEMPLATE_CAPTURE = '1'
      const capture = await render(generationThree, '显式捕获使用 debug 工作区', 'B', expectedTwoURL, 3)
      const captureWorkspace = workspaces.at(-1)
      const captureJson = join(captureWorkspace.path, 'capture', 'other', 'runtime', 'data', 'captured.json')
      assert.equal(existsSync(captureJson), true)
      await capture.cleanup()
      assert.equal(existsSync(capture.htmlPath), true)
      assert.equal(existsSync(captureJson), true)
      assert.deepEqual(releaseCalls.at(-1), { kind: 'debug', retainMs: 24 * 60 * 60 * 1000, path: captureWorkspace.path })

      const parkedBundlePath = bundlePath + '.parked'
      renameSync(bundlePath, parkedBundlePath)
      try {
        const loadFailureRegistry = await import(registryURL + '?kkk=load-failure')
        const cleanupCount = cleanupCalls.length
        let loadError
        try {
          await loadFailureRegistry.renderReactTemplate('other/runtime', {}, ${JSON.stringify(context)}, manager)
        } catch (error) {
          loadError = error
        }
        assert.match(loadError?.message ?? '', /React standalone/)
        const failedLoadWorkspace = workspaces.at(-1)
        assert.deepEqual(releaseCalls.at(-1), { kind: 'debug', retainMs: 0, path: failedLoadWorkspace.path })
        assert.equal(cleanupCalls.length, cleanupCount)
      } finally {
        renameSync(parkedBundlePath, bundlePath)
      }

      const ssrError = new Error('SSR failed')
      probe.failError = ssrError
      const cleanupCount = cleanupCalls.length
      let ssrFailure
      try {
        await generationThree.renderReactTemplate('other/runtime', { failSSR: true }, ${JSON.stringify(context)}, manager)
      } catch (error) {
        ssrFailure = error
      }
      assert.equal(ssrFailure, ssrError)
      const failedSsrWorkspace = workspaces.at(-1)
      assert.deepEqual(releaseCalls.at(-1), { kind: 'debug', retainMs: 0, path: failedSsrWorkspace.path })
      assert.equal(cleanupCalls.length, cleanupCount)

      const releaseOriginalError = new Error('SSR remains original when release fails')
      probe.failError = releaseOriginalError
      failRelease = true
      let releaseFailure
      try {
        await generationThree.renderReactTemplate('other/runtime', { failSSR: true }, ${JSON.stringify(context)}, manager)
      } catch (error) {
        releaseFailure = error
      } finally {
        failRelease = false
      }
      assert.equal(releaseFailure, releaseOriginalError)
      assert.equal(probe.warnings.length, 1)
      rmSync(workspaces.at(-1).path, { recursive: true, force: true })

      const captureWriteError = new Error('capture JSON write failed')
      probe.failError = captureWriteError
      let captureWriteFailure
      try {
        await generationThree.renderReactTemplate('other/runtime', { failCapture: true }, ${JSON.stringify(context)}, manager)
      } catch (error) {
        captureWriteFailure = error
      }
      assert.equal(captureWriteFailure, captureWriteError)
      const failedCaptureWorkspace = workspaces.at(-1)
      assert.deepEqual(releaseCalls.at(-1), { kind: 'debug', retainMs: 0, path: failedCaptureWorkspace.path })
      assert.equal(existsSync(join(failedCaptureWorkspace.path, 'index.html')), true)
      assert.equal(existsSync(join(failedCaptureWorkspace.path, 'capture', 'other', 'runtime', 'data', 'captured.json')), false)

      let unsuccessfulResult
      try {
        await generationThree.renderReactTemplate('other/runtime', { failResult: true }, ${JSON.stringify(context)}, manager)
      } catch (error) {
        unsuccessfulResult = error
      }
      assert.match(unsuccessfulResult?.message ?? '', /render rejected/)
      assert.equal(releaseCalls.at(-1).retainMs, 0)

      delete process.env.KKK_TEMPLATE_CAPTURE
      process.env.NODE_ENV = 'production'
      const results = await Promise.all(renders)
      assert.equal(new Set(results.map(result => result.htmlPath)).size, results.length)
    } finally {
      try {
        const settled = await Promise.allSettled(renders)
        const cleanups = await Promise.allSettled(settled.map(async result => {
          if (result.status !== 'fulfilled') return
          assert.equal(dirname(dirname(result.value.htmlPath)), outputRoot)
          await result.value.cleanup()
          const workspace = workspaces.find(item => item.path === dirname(result.value.htmlPath))
          assert.equal(existsSync(result.value.htmlPath), workspace?.kind === 'debug')
        }))
        while (probe.pendingIO.size > 0) await Promise.allSettled([...probe.pendingIO])
        for (const cleanup of cleanups) {
          if (cleanup.status === 'rejected') throw cleanup.reason
        }
      } finally {
        mapping.deregister()
        delete globalThis.registryProbe
      }
    }
    process.stdout.write('V1/V2 native ESM passed\n')
  `
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module', '--eval', script, root, project
    ], { cwd: root, timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true })
    expect(stdout).toContain('V1/V2 native ESM passed')
  } finally {
    const cleanupRoot = resolve(root)
    expect(dirname(cleanupRoot)).toBe(resolve(tmpdir()))
    expect(basename(cleanupRoot).startsWith('kkk-template-generation-')).toBe(true)
    await rm(cleanupRoot, { recursive: true, force: true })
    expect(state.failStandaloneLookup).toBe(failStandaloneLookup)
  }
})

test('retries standalone loading after a transient missing artifact', async () => {
  const { renderReactTemplate } = await import('../../src/module/utils/react-template/registry')
  const { CacheManager, createCacheLifecycle } = await import('../../src/module/utils/cache/workspace')
  const root = await mkdtemp(join(tmpdir(), 'kkk-render-registry-retry-'))
  const manager = new CacheManager({
    htmlRoot: join(root, 'html'),
    mediaRoot: join(root, 'media'),
    lifecycle: createCacheLifecycle(),
    generation: 1,
    policy: { minAgeMs: 0 }
  })

  try {
    await expect(renderReactTemplate('other/runtime', runtimeData, context, manager)).rejects.toThrow('React standalone')

    const result = await renderReactTemplate('other/runtime', runtimeData, context, manager)
    expect(await pathExists(result.htmlPath)).toBe(true)

    await result.cleanup()
    expect(await pathExists(result.htmlPath)).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('isolates concurrent same-route renders across pending CacheManager sweeps and interleaved cleanups', async () => {
  state.failStandaloneLookup = false
  const { renderReactTemplate } = await import('../../src/module/utils/react-template/registry')
  const { CacheManager, createCacheLifecycle } = await import('../../src/module/utils/cache/workspace')
  const root = await mkdtemp(join(tmpdir(), 'kkk-render-registry-concurrent-'))
  const manager = new CacheManager({
    htmlRoot: join(root, 'html'),
    mediaRoot: join(root, 'media'),
    lifecycle: createCacheLifecycle(),
    generation: 1,
    policy: { minAgeMs: 0 }
  })
  const makeDeferred = () => {
    let resolveDeferred!: () => void
    const promise = new Promise<void>(resolve => { resolveDeferred = resolve })
    return { promise, resolve: resolveDeferred }
  }
  const bothAllocated = makeDeferred()
  const gates = [makeDeferred(), makeDeferred()]
  const allocatedDirs: Array<string | undefined> = [undefined, undefined]
  let callSeq = 0
  const gatedManager = {
    createWorkspace: async (kind: 'render' | 'debug') => {
      // 同步按调用次序绑定 gate，避免两个并发 createWorkspace 完成倒序导致 gates[0] 解锁 second 而死锁
      const index = callSeq++
      const workspace = await manager.createWorkspace(kind)
      allocatedDirs[index] = workspace.path
      if (allocatedDirs[0] && allocatedDirs[1]) bothAllocated.resolve()
      await gates[index]!.promise
      return workspace
    }
  }

  try {
    const firstData: RuntimeReportData = { ...runtimeData, snapshotAt: '2026-08-19T00:00:01.000Z' }
    const secondData: RuntimeReportData = { ...runtimeData, snapshotAt: '2026-08-19T00:00:02.000Z' }
    const pendingFirst = renderReactTemplate('other/runtime', firstData, context, gatedManager)
    const pendingSecond = renderReactTemplate('other/runtime', secondData, context, gatedManager)

    await bothAllocated.promise
    expect(allocatedDirs).toHaveLength(2)
    expect(allocatedDirs[0]).not.toBe(allocatedDirs[1])
    await manager.sweep()
    expect(await pathExists(allocatedDirs[0]!)).toBe(true)
    expect(await pathExists(allocatedDirs[1]!)).toBe(true)

    gates[0]!.resolve()
    const first = await pendingFirst
    await manager.sweep()
    expect(await pathExists(first.htmlPath)).toBe(true)
    expect(await pathExists(allocatedDirs[1]!)).toBe(true)

    gates[1]!.resolve()
    const second = await pendingSecond
    expect(dirname(first.htmlPath)).not.toBe(dirname(second.htmlPath))

    await manager.sweep()
    expect(await pathExists(first.htmlPath)).toBe(true)
    expect(await pathExists(second.htmlPath)).toBe(true)

    await first.cleanup()
    expect(await pathExists(dirname(first.htmlPath))).toBe(false)
    expect(await pathExists(second.htmlPath)).toBe(true)
    expect(await readFile(second.htmlPath, 'utf8')).toContain('2026-08-19T00:00:02.000Z')

    await manager.sweep()
    expect(await pathExists(second.htmlPath)).toBe(true)

    await second.cleanup()
    expect(await pathExists(dirname(second.htmlPath))).toBe(false)
  } finally {
    gates[0]!.resolve()
    gates[1]!.resolve()
    await rm(root, { recursive: true, force: true })
  }
})
