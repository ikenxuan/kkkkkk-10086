import type { ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import fs from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const doubles = vi.hoisted(() => ({
  PluginPath: '',
  execFileSync: vi.fn<(command: string, args: readonly string[], options: ExecFileSyncOptionsWithStringEncoding) => string>()
}))

vi.mock('node:child_process', () => ({ execFileSync: doubles.execFileSync }))
vi.mock('@/dir', () => ({
  get PluginPath () { return doubles.PluginPath }
}))

let tempRoot = ''
let buildMetadata: typeof import('@/module/tooling/build-metadata')

beforeEach(async () => {
  vi.resetModules()
  tempRoot = await mkdtemp(join(tmpdir(), 'kkk-build-metadata-'))
  doubles.PluginPath = tempRoot
  await writeFile(join(tempRoot, 'package.json'), JSON.stringify({ name: 'kkkkkk-10086', version: '9.9.9' }))
  doubles.execFileSync.mockReset().mockImplementation(() => { throw new Error('controlled git probe failure') })
  // metadataPath 在模块顶层按 PluginPath 求值，替身就位后才能动态 import
  buildMetadata = await import('@/module/tooling/build-metadata')
  vi.spyOn(fs, 'writeFileSync')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  tempRoot = ''
  doubles.PluginPath = ''
})

// 替身没生效时，被测模块会改写仓库真实的 lib/build-metadata.json（正在运行的 bot 读的就是它）
const expectSandboxed = () => {
  expect(vi.mocked(fs.writeFileSync).mock.calls.map(([file]) => file)).toEqual([resolve(tempRoot, 'lib', 'build-metadata.json')])
  expect(new Set(doubles.execFileSync.mock.calls.map(([, , options]) => options.cwd))).toEqual(new Set([tempRoot]))
}

// preview CI 的 verify 本身就设了 KKK_PUBLISH_VERSION，每个用例都显式 stub，否则「回落」只在 CI 里变红
describe('generateBuildMetadata 的版本号来源', () => {
  it('KKK_PUBLISH_VERSION 为空时回落到 package.json 的 version', () => {
    vi.stubEnv('KKK_PUBLISH_VERSION', '')

    expect(buildMetadata.generateBuildMetadata().version).toBe('9.9.9')
    expectSandboxed()
  })

  it('KKK_PUBLISH_VERSION 有值时透传，返回值与写出的 lib/build-metadata.json 一致', async () => {
    vi.stubEnv('KKK_PUBLISH_VERSION', '2.42.1-rc.3')

    expect(buildMetadata.generateBuildMetadata().version).toBe('2.42.1-rc.3')
    const written = JSON.parse(await readFile(resolve(tempRoot, 'lib', 'build-metadata.json'), 'utf8')) as { version?: unknown }
    expect(written.version).toBe('2.42.1-rc.3')
    expectSandboxed()
  })

  it('KKK_PUBLISH_VERSION 只有空白时按未设置处理', () => {
    vi.stubEnv('KKK_PUBLISH_VERSION', '  ')

    expect(buildMetadata.generateBuildMetadata().version).toBe('9.9.9')
    expectSandboxed()
  })
})
