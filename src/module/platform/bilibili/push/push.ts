import { Base, Common, Config, Render } from '@/module/utils/index'
import { buildBilibiliLiveSessionId, parseBilibiliLiveStartedAt } from './live-status'
import { asAmagiResponse, runBilibiliDynamicPush } from './deliver'
import { buildAmagiRequestConfig } from '@/module/utils/amagiClient'
import { withDownloadBucket } from '@/module/utils/Network/DownloadBudget'
import { buildPushListGroupInfo, matchesGroup } from '@/module/platform/common/pushList'
import { bilibiliDB, cleanOldDynamicCache } from '@/module/db/index'
import type { BilibiliPushItem as BilibiliPushConfigItem } from '@/types/config'
import { getErrorMessage } from '@/module/utils/error-message'
import { loadAmagiEnums } from '@/module/utils/amagiClient'
import type { BiliUserDynamic, BiliUserProfile, BilibiliDynamicItem, BilibiliDynamicPayload, BilibiliLiveCard, BilibiliLiveRoomInfo, BilibiliPushEvent, BilibiliPushTarget, BilibiliUserLiveStatus, WillBePushList } from '@/module/platform/bilibili/types'
import { kkkLogger } from '@/module/utils/logger'

const { DynamicType, MajorType } = loadAmagiEnums()

/** 将直播状态接口适配为现有动态推送链路使用的直播推荐项。 */
const createLiveDynamicItem = (
  sessionId: string,
  liveStartedAt: string,
  liveInfo: BilibiliLiveRoomInfo['data'],
  liveStatus: BilibiliUserLiveStatus['data']
): BilibiliDynamicItem => {
  const content = JSON.stringify({
    live_play_info: {
      area_name: liveInfo.area_name || '',
      cover: liveInfo.user_cover || liveStatus.cover || '',
      online: liveInfo.online || 0,
      room_id: liveInfo.room_id,
      title: liveInfo.title || liveStatus.title || '',
      watched_show: {
        text_large: liveInfo.watched_show?.text_large || `${liveInfo.online || 0}人观看`
      }
    }
  })

  return {
    id_str: sessionId,
    type: DynamicType.LIVE_RCMD,
    modules: {
      module_author: {
        face: '',
        mid: 0,
        name: '',
        pendant: { image: '' },
        pub_ts: Math.floor(Date.parse(liveStartedAt) / 1000)
      },
      module_dynamic: {
        major: {
          type: MajorType.LIVE_RCMD,
          live_rcmd: { content }
        },
        topic: null
      },
      module_stat: {
        comment: { count: 0 },
        forward: { count: 0 },
        like: { count: 0 }
      }
    },
    orig: undefined as unknown as BilibiliDynamicPayload
  }
}

export { DynamicType }

const DEFAULT_BILIBILI_PUSH_TYPES = ['video', 'draw', 'word', 'live', 'forward', 'article'] as const
type BilibiliPushType = typeof DEFAULT_BILIBILI_PUSH_TYPES[number]

const BILIBILI_PUSH_TYPE_TO_DYNAMIC_TYPE: Record<BilibiliPushType, string> = {
  video: DynamicType.AV,
  draw: DynamicType.DRAW,
  word: DynamicType.WORD,
  live: DynamicType.LIVE_RCMD,
  forward: DynamicType.FORWARD,
  article: DynamicType.ARTICLE
}

const isBilibiliPushType = (value: unknown): value is BilibiliPushType => (
  typeof value === 'string' && (DEFAULT_BILIBILI_PUSH_TYPES as readonly string[]).includes(value)
)

export const normalizeBilibiliPushTypes = (pushTypes: unknown): BilibiliPushType[] => {
  if (!Array.isArray(pushTypes) || pushTypes.length === 0) return [...DEFAULT_BILIBILI_PUSH_TYPES]
  const result: BilibiliPushType[] = []
  for (const type of pushTypes) {
    if (isBilibiliPushType(type) && !result.includes(type)) result.push(type)
  }
  return result.length > 0 ? result : [...DEFAULT_BILIBILI_PUSH_TYPES]
}

export class Bilibilipush extends Base {
  declare e: BilibiliPushEvent | undefined
  force = false
  /**
   * @param e - 事件对象，定时任务触发时没有事件
   * @param force - 是否强制推送
   */
  constructor (e?: BilibiliPushEvent, force = false) {
    super(e)
    // 不拦 QQBot：开启全量消息后主动推送不受限；这里也不能提前 return，否则下面的 force 赋值会被跳过
    this.force = force
  }

  /** 整段包在 `withDownloadBucket()` 里：主动推送不走 `runCoordinatedParse`，没有下载桶上下文时所有下载会落到 default 兜底桶，和别的平台抢额度 */
  async action (): Promise<boolean | void> {
    return await withDownloadBucket('bilibili', async () => {
      try {
        await this.syncConfigToDatabase()
        this.ensureConfigFields(Config.pushlist.bilibili || [])
        const deletedCount = await cleanOldDynamicCache('bilibili', 1)
        if (deletedCount > 0) {
          kkkLogger.info(`已清理 ${deletedCount} 条过期的B站动态缓存记录`)
        }

        const data = await this.getDynamicList(Config.pushlist.bilibili || [])
        const pushdata = await this.excludeAlreadyPushed(data.willbepushlist)

        if (Object.keys(pushdata).length === 0) return true

        if (this.force) {
          return await this.forcepush(pushdata)
        } else {
          return await this.getdata(pushdata)
        }
      } catch (error) {
        kkkLogger.error(error)
      }
    })
  }

  async syncConfigToDatabase (): Promise<void> {
    if (!Config.pushlist.bilibili || Config.pushlist.bilibili.length === 0) {
      return
    }

    await bilibiliDB?.syncConfigSubscriptions(Config.pushlist.bilibili)
  }

  /**
   * 补全新版推送字段，让旧配置可直接运行
   * @param pushList 推送配置列表
   */
  ensureConfigFields (pushList: BilibiliPushConfigItem[]): void {
    if (!pushList.length) return

    // 落盘时重新读磁盘上的最新值，不写参数里那份快照，否则会覆盖这期间别处的写入；参数只用来判断值不值得开一次读写
    const needsFix = pushList.some(item =>
      item.switch === undefined ||
      !Array.isArray(item.pushTypes) ||
      item.pushTypes.join(',') !== normalizeBilibiliPushTypes(item.pushTypes).join(',')
    )
    if (!needsFix) return

    Config.update('pushlist', 'bilibili', (current: BilibiliPushConfigItem[] | undefined) => {
      const list = Array.isArray(current) ? current : []
      let changed = false
      for (const item of list) {
        const pushTypes = normalizeBilibiliPushTypes(item.pushTypes)
        if (!Array.isArray(item.pushTypes) || item.pushTypes.join(',') !== pushTypes.join(',')) {
          item.pushTypes = pushTypes
          changed = true
        }
        if (item.switch === undefined) {
          item.switch = true
          changed = true
        }
      }
      return changed ? list : undefined
    })
  }

  /**
   * 按动态类型渲染并发送；成功 true，失败 false
   * @param data - 包含动态相关信息的对象
   * @returns 成功 true，失败 false
   */
  async getdata (data: WillBePushList): Promise<boolean> {
    return await runBilibiliDynamicPush(data, { amagi: this.amagi, e: this.e, setPushContext: v => { this.pushContext = v } })
  }

  async getDirectLivePushItems (
    userList: BilibiliPushConfigItem[]
  ): Promise<{ handledUids: Set<number>, willBePushList: WillBePushList }> {
    const handledUids = new Set<number>()
    const willBePushList: WillBePushList = {}
    const liveSubscriptions = userList.filter(item => (
      item.switch !== false && normalizeBilibiliPushTypes(item.pushTypes).includes('live')
    ))

    for (const item of liveSubscriptions) {
      // 早于 getDynamicList 里的赋值，直播直查出错也要拿得到群号；用 try/finally 收口是因为底下两个 try 都有 continue，漏一个就会把群号带给下一条订阅
      this.pushContext = { groupWithBot: item.group_id }
      try {
        await this.collectDirectLivePushItem(item, handledUids, willBePushList)
      } finally {
        this.pushContext = undefined
      }
    }

    return { handledUids, willBePushList }
  }

  /** 直查单个 UP 的直播状态并落入待推送列表。从 {@link getDirectLivePushItems} 拆出来只为让 `pushContext` 能用一个 try/finally 覆盖整段 */
  private async collectDirectLivePushItem (
    item: BilibiliPushConfigItem,
    handledUids: Set<number>,
    willBePushList: WillBePushList
  ): Promise<void> {
    let liveStatus: BilibiliUserLiveStatus['data']
    try {
      const response = asAmagiResponse<BilibiliUserLiveStatus>(await this.amagi.bilibili.fetchUserLiveStatus({
        host_mid: item.host_mid
      }, buildAmagiRequestConfig()))
      liveStatus = response.data.data
    } catch (error) {
      const message = getErrorMessage(error)
      kkkLogger.warn(`[Bilibili 推送] UP主 ${item.remark || item.host_mid}（${item.host_mid}）直播状态直查失败，本轮回退到直播动态检测：${message}`)
      return
    }

    if (liveStatus.roomStatus !== 1 || liveStatus.liveStatus !== 1 || liveStatus.roomid <= 0) {
      handledUids.add(item.host_mid)
      return
    }

    try {
      const response = asAmagiResponse<BilibiliLiveRoomInfo>(await this.amagi.bilibili.fetchLiveRoomInfo({
        room_id: String(liveStatus.roomid)
      }, buildAmagiRequestConfig()))
      const liveInfo = response.data.data

      /** 两个直播接口状态不一致时，以直播间详情为准。 */
      if (liveInfo.live_status !== 1) {
        handledUids.add(item.host_mid)
        return
      }

      const sessionId = buildBilibiliLiveSessionId(item.host_mid, liveInfo.room_id, liveInfo.live_time)
      const liveStartedAt = parseBilibiliLiveStartedAt(liveInfo.live_time)
      if (!sessionId || !liveStartedAt) {
        throw new Error(`直播间 ${liveInfo.room_id} 未返回可用于场次去重的开播时间`)
      }

      const dynamic = createLiveDynamicItem(sessionId, liveStartedAt, liveInfo, liveStatus)
      willBePushList[sessionId] = {
        remark: item.remark || String(item.host_mid),
        host_mid: item.host_mid,
        create_time: dynamic.modules.module_author.pub_ts,
        targets: item.group_id.map(groupWithBot => {
          const [groupId, botId] = groupWithBot.split(':')
          return { groupId: groupId || '', botId: botId || '' }
        }),
        Dynamic_Data: dynamic,
        avatar_img: '',
        dynamic_type: DynamicType.LIVE_RCMD
      }
      handledUids.add(item.host_mid)
    } catch (error) {
      const message = getErrorMessage(error)
      kkkLogger.warn(`[Bilibili 推送] UP主 ${item.remark || item.host_mid}（${item.host_mid}）直播场次信息不完整，本轮回退到直播动态检测：${message}`)
    }
  }

  /** 为动态列表降级路径生成与直播状态直查一致的场次缓存键。 */
  async resolveLiveDynamicCacheId (dynamic: BilibiliDynamicItem, hostMid: number): Promise<string> {
    try {
      const content = dynamic.modules.module_dynamic.major?.live_rcmd?.content
      if (!content) return dynamic.id_str
      const liveData = JSON.parse(content) as BilibiliLiveCard
      const roomId = Number(liveData.live_play_info.room_id)
      if (!Number.isFinite(roomId) || roomId <= 0) return dynamic.id_str

      const response = asAmagiResponse<BilibiliLiveRoomInfo>(await this.amagi.bilibili.fetchLiveRoomInfo({
        room_id: String(roomId)
      }, buildAmagiRequestConfig()))
      const liveInfo = response.data.data
      return buildBilibiliLiveSessionId(hostMid, liveInfo.room_id, liveInfo.live_time) || dynamic.id_str
    } catch (error) {
      const message = getErrorMessage(error)
      kkkLogger.warn(`[Bilibili 推送] 直播动态 ${dynamic.id_str} 无法解析统一场次键，将使用动态ID去重：${message}`)
      return dynamic.id_str
    }
  }

  /**
   * 根据配置获取各 UP 当天的动态列表
   * @param userList - 用户列表
   * @returns 当天待推送的动态列表
   */
  async getDynamicList (userList: BilibiliPushConfigItem[]): Promise<{ willbepushlist: WillBePushList }> {
    const directLiveItems = await this.getDirectLivePushItems(userList)
    const willbepushlist: WillBePushList = { ...directLiveItems.willBePushList }

    try {
      const filteredUserList = userList.filter(item => item.switch !== false)
      for (const item of filteredUserList) {
        try {
          const pushTypes = normalizeBilibiliPushTypes(item.pushTypes)
          const allowedDynamicTypes = new Set(pushTypes.map(type => BILIBILI_PUSH_TYPE_TO_DYNAMIC_TYPE[type]))
          if (directLiveItems.handledUids.has(item.host_mid)) {
            allowedDynamicTypes.delete(DynamicType.LIVE_RCMD)
          }
          if (allowedDynamicTypes.size === 0) continue
          kkkLogger.debug(`[Bilibili 推送] 开始获取UP: ${item.remark}（${item.host_mid}） 的动态列表，推送类型：${pushTypes.join(', ')}`)
          // 同 douyin/push.ts：错误卡片从 amagi 的 Proxy 里出，那里够不到 item，先把订阅的 `群号:机器人账号` 记到实例上
          this.pushContext = { groupWithBot: item.group_id }
          const dynamic_list = asAmagiResponse<BiliUserDynamic>(await this.amagi.bilibili.fetchUserDynamicList({ host_mid: item.host_mid }, buildAmagiRequestConfig()))
          if (dynamic_list.data.data.items.length > 0) {
            for (const dynamic of dynamic_list.data.data.items) {
              const now = Date.now()
              const createTime = dynamic.modules.module_author.pub_ts * 1000
              const timeDifference = (now - createTime)

              const is_top = dynamic.modules.module_tag?.text === '置顶'

              const timeDiffSeconds = Math.round(timeDifference / 1000)
              const timeDiffHours = Math.round((timeDifference / 1000 / 60 / 60) * 100) / 100 // 保留2位小数

              kkkLogger.debug(`
                前期获取该动态基本信息：
                UP主：${dynamic.modules.module_author.name}
                动态ID：${dynamic.id_str}
                发布时间：${Common.convertTimestampToDateTime(createTime / 1000)}
                发布时间戳（ms）：${createTime}
                当前时间戳（ms）：${now}
                时间差（ms）：${timeDifference} ms (${timeDiffSeconds}s) (${timeDiffHours}h)
                是否置顶：${is_top}
                是否在一天内：${timeDifference < 86400000 ? logger.green('true') : logger.red('false')}
                `)

              // 置顶不单独开条件：`(is_top && 一天内) || 一天内` 恒等于「一天内」
              if (timeDifference < 86400000) {
                kkkLogger.debug(logger.green(`根据以上判断，shoulPush 为 true，将对该动态纳入当天推送列表：https://t.bilibili.com/${dynamic.id_str}\n`))
                if (!allowedDynamicTypes.has(dynamic.type)) {
                  kkkLogger.debug(`UP主 ${item.remark || item.host_mid} 的动态 ${dynamic.id_str} 类型为「${dynamic.type}」，不在推送类型配置中，跳过`)
                  continue
                }

                const targets = item.group_id.map(groupWithBot => {
                  const [groupId, botId] = groupWithBot.split(':')
                  return { groupId: groupId || '', botId: botId || '' }
                })

                const pushId = dynamic.type === DynamicType.LIVE_RCMD
                  ? await this.resolveLiveDynamicCacheId(dynamic, item.host_mid)
                  : dynamic.id_str

                if (!willbepushlist[pushId]) {
                  willbepushlist[pushId] = {
                    remark: item?.remark || dynamic.modules.module_author.name,
                    host_mid: item.host_mid,
                    create_time: dynamic.modules.module_author.pub_ts,
                    targets,
                    Dynamic_Data: dynamic,
                    avatar_img: dynamic.modules.module_author.face,
                    dynamic_type: dynamic.type
                  }
                }
              } else {
                kkkLogger.debug(logger.yellow(`根据以上判断，shoulPush 为 false，跳过该动态：https://t.bilibili.com/${dynamic.id_str}\n`))
              }
            }
          } else {
            kkkLogger.error(`「${item.remark}」的动态列表数量为零！`)
          }
        } catch (error) {
          // 单个 UP 失败只 warn 并跳过，不中断整轮：amagi 代理在非零 code 时会 throw，try 放循环外会让第一个失败的 UP 终止整个 for
          kkkLogger.warn(
            `[Bilibili 推送] UP主 ${item.remark}（${item.host_mid}）本轮跳过：${getErrorMessage(error)}`
          )
          continue
        } finally {
          // 循环里有多个 continue，不清的话下一个 UP 出错时卡片会挂上上一个 UP 的群号
          this.pushContext = undefined
        }
      }
    } catch (error) {
      kkkLogger.error(error)
    }
    return { willbepushlist }
  }

  /**
   * 剔除已推送过的群，目标为空的动态整条删掉
   * @param willBePushList - 将要推送的列表
   * @returns 更新后的推送列表
   */
  async excludeAlreadyPushed (willBePushList: WillBePushList): Promise<WillBePushList> {
    for (const dynamicId in willBePushList) {
      const pushItem = willBePushList[dynamicId]
      if (!pushItem) continue
      const newTargets: BilibiliPushTarget[] = []

      for (const target of pushItem.targets) {
        const isPushed = await bilibiliDB?.isDynamicPushed(dynamicId, pushItem.host_mid, target.groupId)

        if (!isPushed) {
          newTargets.push(target)
        }
      }

      if (newTargets.length > 0) {
        pushItem.targets = newTargets
      } else {
        delete willBePushList[dynamicId]
      }
    }

    return willBePushList
  }

  /**
   * 设置或更新指定 host_mid 的群订阅
   * @param data - 包含 card 对象
   * @returns 无返回值，订阅结果直接回复给用户
   */
  async setting (data: BiliUserProfile): Promise<void> {
    const event = this.e
    if (!event) return
    const host_mid = Number(data.data.card.mid)
    const groupId = String(event.group_id ?? '')
    const botId = String(event.self_id ?? '')

    const isSubscribed = await bilibiliDB?.isSubscribed(host_mid, groupId)

    // 开关式命令：群里已订阅就取消，没订阅就添加；判断用快照够了，落盘时会拿磁盘最新值重新定位一次
    const snapshotItem = (Config.pushlist.bilibili ?? []).find(item => item.host_mid === host_mid)
    const isRemove = Boolean(snapshotItem?.group_id.some(entry => matchesGroup(entry, groupId)))

    // 顺序执行数据库操作和消息发送
    if (isRemove) {
      if (isSubscribed) {
        await bilibiliDB?.unsubscribeBilibiliUser(groupId, host_mid)
      }
      await event.reply?.(`群：${event.group_name ?? ''}(${groupId})\n删除成功！${data.data.card.name}\nUID：${host_mid}`)
    } else {
      await bilibiliDB?.subscribeBilibiliUser(groupId, botId, host_mid, data.data.card.name)
      await event.reply?.(`群：${event.group_name ?? ''}(${groupId})\n添加成功！${data.data.card.name}\nUID：${host_mid}`)

      if (Config.bilibili?.push?.switch === false) {
        await event.reply?.('请发送「#kkk设置B站推送开启」以进行推送')
      }
    }

    // 落盘时从磁盘最新值重新定位、写成幂等（有则删 / 无则加）：别的群同时订阅同一 UP 时两边改动都能留下
    Config.update('pushlist', 'bilibili', (current: BilibiliPushConfigItem[] | undefined) => {
      const list = Array.isArray(current) ? current : []
      const index = list.findIndex(item => item.host_mid === host_mid)

      const item = index >= 0 ? list[index] : undefined

      if (isRemove) {
        // 条目已经不在了：别处已经删过，直接认账
        if (!item) return list
        const groupIndex = item.group_id.findIndex(entry => matchesGroup(entry, groupId))
        if (groupIndex >= 0) item.group_id.splice(groupIndex, 1)
        if (item.group_id.length === 0) list.splice(index, 1)
        return list
      }

      if (item) {
        if (!item.group_id.some(entry => matchesGroup(entry, groupId))) {
          item.group_id.push(`${groupId}:${botId}`)
        }
        item.pushTypes = normalizeBilibiliPushTypes(item.pushTypes)
        return list
      }

      list.push({
        switch: true,
        host_mid,
        group_id: [`${groupId}:${botId}`],
        remark: data.data.card.name,
        pushTypes: [...DEFAULT_BILIBILI_PUSH_TYPES]
      })
      return list
    })

    await this.renderPushList()
  }

  /**
   * 手动触发推送；消息不含「全部」时只推本群订阅的 UP
   * @param data - 处理完成的推送列表
   */
  async forcepush (data: WillBePushList): Promise<void> {
    const event = this.e
    if (!event) return
    const currentGroupId = String(event.group_id || '')
    const currentBotId = String(event.self_id || '')

    if (!(event.msg ?? '').includes('全部')) {
      const subscriptions = await bilibiliDB?.getGroupSubscriptions(currentGroupId)
      const subscribedUids = subscriptions?.map(sub => sub.host_mid) || []

      const filteredData: WillBePushList = {}

      for (const dynamicId in data) {
        const item = data[dynamicId]
        if (item && subscribedUids.includes(item.host_mid)) {
          filteredData[dynamicId] = {
            ...item,
            targets: [{
              groupId: currentGroupId,
              botId: currentBotId
            }]
          }
        }
      }

      await this.getdata(filteredData)
    } else {
      await this.getdata(data)
    }
  }

  async renderPushList (): Promise<void> {
    const event = this.e
    if (!event) return
    await this.syncConfigToDatabase()
    const subscriptions = await bilibiliDB?.getGroupSubscriptions(String(event.group_id ?? ''))

    if (!subscriptions || subscriptions.length === 0) {
      await event.reply?.(`当前群：${event.group_name ?? ''}(${event.group_id ?? ''})\n没有设置任何B站UP推送！\n可使用「#设置B站推送 + UP主UID」进行设置`)
      return
    }

    const renderOpt = []

    for (const subscription of subscriptions) {
      const host_mid = subscription.host_mid
      const userInfo = asAmagiResponse<BiliUserProfile>(await this.amagi.bilibili.fetchUserCard({ host_mid }, buildAmagiRequestConfig()))
      const configItem = Config.pushlist.bilibili?.find(item => item.host_mid === host_mid)

      renderOpt.push({
        avatar_img: userInfo.data.data.card.face,
        username: userInfo.data.data.card.name,
        // card.mid 是数字，契约要字符串（模板直接把它当文本渲染）
        host_mid: String(userInfo.data.data.card.mid),
        fans: Common.count(userInfo.data.data.follower),
        total_favorited: Common.count(userInfo.data.data.like_num),
        following_count: Common.count(userInfo.data.data.card.attention),
        // 必须传：缺了这个字段卡片右上角那颗 ON/OFF 灯永远是 OFF
        switch: configItem?.switch !== false,
        // 契约要原始类型键数组：模板按键取 label，传拼好的中文串会让六个类型图标全灰
        pushTypes: normalizeBilibiliPushTypes(configItem?.pushTypes)
      })
    }

    const img = await Render('bilibili/userlist', {
      groupInfo: buildPushListGroupInfo(event),
      renderOpt
    })
    await event.reply?.(img)
  }
}

export { extractEmojisData, skipDynamic } from './deliver'
