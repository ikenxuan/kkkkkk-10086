/**
 * 给 `@types/trss-yunzai`（实为 `@kaguyajs/trss-yunzai-types`）补上它没声明、但宿主真的会挂的字段。
 *
 * 增补而不是改包：包是依赖，升级会被覆盖；这里用 TS 的模块增补（interface 与 class 声明合并），
 * 包升级后如果自己补上了某一条，把那一条删掉即可，不会静默失效。
 *
 * 只补「包里完全没有」的键。**放宽已有键得不到**：interface 合并要求同名属性类型逐字一致，
 * 换个类型会直接报 TS2717，所以 `Client['adapter']`（Miao-Yunzai 是字符串）和
 * `Client['config']`（QQBot 的 markdown 开关）那两处只能在 `@/types/message` 的 `MessageBot`
 * 里用 `Omit` 覆盖，见那边的注释。
 *
 * 同理，看着像缺的 `stat.start_time` 也不补：包里通过 icqq 的 `Client` 基类已经声明成
 * 必填的 `number`（icqq.d.ts 里 `get stat(): { start_time: number, ... }`），
 * 补了反而会因为「访问器被实例属性覆盖」而报 TS2610。
 */
declare module 'trss-yunzai' {
  interface Client {
    /**
     * 适配器挂上来的 WebSocket 连接（TRSS-Yunzai d94cb7f8，plugins/adapter/OneBotv11.js:976 `ws: ws`）。
     *
     * 本插件靠它判「通信方式」那一格是 webSocketServer 还是 webSocketClient
     * （`ws` 包只在主动外连的客户端实例上写 `url`，服务端 accept 出来的连接没有，实测确认）。
     */
    ws?: unknown
    /**
     * 协议端 SDK 实例。
     *
     * 有的适配器不把 socket 挂在 bot 上，而是留在自己封装的 SDK 里：QQBot-Plugin 用的
     * @windtrace/qq-group-bot 由 SessionManager 写 `sdk.ws`，`Bot[uin].ws` 从头到尾没被赋值过。
     * 只用于判「通信方式」，所以按 unknown 收，由 `getAdapterInfo` 自己做鸭子类型判定。
     */
    sdk?: unknown
    /**
     * 机器人自身账号。
     *
     * 宿主 plugins/adapter/Satori.js:465 读的就是 `data.bot.self_id`；
     * 而 OneBotv11 的 bot 对象上只有 `uin` getter（TRSS-Yunzai d94cb7f8，plugins/adapter/OneBotv11.js:1003-1005），
     * 所以取值点一律写成 `self_id || uin` 的兜底链，两边都得声明。
     */
    self_id?: string | number
    /**
     * 直接调协议端接口。
     *
     * 宿主 TRSS-Yunzai d94cb7f8 的 plugins/adapter/OneBotv11.js:977 `sendApi: this.sendApi.bind(this, data, ws)`，
     * ComWeChat 同理。表情回应和取引用消息在没有专用方法时靠它兜底。
     */
    sendApi?: (action: string, params: Record<string, unknown>) => Promise<unknown>
    /**
     * 设置表情回应。
     *
     * 出处未定位：本机宿主树（lib/ 与 plugins/adapter/）里一处都没有，是协议端插件
     * （ICQQ / Lagrange 那侧）加的。`emoji-reaction.ts` 因此只做 `typeof === 'function'`
     * 的鸭子类型判定，判不到就退回 `sendApi`。
     */
    setMsgReaction?: (
      contact: unknown,
      messageId: string | number,
      emojiId: string | number,
      isSet: boolean
    ) => Promise<unknown>
    /**
     * 撤回消息。两个 login 流程用它把过期的二维码收掉。
     *
     * 出处未定位：本机宿主树里 OneBotv11 的 bot 对象上没有（TRSS-Yunzai d94cb7f8，plugins/adapter/OneBotv11.js:974
     * 起那个字面量里只有 pickFriend / pickGroup 这类方法，撤回挂在它们的返回值上），
     * icqq 的 `Client` 上也只有 `deleteMsg`。所以取值点一路写成可选链，取不到就跳过撤回。
     */
    recallMsg?: (event: unknown, id: unknown) => Promise<unknown>
  }

  interface CustomEvent {
    /**
     * 消息序号。宿主 plugins/adapter/Milky.js:508 的 makeMessage 就是拿它算 `message_id` 的
     * （`data.message_id = String(data.message_seq)`），Milky 的群表情回应接口要的也是它。
     */
    message_seq?: string | number
    /**
     * 会话对象。Karin 的概念，宿主 plugins/adapter/ 里一处都没有；
     * `emoji-reaction.ts` 把它排在 `group` / `friend` 之前只是为了在 Karin 形状上也取得到，
     * 取到什么原样传给 `setMsgReaction`，本仓不碰它的成员。
     */
    contact?: unknown
    /**
     * 是否私聊的下划线写法。出处未定位：宿主注入的是 `isPrivate`，这个键一处都没有，
     * 是某些协议端上报里带的。取值点（`setEmojiReaction`）与 `isPrivate` 并列做或判断。
     */
    is_private?: boolean
  }
}

declare global {
  /**
   * 宿主渲染器基类的静态模板缓存（宿主 lib/renderer/loader.js:8 `global.Renderer = Renderer`，
   * 字段见 lib/renderer/Renderer.js:26-27、:70-111）。两张表都按传给 `readTpl` 的 `tplFile` 原串做键；
   * watcher 是 chokidar 实例，只在 change 时清 `html`，宿主从不 close。
   * 按可选收：旧宿主或别的插件替换了这个全局时形状可能不同。
   */
  var Renderer: {
    html?: Record<string, unknown>
    watcher?: Record<string, { close?: () => unknown } | undefined>
  } | undefined
}

export {}
