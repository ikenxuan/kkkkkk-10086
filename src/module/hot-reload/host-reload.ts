import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import _ from 'lodash'
import { PluginPath } from '@/dir'
import { createDegradedAppShell, type PluginConstructor } from '@/module/loader/index'
import { getDegradedConfigSnapshot } from '@/module/utils/config/config-health'
import { sendToMasters } from '@/module/utils/host/master-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import type { ConfigName } from '@/types/config'
import { registerDisposer } from './disposers'
import { currentGeneration, getRuntime, isNewTaskAdmitted } from './runtime'

/**
 * 宿主 loader 单例的模块路径。
 *
 * 宿主模块不在 `@/` 的映射范围内。路径先存常量再交给 `import()`，
 * 避开 `eslint.config.ts` 的 `RELATIVE_DYNAMIC_IMPORT_RESTRICTION` 对相对路径字面量的限制，
 * 同 `@/module/loader/host-loader-patch` 的既有写法。
 */
const HOST_LOADER_MODULE = '../../../../../lib/plugins/loader.js'

/**
 * 重新 import 插件根 `index.js` 时的破缓存参数名。
 *
 * 关键是它不能正好等于 `GENERATION_QUERY`（`kkk`）：那样根 URL 上就凭空多了个「代次」，
 * `generationForSpecifier` 会把这串参数值当代次传给 `export * from './lib/index.js'`，
 * 整棵模块图被打进一个谁都不认识的代里，跨代共享的单例就此各存一份。
 * 不用宿主那种裸时间戳（`?<ts>`，键就是时间戳本身）则只是为了看得出是谁加的。
 *
 * 值取当前代次（`g<gen>`）不取时间戳：改配置的自动重建在一代里能跑很多次，每次换个 URL
 * 就多留一条永不释放的模块记录；按代取值时同一代命中同一条记录，宿主照样重新 `new` 出 app、
 * 读到当下的配置，记录数只随代次涨。
 */
const HOST_BUSTER_QUERY = 'kkkhost'

/** 本模块使用的宿主 `priority[]` 注册字段，参照 `lib/plugins/loader.js` 的 `loadPlugin` */
interface HostPriorityEntry {
  key: string
  plugin: { namespace?: string, [key: PropertyKey]: unknown }
  namespace?: string
  priority: number
  /** 注册时的 app 类（`loader.js:175-182`），形状闸门拿它现造实例读当下配置 */
  class?: unknown
}

/**
 * 本次重建要用到的宿主 loader 成员，全部照 `lib/plugins/loader.js` 的实物形状写。
 *
 * 不放进 `src/types/trss-yunzai.d.ts`：`@types/trss-yunzai` 根本没声明 `PluginsLoader`，
 * 那个文件是给已有声明做增补的，凭空造一个模块声明反而会把「宿主换了形状」从
 * 运行期探测变成编译期假通过。
 */
interface HostLoader {
  dir: string
  priority: HostPriorityEntry[]
  task: unknown[]
  taskMap: Map<string, Set<unknown>>
  pluginCountMap: Map<string, number>
  load_time: Record<string, number>
  pluginCount?: number
  unloadPlugin: (key: string, closeWatcher?: boolean) => unknown
  importPlugin: (file: { name: string, path: string }) => unknown
  loadPlugin?: (file: { name: string, path: string }, app: unknown) => unknown
  createTask: () => unknown
  startTask?: (...args: unknown[]) => unknown
  buildEventIndex?: () => unknown
  watcher?: Record<PropertyKey, unknown>
  registerHandlers: (plugin: unknown, namespace?: string) => unknown
  /** 宿主登记的 init 清理器（`loader.js:33`、`:185-189`）；有本插件的条目时不能重建，见 `reloadHostPlugin` */
  initializerMap?: Map<string, unknown>
  /** 宿主按插件 key 串行化的操作队列（`loader.js:34`、`:737-756`） */
  pluginOperations?: Map<string, Promise<unknown>>
}

export type HostCapability = 'jiuli' | 'trss' | 'miao' | 'unknown'

export type HostReloadStatus =
  /** `priority[]` 已重建，或 Miao 上换了我方条目的类（见 `swapped`）；新命令和改了名的命令即时生效 */
  | 'reloaded'
  /** 宿主接口不齐、key 对不上、登记了本插件的 init 清理器，或 Miao 上新代增删了 app、带 init/handler；一个字都没动，退回「只换模块代次」 */
  | 'unsupported'
  /** 新代注册失败，旧条目已还原，Bot 仍按旧命令表工作 */
  | 'rolledBack'
  /** 中途抛错，宿主状态无法保证；`hostUntouched` 为 true 时宿主数组没动过 */
  | 'failed'
  /** 新旧命令表形状全相等，宿主一个字都没动（只在 `onlyIfChanged` 时出现） */
  | 'unchanged'

export interface HostReloadResult {
  status: HostReloadStatus
  /** 降级、回滚或失败的原因；`reloaded` / `unchanged` 时为 undefined */
  reason?: string
  /** 当前挂在宿主 `priority[]` 上、属于本插件的 app 条数 */
  registered: number
  /** 形状闸门判为变了时新形状的 sha1，只给私聊去重用；闸门没跑或判 unchanged 时为 undefined */
  shapeKey?: string
  /** Miao 上换的是类而非重建，定时任务仍是旧代 */
  swapped?: true
  /** 宿主数组一个字都没动 */
  hostUntouched?: true
}

export interface HostReloadOptions {
  /**
   * 注入宿主 loader。
   *
   * 只为测试留的缝：真实 loader 一 import 就会连带拉起宿主 `lib/config/config.js`，
   * 在单测里会连锁炸掉一批无关用例。生产路径不传这个参数。
   */
  loader?: unknown
  /** 新旧命令表形状全相等就不重建；改配置的自动重建传 true，`#kkk重载` 不传 */
  onlyIfChanged?: boolean
  /** `#kkk重载` 传入的新代入口 apps，只有 Miao 换类用；自动重建不传 */
  apps?: Record<string, unknown>
}

const isRecord = (value: unknown): value is Record<PropertyKey, unknown> =>
  typeof value === 'object' && value !== null

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const MIAO_LEGACY_TASK_NAMES: ReadonlySet<string> = new Set([
  '[kkkkkk-10086] 视频缓存自动删除',
  '[kkkkkk-10086] 插件更新检测',
  '哔哩哔哩更新推送',
  '抖音更新推送'
])

/**
 * 按运行时能力判别宿主类型，不依赖展示名或字符串包含。
 * @param value 宿主 loader 对象
 * @returns 宿主能力枚举
 */
export const detectHostCapability = (value: unknown): HostCapability => {
  if (!isRecord(value)) return 'unknown'
  const hasTaskMap = value.taskMap instanceof Map
  const hasUnload = typeof value.unloadPlugin === 'function'
  const hasImport = typeof value.importPlugin === 'function'
  const watcher = isRecord(value.watcher) ? value.watcher : undefined
  const hasRootWatcher = Boolean(watcher?.['#root'])

  if (
    hasTaskMap &&
    hasUnload &&
    typeof value.loadPlugin === 'function' &&
    hasImport &&
    (typeof value.loadKey === 'function' || (typeof value.changePlugin === 'function' && hasRootWatcher))
  ) {
    return 'jiuli'
  }
  if (
    hasTaskMap &&
    hasUnload &&
    hasImport &&
    typeof value.createTask === 'function' &&
    typeof value.startTask === 'function' &&
    watcher !== undefined &&
    typeof value.loadKey !== 'function' &&
    !hasRootWatcher
  ) {
    return 'trss'
  }
  if (Array.isArray(value.priority) && Array.isArray(value.task) && watcher !== undefined && (!hasTaskMap || !hasUnload)) {
    return 'miao'
  }
  return 'unknown'
}

const normalizeCron6 = (cron: string): string =>
  cron.trim().split(/\s+/).slice(0, 6).join(' ')

const taskIdentityKey = (name: string, cron: string): string =>
  `${name}\0${normalizeCron6(cron)}`

const isActiveExternalTask = (item: unknown): item is { name: string, cron: string, job: unknown } => {
  if (!isRecord(item) || typeof item.name !== 'string' || typeof item.cron !== 'string' || item.job == null) return false
  if (isRecord(item.job) && typeof item.job.nextInvocation === 'function') {
    return item.job.nextInvocation() !== null
  }
  return true
}

const cancelTaskJob = (item: unknown): void => {
  if (isRecord(item) && isRecord(item.job) && typeof item.job.cancel === 'function') {
    item.job.cancel()
  }
}

const revokePluginTasks = (loader: { task: unknown[], taskMap: Map<string, Set<unknown>> }, key: string): void => {
  const tasks = loader.taskMap.get(key)
  if (!tasks) return
  for (const item of tasks) cancelTaskJob(item)
  loader.task = loader.task.filter(item => !tasks.has(item))
  loader.taskMap.delete(key)
}

const scheduleLocalTasks = (loader: { createTask?: () => unknown }, candidates: unknown[]): void => {
  if (candidates.length === 0 || typeof loader.createTask !== 'function') return
  const receiver: unknown = Object.create(loader, {
    task: { value: candidates, configurable: true, enumerable: true, writable: true }
  })
  Reflect.apply(loader.createTask, receiver, [])
}

const filterAndSchedulePluginTasks = (
  loader: HostLoader,
  key: string,
  onlyUnscheduled = false
): void => {
  const ownTasks = loader.taskMap.get(key)
  if (!ownTasks || ownTasks.size === 0) return

  const activeExternalKeys = new Set<string>()
  for (const item of loader.task) {
    if (ownTasks.has(item)) continue
    if (isActiveExternalTask(item)) {
      activeExternalKeys.add(taskIdentityKey(item.name, item.cron))
    }
  }

  const candidates: unknown[] = []
  for (const item of [...ownTasks]) {
    if (isRecord(item) && typeof item.name === 'string' && typeof item.cron === 'string') {
      const collisionKey = taskIdentityKey(item.name, item.cron)
      if (activeExternalKeys.has(collisionKey)) {
        kkkLogger.warn(`[热重载] 跳过与外部活动定时任务冲突的本插件任务：${item.name} (${normalizeCron6(item.cron)})`)
        ownTasks.delete(item)
        loader.task = loader.task.filter(entry => entry !== item)
        continue
      }
    }
    if (!onlyUnscheduled || !isRecord(item) || item.job == null) {
      candidates.push(item)
    }
  }

  scheduleLocalTasks(loader, candidates)
}

const normalizeShellRules = (instance: Record<PropertyKey, unknown>): void => {
  if (!Array.isArray(instance.rule)) {
    instance.rule = [{ reg: /^#?kkk重载$/, fnc: 'hotReload' }]
    return
  }
  instance.rule = instance.rule.map(item => {
    if (!isRecord(item)) return item
    const reg = item.reg instanceof RegExp ? item.reg : new RegExp(String(item.reg ?? '^#?kkk重载$'))
    return { ...item, reg }
  })
}

const hangBackDegradedAdminShell = (
  priority: HostPriorityEntry[],
  key: string,
  oldEntries: HostPriorityEntry[],
  apps?: Record<string, unknown>
): HostPriorityEntry[] => {
  const candidateClass = (typeof apps?.kkkAdmin === 'function' ? apps.kkkAdmin : undefined) ??
    oldEntries.find(entry =>
      typeof entry.class === 'function' && (
        entry.class.name === 'kkkAdmin' ||
        (isRecord(entry.plugin) && entry.plugin.name === 'kkk设置')
      )
    )?.class

  let shellClass: unknown
  let shellPlugin: Record<PropertyKey, unknown>
  let shellPriority = 30

  if (typeof candidateClass === 'function') {
    const ShellCtor = createDegradedAppShell(candidateClass as PluginConstructor)
    const constructed = instantiate(ShellCtor)
    shellClass = ShellCtor
    shellPlugin = constructed ?? { name: 'kkk设置', priority: 30, task: [], rule: [{ reg: /^#?kkk重载$/, fnc: 'hotReload' }] }
    shellPlugin.task = []
    normalizeShellRules(shellPlugin)
    if (typeof shellPlugin.priority === 'number') shellPriority = shellPlugin.priority
  } else {
    const oldAdmin = oldEntries.find(entry => isRecord(entry.plugin) && entry.plugin.name === 'kkk设置') ?? oldEntries[0]
    shellPriority = typeof oldAdmin?.priority === 'number' ? oldAdmin.priority : 30
    const existingHotReload = isRecord(oldAdmin?.plugin) && typeof oldAdmin.plugin.hotReload === 'function'
      ? oldAdmin.plugin.hotReload
      : undefined
    shellPlugin = {
      name: 'kkk设置',
      priority: shellPriority,
      task: [],
      rule: [{ reg: /^#?kkk重载$/, fnc: 'hotReload' }],
      ...(existingHotReload ? { hotReload: existingHotReload } : {})
    }
  }

  const entry: HostPriorityEntry = {
    key,
    plugin: shellPlugin as { namespace?: string },
    namespace: `${key}.kkkAdmin`,
    priority: shellPriority,
    ...(shellClass ? { class: shellClass } : {})
  }
  return _.orderBy([...priority.filter(item => item.key !== key), entry], ['priority'], ['asc'])
}

const validateLoader = (value: unknown): { loader?: HostLoader, reason?: string } => {
  if (!isRecord(value)) return { reason: 'loader 不是对象' }
  if (typeof value.dir !== 'string' || !value.dir) return { reason: 'loader.dir 不是插件目录名' }
  for (const field of ['priority', 'task'] as const) {
    if (!Array.isArray(value[field])) return { reason: `loader.${field} 不是数组` }
  }
  for (const field of ['taskMap', 'pluginCountMap'] as const) {
    if (!(value[field] instanceof Map)) return { reason: `loader.${field} 不是 Map` }
  }
  // 老宿主没有这两张表，缺了不拦；有就必须是 Map，后面要按 key 查
  for (const field of ['initializerMap', 'pluginOperations'] as const) {
    if (value[field] !== undefined && !(value[field] instanceof Map)) return { reason: `loader.${field} 不是 Map` }
  }
  if (!isRecord(value.load_time)) return { reason: 'loader.load_time 不是对象' }
  for (const method of ['unloadPlugin', 'importPlugin', 'createTask', 'registerHandlers'] as const) {
    if (typeof value[method] !== 'function') return { reason: `loader.${method} 不是函数` }
  }
  return { loader: value as unknown as HostLoader }
}

/**
 * 卸载并重新注册本插件，让宿主重建 `priority[]`。
 * @param loader 已通过形状校验的宿主 loader
 * @param key 本插件在宿主里的注册 key
 * @param apps 可选的新代 app 类表（JiuLi 试构造与停用态外壳使用）
 * @returns 重建结果；失败时仅挂回停用态 `kkkAdmin` 外壳，不恢复旧代业务表
 * @throws 宿主 `unloadPlugin` / `createTask` 抛出的异常原样上抛，由调用点收口成 `failed`
 */
const rebuild = async (
  loader: HostLoader,
  key: string,
  apps?: Record<string, unknown>
): Promise<HostReloadResult> => {
  const oldEntries = loader.priority.filter(entry => entry.key === key)

  revokePluginTasks(loader, key)
  await loader.unloadPlugin(key)

  // 自己拼路径不调宿主 changePlugin（它拼的 `../../plugins/<key>?<ts>` 对 index.js 型插件缺了 `/index.js`，直接 ERR_UNSUPPORTED_DIR_IMPORT）；破缓存参数必需 —— 入口在 `CodePath` 之外拿不到代次标记，不带就命中启动时的模块缓存、拿回旧代的 apps
  const path = `../../${loader.dir}/${key}/index.js?${HOST_BUSTER_QUERY}=g${currentGeneration()}`
  const capability = detectHostCapability(loader)

  if (capability === 'jiuli' && apps && typeof loader.loadPlugin === 'function') {
    const prebuilt: Array<{ App: unknown, instance: Record<PropertyKey, unknown>, initResult: unknown }> = []
    try {
      for (const App of Object.values(apps)) {
        if (typeof App !== 'function') continue
        const instance: unknown = new (App as new () => unknown)()
        if (!isRecord(instance)) throw new Error(`新代 app ${App.name || 'anonymous'} 构造结果不是对象`)
        const initResult = typeof instance.init === 'function' ? await instance.init() : undefined
        prebuilt.push({ App, instance, initResult })
      }
    } catch (error) {
      if (!loader.priority.some(entry => entry.key === key)) {
        loader.priority = hangBackDegradedAdminShell(loader.priority, key, oldEntries, apps)
        loader.buildEventIndex?.()
      }
      return {
        status: 'failed',
        reason: `JiuLi 新代 app 试构造或初始化失败：${describeError(error)}`,
        registered: loader.priority.filter(entry => entry.key === key).length
      }
    }

    for (const { App, instance, initResult } of prebuilt) {
      if (initResult === 'return') continue
      const hadOwnInit = Object.prototype.hasOwnProperty.call(instance, 'init')
      const ownInitDescriptor = hadOwnInit ? Object.getOwnPropertyDescriptor(instance, 'init') : undefined
      // 避免 loadPlugin 再次执行已在试构造阶段完成的一次性 init()
      Object.defineProperty(instance, 'init', { value: undefined, configurable: true, writable: true })
      function PrebuiltApp () {
        return instance
      }
      PrebuiltApp.prototype = (App as { prototype: unknown }).prototype
      Object.defineProperty(PrebuiltApp, 'name', { value: (App as { name: string }).name, configurable: true })
      try {
        await loader.loadPlugin({ name: key, path }, PrebuiltApp)
      } finally {
        if (hadOwnInit && ownInitDescriptor) Object.defineProperty(instance, 'init', ownInitDescriptor)
        else Reflect.deleteProperty(instance, 'init')
      }
      for (const entry of loader.priority) {
        if (entry.key === key && entry.plugin === instance) entry.class = App
      }
    }

    const registered = loader.priority.filter(entry => entry.key === key).length
    if (registered === 0) {
      loader.priority = hangBackDegradedAdminShell(loader.priority, key, oldEntries, apps)
      loader.buildEventIndex?.()
      return {
        status: 'failed',
        reason: '新代没有注册任何 app',
        registered: loader.priority.filter(entry => entry.key === key).length
      }
    }

    filterAndSchedulePluginTasks(loader, key, true)
    loader.priority = _.orderBy(loader.priority, ['priority'], ['asc'])
    loader.buildEventIndex?.()
    return { status: 'reloaded', registered }
  }

  const success = await loader.importPlugin({ name: key, path })
  const registered = loader.priority.filter(entry => entry.key === key).length

  // 只看 importPlugin 的返回值不够：loadApps 把每个 app 文件的失败都收进 failedFiles 而不抛，全军覆没时宿主照样返回 true，而 priority[] 里一条本插件的记录都没有，所有命令会静默死到下次重启
  if (success === false || registered === 0) {
    revokePluginTasks(loader, key)
    await loader.unloadPlugin(key)
    loader.priority = hangBackDegradedAdminShell(loader.priority, key, oldEntries, apps)
    return {
      status: 'failed',
      reason: success === false ? '宿主 importPlugin 报告加载失败' : '新代没有注册任何 app',
      registered: loader.priority.filter(entry => entry.key === key).length
    }
  }

  // importPlugin 只往数组末尾 push，而解析入口的 priority 是 -Infinity，不重排就会被排到别人后面、链接消息先被其它插件截走
  loader.priority = _.orderBy(loader.priority, ['priority'], ['asc'])
  // 局部调度仅覆盖本插件未碰撞任务，绝不调用全局 loader.createTask()
  filterAndSchedulePluginTasks(loader, key)

  return { status: 'reloaded', registered }
}

/**
 * 把一条 `reg` 归一成宿主注册后的样子再比。
 *
 * 宿主 `loadPlugin` 会把字符串 reg 原地换成 `new RegExp(reg)`（`loader.js:172-173`），而现造的实例
 * 上仍是字符串（`apps/help.ts` 就这么写），不归一就永远判「变了」。走 `new RegExp(r)` 不走 `String(r)`：
 * reg 缺省时宿主得到的是 `(?:)`。写坏的正则这里退回比原文，宿主自己会在 rebuild 的 `loadPlugin` 里报错。
 * @param r 已注册条目或现造实例上的 `rule[].reg`
 * @returns `source/flags`，正则写坏时为原文
 */
const regShape = (r: unknown): string => {
  try {
    const re = r instanceof RegExp ? r : new RegExp(r as string)
    return `${re.source}/${re.flags}`
  } catch {
    return String(r)
  }
}

/**
 * 一个 app 实例在宿主命令表里的形状。
 *
 * `priority` 用 `String()` 是因为 `JSON.stringify` 把 `±Infinity` 都写成 `null`，解析入口在
 * `-Infinity` 与自定义优先级之间切换会被看漏。task 照宿主 `collectTask`（`loader.js:551-560`）只收
 * 有 `cron` 和 `fnc` 的、`name` 缺省补 app 名，`fnc` 是闭包不比。宿主还按 `namespace` 注册 `handler`
 * （`loader.js:175-184`），现在没有 app 设它们所以不比；哪个 app 改成按配置设置它们，要补进来。
 * @param app 已注册的 `entry.plugin` 或现造的实例
 * @param withRules 是否比 `event` / `rule[]`；Miao 的命令表每条消息现造实例、本来就是活的，传 false
 * @returns 可直接 `JSON.stringify` 比较的普通对象
 */
const appShape = (app: Record<PropertyKey, unknown>, withRules: boolean) => {
  const rules: unknown[] = Array.isArray(app.rule) ? app.rule : []
  const tasks: unknown[] = Array.isArray(app.task) ? app.task : [app.task]
  const rule = rules.map(r => isRecord(r) ? { reg: regShape(r.reg), fnc: r.fnc, permission: r.permission, event: r.event, log: r.log } : String(r))
  return {
    name: app.name,
    priority: String(app.priority),
    ...(withRules ? { event: app.event, rule } : {}),
    task: tasks.flatMap(t => isRecord(t) && t.cron && t.fnc ? [{ name: t.name ?? app.name, cron: t.cron, log: t.log }] : [])
  }
}

/**
 * 按当下的配置现造一个 app 实例。
 *
 * 不可构造、构造抛错或造出来不是对象都返回 undefined，由调用方当成「变了」：宿主那边照样注册不上，
 * 交给后面的 rebuild 和它的回滚兜底。
 * @param value `entry.class` 或加载时记下的 app 类
 * @returns 实例；造不出来时为 undefined
 */
const instantiate = (value: unknown): Record<PropertyKey, unknown> | undefined => {
  if (typeof value !== 'function') return undefined
  try {
    const instance: unknown = new (value as new () => unknown)()
    return isRecord(instance) ? instance : undefined
  } catch {
    return undefined
  }
}

/**
 * 整份形状的 sha1。先排序：宿主每次重建都按优先级重排 `priority[]`，条目顺序不算形状。
 * @param shapes 每个 app 一条 `JSON.stringify(appShape(...))`
 * @returns 40 位十六进制摘要
 */
const digest = (shapes: string[]): string => createHash('sha1').update([...shapes].sort().join('\n')).digest('hex')

/**
 * 按 Miao 投影（不比 `rule[]` / `event`）算一组 app 类的形状摘要。
 * @param apps 加载时记下的本代 app 类
 * @returns 摘要；任何一个类造不出实例时为 undefined
 */
const miaoShapeKey = (apps: unknown[]): string | undefined => {
  const shapes: string[] = []
  for (const app of apps) {
    const instance = instantiate(app)
    if (!instance) return undefined
    shapes.push(JSON.stringify(appShape(instance, false)))
  }
  return digest(shapes)
}

/** 本代加载时记下的 app 类与当时的 Miao 投影摘要；只有条目不带 `plugin` 的宿主会读 */
let baseline: { apps: unknown[], shapeKey: string | undefined } | undefined

/**
 * Miao 的 priority 条目不带实例、loader.task 不带插件 key，旧形状只能在加载时自己记。
 * @param apps loadApps 返回的本代 app 类
 */
export const recordCommandShapeBaseline = (apps: Record<string, unknown>): void => {
  const classes = Object.values(apps)
  baseline = { apps: classes, shapeKey: miaoShapeKey(classes) }
}

/**
 * 形状闸门：比较宿主上挂着的命令表与按当下配置现造的命令表。
 *
 * 读的是还没过 `validateLoader` 的原始 loader，所以逐层收窄 `unknown`、不用 `HostPriorityEntry`。
 * 条目都带 `plugin`（TRSS）时旧形状取 `entry.plugin`、新形状现造 `entry.class`；有一条不带（Miao）时
 * 新旧都取加载时记下的本代类：`#kkk重载` 之后宿主条目里仍是第 0 代的类，读的是 watcher 已关掉的
 * 第 0 代 `Config`，拿它算会恒判「没变」。
 * @param raw 宿主 loader，未校验
 * @param key 本插件在宿主里的注册 key
 * @returns 比较结果；loader 形状不对或没有本插件条目时为 undefined，交给 `validateLoader` 照旧报错
 */
const compareShapes = (raw: unknown, key: string): { unchanged: boolean, shapeKey?: string, registered: number } | undefined => {
  if (!isRecord(raw) || !Array.isArray(raw.priority)) return undefined
  const entries = raw.priority.filter((entry): entry is Record<PropertyKey, unknown> => isRecord(entry) && entry.key === key)
  if (entries.length === 0) return undefined
  const registered = entries.length

  const plugins = entries.map(entry => entry.plugin)
  if (!plugins.every(isRecord)) {
    const shapeKey = baseline ? miaoShapeKey(baseline.apps) : undefined
    return { unchanged: shapeKey !== undefined && shapeKey === baseline?.shapeKey, shapeKey, registered }
  }

  const olds: string[] = []
  const news: string[] = []
  for (const [index, plugin] of plugins.entries()) {
    const instance = instantiate(entries[index]?.class)
    if (!instance) return { unchanged: false, registered }
    olds.push(JSON.stringify(appShape(plugin, true)))
    news.push(JSON.stringify(appShape(instance, true)))
  }
  const shapeKey = digest(news)
  return { unchanged: shapeKey === digest(olds), shapeKey, registered }
}

/**
 * 重建与默认配置恢复提示共用同一加载边界，显式注入 undefined 也不能落到真实宿主。
 * @param options 含可选 loader 测试注入点的原选项
 * @returns 原始 loader，或保持原文的导入失败原因
 */
const loadHostLoader = async (options: HostReloadOptions): Promise<{ raw: unknown } | { reason: string }> => {
  let raw = options.loader
  if (!('loader' in options)) {
    try {
      const hostModule = await import(HOST_LOADER_MODULE) as { default?: unknown }
      raw = hostModule.default
    } catch (error) {
      return { reason: `宿主 loader 不可 import：${describeError(error)}` }
    }
  }
  return { raw }
}

const isAutoRebuildBlocked = (): boolean => {
  const runtime = getRuntime()
  return runtime.switchPhase !== 'idle' || !isNewTaskAdmitted() || runtime.deactivated
}

const checkMiaoTaskPreflight = (tasks: unknown[]): { ok: true, matched: object[] } | { ok: false, reason: string } => {
  const runtime = getRuntime()
  if (runtime.currentMiaoTasks.size > 0) {
    return {
      ok: true,
      matched: tasks.filter((item): item is Record<PropertyKey, unknown> => isRecord(item) && runtime.currentMiaoTasks.has(item))
    }
  }

  const counts = new Map<string, number>()
  const matched: object[] = []
  for (const item of tasks) {
    if (!isRecord(item) || typeof item.name !== 'string' || !MIAO_LEGACY_TASK_NAMES.has(item.name)) continue
    const nextCount = (counts.get(item.name) ?? 0) + 1
    if (nextCount > 1) {
      return { ok: false, reason: `Miao 定时任务名称冲突：${item.name} 命中超过 1 条` }
    }
    counts.set(item.name, nextCount)
    matched.push(item)
  }
  return { ok: true, matched }
}

const collectMiaoInstanceTasks = (instances: Array<Record<PropertyKey, unknown>>): Array<Record<PropertyKey, unknown>> => {
  const collected: Array<Record<PropertyKey, unknown>> = []
  for (const instance of instances) {
    const list = Array.isArray(instance.task) ? instance.task : [instance.task]
    for (const item of list) {
      if (!isRecord(item) || !item.cron || !item.fnc) continue
      const fnc = typeof item.fnc === 'string' && typeof instance[item.fnc] === 'function'
        ? (instance[item.fnc] as (...args: unknown[]) => unknown).bind(instance)
        : item.fnc
      collected.push({ ...item, name: item.name || instance.name, fnc })
    }
  }
  return collected
}

/**
 * 撤销前预检宿主能力与 Miao 首次任务归属冲突。
 * @param options 可选 loader 测试注入点
 * @returns 预检通过或阻断原因
 */
export const preflightHostReload = async (
  options: Pick<HostReloadOptions, 'loader'> = {}
): Promise<{ ok: true, capability: HostCapability } | { ok: false, reason: string }> => {
  const loaded = await loadHostLoader(options)
  if ('reason' in loaded) return { ok: true, capability: 'unknown' }
  const { raw } = loaded
  const capability = detectHostCapability(raw)
  if (capability === 'miao' && isRecord(raw) && Array.isArray(raw.task)) {
    const check = checkMiaoTaskPreflight(raw.task)
    if (!check.ok) return check
  }
  return { ok: true, capability }
}

/**
 * 驱动宿主 loader 重建本插件的 `priority[]`。
 *
 * 渐进增强：宿主接口缺任何一环就原样返回 `unsupported`，一个字都不动宿主状态，
 * 由调用点退回「只换模块代次」。
 *
 * 形状闸门排在 `validateLoader` 之前：旧 TRSS 与 Miao 在校验那一步必然 `unsupported`，
 * 闸门排在后面的话，改个主题这种跟命令表无关的配置也会私聊主人「要重启」。
 * @param options `loader` 是测试注入点；`onlyIfChanged` 由改配置的自动重建传；`apps` 只供手动 Miao 换类
 * @returns 重建结果
 */
export const reloadHostPlugin = async (options: HostReloadOptions = {}): Promise<HostReloadResult> => {
  if (options.onlyIfChanged && isAutoRebuildBlocked()) {
    return { status: 'unchanged', registered: 0 }
  }

  const key = basename(PluginPath)
  const loaded = await loadHostLoader(options)
  if ('reason' in loaded) return { status: 'unsupported', reason: loaded.reason, registered: 0 }
  const { raw } = loaded

  const gate = options.onlyIfChanged ? compareShapes(raw, key) : undefined
  if (gate?.unchanged) {
    kkkLogger.debug('[热重载] 配置变了但命令表形状没变，跳过重建')
    return { status: 'unchanged', registered: gate.registered }
  }
  const shapeKey = gate?.shapeKey

  const { loader, reason } = validateLoader(raw)
  if (!loader) {
    const unsupported: HostReloadResult = { status: 'unsupported', reason, registered: 0, shapeKey }
    if (!isRecord(raw) || !Array.isArray(raw.priority)) return unsupported
    const priority: unknown[] = raw.priority
    const miaoEntries = priority.filter((entry): entry is Record<PropertyKey, unknown> => isRecord(entry) && entry.key === key)
    if (miaoEntries.length === 0 || miaoEntries.some(entry => 'plugin' in entry) || options.apps === undefined) return unsupported

    const miaoTaskCheck = Array.isArray(raw.task) ? checkMiaoTaskPreflight(raw.task) : { ok: true as const, matched: [] }
    if (!miaoTaskCheck.ok) {
      return {
        status: 'failed',
        reason: miaoTaskCheck.reason,
        registered: miaoEntries.length,
        shapeKey,
        hostUntouched: true
      }
    }

    const nextApps: Array<{ App: unknown, instance: Record<PropertyKey, unknown> }> = []
    for (const App of Object.values(options.apps)) {
      let instance: unknown
      try {
        instance = new (App as new () => unknown)()
      } catch (error) {
        return {
          status: 'failed',
          reason: `新代 app 构造抛错：${describeError(error)}`,
          registered: miaoEntries.length,
          shapeKey,
          hostUntouched: true
        }
      }
      if (!isRecord(instance)) {
        return {
          status: 'failed',
          reason: '新代 app 构造抛错：实例不是对象',
          registered: miaoEntries.length,
          shapeKey,
          hostUntouched: true
        }
      }
      nextApps.push({ App, instance })
    }

    const oldNames = new Set(miaoEntries.map(entry => entry.name))
    const newNames = new Set(nextApps.map(({ instance }) => instance.name))
    if (oldNames.size !== newNames.size || [...oldNames].some(name => !newNames.has(name))) {
      return { status: 'unsupported', reason: '新代增删了 app', registered: miaoEntries.length, shapeKey }
    }
    if (nextApps.some(({ instance }) => typeof instance.init === 'function' || instance.handler !== undefined)) {
      return {
        status: 'unsupported',
        reason: '新代 app 带 init 或 handler，换类不会执行它们',
        registered: miaoEntries.length,
        shapeKey
      }
    }

    if (Array.isArray(raw.task)) {
      const matchedSet = new Set(miaoTaskCheck.matched)
      for (const item of matchedSet) cancelTaskJob(item)
      const remainingTasks = raw.task.filter(item => !matchedSet.has(item))
      const newTasks = collectMiaoInstanceTasks(nextApps.map(entry => entry.instance))
      raw.task = [...remainingTasks, ...newTasks]
      scheduleLocalTasks(raw as { createTask?: () => unknown }, newTasks)
      getRuntime().currentMiaoTasks = new Set(newTasks)
    }

    const replacements = new Map(nextApps.map(({ App, instance }) => [instance.name, { class: App, priority: instance.priority }]))
    const nextPriority = priority.map(entry => {
      if (!isRecord(entry) || entry.key !== key) return entry
      return { ...entry, ...replacements.get(entry.name) }
    })
    raw.priority = _.orderBy(nextPriority, ['priority'], ['asc'])
    return { status: 'reloaded', swapped: true, registered: miaoEntries.length, shapeKey }
  }

  /*
    key 对不上就绝不能动手：`unloadPlugin` 一条都摘不掉，而 `importPlugin` 又会按
    我们给的 key 再注册一份，同一条命令会被新旧两代 app 各抢一次。
  */
  const mine = loader.priority.filter(entry => entry.key === key)
  if (mine.length === 0) {
    return {
      status: 'unsupported',
      reason: `宿主 priority[] 里没有 key 为 ${key} 的注册记录`,
      registered: 0
    }
  }

  // 套宿主 withPluginOperation 会死锁（rebuild 调的公开 unloadPlugin 排进同一把锁、等着外层），不套则卸载时清理器被 dispose，只能放弃
  if (loader.initializerMap?.has(key)) {
    return { status: 'unsupported', reason: `宿主 initializerMap 里登记了 ${key} 的清理函数，重建后回滚不了`, registered: mine.length, shapeKey }
  }

  // 防御：index.js 型插件宿主不 watch，不会对本 key 发起操作；真有在途操作就等它，它的失败与本次重建无关，吞掉
  await loader.pluginOperations?.get(key)?.catch(() => {})

  try {
    const result = await rebuild(loader, key, options.apps)
    if (result.status === 'reloaded') {
      kkkLogger.info(`[热重载] 宿主命令表已重建（${result.registered} 个 app）`)
    } else {
      kkkLogger.error(`[热重载] 宿主命令表重建失败：${result.reason}`)
    }
    return { ...result, shapeKey }
  } catch (error) {
    if (!loader.priority.some(entry => entry.key === key)) {
      loader.priority = hangBackDegradedAdminShell(loader.priority, key, mine, options.apps)
    }
    kkkLogger.error('[热重载] 宿主命令表重建异常，宿主状态可能不一致', error)
    return {
      status: 'failed',
      reason: describeError(error),
      registered: loader.priority.filter(entry => entry.key === key).length,
      shapeKey
    }
  }
}

/** 自动重建的去抖窗口：锅巴一次保存会连写多份 yaml */
export const CONFIG_REBUILD_DEBOUNCE_MS = 2000

/** 这五份 yaml 被 app 构造函数读，变了命令表才可能跟着变 */
const COMMAND_TABLE_CONFIGS: ReadonlySet<ConfigName> = new Set<ConfigName>(['app', 'douyin', 'bilibili', 'kuaishou', 'xiaohongshu'])

let timer: ReturnType<typeof setTimeout> | undefined
const pending = new Set<ConfigName>()
/** 上一次「跳过坏 yaml」私聊的整句；本次没有降级文件时清空 */
let lastSkipNotice: string | undefined
/** 上一次自动重建失败私聊的去重键；只在 `reloaded` 时清空 */
let lastResultNotice: string | undefined

/**
 * 把自动重建的结果翻成要私聊主人的一句话，同一个键只发一次。
 *
 * `unchanged` 不清 `lastResultNotice`：Miao 上把开关改回原样会得到 `unchanged`，这时清空的话，
 * 再改一次同一个开关又会私聊，违反「同一形状只提示一次」。
 * @param result reloadHostPlugin 的结果，或 fire 抛错时拼出来的 `failed`
 * @param changed 这个去抖窗口里变化过的配置名
 * @returns 要私聊的文案；不用发时为 undefined
 */
const resultNotice = (result: HostReloadResult, changed: ConfigName[]): string | undefined => {
  if (result.status === 'reloaded') {
    lastResultNotice = undefined
    return undefined
  }
  if (result.status === 'unchanged') return undefined
  kkkLogger.warn(`[热重载] 改配置（${changed.join('、')}）后的自动重建没有生效（${result.status}）：${result.reason}`)
  const text = result.status === 'unsupported'
    ? `改了配置，但宿主不支持自动重建命令表（${result.reason}），新改的开关要重启 Bot 才生效`
    : `改了配置后自动重建命令表中途出错：${result.reason}。宿主命令表可能不完整，建议重启 Bot`
  // 按形状去重：不同的形状变化在旧宿主上 reason 都是同一句，按整句去重会把第二处要重启的改动吞掉
  const key = result.status === 'unsupported' && result.shapeKey ? `unsupported:${result.shapeKey}` : text
  if (key === lastResultNotice) return undefined
  lastResultNotice = key
  return text
}

/**
 * 私聊主人一句话。
 *
 * 静态引 `sendToMasters` 不会把 `@/runtime/config` 带进本模块的静态闭包：它只在 Miao 分支里动态 import。
 * @param text 不带插件前缀的正文
 * @param what 写进失败日志的「哪条提示」
 */
export const notifyMaster = async (text: string, what: string): Promise<void> => {
  const failed = await sendToMasters(`[${basename(PluginPath)}] ${text}`)
  if (!failed) kkkLogger.warn(`[热重载] 宿主没有 Bot.sendMasterMsg，${what}未能私聊主人`)
  else if (failed.length > 0) kkkLogger.warn(`[热重载] ${what}没能私聊到主人 ${failed.join('、')}`)
}

/**
 * 重置去抖定时器。
 *
 * 每次都按同名登记 disposer（覆盖、幂等）：手动 `#kkk重载` 的 `runDisposers` 会顺手撤掉挂起的这次，
 * 它本身就全量重建。不在模块顶层登记，`db-singleton` 单测断言 disposer 表里只有 `db:connections`。
 * @param options 原样转给 fire
 */
const arm = (options: HostReloadOptions): void => {
  clearTimeout(timer)
  timer = setTimeout(() => fire(options), CONFIG_REBUILD_DEBOUNCE_MS)
  registerDisposer('hostReload:configRebuild', () => {
    clearTimeout(timer)
    timer = undefined
    pending.clear()
  })
}

/**
 * 去抖到点，按需重建宿主命令表。
 *
 * `reloading` 在这里查、不在 arm 时查：手动 `#kkk重载` 可能在 2 秒窗口中途开始，arm 那一刻还看不到它。
 * 整段包 catch：这是 `setTimeout` 回调里的 async 函数，漏出去的异常会变成 unhandledRejection，
 * 宿主只用 `Bot.makeLog` 记一条（绕过本仓日志采集），主人也收不到私聊。
 * @param options 原样转给 reloadHostPlugin
 */
const fire = async (options: HostReloadOptions): Promise<void> => {
  const runtime = getRuntime()
  if (runtime.reloading) {
    arm(options)
    return
  }
  if (isAutoRebuildBlocked()) {
    pending.clear()
    return
  }
  // 先清空：留着的话下一次任意变化会把这一窗口的配置名连带重放
  const changed = [...pending]
  pending.clear()
  runtime.reloading = true
  let notice: string | undefined
  try {
    // 查五份而不只查本窗口变化的那份：哪一份坏着，运行时都按默认值读，可能把主人关掉的功能打开
    const degraded = getDegradedConfigSnapshot().filter(item =>
      (item.directory === 'config' || item.directory === 'default_config') &&
      [...COMMAND_TABLE_CONFIGS].some(name => item.file === `${name}.yaml`))
    if (degraded.length > 0) {
      const files = degraded.map(item => `${item.directory}/${item.file}`).join('、')
      const recoverable = degraded.every(item => item.directory === 'config')
      let defaultCanReload = false
      if (!recoverable) {
        const loaded = await loadHostLoader(options)
        defaultCanReload = 'raw' in loaded && Boolean(validateLoader(loaded.raw).loader)
      }
      const defaultRecovery = defaultCanReload
        ? '通常更新插件后发 #kkk重载 即可恢复，不行就重启 Bot'
        : '要更新或重装插件后重启 Bot 才会恢复'
      kkkLogger.warn(`[热重载] ${files} 解析失败，暂不按新配置重建命令表${recoverable ? '，改好后会自动重建' : `；default_config 下的文件${defaultRecovery}`}`)
      const text = `${files} 解析失败，这次改动没有重建命令表（坏文件会按默认值读，可能打开你关掉的功能）。${recoverable ? '改好文件后会自动重建' : `default_config 是插件自带的默认配置，${defaultRecovery}`}，发 #kkk版本 可以看到是哪一份`
      if (text !== lastSkipNotice) notice = text
      lastSkipNotice = text
    } else {
      lastSkipNotice = undefined
      notice = resultNotice(await reloadHostPlugin({ ...options, onlyIfChanged: true }), changed)
    }
  } catch (error) {
    kkkLogger.error('[热重载] 改配置后的自动重建抛出异常', error)
    notice = resultNotice({ status: 'failed', reason: describeError(error), registered: 0 }, changed)
  } finally {
    runtime.reloading = false
  }
  // 不在 try 里 await：sendMasterMsg 每个主人都要等发送完成或 5 秒，多主人时会白占 reloading
  if (notice) notifyMaster(notice, '改配置后自动重建的提示').catch(error => kkkLogger.warn('[热重载] 改配置后自动重建的提示私聊主人失败', error))
}

/**
 * 改了用户配置后排一次去抖的命令表重建。
 * 默认配置的 change / add 也会走到这里。
 *
 * 解析是否成功不走参数：fire 时统一查 config-health 的降级快照。
 * @param name 刚变化的配置名：用户配置 change / add / unlink，默认配置 change / add
 * @param options 测试缝，原样转给 reloadHostPlugin（同 HostReloadOptions.loader 的理由）
 */
export const scheduleConfigRebuild = (name: ConfigName, options: HostReloadOptions = {}): void => {
  if (!COMMAND_TABLE_CONFIGS.has(name)) return
  pending.add(name)
  arm(options)
}

export interface CleanupBootstrapOptions {
  loader?: unknown
  bootstrapKey: string
  pluginKey?: string
  dirName?: string
  appName?: string
  removeBootstrapFile?: () => Promise<void> | void
}

const hasReachableDiagnosticOrRetryEntry = (raw: unknown, pluginKey: string): boolean => {
  if (!isRecord(raw) || !Array.isArray(raw.priority)) return false
  const entries = raw.priority.filter((entry): entry is Record<PropertyKey, unknown> =>
    isRecord(entry) && entry.key === pluginKey
  )
  for (const entry of entries) {
    const pluginObj = isRecord(entry.plugin) ? entry.plugin : instantiate(entry.class)
    if (!pluginObj || !Array.isArray(pluginObj.rule)) continue
    for (const ruleItem of pluginObj.rule) {
      if (!isRecord(ruleItem)) continue
      if (ruleItem.fnc === 'hotReload' || ruleItem.fnc === 'version') return true
      if (ruleItem.reg instanceof RegExp && (ruleItem.reg.test('#kkk重载') || ruleItem.reg.test('#kkk版本'))) {
        return true
      }
      if (typeof ruleItem.reg === 'string') {
        try {
          const re = new RegExp(ruleItem.reg)
          if (re.test('#kkk重载') || re.test('#kkk版本')) return true
        } catch {}
      }
    }
  }
  return false
}

/**
 * 首次独立引导接管完成后的三宿主安全卸载收尾。
 * @param options 引导 key、可选 loader 注入及文件删除回调
 */
export const cleanupBootstrapEntry = async (options: CleanupBootstrapOptions): Promise<void> => {
  const pluginKey = options.pluginKey ?? basename(PluginPath)
  const loaded = await loadHostLoader(options)
  if ('reason' in loaded) throw new Error(loaded.reason)
  const { raw } = loaded

  if (!hasReachableDiagnosticOrRetryEntry(raw, pluginKey)) {
    throw new Error(`新代诊断或重试入口未就位（${pluginKey}），禁止卸载引导入口`)
  }
  if (!isRecord(raw)) throw new Error('loader 不是对象')

  const capability = detectHostCapability(raw)
  const { bootstrapKey } = options

  if (capability === 'trss') {
    if (typeof raw.unloadPlugin === 'function') {
      await raw.unloadPlugin(bootstrapKey, true)
    }
    if (Array.isArray(raw.priority)) {
      raw.priority = raw.priority.filter(entry => !isRecord(entry) || entry.key !== bootstrapKey)
    }
    if (raw.taskMap instanceof Map) {
      const bootTasks = raw.taskMap.get(bootstrapKey)
      if (bootTasks instanceof Set) {
        for (const item of bootTasks) cancelTaskJob(item)
        if (Array.isArray(raw.task)) raw.task = raw.task.filter(item => !bootTasks.has(item))
      }
      raw.taskMap.delete(bootstrapKey)
    }
    if (raw.pluginCountMap instanceof Map) raw.pluginCountMap.delete(bootstrapKey)
    if (isRecord(raw.load_time)) Reflect.deleteProperty(raw.load_time, bootstrapKey)
    const watcherKey = bootstrapKey.replace('/', '.')
    if (isRecord(raw.watcher) && watcherKey in raw.watcher) {
      const watcher = raw.watcher[watcherKey]
      if (isRecord(watcher) && typeof watcher.close === 'function') {
        await Promise.resolve(watcher.close()).catch(() => {})
      }
      Reflect.deleteProperty(raw.watcher, watcherKey)
    }
    await options.removeBootstrapFile?.()
    return
  }

  if (capability === 'miao') {
    const parts = bootstrapKey.split('/')
    const dirName = options.dirName ?? parts[0] ?? 'example'
    const appName = options.appName ?? parts.slice(1).join('/') ?? bootstrapKey
    const watcherKey = `${dirName}.${appName}`
    if (isRecord(raw.watcher)) {
      const watcher = raw.watcher[watcherKey]
      if (isRecord(watcher) && typeof watcher.close === 'function') {
        await watcher.close()
      }
      Reflect.deleteProperty(raw.watcher, watcherKey)
    }
    if (Array.isArray(raw.priority)) {
      raw.priority = raw.priority.filter(entry =>
        !isRecord(entry) || (
          entry.key !== bootstrapKey &&
          entry.key !== appName &&
          !(entry.key === dirName && entry.name === appName)
        )
      )
    }
    await options.removeBootstrapFile?.()
    return
  }

  if (capability === 'jiuli') {
    if (typeof raw.unloadPlugin === 'function') {
      await raw.unloadPlugin(bootstrapKey)
    }
    await options.removeBootstrapFile?.()
    return
  }

  throw new Error('未知宿主能力，无法执行引导入口收尾')
}
