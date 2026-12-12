/**
 * `#kkk设置` 的清单、命令解析、遮挡与 payload。
 *
 * 遮挡那段读的是 app 契约基线（`tests/fixtures/baseline/app-contract.json`）里的真实
 * `rule[]`，而不是在这里另抄一份正则：抄的那份不会跟着别的 app 改命令而变红。
 * 宿主按 priority 升序逐条 `reg.test()`、首个命中且权限通过就停，所以判据是
 * 「每条样例命令在全部规则里恰好命中它该去的那一条」—— 恰好一条就和排序无关。
 */
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import YAML from 'yaml'

import { SETTING_ICONS, Settings } from '../../ktr/template/other/settings/components/settings'
import type { SettingsData } from '../../ktr/template/other/settings/components/types'
import * as settingsMocks from '../../ktr/template/other/settings/mock'
import * as guobaSchemas from '../../src/module/guoba/schemas/index'
import { findSettingItem, SETTING_GROUPS, SETTING_ITEMS, UNRESOLVED_SETTING_FIELDS } from '../../src/module/settings/catalog'
import type { SettingFile } from '../../src/module/settings/catalog'
import { buildSettingsPayload, parseSettingCommand, SETTING_COMMAND_REGEX, SETTING_FALLBACK_REGEX } from '../../src/module/settings/command'
import type { ConfigReader } from '../../src/module/settings/command'
import { readPath } from '../../src/module/utils/primitives/record'
import type { PluginConfigMap } from '../../src/types/config'
import { isSourceFile, readWorkingSources } from '../helpers/source-files'

const readRepoFile = (path: string): string => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8')
const { otherSettingsChangedCache, otherSettingsFullCatalog } = settingsMocks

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

const CACHE_SETTINGS = [
  ['orphanHours', '缓存孤儿时限', 24, 1, 720, '小时', 'timer'],
  ['legacyHours', '缓存历史时限', 168, 1, 2160, '小时', 'timer'],
  ['mediaMinutes', '媒体保留时长', 10, 1, 1440, '分钟', 'timer'],
  ['maxFiles', '缓存文件上限', 1000, 10, 100000, '个', 'count'],
  ['maxSizeMB', '缓存容量上限', 256, 16, 10240, 'MB', 'size'],
  ['sweepMinutes', '缓存清扫间隔', 30, 1, 1440, '分钟', 'timer'],
  ['debugHours', '调试保留时长', 24, 1, 168, '小时', 'timer'],
  ['debugMaxFiles', '调试文件上限', 50, 1, 1000, '个', 'count'],
  ['debugMaxSizeMB', '调试容量上限', 64, 1, 1024, 'MB', 'size']
] as const

const AREA_OPTIONS = [['25%', 0.25], ['50%', 0.5], ['75%', 0.75], ['100%', 1]] as const
const FONT_OPTIONS = [['小', 'small'], ['中', 'medium'], ['大', 'large']] as const
const REGULAR_SETTINGS = [
  ['app', 'multiPageRender', '分页渲染', 'switch'],
  ['app', 'multiPageHeight', '分页高度', 'number', 1000, 50000, 'px'],
  ['app', 'livePhotoSystem', 'LivePhoto兼容系统', 'choice', [['Google', 'google'], ['Xiaomi', 'xiaomi'], ['OPPO', 'oppo'], ['Huawei / Honor', 'huawei_honor']]],
  ['app', 'livePhotoMode', 'LivePhoto发送方式', 'choice', [['视频 + Live Photo', 'video_and_livephoto'], ['仅视频', 'video_only'], ['仅 Live Photo', 'livephoto_only']]],
  ['app', 'qrLoginAddrType', '扫码登录地址', 'choice', [['局域网', 'lan'], ['外部地址', 'external']]],
  ['douyin', 'subCommentLimit', '抖音楼中楼条数', 'number', 0, 100, '条'],
  ['douyin', 'liveImageMergeMode', '抖音Live图合并模式', 'choice', [['连续合并', 'continuous'], ['独立发送', 'independent']]],
  ['douyin', 'videoInfoMode', '抖音视频信息形式', 'choice', [['文本', 'text'], ['图片', 'image']]],
  ['douyin', 'push.shareType', '抖音推送二维码类型', 'choice', [['抖音网页', 'web'], ['视频下载直链', 'download']]],
  ['upload', 'downloadThrottle', '下载限速', 'switch'],
  ['upload', 'downloadMaxSpeed', '下载速度限制', 'number', 1, 1024, 'MB/s'],
  ['upload', 'downloadAutoReduce', '断流自动降速', 'switch'],
  ['upload', 'downloadMinSpeed', '最低下载速度', 'number', 1, 1024, 'MB/s'],
  ['douyin', 'burnDanmaku', '抖音烧录弹幕', 'switch'],
  ['douyin', 'danmakuArea', '抖音弹幕显示区域', 'choice', AREA_OPTIONS],
  ['douyin', 'danmakuFontSize', '抖音弹幕字号', 'choice', FONT_OPTIONS],
  ['douyin', 'danmakuOpacity', '抖音弹幕不透明度', 'number', 0, 100, '%'],
  ['douyin', 'verticalMode', '抖音弹幕竖屏适配', 'choice', [['关闭', 'off'], ['标准', 'standard'], ['强制', 'force']]],
  ['douyin', 'videoCodec', '抖音弹幕视频编码', 'choice', [['H.264', 'h264'], ['H.265', 'h265'], ['AV1', 'av1']]],
  ['bilibili', 'burnDanmaku', 'B站烧录弹幕', 'switch'],
  ['bilibili', 'danmakuArea', 'B站弹幕显示区域', 'choice', AREA_OPTIONS],
  ['bilibili', 'danmakuFontSize', 'B站弹幕字号', 'choice', FONT_OPTIONS],
  ['bilibili', 'danmakuOpacity', 'B站弹幕不透明度', 'number', 0, 100, '%']
] as const

describe('可设置项清单', () => {
  it('W4 署名登记：转发节点署名对应 app.forwardAuthorMode', () => {
    expect(findSettingItem('转发节点署名')).toMatchObject({ file: 'app', key: 'forwardAuthorMode', kind: 'choice' })
  })

  it('每条登记都对上了锅巴 schema', () => {
    expect(UNRESOLVED_SETTING_FIELDS).toEqual([])
    expect(SETTING_ITEMS).toHaveLength(105)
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
  it('常规23项 N09 抖音推送二维码类型写入 shareType，短名仍控制推送开关', () => {
    expect(parseSettingCommand('#kkk设置抖音推送二维码类型 download')).toMatchObject({
      status: 'ok', item: { file: 'douyin', key: 'push.shareType' }, value: 'download', display: '视频下载直链'
    })
    expect(parseSettingCommand('#kkk设置抖音推送开启')).toMatchObject({
      status: 'ok', item: { file: 'douyin', key: 'push.switch' }, value: true
    })
  })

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
    '#订阅抖音推送 123',
    '#订阅B站推送UID:123',
    '#订阅b站推送 开启',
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
  permission: string | null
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

const DECIMAL_SETTINGS = [
  ['app', 'ambientCover.coverOpacity', '封面氛围强度', '０．３７', 0.37, 0.7],
  ['app', 'ambientCover.overlayEdgeOpacity', '封面边缘压色', '0.333', 0.333, 0.9],
  ['app', 'ambientCover.overlayMiddleOpacity', '封面中部压色', '0.0000001', 0.0000001, 0.2]
] as const
const PERMISSION_SETTINGS = [
  ['douyin', 'loginPerm', '抖音扫码登录权限', '管理员', 'admin'],
  ['bilibili', 'loginPerm', 'B站扫码登录权限', 'group.admin', 'group.admin'],
  ['kuaishou', 'loginPerm', '快手扫码登录权限', '群主', 'group.owner'],
  ['xiaohongshu', 'loginPerm', '小红书扫码登录权限', '所有人', 'all'],
  ['douyin', 'push.permission', '抖音推送设置权限', '群管理员', 'group.admin'],
  ['bilibili', 'push.permission', 'B站推送设置权限', 'group.owner', 'group.owner']
] as const

const PERMISSION_OPTIONS = [
  { label: '所有人', value: 'all' }, { label: '管理员', value: 'admin' }, { label: '主人', value: 'master' },
  { label: '群主', value: 'group.owner' }, { label: '群管理员', value: 'group.admin' }
] as const
const permissionLabels = PERMISSION_OPTIONS.map(option => option.label)
const activeLabels = (row: SettingsData['groups'][number]['items'][number] | undefined) => row?.options?.filter(option => option.active).map(option => option.label)

describe('九项增量', () => {
  for (const [file, key, name, input, value] of [...DECIMAL_SETTINGS, ...PERMISSION_SETTINGS]) {
    it(`${name} 单独登记 ${file}.${key}，命令写入指定类型的值`, () => {
      expect(SETTING_ITEMS.filter(item => item.file === file && item.key === key).map(item => item.name)).toEqual([name])
      const item = findSettingItem(name)
      const decimal = typeof value === 'number'
      expect(item).toMatchObject({ file, key, name, kind: decimal ? 'number' : 'choice', matchNames: [name], mirrorKeys: [], needsRestart: false })
      expect([item?.min, item?.max, item?.unit, item?.options]).toEqual(decimal ? [0, 1, undefined, undefined] : [undefined, undefined, undefined, PERMISSION_OPTIONS])
      const message = `#kkk设置${name} ${input}`
      expect(parseSettingCommand(message)).toMatchObject({ status: 'ok', item: { file, key, name }, value })
    })
  }

  it('三个小数项接受无单位端点、全角数字和非面板步长', () => {
    for (const [file, key, name] of DECIMAL_SETTINGS) {
      for (const [input, value, display] of [['0', 0, '0'], ['1', 1, '1'], ['０．３７', 0.37, '0.37'], ['0.333', 0.333, '0.333']] as const) {
        expect(parseSettingCommand(`#kkk设置${name} ${input}`)).toMatchObject({ status: 'ok', item: { file, key }, value, display })
      }
      for (const input of ['', '不是数字', 'NaN', 'Infinity', '1e-7', '37%', '0.37%', '0.37％']) {
        const parsed = parseSettingCommand(`#kkk设置${name} ${input}`)
        expect(parsed, `${name} ${input}`).toMatchObject({ status: 'invalid', item: { file, key } })
        if (!input.normalize('NFKC').endsWith('%')) continue
        const hint = parsed?.status === 'invalid' ? parsed.hint : ''
        expect(hint).toMatch(/0\s*[-–—~～至到]\s*1/)
        expect(hint).toContain('数字')
        expect(hint).toMatch(/不带单位|不加单位|不要带单位|无需单位/)
        expect(hint).not.toContain('整数')
      }
      for (const input of ['-0.01', '1.01', '1.0000000000000001', `-0.${'0'.repeat(324)}1`]) {
        expect(parseSettingCommand(`#kkk设置${name} ${input}`)).toMatchObject({
          status: 'invalid', item: { file, key }, hint: expect.stringMatching(/0\s*[-–—~～至到]\s*1/)
        })
      }
    }
  })

  it('渲染精度只收整数文本', () => {
    expect(parseSettingCommand('#kkk设置渲染精度 100')).toMatchObject({ status: 'ok', item: { file: 'app', key: 'renderScale' }, value: 100, display: '100%' })
    for (const input of ['100.0', '1.5']) {
      expect(parseSettingCommand(`#kkk设置渲染精度 ${input}`)).toMatchObject({ status: 'invalid', hint: '「渲染精度」要填整数，范围 50-200 %' })
    }
  })

  it('极小数示例回读', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kkk-decimal-'))
    try {
      const path = join(root, 'app.yaml')
      await writeFile(path, YAML.stringify({ ambientCover: { overlayMiddleOpacity: 0.0000001 } }), 'utf8')
      const saved: unknown = YAML.parse(await readFile(path, 'utf8'))
      const payload = buildSettingsPayload(file => file === 'app' ? saved : {})
      const command = rowOf(payload, '封面中部压色')?.command
      expect(command).toBe('#kkk设置封面中部压色 0.0000001')
      expect(parseSettingCommand(command ?? '')).toMatchObject({ status: 'ok', item: { file: 'app', key: 'ambientCover.overlayMiddleOpacity' }, value: 0.0000001 })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('小数越界或缺失时示例退到合法下界，行内仍显示当前态', () => {
    for (const [stored, display] of [[1.1, '1.1'], ['坏值', '未设置'], [undefined, '未设置']] as const) {
      const payload = buildSettingsPayload(file => file === 'app' ? { ambientCover: { coverOpacity: stored } } : {})
      const row = rowOf(payload, '封面氛围强度')
      expect(row).toMatchObject({ value: display, command: '#kkk设置封面氛围强度 0' })
      expect(parseSettingCommand(row?.command ?? '')).toMatchObject({ status: 'ok', item: { file: 'app', key: 'ambientCover.coverOpacity' }, value: 0 })
    }
  })

  it('旧权限群主当前态', () => {
    const payload = buildSettingsPayload(file => file === 'douyin' ? { loginPerm: 'owner' } : {})
    const row = rowOf(payload, '抖音扫码登录权限')
    expect(activeLabels(row)).toEqual(['群主'])
    expect(row?.unknownValue).toBeUndefined()
    expect(row?.command).toBe('#kkk设置抖音扫码登录权限 所有人')
  })

  it('六项权限接受各自五对标签与存值；owner 只用于显示', () => {
    for (const [file, key, name] of PERMISSION_SETTINGS) {
      for (const { label, value } of PERMISSION_OPTIONS) {
        for (const input of [label, value]) {
          expect(parseSettingCommand(`#kkk设置${name} ${input}`)).toMatchObject({ status: 'ok', item: { file, key }, value, display: label })
        }
      }
      for (const input of ['owner', 'other-role']) {
        expect(parseSettingCommand(`#kkk设置${name} ${input}`)).toMatchObject({
          status: 'invalid', item: { file, key }, hint: `「${name}」可选：所有人 / 管理员 / 主人 / 群主 / 群管理员`
        })
      }
      for (const [stored, labels] of [['owner', ['群主']], ['admin', ['管理员']], ['master', ['主人']], ['other-role', []]] as const) {
        const config = key === 'loginPerm' ? { loginPerm: stored } : { push: { permission: stored } }
        const row = rowOf(buildSettingsPayload(source => source === file ? config : {}), name)
        expect(activeLabels(row), name).toEqual(labels)
        expect(row?.unknownValue, name).toBe(stored === 'other-role' ? stored : undefined)
        if (stored === 'owner') expect(row?.command).toBe(`#kkk设置${name} 所有人`)
      }
    }
    const theme = rowOf(buildSettingsPayload(file => file === 'app' ? { Theme: 'owner' } : {}), '渲染主题')
    expect(activeLabels(theme)).toEqual([])
    expect(theme?.unknownValue).toBe('owner')
  })
})

describe('常规23项', () => {
  it('七组105项剔除 app.forwardAuthorMode 后，逐组逐键保留原72项、常规23项和后批九项', () => {
    const original = {
      app: [
        'videoTool', 'defaulttool', 'priority', 'parseTip', 'parseConcurrency', 'EmojiReply', 'removeCache',
        ...CACHE_SETTINGS.map(([key]) => `cache.${key}`),
        'updateCheck', 'sendforwardmsg', 'Theme', 'renderScale', 'RenderWaitTime', 'APIServer', 'APIServerPort'
      ],
      douyin: ['switch', 'numcomment', 'realCommentCount', 'commentImageCollection', 'sendHDrecord', 'autoResolution', 'videoQuality', 'maxAutoVideoSize', 'textMode', 'push.switch', 'push.parsedynamic', 'push.log', 'push.pushVideoQuality', 'push.pushMaxAutoVideoSize'],
      bilibili: ['switch', 'numcomment', 'realCommentCount', 'commentImageCollection', 'videopriority', 'videoQuality', 'maxAutoVideoSize', 'videoInfoMode', 'imageLayout', 'push.switch', 'push.parsedynamic', 'push.log', 'push.pushVideoQuality', 'push.pushMaxAutoVideoSize'],
      kuaishou: ['switch', 'kuaishoutip', 'comment', 'numcomment'],
      xiaohongshu: ['switch', 'numcomment', 'subCommentLimit', 'videoQuality', 'maxAutoVideoSize'],
      upload: ['sendbase64', 'videoSendMode', 'imageSendMode', 'usefilelimit', 'filelimit', 'compress', 'compresstrigger', 'compressvalue', 'usegroupfile', 'groupfilevalue'],
      request: ['timeout', 'proxy.switch']
    }
    const keys = SETTING_ITEMS.map(item => `${item.file}.${item.key}`)
    const originalKeys = Object.entries(original).flatMap(([file, entries]) => entries.map(key => `${file}.${key}`))
    const addedKeys = REGULAR_SETTINGS.map(([file, key]) => `${file}.${key}`)
    const inheritedKeys = [...originalKeys, ...addedKeys]
    const nineKeys = [...DECIMAL_SETTINGS, ...PERMISSION_SETTINGS].map(([file, key]) => `${file}.${key}`)
    const previousKeys = [...inheritedKeys, ...nineKeys].sort()
    expect(new Set(inheritedKeys).size).toBe(95)
    expect(new Set(previousKeys).size).toBe(104)
    expect(new Set(keys).size).toBe(105)
    expect(keys.filter(key => key === 'app.forwardAuthorMode')).toEqual(['app.forwardAuthorMode'])
    expect(keys.filter(key => key !== 'app.forwardAuthorMode').sort()).toEqual(previousKeys)
    expect(SETTING_GROUPS.map(group => [group.file, group.items.length])).toEqual([
      ['app', 32], ['douyin', 26], ['bilibili', 20], ['kuaishou', 5], ['xiaohongshu', 6], ['upload', 14], ['request', 2]
    ])
    for (const group of SETTING_GROUPS) {
      expect(group.items.every(item => item.file === group.file), group.file).toBe(true)
      const fields = group.items.map(item => `${item.file}.${item.key}`).filter(key => key !== 'app.forwardAuthorMode')
      expect(fields.sort(), group.file).toEqual(previousKeys.filter(key => key.startsWith(`${group.file}.`)))
    }
  })

  for (const [file, key, name, kind, boundsOrOptions, max, unit] of REGULAR_SETTINGS) {
    it(`${file}.${key}：${name} 的登记、输入与原始值`, () => {
      const item = findSettingItem(name)
      expect(item).toMatchObject({ file, key, name, kind, matchNames: [name], mirrorKeys: [] })
      expect([item?.min, item?.max, item?.unit]).toEqual([kind === 'number' ? boundsOrOptions : undefined, max, unit])
      expect(item?.options).toEqual(kind === 'choice' ? boundsOrOptions.map(([label, value]) => ({ label, value })) : undefined)
      const accepts = (input: string, value: boolean | string | number, display: string) => {
        const message = `#kkk设置${name} ${input}`
        expect(parseSettingCommand(message), message).toMatchObject({ status: 'ok', item: { file, key, name }, value, display })
      }
      const rejects = (input: string) => {
        const message = `#kkk设置${name} ${input}`
        expect(parseSettingCommand(message), message).toMatchObject({ status: 'invalid', item: { file, key } })
      }
      if (kind === 'switch') {
        accepts('开启', true, '开启')
        accepts('关闭', false, '关闭')
        rejects('打开')
      } else if (kind === 'number') {
        for (const value of [boundsOrOptions, max]) accepts(`${value}${unit}`, value, `${value}${unit}`)
        for (const invalid of [`${boundsOrOptions - 1}`, `${max + 1}`, '1.5', `${max}秒`]) rejects(invalid)
      } else {
        for (const [label, value] of boundsOrOptions) {
          accepts(label, value, label)
          accepts(String(value), value, label)
        }
        rejects('其它')
      }
    })
  }

  it('整数支持全角数字与单位；面积只收候选标签或存值', () => {
    expect(parseSettingCommand('#kkk设置下载速度限制 １２ＭＢ／ｓ')).toMatchObject({ status: 'ok', item: { file: 'upload', key: 'downloadMaxSpeed' }, value: 12, display: '12MB/s' })
    expect(parseSettingCommand('#kkk设置B站弹幕不透明度 ２５％')).toMatchObject({ status: 'ok', item: { file: 'bilibili', key: 'danmakuOpacity' }, value: 25, display: '25%' })
    for (const raw of ['25', '２５％', '0.3']) {
      expect(parseSettingCommand(`#kkk设置B站弹幕显示区域 ${raw}`)).toMatchObject({ status: 'invalid', item: { file: 'bilibili', key: 'danmakuArea' } })
    }
  })
})

describe('T05 九项缓存设置', () => {
  it.each(CACHE_SETTINGS)('%s 登记完整路径、单位、边界且只命中设置规则', (key, name, _value, min, max, unit, icon) => {
    expect(SETTING_ITEMS.filter(item => item.name === name)).toHaveLength(1)
    expect(findSettingItem(name)).toMatchObject({
      file: 'app',
      key: `cache.${key}`,
      matchNames: [name],
      mirrorKeys: [],
      kind: 'number',
      min,
      max,
      unit,
      icon,
      needsRestart: false
    })
    for (const value of [min, max]) {
      const fullWidth = String(value).replace(/\d/g, digit => String.fromCharCode(digit.charCodeAt(0) + 65248))
      for (const text of [String(value), `${value}${unit}`, `${fullWidth}${unit}`]) {
        const message = `#kkk设置${name} ${text}`
        expect(parseSettingCommand(message), message).toMatchObject({
          status: 'ok', item: { file: 'app', key: `cache.${key}` }, value, display: `${value}${unit}`
        })
        expect(matchedRules(message), message).toEqual(['admin.ConfigSetting'])
      }
    }
    for (const text of ['', 'abc', `${min}.5${unit}`, `${min - 1}${unit}`, `${max + 1}${unit}`, `${min}秒`]) {
      expect(parseSettingCommand(`#kkk设置${name} ${text}`), text).toMatchObject({ status: 'invalid' })
    }
  })

  it('九项缓存连续跟在缓存删除后，目录为七组105项', () => {
    const start = SETTING_ITEMS.findIndex(item => item.key === 'removeCache') + 1
    expect(SETTING_ITEMS.slice(start, start + 9).map(item => item.name)).toEqual(CACHE_SETTINGS.map(([, name]) => name))
    expect(SETTING_ITEMS).toHaveLength(105)
    expect(SETTING_GROUPS).toHaveLength(7)
  })
})

describe('遮挡检查（按契约基线里的全部 rule[]）', () => {
  it('九个完整样例只进设置规则，抖音和B站的短名仍写推送开关', () => {
    for (const [file, key, name, input, value] of [...DECIMAL_SETTINGS, ...PERMISSION_SETTINGS]) {
      const message = `#kkk设置${name} ${input}`
      expect(matchedRules(message), message).toEqual(['admin.ConfigSetting'])
      expect(parseSettingCommand(message), message).toMatchObject({ status: 'ok', item: { file, key }, value })
    }
    for (const [message, file] of [['#kkk设置抖音推送开启', 'douyin'], ['#kkk设置B站推送开启', 'bilibili']] as const) {
      expect(matchedRules(message)).toEqual(['admin.ConfigSetting'])
      expect(parseSettingCommand(message)).toMatchObject({ status: 'ok', item: { file, key: 'push.switch' }, value: true })
    }
  })

  it('设置三条规则与 APP 登录只交给主人', () => {
    for (const [message, target] of [
      ['#kkk设置', 'admin.index_Settings'], ['#kkk设置小红书扫码登录权限 所有人', 'admin.ConfigSetting'],
      ['#kkk设置转发节点署名 触发命令者', 'admin.ConfigSetting'],
      ['#kkk设置不存在的项 开启', 'admin.settingNotFound'], ['#kkk登录', 'qrlogin.appLogin']
    ] as const) {
      const matches = Object.entries(baseline).flatMap(([app, contract]) => contract.rule
        .filter(rule => reviveRegex(rule).test(message)).map(rule => [`${app}.${rule.fnc}`, rule.permission]))
      expect(matches, message).toEqual([[target, 'master']])
    }
  })

  it('基线里的 ConfigSetting 就是当前源码的正则', () => {
    const setting = allRules.find(rule => rule.id === 'admin.ConfigSetting')
    expect(setting?.reg.source).toBe(SETTING_COMMAND_REGEX.source)
    expect(allRules.find(rule => rule.id === 'admin.settingNotFound')?.reg.toString()).toBe(SETTING_FALLBACK_REGEX.toString())
  })

  it.each([
    ['#kkk设置推送机器人 123456', 'push.changeBotID'],
    ['#kkk设置推送机器人123456', 'push.changeBotID'],
    ['#kkk设置转发节点账号 42', 'admin.settingNotFound'],
    ['#kkk设置转发节点昵称 示例', 'admin.settingNotFound'],
    ['#kkk设置抖音ck', 'cookie.setCookie'],
    ['#kkk设置B站ck', 'cookie.setCookie'],
    ['#kkk设置 b站ck', 'cookie.setCookie'],
    ['#kkk设置快手ck', 'cookie.setCookie'],
    ['#kkk设置小红书ck', 'cookie.setCookie'],
    ['#设置抖音推送 123456', 'push.setdyPush'],
    ['#设置B站推送 UID:123', 'push.setbiliPush'],
    ['#订阅抖音推送 123456', 'push.setdyPush'],
    ['#订阅B站推送UID:123', 'push.setbiliPush'],
    ['#订阅b站推送 123', 'push.setbiliPush'],
    ['#订阅抖音推送 开启', 'push.setdyPush'],
    ['#订阅B站推送 关闭', 'push.setbiliPush'],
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

describe('W4 转发节点署名', () => {
  const name = '转发节点署名'
  const options = [
    { label: '触发命令者', value: 'trigger' }, { label: '自定义', value: 'custom' }, { label: 'Q群管家（默认）', value: 'manager' }
  ] as const

  it('三项按指定顺序登记，只接受候选标签或配置值', () => {
    expect(findSettingItem(name)).toMatchObject({ matchNames: [name], mirrorKeys: [], needsRestart: false, options })
    for (const { label, value } of options) {
      for (const input of [label, value]) {
        const command = `#kkk设置${name} ${input}`
        expect(parseSettingCommand(command)).toMatchObject({ status: 'ok', item: { file: 'app', key: 'forwardAuthorMode' }, value, display: label })
        expect(matchedRules(command)).toEqual(['admin.ConfigSetting'])
      }
    }
    for (const input of ['', '42', '自定义 示例昵称']) {
      expect(parseSettingCommand(`#kkk设置${name} ${input}`)).toMatchObject({ status: 'invalid' })
    }
  })

  const profile = { forwardAuthorAccount: '123042', forwardAuthorNickname: '测试署名甲' }
  it.each([
    ['新装', {}, 'Q群管家（默认）', false, settingsMocks.otherSettingsFullCatalog],
    ['旧开关关', { fakeForward: false }, 'Q群管家（默认）', false, settingsMocks.otherSettingsFullCatalog],
    ['明确固定覆盖旧开关', { fakeForward: true, forwardAuthorMode: 'manager' }, 'Q群管家（默认）', false, settingsMocks.otherSettingsFullCatalog],
    ['空值继承旧开关', { fakeForward: true, forwardAuthorMode: '' }, '触发命令者', false, settingsMocks.otherSettingsForwardAuthorTrigger],
    ['明确自定义', { ...profile, forwardAuthorMode: 'custom' }, '自定义', false, settingsMocks.otherSettingsForwardAuthorCustom],
    ['自定义账号损坏', { ...profile, forwardAuthorMode: 'custom', forwardAuthorAccount: '123042x' }, '自定义', true, settingsMocks.otherSettingsForwardAuthorInvalidCustom],
    ['自定义昵称空白', { ...profile, forwardAuthorMode: 'custom', forwardAuthorNickname: '  ' }, '自定义', true, settingsMocks.otherSettingsForwardAuthorInvalidCustom]
  ] as const)('%s：实际设置行与 mock 并列三项，只高亮当前署名，保留资料入口和示例命令', (_case, config, label, invalid, mock) => {
    const payload: SettingsData = buildSettingsPayload(file => file === 'app' ? config : {})
    for (const view of [payload, mock]) {
      const row = rowOf(view, name)
      if (!row) throw new Error('缺少转发节点署名行')
      expect(row.kind).toBe('choice')
      expect(row.options?.map(option => option.label)).toEqual(options.map(option => option.label))
      expect(activeLabels(row)).toEqual([label])
      expect(row.description).toMatch(/自定义/)
      expect(row.description).toContain('锅巴')
      expect(row.description).toMatch(/YAML/i)
      expect(row.description.includes('设置为自定义，本次发送用 Q群管家')).toBe(invalid)
      const next = label === '触发命令者' ? 'manager' : 'trigger'
      expect(parseSettingCommand(row.command)).toMatchObject({ status: 'ok', item: { file: 'app', key: 'forwardAuthorMode' }, value: next })
      expect(matchedRules(row.command)).toEqual(['admin.ConfigSetting'])

      const html = renderToStaticMarkup(createElement(Settings, {
        data: { total: 105, groups: [{ title: '基础配置', items: [row] }] }, ctx: { scale: 1, theme: { mode: 'light' } }
      }))
      const section = html.match(/<section\b[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? ''
      expect(section).not.toMatch(/<(?:input|button|a)\b/)
      const text = section.replace(/<[^>]+>/g, '')
      expect(text).toContain(row.description)
      expect(text).toContain(row.command)
      expect(text).not.toContain(profile.forwardAuthorAccount)
      expect(text).not.toContain(profile.forwardAuthorNickname)
      const segments = Array.from(section.matchAll(/<span\b([^>]*)>([^<>]+)<\/span>/g), ([, attrs = '', segmentLabel]) => ({
        label: segmentLabel, active: /\bstyle="[^"]*\bbackground(?:-color)?:/.test(attrs)
      })).filter(segment => options.some(option => option.label === segment.label))
      expect(segments).toEqual(options.map(option => ({ label: option.label, active: option.label === label })))
    }
  })
})

describe('常规23项 展示', () => {
  const mocks: Readonly<Record<string, SettingsData>> = settingsMocks

  it('16个 mock 各标105项，页头和高亮行对应各自场景；常规23行仍与默认配置一致', () => {
    const scenes = [
      ['Overview'], ['ChangedSwitch', '放出API服务', '开启'], ['ChangedSwitchOff', '抖音推送', '关闭'],
      ['ChangedNumber', '渲染精度', '120%'], ['ChangedChoice', 'B站画质偏好', '1080P60 高帧率'], ['UnknownValue'],
      ['FullCatalog'], ['ChangedDeep', '视频拦截阈值', '2048MB'], ['ChangedCache', '缓存容量上限', '10240MB'],
      ['ChangedLivePhoto', 'LivePhoto兼容系统', 'Huawei / Honor'], ['ChangedDanmakuArea', 'B站弹幕显示区域', '25%'],
      ['ChangedDecimal', '封面氛围强度', '0.37'], ['ChangedPermission', '抖音推送设置权限', '群管理员'],
      ['ForwardAuthorTrigger'], ['ForwardAuthorCustom', '转发节点署名', '自定义'], ['ForwardAuthorInvalidCustom']
    ] as const
    expect(Object.keys(mocks).sort()).toEqual(scenes.map(([suffix]) => `otherSettings${suffix}`).sort())
    for (const [suffix, name, display] of scenes) {
      const view = mocks[`otherSettings${suffix}`]
      expect(view?.total, suffix).toBe(105)
      expect(view?.changed, suffix).toEqual(name ? { name, display, needsRestart: name === '放出API服务' } : undefined)
      expect(view?.groups.flatMap(group => group.items).filter(row => row.changed).map(row => row.name), suffix).toEqual(name ? [name] : [])
    }

    const defaults = Object.fromEntries(SETTING_GROUPS.map(({ file }) => [file, YAML.parse(readRepoFile(`config/default_config/${file}.yaml`)) as unknown]))
    const payload = buildSettingsPayload(file => defaults[file])
    for (const [file, key, , , , value] of DECIMAL_SETTINGS) expect(readPath(defaults[file], key.split('.')), key).toBe(value)
    for (const [file, key] of PERMISSION_SETTINGS) expect(readPath(defaults[file], key.split('.')), `${file}.${key}`).toBe('master')
    for (const [, , name] of REGULAR_SETTINGS) {
      const row = rowOf(payload, name)
      expect(row, name).toBeDefined()
      expect(rowOf(otherSettingsFullCatalog, name), name).toEqual(row)
    }

    for (const view of [payload, otherSettingsFullCatalog]) {
      for (const [, , name, , , value] of DECIMAL_SETTINGS) {
        expect(rowOf(view, name)).toMatchObject({ kind: 'number', value: String(value), range: '0-1', command: `#kkk设置${name} ${value}` })
      }
      for (const [, , name] of PERMISSION_SETTINGS) {
        const row = rowOf(view, name)
        expect(row?.options?.map(option => option.label)).toEqual(permissionLabels)
        expect(activeLabels(row)).toEqual(['主人'])
        expect(row?.unknownValue).toBeUndefined()
        expect(row?.command).toBe(`#kkk设置${name} 所有人`)
      }
    }
  })

  it('两张全目录回执保留七组105行的顺序，各自只标出指定的一行', () => {
    const layout = (view: SettingsData) => view.groups.map(group => [group.title, group.items.map(row => row.name)])
    const catalog = layout(otherSettingsFullCatalog)
    expect(catalog).toHaveLength(7)
    expect(otherSettingsFullCatalog.groups.flatMap(group => group.items)).toHaveLength(105)
    for (const [view, name] of [[settingsMocks.otherSettingsChangedDeep, '视频拦截阈值'], [otherSettingsChangedCache, '缓存容量上限']] as const) {
      expect(layout(view)).toEqual(catalog)
      expect(rowOf(view, '转发节点署名')).toEqual(rowOf(otherSettingsFullCatalog, '转发节点署名'))
      expect(view.groups.flatMap(group => group.items).filter(row => row.changed).map(row => row.name)).toEqual([name])
    }
  })

  it('小数与权限回执逐一对照字面样本：页头、当前行及可照抄命令一致', () => {
    for (const [mockName, name, input, display, config, command] of [
      ['otherSettingsChangedDecimal', '封面氛围强度', '０．３７', '0.37', { app: { ambientCover: { coverOpacity: 0.37 } } }, '#kkk设置封面氛围强度 0.37'],
      ['otherSettingsChangedPermission', '抖音推送设置权限', '群管理员', '群管理员', { douyin: { push: { permission: 'group.admin' } } }, '#kkk设置抖音推送设置权限 所有人']
    ] as const) {
      const parsed = parseSettingCommand(`#kkk设置${name} ${input}`)
      if (parsed?.status !== 'ok') throw new Error(`命令未被接受：${name}`)
      const stored: Partial<Record<SettingFile, unknown>> = config
      const payload: SettingsData = buildSettingsPayload(file => stored[file], parsed)
      for (const view of [payload, mocks[mockName]]) {
        expect(view?.changed).toEqual({ name, display, needsRestart: false })
        const rows = view?.groups.flatMap(group => group.items).filter(row => row.changed)
        expect(rows?.map(row => row.name)).toEqual([name])
        const row = rows?.[0]
        expect(row?.needsRestart).toBeUndefined()
        expect(row?.command).toBe(command)
        if (name === '封面氛围强度') expect(row?.value).toBe('0.37')
        else {
          expect(row?.options?.map(option => option.label)).toEqual(permissionLabels)
          expect(activeLabels(row)).toEqual(['群管理员'])
          expect(row?.unknownValue).toBeUndefined()
        }
      }
    }
  })

  it('原抽样场景保留代表行，开、关和未知候选仍能区分', () => {
    const sample = [
      '视频解析工具总开关', '默认解析', '自定义优先级', '解析提示', '解析并发数', '渲染主题', '渲染精度', '放出API服务', 'API服务端口',
      '抖音解析开关', '抖音评论数量', '抖音画质偏好', '抖音推送', 'B站解析开关', 'B站画质偏好', 'B站视频信息形式',
      '快手解析开关', '快手评论数量', '视频发送方式', '视频上传拦截', '视频拦截阈值', '使用文件上传', '请求超时时间', '代理开关'
    ]
    for (const mock of [
      settingsMocks.otherSettingsOverview, settingsMocks.otherSettingsChangedSwitch, settingsMocks.otherSettingsChangedSwitchOff,
      settingsMocks.otherSettingsChangedNumber, settingsMocks.otherSettingsChangedChoice, settingsMocks.otherSettingsUnknownValue
    ]) {
      const names = mock.groups.flatMap(group => group.items.map(row => row.name))
      expect(names).toEqual(expect.arrayContaining(sample))
      expect(names.length).toBeLessThan(95)
    }
    expect(rowOf(settingsMocks.otherSettingsChangedSwitch, '放出API服务')).toMatchObject({ changed: true, on: true, needsRestart: true })
    expect(rowOf(settingsMocks.otherSettingsChangedSwitchOff, '抖音推送')).toMatchObject({ changed: true, on: false })
    expect(rowOf(settingsMocks.otherSettingsUnknownValue, '视频发送方式')).toMatchObject({ unknownValue: 'ftp' })
  })

  it('LivePhoto 回执呈现长候选，页头与行内唯一选中项一致', () => {
    const mock = mocks['otherSettingsChangedLivePhoto']
    expect(mock?.changed).toEqual({ name: 'LivePhoto兼容系统', display: 'Huawei / Honor', needsRestart: false })
    const rows = mock?.groups.flatMap(group => group.items).filter(row => row.changed)
    expect(rows?.map(row => row.name)).toEqual(['LivePhoto兼容系统'])
    expect(rows?.[0]?.options?.map(option => option.label)).toEqual(['Google', 'Xiaomi', 'OPPO', 'Huawei / Honor'])
    expect(rows?.[0]?.options?.filter(option => option.active).map(option => option.label)).toEqual(['Huawei / Honor'])
  })

  it('弹幕面积 mock：页头为25%，行内唯一活动标签也是25%，示例为50%', () => {
    const mock = mocks['otherSettingsChangedDanmakuArea']
    expect(mock?.changed).toEqual({ name: 'B站弹幕显示区域', display: '25%', needsRestart: false })
    const rows = mock?.groups.flatMap(group => group.items).filter(row => row.changed)
    expect(rows?.map(row => row.name)).toEqual(['B站弹幕显示区域'])
    const row = rows?.[0]
    expect(row?.options?.map(option => option.label)).toEqual(['25%', '50%', '75%', '100%'])
    expect(row?.options?.filter(option => option.active).map(option => option.label)).toEqual(['25%'])
    expect(row?.command).toBe('#kkk设置B站弹幕显示区域 50%')
  })
})

describe('T08 缓存设置展示与 mock', () => {
  it.each(CACHE_SETTINGS)('%s 的默认值、范围与示例命令一致', (_key, name, value, min, max, unit, icon) => {
    const defaults = YAML.parse(readRepoFile('config/default_config/app.yaml')) as Record<string, unknown>
    const payload = buildSettingsPayload(file => file === 'app' ? defaults : {})
    const expected = {
      name,
      kind: 'number',
      value: `${value}${unit}`,
      range: `${min}-${max} ${unit}`,
      icon,
      command: `#kkk设置${name} ${value}`
    }
    expect(rowOf(payload, name)).toMatchObject(expected)
    expect(rowOf(otherSettingsFullCatalog, name)).toMatchObject(expected)
    expect(rowOf(payload, name)?.needsRestart).toBeUndefined()
  })

  it('总览展示存值，缺失或非数值显示未设置，非法存值的示例仍合法', () => {
    const stored = {
      cache: { mediaMinutes: 25, maxFiles: 9.9, maxSizeMB: 20000, debugHours: '2.5', sweepMinutes: 1.5 }
    }
    const payload = buildSettingsPayload(file => file === 'app' ? stored : {})
    expect(rowOf(payload, '媒体保留时长')).toMatchObject({ value: '25分钟', command: '#kkk设置媒体保留时长 25' })
    expect(rowOf(payload, '缓存文件上限')).toMatchObject({ value: '9.9个', command: '#kkk设置缓存文件上限 10' })
    expect(rowOf(payload, '缓存容量上限')).toMatchObject({ value: '20000MB', command: '#kkk设置缓存容量上限 16' })
    expect(rowOf(payload, '缓存清扫间隔')).toMatchObject({ value: '1.5分钟', command: '#kkk设置缓存清扫间隔 1' })
    expect(rowOf(payload, '调试保留时长')).toMatchObject({ value: '未设置', command: '#kkk设置调试保留时长 1' })
    expect(rowOf(payload, '缓存孤儿时限')).toMatchObject({ value: '未设置', command: '#kkk设置缓存孤儿时限 1' })
    for (const source of [stored, { cache: null }, {}]) {
      const view = buildSettingsPayload(file => file === 'app' ? source : {})
      for (const [, name] of CACHE_SETTINGS) {
        expect(parseSettingCommand(rowOf(view, name)?.command ?? ''), name).toMatchObject({ status: 'ok', item: { name } })
      }
    }
  })

  it('缓存回执只高亮容量上限，完整清单与生效说明保留', () => {
    expect(otherSettingsChangedCache.total).toBe(105)
    expect(otherSettingsChangedCache.groups).toHaveLength(7)
    expect(otherSettingsChangedCache.groups.flatMap(group => group.items)).toHaveLength(105)
    expect(otherSettingsChangedCache.changed).toEqual({ name: '缓存容量上限', display: '10240MB', needsRestart: false })
    expect(otherSettingsChangedCache.groups.flatMap(group => group.items).filter(row => row.changed).map(row => row.name)).toEqual(['缓存容量上限'])
    expect(rowOf(otherSettingsChangedCache, '缓存容量上限')).toMatchObject({
      value: '10240MB', command: '#kkk设置缓存容量上限 10240', changed: true
    })
    expect(rowOf(otherSettingsChangedCache, '缓存容量上限')?.needsRestart).toBeUndefined()
    for (const payload of [otherSettingsFullCatalog, otherSettingsChangedCache]) {
      expect(payload.groups[0]?.note).toContain('缓存策略当前仅保存配置，尚未接入生产清扫。接入后，重启或模块换代创建新实例时读取；保存不会改变当前实例及旧任务。')
    }
    const defaults = YAML.parse(readRepoFile('config/default_config/app.yaml')) as { cache: Record<string, number> }
    defaults.cache.maxSizeMB = 10240
    const command = parseSettingCommand('#kkk设置缓存容量上限 10240MB')
    if (command?.status !== 'ok') throw new Error('缓存容量命令应当解析成功')
    const payload = buildSettingsPayload(file => file === 'app' ? defaults : {}, { item: command.item, display: command.display })
    expect(payload.changed).toEqual(otherSettingsChangedCache.changed)
    expect(payload.groups.flatMap(group => group.items).filter(row => row.changed).map(row => row.name)).toEqual(['缓存容量上限'])
  })
})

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

  it('全量 mock 的组与行跟清单一致，目录改了说明或增删项这里先红', () => {
    type Group = { title: string, note?: string, items: { name: string, kind: string, description: string, icon: string, needsRestart?: boolean }[] }
    // 只比清单决定的字段；value / command / options 随配置值变，mock 取默认配置，这里不钉
    const shape = (groups: readonly Group[]) => groups.map(group => ({
      title: group.title,
      note: group.note,
      items: group.items.map(item => ({ name: item.name, kind: item.kind, description: item.description, icon: item.icon, needsRestart: item.needsRestart === true }))
    }))

    expect(shape(otherSettingsFullCatalog.groups)).toEqual(shape(SETTING_GROUPS))
    expect(otherSettingsFullCatalog.total).toBe(SETTING_ITEMS.length)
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
