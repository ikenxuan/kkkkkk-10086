import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CodePath } from '@/dir'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { runDisposers } from './disposers'
import { installGenerationHooks, isHotReloadSupported, isNodeVersionTooLow } from './hooks'
import { notifyMaster, reloadHostPlugin, type HostReloadResult } from './host-reload'
import { GENERATION_QUERY, getRuntime, MIN_NODE_VERSION } from './runtime'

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
export const reloadPlugin = async (options: ReloadOptions = {}): Promise<ReloadResult> => {
  const runtime = getRuntime()

  if (!isHotReloadSupported()) {
    return {
      ok: false,
      tornDown: false,
      // 版本够时只剩两种成因（导出缺失、安装抛错），这里分不开，所以不说死是哪一种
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

  // 重入会让两次重载的撤销与重新求值交错，第二次的 disposer 表里装的是第一次刚登记到一半的条目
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
  runtime.reloading = true

  try {
    const { disposed, failed } = await runDisposers()
    runtime.generation += 1
    const generation = runtime.generation

    const importEntry = options.importEntry ?? (async (url: string) => await import(url))
    // 只替了 importEntry 就整步跳过，别让替身身后那条真实通路溜出去（见 ReloadOptions.reloadHost）
    const reloadHost = options.reloadHost ??
      (options.importEntry ? undefined : (apps?: Record<string, unknown>) => reloadHostPlugin({ apps }))

    let apps: Record<string, unknown> | undefined
    try {
      const entry = await importEntry(entryUrl(generation))
      if (typeof entry === 'object' && entry !== null && 'apps' in entry) {
        const candidate = entry.apps
        if (typeof candidate === 'object' && candidate !== null &&
          Object.values(candidate).every(App => typeof App === 'function')) {
          apps = candidate as Record<string, unknown>
        }
      }
    } catch (error) {
      kkkLogger.error(`[热重载] 第 ${generation} 代加载失败`, error)
      return {
        ok: false,
        tornDown: true,
        reason: error instanceof Error ? error.message : String(error),
        generation,
        disposed,
        failed
      }
    }

    // 宿主那步失败不翻 ok：代次已经换成功、旧代副作用早撤了回不去，让异常漏出去会把「命令表照旧」升级成「整次重载失败」
    let host: HostReloadResult | undefined
    if (reloadHost) {
      try {
        host = await reloadHost(apps)
      } catch (error) {
        host = { status: 'failed', reason: error instanceof Error ? error.message : String(error), registered: 0 }
      }
    }

    if (host?.status === 'reloaded' && host.swapped === true && options.callerExplainsSwap !== true) {
      notifyMaster(
        `#kkk重载 已把消息命令换到新版（${host.registered} 个 app）；推送、清缓存、检查更新这些定时任务仍是旧版，要重启 Bot 才换`,
        '换类后的定时任务提示'
      ).catch(error => kkkLogger.warn('[热重载] 换类后的定时任务提示私聊失败', error))
    }

    kkkLogger.info(`[热重载] 已切到第 ${generation} 代（撤销 ${disposed} 处副作用，失败 ${failed} 处）`)
    return { ok: true, tornDown: true, generation, disposed, failed, host }
  } finally {
    runtime.reloading = false
  }
}
