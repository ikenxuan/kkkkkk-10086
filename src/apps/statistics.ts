import { format } from 'date-fns'

import { getStatisticsDB, PRIVATE_GROUP_ID } from '@/module/db/index'
import { buildMediaMetricsView } from '@/module/platform/common/mediaMetricsView'
import { buildPushListGroupInfo } from '@/module/platform/common/pushList'
import { buildGroupUserRanking } from '@/module/platform/common/userRanking'
import { buildDitherAvatar } from '@/module/utils/ditherAvatar'
import { Render } from '@/module/utils/index'
import { aggregateGlobal, aggregateGroup, TREND_DAYS } from '@/module/utils/statisticsAggregate'
import type { CommandEvent, MessageEvent } from '@/types/message'
import { isRecord } from '@/module/utils/record'
import type { Client } from 'trss-yunzai'

/** 宿主的群列表 Map。值的形状各适配器不一，读的时候再收窄 */
type HostGroupMap = Map<string | number, unknown>

/** 宿主群列表里的一条，字段名各适配器不一 */
interface HostGroupInfo {
  /** 群名，查不到时是空串 */
  name: string
  /** 群人数，适配器不给就缺省 —— 模板按它决定「共 N 人」那一格渲不渲染 */
  memberCount?: number
}

const readGroupInfo = (info: unknown): HostGroupInfo | undefined => {
  if (!isRecord(info)) return undefined
  const name = String(info.group_name || info.groupName || info.name || '')
  const rawCount = Number(info.member_count ?? info.memberCount)
  return { name, memberCount: Number.isFinite(rawCount) && rawCount > 0 ? rawCount : undefined }
}

/**
 * 造一个「群号 -> 群信息」的同步查询函数。
 *
 * 为什么要先快照群列表：`Bot.gl` 是个 getter，宿主 `lib/bot.js` 的 `getGroupMap()`
 * 每次访问都会遍历所有 Bot、把每个群的信息展开重建一整张新 Map。全局统计要查几十个群，
 * 逐个访问就是几十次全量重建；快照一次之后每次查询都是纯内存 O(1)，
 * 一个网络请求都不用发，也就不存在「N 次串行 RPC 把渲染拖死」的问题。
 *
 * 为什么用 `gl` 而不是 `bot.getGroupInfo()`：宿主聚合出来的 `Bot` 上根本没有
 * `getGroupInfo`（`e:/Yunzai/lib/bot.js` 里搜不到），那是 icqq Client 才有的方法，
 * QQBot 适配器把它挂在 `pickGroup()` 返回的群对象和 `bot.sdk` 上。而 `gl` 是每个
 * 适配器都要填的群列表，QQBot 适配器自己解析群名走的就是
 * `data.bot.gl.get(data.group_id)` 这条路（QQBot-Plugin/index.js），本仓也已经在
 * `pickGroup()` 的类型上依赖同一套群列表语义。
 */
const createGroupInfoResolver = (e: MessageEvent): ((groupId: string) => HostGroupInfo) => {
  const eventGroupId = String(e.group_id || '')
  const eventGroupName = String(e.group_name || e.groupName || '')

  // 先查收到命令的那个 Bot 自己的群列表，再退回宿主聚合的全量列表：多 Bot 场景下统计表里可能有只在别的 Bot 才在的群。
  const candidates: Array<HostGroupMap | undefined> = [
    (e.bot as Client | undefined)?.gl,
    typeof Bot === 'undefined' ? undefined : Bot.gl
  ]
  const maps = candidates.filter((map): map is HostGroupMap => map instanceof Map)

  return (groupId: string): HostGroupInfo => {
    // 宿主 `pickGroup()` 就是这么归一化群号的（`Number(group_id) || group_id`）：icqq 的 gl 键是 number，QQBot 的是 string，两种都得试。
    const keys: Array<string | number> = [groupId, Number(groupId) || groupId]
    let fromList: HostGroupInfo | undefined
    for (const map of maps) {
      for (const key of keys) {
        const info = readGroupInfo(map.get(key))
        if (info?.name) {
          fromList = info
          break
        }
      }
      if (fromList) break
    }

    // 名字优先取事件自带的（比宿主缓存新鲜），但人数只有群列表里有，所以两处都要查。捷径只在 groupId 等于事件群号时成立 —— 全局统计要查几十个不同的群，无条件返回它会让整张榜都顶着同一个群名
    const eventName = groupId && groupId === eventGroupId ? eventGroupName : ''
    // 查不到名字就回落空串，交给调用点决定怎么显示，这里不擅自编一个名字出来
    return { name: eventName || fromList?.name || '', memberCount: fromList?.memberCount }
  }
}

export class kkkStatistics extends plugin<'message'> {
  constructor () {
    super({
      name: 'kkk解析统计',
      event: 'message',
      priority: 2000,
      rule: [
        {
          reg: /^#?kkk解析统计$/,
          fnc: 'groupStatistics'
        },
        {
          reg: /^#?kkk全局解析统计$/,
          fnc: 'globalStatistics',
          permission: 'master'
        }
      ]
    })
  }

  async groupStatistics (e: CommandEvent): Promise<boolean> {
    const groupId = e.group_id
    if (!groupId) {
      await e.reply!('此命令仅支持在群聊中使用')
      return true
    }

    // e.group_id 是宿主的 MessageId（string | number），下面全程按 string 用
    const gid = String(groupId)
    const statisticsDB = await requireStatisticsDB()

    // 逐条取数：sqlite3 单连接，并发发过去也是在驱动里排队，串着写异常栈还看得出是哪一条
    const groupStats = await statisticsDB.getGroupStatistics(gid)
    const groupHistory = await statisticsDB.getGroupRecentHistory(gid, TREND_DAYS)
    const hourRows = await statisticsDB.getGroupHourStats(gid)
    const workTypeRows = await statisticsDB.getGroupWorkTypeStats(gid)
    const metricRows = await statisticsDB.getGroupMetricStats(gid)
    const globalHistory = await statisticsDB.getRecentHistory(TREND_DAYS)
    const activeDays = await statisticsDB.getGroupActiveDays(gid)
    const uniqueUsers = await statisticsDB.getGroupUniqueUsers(gid)
    const globalSummary = await statisticsDB.getGlobalSummary()

    const { topUserRows, ...groupData } = aggregateGroup({
      groupStats,
      groupHistory,
      hourRows,
      workTypeRows,
      metricRows,
      globalHistory,
      activeDays,
      uniqueUsers
    })

    const hostGroup = createGroupInfoResolver(e)(gid)
    /**
     * 群名 / 群头像一起交给推送列表那套现成逻辑收尾：它的 groupName 回落顺序是
     * 「传入的名字 -> 群号 -> 未知群聊」。这里必须有回落，因为模板渲染的是
     * `{groupName}({groupId})`，名字为空串会渲染成一个光秃秃的 `(123456789)`。
     */
    const groupInfo = buildPushListGroupInfo({ group_id: groupId, group_name: hostGroup.name })

    const img = await Render('statistics/group', {
      groupId: gid,
      groupName: groupInfo.groupName,
      groupMemberCount: hostGroup.memberCount,
      groupAvatar: groupInfo.groupAvatar,
      // 海报上标一下数据截止时间，免得旧图被当成新图看
      generatedAt: format(new Date(), 'yyyy-MM-dd HH:mm'),
      ...groupData,
      // 聚合层只给出 userId 和次数，昵称 / 头像由宿主群成员表快照同步补齐，不发任何请求
      topUsers: buildGroupUserRanking(e, gid, topUserRows),
      globalTotalGroups: globalSummary.totalGroups,
      globalTotalParses: globalSummary.totalParses,
      // 上游没有的本地可选字段：本群一条媒体都没攒到时是 undefined，模板整块不渲染
      mediaMetrics: buildMediaMetricsView(await statisticsDB.getGroupMediaSummary(gid))
    })

    await e.reply!(img)
    return true
  }

  async globalStatistics (e: CommandEvent): Promise<boolean> {
    const statisticsDB = await requireStatisticsDB()

    // 逐条取数，理由同 groupStatistics
    const rawStats = await statisticsDB.getAllStatistics()
    const historyData = await statisticsDB.getRecentHistory(TREND_DAYS)
    const historyCompleteFrom = await statisticsDB.getHistoryCompleteFrom()
    const workTypeRows = await statisticsDB.getGlobalWorkTypeStats()
    const rawFirstSeen = await statisticsDB.getGroupFirstSeen()
    const metricRows = await statisticsDB.getGlobalMetricStats()

    /**
     * 只留真群的记录。
     *
     * 私聊解析在 ParseStatistics 里也占一行，groupId 是占位值 `PRIVATE_GROUP_ID`
     * 而不是群号。聚合层不认识这个占位值，不在这里滤掉，群组排行里就会多出一行群号
     * 写着 `private` 的假群，群规模 / 群沉默 / 群增长几张图的群数也都会被它多算一个。
     *
     * 私聊记录本身仍然照常写库（见 apps/tools.ts 的 recordParseStatistics）：
     * 累计解析数、用户数算它是有意义的，只是不该被当成一个「群」。代价是本卡片的
     * 「总解析 / 使用用户 / 平台分布」也一并只统计群内活动 —— 它们和群组排行都从同一份
     * allStats 聚合，聚合层没有把两者分开的口子。
     *
     * 内容形态和耗时分布过不了这道滤：两条 SQL 都 GROUP BY 掉了 groupId，行上根本没有
     * 群号可判，所以那两张图含私聊。「30 天趋势」走 ParseHistory 表，同样含私聊。
     */
    const allStats = rawStats.filter(stat => stat.groupId !== PRIVATE_GROUP_ID)
    const firstSeen = rawFirstSeen.filter(row => row.groupId !== PRIVATE_GROUP_ID)

    const { topGroupRows, ...globalData } = aggregateGlobal({
      allStats,
      historyData,
      firstSeen,
      workTypeRows,
      metricRows,
      historyCompleteFrom
    })

    /**
     * 榜单补群名 / 群头像。
     *
     * 解析器只造一次：它内部快照了宿主群列表，之后每个群都是纯内存查询，整个循环里
     * 一次网络请求都没有。头像取不到就按群号现场生成一张 dither 图 —— 模板契约里
     * `avatar` 是必填，QQBot 这类适配器拿不到群头像，留空会渲染成一个破图框。
     */
    const resolveGroupInfo = createGroupInfoResolver(e)
    const topGroups = topGroupRows.map(row => ({
      ...row,
      name: resolveGroupInfo(row.groupId).name || `群组 ${row.groupId}`,
      avatar: buildPushListGroupInfo({ group_id: row.groupId }).groupAvatar || buildDitherAvatar(row.groupId)
    }))

    // 统计起始日 = 所有群里最早的那条记录。老库的 createdAt 是 SQLite 的 `2026-03-14 08:12:00`，新写入的是 ISO，slice 对两种都成立
    const statsSince = firstSeen.map(row => row.firstSeen.slice(0, 10)).sort()[0]

    const img = await Render('statistics/global', {
      // 海报上标一下数据截止时间，免得旧图被当成新图看
      generatedAt: format(new Date(), 'yyyy-MM-dd HH:mm'),
      ...globalData,
      statsSince,
      topGroups,
      /**
       * 这里用的是全量汇总、含私聊，跟上面 allStats 滤掉 PRIVATE_GROUP_ID 的口径不同：
       * 私聊解析出去的媒体，时长和体积是真实发生的，计入「累计解析了多少时长」有意义；
       * allStats 之所以要滤，是因为聚合层拿它算「群组排行」和「服务群组数」，
       * 一个 groupId 写着 private 的假群会污染那两项（见 getAllMediaMetrics 的注释）。
       */
      mediaMetrics: buildMediaMetricsView(await statisticsDB.getGlobalMediaSummary())
    })

    await e.reply!(img)
    return true
  }
}

/**
 * `getStatisticsDB()` 初始化失败时返回 null，这里换成一条能说明原因的错误，
 * 免得调用点在随后的属性访问上抛一个看不出成因的 TypeError。
 */
const requireStatisticsDB = async (): Promise<NonNullable<Awaited<ReturnType<typeof getStatisticsDB>>>> => {
  const statisticsDB = await getStatisticsDB()
  if (!statisticsDB) throw new Error('解析统计数据库未初始化')
  return statisticsDB
}
