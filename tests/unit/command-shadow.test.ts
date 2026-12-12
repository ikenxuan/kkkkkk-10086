/**
 * 命令遮挡契约：把全部 app 的 `rule[]` 按宿主真实派发顺序串成一条链，每条对用户公开的命令
 * 照原样发一遍，断言第一个接走它的 handler 就是预期那个。
 *
 * 规则正文读 app 契约基线；优先级读 `src/apps/*.ts` 源码并按出厂配置求值 —— 基线里 tools / push / testPush
 * 的 500 是 `defaulttool: false` 替身下量出来的，出厂三者都是 `-Infinity`，下面专门断言这一点。
 *
 * 宿主语义（`lib/plugins/loader.js`，fa0a404）：`load()` 按 priority 升序 `orderBy`（宿主的 lodash
 * 是 es-toolkit/compat，`Array#sort` 稳定，同优先级保持入队顺序）；`deal()` 按插件顺序、插件内按
 * `rule[]` 数组顺序逐条 `reg.test(e.msg)`，命中后先过 `filtPermission`（不过就回「暂无权限」并结束），
 * 再跑 handler，只有返回值 `=== false` 才 `continue`，其余一律结束派发。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'
import YAML from 'yaml'

import { compareAppFilenames } from '../../src/module/loader/index'
import { extractSupportedLinks } from '../../src/module/platform/supported-links'
import type { SupportedPlatform } from '../../src/module/platform/supported-links'
import { parseSettingCommand } from '../../src/module/settings/command'
import { isDefaultTool, isVideoToolEnabled } from '../../src/module/utils/config/app-config'
import type { AppConfig } from '../../src/types/config'

// 链接抽取一律显式传平台集；替身是空对象，哪条路径意外读了 Config 就会在这里炸出来，而不是悄悄读到真配置
vi.mock('../../src/module/utils/config/Config', () => ({ default: {} }))

const readRepoFile = (path: string): string => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8')

/** 契约基线里的一条规则 */
interface BaselineRule {
  reg: string
  regType: string
  fnc: string
  permission: string | null
}

/** 契约基线里的一个 app */
interface BaselineApp {
  priority: string
  rule: BaselineRule[]
}

const baseline = JSON.parse(readRepoFile('tests/fixtures/baseline/app-contract.json')) as Record<string, BaselineApp>

/** `String(regex)` 的逆运算；字符串型 reg 宿主按 `new RegExp(reg)` 处理 */
const reviveRegex = (rule: BaselineRule): RegExp => {
  if (rule.regType !== 'RegExp') return new RegExp(rule.reg)
  const end = rule.reg.lastIndexOf('/')
  return new RegExp(rule.reg.slice(1, end), rule.reg.slice(end + 1))
}
/** 本插件 apps 的入队顺序：loadAppsFrom 按文件名排序后定义 `apps` 的键，宿主 importPlugin 照键序同步入队 */
const APP_FILES = readdirSync(fileURLToPath(new URL('../../src/apps/', import.meta.url)))
  .filter(file => file.endsWith('.ts'))
  .map(file => file.replace(/\.ts$/, '.js'))
  .sort(compareAppFilenames)
  .map(file => file.replace(/\.js$/, ''))

const DEFAULT_APP = YAML.parse(readRepoFile('config/default_config/app.yaml')) as AppConfig

/**
 * 按出厂配置求出一个 app 构造函数里 `priority:` 的真实值。
 * @param app `src/apps/` 下的文件名（不带扩展名）
 * @returns 生产环境下的优先级
 * @throws 源码里的写法不是数字字面量也不是 isDefaultTool 三元式时，提醒这里要跟着补
 */
const productionPriority = (app: string): number => {
  const lines = [...readRepoFile(`src/apps/${app}.ts`).matchAll(/^\s*priority: (.+?),?\r?$/gm)].map(match => match[1] ?? '')
  if (lines.length !== 1) throw new Error(`${app}.ts 里 priority: 出现了 ${lines.length} 次`)
  const expression = lines[0] ?? ''
  if (/^\d+$/.test(expression)) return Number(expression)
  // tools.ts 在构造函数里先取 `const app = Config.app`，与直接读 Config.app 等价
  if (['isDefaultTool(Config.app) ? -Infinity : Config.app.priority', 'isDefaultTool(app) ? -Infinity : app.priority'].includes(expression)) {
    return isDefaultTool(DEFAULT_APP) ? -Infinity : Number(DEFAULT_APP.priority)
  }
  throw new Error(`${app}.ts 的 priority 写法没建模：${expression}`)
}

/** 派发链上的一条规则 */
interface ChainRule {
  id: string
  reg: RegExp
  permission: string | null
}

/**
 * 按宿主顺序把全部 `rule[]` 摊平。
 * @param priorityOf 每个 app 的优先级
 * @returns 派发顺序下的规则链
 */
const buildChain = (priorityOf: (app: string) => number): ChainRule[] =>
  APP_FILES
    .map((app, loadIndex) => ({ app, loadIndex, priority: priorityOf(app) }))
    // loadIndex 兜底等价于宿主的稳定排序：同优先级保持入队顺序
    .sort((left, right) => (left.priority < right.priority ? -1 : left.priority > right.priority ? 1 : left.loadIndex - right.loadIndex))
    .flatMap(({ app }) => {
      const contract = baseline[app]
      if (!contract) throw new Error(`契约基线里没有 ${app}`)
      return contract.rule.map(rule => ({ id: `${app}.${rule.fnc}`, reg: reviveRegex(rule), permission: rule.permission }))
    })

const CHAIN = buildChain(productionPriority)

/** 派发链折回 app 级的先后次序 */
const appOrder = (chain: ChainRule[]): string[] => [...new Set(chain.map(rule => rule.id.slice(0, rule.id.indexOf('.'))))]
/** 发命令的人 */
interface Sender {
  isMaster: boolean
  /** `Common.getReplyMessage` 从引用或二维码里取出的文本；没有引用时它原样返回 msg，imageQrCode 无引用信号也 false */
  resolved?: string
  /** 事件上带着服务端下发的 B站小程序 `ark_data`；手打的卡片文字没有它 */
  arkCard?: boolean
}

const MASTER: Sender = { isMaster: true }
const MEMBER: Sender = { isMaster: false }

const ALL_PLATFORMS: ReadonlySet<SupportedPlatform> = new Set(['douyin', 'bilibili', 'kuaishou', 'xiaohongshu'])

const hasNoLink = (text: string): boolean => extractSupportedLinks(text, ALL_PLATFORMS).length === 0

/**
 * handler 什么时候 `return false` 交还宿主，逐条照抄源码里的判断；没登记的 handler 一律当作接走。
 * 只建模由消息内容决定的分支，网络失败之类的运行时分支不在遮挡讨论范围内。
 */
const HANDS_OFF: Record<string, (msg: string, sender: Sender) => boolean> = {
  // admin.ts ConfigSetting：没解析出命令就交出去
  'admin.ConfigSetting': msg => parseSettingCommand(msg) === undefined,
  // tools.ts 四个平台入口都是 dispatchLinks(e, e.msg)，一条链接都抽不出就 false
  'tools.douyin': hasNoLink,
  'tools.bilibili': hasNoLink,
  'tools.kuaishou': hasNoLink,
  'tools.xiaohongshu': hasNoLink,
  // tools.ts qqbotBiliCard：只认服务端下发的 ark_data，手打的卡片文字读不到卡片，纯文本永远交出去
  'tools.qqbotBiliCard': (_msg, sender) => sender.arkCard !== true,
  // tools.ts imageQrCode：无引用信号、取不到新文本或文本没变就 false，变了再交给 dispatchLinks
  'tools.imageQrCode': (msg, sender) => {
    const resolved = sender.resolved ?? msg
    return !resolved || resolved === msg || hasNoLink(resolved)
  },
  // update.ts：这三个非主人直接 false，让后面的插件有机会处理
  'update.update': (_msg, sender) => !sender.isMaster,
  'update.updateHelp': (_msg, sender) => !sender.isMaster,
  'update.checkUpdate': (_msg, sender) => !sender.isMaster
}

/** 一条消息走完派发链的结果 */
interface Dispatch {
  /** 正则命中的全部规则，按派发顺序 */
  hits: string[]
  /** 命中后 handler 返回 false、把消息交出去的规则 */
  passed: string[]
  /** 接走消息的规则；null 表示整条链都没接，交还宿主给别的插件 */
  handler: string | null
  /** 正则命中但权限不过，宿主回「暂无权限」后结束派发 */
  denied: string | null
}

/**
 * 照 `deal()` 的规则循环走一遍。
 * @param msg 宿主拼好的 `e.msg`；纯图片消息没有 text 段，它就是 undefined
 * @param sender 发命令的人
 * @param chain 派发链
 * @returns 派发结果
 */
const dispatch = (msg: string | undefined, sender: Sender = MASTER, chain: ChainRule[] = CHAIN): Dispatch => {
  // RegExp#test 对 undefined 做 ToString，宿主那边测的是字面量 'undefined'
  const tested = String(msg)
  const hits = chain.filter(rule => rule.reg.test(tested)).map(rule => rule.id)
  const result: Dispatch = { hits, passed: [], handler: null, denied: null }
  for (const rule of chain) {
    if (!rule.reg.test(tested)) continue
    if (rule.permission === 'master' && !sender.isMaster) {
      result.denied = rule.id
      return result
    }
    // handler 里一律是 `e.msg || ''`
    if (HANDS_OFF[rule.id]?.(msg ?? '', sender) === true) {
      result.passed.push(rule.id)
      continue
    }
    result.handler = rule.id
    return result
  }
  return result
}
const DOUYIN_VIDEO = 'https://v.douyin.com/iRNBho6u/'
const DOUYIN_LIVE = 'https://live.douyin.com/123456789'
const BILIBILI_LIVE = 'https://live.bilibili.com/21452505'
const B23 = 'https://b23.tv/abc123'

/** 帮助菜单里每个标题照着发出的样例，与它应该落到的 handler（帮助是 `src/module/help/content.ts` 的 title） */
const HELP_SAMPLES: Array<[title: string, message: string, handler: string]> = [
  ['自动识别分享链接进行解析', `7.43 复制打开抖音，看看作品 ${DOUYIN_VIDEO}`, 'tools.douyin'],
  ['自动识别分享链接进行解析', 'https://www.bilibili.com/video/BV1xx411c7mD', 'tools.bilibili'],
  ['自动识别分享链接进行解析', 'BV1xx411c7mD', 'tools.bilibili'],
  ['自动识别分享链接进行解析', 'av170001', 'tools.bilibili'],
  ['自动识别分享链接进行解析', 'https://www.kuaishou.com/short-video/3xabc', 'tools.kuaishou'],
  ['自动识别分享链接进行解析', 'http://xhslink.com/a/AbCdEf', 'tools.xiaohongshu'],
  ['「#解析」「#kkk解析」「#弹幕解析」', '#解析', 'tools.prefix'],
  ['「#解析」「#kkk解析」「#弹幕解析」', '#kkk解析', 'tools.prefix'],
  ['「#解析」「#kkk解析」「#弹幕解析」', '#弹幕解析', 'tools.prefix'],
  ['「#解析」「#kkk解析」「#弹幕解析」', `#弹幕解析 ${B23}`, 'tools.prefix'],
  ['「#解析」「#kkk解析」「#弹幕解析」', `#弹幕解析 ${DOUYIN_VIDEO}`, 'tools.prefix'],
  ['#kkk录直播 + 直播间链接', `#kkk录直播 ${DOUYIN_LIVE}`, 'tools.recordLive'],
  ['#kkk录直播 + 直播间链接', `#kkk录直播 ${BILIBILI_LIVE}`, 'tools.recordLive'],
  ['#kkk录直播 + 直播间链接', '#kkk录直播', 'tools.recordLive'],
  ['#kkk解析统计', '#kkk解析统计', 'statistics.groupStatistics'],
  ['#kkk全局解析统计', '#kkk全局解析统计', 'statistics.globalStatistics'],
  ['#抖音/B站推送列表', '#抖音推送列表', 'push.pushlist'],
  ['#抖音/B站推送列表', '#B站推送列表', 'push.pushlist'],
  ['#抖音/B站推送列表', '抖音推送列表', 'push.pushlist'],
  ['#抖音/B站推送列表', 'B站推送列表', 'push.pushlist'],
  ['#抖音/B站推送列表', 'b站推送列表', 'push.pushlist'],
  ['#抖音/B站全部?强制推送', '#抖音强制推送', 'push.forcePush'],
  ['#抖音/B站全部?强制推送', '#B站全部强制推送', 'push.forcePush'],
  ['#设置抖音/B站推送 开启/关闭', '#设置抖音推送 开启', 'push.setdyPush'],
  ['#设置抖音/B站推送 开启/关闭', '#设置B站推送 关闭', 'push.setbiliPush'],
  ['#kkk推送全局忽略 + 链接', `#kkk推送全局忽略 ${DOUYIN_VIDEO}`, 'push.globalIgnore'],
  ['#kkk推送全局忽略 + 链接', '#kkk推送全局忽略 https://t.bilibili.com/1000000000000000001', 'push.globalIgnore'],
  ['#设置抖音推送 + 抖音号', '#设置抖音推送 123456789', 'push.setdyPush'],
  ['#设置B站推送 + UP主UID', '#设置B站推送 UID:12345', 'push.setbiliPush'],
  ['#设置抖音推送 + 抖音号', '#订阅抖音推送 123456789', 'push.setdyPush'],
  ['#设置B站推送 + UP主UID', '#订阅B站推送UID:12345', 'push.setbiliPush'],
  ['#设置B站推送 + UP主UID', '#订阅b站推送 12345', 'push.setbiliPush'],
  ['#设置抖音/B站推送 开启/关闭', '#订阅抖音推送 开启', 'push.setdyPush'],
  ['#设置抖音/B站推送 开启/关闭', '#订阅B站推送 关闭', 'push.setbiliPush'],
  ['#kkk设置推送机器人 + Bot ID', '#kkk设置推送机器人 123456', 'push.changeBotID'],
  ['#抖音登录', '#抖音登录', 'cookie.loginDouyin'],
  ['#B站登录', '#B站登录', 'cookie.loginBilibili'],
  ['#B站登录', '#b站扫码登录', 'cookie.loginBilibili'],
  ['#kkk登录', '#kkk登录', 'qrlogin.appLogin'],
  ['#kkk设置 + 项名 + 值', '#kkk设置渲染精度 120', 'admin.ConfigSetting'],
  ['#kkk设置 + 项名 + 值', '#kkk设置', 'admin.index_Settings'],
  ['#kkk版本', '#kkk版本', 'help.version'],
  ['#kkk更新日志', '#kkk更新日志', 'update.updateLog'],
  ['「#kkk更新」「#kkk强制更新」', '#kkk更新', 'update.update'],
  ['「#kkk更新」「#kkk强制更新」', '#kkk强制更新', 'update.update'],
  ['#kkk更新帮助', '#kkk更新帮助', 'update.updateHelp']
]

/** 帮助菜单里不是聊天命令的条目 */
const NON_COMMAND_HELP_TITLES = ['锅巴面板']

/** `src/` 回复文案里「#…」形式的命令提示（帮助菜单除外）照着发出的样例 */
const PROMPT_SAMPLES: Record<string, [message: string, handler: string]> = {
  '#解析': ['#解析', 'tools.prefix'],
  '#kkk设置抖音推送开启': ['#kkk设置抖音推送开启', 'admin.ConfigSetting'],
  '#kkk设置B站推送开启': ['#kkk设置B站推送开启', 'admin.ConfigSetting'],
  '#设置抖音推送 + 抖音号': ['#设置抖音推送 123456789', 'push.setdyPush'],
  '#设置B站推送 + 用户UID': ['#设置B站推送 12345', 'push.setbiliPush'],
  '#设置B站推送 + UP主UID': ['#设置B站推送 UID:12345', 'push.setbiliPush'],
  '#设置抖音ck': ['#设置抖音ck', 'cookie.setCookie'],
  '#设置B站ck': ['#设置B站ck', 'cookie.setCookie'],
  '#B站登录': ['#B站登录', 'cookie.loginBilibili']
}

/** 帮助与提示文案都没写、但 `rule[]` 公开着的命令 */
const EXTRA_SAMPLES: Array<[message: string, handler: string, sender?: Sender]> = [
  ['#kkk帮助', 'help.help'],
  ['kkk帮助', 'help.help'],
  ['#kkk检查更新', 'update.checkUpdate'],
  ['#kkk删除缓存', 'admin.deltemp'],
  ['#kkk重载', 'admin.hotReload'],
  ['#kkk设置快手ck', 'cookie.setCookie'],
  ['#kkk设置小红书ck', 'cookie.setCookie'],
  ['#kkk设置 b站ck', 'cookie.setCookie'],
  ['#B站续期', 'cookie.refreshBilibili'],
  ['#快手登录', 'cookie.loginKuaishou'],
  ['#小红书扫码登录', 'cookie.loginXiaohongshu'],
  ['#kkk设置不存在的项 开启', 'admin.settingNotFound'],
  // testPush.ts 的 HELP 文案；带链接的两条同时命中 tools 的平台规则，见 OVERLAPS
  ['#测试抖音作品推送', 'testPush.testDouyinPush'],
  [`#测试抖音作品推送 ${DOUYIN_VIDEO}`, 'testPush.testDouyinPush'],
  [`#测试抖音直播状态推送 ${DOUYIN_LIVE}`, 'testPush.testDouyinPush'],
  ['#BGM7123456789012345678', 'tools.uploadRecord'],
  // 引用了一条带链接的消息、自己没打字：宿主的 msg 是空串
  ['', 'tools.imageQrCode', { isMaster: true, resolved: DOUYIN_VIDEO }],
  // QQBot 私聊直接发B站小程序卡片：宿主的 msg 是卡片 content 拼成的文本
  ['[卡片消息] 小程序\n摘要: 示例视频标题甲\nsource: 哔哩哔哩', 'tools.qqbotBiliCard', { isMaster: true, arkCard: true }]
]

const POSITIVE: Array<{ message: string, handler: string, sender: Sender }> = [
  ...HELP_SAMPLES.map(([, message, handler]) => ({ message, handler, sender: MASTER })),
  ...Object.values(PROMPT_SAMPLES).map(([message, handler]) => ({ message, handler, sender: MASTER })),
  ...EXTRA_SAMPLES.map(([message, handler, sender]) => ({ message, handler, sender: sender ?? MASTER }))
]
/** 一条消息命中多条规则的情形：hits 是派发顺序下的全部命中，passed 是先命中、返回 false 交出去的那几条 */
interface Overlap {
  message: string
  sender: Sender
  hits: string[]
  passed: string[]
  handler: string | null
  why: string
}

/** 合法重叠：要么排在前面的规则就是这条命令的正主，要么前面那条对这条消息返回 false 交了出去 */
const OVERLAPS: Overlap[] = [
  {
    message: `#kkk录直播 ${DOUYIN_LIVE}`,
    sender: MASTER,
    hits: ['tools.recordLive', 'tools.douyin'],
    passed: [],
    handler: 'tools.recordLive',
    why: '同一 app 内按 rule[] 数组顺序试，recordLive 写在 ...generateRules() 前面；被挡住的平台规则对录直播命令本来就是错的去处'
  },
  {
    message: `#kkk录直播 ${BILIBILI_LIVE}`,
    sender: MASTER,
    hits: ['tools.recordLive', 'tools.bilibili'],
    passed: [],
    handler: 'tools.recordLive',
    why: '同上，B站直播间'
  },
  {
    message: `#kkk推送全局忽略 ${DOUYIN_VIDEO}`,
    sender: MASTER,
    hits: ['push.globalIgnore', 'tools.douyin'],
    passed: [],
    handler: 'push.globalIgnore',
    why: 'push 与 tools 同为 -Infinity（defaulttool 关掉时同为 Config.app.priority），平局按入队顺序，push.js 排在 tools.js 前；见「派发顺序」里钉住的那条'
  },
  {
    message: '#kkk推送全局忽略 https://t.bilibili.com/1000000000000000001',
    sender: MASTER,
    hits: ['push.globalIgnore', 'tools.bilibili'],
    passed: [],
    handler: 'push.globalIgnore',
    why: '同上，B站动态'
  },
  {
    message: `#解析 ${DOUYIN_VIDEO}`,
    sender: MASTER,
    hits: ['tools.prefix', 'tools.douyin'],
    passed: [],
    handler: 'tools.prefix',
    why: 'prefix 排在平台规则前；getReplyMessage 见正文含链接就原样返回，dispatchLinks 拿到同一段正文、forceBurnDanmaku 为 false，结果与平台规则接走时一样'
  },
  {
    message: `#kkk解析 ${B23}`,
    sender: MASTER,
    hits: ['tools.prefix', 'tools.bilibili'],
    passed: [],
    handler: 'tools.prefix',
    why: '同上，B站短链'
  },
  {
    message: '#解析 我在 bilibili.com 上看到的',
    sender: MASTER,
    hits: ['tools.prefix', 'tools.bilibili'],
    passed: [],
    handler: 'tools.prefix',
    why: 'prefix 先命中就去读引用；被挡住的 tools.bilibili 只认 host、抽不出链接，本来也会交给 prefix'
  },
  {
    message: '#测试抖音直播状态推送 live.douyin.com',
    sender: MASTER,
    hits: ['testPush.testDouyinPush', 'tools.douyin'],
    passed: [],
    handler: 'testPush.testDouyinPush',
    why: 'testPush 与 tools 同为 -Infinity、testPush.js 先入队；只有 host、抽不出链接，testPush 回「请在命令后提供…链接」'
  },
  {
    message: `#测试抖音作品推送 ${DOUYIN_VIDEO}`,
    sender: MASTER,
    hits: ['testPush.testDouyinPush', 'tools.douyin'],
    passed: [],
    handler: 'testPush.testDouyinPush',
    why: '与 tools 同为 -Infinity，testPush.js 先入队；被挡住的平台规则对测试推送命令是错的去处'
  },
  {
    message: `#测试抖音直播状态推送 ${DOUYIN_LIVE}`,
    sender: MASTER,
    hits: ['testPush.testDouyinPush', 'tools.douyin'],
    passed: [],
    handler: 'testPush.testDouyinPush',
    why: '同上，直播状态推送预览'
  },
  {
    message: `#弹幕解析 ${B23}`,
    sender: MASTER,
    hits: ['tools.prefix', 'tools.bilibili'],
    passed: [],
    handler: 'tools.prefix',
    why: 'prefix 排在平台规则前，forceBurnDanmaku 才能带上；平台入口的 dispatchLinks 不传这个开关'
  },
  {
    message: `#弹幕解析 ${DOUYIN_VIDEO}`,
    sender: MASTER,
    hits: ['tools.prefix', 'tools.douyin'],
    passed: [],
    handler: 'tools.prefix',
    why: '同上，抖音'
  }
]
/** 帮助菜单每个条目的标题与 roles 源码（`pushRole(...)` 出厂按 master 算） */
const HELP_ITEMS = [...readRepoFile('src/module/help/content.ts').matchAll(/title: '([^']+)',\r?\n(?:\s*\/\/[^\n]*\n)*\s*description:[\s\S]*?roles: ([^\r\n]+)/g)]
  .map(match => ({ title: match[1] ?? '', roles: match[2] ?? '' }))

describe('派发顺序（按生产优先级，不按基线替身）', () => {
  it('基线 app 集合就是 src/apps 下的全部文件', () => {
    expect(Object.keys(baseline).sort()).toEqual([...APP_FILES].sort())
  })

  it('出厂配置让 tools / push / testPush 走 -Infinity，基线里的 500 只是 defaulttool: false 的替身', () => {
    expect(isDefaultTool(DEFAULT_APP)).toBe(true)
    for (const app of ['tools', 'push', 'testPush']) {
      expect(productionPriority(app), app).toBe(-Infinity)
      expect(baseline[app]?.priority, app).toBe('500')
    }
  })

  it('其余 app 的优先级是源码里的数字字面量，与基线一致', () => {
    for (const app of APP_FILES.filter(name => name !== 'tools' && name !== 'push' && name !== 'testPush')) {
      expect(String(productionPriority(app)), app).toBe(baseline[app]?.priority)
    }
  })

  it('基线里 tools 的规则集就是出厂配置下的那套', () => {
    expect(isVideoToolEnabled(DEFAULT_APP)).toBe(true)
    for (const platform of ['douyin', 'bilibili', 'kuaishou', 'xiaohongshu']) {
      const config = YAML.parse(readRepoFile(`config/default_config/${platform}.yaml`)) as { switch?: boolean }
      expect(config.switch, platform).toBe(true)
    }
    expect(baseline.tools?.rule.map(rule => rule.fnc)).toEqual(['recordLive', 'prefix', 'qqbotBiliCard', 'douyin', 'bilibili', 'kuaishou', 'xiaohongshu', 'imageQrCode', 'uploadRecord'])
  })

  it('生产派发顺序：push、testPush、tools 同为 -Infinity，按文件名入队，其后按数字升序、平局按文件名', () => {
    expect(appOrder(CHAIN)).toEqual(['push', 'testPush', 'tools', 'admin', 'cookie', 'qrlogin', 'update', 'help', 'statistics'])
  })

  it('换成基线替身值排序，app 次序就不同：用哪套优先级真会改结论', () => {
    const standIn = buildChain(app => Number(baseline[app]?.priority))
    expect(appOrder(standIn)).toEqual(['admin', 'cookie', 'qrlogin', 'push', 'testPush', 'tools', 'update', 'help', 'statistics'])
    const production = appOrder(CHAIN)
    expect(production.indexOf('tools')).toBeLessThan(production.indexOf('admin'))
    // admin 先于 push 时设置兜底照样不遮 #kkk设置推送机器人：两条正则结构互斥，不靠次序
    expect(dispatch('#kkk设置推送机器人 1', MASTER, standIn)).toMatchObject({ hits: ['push.changeBotID'], handler: 'push.changeBotID' })
  })

  it('模型的前提：权限只有 master / all / 不设，规则上没有单独的 event', () => {
    for (const rule of CHAIN) expect(['master', 'all', null], rule.id).toContain(rule.permission)
    for (const app of APP_FILES) {
      expect(readRepoFile(`src/apps/${app}.ts`).match(/^\s*event: /gm), app).toHaveLength(1)
    }
  })
})
describe('正向：公开命令照发，第一个接走的是预期 handler', () => {
  it('帮助菜单每个条目都登记了样例', () => {
    // 自检抽取正则没漏条目：逐行数条目的 description，HelpItem 接口那行类型声明不算
    expect(HELP_ITEMS).toHaveLength(readRepoFile('src/module/help/content.ts').match(/^\s*description: (?!string\r?$)/gm)?.length ?? -1)
    const sampled = new Set([...HELP_SAMPLES.map(([title]) => title), ...NON_COMMAND_HELP_TITLES])
    expect([...sampled].sort()).toEqual(HELP_ITEMS.map(item => item.title).sort())
  })

  it('回复文案里每条「#…」命令提示都登记了样例', () => {
    const hints = new Set<string>()
    for (const file of readdirSync(fileURLToPath(new URL('../../src/', import.meta.url)), { recursive: true, encoding: 'utf8' })) {
      const path = file.replaceAll('\\', '/')
      if (!/\.tsx?$/.test(path) || path === 'module/help/content.ts') continue
      for (const match of readRepoFile(`src/${path}`).matchAll(/「(#[^」]+)」/g)) hints.add(match[1] ?? '')
    }
    expect([...hints].sort()).toEqual(Object.keys(PROMPT_SAMPLES).sort())
  })

  it.each(POSITIVE)('$message → $handler', ({ message, handler, sender }) => {
    const result = dispatch(message, sender)
    expect(result.denied).toBeNull()
    expect(result.handler).toBe(handler)
    if (result.hits.length === 1) return
    const overlap = OVERLAPS.find(item => item.message === message && item.sender === sender)
    expect(overlap, `命中了 ${result.hits.join(' → ')}，要在 OVERLAPS 里登记并写明理由`).toBeDefined()
  })

  it('每条规则都至少被一条样例接到，没有永远轮不到的规则', () => {
    const winners = new Set(POSITIVE.map(({ message, sender }) => dispatch(message, sender).handler))
    expect(CHAIN.map(rule => rule.id).filter(id => !winners.has(id))).toEqual([])
  })

  it('普通群员能看到的帮助条目，群员发也落到同一个 handler，不被主人专属规则回「暂无权限」', () => {
    const memberTitles = HELP_ITEMS.filter(item => item.roles.includes("'member'")).map(item => item.title)
    expect(memberTitles.length).toBeGreaterThan(0)
    for (const [title, message, handler] of HELP_SAMPLES.filter(([title]) => memberTitles.includes(title))) {
      expect(dispatch(message, MEMBER), `${title}：${message}`).toMatchObject({ handler, denied: null })
    }
  })
})

describe('合法重叠（显式登记，每条都写明理由）', () => {
  it.each(OVERLAPS)('$message → $handler', ({ message, sender, hits, passed, handler, why }) => {
    expect(why).not.toBe('')
    expect(dispatch(message, sender)).toEqual({ hits, passed, handler, denied: null })
  })
})

/** 非主人发主人命令：要么交还宿主（handler 返回 false），要么在第一条命中处回「暂无权限」 */
const MEMBER_FALLBACKS: Array<{ message: string, expected: Dispatch }> = [
  { message: '#kkk更新', expected: { hits: ['update.update'], passed: ['update.update'], handler: null, denied: null } },
  { message: '#kkk强制更新', expected: { hits: ['update.update'], passed: ['update.update'], handler: null, denied: null } },
  { message: '#kkk更新帮助', expected: { hits: ['update.updateHelp'], passed: ['update.updateHelp'], handler: null, denied: null } },
  { message: '#kkk检查更新', expected: { hits: ['update.checkUpdate'], passed: ['update.checkUpdate'], handler: null, denied: null } },
  { message: '#kkk设置渲染精度 120', expected: { hits: ['admin.ConfigSetting'], passed: [], handler: null, denied: 'admin.ConfigSetting' } },
  { message: '#kkk全局解析统计', expected: { hits: ['statistics.globalStatistics'], passed: [], handler: null, denied: 'statistics.globalStatistics' } },
  // 权限不过就结束派发，后面命中的平台规则不会再试
  {
    message: `#kkk推送全局忽略 ${DOUYIN_VIDEO}`,
    expected: { hits: ['push.globalIgnore', 'tools.douyin'], passed: [], handler: null, denied: 'push.globalIgnore' }
  },
  // 测试推送是主人专用：群员带链接发也回「暂无权限」，不落到普通解析
  {
    message: `#测试抖音作品推送 ${DOUYIN_VIDEO}`,
    expected: { hits: ['testPush.testDouyinPush', 'tools.douyin'], passed: [], handler: null, denied: 'testPush.testDouyinPush' }
  }
]

describe('非主人发主人命令', () => {
  it.each(MEMBER_FALLBACKS)('$message', ({ message, expected }) => {
    expect(dispatch(message, MEMBER)).toEqual(expected)
  })
})
describe('反例：会匹配空串的 imageQrCode', () => {
  it('纯图片消息没有 text 段，宿主的 msg 是 undefined，测的是字面量 "undefined"：整条链一条都不中', () => {
    expect(dispatch(undefined)).toEqual({ hits: [], passed: [], handler: null, denied: null })
  })

  it('空串（只有空白 text 段、@ 加图、被 botAlias 剥光）全链只有 imageQrCode 中；没引用就交还宿主', () => {
    expect(dispatch('')).toEqual({ hits: ['tools.imageQrCode'], passed: ['tools.imageQrCode'], handler: null, denied: null })
  })

  it('字面量「[图片]」同样只有 imageQrCode 中，没引用就交还宿主', () => {
    expect(dispatch('[图片]')).toEqual({ hits: ['tools.imageQrCode'], passed: ['tools.imageQrCode'], handler: null, denied: null })
  })

  it('空串但引用里没有链接（二维码不是平台链接、或引用的是普通文字）也交还宿主', () => {
    expect(dispatch('', { isMaster: true, resolved: '今天天气不错' })).toMatchObject({ handler: null, passed: ['tools.imageQrCode'] })
  })
})

describe('反例：私聊直发卡片的 qqbotBiliCard', () => {
  it('手打的 B站卡片文字：卡片规则先于快手 routeHint 试，读不到 ark_data 交出去，整条链交还宿主', () => {
    expect(dispatch('[卡片消息] 小程序\n摘要: 快手达人合集 快手\nsource: 哔哩哔哩')).toEqual({
      hits: ['tools.qqbotBiliCard', 'tools.kuaishou'],
      passed: ['tools.qqbotBiliCard', 'tools.kuaishou'],
      handler: null,
      denied: null
    })
  })
})

describe('反例：#kkk解析统计 只靠 prefix 的 (?![一-龥]) 才没被抢', () => {
  const prefix = baseline.tools?.rule.find(rule => rule.fnc === 'prefix')

  it('基线里 prefix 确实带着这个前瞻', () => {
    expect(prefix?.reg).toBe('/^#?(解析|kkk解析|弹幕解析)(?![一-龥])/')
  })

  it('有前瞻：落到 statistics.groupStatistics', () => {
    expect(dispatch('#kkk解析统计')).toMatchObject({ hits: ['statistics.groupStatistics'], handler: 'statistics.groupStatistics' })
  })

  it('去掉前瞻的副本：tools.prefix（-Infinity）先命中且无条件 return true，统计卡片永远出不来', () => {
    const unguarded = CHAIN.map(rule => rule.id === 'tools.prefix'
      ? { ...rule, reg: new RegExp(rule.reg.source.replace('(?![一-龥])', ''), rule.reg.flags) }
      : rule)
    expect(unguarded.find(rule => rule.id === 'tools.prefix')?.reg.source).toBe('^#?(解析|kkk解析|弹幕解析)')
    expect(dispatch('#kkk解析统计', MASTER, unguarded)).toMatchObject({
      hits: ['tools.prefix', 'statistics.groupStatistics'],
      handler: 'tools.prefix'
    })
  })
})

describe('反例：-Infinity 的链接解析与 # 命令', () => {
  const PLATFORM_RULES = ['tools.douyin', 'tools.bilibili', 'tools.kuaishou', 'tools.xiaohongshu']

  it('不带链接的 # 命令一条平台规则都不中，抢不走 #kkk… 命令', () => {
    for (const { message } of POSITIVE.filter(({ message }) => message.startsWith('#') && hasNoLink(message))) {
      expect(dispatch(message).hits.filter(id => PLATFORM_RULES.includes(id)), message).toEqual([])
    }
  })

  it('带链接的 # 命令去哪儿全部登记过：都登记在合法重叠里', () => {
    const registered = new Set(OVERLAPS.map(item => item.message))
    const linked = [...POSITIVE, ...OVERLAPS].map(item => item.message).filter(message => message.startsWith('#') && !hasNoLink(message))
    expect(linked.length).toBeGreaterThan(0)
    for (const message of linked) {
      expect(dispatch(message).hits.length, message).toBeGreaterThan(1)
      expect(registered.has(message), message).toBe(true)
    }
  })

  it('平台规则抽不出链接就交出去：只有 host 的正文整条链无人接走，交还宿主', () => {
    expect(dispatch('我在 bilibili.com 上看到的')).toEqual({ hits: ['tools.bilibili'], passed: ['tools.bilibili'], handler: null, denied: null })
  })
})

describe('变异钉：两处靠排列次序成立的归属', () => {
  it('prefix 挪回平台规则之后的副本：#弹幕解析 带链接被 tools.bilibili 接走，forceBurnDanmaku 丢失', () => {
    const prefix = CHAIN.filter(rule => rule.id === 'tools.prefix')
    const rest = CHAIN.filter(rule => rule.id !== 'tools.prefix')
    const anchor = rest.findIndex(rule => rule.id === 'tools.imageQrCode')
    expect(prefix).toHaveLength(1)
    expect(anchor).toBeGreaterThan(-1)
    const demoted = [...rest.slice(0, anchor + 1), ...prefix, ...rest.slice(anchor + 1)]
    expect(dispatch(`#弹幕解析 ${B23}`, MASTER, demoted)).toMatchObject({ hits: ['tools.bilibili', 'tools.prefix'], handler: 'tools.bilibili' })
  })

  it('testPush 排到 tools 之后的副本（模拟改名后入队顺序变了）：带链接的测试推送被 tools.douyin 接走', () => {
    const testPush = CHAIN.filter(rule => rule.id.startsWith('testPush.'))
    const rest = CHAIN.filter(rule => !rule.id.startsWith('testPush.'))
    const lastTools = rest.findLastIndex(rule => rule.id.startsWith('tools.'))
    expect(testPush.length).toBeGreaterThan(0)
    const reordered = [...rest.slice(0, lastTools + 1), ...testPush, ...rest.slice(lastTools + 1)]
    expect(dispatch(`#测试抖音作品推送 ${DOUYIN_VIDEO}`, MASTER, reordered)).toMatchObject({ hits: ['tools.douyin', 'testPush.testDouyinPush'], handler: 'tools.douyin' })
  })
})

describe('反例：推送列表的 # 可省，但仍锚在整句上', () => {
  it.each(['我想看抖音推送列表', '抖音推送列表呢', '#抖音推送列表 1'])('%s 一条规则都不中', message => {
    expect(dispatch(message)).toEqual({ hits: [], passed: [], handler: null, denied: null })
  })
})
