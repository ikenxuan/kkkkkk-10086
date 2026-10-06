/**
 * 「APP 扫码登录」(`other/qrlogin`) 的开发面板 mock。
 *
 * `share_url` 编的是连接信息 JSON 而不是链接，与 `src/apps/qrlogin.ts` 发出去的那段同形：
 * 它只进二维码，内容越长模块越密，照生产格式填才量得准密度。
 */
import { mockAvatar } from '../../_mock/media'
import type { QrLoginData } from './components/types'

/** 48 个十六进制字符，与 `generateAuthKey()` 的长度一致，值本身是假的 */
const fakeAuthKey = '0123456789abcdef0123456789abcdef0123456789abcdef'

export const otherQrloginBasic: QrLoginData = {
  serverUrl: 'http://192.168.1.23:7777',
  share_url: JSON.stringify({ protocol: 'http', host: '192.168.1.23', port: 7777, authKey: fakeAuthKey }),
  avatarUrl: mockAvatar('用户头像')
}

// qrLoginExternalAddr 填域名时的最长情形：text-6xl 的等宽地址会换行或溢出；无头像走普通二维码分支
export const otherQrloginLongText: QrLoginData = {
  ...otherQrloginBasic,
  serverUrl: 'http://kkk-login.example-yunzai-server.com:17777',
  share_url: JSON.stringify({
    protocol: 'http',
    host: 'kkk-login.example-yunzai-server.com',
    port: 17777,
    authKey: fakeAuthKey
  }),
  avatarUrl: undefined
}
