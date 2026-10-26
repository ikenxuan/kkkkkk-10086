/** 本模板的数据类型（路由 index.tsx 与 components/ 实现共用）；子类型在消费处用索引派生。 */
import type { SettingRowData } from '@/module/utils/template-contracts'

/** 一个分组，对应一份 yaml */
interface SettingGroupData {
  /** 分组标题 */
  title: string
  /** 夹在组卡之后的说明，没有就不渲染那一段 */
  note?: string
  /** 组内的配置项，顺序即图上的顺序 */
  items: SettingRowData[]
}

/** 本次改动的摘要，不带表示只是看总览 */
interface SettingChangeData {
  /** 刚改的项名 */
  name: string
  /** 改成了什么，已拼好单位 */
  display: string
  /** 这一项要重启才生效 */
  needsRestart: boolean
}

export interface SettingsData {
  /** 可设置项总数 */
  total: number
  /** 本次改动，只看总览时为 undefined */
  changed?: SettingChangeData
  /** 全部分组 */
  groups: SettingGroupData[]
}
