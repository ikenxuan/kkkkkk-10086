import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { HostReloadResult } from '../../src/module/hot-reload/host-reload'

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

  describe('模板 bundle 最终 URL', () => {
    const pluginPath = join(tmpdir(), 'kkk-template-url-hook')
    const codePath = join(pluginPath, 'lib')
    const bundle = pathToFileURL(join(codePath, 'react-template', 'index.mjs')).href
    const parent = pathToFileURL(join(codePath, 'module', 'utils', 'react-template', 'registry.js')).href

    beforeEach(() => {
      vi.doMock('@/dir', () => ({ PluginPath: pluginPath, CodePath: codePath }))
    })

    afterEach(() => {
      vi.doUnmock('@/dir')
      vi.resetModules()
    })

    it('U1 两代相同 v 复用完整 URL，不同 v 保留区别', async () => {
      await withNodeVersion('22.18.0', async () => {
        const resolve = await captureResolveHook()
        const { getRuntime } = await import('@/module/hot-reload/runtime')
        const urls: string[] = []

        for (const generation of [1, 2]) {
          getRuntime().generation = generation
          const context = { parentURL: `${parent}?kkk=${generation}` }
          for (const version of [11, 12]) {
            const specifier = `${bundle}?v=${version}`
            const resolved = { url: specifier, format: 'module', shortCircuit: true }
            const nextResolve = vi.fn(() => resolved)
            const result = resolve(specifier, context, nextResolve)

            expect(result.url).toBe(specifier)
            expect(result).toBe(resolved)
            expect(nextResolve).toHaveBeenCalledTimes(1)
            expect(nextResolve).toHaveBeenCalledWith(specifier, context)
            urls.push(result.url)
          }
        }
        expect(urls).toEqual([`${bundle}?v=11`, `${bundle}?v=12`, `${bundle}?v=11`, `${bundle}?v=12`])
      })
    })

    it.each([0, 4])('U2 第 %i 代真实 H0 与未加标输入保留相同原始拼写', async generation => {
      await withNodeVersion('22.18.0', async () => {
        const resolve = await captureResolveHook()
        const { getRuntime, tagUrl } = await import('@/module/hot-reload/runtime')
        getRuntime().generation = generation
        const specifier = `${bundle}?v=11&extra=a%20b&extra=c#frag`
        const context = { parentURL: parent }
        const tagged = tagUrl(specifier, 2)
        expect(tagged).toBe(`${bundle}?v=11&extra=a+b&extra=c&kkk=2#frag`)

        for (const url of [specifier, tagged]) {
          const resolved = { url, format: 'module', shortCircuit: true }
          const nextResolve = vi.fn(() => resolved)
          expect(resolve(specifier, context, nextResolve))
            .toEqual({ url: specifier, format: 'module', shortCircuit: true })
          expect(nextResolve).toHaveBeenCalledTimes(1)
          expect(nextResolve).toHaveBeenCalledWith(specifier, context)
        }
      })
    })

    it.each([0, 4])('U2 第 %i 代清掉手填的全部 kkk，保留重复参数和 fragment', async generation => {
      await withNodeVersion('22.18.0', async () => {
        const resolve = await captureResolveHook()
        const { getRuntime } = await import('@/module/hot-reload/runtime')
        getRuntime().generation = generation
        const specifier = `${bundle}?kkk=2&v=11&extra=a%20b&kkk=9&extra=c#frag`
        const context = { parentURL: parent }
        const nextResolve = vi.fn(() => ({ url: specifier, format: 'module', shortCircuit: true }))

        expect(resolve(specifier, context, nextResolve))
          .toEqual({ url: `${bundle}?v=11&extra=a%20b&extra=c#frag`, format: 'module', shortCircuit: true })
        expect(nextResolve).toHaveBeenCalledTimes(1)
        expect(nextResolve).toHaveBeenCalledWith(specifier, context)
      })
    })

    it.each([0, 4])('U2 第 %i 代保留解析器额外添加的参数，不用原请求覆盖', async generation => {
      await withNodeVersion('22.18.0', async () => {
        const resolve = await captureResolveHook()
        const { getRuntime } = await import('@/module/hot-reload/runtime')
        getRuntime().generation = generation
        const specifier = `${bundle}?v=11&extra=a%20b&extra=c#frag`
        const context = { parentURL: parent }
        const nextResolve = vi.fn(() => ({
          url: `${bundle}?v=11&extra=a%20b&kkk=2&extra=c&extra=upstream&kkk=9#frag`,
          format: 'module',
          shortCircuit: false
        }))

        expect(resolve(specifier, context, nextResolve)).toEqual({
          url: `${bundle}?v=11&extra=a%20b&extra=c&extra=upstream#frag`,
          format: 'module',
          shortCircuit: false
        })
        expect(nextResolve).toHaveBeenCalledTimes(1)
        expect(nextResolve).toHaveBeenCalledWith(specifier, context)
      })
    })

    it.each([0, 4])('U2 第 %i 代两个已预标版本各自保留完整 v URL', async generation => {
      await withNodeVersion('22.18.0', async () => {
        const resolve = await captureResolveHook()
        const { getRuntime, tagUrl } = await import('@/module/hot-reload/runtime')
        getRuntime().generation = generation
        const context = { parentURL: parent }
        const urls: string[] = []

        for (const version of [11, 12]) {
          const specifier = `${bundle}?v=${version}&extra=a%20b&extra=c#frag`
          const nextResolve = vi.fn(() => ({
            url: tagUrl(specifier, 2),
            format: 'module',
            shortCircuit: true
          }))
          const result = resolve(specifier, context, nextResolve)

          expect(result).toEqual({ url: specifier, format: 'module', shortCircuit: true })
          expect(nextResolve).toHaveBeenCalledTimes(1)
          expect(nextResolve).toHaveBeenCalledWith(specifier, context)
          urls.push(result.url)
        }
        expect(urls).toEqual([
          `${bundle}?v=11&extra=a%20b&extra=c#frag`,
          `${bundle}?v=12&extra=a%20b&extra=c#frag`
        ])
      })
    })

    it.each([
      { name: '相对请求', specifier: './index.mjs?v=11&extra=a%20b&extra=c#frag' },
      { name: '解析目标改变', specifier: `${bundle}.other?v=11&extra=a%20b&extra=c#frag` },
      { name: 'fragment 改变', specifier: `${bundle}?v=11&extra=a%20b&extra=c#original` }
    ])('U2 $name 时以解析结果拼写为准', async ({ specifier }) => {
      await withNodeVersion('22.18.0', async () => {
        const resolve = await captureResolveHook()
        const { getRuntime, tagUrl } = await import('@/module/hot-reload/runtime')
        getRuntime().generation = 4
        const context = { parentURL: parent }
        const nextResolve = vi.fn(() => ({
          url: tagUrl(`${bundle}?v=11&extra=a%20b&extra=c#frag`, 2),
          format: 'module',
          shortCircuit: true
        }))

        expect(resolve(specifier, context, nextResolve)).toEqual({
          url: `${bundle}?v=11&extra=a+b&extra=c#frag`,
          format: 'module',
          shortCircuit: true
        })
        expect(nextResolve).toHaveBeenCalledTimes(1)
        expect(nextResolve).toHaveBeenCalledWith(specifier, context)
      })
    })

    it.each(['lib', 'src'])('U3 CodePath=%s 时相邻及近似源码仍换代，宿主和第三方不变', async codeDirectory => {
      const activeCodePath = join(pluginPath, codeDirectory)
      vi.doMock('@/dir', () => ({ PluginPath: pluginPath, CodePath: activeCodePath }))

      await withNodeVersion('22.18.0', async () => {
        const resolve = await captureResolveHook()
        const { getRuntime } = await import('@/module/hot-reload/runtime')
        getRuntime().generation = 4
        const ownPaths = [
          'react-template/other.mjs',
          'react-template/nested/index.mjs',
          'react-template-copy/index.mjs',
          'module/utils/config/Config.js'
        ]
        if (codeDirectory === 'src') ownPaths.push('react-template/index.mjs')

        for (const relative of ownPaths) {
          const url = pathToFileURL(join(activeCodePath, relative)).href
          const context = { parentURL: pathToFileURL(join(activeCodePath, 'index.js')).href }
          const nextResolve = vi.fn(() => ({ url, format: 'module', shortCircuit: true }))
          expect(resolve(url, context, nextResolve))
            .toEqual({ url: `${url}?kkk=4`, format: 'module', shortCircuit: true })
          expect(nextResolve).toHaveBeenCalledTimes(1)
          expect(nextResolve).toHaveBeenCalledWith(url, context)
        }

        for (const url of [
          pathToFileURL(join(activeCodePath, 'node_modules', 'dep', 'index.mjs')).href,
          pathToFileURL(join(pluginPath, '..', 'host', 'lib', 'loader.js')).href,
          'node:fs',
          'https://example.com/react-template/index.mjs'
        ]) {
          const context = { parentURL: parent }
          const resolved = { url, format: 'module', shortCircuit: true }
          const nextResolve = vi.fn(() => resolved)
          expect(resolve(url, context, nextResolve)).toBe(resolved)
          expect(nextResolve).toHaveBeenCalledTimes(1)
          expect(nextResolve).toHaveBeenCalledWith(url, context)
        }
      })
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

  it('宿主那步降级或回滚在撤销后转入 partial_stopped 并返回失败', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const { getRuntime } = await import('../../src/module/hot-reload/runtime')

      for (const status of ['unsupported', 'rolledBack'] as const) {
        const result = await reloadPlugin({
          importEntry: async () => ({}),
          reloadHost: async () => ({ status, reason: '宿主换了形状', registered: 0 })
        })
        expect(result.ok).toBe(false)
        expect(result.tornDown).toBe(true)
        expect(result.reason).toBe('宿主换了形状')
        expect(result.host?.status).toBe(status)
        expect(getRuntime().switchPhase).toBe('partial_stopped')
        expect(getRuntime().failedPhase).toBe('registering_host')
        expect(getRuntime().admittingNewTasks).toBe(false)
        expect(getRuntime().deactivated).toBe(true)
      }
    })
  })

  it('宿主那步抛错被收成 failed，进入 partial_stopped 且不冒泡', async () => {
    await withNodeVersion('22.18.0', async () => {
      const { reloadPlugin } = await loadReload()
      const { getRuntime } = await import('../../src/module/hot-reload/runtime')

      const result = await reloadPlugin({
        importEntry: async () => ({}),
        reloadHost: async () => { throw new Error('宿主 loader 炸了') }
      })

      expect(result.ok).toBe(false)
      expect(result.tornDown).toBe(true)
      expect(result.reason).toBe('宿主 loader 炸了')
      expect(result.host).toEqual({ status: 'failed', reason: '宿主 loader 炸了', registered: 0 })
      expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
      expect(getRuntime().switchPhase).toBe('partial_stopped')
      expect(getRuntime().failedPhase).toBe('registering_host')
      expect(getRuntime().admittingNewTasks).toBe(false)
      expect(getRuntime().deactivated).toBe(true)
      expect(getRuntime().reloading).toBe(false)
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
      expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
      expect((await import('../../src/module/hot-reload/runtime')).getRuntime().reloading).toBe(false)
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

  it('全部 app 失败时撤销事实和原聚合错误保留，宿主旧表未卸载', async () => {
    const { reloadPlugin } = await loadReload()
    const { registerDisposer } = await import('../../src/module/hot-reload/disposers')
    const { getRuntime } = await import('../../src/module/hot-reload/runtime')
    getRuntime().generation = 4
    const order: string[] = []
    const original = new Error('bad import')
    const failure = new AggregateError([original, null], 'broken.js, invalid.js')
    registerDisposer('old-service', () => { order.push('dispose') })
    registerDisposer('broken-disposer', () => { order.push('dispose-failed'); throw original })
    const oldTable = [{ name: 'old' }]
    const reloadHost = vi.fn(async () => {
      oldTable.length = 0
      return { status: 'rolledBack' as const, registered: 0 }
    })

    const result = await reloadPlugin({
      importEntry: async () => { order.push('entry'); throw failure },
      reloadHost
    })

    expect(order.indexOf('entry')).toBeGreaterThan(order.indexOf('dispose'))
    expect(order.indexOf('entry')).toBeGreaterThan(order.indexOf('dispose-failed'))
    expect(result).toEqual({ ok: false, tornDown: true, generation: 5, disposed: 1, failed: 1, reason: 'broken.js, invalid.js' })
    expect(loggerMock.error).toHaveBeenCalledWith('[热重载] 第 5 代加载失败', failure)
    expect(reloadHost).not.toHaveBeenCalled()
    expect(oldTable).toEqual([{ name: 'old' }])
    expect(getRuntime().reloading).toBe(false)
    expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 5 代）')
  })

  it('只在 TRSS 宿主完成后发一次原成功日志', async () => {
    const { reloadPlugin } = await loadReload()
    const { getRuntime } = await import('../../src/module/hot-reload/runtime')
    const host = Promise.withResolvers<HostReloadResult>()
    const entered = Promise.withResolvers<void>()
    const order: string[] = []
    const info = loggerMock.info.getMockImplementation()
    loggerMock.info.mockImplementation((message: unknown) => {
      if (message === 'kkkkkk-10086 已重载（第 1 代）') order.push('success')
    })
    const pending = reloadPlugin({
      importEntry: async () => { order.push('entry'); return { apps: { good: class {} } } },
      reloadHost: async () => {
        order.push('host-start')
        entered.resolve()
        const result = await host.promise
        order.push('host-end')
        return result
      }
    })
    try {
      await entered.promise
      expect(getRuntime().reloading).toBe(true)
      expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
      host.resolve({ status: 'reloaded', registered: 1 })
      expect((await pending).host).toEqual({ status: 'reloaded', registered: 1 })
      expect(getRuntime().reloading).toBe(false)
      expect(loggerMock.info.mock.calls.filter(([message]) => message === 'kkkkkk-10086 已重载（第 1 代）')).toHaveLength(1)
      expect(order).toEqual(['entry', 'host-start', 'host-end', 'success'])
    } finally {
      host.resolve({ status: 'reloaded', registered: 1 })
      await pending
      loggerMock.info.mockImplementation(info ?? (() => {}))
    }
  })

  it('宿主 unchanged 保留分阶段结果和 finally，不发完整成功日志', async () => {
    const { reloadPlugin } = await loadReload()
    const { getRuntime } = await import('../../src/module/hot-reload/runtime')
    const host: HostReloadResult = { status: 'unchanged', registered: 2 }

    const result = await reloadPlugin({ importEntry: async () => ({ apps: {} }), reloadHost: async () => host })

    expect(result).toEqual({ ok: true, tornDown: true, generation: 1, disposed: 0, failed: 0, host })
    expect(getRuntime().switchPhase).toBe('idle')
    expect(getRuntime().reloading).toBe(false)
    expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
    expect(sendToMasters).not.toHaveBeenCalled()
  })

  it.each<HostReloadResult>([
    { status: 'unsupported', reason: 'unsupported loader', registered: 0 },
    { status: 'rolledBack', reason: 'constructor failed', registered: 2 },
    { status: 'failed', reason: 'restore failed', registered: 0 }
  ])('宿主 $status 在撤销后转入 partial_stopped，保留 host 与 finally 且不发完整成功日志', async host => {
    const { reloadPlugin } = await loadReload()
    const { getRuntime } = await import('../../src/module/hot-reload/runtime')

    const result = await reloadPlugin({ importEntry: async () => ({ apps: {} }), reloadHost: async () => host })

    expect(result).toEqual({ ok: false, tornDown: true, generation: 1, disposed: 0, failed: 0, reason: host.reason, host })
    expect(getRuntime().switchPhase).toBe('partial_stopped')
    expect(getRuntime().failedPhase).toBe('registering_host')
    expect(getRuntime().admittingNewTasks).toBe(false)
    expect(getRuntime().deactivated).toBe(true)
    expect(getRuntime().reloading).toBe(false)
    expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
    expect(sendToMasters).not.toHaveBeenCalled()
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
        expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
        expect((await import('../../src/module/hot-reload/runtime')).getRuntime().reloading).toBe(false)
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
      expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
      expect((await import('../../src/module/hot-reload/runtime')).getRuntime().reloading).toBe(false)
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
      expect(loggerMock.info).toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
      expect((await import('../../src/module/hot-reload/runtime')).getRuntime().reloading).toBe(false)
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
      expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
      expect((await import('../../src/module/hot-reload/runtime')).getRuntime().reloading).toBe(false)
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
      expect(loggerMock.info).not.toHaveBeenCalledWith('kkkkkk-10086 已重载（第 1 代）')
      expect((await import('../../src/module/hot-reload/runtime')).getRuntime().reloading).toBe(false)
      await vi.waitFor(() => {
        expect(loggerMock.warn).toHaveBeenCalledWith('[热重载] 换类后的定时任务提示没能私聊到主人 10001')
      })
    })
  })
})
