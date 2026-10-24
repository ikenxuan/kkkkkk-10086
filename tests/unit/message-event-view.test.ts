import { describe, expect, it, vi } from 'vitest'

import { createMessageEventView } from '../../src/module/utils/host/message-event-view'
import type { MessageEvent } from '../../src/types/message'

const asMessageEvent = <T extends object> (event: T): T & MessageEvent =>
  event as T & MessageEvent

class HostEvent {
  msg = 'original message'

  /**
   * 用例自己装的惰性探针，与下面原型上那个成对。
   *
   * 只能由用例用 `Object.defineProperty` 挂成**实例自有**属性：写进 class 体就成了原型
   * 属性，「自有 getter 也不许被提前读」那一半就验不到了。`declare` 不生成运行时代码，
   * 这里只是让类型看得见它 —— 它是探针而不是宿主事件的字段，所以不往 `MessageEvent` 上加。
   */
  declare readonly lazyOwnValue: string

  constructor (
    readonly bot: object,
    private readonly onPrototypeRead: () => void
  ) {}

  get lazyPrototypeValue (): string {
    this.onPrototypeRead()
    return 'prototype value'
  }

  describeMessage (): string {
    return this.msg
  }
}

describe('createMessageEventView', () => {
  it('preserves the event prototype without eagerly reading getters', () => {
    let ownGetterReads = 0
    let prototypeGetterReads = 0
    const event = asMessageEvent(new HostEvent({}, () => {
      prototypeGetterReads += 1
    }))
    Object.defineProperty(event, 'lazyOwnValue', {
      configurable: true,
      enumerable: true,
      get: () => {
        ownGetterReads += 1
        return 'own value'
      }
    })

    const view = createMessageEventView(event, 'https://example.com/work')

    expect(view).toBeInstanceOf(HostEvent)
    expect(Object.getPrototypeOf(view)).toBe(event)
    expect(view.describeMessage()).toBe('https://example.com/work')
    expect(ownGetterReads).toBe(0)
    expect(prototypeGetterReads).toBe(0)

    expect(view.lazyOwnValue).toBe('own value')
    expect(view.lazyPrototypeValue).toBe('prototype value')
    expect(ownGetterReads).toBe(1)
    expect(prototypeGetterReads).toBe(1)
  })

  it('inherits host references and a non-enumerable reply wrapper unchanged', async () => {
    const bot = { id: 'bot' }
    const group = { id: 'group' }
    const friend = { id: 'friend' }
    const replyResult = { id: 'quoted-message' }
    const getReply = vi.fn(async () => replyResult)
    const event = asMessageEvent(new HostEvent(bot, () => {}))
    Object.assign(event, { group, friend, getReply })

    // Host wrappers may capture the original event instead of using dynamic this.
    const reply = vi.fn(async () => event.msg)
    Object.defineProperty(event, 'reply', {
      configurable: true,
      enumerable: false,
      value: reply,
      writable: true
    })

    const view = createMessageEventView(event, 'https://example.com/link')

    expect(view.bot).toBe(bot)
    expect(view.group).toBe(group)
    expect(view.friend).toBe(friend)
    expect(view.getReply).toBe(getReply)
    await expect(view.getReply!()).resolves.toBe(replyResult)
    expect(view.reply).toBe(reply)
    expect(Object.hasOwn(view, 'reply')).toBe(false)
    expect(Object.getOwnPropertyDescriptor(event, 'reply')?.enumerable).toBe(false)
    await expect(view.reply!('payload')).resolves.toBe('original message')
    expect(reply).toHaveBeenCalledWith('payload')
  })

  it('gives each view an independent writable msg without changing the event', () => {
    const event = asMessageEvent(new HostEvent({}, () => {}))

    const first = createMessageEventView(event, 'first link')
    const second = createMessageEventView(event, 'second link')

    expect(Object.getOwnPropertyDescriptor(first, 'msg')).toEqual({
      configurable: true,
      enumerable: true,
      value: 'first link',
      writable: true
    })
    expect(first.msg).toBe('first link')
    expect(second.msg).toBe('second link')
    expect(event.msg).toBe('original message')

    first.msg = 'changed view'

    expect(first.msg).toBe('changed view')
    expect(second.msg).toBe('second link')
    expect(event.msg).toBe('original message')
  })
})
