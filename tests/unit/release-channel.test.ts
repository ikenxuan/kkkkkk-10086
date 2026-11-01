import type { ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import type { PathLike } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BuildMetadata } from '@/module/tooling/build-metadata'
import type { ReleaseChannel } from '@/module/tooling/release-channel'

const doubles = vi.hoisted(() => ({
  PluginPath: '',
  execFileSync: vi.fn<(command: string, args: readonly string[], options: ExecFileSyncOptionsWithStringEncoding) => string>(),
  existsSync: vi.fn<(path: PathLike) => boolean>(),
  getBuildMetadata: vi.fn<() => BuildMetadata | null>()
}))

vi.mock('node:child_process', () => ({ execFileSync: doubles.execFileSync }))
vi.mock('node:fs', () => ({ existsSync: doubles.existsSync }))
vi.mock('@/dir', () => ({
  get PluginPath () { return doubles.PluginPath }
}))
vi.mock('@/module/tooling/build-metadata', () => ({ getBuildMetadata: doubles.getBuildMetadata }))

const bakedMetadata = {
  version: '2.41.0',
  buildTime: '2026-10-17T00:00:00.000Z',
  buildTimestamp: Date.UTC(2026, 9, 17),
  name: 'kkkkkk-10086',
  description: 'controlled release-channel fixture',
  homepage: 'https://example.invalid/kkkkkk-10086',
  commitHash: '0123456789abcdef0123456789abcdef01234567',
  shortCommitHash: '0123456'
} satisfies BuildMetadata

const gitOutput = new Map<string, string | null>()
let tempRoot = ''
let channel: typeof import('@/module/tooling/release-channel')

beforeEach(async () => {
  vi.resetModules()
  tempRoot = await mkdtemp(join(tmpdir(), 'kkk-release-channel-'))
  doubles.PluginPath = tempRoot
  doubles.existsSync.mockReset().mockImplementation(path => path === join(tempRoot, '.git'))
  doubles.getBuildMetadata.mockReset().mockReturnValue(null)
  gitOutput.clear()
  gitOutput.set('rev-parse --show-toplevel', tempRoot)
  gitOutput.set('rev-parse --abbrev-ref --symbolic-full-name @{upstream}', 'origin/master')
  gitOutput.set('rev-parse --abbrev-ref HEAD', 'master')
  gitOutput.set('status --porcelain -uno', '')
  gitOutput.set('rev-parse --is-shallow-repository', 'false')
  gitOutput.set('rev-list --count origin/master..HEAD', '0')
  doubles.execFileSync.mockReset().mockImplementation((command, args, options) => {
    if (command !== 'git' || options.cwd !== tempRoot) throw new Error('uncontrolled git probe')
    const output = gitOutput.get(args.join(' '))
    if (output == null) throw new Error('controlled git probe failure')
    return output
  })
  channel = await import('@/module/tooling/release-channel')
})

afterEach(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
  tempRoot = ''
  doubles.PluginPath = ''
})

describe('git 安装的发布渠道', () => {
  it.each([
    { name: '干净 master 保持 Stable', branch: 'master', status: '', ahead: '0', dirty: false, count: 0, expected: 'Stable' },
    { name: '干净 preview 保持 Preview', branch: 'preview', status: '', ahead: '0', dirty: false, count: 0, expected: 'Preview' },
    { name: 'master 已跟踪文件有改动时仍是 Stable，脏由页脚后缀表达', branch: 'master', status: ' M src/index.ts\n', ahead: '0', dirty: true, count: 0, expected: 'Stable' },
    { name: 'preview 已跟踪文件有改动时仍是 Preview，脏由页脚后缀表达', branch: 'preview', status: ' M src/index.ts\n', ahead: '0', dirty: true, count: 0, expected: 'Preview' },
    { name: 'master 脏状态探测失败时仍是 Stable', branch: 'master', status: null, ahead: '0', dirty: null, count: 0, expected: 'Stable' },
    { name: 'preview 脏状态探测失败时仍是 Preview', branch: 'preview', status: null, ahead: '0', dirty: null, count: 0, expected: 'Preview' },
    { name: 'master 有未推送提交时仍是 Stable，领先数由页脚后缀表达', branch: 'master', status: '', ahead: '2', dirty: false, count: 2, expected: 'Stable' },
    { name: 'preview 有未推送提交时仍是 Preview，领先数由页脚后缀表达', branch: 'preview', status: '', ahead: '1', dirty: false, count: 1, expected: 'Preview' },
    { name: 'master 领先提交数探测失败时仍是 Stable', branch: 'master', status: '', ahead: null, dirty: false, count: null, expected: 'Stable' },
    { name: 'preview 领先提交数探测失败时仍是 Preview', branch: 'preview', status: '', ahead: null, dirty: false, count: null, expected: 'Preview' }
  ])('$name', ({ branch, status, ahead, dirty, count, expected }) => {
    gitOutput.set('rev-parse --abbrev-ref --symbolic-full-name @{upstream}', `origin/${branch}`)
    gitOutput.set('rev-parse --abbrev-ref HEAD', branch)
    gitOutput.set('status --porcelain -uno', status)
    gitOutput.set(`rev-list --count origin/${branch}..HEAD`, ahead)

    expect(channel.getInstallState()).toEqual({ branch, dirty, ahead: count, source: 'git' })
    expect(channel.getReleaseChannel()).toBe(expected)
  })

  it('git 安装但分支读不到（无 upstream、分离 HEAD、无构建元数据）时为本地版', () => {
    gitOutput.set('rev-parse --abbrev-ref --symbolic-full-name @{upstream}', null)
    gitOutput.set('rev-parse --abbrev-ref HEAD', 'HEAD')

    expect(channel.getInstallState()).toEqual({ branch: null, dirty: false, ahead: null, source: 'git' })
    expect(channel.getReleaseChannel()).toBe('Local')
  })
})

describe('元数据安装的发布渠道', () => {
  it.each([
    { name: 'master 元数据即使无法探测干净度也保持 Stable', bakedBranch: 'master', branch: 'master', expected: 'Stable' },
    { name: 'preview 元数据即使无法探测干净度也保持 Preview', bakedBranch: 'preview', branch: 'preview', expected: 'Preview' },
    { name: 'dev 元数据保持 Dev', bakedBranch: 'dev', branch: 'dev', expected: 'Dev' },
    { name: '未知分支元数据归为 Dev', bakedBranch: 'feature/cleanup', branch: 'feature/cleanup', expected: 'Dev' },
    { name: '构建时未识别分支时为本地版', bakedBranch: 'unknown', branch: null, expected: 'Local' },
    { name: '缺少构建元数据时为本地版', bakedBranch: null, branch: null, expected: 'Local' }
  ])('$name', ({ bakedBranch, branch, expected }) => {
    doubles.existsSync.mockReturnValue(false)
    doubles.getBuildMetadata.mockReturnValue(bakedBranch === null ? null : { ...bakedMetadata, branch: bakedBranch })

    expect(channel.getInstallState()).toEqual({ branch, dirty: null, ahead: null, source: 'metadata' })
    expect(channel.getReleaseChannel()).toBe(expected)
    expect(doubles.execFileSync).not.toHaveBeenCalled()
  })
})

describe('resolveChannel 的分支归一化与守卫', () => {
  it.each<{ branch: string | null, expected: ReleaseChannel }>([
    { branch: 'master', expected: 'Stable' },
    { branch: 'MASTER', expected: 'Stable' },
    { branch: 'main', expected: 'Stable' },
    { branch: 'MaIn', expected: 'Stable' },
    { branch: 'release', expected: 'Stable' },
    { branch: 'ReLeAsE', expected: 'Stable' },
    { branch: 'preview', expected: 'Preview' },
    { branch: 'PrEvIeW', expected: 'Preview' },
    { branch: 'dev', expected: 'Dev' },
    { branch: 'DeV', expected: 'Dev' },
    { branch: 'feature/cleanup', expected: 'Dev' },
    { branch: 'unknown', expected: 'Dev' },
    { branch: '', expected: 'Local' },
    { branch: null, expected: 'Local' },
    { branch: 'constructor', expected: 'Dev' },
    { branch: 'ConStructor', expected: 'Dev' },
    { branch: '__proto__', expected: 'Dev' }
  ])('分支 $branch 解析为 $expected', ({ branch, expected }) => {
    expect(channel.resolveChannel(branch)).toBe(expected)
  })
})

describe('getReleaseChannel 与 resolveChannel 同口径', () => {
  // 期望值写字面量：两边各自算对才绿，不能只比两者相等（一起错也相等）
  it.each<{ name: string, upstream: string | null, head: string, expected: ReleaseChannel }>([
    { name: '跟踪 master', upstream: 'origin/master', head: 'master', expected: 'Stable' },
    { name: '跟踪 preview', upstream: 'origin/preview', head: 'preview', expected: 'Preview' },
    { name: '跟踪 fork 分支', upstream: 'fork/feature/x', head: 'feature/x', expected: 'Dev' },
    { name: '分离 HEAD 且没有 upstream', upstream: null, head: 'HEAD', expected: 'Local' }
  ])('$name 时两者都是 $expected', ({ upstream, head, expected }) => {
    gitOutput.set('rev-parse --abbrev-ref --symbolic-full-name @{upstream}', upstream)
    gitOutput.set('rev-parse --abbrev-ref HEAD', head)
    if (upstream) gitOutput.set(`rev-list --count ${upstream}..HEAD`, '0')

    expect(channel.getReleaseChannel()).toBe(expected)
    expect(channel.resolveChannel(channel.getInstallState().branch)).toBe(expected)
  })
})
