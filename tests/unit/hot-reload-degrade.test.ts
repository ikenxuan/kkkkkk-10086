import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** `node:module` 的替身：要模拟「这个 Node 没有 registerHooks」和「装钩子时抛错」两种 */
const registerHooks = vi.hoisted(() => vi.fn())
vi.mock('node:module', () => ({ registerHooks }))

const loggerMock = vi.hoisted(() => ({
  trace: vi.fn(), debug: vi.fn(), mark: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn()
}))
vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: loggerMock }))

const sendToMasters = vi.hoisted(() => vi.fn(async (_message: unknown): Promise<Array<string | number> | undefined> => []))
vi.mock('../../src/module/utils/host/master-message', () => ({ sendToMasters }))

const runtimeKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')

const resetRuntime = (): void => {
  delete (globalThis as Record<PropertyKey, unknown>)[runtimeKey]
}

/** `process.versions.node` 是只读的，只能用 defineProperty 临时改 */
const withNodeVersion = async (version: string, fn: () => Promise<void> | void): Promise<void> => {
  const original = process.versions.node
  Object.defineProperty(process.versions, 'node', { value: version, configurable: true })
  try {
    await fn()
  } finally {
    Object.defineProperty(process.versions, 'node', { value: original, configurable: true })
  }
}

/**
 * 让 `node:module` 整个没有 registerHooks 导出，结束后换回带替身的形状。
 * 键要留着、值给 undefined：mock 成 `({})` 时 vitest 的代理一读缺失键就抛 No export defined，真实 Node 的命名空间只会给 undefined。
 */
const withoutRegisterHooks = async (fn: () => Promise<void> | void): Promise<void> => {
  vi.doMock('node:module', () => ({ registerHooks: undefined }))
  try {
    await fn()
  } finally {
    vi.doMock('node:module', () => ({ registerHooks }))
  }
}

let originalRuntime: PropertyDescriptor | undefined

beforeEach(() => {
  originalRuntime = Object.getOwnPropertyDescriptor(globalThis, runtimeKey)
  resetRuntime()
  vi.resetAllMocks()
  vi.resetModules()
})

afterEach(() => {
  if (originalRuntime) Object.defineProperty(globalThis, runtimeKey, originalRuntime)
  else resetRuntime()
  vi.resetAllMocks()
})

describe('Node 版本不足时降级', () => {
  it('低于 22.15 时不装钩子，只提示升级，不抛错', async () => {
    await withNodeVersion('22.14.0', async () => {
      const { installGenerationHooks, isHotReloadSupported } = await import('../../src/module/hot-reload/hooks')

      expect(isHotReloadSupported()).toBe(false)
      expect(installGenerationHooks()).toBe(false)
      // 热重载是增益功能，装不上也不能让整个插件加载不起来
      expect(registerHooks).not.toHaveBeenCalled()

      const notice = loggerMock.info.mock.calls.map(call => String(call[0])).join('\n')
      expect(notice).toContain('22.15.0')
      expect(notice).toContain('22.14.0')
    })
  })

  it('版本不足时 reloadPlugin 明确拒绝，不去 import 入口', async () => {
    await withNodeVersion('22.14.0', async () => {
      const { reloadPlugin } = await import('../../src/module/hot-reload/reload')
      const result = await reloadPlugin()

      expect(result.ok).toBe(false)
      expect(result.reason).toContain('22.15.0')
      expect(result.generation).toBe(0)
      expect(result.disposed).toBe(0)
      expect(result.tornDown).toBe(false)
    })
  })

  it('满足版本时装一次钩子，重复调用不叠加', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { installGenerationHooks } = await import('../../src/module/hot-reload/hooks')

      expect(installGenerationHooks()).toBe(true)
      expect(installGenerationHooks()).toBe(true)
      // 跳板只挂一次，换代只换规则
      expect(registerHooks).toHaveBeenCalledTimes(1)
    })
  })

  it('旧 runtime 已装 H0 时仍补装一次跳板', async () => {
    await withNodeVersion('22.18.0', async () => {
      (globalThis as Record<PropertyKey, unknown>)[runtimeKey] = {
        generation: 0,
        disposers: new Map(),
        hooksInstalled: true,
        supported: true,
        reloading: false
      }
      const { installGenerationHooks } = await import('../../src/module/hot-reload/hooks')

      expect(installGenerationHooks()).toBe(true)
      expect(installGenerationHooks()).toBe(true)
      expect(registerHooks).toHaveBeenCalledTimes(1)
    })
  })

  it('registerHooks 抛错时降级而不是崩', async () => {
    registerHooks.mockImplementationOnce(() => { throw new Error('hooks 被环境摘掉了') })
    await withNodeVersion('22.18.0', async () => {
      const { installGenerationHooks } = await import('../../src/module/hot-reload/hooks')
      expect(installGenerationHooks()).toBe(false)
      expect(loggerMock.error).toHaveBeenCalled()
    })
  })

  it('registerHooks 抛错之后再 #kkk重载，回复不说版本不够', async () => {
    registerHooks.mockImplementationOnce(() => { throw new Error('hooks 被环境摘掉了') })
    await withNodeVersion('22.18.0', async () => {
      const { installGenerationHooks } = await import('../../src/module/hot-reload/hooks')
      const { reloadPlugin } = await import('../../src/module/hot-reload/reload')
      expect(installGenerationHooks()).toBe(false)

      // 抛错把跨代的 supported 记成 false，之后每次重载都在第一道闸门被拦
      const result = await reloadPlugin()
      expect(result.ok).toBe(false)
      expect(result.reason).toContain('registerHooks')
      expect(result.reason).not.toContain('低于')
    })
  })

  it('22.12 上 node:module 根本没有 registerHooks 导出时照样降级，不抛错', async () => {
    await withoutRegisterHooks(async () => {
      await withNodeVersion('22.12.0', async () => {
        const { installGenerationHooks, isHotReloadSupported } = await import('../../src/module/hot-reload/hooks')

        expect(isHotReloadSupported()).toBe(false)
        expect(installGenerationHooks()).toBe(false)
        const notice = loggerMock.info.mock.calls.map(call => String(call[0])).join('\n')
        expect(notice).toContain('22.12.0')
      })
    })
  })

  it('版本够但导出被摘掉时只靠函数判断降级', async () => {
    await withoutRegisterHooks(async () => {
      await withNodeVersion('22.18.0', async () => {
        const { installGenerationHooks, isHotReloadSupported } = await import('../../src/module/hot-reload/hooks')

        // 版本闸门放行，这里能拦住的只有 typeof 那一道
        expect(isHotReloadSupported()).toBe(false)
        expect(installGenerationHooks()).toBe(false)
        expect(loggerMock.error).not.toHaveBeenCalled()
        // 版本是够的，再叫用户「升级 Node」就是一条无效指令
        const notice = loggerMock.info.mock.calls.map(call => String(call[0])).join('\n')
        expect(notice).toContain('registerHooks')
        expect(notice).not.toContain('低于')
      })
    })
  })

  it('版本够但导出被摘掉时 reloadPlugin 的拒绝原因不说版本不够', async () => {
    await withoutRegisterHooks(async () => {
      await withNodeVersion('22.18.0', async () => {
        const { reloadPlugin } = await import('../../src/module/hot-reload/reload')
        const result = await reloadPlugin()

        expect(result.ok).toBe(false)
        expect(result.reason).toContain('registerHooks')
        expect(result.reason).not.toContain('低于')
      })
    })
  })

  it('换回带 registerHooks 的形状后照常装钩子', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { installGenerationHooks } = await import('../../src/module/hot-reload/hooks')
      expect(installGenerationHooks()).toBe(true)
      expect(registerHooks).toHaveBeenCalledTimes(1)
    })
  })
})

describe('resolve 钩子的行为', () => {
  /** 取出注册进去的那个 resolve 钩子，直接拿假的 nextResolve 驱动它 */
  const captureResolveHook = async (): Promise<
    (specifier: string, context: { parentURL?: string }, next: (s: string, c: unknown) => { url: string }) => { url: string }
  > => {
    const { installGenerationHooks } = await import('../../src/module/hot-reload/hooks')
    installGenerationHooks()
    const hooks = registerHooks.mock.calls[0]?.[0] as {
      resolve: (specifier: string, context: { parentURL?: string }, next: (s: string, c: unknown) => { url: string }) => { url: string }
    }
    return hooks.resolve
  }

  it('第 0 代不打标：启动时的 URL 保持原样，免得平白多一层查询参数', async () => {
    await withNodeVersion('22.18.0', async () => {
      const resolve = await captureResolveHook()
      const { CodePath } = await import('../../src/dir')
      const { pathToFileURL } = await import('node:url')
      const target = pathToFileURL(`${CodePath}/module/utils/config/Config.js`).href

      const result = resolve('./Config.js', {}, () => ({ url: target }))
      expect(result.url).toBe(target)
    })
  })

  it('换代后给插件模块打标，放过第三方包', async () => {
    await withNodeVersion('22.18.0', async () => {
      const resolve = await captureResolveHook()
      const { CodePath } = await import('../../src/dir')
      const { pathToFileURL } = await import('node:url')
      const runtime = (globalThis as unknown as Record<PropertyKey, { generation: number }>)[runtimeKey]!
      runtime.generation = 4

      const own = pathToFileURL(`${CodePath}/module/utils/config/Config.js`).href
      expect(resolve('./Config.js', {}, () => ({ url: own })).url).toContain('kkk=4')

      const dep = pathToFileURL(`${CodePath}/../node_modules/@ikenxuan/amagi/index.js`).href
      expect(resolve('@ikenxuan/amagi', {}, () => ({ url: dep })).url).toBe(dep)
    })
  })

  it('子模块跟随父模块的代次，而不是当前代', async () => {
    await withNodeVersion('22.18.0', async () => {
      const resolve = await captureResolveHook()
      const { CodePath } = await import('../../src/dir')
      const { pathToFileURL } = await import('node:url')
      const runtime = (globalThis as unknown as Record<PropertyKey, { generation: number }>)[runtimeKey]!
      runtime.generation = 9

      const parent = `${pathToFileURL(`${CodePath}/apps/tools.js`).href}?kkk=2`
      const child = pathToFileURL(`${CodePath}/module/utils/config/Config.js`).href
      // 同一张模块图里混代会让同一个单例存两份
      expect(resolve('./Config.js', { parentURL: parent }, () => ({ url: child })).url).toContain('kkk=2')
    })
  })

  it('原始 specifier 的新代次覆盖旧钩子改写后的 URL', async () => {
    await withNodeVersion('22.18.0', async () => {
      const resolve = await captureResolveHook()
      const { CodePath } = await import('../../src/dir')
      const { pathToFileURL } = await import('node:url')
      const { readGeneration } = await import('../../src/module/hot-reload/runtime')
      const entry = pathToFileURL(`${CodePath}/index.js`).href
      const parent = `${pathToFileURL(`${CodePath}/module/hot-reload/reload.js`).href}?kkk=2`

      const result = resolve(`${entry}?kkk=3`, { parentURL: parent }, () => ({ url: `${entry}?kkk=2` }))
      expect(readGeneration(result.url)).toBe(3)
    })
  })

  it('跳板每次 resolve 都现取 runtime 规则', async () => {
    await withNodeVersion('22.18.0', async () => {
      const resolve = await captureResolveHook()
      const { getRuntime } = await import('../../src/module/hot-reload/runtime')
      getRuntime().resolveHook = () => ({ url: 'file:///stub' })

      const result = resolve('./a.js', {}, () => ({ url: 'file:///original' }))
      expect(result.url).toBe('file:///stub')
    })
  })

  it('换代更新规则引用但不叠加跳板', async () => {
    await withNodeVersion('22.18.0', async () => {
      await captureResolveHook()
      const { getRuntime } = await import('../../src/module/hot-reload/runtime')
      const r1 = getRuntime().resolveHook

      vi.resetModules()
      const { installGenerationHooks } = await import('../../src/module/hot-reload/hooks')
      expect(installGenerationHooks()).toBe(true)
      const r2 = getRuntime().resolveHook

      expect(r2).not.toBe(r1)
      expect(registerHooks).toHaveBeenCalledTimes(1)
    })
  })
})

describe('reloadPlugin 编排顺序', () => {
  /** 入口一跑就会初始化数据库、装宿主补丁、起 API 服务，单测里只能注入替身 */
  const loadReload = async () => await import('../../src/module/hot-reload/reload')

  it('先撤旧代再进新代，且入口 URL 带新代次', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const { registerDisposer } = await import('../../src/module/hot-reload/disposers')

      const order: string[] = []
      registerDisposer('patch', () => { order.push('dispose') })

      let seenUrl = ''
      const result = await reloadPlugin({
        importEntry: async url => {
          order.push('import')
          seenUrl = url
          return {}
        }
      })

      expect(result.ok).toBe(true)
      expect(result.generation).toBe(1)
      expect(result.disposed).toBe(1)
      // 顺序反了的话新代会在旧代的补丁、端口监听、录制队列都还在的前提下装第二份
      expect(order).toEqual(['dispose', 'import'])
      expect(seenUrl).toContain('kkk=1')
      // 插件根的 index.js 只有一行 re-export，它自己不参与换代，所以必须直接进 lib/index.js
      expect(seenUrl).toMatch(/index\.js/)
    })
  })

  it('代次钩子未就位', async () => {
    await withNodeVersion('22.18.0', async () => {
      (globalThis as Record<PropertyKey, unknown>)[runtimeKey] = {
        generation: 0,
        disposers: new Map(),
        hooksInstalled: true,
        supported: true,
        reloading: false
      }
      registerHooks.mockImplementationOnce(() => { throw new Error('hooks 被环境摘掉了') })
      const { reloadPlugin } = await loadReload()
      const { registerDisposer } = await import('@/module/hot-reload/disposers')
      const dispose = vi.fn()
      const importEntry = vi.fn(async () => ({}))
      registerDisposer('old-service', dispose)

      const result = await reloadPlugin({ importEntry })

      expect(result.ok).toBe(false)
      expect(result.reason).toContain('代次钩子未就位')
      expect(dispose).not.toHaveBeenCalled()
      expect(importEntry).not.toHaveBeenCalled()
      expect(result.tornDown).toBe(false)
    })
  })

  it('入口加载失败时如实返回，不把异常抛给调用点', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()

      const result = await reloadPlugin({
        importEntry: async () => { throw new Error('新代有语法错误') }
      })

      expect(result.ok).toBe(false)
      expect(result.reason).toContain('新代有语法错误')
      expect(loggerMock.error).toHaveBeenCalled()
      expect(result.tornDown).toBe(true)
    })
  })

  it('拒绝重入：第二次重载不会和第一次交错', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const { registerDisposer } = await import('../../src/module/hot-reload/disposers')

      let releaseDisposer: (() => void) | undefined
      registerDisposer('slow', async () => {
        await new Promise<void>(resolve => { releaseDisposer = resolve })
      })

      const first = reloadPlugin({ importEntry: async () => ({}) })
      // 等第一次真的卡在 disposer 上，而不是数事件循环回合
      await vi.waitFor(() => expect(releaseDisposer).toBeTypeOf('function'))

      const second = await reloadPlugin({ importEntry: async () => ({}) })
      expect(second.ok).toBe(false)
      expect(second.reason).toContain('已有一次重载正在进行')

      releaseDisposer?.()
      expect((await first).ok).toBe(true)
      expect(second.tornDown).toBe(false)
    })
  })

  it('重载成功后代次单调递增', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const { currentGeneration } = await import('../../src/module/hot-reload/runtime')

      expect(currentGeneration()).toBe(0)
      expect((await reloadPlugin({ importEntry: async () => ({}) })).generation).toBe(1)
      expect((await reloadPlugin({ importEntry: async () => ({}) })).generation).toBe(2)
      expect(currentGeneration()).toBe(2)
    })
  })

  it('入口进完了才驱动宿主，结果挂在 host 上', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()

      const order: string[] = []
      const result = await reloadPlugin({
        importEntry: async () => { order.push('import'); return {} },
        reloadHost: async () => {
          order.push('host')
          return { status: 'reloaded' as const, registered: 6 }
        }
      })

      // 反过来的话宿主那次 import 会真把入口副作用（建库、装补丁、起服务）跑第二遍
      expect(order).toEqual(['import', 'host'])
      expect(result.host).toEqual({ status: 'reloaded', registered: 6 })
      expect(result.tornDown).toBe(true)
    })
  })

  it('宿主那步降级或回滚都不翻 ok', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()

      for (const status of ['unsupported', 'rolledBack'] as const) {
        const result = await reloadPlugin({
          importEntry: async () => ({}),
          reloadHost: async () => ({ status, reason: '宿主换了形状', registered: 0 })
        })
        // 模块代次已经换成功了，命令表照旧不等于重载失败
        expect(result.ok).toBe(true)
        expect(result.host?.status).toBe(status)
      }
    })
  })

  it('宿主那步抛错被收成 failed，不冒泡掀掉整次重载', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()

      const result = await reloadPlugin({
        importEntry: async () => ({}),
        reloadHost: async () => { throw new Error('宿主 loader 炸了') }
      })

      // 旧代的副作用早撤了，这里让异常漏出去等于回不去也没重建
      expect(result.ok).toBe(true)
      expect(result.host).toEqual({ status: 'failed', reason: '宿主 loader 炸了', registered: 0 })
    })
  })

  it('入口失败时根本不碰宿主', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()

      const reloadHost = vi.fn(async () => ({ status: 'reloaded' as const, registered: 1 }))
      const result = await reloadPlugin({
        importEntry: async () => { throw new Error('新代有语法错误') },
        reloadHost
      })

      expect(result.ok).toBe(false)
      expect(result.host).toBeUndefined()
      // 新代都没进来，卸了旧 app 再拿新代注册只会把命令表也一起弄坏
      expect(reloadHost).not.toHaveBeenCalled()
    })
  })

  it('只注入 importEntry 时整步跳过，不放行真实宿主通路', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()

      // 真实 reloadHostPlugin 自己就是一次真实入口 import，替身会被它绕过去
      const result = await reloadPlugin({ importEntry: async () => ({}) })
      expect(result.ok).toBe(true)
      expect(result.host).toBeUndefined()
    })
  })

  it('入口返回的 apps 透传给宿主调用', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      class A { name = 'kkkA' }
      const apps = { kkkA: A }
      const order: string[] = []
      const reloadHost = vi.fn(async (_apps?: Record<string, unknown>) => {
        order.push('host')
        return { status: 'reloaded' as const, registered: 1 }
      })

      await reloadPlugin({
        importEntry: async () => { order.push('import'); return { apps } },
        reloadHost
      })

      expect(reloadHost).toHaveBeenCalledTimes(1)
      expect(reloadHost).toHaveBeenCalledWith(apps)
      expect(reloadHost.mock.calls[0]?.[0]).toBe(apps)
      expect(order).toEqual(['import', 'host'])
    })
  })

  it('旧 admin 换类成功后私聊一次定时任务仍旧的提示', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const { getRuntime } = await import('@/module/hot-reload/runtime')
      const runtime = getRuntime()
      const host = { status: 'reloaded' as const, swapped: true as const, registered: 2 }
      const baseline = { ok: true, generation: 1, disposed: 0, failed: 0, tornDown: true, host }
      const { promise: sending, resolve: releaseSending } = Promise.withResolvers<Awaited<ReturnType<typeof sendToMasters>>>()
      sendToMasters.mockReturnValueOnce(sending)

      let returned = false
      const reloading = reloadPlugin({ importEntry: async () => ({}), reloadHost: async () => host }).then(result => {
        returned = true
        return result
      })

      try {
        await vi.waitFor(() => {
          expect(returned).toBe(true)
          expect(runtime.reloading).toBe(false)
        }, { timeout: 1000 })
        const result = await reloading

        expect(sendToMasters).toHaveBeenCalledTimes(1)
        const notice = sendToMasters.mock.calls[0]?.[0]
        expect(notice).toMatch(/^\[/)
        expect(notice).toContain('#kkk重载 已把消息命令换到新版（2 个 app）')
        expect(notice).toContain('推送、清缓存、检查更新这些定时任务仍是旧版，要重启 Bot 才换')
        expect(result).toStrictEqual(baseline)
      } finally {
        releaseSending([])
        await sending
        await reloading
      }
    })
  })

  it('新 admin 自己解释换类后不再私聊', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const host = { status: 'reloaded' as const, swapped: true as const, registered: 2 }
      const baseline = { ok: true, generation: 1, disposed: 0, failed: 0, tornDown: true, host }
      sendToMasters.mockResolvedValueOnce([])

      const result = await reloadPlugin({
        importEntry: async () => ({}),
        reloadHost: async () => host,
        callerExplainsSwap: true
      })

      expect(sendToMasters).not.toHaveBeenCalled()
      expect(result).toStrictEqual(baseline)
    })
  })

  it('TRSS 重建不发送 Miao 定时任务提示', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const host = { status: 'reloaded' as const, registered: 2 }
      const baseline = { ok: true, generation: 1, disposed: 0, failed: 0, tornDown: true, host }
      sendToMasters.mockResolvedValueOnce([])

      const result = await reloadPlugin({ importEntry: async () => ({}), reloadHost: async () => host })

      expect(sendToMasters).not.toHaveBeenCalled()
      expect(result).toStrictEqual(baseline)
    })
  })

  it('换类提示私聊抛错只记 warn，不改变重载结果', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const host = { status: 'reloaded' as const, swapped: true as const, registered: 2 }
      const baseline = { ok: true, generation: 1, disposed: 0, failed: 0, tornDown: true, host }
      const error = new Error('send boom')
      sendToMasters.mockRejectedValueOnce(error)

      const result = await reloadPlugin({ importEntry: async () => ({}), reloadHost: async () => host })

      expect(result).toStrictEqual(baseline)
      await vi.waitFor(() => {
        expect(loggerMock.warn).toHaveBeenCalledWith('[热重载] 换类后的定时任务提示私聊失败', error)
      })
    })
  })

  it('部分主人没收到换类提示时 warn 使用对应标签', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const host = { status: 'reloaded' as const, swapped: true as const, registered: 2 }
      const baseline = { ok: true, generation: 1, disposed: 0, failed: 0, tornDown: true, host }
      sendToMasters.mockResolvedValueOnce(['10001'])

      const result = await reloadPlugin({ importEntry: async () => ({}), reloadHost: async () => host })

      expect(result).toStrictEqual(baseline)
      await vi.waitFor(() => {
        expect(loggerMock.warn).toHaveBeenCalledWith('[热重载] 换类后的定时任务提示没能私聊到主人 10001')
      })
    })
  })
})
