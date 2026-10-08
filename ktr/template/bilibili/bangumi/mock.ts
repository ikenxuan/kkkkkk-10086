/**
 * 「B站番剧剧集列表」(`bilibili/bangumi`) 的开发面板 mock。
 *
 * 形状照抄 src/module/platform/bilibili/parse/bangumi.ts 的 buildBangumiPayload：
 * 统计数字是裸数（模板自己 formatNumber 成「万」「亿」），`pub_time` 是秒级 Unix 时间戳
 * （模板自己按日期分组、算月日），`Copyright` 生产固定传空串。
 */
import type { BangumiBilibiliData } from './components/types'
import { mockAvatar, mockCover, mockImage } from '../../_mock/media'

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
  // 前四集同一时间戳：首播四集连播，覆盖模板按日期分组时一天多集的分支
  Episodes: [
    { cover: mockCover('第1集', 200), bvid: 'BV1HN411V7Qp', link: 'https://www.bilibili.com/bangumi/play/ep806400', long_title: '冒险的结束', pub_time: 1695999600, badge: '', badge_info: { bg_color: '', bg_color_night: '', text: '' } },
    { cover: mockCover('第2集', 215), bvid: 'BV1Hh4y1u7Kq', link: 'https://www.bilibili.com/bangumi/play/ep806401', long_title: '不用这么做也可以', pub_time: 1695999600, badge: '', badge_info: { bg_color: '', bg_color_night: '', text: '' } },
    { cover: mockCover('第3集', 230), bvid: 'BV1Xj411c7Wm', link: 'https://www.bilibili.com/bangumi/play/ep806402', long_title: '杀人魔法', pub_time: 1695999600, badge: '', badge_info: { bg_color: '', bg_color_night: '', text: '' } },
    { cover: mockCover('第4集', 245), bvid: 'BV1Tu4y1A7Ls', link: 'https://www.bilibili.com/bangumi/play/ep806403', long_title: '魂眠之地', pub_time: 1695999600, badge: '', badge_info: { bg_color: '', bg_color_night: '', text: '' } },
    { cover: mockCover('第5集', 260), bvid: 'BV1Qw411y7Fd', link: 'https://www.bilibili.com/bangumi/play/ep806404', long_title: '虚幻的勇者', pub_time: 1696604400, badge: '会员', badge_info: { bg_color: '#FB7299', bg_color_night: '#BB5B76', text: '会员' } },
    { cover: mockCover('第6集', 275), bvid: 'BV1Jc411Q7Yn', link: 'https://www.bilibili.com/bangumi/play/ep806405', long_title: '村庄的英雄', pub_time: 1697209200, badge: '会员', badge_info: { bg_color: '#FB7299', bg_color_night: '#BB5B76', text: '会员' } }
  ],
  length: 6
}

// 统计全部不过万：模板把 formatNumber 结果的末字符当单位拆开放大，无单位时拆的是末位数字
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
    { cover: mockCover('第1集', 120), bvid: 'BV1aE421w7Ra', link: 'https://www.bilibili.com/bangumi/play/ep836510', long_title: '魔物之国的建国纪念祭与来自西方的使者们，以及利姆露大人不为人知的烦恼', pub_time: 1712847600, badge: '', badge_info: { bg_color: '', bg_color_night: '', text: '' } },
    { cover: mockCover('第2集', 140), bvid: 'BV1bJ4m1s7Tb', link: 'https://www.bilibili.com/bangumi/play/ep836511', long_title: '会谈', pub_time: 1713452400, badge: '限免', badge_info: { bg_color: '#00C0FF', bg_color_night: '#0B91BE', text: '限时免费' } },
    { cover: mockCover('第3集', 160), bvid: 'BV1cZ421N7Uc', link: 'https://www.bilibili.com/bangumi/play/ep836512', long_title: '圣骑士团长日向·坂口与魔王利姆露在英格拉西亚王国的第一次正面交锋', pub_time: 1714057200, badge: '会员', badge_info: { bg_color: '#FB7299', bg_color_night: '#BB5B76', text: '会员' } }
  ],
  length: 3
}
