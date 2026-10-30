/**
 * 「快手扫码登录」二维码图的开发面板 mock。
 *
 * share_url 对应扫码登录流程里 amagi 扫码会话回调的 `qrcode.content`，
 * 模板只把它编码进二维码，没有东西会去 fetch 它，所以这里用一个明显是假的串。
 * avatarUrl 生产上是触发者头像（QQ 头像 CDN），面板页不设 referrer 会裂图，这里换成占位图。
 */
import { mockAvatar } from '../../_mock/media'
import type { KuaishouQrcodeImgData } from './components/types'

export const kuaishouQrcodeimgBasic: KuaishouQrcodeImgData = {
  share_url: 'https://example.invalid/kuaishou-login?token=mock',
  avatarUrl: mockAvatar('触发者', 330)
}

// 拿不到触发者头像时，模板退回不带中心 logo 的普通二维码
export const kuaishouQrcodeimgNoAvatar: KuaishouQrcodeImgData = {
  share_url: kuaishouQrcodeimgBasic.share_url
}

// validate 只要求 share_url 是 string，空串会走组件的「未提供二维码图片」分支
export const kuaishouQrcodeimgEmpty: KuaishouQrcodeImgData = {
  share_url: ''
}

// 快手二维码 TTL 1 分钟，比撤回决策线短，按 TTL 印
export const kuaishouQrcodeimgExpiresHint: KuaishouQrcodeImgData = {
  ...kuaishouQrcodeimgBasic,
  expiresHint: '此二维码 60 秒内有效，请及时扫码登录。'
}
