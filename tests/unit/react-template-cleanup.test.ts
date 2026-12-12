/**
 * registry 的渲染目录清理：cleanup 失败后不置位、渲染失败时抛原错误、ktr 残留清扫。
 *
 * standalone 构建产物整体换成临时目录里的假模块，`PluginPath` / `TempPath` 指到同一个临时根，
 * 不依赖 `lib/react-template/index.mjs`，也不碰宿主真实的 temp/html。
 */
import fs from 'node:fs'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const paths = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const base = join(tmpdir(), `kkk-react-template-cleanup-${process.pid}-${Date.now()}`)
  return { base, plugin: join(base, 'plugin'), temp: join(base, 'temp'), html: join(base, 'temp', 'html') }
})

const rmMock = vi.hoisted(() => vi.fn())
const readdirMock = vi.hoisted(() => vi.fn())
const cacheOpenMock = vi.hoisted(() => vi.fn())
const cacheUnlinkMock = vi.hoisted(() => vi.fn())

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  rm: rmMock,
  readdir: readdirMock,
  open: cacheOpenMock,
  unlink: cacheUnlinkMock
}))

vi.mock('../../src/dir', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/dir')>(),
  PluginPath: paths.plugin,
  TempPath: paths.temp
}))

vi.mock('../../src/module/utils/render/template-fonts', () => ({
  templateFonts: Object.assign([], { missing: [] })
}))

globalThis.logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

type FakeRender = (options: { outputDir: string, captureDir?: string }) => { success: boolean, htmlPath: string, error?: string }
const fakeRender = vi.hoisted(() => ({ current: undefined as FakeRender | undefined }))
Object.assign(globalThis, { __kkkFakeRender: (options: { outputDir: string, captureDir?: string }) => fakeRender.current!(options) })

const FAKE_STANDALONE = [
  'export const createTemplateRenderer = options => async () => globalThis.__kkkFakeRender(options)',
  ''
].join('\n')

const { renderReactTemplate, sweepStaleRenderDirs } = await import('../../src/module/utils/react-template/registry')
const { CacheManager, createCacheLifecycle } = await import('../../src/module/utils/cache/workspace')
const { rm: realRm, readdir: realReaddir, open: realOpen, unlink: realUnlink } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let manager: InstanceType<typeof CacheManager>
let lifecycle: ReturnType<typeof createCacheLifecycle>
let now = Date.now()
const cacheManager = { createWorkspace: (kind: 'render' | 'debug') => manager.createWorkspace(kind) }
const managedHtmlRoot = join(paths.base, 'cache-workspace', 'html')

const HOUR = 60 * 60 * 1000
const OLD = new Date(Date.now() - 2 * HOUR)
const context = { scale: 1, theme: { mode: 'light' as const } } as Parameters<typeof renderReactTemplate>[2]

const writeHtml: FakeRender = ({ outputDir, captureDir }) => {
  const htmlPath = join(outputDir, 'index.html')
  fs.writeFileSync(htmlPath, '<html></html>')
  if (captureDir) {
    const jsonPath = join(captureDir, 'other', 'help', 'data', 'captured.json')
    fs.mkdirSync(dirname(jsonPath), { recursive: true })
    fs.writeFileSync(jsonPath, '{"title":"captured"}')
  }
  return { success: true, htmlPath }
}

const makeStaleDir = (name: string): string => {
  const dir = join(paths.html, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.utimesSync(dir, OLD, OLD)
  return dir
}

beforeAll(() => {
  const standaloneDir = join(paths.plugin, 'lib', 'react-template')
  fs.mkdirSync(standaloneDir, { recursive: true })
  fs.writeFileSync(join(standaloneDir, 'index.mjs'), FAKE_STANDALONE)
  fs.writeFileSync(join(paths.base, '.owner-kkk-react-template-cleanup-test'), '')
})

afterAll(() => {
  fs.rmSync(paths.base, { recursive: true, force: true })
})

beforeEach(() => {
  now = Date.now()
  rmMock.mockReset().mockImplementation(realRm)
  readdirMock.mockReset().mockImplementation(realReaddir)
  cacheOpenMock.mockReset().mockImplementation(realOpen)
  cacheUnlinkMock.mockReset().mockImplementation(realUnlink)
  lifecycle = createCacheLifecycle()
  manager = new CacheManager({
    htmlRoot: managedHtmlRoot,
    mediaRoot: join(paths.base, 'cache-workspace', 'media'),
    lifecycle,
    generation: 1,
    now: () => now,
    policy: { minAgeMs: 0 }
  })
  vi.mocked(logger.warn).mockClear()
  fakeRender.current = writeHtml
})

describe('旧 TempPath/html 残留扫描', () => {
  it('只清理传统根下的超龄 ktr 目录', async () => {
    const stale = makeStaleDir('kkkkkk-10086-ktr-crashed1')

    const first = await renderReactTemplate('other/help', {}, context, cacheManager)
    expect(first.htmlPath.startsWith(managedHtmlRoot + (process.platform === 'win32' ? '\\' : '/'))).toBe(true)
    expect(fs.existsSync(stale)).toBe(true)
    expect((await sweepStaleRenderDirs(60 * 60 * 1000)).removed).toBe(1)
    expect(fs.existsSync(stale)).toBe(false)
    await first.cleanup()

    const staleAgain = makeStaleDir('kkkkkk-10086-ktr-crashed2')
    const managedStale = join(managedHtmlRoot, 'kkkkkk-10086-ktr-managed-stale')
    fs.mkdirSync(managedStale, { recursive: true })
    const second = await renderReactTemplate('other/help', {}, context, cacheManager)
    await second.cleanup()
    expect(fs.existsSync(staleAgain)).toBe(true)
    expect(fs.existsSync(managedStale)).toBe(true)
    await realRm(staleAgain, { recursive: true, force: true })
    await realRm(managedStale, { recursive: true, force: true })
  })
})

describe('cleanup', () => {
  it('显式捕获快照在默认 TTL 前保留，到期后由 sweep 回收 HTML 与 JSON', async () => {
    const previousCapture = process.env.KKK_TEMPLATE_CAPTURE
    process.env.KKK_TEMPLATE_CAPTURE = '1'

    try {
      const result = await renderReactTemplate('other/help', { title: 'captured' }, context, cacheManager)
      const outputDir = dirname(result.htmlPath)
      const captureJson = join(outputDir, 'capture', 'other', 'help', 'data', 'captured.json')
      expect(fs.existsSync(captureJson)).toBe(true)

      await result.cleanup()
      now += 24 * HOUR - 1
      await manager.sweep()
      expect(fs.existsSync(result.htmlPath)).toBe(true)
      expect(fs.existsSync(captureJson)).toBe(true)

      now += 2
      await manager.sweep()
      expect(fs.existsSync(outputDir)).toBe(false)
    } finally {
      if (previousCapture === undefined) delete process.env.KKK_TEMPLATE_CAPTURE
      else process.env.KKK_TEMPLATE_CAPTURE = previousCapture
    }
  })

  it('显式捕获快照按自定义 debugTtlMs 到期前保留，到期后由独立 manager.sweep 回收', async () => {
    const previousCapture = process.env.KKK_TEMPLATE_CAPTURE
    process.env.KKK_TEMPLATE_CAPTURE = '1'
    let customNow = now
    const customTtlMs = 13 * HOUR
    const customManager = new CacheManager({
      htmlRoot: join(paths.base, 'custom-ttl-workspace', 'html'),
      mediaRoot: join(paths.base, 'custom-ttl-workspace', 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 1,
      now: () => customNow,
      policy: { debugTtlMs: customTtlMs, minAgeMs: 0 }
    })

    try {
      const result = await renderReactTemplate('other/help', { title: 'custom-ttl' }, context, customManager)
      const outputDir = dirname(result.htmlPath)
      const captureJson = join(outputDir, 'capture', 'other', 'help', 'data', 'captured.json')
      expect(fs.existsSync(result.htmlPath)).toBe(true)
      expect(fs.existsSync(captureJson)).toBe(true)

      await result.cleanup()
      customNow += customTtlMs - 1
      await customManager.sweep()
      expect(fs.existsSync(result.htmlPath)).toBe(true)
      expect(fs.existsSync(captureJson)).toBe(true)

      customNow += 2
      await customManager.sweep()
      expect(fs.existsSync(outputDir)).toBe(false)
      expect(fs.existsSync(captureJson)).toBe(false)
    } finally {
      if (previousCapture === undefined) delete process.env.KKK_TEMPLATE_CAPTURE
      else process.env.KKK_TEMPLATE_CAPTURE = previousCapture
    }
  })

  it('非零 minAgeMs 且无容量压力下，显式捕获空目录与半成品失败在默认 24h 前经 sweep 回收', async () => {
    const previousCapture = process.env.KKK_TEMPLATE_CAPTURE
    process.env.KKK_TEMPLATE_CAPTURE = '1'
    let isolatedNow = now
    const minAgeMs = 5 * 60 * 1000
    const isolatedManager = new CacheManager({
      htmlRoot: join(paths.base, 'min-age-workspace', 'html'),
      mediaRoot: join(paths.base, 'min-age-workspace', 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 1,
      now: () => isolatedNow,
      policy: { minAgeMs, debugTtlMs: 24 * HOUR }
    })
    const createdDirs: string[] = []
    const trackedManager = {
      createWorkspace: async (kind: 'render' | 'debug') => {
        const workspace = await isolatedManager.createWorkspace(kind)
        createdDirs.push(workspace.path)
        return workspace
      }
    }

    try {
      fakeRender.current = () => { throw new Error('ssr failed before html') }
      await expect(renderReactTemplate('other/help', {}, context, trackedManager)).rejects.toThrow('ssr failed before html')
      const emptyDir = createdDirs[0]!
      expect(fs.existsSync(emptyDir)).toBe(true)
      expect(fs.existsSync(join(emptyDir, 'index.html'))).toBe(false)

      fakeRender.current = ({ outputDir, captureDir }) => {
        fs.writeFileSync(join(outputDir, 'index.html'), '<html>partial</html>')
        fs.mkdirSync(join(captureDir!, 'other', 'help', 'data'), { recursive: true })
        throw new Error('capture json write failed')
      }
      await expect(renderReactTemplate('other/help', {}, context, trackedManager)).rejects.toThrow('capture json write failed')
      const partialDir = createdDirs[1]!
      expect(fs.existsSync(join(partialDir, 'index.html'))).toBe(true)
      expect(fs.existsSync(join(partialDir, 'capture', 'other', 'help', 'data', 'captured.json'))).toBe(false)

      fakeRender.current = writeHtml
      const preserved = await renderReactTemplate('other/help', { title: 'ok' }, context, trackedManager)
      const preservedJson = join(dirname(preserved.htmlPath), 'capture', 'other', 'help', 'data', 'captured.json')
      await preserved.cleanup()

      isolatedNow += minAgeMs + 1
      await isolatedManager.sweep()
      expect(fs.existsSync(emptyDir)).toBe(false)
      expect(fs.existsSync(partialDir)).toBe(false)
      expect(fs.existsSync(preserved.htmlPath)).toBe(true)
      expect(fs.existsSync(preservedJson)).toBe(true)
    } finally {
      if (previousCapture === undefined) delete process.env.KKK_TEMPLATE_CAPTURE
      else process.env.KKK_TEMPLATE_CAPTURE = previousCapture
    }
  })

  it('目录删除失败后再次 cleanup 可回收真实工作区', async () => {
    const result = await renderReactTemplate('other/help', {}, context, cacheManager)
    const outputDir = dirname(result.htmlPath).replaceAll('\\', '/')
    let allowRemoval = false
    let failedDeletions = 0
    cacheUnlinkMock.mockImplementation(async path => {
      if (!allowRemoval && String(path).replaceAll('\\', '/').startsWith(outputDir + '/')) {
        failedDeletions++
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
      }
      return realUnlink(path)
    })

    await expect(result.cleanup()).rejects.toMatchObject({ code: 'EBUSY' })
    expect(failedDeletions).toBeGreaterThan(0)
    expect(fs.existsSync(outputDir)).toBe(true)

    allowRemoval = true
    await result.cleanup()

    expect(fs.existsSync(outputDir)).toBe(false)
  })

  it('同 PID 换代后新 manager 可接续回收删除失败的工作区', async () => {
    const result = await renderReactTemplate('other/help', {}, context, cacheManager)
    const outputDir = dirname(result.htmlPath).replaceAll('\\', '/')
    let allowRemoval = false
    cacheUnlinkMock.mockImplementation(async path => {
      if (!allowRemoval && String(path).replaceAll('\\', '/').startsWith(outputDir + '/')) {
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
      }
      return realUnlink(path)
    })

    await expect(result.cleanup()).rejects.toMatchObject({ code: 'EBUSY' })
    expect(fs.existsSync(outputDir)).toBe(true)

    allowRemoval = true
    const nextGeneration = new CacheManager({
      htmlRoot: managedHtmlRoot,
      mediaRoot: join(paths.base, 'cache-workspace', 'media'),
      lifecycle,
      generation: 2,
      now: () => now,
      policy: { minAgeMs: 0 }
    })
    await nextGeneration.sweep()

    expect(fs.existsSync(outputDir)).toBe(false)
  })

  it('同 PID 换代时旧消费者结束前保留在途工作区，结束后由新代 sweep 回收', async () => {
    const failed = await renderReactTemplate('other/help', {}, context, cacheManager)
    const inFlight = await renderReactTemplate('other/help', {}, context, cacheManager)
    const failedDir = dirname(failed.htmlPath).replaceAll('\\', '/')
    const inFlightDir = dirname(inFlight.htmlPath)
    let allowRemoval = false
    cacheUnlinkMock.mockImplementation(async path => {
      if (!allowRemoval && String(path).replaceAll('\\', '/').startsWith(failedDir + '/')) {
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
      }
      return realUnlink(path)
    })

    await expect(failed.cleanup()).rejects.toMatchObject({ code: 'EBUSY' })
    allowRemoval = true

    const nextGeneration = new CacheManager({
      htmlRoot: managedHtmlRoot,
      mediaRoot: join(paths.base, 'cache-workspace', 'media'),
      lifecycle,
      generation: 2,
      now: () => now,
      policy: { minAgeMs: 0 }
    })
    await nextGeneration.sweep()

    expect(fs.existsSync(failedDir)).toBe(false)
    expect(fs.existsSync(inFlight.htmlPath)).toBe(true)
    expect(fs.readFileSync(inFlight.htmlPath, 'utf8')).toBe('<html></html>')

    await inFlight.cleanup()
    await nextGeneration.sweep()

    expect(fs.existsSync(inFlightDir)).toBe(false)
  })

  it('普通 render 工作区释放持久化失败后由无目标 sweep 恢复责任并回收', async () => {
    let failDoneWrite = false
    let blockedCalls = 0
    const releaseError = Object.assign(new Error('release persistence failed'), { code: 'EIO' })
    cacheOpenMock.mockImplementation(async (path, ...args) => {
      if (failDoneWrite && String(path).replaceAll('\\', '/').includes('/done/')) {
        blockedCalls++
        throw releaseError
      }
      return realOpen(path, ...args)
    })

    const result = await renderReactTemplate('other/help', {}, context, cacheManager)
    const outputDir = dirname(result.htmlPath)
    failDoneWrite = true
    await expect(result.cleanup()).rejects.toThrow()
    expect(blockedCalls).toBeGreaterThan(0)
    expect(lifecycle.responsibilities.size).toBe(1)
    expect(fs.existsSync(outputDir)).toBe(true)

    failDoneWrite = false
    await manager.sweep()

    expect(lifecycle.responsibilities.size).toBe(0)
    expect(fs.existsSync(outputDir)).toBe(false)
  })

  it('成功 debug 快照释放持久化失败后由无目标 sweep 恢复责任，未到期保留、到期后回收', async () => {
    const previousCapture = process.env.KKK_TEMPLATE_CAPTURE
    process.env.KKK_TEMPLATE_CAPTURE = '1'
    let failDoneWrite = false
    let blockedCalls = 0
    const releaseError = Object.assign(new Error('release persistence failed'), { code: 'EIO' })
    cacheOpenMock.mockImplementation(async (path, ...args) => {
      if (failDoneWrite && String(path).replaceAll('\\', '/').includes('/done/')) {
        blockedCalls++
        throw releaseError
      }
      return realOpen(path, ...args)
    })

    try {
      const result = await renderReactTemplate('other/help', { title: 'debug-eio' }, context, cacheManager)
      const outputDir = dirname(result.htmlPath)
      const captureJson = join(outputDir, 'capture', 'other', 'help', 'data', 'captured.json')

      failDoneWrite = true
      await result.cleanup()
      expect(blockedCalls).toBe(1)
      expect(lifecycle.responsibilities.size).toBe(1)

      failDoneWrite = false
      now += 24 * HOUR - 1
      await manager.sweep()
      expect(lifecycle.responsibilities.size).toBe(0)
      expect(fs.existsSync(result.htmlPath)).toBe(true)
      expect(fs.existsSync(captureJson)).toBe(true)

      now += 2
      await manager.sweep()
      expect(fs.existsSync(outputDir)).toBe(false)
    } finally {
      if (previousCapture === undefined) delete process.env.KKK_TEMPLATE_CAPTURE
      else process.env.KKK_TEMPLATE_CAPTURE = previousCapture
    }
  })

  it('release 持久化失败后由无目标 sweep 恢复工作区责任', async () => {
    const workspace = await manager.createWorkspace('debug')
    let failedReleasePublish = false
    const releaseError = Object.assign(new Error('release persistence failed'), { code: 'EIO' })
    cacheOpenMock.mockImplementation(async (path, ...args) => {
      if (String(path).replaceAll('\\', '/').includes('/done/') && !failedReleasePublish) {
        failedReleasePublish = true
        throw releaseError
      }
      return realOpen(path, ...args)
    })
    fakeRender.current = () => { throw new Error('template failed') }
    const previousCapture = process.env.KKK_TEMPLATE_CAPTURE
    process.env.KKK_TEMPLATE_CAPTURE = '1'

    try {
      const managedWorkspace = { createWorkspace: async () => workspace }
      await expect(renderReactTemplate('other/help', {}, context, managedWorkspace)).rejects.toThrow('template failed')
      expect(failedReleasePublish).toBe(true)
      expect(fs.existsSync(workspace.path)).toBe(true)

      await manager.sweep()

      expect(fs.existsSync(workspace.path)).toBe(false)
    } finally {
      if (previousCapture === undefined) delete process.env.KKK_TEMPLATE_CAPTURE
      else process.env.KKK_TEMPLATE_CAPTURE = previousCapture
    }
  })

  it('渲染失败且清理也失败时，抛出原错误对象并打 warn', async () => {
    const workspace = await manager.createWorkspace('render')
    const renderError = new Error('template exploded')
    const cleanupError = Object.assign(new Error('resource busy'), { code: 'EBUSY' })
    vi.spyOn(manager, 'createWorkspace').mockResolvedValue({
      ...workspace,
      cleanup: vi.fn().mockRejectedValue(cleanupError)
    })
    fakeRender.current = () => { throw renderError }

    await expect(renderReactTemplate('other/help', {}, context, cacheManager)).rejects.toBe(renderError)

    const warned = vi.mocked(logger.warn).mock.calls.map(args => args.join(' '))
    expect(warned.some(line => line.includes(workspace.path) && line.includes('resource busy'))).toBe(true)
  })
})

describe('sweepStaleRenderDirs', () => {
  it('只删带前缀且超龄的目录', async () => {
    const stale = makeStaleDir('kkkkkk-10086-ktr-stale')
    const fresh = join(paths.html, 'kkkkkk-10086-ktr-fresh')
    fs.mkdirSync(fresh, { recursive: true })
    const prefixedFile = join(paths.html, 'kkkkkk-10086-ktr-file')
    fs.writeFileSync(prefixedFile, '')
    fs.utimesSync(prefixedFile, OLD, OLD)
    const otherPlugin = makeStaleDir('other-plugin-old')

    const result = await sweepStaleRenderDirs(HOUR)

    expect(result).toEqual({ removed: 1, failed: 0 })
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
    expect(fs.existsSync(prefixedFile)).toBe(true)
    expect(fs.existsSync(otherPlugin)).toBe(true)
  })

  it('单个目录删除失败只计数，记下第一个失败的错误码与路径', async () => {
    const stale = makeStaleDir('kkkkkk-10086-ktr-locked')
    rmMock.mockRejectedValueOnce(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }))

    const result = await sweepStaleRenderDirs(HOUR)

    expect(result).toEqual({ removed: 0, failed: 1, firstFailure: { code: 'EPERM', path: stale } })
    expect(fs.existsSync(stale)).toBe(true)
  })

  it('temp/html 不存在时返回 0/0', async () => {
    const parked = `${paths.html}-parked`
    fs.renameSync(paths.html, parked)
    try {
      expect(await sweepStaleRenderDirs(HOUR)).toEqual({ removed: 0, failed: 0 })
    } finally {
      fs.renameSync(parked, paths.html)
    }
  })

  it('temp/html 读不了（非 ENOENT）只计一个失败、不抛，记下根目录路径', async () => {
    readdirMock.mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }))

    const result = await sweepStaleRenderDirs(HOUR)

    expect(result).toEqual({ removed: 0, failed: 1, firstFailure: { code: 'EACCES', path: paths.html } })
  })
})
