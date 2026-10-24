import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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

// 状态文件的落点由 DataPath 决定，指到临时目录，别污染真的 data/
const dirMock = vi.hoisted(() => ({ DataPath: '', PluginPath: 'C:/yunzai/plugins/kkkkkk-10086' }))

vi.mock('../../src/dir', () => dirMock)

const releaseChannelMock = vi.hoisted(() => ({
  getInstallState: vi.fn()
}))

vi.mock('../../src/module/tooling/release-channel', () => releaseChannelMock)

// Version.version 真去读 package.json（还有宿主根那份），这里按用例需要摆本地版本号
const versionMock = vi.hoisted(() => ({ value: '2.41.0' }))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: {
    get version () { return versionMock.value },
    pluginName: 'kkkkkk-10086',
    pluginPath: 'C:/yunzai/plugins/kkkkkk-10086',
    BotName: 'TRSS-Yunzai',
    BotVersion: '3.1.3',
    clientPath: 'C:/yunzai'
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
 * 匹配只看参数首词加特征：`fetch` / `rev-parse` / `show` 三条就够。
 */
const stubGit = (responses: {
  upstream?: string | null
  fetch?: string | null
  show?: string | null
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
  resetUpdateStateCache()
  fs.rmSync(join(tempRoot, 'update-check'), { recursive: true, force: true })
})

afterEach(() => {
  resetUpdateStateCache()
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

    expect(result).toEqual({ status: 'update', localVersion: '2.41.0', remoteVersion: '2.42.0' })
    expect(readState()).toMatchObject({
      remoteVersion: '2.42.0',
      localVersion: '2.41.0',
      lockedVersion: '2.42.0'
    })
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
    expect(readState().lockedVersion).toBe(null)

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
    expect(readState().lockedVersion).toBe('2.43.0')
  })

  it('本地追上锁定版本后解锁', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })
    expect((await checkRemoteVersion()).status).toBe('update')
    expect(readState().lockedVersion).toBe('2.42.0')

    // 用户更新到 2.42.0 之后，同一个远端版本不再算「有更新」，锁一并清掉
    versionMock.value = '2.42.0'
    expect((await checkRemoteVersion()).status).toBe('latest')
    expect(readState().lockedVersion).toBe(null)
    expect(getUpdateState().hasUpdate).toBe(false)
  })

  it('解锁后同一个远端版本能再次提醒', async () => {
    // 锁停在 2.42.0，而用户已经在 2.42.0 上：这时远端再冒出 2.43.0 必须能提醒
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 1, lockedVersion: '2.42.0' })
    versionMock.value = '2.42.0'
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.43.0') })

    expect((await checkRemoteVersion()).status).toBe('update')
    expect(readState().lockedVersion).toBe('2.43.0')
  })

  it('clearUpdateLock 把锁清掉但不动 remoteVersion', () => {
    writeState({ remoteVersion: '2.42.0', localVersion: '2.41.0', checkedAt: 7, lockedVersion: '2.42.0' })

    clearUpdateLock()

    expect(readState()).toMatchObject({ remoteVersion: '2.42.0', checkedAt: 7, lockedVersion: null })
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

  it('git 调用都带超时：fetch 走网络给得宽，本地查询保持 2s', async () => {
    stubGit({ upstream: 'origin/master', fetch: '', show: remotePkg('2.42.0') })

    await checkRemoteVersion()

    for (const call of childProcessMock.execFile.mock.calls) {
      const args = call[1] as string[]
      const options = call[2] as { timeout?: number, cwd?: string }
      // 没有超时的 git（index.lock 争用、钩子、网络盘）就是把定时任务永久挂住
      expect(options.timeout).toBeGreaterThan(0)
      expect(options.timeout).toBe(args[0] === 'fetch' ? 30_000 : 2000)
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
