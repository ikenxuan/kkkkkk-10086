/**
 * 「风控验证二维码」(`other/verifyQr`) 的开发面板 mock。
 *
 * `share_url` 生产上是平台风控下发的官方验证页地址，带会话票据；这里一律用占位域名加假参数，
 * 只保留「长链接 + 查询串」的形状，让二维码模块密度接近真实。
 * `platform` 传中文标签而不是平台键：调用方按 `PLATFORM_LABELS` 转好再传，原样传键会印出 `douyin · HUMAN CHECK`。
 */
import { mockAvatar } from '../../_mock/media'
import type { VerifyQrData } from './components/types'

/** 撤回决策线 110 秒，与调用方实际等待窗口一致 */
const expiresHint = '请在 110 秒内完成'

export const otherVerifyQrDouyin: VerifyQrData = {
  share_url: 'https://verify.example.invalid/captcha/verify?platform=douyin&scene=web_risk&challenge=mock-challenge-0001',
  platform: '抖音',
  expiresHint
}

export const otherVerifyQrKuaishou: VerifyQrData = {
  share_url: 'https://verify.example.invalid/captcha/verify?platform=kuaishou&scene=web_risk&challenge=mock-challenge-0002',
  platform: '快手',
  expiresHint
}

export const otherVerifyQrXiaohongshu: VerifyQrData = {
  share_url: 'https://verify.example.invalid/captcha/verify?platform=xiaohongshu&scene=web_risk&challenge=mock-challenge-0003',
  platform: '小红书',
  expiresHint
}

// 不传 platform 时状态标签只印 HUMAN CHECK
export const otherVerifyQrNoPlatform: VerifyQrData = {
  share_url: otherVerifyQrDouyin.share_url,
  expiresHint
}

// 不传 expiresHint 时二维码下方没有时效行
export const otherVerifyQrNoExpiresHint: VerifyQrData = {
  share_url: otherVerifyQrDouyin.share_url,
  platform: '抖音'
}

// 带头像时二维码中心嵌 logo，模块密度和静区都与普通二维码不同
export const otherVerifyQrWithAvatar: VerifyQrData = {
  ...otherVerifyQrDouyin,
  avatarUrl: mockAvatar('触发者', 20)
}

// validate 只要求 share_url 是 string，空串走占位文案；无平台时印「未提供验证地址」
export const otherVerifyQrEmptyUrl: VerifyQrData = {
  share_url: '',
  expiresHint
}

// 空地址且有平台时印「平台未给出验证页地址」，是空地址分支里的另一条文案
export const otherVerifyQrEmptyUrlWithPlatform: VerifyQrData = {
  share_url: '',
  platform: '快手',
  expiresHint
}
