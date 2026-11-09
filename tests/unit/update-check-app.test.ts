import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CommandEvent } from '../../src/types/message'

/**
 * `apps/update.ts` 的调用方护栏 —— `utils/diagnostics/update-check.ts` 自己的语义在
 * `tests/unit/update-check.test.ts` 里，这里只钉「拿到结论之后做了什么」。
 *
 * 三件容易静默坏掉的事：
 *
 * - **只有 `update` 才私聊主人**。`locked` 是「这个版本已经提醒过」，`unknown` 在
 *   网络不通时天天都会撞上；这两个在定时任务路径上多发一条就是给主人刷屏。
 * - **图片段必须摊平**。`Render()` 返回 `ImageMessage[]`，套一层数组序列化出来的段
 *   没有 `type`、`data` 里还多一层数字键，适配器认不出、图被静默吞掉
 *   （实测现场记在 `utils/host/master-message.ts` 的 `sendMasterMessage` 里）。断言里因此逐段检查没有嵌套数组。
 * - **`rule[]` 是加载期快照**。`Config.app.updateCheck` 只在构造函数里读一次，
 *   关掉配置必须真的让 `this.task` 里没有那条 cron。
 *
 * `checkRemoteVersion` 全程 mock：真跑它会 `git fetch` 发网络请求，最坏耗时 34s。
 */

const config = vi.hoisted(() => ({ app: { updateCheck: true } as Record<string, unknown> }))

const doubles = vi.hoisted(() => ({
  render: vi.fn(),
  checkRemoteVersion: vi.fn(),
  getUpdateState: vi.fn(),
  execFileSync: vi.fn(),
  getInstallState: vi.fn(),
  getReleaseChannel: vi.fn(),
  loggerWarn: vi.fn(),
  loggerDebug: vi.fn(),
  loggerError: vi.fn()
}))

vi.mock('../../src/module/utils/index', () => ({
  Config: config,
  Render: doubles.render
}))

// 结论里 lagVersionCount / crossChannel / channel 是必填的：各用例只摆自己关心的字段，其余在这里补默认值
vi.mock('../../src/module/utils/diagnostics/update-check', () => ({
  checkRemoteVersion: async (...args: unknown[]) => ({
    lagVersionCount: 0,
    crossChannel: [],
    channel: 'Stable',
    ...await doubles.checkRemoteVersion(...args)
  }),
  getUpdateState: doubles.getUpdateState
}))

// getReleaseChannel 也要替：真的那份会去探本机 .git，结论随跑测机器的分支变
vi.mock('../../src/module/tooling/release-channel', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/module/tooling/release-channel')>(),
  getInstallState: doubles.getInstallState,
  getReleaseChannel: doubles.getReleaseChannel
}))

// 走 kkkLogger 而不是全局 logger：断言 warn 的那几条要能收到
vi.mock('../../src/module/utils/primitives/logger', () => ({
  kkkLogger: {
    trace: vi.fn(),
    mark: vi.fn(),
    info: vi.fn(),
    fatal: vi.fn(),
    debug: doubles.loggerDebug,
    warn: doubles.loggerWarn,
    error: doubles.loggerError
  }
}))

// git log 不能真跑：结论会取决于跑测机器的克隆状态（浅克隆、没配 upstream 都会变）
vi.mock('node:child_process', () => ({ execFileSync: doubles.execFileSync }))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { version: '2.41.0', pluginName: 'kkkkkk-10086', BotName: 'TRSS-Yunzai' }
}))

vi.mock('../../src/runtime/update', () => ({ update: class {} }))

/** Yunzai `plugin` 基类的最小替身：`kkkUpdate` 在模块求值时就会继承它 */
class PluginDouble {
  constructor (options: Record<string, unknown> = {}) {
    Object.assign(this, options)
  }
}

Object.assign(globalThis, { plugin: PluginDouble as unknown as typeof plugin })
globalThis.logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

const globalWithHost = globalThis as unknown as { Bot?: unknown }

/** 替身装好之后再导入：update.ts 在模块求值时就会读 `plugin` 与 `Config` */
const { kkkUpdate: KkkUpdate } = await import('../../src/apps/update')

interface TaskShape {
  cron?: unknown
  name?: unknown
  log?: unknown
  fnc?: unknown
}

const tasksOf = (app: unknown): TaskShape[] => {
  const task = (app as { task?: unknown }).task
  return Array.isArray(task) ? task as TaskShape[] : []
}

/** `git log` 的输出形状，和 update.ts 里的 `--pretty=%h||%ad||%s` 对应 */
const gitLog = (...lines: string[]): string => lines.join('\n')

/** 形参不能省：`vi.fn(async () => …)` 的 `mock.calls` 是空元组，取 `[0]` 连类型都过不去 */
const sendMasterMsg = vi.fn(async (_segments: unknown) => undefined)

beforeEach(() => {
  vi.clearAllMocks()
  config.app = { updateCheck: true, UpdateNotifyChannels: [] }
  globalWithHost.Bot = { sendMasterMsg }
  doubles.execFileSync.mockReturnValue(gitLog('abc1234||2026-01-02 03:04:05||feat: 新东西'))
  doubles.render.mockResolvedValue([{ type: 'image', file: 'base64://x' }])
  doubles.getInstallState.mockReturnValue({ branch: 'master', dirty: false, ahead: 0, source: 'git' })
  doubles.getReleaseChannel.mockReturnValue('Stable')
  doubles.getUpdateState.mockReturnValue({ hasUpdate: false, remoteVersion: null, checkedAt: null })
})

describe('更新检测定时任务', () => {
  it('updateCheck 关闭时不注册 cron', () => {
    config.app = { updateCheck: false }

    expect(tasksOf(new KkkUpdate())).toEqual([])
  })

  it('配置项缺失时也不注册 —— 只认真值，不猜默认', () => {
    config.app = {}

    expect(tasksOf(new KkkUpdate())).toEqual([])
  })

  it('updateCheck 开启时注册一条六段 cron，每 6 小时一轮', () => {
    const tasks = tasksOf(new KkkUpdate())

    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.cron).toBe('0 0 */6 * * *')
    // 宿主按空白切分并只把前 6 段交给 scheduleJob（TRSS-Yunzai d94cb7f8，lib/plugins/loader.js:594）；固定六段，避免多出的字段被截掉
    expect(String(tasks[0]?.cron).split(/\s+/)).toHaveLength(6)
    expect(tasks[0]?.name).toBe('[kkkkkk-10086] 插件更新检测')
    expect(tasks[0]?.log).toBe(true)
    expect(typeof tasks[0]?.fnc).toBe('function')
  })

  it('cron 间隔必须显著大于 checkRemoteVersion 最坏 34s 的耗时', () => {
    // 上游那条任务是 3 分钟一轮（它查 npm registry 很轻），这边每轮要 git fetch
    const [, , hour] = String(tasksOf(new KkkUpdate())[0]?.cron).split(' ')
    expect(hour).toBe('*/6')
  })
})

describe('定时任务的提醒条件', () => {
  const runTask = async (): Promise<void> => {
    const app = new KkkUpdate()
    const fnc = tasksOf(app)[0]?.fnc
    expect(typeof fnc).toBe('function')
    await (fnc as () => Promise<void>)()
  }

  it('status 为 update 时私聊主人', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'update', localVersion: '2.41.0', remoteVersion: '2.42.0'
    })

    await runTask()

    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    const segments = sendMasterMsg.mock.calls[0]?.[0] as unknown[]
    expect(String(segments[0])).toContain('2.42.0')
    // sendToMasters 在 TRSS 上返回 []，误判成 undefined 就会多打这条
    expect(doubles.loggerWarn).not.toHaveBeenCalledWith(expect.stringContaining('宿主没有'))
  })

  for (const status of ['locked', 'latest'] as const) {
    it(`status 为 ${status} 时静默，不发消息`, async () => {
      doubles.checkRemoteVersion.mockResolvedValue({
        status, localVersion: '2.41.0', remoteVersion: '2.42.0'
      })

      await runTask()

      expect(sendMasterMsg).not.toHaveBeenCalled()
    })
  }

  it('status 为 unknown 时只打日志，绝不发给主人', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'unknown', localVersion: '2.41.0', remoteVersion: null, reason: 'git fetch 失败（网络或凭据问题）'
    })

    await runTask()

    // 网络不通会天天撞上这条，发出去就是每 6 小时给主人刷一次屏
    expect(sendMasterMsg).not.toHaveBeenCalled()
    expect(doubles.loggerDebug).toHaveBeenCalled()
  })

  it('checkRemoteVersion 抛错时不把异常抛回宿主调度器', async () => {
    doubles.checkRemoteVersion.mockRejectedValue(new Error('boom'))

    await expect(runTask()).resolves.toBeUndefined()
    expect(doubles.loggerError).toHaveBeenCalled()
    expect(sendMasterMsg).not.toHaveBeenCalled()
  })

  it('只提醒一次这件事交给 checkRemoteVersion，本文件不自己再上锁', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'update', localVersion: '2.41.0', remoteVersion: '2.42.0'
    })

    await runTask()

    // 第二次调用会拿到 locked，重复调等于把提醒锁烧掉
    expect(doubles.checkRemoteVersion).toHaveBeenCalledTimes(1)
  })
})

describe('提醒消息的形状', () => {
  const notice = async (extra: Record<string, unknown> = {}): Promise<unknown[]> => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'update', localVersion: '2.41.0', remoteVersion: '2.42.0', ...extra
    })
    const app = new KkkUpdate()
    await (tasksOf(app)[0]?.fnc as () => Promise<void>)()
    return sendMasterMsg.mock.calls[0]?.[0] as unknown[]
  }

  it('图片段是摊平的，消息数组里没有嵌套数组', async () => {
    doubles.render.mockResolvedValue([
      { type: 'image', file: 'base64://a' },
      { type: 'image', file: 'base64://b' }
    ])

    const segments = await notice()

    expect(segments).toHaveLength(3)
    for (const segment of segments) {
      expect(Array.isArray(segment), '消息段里不能出现嵌套数组').toBe(false)
    }
    expect(segments[1]).toMatchObject({ type: 'image', file: 'base64://a' })
    expect(segments[2]).toMatchObject({ type: 'image', file: 'base64://b' })
  })

  it('渲染返回 false 时只发文案并打 warn，不把 false 塞进消息段', async () => {
    doubles.render.mockResolvedValue(false)

    const segments = await notice()

    expect(segments).toHaveLength(1)
    expect(typeof segments[0]).toBe('string')
    expect(segments).not.toContain(false)
    expect(doubles.loggerWarn).toHaveBeenCalled()
  })

  it('远端提交读不到时只发文案，不出空卡片', async () => {
    doubles.execFileSync.mockImplementation(() => { throw new Error('not a git repo') })

    const segments = await notice()

    expect(segments).toHaveLength(1)
    expect(doubles.render).not.toHaveBeenCalled()
    expect(doubles.loggerWarn).toHaveBeenCalled()
  })

  it('提交取远端那一侧的 range，不是本地 git log', async () => {
    await notice()

    const args = doubles.execFileSync.mock.calls[0]?.[1] as string[]
    // 提醒里展示的是「更新能拿到什么」，本地已有的提交对主人没有信息量
    expect(args).toContain('HEAD..@{upstream}')
  })

  it('卡片按更新提示渲染，版本号两侧都填对', async () => {
    await notice()

    expect(doubles.render).toHaveBeenCalledTimes(1)
    const [route, params] = doubles.render.mock.calls[0] as [string, Record<string, unknown>]
    expect(route).toBe('other/changelog')
    expect(params).toMatchObject({ Tip: true, localVersion: '2.41.0', remoteVersion: '2.42.0' })
    expect(String(params.markdown)).toContain('feat: 新东西')
  })

  // 缓存的分支故意与结论里的渠道对不上：卡片只认本轮检查判出的渠道，回头自己按缓存再算一遍就会红
  it.each([
    ['preview', 'Stable'],
    ['feature/x', 'Preview'],
    ['master', 'Dev']
  ])('页脚「更新频道」取本轮检查判出的渠道，不看缓存分支 %s（结论 %s）', async (branch, channel) => {
    doubles.getInstallState.mockReturnValue({ branch, dirty: false, ahead: 0, source: 'git' })

    await notice({ channel })

    const params = doubles.render.mock.calls[0]?.[1] as Record<string, unknown>
    expect(params.channel).toBe(channel)
  })

  it('本地有改动也不把「更新频道」降成 Dev：要拉的仍是那条远端分支', async () => {
    doubles.getInstallState.mockReturnValue({ branch: 'preview', dirty: true, ahead: 3, source: 'git' })

    await notice({ channel: 'Preview' })

    const params = doubles.render.mock.calls[0]?.[1] as Record<string, unknown>
    expect(params.channel).toBe('Preview')
  })

  it('宿主没有 sendMasterMsg 时只打 warn，不抛', async () => {
    globalWithHost.Bot = {}
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'update', localVersion: '2.41.0', remoteVersion: '2.42.0'
    })
    const app = new KkkUpdate()

    await expect((tasksOf(app)[0]?.fnc as () => Promise<void>)()).resolves.toBeUndefined()
    expect(doubles.loggerWarn).toHaveBeenCalled()
  })

  it('没装全局 Bot 时只打「宿主没有」那条 warn，不因 ReferenceError 落进 catch', async () => {
    Reflect.deleteProperty(globalThis, 'Bot')

    await notice()

    expect(doubles.loggerWarn).toHaveBeenCalledWith('[更新检测] 宿主没有 Bot.sendMasterMsg，更新提醒未能发出')
    expect(doubles.loggerError).not.toHaveBeenCalled()
  })

  it('Miao：没有 sendMasterMsg 时按 masterQQ 逐个私聊，一个失败不连累另一个', async () => {
    vi.doMock('../../src/runtime/config', () => ({ default: { masterQQ: ['10001', '10002'] } }))
    const sendMsg = vi.fn(async (_segments: unknown) => ({ message_id: 'm1' }))
    const pickFriend = vi.fn((qq: unknown) => ({ sendMsg: qq === '10001' ? async () => { throw new Error('不是好友') } : sendMsg }))
    globalWithHost.Bot = { pickFriend }

    try {
      await notice()
    } finally {
      vi.doUnmock('../../src/runtime/config')
    }

    expect(sendMsg).toHaveBeenCalledTimes(1)
    expect(sendMsg).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining('2.42.0')]))
    expect(doubles.loggerWarn).toHaveBeenCalledWith('[更新检测] 更新提醒没能私聊到主人 10001')
  })
})

describe('#kkk检查更新', () => {
  const event = (isMaster: boolean): { e: CommandEvent, reply: ReturnType<typeof vi.fn> } => {
    const reply = vi.fn(async (_message: unknown) => undefined)
    return { e: { isMaster, msg: '#kkk检查更新', reply } as unknown as CommandEvent, reply }
  }

  it('非主人返回 false 交还宿主，一次远端查询都不发', async () => {
    const { e, reply } = event(false)

    expect(await new KkkUpdate().checkUpdate(e)).toBe(false)
    expect(doubles.checkRemoteVersion).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })

  it('有新版本时回卡片', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'update', localVersion: '2.41.0', remoteVersion: '2.42.0'
    })
    const { e, reply } = event(true)

    expect(await new KkkUpdate().checkUpdate(e)).toBe(true)
    const segments = reply.mock.calls[0]?.[0] as unknown[]
    expect(segments).toHaveLength(2)
    expect(String(segments[0])).toContain('2.42.0')
  })

  it('locked 时也回卡片：主人主动问，锁跟他无关', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'locked', localVersion: '2.41.0', remoteVersion: '2.42.0'
    })
    const { e, reply } = event(true)

    expect(await new KkkUpdate().checkUpdate(e)).toBe(true)
    expect((reply.mock.calls[0]?.[0] as unknown[])).toHaveLength(2)
  })

  it('已是最新时回文案', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest', localVersion: '2.41.0', remoteVersion: '2.41.0'
    })
    const { e, reply } = event(true)

    expect(await new KkkUpdate().checkUpdate(e)).toBe(true)
    expect(String(reply.mock.calls[0]?.[0])).toContain('2.41.0')
  })

  it('unknown 时把原因告诉主人 —— 是他主动问的', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'unknown', localVersion: '2.41.0', remoteVersion: null, reason: '不是 git 安装，测不出远端版本'
    })
    const { e, reply } = event(true)

    expect(await new KkkUpdate().checkUpdate(e)).toBe(true)
    expect(String(reply.mock.calls[0]?.[0])).toContain('不是 git 安装')
  })

  it('绝不真跑 git fetch 或网络', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest', localVersion: '2.41.0', remoteVersion: '2.41.0'
    })
    await new KkkUpdate().checkUpdate(event(true).e)

    // latest 这一路不出卡片，所以连 git log 都不该起
    expect(doubles.execFileSync).not.toHaveBeenCalled()
    expect(JSON.stringify(doubles.execFileSync.mock.calls)).not.toContain('fetch')
  })
})

describe('#kkk检查更新 与其它命令的正则边界', () => {
  /** 从实例上取 `rule[]`，形状同宿主读到的那份 */
  const rules = (): Array<{ reg: RegExp, fnc: string }> =>
    (new KkkUpdate() as unknown as { rule: Array<{ reg: RegExp, fnc: string }> }).rule

  it('#kkk检查更新 只被自己那条规则匹配', () => {
    const matched = rules().filter(rule => rule.reg.test('#kkk检查更新'))

    expect(matched).toHaveLength(1)
    expect(matched[0]?.fnc).toBe('checkUpdate')
  })

  it('#kkk更新 / #kkk更新日志 不会被新规则抢走', () => {
    const fncFor = (msg: string): string[] =>
      rules().filter(rule => rule.reg.test(msg)).map(rule => rule.fnc)

    expect(fncFor('#kkk更新')).toEqual(['update'])
    expect(fncFor('#kkk插件更新')).toEqual(['update'])
    expect(fncFor('#kkk强制更新')).toEqual(['update'])
    expect(fncFor('#kkk更新日志')).toEqual(['updateLog'])
  })

  it('#kkk更新帮助 只被自己那条规则匹配', () => {
    const matched = rules().filter(rule => rule.reg.test('#kkk更新帮助'))

    expect(matched).toHaveLength(1)
    expect(matched[0]?.fnc).toBe('updateHelp')
  })
})

describe('#kkk更新帮助', () => {
  const event = (isMaster: boolean): { e: CommandEvent, reply: ReturnType<typeof vi.fn> } => {
    const reply = vi.fn(async (_message: unknown) => undefined)
    return { e: { isMaster, msg: '#kkk更新帮助', reply } as unknown as CommandEvent, reply }
  }

  it('非主人返回 false 交还宿主，面板一次都不渲染', async () => {
    const { e, reply } = event(false)

    // 面板摊开的是安装目录的 git 状态，属于部署信息
    expect(await new KkkUpdate().updateHelp(e)).toBe(false)
    expect(doubles.render).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })

  it('远端版本取自落盘状态，绝不真跑 git fetch', async () => {
    doubles.getUpdateState.mockReturnValue({ hasUpdate: true, remoteVersion: '2.42.0', checkedAt: 1760000000000 })
    const { e } = event(true)

    expect(await new KkkUpdate().updateHelp(e)).toBe(true)
    expect(doubles.checkRemoteVersion).not.toHaveBeenCalled()
    expect(doubles.execFileSync).not.toHaveBeenCalled()
  })

  it('payload 按模板契约填，远端状态三种取值各自成对', async () => {
    const cases = [
      [{ hasUpdate: false, remoteVersion: null, checkedAt: null }, 'unknown'],
      [{ hasUpdate: false, remoteVersion: '2.41.0', checkedAt: 1760000000000 }, 'latest'],
      [{ hasUpdate: true, remoteVersion: '2.42.0', checkedAt: 1760000000000 }, 'update']
    ] as const

    for (const [state, status] of cases) {
      doubles.render.mockClear()
      doubles.getUpdateState.mockReturnValue(state)

      await new KkkUpdate().updateHelp(event(true).e)

      const [route, params] = doubles.render.mock.calls[0] as [string, Record<string, unknown>]
      expect(route).toBe('other/updateHelp')
      expect(params).toMatchObject({
        currentVersion: '2.41.0',
        releaseType: 'Stable',
        install: { branch: 'master', dirty: false, ahead: 0, source: 'git' },
        remote: { status, version: state.remoteVersion }
      })
    }
  })

  it.each([
    ['没有远端版本', { hasUpdate: false, remoteVersion: null, checkedAt: 1760000000000 }],
    ['还留着旧的远端版本', { hasUpdate: true, remoteVersion: '2.42.0', checkedAt: 1760000000000 }]
  ])('本地版的远端状态填 local，不印「尚未检查」（%s）', async (_name, state) => {
    doubles.getReleaseChannel.mockReturnValue('Local')
    doubles.getInstallState.mockReturnValue({ branch: null, dirty: false, ahead: null, source: 'git' })
    doubles.getUpdateState.mockReturnValue(state)

    await new KkkUpdate().updateHelp(event(true).e)

    const params = doubles.render.mock.calls[0]?.[1] as Record<string, unknown>
    expect(params).toMatchObject({ releaseType: 'Local', install: { branch: null }, remote: { status: 'local' } })
  })

  it('面板透传渠道判定结果', async () => {
    doubles.getReleaseChannel.mockReturnValue('Dev')

    await new KkkUpdate().updateHelp(event(true).e)

    const params = doubles.render.mock.calls[0]?.[1] as Record<string, unknown>
    expect(params.releaseType).toBe('Dev')
  })

  it('没查过远端时 checkedAt 是 null，而不是编一个时间', async () => {
    doubles.getUpdateState.mockReturnValue({ hasUpdate: false, remoteVersion: null, checkedAt: null })

    await new KkkUpdate().updateHelp(event(true).e)

    const params = doubles.render.mock.calls[0]?.[1] as Record<string, unknown>
    expect((params.remote as Record<string, unknown>).checkedAt).toBeNull()
  })

  it('查过远端时 checkedAt 是排好版的展示文本，不是时间戳', async () => {
    doubles.getUpdateState.mockReturnValue({ hasUpdate: false, remoteVersion: '2.41.0', checkedAt: Date.UTC(2026, 9, 15, 1, 12, 40) })

    await new KkkUpdate().updateHelp(event(true).e)

    const params = doubles.render.mock.calls[0]?.[1] as Record<string, unknown>
    const checkedAt = String((params.remote as Record<string, unknown>).checkedAt)
    expect(checkedAt).toMatch(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/)
    expect(checkedAt).toContain('2026')
  })
})

describe('跨渠道提醒（定时任务）', () => {
  const runTask = async (): Promise<void> => {
    const fnc = tasksOf(new KkkUpdate())[0]?.fnc
    expect(typeof fnc).toBe('function')
    await (fnc as () => Promise<void>)()
  }

  /** 第 n 次 sendMasterMsg 的首段文案 */
  const sentText = (n: number): string => String((sendMasterMsg.mock.calls[n]?.[0] as unknown[] | undefined)?.[0])

  /** 今天的自家提醒文案，一字不差 */
  const OWN_NOTICE = ['检测到 kkkkkk-10086 有新版本', '当前版本：2.41.0', '最新版本：2.42.0', '发送 #kkk更新 即可更新'].join('\n')

  it('自家 latest、跨渠道一条 update：只发跨渠道那条，附三条切换命令', async () => {
    doubles.getInstallState.mockReturnValue({ branch: 'preview', dirty: false, ahead: 0, source: 'git' })
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest',
      localVersion: '2.41.0',
      remoteVersion: '2.41.0',
      crossChannel: [{ channel: 'stable', version: '2.42.0', status: 'update' }]
    })

    await runTask()

    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    const text = sentText(0)
    expect(text).toContain('当前安装 preview：2.41.0')
    expect(text).toContain('正式版（master）：2.42.0')
    expect(text).toContain('git remote set-branches --add origin master')
    expect(text).toContain('git fetch --depth=1 origin master')
    expect(text).toContain('git checkout -B master origin/master')
    // 自家那条 debug 日志照打
    expect(doubles.loggerDebug).toHaveBeenCalled()
  })

  it('自家 update、跨渠道 update：发两条，第一条与只有自家时逐字相同', async () => {
    doubles.render.mockResolvedValue(false)
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'update',
      localVersion: '2.41.0',
      remoteVersion: '2.42.0',
      crossChannel: [{ channel: 'rc', version: '2.42.1-rc.3', status: 'update' }]
    })

    await runTask()

    expect(sendMasterMsg).toHaveBeenCalledTimes(2)
    expect(sendMasterMsg.mock.calls[0]?.[0]).toEqual([OWN_NOTICE])
    expect(sentText(1)).toContain('预览版（preview）：2.42.1-rc.3')
  })

  it('跨渠道只有 locked 时一条都不发', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest',
      localVersion: '2.41.0',
      remoteVersion: '2.41.0',
      crossChannel: [{ channel: 'stable', version: '2.42.0', status: 'locked' }]
    })

    await runTask()

    expect(sendMasterMsg).not.toHaveBeenCalled()
  })

  it('定时任务按归一后的订阅列表查，大小写不对、重复的都丢掉', async () => {
    config.app = { updateCheck: true, UpdateNotifyChannels: ['rc', 'rc', 'Stable'] }
    doubles.checkRemoteVersion.mockResolvedValue({ status: 'latest', localVersion: '2.41.0', remoteVersion: '2.41.0' })

    await runTask()

    expect(doubles.checkRemoteVersion).toHaveBeenCalledWith(['rc'])
  })

  it('提醒卡带上 checkRemoteVersion 算好的 lagVersionCount', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'update', localVersion: '2.41.0', remoteVersion: '2.42.0', lagVersionCount: 3
    })

    await runTask()

    const params = doubles.render.mock.calls[0]?.[1] as Record<string, unknown>
    expect(params.lagVersionCount).toBe(3)
  })
})

describe('跨渠道提醒（#kkk检查更新）', () => {
  const event = (): { e: CommandEvent, reply: ReturnType<typeof vi.fn> } => {
    const reply = vi.fn(async (_message: unknown) => undefined)
    return { e: { isMaster: true, msg: '#kkk检查更新', reply } as unknown as CommandEvent, reply }
  }

  it('自家 latest、跨渠道 locked：两次回复，第一次原文不动', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest',
      localVersion: '2.41.0',
      remoteVersion: '2.41.0',
      crossChannel: [{ channel: 'stable', version: '2.42.0', status: 'locked' }]
    })
    const { e, reply } = event()

    expect(await new KkkUpdate().checkUpdate(e)).toBe(true)

    expect(reply).toHaveBeenCalledTimes(2)
    expect(reply.mock.calls[0]?.[0]).toBe('当前已是最新版本 2.41.0')
    expect(String(reply.mock.calls[1]?.[0])).toContain('正式版（master）：2.42.0')
  })

  it('本地版：第一条回复说明没有渠道可比，不说「已是最新」，跨渠道照常跟在后面', async () => {
    doubles.getInstallState.mockReturnValue({ branch: null, dirty: false, ahead: null, source: 'git' })
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest',
      localVersion: '2.41.0',
      remoteVersion: null,
      channel: 'Local',
      crossChannel: [{ channel: 'stable', version: '2.42.0', status: 'update' }]
    })
    const { e, reply } = event()

    expect(await new KkkUpdate().checkUpdate(e)).toBe(true)

    expect(reply).toHaveBeenCalledTimes(2)
    expect(reply.mock.calls[0]?.[0]).toBe('当前是本地版（读不到安装分支），没有对应的发布渠道可比，只检查额外订阅的渠道')
    expect(String(reply.mock.calls[1]?.[0])).toContain('正式版（master）：2.42.0')
  })

  it('本地版查不了远端时把原因追加在说明后面', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest', localVersion: '2.41.0', remoteVersion: null, channel: 'Local', crossChannelError: '没有可查询的远端'
    })
    const { e, reply } = event()

    await new KkkUpdate().checkUpdate(e)

    expect(reply.mock.calls.map(call => call[0])).toEqual([
      '当前是本地版（读不到安装分支），没有对应的发布渠道可比，只检查额外订阅的渠道',
      '其他渠道的版本查询失败（没有可查询的远端）'
    ])
  })

  it('订阅非空但 ls-remote 失败时追加一句', async () => {
    config.app = { updateCheck: true, UpdateNotifyChannels: ['rc'] }
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest',
      localVersion: '2.41.0',
      remoteVersion: '2.41.0',
      crossChannelError: 'git ls-remote 失败，网络或凭据问题'
    })
    const { e, reply } = event()

    await new KkkUpdate().checkUpdate(e)

    expect(doubles.checkRemoteVersion).toHaveBeenCalledWith(['rc'])
    expect(reply).toHaveBeenCalledTimes(2)
    expect(reply.mock.calls[1]?.[0]).toBe('其他渠道的版本查询失败（git ls-remote 失败，网络或凭据问题）')
  })

  it('多渠道按序列出，beta 标成需自行构建，切换命令只写第一个分支', async () => {
    doubles.getInstallState.mockReturnValue({ branch: null, dirty: null, ahead: null, source: 'git' })
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest',
      localVersion: '2.41.0',
      remoteVersion: '2.41.0',
      crossChannel: [
        { channel: 'rc', version: '2.42.1-rc.3', status: 'update' },
        { channel: 'beta', version: '2.43.0-beta.1', status: 'update' }
      ]
    })
    const { e, reply } = event()

    await new KkkUpdate().checkUpdate(e)

    const lines = String(reply.mock.calls[1]?.[0]).split('\n')
    expect(lines[0]).toBe('其他分支有新版本（当前安装 本地版（无分支）：2.41.0）')
    expect(lines[1]).toBe('· 预览版（preview）：2.42.1-rc.3')
    expect(lines[2]).toBe('· 测试版（dev 源码分支，需自行构建）：2.43.0-beta.1')
    expect(lines).toContain('git checkout -B preview origin/preview')
    expect(lines.some(line => line.startsWith('换成其他分支同理'))).toBe(true)
  })

  it('切换命令与 README「切换已安装的分支」逐字相同（分支名换回 master）', async () => {
    doubles.checkRemoteVersion.mockResolvedValue({
      status: 'latest',
      localVersion: '2.41.0',
      remoteVersion: '2.41.0',
      crossChannel: [{ channel: 'stable', version: '2.42.0', status: 'update' }]
    })
    const { e, reply } = event()

    await new KkkUpdate().checkUpdate(e)

    const readme = readFileSync(fileURLToPath(new URL('../../README.md', import.meta.url)), 'utf8')
    const commands = String(reply.mock.calls[1]?.[0]).split('\n').filter(line => line.startsWith('git '))
    expect(commands).toHaveLength(3)
    for (const command of commands) expect(readme, command).toContain(command)
  })
})
