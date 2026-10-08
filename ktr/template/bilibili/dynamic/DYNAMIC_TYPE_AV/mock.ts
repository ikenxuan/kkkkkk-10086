/**
 * B站「视频动态」(`bilibili/dynamic/DYNAMIC_TYPE_AV`) 的开发面板 mock。
 *
 * 值照抄 src/module/platform/bilibili/parse/dynamic-parse.ts 视频分支的产物：计数走 `Common.count`
 * （过万才变 `x.x万`，否则是裸数字串），`create_time` 走 `convertTimestampToDateTime` 的
 * `yyyy-MM-dd HH:mm`，`render_time` 走 `getCurrentTime` 的 `yyyy-MM-dd HH:mm:ss`，
 * `duration_text` 是接口原样的 `mm:ss` / `h:mm:ss`。
 */
import { mockAvatar, mockCover } from '../../../_mock/media'
import type { BilibiliVideoDynamicData } from './components/types'

export const bilibiliDynamicAvBasic: BilibiliVideoDynamicData = {
  avatar_url: mockAvatar('UP主头像'),
  usernameMeta: {
    name: '机核网GCORES',
    vipStatus: 1,
    nicknameColor: '#FB7299'
  },
  create_time: '2026-09-22 19:00',
  dianzan: '2.4万',
  pinglun: '1386',
  share: '512',
  render_time: '2026-09-24 10:15:42',
  user_shortid: 3493118494116797,
  total_favorited: '312.7万',
  following_count: '86',
  fans: '45.1万',
  dynamicTYPE: '视频动态',
  dynamic_id: '1052345678901234567',
  share_url: 'https://www.bilibili.com/video/BV1GJ411x7h7',
  image_url: mockCover('视频封面'),
  coin: '8762',
  view: '38.5万',
  duration_text: '23:47',
  page_length: 1,
  text: {
    version: 1,
    platform: 'bilibili',
    nodes: [{ type: 'text', text: '【机核】我们花了三个月，把一台三十年前的街机修好了' }]
  },
  desc: {
    version: 1,
    platform: 'bilibili',
    nodes: [
      { type: 'text', text: '从闲鱼收来时主板已经锈穿，感谢 ' },
      { type: 'at', text: '@老张的维修铺', userId: '23456789' },
      { type: 'text', text: ' 一路指导。' },
      { type: 'lineBreak' },
      { type: 'text', text: '零件清单和原理图：' },
      { type: 'webLink', text: '网页链接', jumpUrl: 'https://www.bilibili.com/read/cv35234567' }
    ]
  },
  dynamic_text: {
    version: 1,
    platform: 'bilibili',
    nodes: [
      { type: 'text', text: '新视频来了！' },
      { type: 'topic', text: '街机修复' },
      { type: 'text', text: ' 这期拍得最久的一次，求个三连～' }
    ]
  }
}

export const bilibiliDynamicAvStaffOverflow: BilibiliVideoDynamicData = {
  ...bilibiliDynamicAvBasic,
  dianzan: '98.6万',
  pinglun: '4.7万',
  share: '12.3万',
  coin: '76.2万',
  view: '12000.0万',
  duration_text: '1:42:05',
  page_length: 12,
  text: {
    version: 1,
    platform: 'bilibili',
    nodes: [{ type: 'text', text: '【十二集合集】联合投稿：六个UP主轮流接力通关同一款游戏的全部结局，标题故意写长看看换行会不会把统计行挤歪' }]
  },
  // 空 nodes 走模板里「投稿了视频」的兜底分支，对应只投稿不配文的动态
  dynamic_text: { version: 1, platform: 'bilibili', nodes: [] },
  // 本仓解析/推送尚未传 staff（上游 karin-plugin-kkk 会传），这里预览的是待跟进的共创者分支
  staff: [
    // 与 user_shortid 相同的这一位会被模板过滤掉，不应出现在共创者列表里
    { mid: 3493118494116797, title: 'UP主', name: '机核网GCORES', face: mockAvatar('UP主', 280), follower: 451000 },
    { mid: 10001, title: '参演', name: '游戏区老王', face: mockAvatar('共创1', 20), follower: 128000 },
    { mid: 10002, title: '剪辑', name: '一个名字特别长的剪辑师用来看会不会截断', face: mockAvatar('共创2', 60), follower: 5400 },
    { mid: 10003, title: '配音', name: '声优小林', face: mockAvatar('共创3', 100), follower: 87000 },
    { mid: 10004, title: '参演', name: '摸鱼的阿May', face: mockAvatar('共创4', 140), follower: 31000 },
    { mid: 10005, title: '参演', name: '夜猫子Leo', face: mockAvatar('共创5', 180), follower: 2200 },
    { mid: 10006, title: '字幕', name: '字幕组小七', face: mockAvatar('共创6', 220), follower: 960 }
  ]
}
