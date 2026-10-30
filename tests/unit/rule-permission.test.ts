import { describe, expect, it, vi } from 'vitest'

import { rejectGroupRoleInPrivate, toLoginPermission, toRulePermission } from '../../src/module/utils/host/rule-permission'

describe('toRulePermission：锅巴取值落到宿主 rule.permission', () => {
  it.each([
    ['all', 'all'],
    ['master', 'master'],
    // karin 的 admin 是 Bot 管理员，宿主没有对应物，按拍板收到主人
    ['admin', 'master'],
    ['group.owner', 'owner'],
    ['group.admin', 'admin'],
    ['owner', 'owner'],
    [undefined, 'all'],
    ['', 'all'],
    ['Group.Owner', 'all'],
    ['GROUP.ADMIN', 'all'],
    ['Master', 'all'],
    ['group', 'all'],
    ['constructor', 'all'],
    [' master', 'all']
  ] as const)('%j → %s', (value, expected) => {
    expect(toRulePermission(value)).toBe(expected)
  })
})

describe('toLoginPermission：扫码登录认不出的取值收紧到主人', () => {
  it.each([
    ['all', 'all'],
    ['master', 'master'],
    ['admin', 'master'],
    ['group.owner', 'owner'],
    ['group.admin', 'admin'],
    // 与 toRulePermission 一致：落 master 的话 rejectGroupRoleInPrivate 却把它当群主档，两边自相矛盾
    ['owner', 'owner'],
    [undefined, 'master'],
    ['', 'master'],
    ['Master', 'master'],
    ['groupadmin', 'master']
  ] as const)('%j → %s', (value, expected) => {
    expect(toLoginPermission(value)).toBe(expected)
  })
})

describe('rejectGroupRoleInPrivate：群主/群管理员档的私聊守卫', () => {
  const event = (isPrivate: boolean, isMaster: boolean) => ({ isPrivate, isMaster, reply: vi.fn() })

  it.each(['group.owner', 'group.admin', 'owner'])('%s 档私聊非主人：回一句并拦下', async value => {
    const e = event(true, false)
    await expect(rejectGroupRoleInPrivate(e, value)).resolves.toBe(true)
    expect(e.reply).toHaveBeenCalledExactlyOnceWith('暂无权限，该命令只能在群聊中使用')
  })

  it.each(['group.owner', 'group.admin'])('%s 档私聊主人：不回话、放行', async value => {
    const e = event(true, true)
    await expect(rejectGroupRoleInPrivate(e, value)).resolves.toBe(false)
    expect(e.reply).not.toHaveBeenCalled()
  })

  it.each(['group.owner', 'group.admin'])('%s 档群聊：交给宿主 filtPermission，守卫放行', async value => {
    const e = event(false, false)
    await expect(rejectGroupRoleInPrivate(e, value)).resolves.toBe(false)
    expect(e.reply).not.toHaveBeenCalled()
  })

  it.each(['all', 'master', 'admin', undefined, '', 'Group.Owner'])('%j 档私聊非主人：守卫不管（master 档由宿主拒）', async value => {
    const e = event(true, false)
    await expect(rejectGroupRoleInPrivate(e, value)).resolves.toBe(false)
    expect(e.reply).not.toHaveBeenCalled()
  })
})
