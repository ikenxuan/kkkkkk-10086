import fs from 'node:fs'
import { join } from 'node:path'
import chokidar, { type FSWatcher } from 'chokidar'
import YAML from 'yaml'
import { scheduleConfigRebuild } from '@/module/hot-reload/host-reload'
import { registerDisposer } from '@/module/hot-reload/index'
import type {
  AmagiConfig,
  AppConfig,
  BilibiliConfig,
  ConfigName,
  ConfigSource,
  CookiesConfig,
  DouyinConfig,
  KuaishouConfig,
  PluginConfigMap,
  ProxyConfig,
  PushlistConfig,
  RequestConfig,
  ResolvedProxy,
  UploadConfig,
  XiaohongshuConfig
} from '@/types/config'
import YamlReader from './YamlReader'
import Version from '@/module/utils/diagnostics/Version'

export type {
  BilibiliPushItem,
  PushlistConfig,
  DouyinPushItem
} from '@/types/config'
export type {
  DouyinPushItem as douyinPushItem,
  BilibiliPushItem as bilibiliPushItem
} from '@/types/config'
import { isRecord, readPath } from '@/module/utils/primitives/record'
import { getDegradedConfigSnapshot, recordConfigParseFailure, recordConfigParseSuccess } from './config-health'
import { kkkLogger } from '@/module/utils/primitives/logger'

const APP_UPLOAD_KEYS = new Set([
  'videoSendMode',
  'sendbase64',
  'usefilelimit',
  'filelimit',
  'compress',
  'compresstrigger',
  'compressvalue',
  'usegroupfile',
  'groupfilevalue',
  'imageSendMode',
  'downloadMultiThread',
  'downloadConcurrency',
  'downloadThrottle',
  'downloadMaxSpeed',
  'downloadAutoReduce',
  'downloadMinSpeed',
  'downloadSlowRestart',
  'downloadSlowFloor',
  'downloadSlowSustain',
  'downloadSlowDiskRatio',
  'downloadExternalTool',
  'downloadExternalMinSize'
])

const CONFIG_NAMES: ConfigName[] = [
  'app',
  'bilibili',
  'cookies',
  'douyin',
  'kuaishou',
  'pushlist',
  'request',
  'upload',
  'xiaohongshu'
]

/**
 * 「没配置」在插件内部只有空串一种表示。yaml 留空解析出 null、锅巴能塞进数字，而 amagi 只认字符串：
 * `cookie?.trim()` 遇到 number 直接炸；`cookie === ''` 判未登录遇到 null 不成立，会按已登录去要 dash 流，
 * 未登录分支却只读 durl，最后报「请配置CooKie后重试」。空白串同理一并算没配置。
 */
const asCookieString = (value: unknown): string => {
  if (typeof value === 'string') return value.trim()
  // 数字是最常见的误填，String() 后交给下游让它因鉴权失败退化成未登录，而不是炸掉解析链
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * 把用户配置的 proxy 段翻译成请求层认的形状。
 *
 * 只此一份，各调用点不许再抄：端口在这里统一走 `Number()`（空端口得 0），
 * 抄成 `parseInt()` 的地方同一份空配置会得出 NaN，两条链的行为就此分叉。
 * @param proxy 用户配置里的 `request.proxy` 段
 * @returns 开关关着或整段没配时为 `false`
 */
export const resolveProxy = (proxy: ProxyConfig | undefined): ResolvedProxy =>
  proxy?.switch
    ? { host: proxy.host, port: Number(proxy.port), protocol: proxy.protocol, auth: proxy.auth }
    : false

/**
 * `source` 里有没有 `target` 缺的键（含嵌套）。
 *
 * 只回答有无，不回答是哪些：`initCfg()` 用它决定要不要为这个文件建 document，
 * 而绝大多数启动都是「一个键都不缺」，那条路上不该有任何写盘准备工作。
 *
 * @param target 用户配置解析出的普通对象
 * @param source 默认配置解析出的普通对象
 * @returns 有缺键返回 true
 */
const hasMissingKey = (target: Record<string, unknown>, source: Record<string, unknown>): boolean => {
  for (const [key, value] of Object.entries(source)) {
    if (!Object.prototype.hasOwnProperty.call(target, key)) return true
    const current = target[key]
    if (isRecord(value) && isRecord(current) && hasMissingKey(current, value)) return true
  }
  return false
}

/**
 * 判缓存过没过期的文件戳。
 *
 * 带上大小：同一毫秒内改两次的 mtime 相同，粗粒度文件系统上更常见。
 * @param file yaml 绝对路径
 * @returns `mtimeMs:size`；文件不存在时为 `missing`
 */
const fileStamp = (file: string): string => {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  return stat ? `${stat.mtimeMs}:${stat.size}` : 'missing'
}

interface FilterItem {
  switch?: boolean
  filterMode?: 'blacklist' | 'whitelist'
  Keywords?: string[]
  Tags?: string[]
}

interface FilterDatabase<TId extends string | number> {
  updateFilterMode?: (id: TId, mode: 'blacklist' | 'whitelist') => Promise<unknown>
  getFilterWords?: (id: TId) => Promise<string[] | undefined>
  removeFilterWord?: (id: TId, word: string) => Promise<unknown>
  addFilterWord?: (id: TId, word: string) => Promise<unknown>
  getFilterTags?: (id: TId) => Promise<string[] | undefined>
  removeFilterTag?: (id: TId, tag: string) => Promise<unknown>
  addFilterTag?: (id: TId, tag: string) => Promise<unknown>
}

type CompleteConfig = Partial<PluginConfigMap> & {
  app?: AppConfig & UploadConfig
  amagi: AmagiConfig
}

type BilibiliCredentialPair = { bilibili: string; bilibiliRefreshToken: string }

type ConfigService = PluginConfigMap & {
  amagi: AmagiConfig
  bilibiliRefreshToken: Cfg['bilibiliRefreshToken']
  All: Cfg['All']
  modify: Cfg['modify']
  update: Cfg['update']
  ModifyPro: Cfg['ModifyPro']
  saveBilibiliCredentialsIfCurrent: Cfg['saveBilibiliCredentialsIfCurrent']
  /** 运行时的 Proxy 会转发这个方法，业务代码里以 `Config.getConfig?.(name)` 的形式调用 */
  getConfig: Cfg['getConfig']
  syncConfigToDatabase: Cfg['syncConfigToDatabase']
  pushlistParseFailed: Cfg['pushlistParseFailed']
  initCfg: Cfg['initCfg']
  closeWatchers: Cfg['closeWatchers']
}

/** 只有模块单例传；tmp 根的 Cfg 不传，改配置不会排自动重建 */
interface CfgOptions {
  /** 配置变化后调用：用户配置 change / add / unlink，默认配置只有 change / add；change / add 在重新解析之后才调 */
  onUserConfigChange?: (name: ConfigName) => void
}

export class Cfg {
  readonly pluginRoot: string
  config: Record<string, unknown> = {}
  watcher: Record<string, FSWatcher> = {}
  private readonly onUserConfigChange: CfgOptions['onUserConfigChange']
  /** {@link closeWatchers} 之后为 true：不再挂监听，缓存改按文件戳校验 */
  private watchersClosed = false
  /** 监听关掉之后每个缓存键读入时的文件戳（mtime + 大小），上限是配置文件数 */
  private readonly stamps: Record<string, string> = {}

  constructor (pluginRoot = Version.pluginPath, options: CfgOptions = {}) {
    this.pluginRoot = pluginRoot
    this.onUserConfigChange = options.onUserConfigChange
  }

  /**
   * 建出用户配置目录，并把 default 里有、用户文件里缺的键补进去。
   * @returns 本实例，方便 `new Cfg().initCfg()` 连写
   */
  initCfg (): this {
    const userPath = this.configDirectory('config')
    const defaultPath = this.configDirectory('default_config')
    if (!fs.existsSync(userPath)) fs.mkdirSync(userPath, { recursive: true })
    const files = fs.readdirSync(defaultPath).filter(file => file.endsWith('.yaml'))

    for (const file of files) {
      const userFile = join(userPath, file)
      const defaultFile = join(defaultPath, file)
      const name = file.slice(0, -'.yaml'.length)
      if (!isConfigName(name)) continue

      if (!fs.existsSync(userFile)) {
        fs.copyFileSync(defaultFile, userFile)
      } else {
        // 解析失败就只 watch 不写：覆盖一个读不懂的用户文件等于清空它。这两次 parse 顺带把结果登记给 `#kkk版本` 的诊断卡
        const configResult = this.parseYamlRecordResult(userFile)
        if (!configResult.valid) {
          this.watch(userFile, name, 'config')
          continue
        }
        const defConfigResult = this.parseYamlRecordResult(defaultFile)
        if (!defConfigResult.valid) {
          this.watch(userFile, name, 'config')
          continue
        }
        // 先用解析好的普通对象判一次：绝大多数启动一个键都不缺，这样就不用再把两个文件读成 document 才发现没事可做
        if (hasMissingKey(configResult.value, defConfigResult.value)) {
          this.supplementUserConfig(userFile, defaultFile, name)
        }
      }
      this.watch(userFile, name, 'config')
    }
    return this
  }

  get app (): AppConfig {
    return this.getDefOrConfig('app')
  }

  get cookies (): CookiesConfig {
    // CookiesConfig 是四个必填 string 没有索引签名，直接断言成 Record 是 TS2352；这里要按未归一化的原始形状读
    const raw = this.getDefOrConfig('cookies') as unknown as Record<string, unknown>
    return {
      bilibili: asCookieString(raw.bilibili),
      douyin: asCookieString(raw.douyin),
      kuaishou: asCookieString(raw.kuaishou),
      xiaohongshu: asCookieString(raw.xiaohongshu)
    }
  }

  /** B站续期令牌。不并进 `cookies`：那个 getter 被当成平台名集合用（server/index.ts），会整份交给 amagi，还会被锅巴回显，令牌混进去就是泄露 */
  get bilibiliRefreshToken (): string {
    return asCookieString(readPath(this.getDefOrConfig('cookies'), ['bilibiliRefreshToken']))
  }

  get douyin (): DouyinConfig {
    return this.getDefOrConfig('douyin')
  }

  get bilibili (): BilibiliConfig {
    return this.getDefOrConfig('bilibili')
  }

  get pushlist (): PushlistConfig {
    return this.getDefOrConfig('pushlist')
  }

  get kuaishou (): KuaishouConfig {
    return this.getDefOrConfig('kuaishou')
  }

  get xiaohongshu (): XiaohongshuConfig {
    return this.getDefOrConfig('xiaohongshu')
  }

  get request (): RequestConfig {
    return this.getDefOrConfig('request')
  }

  get upload (): UploadConfig {
    return this.getDefOrConfig('upload')
  }

  get amagi (): AmagiConfig {
    const request = this.request
    const app = this.app
    return {
      timeout: request.timeout,
      'User-Agent': request['User-Agent'],
      proxy: resolveProxy(request.proxy),
      cookies: this.cookies,
      APIServer: app.APIServer,
      APIServerMount: app.APIServerMount,
      APIServerPort: app.APIServerPort
    }
  }

  async All (): Promise<CompleteConfig> {
    const rawConfig: Record<string, unknown> = {}
    const files = fs.readdirSync(this.configDirectory('default_config')).filter(file => file.endsWith('.yaml'))

    for (const file of files) {
      const name = file.slice(0, -'.yaml'.length)
      if (isConfigName(name)) rawConfig[name] = this.getDefOrConfig(name)
    }

    const config = rawConfig as Partial<PluginConfigMap>
    if (config.pushlist) {
      const { getDouyinDB, getBilibiliDB } = await import('@/module/db/index')
      const douyinDB = await getDouyinDB()
      const bilibiliDB = await getBilibiliDB()
      try {
        if (config.pushlist.douyin) {
          for (const item of config.pushlist.douyin) {
            const filterWords = await callLegacyLookup<string[]>(douyinDB, douyinDB.getFilterWords, item.sec_uid)
            const filterTags = await callLegacyLookup<string[]>(douyinDB, douyinDB.getFilterTags, item.sec_uid)
            const userInfo = await callLegacyLookup<{ filterMode?: 'blacklist' | 'whitelist' }>(
              douyinDB,
              douyinDB.getDouyinUser,
              item.sec_uid
            )
            if (userInfo) item.filterMode = userInfo.filterMode || 'blacklist'
            item.Keywords = filterWords
            item.Tags = filterTags
          }
        }
        if (config.pushlist.bilibili) {
          for (const item of config.pushlist.bilibili) {
            const filterWords = await bilibiliDB.getFilterWords(item.host_mid)
            const filterTags = await bilibiliDB.getFilterTags(item.host_mid)
            const userInfo = await bilibiliDB.getOrCreateBilibiliUser(item.host_mid)
            if (userInfo) item.filterMode = userInfo.filterMode || 'blacklist'
            item.Keywords = filterWords
            item.Tags = filterTags
          }
        }
      } catch (error: unknown) {
        kkkLogger.error(`从数据库获取过滤配置时出错: ${String(error)}`)
      }
    }

    const result: CompleteConfig = { ...config, amagi: this.amagi }
    if (config.app && config.upload) {
      result.app = {
        ...config.app,
        ...config.upload,
        videoSendMode: config.upload.videoSendMode || (config.upload.sendbase64 ? 'base64' : 'file')
      }
    }
    return result
  }

  /**
   * 深拷贝不是防御性编程：一层展开时嵌套数组仍是缓存里那份，而缓存一旦命中就不再重读，
   * 原地改动会让内存和磁盘从此不一致且不自愈。实测两条现场：`setting()` 退订先 splice 再 await，
   * 中途抛错缓存里的群已经没了、磁盘还在；`All()` 把库字段写进缓存条目，下次 modify 就落进 yaml 形成回环。
   * 代价 50 条 pushlist 约 132µs，读取最密也只是每条消息一次。
   */
  getDefOrConfig<K extends ConfigName> (name: K): PluginConfigMap[K] {
    return structuredClone({ ...this.getdefSet(name), ...this.getConfig(name) })
  }

  /** 缓存原件没有拷贝，改它等于改所有后续读取；业务代码走 `getDefOrConfig` */
  getdefSet<K extends ConfigName> (name: K): PluginConfigMap[K] {
    return this.getYaml('default_config', name) as unknown as PluginConfigMap[K]
  }

  /** 缓存原件没有拷贝，约束同 {@link getdefSet} */
  getConfig<K extends ConfigName> (name: K): Partial<PluginConfigMap[K]> {
    return this.getYaml('config', name) as Partial<PluginConfigMap[K]>
  }

  getYaml (type: ConfigSource, name: ConfigName): Record<string, unknown> {
    const file = this.configFile(type, name)
    const key = `${type}.${name}`
    const cached = this.config[key]
    // 换代后宿主不支持重建或回滚时旧代 app 仍在用本实例，锅巴也静态引着它；没有监听就靠文件戳判缓存过没过期
    const stamp = this.watchersClosed ? fileStamp(file) : undefined
    if (isRecord(cached) && stamp === this.stamps[key]) return cached

    const value = this.loadYaml(type, name)
    if (stamp === undefined) this.watch(file, name, type)
    else this.stamps[key] = stamp
    return value
  }

  /** 读文件、解析、写缓存；不挂监听，文件变化后的提前重解析也走这里 */
  private loadYaml (type: ConfigSource, name: ConfigName): Record<string, unknown> {
    const file = this.configFile(type, name)
    let value: Record<string, unknown> = {}
    if (fs.existsSync(file)) value = this.parseYamlRecordResult(file).value
    this.config[`${type}.${name}`] = value
    return value
  }

  watch (file: string, name: ConfigName, type: ConfigSource = 'default_config'): void {
    const key = `${type}.${name}`
    if (this.watchersClosed || this.watcher[key]) return

    // chokidar 监听已存在文件时初始扫描会发一次 `add`，不压掉会在启动时删缓存、打假日志、多同步一次库
    const watcher = chokidar.watch(file, { ignoreInitial: true })

    // 实测 chokidar 6 + win32 三种改法都会发 `change`，补 add / unlink 只是兜底：删掉重建那条链的 change 是重新 add 时顺带发的
    const invalidate = async (event: 'change' | 'add' | 'unlink'): Promise<void> => {
      // close() 还在 await 时已排队的事件照样会到：旧代再回调会和新代各排一次重建、各私聊一次
      if (this.watchersClosed) return
      delete this.config[key]
      kkkLogger.mark(`[${Version.pluginName}][修改配置文件][${type}][${name}]`)
      const notify = this.onUserConfigChange
      // unlink 后文件还不存在，同步只会拿到空表，等紧随其后的 add / change
      if (event === 'unlink') {
        // 文件没了运行时读默认值，不再算解析失败；不摘的话删掉坏文件这一补救会让自动重建永远跳过
        if (type === 'config' && notify) {
          recordConfigParseSuccess(file)
          notify(name)
        }
        return
      }
      // 先重解析再回调：fire 时查的降级登记得是这次改动之后的；排在 pushlist 前，后者要等数据库
      if (notify) {
        this.loadYaml(type, name)
        notify(name)
      }
      if (name === 'pushlist' && type === 'config') {
        try {
          await this.syncPushlistToDatabase()
        } catch (error: unknown) {
          kkkLogger.error('[Config] 文件监听同步数据库失败:', error)
        } finally {
          await this.syncConfigToDatabase()
        }
      }
    }

    watcher.on('change', () => invalidate('change'))
    watcher.on('add', () => invalidate('add'))
    watcher.on('unlink', () => invalidate('unlink'))
    // 出错之后这个文件的热重载就等于没了，不能静默
    watcher.on('error', (error: unknown) => {
      kkkLogger.error(`[Config] 配置文件监听出错，${name}.yaml 的热重载可能已失效:`, error)
    })

    this.watcher[key] = watcher
  }

  /**
   * 关掉本实例的全部监听并清空登记表。
   *
   * 热重载换代会让本模块重新求值、拿到一个 `watcher` 表为空的新实例，
   * {@link watch} 那个实例内去重守卫对跨代无效，旧代那套监听不撤就永远活着：
   * 重载 N 次之后改一次配置文件会触发 N+1 次失效回调（pushlist 还会并发同步 N+1 次库）。
   *
   * 先清表再 await：同代内万一再撤一次，不会对已关闭的 watcher 二次 `close()`。
   * 关掉之后本实例不再挂监听：旧代 app 与锅巴还会读它，读到缓存不命中时重挂的监听没有 disposer，
   * 而且会带着旧代的 `onUserConfigChange` 和新代各排一次重建、各私聊一次。缓存改由 {@link getYaml} 按文件戳校验。
   * @returns 全部监听关闭后 resolve
   */
  async closeWatchers (): Promise<void> {
    this.watchersClosed = true
    const watchers = Object.values(this.watcher)
    this.watcher = {}
    await Promise.all(watchers.map(watcher => watcher.close()))
  }

  /**
   * 返回是否真的写进去了：YamlReader 在用户 yaml 解析失败时会拒写，不把这个结果透出来，
   * 锅巴就会无条件回「保存成功」。写失败不删缓存，文件没动内存那份仍是对的。
   */
  modify<K extends ConfigName> (name: K, key: string, value: unknown, type: ConfigSource = 'config'): boolean {
    if (name === 'cookies' && key === 'bilibili' && type === 'config') {
      return this.writeModuleConfig(name, { bilibili: value }, type)
    }
    const ok = new YamlReader(this.configFile(type, name)).set(key, value)
    if (ok) delete this.config[`${type}.${name}`]
    return ok
  }

  /**
   * 读盘 → 改 → 写盘一次做完。`getDefOrConfig` 深拷贝后「读快照 → await → modify(整份数组)」
   * 会用过期快照覆盖磁盘，抹掉这期间别处写进去的东西。
   * 改动函数是同步的，有意不留 await 的余地。
   *
   * @param name 配置名
   * @param key 顶层键
   * @param mutate 收到磁盘上的当前值，返回要写回的新值；返回 undefined 表示放弃这次写入
   * @returns 是否真的写进了磁盘
   */
  update<K extends ConfigName, TValue> (
    name: K,
    key: string,
    mutate: (current: TValue | undefined) => TValue | undefined,
    type: ConfigSource = 'config'
  ): boolean {
    const reader = new YamlReader(this.configFile(type, name))
    // 解析失败时 document 是空文档，照着它算增量等于把用户配置换成只剩这一个键
    if (!reader.writable) {
      kkkLogger.error(`[Config] ${name}.yaml 解析失败，已跳过本次修改以保护原文件`)
      return false
    }

    // document.get() 交出来的是 YAMLSeq 节点，Array.isArray 为假；toJS() 每次新建普通值，交给 mutate 原地改是安全的
    const document = reader.document.toJS() as Record<string, unknown> | null
    const current = (isRecord(document) ? document[key] : undefined) as TValue | undefined

    const next = mutate(current)
    if (next === undefined) return false

    const ok = reader.set(key, next)
    if (ok) delete this.config[`${type}.${name}`]
    return ok
  }

  ModifyPro (name: ConfigName | 'amagi', value: Record<string, unknown>, type: ConfigSource = 'config'): boolean {
    if (!isRecord(value)) return false
    if (name === 'amagi') {
      if ('timeout' in value) this.modify('request', 'timeout', value.timeout, type)
      if ('User-Agent' in value) this.modify('request', 'User-Agent', value['User-Agent'], type)
      if ('proxy' in value) this.modify('request', 'proxy', value.proxy, type)
      if (isRecord(value.cookies)) this.ModifyPro('cookies', value.cookies, type)
      if ('APIServer' in value) this.modify('app', 'APIServer', value.APIServer, type)
      if ('APIServerMount' in value) this.modify('app', 'APIServerMount', value.APIServerMount, type)
      if ('APIServerPort' in value) this.modify('app', 'APIServerPort', value.APIServerPort, type)
      return true
    }

    if (name === 'app') {
      const appValue: Record<string, unknown> = {}
      const uploadValue: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value)) {
        if (APP_UPLOAD_KEYS.has(key)) uploadValue[key] = item
        else appValue[key] = item
      }
      if ('videoSendMode' in uploadValue) uploadValue.sendbase64 = uploadValue.videoSendMode === 'base64'
      const appSuccess = Object.keys(appValue).length ? this.writeModuleConfig('app', appValue, type) : true
      const uploadSuccess = Object.keys(uploadValue).length ? this.writeModuleConfig('upload', uploadValue, type) : true
      return appSuccess && uploadSuccess
    }

    return this.writeModuleConfig(name, value, type)
  }

  saveBilibiliCredentialsIfCurrent (expected: BilibiliCredentialPair, next: BilibiliCredentialPair): 'written' | 'conflict' | 'failed' {
    const path = this.configFile('config', 'cookies')
    if (!fs.existsSync(path)) return 'failed'
    const reader = new YamlReader(path)
    if (!reader.writable) return 'failed'
    if (
      asCookieString(reader.document.get('bilibili')) !== asCookieString(expected.bilibili) ||
      asCookieString(reader.document.get('bilibiliRefreshToken')) !== asCookieString(expected.bilibiliRefreshToken)
    ) return 'conflict'

    const success = this.writeModuleConfig('cookies', {
      bilibili: next.bilibili,
      bilibiliRefreshToken: next.bilibiliRefreshToken
    }, 'config', reader)
    return success ? 'written' : 'failed'
  }

  async syncPushlistToDatabase (): Promise<void> {
    const { getDouyinDB, getBilibiliDB } = await import('@/module/db/index')
    // 两个平台各自兜错：一个库打不开时另一个的过滤词照常对账
    const failures: unknown[] = []
    try {
      const pushlistConfig = this.getDefOrConfig('pushlist')
      if (pushlistConfig.douyin?.length) {
        try {
          await this.syncFilterConfigToDb(pushlistConfig.douyin, await getDouyinDB(), 'sec_uid')
        } catch (error: unknown) {
          failures.push(error)
          kkkLogger.error('[DouyinDB] 同步pushlist配置到数据库失败:', error)
        }
      }
      if (pushlistConfig.bilibili?.length) {
        try {
          await this.syncFilterConfigToDb(pushlistConfig.bilibili, await getBilibiliDB(), 'host_mid')
        } catch (error: unknown) {
          failures.push(error)
          kkkLogger.error('[BilibiliDB] 同步pushlist配置到数据库失败:', error)
        }
      }
      if (failures.length === 0) kkkLogger.info('[Config] pushlist的过滤配置已同步到数据库')
    } catch (error: unknown) {
      kkkLogger.error('[Config] 同步pushlist配置到数据库失败:', error)
      throw error
    }
    // 照旧以拒绝收尾：watcher 靠它打「文件监听同步数据库失败」，它的 finally 照常跑订阅对账
    if (failures.length > 0) throw failures[0]
  }

  async syncFilterConfigToDb<
    TItem extends FilterItem,
    TId extends string | number
  > (
    items: TItem[],
    db: FilterDatabase<TId> | null | undefined,
    idField: keyof TItem
  ): Promise<void> {
    for (const item of items) {
      if (!item.switch) continue
      const rawId = item[idField]
      if (!rawId || (typeof rawId !== 'string' && typeof rawId !== 'number')) continue
      const id = rawId as TId

      if (item.filterMode !== undefined) await db?.updateFilterMode?.(id, item.filterMode)
      const configWords = item.Keywords || []
      const existingWords = await db?.getFilterWords?.(id)
      for (const word of existingWords || []) {
        if (!configWords.includes(word)) await db?.removeFilterWord?.(id, word)
      }
      for (const word of configWords) {
        if (!existingWords?.includes(word)) await db?.addFilterWord?.(id, word)
      }

      const configTags = item.Tags || []
      const existingTags = await db?.getFilterTags?.(id)
      for (const tag of existingTags || []) {
        if (!configTags.includes(tag)) await db?.removeFilterTag?.(id, tag)
      }
      for (const tag of configTags) {
        if (!existingTags?.includes(tag)) await db?.addFilterTag?.(id, tag)
      }
    }
  }

  /**
   * 把 default 里有而用户文件缺的键补进用户文件，其余一个字节都不动。
   *
   * 只做增量插入，不走「算出合并结果 → `copyFileSync(default → user)` → 逐键 `modify()` 回写」：
   * 键值是能被回写恢复，但整份文件已经换成 default 的了，用户自己写的注释一并没了；而那条路的
   * 触发条件宽到「任何一个标量值和 default 不一样」——填过 cookie、关过一个开关就中，等于每次启动都覆盖一遍。
   *
   * default 里删掉、用户文件里还留着的键**保留不删**：它可能是用户手写的、也可能是
   * 上游改名后暂时并存的旧键（本仓 `videotool` / `videoTool` 就是这种），
   * 而「default 没有」和「这个键已废弃」在这里区分不了，删了就是无声的数据丢失。
   *
   * @param userFile 用户配置文件路径
   * @param defaultFile 默认配置文件路径
   * @param name 配置名，写成功后据此清缓存
   */
  private supplementUserConfig (userFile: string, defaultFile: string, name: ConfigName): void {
    const reader = new YamlReader(userFile)
    // 走到这里两个文件都已解析成功，这个判断是防 YamlReader 与 parseYamlRecordResult 口径不一致
    if (!reader.writable) return

    const defaultDocument = new YamlReader(defaultFile)
    if (!defaultDocument.writable) return
    if (!YAML.isMap(reader.document.contents) || !YAML.isMap(defaultDocument.document.contents)) return

    const added = this.copyMissingPairs(reader.document.contents, defaultDocument.document.contents, reader.document.schema)
    if (added.length === 0) return

    if (reader.write()) {
      delete this.config[`config.${name}`]
      kkkLogger.info(`[Config] ${name}.yaml 补入新增配置项: ${added.join('、')}`)
    }
  }

  /**
   * 递归把 `source` 里 `target` 没有的键插进 `target`。
   *
   * 插的是 `Pair.clone(schema)`：直接 `target.set(key, value)` 只会写进一个裸值，
   * default 里给这个键写的说明注释就丢了——那些注释是用户唯一能看懂新配置项的地方。
   * 已存在的键连值带注释原样跳过，只有两边都是 map 时才往下一层走。
   *
   * @param target 用户文件的 map 节点，原地改
   * @param source default 文件的 map 节点
   * @param schema 用户文档的 schema，`clone()` 要靠它重建节点
   * @param path 当前层的键路径前缀，用于日志里定位
   * @returns 新插入的键路径，点号连接
   */
  private copyMissingPairs (
    target: YAML.YAMLMap,
    source: YAML.YAMLMap,
    schema: YAML.Document['schema'],
    path = ''
  ): string[] {
    const added: string[] = []
    for (const pair of source.items) {
      if (!YAML.isScalar(pair.key) || typeof pair.key.value !== 'string') continue
      const key = pair.key.value
      const keyPath = path ? `${path}.${key}` : key

      if (!target.has(key)) {
        target.add(pair.clone(schema), false)
        added.push(keyPath)
        continue
      }

      const targetValue = target.get(key, true)
      if (YAML.isMap(targetValue) && YAML.isMap(pair.value)) {
        added.push(...this.copyMissingPairs(targetValue, pair.value, schema, keyPath))
      }
    }
    return added
  }

  /**
   * 用户的 pushlist.yaml 当前是否解析失败，为真时调用方跳过订阅同步、库原样保留。
   * 解析失败的 pushlist 整份退回默认值 null，拿它对账会删光订阅、过滤词和推送去重缓存，修好文件后一天内的内容还会重推一遍。
   * 先读一次再查登记：登记只反映最近一次解析，watcher 清掉缓存后不读，查到的还是改好之前那次的结果。
   * @returns 解析失败返回 true
   */
  pushlistParseFailed (): boolean {
    this.getConfig('pushlist')
    return getDegradedConfigSnapshot().some(entry => entry.directory === 'config' && entry.file === 'pushlist.yaml')
  }

  async syncConfigToDatabase (): Promise<void> {
    try {
      if (this.pushlistParseFailed()) return
      const pushCfg = this.getDefOrConfig('pushlist')
      const { getDouyinDB, getBilibiliDB } = await import('@/module/db/index')
      // 两个平台各自兜错：一个库打不开（文件被锁）时另一个照常对账，否则它删掉的订阅会继续推送
      let synced = true
      try {
        // null / 缺键与 [] 同义，和 db 层 init 的启动对账一致；跳过的话删光的订阅会一直留在库里和推送列表上
        const bilibiliDB = await getBilibiliDB()
        await bilibiliDB.syncConfigSubscriptions(pushCfg.bilibili || [])
      } catch (error: unknown) {
        synced = false
        kkkLogger.error('[BilibiliDB] 同步配置到数据库失败:', error)
      }
      try {
        const douyinDB = await getDouyinDB()
        await douyinDB.syncConfigSubscriptions(pushCfg.douyin || [])
      } catch (error: unknown) {
        synced = false
        kkkLogger.error('[DouyinDB] 同步配置到数据库失败:', error)
      }
      if (synced) kkkLogger.debug('[BilibiliDB] + [DouyinDB] 配置已同步到数据库')
    } catch (error: unknown) {
      kkkLogger.error('同步配置到数据库失败:', error)
    }
  }

  private configDirectory (type: ConfigSource): string {
    return join(this.pluginRoot, 'config', type)
  }

  private configFile (type: ConfigSource, name: ConfigName): string {
    return join(this.configDirectory(type), `${name}.yaml`)
  }

  private parseYamlRecordResult (file: string): {
    valid: boolean
    value: Record<string, unknown>
  } {
    try {
      const value: unknown = YAML.parse(fs.readFileSync(file, 'utf8'))
      if (!isRecord(value)) throw new TypeError('YAML root must be a non-array record')
      recordConfigParseSuccess(file)
      return { valid: true, value }
    } catch (error: unknown) {
      // 返回的 `{}` 会被 getYaml 写进缓存、整份配置退回默认值（cookies.yaml 一处缩进错四个 ck 全成 null），所以用 error 不用 warn；再登记给 `#kkk版本` 诊断卡，因为 initCfg() 碰到坏文件只 continue、日志只出现一次
      recordConfigParseFailure(file, error)
      kkkLogger.error(
        `[Config] 解析配置文件失败，该文件的配置已全部退回默认值: ${file}\n` +
        '  插件不会自动修复它（覆盖会清掉你写的内容），改好或删掉该文件后会自动重新读取；' +
        '放出API服务、API服务端口，以及 Miao 等不支持重建的宿主上的命令开关仍要重启。' +
        '发送 #kkk版本 可以看到当前所有退回默认值的配置',
        error
      )
      return { valid: false, value: {} }
    }
  }

  private writeModuleConfig (name: ConfigName, value: Record<string, unknown>, type: ConfigSource, currentReader?: YamlReader): boolean {
    const path = this.configFile(type, name)
    if (!fs.existsSync(path)) return false
    const reader = currentReader ?? new YamlReader(path)
    if (!reader.writable) return reader.write()
    const patch = Object.fromEntries(Object.entries(value))
    if (name === 'cookies' && type === 'config' && Object.hasOwn(patch, 'bilibili')) {
      const cookie = asCookieString(patch.bilibili)
      const hasRefreshToken = Object.hasOwn(patch, 'bilibiliRefreshToken')
      if (!cookie) {
        if (hasRefreshToken && asCookieString(patch.bilibiliRefreshToken)) return false
        patch.bilibili = ''
        patch.bilibiliRefreshToken = ''
      } else if (!hasRefreshToken && cookie !== asCookieString(reader.document.get('bilibili'))) {
        patch.bilibiliRefreshToken = ''
      }
    }
    for (const [key, item] of Object.entries(patch)) reader.document.set(key, item)
    const success = reader.write()
    if (success) delete this.config[`${type}.${name}`]
    return success
  }
}

let configInstance: ConfigService | undefined

const getConfigInstance = (): ConfigService => {
  if (!configInstance) {
    // 箭头包一层：scheduleConfigRebuild 的第二个参数是测试缝，直接传函数会让将来的签名变动静默错位
    const cfg = new Cfg(undefined, { onUserConfigChange: name => scheduleConfigRebuild(name) }).initCfg()
    configInstance = new Proxy(cfg, {
      get (target, prop, receiver): unknown {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver)
        if (typeof prop === 'string' && isConfigName(prop)) return target.getDefOrConfig(prop)
        return undefined
      }
    }) as ConfigService
  }
  return configInstance
}

// 只撤已经建出来的那个实例：这里调 getConfigInstance() 等于为了关监听先把监听装起来
registerDisposer('config:watchers', () => configInstance?.closeWatchers())

export default new Proxy({} as ConfigService, {
  get (_target, prop): unknown {
    return Reflect.get(getConfigInstance(), prop)
  }
})

async function callLegacyLookup<TResult> (
  receiver: unknown,
  method: unknown,
  id: string | undefined
): Promise<TResult | undefined> {
  if (typeof method !== 'function') return undefined
  return await Reflect.apply(method, receiver, [id]) as TResult
}

function isConfigName (value: string): value is ConfigName {
  return CONFIG_NAMES.includes(value as ConfigName)
}
