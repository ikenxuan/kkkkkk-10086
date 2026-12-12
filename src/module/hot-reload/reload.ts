import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CodePath } from '@/dir'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { runDisposers } from './disposers'
import { installGenerationHooks, isHotReloadSupported, isNodeVersionTooLow } from './hooks'
import { notifyMaster, preflightHostReload, reloadHostPlugin, type HostReloadResult } from './host-reload'
import { GENERATION_QUERY, getRuntime, MIN_NODE_VERSION, type SwitchPhase } from './runtime'

export interface ReloadResult {
  ok: boolean
  /** 是否已经撤过副作用；为 true 时失败就回不到旧代 */
  tornDown: boolean
  /** 失败原因，成功时为 undefined */
  reason?: string
  generation: number
  disposed: number
  failed: number
  /**
   * 宿主命令表的重建结果。
   *
   * 换代失败时为 undefined —— 那种情况下根本没走到这一步；单测注入了 `importEntry`
   * 但没给 `reloadHost` 时同样为 undefined。
   */
  host?: HostReloadResult
}

/**
 * 入口模块 URL。
 *
 * 指向 `lib/index.js` 而不是插件根的 `index.js`：后者只有一行 `export * from './lib/index.js'`，
 * 它自己在 `CodePath` 之外、不参与换代，于是重新 import 它拿回的仍是旧代的绑定。
 * 直接进 `lib/index.js` 才吃得到代次标记。
 */
const entryUrl = (generation: number): string => {
  const href = pathToFileURL(join(CodePath, 'index.js')).href
  const url = new URL(href)
  url.searchParams.set(GENERATION_QUERY, String(generation))
  return url.href
}

export interface ReloadOptions {
  /**
   * 注入入口 import。
   *
   * 只为测试留的缝：真实入口一跑就会初始化数据库、建目录、装宿主补丁、起 API 服务，
   * 在单测里不能真的跑一遍。生产路径不传这个参数。
   */
  importEntry?: (url: string) => Promise<unknown>
  /**
   * 注入宿主命令表重建。
   *
   * 和 `importEntry` 绑在一起：真实实现会 import 宿主 loader（连带拉起
   * `lib/config/config.js`），并且它自己就会去 import 插件根的 `index.js`
   * —— 那是一次真实的入口求值。所以传了 `importEntry` 却没传这个时，
   * 本步整个跳过（`host` 为 undefined），不然就等于绕过替身把入口真跑了一遍。
   * @param apps 本轮入口导出的 apps
   */
  reloadHost?: (apps?: Record<string, unknown>) => Promise<HostReloadResult>
  /** 调用方自己的回话会说明换类后定时任务仍是旧代；不认识 `swapped` 的旧 admin 不传，由本函数私聊主人补上 */
  callerExplainsSwap?: boolean
  /** 测试注入的宿主 loader（供 preflight 与默认 reloadHost 共用） */
  loader?: unknown
  /** 测试注入的撤销前宿主预检 */
  preflightHost?: () => Promise<void>
  /** 首次独立引导成功后，按宿主契约卸载引导入口与 watcher */
  cleanupBootstrap?: () => Promise<void>
}

/**
 * 按新代次求值入口，再驱动宿主重建命令表。
 *
 * 必须先撤旧代副作用，再加载新代。否则 `host-loader-patch` 会叠两层补丁，
 * 旧代 restore 会把两层一起撤掉；API 监听会触发 `EADDRINUSE`，两代还会同时录制同一个直播间。
 *
 * 换代更新的是配置、平台模块等模块级状态，宿主已注册的 app 实例仍属旧代。
 * `rule[]` 是加载期快照，只有重建命令表，新增或改名的命令才会即时生效。
 * 宿主经根 `index.js` 取得同代缓存中的 `apps`，不会再次运行入口的建库、装补丁和起服务。
 * 先确认新代入口加载成功，再触碰宿主命令表，避免入口失败时仍卸载旧命令。
 *
 * 撤过的旧代服务不能回滚，之后入口加载失败需重启 Bot；命令表回滚只恢复旧表，会与新版服务混用。
 * 宿主那步失败不改变模块换代结果；接口不支持时保留旧命令表，新增或改名的命令仍需重启才生效。
 * @param options 测试注入点，以及调用方能否自己说明换类后果
 * @returns 本次重载的结果；失败原因见 `reason`，是否已撤过副作用见 `tornDown`
 */
export interface BootstrapHotSwitchOptions extends ReloadOptions {
  /** 首次独立引导成功后，按宿主契约卸载引导入口与 watcher */
  cleanupBootstrap: () => Promise<void>
}

const runSwitchController = async (options: ReloadOptions, bootstrap: boolean): Promise<ReloadResult> => {
  const runtime = getRuntime()

  if (!isHotReloadSupported()) {
    return {
      ok: false,
      tornDown: false,
      reason: isNodeVersionTooLow()
        ? `当前 Node ${process.versions.node} 低于 ${MIN_NODE_VERSION}，热重载不可用`
        : '当前运行时的 module.registerHooks 不可用或安装失败，热重载不可用；启动日志里有详情',
      generation: runtime.generation,
      disposed: 0,
      failed: 0
    }
  }

  if (!installGenerationHooks()) {
    return {
      ok: false,
      tornDown: false,
      reason: '代次钩子未就位',
      generation: runtime.generation,
      disposed: 0,
      failed: 0
    }
  }

  if (runtime.reloading) {
    return {
      ok: false,
      tornDown: false,
      reason: '已有一次重载正在进行',
      generation: runtime.generation,
      disposed: 0,
      failed: 0
    }
  }
  if (bootstrap && !options.cleanupBootstrap) {
    return {
      ok: false,
      tornDown: false,
      reason: '引导入口收尾操作未提供',
      generation: runtime.generation,
      disposed: 0,
      failed: 0
    }
  }

  runtime.reloading = true
  const previousPhase = runtime.switchPhase
  const previousAdmitting = runtime.admittingNewTasks
  const previousDeactivated = runtime.deactivated
  let phase: SwitchPhase = 'preflight'
  let tornDown = false
  let disposed = 0
  let failed = 0
  let host: HostReloadResult | undefined
  let generation = runtime.generation
  let entry: unknown

  try {
    runtime.switchPhase = phase
    if (options.preflightHost) {
      await options.preflightHost()
    } else if ('loader' in options || !options.importEntry) {
      const preflight = await preflightHostReload('loader' in options ? { loader: options.loader } : {})
      if (!preflight.ok) throw new Error(preflight.reason)
    }

    phase = 'closing_admission'
    runtime.switchPhase = phase
    runtime.admittingNewTasks = false
    runtime.deactivated = true

    phase = 'revoking_old'
    runtime.switchPhase = phase
    tornDown = true
    const revoked = await runDisposers()
    disposed += revoked.disposed
    failed += revoked.failed

    phase = 'staging_new'
    runtime.switchPhase = phase
    runtime.generation += 1
    generation = runtime.generation

    const importEntry = options.importEntry ?? (async (url: string) => await import(url))
    entry = await importEntry(entryUrl(generation))
    let apps: Record<string, unknown> | undefined
    if (typeof entry === 'object' && entry !== null && 'apps' in entry) {
      const candidate = entry.apps
      if (typeof candidate === 'object' && candidate !== null &&
        Object.values(candidate).every(App => typeof App === 'function')) {
        apps = candidate as Record<string, unknown>
      }
    }

    phase = 'registering_host'
    runtime.switchPhase = phase
    const useDefaultReloadHost = !options.importEntry || 'loader' in options
    const reloadHost = options.reloadHost ?? (useDefaultReloadHost
      ? async (nextApps?: Record<string, unknown>) => {
        const hostOptions = 'loader' in options ? { loader: options.loader, apps: nextApps } : { apps: nextApps }
        return await reloadHostPlugin(hostOptions)
      }
      : undefined)
    if (reloadHost) {
      try {
        host = await reloadHost(apps)
      } catch (error) {
        host = { status: 'failed', reason: error instanceof Error ? error.message : String(error), registered: 0 }
        throw error
      }
      if (host.status !== 'reloaded' && host.status !== 'unchanged') {
        throw new Error(host.reason ?? `宿主注册失败：${host.status}`)
      }
    }

    phase = 'activating'
    runtime.switchPhase = phase
    const staged = runtime.stagedActivation
    if (staged?.generation === generation) {
      await staged.activate()
    } else if (typeof entry === 'object' && entry !== null && 'activate' in entry && typeof entry.activate === 'function') {
      await entry.activate()
    } else if (!options.importEntry) {
      throw new Error('新代入口未登记 staged activation')
    }

    if (bootstrap) {
      phase = 'cleaning_bootstrap'
      runtime.switchPhase = phase
      await options.cleanupBootstrap?.()
    }

    runtime.switchPhase = 'idle'
    runtime.failedPhase = undefined
    runtime.deactivated = false
    runtime.deactivationReason = undefined
    runtime.admittingNewTasks = true

    if (host?.status === 'reloaded' && host.swapped !== true) {
      kkkLogger.info(`kkkkkk-10086 已重载（第 ${generation} 代）`)
    }

    if (host?.status === 'reloaded' && host.swapped === true && options.callerExplainsSwap !== true) {
      notifyMaster(
        `#kkk重载 已把消息命令换到新版（${host.registered} 个 app）；推送、清缓存、检查更新这些定时任务仍是旧版，要重启 Bot 才换`,
        '换类后的定时任务提示'
      ).catch(error => kkkLogger.warn('[热重载] 换类后的定时任务提示私聊失败', error))
    }

    kkkLogger.info(`[热重载] 已切到第 ${generation} 代（撤销 ${disposed} 处副作用，失败 ${failed} 处）`)
    return { ok: true, tornDown, generation, disposed, failed, host }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (!tornDown) {
      runtime.switchPhase = previousPhase
      runtime.admittingNewTasks = previousAdmitting
      runtime.deactivated = previousDeactivated
      return { ok: false, tornDown: false, reason, generation: runtime.generation, disposed, failed, host }
    }

    runtime.switchPhase = 'partial_stopped'
    runtime.failedPhase = phase
    runtime.admittingNewTasks = false
    runtime.deactivated = true
    runtime.deactivationReason = reason
    if (runtime.stagedActivation?.generation === generation) runtime.stagedActivation = undefined
    const stagedCleanup = await runDisposers()
    disposed += stagedCleanup.disposed
    failed += stagedCleanup.failed
    kkkLogger.error(`[热重载] 第 ${generation} 代加载失败`, error)
    return { ok: false, tornDown: true, reason, generation, disposed, failed, host }
  } finally {
    runtime.reloading = false
  }
}

/**
 * 按新代次求值入口，再驱动宿主重建命令表并激活新代。
 * @param options 测试注入点，以及调用方能否自己说明换类后果
 * @returns 本次重载的结果；失败原因见 `reason`，是否已撤过副作用见 `tornDown`
 */
export const reloadPlugin = async (options: ReloadOptions = {}): Promise<ReloadResult> =>
  await runSwitchController(options, false)

export const runBootstrapHotSwitch = async (options: BootstrapHotSwitchOptions): Promise<ReloadResult> =>
  await runSwitchController(options, true)
