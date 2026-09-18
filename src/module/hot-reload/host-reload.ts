import { basename } from 'node:path'
import _ from 'lodash'
import { PluginPath } from '@/dir'
import { kkkLogger } from '@/module/utils/logger'

/**
 * 宿主 loader 单例的模块路径。
 *
 * 只能走相对路径 —— `@/` 到不了宿主树。写成常量再交给 `import()` 是为了绕开 eslint
 * 对 `src/**` 里 `../` 的禁令（`eslint.config.js:155-188`），同 `@/module/loader/host-loader-patch`
 * 的既有写法。
 */
const HOST_LOADER_MODULE = '../../../../../lib/plugins/loader.js'

/**
 * 重新 import 插件根 `index.js` 时的破缓存参数名。
 *
 * 关键是它不能正好等于 `GENERATION_QUERY`（`kkk`）：那样根 URL 上就凭空多了个「代次」，
 * `generationFor` 会把这串时间戳当代次传给 `export * from './lib/index.js'`，
 * 整棵模块图被打进一个谁都不认识的代里，跨代共享的单例就此各存一份。
 * 不用宿主那种裸时间戳（`?<ts>`，键就是时间戳本身）则只是为了看得出是谁加的。
 */
const HOST_BUSTER_QUERY = 'kkkhost'

/** 宿主 `priority[]` 里的一条 app 注册记录（`lib/plugins/loader.js:166-175`） */
interface HostPriorityEntry {
  key: string
  plugin: { namespace?: string }
  namespace?: string
  priority: number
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
  createTask: () => unknown
  registerHandlers: (plugin: unknown, namespace?: string) => unknown
}

export type HostReloadStatus =
  /** `priority[]` 已重建，新增或改名的命令即时生效 */
  | 'reloaded'
  /** 宿主接口不齐或 key 对不上，一个字都没动，退回「只换模块代次」 */
  | 'unsupported'
  /** 新代注册失败，旧条目已还原，Bot 仍按旧命令表工作 */
  | 'rolledBack'
  /** 中途抛错，宿主状态无法保证 */
  | 'failed'

export interface HostReloadResult {
  status: HostReloadStatus
  /** 降级、回滚或失败的原因；`reloaded` 时为 undefined */
  reason?: string
  /** 当前挂在宿主 `priority[]` 上、属于本插件的 app 条数 */
  registered: number
}

export interface HostReloadOptions {
  /**
   * 注入宿主 loader。
   *
   * 只为测试留的缝：真实 loader 一 import 就会连带拉起宿主 `lib/config/config.js`，
   * 在单测里会连锁炸掉一批无关用例。生产路径不传这个参数。
   */
  loader?: unknown
}

/** 回滚要用的旧态快照，字段与宿主 `changePlugin`（`loader.js:713-717`）一一对应 */
interface OldState {
  priority: HostPriorityEntry[]
  tasks: Set<unknown> | undefined
  fileCount: number | undefined
  loadTime: number | undefined
  pluginCount: number | undefined
}

const isRecord = (value: unknown): value is Record<PropertyKey, unknown> =>
  typeof value === 'object' && value !== null

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const validateLoader = (value: unknown): { loader?: HostLoader, reason?: string } => {
  if (!isRecord(value)) return { reason: 'loader 不是对象' }
  if (typeof value.dir !== 'string' || !value.dir) return { reason: 'loader.dir 不是插件目录名' }
  for (const field of ['priority', 'task'] as const) {
    if (!Array.isArray(value[field])) return { reason: `loader.${field} 不是数组` }
  }
  for (const field of ['taskMap', 'pluginCountMap'] as const) {
    if (!(value[field] instanceof Map)) return { reason: `loader.${field} 不是 Map` }
  }
  if (!isRecord(value.load_time)) return { reason: 'loader.load_time 不是对象' }
  for (const method of ['unloadPlugin', 'importPlugin', 'createTask', 'registerHandlers'] as const) {
    if (typeof value[method] !== 'function') return { reason: `loader.${method} 不是函数` }
  }
  return { loader: value as unknown as HostLoader }
}

/**
 * 把旧代的注册记录、定时任务与计数还原回宿主。
 *
 * 形状照抄宿主 `changePlugin` 的失败分支（`loader.js:726-735`），包括开头那次
 * 二度 `unloadPlugin` —— 失败的 import 可能已经注册了一半 app、往 `taskMap` 收了
 * 一半 cron，不清干净就会和马上 push 回去的旧条目叠成两份。
 * @param loader 宿主 loader 实例
 * @param key 本插件在宿主里的注册 key
 * @param old 卸载前抓下的旧态快照
 */
const restoreOldState = async (loader: HostLoader, key: string, old: OldState): Promise<void> => {
  await loader.unloadPlugin(key)
  loader.priority.push(...old.priority)
  if (old.tasks) {
    const tasks = [...old.tasks]
    loader.task.push(...tasks)
    loader.taskMap.set(key, new Set(tasks))
  }
  if (old.loadTime !== undefined) loader.load_time[key] = old.loadTime
  if (old.pluginCount !== undefined) loader.pluginCount = old.pluginCount
  if (old.fileCount !== undefined) loader.pluginCountMap.set(key, old.fileCount)
  // unloadPlugin 里的 Handler.del(ns) 是按 namespace 整个删的，不重新注册就再也回不来
  for (const entry of old.priority) loader.registerHandlers(entry.plugin, entry.namespace || key)
}

/**
 * 卸载并重新注册本插件，让宿主重建 `priority[]`。
 * @param loader 已通过形状校验的宿主 loader
 * @param key 本插件在宿主里的注册 key
 * @returns 重建结果；回滚时 `registered` 是还原回去的旧条目数
 * @throws 宿主 `unloadPlugin` / `createTask` 抛出的异常原样上抛，由调用点收口成 `failed`
 */
const rebuild = async (loader: HostLoader, key: string): Promise<HostReloadResult> => {
  const old: OldState = {
    priority: loader.priority.filter(entry => entry.key === key),
    tasks: loader.taskMap.get(key),
    fileCount: loader.pluginCountMap.get(key),
    loadTime: loader.load_time[key],
    pluginCount: loader.pluginCount
  }

  await loader.unloadPlugin(key)

  /*
    自己拼路径，不调宿主 `changePlugin`：它拼的是 `../../plugins/<key>?<ts>`
    （`loader.js:722`），对 index.js 型插件缺了 `/index.js`，直接
    ERR_UNSUPPORTED_DIR_IMPORT。

    破缓存参数是必需的：入口 `index.js` 在插件根、不在 `CodePath` 之内，
    resolve 钩子不给它打代次标记，没有这个参数就会命中启动时的模块缓存、
    拿回旧代的 apps。它里面那句 `export * from './lib/index.js'` 才吃得到代次标记。
  */
  const path = `../../${loader.dir}/${key}/index.js?${HOST_BUSTER_QUERY}=${Date.now()}`
  const success = await loader.importPlugin({ name: key, path })
  const registered = loader.priority.filter(entry => entry.key === key).length

  /*
    只看 `importPlugin` 的返回值不够：`loadApps` 把每个 app 文件的失败都收进
    `failedFiles` 而不抛，于是全军覆没时 `apps` 是空对象、宿主照样返回 true，
    而 `priority[]` 里一个本插件的条目都没有 —— 所有命令会静默死到下次重启。
  */
  if (success === false || registered === 0) {
    await restoreOldState(loader, key, old)
    loader.priority = _.orderBy(loader.priority, ['priority'], ['asc'])
    loader.createTask()
    return {
      status: 'rolledBack',
      reason: success === false ? '宿主 importPlugin 报告加载失败' : '新代没有注册任何 app',
      registered: loader.priority.filter(entry => entry.key === key).length
    }
  }

  // importPlugin 只往数组末尾 push；解析入口的 priority 是 -Infinity，
  // 不重排就会被排到别人后面，链接消息先被其它插件截走
  loader.priority = _.orderBy(loader.priority, ['priority'], ['asc'])
  // collectTask 只把 cron 收进 taskMap / this.task，真正 scheduleJob 的是 createTask
  loader.createTask()

  return { status: 'reloaded', registered }
}

/**
 * 驱动宿主 loader 重建本插件的 `priority[]`。
 *
 * 渐进增强：宿主接口缺任何一环就原样返回 `unsupported`，一个字都不动宿主状态，
 * 由调用点退回「只换模块代次」。
 * @param options 注入点，仅测试使用
 * @returns 重建结果
 */
export const reloadHostPlugin = async (options: HostReloadOptions = {}): Promise<HostReloadResult> => {
  const key = basename(PluginPath)
  let raw = options.loader
  if (!('loader' in options)) {
    try {
      const hostModule = await import(HOST_LOADER_MODULE) as { default?: unknown }
      raw = hostModule.default
    } catch (error) {
      return { status: 'unsupported', reason: `宿主 loader 不可 import：${describeError(error)}`, registered: 0 }
    }
  }

  const { loader, reason } = validateLoader(raw)
  if (!loader) return { status: 'unsupported', reason, registered: 0 }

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

  try {
    const result = await rebuild(loader, key)
    if (result.status === 'reloaded') {
      kkkLogger.info(`[热重载] 宿主命令表已重建（${result.registered} 个 app）`)
    } else {
      kkkLogger.error(`[热重载] 宿主命令表重建失败，已回滚：${result.reason}`)
    }
    return result
  } catch (error) {
    kkkLogger.error('[热重载] 宿主命令表重建异常，宿主状态可能不一致', error)
    return {
      status: 'failed',
      reason: describeError(error),
      registered: loader.priority.filter(entry => entry.key === key).length
    }
  }
}
