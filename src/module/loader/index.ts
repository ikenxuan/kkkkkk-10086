import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AppsPath } from '@/dir'
import { currentGeneration, getHotReloadRuntime, runDisposers } from '@/module/hot-reload/index'

export type AppModule = Record<string, unknown>
export type PluginConstructor = typeof plugin

export interface LoadAppsResult {
  apps: Record<string, PluginConstructor>
  loadedFiles: string[]
  failedFiles: Array<{ file: string; error: unknown }>
}

export interface WrapAppOptions {
  classGeneration?: number
  degradedShell?: boolean
}

const isDiagnosticOrRetryRule = (className: string, fncName: unknown): boolean =>
  (className === 'kkkAdmin' && fncName === 'hotReload') ||
  (className === 'kkkHelp' && fncName === 'version')

const defaultExemptRules = (className: string): Array<{ reg: string, fnc: string }> => {
  if (className === 'kkkAdmin') return [{ reg: '^#?kkk重载$', fnc: 'hotReload' }]
  if (className === 'kkkHelp') return [{ reg: '^#?kkk版本$', fnc: 'version' }]
  return []
}

const enterPartialStopped = (error: unknown): void => {
  const runtime = getHotReloadRuntime()
  runtime.switchPhase = 'partial_stopped'
  runtime.failedPhase ??= 'registering_host'
  runtime.admittingNewTasks = false
  runtime.deactivated = true
  runtime.deactivationReason = error instanceof Error ? error.message : String(error)
}

export function wrapAppClass (OriginalApp: PluginConstructor, options?: WrapAppOptions): PluginConstructor {
  const className = OriginalApp.name
  const classGeneration = options?.classGeneration ?? currentGeneration()
  const forceDegraded = options?.degradedShell === true

  const isDegradedState = (): boolean => {
    const runtime = getHotReloadRuntime()
    return forceDegraded ||
      classGeneration <= runtime.lastUnloadedGeneration ||
      (runtime.switchPhase === 'partial_stopped' && classGeneration === runtime.generation)
  }

  const mountOnUnload = (instance: Record<string, unknown>, originalOnUnload?: () => unknown): void => {
    instance.onUnload = async (): Promise<void> => {
      const runtime = getHotReloadRuntime()
      if ((runtime.switchPhase === 'idle' || runtime.switchPhase === 'partial_stopped') &&
        classGeneration > runtime.lastUnloadedGeneration) {
        runtime.admittingNewTasks = false
        runtime.deactivated = true
        runtime.lastUnloadedGeneration = Math.max(runtime.lastUnloadedGeneration, classGeneration)
        if (originalOnUnload) await originalOnUnload()
        await runDisposers()
        runtime.generation += 1
        runtime.switchPhase = 'idle'
        runtime.failedPhase = undefined
        runtime.nativeUnloadPending = true
        return
      }
      runtime.lastUnloadedGeneration = Math.max(runtime.lastUnloadedGeneration, classGeneration)
    }
  }

  function WrappedApp (this: unknown, ...args: unknown[]): unknown {
    const newTarget = new.target ?? WrappedApp
    if (isDegradedState()) {
      let instance: Record<string, unknown>
      let existingRules: Array<{ reg?: unknown, fnc?: unknown }> | undefined
      try {
        instance = Reflect.construct(OriginalApp, args, newTarget) as Record<string, unknown>
        if (Array.isArray(instance.rule)) {
          existingRules = instance.rule as Array<{ reg?: unknown, fnc?: unknown }>
        }
      } catch {
        instance = Object.create(newTarget.prototype) as Record<string, unknown>
        instance.name = className === 'kkkAdmin' ? 'kkk设置' : className === 'kkkHelp' ? 'kkk帮助' : className
        instance.dsc = instance.name
        instance.event = 'message'
        instance.priority = className === 'kkkAdmin' ? 30 : 5000
      }
      instance.task = []
      instance.rule = existingRules
        ? existingRules.filter(item => isDiagnosticOrRetryRule(className, item?.fnc))
        : defaultExemptRules(className)
      const originalOnUnload = typeof instance.onUnload === 'function'
        ? (instance.onUnload as () => unknown).bind(instance)
        : undefined
      instance.init = () => undefined
      mountOnUnload(instance, originalOnUnload)
      return instance
    }

    let instance: Record<string, unknown>
    try {
      instance = Reflect.construct(OriginalApp, args, newTarget) as Record<string, unknown>
    } catch (error) {
      enterPartialStopped(error)
      throw error
    }

    const isExecutionBlocked = (): boolean => {
      const runtime = getHotReloadRuntime()
      if (classGeneration <= runtime.lastUnloadedGeneration) return true
      if (runtime.deactivated) runtime.stagedActivation?.retryColdStart?.()
      return runtime.deactivated
    }

    if (Array.isArray(instance.rule)) {
      const wrappedMethods = new Set<string>()
      for (const ruleItem of instance.rule as Array<{ fnc?: unknown }>) {
        const fncName = ruleItem?.fnc
        if (typeof fncName !== 'string' || isDiagnosticOrRetryRule(className, fncName) || wrappedMethods.has(fncName)) {
          continue
        }
        const candidate = instance[fncName]
        if (typeof candidate !== 'function') continue
        wrappedMethods.add(fncName)
        const originalMethod = candidate as (...methodArgs: unknown[]) => unknown
        instance[fncName] = function (this: unknown, ...methodArgs: unknown[]) {
          if (isExecutionBlocked()) return false
          return Reflect.apply(originalMethod, this, methodArgs)
        }
      }
    }

    const wrapTaskEntry = (entry: unknown): unknown => {
      if (!entry || typeof entry !== 'object') return entry
      const taskRecord = entry as Record<string, unknown>
      if (typeof taskRecord.fnc !== 'function') return entry
      const originalFnc = taskRecord.fnc as (...taskArgs: unknown[]) => unknown
      return {
        ...taskRecord,
        fnc: function (this: unknown, ...taskArgs: unknown[]) {
          if (isExecutionBlocked()) return undefined
          return Reflect.apply(originalFnc, this, taskArgs)
        }
      }
    }

    if (Array.isArray(instance.task)) {
      instance.task = instance.task.map(wrapTaskEntry)
    } else if (instance.task && typeof instance.task === 'object') {
      instance.task = wrapTaskEntry(instance.task)
    }

    if (typeof instance.init === 'function') {
      const originalInit = (instance.init as (...initArgs: unknown[]) => unknown).bind(instance)
      instance.init = (...initArgs: unknown[]) => {
        if (isDegradedState()) return undefined
        try {
          const result = originalInit(...initArgs)
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            return (result as Promise<unknown>).catch((error: unknown) => {
              enterPartialStopped(error)
              throw error
            })
          }
          return result
        } catch (error) {
          enterPartialStopped(error)
          throw error
        }
      }
    }

    const originalOnUnload = typeof instance.onUnload === 'function'
      ? (instance.onUnload as () => unknown).bind(instance)
      : undefined
    mountOnUnload(instance, originalOnUnload)
    return instance
  }

  Object.setPrototypeOf(WrappedApp.prototype, OriginalApp.prototype)
  Object.setPrototypeOf(WrappedApp, OriginalApp)
  Object.defineProperty(WrappedApp, 'name', { value: className, configurable: true })
  return WrappedApp as never
}

export function createDegradedAppShell (OriginalApp: PluginConstructor): PluginConstructor {
  return wrapAppClass(OriginalApp, { degradedShell: true })
}

function isConstructable (value: unknown): value is PluginConstructor {
  if (typeof value !== 'function' || !value.prototype) return false

  try {
    Reflect.construct(String, [], value)
    return true
  } catch {
    return false
  }
}

/** 导出是给 `tests/contracts/apps.test.ts` 用的：那条断言要跑这里的原件，而不是抄一份规则 */
export function getPluginConstructor (module: AppModule, file: string): PluginConstructor {
  const exports = Object.entries(module)
  const pluginExport = exports[0]
  if (exports.length !== 1 || !pluginExport || pluginExport[0] === 'default' || !isConstructable(pluginExport[1])) {
    throw new Error(`${file} must export exactly one named plugin constructor`)
  }
  return pluginExport[1]
}

export function compareAppFilenames (left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export async function loadAppsFrom (appsDir: string): Promise<LoadAppsResult> {
  const entries = await readdir(appsDir, { withFileTypes: true })
  const files = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
    .map(entry => entry.name)
    .sort(compareAppFilenames)
  const imports = files.map(file => import(pathToFileURL(join(appsDir, file)).href) as Promise<AppModule>)
  const results = await Promise.allSettled(imports)
  const apps: Record<string, PluginConstructor> = {}
  const loadedFiles: string[] = []
  const failedFiles: Array<{ file: string; error: unknown }> = []

  files.forEach((file, index) => {
    const result = results[index]
    if (!result || result.status === 'rejected') {
      failedFiles.push({ file, error: result?.reason ?? new Error(`Missing import result for ${file}`) })
      return
    }

    try {
      Object.defineProperty(apps, basename(file, '.js'), {
        value: wrapAppClass(getPluginConstructor(result.value, file)),
        enumerable: true,
        writable: true,
        configurable: true
      })
      loadedFiles.push(file)
    } catch (error) {
      failedFiles.push({ file, error })
    }
  })

  return { apps, loadedFiles, failedFiles }
}

export async function loadApps (): Promise<LoadAppsResult> {
  return await loadAppsFrom(AppsPath)
}
