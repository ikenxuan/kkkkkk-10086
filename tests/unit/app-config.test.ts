import { readFileSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'
import YAML from 'yaml'

import type { CacheManager, CachePolicy } from '../../src/module/utils/cache/workspace'
import { getMirrorKeys, getUpdateNotifyChannels, resolveCacheConfig, UPDATE_NOTIFY_CHANNELS } from '../../src/module/utils/config/app-config'
import type { AppConfig } from '../../src/types/config'

/**
 * `utils/config/app-config.ts` 里 `UpdateNotifyChannels` 的读取规则。
 *
 * 用户 yaml 是手写的：只写键不写值是 `null`，会在浅合并里盖掉默认的 `[]`；
 * 拼错大小写、重复项也都会原样进来。归一错了的表现是「订了收不到」或「没订却天天提醒」。
 */

/** 故意绕过类型：要验的就是 yaml 里可能出现的任何形状 */
const appWith = (value: unknown): AppConfig => ({ UpdateNotifyChannels: value }) as AppConfig

describe('getUpdateNotifyChannels', () => {
  it.each([
    ['undefined', undefined, []],
    ['null（只写了键）', null, []],
    ['字符串', 'stable', []],
    ['重复与大小写错误', ['beta', 'stable', 'beta', 'RC'], ['stable', 'beta']]
  ])('%s → %j', (_name, value, expected) => {
    expect(getUpdateNotifyChannels(appWith(value))).toEqual(expected)
  })

  it('整个 app 缺失时也是空列表', () => {
    expect(getUpdateNotifyChannels(undefined)).toEqual([])
  })

  it('输出顺序固定为 stable → rc → beta，与传入顺序无关', () => {
    expect(getUpdateNotifyChannels(appWith(['beta', 'rc', 'stable']))).toEqual(['stable', 'rc', 'beta'])
    expect(UPDATE_NOTIFY_CHANNELS).toEqual(['stable', 'rc', 'beta'])
  })
})

// 期望手写，不从被测表取：表里少一对或拼错大小写，这里才会红
describe('getMirrorKeys', () => {
  it.each([
    ['app.videoTool', ['videotool']],
    ['douyin.switch', ['douyintool']],
    ['douyin.numcomment', ['numcomments']],
    ['bilibili.switch', ['bilibilitool']],
    ['bilibili.numcomment', ['bilibilinumcomments']],
    ['kuaishou.switch', ['kuaishoutool']],
    ['kuaishou.numcomment', ['kuaishounumcomments']]
  ])('%s → %j', (field, expected) => {
    expect(getMirrorKeys(field)).toEqual(expected)
  })

  it.each(['xiaohongshu.switch', 'app.videotool', 'douyin.push.switch', 'videoTool', 'constructor', 'app.toString', ''])('未登记的 %j 返回空数组', field => {
    expect(getMirrorKeys(field)).toEqual([])
  })

  it('改返回值不会改到表本身', () => {
    getMirrorKeys('douyin.switch').push('x')
    expect(getMirrorKeys('douyin.switch')).toEqual(['douyintool'])
  })
})

describe('默认 app.yaml', () => {
  it('T01 默认缓存段包含独立约定的九个值', () => {
    const raw = readFileSync(fileURLToPath(new URL('../../config/default_config/app.yaml', import.meta.url)), 'utf8')
    const defaults = YAML.parse(raw) as Record<string, unknown>

    expect(defaults.cache).toEqual({
      orphanHours: 24,
      legacyHours: 168,
      mediaMinutes: 10,
      maxFiles: 1000,
      maxSizeMB: 256,
      sweepMinutes: 30,
      debugHours: 24,
      debugMaxFiles: 50,
      debugMaxSizeMB: 64
    })
  })

  it('新装用户默认只订自家渠道（UpdateNotifyChannels 为 []）', () => {
    const raw = readFileSync(fileURLToPath(new URL('../../config/default_config/app.yaml', import.meta.url)), 'utf8')
    const defaults = YAML.parse(raw) as Record<string, unknown>

    expect(defaults.UpdateNotifyChannels).toEqual([])
  })
})

const DEFAULT_CACHE_RESULT = {
  policy: {
    orphanTtlMs: 86400000,
    legacyTtlMs: 604800000,
    mediaTtlMs: 600000,
    maxFiles: 1000,
    maxBytes: 268435456,
    debugTtlMs: 86400000,
    debugMaxFiles: 50,
    debugMaxBytes: 67108864
  },
  sweepMinutes: 30
}

describe('resolveCacheConfig', () => {
  it.each([undefined, {}, { cache: null }, { cache: {} }])('T01 缺失配置 %j 得到八键策略与独立分钟周期', value => {
    const result = resolveCacheConfig(value as AppConfig | undefined)
    expect(result).toEqual(DEFAULT_CACHE_RESULT)
    expect(Object.keys(result.policy).sort()).toEqual([
      'debugMaxBytes', 'debugMaxFiles', 'debugTtlMs', 'legacyTtlMs',
      'maxBytes', 'maxFiles', 'mediaTtlMs', 'orphanTtlMs'
    ])
    expect(resolveCacheConfig({ ...value, removeCache: false } as AppConfig)).toEqual(DEFAULT_CACHE_RESULT)
  })

  it.each([
    { field: 'orphanHours', output: 'orphanTtlMs', min: 1, max: 720, fallback: 86400000, low: 3600000, high: 2592000000, fraction: 2.5, decimal: 9000000, boolean: 3600000 },
    { field: 'legacyHours', output: 'legacyTtlMs', min: 1, max: 2160, fallback: 604800000, low: 3600000, high: 7776000000, fraction: 2.5, decimal: 9000000, boolean: 3600000 },
    { field: 'mediaMinutes', output: 'mediaTtlMs', min: 1, max: 1440, fallback: 600000, low: 60000, high: 86400000, fraction: 1.5, decimal: 90000, boolean: 60000 },
    { field: 'maxFiles', output: 'maxFiles', min: 10, max: 100000, fallback: 1000, low: 10, high: 100000, fraction: 10.9, decimal: 10, boolean: 1000 },
    { field: 'maxSizeMB', output: 'maxBytes', min: 16, max: 10240, fallback: 268435456, low: 16777216, high: 10737418240, fraction: 16.5, decimal: 17301504, boolean: 268435456 },
    { field: 'sweepMinutes', output: 'sweepMinutes', min: 1, max: 1440, fallback: 30, low: 1, high: 1440, fraction: 1.5, decimal: 1.5, boolean: 1 },
    { field: 'debugHours', output: 'debugTtlMs', min: 1, max: 168, fallback: 86400000, low: 3600000, high: 604800000, fraction: 1.5, decimal: 5400000, boolean: 3600000 },
    { field: 'debugMaxFiles', output: 'debugMaxFiles', min: 1, max: 1000, fallback: 50, low: 1, high: 1000, fraction: 1.9, decimal: 1, boolean: 1 },
    { field: 'debugMaxSizeMB', output: 'debugMaxBytes', min: 1, max: 1024, fallback: 67108864, low: 1048576, high: 1073741824, fraction: 1.5, decimal: 1572864, boolean: 1048576 }
  ])('T02 $field 的边界、Number 转换与小数', ({ field, output, min, max, fallback, low, high, fraction, decimal, boolean }) => {
    const cases: Array<[unknown, number]> = [
      [min - 1, fallback], [min, low], [max, high], [max + 1, high],
      [fraction, decimal], [String(fraction), decimal], [true, boolean], [[min], low]
    ]
    for (const invalid of [undefined, null, '', ' ', false, 0, -1, 'abc', '1小时', NaN, Infinity, -Infinity, {}]) {
      cases.push([invalid, fallback])
    }
    for (const [value, expected] of cases) {
      const result = resolveCacheConfig({ cache: { [field]: value } } as AppConfig)
      const expectedResult = structuredClone(DEFAULT_CACHE_RESULT)
      if (output === 'sweepMinutes') expectedResult.sweepMinutes = expected
      else Reflect.set(expectedResult.policy, output, expected)
      expect(result, `${field}=${String(value)}`).toEqual(expectedResult)
    }
  })

  it('T02 文件数先判下界再取整，容量按 1024² 换算，周期保留分钟', () => {
    expect(resolveCacheConfig({ cache: { maxFiles: 9.9 } }).policy.maxFiles).toBe(1000)
    const result = resolveCacheConfig({
      cache: { maxFiles: 10.9, debugMaxFiles: 1.9, maxSizeMB: 16.5, mediaMinutes: 1.5, sweepMinutes: 1.5 }
    })
    expect(result).toEqual({
      policy: {
        orphanTtlMs: 86400000,
        legacyTtlMs: 604800000,
        mediaTtlMs: 90000,
        maxFiles: 10,
        maxBytes: 17301504,
        debugTtlMs: 86400000,
        debugMaxFiles: 1,
        debugMaxBytes: 67108864
      },
      sweepMinutes: 1.5
    })
  })

  it('T02 每次转换得到独立快照且不修改输入', () => {
    const input = { cache: { mediaMinutes: 25 } }
    const before = structuredClone(input)
    const first = resolveCacheConfig(input)
    const second = resolveCacheConfig(input)
    expect(first).toEqual({ ...DEFAULT_CACHE_RESULT, policy: { ...DEFAULT_CACHE_RESULT.policy, mediaTtlMs: 1500000 } })
    expect(input).toEqual(before)
    expect(first).not.toBe(second)
    expect(first.policy).not.toBe(second.policy)
    first.policy.maxFiles = 17
    first.sweepMinutes = 12
    input.cache.mediaMinutes = 40
    expect(second).toEqual({ ...DEFAULT_CACHE_RESULT, policy: { ...DEFAULT_CACHE_RESULT.policy, mediaTtlMs: 1500000 } })
    expect(resolveCacheConfig(undefined)).toEqual(DEFAULT_CACHE_RESULT)
    expect(resolveCacheConfig(input).policy.mediaTtlMs).toBe(2400000)
  })
})

describe('缓存配置交接', () => {
  it('T07 冷加载与转换不读取 Config、宿主或缓存 IO，也不启动计时器', async () => {
    const forbidden = vi.fn(() => { throw new Error('配置转换不应加载运行时依赖') })
    vi.doMock('../../src/module/utils/config/Config', forbidden)
    vi.doMock('../../src/module/utils/cache/workspace', forbidden)
    vi.doMock('../../src/runtime/config', forbidden)
    vi.doMock('../../src/runtime/import-host', forbidden)
    vi.doMock('node:fs', forbidden)
    vi.doMock('node:fs/promises', forbidden)
    vi.doMock('fs', forbidden)
    vi.doMock('fs/promises', forbidden)
    vi.useFakeTimers()
    vi.resetModules()
    try {
      const module = await import('../../src/module/utils/config/app-config')
      expect(module.resolveCacheConfig({ cache: { mediaMinutes: 25 } })).toEqual({
        ...DEFAULT_CACHE_RESULT, policy: { ...DEFAULT_CACHE_RESULT.policy, mediaTtlMs: 1500000 }
      })
      expect(forbidden).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
      vi.doUnmock('../../src/module/utils/config/Config')
      vi.doUnmock('../../src/module/utils/cache/workspace')
      vi.doUnmock('../../src/runtime/config')
      vi.doUnmock('../../src/runtime/import-host')
      vi.doUnmock('node:fs')
      vi.doUnmock('node:fs/promises')
      vi.doUnmock('fs')
      vi.doUnmock('fs/promises')
      vi.resetModules()
    }
  })

  it('T07 同代 getter 保留 A，disposer 换代后新实例采用 B', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kkkkkk-cache-config-'))
    const key = Symbol.for('kkkkkk-10086.cache.lifecycle')
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Reflect.deleteProperty(globalThis, key)
    let generation = 1
    let dispose: (() => Promise<void>) | undefined
    const registerDisposer = vi.fn((_name: string, callback: () => Promise<void>) => { dispose = callback })
    vi.doMock('../../src/module/hot-reload/index', () => ({
      currentGeneration: () => generation,
      registerDisposer
    }))
    vi.resetModules()
    try {
      const { getCacheManager } = await import('../../src/module/utils/cache/runtime')
      const snapshotA = resolveCacheConfig({ cache: { mediaMinutes: 25 } })
      const snapshotB = resolveCacheConfig({ cache: { mediaMinutes: 40, maxFiles: 2000 } })
      const options = { htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') }
      const managerA = getCacheManager({ ...options, policy: snapshotA.policy })
      const policyA = Reflect.get(managerA, 'policy') as CachePolicy
      const originalPolicy = structuredClone(policyA)
      expect(policyA).toMatchObject(snapshotA.policy)
      expect(policyA.mediaTtlMs).toBe(1500000)
      expect(getCacheManager({ ...options, policy: snapshotB.policy })).toBe(managerA)
      expect(policyA).toEqual(originalPolicy)
      expect(registerDisposer).toHaveBeenCalledTimes(1)
      expect(registerDisposer.mock.calls[0]?.[0]).toBe('cache-workspace')
      expect(dispose).toBeTypeOf('function')
      await dispose?.()
      generation = 2
      const managerB: CacheManager = getCacheManager({ ...options, policy: snapshotB.policy })
      expect(managerB).not.toBe(managerA)
      expect(Reflect.get(managerB, 'policy')).toMatchObject(snapshotB.policy)
      expect(Reflect.get(managerB, 'policy')).toMatchObject({ mediaTtlMs: 2400000, maxFiles: 2000 })
      expect(Reflect.get(managerA, 'policy')).toEqual(originalPolicy)
      expect(registerDisposer).toHaveBeenCalledTimes(2)
      expect(await readdir(root)).toEqual([])
    } finally {
      await dispose?.()
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
      vi.doUnmock('../../src/module/hot-reload/index')
      vi.resetModules()
      await rm(root, { recursive: true, force: true })
    }
  })
})
