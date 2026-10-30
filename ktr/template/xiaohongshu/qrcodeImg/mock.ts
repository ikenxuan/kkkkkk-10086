/**
 * 「小红书扫码登录」二维码图的开发面板 mock。
 *
 * share_url 对应扫码登录流程里 amagi 扫码会话回调的 `qrcode.content`，
 * 模板只把它编码进二维码，没有东西会去 fetch 它，所以这里用一个明显是假的串。
 * avatarUrl 生产上是触发者头像（QQ 头像 CDN），面板页不设 referrer 会裂图，这里换成占位图。
 */
import { mockAvatar } from '../../_mock/media'
import type { XiaohongshuQrcodeImgData } from './components/types'

export const xiaohongshuQrcodeimgBasic: XiaohongshuQrcodeImgData = {
  share_url: 'https://example.invalid/xiaohongshu-login?token=mock',
  avatarUrl: mockAvatar('触发者', 330)
}

// 拿不到触发者头像时，模板退回不带中心 logo 的普通二维码
export const xiaohongshuQrcodeimgNoAvatar: XiaohongshuQrcodeImgData = {
  share_url: xiaohongshuQrcodeimgBasic.share_url
}

// validate 只要求 share_url 是 string，空串会走组件的「未提供二维码图片」分支
export const xiaohongshuQrcodeimgEmpty: XiaohongshuQrcodeImgData = {
  share_url: ''
}

// 小红书二维码 TTL 3 分钟，scanWindow 会截到 110 秒的撤回决策线；同时覆盖三位数秒数的宽度
export const xiaohongshuQrcodeimgExpiresHint: XiaohongshuQrcodeImgData = {
  ...xiaohongshuQrcodeimgBasic,
  expiresHint: '此二维码 110 秒内有效，请及时扫码登录。'
}
