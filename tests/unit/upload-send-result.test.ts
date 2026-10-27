import { describe, expect, it, vi } from 'vitest'

// readMessageId 所在的 host/upload.ts 依赖 Base，渲染链会加载宿主配置，用替身隔离这条宿主边；wasMessageSent 在零宿主依赖的 primitives，用不着它们。
vi.mock('../../src/runtime/config', () => ({
  default: { masterQQ: [] }
}))

vi.mock('../../src/module/utils/render/Render', () => ({
  Render: vi.fn()
}))

import { readMessageId } from '../../src/module/utils/host/upload'
import { wasMessageSent } from '../../src/module/utils/primitives/send-result'

/**
 * 回归：视频被发了两遍。
 *
 * QQBot 适配器（wind-trace/Yunzai-QQBot-Plugin index.js:807 `async sendMsg`）返回
 * `{ message_id: [], data: [], error: [] }`，message_id 是数组，而且只在 `if (ret.id)`
 * 成立时才 push。旧判据 `Boolean(message_id)` 只认 string | number 标量，于是直链发送
 * 成功也被判成失败，downloadVideo 紧接着又下载又上传，用户收到两条一样的视频。
 */
describe('wasMessageSent', () => {
  it('把 QQBot 的数组 message_id 判成已发送', () => {
    expect(wasMessageSent({ message_id: ['ABC123'], data: [{ id: 'ABC123' }], error: [] })).toBe(true)
  })

  it('QQBot 发成功但返回体没带 id 时也算已发送（就是双发的那个 case）', () => {
    // sendMsg 里是 `if (ret.id) rets.message_id.push(ret.id)`，
    // 所以 ret 没有 id 时 message_id 是空数组，但 data 一定进了一条
    expect(wasMessageSent({ message_id: [], data: [{ ok: true }], error: [] })).toBe(true)
  })

  it('QQBot 四次重试全失败时判成没发出去，保留回退下载上传', () => {
    expect(wasMessageSent({ message_id: [], data: [], error: [new Error('发送消息错误')] })).toBe(false)
  })

  it('宿主只返回 error 时判成没发出去', () => {
    expect(wasMessageSent({ error: [new Error('发送消息错误')] })).toBe(false)
  })

  it('QQBot 一条都没发时判成没发出去', () => {
    expect(wasMessageSent({ message_id: [], data: [], error: [] })).toBe(false)
  })

  it('部分成功（有 data 也有 error）算已发送，不能再发一遍', () => {
    expect(wasMessageSent({ message_id: ['ABC'], data: [{ id: 'ABC' }], error: [new Error('第二段失败')] })).toBe(true)
  })

  it('认标量 message_id：OneBot 是数字，ICQQ 是字符串', () => {
    expect(wasMessageSent({ message_id: 123456 })).toBe(true)
    expect(wasMessageSent({ message_id: 'abcdef' })).toBe(true)
  })

  it('标量占位值仍算没发出去，沿用旧判据', () => {
    // 0 / '' 是「字段在但没真发」的占位值，这里必须保持回退下载上传的老行为
    expect(wasMessageSent({ message_id: 0 })).toBe(false)
    expect(wasMessageSent({ message_id: '' })).toBe(false)
  })

  it('压根没有返回值时判成没发出去（e.reply 不存在，可选调用短路）', () => {
    expect(wasMessageSent(undefined)).toBe(false)
    expect(wasMessageSent(null)).toBe(false)
    expect(wasMessageSent(false)).toBe(false)
  })

  it('适配器返回了对象但什么都不报告时算已发送', () => {
    // 宁可少回退一次，也不能把视频再发一遍
    expect(wasMessageSent({})).toBe(true)
  })
})

describe('readMessageId', () => {
  it('标量 id 原样返回，数字 0 也算有效', () => {
    expect(readMessageId({ message_id: 123 })).toBe(123)
    expect(readMessageId({ message_id: 0 })).toBe(0)
    expect(readMessageId({ message_id: 'abc' })).toBe('abc')
  })

  it('QQBot 的数组 id 取首个，多条发送结果取首条', () => {
    expect(readMessageId({ message_id: ['first', 'second'], data: [], error: [] })).toBe('first')
    expect(readMessageId([{ message_id: 'a' }, { message_id: 'b' }])).toBe('a')
  })

  it('拿不到可引用的 id 时返回 undefined，而不是抛错或交出空串', () => {
    expect(readMessageId(undefined)).toBeUndefined()
    expect(readMessageId(false)).toBeUndefined()
    expect(readMessageId({})).toBeUndefined()
    expect(readMessageId({ message_id: '' })).toBeUndefined()
    expect(readMessageId({ message_id: [] })).toBeUndefined()
    expect(readMessageId(Symbol('handled'))).toBeUndefined()
  })
})
