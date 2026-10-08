/**
 * B站「直播动态」(`bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD`) 的开发面板 mock。
 *
 * 值照抄 src/module/platform/bilibili/shared/dynamic-payload.ts 的 `buildLiveRcmdPayload`：
 * `liveinf` 是 `分区 | 房间号: xxx` 拼串，`fans` / `online` 走 `Common.count`（过万才变 `x.x万`），
 * `create_time` 走 `convertTimestampToDateTime` 的 `yyyy-MM-dd HH:mm`，
 * `now_time` 走 `getCurrentTime` 的 `yyyy-MM-dd HH:mm:ss`，`share_url` 是直播间短链。
 */
import { mockAvatar, mockCover } from '../../../_mock/media'
import type { BilibiliLiveDynamicData } from './components/types'

export const bilibiliDynamicLiveRcmdBasic: BilibiliLiveDynamicData = {
  image_url: mockCover('直播封面', 330),
  text: {
    version: 1,
    platform: 'bilibili',
    nodes: [{ type: 'text', text: '【歌回】周五晚安歌回，点歌开放中' }]
  },
  liveinf: '唱见电台 | 房间号: 21452505',
  usernameMeta: {
    name: '七海Nana7mi',
    vipStatus: 1,
    nicknameColor: '#FB7299'
  },
  avatar_url: mockAvatar('主播头像'),
  // 头像框是透明 PNG，不透明占位图 scale-160 叠上去会把头像整个盖掉，所以不填
  fans: '98.6万',
  online: '1.2万',
  create_time: '2026-09-24 20:00',
  now_time: '2026-09-24 20:03:17',
  share_url: 'https://live.bilibili.com/21452505',
  dynamicTYPE: '直播动态'
}

export const bilibiliDynamicLiveRcmdLongText: BilibiliLiveDynamicData = {
  ...bilibiliDynamicLiveRcmdBasic,
  // 标题超过 44 字落到最小字号 52px，主播名与分区都超 18 字落到各自的最小字号，看换行和截断
  text: {
    version: 1,
    platform: 'bilibili',
    nodes: [{ type: 'text', text: '【24小时不间断直播】通宵挑战全成就速通第三天，今晚不打完最终BOSS不下播，欢迎大家来陪我熬夜一起见证历史时刻！' }]
  },
  liveinf: '单机游戏·独立游戏与怀旧经典合集专区 | 房间号: 1017',
  usernameMeta: {
    name: '这是一个非常非常长的主播昵称用来测试截断效果',
    vipStatus: 0,
    nicknameColor: null
  },
  // Common.count 只进位到「万」不进「亿」，大号粉丝数就是这种长串
  fans: '1286.4万',
  // online 可选，来源缺失时「人在看」整行不渲染
  online: undefined
}
