/**
 * 「抖音扫码登录」二维码图的开发面板 mock。
 *
 * share_url 对应 src/module/platform/douyin/login.ts 里 amagi 扫码会话回调的 `qrcode.content`，
 * 模板把它原样编码进二维码，没有东西会去 fetch 它，所以照真实形状写字符串即可。
 * avatarUrl 生产上是触发者头像（QQ 头像 CDN），面板页不设 referrer 会裂图，这里换成占位图。
 */
import { mockAvatar } from '../../_mock/media'
import type { DouyinQrcodeImgData } from './components/types'

export const douyinQrcodeimgBasic: DouyinQrcodeImgData = {
  share_url: 'https://aweme.snssdk.com/magic/eco/runtime/release/63ba6f6b4a2d9f0dbfd5a1c3/web-login/index.html?token=0b8c3f1e2d7a4b9c5e6f1a2b3c4d5e6f_lf&aid=6383',
  avatarUrl: mockAvatar('触发者', 330)
}

// resolveTriggerAvatarUrl 拿不到头像时返回 undefined，模板退回不带中心 logo 的普通二维码
export const douyinQrcodeimgNoAvatar: DouyinQrcodeImgData = {
  share_url: douyinQrcodeimgBasic.share_url
}

// 调用方给了 expiresHint：抖音二维码 TTL 约 60 秒，比撤回决策线短，按 TTL 印
export const douyinQrcodeimgExpiresHint: DouyinQrcodeImgData = {
  ...douyinQrcodeimgBasic,
  expiresHint: '此二维码 60 秒内有效，请及时扫码登录。'
}
