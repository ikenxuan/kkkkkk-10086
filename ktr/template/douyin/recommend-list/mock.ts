/**
 * 「抖音推荐列表推送」(`douyin/recommend-list`) 的开发面板 mock。
 *
 * 值照抄 src/module/platform/douyin/push/list-card.ts 的 buildDouyinRecommendPayload 输出：
 * 五个互动数走 Common.count（过万为 `1.2万`，缺值为 `无法获取`），
 * create_time 走 Common.convertTimestampToDateTime（`2026-09-23 20:15`，模板只取空格前的日期）。
 * 语义是「订阅者（recommender）推荐了作者（author）的作品」。
 */
import { mockAvatar, mockImage } from '../../_mock/media'
import type { DouyinRecommendListData } from './components/types'

export const douyinRecommendListBasic: DouyinRecommendListData = {
  image_url: mockImage('作品封面', 1080, 1440, 160),
  desc: '周末去山里露营，晚上的星空真的绝了 #露营 #星空',
  dianzan: '3.6万',
  pinglun: '1287',
  shouchang: '9542',
  tuijian: '612',
  share: '2.1万',
  create_time: '2026-09-23 20:15',
  recommender_username: '小鱼干',
  recommender_avatar: mockAvatar('推荐者', 150),
  recommender_douyin_id: 'xiaoyugan_0721',
  author_username: '山野露营日记',
  author_avatar: mockAvatar('作者', 20),
  author_douyin_id: 'shanye_camping',
  share_url: 'https://www.douyin.com/video/7419283746510293812'
}

export const douyinRecommendListLongText: DouyinRecommendListData = {
  ...douyinRecommendListBasic,
  desc: '从川西到滇北一路自驾十四天，走过雪山、草甸、峡谷和古镇，把沿途每一个值得停车的观景台都记了下来，路况、海拔、住宿和补给点全在视频里，收藏起来国庆出发前再看一遍 #自驾游 #川西 #旅行攻略 #国庆去哪儿',
  dianzan: '128.4万',
  pinglun: '3.2万',
  shouchang: '45.7万',
  // recommend_count 取不到时 Common.count 回落成这四个字，比数字宽
  tuijian: '无法获取',
  share: '10.9万',
  // 左栏 text-6xl 的推荐者名没有 truncate，备注名过长会直接顶出左栏
  recommender_username: '每天都要早睡早起的小鱼干同学',
  // unique_id 与 short_id 都为空时 listCardDouyinId 的兜底
  recommender_douyin_id: '无法获取',
  author_username: '山野露营日记·带你走遍中国每一个值得去的角落',
  author_douyin_id: 'shanye_camping_official_2026'
}
