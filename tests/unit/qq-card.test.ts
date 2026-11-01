import { describe, expect, it, vi } from 'vitest'

/**
 * QQBot 的 B站小程序卡片读取。
 *
 * 卡片形状照 QQBot-Plugin `adapter/message.js` 的 `makeMessage`：payload 字段铺在 SDK Message
 * （挂在宿主事件的 `raw` 上），宿主事件顶层只有显式构造的那几个字段；引用场景的卡片由
 * `pick.js` 另挂在 `msg_elements[]`。判卡片只认服务端下发的 `ark_data` —— `content` 里那段
 * 文本用户能手打出来，照它判等于给伪造留口子。
 */
const adapter = vi.hoisted(() => ({ name: 'QQBot' }))

// 适配器怎么判另有用例（error-handler-context），这里只要它可控
vi.mock('../../src/module/utils/ErrorHandler/adapter', () => ({
  resolveBotAdapter: () => adapter.name
}))

const { readBilibiliMiniappTitle } = await import('../../src/module/utils/host/qq-card')

/** `ark_data` 是服务端下发的原始形状：`ark_type` 与 `fields.source` 是唯一判据 */
const arkData = (fields: Record<string, unknown>, arkType = 'miniapp'): Record<string, unknown> => ({
  ark_name: '小程序',
  ark_type: arkType,
  fields
})

const biliCard = (title: unknown): Record<string, unknown> => ({
  ark_data: arkData({ source: '哔哩哔哩', title }),
  content: '[卡片消息] 小程序',
  message_type: 103
})

const createEvent = (input: { raw?: unknown, msgElements?: unknown, extra?: Record<string, unknown> } = {}): never => ({
  bot: { adapter: { id: 'qq' } },
  message: [{ type: 'text', text: '[卡片消息] 小程序' }],
  raw_message: '[卡片消息] 小程序',
  raw: input.raw ?? {},
  msg_elements: input.msgElements ?? [],
  ...input.extra
}) as never

describe('readBilibiliMiniappTitle', () => {
  it('R1 引用场景：卡片在 msg_elements 里', () => {
    const result = readBilibiliMiniappTitle(createEvent({ msgElements: [biliCard('示例视频标题甲')] }))

    expect(result).toEqual({ title: '示例视频标题甲', from: 'msg_elements' })
  })

  it('R2 直发场景：卡片在 raw.ark_data 上', () => {
    const result = readBilibiliMiniappTitle(createEvent({
      raw: { ark_data: arkData({ source: '哔哩哔哩', title: '示例视频标题甲' }) }
    }))

    expect(result).toEqual({ title: '示例视频标题甲', from: 'raw' })
  })

  it('R3 两处都有合格卡片时取 raw 那张', () => {
    const result = readBilibiliMiniappTitle(createEvent({
      raw: { ark_data: arkData({ source: '哔哩哔哩', title: '示例视频标题甲' }) },
      msgElements: [biliCard('示例视频标题乙')]
    }))

    expect(result).toEqual({ title: '示例视频标题甲', from: 'raw' })
  })

  it('R3b 只放事件顶层的 ark_data 不读', () => {
    const result = readBilibiliMiniappTitle(createEvent({
      extra: { ark_data: arkData({ source: '哔哩哔哩', title: '示例视频标题甲' }) }
    }))

    expect(result).toBeUndefined()
  })

  it('R4 source 不是哔哩哔哩不认', () => {
    const result = readBilibiliMiniappTitle(createEvent({
      raw: { ark_data: arkData({ source: '小红书', title: '示例视频标题甲' }) }
    }))

    expect(result).toBeUndefined()
  })

  it('R5 ark_type 不是 miniapp 不认', () => {
    const result = readBilibiliMiniappTitle(createEvent({
      raw: { ark_data: arkData({ source: '哔哩哔哩', title: '示例视频标题甲' }, 'normal') }
    }))

    expect(result).toBeUndefined()
  })

  it('R6 非 QQBot 适配器不读', () => {
    adapter.name = 'ICQQ'
    try {
      const result = readBilibiliMiniappTitle(createEvent({
        raw: { ark_data: arkData({ source: '哔哩哔哩', title: '示例视频标题甲' }) }
      }))

      expect(result).toBeUndefined()
    } finally {
      adapter.name = 'QQBot'
    }
  })

  it('R7 只有 content 文本时读不到', () => {
    const content = [
      '[卡片消息] 小程序',
      '摘要: [QQ小程序]【示例】',
      'title: 示例视频标题甲',
      'source: 哔哩哔哩'
    ].join('\n')

    const result = readBilibiliMiniappTitle(createEvent({
      msgElements: [{ content, message_type: 103 }]
    }))

    expect(result).toBeUndefined()
  })

  it('R8 title 是数组时取第一个非空字符串', () => {
    const result = readBilibiliMiniappTitle(createEvent({
      raw: { ark_data: arkData({ source: '哔哩哔哩', title: ['', '示例视频标题乙'] }) }
    }))

    expect(result).toEqual({ title: '示例视频标题乙', from: 'raw' })
  })

  it('R9 title 只有空白时不认', () => {
    const result = readBilibiliMiniappTitle(createEvent({
      raw: { ark_data: arkData({ source: '哔哩哔哩', title: '   ' }) }
    }))

    expect(result).toBeUndefined()
  })

  it('R10 形状不对时给 undefined，不抛', () => {
    const cases: Array<{ name: string, event: never }> = [
      { name: 'msg_elements 不是数组', event: createEvent({ msgElements: 'x' }) },
      { name: 'raw 不是对象', event: createEvent({ raw: 1 }) },
      { name: 'ark_data 不是对象', event: createEvent({ raw: { ark_data: 1 } }) },
      { name: 'fields 是 null', event: createEvent({ raw: { ark_data: { ark_type: 'miniapp', fields: null } } }) }
    ]

    for (const item of cases) {
      expect(readBilibiliMiniappTitle(item.event), item.name).toBeUndefined()
    }
  })
})
