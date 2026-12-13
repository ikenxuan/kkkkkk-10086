import fs from 'node:fs'
import { join } from 'node:path'
import { buildAmagiRequestConfig, getAmagiClient } from '@/module/utils/amagi/amagi-client'
import {
  persistLoginCookie,
  runCaptchaQrLogin,
  type CaptchaQrLoginSpec,
  type LoginEvent
} from '@/module/platform/common/login-session'
import { readImageBytes } from '@/module/utils/render/image-payload'
import { resolveTriggerAvatarUrl } from '@/module/utils/primitives/avatar'
import Common from '@/module/utils/host/Common'
import Config from '@/module/utils/config/Config'
import { Render } from '@/module/utils/render/Render'

// 上游 43958528
const REQUIRED_COOKIES = ['passToken', 'userId']

/**
 * 快手扫码登录
 *
 * 协议与轮询编排都在 amagi 的 v7 登录会话里（`client.kuaishou.login.qrcode()`）：本地生成 did、
 * 取码、两段 long-poll、退避、二次验证都由引擎负责，这里只渲染二维码、把验证页转给人、把凭证落盘。
 *
 * 人机验证只把验证页原样交给用户：amagi 的快手策略没有可回填的票据，由服务端按会话解除，
 * 所以等的是「用户说过了」，随后让引擎自己接着轮询。
 *
 * **未真机验证**：amagi 侧标注二次验证之后的响应结构只有契约、没有真机扫码记录
 * （见其 `platforms/kuaishou/qrcodeLogin.ts` 模块头），真机扫一次即可校正这一段。
 * @param e 消息事件
 * @param options 登录选项；`waitForConfirm` 等用户回「已完成」，超时或没取到返回 false
 */
export const kuaishouLogin = async (
  e: LoginEvent,
  options: { waitForConfirm: CaptchaQrLoginSpec['waitForConfirm'] }
): Promise<boolean> => await runCaptchaQrLogin(e, {
  logTag: '[快手登录]',
  platformName: '快手',
  openSession: () => getAmagiClient().kuaishou.login.qrcode(buildAmagiRequestConfig()),
  renderQrcode: async (qrcode, expiresHint) => {
    const rendered = await Render('kuaishou/qrcodeImg', {
      share_url: qrcode.content,
      avatarUrl: resolveTriggerAvatarUrl(e),
      expiresHint
    })
    const qrcodeImage = rendered ? rendered[0] : undefined
    if (!qrcodeImage) throw new Error('生成二维码图片失败')

    // 顺手落一份到 temp：图被适配器吞掉或被撤回后，这是唯一还能拿到二维码的地方
    const qrcodeBytes = readImageBytes(qrcodeImage)
    if (qrcodeBytes) {
      await Common.mkdir(Common.tempDri.default)
      fs.writeFileSync(join(Common.tempDri.default, 'KuaishouLoginQrcode.png'), new Uint8Array(qrcodeBytes))
    }
    return rendered
  },
  persist: cookie => persistLoginCookie(cookie, {
    required: REQUIRED_COOKIES,
    logTag: '[快手登录]',
    write: value => Config.modify('cookies', 'kuaishou', value)
  }),
  waitForConfirm: options.waitForConfirm,
  verifyPrompt: url => `此次登录需要人机验证\n请在浏览器里打开下面的地址完成验证：\n${url}\n完成后回复「已完成」` +
    (url === '' ? '\n（平台这次没有给出验证页地址，可改用手机快手重新扫码）' : ''),
  nonCaptchaNotice: '这次登录要求短信验证，当前只支持人机验证，请改用手机快手重新扫码'
})
