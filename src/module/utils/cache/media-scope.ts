import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { isNewTaskAdmitted } from '@/module/hot-reload/index'
import Config from '@/module/utils/config/Config'
import { beginTaskResponsibility } from '@/module/utils/parse/ParseScheduler'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { getCacheManager, getMediaScopeStorage, resolveProductionCacheOptions } from './runtime'
import type { CacheManager } from './workspace'

export type MediaScope = {
  removeCache: true
  manager: CacheManager
  workspace: Awaited<ReturnType<CacheManager['createWorkspace']>>
  directories: Readonly<{ video: string, images: string }>
  uses: number
  ended: boolean
  releaseResponsibility: () => void
} | {
  removeCache: false
  manager: undefined
  workspace: undefined
  directories: undefined
  uses: 0
  ended: false
}

const endUse = (scope: Extract<MediaScope, { removeCache: true }>): void => {
  scope.uses--
  if (scope.uses === 0) {
    scope.ended = true
    Promise.resolve().then(() => scope.workspace.release()).catch(error => {
      kkkLogger.warn('媒体作用域释放失败', error)
    }).finally(scope.releaseResponsibility)
  }
}

const currentScope = (): MediaScope | undefined => {
  const scope = getMediaScopeStorage().getStore()
  if (scope?.ended) throw new Error('MEDIA_SCOPE_ENDED')
  return scope
}

export const withMediaScope = async <T>(
  manager: CacheManager | undefined,
  operation: () => Promise<T>
): Promise<T> => {
  const storage = getMediaScopeStorage()
  if (!manager) return await storage.run(undefined, operation)
  const releaseResponsibility = beginTaskResponsibility()
  const workspace = await manager.createWorkspace('media').catch(error => {
    releaseResponsibility()
    throw error
  })
  const directories = { video: join(workspace.path, 'video'), images: join(workspace.path, 'images') }
  try {
    await mkdir(directories.video)
    await mkdir(directories.images)
  } catch (error) {
    try {
      await workspace.release(0)
    } catch (releaseError) {
      kkkLogger.warn('媒体作用域释放失败', releaseError)
    } finally {
      releaseResponsibility()
    }
    throw error
  }
  const scope: MediaScope = { removeCache: true, manager, workspace, directories, uses: 1, ended: false, releaseResponsibility }
  return await storage.run(scope, async () => {
    try {
      return await operation()
    } finally {
      endUse(scope)
    }
  })
}

export const withMediaTaskScope = async <T>(
  { removeCache, manager, requireAdmission = true }: { removeCache: boolean, manager?: CacheManager, requireAdmission?: boolean },
  operation: () => Promise<T>
): Promise<T> => {
  if (requireAdmission && !isNewTaskAdmitted()) {
    throw Object.assign(new Error('HOT_RELOAD_ADMISSION_CLOSED'), { code: 'HOT_RELOAD_ADMISSION_CLOSED' })
  }
  if (removeCache) return await withMediaScope(manager ?? getCacheManager(resolveProductionCacheOptions(Config.app)), operation)
  return await getMediaScopeStorage().run({ removeCache: false, manager: undefined, workspace: undefined, directories: undefined, uses: 0, ended: false }, operation)
}

export const currentRemoveCacheSnapshot = (): boolean | undefined => getMediaScopeStorage().getStore()?.removeCache

export const resolveEffectiveRemoveCache = (): boolean => currentRemoveCacheSnapshot() ?? Boolean(Config.app.removeCache)

export const currentMediaCacheManager = (): CacheManager | undefined => getMediaScopeStorage().getStore()?.manager

export const currentMediaDirectories = (): Readonly<{ video: string, images: string }> | undefined =>
  currentScope()?.directories

export const beginMediaUse = (): () => void => {
  const scope = currentScope()
  if (!scope?.removeCache) return () => {}
  scope.uses++
  let ended = false
  return () => {
    if (ended) return
    ended = true
    endUse(scope)
  }
}
