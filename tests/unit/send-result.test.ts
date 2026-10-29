import { describe, expect, it } from 'vitest'

import { getSentMessageIds, wasMessageSent } from '../../src/module/utils/primitives/send-result'

describe('getSentMessageIds', () => {
  it('QQBot 形状：message_id 数组原样取出', () => {
    expect(getSentMessageIds({ message_id: ['a', 'b'], data: [{}, {}], error: [] })).toEqual(['a', 'b'])
  })

  it('QQBot 发成功但 message_id 为空数组 → 没有可撤回的 id', () => {
    expect(getSentMessageIds({ message_id: [], data: [{}] })).toEqual([])
  })

  it('数组里的空值被去掉，数字转成字符串', () => {
    expect(getSentMessageIds({ message_id: ['a', '', null, 7, 0, undefined] })).toEqual(['a', '7'])
  })

  it('标量 message_id（ICQQ / OneBot）→ 一条', () => {
    expect(getSentMessageIds({ message_id: 'x' })).toEqual(['x'])
    expect(getSentMessageIds({ message_id: 123 })).toEqual(['123'])
  })

  it('直接给标量也认', () => {
    expect(getSentMessageIds('x')).toEqual(['x'])
    expect(getSentMessageIds(123)).toEqual(['123'])
  })

  it('占位值与失败形状 → 空数组', () => {
    expect(getSentMessageIds({ message_id: '' })).toEqual([])
    expect(getSentMessageIds({ message_id: 0 })).toEqual([])
    expect(getSentMessageIds({ error: [new Error('send failed')] })).toEqual([])
    expect(getSentMessageIds(false)).toEqual([])
    expect(getSentMessageIds(undefined)).toEqual([])
    expect(getSentMessageIds(null)).toEqual([])
  })
})

describe('wasMessageSent（回归）', () => {
  it('QQBot：message_id 空但 data 非空算发出', () => {
    expect(wasMessageSent({ message_id: [], data: [{}], error: [] })).toBe(true)
  })

  it('QQBot：只有 error 算没发出', () => {
    expect(wasMessageSent({ message_id: [], data: [], error: [new Error('x')] })).toBe(false)
  })

  it('标量 message_id 按真假判断', () => {
    expect(wasMessageSent({ message_id: 'x' })).toBe(true)
    expect(wasMessageSent({ message_id: 0 })).toBe(false)
  })

  it('没有返回值算没发出，什么都不报告的对象算发出', () => {
    expect(wasMessageSent(undefined)).toBe(false)
    expect(wasMessageSent(false)).toBe(false)
    expect(wasMessageSent({})).toBe(true)
  })
})
