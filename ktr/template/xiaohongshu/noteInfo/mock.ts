/**
 * 「小红书笔记信息图」(`xiaohongshu/noteInfo`) 的开发面板 mock。
 *
 * 形状照抄 src/module/platform/xiaohongshu/parse/xiaohongshu.ts 里 sendNoteInfo 的 Render 入参：
 * `time` 是 comments.ts 的 formatTime 产物（`YYYY-MM-DD HH:mm` 字符串，不是时间戳），
 * 互动数是接口透传的数字字符串，「万」由模板的 formatNumber 自己进位。
 * `image_list` 的第一张就是封面，模板从第 2 张起取最多 3 张叠成预览、余数显示成 `+N`。
 */
import { createLineBreakNode, createRichTextDocument, createTextNode, createTopicNode, createWebLinkNode } from '@kkk/richtext'

import { mockAvatar, mockImage } from '../../_mock/media'
import type { XiaohongshuNoteInfoData } from './components/types'

export const xiaohongshuNoteinfoBasic: XiaohongshuNoteInfoData = {
  title: '杭州周末｜藏在满觉陇的三家咖啡馆',
  desc: createRichTextDocument([
    createTextNode('桂花季刚过，满觉陇人少了很多，趁周末一口气逛了三家。'),
    createLineBreakNode(),
    // 生产给正文传的 atUsers 是 []，@ 永远不成 mention 节点，只是普通文字
    createTextNode('第三家在巷子最里面，导航会带错路，认准绿色门头。和 @橘子汽水 一起去的，拍照很出片～'),
    createLineBreakNode(),
    createTopicNode('#杭州周末#'),
    createTextNode(' '),
    createTopicNode('#咖啡探店#')
  ], { platform: 'xiaohongshu' }),
  statistics: {
    share_count: '862',
    followed: false,
    relation: 'none',
    liked: false,
    // 过万才会走 formatNumber 的「万」进位分支
    liked_count: '12846',
    collected: false,
    collected_count: '5231',
    comment_count: '417'
  },
  note_id: '66e9a1b2000000001e01f3c4',
  author: {
    user_id: '5f1a2b3c000000000100a001',
    nickname: '周末去哪儿',
    avatar: mockAvatar('作者', 340)
  },
  image_url: mockImage('封面', 1080, 1440, 10),
  time: '2026-09-17 20:26',
  ip_location: '浙江',
  share_url: 'https://www.xiaohongshu.com/discovery/item/66e9a1b2000000001e01f3c4?source=webshare&xhsshare=pc_web&xsec_token=ABmockToken0123456789&xsec_source=pc_share',
  image_list: [
    mockImage('封面', 1080, 1440, 10),
    mockImage('图2', 1080, 1440, 60),
    mockImage('图3', 1080, 1440, 120),
    mockImage('图4', 1080, 1440, 180),
    mockImage('图5', 1080, 1440, 240),
    mockImage('图6', 1080, 1440, 300)
  ],
  is_video: false
}

/** 没有空格的超长链接，用来检查换行 */
const longLink = 'https://www.xiaohongshu.com/explore/66e9a1b2000000001e01f3c5?xsec_token=ABmockToken0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ&xsec_source=pc_share'

export const xiaohongshuNoteinfoVideoLongText: XiaohongshuNoteInfoData = {
  ...xiaohongshuNoteinfoBasic,
  title: '被问爆了！一条视频讲清楚从零开始在家做手冲咖啡需要准备的全部器具、豆子挑选、研磨度和水温的所有细节（建议收藏慢慢看）',
  desc: createRichTextDocument([
    createTextNode('评论区问得最多的几个问题统一回复一下：磨豆机不用一上来就买贵的，入门款够用；水温 90-92℃；粉水比先从 1:15 开始试，再按口味微调。'),
    createLineBreakNode(),
    // 生产把正文里的 http(s) 链接切成 webLink 节点，不会留在 text 里
    createWebLinkNode(longLink, longLink),
    createLineBreakNode(),
    createTopicNode('#手冲咖啡#'),
    createTextNode(' '),
    createTopicNode('#咖啡新手入门#')
  ], { platform: 'xiaohongshu' }),
  statistics: {
    ...xiaohongshuNoteinfoBasic.statistics,
    liked_count: '1284630',
    collected_count: '563127',
    comment_count: '18342',
    // 接口缺字段时 buildNoteStatistics 兜底成数字 0
    share_count: 0
  },
  author: {
    ...xiaohongshuNoteinfoBasic.author,
    nickname: '一个很长很长很长很长很长很长的咖啡博主昵称用来测截断'
  },
  image_url: mockImage('视频封面', 1080, 1920, 200),
  // 生产侧视频笔记的 image_list 只放封面一张，ip_location 缺失时是空串
  image_list: [mockImage('视频封面', 1080, 1920, 200)],
  ip_location: '',
  is_video: true
}
