/**
 * 「抖音推送列表」(`#抖音推送列表`) 的开发面板 mock。
 *
 * 数值照抄 src/module/platform/douyin/push/push.ts 的 renderPushList：粉丝/获赞/关注都过了
 * Common.count，超过一万是 `1.2万` 这种一位小数加「万」，不进位到「亿」，为 0 时是 `'0'`，只有取不到时才是 `无法获取`。
 * pushTypes 是原始类型键（post / favorite / recommend / live），不是中文标签。
 */
import { mockAvatar } from '../../_mock/media'
import type { DouyinUserListData } from './components/types'

export const douyinUserlistBasic: DouyinUserListData = {
  groupInfo: {
    groupId: '738291045',
    groupName: '追更小分队',
    groupAvatar: mockAvatar('群头像', 20)
  },
  renderOpt: [
    {
      avatar_img: mockAvatar('小A', 350),
      username: '深夜食堂老王',
      short_id: 'laowang_cook',
      fans: '386.4万',
      total_favorited: '5120.7万',
      following_count: '218',
      switch: true,
      pushTypes: ['post', 'live']
    },
    {
      avatar_img: mockAvatar('小B', 200),
      username: '旅行的阿May',
      short_id: '1049382716',
      fans: '9876',
      total_favorited: '12.3万',
      following_count: '1024',
      switch: true,
      pushTypes: ['post', 'favorite', 'recommend', 'live']
    },
    {
      avatar_img: mockAvatar('小C', 120),
      username: '猫咪日常',
      short_id: 'catdaily2026',
      fans: '45.1万',
      total_favorited: '903.8万',
      following_count: '36',
      switch: false,
      pushTypes: ['post']
    }
  ]
}

export const douyinUserlistLongText: DouyinUserListData = {
  groupInfo: {
    ...douyinUserlistBasic.groupInfo,
    // 群名标题是 text-7xl 且没有 truncate，超长群名会不会撑破头部只能靠这一条看出来
    groupName: '二次元同好交流群·每日番剧更新提醒与闲聊专用'
  },
  renderOpt: [
    ...douyinUserlistBasic.renderOpt,
    {
      avatar_img: mockAvatar('长名', 40),
      username: '这是一个非常非常长的抖音昵称用来测试截断效果到底灵不灵',
      short_id: 'a_very_long_unique_id_for_overflow_test',
      // Common.count 从不进位到「亿」，头部大号 UP 主就是这种长串
      fans: '12345.6万',
      total_favorited: '98765.4万',
      following_count: '无法获取',
      switch: true,
      pushTypes: ['favorite', 'recommend']
    },
    {
      avatar_img: mockAvatar('无号', 300),
      username: '新号',
      // unique_id 与 short_id 都缺时生产填的兜底文案
      short_id: '无法获取',
      fans: '无法获取',
      total_favorited: '无法获取',
      following_count: '3',
      switch: false,
      pushTypes: []
    }
  ]
}
