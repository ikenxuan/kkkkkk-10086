/** 「小红书配置」分组：小红书解析开关、发送内容、评论与楼中楼数量、画质与扫码登录权限。 */
import { divider, group, num, radio, select, sw } from '@/module/guoba/helpers'
import { permissionOptions, sendContentOptions, videoQualityOptions } from '@/module/guoba/shared'

import type { GuobaSchema } from '@/types/guoba'

/** 生效前提拼在 `bottomHelpMessage` 末尾：锅巴的 `getDisable` 没有字符串分支，schema 里的函数也过不了 JSON，联动置灰做不到 */
const PARSE_GATE = '，需「小红书解析开关」打开才生效'
/** 评论数量还要「发送内容」里勾上「评论图」 */
const COMMENT_GATE = '，需「小红书解析开关」打开、且「发送内容」里勾选「评论图」才生效'

export const xiaohongshu: GuobaSchema[] = [
  group('小红书配置'),
  divider('小红书解析'),
  sw('xiaohongshu.switch', '小红书解析开关', '受总开关影响'),
  select('xiaohongshu.sendContent', '发送内容', sendContentOptions.filter(item => item.value !== 'live'), `解析时发送的内容，可选值：info、comment、image、video${PARSE_GATE}`, true),
  // 填 0 就是不发评论图：评论支线在条数为 0 时整条不建，所以这里不设拒 0 的 rules，与另外三个平台一致
  num('xiaohongshu.numcomment', '评论解析数量', 0, 9999, '条', `小红书评论数量（后续评论图使用），填 0 表示不发评论图${COMMENT_GATE}`),
  num('xiaohongshu.subCommentLimit', '楼中楼条数', 0, 50, '条', `每条评论下最多显示几条楼中楼（子评论），≤2 不发额外请求；需要配置小红书 ck${COMMENT_GATE}`),
  radio('xiaohongshu.videoQuality', '视频画质偏好', videoQualityOptions, `视频画质偏好设置，adapt 为自动根据 maxAutoVideoSize 选择，其他为固定画质，可选值：540p、720p、1080p、2k、4k、adapt${PARSE_GATE}`),
  num('xiaohongshu.maxAutoVideoSize', '自动画质最大视频大小', 0, 9999, 'MB', `视频体积上限，自动画质模式下可接受的最大视频大小（单位：MB）${PARSE_GATE}，且「视频画质偏好」要选「自动根据大小选择」`),
  radio('xiaohongshu.loginPerm', '扫码登录权限', permissionOptions, '谁可以触发扫码登录')
]
