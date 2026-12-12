import { randomBytes } from 'node:crypto'
import { registerDisposer } from '@/module/hot-reload/index'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { wasMessageSent } from '@/module/utils/primitives/send-result'
import { LOGIN_RECALL_DEADLINE_MS } from './login-session'

/** 选集会话有效期（秒），番剧与合集共用；消息正文里的「N 秒内有效」也读它 */
export const EPISODE_SELECTION_TTL_SECONDS = 120
/** 选集超时提醒默认文案，对齐上游 */
export const EPISODE_SELECTION_TIMEOUT_TEXT = '本次选集已超时，请重新发送原链接'
/** 每页集数，海报与按钮共用同一套页码 */
export const EPISODE_SELECTION_PAGE_SIZE = 15
/** QQBot 每行 5 个：15 集一页 = 输入行 + 3 行集号 + 翻页行，正好顶到 5 行上限 */
const BUTTONS_PER_ROW = 5
/** 每个会话最多缓存几页海报，长番剧来回翻页不把截图全留在内存里 */
const MAX_CACHED_POSTERS = 3
/** 会话表上限，满了按插入序删最旧的 */
const MAX_SESSIONS = 500

/** 集号或页码里的 N：阿拉伯数字最多 4 位，或中文数字 */
const NUMBER_PART = '([0-9]{1,4}|[零一二三四五六七八九十百千]+)'
/** 整条锚定：「第N集」或「N」「N集」，可带 `#`；「我想看第三集」这类句中写法不认（防误触） */
const EPISODE_PATTERNS = [
  new RegExp(`^#?第\\s*${NUMBER_PART}\\s*集$`),
  new RegExp(`^#?${NUMBER_PART}\\s*集?$`)
]
const PAGE_PATTERN = new RegExp(`^#?(?:第\\s*)?${NUMBER_PART}\\s*页$`)
/** 按钮数据 `#kkk选集 <8 位 token> <动作?>`；跨行不认 */
const BUTTON_COMMAND = /^#kkk选集\s+([A-Za-z0-9_-]{8})(?:\s+(.+?))?\s*$/

/** 一集；`target` 是 ep_id（B站）或 aweme_id（抖音合集），`label` 是普通合集那集的标题 */
export interface EpisodeEntry {
  episode: number
  target: string
  label?: string
}

export type EpisodeSelectionMode = 'text' | 'button'
export type EpisodeSelectionPlatform = 'bilibili' | 'douyin-mix'
export type EpisodePageAction = { type: 'prev' } | { type: 'next' } | { type: 'page', page: number }
export type EpisodeButtonAction = { type: 'page', page: number } | { type: 'episode', episode: number }

/** QQBot-Plugin `makeButton` 认的字段：`callback` 是回调数据，`input` 只填输入框 */
export interface EpisodeButton {
  text: string
  callback?: string
  input?: string
  send?: boolean
  /** QQBot-Plugin `adapter/build.js:189-198` 转成 `type 0 + specify_user_ids` 并剥掉 `${self_id}${sep}` 前缀，所以直接放事件里的 `user_id` 原值 */
  permission?: string[]
}

/** 会话里用到的事件字段；loader 补丁在 checkLimit 时调，`isGroup` 还没挂，只能看 `group_id` */
interface ScopeEvent {
  self_id?: unknown
  group_id?: unknown
  user_id?: unknown
}

/** 平台事件类型要补上的三个 id，满足 {@link episodeSelectionScope} / {@link episodeSelectionOwner}；QQBot-Plugin 给字符串、ICQQ 给数字 */
export type EpisodeSelectionEventIds = Partial<Record<'self_id' | 'group_id' | 'user_id', string | number>>

export interface CreateEpisodeSessionOptions {
  scope: string
  platform: EpisodeSelectionPlatform
  title: string
  mode: EpisodeSelectionMode
  /** 发起人，取自 {@link episodeSelectionOwner}；`undefined` 表示不限制（同上游 `!session.ownerId`）。故意必填：生产方漏传在编译期报错，而不是静默变成谁都能选 */
  ownerId: string | undefined
  /** 选中那集要不要强制烧弹幕，沿用首解析的标记；必填的理由同 `ownerId` */
  forceBurnDanmaku: boolean
  /** 接口给的计划或已更新总集数，比列出的多时提示文字写明「已列出」 */
  totalEpisodes?: number
  /** 展示顺序（最新在前） */
  episodes: EpisodeEntry[]
  /** 渲染某一页海报；返回 `false`（截图失败）不入缓存 */
  renderPage: (page: number) => Promise<unknown[] | false>
  /** 把海报、提示文字与按钮拼成一条回复；按钮用 {@link buildEpisodeKeyboardRows} 生成 */
  compose: (poster: unknown[], page: number, session: EpisodeSession) => unknown[]
  /** 定时到期时的提醒回调，手动结束、容量驱逐与热重载清表不触发 */
  onTimeout?: (session: EpisodeSession) => Promise<void> | void
  /** 测试注入用的当前时间 */
  now?: number
}

/**
 * 一次番剧 / 合集选集会话。
 *
 * 用 class 而不是对象字面量：平台层把它塞进 `ParseAttempt` 的 value，以 unknown 走一圈后
 * apps 层要靠 `instanceof` 认回来。只有发起人能翻页和选集（{@link isEpisodeSelectionOwner}），
 * 可变状态仍挂在会话上而不是宿主槽上：按钮可能点在槽已换走的旧会话上，翻页状态得跟着 token 走。
 */
export class EpisodeSession {
  page = 1
  lastMessage: { ids: string[], sentAt: number } = { ids: [], sentAt: 0 }
  busy = false
  ended = false
  /** 已渲染的海报，键是页码；Map 的插入序就是淘汰序 */
  readonly posters = new Map<number, unknown[]>()

  constructor (
    readonly token: string,
    readonly scope: string,
    readonly platform: EpisodeSelectionPlatform,
    readonly title: string,
    readonly episodes: readonly EpisodeEntry[],
    readonly mode: EpisodeSelectionMode,
    readonly ownerId: string | undefined,
    readonly forceBurnDanmaku: boolean,
    readonly totalEpisodes: number | undefined,
    public expiresAt: number,
    private readonly renderPage: CreateEpisodeSessionOptions['renderPage'],
    private readonly compose: CreateEpisodeSessionOptions['compose'],
    readonly onTimeout?: CreateEpisodeSessionOptions['onTimeout']
  ) {}

  /**
   * 生成某一页的整条回复，海报按页缓存。
   * @param page 绝对页码，调用方先用 {@link getEpisodePage} 判过越界
   * @returns 可以直接交给 `e.reply` 的消息数组；截图失败时只有文字与按钮
   */
  async buildReply (page: number): Promise<unknown[]> {
    let poster = this.posters.get(page)
    if (!poster) {
      const rendered = await this.renderPage(page)
      // 结束后不再入缓存：endEpisodeSession 已清过一次，再写就要等会话被回收才释放
      if (rendered && !this.ended) {
        this.posters.set(page, rendered)
        while (this.posters.size > MAX_CACHED_POSTERS) {
          const oldest = this.posters.keys().next().value
          if (oldest === undefined) break
          this.posters.delete(oldest)
        }
      }
      poster = rendered || []
    }
    return this.compose(poster, page, this)
  }

  /**
   * 记下刚发出的那张选集消息，下次翻页撤回它。
   * @param ids 消息 id，取自 `getSentMessageIds`
   * @param sentAt 发送前取的时间戳，撤回决策线从这里算
   */
  recordMessage (ids: string[], sentAt: number): void {
    this.lastMessage = { ids, sentAt: ids.length > 0 ? sentAt : 0 }
  }
}

const sessions = new Map<string, EpisodeSession>()
/** 到表里最早的过期时刻跑一次清扫；表非空时有且只有一个，表空即撤 */
let sweepTimer: ReturnType<typeof setTimeout> | undefined
// Node 的 ESM 缓存不驱逐旧代模块实例，不清的话旧代会话连同海报 Buffer 永远不释放
registerDisposer('episodeSelection:sessions', () => {
  sessions.clear()
  clearTimeout(sweepTimer)
  sweepTimer = undefined
})

/**
 * 中文数字转阿拉伯数字（只用到千位以内的集号与页码）。
 * @param chineseNumber 如「十二」「一百零五」
 * @returns 换算结果；认不出的字按 0 处理
 */
export const chineseToArabic = (chineseNumber: string): number => {
  const numbers: Record<string, number> = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 }
  let result = 0
  let temp = 0
  let unit = 1
  for (let i = chineseNumber.length - 1; i >= 0; i--) {
    const char = chineseNumber[i]
    if (!char) continue
    if (char in units) {
      unit = units[char] ?? 1
      if (unit >= 10000) {
        result += temp * unit
        temp = 0
      }
    } else if (char in numbers) {
      temp += (numbers[char] ?? 0) * (unit > 1 ? unit : 1)
      unit = 1
    }
  }
  // 打头的单位前面没有数字（「十二」「十」），口语省掉的是「一」，补回一个单位值
  if (unit > 1) temp += unit
  return result + temp
}

const toPositiveInteger = (raw: string): number | null => {
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : chineseToArabic(raw)
  return Number.isInteger(value) && value > 0 ? value : null
}

/**
 * 从整条文字里认集号。
 * @param text 用户消息
 * @returns 集号（从 1 起）；不是整条的集号写法返回 null
 */
export const parseEpisodeNumber = (text: string): number | null => {
  const normalized = text.trim()
  for (const pattern of EPISODE_PATTERNS) {
    const raw = pattern.exec(normalized)?.[1]
    if (raw) return toPositiveInteger(raw)
  }
  return null
}

/**
 * 认文字翻页：「上一页」「下一页」「第N页」「N页」「page:N」。单独的「N」仍是集号。
 * @param text 用户消息
 * @returns 翻页动作；认不出返回 null
 */
export const parseEpisodePageAction = (text: string): EpisodePageAction | null => {
  const normalized = text.trim()
  if (/^#?(?:上一页|上页)$/.test(normalized)) return { type: 'prev' }
  if (/^#?(?:下一页|下页)$/.test(normalized)) return { type: 'next' }
  const raw = /^page:\s*([0-9]{1,4})$/.exec(normalized)?.[1] ?? PAGE_PATTERN.exec(normalized)?.[1]
  if (!raw) return null
  const page = toPositiveInteger(raw)
  return page === null ? null : { type: 'page', page }
}

/**
 * 认按钮数据 `#kkk选集 <token> <动作>`。
 * @param text 消息原文（回调合成的消息正文就是按钮数据原文）
 * @returns 不是这个前缀返回 null；`action` 为 undefined 表示没带动作，为 null 表示动作格式不对
 */
export const parseEpisodeButtonCommand = (
  text: string
): { token: string, action: EpisodeButtonAction | null | undefined } | null => {
  const match = BUTTON_COMMAND.exec(text.trim())
  const token = match?.[1]
  if (!token) return null
  const rawAction = match[2]
  if (rawAction === undefined) return { token, action: undefined }
  const pageRaw = /^page:\s*([0-9]{1,4})$/.exec(rawAction)?.[1]
  if (pageRaw !== undefined) {
    const page = Number(pageRaw)
    return { token, action: page > 0 ? { type: 'page', page } : null }
  }
  const episode = parseEpisodeNumber(rawAction)
  return { token, action: episode === null ? null : { type: 'episode', episode } }
}

/**
 * 会话作用域：群里按群、私聊按人。建会话、按钮核 scope、冷却豁免三处都走它，口径不会分叉。
 * @param e 消息事件；只读 `self_id` / `group_id` / `user_id`
 * @returns `<self_id>:group:<group_id>` 或 `<self_id>:private:<user_id>`
 */
export const episodeSelectionScope = (e: ScopeEvent): string =>
  e.group_id
    ? `${String(e.self_id)}:group:${String(e.group_id)}`
    : `${String(e.self_id)}:private:${String(e.user_id)}`

/**
 * 选集发起人。建会话与比对都走它：QQBot-Plugin 的 `user_id` 是字符串、ICQQ 是数字，统一成字符串才能比。
 * @param e 消息事件；只读 `user_id`
 * @returns `user_id` 为 undefined / null / 空串时返回 undefined（会话不限制发起人）
 */
export const episodeSelectionOwner = (e: ScopeEvent): string | undefined =>
  e.user_id === undefined || e.user_id === null || e.user_id === '' ? undefined : String(e.user_id)

/**
 * 这条消息的发送者能不能操作会话。会话 `ownerId` 为 undefined（建会话时拿不到 `user_id`）时谁都放行，同上游 `!ownerId`。
 * @param session 会话
 * @param e 消息事件；只读 `user_id`
 * @returns 不限制发起人或发送者就是发起人时 true
 */
export const isEpisodeSelectionOwner = (session: EpisodeSession, e: ScopeEvent): boolean =>
  session.ownerId === undefined || session.ownerId === episodeSelectionOwner(e)

/**
 * 只在 QQBot 群挂按钮。私聊不挂（偏离上游）：私聊里的点击要认回发起人，只能靠「回调 operator_id = 私聊 openid」这个没实测的前提。
 * @param botadapter `Base#botadapter`
 * @param e 消息事件
 * @returns 选集模式
 */
export const resolveSelectionMode = (botadapter: string, e: { isGroup?: boolean }): EpisodeSelectionMode =>
  botadapter === 'QQBot' && e.isGroup === true ? 'button' : 'text'

const createToken = (): string => {
  for (;;) {
    const token = randomBytes(6).toString('base64url')
    if (!sessions.has(token)) return token
  }
}

/** 删过期会话并清它的海报；建会话、读会话时顺手调，此外 {@link scheduleSweep} 的定时器到点也调，没人再发消息也放得掉 */
const sweepExpiredSessions = (now: number): void => {
  for (const [token, session] of sessions) {
    if (session.expiresAt > now) continue
    sessions.delete(token)
    session.posters.clear()
    if (!session.ended) {
      session.ended = true
      if (session.onTimeout) {
        Promise.resolve().then(() => session.onTimeout?.(session)).catch(error => {
          kkkLogger.warn('[选集] 超时提醒发送失败:', error)
        })
      }
    }
  }
  scheduleSweep(now)
}

/** 按表里最早的过期时刻重挂清扫定时器，表空就撤；不能改成「已有定时器就不动」：换过真假时钟后旧句柄已失效，那样会永远不挂 */
const scheduleSweep = (now: number): void => {
  clearTimeout(sweepTimer)
  sweepTimer = undefined
  let earliest = Infinity
  for (const session of sessions.values()) earliest = Math.min(earliest, session.expiresAt)
  if (earliest === Infinity) return
  // 封顶一个 TTL：测试注入的 now 可能离真实时钟很远，超过 2^31-1 毫秒 Node 会改成 1 毫秒并告警
  const delay = Math.min(Math.max(earliest - now, 0), EPISODE_SELECTION_TTL_SECONDS * 1000)
  sweepTimer = setTimeout(() => sweepExpiredSessions(Date.now()), delay).unref()
}

/**
 * 建会话并登记进会话表；顺手清过期项，满了删最旧的。必须在发海报之前建：按钮数据里要带 token。
 * @param options 会话内容与渲染闭包
 * @returns 新会话
 */
export const createEpisodeSession = (options: CreateEpisodeSessionOptions): EpisodeSession => {
  const now = options.now ?? Date.now()
  sweepExpiredSessions(now)
  if (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.values().next().value
    // 被挤掉的会话可能还挂在某个文字槽上：不清海报就要陪槽多活 120 秒，不标 ended 在途的翻页渲染还会把海报写回去
    if (oldest) {
      oldest.ended = true
      sessions.delete(oldest.token)
      oldest.posters.clear()
    }
  }
  const session = new EpisodeSession(
    createToken(),
    options.scope,
    options.platform,
    options.title,
    options.episodes,
    options.mode,
    options.ownerId,
    options.forceBurnDanmaku,
    options.totalEpisodes,
    now + EPISODE_SELECTION_TTL_SECONDS * 1000,
    options.renderPage,
    options.compose,
    options.onTimeout
  )
  sessions.set(session.token, session)
  scheduleSweep(now)
  return session
}

/**
 * 读活会话，顺手清掉所有过期项（连同海报）。
 * @param token 按钮数据里的 token
 * @param scope 本条消息的 {@link episodeSelectionScope}
 * @param now 测试注入用的当前时间
 * @returns 未知、已结束、过期或 scope 不符都返回 undefined
 */
export const getEpisodeSession = (token: string, scope: string, now = Date.now()): EpisodeSession | undefined => {
  sweepExpiredSessions(now)
  const session = sessions.get(token)
  if (!session || session.ended || session.scope !== scope) return undefined
  return session
}

/**
 * 把会话有效期从现在起续满。
 * @param token 会话 token
 * @param scope 本条消息的 scope
 * @param now 测试注入用的当前时间
 * @returns 会话还活着才续并返回 true
 */
export const touchEpisodeSession = (token: string, scope: string, now = Date.now()): boolean => {
  const session = getEpisodeSession(token, scope, now)
  if (!session) return false
  session.expiresAt = now + EPISODE_SELECTION_TTL_SECONDS * 1000
  scheduleSweep(now)
  return true
}

/**
 * 发送选集超时提醒；有上次海报消息 ID 时优先引用回复，失败后去引用补发一次。
 * @param sendFn 发送消息的函数（如 `e.reply.bind(e)` 或 `io.send`）
 * @param session 已超时的选集会话
 * @param isGroup 是否群聊；群聊且有发起人时附 `@` 段，私聊不附
 * @param text 超时提示文本，默认对齐上游文案
 * @returns 发送完成
 */
export const notifyEpisodeSelectionTimeout = async (
  sendFn: (msg: unknown) => Promise<unknown>,
  session: Pick<EpisodeSession, 'lastMessage' | 'ownerId'>,
  isGroup: boolean,
  text = EPISODE_SELECTION_TIMEOUT_TEXT
): Promise<void> => {
  const body: unknown[] = isGroup && session.ownerId
    ? [{ type: 'at', qq: session.ownerId }, text]
    : [text]
  const replyId = session.lastMessage.ids[0]
  if (!replyId) {
    await sendFn(body)
    return
  }
  try {
    const res = await sendFn([{ type: 'reply', id: replyId }, ...body])
    if (wasMessageSent(res)) return
  } catch {
    // 引用原海报可能因撤回或协议限制失败，去引用补发一次
  }
  await sendFn(body)
}

/**
 * 原子结束会话：置 `ended`、删表项、清海报缓存。选中一集时先调它再解析，连点两个集号只认第一个。
 * @param token 会话 token
 * @param scope 本条消息的 scope
 * @param now 测试注入用的当前时间
 * @returns 本次调用真的结束了它才返回 true；第二次、或会话已失效返回 false
 */
export const endEpisodeSession = (token: string, scope: string, now = Date.now()): boolean => {
  const session = getEpisodeSession(token, scope, now)
  if (!session) return false
  session.ended = true
  sessions.delete(token)
  session.posters.clear()
  scheduleSweep(now)
  return true
}

const firstText = (message: unknown): string | undefined => {
  if (!Array.isArray(message)) return undefined
  for (const segment of message) {
    if (typeof segment === 'object' && segment !== null && 'type' in segment && segment.type === 'text' && 'text' in segment) {
      return typeof segment.text === 'string' ? segment.text : undefined
    }
  }
  return undefined
}

/**
 * host-loader-patch 专用：这条群消息是不是点在活会话上的选集按钮，是就免掉 singleCD。
 * 读 `raw_message` 而不是 `e.msg`：checkLimit 跑在 dealEvent 之前，`msg` 还没挂上。
 * @param event 宿主原始事件
 * @returns 群消息、`#kkk选集 <token>` 前缀、token 在同 scope 里活着，三者都满足才 true
 */
export const isEpisodeSelectionCooldownExempt = (event: unknown): boolean => {
  if (typeof event !== 'object' || event === null) return false
  const e = event as ScopeEvent & { raw_message?: unknown, message?: unknown }
  if (!e.group_id) return false
  const text = typeof e.raw_message === 'string' ? e.raw_message : firstText(e.message)
  const command = text === undefined ? null : parseEpisodeButtonCommand(text)
  return command !== null && getEpisodeSession(command.token, episodeSelectionScope(e)) !== undefined
}

/**
 * 取某一页的集。
 * @param episodes 展示顺序的剧集
 * @param page 绝对页码
 * @param pageSize 每页集数
 * @returns 越界返回 null；首尾集号按展示顺序取（最新在前时首页是 45–31），不取 min/max
 */
export const getEpisodePage = (episodes: readonly EpisodeEntry[], page: number, pageSize = EPISODE_SELECTION_PAGE_SIZE) => {
  const pageCount = Math.ceil(episodes.length / pageSize)
  if (!Number.isInteger(page) || page < 1 || page > pageCount) return null
  const items = episodes.slice((page - 1) * pageSize, page * pageSize)
  const first = items[0]
  const last = items[items.length - 1]
  if (!first || !last) return null
  return { page, pageCount, items, firstEpisode: first.episode, lastEpisode: last.episode }
}

/**
 * 生成 QQBot 键盘行（纯对象，交给 `Base#mkbutton` 时每个子数组是一行）。
 * 翻页按钮带绝对页码：旧消息上的按钮点下去也不会相对错位。
 * 每个按钮都带原生 `permission`（同上游），旁人在客户端就点不动；只在 button 模式加，button 只出现在 QQBot 群，QQ 私聊加了反而点不动。
 * @param session 会话
 * @param page 当前页
 * @returns 越界返回空数组
 */
export const buildEpisodeKeyboardRows = (session: EpisodeSession, page: number): EpisodeButton[][] => {
  const data = getEpisodePage(session.episodes, page)
  if (!data) return []
  const command = `#kkk选集 ${session.token}`
  const permission = session.mode === 'button' && session.ownerId !== undefined ? { permission: [session.ownerId] } : {}
  const rows: EpisodeButton[][] = []
  if (data.pageCount > 1) rows.push([{ text: '跳转到第x页', input: `${command} page:`, send: false, ...permission }])
  for (let index = 0; index < data.items.length; index += BUTTONS_PER_ROW) {
    rows.push(data.items.slice(index, index + BUTTONS_PER_ROW).map(item => ({
      text: String(item.episode),
      callback: `${command} ${item.episode}`,
      ...permission
    })))
  }
  const navigation: EpisodeButton[] = []
  if (data.page > 1) navigation.push({ text: '上一页', callback: `${command} page:${data.page - 1}`, ...permission })
  if (data.page < data.pageCount) navigation.push({ text: '下一页', callback: `${command} page:${data.page + 1}`, ...permission })
  if (navigation.length > 0) rows.push(navigation)
  return rows
}

/**
 * 海报下方的提示文字。按钮模式也提示能直接发集数：适配器有三条路会把按钮整组丢掉。
 * @param session 会话
 * @param page 当前页
 * @returns 越界返回空串
 */
export const buildEpisodeSelectionText = (session: EpisodeSession, page: number): string => {
  const data = getEpisodePage(session.episodes, page)
  if (!data) return ''
  const range = data.firstEpisode === data.lastEpisode
    ? `第 ${data.firstEpisode} 集`
    : `第 ${data.firstEpisode}–${data.lastEpisode} 集`
  const paging = data.pageCount > 1 ? '，发送 上一页 / 下一页 / 第?页 翻页' : ''
  // scope 格式由本文件的 episodeSelectionScope 自持，私聊只有本人，不必提示
  const ownerOnly = session.ownerId !== undefined && session.scope.includes(':group:') ? '，仅发起人可操作' : ''
  const validity = `（${EPISODE_SELECTION_TTL_SECONDS} 秒内有效${ownerOnly}）`
  const hint = session.mode === 'button'
    ? `点击下方按钮选集，也可以直接发送 第?集${validity}`
    : `发送 第?集 选集${paging}${validity}`
  const count = session.totalEpisodes !== undefined && session.totalEpisodes > session.episodes.length
    ? `（共 ${session.totalEpisodes} 集，已列出 ${session.episodes.length} 集）`
    : `（共 ${session.episodes.length} 集）`
  return `《${session.title}》\n${range}${count}· 第 ${data.page}/${data.pageCount} 页\n${hint}`
}

/**
 * 上一张选集海报还能不能撤回；决策线与扫码登录同一条（平台 120 秒窗口留 10 秒余量）。
 * @param sentAt 发送时间戳，0 表示没记到消息
 * @param now 测试注入用的当前时间
 * @returns `0 <= now - sentAt <= 110 秒` 才 true
 */
export const canRecallSelectionMessage = (sentAt: number, now = Date.now()): boolean => {
  if (sentAt <= 0) return false
  const age = now - sentAt
  return age >= 0 && age <= LOGIN_RECALL_DEADLINE_MS
}
