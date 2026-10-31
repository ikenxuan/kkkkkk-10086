import type { PermissionValue } from '@/types/platform'

export interface KuaishouConfig {
  kuaishoutool?: boolean
  switch?: boolean
  comment?: boolean
  kuaishoutip?: boolean
  /** 评论数量，范围 1~30 条 */
  kuaishounumcomments?: number
  numcomment?: number
  /**
   * 下载前实测候选地址的速度，挑快的用。默认**关**。
   *
   * 快手的 djvod / kwaicdn 主机名逐作品变化，按主机名缓存基本不命中；而同一文件下
   * 主备吞吐只差约 15%，没有排序空间。见 `module/utils/Network/CdnProbe.ts`。
   */
  kuaishouCdnProbe?: boolean
  /** 谁可以触发扫码登录；没配或认不出时只许主人 */
  loginPerm?: PermissionValue
}
