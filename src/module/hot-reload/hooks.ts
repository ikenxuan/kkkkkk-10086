// 不能具名导入 registerHooks：原生 ESM 在链接期校验具名导出，低于 22.15 的 Node 没有它会让整个插件加载失败，降级判断根本走不到
import * as nodeModule from 'node:module'
import { kkkLogger } from '@/module/utils/primitives/logger'
import {
  currentGeneration,
  generationFor,
  MIN_NODE_VERSION,
  satisfiesVersion,
  shouldTagUrl,
  tagUrl,
  getRuntime
} from './runtime'

/**
 * Node 版本是不是低于 `registerHooks` 的下限。
 *
 * 热重载不可用不一定是版本问题：版本够、`registerHooks` 却被替身或兼容层摘掉，或者安装时抛错，
 * 也会降级。两处提示文案都要按这一条分句，否则会对版本够的用户说「低于 22.15.0」、让他去升级。
 * @returns 版本低于 {@link MIN_NODE_VERSION} 时为 true
 */
export const isNodeVersionTooLow = (): boolean => !satisfiesVersion(process.versions.node, MIN_NODE_VERSION)

/**
 * 判断当前运行时能不能装热重载。
 *
 * 分两道：Node 版本够不够（`registerHooks` 是 22.15 才有的）、以及它真的是个函数
 * （被替身或兼容层摘掉过也要能识别出来）。
 * 结果缓存在跨代状态里，免得每次重载都重新解析一遍版本号。
 * @returns 支持热重载时为 true
 */
export const isHotReloadSupported = (): boolean => {
  const runtime = getRuntime()
  if (runtime.supported !== undefined) return runtime.supported
  const supported = typeof nodeModule.registerHooks === 'function' && !isNodeVersionTooLow()
  runtime.supported = supported
  return supported
}

/**
 * 装上代次传播钩子。
 *
 * 全进程只装一次：`registerHooks` 每调一次就往链上多挂一层，而钩子本身读的是
 * 跨代共享的 `currentGeneration()`，换代不需要换钩子。装第二次只会让每次 resolve
 * 多走一遍同样的逻辑。
 *
 * 版本不够时不抛错 —— 热重载是增益功能，不该让整个插件加载不起来。
 * @returns 钩子已就位时为 true；版本不足或已装过都不重复装
 */
export const installGenerationHooks = (): boolean => {
  const runtime = getRuntime()
  if (runtime.hooksInstalled) return true

  if (!isHotReloadSupported()) {
    if (isNodeVersionTooLow()) {
      kkkLogger.info(
        `[热重载] 当前 Node ${process.versions.node} 低于 ${MIN_NODE_VERSION}，` +
        '已降级为不可重载（改完代码需重启 Bot）。升级 Node 即可启用 #kkk重载'
      )
    } else {
      kkkLogger.info(`[热重载] 当前运行时（Node ${process.versions.node}）没有可用的 module.registerHooks，已降级为不可重载（改完代码需重启 Bot）`)
    }
    return false
  }

  try {
    nodeModule.registerHooks({
      resolve: (specifier, context, nextResolve) => {
        const resolved = nextResolve(specifier, context)
        if (!shouldTagUrl(resolved.url)) return resolved
        // 跟随父模块的代次，入口才落到当前代：一个模块图必须整体同代，否则同一个单例会在新旧两代里各存一份
        const generation = generationFor(context.parentURL, currentGeneration())
        if (generation <= 0) return resolved
        return { ...resolved, url: tagUrl(resolved.url, generation) }
      }
    })
  } catch (error) {
    runtime.supported = false
    kkkLogger.error('[热重载] 代次钩子安装失败，已降级为不可重载', error)
    return false
  }

  runtime.hooksInstalled = true
  return true
}
