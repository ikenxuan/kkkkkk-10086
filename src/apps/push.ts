import { getBilibiliDB, getDouyinDB } from '@/module/db/index'
import { Bilibilipush, getBilibiliID } from '@/module/platform/bilibili/index'
import { bilibiliFetcher, buildAmagiRequestConfig, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import { DouYinpush, getDouyinID } from '@/module/platform/douyin/index'
import { resolveDouyinUserByShortId } from '@/module/platform/douyin/push/resolve-user'
import Config from '@/module/utils/config/Config'
import { wrapWithErrorHandler } from '@/module/utils/ErrorHandler/index'
import type { PluginTask } from 'trss-yunzai'
import type { BilibiliPushItem, DouyinPushItem } from '@/types/config'
import type { CommandEvent } from '@/types/message'
import type { Platform } from '@/types/platform'
import { isRecord, readPath, readString } from '@/module/utils/primitives/record'
import { isDefaultTool } from '@/module/utils/config/app-config'
import { isParseUnresolved } from '@/module/utils/parse/parse-outcome'
import { rejectGroupRoleInPrivate, toRulePermission } from '@/module/utils/host/rule-permission'
import { kkkLogger } from '@/module/utils/primitives/logger'

// 沿用「取不到就抛」，不静默把 undefined 传给下游
const requireData = (response: unknown, label: string): unknown => {
  if (!isRecord(response)) throw new TypeError(`${label}返回结构异常`)
  return response.data
}

/** `群号:机器人账号` 只要前半段 */
const toGroupIds = (list: string[] | undefined): string[] => {
  return (list || [])
    .map(item => String(item).split(':')[0])
    .filter((groupId): groupId is string => Boolean(groupId))
}

type PushPlatform = 'douyin' | 'bilibili'

const PUSH_LABEL: Record<PushPlatform, string> = { douyin: '抖音', bilibili: 'B站' }

// 挂 globalThis 不放模块顶层：热重载重新求值本文件时旧代那一轮可能还在跑，新代必须看到同一张表
const PUSH_RUNNING_KEY = Symbol.for('kkkkkk-10086.push.running')

const pushStore = globalThis as typeof globalThis & {
  [PUSH_RUNNING_KEY]?: Map<PushPlatform, number>
}

/**
 * 同一平台同时只跑一轮推送，上一轮没结束就跳过本轮。
 * @param platform 推送平台
 * @param run 一整轮推送（含构造推送实例，构造抛错也要放锁）
 * @returns 本轮执行了返回 true，被跳过返回 false
 */
const runPushExclusive = async (platform: PushPlatform, run: () => Promise<unknown>): Promise<boolean> => {
  const running = (pushStore[PUSH_RUNNING_KEY] ??= new Map())
  const startedAt = running.get(platform)
  if (startedAt !== undefined) {
    const label = PUSH_LABEL[platform]
    kkkLogger.warn(`[推送] 上一轮${label}推送已运行 ${Math.round((Date.now() - startedAt) / 1000)} 秒仍未结束，本轮跳过`)
    return false
  }
  running.set(platform, Date.now())
  try {
    await run()
  } finally {
    running.delete(platform)
  }
  return true
}

export class kkkPush extends plugin<'message'> {
  constructor () {
    super({
      name: 'kkkkkk-10086-推送功能',
      dsc: '推送',
      event: 'message',
      priority: isDefaultTool(Config.app) ? -Infinity : Config.app.priority,
      rule: [
        { reg: /^#(?:设置|订阅)抖音推送/, fnc: 'setdyPush', permission: toRulePermission(Config.douyin.push?.permission) },
        { reg: /^#(?:设置|订阅)[bB]站推送/, fnc: 'setbiliPush', permission: toRulePermission(Config.bilibili.push?.permission) },
        { reg: /^#(抖音|[bB]站)(全部)?强制推送/, fnc: 'forcePush', permission: 'master' },
        { reg: /^#?(抖音|[bB]站)推送列表$/, fnc: 'pushlist' },
        { reg: /^#kkk设置推送机器人/, fnc: 'changeBotID', permission: 'master' },
        { reg: /^#kkk推送全局忽略/, fnc: 'globalIgnore', permission: 'master' }
      ]
    })

    // `Config` 只做浅合并，用户写了 `push:` 这层就可能缺 cron；不补默认值，只对齐宿主声明的必填类型
    const task: PluginTask[] = []
    if (Config.bilibili.push?.switch) {
      task.push({
        cron: Config.bilibili.push.cron as string,
        name: '哔哩哔哩更新推送',
        fnc: this.createPushTask('哔哩哔哩更新推送', 'bilibili', () => this.bilibiliPush()),
        log: Config.bilibili.push.log
      })
    }
    if (Config.douyin.push?.switch) {
      task.push({
        cron: Config.douyin.push.cron as string,
        name: '抖音更新推送',
        fnc: this.createPushTask('抖音更新推送', 'douyin', () => this.douyinPush()),
        log: Config.douyin.push.log
      })
    }
    this.task = task
  }

  // 定时任务没有触发事件，直接交给宿主调度器会跑在 `createLogContext()` 之外，错误卡片的「执行日志」区永远为空
  private createPushTask (
    businessName: string,
    platform: Platform,
    fn: () => Promise<boolean>
  ): () => Promise<void> {
    const handler = wrapWithErrorHandler(fn, { businessName, platform })
    return async () => { await handler(undefined) }
  }

  async douyinPush (): Promise<boolean> {
    return await runPushExclusive('douyin', () => new DouYinpush().action())
  }

  async bilibiliPush (): Promise<boolean> {
    return await runPushExclusive('bilibili', () => new Bilibilipush().action())
  }

  /**
   * @param e 包含消息信息的对象
   */
  async forcePush (e: CommandEvent): Promise<boolean> {
    if (e.msg.includes('抖音')) {
      if (!await this.douyinPush()) await e.reply!(`上一轮${PUSH_LABEL.douyin}推送还没跑完，这次没有执行`)
      return true
    } else if (/[bB]站/.test(e.msg)) {
      if (!await this.bilibiliPush()) await e.reply!(`上一轮${PUSH_LABEL.bilibili}推送还没跑完，这次没有执行`)
      return true
    }
    return true
  }

  /**
   * @param e 事件对象，包含消息相关信息
   */
  async setdyPush (e: CommandEvent): Promise<boolean> {
    if (await rejectGroupRoleInPrivate(e, Config.douyin.push?.permission)) return true
    const query = e.msg.replace(/^#(?:设置|订阅)抖音推送/, '').trim()
    if (query === '开启' || query === '关闭') {
      const enable = query === '开启'
      await e.reply!(Config.modify('douyin', 'push.switch', enable)
        ? `抖音推送已${enable ? '开启' : '关闭'}，几秒内自动生效（不支持重建的宿主上要重启 Bot）`
        : '抖音推送开关没能写入 config/config/douyin.yaml，这个文件可能有语法错误，修好后再试')
      return true
    }

    if (e.isPrivate) return true
    // 先按抖音号精确解析，输入是昵称时返回 null 落到模糊搜索
    const direct = await resolveDouyinUserByShortId(query)
    if (direct) {
      await new DouYinpush(e).settingBySecUid(direct.sec_uid)
      return true
    }

    const data = await douyinFetcher.searchContent({ query }, buildAmagiRequestConfig())
    await new DouYinpush(e).setting(
      requireData(data, '抖音搜索数据') as Parameters<DouYinpush['setting']>[0]
    )
    return true
  }

  /**
   * @param e 包含消息信息的对象
   */
  async setbiliPush (e: CommandEvent): Promise<boolean> {
    if (await rejectGroupRoleInPrivate(e, Config.bilibili.push?.permission)) return true
    const query = e.msg
      .replace(/^#(?:设置|订阅)[bB]站推送/, '')
      .replace(/^(?:[Uu][Ii][Dd]:)?/, '')
      .trim()

    if (query === '开启' || query === '关闭') {
      const enable = query === '开启'
      await e.reply!(Config.modify('bilibili', 'push.switch', enable)
        ? `B站推送已${enable ? '开启' : '关闭'}，几秒内自动生效（不支持重建的宿主上要重启 Bot）`
        : 'B站推送开关没能写入 config/config/bilibili.yaml，这个文件可能有语法错误，修好后再试')
      return true
    }

    if (e.isPrivate) return true
    const cookie = Config.cookies.bilibili
    if (!cookie) {
      // 旧实现把 `{ at: true }` 传在 quote 位，宿主只对 quote 做真假判断，等价于 true
      await e.reply!('\n请先配置B站Cookie', true)
      return true
    }
    const match = /^(\d+)$/.exec(query)
    if (match && match[1]) {
      const data = await bilibiliFetcher.fetchUserCard({ host_mid: Number(match[1]) }, buildAmagiRequestConfig())
      // 按 setting() 的形参类型收窄，避免在业务层重复声明 amagi 的响应结构
      const profile = requireData(data, 'B站用户主页数据') as Parameters<Bilibilipush['setting']>[0]
      await new Bilibilipush(e).setting(profile)
    }
    return true
  }

  /**
   * @param e 消息事件对象
   */
  async pushlist (e: CommandEvent): Promise<boolean> {
    const platform = e.msg.includes('抖音') ? 'douyin' : 'bilibili'
    if (platform === 'douyin') {
      await new DouYinpush(e).renderPushList()
    } else {
      await new Bilibilipush(e).renderPushList()
    }
    return true
  }

  /**
   * @param e 事件对象，包含消息等信息
   */
  async changeBotID (e: CommandEvent): Promise<boolean> {
    const command = /^#kkk设置推送机器人/
    const newBotId = e.msg.replace(command, '')

    /** `群号:机器人账号` → `群号:新机器人账号` */
    const withNewBot = (groupId: string): string => {
      const [group_id] = groupId.split(':')
      return `${group_id}:${newBotId}`
    }

    const updateGroupIds = <T extends DouyinPushItem | BilibiliPushItem>(list: T[] | null | undefined): T[] => {
      if (!list || !Array.isArray(list) || list.length === 0) {
        return []
      }

      return list.map(item => ({
        ...item,
        group_id: item.group_id ? item.group_id.map(withNewBot) : []
      }))
    }

    // 走 update 而不是读快照再 modify：整份覆盖会把这期间新订阅的博主抹掉
    const written: Record<PushPlatform, boolean> = {
      douyin: Config.update('pushlist', 'douyin', (current: DouyinPushItem[] | undefined) => updateGroupIds(current)),
      bilibili: Config.update('pushlist', 'bilibili', (current: BilibiliPushItem[] | undefined) => updateGroupIds(current))
    }

    const failed = (Object.keys(written) as PushPlatform[]).filter(platform => !written[platform]).map(platform => PUSH_LABEL[platform])
    if (failed.length === 0) {
      await e.reply!(`推送机器人已修改为${newBotId}`)
    } else if (failed.length === 1) {
      await e.reply!(`推送机器人已修改为${newBotId}，但${failed[0]}推送列表没能写入 config/config/pushlist.yaml，再发一次这条命令补上`)
    } else {
      await e.reply!('推送机器人没能写入 config/config/pushlist.yaml，这个文件可能有语法错误，修好后再试')
    }
    return true
  }

  async globalIgnore (e: CommandEvent): Promise<boolean> {
    const url = e.msg.replace(/^#kkk推送全局忽略/, '').trim().match(/https?:\/\/[^\s]+/i)?.[0]
    if (!url) {
      await e.reply!('请提供要忽略的抖音作品或B站动态链接')
      return true
    }

    if (/(douyin|iesdouyin)\.com/.test(url)) return await this.ignoreDouyinWork(e, url)
    if (/bilibili\.com/.test(url)) return await this.ignoreBilibiliDynamic(e, url)

    await e.reply!('暂不支持该平台链接')
    return true
  }

  async ignoreDouyinWork (e: CommandEvent, url: string): Promise<boolean> {
    const idAttempt = await getDouyinID(url, false)
    const idData = isParseUnresolved(idAttempt) ? undefined : idAttempt.value
    if (!idData?.aweme_id) {
      await e.reply!('无法解析该抖音作品链接')
      return true
    }

    const workInfo = await douyinFetcher.parseWork({ aweme_id: idData.aweme_id }, buildAmagiRequestConfig())
    const aweme = readPath(workInfo, ['data', 'aweme_detail']) || readPath(workInfo, ['data', 'data', 'aweme_detail'])
    const secUid = readString(aweme, ['author', 'sec_uid'])
    if (!secUid) {
      await e.reply!('无法获取该作品作者信息')
      return true
    }

    const subscribedItem = Config.pushlist.douyin?.find(item => item.sec_uid === secUid)
    if (!subscribedItem) {
      await e.reply!('该作品对应的博主未在推送订阅中，跳过')
      return true
    }

    const groupIds = toGroupIds(subscribedItem.group_id)
    const douyinDB = await getDouyinDB()
    for (const groupId of groupIds) {
      await douyinDB.addAwemeCache(idData.aweme_id, secUid, groupId, 'post')
    }

    await e.reply!(`已忽略抖音作品 ${idData.aweme_id}，共 ${groupIds.length} 个群组标记为已处理`)
    return true
  }

  async ignoreBilibiliDynamic (e: CommandEvent, url: string): Promise<boolean> {
    const idAttempt = await getBilibiliID(url, false)
    const idData = isParseUnresolved(idAttempt) ? undefined : idAttempt.value
    if (!idData?.dynamic_id) {
      await e.reply!('无法解析该B站动态链接')
      return true
    }

    const dynamicInfo = await bilibiliFetcher.fetchDynamicDetail({ dynamic_id: idData.dynamic_id }, buildAmagiRequestConfig())
    const item = readPath(dynamicInfo, ['data', 'data', 'item']) || readPath(dynamicInfo, ['data', 'item'])
    const hostMid = Number(readPath(item, ['modules', 'module_author', 'mid']))
    if (!hostMid) {
      await e.reply!('无法获取该动态作者信息')
      return true
    }

    const subscribedItem = Config.pushlist.bilibili?.find(pushItem => Number(pushItem.host_mid) === hostMid)
    if (!subscribedItem) {
      await e.reply!('该动态对应的UP主未在推送订阅中，跳过')
      return true
    }

    const itemType = readPath(item, ['type'])
    const groupIds = toGroupIds(subscribedItem.group_id)
    const bilibiliDB = await getBilibiliDB()
    for (const groupId of groupIds) {
      await bilibiliDB.addDynamicCache(idData.dynamic_id, hostMid, groupId, typeof itemType === 'string' ? itemType : '')
    }

    await e.reply!(`已忽略B站动态 ${idData.dynamic_id}，共 ${groupIds.length} 个群组标记为已处理`)
    return true
  }
}
