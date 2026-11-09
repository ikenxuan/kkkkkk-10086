import { beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn()
} as unknown as typeof logger

import {
  currentGeneration,
  generationForSpecifier,
  listDisposers,
  readGeneration,
  registerDisposer,
  runDisposers,
  satisfiesVersion,
  shouldTagUrl,
  tagUrl,
  GENERATION_QUERY
} from '../../src/module/hot-reload/index'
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
