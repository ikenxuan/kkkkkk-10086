/**
 * `#kkk设置` 的命令解析、取值校验与总览图 payload。
 *
 * 非法值不钳制成合法值再写：钳制后存进去的是另一个值，用户却会以为存的就是自己敲的。
 * 所以一律不写配置，回一句说明合法范围或可选项的提示。
 */
import { SETTING_GROUPS, findSettingItem, SETTING_ITEMS } from '@/module/settings/catalog'
import { resolveForwardAuthorMode, validateCustomForwardAuthor } from '@/module/utils/config/app-config'
import { isRecord, readPath } from '@/module/utils/primitives/record'

import type { SettingItem } from '@/module/settings/catalog'
import type { SettingRowData } from '@/module/utils/template-contracts'
import type { GuobaSchemaOption } from '@/types/guoba'

/** 读一份 yaml 的当前内容；admin 侧传 `Config[file]` 进来，模块自身不碰 Config */
export type ConfigReader = (file: SettingItem['file']) => unknown

/** 解析成功：要写的值已经校验过 */
interface ParsedSetting {
  status: 'ok'
  item: SettingItem
  value: boolean | number | string | GuobaSchemaOption['value']
  /** 回执与高亮用的展示文本 */
  display: string
}

/** 项名对上了但值不合法：`hint` 是要回给用户的那句话 */
interface InvalidSetting {
  status: 'invalid'
  item: SettingItem
  hint: string
}

export type SettingCommand = ParsedSetting | InvalidSetting

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 全部项名（含别名）的正则分支；按长度降序，`抖音推送画质` 才不会被 `抖音推送` 抢先吃掉前缀 */
const ITEM_NAME_PATTERN = SETTING_ITEMS
  .flatMap(item => item.matchNames)
  .sort((left, right) => right.length - left.length)
  .map(escapeRegex)
  .join('|')

/**
 * `#kkk设置<项><值>` 的正则。
 *
 * 项名分支见 {@link ITEM_NAME_PATTERN}。
 * 不写成 `#kkk设置(.+?)(值)` 那种通配：出厂 `defaulttool` 开着时 push 是 `-Infinity`、先于 admin，
 * 关掉后 admin（100）又先于 push（500）；后一种情况下通配会让这条规则先于 `#kkk设置推送机器人` 命中，把那条命令整个遮掉。
 * 值部分收 `.*`（含空）而不是分类型写死，这样 `#kkk设置抖音推送` 也能进 handler，
 * 回一句「可选 开启 / 关闭」而不是整条命令没反应。
 */
export const SETTING_COMMAND_REGEX = new RegExp(`^#kkk设置\\s*(${ITEM_NAME_PATTERN})\\s*(.*)$`, 'i')

/**
 * `#kkk设置<认不出的项>` 的兜底正则，回一句「找不到这个设置项」而不是静默。
 *
 * 与 ConfigSetting、`push.changeBotID`、`cookie.setCookie`、`admin.index_Settings` 结构互斥，不靠派发次序：
 * 三个前瞻依次排除项名、推送机器人、四条 ck，`\s*\S` 排除只有 `#kkk设置` 或只跟空白的情况。
 * 次序随 `defaulttool` 翻转（见 {@link SETTING_COMMAND_REGEX}），靠次序的话总有一种配置会遮掉别人。
 */
export const SETTING_FALLBACK_REGEX = new RegExp(
  `^#kkk设置(?!\\s*(?:${ITEM_NAME_PATTERN}))(?!\\s*推送机器人)(?!\\s*(?:抖音|[Bb]站|快手|小红书)ck$)\\s*\\S.*$`,
  'i'
)

/** 开关项的两个合法值；用 Map 是为了让 `__proto__`、`toString` 这类原型链上的键查不到 */
const SWITCH_WORDS: ReadonlyMap<string, boolean> = new Map([['开启', true], ['关闭', false]])

/**
 * 整数项允许带单位后缀（`50MB`、`30秒`），后缀只能是这一项自己的单位（大小写不敏感）。
 *
 * 后缀不参与换算，所以别的单位一律拒收：`2GB` 按 MB 存成 2、`3分钟` 按秒存成 3，都是另一个值。
 * 条数、端口、MB、毫秒只收整数，小数落到抖音 / B站的评论端点上是 `PARAM_INVALID`。
 */
const NUMBER_VALUE_REGEX = /^(-?\d+)\s*([^\s\d]*)$/
const DECIMAL_VALUE_REGEX = /^(-?\d+(?:\.\d+)?)$/

/** 比 {@link NUMBER_VALUE_REGEX} 多收小数，只用来认出 `1.5G` 这种「数字 + 别的单位」，不参与取值 */
const UNIT_SUFFIX_REGEX = /^-?\d+(?:\.\d+)?\s*([^\s\d.]+)$/

const numberText = (item: SettingItem, value: number): string =>
  item.valueFormat === 'decimal' && value > 0 && value < 1e-6
    ? value.toLocaleString('en-US', { maximumSignificantDigits: 21 })
    : String(value)

/**
 * 候选项的归一化比较键：去掉空白并转小写。
 *
 * 用户不会连「1080P 高清」中间那个空格一起敲，所以 `1080p高清` 也要能对上。
 *
 * @param text 候选项标签或用户输入
 * @returns 比较用的键
 */
const normalizeChoice = (text: string): string => text.replace(/\s+/g, '').toLowerCase()

/**
 * 在候选项里找用户给的值。
 *
 * 三级优先：标签全等 → 落盘值全等 → 标签首段（`1080P 高清` 的 `1080P`）唯一命中。
 * 首段要求唯一是为了躲开 B站 画质表里 `1080P 高清` / `1080P+ 高码率` / `1080P60 高帧率`
 * 这种同前缀档位 —— 不唯一就按没对上处理，让用户看到完整候选表自己挑。
 *
 * @param options 候选项
 * @param input 用户敲的值
 * @returns 命中的候选项，没有则 undefined
 */
const matchOption = (options: readonly GuobaSchemaOption[], input: string): GuobaSchemaOption | undefined => {
  const needle = normalizeChoice(input)
  const byLabel = options.find(option => normalizeChoice(option.label) === needle)
  if (byLabel) return byLabel
  const byValue = options.find(option => normalizeChoice(String(option.value)) === needle)
  if (byValue) return byValue
  const byHead = options.filter(option => normalizeChoice(option.label.split(/\s+/)[0] ?? '') === needle)
  return byHead.length === 1 ? byHead[0] : undefined
}

/** 候选项列表的展示文本，总览图与提示文案共用 */
const optionLabels = (options: readonly GuobaSchemaOption[]): string => options.map(option => option.label).join(' / ')

/**
 * 数值项的合法区间文本。
 *
 * @param item 数值型可设置项
 * @returns 形如 `5-4096 MB` 的区间文本；上下界都没配时只给单位
 */
const rangeText = (item: SettingItem): string => {
  const unit = item.unit ? ` ${item.unit}` : ''
  if (item.min !== undefined && item.max !== undefined) return `${item.min}-${item.max}${unit}`
  if (item.min !== undefined) return `≥${item.min}${unit}`
  if (item.max !== undefined) return `≤${item.max}${unit}`
  return unit.trim()
}

/**
 * 解析一条 `#kkk设置<项><值>` 命令。
 *
 * @param message 事件原文（`e.msg`）
 * @returns 解析结果；整条命令都不匹配时返回 undefined
 */
export const parseSettingCommand = (message: string): SettingCommand | undefined => {
  const matched = SETTING_COMMAND_REGEX.exec(message)
  if (!matched) return undefined

  // 小写 b 也放行（用户常敲 `b站`）：靠正则的 i 标志与 findSettingItem 的小写比较
  const name = (matched[1] ?? '').trim()
  const raw = (matched[2] ?? '').trim()
  // 正则的项名分支与 findSettingItem 取自同一份 matchNames，命中了就一定找得到；这一行只为收窄类型
  const item = findSettingItem(name)
  if (!item) return undefined

  if (item.kind === 'switch') {
    const value = SWITCH_WORDS.get(raw)
    if (value === undefined) return { status: 'invalid', item, hint: `「${item.name}」只能设为 开启 / 关闭` }
    return { status: 'ok', item, value, display: raw }
  }

  if (item.kind === 'number') {
    // 中文输入法常给出全角 `％` 与全角数字，NFKC 把它们折回半角；只动数值项，开关与单选照旧逐字比
    const normalized = raw.normalize('NFKC')
    const parsed = (item.valueFormat === 'decimal' ? DECIMAL_VALUE_REGEX : NUMBER_VALUE_REGEX).exec(normalized)
    const suffix = parsed?.[2] ?? ''
    const unitOk = suffix === '' || suffix.toLowerCase() === item.unit?.toLowerCase()
    const value = parsed && unitOk ? Number(parsed[1]) : Number.NaN
    if (!Number.isFinite(value)) {
      if (item.valueFormat === 'decimal') {
        return { status: 'invalid', item, hint: `「${item.name}」要填 ${item.min}–${item.max} 的数字，不带单位` }
      }
      // 大小类常有人按 GB 填：`2GB` 的 2 本身就是整数，回「要填整数」答非所问，所以单独点明单位
      const foreignUnit = UNIT_SUFFIX_REGEX.exec(normalized)?.[1]
      if (item.unit === 'MB' && foreignUnit !== undefined && foreignUnit.toLowerCase() !== 'mb') {
        return { status: 'invalid', item, hint: `「${item.name}」单位是 MB，只填数字` }
      }
      return { status: 'invalid', item, hint: `「${item.name}」要填整数，范围 ${rangeText(item)}` }
    }
    // 边界附近的十进制文本可能被 Number 舍入为 1 或 -0，仍要按用户输入的范围判定。
    const roundedOutside = item.valueFormat === 'decimal' && (
      (value === 1 && /^0*1\.\d*[1-9]/.test(normalized)) ||
      (value === 0 && normalized.startsWith('-') && /[1-9]/.test(normalized))
    )
    if (roundedOutside || (item.min !== undefined && value < item.min) || (item.max !== undefined && value > item.max)) {
      return { status: 'invalid', item, hint: `「${item.name}」超出范围，可填 ${rangeText(item)}` }
    }
    return { status: 'ok', item, value, display: `${numberText(item, value)}${item.unit ?? ''}` }
  }

  const options = item.options ?? []
  const option = matchOption(options, raw)
  if (!option) {
    return { status: 'invalid', item, hint: `「${item.name}」可选：${optionLabels(options)}` }
  }
  return { status: 'ok', item, value: option.value, display: option.label }
}

/**
 * 读一条可设置项的当前值。
 *
 * 同义键里新键缺失时退到旧键，口径与运行时读配置的那些 `??` 链一致；
 * 否则用户把新键删了，图上会显示「未设置」而解析侧照旧按旧键工作。
 *
 * @param item 可设置项
 * @param read 读 yaml 的函数
 * @returns 当前值，全都缺失时为 undefined
 */
const currentValue = (item: SettingItem, read: ConfigReader): unknown => {
  const source = read(item.file)
  for (const key of [item.key, ...item.mirrorKeys]) {
    const value = readPath(source, key.split('.'))
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

/**
 * 把一条可设置项排成总览图上的一行。
 *
 * @param item 可设置项
 * @param read 读 yaml 的函数
 * @param changed 是否是本次刚改的那一项
 * @returns 这一行的展示数据
 */
const buildRow = (item: SettingItem, read: ConfigReader, changed: boolean): SettingRowData => {
  const isAuthorMode = item.file === 'app' && item.key === 'forwardAuthorMode'
  const source = isAuthorMode ? read('app') : undefined
  const app = isRecord(source) ? source : undefined
  const value = isAuthorMode ? resolveForwardAuthorMode(app) : currentValue(item, read)
  const base = {
    name: item.name,
    kind: item.kind,
    description: item.description,
    icon: item.icon,
    // 展开进来的键不受多余属性检查，satisfies 让模板契约改名时这里也报错
    ...(item.needsRestart ? { needsRestart: true } satisfies Partial<SettingRowData> : {}),
    ...(changed ? { changed: true } satisfies Partial<SettingRowData> : {})
  }

  if (item.kind === 'switch') return { ...base, command: `#kkk设置${item.name} ${value === true ? '关闭' : '开启'}`, on: value === true }
  if (item.kind === 'number') {
    // 当前值在范围内就拿它当示例，否则退到下界：示例必须照着发就能过 parseSettingCommand 的范围校验
    const inRange = typeof value === 'number' && (item.valueFormat === 'decimal' ? Number.isFinite(value) : Number.isInteger(value)) &&
      (item.min === undefined || value >= item.min) && (item.max === undefined || value <= item.max)
    const currentText = typeof value === 'number' ? numberText(item, value) : undefined
    return {
      ...base,
      command: `#kkk设置${item.name} ${inRange ? currentText : item.min ?? 0}`,
      value: currentText === undefined ? '未设置' : `${currentText}${item.unit ?? ''}`,
      range: rangeText(item)
    }
  }

  const options = item.options ?? []
  const selected = item.valueFormat === 'permission' && value === 'owner' ? 'group.owner' : value
  const active = options.find(option => option.value === selected)
  const sample = options.find(option => option !== active && (!isAuthorMode || option.value !== 'custom')) ?? options[0]
  if (isAuthorMode && value === 'custom' && 'error' in validateCustomForwardAuthor(app)) {
    base.description = `设置为自定义，本次发送用 Q群管家。${item.description}`
  }
  return {
    ...base,
    command: `#kkk设置${item.name} ${sample?.label ?? ''}`.trimEnd(),
    options: options.map(option => ({ label: option.label, active: option === active })),
    // 候选表变了（或用户手改 yaml 填了别的）时整行会一个高亮都没有，不点明的话看不出是坏的还是没设
    ...(active || value === undefined ? {} : { unknownValue: String(value) } satisfies Partial<SettingRowData>)
  }
}

/**
 * 构造 `other/settings` 的渲染 payload。
 *
 * 刻意不写返回类型：靠推断让 `Render('other/settings', …)` 的调用点真拿模板契约校验。
 *
 * @param read 读 yaml 的函数
 * @param changed 本次刚改的那一项，不带表示只是看总览
 * @returns 模板 payload
 */
export const buildSettingsPayload = (read: ConfigReader, changed?: { item: SettingItem, display: string }) => ({
  total: SETTING_ITEMS.length,
  changed: changed ? { name: changed.item.name, display: changed.display, needsRestart: changed.item.needsRestart } : undefined,
  groups: SETTING_GROUPS.map(group => ({
    title: group.title,
    ...(group.note ? { note: group.note } : {}),
    items: group.items.map(item => buildRow(item, read, item === changed?.item))
  }))
})
