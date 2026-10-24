import { beforeEach, describe, expect, it, vi } from 'vitest'

const loggerMock = vi.hoisted(() => ({
  trace: vi.fn(), debug: vi.fn(), mark: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn()
}))
vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: loggerMock }))

/** 本插件在宿主 `priority[]` 里的注册 key，等于插件目录名 */
const KEY = 'kkkkkk-10086'

interface FakeEntry {
  key: string
  plugin: { namespace?: string, name: string }
  namespace?: string
  priority: number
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
}

const entry = (name: string, priority: number, key = KEY): FakeEntry =>
  ({ key, plugin: { name, namespace: `${key}.${name}` }, namespace: `${key}.${name}`, priority })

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

const loadHostReload = async () => await import('../../src/module/hot-reload/host-reload')

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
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
    expect(path).toMatch(/kkkhost=\d+/)
    // 参数名撞上 GENERATION_QUERY 会让根 URL 凭空多一个「代次」，整棵模块图被打进
    // 一个谁都不认识的代里
    expect(path).not.toMatch(/[?&]kkk=/)
  })

  it('两次重建拿到不同的破缓存参数', async () => {
    const { reloadHostPlugin } = await loadHostReload()
    const paths: string[] = []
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

    expect(paths[0]).not.toBe(paths[1])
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
