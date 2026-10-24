import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildPushListGroupInfo, matchesGroup } from '../../src/module/platform/common/push-list'

/**
 * 推送列表卡片的群信息块。
 *
 * 模板里是 `props.data.groupInfo.groupAvatar` 这种无守卫深访问，三个字段必须都有值，
 * 所以这里钉的是「每条回落链都不许漏出 undefined」。群头像又被统计海报复用
 * （`apps/statistics.ts` 的群卡与全局榜），改它的取数顺序两处一起受影响。
 */
afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * 造一个只有 `pickGroup` 的假宿主 Bot。
 * @param avatar 适配器给出的群头像；不传表示这个适配器压根没挂 `getAvatarUrl`
 */
const stubBot = (avatar?: string): void => {
  vi.stubGlobal('Bot', {
    pickGroup: () => (avatar === undefined ? {} : { getAvatarUrl: () => avatar })
  })
}

describe('buildPushListGroupInfo', () => {
  it('群名优先用事件带的', () => {
    expect(buildPushListGroupInfo({ group_id: 10086, group_name: '测试群' })).toEqual({
      groupId: '10086',
      groupName: '测试群',
      groupAvatar: 'https://p.qlogo.cn/gh/10086/10086/640'
    })
  })

  it('没有群名时退回群号，连群号都没有时是「未知群聊」', () => {
    expect(buildPushListGroupInfo({ group_id: 10086 }).groupName).toBe('10086')
    // 模板渲染的是 `{groupName}({groupId})`，空串会渲染成一个光秃秃的括号
    expect(buildPushListGroupInfo({}).groupName).toBe('未知群聊')
  })

  it('宿主适配器给得出头像就用它，而不是自己拼 qlogo', () => {
    stubBot('https://适配器缓存/group.png')

    expect(buildPushListGroupInfo({ group_id: 10086 }).groupAvatar).toBe('https://适配器缓存/group.png')
  })

  it('宿主给不出时退回 QQ 群头像直链', () => {
    stubBot()

    expect(buildPushListGroupInfo({ group_id: 10086 }).groupAvatar).toBe('https://p.qlogo.cn/gh/10086/10086/640')
  })

  it('非 QQ 群两头都拿不到，给空串而不是 undefined', () => {
    stubBot()

    // 模板那格是圆角容器，空图只是不显示；undefined 会让 React 把 src 属性整个去掉
    expect(buildPushListGroupInfo({ group_id: 'A1B2C3D4E5F6' }).groupAvatar).toBe('')
  })
})

describe('matchesGroup', () => {
  it('只比冒号前那段', () => {
    expect(matchesGroup('10086:2233', 10086)).toBe(true)
    expect(matchesGroup('10086:2233', '10086')).toBe(true)
    expect(matchesGroup('10086:2233', 100861)).toBe(false)
  })

  it('条目缺失时不抛', () => {
    expect(matchesGroup(undefined, 10086)).toBe(false)
  })
})
