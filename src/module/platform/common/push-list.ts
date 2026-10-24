/** 抖音 / B站 `userlist` 模板共用的群信息块。模板里是 `props.data.groupInfo.groupAvatar` 无守卫深访问，缺了这块推送列表命令一执行就抛 */

import { hostGroupAvatarUrl } from '@/module/utils/primitives/avatar'

/** 推送列表事件上能读到的群字段，各适配器命名不一 */
export interface PushListGroupEvent {
  group_id?: string | number
  groupId?: string | number
  group_name?: string
  groupName?: string
}

/**
 * 群头像：先问宿主要（适配器缓存里可能有真头像，非 QQ 平台也只有它给得出），
 * 宿主给不出再退回 QQ 群头像直链。两头都没有就返回空串：模板那格是圆角容器，空图只是不显示。
 */
const groupAvatarUrl = (groupId: string): string =>
  hostGroupAvatarUrl(groupId) ?? (/^\d{5,}$/.test(groupId) ? `https://p.qlogo.cn/gh/${groupId}/${groupId}/640` : '')

/** 判断 `群号:机器人账号` 条目是不是指定的群：只比冒号前那段，且必须 String()，事件上群号有时是 number */
export const matchesGroup = (entry: string | undefined, groupId: string | number): boolean =>
  (entry ?? '').split(':')[0] === String(groupId)

export const buildPushListGroupInfo = (event: PushListGroupEvent) => {
  const groupId = String(event.group_id ?? '')
  return {
    groupId,
    groupName: event.group_name || groupId || '未知群聊',
    groupAvatar: groupAvatarUrl(groupId)
  }
}
