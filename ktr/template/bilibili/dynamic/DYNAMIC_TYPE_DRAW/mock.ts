/**
 * B站「图文动态」(`bilibili/dynamic/DYNAMIC_TYPE_DRAW`) 的开发面板 mock。
 *
 * 值照抄 src/module/platform/bilibili/parse/dynamic-parse.ts 图文分支的产物：计数走 `Common.count`
 * （过万才变 `x.x万`，否则是裸数字串），`imageLayout` 生产恒传 `'auto'`，由模板按图片张数挑布局
 * （≤4 竖排、5-8 瀑布流、≥9 九宫格），所以两个条目靠张数分别覆盖竖排与九宫格。
 */
import { mockAvatar, mockImage } from '../../../_mock/media'
import type { BilibiliDynamicData } from './components/types'

export const bilibiliDynamicDrawBasic: BilibiliDynamicData = {
  avatar_url: mockAvatar('UP主头像'),
  usernameMeta: {
    name: '晚风与猫',
    vipStatus: 1,
    nicknameColor: '#FB7299'
  },
  create_time: '2026年09月20日 18:30',
  dianzan: '2.7万',
  pinglun: '1204',
  share: '386',
  render_time: '2026-09-24 10:15:42',
  user_shortid: 3493118494116797,
  total_favorited: '45.6万',
  following_count: '213',
  fans: '8.9万',
  dynamicTYPE: '图文动态',
  dynamic_id: '1051234567890123457',
  share_url: 'https://t.bilibili.com/1051234567890123457',
  text: {
    version: 1,
    platform: 'bilibili',
    nodes: [
      { type: 'text', text: '周末去海边拍了一组，天气好得不像话～' },
      { type: 'topic', text: '随手拍' },
      { type: 'lineBreak' },
      { type: 'text', text: '修图参数问 ' },
      { type: 'at', text: '@调色师阿哲', userId: '23456789' },
      { type: 'text', text: '，原图放评论区了' }
    ]
  },
  // 横竖混排：竖排布局下 object-contain 会按原比例撑高，混比例才看得出间距是否一致
  image_url: [
    { image_src: mockImage('图1 横图', 1440, 1080, 200) },
    { image_src: mockImage('图2 竖图', 1080, 1440, 30) },
    { image_src: mockImage('图3 方图', 1080, 1080, 140) }
  ],
  imageLayout: 'auto',
  additional: undefined
}

export const bilibiliDynamicDrawNineGrid: BilibiliDynamicData = {
  ...bilibiliDynamicDrawBasic,
  dianzan: '128.4万',
  pinglun: '3.2万',
  share: '9.8万',
  title: '【返图】三天两夜的海岛旅行，一次性把九十张里挑出来的全放上来了（标题故意写长看折行）',
  // 11 张：≥9 走九宫格且模板 slice(0, 9)，后两张应当不出现
  image_url: Array.from({ length: 11 }, (_, i) => ({ image_src: mockImage(`图${i + 1}`, 1080, 1080, (i * 33) % 360) })),
  additional: {
    type: 'ADDITIONAL_TYPE_VOTE',
    vote: {
      title: '下次去哪个海岛？',
      desc: '1703人参与',
      status: 1
    }
  }
}
