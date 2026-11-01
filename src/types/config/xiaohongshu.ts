import type { PermissionValue, VideoQuality } from '@/types/platform'

export interface XiaohongshuConfig {
  switch?: boolean
  sendContent?: Array<'info' | 'image' | 'video' | 'comment'>
  numcomment?: number
  /** 每条一级评论最多画几条楼中楼，单位条；≤2 只用预览、不发额外请求 */
  subCommentLimit?: number
  /** 画质偏好：adapt 按 maxAutoVideoSize 自动选，其余为固定画质 */
  videoQuality?: VideoQuality
  /** 自动画质模式下的视频体积上限，单位 MB */
  maxAutoVideoSize?: number
  /** 谁可以触发扫码登录；没配或认不出时只许主人 */
  loginPerm?: PermissionValue
}
