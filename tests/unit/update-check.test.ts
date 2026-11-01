import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UpdateNotifyChannel } from '../../src/types/config'

/**
 * `utils/diagnostics/update-check.ts` 的行为护栏。
 *
 * 三块重点：
 *
 * 1. **同步读状态那一半不能抛**。它跑在渲染热路径上（`Render.ts` 每出一张图都调它喂页脚），
 *    状态文件缺失、半截 JSON、类型不对都只能降级成「不亮提示」——一次抛错等于所有出图全挂。
 * 2. **提醒锁语义照上游**：同一个远端版本只提醒一次，更新的远端版本重新提醒，
 *    本地追上锁定版本就解锁。锁坏了的表现是「每 3 分钟私聊主人一次」。
 * 3. **预发布号必须参与排序**。这正是不复用 `yunzai-version.ts` 的原因：那边只取三段数字，
 *    会把 `2.43.0-beta.1` 和 `2.43.0` 判成相等，预览通道用户于是永远收不到正式版提醒。
 *
 * git 全程 mock —— 真跑 `git fetch` 会发网络请求，且结论取决于跑测机器的克隆状态。
 */

const childProcessMock = vi.hoisted(() => ({
  execFile: vi.fn()
}))

vi.mock('node:child_process', () => ({
  execFile: childProcessMock.execFile
}))

// 状态文件的落点由 DataPath 决定，指到临时目录，别污染真的 data/；ClientPath 只给 `{ url }` 那条用例里真的 Version 求值用
const dirMock = vi.hoisted(() => ({ DataPath: '', PluginPath: 'C:/yunzai/plugins/kkkkkk-10086', ClientPath: '' }))

vi.mock('../../src/dir', () => dirMock)

const releaseChannelMock = vi.hoisted(() => ({
  getInstallState: vi.fn()
}))

// resolveChannel 用真的：自家渠道键（master→stable、preview→rc、dev→beta）就是从它推出来的
vi.mock('../../src/module/tooling/release-channel', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/module/tooling/release-channel')>(),
  getInstallState: releaseChannelMock.getInstallState
}))

// Version.version 真去读 package.json（还有宿主根那份），这里按用例需要摆本地版本号；repository 记读取次数，压缩包本地版要断言订阅为空时没读它
const versionMock = vi.hoisted(() => ({
  value: '2.41.0',
  repository: (): string | null => null,
  repositoryReads: 0
}))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: {
    get version () { return versionMock.value },
    get repository () {
      versionMock.repositoryReads++
      return versionMock.repository()
    },
    pluginName: 'kkkkkk-10086',
    pluginPath: 'C:/yunzai/plugins/kkkkkk-10086',
    BotName: 'TRSS-Yunzai',
    BotVersion: '3.1.3'
  }
}))

globalThis.logger = {
  warn: vi.fn(),
  error: vi.fn(),
  mark: vi.fn(),
  info: vi.fn(),
  debug: vi.fn()
} as never

const {
  checkRemoteVersion,
  clearUpdateLock,
  getUpdateState,
  isSemverGreater,
  resetUpdateStateCache
} = await import('../../src/module/utils/diagnostics/update-check')

let tempRoot = ''

/** 状态文件的绝对路径，和被测模块里的 `path.join(DataPath, 'update-check', 'state.json')` 对应 */
const statePath = (): string => join(tempRoot, 'update-check', 'state.json')

const writeState = (state: unknown): void => {
  fs.mkdirSync(join(tempRoot, 'update-check'), { recursive: true })
  fs.writeFileSync(statePath(), typeof state === 'string' ? state : JSON.stringify(state), 'utf8')
}

const readState = (): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(statePath(), 'utf8')) as Record<string, unknown>

/**
 * 按 git 参数摆好每条命令的结果。
 *
 * `null` 表示那条命令失败（execFile 回调收到 error），被测代码据此降级。
 * 匹配看参数首词：`fetch` / `rev-parse` / `show` / `remote`；`ls-remote` 按包含判，压缩包那条前面带着 `-c credential.helper=`。
 * `lsRemote` 不传时那条命令也按失败处理，跨渠道发现为空、lag 退回保底值。
 */
const stubGit = (responses: {
  upstream?: string | null
  fetch?: string | null
  show?: string | null
  lsRemote?: string | null
  remote?: string | null
}): void => {
  childProcessMock.execFile.mockImplementation((
    _file: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ) => {
    const pick = (): string | null | undefined => {
      if (args[0] === 'rev-parse') return responses.upstream
      if (args[0] === 'fetch') return responses.fetch
      if (args[0] === 'show') return responses.show
      if (args[0] === 'remote') return responses.remote
      if (args.includes('ls-remote')) return responses.lsRemote
      return null
    }
    const value = pick()
    if (value === null || value === undefined) {
      callback(new Error(`git ${args.join(' ')} failed`), '', '')
      return
    }
    callback(null, value, '')
  })
}

/** 远端 package.json 的最小形状 */
const remotePkg = (version: string): string => JSON.stringify({ name: 'kkkkkk-10086', version })

/** `git ls-remote --tags --refs` 的输出形状：`<sha>\t<ref>`，传入的是 ref 全名 */
const lsRemote = (...refs: string[]): string => refs.map((ref, i) => `${String(i).padStart(40, '0')}\t${ref}`).join('\n')

/** 按版本号造 `refs/tags/v<版本>` 的 ls-remote 输出 */
const tagList = (...versions: string[]): string => lsRemote(...versions.map(version => `refs/tags/v${version}`))

/** 每个跟踪分支对应的安装状态；渠道只看 branch */
const installOn = (branch: string): void => {
  releaseChannelMock.getInstallState.mockReturnValue({ branch, dirty: false, ahead: 0, source: 'git' })
}

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'kkk-update-check-'))
  dirMock.DataPath = tempRoot
})

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true })
})

beforeEach(() => {
  childProcessMock.execFile.mockReset()
  releaseChannelMock.getInstallState.mockReset()
  releaseChannelMock.getInstallState.mockReturnValue({
    branch: 'master', dirty: false, ahead: 0, source: 'git'
  })
  versionMock.value = '2.41.0'
  versionMock.repository = () => null
  versionMock.repositoryReads = 0
  resetUpdateStateCache()
  fs.rmSync(join(tempRoot, 'update-check'), { recursive: true, force: true })
})

afterEach(() => {
  resetUpdateStateCache()
  vi.unstubAllEnvs()
})

describe('isSemverGreater', () => {
  it('正式版大于同号预发布版', () => {
    expect(isSemverGreater('2.43.0', '2.43.0-beta.1')).toBe(true)
    expect(isSemverGreater('2.43.0-beta.1', '2.43.0')).toBe(false)
  })

  it('预发布号按数字排序，不是字符串排序', () => {
    expect(isSemverGreater('2.43.0-beta.2', '2.43.0-beta.1')).toBe(true)
    expect(isSemverGreater('2.43.0-beta.1', '2.43.0-beta.2')).toBe(false)
    // 字符串排序会把 10 排在 9 前面
    expect(isSemverGreater('2.43.0-beta.10', '2.43.0-beta.9')).toBe(true)
  })

  it('三段号逐段比较', () => {
    expect(isSemverGreater('2.42.0', '2.41.9')).toBe(true)
    expect(isSemverGreater('3.0.0', '2.99.99')).toBe(true)
    expect(isSemverGreater('2.41.1', '2.41.0')).toBe(true)
    expect(isSemverGreater('2.41.0', '2.41.0')).toBe(false)
    expect(isSemverGreater('2.40.0', '2.41.0')).toBe(false)
    // v 前缀与构建元数据都不影响比较
    expect(isSemverGreater('v2.42.0', '2.41.0')).toBe(true)
    expect(isSemverGreater('2.41.0+build.5', '2.41.0')).toBe(false)
  })

  it('空串一律返回 false，别把「读不到版本」当成有更新', () => {
    expect(isSemverGreater('', '2.41.0')).toBe(false)
    expect(isSemverGreater('2.42.0', '')).toBe(false)
  })

  it('同核心号下 rc 大于 beta：字母标识符按 ASCII 比，与后面的数字无关', () => {
    expect(isSemverGreater('2.42.0-rc.3', '2.42.0-beta.7')).toBe(true)
    expect(isSemverGreater('2.42.0-beta.7', '2.42.0-rc.3')).toBe(false)
    expect(isSemverGreater('2.42.0-rc.10', '2.42.0-rc.9')).toBe(true)
    expect(isSemverGreater('2.42.0', '2.42.0-rc.6')).toBe(true)
    // 核心号先比：下一版的 beta.0 也大于上一版的任何 rc
    expect(isSemverGreater('2.42.0-beta.0', '2.41.1-rc.16')).toBe(true)
  })

  it('同一个预发布号不算更新', () => {
    expect(isSemverGreater('2.42.0-rc.6', '2.42.0-rc.6')).toBe(false)
    expect(isSemverGreater('2.42.0-beta.1', '2.42.0-beta.1')).toBe(false)
  })
})

describe('getUpdateState', () => {
  it('远端比本地新时页脚亮提示', () => {
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 1_760_000_000_000 })

    expect(getUpdateState()).toEqual({
      hasUpdate: true,
      remoteVersion: '2.42.0',
      checkedAt: 1_760_000_000_000
    })
  })

  it('远端与本地相等或更旧时不亮', () => {
    writeState({ remoteVersion: '2.41.0', checkedAt: 1 })
    expect(getUpdateState().hasUpdate).toBe(false)

    resetUpdateStateCache()
    writeState({ remoteVersion: '2.40.0', checkedAt: 1 })
    expect(getUpdateState().hasUpdate).toBe(false)
  })

  it('本地追上远端后提示立刻熄灭，不必等下一轮检查', () => {
    // hasUpdate 是拿落盘的 remoteVersion 和当前 package.json 现算的，不是读落盘的布尔值
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 1 })
    expect(getUpdateState().hasUpdate).toBe(true)

    versionMock.value = '2.42.0'
    resetUpdateStateCache()
    expect(getUpdateState().hasUpdate).toBe(false)
  })

  it('状态文件不存在时不抛，返回不亮', () => {
    expect(fs.existsSync(statePath())).toBe(false)

    expect(() => getUpdateState()).not.toThrow()
    expect(getUpdateState()).toEqual({ hasUpdate: false, remoteVersion: null, checkedAt: null })
  })

  it('内容坏掉（半截 JSON / 类型不对）时不抛，返回不亮', () => {
    writeState('{"remoteVersion": "2.42.0"')
    expect(getUpdateState()).toEqual({ hasUpdate: false, remoteVersion: null, checkedAt: null })

    resetUpdateStateCache()
    writeState({ remoteVersion: 42, checkedAt: 'yesterday' })
    expect(getUpdateState()).toEqual({ hasUpdate: false, remoteVersion: null, checkedAt: null })
  })

  it('绝不为了读状态去起 git 进程', () => {
    writeState({ remoteVersion: '2.42.0', checkedAt: 1 })
    getUpdateState()

    // 渲染热路径上一次 execFile 都不能有
    expect(childProcessMock.execFile).not.toHaveBeenCalled()
  })
})

describe('checkRemoteVersion', () => {
  it('远端有新版本时报 update 并落盘', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })

    const result = await checkRemoteVersion()

    // ls-remote 没摆（按失败处理）：跨渠道为空、lag 只剩远端自己那 1 个；订阅为空所以不报 crossChannelError
    expect(result).toEqual({
      status: 'update', localVersion: '2.41.0', remoteVersion: '2.42.0', lagVersionCount: 1, crossChannel: [], channel: 'Stable'
    })
    expect(readState()).toMatchObject({
      remoteVersion: '2.42.0',
      localVersion: '2.41.0',
      locks: { stable: '2.42.0' }
    })
    expect(readState()).not.toHaveProperty('lockedVersion')
    expect(getUpdateState().hasUpdate).toBe(true)
  })

  it('只 fetch 跟踪的那一条分支，且绝不带 --depth', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })

    await checkRemoteVersion()

    const fetchCall = childProcessMock.execFile.mock.calls.find(call => (call[1] as string[])[0] === 'fetch')
    expect(fetchCall?.[1]).toEqual(['fetch', '--quiet', 'origin', 'master'])
    // 在完整克隆上传 --depth 会把仓库改成浅克隆，连 #更新日志 依赖的 git log 一起废掉
    expect(JSON.stringify(childProcessMock.execFile.mock.calls)).not.toContain('--depth')
    // 远端版本必须从 @{upstream} 那个 ref 读，不能读工作区的 package.json
    const showCall = childProcessMock.execFile.mock.calls.find(call => (call[1] as string[])[0] === 'show')
    expect(showCall?.[1]).toEqual(['show', 'origin/master:package.json'])
  })

  it('远端与本地相等或更旧时报 latest，不上锁', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.41.0') })
    expect((await checkRemoteVersion()).status).toBe('latest')
    expect(readState().locks).toEqual({})
    expect(readState()).not.toHaveProperty('lockedVersion')

    resetUpdateStateCache()
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.40.0') })
    expect((await checkRemoteVersion()).status).toBe('latest')
    expect(getUpdateState().hasUpdate).toBe(false)
  })

  it('同一个远端版本只提醒一次', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })

    expect((await checkRemoteVersion()).status).toBe('update')
    // 第二轮同一个版本：锁还在，不再提醒
    expect((await checkRemoteVersion()).status).toBe('locked')
    expect((await checkRemoteVersion()).status).toBe('locked')
    // 页脚不受锁影响，仍然亮着
    expect(getUpdateState().hasUpdate).toBe(true)
  })

  it('远端又出更新的版本时重新提醒', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })
    expect((await checkRemoteVersion()).status).toBe('update')

    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.43.0') })
    expect((await checkRemoteVersion()).status).toBe('update')
    expect(readState().locks).toEqual({ stable: '2.43.0' })
  })

  it('本地追上锁定版本后解锁', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })
    expect((await checkRemoteVersion()).status).toBe('update')
    expect(readState().locks).toEqual({ stable: '2.42.0' })

    // 用户更新到 2.42.0 之后，同一个远端版本不再算「有更新」，锁一并清掉
    versionMock.value = '2.42.0'
    expect((await checkRemoteVersion()).status).toBe('latest')
    expect(readState().locks).toEqual({})
    expect(getUpdateState().hasUpdate).toBe(false)
  })

  it('解锁后同一个远端版本能再次提醒', async () => {
    // 锁停在 2.42.0，而用户已经在 2.42.0 上：这时远端再冒出 2.43.0 必须能提醒
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 1, locks: { stable: '2.42.0' } })
    versionMock.value = '2.42.0'
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.43.0') })

    expect((await checkRemoteVersion()).status).toBe('update')
    expect(readState().locks).toEqual({ stable: '2.43.0' })
  })

  it('clearUpdateLock 把锁清掉但不动 remoteVersion', () => {
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 7, locks: { stable: '2.42.0' } })

    clearUpdateLock()

    expect(readState()).toMatchObject({ remoteVersion: '2.42.0', checkedAt: 7, locks: {} })
  })

  it('clearUpdateLock 清空所有渠道的锁，旧的 lockedVersion 不写回', () => {
    writeState({
      remoteVersion: '2.42.0',
      localVersion: '2.41.0',
      checkedAt: 7,
      locks: { stable: '2.42.0', rc: '2.42.1-rc.3' },
      lockedVersion: '2.42.0'
    })

    clearUpdateLock()

    expect(readState()).toEqual({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 7, locks: {} })
  })

  it('压缩包安装（不是 git 仓库）时报 unknown，一个 git 进程都不起', async () => {
    releaseChannelMock.getInstallState.mockReturnValue({
      branch: 'master', dirty: null, ahead: null, source: 'metadata'
    })

    const result = await checkRemoteVersion()

    expect(result.status).toBe('unknown')
    expect(result.remoteVersion).toBe(null)
    // 没有自己的 .git 时 git 会沿目录树向上找到宿主仓库，问出来的是另一个仓库的状态
    expect(childProcessMock.execFile).not.toHaveBeenCalled()
    expect(getUpdateState().hasUpdate).toBe(false)
  })

  it('没配 upstream 时报 unknown，不去猜远端名', async () => {
    stubGit({ upstream: null, fetch: '', show: remotePkg('2.42.0') })

    expect((await checkRemoteVersion()).status).toBe('unknown')
    expect(fs.existsSync(statePath())).toBe(false)
  })

  it('git fetch 失败或超时时不抛、不亮提示', async () => {
    stubGit({ upstream: 'origin/master', fetch: null, show: remotePkg('2.42.0') })

    const result = await checkRemoteVersion()

    expect(result.status).toBe('unknown')
    expect(result.reason).toContain('fetch')
    // 状态文件没被写坏，页脚照旧不亮
    expect(fs.existsSync(statePath())).toBe(false)
    expect(getUpdateState().hasUpdate).toBe(false)
  })

  it('fetch 失败不会把已有状态覆盖掉', async () => {
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 7, lockedVersion: '2.42.0' })
    stubGit({ upstream: 'origin/master', fetch: null, show: remotePkg('2.43.0') })

    expect((await checkRemoteVersion()).status).toBe('unknown')

    expect(readState()).toMatchObject({ remoteVersion: '2.42.0', checkedAt: 7, lockedVersion: '2.42.0' })
    expect(getUpdateState().hasUpdate).toBe(true)
  })

  it('远端 package.json 读不到或没有 version 时报 unknown', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: null })
    expect((await checkRemoteVersion()).status).toBe('unknown')

    resetUpdateStateCache()
    stubGit({ upstream: 'origin/master', fetch: '', show: '{ 半截' })
    expect((await checkRemoteVersion()).status).toBe('unknown')

    resetUpdateStateCache()
    stubGit({ upstream: 'origin/master', fetch: '', show: JSON.stringify({ name: 'kkkkkk-10086' }) })
    expect((await checkRemoteVersion()).status).toBe('unknown')
  })

  it('git 调用都带超时：fetch / ls-remote 走网络给得宽，本地查询保持 2s', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0'), lsRemote: tagList('2.42.0') })

    await checkRemoteVersion()

    const commands = childProcessMock.execFile.mock.calls.map(call => (call[1] as string[])[0])
    expect(commands).toContain('ls-remote')
    for (const call of childProcessMock.execFile.mock.calls) {
      const args = call[1] as string[]
      const options = call[2] as { timeout?: number, cwd?: string }
      // 没有超时的 git（index.lock 争用、钩子、网络盘）就是把定时任务永久挂住
      expect(options.timeout).toBeGreaterThan(0)
      expect(options.timeout).toBe(args[0] === 'fetch' || args[0] === 'ls-remote' ? 30_000 : 2000)
      expect(options.cwd).toBe(dirMock.PluginPath)
    }
  })

  it('上一轮没跑完时不叠第二次 fetch', async () => {
    let releaseFetch: (() => void) | undefined
    childProcessMock.execFile.mockImplementation((
      _file: string,
      args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void
    ) => {
      if (args[0] === 'rev-parse') { callback(null, 'origin/master', ''); return }
      if (args[0] === 'show') { callback(null, remotePkg('2.42.0'), ''); return }
      if (args[0] === 'ls-remote') { callback(null, '', ''); return }
      // fetch 卡住，直到用例放行
      releaseFetch = () => { callback(null, '', '') }
    })

    const first = checkRemoteVersion()
    // 等第一轮真的进到 fetch 那一跳，否则「并发」是假的
    await vi.waitFor(() => { expect(releaseFetch).toBeTypeOf('function') })

    const second = await checkRemoteVersion()
    expect(second.status).toBe('unknown')

    releaseFetch?.()
    expect((await first).status).toBe('update')

    const fetchCalls = childProcessMock.execFile.mock.calls.filter(call => (call[1] as string[])[0] === 'fetch')
    expect(fetchCalls).toHaveLength(1)
  })
})

describe('checkRemoteVersion 的分渠道锁', () => {
  it('旧文件的 lockedVersion 迁到当前渠道，写回后旧字段消失', async () => {
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 1, lockedVersion: '2.42.0' })
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })

    expect((await checkRemoteVersion()).status).toBe('locked')

    expect(readState().locks).toEqual({ stable: '2.42.0' })
    expect(readState()).not.toHaveProperty('lockedVersion')
  })

  it('preview 用户的旧锁（≤ 2.41.0）第一轮就解锁，不挡 rc 的提醒', async () => {
    writeState({ remoteVersion: '2.41.0', localVersion: '2.41.0', checkedAt: 1, lockedVersion: '2.41.0' })
    installOn('preview')
    versionMock.value = '2.41.1-rc.16'
    stubGit({ upstream: 'origin/preview', fetch: '', show: remotePkg('2.41.1-rc.17') })

    expect((await checkRemoteVersion()).status).toBe('update')

    expect(readState().locks).toEqual({ rc: '2.41.1-rc.17' })
  })

  it.each([
    ['数组', []],
    ['字符串', 'x'],
    ['值是数字', { rc: 1 }],
    ['未知键', { canary: '9.9.9' }]
  ])('locks 坏成%s时不抛，按无锁处理，写回后坏值消失', async (_name, locks) => {
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 1, locks })
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })

    expect((await checkRemoteVersion()).status).toBe('update')

    expect(readState().locks).toEqual({ stable: '2.42.0' })
  })
})

describe('checkRemoteVersion 的跨渠道发现', () => {
  it('订阅了 rc 的 master 用户：rc 出新 tag 提醒一次，第二轮同版本 locked', async () => {
    versionMock.value = '2.42.0'
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0'), lsRemote: tagList('2.42.0', '2.42.1-rc.3') })

    const first = await checkRemoteVersion(['rc'])
    expect(first.status).toBe('latest')
    expect(first.crossChannel).toEqual([{ channel: 'rc', version: '2.42.1-rc.3', status: 'update' }])
    expect(first.crossChannelError).toBeUndefined()
    expect(readState().locks).toEqual({ rc: '2.42.1-rc.3' })

    const second = await checkRemoteVersion(['rc'])
    expect(second.crossChannel).toEqual([{ channel: 'rc', version: '2.42.1-rc.3', status: 'locked' }])
  })

  it('rc 再出更大的 tag 时重新提醒', async () => {
    versionMock.value = '2.42.0'
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0'), lsRemote: tagList('2.42.1-rc.3') })
    await checkRemoteVersion(['rc'])

    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0'), lsRemote: tagList('2.42.1-rc.3', '2.42.1-rc.4') })
    expect((await checkRemoteVersion(['rc'])).crossChannel).toEqual([{ channel: 'rc', version: '2.42.1-rc.4', status: 'update' }])
  })

  it('自家远端已经不小于那个版本时不劝人换分支', async () => {
    // preview 远端 2.42.1-rc.1 已经大于正式版 2.42.0，#kkk更新 就能拿到同样的东西
    installOn('preview')
    versionMock.value = '2.42.0-rc.6'
    stubGit({ upstream: 'origin/preview', fetch: '', show: remotePkg('2.42.1-rc.1'), lsRemote: tagList('2.41.0', '2.42.0', '2.42.1-rc.1') })

    const result = await checkRemoteVersion(['stable'])

    expect(result.status).toBe('update')
    expect(result.crossChannel).toEqual([])
  })

  it('只订了自家渠道且已是最新时，一次 ls-remote 都不起', async () => {
    installOn('preview')
    versionMock.value = '2.42.1-rc.3'
    stubGit({ upstream: 'origin/preview', fetch: '', show: remotePkg('2.42.1-rc.3'), lsRemote: tagList('2.42.1-rc.4') })

    const result = await checkRemoteVersion(['rc'])

    expect(result).toMatchObject({ status: 'latest', crossChannel: [] })
    expect(childProcessMock.execFile.mock.calls.map(call => (call[1] as string[])[0])).not.toContain('ls-remote')
  })

  it('ls-remote 失败：自家结论照常；有订阅才报 crossChannelError', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0'), lsRemote: null })

    const subscribed = await checkRemoteVersion(['rc'])
    expect(subscribed).toMatchObject({ status: 'update', remoteVersion: '2.42.0', crossChannel: [], lagVersionCount: 1 })
    expect(subscribed.crossChannelError).toContain('ls-remote')

    resetUpdateStateCache()
    fs.rmSync(join(tempRoot, 'update-check'), { recursive: true, force: true })
    const unsubscribed = await checkRemoteVersion([])
    expect(unsubscribed.status).toBe('update')
    expect(unsubscribed).not.toHaveProperty('crossChannelError')
  })

  it('订阅为空且已是最新：默认用户每轮不多发任何网络请求', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.41.0'), lsRemote: tagList('2.42.0') })

    const result = await checkRemoteVersion()

    expect(result).toMatchObject({ status: 'latest', lagVersionCount: 0, crossChannel: [] })
    expect(childProcessMock.execFile.mock.calls.map(call => (call[1] as string[])[0])).not.toContain('ls-remote')
  })

  it('ls-remote 只读 upstream 拆出来的那个远端，带 --refs', async () => {
    stubGit({ upstream: 'gitee/master', fetch: '', show: remotePkg('2.41.0'), lsRemote: '' })

    await checkRemoteVersion(['rc'])

    const call = childProcessMock.execFile.mock.calls.find(item => (item[1] as string[])[0] === 'ls-remote')
    expect(call?.[1]).toEqual(['ls-remote', '--tags', '--refs', 'gitee'])
  })

  it('多个订阅按 stable → rc → beta 排，与传入顺序无关', async () => {
    installOn('dev')
    stubGit({ upstream: 'origin/dev', fetch: '', show: remotePkg('2.42.0-beta.0'), lsRemote: tagList('2.42.0', '2.42.1-rc.3', '2.42.0-beta.0') })

    const result = await checkRemoteVersion(['rc', 'stable', 'beta'])

    expect(result.crossChannel.map(item => [item.channel, item.version])).toEqual([['stable', '2.42.0'], ['rc', '2.42.1-rc.3']])
  })
})

describe('checkRemoteVersion 的 tag 分组', () => {
  it('只认 vX.Y.Z / vX.Y.Z-rc.N / vX.Y.Z-beta.N，其余一律丢弃', async () => {
    // 装在 dev 上：stable 才算额外订阅，混进 stable 组的杂 tag 才会被查出来
    installOn('dev')
    versionMock.value = '2.42.0'
    stubGit({
      upstream: 'origin/dev',
      fetch: '',
      show: remotePkg('2.42.0'),
      lsRemote: lsRemote(
        'refs/tags/v2.42.0',
        'refs/tags/v2.42.1-rc.3^{}',
        'refs/tags/v2.42.1-canary.1',
        'refs/tags/v2.43',
        'refs/tags/2.43.0',
        'refs/tags/vfoo',
        'refs/heads/v2.43.0'
      )
    })

    const result = await checkRemoteVersion(['stable', 'rc', 'beta'])

    // canary 混进来时（正则放宽成 [a-z]+）它会落进 stable 组，把 2.42.1-canary.1 当正式版提醒
    expect(result.crossChannel).toEqual([])
  })

  it('tag 带 component 前缀时三组都匹配不上，跨渠道静默、lag 退回 1', async () => {
    // 钉死 REL-1 的 tag 形状（include-component-in-tag 为 false）：workflow 改了命名这里先红
    stubGit({
      upstream: 'origin/master',
      fetch: '',
      show: remotePkg('2.43.0'),
      lsRemote: lsRemote('refs/tags/kkkkkk-10086-v2.42.0', 'refs/tags/kkkkkk-10086-v2.42.1-rc.3')
    })

    const result = await checkRemoteVersion(['rc'])

    expect(result).toMatchObject({ status: 'update', lagVersionCount: 1, crossChannel: [] })
  })
})

describe('checkRemoteVersion 的 lagVersionCount', () => {
  const TAGS = ['2.41.0', '2.41.1-rc.15', '2.41.1-rc.16', '2.42.0-beta.0', '2.42.0-beta.1', '2.42.0-rc.3', '2.42.0', '1.10.0']
  const UPSTREAM: Record<string, string> = { master: 'origin/master', preview: 'origin/preview', dev: 'origin/dev' }

  // tags 为 null 表示 ls-remote 失败
  it.each([
    ['master', '2.41.0', '2.42.0', 1, TAGS],
    ['master', '1.10.0', '2.42.0', 2, TAGS],
    ['preview', '2.41.1-rc.15', '2.42.0-rc.3', 2, TAGS],
    ['dev', '2.41.0', '2.42.0-beta.1', 2, TAGS],
    ['master', '2.41.0', '2.42.0', 1, null],
    ['preview', '2.41.1-rc.15', '2.43.0-rc.1', 3, TAGS],
    ['dev', '2.41.0', '2.43.0-beta.0', 4, TAGS]
  ] as Array<[string, string, string, number, string[] | null]>)('%s 线 %s → %s 得 %i', async (branch, local, remote, expected, tags) => {
    installOn(branch)
    versionMock.value = local
    stubGit({ upstream: UPSTREAM[branch] ?? null, fetch: '', show: remotePkg(remote), lsRemote: tags ? tagList(...tags) : null })

    const result = await checkRemoteVersion()

    expect(result.status).toBe('update')
    expect(result.lagVersionCount).toBe(expected)
  })

  it('自家 latest 时为 0，tag 再多也不数', async () => {
    versionMock.value = '2.42.0'
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0'), lsRemote: tagList(...TAGS) })

    expect((await checkRemoteVersion(['rc'])).lagVersionCount).toBe(0)
  })
})

/** 每次 execFile 收到的 git 参数 */
const gitArgs = (): string[][] => childProcessMock.execFile.mock.calls.map(call => call[1] as string[])

/** 读不到安装分支的那种安装：git 克隆在分离 HEAD 上，或压缩包没烘分支 */
const installLocal = (source: 'git' | 'metadata'): void => {
  releaseChannelMock.getInstallState.mockReturnValue({ branch: null, dirty: source === 'git' ? false : null, ahead: null, source })
}

describe('checkRemoteVersion 的本地版（git 安装）', () => {
  it('订阅为空：只起 rev-parse 一个 git 进程，照样写状态文件且不带 remoteVersion', async () => {
    installLocal('git')
    stubGit({ upstream: null, remote: 'origin', lsRemote: tagList('2.42.0') })

    const result = await checkRemoteVersion()

    expect(gitArgs()).toEqual([['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']])
    expect(result).toEqual({ status: 'latest', localVersion: '2.41.0', remoteVersion: null, lagVersionCount: 0, crossChannel: [], channel: 'Local' })
    expect(fs.existsSync(statePath())).toBe(true)
    expect(readState()).not.toHaveProperty('remoteVersion')
    expect(readState()).toMatchObject({ localVersion: '2.41.0', locks: {} })
  })

  it('订阅 stable：ls-remote 打 origin，tag 只和本地比，lag 恒为 0', async () => {
    installLocal('git')
    stubGit({ upstream: null, remote: 'gitee\norigin', lsRemote: tagList('2.40.0', '2.42.0', '2.42.1-rc.3') })

    const result = await checkRemoteVersion(['stable'])

    expect(gitArgs()).toContainEqual(['ls-remote', '--tags', '--refs', 'origin'])
    expect(gitArgs().map(args => args[0])).not.toContain('fetch')
    expect(gitArgs().map(args => args[0])).not.toContain('show')
    expect(result).toEqual({
      status: 'latest',
      localVersion: '2.41.0',
      remoteVersion: null,
      lagVersionCount: 0,
      crossChannel: [{ channel: 'stable', version: '2.42.0', status: 'update' }],
      channel: 'Local'
    })
    expect(readState().locks).toEqual({ stable: '2.42.0' })
  })

  it('remote 列表里没有 origin 时取第一行', async () => {
    installLocal('git')
    stubGit({ upstream: null, remote: 'gitee\nfork', lsRemote: '' })

    await checkRemoteVersion(['stable'])

    expect(gitArgs()).toContainEqual(['ls-remote', '--tags', '--refs', 'gitee'])
  })

  it('ls-remote 不改环境变量：remote 是用户自己配的', async () => {
    installLocal('git')
    stubGit({ upstream: null, remote: 'origin', lsRemote: '' })

    await checkRemoteVersion(['stable'])

    const call = childProcessMock.execFile.mock.calls.find(item => (item[1] as string[]).includes('ls-remote'))
    expect(call?.[2]).not.toHaveProperty('env')
  })

  it.each([
    ['remote 列表为空', '', '没有可查询的远端'],
    ['git remote 失败', null, '没有可查询的远端'],
    ['ls-remote 失败', 'origin', 'git ls-remote 失败，网络或凭据问题']
  ] as Array<[string, string | null, string]>)('有订阅但%s：给 crossChannelError，status 仍是 latest', async (_name, remote, error) => {
    installLocal('git')
    stubGit({ upstream: null, remote, lsRemote: null })

    const result = await checkRemoteVersion(['stable'])

    expect(result).toMatchObject({ status: 'latest', crossChannel: [], crossChannelError: error, channel: 'Local' })
    expect(readState()).not.toHaveProperty('remoteVersion')
  })
})

describe('checkRemoteVersion 的本地版（压缩包安装）', () => {
  it('订阅为空：一个 git 进程都不起、不读 repository，照样写状态文件且不带 remoteVersion', async () => {
    installLocal('metadata')
    versionMock.repository = () => 'https://github.com/OduckO/kkkkkk-10086.git'
    // 摆好 ls-remote 的结果：真去查了也会立刻返回，断言报的是「起了进程」而不是超时
    stubGit({ lsRemote: tagList('2.42.0') })

    const result = await checkRemoteVersion()

    expect(childProcessMock.execFile).not.toHaveBeenCalled()
    expect(versionMock.repositoryReads).toBe(0)
    expect(result).toMatchObject({ status: 'latest', remoteVersion: null, lagVersionCount: 0, crossChannel: [], channel: 'Local' })
    expect(fs.existsSync(statePath())).toBe(true)
    expect(readState()).not.toHaveProperty('remoteVersion')
  })

  it('订阅 stable：按仓库地址 ls-remote，清掉凭据助手、禁止终端提问，环境变量是合并不是替换', async () => {
    installLocal('metadata')
    versionMock.repository = () => 'https://github.com/OduckO/kkkkkk-10086.git'
    vi.stubEnv('KKK_PROBE', '1')
    stubGit({ lsRemote: tagList('2.42.0') })

    const result = await checkRemoteVersion(['stable'])

    expect(childProcessMock.execFile).toHaveBeenCalledTimes(1)
    const [, args, options] = childProcessMock.execFile.mock.calls[0] as [string, string[], { env?: Record<string, string | undefined>, timeout?: number }]
    expect(args).toEqual(['-c', 'credential.helper=', 'ls-remote', '--tags', '--refs', 'https://github.com/OduckO/kkkkkk-10086.git'])
    expect(options.env?.GIT_TERMINAL_PROMPT).toBe('0')
    // 替换掉 process.env 的话 PATH 也一起没了；Windows 上键名是 Path，所以拿自己塞的探针变量判
    expect(options.env?.KKK_PROBE).toBe('1')
    expect(options.timeout).toBe(30_000)
    expect(result).toMatchObject({ status: 'latest', crossChannel: [{ channel: 'stable', version: '2.42.0', status: 'update' }], channel: 'Local' })
    expect(result).not.toHaveProperty('crossChannelError')
  })

  it.each([
    ['ssh 地址', 'git@github.com:OduckO/kkkkkk-10086.git'],
    ['http 地址', 'http://github.com/OduckO/kkkkkk-10086.git'],
    ['缺 repository 字段', null]
  ] as Array<[string, string | null]>)('repository 是%s时不起 git，给 crossChannelError', async (_name, repository) => {
    installLocal('metadata')
    versionMock.repository = () => repository
    stubGit({ lsRemote: '' })

    const result = await checkRemoteVersion(['stable'])

    expect(childProcessMock.execFile).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: 'latest', crossChannel: [], crossChannelError: 'package.json 里没有可用的 https 仓库地址', channel: 'Local' })
  })

  it('repository 写成 `{ url }` 也认（走真的 Version 读 package.json）', async () => {
    const pkgRoot = join(tempRoot, 'pkg-url-shape')
    fs.mkdirSync(pkgRoot, { recursive: true })
    fs.writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
      name: 'kkkkkk-10086',
      version: '2.41.0',
      repository: { type: 'git', url: 'https://github.com/OduckO/kkkkkk-10086.git' }
    }), 'utf8')
    const savedPluginPath = dirMock.PluginPath
    dirMock.PluginPath = pkgRoot
    dirMock.ClientPath = pkgRoot
    let repository: string | null
    try {
      const real = await vi.importActual<typeof import('../../src/module/utils/diagnostics/Version')>('../../src/module/utils/diagnostics/Version')
      repository = real.default.repository
    } finally {
      dirMock.PluginPath = savedPluginPath
    }
    versionMock.repository = () => repository
    installLocal('metadata')
    stubGit({ lsRemote: '' })

    const result = await checkRemoteVersion(['stable'])

    expect(repository).toBe('https://github.com/OduckO/kkkkkk-10086.git')
    expect(gitArgs()).toEqual([['-c', 'credential.helper=', 'ls-remote', '--tags', '--refs', 'https://github.com/OduckO/kkkkkk-10086.git']])
    expect(result).not.toHaveProperty('crossChannelError')
  })
})

describe('checkRemoteVersion 的本地版：锁与旧值', () => {
  it.each([
    ['订阅为空', []],
    ['订阅 stable', ['stable']]
  ] as Array<[string, UpdateNotifyChannel[]]>)('%s：旧单锁原样写回，旧 remoteVersion 清掉，页脚熄灭', async (_name, subscribed) => {
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 1, lockedVersion: '2.41.0' })
    installLocal('git')
    stubGit({ upstream: null, remote: 'origin', lsRemote: tagList('2.41.0') })
    // 复现前提：换成本地版之前留下的远端版本让页脚亮着
    expect(getUpdateState().hasUpdate).toBe(true)

    await checkRemoteVersion(subscribed)

    resetUpdateStateCache()
    expect(readState().lockedVersion).toBe('2.41.0')
    expect(readState()).not.toHaveProperty('remoteVersion')
    expect(getUpdateState().hasUpdate).toBe(false)
  })
})

describe('checkRemoteVersion 按当轮 upstream 判自家渠道', () => {
  it('缓存说 master、当轮 upstream 是 origin/preview：按 rc 算', async () => {
    installOn('master')
    versionMock.value = '2.41.1-rc.16'
    stubGit({ upstream: 'origin/preview', fetch: '', show: remotePkg('2.41.1-rc.17') })

    const result = await checkRemoteVersion()

    expect(result).toMatchObject({ status: 'update', remoteVersion: '2.41.1-rc.17', channel: 'Preview' })
    expect(readState().locks).toEqual({ rc: '2.41.1-rc.17' })
  })

  it('缓存的分支是 null、当轮读到 origin/master：照常 fetch，按 Stable 算，不走本地版', async () => {
    installLocal('git')
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })

    const result = await checkRemoteVersion()

    expect(gitArgs()).toContainEqual(['fetch', '--quiet', 'origin', 'master'])
    expect(result).toMatchObject({ status: 'update', remoteVersion: '2.42.0', channel: 'Stable' })
    expect(readState()).toMatchObject({ remoteVersion: '2.42.0', locks: { stable: '2.42.0' } })
  })

  it('upstream 是 `origin/`（分支名为空）时报 unknown，不 fetch', async () => {
    stubGit({ upstream: 'origin/', fetch: '', show: remotePkg('2.42.0') })

    const result = await checkRemoteVersion()

    expect(result).toMatchObject({ status: 'unknown', reason: '认不出 upstream 的形状：origin/', channel: 'Local' })
    expect(gitArgs()).toHaveLength(1)
    expect(fs.existsSync(statePath())).toBe(false)
  })
})
