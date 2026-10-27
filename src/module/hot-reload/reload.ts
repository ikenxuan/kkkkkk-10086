import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CodePath } from '@/dir'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { runDisposers } from './disposers'
import { installGenerationHooks, isHotReloadSupported, isNodeVersionTooLow } from './hooks'
import { reloadHostPlugin, type HostReloadResult } from './host-reload'
import { GENERATION_QUERY, getRuntime, MIN_NODE_VERSION } from './runtime'

export interface ReloadResult {
  ok: boolean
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
   */
  reloadHost?: () => Promise<HostReloadResult>
}

/**
 * 换一代并重新求值整棵插件模块图。
 *
 * 顺序是硬要求：**先撤旧代，再进新代**。反过来的话，新代会在旧代的补丁、
 * 端口监听、录制队列都还在的前提下装第二份 —— `host-loader-patch` 会把新代的
 * 补丁叠在旧代的补丁上，之后旧代 restore 一跑就把两层一起掀掉；API 服务会撞
 * `EADDRINUSE`；同一个直播间会被两代同时录。
 *
 * 换代之后再让宿主重建 `priority[]`，新命令和改了名的命令才即时生效 —— `rule[]` 是宿主的
 * 加载期快照，光换模块代次只换掉模块级状态（配置、平台模块、各种单例），已经注册进
 * 宿主的 app 实例仍是旧代的。这一步失败不算整体失败：模块代次已经换成功了，
 * 宿主接口对不上时退回旧行为（命令表照旧，改完命令仍需重启），由回复告知用户。
 *
 * 顺序也是硬要求：**先 import 入口，再驱动宿主**。宿主那步会重新 import 插件根的
 * `index.js`，它 re-export 的 `lib/index.js` 已经带着新代次进了模块缓存，于是那次
 * import 只是取缓存拿 `apps`，不会把入口的副作用（建库、装补丁、起服务）跑第二遍。
 * 反过来先动宿主，入口就会被真的求值两次。
 * @param options 注入点，仅测试使用
 * @returns 本次重载的结果；失败时 `reason` 说明卡在哪一步
 */
export const reloadPlugin = async (options: ReloadOptions = {}): Promise<ReloadResult> => {
  const runtime = getRuntime()

  if (!isHotReloadSupported()) {
    return {
      ok: false,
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
    const reloadHost = options.reloadHost ?? (options.importEntry ? undefined : reloadHostPlugin)

    try {
      await importEntry(entryUrl(generation))
    } catch (error) {
      kkkLogger.error(`[热重载] 第 ${generation} 代加载失败`, error)
      return {
        ok: false,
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
        host = await reloadHost()
      } catch (error) {
        host = { status: 'failed', reason: error instanceof Error ? error.message : String(error), registered: 0 }
      }
    }

    kkkLogger.info(`[热重载] 已切到第 ${generation} 代（撤销 ${disposed} 处副作用，失败 ${failed} 处）`)
    return { ok: true, generation, disposed, failed, host }
  } finally {
    runtime.reloading = false
  }
}
