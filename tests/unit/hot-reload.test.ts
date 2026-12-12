import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

globalThis.logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn()
} as unknown as typeof logger

import {
  activateStagedGeneration,
  currentGeneration,
  getHotReloadRuntime,
  isNewTaskAdmitted,
  generationForSpecifier,
  listDisposers,
  readGeneration,
  registerDisposer,
  registerStagedActivation,
  reloadPlugin,
  releaseInFlight,
  runDisposers,
  satisfiesVersion,
  shouldTagUrl,
  tagUrl,
  tryAcquireInFlight,
  GENERATION_QUERY
} from '../../src/module/hot-reload/index'
import { loadAppsFrom } from '../../src/module/loader/index'
import { CodePath } from '../../src/dir'
import { pathToFileURL } from 'node:url'

const runtimeKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')

/** 跨代状态挂在 globalThis 上（这正是它能活过换代的原因），所以每个用例要自己清 */
const resetRuntime = (): void => {
  delete (globalThis as Record<PropertyKey, unknown>)[runtimeKey]
}

const srcUrl = (relative: string): string =>
  pathToFileURL(`${CodePath}/${relative}`).href

beforeEach(() => {
  resetRuntime()
  vi.clearAllMocks()
})

afterEach(async () => {
  await runDisposers()
  resetRuntime()
  vi.restoreAllMocks()
})

describe('CE10 共享准入', () => {
  it('新状态关闭准入，只有明确开放且未停用才允许新任务', () => {
    expect(isNewTaskAdmitted()).toBe(false)
    const runtime = getHotReloadRuntime()
    expect(runtime).toMatchObject({ switchPhase: 'idle', admittingNewTasks: false, deactivated: false })
    runtime.admittingNewTasks = true
    expect(isNewTaskAdmitted()).toBe(true)
    runtime.deactivated = true
    expect(isNewTaskAdmitted()).toBe(false)
    runtime.deactivated = false
    runtime.switchPhase = 'partial_stopped'
    expect(isNewTaskAdmitted()).toBe(false)
    runtime.switchPhase = 'idle'
    runtime.admittingNewTasks = false
    expect(isNewTaskAdmitted()).toBe(false)
  })

  it('旧共享对象只补缺项，模块重载不丢责任或已有准入状态', async () => {
    const owner = Symbol('owner')
    const dispose = vi.fn()
    const legacy = { generation: 9, disposers: new Map([['kept', { name: 'kept', dispose, generation: 9 }]]), hooksInstalled: true, reloading: true, inFlightOwner: owner }
    ;(globalThis as Record<PropertyKey, unknown>)[runtimeKey] = legacy
    expect(isNewTaskAdmitted()).toBe(false)
    const runtime = getHotReloadRuntime()
    expect(runtime).toBe(legacy)
    expect(runtime.inFlightOwner).toBe(owner)
    expect(runtime.generation).toBe(9)
    expect(runtime.disposers.get('kept')?.dispose).toBe(dispose)
    expect(dispose).not.toHaveBeenCalled()
    runtime.admittingNewTasks = true
    runtime.deactivated = true
    runtime.switchPhase = 'partial_stopped'
    vi.resetModules()
    const reloaded = await import('../../src/module/hot-reload/index')
    expect(reloaded.getHotReloadRuntime()).toBe(runtime)
    expect(runtime).toMatchObject({ admittingNewTasks: true, deactivated: true, switchPhase: 'partial_stopped', reloading: true })
    expect(reloaded.isNewTaskAdmitted()).toBe(false)
  })
})

describe('satisfiesVersion', () => {
  // 按字符串比会把 22.9 判成大于 22.15，正好放过唯一需要拦的那一档
  it('按数值逐段比较，不按字符串', () => {
    expect(satisfiesVersion('22.9.0', '22.15.0')).toBe(false)
    expect(satisfiesVersion('22.15.0', '22.15.0')).toBe(true)
    expect(satisfiesVersion('22.18.0', '22.15.0')).toBe(true)
    expect(satisfiesVersion('v22.18.0', '22.15.0')).toBe(true)
    expect(satisfiesVersion('24.0.0', '22.15.0')).toBe(true)
    expect(satisfiesVersion('22.14.9', '22.15.0')).toBe(false)
  })
})

describe('代次标记', () => {
  it('只给插件自己的模块打标，放过 node_modules 与宿主', () => {
    expect(shouldTagUrl(srcUrl('module/utils/config/Config.js'))).toBe(true)
    // 第三方包必须保持单例：跟着换代会让 amagi、sqlite3 各存一份
    expect(shouldTagUrl(pathToFileURL(`${CodePath}/../node_modules/foo/index.js`).href)).toBe(false)
    expect(shouldTagUrl('file:///e/Yunzai/lib/plugins/loader.js')).toBe(false)
    expect(shouldTagUrl('node:fs')).toBe(false)
    expect(shouldTagUrl('https://example.com/a.js')).toBe(false)
  })

  it('打标与回读是一对', () => {
    const tagged = tagUrl(srcUrl('index.js'), 3)
    expect(tagged).toContain(`${GENERATION_QUERY}=3`)
    expect(readGeneration(tagged)).toBe(3)
  })

  it('重复打标是覆盖而不是追加', () => {
    const once = tagUrl(srcUrl('index.js'), 1)
    const twice = tagUrl(once, 2)
    expect(readGeneration(twice)).toBe(2)
    expect(twice.match(new RegExp(`${GENERATION_QUERY}=`, 'g'))).toHaveLength(1)
  })

  it('没有标记时回读为 undefined', () => {
    expect(readGeneration(srcUrl('index.js'))).toBeUndefined()
    expect(readGeneration(undefined)).toBeUndefined()
    expect(readGeneration('node:fs')).toBeUndefined()
  })

  // 一个模块图必须整体同代，否则 tools 拿到新代的 Config、旧代的 ParseCoordinator
  it('specifier 自带代次时以它为准，否则跟父模块，入口落到当前代', () => {
    expect(generationForSpecifier('./a.js', tagUrl(srcUrl('index.js'), 2), 5)).toBe(2)
    expect(generationForSpecifier('./a.js', srcUrl('index.js'), 5)).toBe(5)
    expect(generationForSpecifier('./a.js', undefined, 5)).toBe(5)
    expect(generationForSpecifier(tagUrl(srcUrl('index.js'), 3), tagUrl(srcUrl('reload.js'), 2), 5)).toBe(3)
    expect(generationForSpecifier('node:fs', tagUrl(srcUrl('a.js'), 2), 5)).toBe(2)
  })
})

describe('模板 bundle 精确身份', () => {
  it.each(['lib', 'src'])('U3 CodePath=%s 时只排除生产模板入口', async codeDirectory => {
    const pluginPath = join(tmpdir(), 'kkk-template-url-unit')
    const codePath = join(pluginPath, codeDirectory)
    const bundle = pathToFileURL(join(pluginPath, 'lib', 'react-template', 'index.mjs')).href
    vi.resetModules()
    vi.doMock('@/dir', () => ({ PluginPath: pluginPath, CodePath: codePath }))

    try {
      const { shouldTagUrl: shouldTag } = await import('@/module/hot-reload/runtime')
      expect(shouldTag(bundle)).toBe(false)
      expect(shouldTag(`${bundle}?v=11&extra=a%20b&extra=c#frag`)).toBe(false)
      expect(shouldTag(`${bundle}?kkk=2&v=12&kkk=9#frag`)).toBe(false)

      for (const relative of [
        'react-template/other.mjs',
        'react-template/nested/index.mjs',
        'react-template-copy/index.mjs',
        'module/utils/config/Config.js'
      ]) {
        expect(shouldTag(pathToFileURL(join(codePath, relative)).href)).toBe(true)
      }
      expect(shouldTag(pathToFileURL(join(pluginPath, 'src', 'react-template', 'index.mjs')).href))
        .toBe(codeDirectory === 'src')
      expect(shouldTag(pathToFileURL(join(codePath, 'node_modules', 'dep', 'index.mjs')).href)).toBe(false)
      expect(shouldTag(pathToFileURL(join(pluginPath, '..', 'host', 'lib', 'loader.js')).href)).toBe(false)
      expect(shouldTag('node:fs')).toBe(false)
      expect(shouldTag('https://example.com/react-template/index.mjs')).toBe(false)
    } finally {
      vi.doUnmock('@/dir')
      vi.resetModules()
      resetRuntime()
    }
  })
})

describe('disposer 登记表', () => {
  it('同名登记是覆盖而不是追加', async () => {
    const first = vi.fn()
    const second = vi.fn()
    registerDisposer('dup', first)
    registerDisposer('dup', second)

    expect(listDisposers()).toEqual(['dup'])
    await runDisposers()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  // 补丁装在队列之后就该先撤补丁，顺序撤会让后者在前者已经消失的前提下跑
  it('逆序撤销', async () => {
    const order: string[] = []
    registerDisposer('first', () => { order.push('first') })
    registerDisposer('second', () => { order.push('second') })
    registerDisposer('third', () => { order.push('third') })

    await runDisposers()
    expect(order).toEqual(['third', 'second', 'first'])
  })

  it('一条抛错不挡住其余的，并清空登记表', async () => {
    const after = vi.fn()
    registerDisposer('ok-1', after)
    registerDisposer('boom', () => { throw new Error('撤销炸了') })

    const result = await runDisposers()
    expect(result).toEqual({ disposed: 1, failed: 1 })
    expect(after).toHaveBeenCalledTimes(1)
    // 表没清干净的话，下次重载会从同一条开始再崩一次
    expect(listDisposers()).toEqual([])
  })

  it('等待异步 disposer 真正完成', async () => {
    let settled = false
    registerDisposer('async', async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      settled = true
    })

    await runDisposers()
    expect(settled).toBe(true)
  })

  it('撤销后再登记不会拿到上一轮的条目', async () => {
    registerDisposer('gen-0', vi.fn())
    await runDisposers()
    registerDisposer('gen-1', vi.fn())
    expect(listDisposers()).toEqual(['gen-1'])
  })
})

describe('代次计数', () => {
  it('进程首次加载是第 0 代', () => {
    expect(currentGeneration()).toBe(0)
  })
})

describe('#4 跨代续期占用', () => {
  it('A16 同步获取只放行一个 Symbol，错误 owner 不能释放，正确释放后换新 owner', () => {
    const owner = tryAcquireInFlight()
    assert(typeof owner === 'symbol')
    expect(tryAcquireInFlight()).toBeUndefined()
    expect(tryAcquireInFlight()).toBeUndefined()

    releaseInFlight(Symbol('local-wrong-owner'))

    expect(tryAcquireInFlight()).toBeUndefined()
    releaseInFlight(owner)
    const nextOwner = tryAcquireInFlight()
    assert(typeof nextOwner === 'symbol')
    expect(nextOwner).not.toBe(owner)
    expect(tryAcquireInFlight()).toBeUndefined()
    releaseInFlight(nextOwner)
  })

  it('A17/M3 实际 disposer、真实模块重求值及换代保留同一个全局 runtime 和在途 owner', async () => {
    const oldRuntime = await import('@/module/hot-reload/runtime')
    const oldIndex = await import('@/module/hot-reload/index')
    const runtime = oldRuntime.getRuntime()
    const generation = runtime.generation
    expect((globalThis as Record<PropertyKey, unknown>)[runtimeKey]).toBe(runtime)
    expect(oldIndex.tryAcquireInFlight).toBe(oldRuntime.tryAcquireInFlight)
    expect(oldIndex.releaseInFlight).toBe(oldRuntime.releaseInFlight)
    const owner = oldIndex.tryAcquireInFlight()
    assert(typeof owner === 'symbol')
    const dispose = vi.fn()
    oldIndex.registerDisposer('local-owner-lifetime', dispose)

    try {
      await oldIndex.runDisposers()
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(oldIndex.listDisposers()).toEqual([])
      runtime.generation = generation + 1
      vi.resetModules()
      const newRuntime = await import('@/module/hot-reload/runtime')
      const newIndex = await import('@/module/hot-reload/index')

      expect(newRuntime.getRuntime).not.toBe(oldRuntime.getRuntime)
      expect(newIndex.tryAcquireInFlight).not.toBe(oldIndex.tryAcquireInFlight)
      expect(newIndex.releaseInFlight).not.toBe(oldIndex.releaseInFlight)
      expect(newIndex.runDisposers).not.toBe(oldIndex.runDisposers)
      expect(newIndex.tryAcquireInFlight).toBe(newRuntime.tryAcquireInFlight)
      expect(newIndex.releaseInFlight).toBe(newRuntime.releaseInFlight)
      expect(newRuntime.getRuntime()).toBe(runtime)
      expect((globalThis as Record<PropertyKey, unknown>)[runtimeKey]).toBe(runtime)
      expect(newIndex.currentGeneration()).toBe(generation + 1)
      expect(newIndex.tryAcquireInFlight()).toBeUndefined()
      expect(oldIndex.tryAcquireInFlight()).toBeUndefined()

      newIndex.releaseInFlight(Symbol('local-wrong-new-generation'))
      expect(newIndex.tryAcquireInFlight()).toBeUndefined()
      oldIndex.releaseInFlight(owner)
      const nextOwner = newIndex.tryAcquireInFlight()
      assert(typeof nextOwner === 'symbol')
      expect(nextOwner).not.toBe(owner)
      expect(oldIndex.tryAcquireInFlight()).toBeUndefined()
      newIndex.releaseInFlight(nextOwner)
    } finally {
      oldIndex.releaseInFlight(owner)
      vi.resetModules()
    }
  })

  it('A18/M4 重复及迟到的旧 owner release 均不能清掉后来 owner', () => {
    const firstOwner = tryAcquireInFlight()
    assert(typeof firstOwner === 'symbol')
    releaseInFlight(firstOwner)
    releaseInFlight(firstOwner)
    const secondOwner = tryAcquireInFlight()
    assert(typeof secondOwner === 'symbol')
    expect(secondOwner).not.toBe(firstOwner)

    releaseInFlight(firstOwner)
    expect(tryAcquireInFlight()).toBeUndefined()
    releaseInFlight(firstOwner)
    expect(tryAcquireInFlight()).toBeUndefined()

    releaseInFlight(secondOwner)
    releaseInFlight(secondOwner)
    const thirdOwner = tryAcquireInFlight()
    assert(typeof thirdOwner === 'symbol')
    expect(thirdOwner).not.toBe(firstOwner)
    expect(thirdOwner).not.toBe(secondOwner)
    expect(tryAcquireInFlight()).toBeUndefined()
    releaseInFlight(thirdOwner)
  })
})

describe('CE10 App 保护壳与执行期停用门禁', () => {
  const tempDirs: string[] = []
  const originalPlugin = (globalThis as { plugin?: unknown }).plugin

  class BaseHostPlugin {
    name: string
    event: string
    priority: number
    rule: Array<{ reg: string | RegExp, fnc: string }>
    task?: { name: string, cron: string, fnc: () => unknown } | Array<{ name: string, cron: string, fnc: () => unknown }>
    e?: unknown

    constructor (opts: {
      name: string
      event?: string
      priority?: number
      rule?: Array<{ reg: string | RegExp, fnc: string }>
      task?: { name: string, cron: string, fnc: () => unknown } | Array<{ name: string, cron: string, fnc: () => unknown }>
    }) {
      this.name = opts.name
      this.event = opts.event ?? 'message'
      this.priority = opts.priority ?? 5000
      this.rule = opts.rule ?? []
      this.task = opts.task
    }
  }

  beforeEach(() => {
    ;(globalThis as { plugin?: unknown }).plugin = BaseHostPlugin
    const runtime = getHotReloadRuntime()
    runtime.switchPhase = 'idle'
    runtime.admittingNewTasks = true
    runtime.deactivated = false
    runtime.deactivationReason = undefined
    runtime.nativeUnloadPending = false
    runtime.stagedActivation = undefined
    runtime.lastUnloadedGeneration = -1
    runtime.disposers.clear()
  })

  afterEach(async () => {
    ;(globalThis as { plugin?: unknown }).plugin = originalPlugin
    const runtime = getHotReloadRuntime()
    runtime.switchPhase = 'idle'
    runtime.admittingNewTasks = false
    runtime.deactivated = false
    runtime.deactivationReason = undefined
    runtime.nativeUnloadPending = false
    runtime.stagedActivation = undefined
    runtime.lastUnloadedGeneration = -1
    runtime.disposers.clear()
    for (const dir of tempDirs.splice(0)) {
      for (const entry of await readdir(dir)) {
        await unlink(join(dir, entry))
      }
      await rmdir(dir)
    }
  })

  async function writeTempApps (files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'kkk-ce10-shell-'))
    tempDirs.push(dir)
    await writeFile(join(dir, 'package.json'), '{"type":"module"}', 'utf8')
    for (const [name, source] of Object.entries(files)) {
      await writeFile(join(dir, name), source, 'utf8')
    }
    return dir
  }

  it('保留包装类 OriginalApp.name，停用态或旧代仅放行 #kkk重载 与 #kkk版本 并拦截其余规则与局部 task', async () => {
    const dir = await writeTempApps({
      'admin.js': `
        export class kkkAdmin extends globalThis.plugin {
          constructor () {
            super({
              name: 'kkk设置',
              rule: [
                { reg: '^#?kkk重载$', fnc: 'hotReload' },
                { reg: '^#?kkk清缓存$', fnc: 'clearCache' }
              ]
            })
            this.task = {
              name: '[kkkkkk-10086] 视频缓存自动删除',
              cron: '0 */10 * * * *',
              fnc: () => { globalThis.__ce10TaskRuns = (globalThis.__ce10TaskRuns ?? 0) + 1 }
            }
          }
          async hotReload () { return 'reload-ok' }
          async clearCache () { return 'clear-ok' }
        }
      `,
      'help.js': `
        export class kkkHelp extends globalThis.plugin {
          constructor () {
            super({
              name: 'kkk帮助',
              rule: [
                { reg: '^#?kkk版本$', fnc: 'version' },
                { reg: '^#?kkk帮助$', fnc: 'help' }
              ]
            })
          }
          async version () { return 'version-ok' }
          async help () { return 'help-ok' }
        }
      `
    })

    const g = globalThis as { __ce10TaskRuns?: number }
    g.__ce10TaskRuns = 0
    const runtime = getHotReloadRuntime()
    runtime.generation = 2

    const { apps, failedFiles } = await loadAppsFrom(dir)
    expect(failedFiles).toEqual([])
    expect(apps.admin.name).toBe('kkkAdmin')
    expect(apps.help.name).toBe('kkkHelp')

    // 构造期前代遗留 runtime.deactivated = true 不得在宿主实例化新代时把业务规则剥空
    runtime.deactivated = true
    const AdminApp = apps.admin
    const HelpApp = apps.help
    const adminInstance = new AdminApp() as BaseHostPlugin & Record<string, () => Promise<unknown>>
    const helpInstance = new HelpApp() as BaseHostPlugin & Record<string, () => Promise<unknown>>
    expect(adminInstance.rule).toHaveLength(2)
    expect(helpInstance.rule).toHaveLength(2)

    // 停用态仅精确豁免 #kkk重载 与 #kkk版本，其余规则返回 false，局部 task 跳过
    expect(await adminInstance.hotReload()).toBe('reload-ok')
    expect(await helpInstance.version()).toBe('version-ok')
    expect(await adminInstance.clearCache()).toBe(false)
    expect(await helpInstance.help()).toBe(false)
    const adminTask = adminInstance.task as { fnc: () => unknown }
    await adminTask.fnc()
    expect(g.__ce10TaskRuns).toBe(0)

    // 激活后新代实例原样恢复全部业务规则与局部 task，无需重新构造
    runtime.deactivated = false
    expect(await adminInstance.clearCache()).toBe('clear-ok')
    expect(await helpInstance.help()).toBe('help-ok')
    await adminTask.fnc()
    expect(g.__ce10TaskRuns).toBe(1)

    // 代次已卸载（classGeneration <= lastUnloadedGeneration）时即使 deactivated=false 仍阻断旧代业务规则与 task
    runtime.lastUnloadedGeneration = 2
    expect(await adminInstance.clearCache()).toBe(false)
    expect(await helpInstance.help()).toBe(false)
    await adminTask.fnc()
    expect(g.__ce10TaskRuns).toBe(1)
    expect(await adminInstance.hotReload()).toBe('reload-ok')
    expect(await helpInstance.version()).toBe('version-ok')
  })

  it('onUnload 在原生卸载与 partial_stopped 下单代幂等回收 disposer 并推进代次，在途切换中不二次回收', async () => {
    const dir = await writeTempApps({
      'a.js': `
        export class AppA extends globalThis.plugin {
          constructor () { super({ name: 'a', rule: [] }) }
        }
      `,
      'b.js': `
        export class AppB extends globalThis.plugin {
          constructor () { super({ name: 'b', rule: [] }) }
        }
      `
    })

    const runtime = getHotReloadRuntime()
    runtime.generation = 3
    let disposedCount = 0
    registerDisposer('probe', () => { disposedCount += 1 })

    const { apps } = await loadAppsFrom(dir)
    const AppA = apps.a
    const AppB = apps.b
    const appA = new AppA() as BaseHostPlugin & { onUnload?: () => Promise<void> }
    const appB = new AppB() as BaseHostPlugin & { onUnload?: () => Promise<void> }
    expect(appA.onUnload).toBeTypeOf('function')
    expect(appB.onUnload).toBeTypeOf('function')

    await appA.onUnload?.()
    expect(disposedCount).toBe(1)
    expect(runtime.admittingNewTasks).toBe(false)
    expect(runtime.deactivated).toBe(true)
    expect(runtime.lastUnloadedGeneration).toBe(3)
    expect(runtime.generation).toBe(4)
    expect(runtime.switchPhase).toBe('idle')
    expect(runtime.nativeUnloadPending).toBe(true)

    // 同一代兄弟 app 再次触发 onUnload 时幂等跳过，不重复跑新代 disposer、不二次加代次
    registerDisposer('nextGenProbe', () => { disposedCount += 10 })
    await appB.onUnload?.()
    expect(disposedCount).toBe(1)
    expect(runtime.generation).toBe(4)

    // 控制器在途切换阶段（如 revoking_old）宿主回调 onUnload 时不重复跑 disposer 或推进代次
    const { apps: appsGen4 } = await loadAppsFrom(dir)
    const AppGen4A = appsGen4.a
    const appGen4 = new AppGen4A() as BaseHostPlugin & { onUnload?: () => Promise<void> }
    runtime.switchPhase = 'revoking_old'
    runtime.nativeUnloadPending = false
    await appGen4.onUnload?.()
    expect(disposedCount).toBe(1)
    expect(runtime.generation).toBe(4)
    expect(runtime.lastUnloadedGeneration).toBe(4)
  })

  it('正常前进代构造或 init 失败转入 partial_stopped 并抛出；同代 partial_stopped 或旧代进入降级壳不抛错且剥离业务', async () => {
    const dir = await writeTempApps({
      'brokenCtor.js': `
        export class kkkAdmin extends globalThis.plugin {
          constructor () {
            super({
              name: 'kkk设置',
              rule: [
                { reg: '^#?kkk重载$', fnc: 'hotReload' },
                { reg: '^#?kkk设置$', fnc: 'settings' }
              ]
            })
            if (globalThis.__ce10ThrowInCtor) {
              throw new Error('ctor boom')
            }
            this.task = [{ name: 't', cron: '* * * * * *', fnc: () => {} }]
          }
          init () {
            if (globalThis.__ce10ThrowInInit) {
              throw new Error('init boom')
            }
          }
          async hotReload () { return 'degraded-reload-ok' }
          async settings () { return 'settings-ok' }
        }
      `
    })

    const g = globalThis as { __ce10ThrowInCtor?: boolean, __ce10ThrowInInit?: boolean }
    const runtime = getHotReloadRuntime()
    runtime.generation = 5
    const { apps } = await loadAppsFrom(dir)
    const BrokenCtor = apps.brokenCtor

    // 正常前进代构造抛错 -> 转入 partial_stopped 并重抛
    g.__ce10ThrowInCtor = true
    expect(() => new BrokenCtor()).toThrow('ctor boom')
    expect(runtime.switchPhase).toBe('partial_stopped')
    expect(runtime.admittingNewTasks).toBe(false)
    expect(runtime.deactivated).toBe(true)

    // 同代 partial_stopped 下再次构造 -> 走降级壳，不抛错、剥空 task、仅保留豁免诊断重试规则
    const degraded = new BrokenCtor() as BaseHostPlugin
    const degradedInit = Reflect.get(degraded, 'init') as (() => unknown) | undefined
    const degradedHotReload = Reflect.get(degraded, 'hotReload') as () => Promise<unknown>
    expect(degraded.task).toEqual([])
    expect(degraded.rule.map(r => r.fnc)).toEqual(['hotReload'])
    expect(() => degradedInit?.()).not.toThrow()
    expect(await degradedHotReload()).toBe('degraded-reload-ok')

    // 正常前进代 init() 抛错 -> 同样转入 partial_stopped 并重抛；同代已构造兄弟 app 卸载与 staged 激活均不得激活该已失败代次
    g.__ce10ThrowInCtor = false
    g.__ce10ThrowInInit = true
    runtime.generation = 6
    runtime.switchPhase = 'idle'
    runtime.nativeUnloadPending = true
    runtime.deactivated = true
    runtime.admittingNewTasks = false
    let activatedGen6 = false
    registerStagedActivation({
      generation: 6,
      activate: async () => {
        activatedGen6 = true
        runtime.admittingNewTasks = true
        runtime.deactivated = false
      }
    })
    const { apps: appsGen6 } = await loadAppsFrom(dir)
    const BrokenCtorGen6 = appsGen6.brokenCtor
    const siblingBeforeFail = new BrokenCtorGen6() as BaseHostPlugin & { onUnload?: () => Promise<void> }
    const instGen6 = new BrokenCtorGen6() as BaseHostPlugin
    const instGen6Init = Reflect.get(instGen6, 'init') as () => unknown
    expect(() => instGen6Init()).toThrow('init boom')
    expect(runtime.switchPhase).toBe('partial_stopped')
    expect(runtime.deactivated).toBe(true)
    expect(runtime.admittingNewTasks).toBe(false)
    await siblingBeforeFail.onUnload?.()
    expect(runtime.generation).toBe(7)
    expect(runtime.switchPhase).toBe('idle')
    expect(runtime.nativeUnloadPending).toBe(true)
    expect(await activateStagedGeneration()).toBe(false)
    expect(activatedGen6).toBe(false)
    expect(runtime.deactivated).toBe(true)
    g.__ce10ThrowInInit = false
  })
})

describe('CE10 统一切换控制器', () => {
  it('按撤销、准备、宿主注册、激活顺序运行并在成功后恢复准入', async () => {
    const runtime = getHotReloadRuntime()
    runtime.generation = 4
    runtime.admittingNewTasks = true
    runtime.deactivated = false
    const calls: string[] = []
    registerDisposer('controller-probe', () => { calls.push('revoke') })
    const activate = vi.fn(async () => {
      expect(runtime.switchPhase).toBe('activating')
      calls.push('activate')
      runtime.admittingNewTasks = true
      runtime.deactivated = false
    })

    const result = await reloadPlugin({
      importEntry: async () => {
        expect(runtime.switchPhase).toBe('staging_new')
        calls.push('stage')
        runtime.stagedActivation = { generation: runtime.generation, activate }
        return { apps: {} }
      },
      reloadHost: async () => {
        expect(runtime.switchPhase).toBe('registering_host')
        calls.push('register')
        return { status: 'reloaded', registered: 1 }
      }
    })

    expect(result).toMatchObject({ ok: true, tornDown: true, generation: 5 })
    expect(result.host?.status).toBe('reloaded')
    expect(calls).toEqual(['revoke', 'stage', 'register', 'activate'])
    expect(activate).toHaveBeenCalledOnce()
    expect(runtime.switchPhase).toBe('idle')
    expect(runtime.admittingNewTasks).toBe(true)
    expect(runtime.deactivated).toBe(false)
  })

  it('撤销后 staging_new 失败时进入 partial_stopped 并保留真实失败阶段', async () => {
    const runtime = getHotReloadRuntime()
    runtime.generation = 8
    runtime.admittingNewTasks = true
    runtime.deactivated = false

    const result = await reloadPlugin({
      importEntry: async () => { throw new Error('stage failed') }
    })

    expect(result).toMatchObject({ ok: false, tornDown: true, generation: 9, reason: 'stage failed' })
    expect(runtime.switchPhase).toBe('partial_stopped')
    expect(runtime.failedPhase).toBe('staging_new')
    expect(runtime.admittingNewTasks).toBe(false)
    expect(runtime.deactivated).toBe(true)
    expect(runtime.deactivationReason).toBe('stage failed')
    expect(runtime.stagedActivation).toBeUndefined()
  })

  it('并发重入预检失败时保留 partial_stopped 状态与原准入值', async () => {
    const runtime = getHotReloadRuntime()
    runtime.generation = 11
    runtime.switchPhase = 'partial_stopped'
    runtime.admittingNewTasks = false
    runtime.deactivated = true
    runtime.deactivationReason = 'prior failure'
    runtime.reloading = true

    const result = await reloadPlugin({ importEntry: async () => ({ apps: {} }) })

    expect(result).toMatchObject({ ok: false, tornDown: false, generation: 11 })
    expect(runtime.switchPhase).toBe('partial_stopped')
    expect(runtime.admittingNewTasks).toBe(false)
    expect(runtime.deactivated).toBe(true)
    expect(runtime.deactivationReason).toBe('prior failure')
  })

  it('runBootstrapHotSwitch 仅在激活成功后进入 cleaning_bootstrap 并完成收尾', async () => {
    const { runBootstrapHotSwitch } = await import('../../src/module/hot-reload/index')
    const runtime = getHotReloadRuntime()
    runtime.generation = 12
    const calls: string[] = []
    const activate = vi.fn(async () => {
      expect(runtime.switchPhase).toBe('activating')
      calls.push('activate')
    })

    const result = await runBootstrapHotSwitch({
      importEntry: async () => {
        expect(runtime.switchPhase).toBe('staging_new')
        runtime.stagedActivation = { generation: runtime.generation, activate }
        calls.push('stage')
        return { apps: {} }
      },
      reloadHost: async () => {
        expect(runtime.switchPhase).toBe('registering_host')
        calls.push('register')
        return { status: 'reloaded', registered: 1 }
      },
      cleanupBootstrap: async () => {
        expect(runtime.switchPhase).toBe('cleaning_bootstrap')
        calls.push('cleanup')
      }
    })

    expect(result).toMatchObject({ ok: true, tornDown: true, generation: 13 })
    expect(calls).toEqual(['stage', 'register', 'activate', 'cleanup'])
    expect(runtime.switchPhase).toBe('idle')
  })
})
