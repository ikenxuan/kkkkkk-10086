/**
 * 「抖音原声/音乐信息」卡片的开发面板 mock。
 *
 * 值的格式照抄 src/module/platform/douyin/parse/music-work.ts 里构造 payload 的那一处：
 * `create_time` 是文件内 `Time(0)` 的产物（月份不补零的 `2026/9/24 21:40:07`），
 * `user_count` 走 `Common.count`（过万才变成 `12.3万`），而获赞/关注/粉丝三项是裸数字、模板原样印。
 */
import { mockAvatar, mockImage } from '../../_mock/media'
import type { DouyinMusicInfoData } from './components/types'

export const douyinMusicinfoBasic: DouyinMusicInfoData = {
  // 抖音原声封面是方图，用 16:9 的 mockCover 会把封面区高度看错
  image_url: mockImage('原声封面', 720, 720, 20),
  desc: '@夏日汽水制造的原声',
  // 19 位真 id 形状，生产侧取的是 mid / id_str 字符串
  music_id: '7419823650281736970',
  create_time: '2026/9/24 21:40:07',
  user_count: '8732',
  avater_url: mockAvatar('作者头像'),
  username: '夏日汽水制造',
  user_shortid: 'summer_soda_0721',
  total_favorited: 128940,
  following_count: 213,
  fans: 45031,
  share_url: 'https://www.douyin.com/music/7419823650281736970'
}

export const douyinMusicinfoLongText: DouyinMusicInfoData = {
  ...douyinMusicinfoBasic,
  desc: '【完整版】夏天的风轻轻吹过海边的小镇，晚霞把天空染成橘子汽水的颜色 - 夏日汽水制造 & 午后乐队 (Live Acoustic Version)',
  // Common.count 没有「亿」档，破亿的热门原声就是这种五位数的「万」
  user_count: '12345.7万',
  // 用户名 80px 不换行、右边挤着二维码，拿长名看会不会把二维码顶出去
  username: '夏日汽水制造局官方音乐工作室',
  user_shortid: 'summer_soda_official_studio_2026',
  // 这三项模板原样印、不走 Common.count，头部账号就是这么长的裸数字
  total_favorited: 1587340926,
  following_count: 1024,
  fans: 38276519
}
