/**
 * 「B站评论列表」(`bilibili/comment`) 的开发面板 mock。
 *
 * 形状照抄 src/module/platform/bilibili/parse/bilibili.ts 的 Render 调用与 comments.ts 的 bilibiliComments：
 * `ctime` 是秒级时间戳、`like` 是裸数字（模板自己换算「w」和相对时间），
 * `CommentLength` 走 Common.count（过万才是 `1.2万`），`VideoSize` 是不带单位的 `toFixed(2)`，
 * `Resolution` 是 `宽x高`。生产不填的 fanCard / fansDetail / label_type / status_label 这里也不填。
 */
import type { RichTextDocument } from '@kkk/richtext'

import { mockAvatar, mockImage } from '../../_mock/media'
import type { BilibiliCommentData } from './components/types'

export const bilibiliCommentBasic: BilibiliCommentData = {
  Type: '视频',
  CommentLength: '2.3万',
  VideoSize: '87.34',
  Clarity: '1080P 高清',
  ImageLength: 0,
  shareurl: 'https://b23.tv/BV1xx411c7mD',
  share_url: 'https://b23.tv/BV1xx411c7mD',
  Resolution: '1920x1080',
  AuthorAvatar: mockAvatar('UP主', 200),
  CommentsData: [
    {
      avatar: mockAvatar('UP主', 200),
      uname: '老番茄',
      unameColor: '#FB7299',
      level: 6,
      frame: '',
      message: {
        version: 1,
        platform: 'bilibili',
        nodes: [
          { type: 'text', text: '感谢大家的支持！这期拍了整整三个月' },
          { type: 'emoji', name: '[打call]', src: mockImage('call', 64, 64, 330) },
          { type: 'lineBreak' },
          { type: 'text', text: '下期想看什么在评论区告诉我～' }
        ]
      },
      pictures: [],
      vipstatus: 1,
      // 秒级时间戳，模板用 fromUnixTime 换成「3 天前」这类相对时间
      ctime: 1789900000,
      location: '上海',
      replylength: 1286,
      like: 45872,
      isTop: true,
      isUP: true,
      replies: [
        {
          avatar: mockAvatar('路人甲', 40),
          uname: '今天也要早睡',
          unameColor: null,
          level: 5,
          frame: '',
          message: {
            version: 1,
            platform: 'bilibili',
            nodes: [
              { type: 'mention', text: '@老番茄', userId: '546195' },
              { type: 'text', text: ' 想看续集！' }
            ]
          },
          pictures: [],
          ctime: 1789950000,
          location: '广东',
          like: 312,
          isUP: false,
          vipstatus: 0
        }
      ]
    },
    {
      avatar: mockAvatar('评论2', 120),
      uname: '一只咸鱼',
      unameColor: null,
      level: 4,
      frame: mockImage('头像框', 240, 240, 45),
      message: { version: 1, platform: 'bilibili', nodes: [{ type: 'text', text: '第 3 分 12 秒那个镜头太绝了，截图留念' }] },
      pictures: [mockImage('截图', 1280, 720, 170)],
      vipstatus: 0,
      ctime: 1790150000,
      location: '四川',
      replylength: 0,
      like: 8964,
      isTop: false,
      isUP: false,
      replies: []
    },
    {
      avatar: mockAvatar('评论3', 20),
      uname: '拾光旅人',
      unameColor: '#FB7299',
      level: 6,
      frame: '',
      message: { version: 1, platform: 'bilibili', nodes: [{ type: 'text', text: '同款机位去打卡了，分享几张' }] },
      // 超过两张时模板只露两张缩略图并叠「+N」
      pictures: [mockImage('图1', 800, 800, 10), mockImage('图2', 800, 800, 90), mockImage('图3', 800, 800, 250)],
      vipstatus: 1,
      ctime: 1788000000,
      location: '浙江',
      replylength: 3,
      like: 527,
      isTop: false,
      isUP: false,
      replies: []
    }
  ]
}

// 动态分支不做评论数守卫，空列表会真走到「暂无评论数据」；不展开 Basic，否则会带上动态根本不传的 VideoSize / Clarity
export const bilibiliCommentDynamicEmpty: BilibiliCommentData = {
  Type: '动态',
  CommentLength: '0',
  ImageLength: 9,
  shareurl: '动态分享链接',
  share_url: 'https://t.bilibili.com/1050347206475612169',
  Resolution: null,
  AuthorAvatar: mockAvatar('UP主', 200),
  CommentsData: []
}
