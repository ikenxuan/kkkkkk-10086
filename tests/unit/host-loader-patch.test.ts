import { afterEach, describe, expect, it, vi } from 'vitest'
import { basename } from 'node:path'
import { PluginPath } from '../../src/dir'
import { getRuntime } from '../../src/module/hot-reload/runtime'

const linkMocks = vi.hoisted(() => ({
  hasSupportedLinkInEvent: vi.fn((event: { supported?: boolean, explode?: boolean }) => {
    if (event.explode) throw new Error('link detection exploded')
    return event.supported === true
  })
}))

vi.mock('../../src/module/platform/supported-links', () => ({
  hasSupportedLinkInEvent: linkMocks.hasSupportedLinkInEvent
}))

const selectionMocks = vi.hoisted(() => ({
  isEpisodeSelectionCooldownExempt: vi.fn((event: { selection?: boolean, selectionExplode?: boolean }) => {
    if (event.selectionExplode) throw new Error('selection detection exploded')
    return event.selection === true
  })
}))

vi.mock('../../src/module/platform/common/episode-selection', () => ({
  isEpisodeSelectionCooldownExempt: selectionMocks.isEpisodeSelectionCooldownExempt
}))

import { installHostLoaderPatch, type HostLoaderPatchResult } from '../../src/module/loader/host-loader-patch'

interface EventFixture {
  supported?: boolean
  explode?: boolean
  selection?: boolean
  selectionExplode?: boolean
  muted?: boolean
  group_id?: string
  user_id: string
  self_id: string
  raw_message: string
}

// deal 里的调用形状照抄 E:\Yunzai\lib\plugins\loader.js，锚点校验认的就是这两个真实子串
class FakeHostLoader {
  priority: unknown[] = []
  groupCD: Record<string, boolean> = {}
  singleCD: Record<string, boolean> = {}
  msgThrottle: Record<string, boolean> = {}
  checkConfigs: unknown[] = []
  setConfigs: unknown[] = []

  async deal (e: EventFixture): Promise<void> {
    if (!this.checkBlack(e)) return
    const groupCfg = {}
    if (!this.checkLimit(e, groupCfg)) return
    this.dealEvent(e, groupCfg)
    this.setLimit(e, groupCfg)
  }

  checkBlack (_event: EventFixture): boolean { return true }
  dealEvent (_event: EventFixture, _config: unknown): void {}

  checkLimit (event: EventFixture, config?: Record<string, number>): boolean {
    this.checkConfigs.push(config)
    if (event.muted) return false
    if (!event.group_id) return true
    if (config?.groupCD && this.groupCD[event.group_id]) return false
    if (config?.singleCD && this.singleCD[`${event.group_id}.${event.user_id}`]) return false
    const msgId = `${event.self_id}:${event.user_id}:${event.raw_message}`
    if (this.msgThrottle[msgId]) return false
    this.msgThrottle[msgId] = true
    return true
  }

  setLimit (event: EventFixture, config?: Record<string, number>): void {
    this.setConfigs.push(config)
    if (!event.group_id) return
    if (config?.groupCD) this.groupCD[event.group_id] = true
    if (config?.singleCD) this.singleCD[`${event.group_id}.${event.user_id}`] = true
  }
}

const event = (supported: boolean): EventFixture => ({
  supported,
  group_id: 'group',
  user_id: 'user',
  self_id: 'bot',
  raw_message: supported ? 'supported' : 'plain'
})

const install = (loader: unknown, warn: (message: string) => void = vi.fn()) => installHostLoaderPatch({ loader, warn })

describe('host loader patch', () => {
  it('swallows diagnostic failures for unsupported explicit loaders', () => {
    const result = install({}, () => { throw new Error('warn failed') })

    expect(result.installed).toBe(false)
    expect(result.restore()).toBe('noop')
  })

  it('installs before loadApps and lets startup continue when unsupported', async () => {
    vi.resetModules()
    const calls: string[] = []
    const warn = vi.fn()
    globalThis.logger = {
      info: vi.fn(),
      error: vi.fn(),
      warn,
      debug: vi.fn(),
      mark: vi.fn()
    } as unknown as typeof logger
    vi.doMock('../../src/runtime/onebot-video', () => ({
      installOneBotVideoBridge: () => () => {}
    }))
    vi.doMock('../../src/module/db/index', () => ({ initAllDatabases: vi.fn() }))
    vi.doMock('../../src/module/utils/host/Common', () => ({
      default: { tempDri: { images: 'images', video: 'video' }, mkdir: vi.fn() }
    }))
    vi.doMock('../../src/module/utils/config/Config', () => ({ default: { app: { APIServer: false } } }))
    vi.doMock('../../src/module/utils/cache/runtime', () => ({
      getCacheManager: vi.fn(() => ({ id: 'patch-test-manager' })),
      resolveProductionCacheOptions: vi.fn(() => ({})),
      startProductionCacheSweepScheduler: vi.fn(),
      runProductionCacheSweep: vi.fn(async () => {})
    }))
    vi.doMock('../../src/module/utils/config/app-config', () => ({
      resolveCacheConfig: vi.fn(() => ({ sweepMinutes: 5 }))
    }))
    vi.doMock('../../src/module/hot-reload/host-reload', () => ({
      recordCommandShapeBaseline: vi.fn(),
      reloadHostPlugin: vi.fn()
    }))
    vi.doMock('../../src/module/platform/live/preview', () => ({
      restoreLivePreviewQueue: vi.fn(async () => 0)
    }))
    vi.doMock('../../src/module/loader/host-loader-patch', () => ({
      installHostLoaderPatch: vi.fn(async () => {
        calls.push('patch')
        warn('[宿主 loader 补丁] 未安装：fixture unsupported')
        return { installed: false, restore: () => 'noop' }
      })
    }))
    vi.doMock('../../src/module/loader/index', () => ({
      loadApps: vi.fn(async () => {
        calls.push('apps')
        return { apps: {}, failedFiles: [] }
      })
    }))

    await import('../../src/index')

    expect(calls).toEqual(['patch', 'apps'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('未安装'))
    const runtime = getRuntime()
    runtime.switchPhase = 'idle'
    runtime.admittingNewTasks = false
    runtime.deactivated = false
    runtime.deactivationReason = undefined
    runtime.nativeUnloadPending = false
    runtime.stagedActivation = undefined
    runtime.disposers.clear()
  })

  it('rejects an unsupported loader shape without partial mutation', () => {
    const loader = new FakeHostLoader()
    const originalCheckLimit = loader.checkLimit
    const originalSetLimit = loader.setLimit
    const warn = vi.fn()
    delete (loader as Partial<FakeHostLoader>).msgThrottle

    const result = install(loader, warn)

    expect(result.installed).toBe(false)
    expect(loader.checkLimit).toBe(originalCheckLimit)
    expect(loader.setLimit).toBe(originalSetLimit)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain('msgThrottle')
    expect(result.restore()).toBe('noop')
  })

  it('rejects incompatible deal and cooldown source anchors', () => {
    const loader = new FakeHostLoader()
    Object.defineProperty(loader, 'deal', { configurable: true, value: async () => {} })
    const warn = vi.fn()

    const result = install(loader, warn)

    expect(result.installed).toBe(false)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toMatch(/deal|checkLimit|setLimit/u)
    expect(Object.hasOwn(loader, 'checkLimit')).toBe(false)
    expect(Object.hasOwn(loader, 'setLimit')).toBe(false)
  })

  it('requires deal to hand the group config into checkLimit and setLimit', () => {
    const dealSource = Function.prototype.toString.call(FakeHostLoader.prototype.deal)
    expect(dealSource).toContain('this.checkLimit(e, groupCfg)')
    expect(dealSource).toContain('this.setLimit(e, groupCfg)')
    expect(install(new FakeHostLoader()).installed).toBe(true)

    const legacy = new FakeHostLoader()
    Object.defineProperty(legacy, 'deal', {
      configurable: true,
      value: async function (this: FakeHostLoader, e: EventFixture) {
        if (!this.checkBlack(e)) return
        if (!this.checkLimit(e)) return
        this.dealEvent(e, {})
        this.setLimit(e)
      }
    })
    const warn = vi.fn()

    const result = install(legacy, warn)

    expect(result.installed).toBe(false)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain('this.checkLimit(e, groupCfg)')
    expect(Object.hasOwn(legacy, 'checkLimit')).toBe(false)
    expect(Object.hasOwn(legacy, 'setLimit')).toBe(false)
  })

  it('rejects a non-extensible loader up front without touching its descriptors', () => {
    const loader = new FakeHostLoader()
    Object.defineProperty(loader, 'checkLimit', {
      configurable: true,
      enumerable: true,
      value: loader.checkLimit,
      writable: true
    })
    Object.defineProperty(loader, 'setLimit', {
      configurable: true,
      enumerable: false,
      value: loader.setLimit,
      writable: true
    })
    const beforeCheck = Object.getOwnPropertyDescriptor(loader, 'checkLimit')
    const beforeSet = Object.getOwnPropertyDescriptor(loader, 'setLimit')
    Object.preventExtensions(loader)
    const warn = vi.fn()

    const result = install(loader, warn)

    expect(result.installed).toBe(false)
    expect(Object.getOwnPropertyDescriptor(loader, 'checkLimit')).toEqual(beforeCheck)
    expect(Object.getOwnPropertyDescriptor(loader, 'setLimit')).toEqual(beforeSet)
    expect(Object.getOwnPropertyDescriptor(loader, Symbol.for('kkkkkk-10086.host-loader-patch'))).toBeUndefined()
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain('不可扩展')
  })

  it('rolls back already written methods and reports instead of throwing when defining the marker fails', () => {
    const marker = Symbol.for('kkkkkk-10086.host-loader-patch')
    const target = new FakeHostLoader()
    const loader = new Proxy(target, {
      defineProperty (object, key, descriptor) {
        if (key === marker) throw new Error('marker rejected')
        return Reflect.defineProperty(object, key, descriptor)
      }
    })
    const warn = vi.fn()

    const result = install(loader, warn)

    expect(result.installed).toBe(false)
    expect(result.restore()).toBe('noop')
    expect(Object.hasOwn(target, 'checkLimit')).toBe(false)
    expect(Object.hasOwn(target, 'setLimit')).toBe(false)
    expect(Object.hasOwn(target, marker)).toBe(false)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain('marker rejected')
  })

  it('still returns installed:false without throwing when the rollback itself fails', () => {
    const marker = Symbol.for('kkkkkk-10086.host-loader-patch')
    const target = new FakeHostLoader()
    const loader = new Proxy(target, {
      defineProperty (object, key, descriptor) {
        if (key === marker) throw new Error('marker rejected')
        return Reflect.defineProperty(object, key, descriptor)
      },
      deleteProperty (object, key) {
        if (key === 'checkLimit') throw new Error('checkLimit is sticky')
        return Reflect.deleteProperty(object, key)
      }
    })
    const warn = vi.fn()
    let result: HostLoaderPatchResult | undefined

    expect(() => { result = install(loader, warn) }).not.toThrow()

    expect(result?.installed).toBe(false)
    expect(result?.restore()).toBe('noop')
    expect(Object.hasOwn(target, 'checkLimit')).toBe(true)
    expect(Object.hasOwn(target, 'setLimit')).toBe(false)
    expect(Object.hasOwn(target, marker)).toBe(false)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain('回滚不完整')
  })

  it('does not throw on install failure when neither warn nor logger.warn exists', () => {
    const previousLogger = globalThis.logger
    try {
      globalThis.logger = { info: vi.fn(), error: vi.fn() } as never
      const withoutWarn = installHostLoaderPatch({ loader: {} })
      expect(withoutWarn.installed).toBe(false)
      expect(withoutWarn.restore()).toBe('noop')

      globalThis.logger = undefined as never
      const withoutLogger = installHostLoaderPatch({ loader: {} })
      expect(withoutLogger.installed).toBe(false)
      expect(withoutLogger.restore()).toBe('noop')
    } finally {
      globalThis.logger = previousLogger
    }
  })

  it('rejects a conflicting marker without partially replacing methods', () => {
    const loader = new FakeHostLoader()
    const originalCheckLimit = loader.checkLimit
    const originalSetLimit = loader.setLimit
    const marker = Symbol.for('kkkkkk-10086.host-loader-patch')
    Object.defineProperty(loader, marker, {
      configurable: false,
      enumerable: false,
      value: { owner: 'third-party' }
    })
    const warn = vi.fn()

    const result = install(loader, warn)

    expect(result.installed).toBe(false)
    expect(loader.checkLimit).toBe(originalCheckLimit)
    expect(loader.setLimit).toBe(originalSetLimit)
    expect(warn).toHaveBeenCalledOnce()
  })

  it('passes a singleCD-free copy only for supported links', () => {
    const loader = new FakeHostLoader()
    const result = install(loader)
    const groupCfg = { singleCD: 60000, groupCD: 3000, custom: 42 }

    loader.checkLimit(event(true), groupCfg)
    loader.setLimit(event(true), groupCfg)
    loader.checkLimit(event(false), groupCfg)
    loader.setLimit(event(false), groupCfg)

    expect(result.installed).toBe(true)
    expect(loader.checkConfigs).toEqual([
      { singleCD: 0, groupCD: 3000, custom: 42 },
      groupCfg
    ])
    expect(loader.setConfigs).toEqual([
      { singleCD: 0, groupCD: 3000, custom: 42 },
      groupCfg
    ])
    expect(groupCfg).toEqual({ singleCD: 60000, groupCD: 3000, custom: 42 })
    expect(loader.singleCD).toEqual({ 'group.user': true })
  })

  it('passes private messages through untouched without consulting link detection', () => {
    const loader = new FakeHostLoader()
    install(loader)
    const groupCfg = { singleCD: 60000 }
    const privateEvent = { ...event(true), selection: true, group_id: undefined }
    linkMocks.hasSupportedLinkInEvent.mockClear()
    selectionMocks.isEpisodeSelectionCooldownExempt.mockClear()

    loader.checkLimit(privateEvent, groupCfg)
    loader.setLimit(privateEvent, groupCfg)

    expect(loader.checkConfigs[0]).toBe(groupCfg)
    expect(loader.setConfigs[0]).toBe(groupCfg)
    expect(linkMocks.hasSupportedLinkInEvent).not.toHaveBeenCalled()
    expect(selectionMocks.isEpisodeSelectionCooldownExempt).not.toHaveBeenCalled()
  })

  it('选集按钮点在活会话上：checkLimit / setLimit 都拿到 singleCD 为 0 的副本，原配置不被改', () => {
    const loader = new FakeHostLoader()
    install(loader)
    const groupCfg = { singleCD: 60000, groupCD: 3000, custom: 42 }
    const click = { ...event(false), selection: true, raw_message: '#kkk选集 AbCdEf12 3' }
    loader.singleCD['group.user'] = true

    expect(loader.checkLimit(click, groupCfg)).toBe(true)
    loader.setLimit(click, groupCfg)

    expect(loader.checkConfigs).toEqual([{ singleCD: 0, groupCD: 3000, custom: 42 }])
    expect(loader.setConfigs).toEqual([{ singleCD: 0, groupCD: 3000, custom: 42 }])
    expect(loader.checkConfigs[0]).not.toBe(groupCfg)
    expect(groupCfg).toEqual({ singleCD: 60000, groupCD: 3000, custom: 42 })
  })

  it('豁免成立时不再跑链接判定', () => {
    const loader = new FakeHostLoader()
    install(loader)
    linkMocks.hasSupportedLinkInEvent.mockClear()
    selectionMocks.isEpisodeSelectionCooldownExempt.mockClear()

    loader.checkLimit({ ...event(false), selection: true }, { singleCD: 60000 })

    expect(selectionMocks.isEpisodeSelectionCooldownExempt).toHaveBeenCalledOnce()
    expect(linkMocks.hasSupportedLinkInEvent).not.toHaveBeenCalled()
  })

  it('豁免不成立时照旧走链接判定', () => {
    const loader = new FakeHostLoader()
    install(loader)
    linkMocks.hasSupportedLinkInEvent.mockClear()

    loader.checkLimit(event(true), { singleCD: 60000 })

    expect(linkMocks.hasSupportedLinkInEvent).toHaveBeenCalledOnce()
    expect(loader.checkConfigs).toEqual([{ singleCD: 0 }])
  })

  it('选集判定抛错时退回原配置，不炸分发', () => {
    const loader = new FakeHostLoader()
    install(loader)
    const groupCfg = { singleCD: 60000 }
    const explosive = { ...event(true), selectionExplode: true }

    expect(() => loader.checkLimit(explosive, groupCfg)).not.toThrow()
    expect(() => loader.setLimit(explosive, groupCfg)).not.toThrow()
    expect(loader.checkConfigs[0]).toBe(groupCfg)
    expect(loader.setConfigs[0]).toBe(groupCfg)
    expect(loader.singleCD).toEqual({ 'group.user': true })
  })

  it('falls back to the original config when link detection throws', () => {
    const loader = new FakeHostLoader()
    install(loader)
    const groupCfg = { singleCD: 60000 }
    const explosive = { ...event(true), explode: true }

    expect(() => loader.checkLimit(explosive, groupCfg)).not.toThrow()
    expect(() => loader.setLimit(explosive, groupCfg)).not.toThrow()
    expect(loader.checkConfigs[0]).toBe(groupCfg)
    expect(loader.setConfigs[0]).toBe(groupCfg)
    expect(loader.singleCD).toEqual({ 'group.user': true })
  })

  it('keeps the original mute, groupCD and msgThrottle checks', () => {
    const loader = new FakeHostLoader()
    install(loader)
    const supported = event(true)

    expect(loader.checkLimit({ ...supported, muted: true }, { singleCD: 10 })).toBe(false)
    loader.groupCD.group = true
    expect(loader.checkLimit(supported, { singleCD: 10, groupCD: 10 })).toBe(false)
    delete loader.groupCD.group
    loader.msgThrottle['bot:user:supported'] = true
    expect(loader.checkLimit(supported, { singleCD: 10 })).toBe(false)
  })

  it('does not trust a forged marker or a stale marker after third-party replacement', () => {
    const marker = Symbol.for('kkkkkk-10086.host-loader-patch')
    const forged = new FakeHostLoader()
    const fakeRestore = vi.fn(() => 'restored' as const)
    Object.defineProperty(forged, marker, {
      configurable: true,
      value: { restore: fakeRestore }
    })
    const forgedWarn = vi.fn()

    const forgedResult = install(forged, forgedWarn)

    expect(forgedResult.installed).toBe(false)
    expect(fakeRestore).not.toHaveBeenCalled()
    expect(forgedWarn).toHaveBeenCalledOnce()

    const stale = new FakeHostLoader()
    const first = install(stale)
    const thirdParty = vi.fn(() => true)
    stale.checkLimit = thirdParty
    const staleWarn = vi.fn()

    const second = install(stale, staleWarn)

    expect(first.installed).toBe(true)
    expect(second.installed).toBe(false)
    expect(stale.checkLimit).toBe(thirdParty)
    expect(staleWarn).toHaveBeenCalledOnce()
  })

  it('uses a non-enumerable Symbol.for marker and does not wrap twice', () => {
    const loader = new FakeHostLoader()
    const first = install(loader)
    const patchedCheckLimit = loader.checkLimit
    const patchedSetLimit = loader.setLimit
    const second = install(loader)
    const marker = Symbol.for('kkkkkk-10086.host-loader-patch')

    expect(first.installed).toBe(true)
    expect(second.installed).toBe(true)
    expect(loader.checkLimit).toBe(patchedCheckLimit)
    expect(loader.setLimit).toBe(patchedSetLimit)
    expect(Reflect.ownKeys(loader)).toContain(marker)
    expect(Object.getOwnPropertyDescriptor(loader, marker)?.enumerable).toBe(false)
    expect(Object.keys(loader)).not.toContain(String(marker))
  })

  it('restores exact own descriptors and deletes inherited overrides', () => {
    const inherited = new FakeHostLoader()
    const inheritedCheckDescriptor = Object.getOwnPropertyDescriptor(inherited, 'checkLimit')
    const inheritedSetDescriptor = Object.getOwnPropertyDescriptor(inherited, 'setLimit')
    const inheritedResult = install(inherited)

    expect(Object.hasOwn(inherited, 'checkLimit')).toBe(true)
    expect(Object.hasOwn(inherited, 'setLimit')).toBe(true)
    expect(inheritedResult.restore()).toBe('restored')
    expect(inheritedResult.restore()).toBe('noop')
    expect(Object.getOwnPropertyDescriptor(inherited, 'checkLimit')).toEqual(inheritedCheckDescriptor)
    expect(Object.getOwnPropertyDescriptor(inherited, 'setLimit')).toEqual(inheritedSetDescriptor)

    const own = new FakeHostLoader()
    const ownCheck = own.checkLimit
    const ownSet = own.setLimit
    Object.defineProperty(own, 'checkLimit', {
      value: ownCheck,
      configurable: true,
      enumerable: true,
      writable: false
    })
    Object.defineProperty(own, 'setLimit', {
      value: ownSet,
      configurable: true,
      enumerable: false,
      writable: true
    })
    const checkDescriptor = Object.getOwnPropertyDescriptor(own, 'checkLimit')
    const setDescriptor = Object.getOwnPropertyDescriptor(own, 'setLimit')
    const ownResult = install(own)

    expect(ownResult.restore()).toBe('restored')
    expect(Object.getOwnPropertyDescriptor(own, 'checkLimit')).toEqual(checkDescriptor)
    expect(Object.getOwnPropertyDescriptor(own, 'setLimit')).toEqual(setDescriptor)
  })

  it('reports conflict without overwriting a third-party replacement', () => {
    const loader = new FakeHostLoader()
    const result = install(loader)
    const thirdParty = vi.fn(() => true)
    Object.defineProperty(loader, 'checkLimit', {
      configurable: true,
      value: thirdParty,
      writable: true
    })

    expect(result.restore()).toBe('conflict')
    expect(result.restore()).toBe('noop')
    expect(loader.checkLimit).toBe(thirdParty)
    expect(Object.hasOwn(loader, 'setLimit')).toBe(false)
  })
})

describe('JiuLi changePlugin trampoline', () => {
  const runtime = getRuntime()

  afterEach(() => {
    runtime.switchPhase = 'idle'
    runtime.admittingNewTasks = false
    runtime.deactivated = false
    runtime.deactivationReason = undefined
    runtime.generation = 0
    runtime.lastUnloadedGeneration = -1
    runtime.nativeUnloadPending = false
    runtime.stagedActivation = undefined
    runtime.disposers.clear()
  })

  it('冷启动只认本 key 已收尾且逐项匹配导出类的注册表', () => {
    const key = 'kkk'
    const apps = { admin: class {}, help: class {} }
    const admin = { key, class: apps.admin }
    const help = { key, class: apps.help }
    const other = { key: 'other', class: apps.help }
    const loader = {
      taskMap: new Map(),
      loadKey: vi.fn(),
      unloadPlugin: vi.fn(),
      importPlugin: vi.fn(),
      loadPlugin: vi.fn(),
      changePlugin: vi.fn(),
      priority: [admin, help],
      load_time: { other: 1 } as Record<string, number>
    }
    const patch = installHostLoaderPatch({ loader, pluginKey: key })
    expect(patch.isRegistrationComplete?.(apps)).toBe(false)
    loader.load_time[key] = 0
    loader.priority = []
    expect(patch.isRegistrationComplete?.({})).toBe(false)
    expect(patch.isRegistrationComplete?.(apps)).toBe(false)
    loader.priority = [admin, other]
    expect(patch.isRegistrationComplete?.(apps)).toBe(false)
    loader.priority = [admin, { key, class: class {} }]
    expect(patch.isRegistrationComplete?.(apps)).toBe(false)
    loader.priority = [admin, admin]
    expect(patch.isRegistrationComplete?.(apps)).toBe(false)
    loader.priority = [help, other, admin]
    expect(patch.isRegistrationComplete?.(apps)).toBe(true)
    patch.restore()
  })

  it('activates only after the matching native changePlugin resolves true', async () => {
    let finishChange!: (success: boolean) => void
    let forwarded: unknown[] = []
    const pendingChange = new Promise<boolean>(resolve => { finishChange = resolve })
    const activate = vi.fn(async () => {})
    runtime.generation = 1
    runtime.lastUnloadedGeneration = 0

    const originalChangePlugin = vi.fn((...args: unknown[]) => {
      forwarded = args
      runtime.stagedActivation = { generation: runtime.generation, activate }
      patch.restore()
      return pendingChange
    })
    const loader = {
      taskMap: new Map(),
      loadKey: vi.fn(),
      unloadPlugin: vi.fn(),
      importPlugin: vi.fn(),
      loadPlugin: vi.fn(),
      changePlugin: originalChangePlugin
    }
    const patch = installHostLoaderPatch({ loader })

    expect(patch).toMatchObject({ installed: true, isJiuLi: true, changePluginInstalled: true })
    const key = basename(PluginPath)
    const result = loader.changePlugin(key, 'next', { force: true })
    await vi.waitFor(() => expect(originalChangePlugin).toHaveBeenCalledOnce())

    expect(originalChangePlugin.mock.instances[0]).toBe(loader)
    expect(forwarded).toEqual([key, 'next', { force: true }])
    expect(activate).not.toHaveBeenCalled()

    finishChange(true)
    await expect(result).resolves.toBe(true)
    expect(activate).toHaveBeenCalledOnce()
  })

  it('passes other plugin keys through without changing generation or activation state', async () => {
    const activate = vi.fn(async () => {})
    const originalChangePlugin = vi.fn(async function (this: unknown, ..._args: unknown[]) { return true })
    const loader = {
      taskMap: new Map(),
      loadKey: vi.fn(),
      unloadPlugin: vi.fn(),
      importPlugin: vi.fn(),
      loadPlugin: vi.fn(),
      changePlugin: originalChangePlugin
    }
    runtime.generation = 4
    runtime.lastUnloadedGeneration = 2
    runtime.stagedActivation = { generation: 4, activate }
    const patch = installHostLoaderPatch({ loader, pluginKey: 'owned-plugin' })

    await expect(loader.changePlugin('other-plugin', 'arg')).resolves.toBe(true)

    expect(originalChangePlugin).toHaveBeenCalledWith('other-plugin', 'arg')
    expect(runtime.generation).toBe(4)
    expect(runtime.switchPhase).toBe('idle')
    expect(activate).not.toHaveBeenCalled()
    expect(patch.restore()).toBe('restored')
  })

  it('leaves the generation stopped when the native changePlugin returns false', async () => {
    const activate = vi.fn(async () => {})
    const originalChangePlugin = vi.fn(async (_key: string) => {
      runtime.stagedActivation = { generation: runtime.generation, activate }
      return false
    })
    const loader = {
      taskMap: new Map(),
      loadKey: vi.fn(),
      unloadPlugin: vi.fn(),
      importPlugin: vi.fn(),
      loadPlugin: vi.fn(),
      changePlugin: originalChangePlugin
    }
    runtime.generation = 1
    runtime.lastUnloadedGeneration = 0
    const patch = installHostLoaderPatch({ loader, pluginKey: 'owned-plugin' })

    await expect(loader.changePlugin('owned-plugin')).resolves.toBe(false)

    expect(runtime.switchPhase).toBe('partial_stopped')
    expect(runtime.deactivated).toBe(true)
    expect(runtime.admittingNewTasks).toBe(false)
    expect(runtime.nativeUnloadPending).toBe(false)
    expect(activate).not.toHaveBeenCalled()
    expect(patch.restore()).toBe('restored')
  })

  it('waits for async activate completion before changePlugin resolves true', async () => {
    let finishActivate!: () => void
    let activationDone = false
    const activate = vi.fn(() => new Promise<void>(resolve => {
      finishActivate = () => {
        activationDone = true
        resolve()
      }
    }))
    const originalChangePlugin = vi.fn(async (_key: string) => {
      runtime.stagedActivation = { generation: runtime.generation, activate }
      return true
    })
    const loader = {
      taskMap: new Map(),
      loadKey: vi.fn(),
      unloadPlugin: vi.fn(),
      importPlugin: vi.fn(),
      loadPlugin: vi.fn(),
      changePlugin: originalChangePlugin
    }
    runtime.generation = 1
    runtime.lastUnloadedGeneration = 0
    installHostLoaderPatch({ loader, pluginKey: 'owned-plugin' })

    let resolved = false
    const pending = Promise.resolve(loader.changePlugin('owned-plugin')).then(value => {
      resolved = true
      return value
    })
    await vi.waitFor(() => expect(activate).toHaveBeenCalledOnce())
    expect(resolved).toBe(false)

    finishActivate()
    await expect(pending).resolves.toBe(true)
    expect(activationDone).toBe(true)
    expect(runtime.nativeUnloadPending).toBe(false)
  })

  it('enters partial_stopped without activating when originalChangePlugin rejects or sibling app fails', async () => {
    const activate = vi.fn(async () => {})
    const boom = new Error('import crashed')
    const throwingLoader = {
      taskMap: new Map(),
      loadKey: vi.fn(),
      unloadPlugin: vi.fn(),
      importPlugin: vi.fn(),
      loadPlugin: vi.fn(),
      changePlugin: vi.fn(async (_key: string) => {
        runtime.stagedActivation = { generation: runtime.generation, activate }
        throw boom
      })
    }
    runtime.generation = 1
    runtime.lastUnloadedGeneration = 0
    installHostLoaderPatch({ loader: throwingLoader, pluginKey: 'owned-plugin' })

    await expect(throwingLoader.changePlugin('owned-plugin')).rejects.toThrow('import crashed')
    expect(runtime.switchPhase).toBe('partial_stopped')
    expect(runtime.deactivated).toBe(true)
    expect(runtime.admittingNewTasks).toBe(false)
    expect(runtime.nativeUnloadPending).toBe(false)
    expect(activate).not.toHaveBeenCalled()

    runtime.switchPhase = 'idle'
    runtime.deactivated = false
    runtime.generation = 2
    runtime.lastUnloadedGeneration = 1
    const siblingFailLoader = {
      taskMap: new Map(),
      loadKey: vi.fn(),
      unloadPlugin: vi.fn(),
      importPlugin: vi.fn(),
      loadPlugin: vi.fn(),
      changePlugin: vi.fn(async (_key: string) => {
        runtime.stagedActivation = { generation: runtime.generation, activate }
        runtime.switchPhase = 'partial_stopped'
        return true
      })
    }
    installHostLoaderPatch({ loader: siblingFailLoader, pluginKey: 'owned-plugin' })

    await expect(siblingFailLoader.changePlugin('owned-plugin')).resolves.toBe(false)
    expect(runtime.switchPhase).toBe('partial_stopped')
    expect(runtime.deactivated).toBe(true)
    expect(activate).not.toHaveBeenCalled()
  })

  it('reports isJiuLi true and changePluginInstalled false when changePlugin cannot be patched', () => {
    const loader: Record<string, unknown> = {
      taskMap: new Map(),
      loadKey: vi.fn(),
      unloadPlugin: vi.fn(),
      importPlugin: vi.fn(),
      loadPlugin: vi.fn()
    }
    Object.defineProperty(loader, 'changePlugin', {
      configurable: false,
      writable: false,
      value: vi.fn()
    })

    const patch = installHostLoaderPatch({ loader, pluginKey: 'owned-plugin' })

    expect(patch).toMatchObject({
      installed: false,
      isJiuLi: true,
      changePluginInstalled: false
    })
    expect(patch.restore()).toBe('noop')
  })
})

describe('host loader patch via dynamic host import', () => {
  // vitest 的 module runner 会把源码里相对路径的动态导入截到 vite 根，实际请求的 url 是
  // /lib/plugins/loader.js；真实相对路径一并注册，将来 vitest 解析到真实文件时替身仍然命中
  const hostLoaderUrls = ['/lib/plugins/loader.js', '../../../../lib/plugins/loader.js']
  const mockHostLoader = (factory: () => Record<string, unknown>): void => {
    for (const url of hostLoaderUrls) vi.doMock(url, factory)
  }

  afterEach(() => {
    for (const url of hostLoaderUrls) vi.doUnmock(url)
  })

  it('never rejects and reports a generic install failure when the host loader cannot be imported', async () => {
    mockHostLoader(() => { throw new Error('host loader exploded') })
    const warn = vi.fn()

    const result = await installHostLoaderPatch({ warn })

    expect(result.installed).toBe(false)
    expect(result.restore()).toBe('noop')
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain('安装宿主 loader 补丁失败')
  })

  it('reports the same generic failure with the error message when installing on the imported loader throws', async () => {
    mockHostLoader(() => ({
      default: { get groupCD () { throw new Error('loader getter exploded') } }
    }))
    const warn = vi.fn()

    const result = await installHostLoaderPatch({ warn })

    expect(result.installed).toBe(false)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain('安装宿主 loader 补丁失败')
    expect(warn.mock.calls[0]?.[0]).toContain('loader getter exploded')
  })
})

describe('热重载的装卸顺序', () => {
  it('旧代 restore → 新代 install：补丁回到新代手里', () => {
    const loader = new FakeHostLoader()
    const pristineCheck = loader.checkLimit

    const old = install(loader)
    expect(old.installed).toBe(true)

    // 正确顺序：先撤旧代
    expect(old.restore()).toBe('restored')
    expect(loader.checkLimit).toBe(pristineCheck)

    const fresh = install(loader)
    expect(fresh.installed).toBe(true)
    expect(loader.checkLimit).not.toBe(pristineCheck)
    // 新代自己的句柄能干净撤下来，说明补丁确实归新代所有
    expect(fresh.restore()).toBe('restored')
    expect(loader.checkLimit).toBe(pristineCheck)
  })

  it('顺序反了的话新代拿到的是旧代的句柄，旧代一撤补丁就没了', () => {
    const loader = new FakeHostLoader()
    const pristineCheck = loader.checkLimit

    const old = install(loader)
    // 错误顺序：旧代还没撤就先装新代。marker 仍然有效，于是这里复用的是旧代那份 restore
    const fresh = install(loader)
    expect(fresh.installed).toBe(true)

    // 旧代随后一撤，补丁整个消失 —— 新代以为自己装上了，实际 singleCD 放行已经失效。
    // 这就是「必须旧代 restore → 新代 install」的原因。
    expect(old.restore()).toBe('restored')
    expect(loader.checkLimit).toBe(pristineCheck)
    expect(fresh.restore()).toBe('noop')
  })

  it('补丁被第三方换掉后撤销报 conflict，留给调用点打日志', () => {
    const loader = new FakeHostLoader()
    const result = install(loader)

    const thirdParty = vi.fn()
    loader.checkLimit = thirdParty as unknown as typeof loader.checkLimit

    expect(result.restore()).toBe('conflict')
    // 不覆盖别人的替换
    expect(loader.checkLimit).toBe(thirdParty)
  })
})
