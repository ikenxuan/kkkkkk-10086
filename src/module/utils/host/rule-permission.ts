import type { PluginRule } from 'trss-yunzai'
import type { MessageEvent } from '@/types/message'

/**
 * 锅巴面板的权限取值（`guoba/shared.ts` 的 `permissionOptions`）落到宿主权限语义的规则。
 *
 * 不进 `utils/index` 的桶，理由同 `utils/config/app-config.ts`：apps 单测整桶 mock，往桶里加导出会让 mock 工厂缺项。
 */

/**
 * 把锅巴取值换成宿主 `filtPermission` 认的档位。
 *
 * 同名不同义：锅巴的 `admin` 是 karin 的「Bot 管理员」，宿主没有对应物，收到 `master`；
 * 宿主的 `admin` 是群管理员，对应锅巴的 `group.admin`。没配或认不出的值维持 `all`，不收紧到主人。
 * @param value 锅巴里存的取值，可能没配
 * @returns 宿主 rule 的 permission
 */
export const toRulePermission = (value: string | undefined): PluginRule['permission'] => {
  switch (value) {
    case 'master':
    case 'admin':
      return 'master'
    case 'group.owner':
    case 'owner':
      return 'owner'
    case 'group.admin':
      return 'admin'
    default:
      return 'all'
  }
}

/**
 * 扫码登录的 `loginPerm` 换成宿主档位：映射同 {@link toRulePermission}，没配或认不出时收紧到 `master`。
 *
 * 登录会覆盖主人的 cookie，拼错一个字母就落 `all` 等于谁都能扫码换号，代价比推送大得多；落 `master` 也正是这个字段被读取之前的行为。
 * @param value 锅巴里存的取值，可能没配
 * @returns 宿主 rule 的 permission
 */
export const toLoginPermission = (value: string | undefined): PluginRule['permission'] =>
  value === 'all' || toRulePermission(value) !== 'all' ? toRulePermission(value) : 'master'

/**
 * 群主 / 群管理员档的命令在私聊里拦下非主人。
 *
 * 宿主 `filtPermission` 只在 `e.isGroup` 时查 owner / admin，私聊一律放行，不拦就等于谁私聊都能执行。
 * 不在 rule 上加 `event: 'message.group'`：那样主人私聊也会静默匹配不到，连一句提示都没有。
 * @param e 触发命令的事件
 * @param value 与 rule 同一个锅巴取值
 * @returns true 表示已回话拦下，调用方直接结束；false 表示放行
 */
export const rejectGroupRoleInPrivate = async (
  e: Pick<MessageEvent, 'isPrivate' | 'isMaster' | 'reply'>,
  value: string | undefined
): Promise<boolean> => {
  const permission = toRulePermission(value)
  if ((permission !== 'owner' && permission !== 'admin') || !e.isPrivate || e.isMaster) return false
  await e.reply?.('暂无权限，该命令只能在群聊中使用')
  return true
}
