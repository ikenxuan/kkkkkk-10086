import type { AxiosRequestConfig } from 'axios'
import { bilibiliFetcher, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import { baseHeaders } from '@/module/utils/Network/index'
import Version from '@/module/utils/diagnostics/Version'
import { resolveBotAdapter } from '@/module/utils/ErrorHandler/adapter'
import { wrapFetcherWithErrorCard } from '@/module/utils/ErrorHandler/amagi-push-card'
import type { AmagiDependencies, AmagiFetchers, BaseEvent } from '@/module/utils/primitives/types'

/**
 * 上传文件选项
 * @typedef uploadFileOptions
 * @property [useGroupFile] 是否使用群文件上传
 * @property [message_id] 消息ID，如果有，则将使用该消息ID制作回复元素
 * @property [active] 是否为主动消息
 * @property [activeOption] 主动消息参数
 * @property activeOption.uin 机器人账号
 * @property activeOption.group_id 群号
 * @property [forceLocal] 是否强制下载到本地后发送
 */

/**
 * 文件名选项
 * @typedef title
 * @property [originTitle] 文件名：自定义
 * @property [timestampTitle] 文件名：tmp + 时间戳
 */

/**
 * 下载文件选项
 * @typedef downloadFileOptions
 * @property video_url 视频链接
 * @property title 文件名
 * @property [filetype] 下载文件类型，默认为'.mp4'
 * @property [headers] 自定义请求头，将使用该请求头下载文件
 * @property [isLiveStream] 是否为直播流
 * @property [liveStreamMaxSize] 直播流最大下载大小(字节)
 * @property [liveStreamMaxDurationMs] 直播流最长抓取时长(毫秒)
 */

/**
 * 文件信息
 * @typedef fileInfo
 * @property filepath 视频文件的绝对路径
 * @property totalBytes 视频文件大小
 * @property [originTitle] 文件名：自定义
 * @property [timestampTitle] 文件名：tmp + 时间戳
 */

/**
 * 下载文件配置选项
 * @typedef downLoadFileOptions
 * @property title 文件名
 * @property [headers] 用于下载文件的请求头
 * @property [isLiveStream] 是否为直播流
 * @property [liveStreamMaxSize] 直播流最大下载大小(字节)
 * @property [liveStreamMaxDurationMs] 直播流最长抓取时长(毫秒)
 * @default {}
 */

export class Base {
  /** 子类会在构造后重新赋值，故不可设为 readonly */
  e: BaseEvent | undefined
  /**
   * 当前正在处理的推送订阅。
   *
   * 定时推送没有事件对象，于是接口错误卡片既拿不到适配器信息、也拿不到目标群号
   * —— 卡片上只剩「哪个接口挂了」，看不出是哪个 bot 往哪个群推的时候挂的。
   * 这两样其实都在推送配置里（`group_id` 的元素形如 `群号:机器人账号`），
   * 但 `buildApiErrorImage` 是从 amagi 的 Proxy 里调的，那里只有 `event`，
   * 够不到订阅项。所以由 push 侧在进入每个订阅时写这里，Proxy 再读回去。
   *
   * 存原始的 `群号:机器人账号` 字符串数组而不是解析结果：两个平台的解析口径
   * 不一致（douyin 会丢掉缺 botId 的项，bilibili 保留成空串），在这里统一解析
   * 才不会把那点差异也一起带进错误卡片。
   */
  pushContext: { groupWithBot: string[] } | undefined
  /** 每个实例一份 `baseHeaders` 的拷贝，子类往里写本平台的 Referer/Cookie 不会串到别的平台 */
  headers: AxiosRequestConfig['headers']
  /**
   * 只暴露 bilibili / douyin 两个包过错误卡片的 fetcher：只有这两个平台的失败要出卡片，
   * 快手/小红书的调用点直接 import `utils/amagi/amagi-client` 的裸 fetcher，不经这里。
   */
  amagi: AmagiFetchers

  constructor (e?: BaseEvent, overrides: Partial<AmagiDependencies> = {}) {
    this.e = e
    this.headers = { ...baseHeaders }
    const bilibili = overrides.bilibiliFetcher ?? bilibiliFetcher
    const douyin = overrides.douyinFetcher ?? douyinFetcher

    // 捕获实例本身：错误卡包装的 Proxy handler 里 `this` 不是 Base 实例；只读构造参数 `e` 又会漏掉「子类构造后重新赋值 this.e」的情况（见 this.e 的注释），所以错误上报时以 self.e 为准、退回构造参数
    const self = this

    this.amagi = {
      bilibili: wrapFetcherWithErrorCard(bilibili, 'bilibili', self, e),
      douyin: wrapFetcherWithErrorCard(douyin, 'douyin', self, e)
    }
  }

  /**
   * @returns 返回适配器名称，如 'ICQQ', 'LagrangeCore', 'QQBot', 'OneBotv11' 等
   */
  get botadapter (): string {
    return resolveBotAdapter(this.e)
  }

  /**
   * @param forwardmsg - 转发消息内容
   * @returns 处理后的消息或null
   */
  resultMsg (forwardmsg: unknown): unknown {
    if (Version.BotName === 'Miao-Yunzai') {
      return this.botadapter === 'OneBotv11' ? null : forwardmsg
    }

    if (Version.BotName === 'TRSS-Yunzai') {
      const supportedAdapters = ['ICQQ', 'LagrangeCore', 'QQBot', 'OneBotv11']
      return supportedAdapters.includes(this.botadapter) ? forwardmsg : null
    }

    return forwardmsg
  }

  /**
   * @param msg 消息
   * @param btns 按钮数组
   * @returns
   */
  mkMsg (msg: unknown[] | unknown, btns: unknown[] = []): unknown[] {
    const messages: unknown[] = Array.isArray(msg) ? msg : [msg]
    if (btns.length > 0) {
      const buttonResult = this.mkbutton(btns)
      if (buttonResult) return [...messages, buttonResult]
      return messages
    }
    return messages.flat(Infinity)
  }

  /**
   * TRSS 的 `segment.button(...data)` 每个实参是一行，所以多行键盘要展开传。
   * @param btn - 按钮数组；元素是数组时每个元素算一行，否则整个数组是一行
   * @returns 返回按钮对象或null
   */
  // cSpell:ignore mkbutton
  mkbutton (btn: unknown[]): unknown | null {
    if (['Miao-Yunzai', 'yunzai'].includes(Version.BotName)) {
      if (this.botadapter === 'QQBot' && this.e?.bot?.config?.markdown?.type !== 0) {
        const createButton = Reflect.get(Bot ?? {}, 'Button') as unknown
        return typeof createButton === 'function' ? Reflect.apply(createButton, Bot, [btn]) : null
      }
      return null
    }

    if (Version.BotName === 'TRSS-Yunzai') {
      return Array.isArray(btn[0]) ? segment.button(...btn) : segment.button(btn)
    }

    return null
  }
}
