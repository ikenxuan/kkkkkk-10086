import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const loggerMock = vi.hoisted(() => ({
  trace: vi.fn(), debug: vi.fn(), mark: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn()
}))
vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: loggerMock }))

/** 本插件在宿主 `priority[]` 里的注册 key，等于插件目录名 */
const KEY = 'kkkkkk-10086'

interface FakeApp {
  namespace?: string
  name: string
  priority?: number
  event?: string
  rule?: unknown[]
  task?: unknown
}

interface FakeEntry {
  key: string
  plugin: FakeApp
  namespace?: string
  priority: number
  class?: unknown
}

interface FakeLoader {
  dir: string
  priority: FakeEntry[]
  task: unknown[]
  taskMap: Map<string, Set<unknown>>
  pluginCountMap: Map<string, number>
  load_time: Record<string, number>
  pluginCount: number
  unloadPlugin: (key: string, closeWatcher?: boolean) => Promise<void>
  importPlugin: (file: { name: string, path: string }) => Promise<boolean>
  createTask: () => void
  registerHandlers: (plugin: unknown, namespace?: string) => void
  initializerMap?: Map<string, unknown>
  pluginOperations?: Map<string, Promise<unknown>>
}

/** 已注册实例上的 event / rule / task 与注册时的 app 类；不给 class 的条目过形状闸门时会被当成「变了」 */
interface EntryShape {
  class?: unknown
  event?: string
  rule?: unknown[]
  task?: unknown
}

const entry = (name: string, priority: number, key = KEY, shape: EntryShape = {}): FakeEntry => ({
  key,
  plugin: { name, namespace: `${key}.${name}`, priority, event: shape.event, rule: shape.rule, task: shape.task },
  namespace: `${key}.${name}`,
  priority,
  class: shape.class
})

/**
 * app 类的替身：每次 `new` 都重新调 `read`，就像真 app 的构造函数读当下的 `Config`。
 * @param appName app 名
 * @param read 返回这次构造时的 priority / event / rule / task
 * @returns 可以 `new` 的类
 */
const appClass = (appName: string, read: () => Omit<FakeApp, 'name' | 'namespace'>) =>
  class {
    name = appName
    constructor () { Object.assign(this, read()) }
  }

const HELP_RULE = { reg: /^#?kkk帮助$/, fnc: 'help' }
const KS_RULE = { reg: /快手/, fnc: 'kuaishou' }

/**
 * 宿主 loader 的替身。
 *
 * 真的 import `lib/plugins/loader.js` 会连带拉起宿主 `lib/config/config.js`，
 * 在单测里会连锁炸掉一批无关用例，所以这里照 `loader.js` 的实物行为手写一份：
 * `unloadPlugin` 摘条目 + 清 taskMap / load_time / pluginCountMap，
 * `importPlugin` 往数组末尾 push。
 * @param onImport 这次 import 要往 `priority[]` 里注册什么；返回 false 模拟宿主报告失败
 * @returns 替身 loader 与它记下的调用轨迹
 */
const makeLoader = (
  onImport: (loader: FakeLoader) => boolean
): { loader: FakeLoader, calls: string[], importedPaths: string[] } => {
  const calls: string[] = []
  const importedPaths: string[] = []

  const loader: FakeLoader = {
    dir: 'plugins',
    priority: [entry('tools', -Infinity), entry('admin', 100), { ...entry('other', 50, 'other-plugin') }],
    task: ['other-task'],
    taskMap: new Map([[KEY, new Set(['kkk-task'])]]),
    pluginCountMap: new Map([[KEY, 6]]),
    load_time: { [KEY]: 42 },
    pluginCount: 9,
    unloadPlugin: async (key) => {
      calls.push(`unload:${key}`)
      const mine = loader.priority.filter(item => item.key === key)
      loader.priority = loader.priority.filter(item => item.key !== key)
      const tasks = loader.taskMap.get(key)
      if (tasks) loader.task = loader.task.filter(item => !tasks.has(item))
      loader.taskMap.delete(key)
      loader.pluginCountMap.delete(key)
      loader.pluginCount -= mine.length
      delete loader.load_time[key]
    },
    importPlugin: async (file) => {
      calls.push(`import:${file.name}`)
      importedPaths.push(file.path)
      return onImport(loader)
    },
    createTask: () => { calls.push('createTask') },
    registerHandlers: (_plugin, namespace) => { calls.push(`registerHandlers:${String(namespace)}`) }
  }

  return { loader, calls, importedPaths }
}

/**
 * 已注册的命令表与按当下配置现造的命令表不一样：tools 注册时有两条 rule，现在的类只造出一条。
 *
 * 走 `scheduleConfigRebuild` 或传 `onlyIfChanged` 的用例要的是「形状变了」这个前提，否则闸门判
 * `unchanged` 直接返回，后面的重建、回滚和私聊一条都走不到，用例会因为前提不成立而假绿。
 * @returns 本插件的两条注册记录
 */
const changedEntries = (): FakeEntry[] => [
  entry('tools', -Infinity, KEY, { rule: [HELP_RULE, KS_RULE], class: appClass('tools', () => ({ priority: -Infinity, rule: [HELP_RULE] })) }),
  entry('admin', 100, KEY, { class: appClass('admin', () => ({ priority: 100 })) })
]

/**
 * 形状变了的宿主：本插件两条记录取自 `changedEntries`，import 成功时也重新注册这两条。
 * @param onImport 返回 false 模拟宿主报告加载失败
 * @returns 同 `makeLoader`
 */
const changedLoader = (onImport?: (loader: FakeLoader) => boolean) => {
  const made = makeLoader(onImport ?? (inner => {
    inner.priority.push(...changedEntries())
    return true
  }))
  made.loader.priority = [...changedEntries(), { ...entry('other', 50, 'other-plugin') }]
  return made
}

/** 已注册的形状与现造的完全一致（reg 一边是 RegExp 一边是字符串，归一后相等） */
const sameEntries = (): FakeEntry[] => [
  entry('tools', -Infinity, KEY, { rule: [HELP_RULE], class: appClass('tools', () => ({ priority: -Infinity, rule: [{ reg: '^#?kkk帮助$', fnc: 'help' }] })) })
]

/**
 * 8f969c9 之前的 TRSS：条目照样带 `plugin` 与 `class`，loader 上没有 `unloadPlugin`、`taskMap`、
 * `pluginCountMap`、`registerHandlers` 四项，`validateLoader` 恒返回 unsupported。
 * @param mine 本插件的注册记录
 * @returns 替身 loader 与它记下的调用轨迹
 */
const oldTrssLoader = (mine: FakeEntry[]) => {
  const calls: string[] = []
  const loader = {
    dir: 'plugins',
    priority: [...mine, { ...entry('other', 50, 'other-plugin') }],
    task: [],
    load_time: {},
    importPlugin: async () => {
      calls.push('import')
      return true
    },
    createTask: () => { calls.push('createTask') }
  }
  return { loader, calls }
}

const loadHostReload = async () => await import('../../src/module/hot-reload/host-reload')

/** 同一次 resetModules 之后一起取，降级登记、disposer 与 runtime 才和 host-reload 用的是同一份 */
const loadAll = async () => ({
  ...await import('../../src/module/hot-reload/host-reload'),
  ...await import('../../src/module/utils/config/config-health'),
  ...await import('../../src/module/hot-reload/disposers'),
  ...await import('../../src/module/hot-reload/runtime')
})

/**
 * 装一个只有 `sendMasterMsg` 的全局 Bot（TRSS 形状）。
 * @returns 私聊 spy
 */
const installBot = () => {
  const sendMasterMsg = vi.fn(async (_message: unknown) => undefined)
  Reflect.set(globalThis, 'Bot', { sendMasterMsg })
  return sendMasterMsg
}

/** 不在宿主 config 目录下也行：config-health 只按最后两段路径登记 */
const yamlPath = (directory: string, file: string): string => join(tmpdir(), 'kkk-host-reload', directory, file)

/**
 * 改一次配置，用假时钟推过 2 秒去抖，等重建与私聊这条纯 promise 链走完。
 * @param schedule 本用例 loadAll 出来的 scheduleConfigRebuild
 * @param loader 宿主替身
 * @param name 变化的配置名
 */
const save = async (schedule: (name: 'app' | 'douyin', options: { loader: unknown }) => void, loader: unknown, name: 'app' | 'douyin' = 'app') => {
  schedule(name, { loader })
  await vi.advanceTimersByTimeAsync(2000)
}

/** 私聊文案开头的插件名前缀 */
const pluginPrefix = `[${KEY}] `

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

afterEach(async () => {
  // 先撤 disposer：挂起的去抖定时器不撤，会在下一个用例里到点
  const { runDisposers } = await import('../../src/module/hot-reload/disposers')
  await runDisposers()
  const { resetConfigHealth } = await import('../../src/module/utils/config/config-health')
  resetConfigHealth()
  vi.useRealTimers()
  vi.doUnmock('../../src/runtime/config')
  Reflect.deleteProperty(globalThis, 'Bot')
  Reflect.deleteProperty(globalThis, Symbol.for(`${KEY}.hot-reload.runtime`))
})

describe('宿主接口对不上时降级', () => {
  const cases: Array<[string, unknown, string]> = [
    ['loader 是 undefined', undefined, '不是对象'],
    ['loader.dir 缺失', { priority: [], task: [] }, 'loader.dir'],
    ['loader.priority 不是数组', { dir: 'plugins', priority: {}, task: [] }, 'loader.priority'],
    [
      'loader.taskMap 不是 Map',
      { dir: 'plugins', priority: [], task: [], taskMap: {}, pluginCountMap: new Map() },
      'loader.taskMap'
    ],
    [
      'unloadPlugin 不是函数',
      {
        dir: 'plugins',
        priority: [],
        task: [],
        taskMap: new Map(),
        pluginCountMap: new Map(),
        load_time: {},
        unloadPlugin: 'nope'
      },
      'loader.unloadPlugin'
    ]
  ]

  it.each(cases)('%s 时返回 unsupported 且一个字都不动', async (_label, raw, expected) => {
    const { reloadHostPlugin } = await loadHostReload()
    const result = await reloadHostPlugin({ loader: raw })

    expect(result.status).toBe('unsupported')
    expect(result.reason).toContain(expected)
    expect(result.registered).toBe(0)
  })

  it('priority[] 里没有本插件的注册记录时拒绝动手', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader, calls } = makeLoader(() => true)
    loader.priority = [{ ...entry('other', 50, 'other-plugin') }]

    const result = await reloadHostPlugin({ loader })

    expect(result.status).toBe('unsupported')
    expect(result.reason).toContain(KEY)
    // key 对不上还硬来的话，unloadPlugin 一条都摘不掉、importPlugin 又按我们的 key 再注册一份
    expect(calls).toEqual([])
  })
})

describe('重建成功', () => {
  it('卸载后重新 import，重排 priority 并起定时任务', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader, calls } = makeLoader(inner => {
      inner.priority.push(entry('tools', -Infinity), entry('admin', 100), entry('help', 100))
      inner.load_time[KEY] = 77
      inner.pluginCountMap.set(KEY, 7)
      return true
    })

    const result = await reloadHostPlugin({ loader })

    expect(result).toEqual({ status: 'reloaded', registered: 3 })
    expect(calls).toEqual([`unload:${KEY}`, `import:${KEY}`, 'createTask'])
    expect(loader.priority.filter(item => item.key === KEY)).toHaveLength(3)
    // 解析入口是 -Infinity，不重排就会被排到别人后面，链接消息先被其它插件截走
    expect(loader.priority.map(item => item.priority)).toEqual([-Infinity, 50, 100, 100])
    expect(loggerMock.error).not.toHaveBeenCalled()
  })

  it('import 路径带 /index.js 和破缓存参数', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader, importedPaths } = makeLoader(inner => {
      inner.priority.push(entry('tools', -Infinity))
      return true
    })

    await reloadHostPlugin({ loader })

    const path = importedPaths[0] ?? ''
    // 宿主 changePlugin 拼的是 `../../plugins/<key>?<ts>`，对 index.js 型插件缺了
    // /index.js，直接 ERR_UNSUPPORTED_DIR_IMPORT
    expect(path).toContain(`../../plugins/${KEY}/index.js?`)
    expect(path).toMatch(/kkkhost=g\d+/)
    // 参数名撞上 GENERATION_QUERY 会让根 URL 凭空多一个「代次」，整棵模块图被打进
    // 一个谁都不认识的代里
    expect(path).not.toMatch(/[?&]kkk=/)
  })

  it('同一代里两次重建拿到相同的破缓存参数', async () => {
    const { reloadHostPlugin, getRuntime } = await loadAll()
    getRuntime().generation = 0
    const paths: string[] = []
    // 时间戳故意不同：参数要是还取 Date.now()，两次就会各留一条永不释放的根 index.js 模块记录
    for (const stamp of [1000, 2000]) {
      vi.spyOn(Date, 'now').mockReturnValue(stamp)
      const { loader, importedPaths } = makeLoader(inner => {
        inner.priority.push(entry('tools', -Infinity))
        return true
      })
      await reloadHostPlugin({ loader })
      paths.push(importedPaths[0] ?? '')
    }
    vi.restoreAllMocks()

    expect(paths[0]).toBe(paths[1])
    expect(paths[0]).toMatch(/kkkhost=g0$/)
  })

  it('换代之后破缓存参数跟着变', async () => {
    const { reloadHostPlugin, getRuntime } = await loadAll()
    const paths: string[] = []
    for (const generation of [0, 1]) {
      getRuntime().generation = generation
      const { loader, importedPaths } = makeLoader(inner => {
        inner.priority.push(entry('tools', -Infinity))
        return true
      })
      await reloadHostPlugin({ loader })
      paths.push(importedPaths[0] ?? '')
    }

    expect(paths[0]).not.toBe(paths[1])
    expect(paths[1]).toMatch(/kkkhost=g1$/)
  })
})

describe('重建失败时回滚', () => {
  it('宿主报告加载失败时还原旧条目、旧计数与 Handler', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader, calls } = makeLoader(() => false)

    const result = await reloadHostPlugin({ loader })

    expect(result.status).toBe('rolledBack')
    expect(result.reason).toContain('importPlugin')
    expect(result.registered).toBe(2)
    // 失败的 import 可能已经注册了一半 app，不清干净就会和 push 回去的旧条目叠成两份
    expect(calls).toEqual([
      `unload:${KEY}`,
      `import:${KEY}`,
      `unload:${KEY}`,
      `registerHandlers:${KEY}.tools`,
      `registerHandlers:${KEY}.admin`,
      'createTask'
    ])
    expect(loader.priority.filter(item => item.key === KEY).map(item => item.plugin.name)).toEqual(['tools', 'admin'])
    expect(loader.load_time[KEY]).toBe(42)
    expect(loader.pluginCountMap.get(KEY)).toBe(6)
    expect([...(loader.taskMap.get(KEY) ?? [])]).toEqual(['kkk-task'])
    expect(loader.task).toContain('kkk-task')
    expect(loggerMock.error).toHaveBeenCalled()
  })

  it('宿主返回 true 但一个 app 都没注册时同样回滚', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    // loadApps 把每个 app 文件的失败都收进 failedFiles 而不抛，全军覆没时宿主照样返回 true
    const { loader } = makeLoader(() => true)

    const result = await reloadHostPlugin({ loader })

    expect(result.status).toBe('rolledBack')
    expect(result.reason).toContain('没有注册任何 app')
    expect(result.registered).toBe(2)
    expect(loader.priority.filter(item => item.key === KEY)).toHaveLength(2)
  })

  it('回滚后仍然重排 priority，旧条目不会留在数组末尾', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeLoader(() => false)

    await reloadHostPlugin({ loader })

    expect(loader.priority.map(item => item.priority)).toEqual([-Infinity, 50, 100])
  })
})

describe('中途抛错', () => {
  it('unloadPlugin 抛错时收口成 failed，不把异常抛给调用点', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeLoader(() => true)
    loader.unloadPlugin = async () => { throw new Error('宿主换了形状') }

    const result = await reloadHostPlugin({ loader })

    expect(result.status).toBe('failed')
    expect(result.reason).toContain('宿主换了形状')
    // 卸载都没成，旧条目还原样挂着
    expect(result.registered).toBe(2)
    expect(loggerMock.error).toHaveBeenCalled()
  })

  it('createTask 抛错时也是 failed', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeLoader(inner => {
      inner.priority.push(entry('tools', -Infinity))
      return true
    })
    loader.createTask = () => { throw new Error('scheduleJob 崩了') }

    const result = await reloadHostPlugin({ loader })

    expect(result.status).toBe('failed')
    expect(result.reason).toContain('scheduleJob 崩了')
  })
})

describe('形状闸门（onlyIfChanged）', () => {
  it('现造的命令表与已注册的相同时返回 unchanged，宿主一个字都不动', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader, calls } = makeLoader(() => true)
    loader.priority = [...sameEntries(), { ...entry('other', 50, 'other-plugin') }]

    const result = await reloadHostPlugin({ loader, onlyIfChanged: true })

    expect(result).toEqual({ status: 'unchanged', registered: 1 })
    expect(calls).toEqual([])
  })

  const regCases: Array<[string, unknown, unknown, string]> = [
    ['已注册的是 RegExp、现造的是同一串字符串', /^#?kkk帮助$/, '^#?kkk帮助$', 'unchanged'],
    ['两边是同一串写坏的正则', '(', '(', 'unchanged'],
    ['写坏的正则与另一串不同', '(', '(a)', 'reloaded']
  ]
  it.each(regCases)('reg 归一：%s', async (_label, registeredReg, freshReg, expected) => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeLoader(inner => {
      inner.priority.push(...changedEntries())
      return true
    })
    loader.priority = [entry('tools', -Infinity, KEY, {
      rule: [{ reg: registeredReg, fnc: 'help' }],
      class: appClass('tools', () => ({ priority: -Infinity, rule: [{ reg: freshReg, fnc: 'help' }] }))
    })]

    const result = await reloadHostPlugin({ loader, onlyIfChanged: true })

    expect(result.status).toBe(expected)
  })

  it('少了一条 rule 时照常重建', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader, calls } = changedLoader()

    const result = await reloadHostPlugin({ loader, onlyIfChanged: true })

    expect(result.status).toBe('reloaded')
    expect(result.shapeKey).toMatch(/^[0-9a-f]{40}$/)
    expect(calls).toEqual([`unload:${KEY}`, `import:${KEY}`, 'createTask'])
  })

  it('只有 task 的 cron 变了也算变了', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeLoader(inner => {
      inner.priority.push(...sameEntries())
      return true
    })
    const task = (cron: string) => ({ name: '抖音更新推送', cron, fnc: () => undefined })
    loader.priority = [entry('push', 100, KEY, {
      task: [task('0 */5 * * * *')],
      class: appClass('push', () => ({ priority: 100, task: [task('0 */10 * * * *')] }))
    })]

    const result = await reloadHostPlugin({ loader, onlyIfChanged: true })

    expect(result.status).toBe('reloaded')
  })

  const priorityCases: Array<[number, number, string]> = [
    [-Infinity, Infinity, 'reloaded'],
    [-Infinity, -Infinity, 'unchanged']
  ]
  // JSON.stringify 把 ±Infinity 都写成 null，直接比会把「解析入口优先级从最先变成最后」看漏
  it.each(priorityCases)('priority %s → %s 时为 %s', async (registered, fresh, expected) => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeLoader(inner => {
      inner.priority.push(...sameEntries())
      return true
    })
    loader.priority = [entry('tools', registered, KEY, { class: appClass('tools', () => ({ priority: fresh })) })]

    const result = await reloadHostPlugin({ loader, onlyIfChanged: true })

    expect(result.status).toBe(expected)
  })

  const permissionCases: Array<[string, string, string]> = [
    ['master', 'all', 'reloaded'],
    ['master', 'master', 'unchanged']
  ]
  // 推送命令的 permission 由 douyin/bilibili.push.permission 现算，是 rule 里唯一随用户配置变的字段
  it.each(permissionCases)('rule 的 permission %s → %s 时为 %s', async (registered, fresh, expected) => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeLoader(inner => {
      inner.priority.push(...sameEntries())
      return true
    })
    const rule = (permission: string) => ({ reg: '^#设置抖音推送', fnc: 'setpushlist', permission })
    loader.priority = [entry('push', 100, KEY, {
      rule: [rule(registered)],
      class: appClass('push', () => ({ priority: 100, rule: [rule(fresh)] }))
    })]

    const result = await reloadHostPlugin({ loader, onlyIfChanged: true })

    expect(result.status).toBe(expected)
  })

  it('现造实例时构造函数抛错，当成变了交给重建', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader, calls } = changedLoader()
    loader.priority = [entry('tools', -Infinity, KEY, {
      class: class { constructor () { throw new Error('配置读挂了') } }
    })]

    const result = await reloadHostPlugin({ loader, onlyIfChanged: true })

    expect(result.status).toBe('reloaded')
    expect(result.shapeKey).toBeUndefined()
    expect(calls[0]).toBe(`unload:${KEY}`)
  })
})

describe('宿主的插件操作表', () => {
  it('initializerMap 里有本插件时返回 unsupported，宿主一个字都不动', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader, calls } = makeLoader(() => true)
    loader.initializerMap = new Map([[KEY, [() => undefined]]])

    const result = await reloadHostPlugin({ loader })

    expect(result.status).toBe('unsupported')
    expect(result.reason).toContain('initializerMap')
    expect(result.registered).toBe(2)
    expect(calls).toEqual([])
  })

  it('同一个 key 有在途操作时先等它结束再卸载', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader, calls } = makeLoader(inner => {
      inner.priority.push(entry('tools', -Infinity))
      return true
    })
    const settle: Array<() => void> = []
    const previous = new Promise<void>(resolve => { settle.push(() => resolve()) })
      .then(() => { calls.push('previous-done') })
    loader.pluginOperations = new Map([[KEY, previous]])

    const running = reloadHostPlugin({ loader })
    settle[0]?.()
    await running

    expect(calls).toEqual(['previous-done', `unload:${KEY}`, `import:${KEY}`, 'createTask'])
  })

  it('在途操作失败时吞掉它的异常，本次照常重建', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeLoader(inner => {
      inner.priority.push(entry('tools', -Infinity))
      return true
    })
    const previous = Promise.reject(new Error('别人的操作挂了'))
    // 宿主自己会接住 previous；这里先挂一个 catch，免得用例本身报 unhandledRejection
    previous.catch(() => undefined)
    loader.pluginOperations = new Map([[KEY, previous]])

    const result = await reloadHostPlugin({ loader })

    expect(result.status).toBe('reloaded')
  })
})

describe('scheduleConfigRebuild 去抖', () => {
  beforeEach(() => { vi.useFakeTimers() })

  const unloads = (calls: string[]) => calls.filter(call => call === `unload:${KEY}`).length

  it('2 秒内连改三次只重建一次', async () => {
    const { scheduleConfigRebuild } = await loadHostReload()
    const { loader, calls } = changedLoader()

    scheduleConfigRebuild('app', { loader })
    await vi.advanceTimersByTimeAsync(500)
    scheduleConfigRebuild('douyin', { loader })
    await vi.advanceTimersByTimeAsync(500)
    scheduleConfigRebuild('bilibili', { loader })
    await vi.advanceTimersByTimeAsync(1999)
    expect(unloads(calls)).toBe(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(unloads(calls)).toBe(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(unloads(calls)).toBe(1)
  })

  const ignored: Array<'upload' | 'pushlist' | 'cookies' | 'request'> = ['upload', 'pushlist', 'cookies', 'request']
  it.each(ignored)('%s 不在五份名单里，不排重建', async (name) => {
    const { scheduleConfigRebuild, listDisposers } = await loadAll()
    const { loader, calls } = changedLoader()

    scheduleConfigRebuild(name, { loader })
    await vi.advanceTimersByTimeAsync(10_000)

    expect(calls).toEqual([])
    expect(listDisposers()).not.toContain('hostReload:configRebuild')
  })

  it('前提：没有降级文件时同一个替身会走到卸载', async () => {
    const { scheduleConfigRebuild, CONFIG_REBUILD_DEBOUNCE_MS } = await loadHostReload()
    const { loader, calls } = changedLoader()

    scheduleConfigRebuild('douyin', { loader })
    await vi.advanceTimersByTimeAsync(CONFIG_REBUILD_DEBOUNCE_MS)

    expect(unloads(calls)).toBe(1)
  })

  it('五份里有一份解析失败就跳过重建，哪怕这次改的是另一份', async () => {
    const { scheduleConfigRebuild, recordConfigParseFailure, CONFIG_REBUILD_DEBOUNCE_MS } = await loadAll()
    const { loader, calls } = changedLoader()
    recordConfigParseFailure(yamlPath('config', 'app.yaml'), new Error('bad indentation'))

    scheduleConfigRebuild('douyin', { loader })
    await vi.advanceTimersByTimeAsync(CONFIG_REBUILD_DEBOUNCE_MS)

    expect(unloads(calls)).toBe(0)
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining('config/app.yaml'))
  })

  const degradedCases: Array<[string, string, number]> = [
    ['default_config', 'douyin.yaml', 0],
    ['config', 'upload.yaml', 1]
  ]
  it.each(degradedCases)('降级的是 %s/%s 时卸载 %s 次', async (directory, file, expected) => {
    const { scheduleConfigRebuild, recordConfigParseFailure, CONFIG_REBUILD_DEBOUNCE_MS } = await loadAll()
    const { loader, calls } = changedLoader()
    recordConfigParseFailure(yamlPath(directory, file), new Error('bad indentation'))

    scheduleConfigRebuild('app', { loader })
    await vi.advanceTimersByTimeAsync(CONFIG_REBUILD_DEBOUNCE_MS)

    expect(unloads(calls)).toBe(expected)
  })

  it('跳过后改好文件再改一次只重建一次，跳过那次的配置名不会被连带重放', async () => {
    const { scheduleConfigRebuild, recordConfigParseFailure, recordConfigParseSuccess, CONFIG_REBUILD_DEBOUNCE_MS } = await loadAll()
    const { loader, calls } = changedLoader()
    const file = yamlPath('config', 'app.yaml')
    recordConfigParseFailure(file, new Error('bad indentation'))
    scheduleConfigRebuild('douyin', { loader })
    await vi.advanceTimersByTimeAsync(CONFIG_REBUILD_DEBOUNCE_MS)
    expect(unloads(calls)).toBe(0)

    recordConfigParseSuccess(file)
    scheduleConfigRebuild('app', { loader })
    await vi.advanceTimersByTimeAsync(CONFIG_REBUILD_DEBOUNCE_MS)
    expect(unloads(calls)).toBe(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(unloads(calls)).toBe(1)
  })

  it('手动重载进行中时不抢跑，等它结束后再重建', async () => {
    const { scheduleConfigRebuild, getRuntime, CONFIG_REBUILD_DEBOUNCE_MS } = await loadAll()
    const { loader, calls } = changedLoader()
    getRuntime().reloading = true

    scheduleConfigRebuild('app', { loader })
    await vi.advanceTimersByTimeAsync(CONFIG_REBUILD_DEBOUNCE_MS * 3)
    expect(calls).toEqual([])

    getRuntime().reloading = false
    await vi.advanceTimersByTimeAsync(CONFIG_REBUILD_DEBOUNCE_MS)
    expect(unloads(calls)).toBe(1)
  })

  it('arm 时登记 disposer，手动重载撤掉挂起的这次', async () => {
    const { scheduleConfigRebuild, listDisposers, runDisposers } = await loadAll()
    const { loader, calls } = changedLoader()

    scheduleConfigRebuild('app', { loader })
    expect(listDisposers()).toContain('hostReload:configRebuild')
    await runDisposers()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(calls).toEqual([])
  })

  it('重建期间 reloading 为真，结束后复位，重建抛错时也复位', async () => {
    const { scheduleConfigRebuild, getRuntime, CONFIG_REBUILD_DEBOUNCE_MS } = await loadAll()
    const seen: boolean[] = []
    const { loader } = changedLoader(inner => {
      seen.push(getRuntime().reloading)
      inner.priority.push(...changedEntries())
      return true
    })

    scheduleConfigRebuild('app', { loader })
    await vi.advanceTimersByTimeAsync(CONFIG_REBUILD_DEBOUNCE_MS)
    expect(seen).toEqual([true])
    expect(getRuntime().reloading).toBe(false)

    loader.unloadPlugin = async () => { throw new Error('宿主换了形状') }
    scheduleConfigRebuild('app', { loader })
    await vi.advanceTimersByTimeAsync(CONFIG_REBUILD_DEBOUNCE_MS)
    expect(getRuntime().reloading).toBe(false)
  })
})

describe('自动重建没生效时私聊主人', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('回滚时私聊一句，带上原因', async () => {
    const { scheduleConfigRebuild } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader } = changedLoader(() => false)

    await save(scheduleConfigRebuild, loader)

    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    expect(sendMasterMsg.mock.calls[0]?.[0]).toBe(`${pluginPrefix}改了配置后自动重建命令表失败，已回滚到旧命令表：宿主 importPlugin 报告加载失败。新改的开关暂未生效，可以发 #kkk重载 再试，或重启 Bot`)
    // sendToMasters 在 TRSS 上返回 []，误判成 undefined 就会多打这条
    expect(loggerMock.warn).not.toHaveBeenCalledWith(expect.stringContaining('宿主没有'))
  })

  it('同一句失败只私聊一次，中间成功过一次就再发', async () => {
    const { scheduleConfigRebuild } = await loadAll()
    const sendMasterMsg = installBot()
    let importOk = false
    const { loader } = changedLoader(inner => {
      if (!importOk) return false
      inner.priority.push(...changedEntries())
      return true
    })

    await save(scheduleConfigRebuild, loader)
    await save(scheduleConfigRebuild, loader)
    expect(sendMasterMsg).toHaveBeenCalledTimes(1)

    importOk = true
    await save(scheduleConfigRebuild, loader)
    importOk = false
    await save(scheduleConfigRebuild, loader)
    expect(sendMasterMsg).toHaveBeenCalledTimes(2)
  })

  it('宿主登记了本插件的清理函数时私聊「不支持」', async () => {
    const { scheduleConfigRebuild } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader, calls } = changedLoader()
    loader.initializerMap = new Map([[KEY, [() => undefined]]])

    await save(scheduleConfigRebuild, loader)

    expect(calls).toEqual([])
    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    expect(sendMasterMsg.mock.calls[0]?.[0]).toContain('宿主不支持自动重建命令表')
  })

  it('跳过坏 yaml 时私聊，config/ 下的坏文件承诺改好后自动重建', async () => {
    const { scheduleConfigRebuild, recordConfigParseFailure } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader } = changedLoader()
    recordConfigParseFailure(yamlPath('config', 'app.yaml'), new Error('bad indentation'))

    await save(scheduleConfigRebuild, loader)

    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    expect(sendMasterMsg.mock.calls[0]?.[0]).toBe(`${pluginPrefix}config/app.yaml 解析失败，这次改动没有重建命令表（坏文件会按默认值读，可能打开你关掉的功能）。改好文件后会自动重建，发 #kkk版本 可以看到是哪一份`)
  })

  it('default_config/ 下的坏文件不承诺自动重建', async () => {
    const { scheduleConfigRebuild, recordConfigParseFailure } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader } = changedLoader()
    recordConfigParseFailure(yamlPath('default_config', 'app.yaml'), new Error('bad indentation'))

    await save(scheduleConfigRebuild, loader)

    const text = String(sendMasterMsg.mock.calls[0]?.[0])
    expect(text).toContain('default_config/app.yaml 解析失败')
    expect(text).not.toContain('会自动重建')
    expect(text).toContain('通常更新插件后发 #kkk重载 即可恢复，不行就重启 Bot')
  })

  it('同一个坏文件只私聊一次，中间好过一次再坏就再发', async () => {
    const { scheduleConfigRebuild, recordConfigParseFailure, recordConfigParseSuccess } = await loadAll()
    const sendMasterMsg = installBot()
    // 好的那一次形状没变、不私聊，只用来清掉跳过那一槽
    const { loader } = makeLoader(() => true)
    loader.priority = sameEntries()
    const file = yamlPath('config', 'app.yaml')

    recordConfigParseFailure(file, new Error('bad indentation'))
    await save(scheduleConfigRebuild, loader)
    await save(scheduleConfigRebuild, loader)
    expect(sendMasterMsg).toHaveBeenCalledTimes(1)

    recordConfigParseSuccess(file)
    await save(scheduleConfigRebuild, loader)
    recordConfigParseFailure(file, new Error('bad indentation'))
    await save(scheduleConfigRebuild, loader)
    expect(sendMasterMsg).toHaveBeenCalledTimes(2)
  })

  it('坏 yaml 与「不支持」交替出现时两槽互不顶掉', async () => {
    const { scheduleConfigRebuild, recordConfigParseFailure, recordConfigParseSuccess } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader } = oldTrssLoader(changedEntries())
    const file = yamlPath('config', 'app.yaml')

    for (const broken of [true, false, true, false]) {
      if (broken) recordConfigParseFailure(file, new Error('bad indentation'))
      else recordConfigParseSuccess(file)
      await save(scheduleConfigRebuild, loader)
    }

    // 坏、不支持各一次，第二轮坏 yaml 是重新坏的、再发一次；第二轮「不支持」形状没换，不重发
    expect(sendMasterMsg).toHaveBeenCalledTimes(3)
  })

  it('旧 TRSS 上形状没变时不私聊、不碰宿主', async () => {
    const { scheduleConfigRebuild, reloadHostPlugin } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader, calls } = oldTrssLoader(sameEntries())

    await save(scheduleConfigRebuild, loader)

    expect(sendMasterMsg).not.toHaveBeenCalled()
    expect(calls).toEqual([])
    expect((await reloadHostPlugin({ loader, onlyIfChanged: true })).status).toBe('unchanged')
  })

  it('旧 TRSS 上形状变了时私聊一次「要重启」，同一形状再改不重发', async () => {
    const { scheduleConfigRebuild } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader, calls } = oldTrssLoader(changedEntries())

    await save(scheduleConfigRebuild, loader)
    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    expect(sendMasterMsg.mock.calls[0]?.[0]).toContain('要重启 Bot 才生效')

    await save(scheduleConfigRebuild, loader, 'douyin')
    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([])
  })

  it('reloadHostPlugin 抛出的异常被 fire 接住：不漏成 unhandledRejection，复位 reloading 并私聊', async () => {
    const { scheduleConfigRebuild, getRuntime } = await loadAll()
    const sendMasterMsg = installBot()
    const loader = {
      get priority (): never { throw new Error('boom') }
    }

    await save(scheduleConfigRebuild, loader)

    expect(getRuntime().reloading).toBe(false)
    expect(loggerMock.error).toHaveBeenCalledWith('[热重载] 改配置后的自动重建抛出异常', expect.any(Error))
    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    expect(sendMasterMsg.mock.calls[0]?.[0]).toContain('中途出错：boom')
  })

  it('宿主没有 sendMasterMsg 也没有 pickFriend 时只打 warn', async () => {
    const { scheduleConfigRebuild } = await loadAll()
    Reflect.set(globalThis, 'Bot', {})
    const { loader } = changedLoader(() => false)

    await save(scheduleConfigRebuild, loader)

    expect(loggerMock.warn).toHaveBeenCalledWith('[热重载] 宿主没有 Bot.sendMasterMsg，改配置后自动重建的提示未能私聊主人')
  })

  it('sendMasterMsg 自己 reject 时打 warn，reloading 照样复位', async () => {
    const { scheduleConfigRebuild, getRuntime } = await loadAll()
    const sendMasterMsg = vi.fn(async (_message: unknown): Promise<never> => { throw new Error('离线') })
    Reflect.set(globalThis, 'Bot', { sendMasterMsg })
    const { loader } = changedLoader(() => false)

    await save(scheduleConfigRebuild, loader)

    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    expect(loggerMock.warn).toHaveBeenCalledWith('[热重载] 改配置后自动重建的提示私聊主人失败', expect.any(Error))
    expect(getRuntime().reloading).toBe(false)
  })

  it('手动 reloadHostPlugin 失败时不私聊：结果已经回给发命令的人', async () => {
    const { reloadHostPlugin } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader } = changedLoader(() => false)

    const result = await reloadHostPlugin({ loader })

    expect(result.status).toBe('rolledBack')
    expect(sendMasterMsg).not.toHaveBeenCalled()
  })
})

describe('Miao 形状的宿主（条目不带 plugin）', () => {
  beforeEach(() => { vi.useFakeTimers() })

  /**
   * Miao 354b8061 的替身：条目只有 `{ class, key, name, priority }`，loader 上只有 importPlugin、
   * createTask、changePlugin、priority、task。kkkA / kkkB 每次 `new` 都读 `configMock`。
   * @returns 可变的配置、两个 app 类与 loader
   */
  const makeMiao = () => {
    const configMock = { theme: 0, kuaishou: true, douyinPush: false, bilibiliPush: false }
    const push = (name: string) => ({ name, cron: '0 */10 * * * *', fnc: () => undefined })
    const kkkA = appClass('kkkA', () => ({ priority: -Infinity, rule: configMock.kuaishou ? [HELP_RULE, KS_RULE] : [HELP_RULE] }))
    const kkkB = appClass('kkkB', () => ({
      priority: 100,
      task: [...(configMock.douyinPush ? [push('抖音更新推送')] : []), ...(configMock.bilibiliPush ? [push('哔哩哔哩更新推送')] : [])]
    }))
    const loader = {
      priority: [
        { class: kkkA, key: KEY, name: 'kkkA', priority: -Infinity },
        { class: kkkB, key: KEY, name: 'kkkB', priority: 100 },
        { class: appClass('other', () => ({})), key: 'other-plugin', name: 'other', priority: 50 }
      ],
      task: [],
      importPlugin: async () => true,
      createTask: () => undefined,
      changePlugin: async () => undefined
    }
    return { configMock, apps: { kkkA, kkkB }, loader }
  }

  it('Miao 默认配置变坏仍提示更新或重装后重启', async () => {
    const { scheduleConfigRebuild, recordConfigParseFailure } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader } = makeMiao()
    recordConfigParseFailure(yamlPath('default_config', 'douyin.yaml'), new Error('bad indentation'))

    await save(scheduleConfigRebuild, loader, 'douyin')

    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    const text = String(sendMasterMsg.mock.calls[0]?.[0])
    expect(text).toContain('default_config/douyin.yaml 解析失败')
    expect(text).toContain('要更新或重装插件后重启 Bot')
    expect(text).not.toContain('#kkk重载')
  })

  it('改了跟命令表无关的配置：不私聊', async () => {
    const { scheduleConfigRebuild, recordCommandShapeBaseline } = await loadAll()
    const sendMasterMsg = installBot()
    const { configMock, apps, loader } = makeMiao()
    recordCommandShapeBaseline(apps)

    configMock.theme = 1
    await save(scheduleConfigRebuild, loader)

    expect(sendMasterMsg).not.toHaveBeenCalled()
  })

  it('只改 rule（关掉快手解析）：不私聊，Miao 每条消息现造实例，rule 本来是活的', async () => {
    const { scheduleConfigRebuild, recordCommandShapeBaseline } = await loadAll()
    const sendMasterMsg = installBot()
    const { configMock, apps, loader } = makeMiao()
    recordCommandShapeBaseline(apps)

    configMock.kuaishou = false
    await save(scheduleConfigRebuild, loader)

    expect(sendMasterMsg).not.toHaveBeenCalled()
  })

  it('加了一个 task（打开推送）：私聊一次，同一形状再存不重发', async () => {
    const { scheduleConfigRebuild, recordCommandShapeBaseline } = await loadAll()
    const sendMasterMsg = installBot()
    const { configMock, apps, loader } = makeMiao()
    recordCommandShapeBaseline(apps)

    configMock.douyinPush = true
    await save(scheduleConfigRebuild, loader)
    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
    expect(sendMasterMsg.mock.calls[0]?.[0]).toContain('要重启 Bot 才生效')

    await save(scheduleConfigRebuild, loader)
    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
  })

  it('A → B → A → B：只在第一次到 B 时私聊', async () => {
    const { scheduleConfigRebuild, recordCommandShapeBaseline } = await loadAll()
    const sendMasterMsg = installBot()
    const { configMock, apps, loader } = makeMiao()
    recordCommandShapeBaseline(apps)

    for (const on of [true, false, true]) {
      configMock.douyinPush = on
      await save(scheduleConfigRebuild, loader)
    }

    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
  })

  it('A → B → C：两个不同的新形状各私聊一次', async () => {
    const { scheduleConfigRebuild, recordCommandShapeBaseline } = await loadAll()
    const sendMasterMsg = installBot()
    const { configMock, apps, loader } = makeMiao()
    recordCommandShapeBaseline(apps)

    configMock.douyinPush = true
    await save(scheduleConfigRebuild, loader)
    configMock.bilibiliPush = true
    await save(scheduleConfigRebuild, loader)

    expect(sendMasterMsg).toHaveBeenCalledTimes(2)
  })

  it('没记基线时当成变了，私聊一次', async () => {
    const { scheduleConfigRebuild } = await loadAll()
    const sendMasterMsg = installBot()
    const { loader } = makeMiao()

    await save(scheduleConfigRebuild, loader)

    expect(sendMasterMsg).toHaveBeenCalledTimes(1)
  })

  it('Bot 没有 sendMasterMsg 时按 masterQQ 逐个 pickFriend 私聊', async () => {
    vi.doMock('../../src/runtime/config', () => ({ default: { masterQQ: ['10001', '10002'] } }))
    const { scheduleConfigRebuild, recordCommandShapeBaseline } = await loadAll()
    const sendMsg = vi.fn(async (_message: unknown) => ({ message_id: 'm1' }))
    const pickFriend = vi.fn((_qq: unknown) => ({ sendMsg }))
    Reflect.set(globalThis, 'Bot', { pickFriend })
    const { configMock, apps, loader } = makeMiao()
    recordCommandShapeBaseline(apps)

    configMock.douyinPush = true
    await save(scheduleConfigRebuild, loader)
    // 动态 import 走真的模块加载，不是纯 promise 链，假时钟推不动它
    vi.useRealTimers()
    await vi.waitFor(() => { expect(sendMsg).toHaveBeenCalledTimes(2) }, { timeout: 5000 })

    expect(pickFriend.mock.calls.map(call => call[0])).toEqual(['10001', '10002'])
    expect(sendMsg.mock.calls[0]?.[0]).toContain('要重启 Bot 才生效')
    expect(loggerMock.warn).not.toHaveBeenCalledWith(expect.stringContaining('没能私聊到主人'))
  })

  it('第一个主人发送失败时，后面的主人照样收到，失败的号打进 warn', async () => {
    vi.doMock('../../src/runtime/config', () => ({ default: { masterQQ: ['10001', '10002'] } }))
    const { scheduleConfigRebuild, recordCommandShapeBaseline } = await loadAll()
    const sendMsg = vi.fn(async (_message: unknown) => ({ message_id: 'm1' }))
    const pickFriend = vi.fn((qq: unknown) => qq === '10001' ? { sendMsg: async () => { throw new Error('不是好友') } } : { sendMsg })
    Reflect.set(globalThis, 'Bot', { pickFriend })
    const { configMock, apps, loader } = makeMiao()
    recordCommandShapeBaseline(apps)

    configMock.douyinPush = true
    await save(scheduleConfigRebuild, loader)
    vi.useRealTimers()
    await vi.waitFor(() => {
      expect(loggerMock.warn).toHaveBeenCalledWith('[热重载] 改配置后自动重建的提示没能私聊到主人 10001')
    }, { timeout: 5000 })

    expect(sendMsg).toHaveBeenCalledTimes(1)
  })

  it('取 masterQQ 的动态 import 失败时只打 warn，reloading 照样复位', async () => {
    const { scheduleConfigRebuild, recordCommandShapeBaseline, getRuntime } = await loadAll()
    const pickFriend = vi.fn((_qq: unknown) => ({ sendMsg: vi.fn(async () => undefined) }))
    Reflect.set(globalThis, 'Bot', { pickFriend })
    const { configMock, apps, loader } = makeMiao()
    recordCommandShapeBaseline(apps)

    configMock.douyinPush = true
    await save(scheduleConfigRebuild, loader)
    vi.useRealTimers()
    await vi.waitFor(() => {
      expect(loggerMock.warn).toHaveBeenCalledWith('[热重载] 改配置后自动重建的提示私聊主人失败', expect.anything())
    }, { timeout: 5000 })

    expect(pickFriend).not.toHaveBeenCalled()
    expect(getRuntime().reloading).toBe(false)
  })

  it('同名 app 换类并按新优先级排序，不重建任务', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeMiao()
    const NewA = appClass('kkkA', () => ({ priority: -Infinity }))
    const NewB = appClass('kkkB', () => ({ priority: 200 }))
    const other = loader.priority.find(item => item.key === 'other-plugin')
    const createTask = vi.spyOn(loader, 'createTask')
    const changePlugin = vi.spyOn(loader, 'changePlugin')
    const importPlugin = vi.spyOn(loader, 'importPlugin')

    const result = await reloadHostPlugin({ loader, apps: { kkkA: NewA, kkkB: NewB } })

    expect(result.status).toBe('reloaded')
    expect(result.swapped).toBe(true)
    expect(result.registered).toBe(2)
    expect(loader.priority.find(item => item.key === KEY && item.name === 'kkkA')?.class).toBe(NewA)
    expect(loader.priority.find(item => item.key === KEY && item.name === 'kkkB')?.class).toBe(NewB)
    expect(loader.priority.find(item => item.key === KEY && item.name === 'kkkB')?.priority).toBe(200)
    expect(loader.priority.find(item => item.key === 'other-plugin')).toBe(other)
    expect(loader.priority.map(item => item.name)).toEqual(['kkkA', 'other', 'kkkB'])
    expect(createTask).not.toHaveBeenCalled()
    expect(changePlugin).not.toHaveBeenCalled()
    expect(importPlugin).not.toHaveBeenCalled()
  })

  it('新代增删 app 时不动宿主数组', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeMiao()
    const NewA = appClass('kkkA', () => ({ priority: -Infinity }))
    const priorityBefore = loader.priority
    const entriesBefore = [...loader.priority]

    const result = await reloadHostPlugin({ loader, apps: { kkkA: NewA } })

    expect(result.status).toBe('unsupported')
    expect(result.reason).toBe('新代增删了 app')
    expect(loader.priority).toBe(priorityBefore)
    expect(loader.priority).toHaveLength(entriesBefore.length)
    entriesBefore.forEach((item, index) => { expect(loader.priority[index]).toBe(item) })
  })

  it('带原型 init 的新 app 不做换类', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeMiao()
    class NewA extends appClass('kkkA', () => ({ priority: -Infinity })) {
      init () { return undefined }
    }
    const NewB = appClass('kkkB', () => ({ priority: 200 }))
    const priorityBefore = loader.priority
    const entriesBefore = [...loader.priority]

    const result = await reloadHostPlugin({ loader, apps: { kkkA: NewA, kkkB: NewB } })

    expect(result.status).toBe('unsupported')
    expect(result.reason).toBe('新代 app 带 init 或 handler，换类不会执行它们')
    expect(loader.priority).toBe(priorityBefore)
    expect(loader.priority).toHaveLength(entriesBefore.length)
    entriesBefore.forEach((item, index) => { expect(loader.priority[index]).toBe(item) })
  })

  it('带实例 handler 的新 app 不做换类', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeMiao()
    const NewA = appClass('kkkA', () => ({ priority: -Infinity }))
    class NewB extends appClass('kkkB', () => ({ priority: 200 })) {
      handler = {}
    }
    const priorityBefore = loader.priority
    const entriesBefore = [...loader.priority]

    const result = await reloadHostPlugin({ loader, apps: { kkkA: NewA, kkkB: NewB } })

    expect(result.status).toBe('unsupported')
    expect(result.reason).toBe('新代 app 带 init 或 handler，换类不会执行它们')
    expect(loader.priority).toBe(priorityBefore)
    expect(loader.priority).toHaveLength(entriesBefore.length)
    entriesBefore.forEach((item, index) => { expect(loader.priority[index]).toBe(item) })
  })

  it('构造抛错时保留宿主原数组并带回原因', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeMiao()
    const NewA = appClass('kkkA', () => ({ priority: 10 }))
    const NewB = appClass('kkkB', () => { throw new Error('boom') })
    const priorityBefore = loader.priority
    const entriesBefore = [...loader.priority]
    const aBefore = loader.priority.find(item => item.key === KEY && item.name === 'kkkA')
    const bBefore = loader.priority.find(item => item.key === KEY && item.name === 'kkkB')
    expect(aBefore).toBeDefined()
    expect(bBefore).toBeDefined()
    const aClassBefore = aBefore?.class
    const aPriorityBefore = aBefore?.priority
    const bClassBefore = bBefore?.class
    const bPriorityBefore = bBefore?.priority

    const result = await reloadHostPlugin({ loader, apps: { kkkA: NewA, kkkB: NewB } })

    expect(result.status).toBe('failed')
    expect(result.hostUntouched).toBe(true)
    expect(result.reason).toBe('新代 app 构造抛错：boom')
    const aAfter = loader.priority.find(item => item.key === KEY && item.name === 'kkkA')
    const bAfter = loader.priority.find(item => item.key === KEY && item.name === 'kkkB')
    expect(aAfter?.class).toBe(aClassBefore)
    expect(aAfter?.priority).toBe(aPriorityBefore)
    expect(bAfter?.class).toBe(bClassBefore)
    expect(bAfter?.priority).toBe(bPriorityBefore)
    expect(loader.priority).toBe(priorityBefore)
    expect(loader.priority).toHaveLength(entriesBefore.length)
    entriesBefore.forEach((item, index) => { expect(loader.priority[index]).toBe(item) })
  })

  it('构造抛错优先于新代增删 app', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const { loader } = makeMiao()
    const NewA = appClass('kkkA', () => ({ priority: -Infinity }))
    const ThrowingB = appClass('kkkB', () => { throw new Error('boom') })
    const readC = vi.fn(() => ({ priority: 300 }))
    const NewC = appClass('kkkC', readC)

    const result = await reloadHostPlugin({ loader, apps: { kkkA: NewA, kkkB: ThrowingB, kkkC: NewC } })

    expect(result.status).toBe('failed')
    expect(result.hostUntouched).toBe(true)
    expect(result.reason).toBe('新代 app 构造抛错：boom')
    expect(readC).not.toHaveBeenCalled()
  })
})
