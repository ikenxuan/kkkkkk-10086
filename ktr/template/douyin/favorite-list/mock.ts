/**
 * 抖音「喜欢列表」推送卡（订阅者甲赞了乙的作品）的开发面板 mock。
 *
 * 值照抄 src/module/platform/douyin/push/list-card.ts 的 buildDouyinFavoritePayload 产物：
 * 五个统计数是 Common.count 格式化后的文本（过万才带「万」、没有「亿」档），
 * create_time 是 convertTimestampToDateTime 的 `yyyy-MM-dd HH:mm`，模板只取空格前半段。
 */
import { mockAvatar, mockCover } from '../../_mock/media'
import type { DouyinFavoriteListData } from './components/types'

export const douyinFavoriteListBasic: DouyinFavoriteListData = {
  image_url: mockCover('作品封面', 340),
  desc: '周末去海边拍了一组日落，风有点大但是值了 #日落 #海边',
  dianzan: '3.8万',
  pinglun: '1296',
  shouchang: '5421',
  share: '873',
  tuijian: '214',
  create_time: '2026-09-21 18:42',
  liker_username: '小鹿不迷路',
  liker_avatar: mockAvatar('订阅者', 330),
  liker_douyin_id: 'xiaolu_0412',
  author_username: '阿杰的旅行日记',
  author_avatar: mockAvatar('作者', 200),
  author_douyin_id: 'ajie_travel',
  share_url: 'https://www.douyin.com/video/7419283746512839464'
}

export const douyinFavoriteListLongText: DouyinFavoriteListData = {
  ...douyinFavoriteListBasic,
  // 描述带多行 + 话题，考 line-clamp-3 的截断
  desc: '第一次独自骑行川藏线的第十七天，从然乌湖一路向西，海拔在四千米上下反复横跳，头疼得厉害但风景真的让人说不出话，路上遇到了一群同样骑车的大学生，大家一起在垭口拍了合影，晚上住在一家藏式民宿，老板娘煮的酥油茶终于喝习惯了 #川藏线 #骑行 #西藏 #旅行vlog',
  // Common.count 没有「亿」档，破亿的点赞会渲染成这种五位整数 + 万，考统计格的宽度
  dianzan: '12345.7万',
  pinglun: '98765.4万',
  shouchang: '无法获取',
  share: '0',
  tuijian: '10000',
  liker_username: '一只特别特别喜欢熬夜刷视频的小仓鼠',
  liker_douyin_id: 'hamster_never_sleeps_2026',
  author_username: '全网最会讲冷知识的历史区宝藏UP主老王头',
  author_douyin_id: 'laowang_history_official_channel'
}
