import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `getReplyMessage` 四条引用分支怎么取、怎么去重，以及 `hasQuoteSignal` 判什么。
 *
 * 适配器不打替身：用真的 `resolveBotAdapter` 配宿主实物形状的 `bot.adapter`
 * （OneBotv11.js 是 `id: 'QQ'`、`name: 'OneBotv11'`，QQBot-Plugin 是 `id`/`name` 都为 `'QQBot'`）。
 * 判据以解码次数 `io.scan` 为主，`get_msg` 次数只在替身走 `bot.sendApi` 时有意义。
 */
const io = vi.hoisted(() => ({ download: vi.fn(), scan: vi.fn() }))
const QR_URL = vi.hoisted(() => 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=qr')
const PHOTO_URL = vi.hoisted(() => 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=photo')
const MD_URL = vi.hoisted(() => 'https://qqbot.ugcimg.cn/1905261118/abcdef/012345')
const LINK = vi.hoisted(() => 'https://v.douyin.com/qr-code-link/')
// 图片 url → 码里的内容；不在表里的图当作没有码
const QR_TABLE = vi.hoisted(() => new Map<string, string>([[QR_URL, LINK], [MD_URL, LINK]]))

vi.stubGlobal('logger', {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
})

vi.mock('@ikenxuan/qrcode', () => ({
  scan: vi.fn(async (image: Buffer) => {
    const url = new TextDecoder().decode(image)
    io.scan(url)
    return QR_TABLE.get(url) ?? null
  })
}))
// 假图解不出尺寸，真 sharp 会抛错让扫码被跳过；报个小尺寸让原 buffer 直达扫码
vi.mock('sharp', () => ({ default: () => ({ metadata: async () => ({ width: 100, height: 100 }) }) }))
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { removeCache: false, Theme: 0 } }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class Networks {
    private readonly url: string
    constructor (options: { url: string }) {
      this.url = options.url
      io.download(options.url)
    }

    async getData () { return new TextEncoder().encode(this.url).buffer }
  }
}))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginName: 'kkkkkk-10086', BotName: 'TRSS-Yunzai' }
}))

const { default: Common } = await import('../../src/module/utils/host/Common')

const QUOTABLE = { user_id: 1, time: 1, seq: 1, rand: 1, message: '' }

/**
 * TRSS + OneBotv11 群聊，引用 `r1`。`getReply` 照 OneBotv11.getMsg 走 `get_msg` 再摊平；
 * `sendApi` 每次给新对象，因为宿主 getMsg 会就地改写 `msg.message`。
 * @param quoted 被引用消息的原始段（未摊平）
 * @param current 当前消息里 reply 段之后的段
 * @param msg 宿主 dealText 拼出的 `e.msg`
 * @returns 事件与 `sendApi` 计数器
 */
const oneBotEvent = (quoted: Array<{ type: string, data: Record<string, unknown> }>, current: unknown[], msg: string) => {
  const sendApi = vi.fn(async (_action: string, _params: unknown) => ({
    data: { message_id: 'r1', message: quoted.map(seg => ({ type: seg.type, data: { ...seg.data } })) }
  }))
  const bot = { adapter: { id: 'QQ', name: 'OneBotv11' }, sendApi }
  const getReply = async () => {
    const reply = (await bot.sendApi('get_msg', { message_id: 'r1' })).data
    return { ...reply, message: reply.message.map(i => ({ ...i.data, type: i.type })) }
  }
  const event = {
    msg,
    message: [{ type: 'reply', id: 'r1' }, ...current],
    reply_id: 'r1',
    getReply,
    isGroup: true,
    bot
  } as never
  return { event, sendApi }
}

const QQBOT = { adapter: { id: 'QQBot', name: 'QQBot' } }

describe('hasQuoteSignal', () => {
  it.each([
    ['reply_id', { reply_id: 'r1' }, true],
    ['source', { source: QUOTABLE }, true],
    ['reply 段（数组）', { message: [{ type: 'reply', id: 'r1' }] }, true],
    ['reply 段（单个段对象）', { message: { type: 'reply', id: 'r1' } }, true],
    ['非空 msg_elements', { msg_elements: [{ content: 'x' }] }, true],
    ['空 msg_elements', { msg_elements: [] }, false],
    ['什么都没有', {}, false]
  ])('%s → %s', (_name, event, expected) => {
    expect(Common.hasQuoteSignal(event as never)).toBe(expected)
  })
})

describe('getReplyMessage 引用分支', () => {
  beforeEach(() => {
    io.download.mockClear()
    io.scan.mockClear()
  })

  it('TRSS+OB 引用无码照片：TRSS 分支拿到段就不再走 OB 分支', async () => {
    const { event, sendApi } = oneBotEvent(
      [{ type: 'image', data: { file: 'C0FFEE0123456789.jpg', url: PHOTO_URL } }],
      [{ type: 'at', qq: 10086 }, { type: 'text', text: ' ' }],
      ''
    )

    await expect(Common.getReplyMessage(event)).resolves.toBe('')
    expect(io.scan).toHaveBeenCalledTimes(1)
    expect(sendApi).toHaveBeenCalledTimes(1)
  })

  it('TRSS+OB 引用二维码图：认出链接，只解码一次', async () => {
    const { event, sendApi } = oneBotEvent(
      [{ type: 'image', data: { file: 'C0FFEE0123456789.jpg', url: QR_URL } }],
      [{ type: 'at', qq: 10086 }, { type: 'text', text: ' ' }],
      ''
    )

    await expect(Common.getReplyMessage(event)).resolves.toBe(LINK)
    expect(io.scan).toHaveBeenCalledTimes(1)
    expect(sendApi).toHaveBeenCalledTimes(1)
  })

  it('TRSS+OB 引用「字 + 二维码图」：字里没链接就接着扫后面的图', async () => {
    const { event } = oneBotEvent(
      [{ type: 'text', data: { text: '看这个' } }, { type: 'image', data: { file: 'C0FFEE0123456789.jpg', url: QR_URL } }],
      [{ type: 'text', text: '#解析' }],
      '#解析'
    )

    await expect(Common.getReplyMessage(event)).resolves.toBe(LINK)
  })

  it('QQBot 引用「字 + 二维码图」：字符串段没链接也接着扫图', async () => {
    const event = {
      msg: '#解析',
      message: [{ type: 'text', text: '#解析' }],
      msg_elements: [{ content: '看这个', attachments: [{ content_type: 'image/jpeg', url: QR_URL }] }],
      bot: QQBOT
    } as never

    await expect(Common.getReplyMessage(event)).resolves.toBe(LINK)
  })

  // 下面三条的 reply_id 按 QQBot-Plugin pick.js getReply 的读法（ref_msg_idx || reply 段 id）构造，线上是否出现未核实
  it('TRSS+QQBot 群聊本地没存：getReply 用 msg_elements 重建出图，只解码一次', async () => {
    const event = {
      msg: '#解析',
      message: [{ type: 'text', text: '#解析' }],
      reply_id: 'REFIDX_1',
      getReply: async () => ({ message_id: 'REFIDX_1', message: [{ type: 'image', url: QR_URL, width: 1242, height: 1178 }] }),
      msg_elements: [{ content: '', attachments: [{ content_type: 'image/jpeg', url: QR_URL, width: 1242, height: 1178 }] }],
      isGroup: true,
      bot: QQBOT
    } as never

    await expect(Common.getReplyMessage(event)).resolves.toBe(LINK)
    expect(io.scan).toHaveBeenCalledTimes(1)
  })

  it('TRSS+QQBot 私聊本地没存：getReply 回空段，照旧从 msg_elements 扫出链接', async () => {
    const event = {
      msg: '#解析',
      message: [{ type: 'text', text: '#解析' }],
      reply_id: 'REFIDX_2',
      getReply: async () => ({ message_id: 'REFIDX_2', message: [] }),
      msg_elements: [{ content: '', attachments: [{ content_type: 'image/jpeg', url: QR_URL }] }],
      isPrivate: true,
      bot: QQBOT
    } as never

    await expect(Common.getReplyMessage(event)).resolves.toBe(LINK)
  })

  it('TRSS+QQBot 私聊命中 bot 自己发的消息：嵌套数组取不出段，照旧从 msg_elements 扫出链接', async () => {
    const event = {
      msg: '#解析',
      message: [{ type: 'text', text: '#解析' }],
      reply_id: 'REFIDX_3',
      getReply: async () => ({ message_id: 'REFIDX_3', message: [[{ type: 'image', file: 'C0FFEE0123456789.jpg' }]] }),
      msg_elements: [{ content: `![图片 #1440px #3258px](${MD_URL})` }],
      isPrivate: true,
      bot: QQBOT
    } as never

    await expect(Common.getReplyMessage(event)).resolves.toBe(LINK)
  })

  it('QQBot faceType 元素配无码图：标记不当成引用正文', async () => {
    const event = {
      msg: '#解析',
      message: [{ type: 'text', text: '#解析' }],
      msg_elements: [{
        content: '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">',
        attachments: [{ content_type: 'image/jpeg', url: PHOTO_URL, width: 1242, height: 1178 }]
      }],
      bot: QQBOT
    } as never

    await expect(Common.getReplyMessage(event)).resolves.toBe('#解析')
  })
})

describe('extractMessageText 无链接回退', () => {
  it('多段文字都没链接：回第一段非空文字', async () => {
    const segments = [{ type: 'text', text: '' }, { type: 'text', text: '甲' }, { type: 'text', text: '乙' }]

    await expect(Common.extractMessageText(segments as never)).resolves.toBe('甲')
  })
})
