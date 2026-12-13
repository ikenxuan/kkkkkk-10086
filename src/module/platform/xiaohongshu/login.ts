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
const REQUIRED_COOKIES = ['web_session']

/**
 * 小红书扫码登录
 *
 * 协议与轮询编排都在 amagi 的 v7 登录会话里（`client.xiaohongshu.login.qrcode()`）：游客冷启动
 * （a1 / webId / SSK）→ 取码 → 轮询 codeStatus → 换正式 web_session，以及风控二次验证的挑战中转
 * 都由引擎负责，这里只渲染二维码、把验证页转给人、把凭证落盘。
 *
 * 风控验证（redcaptcha）没有可回填进 `status` 调用的票据：验证通过由服务端按 `verifyUuid` 解除，
 * 解除后用同一套 cookie 重放 `status` 才放行，所以等的是「用户说过了」，接着让引擎继续轮询。
 *
 * 只落 cookie：amagi 的 x-s 签名会在服务端要求时用会话密钥（webSsk）补 x6/x7，而扫码产物里
 * 没有这一项；真机上如果登录态请求被 406 拒绝，再考虑把 webSsk 一并持久化。
 *
 * **未真机验证**：amagi 侧标注扫码闭环无法在自动化环境端到端实测，需要真人用小红书 App 扫一次
 * （见其 `platforms/xiaohongshu/qrcodeLogin.ts` 模块头）。
 * @param e 消息事件
 * @param options 登录选项；`waitForConfirm` 等用户回「已完成」，超时或没取到返回 false
 */
export const xiaohongshuLogin = async (
  e: LoginEvent,
  options: { waitForConfirm: CaptchaQrLoginSpec['waitForConfirm'] }
): Promise<boolean> => await runCaptchaQrLogin(e, {
  logTag: '[小红书登录]',
  platformName: '小红书',
  openSession: () => getAmagiClient().xiaohongshu.login.qrcode(buildAmagiRequestConfig()),
  renderQrcode: async (qrcode, expiresHint) => {
    const rendered = await Render('xiaohongshu/qrcodeImg', {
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
      fs.writeFileSync(join(Common.tempDri.default, 'XiaohongshuLoginQrcode.png'), new Uint8Array(qrcodeBytes))
    }
    return rendered
  },
  persist: cookie => persistLoginCookie(cookie, {
    required: REQUIRED_COOKIES,
    logTag: '[小红书登录]',
    write: value => Config.modify('cookies', 'xiaohongshu', value)
  }),
  waitForConfirm: options.waitForConfirm,
  verifyPrompt: url => `此次登录触发了风控验证\n请在浏览器里打开下面的地址完成验证：\n${url}\n完成后回复「已完成」` +
    (url === '' ? '\n（平台这次没有给出验证页地址，可稍后重试）' : ''),
  nonCaptchaNotice: '这次登录要求短信验证，当前只支持风控验证，请稍后重试'
})
