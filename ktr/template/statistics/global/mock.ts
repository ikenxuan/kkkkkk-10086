/**
 * 「全局解析统计」(`#kkk全局解析统计`) 的开发面板 mock。
 *
 * 形状跟 src/apps/statistics.ts 的 globalStatistics 走：聚合在 `aggregateGlobal` 里做完，
 * 传进模板的已经是各维度的成品数字，「k / w / 亿」和千分位才是模板的事，
 * 所以这里一律给裸数字而不是展示文本。
 *
 * 数字不是随手填的，几条**语义不变式**必须成立，否则面板上看着正常、
 * 却和真实生产数据长得不一样，排版和「合不合理」两件事就都验不了：
 *
 * 1. `totalParses` == `platformData` 各项 `count` 之和；
 * 2. `platformTrend` 各平台序列逐日相加 == `trend` 同日的 `count`（两者同源，是
 *    GroupParseHistory 按日期汇总的平台列和合计列），`dailyAverage` == `trend` 的均值；
 * 3. 每个 `topGroups[].totalParses` == 它自己 `segments` 之和（行和）。但榜单是生产端
 *    `.slice(0, TOP_USER_LIMIT)` 截出来的，所以各群之和**只 ≤** `totalParses`；
 * 4. `sizeBuckets` / `silenceBuckets` / `groupActivity` 三者的 count 之和都 == `totalGroups`，
 *    `userActivity.cells` 的人数之和 == `totalUsers` —— 每个群、每个人都只落进一个桶；
 * 5. `groupGrowth` 单调不减、末点 == `totalGroups`；窗口之前建的老群压在起点基数里；
 * 6. 同平台的 `workTypes` 各形态之和 **≤** `platformData` 对应项 —— 形态表是新表，
 *    比老的累计表晚开始记；
 * 7. `weekday` 是**日均**量纲（生产端 `buildWeekdayAverages` 除掉了该星期几在窗口里出现的
 *    次数），它不与任何总数相等；窗口从周一起算 30 天，所以周一、周二各出现 5 次、其余 4 次；
 * 8. `mediaMetrics.platforms` 的 mediaCount / totalDurationMs / totalBytes 加起来
 *    == 顶层的同名字段；`durationSamples` 同理，且 == `videoCount + audioCount`
 *    （只有视频和音频带时长，图片不带）。
 *
 * 所有时长单位都是**毫秒**，格式化（`1h23m` / `45s`）是模板的事。
 */
import { mockAvatar } from '../../_mock/media'
import type { GlobalStatisticsData, PlatformTrendSeries } from './components/types'

/** 近 30 天窗口的日期，与生产端 `buildDateWindow(30)` 同口径（升序、UTC 日）。2026-08-31 是周一 */
const TREND_DATES = [
  '2026-08-31', '2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05',
  '2026-09-06', '2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11',
  '2026-09-12', '2026-09-13', '2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17',
  '2026-09-18', '2026-09-19', '2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23',
  '2026-09-24', '2026-09-25', '2026-09-26', '2026-09-27', '2026-09-28', '2026-09-29'
]

/** 合计列 = 群历史平台列逐日相加，不是两份独立数据 */
const toDailyTotal = (series: PlatformTrendSeries[]): number[] =>
  TREND_DATES.map((_, index) => series.reduce((sum, item) => sum + (item.values[index] ?? 0), 0))

/** 把逐日次数套到日期窗口上；窗口长度固定 30，缺的天补 0 是生产端的行为 */
const toTrend = (counts: number[]) => TREND_DATES.map((date, index) => ({ date, count: counts[index] ?? 0 }))

/** 日均 = 窗口内总次数 / 窗口天数，与生产端一致（除的是天数，不是有数据的天数） */
const averageOf = (counts: number[]) => counts.reduce((sum, count) => sum + count, 0) / TREND_DATES.length

/**
 * 逐日分平台次数，每行按「周一 → 周日」排。
 * 周五周六高、周一周二低是群聊的真实形状，周内分布那张图就靠它排出有起伏的柱子。
 */
const PLATFORM_DAILY: PlatformTrendSeries[] = [
  {
    platform: 'douyin',
    values: [
      176, 188, 205, 214, 268, 302, 231,
      182, 193, 221, 236, 289, 318, 244,
      195, 201, 238, 247, 296, 331, 252,
      208, 214, 249, 258, 307, 344, 263,
      226, 241
    ]
  },
  {
    platform: 'bilibili',
    values: [
      79, 84, 91, 97, 118, 132, 103,
      83, 88, 96, 104, 124, 141, 109,
      87, 92, 101, 108, 129, 147, 114,
      91, 95, 106, 113, 134, 152, 119,
      99, 107
    ]
  },
  {
    platform: 'kuaishou',
    values: [
      17, 19, 22, 24, 31, 36, 27,
      18, 20, 23, 26, 33, 38, 28,
      19, 21, 25, 27, 34, 40, 29,
      20, 23, 26, 28, 35, 41, 30,
      24, 27
    ]
  },
  {
    platform: 'xiaohongshu',
    values: [
      8, 9, 11, 12, 16, 19, 13,
      9, 10, 12, 13, 17, 20, 14,
      10, 11, 13, 14, 18, 21, 15,
      11, 12, 14, 15, 19, 22, 16,
      13, 15
    ]
  }
]

const DAILY_TOTAL = toDailyTotal(PLATFORM_DAILY)

/**
 * 常规体量的部署：几十个群、几百个用户、四个平台都有量。
 *
 * 榜单第四名刻意是 Bot 已经退掉的群：群名查不到，调用点回落成「群组 <群号>」，
 * 头像也拉不到、现场生成一张 dither 顶上。这一行是为了眼睛能看到那种回落排出来什么样。
 */
export const statisticsGlobalBasic: GlobalStatisticsData = {
  generatedAt: '2026-09-29 21:40',

  totalGroups: 37,
  totalUsers: 412,
  // == platformData 四项之和 24713+11842+3187+1526
  totalParses: 41_268,
  activePlatforms: 4,
  statsSince: '2026-03-14',

  // 按 count 降序，与生产端一致；groups / users 是该平台上的去重群数和人数
  platformData: [
    { platform: 'douyin', count: 24_713, groups: 36, users: 389 },
    { platform: 'bilibili', count: 11_842, groups: 31, users: 268 },
    { platform: 'kuaishou', count: 3_187, groups: 19, users: 97 },
    { platform: 'xiaohongshu', count: 1_526, groups: 14, users: 63 }
  ],
  trend: toTrend(DAILY_TOTAL),
  dailyAverage: averageOf(DAILY_TOTAL),
  platformTrend: { dates: TREND_DATES, series: PLATFORM_DAILY },
  // 逐项 == DAILY_TOTAL 里该星期几的平均值：周一 1575/5、周二 1670/5，其余四天各除 4
  weekday: [315, 334, 363.25, 384, 467, 526, 401.75],

  topGroups: [
    {
      groupId: '726482915',
      name: '摸鱼研究所',
      avatar: 'https://p.qlogo.cn/gh/726482915/726482915/640',
      totalParses: 6842,
      uniqueUsers: 58,
      segments: [
        { platform: 'douyin', count: 4210 },
        { platform: 'bilibili', count: 1903 },
        { platform: 'kuaishou', count: 512 },
        { platform: 'xiaohongshu', count: 217 }
      ]
    },
    {
      groupId: '853190472',
      name: 'B站番剧同好会',
      avatar: 'https://p.qlogo.cn/gh/853190472/853190472/640',
      totalParses: 5317,
      uniqueUsers: 44,
      segments: [
        { platform: 'bilibili', count: 3688 },
        { platform: 'douyin', count: 1284 },
        { platform: 'kuaishou', count: 231 },
        { platform: 'xiaohongshu', count: 114 }
      ]
    },
    {
      groupId: '315847206',
      name: '周末去哪儿 · 探店打卡群',
      avatar: 'https://p.qlogo.cn/gh/315847206/315847206/640',
      totalParses: 3964,
      uniqueUsers: 37,
      segments: [
        { platform: 'douyin', count: 2411 },
        { platform: 'xiaohongshu', count: 903 },
        { platform: 'bilibili', count: 486 },
        { platform: 'kuaishou', count: 164 }
      ]
    },
    {
      groupId: '604218873',
      // Bot 已退出这个群，群列表里查不到名字，调用点回落成这个形态，模板不兜底
      name: '群组 604218873',
      // 生产端这格是 buildDitherAvatar 现生成的 PNG data URI；mock 不能 import src/，用同形态的 data URI 占位
      avatar: mockAvatar('6042', 18),
      totalParses: 3128,
      uniqueUsers: 29,
      segments: [
        { platform: 'douyin', count: 2087 },
        { platform: 'kuaishou', count: 641 },
        { platform: 'bilibili', count: 400 }
      ]
    },
    {
      groupId: '178293045',
      name: '二次元发电站',
      avatar: 'https://p.qlogo.cn/gh/178293045/178293045/640',
      totalParses: 2691,
      uniqueUsers: 31,
      segments: [
        { platform: 'bilibili', count: 1842 },
        { platform: 'douyin', count: 749 },
        { platform: 'kuaishou', count: 100 }
      ]
    },
    {
      groupId: '920174863',
      name: '老友记',
      avatar: 'https://p.qlogo.cn/gh/920174863/920174863/640',
      totalParses: 2233,
      uniqueUsers: 26,
      segments: [
        { platform: 'douyin', count: 1608 },
        { platform: 'bilibili', count: 425 },
        { platform: 'kuaishou', count: 142 },
        { platform: 'xiaohongshu', count: 58 }
      ]
    },
    {
      groupId: '467028193',
      name: '键盘侠自习室',
      avatar: 'https://p.qlogo.cn/gh/467028193/467028193/640',
      totalParses: 1876,
      uniqueUsers: 22,
      segments: [
        { platform: 'douyin', count: 1204 },
        { platform: 'bilibili', count: 512 },
        { platform: 'xiaohongshu', count: 160 }
      ]
    },
    {
      groupId: '203981745',
      name: '深夜食堂',
      avatar: 'https://p.qlogo.cn/gh/203981745/203981745/640',
      totalParses: 1542,
      uniqueUsers: 19,
      segments: [
        { platform: 'douyin', count: 1103 },
        { platform: 'kuaishou', count: 287 },
        { platform: 'bilibili', count: 152 }
      ]
    },
    {
      groupId: '781054926',
      name: '胶片与数码摄影交流',
      avatar: 'https://p.qlogo.cn/gh/781054926/781054926/640',
      totalParses: 1207,
      uniqueUsers: 17,
      segments: [
        { platform: 'xiaohongshu', count: 604 },
        { platform: 'douyin', count: 421 },
        { platform: 'bilibili', count: 182 }
      ]
    },
    {
      groupId: '649310278',
      name: '今晚开黑吗',
      avatar: 'https://p.qlogo.cn/gh/649310278/649310278/640',
      totalParses: 986,
      uniqueUsers: 14,
      segments: [
        { platform: 'douyin', count: 712 },
        { platform: 'bilibili', count: 198 },
        { platform: 'kuaishou', count: 76 }
      ]
    }
  ],
  // 之和 == totalGroups 37；「1000+」那档正好是上面榜单的前九名
  sizeBuckets: [
    { label: '1-10', count: 1 },
    { label: '11-50', count: 4 },
    { label: '51-200', count: 7 },
    { label: '201-1000', count: 16 },
    { label: '1000+', count: 9 }
  ],
  // 单调不减、末点 == totalGroups；起点 29 是窗口之前就在用的老群
  groupGrowth: toTrend([
    29, 29, 30, 30, 30, 31, 31,
    31, 32, 32, 32, 33, 33, 33,
    34, 34, 34, 34, 35, 35, 35,
    35, 36, 36, 36, 36, 37, 37,
    37, 37
  ]),
  // cells 之和 == totalUsers 412；绝大多数人只在一个群里轻度使用，热力图左下角最深
  userActivity: {
    xLabels: ['1 个群', '2-3 个群', '4-6 个群', '7-9 个群', '10+ 个群'],
    yLabels: ['<50', '50-200', '200-500', '500-1k', '1k+'],
    cells: [
      [0, 0, 180], [0, 1, 64], [0, 2, 17], [0, 3, 4], [0, 4, 1],
      [1, 0, 48], [1, 1, 39], [1, 2, 15], [1, 3, 6], [1, 4, 2],
      [2, 0, 9], [2, 1, 12], [2, 2, 7], [2, 3, 3],
      [3, 0, 1], [3, 1, 2], [3, 2, 1],
      [4, 4, 1]
    ],
    max: 180
  },
  // count 之和 == totalGroups 37；空档已被生产端裁掉，所以只有三档
  groupActivity: [
    { label: '<20', count: 21, box: [3, 42, 156, 388, 1542] },
    { label: '20-50', count: 12, box: [512, 1876, 2462, 3964, 5317] },
    { label: '50-100', count: 4, box: [1104, 1892, 3218, 5406, 6842] }
  ],
  // count 之和 == totalGroups 37；前两档合计 22 个群，卡片说明里报的就是 22/37 = 59%
  silenceBuckets: [
    { label: '今天', count: 8 },
    { label: '1-7天', count: 14 },
    { label: '8-30天', count: 9 },
    { label: '31-90天', count: 4 },
    { label: '90天+', count: 2 }
  ],
  // 同平台各项之和 ≤ platformData 对应项：形态表是升级后才开始记的，比累计表少一截
  workTypes: [
    { platform: 'douyin', workType: 'video', count: 18_420 },
    { platform: 'douyin', workType: 'gallery', count: 4108 },
    { platform: 'douyin', workType: 'music', count: 892 },
    { platform: 'douyin', workType: 'live', count: 631 },
    { platform: 'douyin', workType: 'collection', count: 412 },
    { platform: 'bilibili', workType: 'video', count: 8734 },
    { platform: 'bilibili', workType: 'bangumi', count: 1204 },
    { platform: 'bilibili', workType: 'dynamic', count: 687 },
    { platform: 'bilibili', workType: 'article', count: 318 },
    { platform: 'bilibili', workType: 'collection', count: 241 },
    { platform: 'kuaishou', workType: 'video', count: 2418 },
    { platform: 'kuaishou', workType: 'gallery', count: 502 },
    { platform: 'kuaishou', workType: 'live', count: 147 },
    { platform: 'xiaohongshu', workType: 'gallery', count: 1012 },
    { platform: 'xiaohongshu', workType: 'video', count: 386 },
    { platform: 'xiaohongshu', workType: 'article', count: 74 }
  ],
  // 之和 23811 < totalParses：只有采到耗时的那部分解析进 metrics。两端连续为空的档已被生产端裁掉
  metrics: [
    {
      metric: 'duration',
      buckets: [
        { label: '<0.5s', upper: '≤0.5s', count: 412 },
        { label: '0.5-1s', upper: '≤1s', count: 2183 },
        { label: '1-2s', upper: '≤2s', count: 6847 },
        { label: '2-3s', upper: '≤3s', count: 5219 },
        { label: '3-5s', upper: '≤5s', count: 4103 },
        { label: '5-10s', upper: '≤10s', count: 2874 },
        { label: '10-20s', upper: '≤20s', count: 1318 },
        { label: '20-30s', upper: '≤30s', count: 546 },
        { label: '30-60s', upper: '≤60s', count: 238 },
        { label: '1-3min', upper: '≤3min', count: 71 }
      ]
    }
  ],

  mediaMetrics: {
    // == platforms 四项之和 2410+1432+205+312
    mediaCount: 4359,
    videoCount: 3648,
    audioCount: 36,
    // == platforms 四项之和，也 == videoDurationMs + audioDurationMs
    totalDurationMs: 493_531_500,
    videoDurationMs: 485_791_500,
    audioDurationMs: 7_740_000,
    // 快手、小红书的解析路径拿不到时长，只有抖音 + B站的条目进分母；== videoCount + audioCount
    durationSamples: 3684,
    // 493_531_500 / 3684，取整
    averageDurationMs: 133_966,
    // == bilibili 那条的 maxDurationMs（两个平台里更长的那个）
    maxDurationMs: 7_215_000,
    // == platforms 四项之和
    totalBytes: 83_734_400_000,
    averageProcessingMs: 4270,
    successRate: 0.968,
    platforms: {
      douyin: {
        mediaCount: 2410,
        totalDurationMs: 87_125_500,
        durationSamples: 2263,
        averageDurationMs: 38_500,
        maxDurationMs: 598_000,
        totalBytes: 19_812_400_000
      },
      bilibili: {
        mediaCount: 1432,
        totalDurationMs: 406_406_000,
        durationSamples: 1421,
        averageDurationMs: 286_000,
        maxDurationMs: 7_215_000,
        totalBytes: 61_340_000_000
      },
      // 快手、小红书当前的解析路径拿不到时长字段，averageDurationMs / maxDurationMs 必须整个缺省、不能写 0：模板按 undefined 决定那两格渲不渲染，补个 0 会被读成「解析出了空视频」
      kuaishou: { mediaCount: 205, totalDurationMs: 0, durationSamples: 0, totalBytes: 1_640_000_000 },
      xiaohongshu: { mediaCount: 312, totalDurationMs: 0, durationSamples: 0, totalBytes: 942_000_000 }
    }
  }
}

/** 大号部署的逐日分平台次数：只有抖音和 B站有量，快手 / 小红书一条都没有，所以连序列都不出现 */
const LONG_PLATFORM_DAILY: PlatformTrendSeries[] = [
  {
    platform: 'douyin',
    values: [
      251_774, 268_430, 289_112, 297_640, 331_508, 350_118, 302_447,
      256_019, 272_845, 293_677, 302_188, 336_942, 355_703, 307_126,
      260_338, 277_412, 298_310, 306_819, 342_471, 361_394, 311_885,
      264_731, 282_061, 303_026, 311_532, 348_097, 367_193, 316_726,
      269_200, 286_793
    ]
  },
  {
    platform: 'bilibili',
    values: [
      46_332, 49_187, 53_387, 54_902, 61_274, 65_172, 55_918,
      47_118, 50_021, 54_273, 55_814, 62_291, 66_251, 56_847,
      47_918, 50_870, 55_175, 56_742, 63_326, 67_349, 57_792,
      48_732, 51_734, 56_093, 57_686, 64_380, 68_466, 58_754,
      49_560, 52_613
    ]
  }
]

const LONG_DAILY_TOTAL = toDailyTotal(LONG_PLATFORM_DAILY)

/**
 * 大号数据 + 超长文本：总解析进位到「亿」、群名是断不开的长串、快手小红书一条都没有。
 *
 * 三个榜单条目各盯一种排版风险：整串字母 + emoji 的群名（`break-all` 没生效就会撑破卡片）、
 * 超长中文频道名（截断和换行）、以及 QQBot 频道那种超出 `Number.MAX_SAFE_INTEGER`
 * 的群号被当成名字回落时的不可断长串。
 * `trendCompleteFrom` 与群历史生产入口一样缺省，不据此推断记录完整。
 */
export const statisticsGlobalLongText: GlobalStatisticsData = {
  generatedAt: '2026-09-29 21:40',

  totalGroups: 1284,
  totalUsers: 96_357,
  // == platformData 两项之和 86_420_317 + 16_153_524
  totalParses: 102_573_841,
  activePlatforms: 2,
  statsSince: '2025-03-02',

  platformData: [
    { platform: 'douyin', count: 86_420_317, groups: 1271, users: 94_108 },
    { platform: 'bilibili', count: 16_153_524, groups: 903, users: 61_442 }
  ],
  trend: toTrend(LONG_DAILY_TOTAL),
  dailyAverage: averageOf(LONG_DAILY_TOTAL),
  platformTrend: { dates: TREND_DATES, series: LONG_PLATFORM_DAILY },
  // 同上，逐项 == LONG_DAILY_TOTAL 里该星期几的平均值
  weekday: [308_344.4, 328_393.2, 350_763.25, 360_830.75, 402_572.25, 425_411.5, 366_873.75],

  topGroups: [
    {
      groupId: '726482915',
      // 整串没有空格的字母 + emoji，默认 overflow-wrap 断不开，专门看 break-all 有没有生效
      name: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA🐟🐟🐟🐟🐟🐟',
      avatar: mockAvatar('长群名', 200),
      totalParses: 41_208_663,
      uniqueUsers: 38_412,
      segments: [
        { platform: 'douyin', count: 35_902_118 },
        { platform: 'bilibili', count: 5_306_545 }
      ]
    },
    {
      groupId: '853190472',
      name: '【官方】短视频解析交流频道｜每日分享抖音B站快手小红书热门作品与使用答疑｜禁止广告违者踢出',
      avatar: mockAvatar('频道', 160),
      totalParses: 28_417_905,
      uniqueUsers: 26_183,
      segments: [
        { platform: 'douyin', count: 24_118_442 },
        { platform: 'bilibili', count: 4_299_463 }
      ]
    },
    {
      // QQBot 频道的群号超出 Number 安全整数，一路都得按字符串走，落到名字上就是一条断不开的数字串
      groupId: '144115218677563095',
      name: '群组 144115218677563095',
      avatar: mockAvatar('1441', 86),
      totalParses: 12_873_940,
      uniqueUsers: 11_047,
      segments: [
        { platform: 'douyin', count: 9_655_455 },
        { platform: 'bilibili', count: 3_218_485 }
      ]
    }
  ],
  // 之和 == totalGroups 1284
  sizeBuckets: [
    { label: '1-10', count: 63 },
    { label: '11-50', count: 142 },
    { label: '51-200', count: 318 },
    { label: '201-1000', count: 472 },
    { label: '1000+', count: 289 }
  ],
  groupGrowth: toTrend([
    1249, 1250, 1252, 1253, 1255, 1258, 1259,
    1260, 1261, 1263, 1264, 1266, 1268, 1269,
    1270, 1271, 1272, 1274, 1275, 1277, 1278,
    1279, 1280, 1280, 1281, 1282, 1283, 1283,
    1284, 1284
  ]),
  // cells 之和 == totalUsers 96_357；五档全有人，热力图的色阶跨度也就拉到最大
  userActivity: {
    xLabels: ['1 个群', '2-3 个群', '4-6 个群', '7-9 个群', '10+ 个群'],
    yLabels: ['<50', '50-200', '200-500', '500-1k', '1k+'],
    cells: [
      [0, 0, 39_968], [0, 1, 22_174], [0, 2, 7431], [0, 3, 2108], [0, 4, 617],
      [1, 0, 9142], [1, 1, 6318], [1, 2, 2874], [1, 3, 941], [1, 4, 288],
      [2, 0, 1683], [2, 1, 1204], [2, 2, 614], [2, 3, 231], [2, 4, 74],
      [3, 0, 281], [3, 1, 196], [3, 2, 88], [3, 3, 31],
      [4, 0, 42], [4, 1, 29], [4, 2, 14], [4, 3, 6], [4, 4, 3]
    ],
    max: 39_968
  },
  // count 之和 == totalGroups 1284；五档全有群，箱线图的纵轴跨五个量级
  groupActivity: [
    { label: '<20', count: 704, box: [1, 38, 217, 946, 8412] },
    { label: '20-50', count: 381, box: [312, 2104, 9873, 41_208, 186_432] },
    { label: '50-100', count: 142, box: [4106, 28_417, 112_804, 903_118, 2_418_663] },
    { label: '100-300', count: 47, box: [88_204, 412_663, 1_908_442, 6_204_118, 12_873_940] },
    { label: '300+', count: 10, box: [2_106_338, 8_417_905, 18_204_663, 31_118_442, 41_208_663] }
  ],
  // count 之和 == totalGroups 1284
  silenceBuckets: [
    { label: '今天', count: 214 },
    { label: '1-7天', count: 483 },
    { label: '8-30天', count: 361 },
    { label: '31-90天', count: 148 },
    { label: '90天+', count: 78 }
  ],
  // 这份 mock 里同平台各项之和正好 == platformData 对应项：假设形态表从第一天起就记全了
  workTypes: [
    { platform: 'douyin', workType: 'video', count: 71_204_118 },
    { platform: 'douyin', workType: 'gallery', count: 12_418_663 },
    { platform: 'douyin', workType: 'music', count: 1_903_442 },
    { platform: 'douyin', workType: 'live', count: 894_094 },
    { platform: 'bilibili', workType: 'video', count: 11_842_663 },
    { platform: 'bilibili', workType: 'bangumi', count: 2_418_104 },
    { platform: 'bilibili', workType: 'dynamic', count: 1_204_442 },
    { platform: 'bilibili', workType: 'article', count: 688_315 }
  ],
  metrics: [
    {
      metric: 'duration',
      buckets: [
        { label: '<0.5s', upper: '≤0.5s', count: 1_204_118 },
        { label: '0.5-1s', upper: '≤1s', count: 8_417_663 },
        { label: '1-2s', upper: '≤2s', count: 24_118_442 },
        { label: '2-3s', upper: '≤3s', count: 21_904_338 },
        { label: '3-5s', upper: '≤5s', count: 18_663_104 },
        { label: '5-10s', upper: '≤10s', count: 14_208_775 },
        { label: '10-20s', upper: '≤20s', count: 7_418_206 },
        { label: '20-30s', upper: '≤30s', count: 3_102_441 },
        { label: '30-60s', upper: '≤60s', count: 1_418_663 },
        { label: '1-3min', upper: '≤3min', count: 412_088 }
      ]
    }
  ],

  // 大号那几个字节数 / 时长会把 media-format.ts 的 valueSizeClass 压到最小那一档，缩到几号字才装得下看这里
  mediaMetrics: {
    // == platforms 之和 74_118_663 + 15_204_118
    mediaCount: 89_322_781,
    videoCount: 82_418_663,
    audioCount: 604_118,
    // == platforms 之和，也 == videoDurationMs + audioDurationMs
    totalDurationMs: 7_087_891_911_000,
    videoDurationMs: 6_979_150_671_000,
    audioDurationMs: 108_741_240_000,
    // == videoCount + audioCount
    durationSamples: 83_022_781,
    // 7_087_891_911_000 / 83_022_781，取整
    averageDurationMs: 85_373,
    // == bilibili 那条的 maxDurationMs
    maxDurationMs: 18_412_000,
    // == platforms 之和
    totalBytes: 2_497_081_781_546,
    averageProcessingMs: 5140,
    successRate: 0.9834,
    platforms: {
      douyin: {
        mediaCount: 74_118_663,
        // 68_204_118 × 42_000，整除
        totalDurationMs: 2_864_572_956_000,
        durationSamples: 68_204_118,
        averageDurationMs: 42_000,
        maxDurationMs: 1_204_000,
        totalBytes: 612_418_663_104
      },
      bilibili: {
        mediaCount: 15_204_118,
        // 14_818_663 × 285_000，整除
        totalDurationMs: 4_223_318_955_000,
        durationSamples: 14_818_663,
        averageDurationMs: 285_000,
        maxDurationMs: 18_412_000,
        totalBytes: 1_884_663_118_442
      },
      // 这两个平台一条都没解析过，全 0；平均值同样必须缺省而不是 0
      kuaishou: { mediaCount: 0, totalDurationMs: 0, durationSamples: 0, totalBytes: 0 },
      xiaohongshu: { mediaCount: 0, totalDurationMs: 0, durationSamples: 0, totalBytes: 0 }
    }
  }
}

export const statisticsGlobalGroupEmpty: GlobalStatisticsData = {
  generatedAt: '2026-09-29 21:40',
  totalGroups: 0,
  totalUsers: 0,
  totalParses: 0,
  activePlatforms: 0,
  platformData: [],
  trend: toTrend([]),
  dailyAverage: 0,
  platformTrend: { dates: TREND_DATES, series: [] },
  weekday: [0, 0, 0, 0, 0, 0, 0],
  topGroups: [],
  sizeBuckets: statisticsGlobalBasic.sizeBuckets.map((bucket) => ({ ...bucket, count: 0 })),
  groupGrowth: toTrend([]),
  userActivity: {
    xLabels: statisticsGlobalBasic.userActivity.xLabels,
    yLabels: statisticsGlobalBasic.userActivity.yLabels,
    cells: [],
    max: 0
  },
  groupActivity: [],
  silenceBuckets: statisticsGlobalBasic.silenceBuckets.map((bucket) => ({ ...bucket, count: 0 })),
  workTypes: [],
  metrics: []
}
