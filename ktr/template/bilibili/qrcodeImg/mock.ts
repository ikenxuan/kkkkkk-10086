/**
 * 「B站扫码登录」(`bilibili/qrcodeImg`) 的开发面板 mock。
 *
 * share_url 照抄 src/module/platform/bilibili/login.ts 传进来的 `qrcode.content`，
 * 即 B站网页端扫码登录的 H5 授权页链接（带 qrcode_key），二维码密度与线上一致。
 * avatarUrl 线上是触发者头像，这里换成占位图：面板不设 referrer，真实头像链接会 403。
 */
import { mockAvatar } from '../../_mock/media'
import type { BilibiliQrcodeImgData } from './components/types'

export const bilibiliQrcodeimgBasic: BilibiliQrcodeImgData = {
  share_url: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?navhide=1&callback=close&qrcode_key=8f3c1a9e2b7d4c6e0a5f1b3d9e7c2a4f&from=',
  avatarUrl: mockAvatar('头像')
}

// resolveTriggerAvatarUrl 取不到头像时 avatarUrl 缺省，组件退回不嵌 logo 的普通二维码
export const bilibiliQrcodeimgNoAvatar: BilibiliQrcodeImgData = {
  share_url: bilibiliQrcodeimgBasic.share_url
}

// 调用方给了 expiresHint：B站二维码 TTL 180 秒，等待窗口按撤回决策线截到 110 秒
export const bilibiliQrcodeimgExpiresHint: BilibiliQrcodeImgData = {
  ...bilibiliQrcodeimgBasic,
  expiresHint: '此二维码 110 秒内有效，请及时扫码登录。'
}
