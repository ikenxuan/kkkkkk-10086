/**
 * 「抖音作品推送」(`douyin/dynamic`) 的开发面板 mock。
 *
 * 值照抄 src/module/platform/douyin/push/deliver.ts 与 push-preview.ts 传进来的已格式化文本：
 * 计数走 Common.count（过万才变 `x.x万`，一万整及以下是裸整数，缺值是 `无法获取`），
 * 时间走 Common.convertTimestampToDateTime（`yyyy-MM-dd HH:mm`，不带秒）。
 */
import { mockAvatar, mockImage } from '../../_mock/media'
import type { DouyinDynamicData } from './components/types'

export const douyinDynamicBasic: DouyinDynamicData = {
  // 抖音作品封面是竖版，用 16:9 的 mockCover 会把封面区高度压扁
  image_url: mockImage('作品封面', 1080, 1440, 200),
  desc: '周末去海边拍了一组日落，风有点大但光线刚刚好 #日落 #海边',
  dianzan: '12.8万',
  pinglun: '3421',
  shouchang: '2.1万',
  share: '986',
  create_time: '2026-09-21 18:42',
  avater_url: mockAvatar('作者头像'),
  username: '海边的阿木',
  抖音号: 'amu_seaside',
  获赞: '356.4万',
  关注: '218',
  粉丝: '47.9万',
  share_url: 'https://www.douyin.com/video/7418293847561234567',
  dynamicTYPE: '抖音作品推送'
}

export const douyinDynamicLongText: DouyinDynamicData = {
  ...douyinDynamicBasic,
  desc: '连续三个月每天五点起床去同一片海滩拍日出，从一开始什么都不懂到现在终于能把光线、潮汐和云层对上，这条视频把九十多天的素材剪成了三分钟，送给所有还在坚持一件小事的人 #日出 #延时摄影 #坚持的力量 #海边生活 #摄影日常 #vlog',
  dianzan: '1204.6万',
  // Common.count 在缺值时给的兜底串，它比数字宽，最容易把统计行挤换行
  pinglun: '无法获取',
  shouchang: '98.7万',
  share: '10000',
  抖音号: '无法获取',
  username: '一个名字特别长特别长的摄影爱好者阿木同学',
  获赞: '9876.5万',
  粉丝: '1203.4万',
  cooperation_info: {
    // 人数大于列表长度，验证「x人共创」取的是 co_creator_nums 而非数组长度
    co_creator_nums: 9,
    co_creators: [
      { avatar_url: mockAvatar('共创1', 20), nickname: '海边的阿木', role_title: '作者' },
      { avatar_url: mockAvatar('共创2', 80), nickname: '潮汐观测站官方账号', role_title: '联合出品' },
      { avatar_url: mockAvatar('共创3', 140), nickname: '小鹿', role_title: '剪辑' },
      { avatar_url: mockAvatar('共创4', 200), nickname: '阿杰', role_title: '航拍' },
      // 组件对空昵称/空角色兜底成「未提供」，缺头像时 img 无 src
      { nickname: '', role_title: '' },
      { avatar_url: mockAvatar('共创6', 320), nickname: '配乐的老周', role_title: '音乐' }
    ]
  }
}

export const douyinDynamicArticleHead: DouyinDynamicData = {
  ...douyinDynamicBasic,
  image_url: mockImage('头图 F', 1440, 1080, 220),
  article_body_image_url: mockImage('正文 B', 1080, 1440, 30),
  desc: '阳台改造手记：把旧物清出去，给书桌留一个靠窗的位置，傍晚再开一盏台灯。',
  share_url: 'https://www.douyin.com/note/7552918364027135242'
}

export const douyinDynamicArticleBodyFallback: DouyinDynamicData = {
  ...douyinDynamicArticleHead,
  image_url: ''
}

export const douyinDynamicArticleNoCover: DouyinDynamicData = {
  ...douyinDynamicArticleHead,
  image_url: '',
  article_body_image_url: ''
}
