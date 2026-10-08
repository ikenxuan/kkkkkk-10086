/**
 * 「B站推送列表」(`#B站推送列表`) 的开发面板 mock。
 *
 * 粉丝/获赞/关注三格照抄 src/module/platform/bilibili/push/push.ts 的 renderPushList，
 * 走的是 Common.count：过万才换算成 `123.4万`，没有「亿」档，0 是 `'0'`，只有缺值才是 `无法获取`。
 * 模板不做二次格式化，拿到就直接排版。
 */
import { mockAvatar } from '../../_mock/media'
import type { BilibiliUserListData } from './components/types'

export const bilibiliUserlistBasic: BilibiliUserListData = {
  groupInfo: {
    groupId: '738291045',
    groupName: '番剧补完计划',
    groupAvatar: mockAvatar('群头像', 200)
  },
  renderOpt: [
    {
      avatar_img: mockAvatar('UP主A', 190),
      username: '影视飓风',
      host_mid: '946974',
      fans: '1386.4万',
      total_favorited: '9832.1万',
      following_count: '312',
      switch: true,
      pushTypes: ['video', 'draw', 'word', 'live', 'forward', 'article']
    },
    {
      avatar_img: mockAvatar('UP主B', 330),
      username: '某科学的超电磁炮字幕组',
      host_mid: '3546612345678901',
      fans: '4.7万',
      total_favorited: '26.3万',
      following_count: '1024',
      switch: true,
      pushTypes: ['video', 'live']
    },
    {
      avatar_img: mockAvatar('UP主C', 40),
      username: '小透明日常',
      host_mid: '52013140',
      fans: '8923',
      total_favorited: '3561',
      following_count: '87',
      // 群里关了这位的推送，卡片角标应显示红色 OFF
      switch: false,
      pushTypes: ['video']
    },
    {
      avatar_img: mockAvatar('UP主D', 120),
      username: '野生技术协会',
      host_mid: '17819768',
      fans: '231.5万',
      total_favorited: '1520.8万',
      // 取自 card.attention，关注数为 0 时 Common.count 吐的是 '0' 而不是「无法获取」
      following_count: '0',
      switch: true,
      pushTypes: ['draw', 'word', 'forward', 'article']
    }
  ]
}

export const bilibiliUserlistLongText: BilibiliUserListData = {
  ...bilibiliUserlistBasic,
  groupInfo: {
    ...bilibiliUserlistBasic.groupInfo,
    // 群名那行 text-7xl 没有 truncate，超长群名会不会撑破 1440px 宽度就看这里
    groupName: '二〇二六年度B站宝藏UP主互推交流与追更打卡超级大群',
    groupId: '1098765432'
  },
  renderOpt: [
    {
      ...bilibiliUserlistBasic.renderOpt[0],
      username: '这是一个名字长到必须被截断的哔哩哔哩UP主昵称测试账号',
      host_mid: '3494367890123456',
      // Common.count 没有「亿」档，1.2 亿粉丝就是这个样子
      fans: '12345.6万',
      total_favorited: '287654.3万'
    },
    ...bilibiliUserlistBasic.renderOpt.slice(1, 3)
  ]
}
