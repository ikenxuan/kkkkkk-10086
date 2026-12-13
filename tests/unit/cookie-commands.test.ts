/**
 * ck 录入与扫码登录命令的行为。
 *
 * 派发照宿主 loader：取第一条 `reg.test(msg)` 为真的 rule 调它的 fnc，下一条消息经 `dispatchWithContext` 走上下文钩子。
 * 不按方法名调，命令换 app、换方法名时用例只换被测类。`Config` 全部替身：真 Config 的 `modify` 会改写用户的 cookies.yaml。
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dispatchWithContext, PluginContextDouble, resetPluginContexts } from '../helpers/plugin-context'
import type { ContextEvent } from '../helpers/plugin-context'

const doubles = vi.hoisted(() => {
  const modify = vi.fn<(name: string, key: string, value: unknown) => boolean>(() => true)
  return {
    modify,
    config: {
      modify,
      app: { removeCache: false },
      bilibili: {} as { loginPerm?: string },
      douyin: {} as { loginPerm?: string },
      kuaishou: {} as { loginPerm?: string },
      xiaohongshu: {} as { loginPerm?: string }
    },
    bilibiliLogin: vi.fn(async (_e: unknown) => undefined),
    bilibiliRefreshLogin: vi.fn(async (_e: unknown) => undefined),
    dylogin: vi.fn(async (_e: unknown, _options: unknown) => undefined),
    kuaishouLogin: vi.fn(async (_e: unknown, _options: unknown) => true),
    xiaohongshuLogin: vi.fn(async (_e: unknown, _options: unknown) => true),
    image: vi.fn((file: unknown) => ({ type: 'image', file }))
  }
})

vi.mock('../../src/module/utils/config/Config', () => ({ default: doubles.config }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: vi.fn() }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
}))
vi.mock('../../src/module/utils/host/Common', () => ({ default: { tempDri: { images: '', video: '' } } }))
vi.mock('../../src/module/platform/bilibili/login', () => ({
  bilibiliLogin: doubles.bilibiliLogin,
  bilibiliRefreshLogin: doubles.bilibiliRefreshLogin
}))
vi.mock('../../src/module/platform/douyin/login', () => ({ dylogin: doubles.dylogin }))
vi.mock('../../src/module/platform/kuaishou/login', () => ({ kuaishouLogin: doubles.kuaishouLogin }))
vi.mock('../../src/module/platform/xiaohongshu/login', () => ({ xiaohongshuLogin: doubles.xiaohongshuLogin }))

Object.assign(globalThis, {
  plugin: PluginContextDouble as unknown as typeof plugin,
  segment: { image: doubles.image }
})
globalThis.logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

// 替身装好之后再导入：app 模块求值时就继承 `plugin`
const { kkkCookie: AppUnderTest } = await import('../../src/apps/cookie')
// 孤儿用例固定用 admin：它模拟的是旧 admin 留在 stateArr 里的上下文
const { kkkAdmin: LegacyAdmin } = await import('../../src/apps/admin')
interface Rule { reg: RegExp, fnc: string, permission?: string }
type AppInstance = PluginContextDouble & { rule: Rule[] } & Record<string, unknown>
const newApp = (): AppInstance => new AppUnderTest() as unknown as AppInstance

/** 从本测试文件的位置推插件根，不取 src 里的路径常量，免得自己对自己 */
const PLUGIN_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\\/g, '/').replace(/\/$/, '')

const SELF_ID = 10001
const USER_ID = 20002

const createEvent = (msg: unknown, extra: Record<string, unknown> = {}): ContextEvent & { reply: ReturnType<typeof vi.fn> } => ({
  self_id: SELF_ID,
  user_id: USER_ID,
  msg,
  isPrivate: false,
  isMaster: true,
  reply: vi.fn(async (_msg: unknown, _quote?: unknown, _data?: unknown) => ({ message_id: 'x' })),
  ...extra
})

/**
 * 照宿主 deal() 的 rule 循环派一条消息：每条消息新建实例，第一条命中的 rule 调它的 fnc。
 * @param e 消息事件
 * @param overrides 挂到实例上的额外成员；替身基类没有 `awaitContext`，要用的用例从这里补
 * @returns 命中的 rule 与 handler 返回值；没有命中时 rule 为 undefined
 */
const dispatchRule = async (e: ContextEvent, overrides: Record<string, unknown> = {}): Promise<{ rule: Rule | undefined, result: unknown }> => {
  const app = Object.assign(newApp(), { e }, overrides)
  const rule = app.rule.find(item => item.reg.test(String(e.msg)))
  if (!rule) return { rule, result: undefined }
  const handler = app[rule.fnc] as (e: ContextEvent) => unknown
  return { rule, result: await handler.call(app, e) }
}

const ruleOf = (fnc: string): Rule | undefined => newApp().rule.find(rule => rule.fnc === fnc)

const COOKIE_DOC = '教程：https://ikenxuan.github.io/kkkkkk-10086/docs/intro/other#%E9%85%8D%E7%BD%AE%E4%B8%8D%E5%90%8C%E5%B9%B3%E5%8F%B0%E7%9A%84-cookies'

/** 四平台的录入提示（逐字照 HEAD 的 admin.ts）、第二参与 cookies.yaml 键 */
const COOKIE_CASES: Array<{ command: string, prompt: unknown, quote: boolean, key: string }> = [
  { command: '#kkk设置抖音ck', prompt: `请在120秒内发送抖音ck\n${COOKIE_DOC}`, quote: true, key: 'douyin' },
  { command: '#kkk设置B站ck', prompt: `请在120秒内发送B站ck\n${COOKIE_DOC}`, quote: false, key: 'bilibili' },
  {
    command: '#kkk设置快手ck',
    prompt: ['请发送快手ck\n', '教程：https://docs.qq.com/doc/DRExRWUh1a3l4bnlI\n', { type: 'image', file: expect.any(String) }],
    quote: false,
    key: 'kuaishou'
  },
  { command: '#kkk设置小红书ck', prompt: '请在120秒内发送小红书ck', quote: false, key: 'xiaohongshu' }
]

beforeEach(() => {
  doubles.modify.mockReset().mockReturnValue(true)
  doubles.config.bilibili = {}
  doubles.config.douyin = {}
  doubles.config.kuaishou = {}
  doubles.config.xiaohongshu = {}
  doubles.bilibiliLogin.mockClear()
  doubles.bilibiliRefreshLogin.mockClear()
  doubles.dylogin.mockClear()
  doubles.kuaishouLogin.mockClear()
  doubles.xiaohongshuLogin.mockClear()
  doubles.image.mockClear()
})

afterEach(() => {
  resetPluginContexts()
  vi.restoreAllMocks()
})
describe('#设置xxck：录入提示与写入', () => {
  it.each(COOKIE_CASES)('$command：提示、写入 $key、回设置成功', async ({ command, prompt, quote, key }) => {
    const trigger = createEvent(command)
    const { rule, result } = await dispatchRule(trigger)
    expect(rule).toBeDefined()
    expect(result).toBe(true)
    expect(trigger.reply).toHaveBeenCalledExactlyOnceWith(prompt, quote, {})

    const next = createEvent('fake-cookie')
    await expect(dispatchWithContext(AppUnderTest, next)).resolves.toBe(true)
    expect(doubles.modify).toHaveBeenCalledExactlyOnceWith('cookies', key, 'fake-cookie')
    expect(next.reply).toHaveBeenCalledExactlyOnceWith('设置成功！', false, {})
    // 上下文已清空：再来一条消息不再被当成 ck
    await expect(dispatchWithContext(AppUnderTest, createEvent('普通消息'))).resolves.toBeUndefined()
  })

  it('#kkk设置 b站ck（设置后带空白、小写 b）同样走 B站', async () => {
    await dispatchRule(createEvent('#kkk设置 b站ck'))
    await dispatchWithContext(AppUnderTest, createEvent('fake-cookie'))
    expect(doubles.modify).toHaveBeenCalledExactlyOnceWith('cookies', 'bilibili', 'fake-cookie')
  })

  it('连发三轮（同一命令两次再换平台）各写各的键', async () => {
    for (const [command, key] of [['#kkk设置抖音ck', 'douyin'], ['#kkk设置抖音ck', 'douyin'], ['#设置小红书ck', 'xiaohongshu']] as const) {
      await dispatchRule(createEvent(command))
      await dispatchWithContext(AppUnderTest, createEvent(`fake-${key}`))
    }
    expect(doubles.modify.mock.calls).toEqual([
      ['cookies', 'douyin', 'fake-douyin'],
      ['cookies', 'douyin', 'fake-douyin'],
      ['cookies', 'xiaohongshu', 'fake-xiaohongshu']
    ])
  })

  it('先发 #设置抖音ck 再发 #设置B站ck：同名 saveCookie 盖掉旧上下文，ck 只写进 B站', async () => {
    await dispatchRule(createEvent('#设置抖音ck'))
    await dispatchRule(createEvent('#设置B站ck'))
    await dispatchWithContext(AppUnderTest, createEvent('fake-cookie'))
    expect(doubles.modify.mock.calls).toEqual([['cookies', 'bilibili', 'fake-cookie']])
  })

  it('modify 返回 false：回 cookies.yaml 写入失败，不回设置成功，上下文结束', async () => {
    doubles.modify.mockReturnValue(false)
    await dispatchRule(createEvent('#kkk设置抖音ck'))
    const next = createEvent('fake-cookie')
    await expect(dispatchWithContext(AppUnderTest, next)).resolves.toBe(true)
    expect(doubles.modify).toHaveBeenCalledExactlyOnceWith('cookies', 'douyin', 'fake-cookie')
    expect(next.reply).toHaveBeenCalledExactlyOnceWith('ck 没能写入 config/config/cookies.yaml，这个文件可能有语法错误，修好后再试', false, {})
    await expect(dispatchWithContext(AppUnderTest, createEvent('普通消息'))).resolves.toBeUndefined()
  })

  it.each([
    { label: '纯图片消息（宿主只拼 text 段，msg 为 undefined）', msg: undefined },
    { label: '只有空白的消息（TRSS 与 Miao 都先 trim 文字段，到这里是空串）', msg: '' }
  ])('$label：不写入、提示发文字，上下文保留，补发文字后照常写入', async ({ msg }) => {
    await dispatchRule(createEvent('#kkk设置B站ck'))
    const noText = createEvent(msg)
    await expect(dispatchWithContext(AppUnderTest, noText)).resolves.toBe(true)
    expect(doubles.modify).not.toHaveBeenCalled()
    expect(noText.reply).toHaveBeenCalledExactlyOnceWith('这条消息里没有文字，请把 ck 作为文字直接发送', false, {})

    const text = createEvent('fake-cookie')
    await expect(dispatchWithContext(AppUnderTest, text)).resolves.toBe(true)
    expect(doubles.modify).toHaveBeenCalledExactlyOnceWith('cookies', 'bilibili', 'fake-cookie')
    expect(text.reply).toHaveBeenCalledExactlyOnceWith('设置成功！', false, {})
  })

  it('快手教程图走插件 resources/image/pic1.png 的 file:// 绝对路径，文件真实存在', async () => {
    await dispatchRule(createEvent('#kkk设置快手ck'))
    expect(doubles.image).toHaveBeenCalledOnce()
    const file = String(doubles.image.mock.calls[0]![0])
    expect(file).toMatch(/^file:\/\//)
    expect(file).not.toContain('[object Object]')
    const local = file.slice('file://'.length)
    expect(local.replace(/\\/g, '/')).toBe(`${PLUGIN_ROOT}/resources/image/pic1.png`)
    expect(existsSync(local)).toBe(true)
  })
})
/** HEAD（ffaeb5a8）admin.ts 的四条 ck 正则，冻结成字面量，不从源码 import */
const LEGACY_COOKIE_RULES: Array<[RegExp, string]> = [
  [/^#?(kkk)?\s*设置抖音ck$/i, 'douyin'],
  [/^#?(kkk)?\s*设置\s*([Bb]站)ck$/i, 'bilibili'],
  [/^#?(kkk)?\s*设置快手ck$/i, 'kuaishou'],
  [/^#?(kkk)?\s*设置小红书ck$/i, 'xiaohongshu']
]

const PREFIXES = ['', '#', 'kkk', '#kkk', 'KKK', '#Kkk']
const SPACES = ['', ' ', '　', ' ', '\t']
const PLATFORMS = ['抖音', 'B站', 'b站', '快手', '小红书']
const CK_WORDS = ['ck', 'CK', 'Ck']
const SAMPLES = PREFIXES.flatMap(prefix => SPACES.flatMap(before => SPACES.flatMap(after => PLATFORMS.flatMap(platform =>
  CK_WORDS.map(ck => `${prefix}${before}设置${after}${platform}${ck}`)))))

describe('合并后的 ck 正则与原四条等价', () => {
  it('样例里每条：合并的那条命中 ⇔ 原四条之一命中，且写入的平台一致', async () => {
    const merged = ruleOf('setCookie')
    expect(merged, '被测类上没有 setCookie 规则').toBeDefined()
    let hitCount = 0
    for (const message of SAMPLES) {
      const legacy = LEGACY_COOKIE_RULES.filter(([reg]) => reg.test(message)).map(([, key]) => key)
      expect(legacy.length, message).toBeLessThanOrEqual(1)
      expect(merged!.reg.test(message), message).toBe(legacy.length === 1)
      if (legacy.length === 0) continue
      hitCount++
      doubles.modify.mockClear()
      await dispatchRule(createEvent(message))
      await dispatchWithContext(AppUnderTest, createEvent('fake-cookie'))
      expect(doubles.modify.mock.calls, message).toEqual([['cookies', legacy[0], 'fake-cookie']])
    }
    // 6 前缀 × 5 前置空白 × 3 ck 写法 × (抖音/快手/小红书 3 × 1 + B站两种写法 2 × 5 种后置空白)
    expect(hitCount).toBe(1170)
  })
})

describe('热重载孤儿：旧 admin 的 conKey 下留着 savedyck 上下文', () => {
  it('admin 上已没有 savedyck：下一条消息在上下文钩子处抛 TypeError，ck 不写入', async () => {
    const stale = Object.assign(new LegacyAdmin() as unknown as PluginContextDouble, { e: createEvent('#kkk设置抖音ck') })
    PluginContextDouble.prototype.setContext.call(stale, 'savedyck')
    const next = createEvent('fake-cookie')
    await expect(dispatchWithContext(LegacyAdmin, next)).rejects.toThrow(TypeError)
    expect(doubles.modify).not.toHaveBeenCalled()
  })

  it('cookie 的 name 不同，conKey 对不上，接不住旧上下文', async () => {
    const stale = Object.assign(new LegacyAdmin() as unknown as PluginContextDouble, { e: createEvent('#kkk设置抖音ck') })
    PluginContextDouble.prototype.setContext.call(stale, 'savedyck')
    await expect(dispatchWithContext(AppUnderTest, createEvent('fake-cookie'))).resolves.toBeUndefined()
  })
})

describe('上下文 type 名', () => {
  it('四平台共用 saveCookie：setContext 与 finish 都用它', async () => {
    const setContext = vi.spyOn(PluginContextDouble.prototype, 'setContext')
    const finish = vi.spyOn(PluginContextDouble.prototype, 'finish')
    await dispatchRule(createEvent('#kkk设置快手ck'))
    await dispatchWithContext(AppUnderTest, createEvent('fake-cookie'))
    expect(setContext.mock.calls.map(call => call[0])).toEqual(['saveCookie'])
    expect(finish.mock.calls.map(call => call[0])).toEqual(['saveCookie'])
  })
})

describe('登录命令的权限：rule.permission 是 getter，每次现读 loginPerm', () => {
  it.each([
    ['loginBilibili', 'bilibili'],
    ['loginDouyin', 'douyin'],
    ['refreshBilibili', 'bilibili'],
    ['loginKuaishou', 'kuaishou'],
    ['loginXiaohongshu', 'xiaohongshu']
  ] as const)('%s 读 %s.loginPerm，不重建实例也跟着变', (fnc, platform) => {
    const rule = ruleOf(fnc)
    expect(rule, fnc).toBeDefined()
    expect(Object.getOwnPropertyDescriptor(rule, 'permission')?.get, fnc).toBeTypeOf('function')
    const seen: unknown[] = []
    for (const value of ['all', 'group.admin', 'admin', undefined]) {
      doubles.config[platform] = { loginPerm: value }
      seen.push(rule!.permission)
    }
    expect(seen).toEqual(['all', 'admin', 'master', 'master'])
  })
})

describe('登录命令的私聊守卫', () => {
  it('group.admin 档私聊非主人：回一句、不调登录', async () => {
    doubles.config.bilibili = { loginPerm: 'group.admin' }
    const e = createEvent('#B站登录', { isPrivate: true, isMaster: false })
    await expect(dispatchRule(e)).resolves.toMatchObject({ rule: { fnc: 'loginBilibili' }, result: true })
    expect(e.reply).toHaveBeenCalledExactlyOnceWith('暂无权限，该命令只能在群聊中使用')
    expect(doubles.bilibiliLogin).not.toHaveBeenCalled()
  })

  it('group.admin 档私聊主人：调到登录', async () => {
    doubles.config.bilibili = { loginPerm: 'group.admin' }
    await dispatchRule(createEvent('#B站登录', { isPrivate: true, isMaster: true }))
    expect(doubles.bilibiliLogin).toHaveBeenCalledOnce()
  })

  it('master 档私聊非主人：守卫放行，交给宿主按 master 拦', async () => {
    doubles.config.bilibili = { loginPerm: 'master' }
    const e = createEvent('#B站登录', { isPrivate: true, isMaster: false })
    await dispatchRule(e)
    expect(e.reply).not.toHaveBeenCalled()
    expect(doubles.bilibiliLogin).toHaveBeenCalledOnce()
  })

  it('抖音 group.owner 档私聊非主人：回一句、不调登录', async () => {
    doubles.config.douyin = { loginPerm: 'group.owner' }
    const e = createEvent('#抖音登录', { isPrivate: true, isMaster: false })
    await expect(dispatchRule(e)).resolves.toMatchObject({ rule: { fnc: 'loginDouyin' }, result: true })
    expect(e.reply).toHaveBeenCalledExactlyOnceWith('暂无权限，该命令只能在群聊中使用')
    expect(doubles.dylogin).not.toHaveBeenCalled()
  })

  it('B站续期 group.admin 档私聊非主人：回一句、不调续期', async () => {
    doubles.config.bilibili = { loginPerm: 'group.admin' }
    const e = createEvent('#B站续期', { isPrivate: true, isMaster: false })
    await expect(dispatchRule(e)).resolves.toMatchObject({ rule: { fnc: 'refreshBilibili' }, result: true })
    expect(e.reply).toHaveBeenCalledExactlyOnceWith('暂无权限，该命令只能在群聊中使用')
    expect(doubles.bilibiliRefreshLogin).not.toHaveBeenCalled()
  })
})

describe('B站登录态续期', () => {
  it.each(['#B站续期', '#kkkb站登录态刷新', 'B站 刷新'])('%s 命中续期并调一次 bilibiliRefreshLogin', async message => {
    const e = createEvent(message)
    await expect(dispatchRule(e)).resolves.toMatchObject({ rule: { fnc: 'refreshBilibili' }, result: true })
    expect(doubles.bilibiliRefreshLogin).toHaveBeenCalledExactlyOnceWith(e)
    expect(doubles.bilibiliLogin).not.toHaveBeenCalled()
  })

  it('#B站登录 不命中续期', () => {
    expect(ruleOf('refreshBilibili')?.reg.test('#B站登录')).toBe(false)
  })
})

describe.each([
  { command: '#快手登录', fnc: 'loginKuaishou', platform: 'kuaishou', login: doubles.kuaishouLogin },
  { command: '#小红书扫码登录', fnc: 'loginXiaohongshu', platform: 'xiaohongshu', login: doubles.xiaohongshuLogin }
] as const)('$command', ({ command, fnc, platform, login }) => {
  /** 取登录函数收到的 waitForConfirm */
  const waitForConfirmOf = (): (prompt: string, timeoutSeconds: number) => Promise<boolean> =>
    (login.mock.calls[0]![1] as { waitForConfirm: (prompt: string, timeoutSeconds: number) => Promise<boolean> }).waitForConfirm

  it('group.admin 档私聊非主人：回一句、不调登录', async () => {
    doubles.config[platform] = { loginPerm: 'group.admin' }
    const e = createEvent(command, { isPrivate: true, isMaster: false })
    await expect(dispatchRule(e)).resolves.toMatchObject({ rule: { fnc }, result: true })
    expect(e.reply).toHaveBeenCalledExactlyOnceWith('暂无权限，该命令只能在群聊中使用')
    expect(login).not.toHaveBeenCalled()
  })

  it('主人调到登录函数，原事件原样传入，options.waitForConfirm 是函数', async () => {
    const e = createEvent(command)
    await expect(dispatchRule(e)).resolves.toMatchObject({ rule: { fnc }, result: true })
    expect(login).toHaveBeenCalledOnce()
    expect(login.mock.calls[0]![0]).toBe(e)
    expect(waitForConfirmOf()).toBeTypeOf('function')
  })

  it('主人调到登录函数后，验证提示发了出去', async () => {
    const awaitContext = vi.fn(async () => false)
    const e = createEvent(command)
    await dispatchRule(e, { awaitContext })
    await waitForConfirmOf()('x', 1)
    expect(e.reply).toHaveBeenCalledExactlyOnceWith('x', true, {})
    expect(awaitContext).toHaveBeenCalledExactlyOnceWith(false, 1)
  })

  it.each([
    ['awaitContext 返回 false → false', false, false],
    ['awaitContext 返回事件对象 → true', { msg: '已完成' }, true]
  ] as const)('%s', async (_name, resolved, expected) => {
    await dispatchRule(createEvent(command), { awaitContext: vi.fn(async () => resolved) })
    await expect(waitForConfirmOf()('x', 1)).resolves.toBe(expected)
  })
})
