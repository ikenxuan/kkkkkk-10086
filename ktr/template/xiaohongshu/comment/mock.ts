/**
 * 「小红书评论图」(`xiaohongshu/comment`) 的开发面板 mock。
 *
 * 形状照抄 src/module/platform/xiaohongshu/parse/comments.ts 的 buildRenderComments 输出：
 * `create_time` 是毫秒时间戳、`like_count` / `sub_comment_count` 是数字字符串，
 * 相对时间和「1.2w」都由模板自己格式化；子评论的 `pictures` 是裸 URL 数组，和父级的对象数组不同。
 * 时间戳写死而不用 Date.now()：面板刷新时相对时间只随真实时间漂移，不会每次跳。
 */
import { createEmojiNode, createMentionNode, createRichTextDocument, createTextNode } from '@kkk/richtext'

import { mockAvatar, mockImage } from '../../_mock/media'
import type { XiaohongshuCommentData } from './components/types'

export const xiaohongshuCommentBasic: XiaohongshuCommentData = {
  Type: '图文',
  CommentLength: 4,
  ImageLength: 9,
  share_url: 'https://www.xiaohongshu.com/discovery/item/66e9a1b2000000001e01f3c4?xsec_token=ABmockToken0123456789&xsec_source=pc_share',
  AuthorAvatar: mockAvatar('作者', 340),
  CommentsData: [
    {
      id: '66e9b0010000000012a3f001',
      note_id: '66e9a1b2000000001e01f3c4',
      content: createRichTextDocument([
        createTextNode('补充一下：第三张的咖啡馆在巷子最里面，导航会带错路，认准绿色门头'),
        createEmojiNode('[哇R]', mockImage('哇', 64, 64, 10))
      ], { platform: 'xiaohongshu' }),
      user_info: { user_id: '5f1a2b3c000000000100a001', nickname: '周末去哪儿', image: mockAvatar('作者', 340), xsec_token: 'ABmockUser01' },
      // 2026-09-17 20:26 (UTC+8)，毫秒
      create_time: 1789647960000,
      ip_location: '浙江',
      like_count: '12846',
      liked: false,
      pictures: [
        {
          height: 1440,
          width: 1080,
          url_pre: mockImage('评论配图', 1080, 1440, 150),
          url_default: mockImage('评论配图', 1080, 1440, 150),
          info_list: [{ image_scene: 'WB_DFT', url: mockImage('评论配图', 1080, 1440, 150) }]
        }
      ],
      sub_comment_count: '0',
      sub_comments: [],
      show_tags: ['is_author', 'user_top'],
      at_users: [],
      status: 0
    },
    {
      id: '66e9b0020000000012a3f002',
      note_id: '66e9a1b2000000001e01f3c4',
      content: createRichTextDocument([createTextNode('请问九月底去还能看到桂花吗？想带爸妈一起')], { platform: 'xiaohongshu' }),
      user_info: { user_id: '5f1a2b3c000000000100a002', nickname: '橘子汽水', image: mockAvatar('橘子', 30), xsec_token: 'ABmockUser02' },
      create_time: 1789661000000,
      ip_location: '上海',
      like_count: '356',
      liked: true,
      pictures: [],
      // 接口总数比实际带回的子评论多，生产侧只截前 3 条，这里故意让「共N条回复」大于列表长度
      sub_comment_count: '27',
      sub_comments: [
        {
          id: '66e9b0020000000012a3f101',
          note_id: '66e9a1b2000000001e01f3c4',
          content: createRichTextDocument([createTextNode('可以的，满觉陇那片到十月初都还开着')], { platform: 'xiaohongshu' }),
          user_info: { user_id: '5f1a2b3c000000000100a001', nickname: '周末去哪儿', image: mockAvatar('作者', 340), xsec_token: 'ABmockUser01' },
          create_time: 1789662800000,
          ip_location: '浙江',
          like_count: '88',
          liked: false,
          pictures: [],
          show_tags: ['is_author'],
          at_users: [],
          status: 0,
          target_comment: {
            id: '66e9b0020000000012a3f002',
            user_info: { user_id: '5f1a2b3c000000000100a002', nickname: '橘子汽水', image: mockAvatar('橘子', 30), xsec_token: 'ABmockUser02' }
          }
        },
        {
          id: '66e9b0020000000012a3f102',
          note_id: '66e9a1b2000000001e01f3c4',
          content: createRichTextDocument([
            createTextNode('回复 '),
            createMentionNode('@橘子汽水'),
            createTextNode(' 工作日去人少很多，周末停车很难')
          ], { platform: 'xiaohongshu' }),
          user_info: { user_id: '5f1a2b3c000000000100a003', nickname: '杭州本地土著', image: mockAvatar('土著', 200), xsec_token: 'ABmockUser03' },
          create_time: 1789670000000,
          ip_location: '浙江',
          like_count: '19',
          liked: false,
          pictures: [mockImage('子评论图', 800, 600, 90)],
          show_tags: [],
          at_users: ['橘子汽水'],
          status: 0
        }
      ],
      show_tags: [],
      at_users: [],
      status: 0
    },
    {
      id: '66e9b0030000000012a3f003',
      note_id: '66e9a1b2000000001e01f3c4',
      content: createRichTextDocument([createTextNode('收藏了，下个月就去！')], { platform: 'xiaohongshu' }),
      user_info: { user_id: '5f1a2b3c000000000100a004', nickname: '小鹿乱撞', image: mockAvatar('小鹿', 110), xsec_token: 'ABmockUser04' },
      create_time: 1789700000000,
      ip_location: '广东',
      like_count: '42',
      liked: false,
      pictures: [],
      sub_comment_count: '0',
      sub_comments: [],
      show_tags: [],
      at_users: [],
      status: 0
    },
    {
      id: '66e9b0040000000012a3f004',
      note_id: '66e9a1b2000000001e01f3c4',
      content: createRichTextDocument([createTextNode('去年也去过，确实值得')], { platform: 'xiaohongshu' }),
      user_info: { user_id: '5f1a2b3c000000000100a005', nickname: '慢慢走', image: mockAvatar('慢慢', 250), xsec_token: 'ABmockUser05' },
      // 2026-05-01，超过 90 天走模板的 yyyy-MM-dd 分支而不是「N天前」
      create_time: 1777629600000,
      // 生产侧解析不到 IP 时兜底成「未知」，不是空串
      ip_location: '未知',
      like_count: '0',
      liked: false,
      pictures: [],
      sub_comment_count: '0',
      sub_comments: [],
      show_tags: [],
      at_users: [],
      status: 0
    }
  ]
}

// 视频笔记生产侧 ImageLength 传 0；超长无空格文案 + 超长昵称用来看换行与标签挤压
export const xiaohongshuCommentLongText: XiaohongshuCommentData = {
  ...xiaohongshuCommentBasic,
  Type: '视频',
  CommentLength: 1,
  ImageLength: 0,
  CommentsData: [
    {
      ...xiaohongshuCommentBasic.CommentsData[1],
      id: '66e9b0050000000012a3f005',
      content: createRichTextDocument([
        createTextNode('整理了一份完整路线，从龙井村出发一路走到九溪烟树再绕回满觉陇，全程大概十二公里，中间有三处可以歇脚的茶室，建议早上八点前出发避开旅行团，下午两点之后光线最适合拍照，'),
        createTextNode('备忘链接https://www.xiaohongshu.com/explore/66e9a1b2000000001e01f3c4?xsec_token=ABmockToken0123456789abcdefghijklmnopqrstuvwxyz')
      ], { platform: 'xiaohongshu' }),
      user_info: { user_id: '5f1a2b3c000000000100a006', nickname: '一只每天都在认真研究杭州周边徒步路线的大橘猫', image: mockAvatar('大橘', 40), xsec_token: 'ABmockUser06' },
      like_count: '1284600',
      sub_comment_count: '3',
      show_tags: ['is_author', 'user_top']
    }
  ]
}
