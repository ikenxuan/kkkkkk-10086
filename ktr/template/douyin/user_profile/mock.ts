/**
 * 「抖音用户主页」作品列表图（`douyin/user_profile`）的开发面板 mock。
 *
 * 值的形状照抄 src/module/platform/douyin/parse/douyin.ts 里 Render('douyin/user_profile') 那处的 payload：
 * 统计数给原始数字（模板自己 formatCount 换算万/亿），create_time 是秒级时间戳，
 * duration 是抖音接口原样的**毫秒**数 —— types.ts 注释写的「秒」是错的，模板 formatDuration 按毫秒除 1000。
 * ip_location / head_image 生产侧缺值时给空串而不是 null，模板靠真值判断隐藏。
 */
import { mockAvatar, mockImage } from '../../_mock/media'
import type { DouyinUserVideoListData } from './components/types'

export const douyinUserProfileBasic: DouyinUserVideoListData = {
  user: {
    // 生产取的是 profile_cover_list 的横幅，宽高比接近 3:1
    head_image: mockImage('主页头图', 1125, 375, 200),
    nickname: '山野厨房小李',
    short_id: 'shanyechufang_li',
    avatar: mockAvatar('小李'),
    signature: '记录乡下一日三餐🍚\n每周三、周六晚 7 点更新\n商务合作请私信',
    follower_count: 3268415,
    following_count: 186,
    total_favorited: 58342907,
    verified: true,
    ip_location: 'IP属地：四川'
  },
  videos: [
    {
      aweme_id: '7418253096721894715',
      index: 1,
      is_top: true,
      title: '去年秋天腌的腊肉终于能吃了，配上自家地里的蒜苗炒一盘 #乡村美食 #腊肉',
      // 抖音竖版封面，卡片是 3:4 object-cover，用 16:9 占位会被裁成一条看不出问题
      cover: mockImage('置顶视频', 720, 960, 20),
      duration: 187_450,
      create_time: 1726743600,
      statistics: { like_count: 1286042, comment_count: 35218, share_count: 98133, collect_count: 214507 },
      is_video: true,
      music: { title: '@山野厨房小李创作的原声', author: '山野厨房小李' }
    },
    {
      aweme_id: '7446821530938117386',
      index: 2,
      is_top: false,
      title: '一口大铁锅炖了整只鸡',
      cover: mockImage('视频', 720, 960, 120),
      duration: 62_000,
      create_time: 1758592800,
      statistics: { like_count: 8936, comment_count: 412, share_count: 97, collect_count: 1530 },
      is_video: true,
      music: { title: '稻香', author: '周杰伦' }
    },
    {
      aweme_id: '7452019683374415142',
      index: 3,
      is_top: false,
      title: '赶集买的土陶碗，一套九件',
      cover: mockImage('图集', 720, 960, 300),
      // 图集没有视频时长，接口给 0，模板只在 is_video 时才显示时长角标
      duration: 0,
      create_time: 1758196800,
      statistics: { like_count: 23017, comment_count: 1864, share_count: 356, collect_count: 4102 },
      is_video: false,
      music: { title: '@山野厨房小李创作的原声', author: '山野厨房小李' }
    },
    {
      aweme_id: '7459133820164287795',
      index: 4,
      is_top: false,
      title: '无标题',
      cover: mockImage('无配乐', 720, 960, 60),
      duration: 3_605_000,
      create_time: 1758679200,
      statistics: { like_count: 0, comment_count: 0, share_count: 0, collect_count: 0 },
      is_video: true
    }
  ],
  timeoutSeconds: 120
}

export const douyinUserProfileLongText: DouyinUserVideoListData = {
  ...douyinUserProfileBasic,
  user: {
    ...douyinUserProfileBasic.user,
    // 生产没取到头图时给空串，头部卡片改走 mt-35 分支
    head_image: '',
    nickname: '青禾新闻官方账号·全国新闻资讯早晚报第一时间权威发布',
    short_id: 'qinghe_news_official_2026',
    signature: '参与、沟通、记录时代。这里是官方抖音号，每天为你带来最新鲜的新闻资讯、最权威的政策解读、最温暖的身边故事；欢迎关注、点赞、转发，也欢迎在评论区留言告诉我们你关心的话题，我们会持续跟进报道，与你一起见证时代的每一个重要瞬间。',
    follower_count: 168420391,
    following_count: 10002,
    total_favorited: 12873904512,
    verified: false,
    ip_location: ''
  },
  videos: douyinUserProfileBasic.videos.map((video) => ({
    ...video,
    title: `${video.title}——完整版记录从清晨五点出发到深夜收工的全过程，建议收藏慢慢看，评论区置顶有详细做法和配料表 #长文案 #溢出测试`,
    // formatCount 用 toFixed(1)：99999999 会印成「10000.0万」而不是进位到亿，面板上要能看见这一格
    statistics: { like_count: 99999999, comment_count: 100000000, share_count: 9999, collect_count: 10000 },
    music: video.music && { ...video.music, title: `${video.music.title}（DJ 版 · 抖音热歌 · 完整加长混音 remix 2026）` }
  }))
}
