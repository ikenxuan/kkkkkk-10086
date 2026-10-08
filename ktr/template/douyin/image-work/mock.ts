/**
 * 「抖音图文作品」(`douyin/image-work`) 的开发面板 mock。
 *
 * 值的格式照抄 src/module/platform/douyin/parse/render.ts 里 Render('douyin/image-work') 的入参：
 * 计数走 Common.count，过万才是 `12.3万` 这种一位小数加「万」，不到一万是裸整数字符串；
 * `create_time` 是 Unix 秒，由模板自己格式化；标题与正文是 buildDescRichText 产出的富文本文档。
 * 图片一律走 _mock/media 的占位图，真 CDN 链接在面板页必然 403。
 */
import { createHashtagNode, createLineBreakNode, createMentionNode, createRichTextDocument, createTextNode } from '@kkk/richtext'

import { mockAvatar, mockImage } from '../../_mock/media'
import type { DouyinImageWorkData } from './components/types'

export const douyinImageWorkBasic: DouyinImageWorkData = {
  image_list: {
    images: [
      { url: mockImage('封面', 1080, 1440, 20), media_type: 'live' },
      { url: mockImage('第2张', 1080, 1440, 60), media_type: 'static' },
      { url: mockImage('第3张', 1080, 1440, 120), media_type: 'live' },
      { url: mockImage('第4张', 1080, 1440, 180), media_type: 'clip' },
      { url: mockImage('第5张', 1080, 1440, 240), media_type: 'static' }
    ],
    // 总数大于列表长度是真实情况：预览只取 3 张，剩下的靠「+N」角标体现
    total_count: 9
  },
  title: createRichTextDocument([createTextNode('周末去了趟莫干山，终于拍到了云海')], { platform: 'douyin' }),
  desc: createRichTextDocument([
    createTextNode('凌晨四点出发，山顶等了一个多小时才散雾。'),
    createLineBreakNode(),
    createTextNode('同行的 '),
    createMentionNode('@阿杰不吃香菜', '98765432101'),
    createTextNode(' 负责航拍，机位都在最后一张。'),
    createLineBreakNode(),
    createHashtagNode('#莫干山'),
    createTextNode(' '),
    createHashtagNode('#云海'),
    createTextNode(' '),
    createHashtagNode('#周末去哪儿')
  ], { platform: 'douyin' }),
  // extractIpLocation 已剥掉「IP属地：」前缀，模板只拿到省份
  ip_location: '浙江',
  suggest_word: { hint_text: '大家都在搜：', word: '莫干山云海最佳观赏时间' },
  music: { author: '陈绮贞', title: '旅行的意义', cover: mockAvatar('BGM', 30) },
  dianzan: '3.2万',
  pinglun: '1846',
  shouchang: '5.7万',
  share: '9021',
  create_time: 1758610800,
  avater_url: mockAvatar('作者'),
  username: '山系旅行手记',
  抖音号: 'shanxi_trip',
  获赞: '286.4万',
  关注: '312',
  粉丝: '41.8万',
  share_url: 'https://www.douyin.com/note/7553012345678901234',
  dynamicTYPE: '图文作品'
}

export const douyinImageWorkCoCreators: DouyinImageWorkData = {
  ...douyinImageWorkBasic,
  // 标题过 96 字才会落到最小字号档，顺带看断行
  title: createRichTextDocument([
    createTextNode('三天两夜川西小环线全攻略：从成都出发经雅安、泸定到新都桥，再翻折多山去塔公草原和木雅圣地，住宿、包车、高反应对、机位和每一段的路况都整理在这里了，收藏起来慢慢看，出发前再对照一遍就不会踩坑，建议九月底出发')
  ], { platform: 'douyin' }),
  desc: createRichTextDocument([createHashtagNode('#川西旅行'), createTextNode(' '), createHashtagNode('#自驾游攻略')], { platform: 'douyin' }),
  ip_location: undefined,
  suggest_word: undefined,
  // 无封面走音符图标分支；超长歌名看 truncate
  music: { author: '@川西旅行攻略创作的原声', title: '原声 - 川西旅行攻略 - 一路向西的风景都在这首歌里了' },
  dianzan: '128.6万',
  pinglun: '3.4万',
  shouchang: '96.2万',
  share: '21.7万',
  image_list: {
    images: [
      { url: mockImage('封面', 1080, 1920, 200), media_type: 'clip' },
      { url: mockImage('第2张', 1080, 1920, 260), media_type: 'static' }
    ],
    total_count: 35
  },
  username: '川西旅行攻略·一路向西的风景记录者',
  粉丝: '1024.3万',
  // 共创人数多于列表：模板最多列 8 个，剩下的显示「剩余 N 个」
  cooperation_info: {
    co_creator_nums: 12,
    co_creators: [
      { avatar_url: mockAvatar('作者'), nickname: '川西旅行攻略·一路向西的风景记录者', role_title: '作者' },
      { avatar_url: mockAvatar('摄影', 30), nickname: '阿杰不吃香菜', role_title: '摄影' },
      { nickname: '小鹿的航拍日记｜无人机风光摄影', role_title: '航拍' },
      { avatar_url: mockAvatar('剪辑', 150), nickname: '剪辑师老王', role_title: '' }
    ]
  }
}
