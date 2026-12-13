import { KuaiShou, GetKuaishouID, KuaishouData } from '@/module/platform/kuaishou/index'
import { Bilibili, getBilibiliID } from '@/module/platform/bilibili/index'
import { DouYin, getDouyinID } from '@/module/platform/douyin/index'
import { Xiaohongshu, getXiaohongshuID } from '@/module/platform/xiaohongshu/index'
import Config from '@/module/utils/config/Config'
import Common from '@/module/utils/host/Common'
import UploadRecord from '@/module/utils/media/UploadRecord'
import { wrapWithErrorHandler } from '@/module/utils/ErrorHandler/index'
import { downloadVideo } from '@/module/utils/host/upload'
import { baseHeaders } from '@/module/utils/Network/index'
import { getStatisticsDB, PRIVATE_GROUP_ID } from '@/module/db/index'
import type { ParseWorkType } from '@/types/database'
import { buildAmagiRequestConfig, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import type { BilibiliIdData } from '@/module/platform/bilibili/getid'
import type { ErrorHandlerPlugin } from '@/module/utils/ErrorHandler/types'
import { EmojiReactionManager } from '@/module/utils/host/emoji-reaction'
import {
  createParseFingerprint,
  getSharedParseCoordinator,
  bindSharedParseConcurrency,
  setActiveParseCoordinator,
  type ParseJobIdentity,
  type ParseScope,
  type ParseTarget
} from '@/module/utils/parse/ParseCoordinator'
import { ParseQueueCapacityError, type ParseExecutionContext } from '@/module/utils/parse/ParseScheduler'
import { createEmojiParseReactionPort } from '@/module/utils/parse/parse-reaction-adapter'
import { createMessageEventView } from '@/module/utils/host/message-event-view'
import {
  isParseUnresolved,
  parseSucceeded,
  parseUnresolved,
  ParseUnresolvedSignal,
  type ParseAttempt
} from '@/module/utils/parse/parse-outcome'
import { runWithMediaMetrics, type MediaRecord } from '@/module/utils/statistics/media-metrics'
import {
  buildPlatformRoutePattern,
  extractSupportedLinks,
  SUPPORTED_PLATFORM_REGISTRY,
  type SupportedPlatform
} from '@/module/platform/supported-links'
import { recordLiveRoom } from '@/module/platform/live/record'
import type { LiveRecordPlatform } from '@/module/platform/common/types'
import type { CommandEvent, MessageEvent } from '@/types/message'
import type { Platform } from '@/types/platform'
import type { AppConfig } from '@/types/config'
import { isRecord } from '@/module/utils/primitives/record'
import { getConfigValue, isDefaultTool, isVideoToolEnabled } from '@/module/utils/config/app-config'
import { registerDisposer } from '@/module/hot-reload/index'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { readBilibiliMiniappTitle } from '@/module/utils/host/qq-card'
import { resolveBotAdapter } from '@/module/utils/ErrorHandler/adapter'
import { resolveCardTitle, type CardCandidate } from '@/module/platform/bilibili/parse/card-search'
import {
  canRecallSelectionMessage,
  endEpisodeSession,
  EPISODE_SELECTION_PAGE_SIZE,
  EPISODE_SELECTION_TTL_SECONDS,
  EpisodeSession,
  episodeSelectionScope,
  getEpisodePage,
  getEpisodeSession,
  isEpisodeSelectionOwner,
  parseEpisodeButtonCommand,
  parseEpisodeNumber,
  parseEpisodePageAction,
  touchEpisodeSession
} from '@/module/platform/common/episode-selection'
import { getSentMessageIds, wasMessageSent } from '@/module/utils/primitives/send-result'
import { withMediaTaskScope } from '@/module/utils/cache/media-scope'
import { getErrorCode } from '@/module/utils/primitives/error-message'
import type { ParseReactionPort } from '@/module/utils/parse/ParseCoordinator'

interface PlatformConfig {
  reg: RegExp
  /** 同时是派发用的方法名：本类上每个平台都有一个同名入口（契约测试会核对） */
  handler: SupportedPlatform
}

interface DouyinSelectionVideo {
  aweme_id: string
}

interface DouyinSelectionResult {
  type: 'douyin_user_selection'
  timeoutSeconds: number
  videos: DouyinSelectionVideo[]
}

interface DouyinMusicData {
  data: {
    music_info: {
      title: string
      play_url: { uri: string }
    }
  }
}

/** 解析入口透传的平台开关与本次执行上下文。 */
interface ParseOptions {
  forceBurnDanmaku?: boolean
  context?: ParseExecutionContext
}

/**
 * 一次解析的执行体。刻意不收 boolean：平台层的 `return true` 同时兼着
 * 「我处理过了」和「解析成功」，业务失败会因此一路走成 succeeded 表情。
 */
type ToolsHandler = (event: CommandEvent, context?: ParseExecutionContext) => Promise<ParseAttempt<unknown>>

interface PlatformParser {
  businessName: string
  run: ToolsHandler
}

/**
 * 待选集的上下文名，也是宿主回调的方法名（TRSS-Yunzai d94cb7f8，`lib/plugins/loader.js:262-263` 按上下文键调同名方法）。
 * 番剧 / 合集会话、抖音主页、B站卡片候选共用一个 type：一个人同一时刻只会有一份待选集，宿主对同 type 再设会清掉旧的。
 */
const SELECTION_CONTEXT = 'kkkSelection'

type PendingSelection = { platform: 'episode', session: EpisodeSession } | { platform: 'douyin', videos: DouyinSelectionVideo[], forceBurnDanmaku: boolean } | { platform: 'bili-card', items: CardCandidate[], options: ParseOptions }

// 键用 setContext 存进宿主 stateArr 的那个原事件对象，蹭宿主超时回收、不用自己计时；热重载后本表为空而 stateArr 还在，处理器要 finish 掉那种孤儿上下文。
const pendingSelections = new WeakMap<object, PendingSelection>()
// 按钮可能点在比当前槽更早的会话上，iddata 只能从会话找回；键是会话对象，会话表淘汰后随 GC 回收，不用 disposer
const bilibiliEpisodeOrigins = new WeakMap<EpisodeSession, BilibiliIdData>()

/** 选集文字路径的失败表情；转移表里 failed 只认 PROCESSING 起步，跳过前两步会留下 👀 撤不掉 */
const failSelectionReaction = (reaction: ParseReactionPort | undefined): void => {
  reaction?.setState('queued')
  reaction?.setState('processing')
  reaction?.setState('failed')
}

/**
 * 平台处理器交回来的「这次解析留下了一份待选集」，由协调器层转给每个调用者各建一次上下文。
 *
 * 刻意用 class 而不是结构类型：它要塞进 `ParseAttempt` 的 value、以 unknown 走一圈再认回来，
 * 而那个位置同时也装平台的真实业务数据，靠字段形状认早晚会撞上。
 */
class PendingSelectionOffer {
  constructor (
    readonly timeoutSeconds: number,
    readonly selection: PendingSelection
  ) {}
}

const DOUYIN_INDEX_PATTERN = /^#?(\d{1,2})$/
/** B站卡片候选的等待秒数，与抖音主页选集同值 */
const CARD_SELECTION_TTL_SECONDS = 120

// 传函数不传数字：共享协调器每次派发现读本代配置，非法值归 2 由调度器兜底。
bindSharedParseConcurrency(() => Number(Config.app.parseConcurrency))
const parseCoordinator = getSharedParseCoordinator()

// tools 只登记诊断入口，运行账本由共享协调器跨代持有。
setActiveParseCoordinator(parseCoordinator)
// 换代只撤本代诊断登记，不清除仍有下载或发送责任的共享账本。
registerDisposer('tools:activeParseCoordinator', () => setActiveParseCoordinator(undefined))

/**
 * 各平台的路由开关，每次构造 app 读一次（不在模块顶层求值，改配置后重建命令表才拿得到新值）：
 * 读新键、缺了退旧键，两个都没配就是 undefined（`generateRules` 按 falsy 过滤掉）。
 * 每个平台配置只取一次，因为 `Config.xxx` 每读一次都要深拷贝。
 *
 * 刻意不复用注册表的 `isEnabled()`：那边是 `!== false`（没配算开），
 * 这边是真值判断（没配算关），换过去会静默改掉哪些规则进 `rule[]`。
 * 写成 `Record<SupportedPlatform, …>` 是为了往后加平台时这里直接编译报错，
 * 而不是悄悄少注册一条规则。
 * @returns 各平台此刻的开关值
 */
const PLATFORM_ROUTE_SWITCH = (): Record<SupportedPlatform, boolean | undefined> => {
  const douyin = Config.douyin
  const bilibili = Config.bilibili
  const kuaishou = Config.kuaishou
  return {
    douyin: getConfigValue(douyin?.switch, douyin?.douyintool),
    bilibili: getConfigValue(bilibili?.switch, bilibili?.bilibilitool),
    kuaishou: getConfigValue(kuaishou?.switch, kuaishou?.kuaishoutool),
    xiaohongshu: Config.xiaohongshu?.switch
  }
}

// 路由正则从 SUPPORTED_PLATFORM_REGISTRY 生成，和 extractSupportedLinks 共用同一份 hosts：手写第二份会口径分叉，而 `rule[]` 是加载期快照，路由不放行的链接连 dispatchLinks 都不会调，用户看到的是插件毫无反应。
const PLATFORM_CONFIG: PlatformConfig[] = SUPPORTED_PLATFORM_REGISTRY.map(registration => ({
  reg: buildPlatformRoutePattern(registration),
  handler: registration.platform
}))

/**
 * @param app 构造函数里取好的 `Config.app`，与同一次构造的 priority、总开关判断用同一份
 * @returns 启用的平台规则数组
 */
const generateRules = (app: AppConfig): Array<{ reg: RegExp, fnc: PlatformConfig['handler'] }> => {
  if (!isVideoToolEnabled(app)) return []
  const enabled = PLATFORM_ROUTE_SWITCH()
  return PLATFORM_CONFIG
    .filter(config => enabled[config.handler])
    .map(({ reg, handler }) => ({ reg, fnc: handler }))
}

const getEventUserId = (e: MessageEvent): string =>
  String(e.user_id || e.sender?.user_id || 'unknown')
/** 事件所在群的群号；私聊没有群号，退回统一的私聊占位值 */
const getEventGroupId = (e: MessageEvent): string => String(e.group_id || e.groupId || PRIVATE_GROUP_ID)

const PLATFORM_LINK_FILTER: Record<SupportedPlatform, ReadonlySet<SupportedPlatform>> = {
  douyin: new Set<SupportedPlatform>(['douyin']),
  bilibili: new Set<SupportedPlatform>(['bilibili']),
  kuaishou: new Set<SupportedPlatform>(['kuaishou']),
  xiaohongshu: new Set<SupportedPlatform>(['xiaohongshu'])
}

/** 平台处理器拿到的 `e.msg` 已经是派发器切好的单条链接，这里只是二次入口的兜底。 */
const firstPlatformLink = (platform: SupportedPlatform, message: string): string | undefined =>
  extractSupportedLinks(message, PLATFORM_LINK_FILTER[platform])[0]?.link

const RAW_DOUYIN_PLAY_PATTERN = /^https:\/\/aweme\.snssdk\.com\/aweme\/v1\/play/i

const summarizeParseInput = (value: string): string => {
  const collapsed = value.replace(/\s+/gu, ' ').trim()
  return collapsed.length > 80 ? `${collapsed.slice(0, 80)}…` : collapsed
}

const capacityReplyText = (error: ParseQueueCapacityError): string =>
  error.scope === 'owner'
    ? `你排队中的解析已达上限（${error.limit} 条），请等前面的解析完成后再发`
    : `解析队列已满（最多排队 ${error.limit} 条），请稍后再发`

/**
 * 指纹的作用域：有群号就按群共享（同群里的重复链接互相去重），
 * 私聊没有群号，退回按用户各自一份。
 *
 * 单独抽出来是为了让「从消息文本推目标」和「显式给目标」两条构造路径共用同一份
 * 作用域口径——抄第二份的话两边迟早漂移，届时同一个请求在两条路径上会算出不同指纹。
 */
const getParseScope = (e: MessageEvent): ParseScope => {
  const groupId = e.group_id
  const hasGroup = groupId !== undefined && groupId !== null && String(groupId).trim() !== ''

  return hasGroup
    ? { type: 'group', id: String(groupId) }
    : { type: 'private', id: getEventUserId(e) }
}

/** owner 只进排队配额、不进指纹：同一条链接谁先发都该去重成一个任务。 */
const createParseIdentity = (
  platform: Platform,
  e: MessageEvent,
  target: ParseTarget
): ParseJobIdentity => ({
  platform,
  target,
  scope: getParseScope(e),
  owner: e.user_id ?? e.sender?.user_id
})

/**
 * 参与 B站选集去重的作品定位字段，取自 getBilibiliID 的解析结果
 * （见 module/platform/bilibili/getid.ts 的 BilibiliIdData）：
 * 番剧走 `realid`（ss/ep 号）+ `type`，普通视频走 `bvid`/`p`，
 * 活动页走 `id`，动态走 `dynamic_id`，直播走 `room_id`。
 */
const BILIBILI_WORK_ID_FIELDS = ['realid', 'bvid', 'id', 'dynamic_id', 'room_id', 'p'] as const

/**
 * B站选集的作品标识。
 *
 * 只拿集号当目标是不够的：不同番剧的第 1 集会算出同一个指纹，于是同群两个人分别在
 * 不同番剧里回「第1集」时会被错误地去重成一个任务，其中一个拿到另一个的结果。
 * 这里把上一次解析出的作品定位字段一起编进目标，集号只作为最后一段。
 */
const createBilibiliEpisodeTarget = (stored: BilibiliIdData, episode: string): ParseTarget => ({
  type: 'work-id',
  value: [
    stored.type,
    ...BILIBILI_WORK_ID_FIELDS.map(field => {
      const value = stored[field]
      return value === undefined || value === null ? '' : String(value)
    }),
    episode
  ].join('|')
})

const isDouyinSelectionResult = (value: unknown): value is DouyinSelectionResult => {
  if (!isRecord(value) || value.type !== 'douyin_user_selection' || typeof value.timeoutSeconds !== 'number') return false
  return Array.isArray(value.videos) && value.videos.every(video => isRecord(video) && typeof video.aweme_id === 'string')
}

const isDouyinMusicData = (value: unknown): value is DouyinMusicData => {
  if (!isRecord(value) || !isRecord(value.data) || !isRecord(value.data.music_info)) return false
  const music = value.data.music_info
  return typeof music.title === 'string' && isRecord(music.play_url) && typeof music.play_url.uri === 'string'
}

/**
 * 把一次成功的解析记进统计库。
 *
 * @param e 事件对象
 * @param platform 解析的平台
 * @param stats 作品形态与耗时。`durationMs` 的口径是「链接解析开始」到「handler 返回」的
 *   整段墙钟时间，含接口请求、下载、渲染、发送，不是接口延迟；且只统计成功的解析
 *   （handler 抛错走不到这里）。
 */
const recordParseStatistics = async (
  e: MessageEvent,
  platform: Platform,
  stats: { workType?: ParseWorkType, durationMs?: number } = {}
): Promise<void> => {
  // 私聊记录照常写库：总解析次数、平台分布、用户数算它是有意义的，只有「按群聚合」的读取端要排除 PRIVATE_GROUP_ID（见 apps/statistics.ts）。
  const groupId = getEventGroupId(e)
  const userId = getEventUserId(e)
  try {
    const statisticsDB = await getStatisticsDB()
    // 脏耗时在这一处堵住：resolveMetricBucket 与上游逐字一致，NaN 会落进最快那一档。
    await statisticsDB.recordParse(groupId, userId, platform, {
      workType: stats.workType,
      ...(Number.isFinite(stats.durationMs) ? { durationMs: stats.durationMs } : {})
    })
  } catch (error) {
    kkkLogger.error('[统计] 记录解析统计失败', error)
  }
}

/**
 * 把一次解析收集到的媒体度量写库。
 *
 * 和 recordParseStatistics 分开两个函数、各自 try/catch：解析次数和媒体度量互不牵连，
 * 一边写库失败不该让另一边也丢。群号口径两边一致（私聊照常写，
 * 按群聚合的读取端自己排除 PRIVATE_GROUP_ID）。
 */
const recordMediaMetrics = async (
  e: MessageEvent,
  platform: Platform,
  records: readonly MediaRecord[],
  outcome: 'success' | 'failure',
  processingMs: number
): Promise<void> => {
  try {
    const statisticsDB = await getStatisticsDB()
    await statisticsDB.recordMediaMetrics(getEventGroupId(e), platform, records, outcome, processingMs)
  } catch (error) {
    kkkLogger.error('[统计] 记录媒体度量失败', error)
  }
}

/** 抖音直链（App 分享出来的 play 地址）不走 getDouyinID，直接按裸文件下载。 */
const rawDouyinPlayParser = (link: string): PlatformParser => {
  const videoId = link.match(/video_id=([^&\s]+)/)?.[1] || Date.now().toString()
  return {
    businessName: '抖音直链解析',
    run: async event => {
      const startedAt = Date.now()
      await downloadVideo(event, {
        video_url: event.msg,
        title: {
          timestampTitle: `tmp_${Date.now()}.mp4`,
          originTitle: `抖音视频_${videoId}.mp4`
        },
        headers: {
          ...baseHeaders,
          Referer: 'https://www.douyin.com'
        }
      })
      // 没有解析器实例可读，但下的就是 mp4 直链、形态无歧义，所以 workType 硬写。
      await recordParseStatistics(event, 'douyin', { workType: 'video', durationMs: Date.now() - startedAt })
      return parseSucceeded()
    }
  }
}

export class kkkTools extends plugin<'message'> {
  constructor () {
    const app = Config.app
    super({
      name: 'kkkkkk-10086-视频功能',
      dsc: '视频',
      event: 'message',
      priority: isDefaultTool(app) ? -Infinity : app.priority,
      rule: [
        // 本条与下面的 prefix 都必须排在 `generateRules()` 前面：宿主按 `i.plugin.rule` 的数组顺序逐条试（TRSS-Yunzai d94cb7f8，lib/plugins/loader.js:299-305），本 app 在「默认解析」开启时是 -Infinity，没有数值优先级能救，放后面的话 `#kkk录直播 <直播间链接>` 会先被平台链接规则吃掉、用户拿到普通直播卡片而不是录像，`#弹幕解析 <链接>` 也会被平台规则接走、丢掉 forceBurnDanmaku；`^` 和 `(?![一-龥])` 两个锚也不能少，否则正文里带这几个字的任何消息、以及 `#kkk录直播列表` 这种更长的中文命令都会被截走。
        { reg: /^#?kkk录直播(?![一-龥])/, fnc: 'recordLive' },
        // 关键字后面不能紧跟汉字：这条规则没有结尾锚点，少了否定断言 `#kkk解析统计` 会被一起吃掉 —— 本 app 比 statistics 先派发，而 prefix() 无论有没有匹配到平台都返回 true，统计卡片就永远出不来。
        { reg: /^#?(解析|kkk解析|弹幕解析)(?![一-龥])/, fnc: 'prefix' },
        // 排在平台规则前：快手 routeHint 不锚定，卡片正文出现两次「快手」就会先被它接走；读不到卡片时返回 false，平台规则照旧有机会
        ...(isVideoToolEnabled(app) ? [{ reg: /^\[卡片消息\]/, fnc: 'qqbotBiliCard' }] : []),
        ...generateRules(app),
        ...(isVideoToolEnabled(app) ? [{ reg: /^(\[图片\])?$/, fnc: 'imageQrCode' }] : []),
        // 必须有 `^`：本 app 在「默认解析」开启时是 -Infinity，比任何插件都先派发，而 uploadRecord 不像 imageQrCode 那样不认就 `return false` 交还派发权——它直接去请求音乐数据并回「获取音乐数据失败」，没有锚点时任何一条正文里带 `BGM123` 的消息都会被截走并收到这句报错。
        { reg: /^#?BGM(\d+)/, fnc: 'uploadRecord' }
        // 选集（「1」「第3集」）走宿主 setContext 而不是常驻 rule：后者会让群里每个纯数字消息都先进本插件，见 kkkSelection。
      ]
    })
  }

  /**
   * 引用/命令入口：把引用正文里的每条支持链接交给派发器
   * @param e 事件对象
   * @returns 处理结果
   */
  async prefix (e: CommandEvent): Promise<boolean> {
    const originalMsg = e.msg || ''
    // getReplyMessage 会把引用正文写回它收到的事件，所以给它一个视图：原事件的 msg 必须原样留着，命令文本本身还要参与下面的「弹幕解析」判定。
    const replyText = await Common.getReplyMessage(createMessageEventView(e, originalMsg))

    // 派发器返回 false 就是「没认出可解析的链接」，必须回一句：无条件 return true 会让 QQBot 上的引用解析表现成「机器人没反应」而不是报错。
    const options = { forceBurnDanmaku: /^#?弹幕解析/.test(originalMsg) }
    const dispatched = await this.dispatchLinks(e, replyText, options)
    if (!dispatched) {
      if (await this.resolveBiliCard(e, options)) return true
      await e.reply?.('没找到可解析的链接，请引用一条含链接的消息后再发送「#解析」')
    }
    return true
  }

  /**
   * 扫被引用消息里的平台二维码图并派发链接。
   *
   * 用法：引用那张图、不带别的文字；或者发图时带上 `#解析`，那条走 prefix。直接发纯图到不了这里：
   * 宿主 dealEvent 把图片段放进 `e.img`、不拼进 `e.msg`，本条正则永远不命中。
   * 没有引用信号直接交还宿主，不下载也不解码。
   * @param e 事件对象
   * @returns 认出链接并派发时 true；没有引用信号、引用里取不到新内容或没有支持的链接时 false，交还宿主继续派发
   */
  async imageQrCode (e: CommandEvent): Promise<boolean> {
    // rule[] 是加载期快照，总开关运行时关掉只能靠这里交还宿主
    if (!isVideoToolEnabled(Config.app) || !Common.hasQuoteSignal(e)) return false
    const originalMsg = e.msg || ''
    const msg = await Common.getReplyMessage(createMessageEventView(e, originalMsg))
    if (!msg || msg === originalMsg) return false
    if (await this.dispatchLinks(e, msg)) return true
    return await this.resolveBiliCard(e)
  }

  /**
   * 私聊直接发来的 QQBot B站小程序卡片：卡片里没有链接，只能按标题反查。
   *
   * 只认私聊：群里的卡片走「引用卡片 + @bot 发 #解析」那条路（prefix / imageQrCode）。
   * @param e 事件对象
   * @returns 读到B站卡片并已回复时 true；总开关关着、不是私聊或读不到卡片时 false，交还宿主
   */
  async qqbotBiliCard (e: CommandEvent): Promise<boolean> {
    // 同 imageQrCode：总开关运行时关掉要立即交还宿主
    if (!isVideoToolEnabled(Config.app) || !e.isPrivate) return false
    if (await this.resolveBiliCard(e)) return true
    // 直发卡片的 ark_data 位置没有实物，真机抓样只列键名、不打任何值
    if (resolveBotAdapter(e) === 'QQBot' && String(e.msg ?? '').includes('哔哩哔哩')) {
      const raw: unknown = Reflect.get(e, 'raw')
      kkkLogger.debug(`[B站卡片] 读不到 ark_data，事件键：${Object.keys(e).join(',')}；raw 键：${isRecord(raw) ? Object.keys(raw).join(',') : typeof raw}`)
    }
    return false
  }

  /**
   * 按 QQBot 小程序卡片的标题反查B站视频：唯一命中就当链接派发，多条就列候选等用户回序号。
   * @param e 事件对象
   * @param options 透传给B站解析器的开关（`#弹幕解析` 的烧弹幕）
   * @returns 读到B站卡片并已处理时 true；读不到卡片或B站平台开关关着时 false
   */
  private async resolveBiliCard (e: CommandEvent, options: ParseOptions = {}): Promise<boolean> {
    const card = readBilibiliMiniappTitle(e)
    if (!card) return false
    // 与 dispatchLinks 同一判据：只看平台开关，总开关由各入口自己判
    if (SUPPORTED_PLATFORM_REGISTRY.find(registration => registration.platform === 'bilibili')?.isEnabled() !== true) return false
    kkkLogger.debug(`[B站卡片] 从 ${card.from} 读到卡片，按标题搜索`)

    const result = await resolveCardTitle(card.title)
    switch (result.kind) {
      case 'matched':
        await this.dispatchLinks(e, `https://www.bilibili.com/video/${result.bvid}`, options)
        return true
      case 'candidates': {
        const hint = e.isGroup
          ? `${CARD_SELECTION_TTL_SECONDS} 秒内@我回复序号选择，仅发起人可操作：`
          : `${CARD_SELECTION_TTL_SECONDS} 秒内回复序号选择：`
        const lines = result.items.map((item, index) => `${index + 1}. ${item.title}（${item.author}）`)
        const head = result.items.length === 1 ? `B站卡片「${card.title}」可能是这个视频，${hint}` : `B站卡片「${card.title}」找到多个可能的视频，${hint}`
        await e.reply?.([head, ...lines].join('\n'))
        this.registerPendingSelection(new PendingSelectionOffer(CARD_SELECTION_TTL_SECONDS, { platform: 'bili-card', items: result.items, options }))
        return true
      }
      case 'none':
        await e.reply?.(`没有在B站搜到「${card.title}」，可以直接发视频链接解析`)
        return true
      case 'no-cookie':
        await e.reply?.('B站ck未配置，无法按卡片标题搜索视频，可尝试【#B站登录】以配置ck，或直接发视频链接')
        return true
      case 'throttled':
        await e.reply?.('B站卡片搜索太频繁，请稍后再试')
        return true
      case 'risk':
        await e.reply?.('B站搜索被风控拦截（412），请稍后再试，或直接发视频链接')
        return true
      case 'failed':
        await e.reply?.('B站卡片搜索失败，请稍后再试，或直接发视频链接')
        return true
    }
  }

  /**
   * 把一段文本里的**每条**支持链接按出现顺序各提交一次解析。
   *
   * 一条链接的失败、未解析、被配额拒绝都不影响其余链接。完全相同的链接文本只入口一次；
   * 文本不同但规范化后同一个作品的，由协调器按指纹只执行一次业务。
   * 平台处理器拿到的是 `createMessageEventView` 出来的视图，原事件的 msg 不会被改写；
   * 一条链接都没抽到时返回 false，把这条消息交还宿主继续派发。
   *
   * @param e 事件对象
   * @param text 要扫描链接的文本（可能来自引用、二维码或正文）
   * @param options 透传给平台处理器的开关
   * @returns 抽到链接时 true；一条都没抽到时 false
   */
  async dispatchLinks (e: CommandEvent, text: string, options: ParseOptions = {}): Promise<boolean> {
    // 平台开关在这里实时读：规则集是加载期快照，运行时关掉平台后规则照样命中，必须在这一层静默放行——不亮表情、不 warn、不回复。
    const links = extractSupportedLinks(text)
    if (links.length === 0) return false

    const parsers: Record<SupportedPlatform, PlatformParser> = {
      douyin: { businessName: '抖音视频解析', run: async (event, context) => await this._douyin(event, { ...options, context }) },
      bilibili: { businessName: 'B站视频解析', run: async (event, context) => await this._bilibili(event, { ...options, context }) },
      kuaishou: { businessName: '快手视频解析', run: async event => await this._kuaishou(event) },
      xiaohongshu: { businessName: '小红书笔记解析', run: async (event, context) => await this._xiaohongshu(event, { ...options, context }) }
    }

    const seen = new Set<string>()
    const dispatched: Array<Promise<ParseQueueCapacityError | undefined>> = []
    for (const { platform, link } of links) {
      if (seen.has(link)) continue
      seen.add(link)
      const parser = platform === 'douyin' && RAW_DOUYIN_PLAY_PATTERN.test(link)
        ? rawDouyinPlayParser(link)
        : parsers[platform]
      // 提交是同步发生的（submit 在第一个 await 之前），所以入队顺序就是链接在正文里的顺序。
      dispatched.push(this.coordinateParse(
        createMessageEventView(e, link),
        platform,
        parser.businessName,
        parser.run,
        /^https?:\/\//i.test(link) ? { type: 'url', value: link } : { type: 'work-id', value: link },
        link
      ))
    }

    // 配额提示一条消息最多回一次，其余链接照常解析。
    const capacity = (await Promise.all(dispatched)).find(error => error !== undefined)
    if (capacity !== undefined) await e.reply?.(capacityReplyText(capacity))
    return true
  }

  /**
   * 让一次解析进入并发队列、按指纹去重，并驱动表情回应状态。
   *
   * @param target 显式指纹目标。二级入口（选集、录直播）收到的消息是「1」「第3集」
   *   这种序号或自带链接的命令，从 e.msg 反推只能拿到垃圾值、不同作品还会互相撞车，
   *   所以真实作品标识一律由调用方传进来。这里只收目标、不收整个 identity：
   *   平台和作用域仍由本方法统一推导，免得调用点传进来的平台和 businessName 走的平台对不上。
   * @returns 恒为 true：本插件已受理这条消息，不再往后派发
   */
  async runCoordinatedParse (
    e: CommandEvent,
    platform: Platform,
    businessName: string,
    fn: ToolsHandler,
    target: ParseTarget
  ): Promise<boolean> {
    const capacity = await this.coordinateParse(
      e, platform, businessName, fn, target, summarizeParseInput(e.msg || '')
    )
    if (capacity !== undefined) await e.reply?.(capacityReplyText(capacity))
    return true
  }

  /**
   * 把一份待选集挂到**本实例这条消息**的宿主上下文上。
   *
   * 宿主每条消息新建一个实例、`setContext` 存的就是 `this.e`，所以这件事必须由每个调用者
   * 各做一次，不能留在被去重掉的那个共享任务体里：同群两人同时发同一条番剧链接时，
   * 后到那位的任务闭包一次都不跑（`ParseScheduler` 直接返还首发者的 promise），
   * 他因此从来没有过上下文，回「第N集」时消息被交还宿主、整个选集功能对他失效。
   *
   * 番剧 / 合集会话例外：会话属于首发者，被去重的后到者拿到的是首发者那份共享结果，
   * 所以 scope 不同、不是发起人、会话已被选掉或过期，三者任一成立都不登记。
   *
   * @param offer 平台处理器解析出来的待选集
   */
  private registerPendingSelection (offer: PendingSelectionOffer): void {
    if (offer.selection.platform === 'episode') {
      const { session } = offer.selection
      if (session.scope !== episodeSelectionScope(this.e) || !isEpisodeSelectionOwner(session, this.e) || !touchEpisodeSession(session.token, session.scope)) {
        kkkLogger.debug(`[选集] 不登记会话 ${session.token}：scope 不符、不是发起人或会话已失效`)
        return
      }
    }
    // 按 user 分键（isGroup=false）：按群分键会让同群两个人互相覆盖对方的待选集。
    const original = this.setContext(SELECTION_CONTEXT, false, offer.timeoutSeconds, '')
    pendingSelections.set(original, offer.selection)
  }

  /**
   * @param inputSummary 写进 warn 的输入摘要，用来在日志里定位是哪条链接没解析出来
   * @returns 排队配额拒绝时返回那个错误，交给调用方决定怎么回复；其余情况一律 undefined
   */
  private async coordinateParse (
    e: CommandEvent,
    platform: Platform,
    businessName: string,
    fn: ToolsHandler,
    target: ParseTarget,
    inputSummary: string
  ): Promise<ParseQueueCapacityError | undefined> {
    const pluginContext = this as unknown as ErrorHandlerPlugin
    const reaction = createEmojiParseReactionPort(new EmojiReactionManager(e))

    // 指纹构造要在进队列**之前**单独兜住：下面那个 catch 是给「已经弹过错误卡」的业务异常准备的，而空目标之类的 TypeError 谁都没处理过，混在一起会静默跳过解析。
    let identity: ParseJobIdentity
    try {
      identity = createParseIdentity(platform, e, target)
      // 提前算一次把校验前移；submit 内部还会再算一次，但那只是纯字符串拼接。
      createParseFingerprint(identity)
    } catch (error) {
      kkkLogger.error(`[${platform}] ${businessName}的解析指纹构造失败，已跳过本次解析`, error)
      return undefined
    }

    let parsed: unknown
    try {
      parsed = await parseCoordinator.submit(
        identity,
        // 媒体度量的作用域包在协调器**里面**：submit 会对重复请求去重，被去重掉的那一方在外面开作用域会写一条全 0 的耗时记录，把成功率和平均耗时都掺水。
        async (signal, registerDeadline) => {
          const handler = wrapWithErrorHandler(() => fn.call(this, e, { signal, registerDeadline }), {
            businessName,
            platform,
            plugin: pluginContext,
            emojiReaction: false,
            rethrowAfterHandle: true
          })
          const startedAt = Date.now()
          // 成败要在这里自己记：handler 配了 rethrowAfterHandle，失败时异常穿过 runWithMediaMetrics 一路抛出去，onSettled 里看不到成败。
          let outcome: 'success' | 'failure' = 'failure'
          return await runWithMediaMetrics(
            platform,
            async () => {
              const attempt = await handler(e)
              // wrapWithErrorHandler 处理过异常后会返回 true，那不是解析结论。
              if (attempt === true) throw new TypeError('parse task must return an explicit parse outcome')
              // 「没解析出东西」在这里转成异常：协调器只认异常，而且转换点必须在 wrapWithErrorHandler **外面** —— 包在里面会再弹一张错误卡、还会通知主人。
              if (isParseUnresolved(attempt)) throw new ParseUnresolvedSignal(attempt)
              outcome = 'success'
              return attempt
            },
            records => recordMediaMetrics(e, platform, records, outcome, Date.now() - startedAt)
          )
        },
        reaction
      )
    } catch (error) {
      if (error instanceof ParseQueueCapacityError) return error
      // 只吞业务异常：走到这里的异常已经过统一错误处理、错误卡也弹过了；ParseUnresolvedSignal 是例外，它不经过错误处理层，这行日志是唯一线索。
      if (error instanceof ParseUnresolvedSignal) {
        kkkLogger.warn(`[${platform}] ${businessName}没有解析出内容（输入：${inputSummary}）：${error.unresolved.reason}`)
      }
      return undefined
    }

    // 登记必须在 submit **外面**：被去重的那一方拿到的是首发者那个共享 promise，任务体一次都不跑，在里面登记等于只有首发者有上下文（首发者在这里重登一次存的是同一个 `this.e`，只把等待窗口挪到解析真正结束的那一刻，无害）。
    if (parsed instanceof PendingSelectionOffer) this.registerPendingSelection(parsed)
    return undefined
  }

  /**
   * @param e 事件对象
   * @returns 处理结果
   */
  async douyin (e: CommandEvent): Promise<boolean> {
    // 四个平台入口同 imageQrCode：总开关运行时关掉要立即交还宿主
    if (!isVideoToolEnabled(Config.app)) return false
    return await this.dispatchLinks(e, e.msg || '')
  }

  async _douyin (e: CommandEvent, options: ParseOptions = {}): Promise<ParseAttempt<unknown>> {
    const link = firstPlatformLink('douyin', e.msg)
    if (!link) return parseUnresolved(`消息里抽不出抖音链接: ${e.msg}`)

    // 计时从短链还原之前开始：getDouyinID 自己要走一趟网络，放它后面会把这段漏掉。
    const startedAt = Date.now()
    const idAttempt = await getDouyinID(link)
    if (isParseUnresolved(idAttempt)) return idAttempt
    const iddata = idAttempt.value
    const forceBurnDanmaku = options.forceBurnDanmaku ?? false
    const douyin = new DouYin(e, iddata, { forceBurnDanmaku })
    const result = await douyin.parse(iddata, options.context)
    if (isParseUnresolved(result)) return result
    if (result.value instanceof EpisodeSession) return this.offerEpisodeSession(result.value)
    if (isDouyinSelectionResult(result.value)) {
      const offer = new PendingSelectionOffer(
        result.value.timeoutSeconds,
        { platform: 'douyin', videos: result.value.videos, forceBurnDanmaku }
      )
      this.registerPendingSelection(offer)
      await recordParseStatistics(e, 'douyin', { workType: douyin.workType, durationMs: Date.now() - startedAt })
      return parseSucceeded(offer)
    }
    await recordParseStatistics(e, 'douyin', { workType: douyin.workType, durationMs: Date.now() - startedAt })
    return result
  }

  /**
   * 宿主上下文回调：用户发了待选集之后的下一条消息。
   *
   * 参数是 setContext 时存下的原事件，也就是本人的按用户槽，`this.e` 才是这条新消息（TRSS-Yunzai d94cb7f8，`lib/plugins/loader.js:263`）。
   * 只有返回字符串 `'continue'` 宿主才会把消息继续派给别的插件，其它返回值整条消息被吞，
   * 所以「不是选集」的消息一律 `'continue'` 且不 finish——用户中途聊两句不该把待选集取消掉。
   *
   * 选集按钮 `#kkk选集 <token> <动作>` 不看槽里是哪份待选集，按 token + 本群 scope 认会话，排在群号比较之前：
   * 发起人去别的群发了新链接、槽换成别处的会话后，回原群点旧海报仍要生效。
   * 会话有效期由本插件续，槽的定时器由宿主管；槽指向别的会话时翻旧会话只续会话，槽超时后只能重发链接。
   *
   * @param original 设置上下文时的原事件
   * @returns 选集命中时 true；不认这条消息时 'continue'
   */
  async kkkSelection (original: MessageEvent): Promise<boolean | 'continue'> {
    // 宿主声明的 MessageEvent 与本仓的 CommandEvent 在 message 元素形状上不可比，运行时是同一个对象。
    const e = this.e as unknown as CommandEvent
    const pending = pendingSelections.get(original)
    if (!pending) {
      // 热重载后 WeakMap 是空的而宿主 stateArr 里的上下文还在，不 finish 会一直截到超时。
      this.finish(SELECTION_CONTEXT)
      return 'continue'
    }

    const msg = String(e.msg ?? '')
    const command = parseEpisodeButtonCommand(msg)
    if (command !== null) {
      const session = getEpisodeSession(command.token, episodeSelectionScope(e))
      if (!session) return true
      if (!isEpisodeSelectionOwner(session, e)) {
        await e.reply?.('这次选集只对发起人生效，请自己发送原链接', false, { at: true })
        return true
      }
      if (command.action === undefined) {
        await e.reply?.('请点击下方按钮，或点击「跳转到第x页」输入页码')
        return true
      }
      if (command.action === null) {
        await e.reply?.('集数或页码格式不正确，请重新选择')
        return true
      }
      return command.action.type === 'page'
        ? await this.flipEpisodePage(e, session, command.action.page)
        : await this.pickEpisode(e, session, command.action.episode)
    }

    if (getEventGroupId(e) !== getEventGroupId(original)) return 'continue'

    if (pending.platform === 'episode') {
      const { session } = pending
      if (session.ended || getEpisodeSession(session.token, session.scope) === undefined) {
        // button 模式不 finish：让槽自然超时，选完再点旧按钮仍进这里被静默吞掉
        if (session.mode === 'text') {
          this.finish(SELECTION_CONTEXT)
          pendingSelections.delete(original)
        }
        return 'continue'
      }
      if (session.scope !== episodeSelectionScope(e) || !isEpisodeSelectionOwner(session, e)) return 'continue'
      const pageAction = parseEpisodePageAction(msg)
      if (pageAction !== null) {
        const page = pageAction.type === 'page' ? pageAction.page : session.page + (pageAction.type === 'next' ? 1 : -1)
        return await this.flipEpisodePage(e, session, page, createEmojiParseReactionPort(new EmojiReactionManager(e)))
      }
      const episode = parseEpisodeNumber(msg)
      if (episode !== null) return await this.pickEpisode(e, session, episode, createEmojiParseReactionPort(new EmojiReactionManager(e)))
      // 发起人发新命令或新链接：文字会话到此为止，消息照常往下派
      const text = msg.trim()
      if (session.mode === 'text' && (/^[#/]/.test(text) || /(https?:\/\/|b23\.tv|bilibili\.com|douyin\.com|iesdouyin\.com)/i.test(text))) {
        endEpisodeSession(session.token, session.scope)
        this.finish(SELECTION_CONTEXT)
        pendingSelections.delete(original)
      }
      return 'continue'
    }

    // 与抖音那支同四步但不共用：noUncheckedIndexedAccess 下共用尾段取出的元素是两种类型的并集，按 platform 收窄不了
    if (pending.platform === 'bili-card') {
      const index = msg.match(DOUYIN_INDEX_PATTERN)?.[1]
      if (!index) return 'continue'
      const item = pending.items[Number(index) - 1]
      if (!item) {
        await e.reply?.(`请输入 1~${pending.items.length} 之间的序号`)
        return true
      }
      this.finish(SELECTION_CONTEXT)
      pendingSelections.delete(original)
      return await this.dispatchLinks(e, `https://www.bilibili.com/video/${item.bvid}`, pending.options)
    }

    const picked = msg.match(DOUYIN_INDEX_PATTERN)?.[1]
    if (!picked) return 'continue'
    const target = pending.videos[Number(picked) - 1]
    if (!target) {
      await e.reply?.(`请输入 1~${pending.videos.length} 之间的序号`)
      return true
    }
    this.finish(SELECTION_CONTEXT)
    pendingSelections.delete(original)
    return await this.selectDouyinWork(e, target, pending.forceBurnDanmaku, '抖音主页作品选择解析')
  }

  /**
   * 翻到某一页：发新海报、撤回上一张、续期。文字与按钮两条路径共用。
   * @param e 这条消息
   * @param session 选集会话
   * @param page 绝对页码
   * @param reaction 文字路径的表情端口；按钮回调拿不到表情接口，不传
   * @returns 恒为 true：翻页类消息不再往后派
   */
  private async flipEpisodePage (e: CommandEvent, session: EpisodeSession, page: number, reaction?: ParseReactionPort): Promise<boolean> {
    // 防并发重截：上一次翻页还在截图时再翻直接吞掉
    if (session.busy) return true
    if (getEpisodePage(session.episodes, page) === null) {
      await e.reply?.(`页码超出范围，请发送 1-${Math.ceil(session.episodes.length / EPISODE_SELECTION_PAGE_SIZE)} 之间的页码`)
      failSelectionReaction(reaction)
      return true
    }
    session.busy = true
    reaction?.setState('queued')
    reaction?.setState('processing')
    try {
      const previous = session.lastMessage
      const sentAt = Date.now()
      const res = await e.reply?.(await session.buildReply(page))
      if (!wasMessageSent(res)) {
        reaction?.setState('failed')
        return true
      }
      const ids = getSentMessageIds(res)
      if (canRecallSelectionMessage(previous.sentAt)) {
        for (const id of previous.ids) {
          try {
            await (e.group ? e.group.recallMsg(id) : e.friend?.recallMsg(id))
          } catch (error) {
            kkkLogger.debug(`[选集] 撤回上一张海报失败: ${String(error)}`)
          }
        }
      }
      reaction?.setState('succeeded')
      // 等待期间被人选掉了：不改页、不续期
      if (session.ended) return true
      session.recordMessage(ids, sentAt)
      session.page = page
      touchEpisodeSession(session.token, session.scope)
      const slot = pendingSelections.get(this.getContext(SELECTION_CONTEXT, false))
      if (slot?.platform === 'episode' && slot.session === session) {
        this.registerPendingSelection(new PendingSelectionOffer(EPISODE_SELECTION_TTL_SECONDS, slot))
      }
    } catch (error) {
      kkkLogger.error('[选集] 翻页失败', error)
      reaction?.setState('failed')
    } finally {
      session.busy = false
    }
    return true
  }

  /**
   * 选中一集：先原子结束会话再解析，连点两个集号只认第一个。
   * 平台开关关着时照样结束会话，只回一句「X解析未开启」：槽在宿主里能比重建后的 `rule[]` 多活 120 秒。
   * @param e 这条消息
   * @param session 选集会话
   * @param episode 集号（1 起）
   * @param reaction 文字路径的表情端口；只在「集号不在」那一支用，选中后的表情交给协调器
   * @returns 恒为 true
   */
  private async pickEpisode (e: CommandEvent, session: EpisodeSession, episode: number, reaction?: ParseReactionPort): Promise<boolean> {
    const entry = session.episodes.find(item => item.episode === episode)
    if (!entry) {
      await e.reply?.(`第${episode}集不在可解析的剧集里，请重新选择`)
      failSelectionReaction(reaction)
      return true
    }
    if (!endEpisodeSession(session.token, session.scope)) return true
    const slot = this.getContext(SELECTION_CONTEXT, false)
    const pending = pendingSelections.get(slot)
    // button 模式不 finish：选完再点旧海报的按钮仍进 kkkSelection、查不到会话被静默吞掉，不漏给兜底型插件
    if (session.mode === 'text' && pending?.platform === 'episode' && pending.session === session) {
      this.finish(SELECTION_CONTEXT)
      pendingSelections.delete(slot)
    }
    // 与 resolveBiliCard 同一判据：只看平台开关，不看总开关
    const platform = session.platform === 'bilibili' ? 'bilibili' : 'douyin'
    if (SUPPORTED_PLATFORM_REGISTRY.find(registration => registration.platform === platform)?.isEnabled() !== true) {
      await e.reply?.(platform === 'bilibili' ? 'B站解析未开启' : '抖音解析未开启')
      return true
    }
    if (session.platform === 'bilibili') {
      const stored = bilibiliEpisodeOrigins.get(session)
      if (!stored) {
        kkkLogger.debug(`[选集] 会话 ${session.token} 没有登记番剧来源，忽略这次选集`)
        return true
      }
      return await this.selectBilibiliEpisode(e, stored, episode, session.forceBurnDanmaku)
    }
    await e.reply?.(`收到请求，第${episode}集\n${(entry.label || session.title).replace(/\s+/g, ' ').trim()}\n正在解析中`)
    return await this.selectDouyinWork(e, { aweme_id: entry.target }, session.forceBurnDanmaku, '抖音合集选集解析')
  }

  private async selectDouyinWork (e: CommandEvent, target: DouyinSelectionVideo, forceBurnDanmaku: boolean, businessName: string): Promise<boolean> {
    const iddata = {
      type: 'one_work',
      aweme_id: target.aweme_id
    }
    // 走协调器而不是裸 runWithErrorHandler：这个入口也要进 parseConcurrency 限流和表情回应，去重在这里主要防同群多人并发选到同一个作品（连点两次已被 kkkSelection 的 finish 挡在外面）。
    await this.runCoordinatedParse(
      e,
      'douyin',
      businessName,
      async (event, context) => {
        const startedAt = Date.now()
        const douyin = new DouYin(event, iddata, { forceBurnDanmaku })
        const result = await douyin.parse(iddata, context)
        if (isParseUnresolved(result)) return result
        await recordParseStatistics(event, 'douyin', { workType: douyin.workType, durationMs: Date.now() - startedAt })
        return parseSucceeded()
      },
      // 指纹目标必须显式给：用户发的是「1」「2」这种序号，从 e.msg 反推会拿到垃圾值，不同用户选的不同作品还会算出相同指纹、被错误地去重成同一个任务
      { type: 'work-id', value: target.aweme_id }
    )
    return true
  }

  /**
   * @param e 事件对象
   * @returns 处理结果
   */
  async bilibili (e: CommandEvent): Promise<boolean> {
    if (!isVideoToolEnabled(Config.app)) return false
    return await this.dispatchLinks(e, e.msg || '')
  }

  async _bilibili (e: CommandEvent, options: ParseOptions = {}): Promise<ParseAttempt<unknown>> {
    const firstMessage = Array.isArray(e.message) ? e.message[0] : e.message
    const messageFallback = typeof firstMessage === 'string'
      ? firstMessage
      : typeof firstMessage?.data === 'string' ? firstMessage.data : ''
    const link = firstPlatformLink('bilibili', e.msg || messageFallback)
    if (!link) return parseUnresolved(`消息里抽不出B站链接、BV号或av号: ${e.msg}`)
    // 裸 BV/av 号补成长链再交给 getBilibiliID，它只认 URL。
    const url = /^https?:\/\//i.test(link) ? link : `https://www.bilibili.com/video/${link}`

    // 计时从 getBilibiliID 之前开始：短链还原的网络往返也是用户等的那段时间。
    const startedAt = Date.now()
    const idAttempt = await getBilibiliID(url)
    if (isParseUnresolved(idAttempt)) return idAttempt
    const iddata = idAttempt.value
    const bilibili = new Bilibili(e, iddata, { forceBurnDanmaku: options.forceBurnDanmaku ?? false })
    const result = await bilibili.parse(iddata, options.context)
    // 没解析出内容就不记统计、也不留选集：那两件事都是「这次真解析出了一个作品」的后果
    if (isParseUnresolved(result)) return result
    if (result.value instanceof EpisodeSession) {
      bilibiliEpisodeOrigins.set(result.value, iddata)
      return this.offerEpisodeSession(result.value)
    }
    await recordParseStatistics(e, 'bilibili', { workType: bilibili.workType, durationMs: Date.now() - startedAt })
    return result
  }

  /**
   * 首解析只发了选集海报：登记会话，统计留给真正选中的那一集。
   * @param session 平台处理器交回的选集会话
   * @returns 交给协调器转给每个调用者的待选集
   */
  private offerEpisodeSession (session: EpisodeSession): ParseAttempt<PendingSelectionOffer> {
    const offer = new PendingSelectionOffer(EPISODE_SELECTION_TTL_SECONDS, { platform: 'episode', session })
    this.registerPendingSelection(offer)
    return parseSucceeded(offer)
  }

  /**
   * @param e 事件对象
   * @returns 处理结果
   */
  async kuaishou (e: CommandEvent): Promise<boolean> {
    if (!isVideoToolEnabled(Config.app)) return false
    return await this.dispatchLinks(e, e.msg || '')
  }

  async _kuaishou (e: CommandEvent): Promise<ParseAttempt<unknown>> {
    const url = firstPlatformLink('kuaishou', e.msg)
    if (!url) return parseUnresolved(`消息里抽不出快手链接: ${e.msg}`)
    // 计时从 GetKuaishouID 之前开始：短链还原的网络往返也是用户等的那段时间。
    const startedAt = Date.now()
    const idAttempt = await GetKuaishouID(url)
    if (isParseUnresolved(idAttempt)) return idAttempt
    const Iddata = idAttempt.value
    const WorkData = await new KuaishouData(Iddata.type).GetData({ photoId: Iddata.photoId || Iddata.id })
    const kuaishou = new KuaiShou(e, Iddata)
    // GetData 的公共签名保守返回 unknown，parse 内部本就按可选字段读取该响应。
    const result = await kuaishou.parse(WorkData as Parameters<InstanceType<typeof KuaiShou>['parse']>[0])
    if (isParseUnresolved(result)) return result
    await recordParseStatistics(e, 'kuaishou', { workType: kuaishou.workType, durationMs: Date.now() - startedAt })
    return parseSucceeded()
  }

  /**
   * @param e 事件对象
   * @returns 处理结果
   */
  async xiaohongshu (e: CommandEvent): Promise<boolean> {
    if (!isVideoToolEnabled(Config.app)) return false
    return await this.dispatchLinks(e, e.msg || '')
  }

  async _xiaohongshu (e: CommandEvent, options: ParseOptions = {}): Promise<ParseAttempt<unknown>> {
    const url = firstPlatformLink('xiaohongshu', e.msg)
    if (!url) return parseUnresolved(`消息里抽不出小红书链接: ${e.msg}`)

    // 计时从 getXiaohongshuID 之前开始：短链还原的网络往返也是用户等的那段时间。
    const startedAt = Date.now()
    const iddata = await getXiaohongshuID(url)
    if (isParseUnresolved(iddata)) return iddata
    const xiaohongshu = new Xiaohongshu(e, iddata.value)
    const result = await xiaohongshu.parse(iddata.value, options.context)
    if (isParseUnresolved(result)) return result
    await recordParseStatistics(e, 'xiaohongshu', { workType: xiaohongshu.workType, durationMs: Date.now() - startedAt })
    return parseSucceeded()
  }

  /**
   * 处理BGM音频上传功能
   * @param e 事件对象
   * @returns 处理结果
   */
  async uploadRecord (e: CommandEvent): Promise<boolean> {
    try {
      const musicId = e.msg.match(/BGM(\d+)/)?.[1]
      if (!musicId) {
        await e.reply!('未找到有效的音乐ID')
        return false
      }

      const removeCache = Boolean(Config.app.removeCache)
      return await withMediaTaskScope({ removeCache }, async () => {
        const data = await douyinFetcher.fetchMusicInfo({
          music_id: musicId
        }, buildAmagiRequestConfig())

        if (!isDouyinMusicData(data)) {
          await e.reply!('获取音乐数据失败，可能是音乐ID错误或网络问题')
          return false
        }

        const { title, play_url } = data.data.music_info
        const music_url = play_url.uri
        const musicInfo = `《${title}》\n${music_url}`

        await e.reply!(`正在上传: ${musicInfo}`)
        // UploadRecord 对 bot 的要求比通用消息事件更窄，运行时仍是同一个宿主事件对象。
        const uploadEvent = e as Parameters<typeof UploadRecord>[0]
        await e.reply!(await UploadRecord(uploadEvent, music_url, 0, !Config.douyin.sendHDrecord))
        return true
      })
    } catch (error) {
      if (getErrorCode(error) === 'HOT_RELOAD_ADMISSION_CLOSED') return false
      kkkLogger.error('上传音乐记录时发生错误:', error)
      await e.reply!('处理音乐时发生错误，请稍后重试')
      return false
    }
  }

  /**
   * 处理B站番剧选集功能
   * @param e 用户发「第N集」的那条事件
   * @param stored 解析番剧时存下的完整 ID 数据
   * @param episode 真实集号（1 起）
   * @param forceBurnDanmaku 首解析带进会话的强制烧弹幕标记
   * @returns 处理结果
   */
  private async selectBilibiliEpisode (e: CommandEvent, stored: BilibiliIdData, episode: number, forceBurnDanmaku: boolean): Promise<boolean> {
    const value = String(episode)
    const iddata: BilibiliIdData = { ...stored, Episode: value }
    // parse 向上抛，这里必须兜住，否则异常漏进宿主派发层——既拿不到错误卡片，也绕过本插件的日志上下文采集；走协调器还顺带拿到并发队列、去重和表情回应。
    return await this.runCoordinatedParse(
      e,
      'bilibili',
      'B站番剧选集解析',
      async (event, context) => {
        const startedAt = Date.now()
        const bilibili = new Bilibili(event, iddata, { forceBurnDanmaku })
        const result = await bilibili.parse(iddata, context)
        if (isParseUnresolved(result)) return result
        await recordParseStatistics(event, 'bilibili', { workType: bilibili.workType, durationMs: Date.now() - startedAt })
        return parseSucceeded()
      },
      // 指纹目标必须显式给：用户发的是「第3集」，从 e.msg 反推只能拿到集号，不同番剧的同一集号会撞成同一个任务、其中一个会拿到另一个的结果
      createBilibiliEpisodeTarget(stored, value)
    )
  }

  /**
   * 录一段直播并上传。
   *
   * 平台判定必须在进协调器**之前**做完：`runCoordinatedParse` 的平台参数会进指纹、
   * 进媒体度量、进错误卡片，猜错等于把 B站 的失败记到抖音账上。判定复用
   * `extractSupportedLinks` —— 和链接派发同一份注册表、只看平台开关（总开关不管显式命令），所以
   * 「链接不是这两家的」和「这个平台的解析被关掉了」在这里是同一个结论：不录。
   */
  async recordLive (e: CommandEvent): Promise<boolean> {
    const text = e.msg || ''
    const link = extractSupportedLinks(text).find(item => /^https?:\/\//i.test(item.link))
    if (link === undefined) {
      await e.reply!(/https?:\/\//i.test(text)
        ? '只能录抖音和B站的直播间，且对应平台的解析开关要开着'
        : '要在 #kkk录直播 后面带上抖音或B站的直播间链接')
      return true
    }

    if (link.platform !== 'douyin' && link.platform !== 'bilibili') {
      await e.reply!('只能录抖音和B站的直播间，且对应平台的解析开关要开着')
      return true
    }
    const platform: LiveRecordPlatform = link.platform
    const url = link.link

    // 指纹目标必须显式给：默认那条会从 e.msg 里抽出这条 URL，于是「录直播」和「普通解析同一个直播间」算出完全一样的指纹 —— 后发的那个被去重掉、直接拿走前一个的结果，用户发了录制命令却收到一张直播卡片。
    return await this.runCoordinatedParse(
      e,
      platform,
      platform === 'douyin' ? '抖音直播录制' : 'B站直播录制',
      async event => {
        // 录制成败不能当派发返回值：这里已经回过话了，而返回 false 在宿主那边是「本插件不认这条消息、继续往后派」，同一条命令会被后面的插件再答一次；但它得进表情，`recordLiveRoom` 返回 false 就是「一个字节都没发出去」。
        const recorded = await recordLiveRoom(event, platform, url)
        if (!recorded) return parseUnresolved(`直播录制没有产出文件: ${url}`)
        return parseSucceeded()
      },
      { type: 'work-id', value: `live-record|${platform}|${url}` }
    )
  }
}
