/**
 * 「群组解析统计」(`#kkk解析统计`) 的开发面板 mock。
 *
 * 关于不用 `defineMock`、以及导出名为什么带模板前缀，见 other/runtime/mock.ts 顶部的说明。
 *
 * 数字不是随手填的，几条**语义不变式**必须成立，否则面板上看着正常、
 * 却和真实生产数据长得不一样，排版和「合不合理」两件事就都验不了：
 *
 * 1. `groupTotalParses` == `platformData` 各项 `count` 之和；
 * 2. 每个 `topUsers[].count` == 它自己 `segments` 之和（行和）。但 `topUsers` 是
 *    生产端 `.slice(0, TOP_USER_LIMIT)` 截出来的，所以它的平台**列和只 ≤**
 *    `platformData` 对应项 —— 写成相等是假不变式；
 * 3. `hourly` 与 `platformHourly` 同源（同一批 ParseEvent 的两种切法），必须逐小时相等，
 *    总和又 == `workTypes` 各项之和；
 * 4. `metrics` 各桶之和 ≤ `hourly` 总和 —— 只有采到耗时的那部分事件进 metrics；
 * 5. `trend` 各点之和 ≤ `groupTotalParses` —— 趋势只覆盖近 30 天，总数是从装插件起的累计；
 * 6. `weekday` 是**日均**量纲（生产端 `buildWeekdayAverages` 除掉了该星期几在窗口里出现的次数），
 *    它不与任何总数相等，取 `trend` 的量级即可；精确推导是聚合层单测的判据，不是这里的；
 * 7. `mediaMetrics.platforms` 的 mediaCount / totalDurationMs / totalBytes 加起来
 *    == 顶层的同名字段；`durationSamples` 同理，且 == `videoCount + audioCount`
 *    （只有视频和音频带时长，图片不带）。
 *
 * 所有时长单位都是**毫秒**，格式化（`1h23m` / `45s`）是模板的事。
 */
import { mockAvatar } from '../../_mock/media'
import type { GroupStatisticsData } from './components/types'

/** 近 30 天窗口的日期，与生产端 `buildDateWindow(30)` 同口径（升序、UTC 日） */
const TREND_DATES = [
  '2026-08-31', '2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05',
  '2026-09-06', '2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11',
  '2026-09-12', '2026-09-13', '2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17',
  '2026-09-18', '2026-09-19', '2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23',
  '2026-09-24', '2026-09-25', '2026-09-26', '2026-09-27', '2026-09-28', '2026-09-29'
]

/** 把逐日次数套到日期窗口上；窗口长度固定 30，缺的天补 0 是生产端的行为 */
const toTrend = (counts: number[]) => TREND_DATES.map((date, index) => ({ date, count: counts[index] ?? 0 }))

/**
 * 完整形态：七个维度全都有数，两个可选区块（群头像/人数、媒体统计）也都带上。
 *
 * 排行第三名刻意用 QQBot 的 32 位 openid：那种 ID 拼不出 QQ 头像直链，生产端会就地
 * 生成一张 dither 头像顶上（`buildDitherAvatar`），`name` 也是调用点截断成头尾的形态。
 * 这一行是为了眼睛能看到「生成头像 + 昵称被截断」排出来什么样 —— 全填 QQ 号永远测不到。
 */
export const groupFull: GroupStatisticsData = {
  groupId: '114514114',
  groupName: '抖音B站解析测试群',
  groupMemberCount: 486,
  groupAvatar: 'https://p.qlogo.cn/gh/114514114/114514114/640',
  generatedAt: '2026-09-29 21:40',

  // == platformData 四项之和 1836+742+233+108
  groupTotalParses: 2919,
  groupUniqueUsers: 21,
  // 2919 / 21，整除
  parsesPerUser: 139,
  activeDays: 23,
  topPlatform: 'douyin',

  // 按 count 降序，与生产端一致；users 是该平台上的去重人数，不会超过 groupUniqueUsers
  platformData: [
    { platform: 'douyin', count: 1836, users: 21 },
    { platform: 'bilibili', count: 742, users: 14 },
    { platform: 'kuaishou', count: 233, users: 6 },
    { platform: 'xiaohongshu', count: 108, users: 4 }
  ],
  // 前 7 天全 0：这个群是升级几天后才开始有按天记录的，生产端补 0 而不是不给点
  trend: toTrend([
    0, 0, 0, 0, 0, 0, 0,
    31, 44, 52, 38, 61, 73, 88, 95, 42, 35, 47, 56,
    64, 79, 91, 33, 29, 41, 48, 37, 26, 18, 14
  ]),
  // 全局日均比本群日均（≈38）高一个量级，趋势图的参照虚线才落在图外顶上，能看到越界那支分支
  globalDailyAverage: 428.6,

  topUsers: [
    {
      userId: '114514',
      name: '芝士雪豹',
      count: 591,
      segments: [
        { platform: 'douyin', count: 412 },
        { platform: 'bilibili', count: 156 },
        { platform: 'kuaishou', count: 23 }
      ],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=114514&s=640'
    },
    {
      userId: '1919810',
      name: '今天也不想写代码',
      count: 385,
      segments: [
        { platform: 'douyin', count: 288 },
        { platform: 'bilibili', count: 97 }
      ],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=1919810&s=640'
    },
    {
      // QQBot 适配器给的是一长串 openid，不是纯数字 uin
      userId: 'A1B2C3D4E5F60718293A4B5C6D7E8F90',
      // 取不到群名片时由调用点回落成截断后的 userId（头 6 位 + … + 尾 4 位），模板不兜底
      name: 'A1B2C3…8F90',
      count: 235,
      segments: [
        { platform: 'douyin', count: 201 },
        { platform: 'xiaohongshu', count: 34 }
      ],
      // 生产端这格是 buildDitherAvatar 现生成的 PNG data URI；mock 不能 import src/，用同形态的 data URI 占位
      avatar: mockAvatar('A1B2', 18)
    },
    {
      userId: '2233445566',
      name: '摸鱼一号机',
      count: 230,
      segments: [
        { platform: 'bilibili', count: 178 },
        { platform: 'douyin', count: 52 }
      ],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=2233445566&s=640'
    },
    {
      userId: '888999000',
      name: '路过的咸鱼',
      count: 196,
      segments: [
        { platform: 'douyin', count: 143 },
        { platform: 'kuaishou', count: 41 },
        { platform: 'xiaohongshu', count: 12 }
      ],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=888999000&s=640'
    }
  ],

  // 逐项 == 下面 platformHourly 四个平台同小时之和；总和 864
  hourly: [
    18, 11, 6, 3, 2, 1, 4, 9, 21, 28, 34, 39,
    52, 47, 43, 38, 41, 46, 58, 67, 79, 88, 71, 58
  ],
  // 日均量纲：周六最高、周日回落，是群聊的常见形状
  weekday: [42.6, 35.2, 38.8, 41.4, 47.3, 52.8, 31.5],
  // 平台顺序跟 platformData（生产端是在它上面 flatMap 出来的）
  platformHourly: [
    {
      platform: 'douyin',
      values: [11, 7, 4, 2, 1, 1, 3, 6, 14, 18, 22, 25, 33, 30, 27, 24, 26, 29, 37, 43, 50, 56, 45, 37]
    },
    {
      platform: 'bilibili',
      values: [5, 3, 2, 1, 1, 0, 1, 2, 5, 7, 8, 9, 13, 12, 11, 10, 10, 12, 15, 17, 20, 22, 18, 15]
    },
    {
      platform: 'kuaishou',
      values: [1, 1, 0, 0, 0, 0, 0, 1, 1, 2, 3, 3, 4, 3, 3, 3, 3, 3, 4, 5, 6, 7, 5, 4]
    },
    {
      platform: 'xiaohongshu',
      values: [1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 2, 2, 2, 2, 1, 2, 2, 2, 2, 3, 3, 3, 2]
    }
  ],
  // 之和 == hourly 之和 864；视频独大是真实形态，树图就是为这个形状选的
  workTypes: [
    { workType: 'video', count: 612 },
    { workType: 'gallery', count: 143 },
    { workType: 'collection', count: 48 },
    { workType: 'music', count: 26 },
    { workType: 'live', count: 19 },
    { workType: 'article', count: 11 },
    { workType: 'dynamic', count: 4 },
    { workType: 'bangumi', count: 1 }
  ],
  // 之和 811 < 864：剩下 53 次解析没采到耗时。两端连续为空的档已被生产端裁掉，这里照裁剪后的形态给
  metrics: [
    {
      metric: 'duration',
      buckets: [
        { label: '<0.5s', upper: '≤0.5s', count: 12 },
        { label: '0.5-1s', upper: '≤1s', count: 84 },
        { label: '1-2s', upper: '≤2s', count: 231 },
        { label: '2-3s', upper: '≤3s', count: 178 },
        { label: '3-5s', upper: '≤5s', count: 143 },
        { label: '5-10s', upper: '≤10s', count: 92 },
        { label: '10-20s', upper: '≤20s', count: 41 },
        { label: '20-30s', upper: '≤30s', count: 18 },
        { label: '30-60s', upper: '≤60s', count: 9 },
        { label: '1-3min', upper: '≤3min', count: 3 }
      ]
    }
  ],

  globalTotalGroups: 37,
  globalTotalParses: 41_268,

  // 三个大号数字刻意落在不同的字符长度档，好让 media-format.ts 的 valueSizeClass 降档分支都能被看到一次
  mediaMetrics: {
    // 1782 + 698 + 214 + 587，一次解析可能产出多条（图集里每张各算一条），所以比 2919 次解析的比例关系不固定
    mediaCount: 3281,
    videoCount: 2258,
    audioCount: 44,
    // 67_368_000 + 32_108_000，快手/小红书两边都是 0
    totalDurationMs: 99_476_000,
    // 97_604_000 + 1_872_000 == totalDurationMs
    videoDurationMs: 97_604_000,
    audioDurationMs: 1_872_000,
    // 1604 + 698 == videoCount + audioCount：只有视频和音频带时长，图片不带
    durationSamples: 2302,
    // 99_476_000 / 2302，取整
    averageDurationMs: 43_213,
    // == bilibili 那条的 maxDurationMs（两个平台里更长的那个）
    maxDurationMs: 214_000,
    // == platforms 四项之和 4_764_729_344+5_153_960_755+337_641_472+811_597_824
    totalBytes: 11_067_929_395,
    averageProcessingMs: 4_870,
    // (2919 - 84) / 2919
    successRate: 0.9712,
    platforms: {
      douyin: {
        mediaCount: 1782,
        totalDurationMs: 67_368_000,
        // 1782 条里 178 条是图文作品，没有时长；分母只算真拿到时长的那 1604 条
        durationSamples: 1604,
        // 67_368_000 / 1604，整除
        averageDurationMs: 42_000,
        maxDurationMs: 186_000,
        // 4.4GB / 1122 分 ≈ 566 kbps，抖音正常码率
        totalBytes: 4_764_729_344
      },
      bilibili: {
        mediaCount: 698,
        totalDurationMs: 32_108_000,
        durationSamples: 698,
        // 32_108_000 / 698，整除
        averageDurationMs: 46_000,
        maxDurationMs: 214_000,
        // 4.8GB / 535 分 ≈ 1284 kbps，B 站码率比抖音高一档，符合实际
        totalBytes: 5_153_960_755
      },
      // 快手、小红书当前的解析路径拿不到时长字段，averageDurationMs / maxDurationMs 必须整个缺省、不能写 0：模板按 undefined 决定那两格渲不渲染，补个 0 会被读成「解析出了空视频」
      kuaishou: {
        mediaCount: 214,
        totalDurationMs: 0,
        durationSamples: 0,
        // 322MB / 214 条 ≈ 1.5MB 每条
        totalBytes: 337_641_472
      },
      xiaohongshu: {
        mediaCount: 587,
        totalDurationMs: 0,
        durationSamples: 0,
        // 774MB / 587 条 ≈ 1.32MB 每条，图文为主所以单条比快手小
        totalBytes: 811_597_824
      }
    }
  }
}

/**
 * 刚升级上来的老群：老表（`Statistics`）里攒了几千次，四张新表一行都没有。
 *
 * 这是绝大多数老用户升到这个版本后第一次看海报的样子，也是最容易排版翻车的形态 ——
 * 上半屏数字很大、下半屏七个维度全空。组件那边靠 `EmptyChart` + 「本次升级起累计」的
 * 说明把空维度解释清楚（而不是整块隐藏，那会让人以为功能没做）。
 * 媒体统计同样是新表，一并缺省。
 */
export const groupFresh: GroupStatisticsData = {
  groupId: '987654321',
  groupName: '老群升级现场',
  groupMemberCount: 312,
  groupAvatar: 'https://p.qlogo.cn/gh/987654321/987654321/640',
  generatedAt: '2026-09-29 21:40',

  // == 1104+486+77+33
  groupTotalParses: 1700,
  groupUniqueUsers: 17,
  // 1700 / 17，整除
  parsesPerUser: 100,
  // 按天记录从升级那天才开始，一天都还没攒满
  activeDays: 0,
  topPlatform: 'douyin',

  platformData: [
    { platform: 'douyin', count: 1104, users: 16 },
    { platform: 'bilibili', count: 486, users: 11 },
    { platform: 'kuaishou', count: 77, users: 4 },
    { platform: 'xiaohongshu', count: 33, users: 2 }
  ],
  // 窗口照样是 30 天，只是每天都 0 —— 生产端补的就是这个形状，不是空数组
  trend: toTrend([]),
  globalDailyAverage: 0,

  // 老表里有的，升级后第一眼就能看到，所以排行不空
  topUsers: [
    {
      userId: '10086',
      name: '群主',
      count: 428,
      segments: [
        { platform: 'douyin', count: 331 },
        { platform: 'bilibili', count: 97 }
      ],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=10086&s=640'
    },
    {
      userId: '10010',
      name: '天天发抖音的',
      count: 306,
      segments: [
        { platform: 'douyin', count: 289 },
        { platform: 'kuaishou', count: 17 }
      ],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=10010&s=640'
    },
    {
      userId: '10000',
      name: '只看B站',
      count: 174,
      segments: [{ platform: 'bilibili', count: 174 }],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=10000&s=640'
    }
  ],

  hourly: new Array(24).fill(0),
  weekday: new Array(7).fill(0),
  platformHourly: [],
  workTypes: [],
  metrics: [],

  globalTotalGroups: 37,
  globalTotalParses: 41_268
}

/**
 * 最小形态：数据量极小，可选区块一个不传。
 *
 * 新装用户刚用了十来次的样子 —— `groupAvatar` / `groupMemberCount` / `mediaMetrics`
 * 全缺省，新维度也还是空的。和 groupFresh 的区别在数量级：这里连 KPI 都是个位数，
 * 验的是「大字号卡片只有一位数」时的排版，以及三条 falsy 分支同时走到时版面会不会塌。
 */
export const groupMinimal: GroupStatisticsData = {
  groupId: '233666888',
  groupName: '前端摸鱼研究所',
  generatedAt: '2026-09-29 21:40',

  // == 6 + 3 + 1
  groupTotalParses: 10,
  groupUniqueUsers: 3,
  // 10 / 3
  parsesPerUser: 3.33,
  activeDays: 2,
  topPlatform: 'douyin',

  // 这个群没人发过快手链接，生产端不会给出 count 为 0 的行，所以这里只有三项
  platformData: [
    { platform: 'douyin', count: 6, users: 3 },
    { platform: 'bilibili', count: 3, users: 2 },
    { platform: 'xiaohongshu', count: 1, users: 1 }
  ],
  trend: toTrend([
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 6, 4
  ]),
  globalDailyAverage: 428.6,

  topUsers: [
    {
      userId: '556677',
      name: '新群友A',
      count: 5,
      segments: [
        { platform: 'douyin', count: 4 },
        { platform: 'bilibili', count: 1 }
      ],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=556677&s=640'
    },
    {
      userId: '778899',
      name: '新群友B',
      count: 3,
      segments: [
        { platform: 'bilibili', count: 2 },
        { platform: 'xiaohongshu', count: 1 }
      ],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=778899&s=640'
    },
    {
      userId: '990011',
      name: '新群友C',
      count: 2,
      segments: [{ platform: 'douyin', count: 2 }],
      avatar: 'https://q1.qlogo.cn/g?b=qq&nk=990011&s=640'
    }
  ],

  // 只在 20 时和 21 时各有几次，验极稀疏时极坐标图还画不画得出来
  hourly: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 6, 4, 0, 0],
  weekday: [0, 0, 0, 0, 0, 5, 5],
  platformHourly: [
    {
      platform: 'douyin',
      values: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 2, 0, 0]
    },
    {
      platform: 'bilibili',
      values: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 0, 0]
    },
    {
      platform: 'xiaohongshu',
      values: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0]
    }
  ],
  // 之和 == hourly 之和 10
  workTypes: [
    { workType: 'video', count: 8 },
    { workType: 'gallery', count: 2 }
  ],
  // 只有 7 次采到了耗时；档位少到只剩三档时曲线会退化成几段直线，那是真实形态
  metrics: [
    {
      metric: 'duration',
      buckets: [
        { label: '1-2s', upper: '≤2s', count: 3 },
        { label: '2-3s', upper: '≤3s', count: 3 },
        { label: '3-5s', upper: '≤5s', count: 1 }
      ]
    }
  ],

  globalTotalGroups: 37,
  globalTotalParses: 41_268
}
