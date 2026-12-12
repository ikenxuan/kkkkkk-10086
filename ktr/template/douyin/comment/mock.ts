/**
 * 「抖音评论图」(`douyin/comment`) 的开发面板 mock。
 *
 * 形状照抄 src/module/platform/douyin/parse/one-work.ts 里 Render('douyin/comment') 的载荷：
 * `VideoSize` 是 formatVideoSize 的两位小数 MB 串（模板自己拼 `MB`），`Resolution` 是 `宽 x 高`，
 * 时间和点赞数给原始秒级时间戳与整数，由模板自己格式化成「3天前」「1.2w」。
 * 时间戳是写死的常量而不是 Date.now()：面板刷新时相对时间只随真实时间漂移，不会每次跳。
 */
import { createMentionNode, createRichTextDocument, createSearchKeywordNode, createTextNode } from '@kkk/richtext'

import { mockAvatar, mockImage } from '../../_mock/media'
import type { DouyinCommentData } from './components/types'

export const douyinCommentBasic: DouyinCommentData = {
  Type: '视频',
  CommentLength: 5,
  VideoSize: '38.62',
  VideoFPS: 30,
  Region: 'CN',
  suggestWrod: ['猫咪洗澡教程', '布偶猫怕水怎么办', '宠物吹水机推荐'],
  Resolution: '1080 x 1920',
  share_url: 'https://www.douyin.com/video/7412345678901234567',
  Author: '橘座日常',
  AuthorAvatar: mockAvatar('橘座', 20),
  Statistics: {
    digg_count: 128634,
    comment_count: 3412,
    share_count: 8765,
    collect_count: 21490
  },
  // 2026-09-17 20:26 (UTC+8)，秒级
  CreateTime: 1789647960,
  maxDepth: 6,
  CommentsData: [
    {
      id: 1,
      cid: '7412400000000000001',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('评论1', 200),
      nickname: '橘座日常',
      label_type: 1,
      status_label: '置顶',
      text: createRichTextDocument([createTextNode('它其实不怕水，只是怕吹风机的声音 😂')], { platform: 'douyin' }),
      create_time: 1789650000,
      ip_label: '浙江',
      digg_count: 15872,
      is_author_digged: false
    },
    {
      id: 2,
      cid: '7412400000000000002',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('评论2', 120),
      nickname: '今天也要早睡',
      status_label: '作者赞过',
      is_author_digged: true,
      text: createRichTextDocument([
        createMentionNode('@布偶研究所', 'MS4wLjABAAAAmock01'),
        createTextNode(' 快来看，和你家那只一模一样')
      ], { platform: 'douyin' }),
      is_At_user_id: ['MS4wLjABAAAAmock01'],
      create_time: 1789661000,
      ip_label: '广东',
      digg_count: 2341
    },
    {
      id: 3,
      cid: '7412400000000000003',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('评论3', 60),
      nickname: '铲屎官小周',
      text: createRichTextDocument([
        createTextNode('同款，后来换了'),
        createSearchKeywordNode('宠物吹水机', '7412499999999999001'),
        createTextNode('就好多了')
      ], { platform: 'douyin' }),
      search_text: [{ search_text: '宠物吹水机', search_query_id: '7412499999999999001' }],
      create_time: 1789672000,
      ip_label: '四川',
      digg_count: 986
    },
    {
      id: 4,
      cid: '7412400000000000004',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('评论4', 330),
      nickname: 'momo',
      text: createRichTextDocument([createTextNode('我家这位洗完是这个表情')], { platform: 'douyin' }),
      // 评论配图是竖图，用来看 object-contain 下的高度撑开
      commentimage: [mockImage('评论配图', 720, 960, 180)],
      create_time: 1789700000,
      ip_label: '北京',
      digg_count: 57
    },
    {
      id: 5,
      cid: '7412400000000000005',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('评论5', 240),
      nickname: '夜猫子不睡觉',
      text: createRichTextDocument([createTextNode('求问沐浴露用的哪款？')], { platform: 'douyin' }),
      create_time: 1789730000,
      ip_label: '上海',
      digg_count: 412,
      replyComment: [
        {
          cid: '7412400000000000051',
          // 父 id 等于根评论 cid 时组件把它当第一层，不会去找父节点
          reply_to_reply_id: '7412400000000000005',
          reply_to_username: '',
          nickname: '橘座日常',
          label_text: '作者',
          userimageurl: mockAvatar('作者', 20),
          text: createRichTextDocument([createTextNode('宠物专用的无泪配方，链接放主页了')], { platform: 'douyin' }),
          text_extra: [],
          image_list: null,
          create_time: 1789733600,
          ip_label: '浙江',
          digg_count: 88
        },
        {
          cid: '7412400000000000052',
          reply_to_reply_id: '7412400000000000051',
          reply_to_username: '橘座日常',
          nickname: '夜猫子不睡觉',
          label_text: '',
          userimageurl: mockAvatar('评论5', 240),
          text: createRichTextDocument([createTextNode('收到，谢谢！')], { platform: 'douyin' }),
          text_extra: [],
          image_list: null,
          create_time: 1789737200,
          ip_label: '上海',
          digg_count: 3
        }
      ]
    }
  ]
}

// 图集走另一条规格分支（Region · N张），视频专有字段置空；再压上超长昵称/正文和过亿点赞看换行与进位
export const douyinCommentLongText: DouyinCommentData = {
  ...douyinCommentBasic,
  Type: '图集',
  CommentLength: 3,
  VideoSize: undefined,
  VideoFPS: undefined,
  ImageLength: 35,
  Resolution: null,
  share_url: 'https://www.douyin.com/note/7412345678901234999',
  Author: '一个名字特别特别长的旅行摄影博主今天也在路上',
  Statistics: {
    digg_count: 123456789,
    comment_count: 1024368,
    share_count: 99999,
    collect_count: 10000
  },
  CommentsData: douyinCommentBasic.CommentsData.slice(0, 2).concat({
    id: 3,
    cid: '7412400000000000999',
    aweme_id: '7412345678901234999',
    userimageurl: mockAvatar('长评', 0),
    nickname: '这是一个非常非常非常长的抖音昵称用来测试溢出截断',
    status_label: '作者赞过',
    is_author_digged: true,
    text: createRichTextDocument([
      createTextNode('第一张是在洱海边等了两个小时才等到的日落，第二张是苍山脚下的小巷子，'),
      createTextNode('第三张开始是大理古城的夜景，整套图没有调色，全是原图直出。'),
      createTextNode('Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    ], { platform: 'douyin' }),
    create_time: 1789740000,
    ip_label: '云南',
    digg_count: 123456789
  })
}

export const douyinCommentMultiImages: DouyinCommentData = {
  ...douyinCommentBasic,
  CommentLength: 2,
  suggestWrod: [],
  CommentsData: [
    {
      id: 2,
      cid: '7412400000000000102',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('第二楼', 210),
      nickname: '路过的阿青',
      text: createRichTextDocument([createTextNode('第二楼，补一张从远处拍的照片。')], { platform: 'douyin' }),
      commentimage: [mockImage('E', 720, 540, 210)],
      create_time: 1789730000,
      ip_label: '上海',
      digg_count: 200
    },
    {
      id: 1,
      cid: '7412400000000000101',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('第一楼', 30),
      nickname: '拍照的小周',
      text: createRichTextDocument([createTextNode('第一楼，横图和竖图都放在这里了。')], { platform: 'douyin' }),
      commentimage: [mockImage('A', 960, 540, 30), mockImage('B', 540, 960, 140)],
      sticker: mockImage('S', 320, 320, 300),
      create_time: 1789700000,
      ip_label: '浙江',
      digg_count: 100,
      replyComment: [
        {
          cid: '7412400000000000111',
          reply_to_reply_id: '7412400000000000101',
          reply_to_username: '',
          nickname: '小林',
          label_text: '',
          userimageurl: mockAvatar('回复1', 60),
          text: createRichTextDocument([createTextNode('同一个地方还有这两个角度。')], { platform: 'douyin' }),
          text_extra: [],
          image_list: [mockImage('C', 800, 450, 60), mockImage('D', 450, 650, 260)],
          create_time: 1789703600,
          ip_label: '江苏',
          digg_count: 20
        },
        {
          cid: '7412400000000000112',
          reply_to_reply_id: '7412400000000000101',
          reply_to_username: '',
          nickname: '山茶',
          label_text: '',
          userimageurl: mockAvatar('回复2', 330),
          text: createRichTextDocument([createTextNode('这张贴纸送给你。')], { platform: 'douyin' }),
          text_extra: [],
          image_list: [mockImage('U', 320, 320, 330)],
          create_time: 1789707200,
          ip_label: '四川',
          digg_count: 10
        }
      ]
    }
  ]
}

export const douyinCommentImageFallbacks: DouyinCommentData = {
  ...douyinCommentBasic,
  CommentLength: 5,
  suggestWrod: [],
  CommentsData: [
    {
      id: 1,
      cid: '7412400000000000201',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('单图', 180),
      nickname: '拍照的小周',
      text: createRichTextDocument([createTextNode('今天只拍了这一张。')], { platform: 'douyin' }),
      commentimage: [mockImage('F', 720, 960, 180)],
      create_time: 1789650000,
      ip_label: '浙江',
      digg_count: 500
    },
    {
      id: 2,
      cid: '7412400000000000202',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('文字', 210),
      nickname: '阿青',
      text: createRichTextDocument([createTextNode('没带照片，来看看大家的分享。')], { platform: 'douyin' }),
      create_time: 1789661000,
      ip_label: '上海',
      digg_count: 400
    },
    {
      id: 3,
      cid: '7412400000000000203',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('贴纸', 300),
      nickname: '小林',
      text: createRichTextDocument([createTextNode('用这张贴纸表达一下心情。')], { platform: 'douyin' }),
      sticker: mockImage('G', 320, 320, 300),
      create_time: 1789672000,
      ip_label: '江苏',
      digg_count: 300
    },
    {
      id: 4,
      cid: '7412400000000000204',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('贴纸回复', 30),
      nickname: '山茶',
      text: createRichTextDocument([createTextNode('照片没选上，贴纸还在。')], { platform: 'douyin' }),
      commentimage: [],
      sticker: mockImage('H', 360, 360, 30),
      create_time: 1789700000,
      ip_label: '四川',
      digg_count: 200,
      replyComment: [
        {
          cid: '7412400000000000241',
          reply_to_reply_id: '7412400000000000204',
          reply_to_username: '',
          nickname: '路过的人',
          label_text: '',
          userimageurl: mockAvatar('文字回复', 120),
          text: createRichTextDocument([createTextNode('看到了，下次再分享照片吧。')], { platform: 'douyin' }),
          text_extra: [],
          image_list: null,
          create_time: 1789703600,
          ip_label: '广东',
          digg_count: 20
        },
        {
          cid: '7412400000000000242',
          reply_to_reply_id: '7412400000000000204',
          reply_to_username: '',
          nickname: '小满',
          label_text: '',
          userimageurl: mockAvatar('贴纸回复', 260),
          text: createRichTextDocument([createTextNode('我也回一张贴纸。')], { platform: 'douyin' }),
          text_extra: [],
          image_list: [mockImage('I', 300, 300, 260)],
          create_time: 1789707200,
          ip_label: '北京',
          digg_count: 10
        }
      ]
    },
    {
      id: 5,
      cid: '7412400000000000205',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('末楼', 60),
      nickname: '晚风',
      text: createRichTextDocument([createTextNode('最后留一句话，明天见。')], { platform: 'douyin' }),
      commentimage: [],
      create_time: 1789730000,
      ip_label: '云南',
      digg_count: 100
    }
  ]
}

export const douyinCommentLivePhotoGrid: DouyinCommentData = {
  ...douyinCommentBasic,
  CommentLength: 4,
  suggestWrod: [],
  CommentsData: [
    {
      id: 1,
      cid: '7412400000000000301',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('九宫格', 20),
      nickname: '九宫格实况测试',
      text: createRichTextDocument([createTextNode('11 张图触发 +2 折叠，第 1 与第 4 张带实况标。')], { platform: 'douyin' }),
      commentimage: Array.from({ length: 11 }, (_, idx) => mockImage(`P${idx + 1}`, 720, 720, (idx * 32) % 360)),
      commentImageLivePhotos: [true, false, false, true, false, false, false, false, false, false, false],
      create_time: 1789700000,
      ip_label: '北京',
      digg_count: 980,
      replyComment: [
        {
          cid: '7412400000000000311',
          reply_to_reply_id: '7412400000000000301',
          reply_to_username: '',
          nickname: '一级回复',
          label_text: '',
          userimageurl: '',
          text: createRichTextDocument([createTextNode('空头像兜底 + 楼中楼双图实况。')], { platform: 'douyin' }),
          text_extra: [],
          image_list: [mockImage('R1', 640, 640, 120), mockImage('R2', 640, 640, 220)],
          imageLivePhotos: [false, true],
          create_time: 1789703600,
          ip_label: '上海',
          digg_count: 42
        }
      ]
    },
    {
      id: 2,
      cid: '7412400000000000302',
      aweme_id: '7412345678901234567',
      userimageurl: '',
      nickname: '中间空链接不错位',
      text: createRichTextDocument([createTextNode('第 2 项为空串，第 3 张实况标仍对齐第 2 张可见图。')], { platform: 'douyin' }),
      commentimage: [mockImage('L1', 720, 720, 40), '', mockImage('L3', 720, 720, 260)],
      commentImageLivePhotos: [false, false, true],
      create_time: 1789710000,
      ip_label: '广东',
      digg_count: 520
    },
    {
      id: 3,
      cid: '7412400000000000303',
      aweme_id: '7412345678901234567',
      userimageurl: mockAvatar('贴纸', 300),
      nickname: '贴纸不进宫格',
      text: createRichTextDocument([createTextNode('仅贴纸评论不进宫格且不挂实况标。')], { platform: 'douyin' }),
      sticker: mockImage('ST', 320, 320, 300),
      commentImageLivePhotos: [true],
      create_time: 1789720000,
      ip_label: '江苏',
      digg_count: 128
    }
  ]
}

