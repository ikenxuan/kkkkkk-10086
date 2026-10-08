/**
 * B站「视频信息」图（`bilibili/videoInfo`）的开发面板 mock。
 *
 * 形状照抄 src/module/platform/bilibili/parse/bilibili.ts 里 Render('bilibili/videoInfo') 的调用点：
 * 数字是原始值（模板自己进位成「万」），ctime 是秒级时间戳（模板用 date-fns 格式化），
 * desc 是 formatBilibiliVideoDescRichText 产出的富文本，只会出现 text / at / lineBreak 节点。
 */
import { mockAvatar, mockCover } from '../../_mock/media'
import type { BilibiliVideoInfoData } from './components/types'

export const bilibiliVideoinfoBasic: BilibiliVideoInfoData = {
  share_url: 'https://b23.tv/BV1xK4y1C7mD',
  title: '【4K】用三个月时间，把老房子改造成了工作室',
  desc: {
    version: 1,
    nodes: [
      { type: 'text', text: '装修预算、踩坑清单都放在评论区置顶了' },
      { type: 'lineBreak' },
      { type: 'text', text: '剪辑协助 ' },
      { type: 'at', text: '@剪辑师小周' }
    ]
  },
  stat: {
    aid: 1206375489,
    view: 1283746,
    danmaku: 8421,
    reply: 3517,
    favorite: 45210,
    coin: 23870,
    share: 6392,
    now_rank: 0,
    his_rank: 0,
    like: 98214,
    dislike: 0,
    evaluation: '',
    vt: 0
  },
  bvid: 'BV1xK4y1C7mD',
  ctime: 1787651400,
  pic: mockCover('视频封面'),
  owner: {
    mid: 3493110839331412,
    name: '老房子改造计划',
    face: mockAvatar('UP主头像'),
    // 生产在 UP 主没挂头像框时传的就是空串，模板按真值判断跳过
    frame: ''
  },
  hotDanmaku: [
    { content: '前方高能', count: 312 },
    { content: '这个配色绝了', count: 187 },
    { content: '预算多少啊', count: 143 },
    { content: '好家伙直接开始拆墙', count: 96 },
    { content: '哈哈哈哈哈哈', count: 71 }
  ]
}

export const bilibiliVideoinfoLongText: BilibiliVideoInfoData = {
  ...bilibiliVideoinfoBasic,
  title: '【全程无剪辑】耗时三百六十五天，从毛坯到入住的完整记录：水电改造、墙面找平、定制柜体、灯光设计与软装搭配一次讲清楚',
  desc: {
    version: 1,
    nodes: [
      { type: 'text', text: '这一期把一年里所有踩过的坑都整理出来了，包括但不限于：水电师傅中途跑路、瓷砖色差退换、定制柜尺寸量错返工、灯带发热烧掉变压器。' },
      { type: 'lineBreak' },
      { type: 'text', text: '感谢 ' },
      { type: 'at', text: '@装修避坑指南' },
      { type: 'text', text: ' 和 ' },
      { type: 'at', text: '@灯光设计师阿杰' },
      { type: 'text', text: ' 的全程指导，材料清单和预算表格见置顶评论，有问题欢迎在评论区留言，看到都会回复。' }
    ]
  },
  stat: {
    ...bilibiliVideoinfoBasic.stat,
    // 模板的 formatNumber 没有「亿」档，过亿会显示成 12345.7万 这种长串
    view: 123456789,
    reply: 98765,
    like: 8765432,
    coin: 3456789,
    favorite: 4567890,
    share: 1234567
  },
  owner: {
    ...bilibiliVideoinfoBasic.owner,
    name: '一个名字特别长特别长的装修区UP主官方账号',
    usernameMeta: { name: '一个名字特别长特别长的装修区UP主官方账号', vipStatus: 1, nicknameColor: '#FB7299' }
  },
  // 生产用 getHotBilibiliDanmaku(..., 20) 取前 20 条，这里铺满上限看轨道溢出
  hotDanmaku: Array.from({ length: 20 }, (_, i) => ({
    content: i % 3 === 0 ? `第${i + 1}条超长弹幕：这个改造思路真的太值得抄作业了` : `弹幕${i + 1}`,
    count: 400 - i * 17
  }))
}
