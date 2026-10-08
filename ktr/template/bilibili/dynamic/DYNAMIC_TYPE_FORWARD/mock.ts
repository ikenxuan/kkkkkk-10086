/**
 * B站「转发动态」(`bilibili/dynamic/DYNAMIC_TYPE_FORWARD`) 的开发面板 mock。
 *
 * 值照抄 src/module/platform/bilibili/parse/dynamic-parse.ts 转发分支与 buildForwardPayload 的产物：
 * 计数走 `Common.count`（过万才变 `x.x万`，否则是裸数字串），`render_time` 是 `yyyy-MM-dd HH:mm:ss`，
 * 原动态的 `duration_text` 是接口原样的 `mm:ss`。转发动态本身不带图，生产固定传 `imgList: null`。
 */
import { mockAvatar, mockCover } from '../../../_mock/media'
import type { BilibiliForwardDynamicData } from './components/types'

export const bilibiliDynamicForwardBasic: BilibiliForwardDynamicData = {
  avatar_url: mockAvatar('转发者头像'),
  usernameMeta: {
    name: '晚风与猫',
    vipStatus: 1,
    nicknameColor: '#FB7299'
  },
  create_time: '2026年09月21日 20:05',
  dianzan: '2386',
  pinglun: '154',
  share: '37',
  render_time: '2026-09-24 10:15:42',
  user_shortid: 3493118494116797,
  total_favorited: '45.6万',
  following_count: '213',
  fans: '8.9万',
  dynamicTYPE: '转发动态解析',
  dynamic_id: '1052345678901234567',
  share_url: 'https://t.bilibili.com/1052345678901234567',
  text: {
    version: 1,
    platform: 'bilibili',
    nodes: [
      { type: 'text', text: '这期讲得太清楚了，收藏了慢慢看 ' },
      { type: 'at', text: '@混音老师小周', userId: '12345678' }
    ]
  },
  imgList: null,
  original_content: {
    DYNAMIC_TYPE_AV: {
      avatar_url: mockAvatar('原UP主头像', 150),
      usernameMeta: {
        name: '硬核拆机实验室',
        vipStatus: 0,
        nicknameColor: null
      },
      create_time: '2026年09月19日 12:00',
      cover: mockCover('原视频封面', 190),
      duration_text: '12:47',
      // 模板拼成 `{play}观看 {danmaku}弹幕`，这里只给数值段
      play: '36.8万',
      danmaku: '2417',
      title: {
        version: 1,
        platform: 'bilibili',
        nodes: [{ type: 'text', text: '拆了一台十年前的旗舰机，里面的做工现在还有人比得上吗？' }]
      },
      text: {
        version: 1,
        platform: 'bilibili',
        nodes: [
          { type: 'text', text: '这期拍了两个月，' },
          { type: 'topic', text: '数码拆解' },
          { type: 'text', text: ' 系列终于更新了' }
        ]
      }
    }
  }
}

export const bilibiliDynamicForwardDrawLongText: BilibiliForwardDynamicData = {
  ...bilibiliDynamicForwardBasic,
  dianzan: '128.4万',
  pinglun: '3.2万',
  share: '9.8万',
  text: {
    version: 1,
    platform: 'bilibili',
    nodes: [
      { type: 'text', text: '转发一下，顺便说两句：这组图拍的是凌晨四点的海边，我去年也在同一个位置蹲过三个晚上，一次都没等到这种云。' },
      { type: 'lineBreak' },
      // 无空格长串验证 break-word 在 60px 字号下能否折行
      { type: 'text', text: 'https://www.bilibili.com/opus/1051234567890123456aaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
    ]
  },
  original_content: {
    DYNAMIC_TYPE_DRAW: {
      avatar_url: mockAvatar('原UP主头像', 30),
      usernameMeta: {
        name: '一个名字特别特别长的摄影UP主昵称用来看看会不会把头部挤爆',
        vipStatus: 1,
        nicknameColor: '#FB7299'
      },
      create_time: '2026年09月18日 04:32',
      text: {
        version: 1,
        platform: 'bilibili',
        nodes: [
          { type: 'topic', text: '风光摄影' },
          { type: 'text', text: ' 蹲了一整晚，天亮前那十分钟的颜色值回所有等待。' }
        ]
      },
      // 恰好 4 张会走 grid-cols-2 分支，3/5 张以上是 grid-cols-3
      image_url: [
        { image_src: mockCover('原图 1', 20) },
        { image_src: mockCover('原图 2', 60) },
        { image_src: mockCover('原图 3', 200) },
        { image_src: mockCover('原图 4', 260) }
      ]
    }
  }
}
