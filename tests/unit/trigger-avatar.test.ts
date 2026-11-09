import { afterEach, describe, expect, it, vi } from 'vitest'

import type { MessageEvent } from '../../src/types/message'
import { hostGroupAvatarUrl, hostMemberAvatarUrl, qqUserAvatarUrl, resolveTriggerAvatarUrl } from '../../src/module/utils/primitives/avatar'

/**
 * 登录二维码中心那张头像（上游 e498c5f）。
 *
 * 这一格是纯装饰：取不到就该返回 undefined，让模板退化成普通二维码。
 * 所以这里钉的重点是「什么情况下**不**给地址」—— 往 `QRCodeWithAvatar` 塞一个
 * 必然 404 的地址，`loadQRCodeAvatar` 要等 5 秒超时才放弃，二维码也就晚 5 秒才发出去。
 *
 * 入参照宿主事件的形状写（`MessageEvent` 是本仓对 `@types/trss-yunzai` 那个
 * `GroupEvent | PrivateEvent` 的镜像），别退回裸对象字面量：
 * 形参是 `Pick<MessageEvent, 'user_id' | 'sender'>`，标上类型这些用例才真的在校验契约。
 * @param fields 事件片段；`sender` 单独按 `Partial` 收 —— 包的 `sender` 十个字段全必填，
 *   而这里要验的正是「只填了 user_id」和「连 user_id 都没填」这两种残缺形状
 * @returns 交给 `resolveTriggerAvatarUrl` 的事件
 */
const event = (fields: Partial<Omit<MessageEvent, 'sender'>> & {
  sender?: Partial<NonNullable<MessageEvent['sender']>>
}): MessageEvent => fields as MessageEvent

describe('qqUserAvatarUrl', () => {
  it('纯数字 QQ 号拼出头像地址', () => {
    expect(qqUserAvatarUrl('114514191')).toBe('https://q1.qlogo.cn/g?b=qq&nk=114514191&s=640')
  })

  it('QQBot 的 openid 拿不到头像，返回 undefined 而不是坏地址', () => {
    expect(qqUserAvatarUrl('A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4')).toBeUndefined()
  })

  it('太短的数字不当 QQ 号', () => {
    expect(qqUserAvatarUrl('1234')).toBeUndefined()
  })

  it('空串不当 QQ 号', () => {
    expect(qqUserAvatarUrl('')).toBeUndefined()
  })
})

describe('resolveTriggerAvatarUrl', () => {
  it('读事件上的 user_id', () => {
    expect(resolveTriggerAvatarUrl(event({ user_id: 114514191 })))
      .toBe('https://q1.qlogo.cn/g?b=qq&nk=114514191&s=640')
  })

  it('没有 user_id 时退回 sender.user_id，次序同 ErrorHandler 的 resolveUserId', () => {
    expect(resolveTriggerAvatarUrl(event({ sender: { user_id: 114514191 } })))
      .toBe('https://q1.qlogo.cn/g?b=qq&nk=114514191&s=640')
  })

  it('两处都有时以 user_id 为准', () => {
    expect(resolveTriggerAvatarUrl(event({ user_id: 111111111, sender: { user_id: 222222222 } })))
      .toBe('https://q1.qlogo.cn/g?b=qq&nk=111111111&s=640')
  })

  it('user_id 是字符串数字也认', () => {
    expect(resolveTriggerAvatarUrl(event({ user_id: '114514191' })))
      .toBe('https://q1.qlogo.cn/g?b=qq&nk=114514191&s=640')
  })

  it('openid 事件返回 undefined，二维码退化成普通二维码', () => {
    expect(resolveTriggerAvatarUrl(event({ user_id: 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4' }))).toBeUndefined()
  })

  it('压根没有用户号、或者连事件对象都没有时也不抛', () => {
    // 主动推送由 cron 触发，没有事件对象 —— 同 ErrorHandler/render.ts 的 resolveUserId
    expect(resolveTriggerAvatarUrl(undefined)).toBeUndefined()
    expect(resolveTriggerAvatarUrl(event({}))).toBeUndefined()
    expect(resolveTriggerAvatarUrl(event({ sender: {} }))).toBeUndefined()
  })
})

/**
 * 向宿主要头像的两个口子。
 *
 * 这里钉的全是「宿主给不出时必须回落」—— 各适配器的 `getAvatarUrl` 形态差得很远
 * （ComWeChat 是 async、GSUIDCore 直接返回没填的 `i.avatar`、Satori 与 QQBot 的群对象压根没这方法），
 * 任何一种被当成有效地址都会让卡片上挂一张打不开的图，而调用方的 dither / 直链兜底再也走不到。
 */
const pickGroupCalls: Array<[string | number, boolean | undefined]> = []

/**
 * 造一个只有 `pickGroup` 的假宿主 Bot。
 * @param groups 群号 -> 群对象；表里没有的群号在 strict 下返回 false、非 strict 下返回一个随机 Bot 的群对象，与宿主 fa0a404 的 `lib/bot.js:543-559` 一致
 */
const stubBot = (groups: Record<string, unknown>): void => {
  pickGroupCalls.length = 0
  vi.stubGlobal('Bot', {
    pickGroup: (groupId: string | number, strict?: boolean) => {
      pickGroupCalls.push([groupId, strict])
      if (groupId in groups) return groups[String(groupId)]
      return strict ? false : { getAvatarUrl: () => 'https://随机Bot合成的地址/不该拿到' }
    }
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('hostGroupAvatarUrl', () => {
  it('宿主给得出就用宿主的，并且必须走 strict', () => {
    stubBot({ 10086: { getAvatarUrl: () => 'https://适配器缓存/group.png' } })

    expect(hostGroupAvatarUrl('10086')).toBe('https://适配器缓存/group.png')
    // strict 是这条链的要害：漏了它查不到的群会拿到别的协议端合成的地址
    expect(pickGroupCalls).toEqual([['10086', true]])
  })

  it('群不在任何 Bot 上时返回 undefined，不接受随机 Bot 合成的地址', () => {
    stubBot({})

    expect(hostGroupAvatarUrl('10086')).toBeUndefined()
  })

  it.each([
    ['适配器没挂这个方法（Satori / QQBot 的群对象）', {}],
    ['返回空串或 undefined（GSUIDCore 的 i.avatar 没填）', { getAvatarUrl: () => undefined }],
    ['返回 Promise（ComWeChat 要发 RPC）', { getAvatarUrl: async () => 'https://await了才有/group.png' }],
    ['方法本身抛了', { getAvatarUrl: () => { throw new Error('适配器炸了') } }]
  ])('%s：返回 undefined 交给调用方回落', (_name, group) => {
    stubBot({ 10086: group })

    expect(hostGroupAvatarUrl('10086')).toBeUndefined()
  })

  it('没有全局 Bot 时不抛（单测环境、宿主还没起来）', () => {
    expect(hostGroupAvatarUrl('10086')).toBeUndefined()
  })
})

describe('hostMemberAvatarUrl', () => {
  it('从 strict 取到的群对象上拿成员头像', () => {
    stubBot({ 10086: { pickMember: (userId: string) => ({ getAvatarUrl: () => `https://适配器缓存/${userId}.png` }) } })

    expect(hostMemberAvatarUrl('10086', '114514')).toBe('https://适配器缓存/114514.png')
    expect(pickGroupCalls).toEqual([['10086', true]])
  })

  it('群对象没有 pickMember 时不抛', () => {
    stubBot({ 10086: {} })

    expect(hostMemberAvatarUrl('10086', '114514')).toBeUndefined()
  })

  it('群不在任何 Bot 上时返回 undefined', () => {
    stubBot({})

    expect(hostMemberAvatarUrl('10086', '114514')).toBeUndefined()
  })
})
