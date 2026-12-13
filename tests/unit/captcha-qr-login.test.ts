import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 快手、小红书扫码登录薄层的接线护栏。
 *
 * 流程本身由 `login-session.test.ts` 钉住，这里只认两个平台各自填进去的东西：
 * 打的是哪个平台的会话、出图走哪条模板路由、凭证写进 cookies.yaml 的哪个键、
 * 缺哪些关键字段要告警、二维码落 temp 的路径怎么拼，以及上游原样搬来的提示文案。
 */

/** `buildAmagiRequestConfig()` 的替身返回值，只用来认实参真的到位 */
const requestConfig = vi.hoisted(() => ({ timeout: 15_000 }))

// 裸 Proxy 承载不了调用断言，逐个列具名替身
const doubles = vi.hoisted(() => ({
  getAmagiClient: vi.fn(),
  buildAmagiRequestConfig: vi.fn(),
  Render: vi.fn(),
  readImageBytes: vi.fn(),
  resolveTriggerAvatarUrl: vi.fn(),
  mkdir: vi.fn(),
  modify: vi.fn(),
  writeFileSync: vi.fn()
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  getAmagiClient: doubles.getAmagiClient,
  buildAmagiRequestConfig: doubles.buildAmagiRequestConfig
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: { modify: doubles.modify } }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: { default: '/tmp/kkk' },
    mkdir: doubles.mkdir
  }
}))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: doubles.Render }))

vi.mock('../../src/module/utils/render/image-payload', () => ({
  readImageBytes: doubles.readImageBytes
}))

vi.mock('../../src/module/utils/primitives/avatar', () => ({
  resolveTriggerAvatarUrl: doubles.resolveTriggerAvatarUrl
}))

vi.mock('node:fs', () => ({
  default: { writeFileSync: doubles.writeFileSync }
}))

globalThis.logger = {
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
} as unknown as typeof logger

const { kuaishouLogin } = await import('../../src/module/platform/kuaishou/login')
const { xiaohongshuLogin } = await import('../../src/module/platform/xiaohongshu/login')

/** 引擎替身依次做的一件事，只覆盖薄层会接触到的回调 */
type Step = { kind: 'qrcode' } | { kind: 'captcha', imageUrl: string } | { kind: 'sms' } | { kind: 'success', cookie: string }

/** watch() 入参里本文件会驱动的回调 */
interface WatchOptionsDouble {
  signal?: AbortSignal
  onQrcode?: (qrcode: { content: string, token: string, expiresAt: number, expiresInSec: number }) => Promise<void>
  onChallenge?: (challenge: unknown) => Promise<unknown>
  onSuccess?: (credential: { cookie: string }) => Promise<void> | void
}

/**
 * 两个平台各一份会话替身：断言「打的是哪个平台」靠另一份没被调用
 * @param script 引擎依次要做的事
 */
const createClientDouble = (script: Step[]) => {
  const watch = async (options: WatchOptionsDouble) => {
    for (const step of script) {
      if (options.signal?.aborted) break
      if (step.kind === 'qrcode') await options.onQrcode?.({ content: 'https://example.com/qr', token: 't', expiresAt: 0, expiresInSec: 60 })
      if (step.kind === 'captcha') await options.onChallenge?.({ kind: 'captcha', imageUrl: step.imageUrl, payload: {} })
      if (step.kind === 'sms') await options.onChallenge?.({ kind: 'sms', maskedMobile: '', availableWays: [], sendCode: vi.fn() })
      if (step.kind === 'success') await options.onSuccess?.({ cookie: step.cookie })
    }
    return { ok: true, credential: { cookie: '' } }
  }
  const kuaishouQrcode = vi.fn((_config: unknown) => ({ watch }))
  const xiaohongshuQrcode = vi.fn((_config: unknown) => ({ watch }))
  return {
    kuaishouQrcode,
    xiaohongshuQrcode,
    kuaishou: { login: { qrcode: kuaishouQrcode } },
    xiaohongshu: { login: { qrcode: xiaohongshuQrcode } }
  }
}

const createEvent = () => {
  let nextId = 0
  return {
    reply: vi.fn().mockImplementation(async (_message: unknown) => {
      nextId++
      return { message_id: `msg-${nextId}` }
    }),
    bot: {
      recallMsg: vi.fn(async (_event: unknown, _id: unknown) => {})
    }
  }
}

/** 两个平台的期望值，全部手写，不取自被测代码 */
const PLATFORMS = [
  {
    name: '快手',
    login: kuaishouLogin,
    qrcodeOf: (client: ReturnType<typeof createClientDouble>) => client.kuaishouQrcode,
    otherQrcodeOf: (client: ReturnType<typeof createClientDouble>) => client.xiaohongshuQrcode,
    route: 'kuaishou/qrcodeImg',
    cookieKey: 'kuaishou',
    fullCookie: 'passToken=a; userId=b; did=c',
    partialCookie: 'passToken=a; did=c',
    missingKey: 'userId',
    presentKey: 'passToken',
    warnPrefix: '[快手登录] 以下 cookie 未在本次登录中下发：',
    tempFile: 'KuaishouLoginQrcode.png',
    emptyUrlPrompt: '此次登录需要人机验证\n请在浏览器里打开下面的地址完成验证：\n\n完成后回复「已完成」\n（平台这次没有给出验证页地址，可改用手机快手重新扫码）',
    nonCaptchaNotice: '这次登录要求短信验证，当前只支持人机验证，请改用手机快手重新扫码'
  },
  {
    name: '小红书',
    login: xiaohongshuLogin,
    qrcodeOf: (client: ReturnType<typeof createClientDouble>) => client.xiaohongshuQrcode,
    otherQrcodeOf: (client: ReturnType<typeof createClientDouble>) => client.kuaishouQrcode,
    route: 'xiaohongshu/qrcodeImg',
    cookieKey: 'xiaohongshu',
    fullCookie: 'web_session=a; a1=b; webId=c',
    partialCookie: 'a1=b; webId=c',
    missingKey: 'web_session',
    presentKey: 'a1',
    warnPrefix: '[小红书登录] 以下 cookie 未在本次登录中下发：',
    tempFile: 'XiaohongshuLoginQrcode.png',
    emptyUrlPrompt: '此次登录触发了风控验证\n请在浏览器里打开下面的地址完成验证：\n\n完成后回复「已完成」\n（平台这次没有给出验证页地址，可稍后重试）',
    nonCaptchaNotice: '这次登录要求短信验证，当前只支持风控验证，请稍后重试'
  }
] as const

/**
 * 按脚本跑一次某个平台的登录
 * @param platform 被测平台
 * @param script 引擎替身依次要做的事
 */
const run = async (platform: typeof PLATFORMS[number], script: Step[]) => {
  const client = createClientDouble(script)
  doubles.getAmagiClient.mockReturnValue(client)
  const event = createEvent()
  const waitForConfirm = vi.fn(async (_prompt: string, _timeoutSeconds: number) => true)
  const result = await platform.login(event, { waitForConfirm })
  const replies = event.reply.mock.calls.map(call => call[0])
  return { result, client, event, waitForConfirm, replies }
}

beforeEach(() => {
  vi.clearAllMocks()
  doubles.buildAmagiRequestConfig.mockReturnValue(requestConfig)
  doubles.Render.mockResolvedValue([{ file: 'base64://qrcode-png' }])
  doubles.readImageBytes.mockReturnValue(null)
  doubles.resolveTriggerAvatarUrl.mockReturnValue('https://example.com/avatar.png')
  // Config.modify 返回写入成功与否；留 undefined 会让落盘失败那条分支误判
  doubles.modify.mockReturnValue(true)
})

describe.each(PLATFORMS)('$name 扫码登录接线', platform => {
  it('带上 requestConfig 打本平台的登录会话，不碰另一个平台', async () => {
    const { client } = await run(platform, [{ kind: 'qrcode' }])

    expect(platform.qrcodeOf(client)).toHaveBeenCalledWith(requestConfig)
    expect(platform.otherQrcodeOf(client)).not.toHaveBeenCalled()
  })

  it('二维码走本平台的模板路由，content 原样当 share_url', async () => {
    await run(platform, [{ kind: 'qrcode' }])

    expect(doubles.Render).toHaveBeenCalledWith(platform.route, {
      share_url: 'https://example.com/qr',
      avatarUrl: 'https://example.com/avatar.png',
      expiresHint: '此二维码 60 秒内有效，请及时扫码登录。'
    })
  })

  it('二维码落 temp 的路径由 join 拼出', async () => {
    doubles.readImageBytes.mockReturnValue(Buffer.from('png-bytes'))

    await run(platform, [{ kind: 'qrcode' }])

    expect(doubles.mkdir).toHaveBeenCalledWith('/tmp/kkk')
    expect(doubles.writeFileSync).toHaveBeenCalledTimes(1)
    expect(doubles.writeFileSync.mock.calls[0]?.[0]).toBe(join('/tmp/kkk', platform.tempFile))
  })

  it('登录成功时凭证写进 cookies.yaml 的本平台键', async () => {
    const { replies } = await run(platform, [{ kind: 'qrcode' }, { kind: 'success', cookie: platform.fullCookie }])

    expect(doubles.modify).toHaveBeenCalledWith('cookies', platform.cookieKey, platform.fullCookie)
    expect(vi.mocked(globalThis.logger.warn)).not.toHaveBeenCalled()
    expect(replies.at(-1)).toBe('登录成功！用户登录凭证已保存至cookies.yaml')
  })

  it('关键字段缺失时告警里点出缺的那个，但仍然保存本次凭证', async () => {
    await run(platform, [{ kind: 'qrcode' }, { kind: 'success', cookie: platform.partialCookie }])

    const warned = vi.mocked(globalThis.logger.warn).mock.calls.map(call => String(call[0])).join('\n')
    expect(warned).toBe(`${platform.warnPrefix}${platform.missingKey}`)
    expect(warned).not.toContain(platform.presentKey)
    expect(doubles.modify).toHaveBeenCalledWith('cookies', platform.cookieKey, platform.partialCookie)
  })

  it('验证页地址为空时提示里带上平台自己的兜底说明，等待 120 秒', async () => {
    const { waitForConfirm } = await run(platform, [{ kind: 'qrcode' }, { kind: 'captcha', imageUrl: '' }])

    expect(waitForConfirm).toHaveBeenCalledWith(platform.emptyUrlPrompt, 120)
  })

  it('不是人机验证时回本平台的说明，不向用户要确认', async () => {
    const { waitForConfirm, replies } = await run(platform, [{ kind: 'qrcode' }, { kind: 'sms' }])

    expect(waitForConfirm).not.toHaveBeenCalled()
    expect(replies).toContain(platform.nonCaptchaNotice)
  })
})
