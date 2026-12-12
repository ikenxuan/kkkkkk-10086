import { AsyncLocalStorage } from 'node:async_hooks'
import { basename, join, resolve } from 'node:path'

import { PluginPath, TempPath } from '@/dir'
import { currentGeneration, getHotReloadRuntime, registerDisposer } from '@/module/hot-reload/index'
import { resolveCacheConfig } from '@/module/utils/config/app-config'
import { kkkLogger } from '@/module/utils/primitives/logger'
import type { AppConfig } from '@/types/config'

import { CacheManager, createCacheLifecycle } from './workspace'
import type { CacheLifecycle, CacheManagerOptions } from './workspace'
import type { MediaScope } from './media-scope'

interface CacheRuntime {
  lifecycle: CacheLifecycle
  manager?: CacheManager
  generation: number
  mediaScopes?: AsyncLocalStorage<MediaScope | undefined>
  stopSweep?: () => void
}

const key = Symbol.for('kkkkkk-10086.cache.lifecycle')

export const resolveProductionCacheOptions = (app?: AppConfig) => {
  const baseRoot = join(TempPath, basename(PluginPath), 'cache-workspace')
  return { mediaRoot: join(baseRoot, 'media'), htmlRoot: join(baseRoot, 'html'), policy: resolveCacheConfig(app).policy }
}

export const getCurrentCacheManager = (): CacheManager | undefined => {
  const shared = globalThis as typeof globalThis & { [key]?: CacheRuntime }
  const runtime = shared[key]
  return runtime?.generation === currentGeneration() ? runtime.manager : undefined
}

export const runProductionCacheSweep = async (trigger: 'startup' | 'manual' | 'periodic', legacyPeriodicEnabled = false) => {
  const hot = getHotReloadRuntime()
  if (hot.deactivated || hot.switchPhase === 'partial_stopped') {
    throw Object.assign(new Error('HOT_RELOAD_ADMISSION_CLOSED'), { code: 'HOT_RELOAD_ADMISSION_CLOSED' })
  }
  const manager = getCurrentCacheManager()
  if (!manager) throw Object.assign(new Error('CACHE_CLOSED'), { code: 'CACHE_CLOSED' })
  const managed = await manager.sweep()
  const legacy = { removed: 0, skipped: 0, failed: 0 }
  if (trigger === 'periodic' && !legacyPeriodicEnabled) return { managed, legacy }
  if (trigger !== 'startup') {
    const { sweepDirectory } = await import('@/module/utils/media/cache-sweep')
    const result = await sweepDirectory(join(TempPath, basename(PluginPath), 'danmaku'), {
      olderThanMs: (trigger === 'manual' ? 10 : 120) * 60_000
    })
    legacy.removed += result.removed
    legacy.skipped += result.skipped
    legacy.failed += result.failed
  }
  const { sweepStaleRenderDirs } = await import('@/module/utils/react-template/registry')
  const html = await sweepStaleRenderDirs(60 * 60_000)
  legacy.removed += html.removed
  legacy.failed += html.failed
  return { managed, legacy }
}

export const startProductionCacheSweepScheduler = (options: { intervalMs: number, legacyPeriodicEnabled: boolean }): void => {
  const storage = getMediaScopeStorage()
  const shared = globalThis as typeof globalThis & { [key]?: CacheRuntime }
  const runtime = shared[key]!
  runtime.stopSweep?.()
  const timer = storage.run(undefined, () => setInterval(() => {
    runProductionCacheSweep('periodic', options.legacyPeriodicEnabled).catch(error => {
      kkkLogger.warn('缓存定时清扫失败', error)
    })
  }, options.intervalMs).unref())
  const stop = () => {
    clearInterval(timer)
    if (runtime.stopSweep === stop) runtime.stopSweep = undefined
  }
  runtime.stopSweep = stop
  registerDisposer('cache-sweep', stop)
}

export const getMediaScopeStorage = (): AsyncLocalStorage<MediaScope | undefined> => {
  const shared = globalThis as typeof globalThis & { [key]?: CacheRuntime }
  const runtime = shared[key] ??= { lifecycle: createCacheLifecycle(), generation: currentGeneration() }
  runtime.mediaScopes ??= new AsyncLocalStorage<MediaScope | undefined>()
  return runtime.mediaScopes
}

export const getCacheManager = (options: Omit<CacheManagerOptions, 'lifecycle' | 'generation'>): CacheManager => {
  const shared = globalThis as typeof globalThis & { [key]?: CacheRuntime }
  const generation = currentGeneration()
  const runtime = shared[key] ??= { lifecycle: createCacheLifecycle(), generation }
  const roots = runtime.lifecycle.roots
  if (roots && (roots.htmlRoot !== resolve(options.htmlRoot) || roots.mediaRoot !== resolve(options.mediaRoot))) {
    throw Object.assign(new Error('CACHE_ROOTS_CHANGED'), { code: 'CACHE_ROOTS_CHANGED' })
  }
  if (runtime.manager && runtime.generation === generation) return runtime.manager
  runtime.manager = new CacheManager({ ...options, lifecycle: runtime.lifecycle, generation })
  runtime.generation = generation
  registerDisposer('cache-workspace', async () => {
    const manager = runtime.manager
    if (!manager) return
    runtime.manager = undefined
    await manager.close()
  })
  return runtime.manager
}
