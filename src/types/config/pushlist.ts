export interface DouyinPushItem {
  switch?: boolean
  sec_uid?: string
  short_id?: string
  group_id: string[]
  remark?: string
  /** 推送类型：post 作品、live 直播、favorite 喜欢列表、recommend 推荐列表 */
  pushTypes?: Array<'post' | 'favorite' | 'recommend' | 'live'>
  filterMode?: 'blacklist' | 'whitelist'
  Keywords?: string[]
  Tags?: string[]
}

export interface BilibiliPushItem {
  switch: boolean
  host_mid: number
  group_id: string[]
  remark?: string
  pushTypes?: Array<'video' | 'draw' | 'word' | 'live' | 'forward' | 'article'>
  filterMode?: 'blacklist' | 'whitelist'
  Keywords?: string[]
  Tags?: string[]
}

export interface PushlistConfig {
  douyin?: DouyinPushItem[] | null
  bilibili?: BilibiliPushItem[] | null
}
