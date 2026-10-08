/**
 * 「快手评论列表」(`kuaishou/comment`) 的开发面板 mock。
 *
 * 形状照抄 src/module/platform/kuaishou/parse/kuaishou.ts 的 Render 调用与 comments.ts 的产出：
 * 生产只走 `Type: '视频'`，`VideoSize` 是 `toFixed(2)` 的 MB 字符串（模板自己补「MB」），
 * 点赞/播放是接口原始数字，`create_time` 是毫秒时间戳（模板用 date-fns 转相对时间）。
 * 生产从不填 `ip_label` / `commentimage` / `sticker`，所以这里也不填。
 */
import { mockAvatar } from '../../_mock/media'
import type { KuaishouCommentData } from './components/types'

export const kuaishouCommentBasic: KuaishouCommentData = {
  Type: '视频',
  CommentLength: 3,
  VideoSize: '12.47',
  likeCount: 28364,
  viewCount: 1093527,
  // 生产传的是 photoUrl 视频直链，只编进二维码不 fetch；长度照线上，二维码密度才对得上
  share_url: 'https://v2.kwaicdn.com/ksc2/Hq3mZr8Tn1XwLp0aVbC7dEfGhIjKlMnOpQrStUvWxYz2A4B6C8D0E1F3G5H7J9K_b.mp4?pkey=AAXtR0cJmTwq2yU5nVb8LkQe3sDf6GhJ9aZx1CvB4nM7oPqRsT0uWy3zA6bD9eF2gH5iJ8kL1mN4oP7qR0sT3uV6wX9yZ&tag=1-1790150400-unknown-0-abcdef1234-3f9a&clientCacheKey=3xabcdefghijklm_b.mp4&di=7b2c9e41&bp=14734&tt=b&ss=vp',
  AuthorAvatar: mockAvatar('作者', 340),
  CommentsData: [
    {
      cid: '865123409871234561',
      aweme_id: '865123409871234561',
      nickname: '晚风吹过山岗',
      userimageurl: mockAvatar('晚风', 20),
      text: {
        version: 1,
        platform: 'kuaishou',
        nodes: [{ type: 'text', text: '这个转场太丝滑了，求教程！' }]
      },
      digg_count: 15872,
      create_time: 1790150400000,
      reply_comment_total: 214
    },
    {
      cid: '865123409871234562',
      aweme_id: '865123409871234562',
      nickname: '一只会飞的土豆',
      userimageurl: mockAvatar('土豆', 60),
      text: {
        version: 1,
        platform: 'kuaishou',
        // 生产把换行切成 lineBreak 节点，text 里不会带 \n
        nodes: [{ type: 'text', text: '第三遍了，BGM 叫什么啊' }, { type: 'lineBreak' }, { type: 'text', text: '有没有人知道' }]
      },
      digg_count: 9421,
      create_time: 1790064000000,
      reply_comment_total: 37
    },
    {
      cid: '865123409871234563',
      aweme_id: '865123409871234563',
      nickname: '阿杰',
      userimageurl: mockAvatar('阿杰', 200),
      text: {
        version: 1,
        platform: 'kuaishou',
        nodes: [{ type: 'text', text: '支持' }]
      },
      // 万以下走原样、0 回复走「回复」分支，两条格式化路径都要露出来
      digg_count: 862,
      create_time: 1789027200000,
      reply_comment_total: 0
    }
  ]
}

export const kuaishouCommentLongText: KuaishouCommentData = {
  ...kuaishouCommentBasic,
  CommentLength: 2,
  VideoSize: '1024.83',
  // 头部直接插原始数字、不进位到「万」，九位数最容易把二维码挤出去
  likeCount: 3862715,
  viewCount: 128937564,
  CommentsData: [
    {
      ...kuaishouCommentBasic.CommentsData[0],
      cid: '865123409871234571',
      aweme_id: '865123409871234571',
      nickname: '这是一个非常非常长的快手昵称用来测试昵称会不会溢出',
      text: {
        version: 1,
        platform: 'kuaishou',
        nodes: [
          { type: 'text', text: '看完整个视频我真的忍不住要说几句：从开头的空镜到中段的跟拍，每一个转场都卡在鼓点上，调色也很统一，一点都不像手机拍的。' },
          { type: 'lineBreak' },
          { type: 'text', text: '唯一的建议是结尾字幕可以再停留久一点，没来得及看清楚就结束了。' },
          { type: 'lineBreak' },
          { type: 'text', text: 'https://www.kuaishou.com/short-video/3xabcdefghijklmnopqrstuvwxyz0123456789' }
        ]
      },
      digg_count: 1286430,
      reply_comment_total: 5821
    },
    {
      ...kuaishouCommentBasic.CommentsData[1],
      cid: '865123409871234572',
      aweme_id: '865123409871234572',
      text: {
        version: 1,
        platform: 'kuaishou',
        nodes: [{ type: 'text', text: '哈'.repeat(120) }]
      }
    }
  ]
}
