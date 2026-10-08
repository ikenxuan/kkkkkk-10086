/**
 * 「抖音直播状态」(`douyin/live`) 的开发面板 mock。
 *
 * 值照抄 src/module/platform/douyin/shared/live.ts 的 buildDouyinLivePayload 输出：
 * 计数字段都已经过 displayCount，是「5.3万」「1234」这种展示文本，模板不再格式化。
 */
import { mockAvatar, mockCover } from '../../_mock/media'
import type { DouyinLiveData } from './components/types'

export const douyinLiveBasic: DouyinLiveData = {
  image_url: mockCover('直播封面', 330),
  text: '周末夜聊：一起听歌打游戏',
  partition_title: '聊天互动',
  room_id: '715396842035',
  total_viewers: '12.6万',
  online_viewers: '3842',
  avater_url: mockAvatar('主播头像', 330),
  username: '夜猫子电台',
  fans: '58.3万',
  dynamicTYPE: '直播动态推送',
  share_url: 'https://live.douyin.com/715396842035',
  like_count: '46.7万',
  user_count_str: '3842',
  // 生产优先取 stream_url.extra 的真实宽高，拼成 `宽x高`
  resolution: '1080x1920',
  signature: '每晚九点不见不散，商务合作请私信',
  // liveAnchorCity 已剥掉「IP属地：」前缀
  city: '广东',
  aweme_count: '326',
  following_count: '87',
  total_favorited: '1024.5万',
  has_commerce_goods: true
}

export const douyinLiveLongText: DouyinLiveData = {
  ...douyinLiveBasic,
  text: '【年度盛典】通宵连麦十二小时不下播！今晚所有上麦的朋友都送粉丝灯牌，还有神秘嘉宾空降直播间，千万别走开',
  total_viewers: '4862.3万',
  online_viewers: '12.8万',
  username: '一个名字特别特别长的抖音主播官方账号',
  // Common.count 没有「亿」档，过亿照样印成几万几千「万」，这正是要看溢出的地方
  fans: '32145.6万',
  like_count: '98765.4万',
  // 取不到时 displayCount 兜底成这四个字
  following_count: '无法获取',
  total_favorited: '215437.9万',
  // 三个空串都会让模板整格跳过
  resolution: '',
  signature: '',
  city: '',
  has_commerce_goods: false
}
