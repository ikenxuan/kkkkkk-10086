/**
 * 「抖音文章作品」(`douyin/article-work`) 的开发面板 mock。
 *
 * 值照抄 src/module/platform/douyin/parse/render.ts 传进来的形状：计数走 Common.count
 * （超过一万才是 `1.2万`，拿不到是 `无法获取`），create_time 是 `yyyy-MM-dd HH:mm`，
 * markdown 是抖音原样的正文，图片带 ` width=… height=…` 尾巴，由模板自己剥掉。
 */
import { mockAvatar, mockImage } from '../../_mock/media'
import type { DouyinArticleWorkData } from './components/types'

export const douyinArticleWorkBasic: DouyinArticleWorkData = {
  title: '周末两天把老房子的阳台改成了小书房，花费不到三千',
  markdown: [
    '阳台原本堆满杂物，朝南、采光很好，一直觉得浪费。这次趁国庆前的周末动手，**只换软装不动水电**。',
    '',
    '![图片描述](https://mock.invalid/article/before.jpeg width=1080 height=1440)',
    '',
    '## 预算清单',
    '',
    '- 折叠书桌：389 元',
    '- 洞洞板 + 配件：216 元',
    '- 遮光卷帘两幅：458 元',
    '- 落地灯、绿植和地毯：1620 元',
    '',
    '> 最贵的其实是那块地毯，但光脚踩上去是真的舒服。',
    '',
    '![傍晚的光线正好打在书桌上](https://mock.invalid/article/after.jpeg width=1440 height=1080)',
    '',
    '现在每天下班回来都会在这儿坐一会儿，看看书、发发呆。'
  ].join('\n'),
  images: [
    {
      ai_high_image_url: mockImage('改造前', 1080, 1440, 30),
      high_image_url: mockImage('改造前', 1080, 1440, 30),
      // 只当查表键用、模板会换成上面的高清图；不能是 data URI，它的括号会截断 markdown 图片语法
      markdown_url: 'https://mock.invalid/article/before.jpeg',
      origin_image_url: mockImage('改造前', 1080, 1440, 30)
    },
    {
      // 源数据缺这个键时 normalizeArticleImages 给空串，模板靠 || 回落到 high_image_url
      ai_high_image_url: '',
      high_image_url: mockImage('改造后', 1440, 1080, 150),
      markdown_url: 'https://mock.invalid/article/after.jpeg',
      origin_image_url: mockImage('改造后', 1440, 1080, 150)
    }
  ],
  read_time: 4,
  dianzan: '8632',
  pinglun: '417',
  shouchang: '2356',
  share: '598',
  create_time: '2026-09-21 20:37',
  avater_url: mockAvatar('作者头像'),
  username: '慢慢装修日记',
  抖音号: 'manman_zx2019',
  获赞: '36.8万',
  关注: '182',
  粉丝: '4.1万',
  share_url: 'https://www.douyin.com/note/7552918364027135242'
}

export const douyinArticleWorkLongText: DouyinArticleWorkData = {
  ...douyinArticleWorkBasic,
  // 超过 96 字才会落到模板最小的那档标题字号
  title: '从月薪四千到自己开工作室：一个普通县城女孩在短视频行业摸爬滚打的第七年，想把这些年踩过的坑、交过的学费、熬过的夜和遇到的好人都认认真真写下来，给同样在路上、还在犹豫要不要辞职出来单干的你一点点参考和底气',
  // 没有配图时背景那层模糊封面整个不渲染，正文也只剩纯文字
  images: [],
  markdown: [
    '# 写在前面',
    '',
    '这篇很长，建议先收藏。里面没有什么速成秘诀，只有一个普通人一步一步走过来的真实记录，包括`三次`差点放弃的时刻。',
    '',
    '1. 第一年：在别人的团队里剪了八百多条视频，学会了什么叫*完播率*',
    '2. 第三年：出来单干，头半年几乎没有收入',
    '3. 第七年：团队稳定在六个人，终于敢给自己放一周假'
  ].join('\n'),
  // fe_data 里没有 read_time 时生产兜底成 0
  read_time: 0,
  dianzan: '128.6万',
  pinglun: '3.2万',
  shouchang: '47.9万',
  share: '无法获取',
  username: '县城女孩阿满的创业第七年·短视频工作室主理人',
  抖音号: 'aman_studio_official_2019',
  获赞: '2860.3万',
  粉丝: '312.7万'
}

export const douyinArticleWorkBrCases: DouyinArticleWorkData = {
  ...douyinArticleWorkBasic,
  title: '一篇文章里的换行与文字示例',
  images: [],
  markdown: [
    '第一行<br/><br/><br/>第二行',
    '',
    '甲<br>乙<br />丙<BR />丁',
    '',
    '普通段落的上一行\n普通段落的下一行',
    '',
    '行内代码：`<br/>`，实体转义：&lt;br/&gt;，反斜杠转义：\\<br/>。',
    '',
    '隔离文字：<pre><br/></pre>后面的文字<br/>最后一行。',
    '',
    '```html',
    '<br/>',
    '```'
  ].join('\n')
}

export const douyinArticleWorkIndependentCover: DouyinArticleWorkData = {
  ...douyinArticleWorkBasic,
  title: '窗边的书桌与傍晚的光线',
  cover_url: mockImage('头图 F', 1440, 1080, 220),
  markdown: [
    '图前文字：把阳台收拾出来，给书桌留一个靠窗的位置。',
    '',
    '![正文 B](https://mock.invalid/article/body.png width=1080 height=1440)',
    '',
    '图间文字：下午的光线慢慢移过桌面。',
    '',
    '![正文第二图](https://mock.invalid/article/body-second.png width=1440 height=1080)',
    '',
    '图后文字：傍晚打开台灯，继续读完手边的书。'
  ].join('\n'),
  images: [
    {
      ai_high_image_url: mockImage('正文 B', 1080, 1440, 30),
      high_image_url: '',
      markdown_url: 'https://mock.invalid/article/body.png',
      origin_image_url: ''
    },
    {
      ai_high_image_url: '',
      high_image_url: mockImage('正文第二图', 1440, 1080, 150),
      markdown_url: 'https://mock.invalid/article/body-second.png',
      origin_image_url: ''
    }
  ]
}

export const douyinArticleWorkHeadOnly: DouyinArticleWorkData = {
  ...douyinArticleWorkIndependentCover,
  title: '只有头图的阳台改造手记',
  images: [],
  markdown: [
    '这次只留一张头图，正文记下改造时的取舍。',
    '',
    '旧柜子送给了邻居，书桌靠窗摆放，给傍晚的光线留出位置。'
  ].join('\n')
}

export const douyinArticleWorkAppleEmoji: DouyinArticleWorkData = {
  ...douyinArticleWorkIndependentCover,
  title: '包含 Unicode Emoji 与代码块的排版对照',
  markdown: [
    '正文里的表情 😰 与 ✨ 会转成 Apple PNG 行内图，浅深双色和缺省 coverColor 均保持可读。',
    '',
    '行内代码中的 `😰 ✨` 不得替换为图片。',
    '',
    '```txt',
    '代码块里的 😰 与 🎉 必须保留原始文本',
    '```'
  ].join('\n')
}
