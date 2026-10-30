/**
 * 「抖音合集选集」(`douyin/mix`) 的开发面板 mock。
 *
 * 形状照抄 src/module/platform/douyin/parse/mix-work.ts 的 buildDouyinMixPayload：
 * 计数是裸数（模板自己拆成「万」「亿」），`duration` 是毫秒，`episodes` 按展示顺序最新一集在前，
 * 每页 15 集由 `posterPage` 选页；`timeoutSeconds` 画进有效期说明，不是正数时模板按 120 秒兜底。
 */
import { mockAvatar, mockImage } from '../../_mock/media'
import type { DouyinMixData } from './components/types'

type Episode = DouyinMixData['episodes'][number]

const playletDesc = '被退婚的外卖员意外继承百亿家产，他决定先瞒着所有人，把欺负过他的人一个个请回公司上班。'

// 短剧每集文案相同，单元格不画它（封面 alt 是「第 N 集」）；简介段画的是同一句，所以文本可达性照样查得住
const playletEpisode = (n: number): Episode => ({
  episode: n,
  aweme_id: `73801234560${String(n).padStart(4, '0')}`,
  title: playletDesc,
  duration: (90 + (n * 17) % 60) * 1000,
  cover: mockImage('合集方图', 600, 600, 20),
  originCover: mockImage(`第${n}集`, 540, 720, (n * 29) % 360)
})

// 40 集里接口没返回第 7 集：第 3 页与版权栏列出缺集号；共 39 项，第 3 页只剩 9 格，5 列只空一格不画收尾块
const playletEpisodes = Array.from({ length: 40 }, (_, i) => 40 - i).filter((n) => n !== 7).map(playletEpisode)

export const douyinMixPlaylet: DouyinMixData = {
  kind: 'playlet',
  mix_name: '逆袭之路',
  image_url: mockImage('短剧海报', 600, 900, 350),
  desc: playletDesc,
  // 计划 60 集、更新到 40：眉题出「共 60 集 · 更新至第 40 集」，版权栏出「已列出 39 / 60 集」
  total_episode: 60,
  updated_to_episode: 40,
  author: { nickname: '星月短剧', avatar: mockAvatar('星月短剧', 330), short_id: 'xingyue_drama', follower_count: 2873456, verified: true },
  statistics: { play_count: 1234567890, digg_count: 45678901, collect_count: 3456789 },
  episodes: playletEpisodes,
  timeoutSeconds: 120,
  selectionMode: 'text',
  posterPage: 1,
  posterPageSize: 15
}

export const douyinMixPlayletMiddle: DouyinMixData = { ...douyinMixPlaylet, posterPage: 2 }

export const douyinMixPlayletLast: DouyinMixData = { ...douyinMixPlaylet, posterPage: 3 }

const collectionTitles = ['红烧肉不放一滴水', '十分钟番茄炒蛋', '电饭煲焖排骨饭', '凉拌黄瓜的灵魂料汁', '可乐鸡翅零失败', '清蒸鲈鱼去腥要点', '酸辣土豆丝怎么切', '麻婆豆腐家庭版', '蒜蓉西兰花', '糖醋里脊外酥里嫩', '葱油拌面', '一锅出的腊肠煲仔饭']

const collectionEpisode = (n: number, title: string): Episode => ({
  episode: n,
  aweme_id: `74102345670${String(n).padStart(4, '0')}`,
  title,
  duration: (180 + (n * 41) % 240) * 1000,
  cover: mockImage(`第${n}集`, 600, 600, (n * 31) % 360),
  originCover: mockImage(`第${n}集竖版`, 540, 960, (n * 31) % 360)
})

// 普通合集、按钮模式：键盘示意只有数字键，没有跳转与翻页；12 集单页正好 4 行不补收尾块，无简介、作者未认证
export const douyinMixCollectionButton: DouyinMixData = {
  kind: 'collection',
  mix_name: '周末厨房 · 家常菜',
  image_url: mockImage('合集封面', 600, 600, 30),
  desc: '',
  total_episode: 12,
  updated_to_episode: 12,
  author: { nickname: '阿杰的小厨房', avatar: mockAvatar('阿杰', 40), short_id: '58372910', follower_count: 8642, verified: false },
  statistics: { play_count: 3456789, digg_count: 123456, collect_count: 45678 },
  episodes: Array.from({ length: 12 }, (_, i) => 12 - i).map((n) => collectionEpisode(n, collectionTitles[n - 1])),
  timeoutSeconds: 120,
  selectionMode: 'button',
  posterPage: 1,
  posterPageSize: 15
}

// 合集名超过 24 字走最小字号档；一集标题长到 line-clamp-3 截断，一集标题为空回退「未命名视频」；5 集单页余一格画「只有这一页」
export const douyinMixCollectionLongTitle: DouyinMixData = {
  ...douyinMixCollectionButton,
  mix_name: '城市骑行路线全收录：从外滩到滨江的二十条夜骑线路合集',
  total_episode: 5,
  updated_to_episode: 5,
  episodes: [
    collectionEpisode(5, '第五条：沿着黄浦江一路向南，经过老码头、船厂旧址和三座跨江大桥，最后在滨江公园的草坪上看日出'),
    collectionEpisode(4, ''),
    collectionEpisode(3, '武康路梧桐区慢骑'),
    collectionEpisode(2, '苏州河十八湾'),
    collectionEpisode(1, '出发前的装备清单')
  ],
  selectionMode: 'text'
}

const noCoverDesc = '穿越回古代的厨师靠一手川菜在京城站稳脚跟。'

// 合集封面、每集封面、作者头像全空：AmbientCover 与 EnhancedImage 的占位分支
export const douyinMixNoCover: DouyinMixData = {
  ...douyinMixPlaylet,
  mix_name: '重生之我在古代开饭馆当掌柜：第二季',
  image_url: '',
  desc: noCoverDesc,
  total_episode: 3,
  updated_to_episode: 3,
  author: { ...douyinMixPlaylet.author, avatar: '' },
  episodes: [3, 2, 1].map((n) => ({ ...playletEpisode(n), title: noCoverDesc, cover: '', originCover: '' }))
}

// 上千集的 mock 共用一张占位图，免得每集各生成一串 data URI
const sharedPlayletCover = mockImage('短剧单集', 540, 720, 300)

// 短剧没有计划集数（total_episode 0）、按钮模式、1006 集：4 位集号收小字号，键盘有「跳转到第x页」与「下一页」
export const douyinMixPlayletHuge: DouyinMixData = {
  ...douyinMixPlaylet,
  total_episode: 0,
  updated_to_episode: 1006,
  episodes: Array.from({ length: 1006 }, (_, i): Episode => {
    const n = 1006 - i
    return { episode: n, aweme_id: `75201234560${String(n).padStart(4, '0')}`, title: playletDesc, duration: (90 + (n * 17) % 60) * 1000, cover: sharedPlayletCover, originCover: sharedPlayletCover }
  }),
  selectionMode: 'button'
}

// 1006 集共 68 页，末页只剩第 1 集：区间写「第 1 集」，键盘只有「上一页」，5 列空 4 格画按钮模式的收尾块
export const douyinMixPlayletHugeLast: DouyinMixData = { ...douyinMixPlayletHuge, posterPage: 68 }

const sharedCollectionCover = mockImage('合集单集', 600, 600, 200)
const sharedCollectionFrame = mockImage('合集原始帧', 960, 540, 200)
const hugeCollectionTitles = ['回锅肉的三次下锅', '一碗清汤面的高汤', '鱼香肉丝没有鱼', '宫保鸡丁的糊辣味']
// 21 个缺集：1023–1025 与 640–643 压成区间、989/990 相邻照列，其余散落；段数超过 8 段折成「等 21 个视频」
const hugeCollectionMissing = new Set([1028, 1025, 1024, 1023, 990, 989, 900, 777, 643, 642, 641, 640, 512, 256, 128, 64, 32, 16, 8, 3, 2])

// 普通合集、文字模式、1030 集缺 21 集：首页 4 位集号，翻页只给「下一页 / 第?页」；作者无抖音号；timeoutSeconds 为 0 走 120 秒兜底
export const douyinMixCollectionHuge: DouyinMixData = {
  kind: 'collection',
  mix_name: '川菜师傅的一千道家常菜',
  image_url: mockImage('川菜合集', 600, 600, 10),
  desc: '',
  total_episode: 1030,
  updated_to_episode: 1030,
  author: { nickname: '老周川菜馆', avatar: mockAvatar('老周', 15), short_id: '', follower_count: 156789012, verified: true },
  statistics: { play_count: 234567890, digg_count: 9876, collect_count: 543 },
  episodes: Array.from({ length: 1030 }, (_, i) => 1030 - i)
    .filter((n) => !hugeCollectionMissing.has(n))
    .map((n, index): Episode => ({
      episode: n,
      aweme_id: `76301234560${String(n).padStart(4, '0')}`,
      title: hugeCollectionTitles[index % hugeCollectionTitles.length],
      // 首集一小时出头，单集时长走 h:mm:ss
      duration: n === 1 ? 3725000 : (180 + (n * 41) % 240) * 1000,
      // 每 5 集缺一次原始帧走方图兜底，每 7 集两张都缺走占位块
      cover: index % 7 === 6 ? '' : sharedCollectionCover,
      ...(index % 5 === 4 || index % 7 === 6 ? {} : { originCover: sharedCollectionFrame })
    })),
  timeoutSeconds: 0,
  selectionMode: 'text',
  posterPage: 1,
  posterPageSize: 15
}

// 第 3 页整页 3 位集号（996–980），翻页同时给「上一页 / 下一页」，本页缺 989、990
export const douyinMixCollectionHugeMiddle: DouyinMixData = { ...douyinMixCollectionHuge, posterPage: 3 }

// 1009 项共 68 页，末页 4 项（6、5、4、1）：3 列余一格补跨 2 列的文字模式收尾块，本页缺 2、3
export const douyinMixCollectionHugeLast: DouyinMixData = { ...douyinMixCollectionHuge, posterPage: 68 }
