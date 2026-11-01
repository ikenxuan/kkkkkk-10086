/**
 * registry 的渲染目录清理：cleanup 失败后不置位、渲染失败时抛原错误、ktr 残留清扫。
 *
 * standalone 构建产物整体换成临时目录里的假模块，`PluginPath` / `TempPath` 指到同一个临时根，
 * 不依赖 `lib/react-template/index.mjs`，也不碰宿主真实的 temp/html。
 */
import fs from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const paths = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const base = join(tmpdir(), `kkk-react-template-cleanup-${process.pid}-${Date.now()}`)
  return { base, plugin: join(base, 'plugin'), temp: join(base, 'temp'), html: join(base, 'temp', 'html') }
})

const rmMock = vi.hoisted(() => vi.fn())
const readdirMock = vi.hoisted(() => vi.fn())

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  rm: rmMock,
  readdir: readdirMock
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

type FakeRender = (options: { outputDir: string }) => { success: boolean, htmlPath: string, error?: string }
const fakeRender = vi.hoisted(() => ({ current: undefined as FakeRender | undefined }))
Object.assign(globalThis, { __kkkFakeRender: (options: { outputDir: string }) => fakeRender.current!(options) })

const FAKE_STANDALONE = [
  'export const createTemplateRenderer = options => async () => globalThis.__kkkFakeRender(options)',
  ''
].join('\n')

const { renderReactTemplate, sweepStaleRenderDirs } = await import('../../src/module/utils/react-template/registry')
const { rm: realRm, readdir: realReaddir } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

const HOUR = 60 * 60 * 1000
const OLD = new Date(Date.now() - 2 * HOUR)
const context = { scale: 1, theme: { mode: 'light' as const } } as Parameters<typeof renderReactTemplate>[2]

const writeHtml: FakeRender = ({ outputDir }) => {
  const htmlPath = join(outputDir, 'index.html')
  fs.writeFileSync(htmlPath, '<html></html>')
  return { success: true, htmlPath }
}

const makeStaleDir = (name: string): string => {
  const dir = join(paths.html, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.utimesSync(dir, OLD, OLD)
  return dir
}

const rmCallsFor = (dir: string): number => rmMock.mock.calls.filter(([target]) => target === dir).length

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
  rmMock.mockReset().mockImplementation(realRm)
  readdirMock.mockReset().mockImplementation(realReaddir)
  vi.mocked(logger.warn).mockClear()
  fakeRender.current = writeHtml
})

describe('createRenderOutputDir 的残留清扫', () => {
  // 必须排在第一个：清扫只在每个模块代次第一次建目录时跑
  it('第一次建渲染目录时清掉超龄的 ktr 残留，之后不再扫', async () => {
    const stale = makeStaleDir('kkkkkk-10086-ktr-crashed1')

    const first = await renderReactTemplate('other/help', {}, context)
    await vi.waitFor(() => expect(fs.existsSync(stale)).toBe(false))
    await first.cleanup()

    const staleAgain = makeStaleDir('kkkkkk-10086-ktr-crashed2')
    const second = await renderReactTemplate('other/help', {}, context)
    await second.cleanup()
    expect(fs.existsSync(staleAgain)).toBe(true)
    await realRm(staleAgain, { recursive: true, force: true })
  })
})

describe('cleanup', () => {
  it('rm 第一次失败后不置位，第二次还会再 rm', async () => {
    const result = await renderReactTemplate('other/help', {}, context)
    const outputDir = join(result.htmlPath, '..')
    rmMock.mockRejectedValueOnce(Object.assign(new Error('resource busy'), { code: 'EBUSY' }))

    await expect(result.cleanup()).rejects.toThrow('resource busy')
    await result.cleanup()

    expect(rmCallsFor(outputDir)).toBe(2)
    expect(fs.existsSync(outputDir)).toBe(false)
  })

  it('渲染失败且清理也失败时，抛出的是原渲染错误，清理失败打 warn', async () => {
    fakeRender.current = () => ({ success: false, htmlPath: '', error: 'template exploded' })
    rmMock.mockRejectedValueOnce(Object.assign(new Error('resource busy'), { code: 'EBUSY' }))

    await expect(renderReactTemplate('other/help', {}, context)).rejects.toThrow('template exploded')

    const warned = vi.mocked(logger.warn).mock.calls.map(args => args.join(' '))
    expect(warned.some(line => line.includes('kkkkkk-10086-ktr-') && line.includes('resource busy'))).toBe(true)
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
