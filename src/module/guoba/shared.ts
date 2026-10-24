/**
 * 多个配置节共用的候选项列表与 schema 片段。
 *
 * 抖音和 B 站的弹幕参数、推送过滤规则是同一套；权限、发送内容、画质这些候选项也横跨
 * 好几个配置节。放进这里的判断标准只有一条：被两个以上的配置节引用。只被单个配置节
 * 用到的候选项留在它自己的文件里（例如 B 站画质）。
 */
import { num, option, radio, sw, tags, withRules } from './helpers'

import type { GuobaSchema } from '@/types/guoba'

/** 弹幕相关配置只有抖音和 B 站两套 */
type DanmakuPlatform = 'douyin' | 'bilibili'

export const permissionOptions = [
  option('所有人', 'all'),
  option('管理员', 'admin'),
  option('主人', 'master'),
  option('群主', 'group.owner'),
  option('群管理员', 'group.admin')
]

export const sendContentOptions = [
  option('信息图/提示', 'info'),
  option('评论图', 'comment'),
  option('视频', 'video'),
  option('图集/图片', 'image'),
  option('直播', 'live')
]

export const videoQualityOptions = [
  option('自动根据大小选择', 'adapt'),
  option('540P', '540p'),
  option('720P', '720p'),
  option('1080P', '1080p'),
  option('2K', '2k'),
  option('4K', '4k')
]

export const displayContentOptions = [
  option('封面', 'cover'),
  option('标题', 'title'),
  option('作者', 'author'),
  option('统计信息', 'stats'),
  option('简介', 'desc')
]

/**
 * 弹幕参数的生效前提，拼在各项的 `bottomHelpMessage` 末尾。
 *
 * 面板上做不到真正的联动置灰：schema 以 JSON 送到浏览器，函数会整个消失，
 * 锅巴的 `getDisable` 也没有字符串分支，所以只能写成文案。
 * 「弹幕解析」命令走 `forceBurnDanmaku`，不看「烧录弹幕」这个开关，因此一并点明。
 */
const DANMAKU_GATE = '，需「烧录弹幕」打开才生效（「弹幕解析 + 链接」命令会绕过该开关）'

export const danmakuSchemas = (platform: DanmakuPlatform): GuobaSchema[] => [
  sw(`${platform}.burnDanmaku`, '烧录弹幕', '需要重新编码视频，耗时较长；关闭后仍可用「弹幕解析 + 链接」命令单次烧录'),
  radio(`${platform}.danmakuArea`, '弹幕显示区域', [
    option('25%', 0.25),
    option('50%', 0.5),
    option('75%', 0.75),
    option('100%', 1)
  ], `弹幕显示区域：0.25、0.5、0.75、1${DANMAKU_GATE}`),
  radio(`${platform}.danmakuFontSize`, '弹幕字号', [
    option('小', 'small'),
    option('中', 'medium'),
    option('大', 'large')
  ], `弹幕字号：small、medium、large${DANMAKU_GATE}`),
  num(`${platform}.danmakuOpacity`, '弹幕透明度', 0, 100, '%', `弹幕透明度（0-100）${DANMAKU_GATE}`),
  radio(`${platform}.verticalMode`, '竖屏适配', [
    option('关闭', 'off'),
    option('标准', 'standard'),
    option('强制', 'force')
  ], `竖屏适配：off、standard、force${DANMAKU_GATE}`),
  radio(`${platform}.videoCodec`, '视频编码', [
    option('H.264', 'h264'),
    option('H.265', 'h265'),
    option('AV1', 'av1')
  ], `视频编码格式：h264、h265、av1${DANMAKU_GATE}`)
]

/**
 * 两个推送列表共用的推送目标字段。
 *
 * 规则挂在数组元素上（`defaultField`）而不是数组本身：`pattern` 对数组值直接求值永远不过，
 * async-validator 只在 `type: 'array'` + `defaultField` 时才逐个元素套规则。
 * 只认半角冒号，因为推送侧按 `split(':')` 拆群号与机器人账号。
 * `required` 必须留假：rules 里没有 `required` 键时锅巴会自动补一条拒空的 validator，
 * 而删掉最后一个推送目标是合法中间状态（推送侧对空数组按「跳过这条订阅」处理），
 * 拦住它只会让子表单的「确定」按不下去，用户连清空都做不到。
 */
export const pushTargetSchema: GuobaSchema = withRules({
  field: 'group_id',
  label: '推送群和推送账号',
  bottomHelpMessage: '格式：群号:机器人账号，例如 123456789:987654321',
  component: 'GTags',
  required: false,
  componentProps: {
    allowAdd: true,
    allowDel: true
  }
}, {
  type: 'array',
  defaultField: {
    type: 'string',
    pattern: '^.+:.+$',
    message: '请使用「群号:机器人账号」格式，例如 123456789:987654321'
  }
})

export const pushFilterSchemas: GuobaSchema[] = [
  radio('filterMode', '过滤模式', [
    option('黑名单', 'blacklist'),
    option('白名单', 'whitelist')
  ], '黑名单：命中不推送；白名单：命中才推送'),
  tags('Keywords', '指定关键词', '需开启过滤模式'),
  tags('Tags', '指定标签', '需开启过滤模式')
]
