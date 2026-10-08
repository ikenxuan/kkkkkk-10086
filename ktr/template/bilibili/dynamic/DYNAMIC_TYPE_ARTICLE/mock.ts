/**
 * B站「专栏动态」卡片的开发面板 mock。
 *
 * 值照抄 src/module/platform/bilibili/shared/article-loader.ts 的 buildArticleCardPayload
 * 与 buildDynamicAuthorFields 的产物形状：stats 是裸数字（模板直接排版、不格式化），
 * 作者统计栏是生产侧已经格式化好的文本。
 */
import { mockAvatar, mockCover } from '../../../_mock/media'
import type { BilibiliArticleDynamicData } from './components/types'

export const bilibiliDynamicArticleBasic: BilibiliArticleDynamicData = {
  avatar_url: mockAvatar('专栏作者'),
  usernameMeta: { name: '碎碎念的阿澈', vipStatus: 1, nicknameColor: '#FB7299' },
  // module_author.pub_time 的原样文本，不是 ISO
  create_time: '2026年09月23日 20:15',
  title: '从零开始折腾家用 NAS：一年踩坑总结',
  summary: '硬盘选型、RAID 取舍、备份策略和那些没人告诉你的散热问题。',
  banner_url: mockCover('专栏封面'),
  categories: [
    { id: 17, name: '科技', parent_id: 0 },
    { id: 18, name: '数码', parent_id: 17 }
  ],
  words: 4826,
  stats: { view: 23517, like: 1284, favorite: 956, reply: 213, share: 87, coin: 402, dynamic: 87 },
  body: {
    version: 1,
    platform: 'bilibili',
    nodes: [
      { type: 'heading', level: 2, nodes: [{ type: 'text', text: '一、为什么要自己搭' }] },
      {
        type: 'paragraph',
        nodes: [
          { type: 'text', text: '去年网盘限速之后，我终于下定决心。感谢 ' },
          { type: 'at', text: '@硬件茶谈', userId: '12345678' },
          { type: 'text', text: ' 的科普，' },
          { type: 'text', text: '先说结论：别省散热钱。', style: { bold: true } }
        ]
      },
      { type: 'image', src: mockCover('正文配图', 150), caption: '机柜第一版，后来重新理了线' },
      {
        type: 'list',
        ordered: true,
        items: [
          { type: 'listItem', nodes: [{ type: 'text', text: '硬盘：4 × 8TB 氦气盘' }] },
          { type: 'listItem', nodes: [{ type: 'text', text: '阵列：RAID 5，另配一块冷备' }] },
          { type: 'listItem', nodes: [{ type: 'text', text: '备份：3-2-1 原则，异地一份' }] }
        ]
      },
      { type: 'codeBlock', language: 'bash', content: 'smartctl -a /dev/sda | grep Temperature' },
      { type: 'linkCard', title: '上一篇：NAS 硬盘选购指南', url: 'https://www.bilibili.com/read/cv38001234' }
    ]
  },
  render_time: '2026-09-24 10:32:08',
  dynamicTYPE: '专栏动态解析',
  share_url: 'https://www.bilibili.com/read/cv38124567',
  user_shortid: 3493118494526187,
  // Common.count 的产物：过万才折成「x.x万」，否则是裸数字串
  total_favorited: '12.6万',
  following_count: '328',
  fans: '4.7万'
}

export const bilibiliDynamicArticleLongText: BilibiliArticleDynamicData = {
  ...bilibiliDynamicArticleBasic,
  frame: mockAvatar('头像框', 40),
  title: '【万字长文】我把家里的旧笔记本、软路由、两台二手服务器和一台被遗忘在柜子里的树莓派全部整合进了一套自建家庭数据中心，这是完整记录',
  // 生产侧封面缺失时兜底成空串而不是省略字段
  banner_url: '',
  summary: '',
  words: 28413,
  // stats 模板原样输出不做「万」折算，七位数正是互动栏会不会被挤爆的看点
  stats: { view: 1873204, like: 96521, favorite: 138007, reply: 4821, share: 2317, coin: 51236, dynamic: 2317 },
  total_favorited: '231.4万',
  // Common.count 收到 null 时的兜底文案
  following_count: '无法获取',
  fans: '58.9万'
}
