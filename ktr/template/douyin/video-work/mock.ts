/**
 * 「抖音视频作品」(douyin/video-work) 的开发面板 mock。
 *
 * 计数类字段照抄生产传进来的已格式化文本（`12.3万`），模板不做二次格式化；
 * `create_time` / `duration` 是模板自己格式化的，所以给原始数值（秒 / 毫秒）。
 * 图片一律走 _mock/media 的占位图，真实抖音 CDN 在面板里只会是裂图。
 */
import { mockAvatar, mockCover } from '../../_mock/media'
import type { DouyinVideoWorkData } from './components/types'

export const douyinVideoWorkBasic: DouyinVideoWorkData = {
  image_url: mockCover('视频封面', 200),
  // 生产把整段文案塞进 title、desc 固定给空文档，照抄这个分工
  title: {
    version: 1,
    platform: 'douyin',
    nodes: [
      { type: 'text', text: '在洱海边等了三个小时，终于等到这场日落 ' },
      { type: 'mention', text: '@苍山摄影社' },
      { type: 'text', text: ' ' },
      { type: 'hashtag', text: '#大理旅行' },
      { type: 'text', text: ' ' },
      { type: 'hashtag', text: '#日落' }
    ]
  },
  desc: { version: 1, platform: 'douyin', nodes: [] },
  // 生产会剥掉「IP属地：」前缀，只剩地名
  ip_location: '云南',
  suggest_word: { hint_text: '大家都在搜：', word: '洱海日落最佳观赏点' },
  music: { author: '山海日记', title: '@山海日记创作的原声', cover: mockAvatar('BGM', 30) },
  duration: 83450,
  is_HDR: true,
  resolution: { width: 3840, height: 2160, name: '超清4K' },
  dianzan: '12.3万',
  pinglun: '4521',
  shouchang: '2.1万',
  share: '8866',
  create_time: 1790000000,
  avater_url: mockAvatar('作者头像'),
  username: '山海日记',
  抖音号: 'shanhai_diary',
  获赞: '356.8万',
  关注: '128',
  粉丝: '42.6万',
  share_url: 'https://www.douyin.com/video/7412345678901234567'
}

export const douyinVideoWorkLongText: DouyinVideoWorkData = {
  ...douyinVideoWorkBasic,
  // 纯文本超过 96 字才会落到最小一档字号，这里刻意压过这条线
  title: {
    version: 1,
    platform: 'douyin',
    nodes: [
      { type: 'text', text: '从昆明出发自驾滇西北十二天，走过大理、沙溪、丽江、泸沽湖、香格里拉和梅里雪山，' },
      { type: 'text', text: '这一集把每天的路线、住宿、花费和踩过的坑全部整理出来了，建议先收藏再看，出发前对照着走能省下不少冤枉钱 ' },
      { type: 'mention', text: '@滇西北自驾联盟官方账号' },
      { type: 'text', text: ' ' },
      { type: 'hashtag', text: '#云南自驾游攻略' },
      { type: 'hashtag', text: '#梅里雪山日照金山' }
    ]
  },
  username: '一个名字特别长的旅行博主正在路上周游世界',
  suggest_word: undefined,
  // 没有封面时走音符图标分支
  music: { author: '滇西北自驾联盟官方账号', title: '一首标题非常长的原创背景音乐名字用来测试截断效果', cover: undefined },
  duration: 3725000,
  is_HDR: false,
  resolution: undefined,
  dianzan: '1024.6万',
  pinglun: '38.2万',
  shouchang: '512.9万',
  share: '96.4万',
  粉丝: '2345.7万',
  // 首项与 username 同名会被组件过滤；可见上限 8 人，总数 12 才能露出「剩余 N 个」
  cooperation_info: {
    co_creator_nums: 12,
    co_creators: [
      { nickname: '一个名字特别长的旅行博主正在路上周游世界', role_title: '作者', avatar_url: mockAvatar('作者', 280) },
      { nickname: '苍山摄影社', role_title: '摄影', avatar_url: mockAvatar('摄影', 10) },
      { nickname: '洱海边的剪辑师', role_title: '剪辑', avatar_url: mockAvatar('剪辑', 60) },
      { nickname: '沙溪古镇民宿', role_title: '出镜', avatar_url: undefined },
      { nickname: '丽江向导小和', role_title: '向导', avatar_url: mockAvatar('向导', 120) },
      { nickname: '泸沽湖摩梭阿妹', role_title: '出镜', avatar_url: mockAvatar('出镜', 160) },
      { nickname: '香格里拉航拍队伍名字也很长', role_title: '航拍摄影指导兼后期调色', avatar_url: mockAvatar('航拍', 200) },
      { nickname: '梅里雪山观景台', role_title: '', avatar_url: mockAvatar('观景', 240) },
      { nickname: '', role_title: '配乐', avatar_url: mockAvatar('配乐', 320) },
      { nickname: '滇西北自驾联盟官方账号', role_title: '策划', avatar_url: mockAvatar('策划', 340) }
    ],
    subscriber_role: '作者'
  }
}
