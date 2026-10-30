/** 本模板的数据类型（路由 index.tsx 与 components/ 实现共用）。 */

/**
 * 抖音合集选集页数据（短剧 / 普通合集）
 */
export interface DouyinMixData {
  /** 合集类型：短剧每集共用一段简介，按集号网格选集；普通合集每集是独立作品，按标题列表选集 */
  kind: 'playlet' | 'collection'
  /** 合集名称 */
  mix_name: string
  /** 合集封面 URL（短剧是 2:3 竖版海报，普通合集是方图） */
  image_url: string
  /** 剧情简介（短剧取最新一集文案，已去掉话题标签；普通合集为空） */
  desc: string
  /** 合集总集数（普通合集没有计划集数，等于已更新集数） */
  total_episode: number
  /** 已更新到第几集 */
  updated_to_episode: number
  /** 作者信息 */
  author: {
    /** 昵称 */
    nickname: string
    /** 头像 URL */
    avatar: string
    /** 抖音号 */
    short_id: string
    /** 粉丝数 */
    follower_count: number
    /** 是否认证 */
    verified: boolean
  }
  /** 已拉取剧集的数据汇总 */
  statistics: {
    /** 总播放 */
    play_count: number
    /** 总点赞 */
    digg_count: number
    /** 总收藏 */
    collect_count: number
  }
  /** 已拉取到的剧集（按展示顺序传入，最新一集在前）；接口没返回的集不在这里 */
  episodes: Array<{
    /** 第几集 */
    episode: number
    /** 作品 ID */
    aweme_id: string
    /** 本集标题（作品文案，已去掉话题标签；短剧通常每集相同） */
    title: string
    /** 时长（毫秒） */
    duration: number
    /** 方形封面（普通合集每集不同） */
    cover?: string
    /** 竖版原始帧封面（短剧每集不同，方形封面通常相同） */
    originCover?: string
  }>
  /** 选集会话有效期（秒，与 core 的 EPISODE_SELECTION_TTL_SECONDS 一致）；不是正数时按 120 秒处理 */
  timeoutSeconds: number
  /** 选集交互方式：text 为回复集数，button 为按钮（QQBot）；不传按 text 处理 */
  selectionMode?: 'text' | 'button'
  /** 海报当前页码（从 1 开始），不传按第 1 页处理 */
  posterPage?: number
  /** 海报每页展示的集数，不传按 15 集处理 */
  posterPageSize?: number
}
