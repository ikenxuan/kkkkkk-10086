/**
 * B站「纯文动态」(`bilibili/dynamic/DYNAMIC_TYPE_WORD`) 的开发面板 mock。
 *
 * 值照抄 src/module/platform/bilibili/parse/dynamic-parse.ts 纯文分支与 buildDynamicAuthorFields 的产物：
 * 计数走 `Common.count`（过万才变 `x.x万`，否则是裸数字串），`render_time` 走 `Common.getCurrentTime`
 * 的 `yyyy-MM-dd HH:mm:ss`，`create_time` 是接口原样的 `pub_time`。
 */
import { mockAvatar, mockCover } from '../../../_mock/media'
import type { BilibiliWordDynamicData } from './components/types'

export const bilibiliDynamicWordBasic: BilibiliWordDynamicData = {
  avatar_url: mockAvatar('UP主头像'),
  usernameMeta: {
    name: '晚风与猫',
    vipStatus: 1,
    nicknameColor: '#FB7299'
  },
  create_time: '2026年09月20日 18:30',
  // Common.count 不过万时原样转字符串，所以这里混着「万」和裸数字
  dianzan: '1.3万',
  pinglun: '862',
  share: '147',
  render_time: '2026-09-24 10:15:42',
  user_shortid: 3493118494116797,
  total_favorited: '45.6万',
  following_count: '213',
  fans: '8.9万',
  dynamicTYPE: '纯文动态',
  dynamic_id: '1051234567890123456',
  share_url: 'https://t.bilibili.com/1051234567890123456',
  text: {
    version: 1,
    platform: 'bilibili',
    nodes: [
      { type: 'text', text: '今天终于把拖了半年的曲子扒完了，' },
      { type: 'topic', text: '原创音乐' },
      { type: 'text', text: ' 明晚八点直播间首唱～' },
      { type: 'lineBreak' },
      { type: 'text', text: '感谢 ' },
      { type: 'at', text: '@混音老师小周', userId: '12345678' },
      { type: 'text', text: ' 帮忙改了三版编曲，谱子放这了：' },
      { type: 'webLink', text: '网页链接', jumpUrl: 'https://www.bilibili.com/read/cv35123456' }
    ]
  },
  additional: undefined
}

export const bilibiliDynamicWordLongText: BilibiliWordDynamicData = {
  ...bilibiliDynamicWordBasic,
  usernameMeta: {
    name: '一个名字特别特别长的UP主昵称用来看看会不会把头部挤爆',
    vipStatus: 0,
    nicknameColor: null
  },
  dianzan: '128.4万',
  pinglun: '3.2万',
  share: '9.8万',
  text: {
    version: 1,
    platform: 'bilibili',
    nodes: [
      { type: 'text', text: '【长文预警】关于这次改版，我憋了一周还是决定写出来。' },
      { type: 'lineBreak' },
      { type: 'lineBreak' },
      { type: 'text', text: '第一，新版的推荐流完全不看关注列表了，我关注了三百多个UP主，首页十条里能刷到一条就算运气好；第二，评论区默认按热度排序，新发的评论根本没人看得到；第三，' },
      { type: 'topic', text: '播放器改版吐槽大会' },
      { type: 'text', text: ' 里大家提的倍速记忆问题到现在都没修。' },
      { type: 'lineBreak' },
      // 无空格的长串用来验证 break-word 能否在 60px 字号下正常折行
      { type: 'text', text: 'https://www.bilibili.com/video/BV1xx411c7mDaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      { type: 'lineBreak' },
      { type: 'text', text: '最后 ' },
      { type: 'at', text: '@哔哩哔哩客服', userId: '87654321' },
      { type: 'text', text: ' 麻烦看一眼，完整的复现录屏我放在视频里了👇' }
    ]
  },
  additional: {
    type: 'ADDITIONAL_TYPE_UGC',
    ugc: {
      cover: mockCover('UGC 附加卡封面', 20),
      title: '【实测】新版播放器倍速记忆失效复现全过程，附三种临时绕开办法（标题故意写长看截断）',
      duration: '08:01',
      // 模板拼成 `{play}播放`，这里只给数值段
      play: '12.6万',
      danmaku: '1061'
    }
  }
}
