import type { Readable } from 'node:stream'
import type { Adapter, Client, CustomEvent, icqq, MessageEvent as HostMessageEvent } from 'trss-yunzai'

export type MessageId = string | number
export type EmojiId = string | number
export type MessageMedia = string | Buffer | Readable
export type MessageSegment = string | MessageElement
export type MessageContent = MessageSegment | MessageSegment[]
/**
 * icqq 侧的消息段数组，`Group.getChatHistory()` 取回的历史消息就长这样。
 *
 * 单独留一个别名而不是并进 {@link MessageSegment}：那个联合是本仓解析器按「可能是单个对象」
 * 用的，掺进 icqq 的判别联合会让 `msg.type === 'text'` 之后取不到 `data`。
 */
export type HostMessageSegments = icqq.MessageElem[]

export interface MessageElementData {
  text?: string
  data?: string | MessageElementData
  file?: MessageMedia
  url?: MessageMedia
  fid?: string
  message?: MessageContent
  [key: string]: unknown
}

export interface MessageElement {
  type?: string
  id?: MessageId
  message_id?: MessageId
  user_id?: MessageId
  qq?: MessageId | 'all'
  text?: string
  file?: MessageMedia
  url?: MessageMedia
  fid?: string
  name?: string
  width?: number | string
  height?: number | string
  data?: string | MessageElementData
  message?: MessageContent
  [key: string]: unknown
}

/**
 * 适配器实例。
 *
 * 字段定义整个取自包的 `Adapter`：`id` 是平台（如 `"QQ"`），`name` 是协议标准名
 * （如 `"OneBotv11"`）。Karin 那批 `protocol` / `standard` / `communication` 键由包自带的
 * `[k: string]: any` 覆盖 —— `getAdapterInfo` 本来就是拿 `asRecord` 动态扫这些键的
 * （并用 SECRET_KEY / looksLikeAddress 把凭据和地址剔掉），不需要在这里逐个列。
 */
export type BotAdapterInfo = Adapter

/**
 * 协议端上报的版本信息。
 *
 * `app_name` / `app_full_name` / `app_version` 来自 OneBot 协议端而非宿主，
 * 由包声明的 `[k: string]: string | undefined` 索引签名覆盖，不必另写一份。
 */
export type BotVersionInfo = Client['version']

/**
 * 事件上的 bot 实例。
 *
 * 除下面两个键外全部取自包的 `Client`；`ws` / `sdk` / `self_id` / `sendApi` /
 * `setMsgReaction` 由 `@/types/trss-yunzai` 增补到 `Client` 上，所以这里也能拿到。
 *
 * 整体 `Partial` 是因为本仓有两条路径拿不到完整的 `Client`：定时推送按账号去
 * `Bot[botId]` 取（取不到就是 undefined），错误卡片又会用 `{ bot }` 这种只有一个键的
 * 对象去问适配器信息。包把 `Client` 的字段全声明成必填，是描述「在线的真 bot」，
 * 与这两条只读取值的路径不是同一回事。
 */
export type MessageBot = Partial<Omit<Client, 'adapter' | 'config'>> & {
  /**
   * Miao-Yunzai 的适配器是字符串（`ErrorHandler/adapter.ts` 的 `resolveBotAdapter` 里那三行按字符串比），
   * TRSS-Yunzai 的每个适配器则写 `adapter: this`（宿主 plugins/adapter/OneBotv11.js、
   * Satori.js、Milky.js、ComWeChat.js、GSUIDCore.js、OPQBot.js、stdin.js 实测，
   * 全宿主没有一处把它赋成字符串）。包只声明了后者。
   *
   * 放宽只能落在这里：TS 的 interface 合并要求同名属性类型逐字一致，
   * 在 `trss-yunzai.d.ts` 里把 `adapter` 改写成联合会直接报 TS2717。
   */
  adapter?: BotAdapterInfo | string
  /**
   * QQBot 的 markdown 开关，`Base.ts` 的 `mkbutton` 读它。
   *
   * 包里 `Client['config']` 是 icqq 的 `Required<Config>`（登录设备、签名服务器那一套），
   * 没有 `markdown` 这一层；理由同上，不能靠增补放宽，只能在这里覆盖。
   */
  config?: { markdown?: { type?: number } }
}

/**
 * 命令处理函数收到的事件。
 *
 * Yunzai 只有在 `rule[].reg` 匹配过 `e.msg` 之后才会派发到对应的 `fnc`，
 * 因此在处理函数内部 `msg` 必然已经是字符串。
 */
export type CommandEvent = MessageEvent & { msg: string }

/** 两支事件互斥的判别键，求交前必须摘掉，见 {@link HostEventFields} */
type HostDiscriminant = 'isGroup' | 'isPrivate'
type HostGroupFields = Omit<Extract<HostMessageEvent, { isGroup: true }>, HostDiscriminant>
type HostPrivateFields = Omit<Extract<HostMessageEvent, { isPrivate: true }>, HostDiscriminant>
/**
 * 私聊分支独有的字段。
 *
 * 两支重名的那批（`message_type`、`sub_type` 等）在各自分支里是互斥的字面量类型，
 * 留着求交会触发 TS 的「空交集归约」，把整个类型塌成 `never` —— 于是每个字段都变成
 * `never`，连 `e.reply()` 都报「不可调用」。所以重名的一律以群聊分支为准，这里只补差集。
 */
type HostPrivateOnlyFields = Omit<HostPrivateFields, keyof HostGroupFields>

/**
 * 宿主事件的字段全集。
 *
 * 包的 `MessageEvent` 是 `isGroup: true` / `isPrivate: true` 的可辨识联合，两支都把对方的
 * 判别键声明成 `never`，直接求交同样会塌成 `never`，所以先摘掉判别键再合并。
 *
 * `bot`、`message` 与 `reply` 另外覆盖，见 {@link MessageEvent}。
 */
type HostEventFields = Omit<HostGroupFields & HostPrivateOnlyFields, 'bot' | 'message' | 'reply'>

/**
 * `reply` 第二格（是否引用回复）。
 *
 * 包按宿主的真实签名声明成 `boolean`，但 `bilibili.ts:265` 与 `douyin/music-work.ts:85`
 * 传的是 `{ reply: true }` —— 那是上游 Karin 版本的选项对象，移植过来后落进了 `quote` 这一格。
 * 在 TRSS 上它是个真值，所以「引用回复」的效果碰巧还对。
 */
type HostReplyQuote = Parameters<CustomEvent['reply']>[1] | { reply?: boolean }
/** `reply` 第三格（at / 定时撤回），照包原样带过来 */
type HostReplyData = Parameters<CustomEvent['reply']>[2]

/**
 * 宿主派发给插件的消息事件。
 *
 * 字段定义来自包（`@types/trss-yunzai`）。整体 `Partial` 是因为本仓一贯按「部分构造」用它：
 * `Base` 的构造参数允许不给事件，错误卡片与推送路径也只拿得到事件的一部分。
 */
export interface MessageEvent extends Partial<HostEventFields> {
  /** 摘掉判别键后放回的普通布尔，本仓的取值点都只做真假判断，不靠它收窄类型 */
  isGroup?: boolean
  isPrivate?: boolean
  bot?: MessageBot
  /**
   * 消息段。
   *
   * 不用包的 `MessageElem[]`：那是 icqq 的形状，而本仓要吃所有 TRSS 适配器发上来的东西
   * （`supported-links.ts` 和 `Common.getReplyMessage` 都按「可能是单个对象」处理），
   * 上游 OneBot / Satori 的消息段并不实现 icqq 的那套判别联合。
   */
  message?: MessageContent
  /**
   * 回复消息。
   *
   * 消息体那一格放宽成 `unknown`，`quote` 见 {@link HostReplyQuote}，`data` 与返回值照包的声明。
   * 包按 icqq 的 `Sendable` 收消息体，本仓交给它的东西比那宽：`Render()` 失败时返回 `false`、
   * 转发消息是 `unknown[]`、语音段来自 `UploadRecord`。收窄到 `Sendable` 得先改这些调用点的运行时分支。
   */
  reply?: (message: unknown, quote?: HostReplyQuote, data?: HostReplyData) => ReturnType<CustomEvent['reply']>
  /**
   * Karin 形状的 camelCase 别名，宿主不注入（`lib/plugins/loader.js` 只注入 `logFnc` /
   * `logText` / `isPrivate` / `isGroup` / `isMaster`），包里也没有。
   *
   * 留着是因为 `src/` 里有两处把它们排在 snake_case 之后当兜底读
   * （`apps/tools.ts` 的 `getEventGroupId`、`apps/statistics.ts` 的 `createGroupNameResolver`），
   * 删掉等于改运行时分支。
   */
  groupId?: MessageId
  groupName?: string
}
