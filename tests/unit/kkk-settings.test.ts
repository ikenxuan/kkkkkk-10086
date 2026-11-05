/**
 * `#kkk设置` 的清单、命令解析、遮挡与 payload。
 *
 * 遮挡那段读的是 app 契约基线（`tests/fixtures/baseline/app-contract.json`）里的真实
 * `rule[]`，而不是在这里另抄一份正则：抄的那份不会跟着别的 app 改命令而变红。
 * 宿主按 priority 升序逐条 `reg.test()`、首个命中且权限通过就停，所以判据是
 * 「每条样例命令在全部规则里恰好命中它该去的那一条」—— 恰好一条就和排序无关。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import YAML from 'yaml'

import { SETTING_ICONS } from '../../ktr/template/other/settings/components/settings'
import type { SettingsData } from '../../ktr/template/other/settings/components/types'
import * as guobaSchemas from '../../src/module/guoba/schemas/index'
import { findSettingItem, SETTING_GROUPS, SETTING_ITEMS, UNRESOLVED_SETTING_FIELDS } from '../../src/module/settings/catalog'
import type { SettingFile } from '../../src/module/settings/catalog'
import { buildSettingsPayload, parseSettingCommand, SETTING_COMMAND_REGEX, SETTING_FALLBACK_REGEX } from '../../src/module/settings/command'
import type { ConfigReader } from '../../src/module/settings/command'
import type { PluginConfigMap } from '../../src/types/config'
import { isSourceFile, readWorkingSources } from '../helpers/source-files'

const readRepoFile = (path: string): string => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8')

/** 一组同义键：项名、文件、新键、旧键；两个键名都按该文件的配置类型收窄 */
type MirrorGroup = {
  [F in SettingFile]: [string, F, keyof PluginConfigMap[F] & string, keyof PluginConfigMap[F] & string]
}[SettingFile]

/**
 * 同义键期望表。
 *
 * 表里拼错键名是 `pnpm typecheck:test` 红（键不在 `src/types/config/` 里），
 * 清单里拼错是下面的 toEqual 红；两头都钉住，运行时才不会往 yaml 里写一个垃圾键。
 */
const MIRROR_GROUPS: MirrorGroup[] = [
  ['视频解析工具总开关', 'app', 'videoTool', 'videotool'],
  ['抖音解析开关', 'douyin', 'switch', 'douyintool'],
  ['抖音评论数量', 'douyin', 'numcomment', 'numcomments'],
  ['B站解析开关', 'bilibili', 'switch', 'bilibilitool'],
  ['B站评论数量', 'bilibili', 'numcomment', 'bilibilinumcomments'],
  ['快手解析开关', 'kuaishou', 'switch', 'kuaishoutool'],
  ['快手评论数量', 'kuaishou', 'numcomment', 'kuaishounumcomments']
]

describe('可设置项清单', () => {
  it('每条登记都对上了锅巴 schema', () => {
    expect(UNRESOLVED_SETTING_FIELDS).toEqual([])
    expect(SETTING_ITEMS.length).toBe(63)
  })

  it('名字与别名大小写不敏感地互不重复', () => {
    const names = SETTING_ITEMS.flatMap(item => item.matchNames).map(name => name.toLowerCase())
    expect(new Set(names).size).toBe(names.length)
  })

  it('数值项都有上下界，单选项都有候选', () => {
    for (const item of SETTING_ITEMS) {
      if (item.kind === 'number') {
        expect(item.min, item.name).toBeTypeOf('number')
        expect(item.max, item.name).toBeTypeOf('number')
      }
      if (item.kind === 'choice') expect(item.options?.length, item.name).toBeGreaterThan(1)
    }
  })

  it('不放出密钥与非标量配置', () => {
    const files = new Set<string>(SETTING_ITEMS.map(item => item.file))
    expect(files.has('cookies')).toBe(false)
    expect(SETTING_ITEMS.some(item => /AuthKey|cron|push\.list/i.test(item.key))).toBe(false)
  })

  it('带同义旧键的项正好是期望表里这几组，一组不多一组不少', () => {
    const mirrored = SETTING_ITEMS.filter(item => item.mirrorKeys.length > 0).map(item => [item.name, item.file, item.key, ...item.mirrorKeys])
    expect(mirrored).toEqual(MIRROR_GROUPS)
  })

  it.each(MIRROR_GROUPS)('%s：%s.yaml 的 %s 与旧键 %s 在默认配置里都有', (_name, file, key, mirror) => {
    const defaults = YAML.parse(readRepoFile(`config/default_config/${file}.yaml`)) as Record<string, unknown>
    expect(Object.hasOwn(defaults, key), key).toBe(true)
    expect(Object.hasOwn(defaults, mirror), mirror).toBe(true)
  })

  it('分组顺序跟着 yaml 文件走', () => {
    expect(SETTING_GROUPS.map(group => group.file)).toEqual(['app', 'douyin', 'bilibili', 'kuaishou', 'xiaohongshu', 'upload', 'request'])
  })
})

describe('命令解析：合法值', () => {
  it.each([
    ['#kkk设置抖音推送开启', '抖音推送', true, '开启'],
    ['#kkk设置B站推送关闭', 'B站推送', false, '关闭'],
    ['#kkk设置b站推送开启', 'B站推送', true, '开启'],
    ['#kkk设置抖音推送开关开启', '抖音推送', true, '开启'],
    ['#kkk设置 抖音推送 开启', '抖音推送', true, '开启'],
    ['#kkk设置渲染精度120', '渲染精度', 120, '120%'],
    ['#kkk设置渲染精度 120%', '渲染精度', 120, '120%'],
    // 全角 `％` 与全角数字经 NFKC 折回半角
    ['#kkk设置渲染精度 120％', '渲染精度', 120, '120%'],
    ['#kkk设置渲染精度１２０', '渲染精度', 120, '120%'],
    ['#kkk设置渲染精度 １２０％', '渲染精度', 120, '120%'],
    ['#kkk设置视频拦截阈值1536MB', '视频拦截阈值', 1536, '1536MB'],
    // 全角单位字母同样经 NFKC 折回半角，与本项单位对得上
    ['#kkk设置抖音推送大小５０ＭＢ', '抖音推送大小', 50, '50MB'],
    ['#kkk设置渲染等待时间30秒', '渲染等待时间', 30, '30秒'],
    ['#kkk设置优先级800', '自定义优先级', 800, '800'],
    ['#kkk设置抖音推送大小50', '抖音推送大小', 50, '50MB'],
    ['#kkk设置渲染主题深色', '渲染主题', 2, '深色'],
    ['#kkk设置渲染主题2', '渲染主题', 2, '深色'],
    ['#kkk设置B站画质偏好1080P60高帧率', 'B站画质偏好', 116, '1080P60 高帧率'],
    ['#kkk设置B站画质偏好4K', 'B站画质偏好', 120, '4K 超清'],
    // 首段 `1080P` 唯一：`1080P+` / `1080P60` 的首段不是它
    ['#kkk设置B站画质偏好1080P', 'B站画质偏好', 80, '1080P 高清'],
    ['#kkk设置抖音画质偏好1080p', '抖音画质偏好', '1080p', '1080P'],
    ['#kkk设置视频发送方式base64', '视频发送方式', 'base64', 'Base64']
  ])('%s → %s = %s', (message, name, value, display) => {
    expect(parseSettingCommand(message)).toMatchObject({ status: 'ok', item: { name }, value, display })
  })
})

describe('命令解析：非法值只给提示', () => {
  it.each([
    ['#kkk设置渲染精度9999', '「渲染精度」超出范围，可填 50-200 %'],
    ['#kkk设置渲染精度10', '「渲染精度」超出范围，可填 50-200 %'],
    ['#kkk设置API服务端口0', '「API服务端口」超出范围，可填 1-65535'],
    // 全角负号 `－` 经 NFKC 折成 `-`，之后照样过范围校验
    ['#kkk设置渲染等待时间－1', '「渲染等待时间」超出范围，可填 0-300 秒'],
    ['#kkk设置渲染精度abc', '「渲染精度」要填整数，范围 50-200 %'],
    ['#kkk设置渲染精度1.5', '「渲染精度」要填整数，范围 50-200 %'],
    ['#kkk设置渲染精度', '「渲染精度」要填整数，范围 50-200 %'],
    ['#kkk设置抖音推送打开', '「抖音推送」只能设为 开启 / 关闭'],
    ['#kkk设置抖音推送', '「抖音推送」只能设为 开启 / 关闭'],
    ['#kkk设置渲染主题开启', '「渲染主题」可选：根据时间自动切换 / 浅色 / 深色 / 智能场景（根据封面）'],
    // NFKC 只给数值项：单选项的全角数字不折成落盘值 2
    ['#kkk设置渲染主题２', '「渲染主题」可选：根据时间自动切换 / 浅色 / 深色 / 智能场景（根据封面）'],
    ['#kkk设置B站画质偏好2K', '「B站画质偏好」可选：自动根据大小选择 / 240P 极速 / 360P 流畅 / 480P 清晰 / 720P 高清 / 720P60 高帧率 / 1080P 高清 / 1080P+ 高码率 / 1080P60 高帧率 / 4K 超清 / 8K 超高清']
  ])('%s', (message, hint) => {
    expect(parseSettingCommand(message)).toMatchObject({ status: 'invalid', hint })
  })

  // 原型链上的键：用 `in` 判会被当成合法开关值，`__proto__` 写成 `{}`、其余写成函数
  it.each(['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'])('开关值 %s', word => {
    expect(parseSettingCommand(`#kkk设置抖音推送${word}`)).toMatchObject({ status: 'invalid', hint: '「抖音推送」只能设为 开启 / 关闭' })
    expect(parseSettingCommand(`#kkk设置视频解析工具总开关 ${word}`)).toMatchObject({ status: 'invalid', hint: '「视频解析工具总开关」只能设为 开启 / 关闭' })
  })

  // 大小类（单位 MB）带了别的单位：单独点明单位，不回「要填整数」
  it.each([
    ['#kkk设置视频拦截阈值2GB', '「视频拦截阈值」单位是 MB，只填数字'],
    ['#kkk设置视频拦截阈值2ＧＢ', '「视频拦截阈值」单位是 MB，只填数字'],
    ['#kkk设置视频拦截阈值 10 GB', '「视频拦截阈值」单位是 MB，只填数字'],
    ['#kkk设置视频拦截阈值1.5G', '「视频拦截阈值」单位是 MB，只填数字'],
    ['#kkk设置抖音推送大小2048kb', '「抖音推送大小」单位是 MB，只填数字'],
    ['#kkk设置B站自动画质大小500M', '「B站自动画质大小」单位是 MB，只填数字']
  ])('MB 项带别的单位 %s', (message, hint) => {
    expect(parseSettingCommand(message)).toMatchObject({ status: 'invalid', hint })
  })

  // 单位对了但不是整数、或数字后面接着别的东西，仍回原来那句
  it.each([
    ['#kkk设置视频拦截阈值1.5MB', '「视频拦截阈值」要填整数，范围 5-114514 MB'],
    ['#kkk设置视频拦截阈值2GB3', '「视频拦截阈值」要填整数，范围 5-114514 MB'],
    ['#kkk设置视频拦截阈值GB', '「视频拦截阈值」要填整数，范围 5-114514 MB']
  ])('MB 项其余非法值 %s', (message, hint) => {
    expect(parseSettingCommand(message)).toMatchObject({ status: 'invalid', hint })
  })

  // 后缀不参与换算，单位不对就是另一个值；非 MB 项的提示不变
  it.each([
    ['#kkk设置渲染等待时间3分钟', '「渲染等待时间」要填整数，范围 0-300 秒'],
    ['#kkk设置请求超时时间10000s', '「请求超时时间」要填整数，范围 5000-9999999 ms'],
    ['#kkk设置渲染精度120px', '「渲染精度」要填整数，范围 50-200 %'],
    ['#kkk设置抖音评论数量8个', '「抖音评论数量」要填整数，范围 0-9999 条'],
    ['#kkk设置解析并发数3线程', '「解析并发数」要填整数，范围 1-16 路'],
    // 没有单位的项只收纯数字
    ['#kkk设置优先级800个', '「自定义优先级」要填整数，范围 0-114514'],
    ['#kkk设置API服务端口4740号', '「API服务端口」要填整数，范围 1-65535']
  ])('单位不对 %s', (message, hint) => {
    expect(parseSettingCommand(message)).toMatchObject({ status: 'invalid', hint })
  })
})

describe('命令解析：单位后缀', () => {
  it('每个数值项不带单位、带本项单位（含大小写变体）都能解析成同一个值', () => {
    for (const item of SETTING_ITEMS.filter(entry => entry.kind === 'number')) {
      const sample = item.min ?? 0
      const forms = ['', ...item.unit ? [item.unit, item.unit.toLowerCase(), ` ${item.unit.toUpperCase()}`] : []]
      for (const suffix of forms) {
        expect(parseSettingCommand(`#kkk设置${item.name}${sample}${suffix}`), `${item.name}${suffix}`).toMatchObject({ status: 'ok', value: sample })
      }
    }
  })
})

describe('命令解析：不归这条规则', () => {
  it.each([
    '#kkk设置',
    '#kkk设置推送机器人 123456',
    '#kkk设置抖音ck',
    '#kkk设置B站ck',
    '#kkk设置快手ck',
    '#kkk设置小红书ck',
    '#设置抖音推送 123',
    '#kkk设置不存在的项开启',
    // 旧名不留别名：可选项不止深色一种
    '#kkk设置深色主题深色',
    'kkk设置抖音推送开启',
    '#kkk 设置抖音推送开启'
  ])('%s', message => {
    expect(SETTING_COMMAND_REGEX.test(message)).toBe(false)
    expect(parseSettingCommand(message)).toBeUndefined()
  })
})

/** 契约基线里的一条规则 */
interface BaselineRule {
  reg: string
  regType: string
  fnc: string
}

const baseline = JSON.parse(readRepoFile('tests/fixtures/baseline/app-contract.json')) as Record<string, { rule: BaselineRule[] }>

/** `String(regex)` 的逆运算；字符串型 reg 宿主按 `new RegExp(reg)` 处理 */
const reviveRegex = (rule: BaselineRule): RegExp => {
  if (rule.regType !== 'RegExp') return new RegExp(rule.reg)
  const end = rule.reg.lastIndexOf('/')
  return new RegExp(rule.reg.slice(1, end), rule.reg.slice(end + 1))
}

const allRules = Object.entries(baseline).flatMap(([app, contract]) =>
  contract.rule.map(rule => ({ id: `${app}.${rule.fnc}`, reg: reviveRegex(rule) })))

const matchedRules = (message: string): string[] => allRules.filter(rule => rule.reg.test(message)).map(rule => rule.id)

describe('遮挡检查（按契约基线里的全部 rule[]）', () => {
  it('基线里的 ConfigSetting 就是当前源码的正则', () => {
    const setting = allRules.find(rule => rule.id === 'admin.ConfigSetting')
    expect(setting?.reg.source).toBe(SETTING_COMMAND_REGEX.source)
  })

  it.each([
    ['#kkk设置推送机器人 123456', 'push.changeBotID'],
    ['#kkk设置推送机器人123456', 'push.changeBotID'],
    ['#kkk设置抖音ck', 'cookie.setCookie'],
    ['#kkk设置B站ck', 'cookie.setCookie'],
    ['#kkk设置 b站ck', 'cookie.setCookie'],
    ['#kkk设置快手ck', 'cookie.setCookie'],
    ['#kkk设置小红书ck', 'cookie.setCookie'],
    ['#设置抖音推送 123456', 'push.setdyPush'],
    ['#设置B站推送 UID:123', 'push.setbiliPush'],
    ['#kkk设置', 'admin.index_Settings'],
    ['#kkk设置不存在的项 开启', 'admin.settingNotFound'],
    ['#kkk设置深色主题深色', 'admin.settingNotFound']
  ])('%s 只去 %s', (message, target) => {
    expect(matchedRules(message)).toEqual([target])
  })

  it('每个可设置项（含别名）的样例命令只去 ConfigSetting', () => {
    for (const item of SETTING_ITEMS) {
      const sample = item.kind === 'switch' ? '开启' : item.kind === 'number' ? String(item.min ?? 0) : item.options?.[0]?.label ?? ''
      for (const name of item.matchNames) {
        expect(matchedRules(`#kkk设置${name}${sample}`), name).toEqual(['admin.ConfigSetting'])
      }
    }
  })

  it('每个项名样例都不中设置兜底', () => {
    for (const item of SETTING_ITEMS) {
      const sample = item.kind === 'switch' ? '开启' : item.kind === 'number' ? String(item.min ?? 0) : item.options?.[0]?.label ?? ''
      for (const name of item.matchNames) {
        expect(SETTING_FALLBACK_REGEX.test(`#kkk设置${name}${sample}`), name).toBe(false)
        expect(SETTING_FALLBACK_REGEX.test(`#kkk设置 ${name}`), name).toBe(false)
      }
    }
  })

  it('推送提示文案里的命令照着发能生效', () => {
    const hints = [
      ...readRepoFile('src/module/platform/douyin/push/push.ts').matchAll(/「(#kkk设置[^」]+)」/g),
      ...readRepoFile('src/module/platform/bilibili/push/push.ts').matchAll(/「(#kkk设置[^」]+)」/g)
    ].map(match => match[1] ?? '')
    expect(hints).toEqual(['#kkk设置抖音推送开启', '#kkk设置B站推送开启'])
    for (const hint of hints) {
      expect(matchedRules(hint), hint).toEqual(['admin.ConfigSetting'])
      expect(parseSettingCommand(hint), hint).toMatchObject({ status: 'ok', value: true })
    }
    expect(parseSettingCommand('#kkk设置抖音推送开启')).toMatchObject({ item: { file: 'douyin', key: 'push.switch' } })
    expect(parseSettingCommand('#kkk设置B站推送开启')).toMatchObject({ item: { file: 'bilibili', key: 'push.switch' } })
  })
})

/** 只填几个键的配置替身：新键缺失时要退到旧键，单选落盘值不在候选里时要点明 */
const fakeConfig: Record<string, unknown> = {
  app: { videotool: false, renderScale: 100, Theme: 9, priority: 800 },
  douyin: { switch: true, numcomments: 7, push: { switch: false } },
  bilibili: { videoQuality: 116 },
  kuaishou: {},
  xiaohongshu: {},
  upload: {},
  request: {}
}
const read: ConfigReader = file => fakeConfig[file]

/** 按名字在 payload 里找一行 */
const rowOf = (payload: SettingsData, name: string) =>
  payload.groups.flatMap(group => group.items).find(item => item.name === name)

describe('总览 payload', () => {
  it('满足模板契约，组与项的数量跟清单一致', () => {
    const payload: SettingsData = buildSettingsPayload(read)
    expect(payload.total).toBe(SETTING_ITEMS.length)
    expect(payload.changed).toBeUndefined()
    expect(payload.groups.map(group => group.title)).toEqual(SETTING_GROUPS.map(group => group.title))
    expect(payload.groups.flatMap(group => group.items)).toHaveLength(SETTING_ITEMS.length)
  })

  it('各控件的当前值与展示形态', () => {
    const payload: SettingsData = buildSettingsPayload(read)
    expect(rowOf(payload, '渲染精度')).toEqual({
      name: '渲染精度',
      kind: 'number',
      description: findSettingItem('渲染精度')?.description,
      icon: 'scale',
      command: '#kkk设置渲染精度 100',
      value: '100%',
      range: '50-200 %'
    })
    expect(rowOf(payload, '视频解析工具总开关')).toEqual({
      name: '视频解析工具总开关',
      kind: 'switch',
      description: findSettingItem('视频解析工具总开关')?.description,
      icon: 'power',
      command: '#kkk设置视频解析工具总开关 开启',
      on: false
    })
    expect(rowOf(payload, '默认解析')).toMatchObject({ kind: 'switch', on: false })
    expect(rowOf(payload, '放出API服务')).toMatchObject({ kind: 'switch', on: false, needsRestart: true })
    expect(rowOf(payload, '抖音解析开关')).toMatchObject({ kind: 'switch', on: true })
    expect(rowOf(payload, '抖音评论数量')).toMatchObject({ value: '7条' })
    expect(rowOf(payload, '抖音推送')).toMatchObject({ on: false })
    expect(rowOf(payload, '请求超时时间')).toMatchObject({ value: '未设置', range: '5000-9999999 ms' })
    expect(rowOf(payload, 'B站画质偏好')?.options?.filter(option => option.active)).toEqual([{ label: '1080P60 高帧率', active: true }])
  })

  it('单选落盘值不在候选表里时一个都不高亮并给出原值', () => {
    const theme = rowOf(buildSettingsPayload(read), '渲染主题')
    expect(theme?.options?.some(option => option.active)).toBe(false)
    expect(theme?.unknownValue).toBe('9')
  })

  it('刚改的那一项高亮且只高亮一项', () => {
    const command = parseSettingCommand('#kkk设置抖音推送开启')
    if (command?.status !== 'ok') throw new Error('样例命令应当解析成功')
    const payload: SettingsData = buildSettingsPayload(read, { item: command.item, display: command.display })
    expect(payload.changed).toEqual({ name: '抖音推送', display: '开启', needsRestart: false })
    expect(payload.groups.flatMap(group => group.items).filter(item => item.changed).map(item => item.name)).toEqual(['抖音推送'])
  })

  it('序列化后没有 undefined / NaN / [object Object]', () => {
    const text = JSON.stringify(buildSettingsPayload(read))
    expect(text).not.toMatch(/undefined|NaN|\[object Object\]/)
  })
})

/** 把每一项都填成同一个值的配置替身，用来逼出示例命令的各条分支 */
const uniformConfig = (pick: (item: (typeof SETTING_ITEMS)[number]) => unknown): ConfigReader => {
  const files: Record<string, Record<string, unknown>> = {}
  for (const item of SETTING_ITEMS) {
    const parts = item.key.split('.')
    let node = (files[item.file] ??= {})
    for (const part of parts.slice(0, -1)) node = (node[part] ??= {}) as Record<string, unknown>
    node[parts.at(-1) ?? ''] = pick(item)
  }
  return file => files[file] ?? {}
}

describe('行说明、图标与示例命令', () => {
  it('每一项都有说明，两行以内放得下（约 46 字）', () => {
    for (const item of SETTING_ITEMS) {
      expect(item.description.length, item.name).toBeGreaterThan(0)
      expect(item.description.length, item.name).toBeLessThanOrEqual(46)
    }
  })

  it('每个图标键在模板里都有对应的图标', () => {
    const missing = SETTING_ITEMS.filter(item => !(item.icon in SETTING_ICONS)).map(item => `${item.name}:${item.icon}`)
    expect(missing).toEqual([])
  })

  it.each([
    ['当前值', (item: (typeof SETTING_ITEMS)[number]) =>
      item.kind === 'switch' ? true : item.kind === 'number' ? item.max : item.options?.[0]?.value],
    ['相反值', (item: (typeof SETTING_ITEMS)[number]) =>
      item.kind === 'switch' ? false : item.kind === 'number' ? item.min : item.options?.at(-1)?.value],
    ['越界与缺失', (item: (typeof SETTING_ITEMS)[number]) => item.kind === 'number' ? (item.max ?? 0) + 1 : undefined]
  ])('示例命令照着发都能解析成功、且落在同一项上（配置取%s）', (_label, pick) => {
    const payload: SettingsData = buildSettingsPayload(uniformConfig(pick))
    const rows = payload.groups.flatMap(group => group.items)
    expect(rows).toHaveLength(SETTING_ITEMS.length)
    for (const row of rows) {
      const parsed = parseSettingCommand(row.command)
      expect(parsed, row.command).toMatchObject({ status: 'ok', item: { name: row.name } })
      expect(matchedRules(row.command), row.command).toEqual(['admin.ConfigSetting'])
    }
  })

  it('开关的示例命令给的是相反的那个值', () => {
    const on = buildSettingsPayload(uniformConfig(item => item.kind === 'switch' ? true : undefined))
    expect(rowOf(on, '抖音推送')?.command).toBe('#kkk设置抖音推送 关闭')
    const off = buildSettingsPayload(uniformConfig(item => item.kind === 'switch' ? false : undefined))
    expect(rowOf(off, '抖音推送')?.command).toBe('#kkk设置抖音推送 开启')
  })
})

/** 要重启 Bot 才生效的项。手写成表、不取自被测清单：清单与各处文案都拿它对 */
const RESTART_KEYS = ['app.APIServer', 'app.APIServerPort']

/** 降级日志所在文件。只读源码文本：它经 host-reload → master-message 静态引到 runtime/config，import 了整个文件收集失败 */
const DEGRADE_LOG_FILE = 'src/module/utils/config/Config.ts'
/** 运行诊断卡里坏配置那一段所在文件 */
const RUNTIME_CARD_FILE = 'ktr/template/other/runtime/components/runtime.tsx'

/** 可设置项的全部名字（含别名，小写）对到字段路径，长名在前 */
const NAME_TO_FIELD = SETTING_ITEMS
  .flatMap(item => item.matchNames.map(name => [name.toLowerCase(), `${item.file}.${item.key}`] as const))
  .sort(([a], [b]) => b.length - a.length)

/**
 * 一段文字点名了哪些可设置项。
 *
 * 名字从长到短认，认到就挖掉：「抖音推送日志」不会再顺带算成「抖音推送」。
 *
 * @param text 要查的文字
 * @returns 被点名项的字段路径，已排序
 */
const namedFields = (text: string): string[] => {
  let rest = text.toLowerCase()
  const fields = new Set<string>()
  for (const [name, field] of NAME_TO_FIELD) {
    if (!rest.includes(name)) continue
    fields.add(field)
    rest = rest.replaceAll(name, '|')
  }
  return [...fields].sort()
}

/** JSX 文本照编译器的规则取值：逐行去掉首尾空白、丢掉空行，再以单个空格相连 */
const jsxTextOf = (node: ts.JsxText): string => node.text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join(' ')

/** 源码里的一段文字：字符串、模板片段或 JSX 文本 */
interface TextNode {
  node: ts.Node
  text: string
  line: number
}

/**
 * 取出源码里的每一段文字。
 *
 * 走 parser 不走正则：注释里写了同样的字不算数，引号、反引号也带不偏边界。
 *
 * @param file 仓库相对路径，`.tsx` 按 TSX 解析
 * @param code 源码，不给就从工作树读
 * @returns 每段的节点、取值与所在行
 */
const textNodes = (file: string, code = readRepoFile(file)): TextNode[] => {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const found: TextNode[] = []
  const visit = (node: ts.Node): void => {
    const text = ts.isJsxText(node) ? jsxTextOf(node) : ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node) ? node.text : undefined
    if (text !== undefined) found.push({ node, text, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 })
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/**
 * 把 `+` 拼起来的整段字符串接回来，模板插值处留 `${}`。
 *
 * @param node 拼接里的任意一段
 * @returns 整段文字；不在拼接里就是这一段自己
 */
const joinedText = (node: ts.Node): string => {
  const isPlus = (current: ts.Node): current is ts.BinaryExpression =>
    ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.PlusToken
  let root = node
  while (isPlus(root.parent) || ts.isTemplateSpan(root.parent) || ts.isTemplateExpression(root.parent)) root = root.parent
  const pieces: string[] = []
  const collect = (current: ts.Node): void => {
    if (isPlus(current)) {
      collect(current.left)
      collect(current.right)
    } else if (ts.isTemplateExpression(current)) {
      pieces.push(current.head.text, ...current.templateSpans.flatMap(span => ['${}', span.literal.text]))
    } else if (ts.isJsxText(current)) pieces.push(jsxTextOf(current))
    else pieces.push(ts.isStringLiteralLike(current) ? current.text : '${}')
  }
  collect(root)
  return pieces.join('')
}

/**
 * 文件里唯一讲「仍要重启」的那句，从「改好或删掉」截到句号。
 *
 * @param file 仓库相对路径
 * @returns `object` 是「删掉」与「后」之间的宾语，`rest` 是「后」之后到句号为止
 */
const restartSentence = (file: string): { object: string, rest: string } => {
  const hits = textNodes(file).filter(hit => hit.text.includes('仍要重启'))
  expect(hits.map(hit => hit.line), `${file} 里讲「仍要重启」的文字`).toHaveLength(1)
  const match = /改好或删掉([^后。]*)后([^。]*。)/.exec(joinedText(hits[0].node))
  expect(match, `${file} 里那句要从「改好或删掉…后」写到句号`).not.toBeNull()
  return { object: match?.[1] ?? '', rest: match?.[2] ?? '' }
}

describe('组间说明', () => {
  it('有 note 的组与清单一致，快手、小红书没有可写的就不带', () => {
    const payload: SettingsData = buildSettingsPayload(read)
    const withNote = payload.groups.filter(group => group.note).map(group => group.title)
    expect(withNote).toEqual(['基础配置', '抖音配置', '哔哩哔哩', '上传配置', '请求配置'])
    expect(payload.groups.find(group => group.title === '快手配置')).not.toHaveProperty('note')
  })

  it('要重启的项按显式期望表钉住', () => {
    const restart = SETTING_ITEMS.filter(item => item.needsRestart)
    expect(restart.map(item => `${item.file}.${item.key}`)).toEqual(RESTART_KEYS)
    expect(restart.map(item => item.name)).toEqual(['放出API服务', 'API服务端口'])
  })

  it('降级日志与运行诊断卡点名的「仍要重启」项正是期望表，两句措辞一致', () => {
    const log = restartSentence(DEGRADE_LOG_FILE)
    const card = restartSentence(RUNTIME_CARD_FILE)
    expect(namedFields(log.rest), DEGRADE_LOG_FILE).toEqual([...RESTART_KEYS].sort())
    expect(namedFields(card.rest), RUNTIME_CARD_FILE).toEqual([...RESTART_KEYS].sort())
    expect(card.rest).toBe(log.rest)
    // 日志一次只报一个文件、卡片列的是全部坏文件，宾语只许差这一处
    expect([log.object, card.object]).toEqual(['该文件', ''])
  })

  it('锅巴面板上要重启的项，说明文字都提到重启', () => {
    const schemas = Object.values(guobaSchemas).flat()
    for (const field of RESTART_KEYS) {
      const found = schemas.filter(schema => schema.field === field)
      expect(found, field).toHaveLength(1)
      expect(found[0].bottomHelpMessage, field).toContain('重启')
    }
    // 反向只查 catalog 里的项：upload.ts 里「重启下载」那几条不是 #kkk设置 能改的
    const catalogFields = new Set(SETTING_ITEMS.map(item => `${item.file}.${item.key}`))
    const extra = schemas.filter(schema => catalogFields.has(String(schema.field)) && !RESTART_KEYS.includes(String(schema.field)) && String(schema.bottomHelpMessage ?? '').includes('重启'))
    expect(extra.map(schema => schema.field)).toEqual([])
  })

  it('src 与模板里提到重启的文字，点名的项都在期望表里', () => {
    const named = [
      ...readWorkingSources('src', isSourceFile).sources,
      ...readWorkingSources('ktr/template', file => /\.tsx?$/.test(file)).sources
    ].flatMap(([file, code]) => code.includes('重启')
      ? textNodes(file, code).filter(hit => hit.text.includes('重启')).map(hit => ({ file, line: hit.line, fields: namedFields(hit.text) }))
      : [])
      .filter(hit => hit.fields.length > 0)
    // 对照组：上面钉住的两句必须被扫到，扫描范围或名字表坏了先在这里红
    expect(named.map(hit => hit.file)).toEqual(expect.arrayContaining([DEGRADE_LOG_FILE, RUNTIME_CARD_FILE]))
    expect(named.filter(hit => hit.fields.some(field => !RESTART_KEYS.includes(field)))).toEqual([])
  })

  it.each([
    ['基础配置', '「放出API服务」「API服务端口」改完要重启 Bot 才生效。']
  ])('%s 的组间说明以重启名单收尾', (title, tail) => {
    expect(SETTING_GROUPS.find(group => group.title === title)?.note?.slice(-tail.length), title).toBe(tail)
  })

  it('基础配置的组间说明不说打开开关要重启', () => {
    const note = SETTING_GROUPS.find(group => group.title === '基础配置')?.note
    expect(note).toBeDefined()
    expect(note).not.toMatch(/打开[^。]*重启/)
  })

  it('没有要重启项的组不提重启', () => {
    const quiet = SETTING_GROUPS.filter(group => group.title !== '基础配置')
    expect(quiet.map(group => group.title)).toEqual(['抖音配置', '哔哩哔哩', '快手配置', '小红书配置', '上传配置', '请求配置'])
    for (const group of quiet) expect(group.note ?? '', group.title).not.toContain('重启')
  })
})
