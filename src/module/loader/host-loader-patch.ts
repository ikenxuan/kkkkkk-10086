import { basename } from 'node:path'
import { PluginPath } from '@/dir'
import { activateStagedGeneration, getRuntime } from '@/module/hot-reload/runtime'
import { runDisposers } from '@/module/hot-reload/disposers'
import { isEpisodeSelectionCooldownExempt } from '@/module/platform/common/episode-selection'
import { hasSupportedLinkInEvent } from '@/module/platform/supported-links'

const PATCH_MARKER = Symbol.for('kkkkkk-10086.host-loader-patch')
const CHANGE_PLUGIN_MARKER = Symbol.for('kkkkkk-10086.host-change-plugin-patch')
const HOST_LOADER_MODULE = '../../../../../lib/plugins/loader.js'

export type HostLoaderRestoreStatus = 'restored' | 'noop' | 'conflict'

export interface HostLoaderPatchResult {
  installed: boolean
  readonly isJiuLi?: boolean
  readonly changePluginInstalled?: boolean
  readonly isRegistrationComplete?: (apps: Record<string, new (...args: never[]) => object>) => boolean
  restore: () => HostLoaderRestoreStatus
}

type WarnFn = (message: string) => void

interface InstallHostLoaderPatchOptions {
  loader?: unknown
  warn?: WarnFn
  pluginKey?: string
}

interface ExplicitLoaderOptions extends InstallHostLoaderPatchOptions {
  loader: unknown
}

interface HostLoader {
  priority: unknown[]
  groupCD: Record<PropertyKey, unknown>
  singleCD: Record<PropertyKey, unknown>
  msgThrottle: Record<PropertyKey, unknown>
  deal: (...args: unknown[]) => unknown
  checkLimit: (event: unknown, config?: Record<string, unknown>) => unknown
  setLimit: (event: unknown, config?: Record<string, unknown>) => unknown
  taskMap?: Map<string, unknown>
  unloadPlugin?: (...args: unknown[]) => unknown
  loadPlugin?: (...args: unknown[]) => unknown
  importPlugin?: (...args: unknown[]) => unknown
  loadKey?: (...args: unknown[]) => unknown
  changePlugin?: (...args: unknown[]) => unknown
  watcher?: Record<PropertyKey, unknown>
  [PATCH_MARKER]?: PatchState
}

interface PatchState {
  brand: object
  checkLimit: HostLoader['checkLimit']
  setLimit: HostLoader['setLimit']
  restore: () => HostLoaderRestoreStatus
}

interface ChangePluginPatchState {
  brand: object
  original: NonNullable<HostLoader['changePlugin']>
  patched: NonNullable<HostLoader['changePlugin']>
  restore: () => HostLoaderRestoreStatus
}

type CooldownMethod = 'checkLimit' | 'setLimit'

const PATCH_BRAND = Object.freeze({})
const CHANGE_PLUGIN_BRAND = Object.freeze({})
// 补丁靠替换 deal 传入的 config 生效，宿主 deal 里必须是把群配置传进去的这两个真实子串
const DEAL_COOLDOWN_CALLS = ['this.checkLimit(e, groupCfg)', 'this.setLimit(e, groupCfg)'] as const

const noopResult = (): HostLoaderPatchResult => ({
  installed: false,
  restore: () => 'noop'
})

const isRecord = (value: unknown): value is Record<PropertyKey, unknown> =>
  typeof value === 'object' && value !== null

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

// 诊断日志不能反过来阻断启动：logger 缺失或 warn 抛错都吞掉
const safeWarn = (warn: WarnFn | undefined, message: string): void => {
  try {
    if (warn) warn(message)
    else if (typeof globalThis.logger?.warn === 'function') globalThis.logger.warn(message)
  } catch {}
}

const readPatchState = (value: unknown): PatchState | undefined => {
  if (!isRecord(value)) return undefined
  const state = value[PATCH_MARKER]
  if (!isRecord(state) || state.brand !== PATCH_BRAND) return undefined
  if (typeof state.checkLimit !== 'function' || typeof state.setLimit !== 'function' || typeof state.restore !== 'function') {
    return undefined
  }
  return state as unknown as PatchState
}

// marker 只在两个方法仍是本补丁函数时才可信，被第三方替换过就是过期 marker
const activePatchState = (value: unknown): PatchState | undefined => {
  const state = readPatchState(value)
  if (!state || !isRecord(value)) return undefined
  return value.checkLimit === state.checkLimit && value.setLimit === state.setLimit ? state : undefined
}

const isChangePluginPatchState = (value: unknown): value is ChangePluginPatchState =>
  isRecord(value) && value.brand === CHANGE_PLUGIN_BRAND &&
  typeof value.original === 'function' && typeof value.patched === 'function' && typeof value.restore === 'function'

const isJiuLiLoader = (value: unknown): value is Record<PropertyKey, unknown> => {
  if (!isRecord(value) || !(value.taskMap instanceof Map)) return false
  if (typeof value.unloadPlugin !== 'function' || typeof value.loadPlugin !== 'function' || typeof value.importPlugin !== 'function') {
    return false
  }
  return typeof value.loadKey === 'function' || (
    typeof value.changePlugin === 'function' && isRecord(value.watcher) && Boolean(value.watcher['#root'])
  )
}

const stopGeneration = (reason: string): void => {
  const runtime = getRuntime()
  runtime.switchPhase = 'partial_stopped'
  runtime.admittingNewTasks = false
  runtime.deactivated = true
  runtime.deactivationReason = reason
  runtime.nativeUnloadPending = false
  runtime.stagedActivation = undefined
}

const installChangePluginTrampoline = (
  loader: Record<PropertyKey, unknown>,
  pluginKey: string,
  warn?: WarnFn
): { installed: boolean, restore: () => HostLoaderRestoreStatus } => {
  const marker = loader[CHANGE_PLUGIN_MARKER]
  if (isChangePluginPatchState(marker)) {
    if (loader.changePlugin === marker.patched) return { installed: true, restore: marker.restore }
    safeWarn(warn, '[宿主 loader 补丁] changePlugin marker 已过期')
    return { installed: false, restore: () => 'noop' }
  }
  if (Object.getOwnPropertyDescriptor(loader, CHANGE_PLUGIN_MARKER)) {
    safeWarn(warn, '[宿主 loader 补丁] changePlugin marker 已存在且不兼容')
    return { installed: false, restore: () => 'noop' }
  }

  const originalCandidate = loader.changePlugin
  if (typeof originalCandidate !== 'function') return { installed: false, restore: () => 'noop' }
  const original = originalCandidate as NonNullable<HostLoader['changePlugin']>
  const descriptor = Object.getOwnPropertyDescriptor(loader, 'changePlugin')
  if (descriptor && (!('value' in descriptor) || (descriptor.configurable === false && descriptor.writable !== true))) {
    safeWarn(warn, '[宿主 loader 补丁] changePlugin 属性描述符不可写且不可配置')
    return { installed: false, restore: () => 'noop' }
  }
  if (!descriptor && !Object.isExtensible(loader)) {
    safeWarn(warn, '[宿主 loader 补丁] loader 不可扩展，无法安装 changePlugin 跳板')
    return { installed: false, restore: () => 'noop' }
  }

  const patched: NonNullable<HostLoader['changePlugin']> = async function (this: unknown, ...args: unknown[]) {
    if (args[0] !== pluginKey) return Reflect.apply(original, this, args)

    const runtime = getRuntime()
    if (runtime.switchPhase === 'idle' || runtime.switchPhase === 'partial_stopped') {
      runtime.admittingNewTasks = false
      runtime.deactivated = true
      if (runtime.generation > runtime.lastUnloadedGeneration) {
        runtime.lastUnloadedGeneration = runtime.generation
        await runDisposers()
        runtime.generation += 1
      }
      runtime.switchPhase = 'idle'
      runtime.nativeUnloadPending = true
    }

    let result: unknown
    try {
      result = await Reflect.apply(original, this, args)
    } catch (error) {
      stopGeneration('JiuLi changePlugin 执行失败')
      throw error
    }
    if (result !== true || getRuntime().switchPhase === 'partial_stopped') {
      stopGeneration(result === false ? 'JiuLi changePlugin 返回失败' : 'JiuLi changePlugin 未完成新代注册')
      return false
    }

    try {
      if (!await activateStagedGeneration()) {
        stopGeneration('JiuLi changePlugin 成功但新代未登记激活入口')
        return false
      }
    } catch (error) {
      stopGeneration('JiuLi 新代激活失败')
      throw error
    }
    runtime.nativeUnloadPending = false
    return true
  }

  let restored = false
  const restore = (): HostLoaderRestoreStatus => {
    if (restored) return 'noop'
    restored = true
    if (loader.changePlugin !== patched) return 'conflict'
    try {
      if (descriptor) Object.defineProperty(loader, 'changePlugin', descriptor)
      else Reflect.deleteProperty(loader, 'changePlugin')
      if (loader[CHANGE_PLUGIN_MARKER] === state) Reflect.deleteProperty(loader, CHANGE_PLUGIN_MARKER)
      return 'restored'
    } catch {
      return 'conflict'
    }
  }
  const state: ChangePluginPatchState = { brand: CHANGE_PLUGIN_BRAND, original, patched, restore }
  try {
    Object.defineProperties(loader, {
      changePlugin: {
        ...(descriptor ?? { configurable: true, enumerable: true, writable: true }),
        value: patched
      },
      [CHANGE_PLUGIN_MARKER]: { configurable: true, enumerable: false, value: state }
    })
  } catch (error) {
    try {
      if (descriptor) Object.defineProperty(loader, 'changePlugin', descriptor)
      else Reflect.deleteProperty(loader, 'changePlugin')
    } catch {}
    safeWarn(warn, `[宿主 loader 补丁] changePlugin 跳板写入失败：${describeError(error)}`)
    return { installed: false, restore: () => 'noop' }
  }
  return { installed: true, restore }
}

const functionSource = (value: (...args: never[]) => unknown): string =>
  Function.prototype.toString.call(value)

const orderedAnchors = (source: string, anchors: readonly string[]): boolean => {
  let offset = -1
  for (const anchor of anchors) {
    offset = source.indexOf(anchor, offset + 1)
    if (offset < 0) return false
  }
  return true
}

const validateLoader = (value: unknown): { loader?: HostLoader, reason?: string } => {
  if (!isRecord(value)) return { reason: 'loader 不是对象' }
  for (const field of ['groupCD', 'singleCD', 'msgThrottle'] as const) {
    if (!isRecord(value[field])) return { reason: `loader.${field} 不是限流桶` }
  }
  if (!Array.isArray(value.priority)) return { reason: 'loader.priority 不是数组' }
  for (const method of ['deal', 'checkLimit', 'setLimit'] as const) {
    if (typeof value[method] !== 'function') return { reason: `loader.${method} 不是函数` }
  }
  if (Object.getOwnPropertyDescriptor(value, PATCH_MARKER)) {
    return {
      reason: readPatchState(value)
        ? 'loader 方法已被第三方替换，旧补丁 marker 过期'
        : 'loader 已存在不兼容的补丁 marker'
    }
  }

  const loader = value as unknown as HostLoader
  const dealSource = functionSource(loader.deal)
  const missingCall = DEAL_COOLDOWN_CALLS.find(call => !dealSource.includes(call))
  if (missingCall) {
    return { reason: `loader.deal 未按 ${missingCall} 形状传入群配置，补丁装上也不会生效` }
  }
  if (!orderedAnchors(dealSource, ['checkBlack', DEAL_COOLDOWN_CALLS[0], 'dealEvent', DEAL_COOLDOWN_CALLS[1]])) {
    return { reason: 'loader.deal 调用顺序锚点不兼容' }
  }

  const checkSource = functionSource(loader.checkLimit)
  if (!['groupCD', 'singleCD', 'msgThrottle'].every(anchor => checkSource.includes(anchor))) {
    return { reason: 'loader.checkLimit 缺少三类限流锚点' }
  }
  const setSource = functionSource(loader.setLimit)
  if (!['groupCD', 'singleCD'].every(anchor => setSource.includes(anchor))) {
    return { reason: 'loader.setLimit 缺少冷却配置锚点' }
  }

  for (const method of ['checkLimit', 'setLimit'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(loader, method)
    if (descriptor && (!('value' in descriptor) || descriptor.configurable === false)) {
      return { reason: `loader.${method} own descriptor 不可覆盖` }
    }
  }
  if (!Object.isExtensible(loader)) {
    return { reason: 'loader 不可扩展，无法新增补丁 marker' }
  }
  return { loader }
}

const restoreDescriptor = (
  loader: HostLoader,
  key: CooldownMethod,
  descriptor: PropertyDescriptor | undefined
): void => {
  if (descriptor) Object.defineProperty(loader, key, descriptor)
  else delete loader[key]
}

// defineProperties 不是原子的，失败时逐项退回原 own descriptor，每一步失败都不能挡住下一步
const rollbackInstall = (
  loader: HostLoader,
  checkDescriptor: PropertyDescriptor | undefined,
  setDescriptor: PropertyDescriptor | undefined
): boolean => {
  const steps = [
    () => restoreDescriptor(loader, 'checkLimit', checkDescriptor),
    () => restoreDescriptor(loader, 'setLimit', setDescriptor),
    () => {
      if (Object.getOwnPropertyDescriptor(loader, PATCH_MARKER)?.configurable) delete loader[PATCH_MARKER]
    }
  ]
  let clean = true
  for (const step of steps) {
    try {
      step()
    } catch {
      clean = false
    }
  }
  return clean
}

const installValidatedLoader = (loader: HostLoader, warn?: WarnFn): HostLoaderPatchResult => {
  const checkDescriptor = Object.getOwnPropertyDescriptor(loader, 'checkLimit')
  const setDescriptor = Object.getOwnPropertyDescriptor(loader, 'setLimit')
  const originalCheckLimit = loader.checkLimit
  const originalSetLimit = loader.setLimit
  // 跑在宿主全部消息的分发热路径上：checkLimit 前读不了异步的引用消息，只判同步可见的正文/raw/消息段，识别抛错也只能退回原配置、不能炸整个分发
  const configFor = (event: unknown, config?: Record<string, unknown>): Record<string, unknown> | undefined => {
    if (!config || !isRecord(event) || !event.group_id) return config
    try {
      // 选集按钮排在链接判定前：对普通消息只是一次前缀锚定的正则，比链接候选扫描便宜，命中时消息里也不会有链接
      return isEpisodeSelectionCooldownExempt(event) || hasSupportedLinkInEvent(event as Parameters<typeof hasSupportedLinkInEvent>[0])
        ? { ...config, singleCD: 0 }
        : config
    } catch {
      return config
    }
  }

  const patchedCheckLimit: HostLoader['checkLimit'] = function (this: HostLoader, event, config) {
    return originalCheckLimit.call(this, event, configFor(event, config))
  }
  const patchedSetLimit: HostLoader['setLimit'] = function (this: HostLoader, event, config) {
    return originalSetLimit.call(this, event, configFor(event, config))
  }

  let restored = false
  const restore = (): HostLoaderRestoreStatus => {
    if (restored) return 'noop'
    restored = true
    let conflict = false
    if (loader.checkLimit === patchedCheckLimit) restoreDescriptor(loader, 'checkLimit', checkDescriptor)
    else conflict = true
    if (loader.setLimit === patchedSetLimit) restoreDescriptor(loader, 'setLimit', setDescriptor)
    else conflict = true
    if (readPatchState(loader)?.restore === restore) delete loader[PATCH_MARKER]
    return conflict ? 'conflict' : 'restored'
  }

  try {
    Object.defineProperties(loader, {
      checkLimit: { configurable: true, value: patchedCheckLimit, writable: true },
      setLimit: { configurable: true, value: patchedSetLimit, writable: true },
      [PATCH_MARKER]: {
        configurable: true,
        enumerable: false,
        value: {
          brand: PATCH_BRAND,
          checkLimit: patchedCheckLimit,
          setLimit: patchedSetLimit,
          restore
        } satisfies PatchState
      }
    })
  } catch (error) {
    const clean = rollbackInstall(loader, checkDescriptor, setDescriptor)
    safeWarn(warn, `[宿主 loader 补丁] 未安装：写入补丁失败${clean ? '，已回滚' : '，且回滚不完整'}：${describeError(error)}`)
    return noopResult()
  }

  return { installed: true, restore }
}

const installOnLoader = (value: unknown, warn?: WarnFn, pluginKey = basename(PluginPath)): HostLoaderPatchResult => {
  const isJiuLi = isJiuLiLoader(value)
  const active = activePatchState(value)
  let cooldown: HostLoaderPatchResult
  if (active) {
    cooldown = { installed: true, restore: active.restore }
  } else {
    const validation = validateLoader(value)
    if (validation.loader) cooldown = installValidatedLoader(validation.loader, warn)
    else if (isJiuLi) cooldown = noopResult()
    else {
      safeWarn(warn, `[宿主 loader 补丁] 未安装：${validation.reason}`)
      return noopResult()
    }
  }
  if (!isJiuLi) return cooldown

  const changePlugin = installChangePluginTrampoline(value, pluginKey, warn)
  let restored = false
  return {
    installed: cooldown.installed || changePlugin.installed,
    isJiuLi: true,
    changePluginInstalled: changePlugin.installed,
    isRegistrationComplete: apps => {
      // online 可能早于超时插件收尾，注册失败也会写 load_time，但会先清掉该 key 的 priority。
      const { load_time: times, priority } = value
      if (!isRecord(times) || !Object.hasOwn(times, pluginKey) || !Number.isFinite(times[pluginKey]) || !Array.isArray(priority)) return false
      const pending = new Set<unknown>(Object.values(apps))
      if (!pending.size) return false
      for (const entry of priority) {
        if (isRecord(entry) && entry.key === pluginKey && !pending.delete(entry.class)) return false
      }
      return pending.size === 0
    },
    restore: () => {
      if (restored) return 'noop'
      restored = true
      let conflict = false
      let didRestore = false
      if (cooldown.installed) {
        const status = cooldown.restore()
        conflict ||= status === 'conflict'
        didRestore ||= status === 'restored'
      }
      if (changePlugin.installed) {
        const status = changePlugin.restore()
        conflict ||= status === 'conflict'
        didRestore ||= status === 'restored'
      }
      return conflict ? 'conflict' : didRestore ? 'restored' : 'noop'
    }
  }
}

export function installHostLoaderPatch (options: ExplicitLoaderOptions): HostLoaderPatchResult
export function installHostLoaderPatch (options?: InstallHostLoaderPatchOptions): Promise<HostLoaderPatchResult>
export function installHostLoaderPatch (
  options: InstallHostLoaderPatchOptions = {}
): HostLoaderPatchResult | Promise<HostLoaderPatchResult> {
  const pluginKey = options.pluginKey ?? basename(PluginPath)
  if ('loader' in options) return installOnLoader(options.loader, options.warn, pluginKey)

  return import(HOST_LOADER_MODULE)
    .then(hostModule => installOnLoader(hostModule.default, options.warn, pluginKey))
    .catch(error => {
      safeWarn(options.warn, `[宿主 loader 补丁] 安装宿主 loader 补丁失败：${describeError(error)}`)
      return noopResult()
    })
}
