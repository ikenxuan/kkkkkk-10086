/**
 * 「B站番剧剧集列表」(`bilibili/bangumi`) 的开发面板 mock。
 *
 * 形状照抄 src/module/platform/bilibili/parse/bangumi.ts 的 buildBangumiPayload：
 * 统计数字是裸数（模板自己拆成「万」「亿」），`pub_time` 是秒级 Unix 时间戳
 * （模板自己写成 yyyy.MM.dd，0 时不画日期），`Copyright` 生产固定传空串；
 * `Episodes` 按展示顺序最新一集在前，每页 15 集由 `posterPage` 选页；`timeoutSeconds` 不传时模板按 120 秒兜底。
 */
import type { BangumiBilibiliData } from './components/types'
import { mockAvatar, mockCover, mockImage } from '../../_mock/media'

type Episode = BangumiBilibiliData['Episodes'][number]

const noBadge = { bg_color: '', bg_color_night: '', text: '' }
const vipBadge = { bg_color: '#FB7299', bg_color_night: '#BB5B76', text: '会员' }

export const bilibiliBangumiBasic: BangumiBilibiliData = {
  mainCover: mockImage('番剧竖封面', 480, 640, 330),
  Title: '葬送的芙莉莲',
  subtitle: '已完结, 全28话',
  Actors: '芙莉莲：种崎敦美\n菲伦：市之濑加那\n修塔尔克：小林千晃\n辛美尔：冈本信彦\n海塔：东地宏树\n艾泽：上田燿司\n赛丽艾：伊濑茉莉也',
  Evaluate: '打倒魔王的勇者一行人踏上了归途。精灵魔法使芙莉莲在漫长的余生里，重新踏上旅程，去理解人类。',
  Link: 'https://www.bilibili.com/bangumi/play/ss45969',
  Styles: ['奇幻', '冒险', '漫画改'],
  seasonID: 45969,
  Copyright: '',
  newEP: { desc: '已完结, 全28话', id: 806427, is_new: 0, title: '28' },
  Stat: {
    coins: 1287654,
    danmakus: 3456789,
    favorite: 8765432,
    favorites: 9123456,
    follow_text: '912.3万追番',
    likes: 2345678,
    reply: 187654,
    share: 98765,
    views: 523456789,
    vt: 0
  },
  UPInfo: {
    avatar: mockAvatar('哔哩哔哩番剧', 200),
    avatar_subscript_url: '',
    follower: 36789012,
    is_follow: 0,
    mid: 928123,
    nickname_color: '#FB7299',
    pendant: { image: '', name: '', pid: 0 },
    theme_type: 0,
    uname: '哔哩哔哩番剧',
    verify_type: 1,
    vip_label: { bg_color: '#FB7299', bg_style: 1, border_color: '', text: '年度大会员', text_color: '#FFFFFF' },
    vip_status: 1,
    vip_type: 2
  },
  // 前四集同一时间戳：首播四集连播，卡片上的日期应当相同
  Episodes: [
    { episode: 6, cover: mockCover('第6集', 275), bvid: 'BV1Jc411Q7Yn', link: 'https://www.bilibili.com/bangumi/play/ep806405', long_title: '村庄的英雄', pub_time: 1697209200, badge: '会员', badge_info: vipBadge },
    { episode: 5, cover: mockCover('第5集', 260), bvid: 'BV1Qw411y7Fd', link: 'https://www.bilibili.com/bangumi/play/ep806404', long_title: '虚幻的勇者', pub_time: 1696604400, badge: '会员', badge_info: vipBadge },
    { episode: 4, cover: mockCover('第4集', 245), bvid: 'BV1Tu4y1A7Ls', link: 'https://www.bilibili.com/bangumi/play/ep806403', long_title: '魂眠之地', pub_time: 1695999600, badge: '', badge_info: noBadge },
    { episode: 3, cover: mockCover('第3集', 230), bvid: 'BV1Xj411c7Wm', link: 'https://www.bilibili.com/bangumi/play/ep806402', long_title: '杀人魔法', pub_time: 1695999600, badge: '', badge_info: noBadge },
    { episode: 2, cover: mockCover('第2集', 215), bvid: 'BV1Hh4y1u7Kq', link: 'https://www.bilibili.com/bangumi/play/ep806401', long_title: '不用这么做也可以', pub_time: 1695999600, badge: '', badge_info: noBadge },
    { episode: 1, cover: mockCover('第1集', 200), bvid: 'BV1HN411V7Qp', link: 'https://www.bilibili.com/bangumi/play/ep806400', long_title: '冒险的结束', pub_time: 1695999600, badge: '', badge_info: noBadge }
  ],
  length: 6,
  selectionMode: 'text',
  posterPage: 1,
  posterPageSize: 15
}

// 统计全部不过万：数据栏不带单位；标题超 24 字走最小字号档，无演职员、无风格标签，整块演职员栏不画
export const bilibiliBangumiLongText: BangumiBilibiliData = {
  ...bilibiliBangumiBasic,
  Title: '关于我转生变成史莱姆这档事 第三季 ～在魔物之国与人类诸国的外交之间周旋的每一天～',
  subtitle: '连载中, 更新至第3话',
  Actors: '',
  Styles: [],
  Evaluate: '在朱拉大森林建立了魔物之国「坦派斯特」的利姆露，为了与人类诸国建立友好关系而四处奔走。然而西方圣教会的圣骑士团长日向·坂口已经盯上了他，一场关乎魔物与人类共存未来的会谈即将在英格拉西亚王国召开，各方势力的思惑交错之下，利姆露能否守护住伙伴们的笑容？',
  newEP: { desc: '更新至第3话', id: 836512, is_new: 1, title: '3' },
  Stat: { ...bilibiliBangumiBasic.Stat, coins: 312, danmakus: 4578, favorites: 9876, follow_text: '9876追番', views: 8765 },
  Episodes: [
    { episode: 3, cover: mockCover('第3集', 160), bvid: 'BV1cZ421N7Uc', link: 'https://www.bilibili.com/bangumi/play/ep836512', long_title: '圣骑士团长日向·坂口与魔王利姆露在英格拉西亚王国的第一次正面交锋', pub_time: 1714057200, badge: '会员', badge_info: vipBadge },
    { episode: 2, cover: mockCover('第2集', 140), bvid: 'BV1bJ4m1s7Tb', link: 'https://www.bilibili.com/bangumi/play/ep836511', long_title: '会谈', pub_time: 1713452400, badge: '限免', badge_info: { bg_color: '#00C0FF', bg_color_night: '#0B91BE', text: '限时免费' } },
    { episode: 1, cover: mockCover('第1集', 120), bvid: 'BV1aE421w7Ra', link: 'https://www.bilibili.com/bangumi/play/ep836510', long_title: '魔物之国的建国纪念祭与来自西方的使者们，以及利姆露大人不为人知的烦恼', pub_time: 1712847600, badge: '', badge_info: noBadge }
  ],
  length: 3,
  // 按钮模式单页：键盘示意只有数字键，没有跳转与翻页；3 集正好一行不补收尾块
  selectionMode: 'button'
}

// 15 个标题按集号轮转：任意连续 15 集的一页里每个标题都出现一次，mock 冒烟测试的「文本都画出来了」才查得住
const pagedTitles = ['启航', '风暴前夜', '无人岛', '旧友重逢', '海图的秘密', '背叛者', '黄金之城', '夜袭', '燃烧的港口', '约定', '深海来客', '王的遗言', '最后的航线', '归途', '新的黎明']

const pagedEpisode = (n: number): Episode => ({
  cover: mockCover(`第${n}集`, (n * 23) % 360),
  bvid: `BV1Pg4y1${String(n).padStart(4, '0')}`,
  link: `https://www.bilibili.com/bangumi/play/ep9${String(n).padStart(5, '0')}`,
  long_title: pagedTitles[(n - 1) % pagedTitles.length],
  pub_time: 1696000000 + (n - 1) * 604800,
  badge: n > 3 ? '会员' : '',
  badge_info: n > 3 ? vipBadge : noBadge
})

const pagedNumbers = Array.from({ length: 45 }, (_, i) => i + 1)

// 45 集共 3 页，第 1 页：翻页只给「下一页 / 第?页」；标题 17–24 字档
export const bilibiliBangumiPaged: BangumiBilibiliData = {
  ...bilibiliBangumiBasic,
  Title: '远洋之歌：从深蓝海域到世界尽头的最后航线',
  subtitle: '已完结, 全45话',
  newEP: { desc: '已完结, 全45话', id: 900045, is_new: 0, title: '45' },
  Episodes: [...pagedNumbers].reverse().map((n) => ({ episode: n, ...pagedEpisode(n) })),
  length: 45,
  selectionMode: 'text',
  posterPage: 1
}

// 第 2 页：翻页同时给「上一页 / 下一页 / 第?页」
export const bilibiliBangumiPagedMiddle: BangumiBilibiliData = { ...bilibiliBangumiPaged, posterPage: 2 }

// 末页：不带 episode 时模板按「总集数 − 下标」倒推集号，所以照生产的最新在前传；pub_time 为 0 不画日期
export const bilibiliBangumiPagedLast: BangumiBilibiliData = {
  ...bilibiliBangumiPaged,
  Episodes: [...pagedNumbers].reverse().map((n) => ({ ...pagedEpisode(n), pub_time: 0 })),
  posterPage: 3
}

const sharedEpisodeCover = mockCover('单集封面', 190)
const hugeTitles = ['黑衣组织的影子', '雨夜的密室', '消失的列车', '']
// 徽标三选一：会员；badge 为空时回退 badge_info.text；没有底色时走中性灰
const hugeBadges = [
  { badge: '会员', badge_info: vipBadge },
  { badge: '', badge_info: { bg_color: '#FF6699', bg_color_night: '', text: '独家' } },
  { badge: '首播', badge_info: { bg_color: '', bg_color_night: '', text: '首播' } }
]
const hugeNumbers = Array.from({ length: 1003 }, (_, i) => 1003 - i)

// 1003 集、按钮模式、独家：首页 4 位集号收小字号，键盘有「跳转到第x页」与「下一页」；眉题 newEP.desc 为空只剩「番剧 · 独家」
export const bilibiliBangumiHuge: BangumiBilibiliData = {
  ...bilibiliBangumiBasic,
  Title: '名侦探柯南 TV动画 中文配音版',
  Copyright: 'dujia',
  Actors: '导演：儿玉兼嗣\n原作：青山刚昌\n音乐：大野克夫\n江户川柯南：高山南\n毛利兰：山崎和佳奈\n毛利小五郎：小山力也',
  newEP: { desc: '', id: 901003, is_new: 1, title: '1003' },
  Stat: { ...bilibiliBangumiBasic.Stat, follow_text: '1158.7万系列追番' },
  Episodes: hugeNumbers.map((n, index) => ({
    episode: n,
    cover: sharedEpisodeCover,
    bvid: `BV1Kd4y1${String(n).padStart(4, '0')}`,
    link: `https://www.bilibili.com/bangumi/play/ep8${String(n).padStart(5, '0')}`,
    // 每 4 集一个空标题回退「第 N 集」
    long_title: hugeTitles[index % hugeTitles.length],
    pub_time: 1700000000 - index * 604800,
    ...hugeBadges[index % hugeBadges.length]
  })),
  length: 1003,
  timeoutSeconds: 120,
  selectionMode: 'button',
  posterPage: 1
}

// 第 6 页：整页 3 位集号（928–914），键盘「上一页 / 下一页」都在
export const bilibiliBangumiHugeMiddle: BangumiBilibiliData = { ...bilibiliBangumiHuge, posterPage: 6 }

// 末页 13 集：3 列余一格补跨 2 列的按钮模式收尾块，键盘只有「上一页」
export const bilibiliBangumiHugeLast: BangumiBilibiliData = { ...bilibiliBangumiHuge, posterPage: 67 }

// 只有「其他配音演员」一行：声优栏画名单前 5 人加「等 7 人」；追番文本为空回退 favorites；4 集单页画「只有这一页 · 共 4 集」
export const bilibiliBangumiExtras: BangumiBilibiliData = {
  ...bilibiliBangumiBasic,
  Title: '间谍过家家 第二季',
  Actors: '其他配音演员：江口拓也、种崎敦美、早见沙织、松田健一郎、佐藤美由希、小西克幸、杉田智和\n监督：川上雄介',
  Styles: ['搞笑'],
  seasonID: 0,
  Stat: { ...bilibiliBangumiBasic.Stat, follow_text: '' },
  Episodes: bilibiliBangumiBasic.Episodes.slice(0, 4),
  length: 4
}

// 只有一集、无简介：区间写「第 1 集」，3 列余两格补收尾块
export const bilibiliBangumiSingle: BangumiBilibiliData = {
  ...bilibiliBangumiBasic,
  Title: '剧场版 冒险的终点',
  Evaluate: '',
  Episodes: bilibiliBangumiBasic.Episodes.slice(5),
  length: 1
}

// 版权番剧没有 UPInfo：页脚取 Staff 里的制作公司（「动画制作」压过「制作」）再接系列追番数
export const bilibiliBangumiNoUp: BangumiBilibiliData = {
  ...bilibiliBangumiBasic,
  Title: 'Charlotte',
  seasonID: 2572,
  UPInfo: undefined,
  Staff: '原作：麻枝准\n监督：浅井义之\n制作：Aniplex\n动画制作：P.A.WORKS',
  Stat: { ...bilibiliBangumiBasic.Stat, follow_text: '665.9万系列追番' }
}

// 没有 UPInfo、Staff 里也没有制作行：页脚只剩系列追番数兜底
export const bilibiliBangumiNoUpNoMaker: BangumiBilibiliData = {
  ...bilibiliBangumiNoUp,
  Title: '蜡笔小新',
  seasonID: 0,
  Staff: '脚本：桜井正明\n导演：ムトウユージ\n原作：臼井儀人'
}

// 制作行缺换行把下一职务粘在公司名末尾：截掉职务后缀后保留公司名
export const bilibiliBangumiGluedStaffRole: BangumiBilibiliData = {
  ...bilibiliBangumiNoUp,
  Title: '犬夜叉',
  seasonID: 1587,
  Staff: '原作：高桥留美子\n监督：池田成\n制作：读卖电视台、SUNRISE舞台设定'
}

// 制作行剥离职务后缀后只剩空串：跳过该行，不渲染空制作标签
export const bilibiliBangumiPureRoleMaker: BangumiBilibiliData = {
  ...bilibiliBangumiNoUp,
  Title: '犬夜叉（纯职务兜底）',
  seasonID: 1587,
  Staff: '原作：高桥留美子\n制作：舞台设定\n监督：池田成'
}
