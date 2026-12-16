import { randomUUID } from 'node:crypto'
import type { Dir } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CacheKind, CacheManager, CachePolicy } from '@/module/utils/cache/workspace'

type Operation = 'open' | 'read' | 'entry' | 'write' | 'rename' | 'mkdir' | 'unlink' | 'rmdir' | 'opendir'
interface IoEvent { operation: Operation, path: string, target?: string, bytes: number, succeeded: boolean }
type IoHook = (event: IoEvent) => void | Promise<void>
const io = vi.hoisted(() => ({
  before: undefined as IoHook | undefined,
  after: undefined as IoHook | undefined,
  events: [] as IoEvent[],
  directories: new Set<Dir>()
}))

vi.mock('node:fs', async () => ({ ...await vi.importActual<typeof import('node:fs')>('node:fs') }))

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const perform = async <Result>(operation: Operation, path: string, action: () => Promise<Result>, target?: string): Promise<Result> => {
    const event: IoEvent = { operation, path: path.replaceAll('\\', '/'), target: target?.replaceAll('\\', '/'), bytes: 0, succeeded: false }
    if (operation === 'unlink') {
      try { event.bytes = (await actual.lstat(path)).size } catch {}
    }
    io.events.push(event)
    await io.before?.(event)
    const result = await action()
    event.succeeded = true
    await io.after?.(event)
    return result
  }
  return {
    ...actual,
    mkdir: (...args: Parameters<typeof actual.mkdir>) => perform('mkdir', String(args[0]), () => actual.mkdir(...args)),
    rename: (...args: Parameters<typeof actual.rename>) => perform('rename', String(args[0]), () => actual.rename(...args), String(args[1])),
    unlink: (path: Parameters<typeof actual.unlink>[0]) => perform('unlink', String(path), () => actual.unlink(path)),
    rmdir: (...args: Parameters<typeof actual.rmdir>) => perform('rmdir', String(args[0]), () => actual.rmdir(...args)),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await perform('open', String(args[0]), () => actual.open(...args))
      const read = handle.read.bind(handle)
      handle.read = ((...values: Parameters<typeof handle.read>) => perform('read', String(args[0]), () => read(...values))) as typeof handle.read
      const write = handle.writeFile.bind(handle)
      handle.writeFile = (...values: Parameters<typeof handle.writeFile>) => perform('write', String(args[0]), () => write(...values))
      return handle
    },
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      const directory = await perform('opendir', String(args[0]), () => actual.opendir(...args))
      io.directories.add(directory)
      const read = directory.read.bind(directory)
      directory.read = (async () => {
        const entry = await read()
        if (entry) await perform('entry', String(args[0]), async () => entry, entry.name)
        return entry
      }) as typeof directory.read
      const close = directory.close.bind(directory)
      directory.close = (() => close().finally(() => { io.directories.delete(directory) })) as typeof directory.close
      return directory
    }
  }
})

const disk = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
type Core = typeof import('@/module/utils/cache/workspace')
type Lifecycle = ReturnType<Core['createCacheLifecycle']>
type Options = ConstructorParameters<Core['CacheManager']>[0]
type Workspace = Awaited<ReturnType<CacheManager['createWorkspace']>>
interface OwnerRecord {
  workspaceNonce: string
  originalName: string
  tombName: string
  phase: string
  [key: string]: unknown
}
interface OwnedPaths { original: string, tomb: string, control: string, owner: OwnerRecord }
interface DeleteRound {
  result: Awaited<ReturnType<CacheManager['sweep']>>
  attempts: number
  number: number
  inUse: boolean
}

let core: Core
let root: string
let ownerToken: string
let time: number
let lifecycle: Lifecycle
const managers: CacheManager[] = []
const gates = new Set<() => void>()
const pending = new Set<Promise<unknown>>()
const hour = 3_600_000
const cacheKey = Symbol.for('kkkkkk-10086.cache.lifecycle')
const hotKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
const globalState = globalThis as Record<PropertyKey, unknown>

const exists = async (path: string): Promise<boolean> => {
  try { await disk.access(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}
const json = async (path: string): Promise<Record<string, unknown>> => JSON.parse(await disk.readFile(path, 'utf8')) as Record<string, unknown>
const roots = (): { htmlRoot: string, mediaRoot: string } => ({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media') })
const manager = (policy: Partial<CachePolicy> = {}, options: Partial<Options> = {}): CacheManager => {
  const instance = new core.CacheManager({
    ...roots(),
    lifecycle,
    generation: 0,
    now: () => time,
    host: 'cache-test-host',
    pid: 100,
    isProcessAlive: pid => pid === 100 || pid === 200,
    policy,
    ...options
  })
  managers.push(instance)
  return instance
}
const track = <Result>(promise: Promise<Result>): Promise<Result> => {
  pending.add(promise)
  promise.then(() => pending.delete(promise), () => pending.delete(promise))
  return promise
}
const deferred = (): { promise: Promise<void>, resolve: () => void } => {
  let finish: () => void = () => {}
  const promise = new Promise<void>(resolve => { finish = resolve })
  const release = (): void => { gates.delete(release); finish() }
  gates.add(release)
  return { promise, resolve: release }
}
const deny = (message = '受控文件系统故障'): Error & { code: string } => Object.assign(new Error(message), { code: 'EACCES' })
const deletion = (event: IoEvent): boolean => event.operation === 'unlink' || event.operation === 'rmdir'
const leaseUnlink = (event: IoEvent): boolean => event.operation === 'unlink' && event.path.includes('/.leases/')
const metadataPublish = (event: IoEvent): boolean => event.operation === 'rename' && event.target?.endsWith('/.kkk-cache.json') === true
const donePublish = (event: IoEvent): boolean => event.operation === 'rename' && event.target?.includes('/done/') === true

const ownedPaths = async (workspace: Pick<Workspace, 'path'>): Promise<OwnedPaths> => {
  const metadata = await json(join(workspace.path, '.kkk-cache.json'))
  expect(typeof metadata.workspaceNonce).toBe('string')
  const control = join(dirname(workspace.path), '.kkkkkk-10086-control', String(metadata.workspaceNonce))
  const owner = await json(join(control, 'owner.json')) as OwnerRecord
  const stat = await disk.lstat(workspace.path, { bigint: true })
  const identity = { dev: stat.dev.toString(), ino: stat.ino.toString() }
  expect(owner).toMatchObject(identity)
  expect(metadata).toMatchObject(identity)
  expect(owner.originalName).toBe(basename(workspace.path))
  return { original: workspace.path, tomb: join(dirname(workspace.path), owner.tombName), control, owner }
}
const gone = async (paths: OwnedPaths): Promise<boolean> =>
  !(await exists(paths.original)) && !(await exists(paths.tomb)) && !(await exists(paths.control))

const assertWindow = (state = lifecycle): void => {
  const records = [...state.responsibilities.values()]
  expect(records.length).toBeLessThanOrEqual(2048)
  expect(records.filter(record => record.pool === 'ordinary').length).toBeLessThanOrEqual(1920)
  expect(records.filter(record => record.pool === 'control').length).toBeLessThanOrEqual(128)
  expect(state.inventory.size + Number(state.scanner?.inspected !== undefined)).toBeLessThanOrEqual(2048)
  expect(records.every(record => Object.values(record).every(value =>
    typeof value !== 'function' && !(value instanceof core.CacheManager) && !(value instanceof Promise)
  ))).toBe(true)
}

const sweep = async (instance: CacheManager, limits = { scanned: 500, attempts: 100, bytes: 64 * 1024 * 1024 }) => {
  io.events.length = 0
  const result = await instance.sweep()
  const events = io.events.slice()
  const attempts = events.filter(deletion)
  const files = events.filter(event => event.operation === 'unlink' && event.succeeded)
  const inspections = events.filter(event => event.operation === 'entry' ||
    (event.operation === 'read' && (event.path.includes('/.leases/') || event.path.includes('/done/'))))
  expect(result.scanned).toBeLessThanOrEqual(limits.scanned)
  expect(inspections.length, '真实目录项和 lease/凭据检查不能超出报告的扫描数').toBeLessThanOrEqual(result.scanned)
  expect(inspections.length).toBeLessThanOrEqual(limits.scanned)
  expect(attempts.length).toBeLessThanOrEqual(limits.attempts)
  expect(result.deleted).toBe(files.length)
  expect(result.bytes).toBe(files.reduce((total, event) => total + event.bytes, 0))
  if (result.bytes > limits.bytes) expect(files).toHaveLength(1)
  assertWindow(Reflect.get(instance, 'lifecycle') as Lifecycle)
  return { result, events, files }
}
const rounds = async (instance: CacheManager, count = 24): Promise<void> => {
  for (let round = 0; round < count; round++) await sweep(instance)
}
const drain = async (instance: CacheManager, paths: OwnedPaths[], count = 400, limits?: Parameters<typeof sweep>[1], recordHistory = true): Promise<Awaited<ReturnType<typeof sweep>>[]> => {
  const history: Awaited<ReturnType<typeof sweep>>[] = []
  const remaining = new Set(paths)
  for (let round = 0; round < count; round++) {
    const result = await sweep(instance, limits)
    if (recordHistory) history.push(result)
    for (const item of remaining) {
      if (!(await gone(item))) break
      remaining.delete(item)
    }
    if (!remaining.size) break
  }
  for (const item of paths) {
    expect(await exists(item.original), `原工作区未清完：${item.original}`).toBe(false)
    expect(await exists(item.tomb), `tomb 未清完：${item.tomb}`).toBe(false)
    expect(await exists(item.control), `控制记录未清完：${item.control}`).toBe(false)
  }
  return history
}
const proofs = async (paths: OwnedPaths): Promise<Record<string, unknown>[]> => {
  const directory = join(paths.control, 'done')
  if (!(await exists(directory))) return []
  const records: Record<string, unknown>[] = []
  for (const name of await disk.readdir(directory)) {
    if (name.endsWith('.json')) records.push(await json(join(directory, name)))
  }
  return records
}

beforeEach(async () => {
  io.before = undefined
  io.after = undefined
  io.events.length = 0
  ownerToken = randomUUID()
  // Windows runner 的 tmpdir() 可能返回 8.3 短路径，需先规范化为 realpath
  const baseTmp = await disk.realpath(tmpdir())
  root = await disk.realpath(await disk.mkdtemp(join(baseTmp, 'kkk-cache-unit-')))
  await disk.writeFile(join(root, '.test-owner'), ownerToken)
  time = Date.now()
  delete globalState[cacheKey]
  delete globalState[hotKey]
  core = await import('@/module/utils/cache/workspace')
  lifecycle = core.createCacheLifecycle()
})

afterEach(async () => {
  io.before = undefined
  io.after = undefined
  for (const release of [...gates]) release()
  await Promise.allSettled([...pending])
  const closed = await Promise.allSettled(managers.splice(0).map(instance => instance.close()))
  const { runDisposers } = await import('@/module/hot-reload/index')
  await runDisposers()
  const unclosed = io.directories.size
  for (const directory of [...io.directories]) await directory.close()
  delete globalState[cacheKey]
  delete globalState[hotKey]
  vi.restoreAllMocks()
  const absolute = resolve(root)
  const baseTmp = await disk.realpath(tmpdir())
  const part = relative(resolve(baseTmp), absolute)
  expect(part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)).toBe(true)
  expect(await disk.realpath(absolute)).toBe(absolute)
  expect((await disk.lstat(absolute)).isSymbolicLink()).toBe(false)
  expect(await disk.readFile(join(absolute, '.test-owner'), 'utf8')).toBe(ownerToken)
  await disk.rm(absolute, { recursive: true, force: true })
  expect(closed.filter(result => result.status === 'rejected')).toEqual([])
  expect(unclosed, 'close 必须关闭所有目录句柄').toBe(0)
})

describe('缓存工作区所有权与释放', () => {
  it('T01 导入无 IO 或计时器，同代只登记一个惰性实例', async () => {
    vi.resetModules()
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const interval = vi.spyOn(globalThis, 'setInterval')
    const before = io.events.length
    const imported = await import('@/module/utils/cache/workspace')
    const { getCacheManager } = await import('@/module/utils/cache/runtime')
    const { listDisposers } = await import('@/module/hot-reload/index')
    expect(io.events.slice(before)).toEqual([])
    expect(timeout).not.toHaveBeenCalled()
    expect(interval).not.toHaveBeenCalled()
    expect(await disk.readdir(root)).toEqual(['.test-owner'])
    expect(imported.createCacheLifecycle).toBeTypeOf('function')
    const first = getCacheManager({ ...roots(), now: () => time })
    const second = getCacheManager({ ...roots(), now: () => time })
    managers.push(first)
    expect(first).toBe(second)
    expect(listDisposers()).toEqual(['cache-workspace'])
    expect(io.events.slice(before)).toEqual([])
    expect(() => getCacheManager({ ...roots(), mediaRoot: join(root, 'changed') })).toThrow()
  })

  it('T02 只识别合法 media 后代，存档、伪前缀及边界外内容逐字保留', async () => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    const render = await instance.createWorkspace('render')
    const foreign = manager({}, { lifecycle: core.createCacheLifecycle() })
    expect(foreign.isManaged(join(workspace.path, '尚未写出.mp4'))).toBe(true)
    expect(instance.isManaged(workspace.path)).toBe(false)
    expect(instance.isManaged(join(render.path, 'page.html'))).toBe(false)
    const paths = await ownedPaths(workspace)
    const file = join(workspace.path, 'exact-identity.payload')
    await disk.writeFile(file, '精确身份')
    expect(instance.isManaged(file)).toBe(true)
    const beforeLeases = await disk.readdir(join(workspace.path, '.leases'))
    const releaseReader = await instance.retainFile(file)
    const afterLeases = await disk.readdir(join(workspace.path, '.leases'))
    expect(afterLeases).toHaveLength(2)
    const readerName = afterLeases.find(name => !beforeLeases.includes(name))
    expect(readerName).toBeDefined()
    const readerPath = join(workspace.path, '.leases', readerName!)
    const readerLease = await json(readerPath)
    const readerStat = await disk.lstat(readerPath, { bigint: true })
    io.before = event => { if (leaseUnlink(event)) throw deny() }
    await releaseReader()
    io.before = undefined
    expect(await disk.readdir(join(workspace.path, '.leases'))).toHaveLength(2)
    expect((await proofs(paths)).find(proof => proof.leaseNonce === readerLease.nonce)).toMatchObject({
      ...readerLease,
      action: 'release',
      leaseDev: readerStat.dev.toString(),
      leaseIno: readerStat.ino.toString()
    })
    expect(await disk.readFile(file, 'utf8')).toBe('精确身份')
    const files = [
      join(root, '用户存档', '原始标题.mp4'),
      join(root, '用户存档', '图集', '图片.jpg'),
      join(roots().mediaRoot, 'media-unknown-owner', 'keep'),
      join(roots().mediaRoot, `${basename(workspace.path)}-suffix`, 'keep'),
      join(roots().htmlRoot, 'kkkkkk-10086-render-history', 'page.html'),
      join(roots().htmlRoot, 'kkkkkk-10086', 'old.html')
    ]
    const content = Buffer.from([0, 1, 2, 255, 128, 13, 10])
    for (const file of files) {
      await disk.mkdir(dirname(file), { recursive: true })
      await disk.writeFile(file, content)
      expect(instance.isManaged(file)).toBe(false)
      await expect((await instance.retainFile(file))()).resolves.toBeUndefined()
    }
    expect(instance.isManaged(join(workspace.path, '..', '..', 'outside.mp4'))).toBe(false)
    time += 30 * 24 * hour
    await rounds(instance)
    for (const file of files) expect(await disk.readFile(file)).toEqual(content)
    for (const pair of [
      { htmlRoot: root, mediaRoot: root },
      { htmlRoot: root, mediaRoot: join(root, 'child') },
      { htmlRoot: join(root, 'child'), mediaRoot: root }
    ]) expect(() => manager({}, { ...pair, lifecycle: core.createCacheLifecycle() })).toThrow()
  })

  it.each(['metadata', 'lease', 'owner'] as const)('T03 %s 分配和回滚失败仍抛原错误，半成品交给清扫', async failure => {
    const instance = manager()
    const active = await instance.createWorkspace('media')
    await disk.writeFile(join(active.path, 'keep'), '其他消费者')
    const original = Object.assign(new Error(`${failure} 分配失败`), { code: 'ENOSPC' })
    let failed = false
    io.before = event => {
      const allocation = failure === 'metadata'
        ? metadataPublish(event)
        : failure === 'lease'
          ? event.operation === 'write' && event.path.includes('/.leases/')
          : event.operation === 'rename' && event.target?.includes('/.kkkkkk-10086-control/') && event.target.endsWith('/owner.json')
      if (!failed && allocation) { failed = true; throw original }
      if (failed && (deletion(event) || donePublish(event))) throw deny('回滚失败')
    }
    await expect(instance.createWorkspace('media')).rejects.toBe(original)
    expect(failed).toBe(true)
    assertWindow()
    io.before = undefined
    for (let round = 0; round < 300; round++) {
      await sweep(instance)
      const names = await disk.readdir(roots().mediaRoot)
      if (names.every(name => name === basename(active.path) || name === '.kkkkkk-10086-control') && lifecycle.responsibilities.size === 1) break
    }
    expect(await disk.readFile(join(active.path, 'keep'), 'utf8')).toBe('其他消费者')
    const activePaths = await ownedPaths(active)
    expect((await disk.readdir(roots().mediaRoot)).sort()).toEqual(['.kkkkkk-10086-control', basename(active.path)].sort())
    expect(await disk.readdir(dirname(activePaths.control))).toEqual([basename(activePaths.control)])
    expect([...lifecycle.responsibilities.values()].map(record => record.workspace.owner.workspaceNonce)).toEqual([activePaths.owner.workspaceNonce])
  })

  it('T03 活创建者发布 preparing owner 后暂停 mkdir，另一管理器不能清掉控制身份', async () => {
    const producer = manager({}, { pid: 200, lifecycle: core.createCacheLifecycle() })
    const reaper = manager()
    const paused = deferred()
    const resume = deferred()
    let original = ''
    let control = ''
    let blocked = false
    io.before = async event => {
      if (!blocked && event.operation === 'mkdir' && dirname(event.path) === roots().mediaRoot.replaceAll('\\', '/') &&
        basename(event.path).startsWith('media-')) {
        blocked = true
        original = event.path
        control = join(roots().mediaRoot, '.kkkkkk-10086-control', basename(original).slice('media-'.length))
        paused.resolve()
        await resume.promise
      }
    }
    const creating = track(producer.createWorkspace('media'))
    let workspace: Workspace
    try {
      await Promise.race([paused.promise, creating.then(() => { throw new Error('创建未暂停在 preparing 窗口') })])
      const ownerPath = join(control, 'owner.json')
      const ownerText = await disk.readFile(ownerPath, 'utf8')
      expect(JSON.parse(ownerText)).toMatchObject({ phase: 'preparing', pid: 200, originalName: basename(original) })
      const identity = await disk.lstat(control, { bigint: true })
      expect(await exists(original)).toBe(false)
      time += 72 * hour
      await rounds(reaper)
      expect(await disk.readFile(ownerPath, 'utf8')).toBe(ownerText)
      const retained = await disk.lstat(control, { bigint: true })
      expect({ dev: retained.dev, ino: retained.ino }).toEqual({ dev: identity.dev, ino: identity.ino })
      expect(await exists(original)).toBe(false)
      resume.resolve()
      workspace = await creating
      expect(resolve(workspace.path)).toBe(resolve(original))
      await ownedPaths(workspace)
      expect(producer.isManaged(join(workspace.path, 'future'))).toBe(true)
    } finally {
      resume.resolve()
      await Promise.allSettled([creating])
      io.before = undefined
    }
    const paths = await ownedPaths(workspace)
    await workspace.release(0)
    await drain(reaper, [paths])
  })

  it.each(['local', 'foreign', 'probe-error'] as const)('T04 %s 租约经过 72 小时仍保护 payload', async mode => {
    const producer = manager({}, { host: mode === 'foreign' ? 'other-host' : 'cache-test-host', pid: 200, lifecycle: core.createCacheLifecycle() })
    const workspace = await producer.createWorkspace('render')
    await disk.writeFile(join(workspace.path, 'page.html'), '活消费者')
    const reaper = manager({}, { isProcessAlive: mode === 'probe-error' ? () => { throw deny('进程探测失败') } : pid => pid === 100 || pid === 200 })
    time += 72 * hour
    await rounds(reaper)
    expect(await disk.readFile(join(workspace.path, 'page.html'), 'utf8')).toBe('活消费者')
  })

  it.each(['lease-malformed', 'lease-oversized', 'lease-version-string', 'lease-version-boolean', 'proof-malformed', 'proof-oversized', 'proof-mismatch'])('T04 %s 不能被解释成消费者已结束', async mode => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    await disk.writeFile(join(workspace.path, 'file'), '受保护')
    if (mode.startsWith('lease')) {
      await workspace.release(0)
      await disk.mkdir(join(workspace.path, '.leases'), { recursive: true })
      const content = mode.includes('version')
        ? JSON.stringify({ version: mode.endsWith('string') ? '1' : true, host: 'cache-test-host', pid: 300, nonce: 'unknown-lease' })
        : mode.endsWith('oversized')
          ? 'x'.repeat(4097)
          : '{}'
      await disk.writeFile(join(workspace.path, '.leases', 'unknown-lease.json'), content)
    } else {
      const [name] = await disk.readdir(join(workspace.path, '.leases'))
      expect(name).toBeDefined()
      const lease = await json(join(workspace.path, '.leases', String(name)))
      await disk.mkdir(join(paths.control, 'done'), { recursive: true })
      const content = mode.endsWith('oversized')
        ? 'x'.repeat(4097)
        : mode.endsWith('mismatch')
          ? JSON.stringify({ ...lease, action: 'release', workspaceNonce: randomUUID(), leaseNonce: lease.nonce, endedAt: time, retainMs: 0 })
          : '{'
      await disk.writeFile(join(paths.control, 'done', String(name)), content)
    }
    time += 72 * hour
    await rounds(manager({}, { lifecycle: core.createCacheLifecycle() }))
    expect(await disk.readFile(join(workspace.path, 'file'), 'utf8')).toBe('受保护')
  })

  it('T05 最后一个真实消费者结束才开始完整 600000ms 保留期', async () => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    const file = join(workspace.path, 'preview.mp4')
    await disk.writeFile(file, 'video')
    const releaseReader = await instance.retainFile(file)
    const reading = deferred()
    const reader = track(reading.promise.then(releaseReader))
    try {
      await workspace.release()
      time += hour
      await rounds(instance)
      expect(await disk.readFile(file, 'utf8')).toBe('video')
      reading.resolve()
      await reader
      time += 599_999
      await rounds(instance)
      expect(await disk.readFile(file, 'utf8')).toBe('video')
      time += 2
      await drain(instance, [paths])
    } finally {
      reading.resolve()
      await reader
    }
  })

  it('T06 并发 release 保留较长截止时间，重复和重试不重新计时', async () => {
    const instance = manager({ mediaTtlMs: 100 })
    const workspace = await instance.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    const file = join(workspace.path, 'preview')
    await disk.writeFile(file, 'preview')
    const releaseReader = await instance.retainFile(file)
    const start = time
    io.before = event => { if (metadataPublish(event) || leaseUnlink(event)) throw deny() }
    const finish = deferred()
    const reader = track(finish.promise.then(releaseReader))
    try {
      const first = workspace.release(100_000)
      finish.resolve()
      await Promise.all([first, reader])
      time += 50_000
      await Promise.all([workspace.release(900_000), releaseReader()])
      const ended = (await proofs(paths)).filter(record => record.action === 'release')
      expect(ended).toHaveLength(2)
      expect(ended.map(record => record.endedAt)).toEqual([start, start])
      expect(ended.map(record => record.retainMs).sort((left, right) => Number(left) - Number(right))).toEqual([100, 100_000])
      io.before = undefined
      await rounds(instance)
      expect(await exists(file), '较长保留期尚未到期，短租约不能使文件提前删除').toBe(true)
      expect((await json(join(workspace.path, '.kkk-cache.json'))).expiresAt).toBe(start + 100_000)
      time = start + 99_999
      await rounds(instance)
      expect(await exists(file)).toBe(true)
      time += 2
      await drain(instance, [paths])
    } finally {
      finish.resolve()
      await reader
    }
  })

  it('T06 库存快照之后续租，claim 必须重查新截止时间', async () => {
    const instance = manager({ mediaTtlMs: 1 })
    const reader = manager({ mediaTtlMs: hour }, { lifecycle: core.createCacheLifecycle() })
    const workspace = await instance.createWorkspace('media')
    const file = join(workspace.path, 'preview')
    await disk.writeFile(file, 'preview')
    await workspace.release()
    time += 100
    let renewed = false
    const renewalEvents: IoEvent[] = []
    io.before = async event => {
      if (!renewed && event.operation === 'mkdir' && event.path.endsWith('/.gc')) {
        renewed = true
        const start = io.events.length
        try {
          const release = await reader.retainFile(file)
          time += hour
          await release()
        } finally {
          // 清扫停在钩子内，嵌套读者的 IO 不计入本轮清扫预算。
          renewalEvents.push(...io.events.splice(start))
        }
      }
    }
    for (let round = 0; round < 40; round++) {
      if (renewed) break
      await sweep(instance)
    }
    expect(renewed).toBe(true)
    expect(renewalEvents.some(event => metadataPublish(event) && event.succeeded)).toBe(true)
    expect(await disk.readFile(file, 'utf8')).toBe('preview')
  })

  it.each([
    { mode: 'same-lifecycle', fault: 'metadata' },
    { mode: 'same-lifecycle', fault: 'lease-unlink' },
    { mode: 'disk-only', fault: 'metadata' },
    { mode: 'disk-only', fault: 'lease-unlink' }
  ] as const)('T07 $fault 单独失败实际命中，$mode 凭据恢复无需再次 release', async ({ mode, fault }) => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    await disk.writeFile(join(workspace.path, 'file'), '完成的消费者')
    const metadataPath = join(workspace.path, '.kkk-cache.json')
    const metadataBefore = await disk.readFile(metadataPath, 'utf8')
    const leaseNames = await disk.readdir(join(workspace.path, '.leases'))
    expect(leaseNames).toHaveLength(1)
    const leasePath = join(workspace.path, '.leases', leaseNames[0]!)
    const leaseBefore = await disk.readFile(leasePath, 'utf8')
    const lease = JSON.parse(leaseBefore) as Record<string, unknown>
    const leaseStat = await disk.lstat(leasePath, { bigint: true })
    const hits: IoEvent[] = []
    const offset = io.events.length
    io.before = event => {
      if (fault === 'metadata' ? metadataPublish(event) : leaseUnlink(event)) {
        hits.push(event)
        throw deny()
      }
    }
    await expect(workspace.release(0)).resolves.toBeUndefined()
    const events = io.events.slice(offset)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every(event => !event.succeeded && (fault === 'metadata'
      ? event.target === metadataPath.replaceAll('\\', '/')
      : event.path === leasePath.replaceAll('\\', '/')))).toBe(true)
    expect(await disk.readdir(join(workspace.path, '.leases'))).toHaveLength(1)
    expect(await disk.readFile(leasePath, 'utf8')).toBe(leaseBefore)
    if (fault === 'metadata') {
      expect(await disk.readFile(metadataPath, 'utf8')).toBe(metadataBefore)
      expect(events.filter(leaseUnlink)).toEqual([])
    } else {
      expect(await json(metadataPath)).toMatchObject({ lastEndedAt: time, expiresAt: time })
      const published = events.findIndex(event => metadataPublish(event) && event.succeeded)
      expect(published).toBeGreaterThanOrEqual(0)
      expect(events.indexOf(hits[0]!)).toBeGreaterThan(published)
    }
    expect((await proofs(paths)).find(record => record.nonce === lease.nonce)).toMatchObject({
      ...lease,
      action: 'release',
      workspaceNonce: paths.owner.workspaceNonce,
      leaseNonce: lease.nonce,
      leaseDev: leaseStat.dev.toString(),
      leaseIno: leaseStat.ino.toString(),
      endedAt: time,
      retainMs: 0
    })
    await instance.close()
    const reaper = manager({}, { generation: 1, lifecycle: mode === 'same-lifecycle' ? lifecycle : core.createCacheLifecycle() })
    io.before = undefined
    await drain(reaper, [paths])
  })

  it('T08 三处持久化全失败保留原槽，磁盘观察者保守跳过，同 PID 新代恢复', async () => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    await disk.writeFile(join(workspace.path, 'file'), '未落盘的结束状态')
    const endedAt = time
    const leaseNames = await disk.readdir(join(workspace.path, '.leases'))
    expect(leaseNames).toHaveLength(1)
    const leasePath = join(workspace.path, '.leases', leaseNames[0]!).replaceAll('\\', '/')
    const completionPath = join(paths.control, 'done', leaseNames[0]!).replaceAll('\\', '/')
    const metadataPath = join(workspace.path, '.kkk-cache.json').replaceAll('\\', '/')
    io.before = event => {
      if ((donePublish(event) && event.target === completionPath) ||
        (metadataPublish(event) && event.target === metadataPath) ||
        (leaseUnlink(event) && event.path === leasePath)) throw deny()
    }
    await expect(workspace.release(10)).resolves.toBeUndefined()
    const record = [...lifecycle.responsibilities.values()].find(item => item.type === 'release' && item.workspace.owner.workspaceNonce === paths.owner.workspaceNonce)
    expect(record).toMatchObject({ state: 'ended', endedAt, retainMs: 10, persisted: false })
    expect(await proofs(paths)).toEqual([])
    time += 72 * hour
    const outsider = manager({}, { lifecycle: core.createCacheLifecycle() })
    await rounds(outsider)
    expect(await disk.readFile(join(workspace.path, 'file'), 'utf8')).toBe('未落盘的结束状态')
    await outsider.close()
    await instance.close()
    const next = manager({}, { generation: 1 })
    expect(lifecycle.responsibilities.has(String(record?.id))).toBe(true)
    const retry = await sweep(next)
    expect(retry.events.some(event => donePublish(event) && !event.succeeded)).toBe(true)
    expect(retry.result.failed).toBeGreaterThan(0)
    expect(retry.result.more).toBe(true)
    expect(lifecycle.responsibilities.get(String(record?.id))).toMatchObject({ state: 'ended', endedAt, retainMs: 10, persisted: false })
    io.before = undefined
    await drain(next, [paths])
  })
})

describe('共享责任窗口、换代和有界回收', () => {
  it('T09 2305 个落盘失败对象跨出内存窗口后仍全部恢复，活对象保留', async () => {
    const instance = manager()
    const active = await instance.createWorkspace('media')
    await disk.writeFile(join(active.path, 'keep'), '活工作区')
    const items: OwnedPaths[] = []
    io.before = event => { if (metadataPublish(event) || leaseUnlink(event)) throw deny() }
    for (let index = 0; index < 2305; index++) {
      io.before = undefined
      const workspace = await instance.createWorkspace('media')
      await disk.writeFile(join(workspace.path, 'file'), String(index))
      const paths = await ownedPaths(workspace)
      items.push(paths)
      io.before = event => { if (metadataPublish(event) || leaseUnlink(event)) throw deny() }
      await workspace.release(0)
      expect(await disk.readdir(join(workspace.path, '.leases'))).toHaveLength(1)
      expect((await proofs(paths)).some(proof => proof.action === 'release')).toBe(true)
      assertWindow()
      io.events.length = 0
    }
    const resident = new Set([...lifecycle.responsibilities.values()].map(record => record.workspace.owner.workspaceNonce))
    expect(items.filter(paths => !resident.has(paths.owner.workspaceNonce)).length).toBeGreaterThanOrEqual(257)
    await instance.close()
    const next = manager({}, { generation: 1 })
    io.before = undefined
    await drain(next, items, 12_000, undefined, false)
    expect(await disk.readFile(join(active.path, 'keep'), 'utf8')).toBe('活工作区')
  }, 360_000)

  it('T10 disposer 换代接续失败项，旧 pending 消费者晚到 release 仍享完整 TTL', async () => {
    const { getCacheManager } = await import('@/module/utils/cache/runtime')
    const { runDisposers, listDisposers } = await import('@/module/hot-reload/index')
    const options = { ...roots(), now: () => time, host: 'cache-test-host', pid: 100, isProcessAlive: () => true }
    const first = getCacheManager(options)
    managers.push(first)
    const live = await first.createWorkspace('media')
    const failed = await first.createWorkspace('media')
    const livePaths = await ownedPaths(live)
    const failedPaths = await ownedPaths(failed)
    await disk.writeFile(join(live.path, 'live'), '旧代仍在发送')
    await disk.writeFile(join(failed.path, 'failed'), '旧代已结束')
    io.before = event => { if (donePublish(event) || metadataPublish(event) || leaseUnlink(event)) throw deny() }
    await failed.release(0)
    const container = globalState[cacheKey]
    await runDisposers()
    expect(listDisposers()).toEqual([])
    const runtime = globalState[hotKey] as { generation: number }
    runtime.generation++
    io.before = undefined
    const next = getCacheManager(options)
    managers.push(next)
    expect(next).not.toBe(first)
    expect(globalState[cacheKey]).toBe(container)
    expect(listDisposers()).toEqual(['cache-workspace'])
    const reading = deferred()
    const reader = track(reading.promise.then(() => live.release()))
    try {
      time += 72 * hour
      await drain(next, [failedPaths])
      expect(await disk.readFile(join(live.path, 'live'), 'utf8')).toBe('旧代仍在发送')
      reading.resolve()
      await expect(reader).resolves.toBeUndefined()
      time += 599_999
      await rounds(next)
      expect(await exists(join(live.path, 'live'))).toBe(true)
      time += 2
      await drain(next, [livePaths])
      await expect(first.createWorkspace('render')).rejects.toMatchObject({ code: 'CACHE_CLOSED' })
      expect(await first.sweep()).toMatchObject({ scanned: 0, deleted: 0, bytes: 0 })
    } finally {
      reading.resolve()
      await reader
    }
  })

  it.each(['create', 'retain'] as const)('T10 close 等待已准入的 %s 发布，不交付失联租约', async operation => {
    const instance = manager()
    const existing = await instance.createWorkspace('media')
    await disk.writeFile(join(existing.path, 'file'), '读取中')
    const paused = deferred()
    const resume = deferred()
    let intercepted = false
    let admissionId = ''
    io.before = async event => {
      if (!intercepted && event.operation === 'rename' && event.target?.includes('/.leases/')) {
        intercepted = true
        admissionId = basename(event.target, '.json')
        paused.resolve()
        await resume.promise
      }
    }
    const order: string[] = []
    const admission = track((operation === 'create' ? instance.createWorkspace('media') : instance.retainFile(join(existing.path, 'file'))).then(consumer => {
      order.push('admission')
      return consumer
    }))
    let closed = false
    let stateAtClose: string | undefined
    let closing: Promise<void> | undefined
    try {
      await paused.promise
      closing = track(instance.close().then(() => {
        const record = lifecycle.responsibilities.get(admissionId)
        stateAtClose = record && record.type !== 'delete' ? record.state : undefined
        order.push('close')
        closed = true
      }))
      await Promise.resolve()
      expect(closed).toBe(false)
      await expect(instance.createWorkspace('render')).rejects.toMatchObject({ code: 'CACHE_CLOSED' })
      resume.resolve()
      const consumer = await admission
      await closing
      expect(closed).toBe(true)
      expect(order).toEqual(['admission', 'close'])
      expect(stateAtClose).toBe('active')
      expect(io.directories.size).toBe(0)
      const next = manager({}, { generation: 1 })
      time += 72 * hour
      await rounds(next)
      const file = typeof consumer === 'function' ? join(existing.path, 'file') : join(consumer.path, 'new')
      if (typeof consumer !== 'function') await disk.writeFile(file, '新工作区')
      expect(await exists(file)).toBe(true)
      await (typeof consumer === 'function' ? consumer() : consumer.release(0))
      assertWindow()
    } finally {
      resume.resolve()
      await Promise.allSettled([admission, ...(closing ? [closing] : [])])
    }
  })

  it.each(['.retention', '.gc'])('T11 %s 解锁失败跨代恢复，取消的 claim 不永久拒绝读者', async lockName => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    const file = join(workspace.path, 'preview')
    await disk.writeFile(file, 'preview')
    const releaseReader = await instance.retainFile(file)
    io.before = event => {
      if (event.operation === 'unlink' && event.path.includes(`/${lockName}/`) && event.path.endsWith('/owner.json')) throw deny('锁删除失败')
    }
    await workspace.release(0)
    if (lockName === '.gc') await expect(workspace.cleanup()).rejects.toMatchObject({ code: 'CACHE_IN_USE' })
    expect(await exists(join(workspace.path, lockName))).toBe(true)
    expect((await proofs(paths)).some(proof => proof.action === 'unlock')).toBe(true)
    await instance.close()
    const next = manager({}, { generation: 1 })
    io.before = undefined
    for (let round = 0; round < 100; round++) {
      if (!(await exists(join(workspace.path, '.retention'))) && !(await exists(join(workspace.path, '.gc')))) break
      await sweep(next)
    }
    expect(await exists(join(workspace.path, '.retention'))).toBe(false)
    expect(await exists(join(workspace.path, '.gc'))).toBe(false)
    const second = await next.retainFile(file)
    await Promise.all([releaseReader(), second()])
    time += 600_001
    await drain(next, [paths])
  })

  it('T11 恢复者交还完成凭据后，旧执行者不能越过另一执行者的有效 recovery 锁', async () => {
    const first = manager()
    const second = manager({}, { pid: 200, lifecycle: core.createCacheLifecycle() })
    const workspace = await first.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    const file = join(workspace.path, 'preview')
    await disk.writeFile(file, '恢复竞争时仍受保护')
    const releaseReader = await first.retainFile(file)
    const parent = join(workspace.path, '.retention')
    const recovery = join(parent, 'recovery')
    const successor = join(recovery, 'recovery')
    let failed = false
    io.before = event => {
      if (!failed && event.operation === 'unlink' && event.path === join(parent, 'owner.json').replaceAll('\\', '/')) {
        failed = true
        throw deny('父 owner 删除失败')
      }
    }
    await workspace.release(0)
    expect(failed).toBe(true)
    const recoveryOwner = await json(join(recovery, 'owner.json'))
    const recoveryStat = await disk.lstat(recovery, { bigint: true })
    expect((await proofs(paths)).find(proof => proof.nonce === recoveryOwner.nonce)).toMatchObject({
      action: 'unlock',
      lockPath: '.retention/recovery',
      dev: recoveryStat.dev.toString(),
      ino: recoveryStat.ino.toString()
    })
    const paused = deferred()
    const resume = deferred()
    let claimed = false
    io.before = undefined
    io.after = async event => {
      if (!claimed && event.operation === 'rename' && event.target === join(successor, 'owner.json').replaceAll('\\', '/')) {
        claimed = true
        paused.resolve()
        await resume.promise
      }
    }
    const competing = track((async () => {
      for (let round = 0; round < 100; round++) {
        if (claimed) break
        await second.sweep()
      }
      expect(claimed).toBe(true)
    })())
    try {
      await Promise.race([paused.promise, competing])
      const owned = [parent, recovery, successor]
      const identities = await Promise.all(owned.map(async path => {
        const stat = await disk.lstat(path, { bigint: true })
        return { path, dev: stat.dev, ino: stat.ino, owner: await disk.readFile(join(path, 'owner.json'), 'utf8') }
      }))
      expect(JSON.parse(identities[2]!.owner)).toMatchObject({ pid: 200, workspaceNonce: paths.owner.workspaceNonce })
      const attempt = await sweep(first)
      const protectedPaths = new Set(owned.flatMap(path => [path, join(path, 'owner.json')]).map(path => path.replaceAll('\\', '/')))
      expect(attempt.events.filter(event => deletion(event) && protectedPaths.has(event.path))).toEqual([])
      for (const identity of identities) {
        expect(await disk.readFile(join(identity.path, 'owner.json'), 'utf8')).toBe(identity.owner)
        const stat = await disk.lstat(identity.path, { bigint: true })
        expect({ dev: stat.dev, ino: stat.ino }).toEqual({ dev: identity.dev, ino: identity.ino })
      }
      expect(await disk.readFile(file, 'utf8')).toBe('恢复竞争时仍受保护')
    } finally {
      resume.resolve()
      await competing
      io.after = undefined
    }
    await second.close()
    await releaseReader()
    time += 600_001
    await drain(first, [paths])
  })

  it.each(['nonce', 'directory'] as const)('T11 同 PID 的 %s 替换锁不能被旧操作删除', async replacement => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    await disk.writeFile(join(workspace.path, 'keep'), '替换锁保护内容')
    io.before = event => {
      if (event.operation === 'unlink' && event.path.includes('/.retention/') && event.path.endsWith('/owner.json')) throw deny()
    }
    await workspace.release(0)
    const lock = join(workspace.path, '.retention')
    const owner = await json(join(lock, 'owner.json'))
    const originalStat = await disk.lstat(lock, { bigint: true })
    const originalIdentity = { dev: originalStat.dev.toString(), ino: originalStat.ino.toString() }
    expect((await proofs(await ownedPaths(workspace))).find(proof => proof.action === 'unlock' && proof.nonce === owner.nonce)).toMatchObject(originalIdentity)
    if (replacement === 'nonce') owner.nonce = randomUUID()
    else {
      await disk.rename(lock, join(workspace.path, 'retired-lock'))
      await disk.mkdir(lock)
    }
    await disk.writeFile(join(lock, 'owner.json'), JSON.stringify(owner))
    const replacementStat = await disk.lstat(lock, { bigint: true })
    const replacementIdentity = { dev: replacementStat.dev.toString(), ino: replacementStat.ino.toString() }
    if (replacement === 'directory') expect(replacementIdentity).not.toEqual(originalIdentity)
    const bytes = await disk.readFile(join(lock, 'owner.json'))
    await instance.close()
    io.before = undefined
    await rounds(manager({}, { generation: 1 }))
    expect(await disk.readFile(join(lock, 'owner.json'))).toEqual(bytes)
    const preservedStat = await disk.lstat(lock, { bigint: true })
    expect({ dev: preservedStat.dev.toString(), ino: preservedStat.ino.toString() }).toEqual(replacementIdentity)
    expect(await disk.readFile(join(workspace.path, 'keep'), 'utf8')).toBe('替换锁保护内容')
  })

  it.each([false, true])('T12/T15 80MiB 稀疏 payload 跨代续清，unlock 凭据失败=%s', async failProof => {
    const instance = manager({ deleteLimit: 2 })
    const workspace = await instance.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    const file = await disk.open(join(workspace.path, 'large.payload'), 'wx')
    try { await file.truncate(80 * 1024 * 1024) } finally { await file.close() }
    await disk.writeFile(join(workspace.path, 'small.payload'), 'small')
    await workspace.release(0)
    let blocked = false
    io.before = async event => {
      if (event.operation === 'unlink' && event.path.endsWith('/large.payload')) throw deny('大文件留待换代续清')
      if (failProof && event.operation === 'unlink' && /\/\.(gc|retention)\//.test(event.path)) throw deny('锁收尾失败')
      if (failProof && donePublish(event) && (await json(event.path)).action === 'unlock') {
        blocked = true
        throw deny('unlock 凭据失败')
      }
    }
    const limits = { scanned: 500, attempts: 2, bytes: 64 * 1024 * 1024 }
    const history: Awaited<ReturnType<typeof sweep>>[] = []
    for (let round = 0; round < 100; round++) {
      history.push(await sweep(instance, limits))
      if (await exists(paths.tomb) && (!failProof || blocked)) break
    }
    expect(await exists(paths.tomb)).toBe(true)
    expect((await disk.stat(join(paths.tomb, 'large.payload'))).size).toBe(80 * 1024 * 1024)
    if (failProof) {
      expect(blocked).toBe(true)
      expect([...lifecycle.responsibilities.values()].some(record => record.type === 'unlock' && record.state === 'ended' && !record.persisted)).toBe(true)
    }
    await instance.close()
    expect(io.directories.size).toBe(0)
    const next = manager({ deleteLimit: 2 }, { generation: 1 })
    io.before = undefined
    const nextGenerationStart = history.length
    history.push(...await drain(next, [paths], 800, limits))
    const largeRound = history.findIndex(round => round.files.some(event => event.path.endsWith('/large.payload')))
    expect(largeRound).toBeGreaterThanOrEqual(nextGenerationStart)
    expect(history[largeRound]?.files).toHaveLength(1)
    expect(history[largeRound]?.files[0]?.bytes).toBe(80 * 1024 * 1024)
    for (const round of history) {
      const firstDeletion = round.events.findIndex(event => event.operation === 'unlink' && event.succeeded)
      if (firstDeletion >= 0) {
        expect(round.events.slice(firstDeletion + 1).filter(event =>
          event.operation === 'mkdir' && event.path === join(paths.tomb, '.gc').replaceAll('\\', '/')
        )).toEqual([])
      }
    }
  })

  it('T13 1920 普通槽满后新建和 retain 背压，全部落盘失败仍可 release 并跨代', async () => {
    let instance = manager()
    const workspaces: Workspace[] = []
    const paths: OwnedPaths[] = []
    for (let index = 0; index < 1920; index++) {
      const workspace = await instance.createWorkspace('media')
      workspaces.push(workspace)
      paths.push(await ownedPaths(workspace))
      assertWindow()
      io.events.length = 0
    }
    const first = workspaces[0]
    expect(first).toBeDefined()
    const path = first!.path
    const before = await disk.readdir(roots().mediaRoot)
    await expect(instance.createWorkspace('media')).rejects.toMatchObject({ code: 'CACHE_BACKPRESSURE' })
    await expect(instance.retainFile(join(path, 'not-yet-written'))).rejects.toMatchObject({ code: 'CACHE_BACKPRESSURE' })
    expect(await disk.readdir(roots().mediaRoot)).toEqual(before)
    io.before = event => {
      if (event.operation === 'write' || event.operation === 'rename' || deletion(event)) throw deny('全部持久化失败')
    }
    const endedAt = time
    for (const workspace of workspaces) await workspace.release(0)
    expect([...lifecycle.responsibilities.values()].filter(record => record.pool === 'ordinary')).toHaveLength(1920)
    expect([...lifecycle.responsibilities.values()].every(record => record.type !== 'delete' && record.state === 'ended')).toBe(true)
    for (let generation = 1; generation <= 4; generation++) {
      await instance.close()
      expect(io.directories.size).toBe(0)
      instance = manager({}, { generation })
      await expect(instance.createWorkspace('media')).rejects.toMatchObject({ code: 'CACHE_BACKPRESSURE' })
      await sweep(instance)
      assertWindow()
      expect([...lifecycle.responsibilities.values()].every(record => record.type !== 'release' || record.endedAt === endedAt)).toBe(true)
      expect(lifecycle.running).toBeUndefined()
      expect(lifecycle.control).toBeUndefined()
    }
    io.before = undefined
    await drain(instance, paths, 500, undefined, false)
    expect(lifecycle.responsibilities.size).toBe(0)
    const admitted = await instance.createWorkspace('media')
    expect(await exists(admitted.path)).toBe(true)
  }, 360_000)

  it('T13 sweep pending 时持续 create 和 cleanup，等待责任与普通槽共同受限', async () => {
    const instance = manager()
    await disk.mkdir(roots().htmlRoot, { recursive: true })
    const paused = deferred()
    const resume = deferred()
    let blocked = false
    io.before = async event => {
      if (!blocked && event.operation === 'opendir' && event.path === roots().htmlRoot.replaceAll('\\', '/')) {
        blocked = true
        paused.resolve()
        await resume.promise
      }
    }
    const sweeping = track(instance.sweep())
    const cleanups: Promise<void>[] = []
    const waiting = new Set<string>()
    const paths: OwnedPaths[] = []
    let refused = false
    let results: PromiseSettledResult<void>[] = []
    try {
      await Promise.race([paused.promise, sweeping.then(() => { throw new Error('清扫未暂停在受控 IO') })])
      for (let index = 0; index < 1921; index++) {
        let workspace: Workspace
        try {
          workspace = await instance.createWorkspace('render')
        } catch (error) {
          expect(error).toMatchObject({ code: 'CACHE_BACKPRESSURE' })
          refused = true
          break
        }
        const item = await ownedPaths(workspace)
        paths.push(item)
        const nonce = item.owner.workspaceNonce
        waiting.add(nonce)
        cleanups.push(track(workspace.cleanup().finally(() => { waiting.delete(nonce) })))
        await workspace.release(0)
        await Promise.resolve()
        const records = [...lifecycle.responsibilities.values()]
        const ordinary = records.filter(record => record.pool === 'ordinary')
        const represented = new Set(ordinary.map(record => record.workspace.owner.workspaceNonce))
        const outside = [...waiting].filter(value => !represented.has(value))
        expect(ordinary.length + outside.length, '尚未结束的 cleanup 也占普通责任额度').toBeLessThanOrEqual(1920)
        expect(records.length + outside.length).toBeLessThanOrEqual(2048)
        assertWindow()
        io.events.length = 0
      }
      expect(refused || waiting.size < 1921).toBe(true)
    } finally {
      resume.resolve()
      await sweeping
      results = await Promise.allSettled(cleanups)
      io.before = undefined
    }
    expect(results.filter(result => result.status === 'rejected')).toEqual([])
    expect(waiting.size).toBe(0)
    await drain(instance, paths, 500, undefined, false)
    expect(lifecycle.responsibilities.size).toBe(0)
    const admitted = await instance.createWorkspace('render')
    expect(await exists(admitted.path)).toBe(true)
  }, 180_000)

  it('T13 两类未落盘残锁共享 128 控制槽，满额时先恢复旧槽', async () => {
    const instance = manager()
    const workspaces: Workspace[] = []
    const paths: OwnedPaths[] = []
    const readers: Array<() => Promise<void>> = []
    for (let index = 0; index < 140; index++) {
      const workspace = await instance.createWorkspace('media')
      workspaces.push(workspace)
      paths.push(await ownedPaths(workspace))
      readers.push(await instance.retainFile(join(workspace.path, 'future')))
    }
    io.before = async event => {
      if ((event.operation === 'unlink' && /\/\.(retention|gc)\//.test(event.path)) ||
        (donePublish(event) && (await json(event.path)).action === 'unlock')) throw deny('锁及凭据持续失败')
    }
    for (let index = 0; index < workspaces.length; index++) {
      const workspace = workspaces[index]!
      if (index % 2 === 0) await workspace.release(0)
      else await workspace.cleanup().catch(error => { expect(error).toBeInstanceOf(Error) })
      assertWindow()
      io.events.length = 0
    }
    const controls = [...lifecycle.responsibilities.values()].filter(record => record.pool === 'control')
    expect(controls).toHaveLength(128)
    expect(controls.some(record => record.type === 'unlock' && record.relativePath.includes('.retention'))).toBe(true)
    expect(controls.some(record => record.type === 'unlock' && record.relativePath.includes('.gc'))).toBe(true)
    io.events.length = 0
    await sweep(instance)
    expect([...lifecycle.responsibilities.values()].filter(record => record.pool === 'control')).toHaveLength(128)
    await instance.close()
    const next = manager({}, { generation: 1 })
    io.before = undefined
    for (const release of readers) await release()
    time += 600_001
    await drain(next, paths, 500, undefined, false)
    expect([...lifecycle.responsibilities.values()].filter(record => record.type === 'unlock')).toEqual([])
    expect(lifecycle.responsibilities.size).toBe(0)
  }, 120_000)

  it('T14 scan=4/delete=2 时扁平目录、租约/凭据和两个根均能有限推进', async () => {
    const instance = manager({ scanLimit: 4, deleteLimit: 2 })
    const media = await instance.createWorkspace('media')
    const render = await instance.createWorkspace('render')
    const paths = [await ownedPaths(media), await ownedPaths(render)]
    for (let index = 0; index < 24; index++) {
      await disk.writeFile(join(media.path, `flat-${index}`), 'payload')
      await disk.writeFile(join(render.path, `flat-${index}`), 'payload')
    }
    const readers: Array<() => Promise<void>> = []
    for (let index = 0; index < 16; index++) readers.push(await instance.retainFile(join(media.path, 'flat-0')))
    io.before = event => { if (leaseUnlink(event) || metadataPublish(event)) throw deny() }
    await media.release(0)
    for (const release of readers) await release()
    expect((await disk.readdir(join(media.path, '.leases'))).length).toBeGreaterThan(4)
    expect((await proofs(paths[0]!)).length).toBeGreaterThan(4)
    io.before = undefined
    await render.release(0)
    time += 600_001
    const limits = { scanned: 4, attempts: 2, bytes: 64 * 1024 * 1024 }
    const history = await drain(instance, paths, 4000, limits)
    for (let round = history.length; round < 4000; round++) {
      if (history.at(-1)?.result.more === false) break
      history.push(await sweep(instance, limits))
    }
    expect(history.some(round => round.result.more === true)).toBe(true)
    expect(history.some(round => round.events.some(event => event.operation === 'read' && event.path.includes('/.leases/')))).toBe(true)
    expect(history.some(round => round.events.some(event => event.operation === 'read' && event.path.includes('/done/')))).toBe(true)
    expect(history.at(-1)?.result).toMatchObject({ failed: 0, more: false })
  }, 90_000)

  it('T14/S12 scan=1 的扫描轮耗尽预算后保留候选，不提前占控制槽，后续轮仍能接续', async () => {
    const first = manager({ scanLimit: 1 })
    const workspace = await first.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    await disk.writeFile(join(workspace.path, 'budget.payload'), '下一轮再清理')
    await workspace.cleanup()
    await first.close()
    const candidate = lifecycle.inventory.get(paths.control)
    expect(candidate?.workspace.owner.workspaceNonce).toBe(paths.owner.workspaceNonce)
    expect(candidate?.first).not.toBe(true)
    expect(lifecycle.task).toBeUndefined()
    expect(lifecycle.running).toBeUndefined()
    expect(lifecycle.control).toBeUndefined()
    const controls = [...lifecycle.responsibilities.values()].filter(record => record.pool === 'control')
    expect(controls).toEqual([])
    const next = manager({ scanLimit: 1 }, { generation: 1 })
    const limits = { scanned: 1, attempts: 100, bytes: 64 * 1024 * 1024 }
    let scannedEntries = 0
    let scannedWithoutTask = false
    io.after = event => {
      if (event.operation !== 'entry' || event.path !== roots().htmlRoot.replaceAll('\\', '/')) return
      scannedEntries++
      scannedWithoutTask = lifecycle.task === undefined && lifecycle.inventory.get(paths.control) === candidate
    }
    try {
      const scanned = await sweep(next, limits)
      expect(scannedEntries).toBe(1)
      expect(scannedWithoutTask, '真实根目录扫描时已有候选，尚无删除任务').toBe(true)
      expect(scanned.result).toMatchObject({ scanned: 1, deleted: 0, failed: 0, more: true })
      expect(scanned.events.filter(deletion)).toEqual([])
      expect(lifecycle.task, '唯一扫描额度已用完，不能先认领候选').toBeUndefined()
      expect(lifecycle.inventory.get(paths.control)).toBe(candidate)
      expect([...lifecycle.responsibilities.values()].filter(record => record.pool === 'control')).toEqual(controls)
      expect(await disk.readFile(join(workspace.path, 'budget.payload'), 'utf8')).toBe('下一轮再清理')
      assertWindow()
    } finally {
      io.after = undefined
    }
    const continued = await sweep(next, limits)
    expect(continued.result.scanned).toBe(1)
    expect(continued.result.failed).toBe(0)
    expect(lifecycle.task).toBeDefined()
    expect(lifecycle.inventory.has(paths.control)).toBe(false)
    expect(lifecycle.responsibilities.get(lifecycle.task!)).toMatchObject({
      type: 'delete',
      pool: 'control',
      workspace: { owner: { workspaceNonce: paths.owner.workspaceNonce } }
    })
    await next.close()
    await drain(manager({}, { generation: 2 }), [paths])
    expect(lifecycle.responsibilities.size).toBe(0)
  })

  it('T15 默认及过大配置不能突破 500/100/64MiB，失败和目录也计删除尝试', async () => {
    const instance = manager({ scanLimit: 50_000, deleteLimit: 10_000, deleteByteLimit: 1024 ** 3 })
    const workspace = await instance.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    for (let index = 0; index < 130; index++) await disk.writeFile(join(workspace.path, `small-${index}`), 'small')
    const handle = await disk.open(join(workspace.path, 'large.payload'), 'wx')
    try { await handle.truncate(80 * 1024 * 1024) } finally { await handle.close() }
    await workspace.release(0)
    let failures = 0
    io.before = event => {
      if (deletion(event) && (event.path.endsWith('/small-0') || event.operation === 'rmdir') && failures < 3) {
        failures++
        throw deny()
      }
    }
    const history = await drain(instance, [paths], 1000)
    expect(failures).toBe(3)
    expect(history.some(round => round.events.some(event => deletion(event) && !event.succeeded))).toBe(true)
    expect(history.some(round => round.events.some(event => event.operation === 'rmdir'))).toBe(true)
    expect(history.some(round => round.result.bytes > 64 * 1024 * 1024)).toBe(true)
  })

  it('T15 1024 字节预算逐轮约束四份 600 字节文件，1536 字节首项独占一轮', async () => {
    const instance = manager({ deleteByteLimit: 1024 })
    const workspace = await instance.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    const sizes = new Map([
      ['small-0.payload', 600],
      ['small-1.payload', 600],
      ['small-2.payload', 600],
      ['small-3.payload', 600],
      ['large.payload', 1536]
    ])
    for (const [name, bytes] of sizes) {
      const handle = await disk.open(join(workspace.path, name), 'wx')
      try { await handle.truncate(bytes) } finally { await handle.close() }
    }
    await workspace.release(0)
    const history = await drain(instance, [paths], 400, { scanned: 500, attempts: 100, bytes: 1024 })
    const deleted = history.flatMap(round => round.files).filter(event => sizes.has(basename(event.path)))
    expect(deleted).toHaveLength(5)
    expect(new Set(deleted.map(event => basename(event.path))).size).toBe(5)
    for (const event of deleted) expect(event.bytes).toBe(sizes.get(basename(event.path)))
    for (const round of history) {
      expect(round.files.filter(event => basename(event.path).startsWith('small-')).length).toBeLessThanOrEqual(1)
      let bytes = 0
      for (let index = 0; index < round.files.length; index++) {
        bytes += round.files[index]!.bytes
        if (index > 0) expect(bytes).toBeLessThanOrEqual(1024)
      }
      expect(round.result.bytes).toBe(bytes)
    }
    const oversized = history.filter(round => round.files.some(event => basename(event.path) === 'large.payload'))
    expect(oversized).toHaveLength(1)
    expect(oversized[0]?.files).toHaveLength(1)
    expect(oversized[0]?.result.bytes).toBe(1536)
  })

  it('T10 半轮库存 close 后换代，600 个 TTL 内文件不能被重复计成超过 1000', async () => {
    const policy = { mediaTtlMs: 24 * hour, maxFiles: 1000 }
    const instance = manager(policy)
    const files: string[] = []
    for (let index = 0; index < 600; index++) {
      const workspace = await instance.createWorkspace('media')
      const file = join(workspace.path, 'file')
      await disk.writeFile(file, String(index))
      await disk.utimes(file, new Date(time), new Date(time))
      files.push(file)
      await workspace.release()
      io.events.length = 0
    }
    time += hour + 1
    for (let round = 0; round < 100; round++) {
      if (lifecycle.passTotals.general.files >= 500 && lifecycle.completedTotals.general.files === 0) break
      await sweep(instance)
    }
    expect(lifecycle.passTotals.general.files).toBeGreaterThanOrEqual(500)
    expect(lifecycle.passTotals.general.files).toBeLessThanOrEqual(600)
    expect(lifecycle.completedTotals.general.files).toBe(0)
    expect(lifecycle.scanner).toBeDefined()
    await instance.close()
    const next = manager(policy, { generation: 1 })
    for (let round = 0; round < 100; round++) {
      await sweep(next)
      expect(lifecycle.passTotals.general.files).toBeLessThanOrEqual(600)
      expect(lifecycle.completedTotals.general.files).toBeLessThanOrEqual(600)
      if (lifecycle.completedTotals.general.files === 600) break
    }
    expect(lifecycle.completedTotals.general.files).toBe(600)
    await rounds(next)
    for (let index = 0; index < files.length; index++) {
      expect(await disk.readFile(files[index]!, 'utf8')).toBe(String(index))
    }
  }, 120_000)

  it('T16 超过 2048 候选仍轮转，普通/debug 容量分桶且保护活对象与年轻对象', async () => {
    const instance = manager({ mediaTtlMs: 100 * hour, debugTtlMs: 100 * hour })
    const modifiedAt = new Date(time)
    const mediaItems: OwnedPaths[] = []
    for (let index = 0; index < 2057; index++) {
      const workspace = await instance.createWorkspace('media')
      await disk.writeFile(join(workspace.path, 'file'), String(index))
      await disk.utimes(join(workspace.path, 'file'), modifiedAt, modifiedAt)
      mediaItems.push(await ownedPaths(workspace))
      await workspace.release()
      io.events.length = 0
    }
    const debugItems: OwnedPaths[] = []
    for (let index = 0; index < 51; index++) {
      const workspace = await instance.createWorkspace('debug')
      await disk.writeFile(join(workspace.path, 'page.html'), 'debug')
      await disk.utimes(join(workspace.path, 'page.html'), modifiedAt, modifiedAt)
      debugItems.push(await ownedPaths(workspace))
      await workspace.release()
    }
    const live = await instance.createWorkspace('media')
    await disk.writeFile(join(live.path, 'live'), '活对象')
    time += hour + 1
    const young = await instance.createWorkspace('media')
    await disk.writeFile(join(young.path, 'young'), '年轻对象')
    await young.release()
    const observed = new Set<string>()
    let candidatePeak = 0
    let filling = true
    io.before = event => {
      const inspected = lifecycle.scanner?.inspected
      if (inspected) observed.add(inspected.candidate.workspace.owner.workspaceNonce)
      candidatePeak = Math.max(candidatePeak, lifecycle.inventory.size + Number(inspected !== undefined))
      if (filling && event.operation === 'mkdir' && event.path.endsWith('/.gc')) throw deny('候选入库期间暂停认领')
    }
    let mediaRemaining = mediaItems.length
    let debugRemaining = debugItems.length
    for (let round = 0; round < 8000; round++) {
      await sweep(instance)
      expect(candidatePeak, '库存与正在检查的候选合计不能超过 2048').toBeLessThanOrEqual(2048)
      if (observed.size === mediaItems.length + debugItems.length + 2) filling = false
      if (round % 100 !== 0) continue
      mediaRemaining = 0
      debugRemaining = 0
      for (const paths of mediaItems) if (await exists(join(paths.original, 'file')) || await exists(join(paths.tomb, 'file'))) mediaRemaining++
      for (const paths of debugItems) if (await exists(join(paths.original, 'page.html')) || await exists(join(paths.tomb, 'page.html'))) debugRemaining++
      if (mediaRemaining <= 998 && debugRemaining <= 50) break
    }
    expect(mediaRemaining).toBeLessThanOrEqual(998)
    expect(debugRemaining).toBe(50)
    expect(filling).toBe(false)
    expect(candidatePeak).toBeGreaterThan(0)
    io.before = undefined
    expect(await disk.readFile(join(live.path, 'live'), 'utf8')).toBe('活对象')
    expect(await disk.readFile(join(young.path, 'young'), 'utf8')).toBe('年轻对象')
    time += 101 * hour
    await drain(instance, [...mediaItems, ...debugItems, await ownedPaths(young)], 12_000, undefined, false)
    expect(await exists(join(live.path, 'live'))).toBe(true)
  }, 600_000)

  it.each(['media', 'debug'] as const)('T16 %s 容量回收按文件修改时间满一小时才清理', async kind => {
    // 0.75 秒能精确传给 utimes，但先把纳秒转成 Number 再除会把这个整毫秒算晚。
    time = 1_800_000_000_750
    const instance = manager({ maxBytes: 1, debugMaxBytes: 1, mediaTtlMs: 100 * hour, debugTtlMs: 100 * hour })
    const create = async (modified: number) => {
      const workspace = await instance.createWorkspace(kind)
      const file = join(workspace.path, 'capacity.payload')
      await disk.writeFile(file, 'ab')
      await disk.utimes(file, modified / 1000, modified / 1000)
      await workspace.release(100 * hour)
      return { file, paths: await ownedPaths(workspace) }
    }
    const exact = await create(time)
    const later = await create(time + 0.5)
    expect((await disk.stat(exact.file, { bigint: true })).mtimeNs).toBe(BigInt(time) * 1_000_000n)
    time += hour - 1
    await rounds(instance, 2)
    expect(await exists(exact.file)).toBe(true)
    expect(await exists(later.file)).toBe(true)
    time++
    await drain(instance, [exact.paths], 6)
    expect(await exists(later.file)).toBe(true)
    time++
    await drain(instance, [later.paths], 6)
  })

  it.each([
    { bucket: '普通 256MiB', limit: 256 * 1024 * 1024, kind: 'media', activeKind: 'render', otherKind: 'debug' },
    { bucket: 'debug 64MiB', limit: 64 * 1024 * 1024, kind: 'debug', activeKind: 'debug', otherKind: 'media' }
  ] as const)('T16 $bucket 字节边界独立计额，仅淘汰已释放且达到 minAge 的对象', async ({ limit, kind, activeKind, otherKind }) => {
    // 对齐整秒，避免 utimes 的浮点秒误差改变恰满一小时的判定。
    time = 1_800_000_000_000
    const instance = manager({ mediaTtlMs: 100 * hour, debugTtlMs: 100 * hour })
    const createdAt = new Date(time)
    const createPayload = async (payloadKind: CacheKind, bytes: number) => {
      const workspace = await instance.createWorkspace(payloadKind)
      const file = join(workspace.path, 'capacity.payload')
      const handle = await disk.open(file, 'wx')
      try { await handle.truncate(bytes) } finally { await handle.close() }
      const modifiedAt = new Date(time)
      await disk.utimes(file, modifiedAt, modifiedAt)
      return { workspace, file, bytes, paths: await ownedPaths(workspace) }
    }
    const assertKept = async (items: Array<Awaited<ReturnType<typeof createPayload>>>): Promise<void> => {
      for (const item of items) {
        expect((await disk.stat(item.file)).size).toBe(item.bytes)
        expect(await exists(item.paths.tomb)).toBe(false)
      }
    }
    const active = await createPayload(activeKind, limit - 2)
    const eligible = await createPayload(kind, 1)
    const other = await createPayload(otherKind, 1024 * 1024)
    await eligible.workspace.release(100 * hour)
    await other.workspace.release(100 * hour)
    time += 3_600_000

    // 另一桶仅占 1MiB，合并额度会掩盖本桶越界。
    await rounds(instance)
    await assertKept([active, eligible, other])
    active.bytes = limit - 1
    await disk.truncate(active.file, active.bytes)
    await disk.utimes(active.file, createdAt, createdAt)
    await rounds(instance)
    await assertKept([active, eligible, other])

    const young = await createPayload(kind, 1)
    const youngEndedAt = time
    await young.workspace.release(100 * hour)
    await drain(instance, [eligible.paths])
    await rounds(instance)
    await assertKept([active, young, other])

    active.bytes = limit
    await disk.truncate(active.file, active.bytes)
    await disk.utimes(active.file, createdAt, createdAt)
    time = youngEndedAt + 3_600_000 - 1
    await rounds(instance)
    await assertKept([active, young, other])
    time += 1
    await drain(instance, [young.paths])
    await rounds(instance)
    await assertKept([active, other])
  })

  it('T17 首项长期 EACCES 不饿死后续释放、解锁和删除', async () => {
    const instance = manager()
    const stuck = await instance.createWorkspace('render')
    const stuckPaths = await ownedPaths(stuck)
    await disk.writeFile(join(stuck.path, 'stuck.payload'), '长期失败')
    await stuck.release(0)
    io.before = event => { if (event.operation === 'unlink' && event.path.endsWith('/stuck.payload')) throw deny() }
    const following: OwnedPaths[] = []
    for (let index = 0; index < 4; index++) {
      const workspace = await instance.createWorkspace(index % 2 ? 'render' : 'media')
      await disk.writeFile(join(workspace.path, 'good.payload'), '可以删除')
      following.push(await ownedPaths(workspace))
      await workspace.release(0)
    }
    const history = await drain(instance, following, 600)
    expect(history.some(round => round.result.failed > 0)).toBe(true)
    expect(history.some(round => round.files.some(event => event.path.endsWith('/good.payload')))).toBe(true)
    expect(history.some(round => round.files.some(event => event.path.includes('/done/')))).toBe(true)
    expect(history.some(round => round.files.some(event => /\/\.(gc|retention)\//.test(event.path)))).toBe(true)
    expect(await exists(join(stuckPaths.tomb, 'stuck.payload')) || await exists(join(stuckPaths.original, 'stuck.payload'))).toBe(true)
    io.before = undefined
    await drain(instance, [stuckPaths])
  })
})

describe('失败边界与历史身份', () => {
  it.each(['create', 'retain'] as const)('T21 %s 分配、回滚及通知都失败时保留原始错误对象', async operation => {
    const warning = vi.fn(() => { throw new Error('通知也失败') })
    const instance = manager({}, { onWarning: warning })
    const existing = await instance.createWorkspace('media')
    const paths = await ownedPaths(existing)
    await disk.writeFile(join(existing.path, 'file'), '原消费者')
    const original = Object.assign(new Error('租约只写了一半'), { code: 'ENOSPC' })
    let allocated = false
    let fragmentPath = ''
    let fragment: Buffer = Buffer.alloc(0)
    let failedPaths = paths
    const rollbackFailures: IoEvent[] = []
    io.after = async event => {
      if (!allocated && event.operation === 'write' && event.path.includes('/.leases/')) {
        const content = await disk.readFile(event.path)
        fragment = content.subarray(0, Math.floor(content.length / 2))
        await disk.truncate(event.path, fragment.length)
        fragmentPath = event.path
        if (operation === 'create') failedPaths = await ownedPaths({ path: dirname(dirname(event.path)) })
        allocated = true
        throw original
      }
    }
    io.before = event => {
      if (allocated && (deletion(event) || donePublish(event))) {
        rollbackFailures.push(event)
        throw deny('回滚失败')
      }
    }
    await expect(operation === 'create' ? instance.createWorkspace('media') : instance.retainFile(join(existing.path, 'file'))).rejects.toBe(original)
    expect(allocated).toBe(true)
    expect(fragment.length).toBeGreaterThan(0)
    const fragments: string[] = []
    for (const path of [fragmentPath, join(failedPaths.tomb, '.leases', basename(fragmentPath))]) {
      if (await exists(path)) fragments.push(path)
    }
    expect(fragments).toHaveLength(1)
    fragmentPath = fragments[0]!
    expect(rollbackFailures.some(donePublish)).toBe(true)
    expect(rollbackFailures.some(deletion)).toBe(true)
    expect(rollbackFailures.every(event => !event.succeeded)).toBe(true)
    if (operation === 'create') {
      expect(rollbackFailures.some(event => event.operation === 'unlink' && event.path === fragmentPath.replaceAll('\\', '/'))).toBe(true)
    }
    expect(await disk.readFile(fragmentPath)).toEqual(fragment)
    expect(() => JSON.parse(fragment.toString('utf8'))).toThrow(SyntaxError)
    const fragmentStat = await disk.lstat(fragmentPath, { bigint: true })
    const failedRecord = [...lifecycle.responsibilities.values()].find(record => record.type !== 'delete' && record.type !== 'unlock' &&
      record.lease.nonce === basename(fragmentPath).replace('.meta-', ''))
    expect(failedRecord).toMatchObject({
      state: 'ended',
      persisted: false,
      leaseIdentity: { dev: fragmentStat.dev.toString(), ino: fragmentStat.ino.toString() }
    })
    expect(warning).toHaveBeenCalled()
    expect(await disk.readFile(join(existing.path, 'file'), 'utf8')).toBe('原消费者')
    io.before = undefined
    io.after = undefined
    for (let round = 0; round < 400 && await exists(fragmentPath); round++) await sweep(instance)
    expect(await exists(fragmentPath)).toBe(false)
    expect(await disk.readFile(join(existing.path, 'file'), 'utf8')).toBe('原消费者')
    await existing.release(0)
    await drain(instance, operation === 'create' ? [paths, failedPaths] : [paths])
    expect(lifecycle.responsibilities.size).toBe(0)
  })

  it('T21 release 的 IO/通知失败不抛出，cleanup 保留清理错误对象且能重试', async () => {
    const warning = vi.fn(() => { throw new Error('通知失败') })
    const instance = manager({}, { onWarning: warning })
    const media = await instance.createWorkspace('media')
    const mediaPaths = await ownedPaths(media)
    await disk.writeFile(join(media.path, 'media'), 'media')
    io.before = event => { if (donePublish(event) || metadataPublish(event) || leaseUnlink(event)) throw deny() }
    await expect(media.release(0)).resolves.toBeUndefined()
    expect(warning).toHaveBeenCalled()
    expect([...lifecycle.responsibilities.values()].some(record => record.type !== 'delete' && record.state === 'ended')).toBe(true)
    io.before = undefined
    const render = await instance.createWorkspace('render')
    const renderPaths = await ownedPaths(render)
    await disk.writeFile(join(render.path, 'retry.payload'), '可重试')
    const original = deny('payload 删除失败')
    io.before = event => { if (event.operation === 'unlink' && event.path.endsWith('/retry.payload')) throw original }
    await expect(render.cleanup()).rejects.toBe(original)
    expect(await exists(join(renderPaths.tomb, 'retry.payload')) || await exists(join(renderPaths.original, 'retry.payload'))).toBe(true)
    io.before = undefined
    await expect(render.cleanup()).resolves.toBeUndefined()
    await drain(instance, [mediaPaths, renderPaths])
    await expect(render.cleanup()).resolves.toBeUndefined()
  })

  it('T21 sweep 删除待决时 cleanup 等待并回传原错误，另一小目录仍获有预算清理', async () => {
    const instance = manager()
    const workspace = await instance.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    const recoveryPaths = [paths]
    await disk.writeFile(join(workspace.path, 'busy.payload'), '待决删除')
    await workspace.release(0)
    const original = deny('待决 payload 删除失败')
    const paused = deferred()
    const resume = deferred()
    const cleanups: Promise<void>[] = []
    let blocked = false
    let blockedPath = ''
    let cleanupStarted = false
    let cleanupSettled = false
    let pendingAtFailure: boolean | undefined
    io.before = async event => {
      if (event.operation !== 'unlink' || !event.path.endsWith('/busy.payload')) return
      // 后续重试使用不同错误，不能冒充待决期间首次 unlink 的错误回传。
      if (blocked) throw deny('payload 留待解除故障后重试')
      blocked = true
      blockedPath = event.path
      paused.resolve()
      await resume.promise
      pendingAtFailure = cleanupStarted && !cleanupSettled
      throw original
    }
    const sweeping = track((async () => {
      for (let round = 0; round < 24; round++) {
        const result = await instance.sweep()
        if (blocked) return result
      }
      throw new Error('普通清扫未到达 payload 删除窗口')
    })())
    try {
      await Promise.race([paused.promise, sweeping.then(() => { throw new Error('普通清扫未暂停') })])
      const other = await instance.createWorkspace('render')
      const otherPaths = await ownedPaths(other)
      recoveryPaths.push(otherPaths)
      await disk.writeFile(join(other.path, 'other.payload'), '独立清理')
      await other.release(0)
      cleanupStarted = true
      const cleaning = track(workspace.cleanup().finally(() => { cleanupSettled = true }))
      cleanups.push(cleaning)
      const cleaningOther = track(other.cleanup().then(async () => {
        expect(io.events.some(event => event.operation === 'unlink' &&
          event.path === join(otherPaths.tomb, 'other.payload').replaceAll('\\', '/') && event.succeeded)).toBe(true)
        expect(await exists(otherPaths.original), '另一小目录不能仅因忙碌而被留在原路径').toBe(false)
        expect(await exists(otherPaths.tomb)).toBe(false)
        expect(await exists(otherPaths.control)).toBe(false)
      }))
      cleanups.push(cleaningOther)

      // 真实读取完成后再检查待决状态，不以计时或微任务拍数推测 cleanup 进度。
      expect(await disk.readFile(blockedPath, 'utf8')).toBe('待决删除')
      expect(cleanupSettled, '正在删除该 payload 时 cleanup 不能提前完成').toBe(false)
      expect(pendingAtFailure).toBeUndefined()
      resume.resolve()
      await expect(cleaning).rejects.toBe(original)
      expect(pendingAtFailure, '原 EACCES 必须发生在该 cleanup 待决期间').toBe(true)
      expect((await sweeping).failed).toBeGreaterThan(0)
      await expect(cleaningOther).resolves.toBeUndefined()
      expect(await exists(join(paths.control, 'owner.json'))).toBe(true)
      expect(await exists(join(paths.original, 'busy.payload')) || await exists(join(paths.tomb, 'busy.payload'))).toBe(true)
      assertWindow()
    } finally {
      resume.resolve()
      await Promise.allSettled([sweeping, ...cleanups])
      io.before = undefined
    }
    await drain(instance, recoveryPaths)
  })

  it('T21/S11 B cleanup 暂停跨轮持锁的 A 时，A 解锁失败不污染 B，A 仍可重试清空', async () => {
    const first = manager({ scanLimit: 1 })
    const second = manager()
    const workspace = await first.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    const other = await second.createWorkspace('render')
    const otherPaths = await ownedPaths(other)
    await disk.writeFile(join(workspace.path, 'held.payload'), '等待 A 重试')
    await disk.writeFile(join(other.path, 'other.payload'), 'B 独立清理')
    await other.release(0)
    await workspace.cleanup()
    const task = lifecycle.responsibilities.get(lifecycle.task ?? '')
    expect(task).toMatchObject({
      type: 'delete',
      workspace: { owner: { workspaceNonce: paths.owner.workspaceNonce } }
    })
    expect(task?.type === 'delete' && ['done', 'leases', 'inspect'].includes(task.phase)).toBe(true)
    const lockPath = join(workspace.path, '.retention', 'owner.json')
    const lockOwner = await json(lockPath)
    expect(lockOwner.workspaceNonce).toBe(paths.owner.workspaceNonce)
    expect(await exists(join(workspace.path, '.gc', 'owner.json'))).toBe(true)
    expect(lifecycle.running).toBeUndefined()
    expect(lifecycle.control).toBeUndefined()
    const original = deny('暂停 A 时 retention owner 删除失败')
    const paused = deferred()
    const resume = deferred()
    let failures = 0
    io.events.length = 0
    io.before = async event => {
      if (event.operation !== 'unlink' || event.path !== lockPath.replaceAll('\\', '/')) return
      failures++
      paused.resolve()
      await resume.promise
      throw original
    }
    const cleaning = track(other.cleanup())
    try {
      await Promise.race([paused.promise, cleaning.then(() => { throw new Error('B cleanup 未经过 A 的解锁窗口') })])
      expect(failures).toBeGreaterThan(0)
      expect(io.events.some(event => event.operation === 'mkdir' &&
        event.path === join(other.path, '.gc').replaceAll('\\', '/')), 'A 暂停完成前不能开始认领 B').toBe(false)
      expect(await disk.readFile(join(workspace.path, 'held.payload'), 'utf8')).toBe('等待 A 重试')
      resume.resolve()
      await expect(cleaning).resolves.toBeUndefined()
      const rejectedUnlinks = io.events.filter(event => event.operation === 'unlink' && !event.succeeded)
      expect(rejectedUnlinks.length).toBe(failures)
      expect(rejectedUnlinks.every(event => event.path === lockPath.replaceAll('\\', '/'))).toBe(true)
      expect(io.events.some(event => event.operation === 'unlink' &&
        event.path === join(otherPaths.tomb, 'other.payload').replaceAll('\\', '/') && event.succeeded)).toBe(true)
      expect(await gone(otherPaths), 'B cleanup 必须完成自己的小目录清理').toBe(true)
      expect(await exists(lockPath)).toBe(true)
      expect((await proofs(paths)).find(proof => proof.nonce === lockOwner.nonce)).toMatchObject({
        action: 'unlock',
        lockPath: '.retention',
        workspaceNonce: paths.owner.workspaceNonce
      })
      expect(await disk.readFile(join(workspace.path, 'held.payload'), 'utf8')).toBe('等待 A 重试')
      assertWindow()
    } finally {
      resume.resolve()
      await Promise.allSettled([cleaning])
      io.before = undefined
    }
    await drain(second, [paths, otherPaths])
    expect(lifecycle.responsibilities.size).toBe(0)
  })

  it('T21 cleanup 失败可由 sweep 接管，无需原调用者再次清理', async () => {
    const instance = manager()
    const workspace = await instance.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    await disk.writeFile(join(workspace.path, 'retry.payload'), 'retry')
    const failure = deny()
    io.before = event => { if (event.operation === 'unlink' && event.path.endsWith('/retry.payload')) throw failure }
    await expect(workspace.cleanup()).rejects.toBe(failure)
    expect(await exists(join(paths.control, 'owner.json'))).toBe(true)
    io.before = undefined
    await drain(instance, [paths])
  })

  it('T22 render/media/debug 各两个并发创建与 cleanup 相互隔离，debug 默认保留 86400000ms', async () => {
    const instance = manager()
    const workspaces = await Promise.all((['render', 'media', 'debug'] as const).flatMap(kind =>
      [0, 1].map(async index => {
        const workspace = await instance.createWorkspace(kind)
        await disk.writeFile(join(workspace.path, 'page.html'), `${kind}-${index}`)
        await disk.writeFile(join(workspace.path, 'data.json'), `{"kind":"${kind}","index":${index}}`)
        return { kind, index, workspace, paths: await ownedPaths(workspace) }
      })
    ))
    for (const item of workspaces) {
      expect(await disk.readFile(join(item.workspace.path, 'page.html'), 'utf8')).toBe(`${item.kind}-${item.index}`)
      expect(await json(join(item.workspace.path, 'data.json'))).toEqual({ kind: item.kind, index: item.index })
    }
    expect(new Set(workspaces.map(item => item.workspace.path)).size).toBe(6)
    expect(new Set(workspaces.map(item => item.paths.owner.workspaceNonce)).size).toBe(6)
    const first = workspaces[0]!
    await Promise.all([first.workspace.cleanup(), first.workspace.cleanup()])
    expect(await exists(first.workspace.path)).toBe(false)
    for (const item of workspaces.slice(1)) {
      expect(await disk.readFile(join(item.workspace.path, 'page.html'), 'utf8')).toBe(`${item.kind}-${item.index}`)
      expect(await json(join(item.workspace.path, 'data.json'))).toEqual({ kind: item.kind, index: item.index })
    }
    await Promise.all(workspaces.slice(1).map(item => item.workspace.cleanup()))
    for (const item of workspaces.filter(item => item.kind !== 'render')) {
      expect(await exists(join(item.workspace.path, 'page.html'))).toBe(true)
      expect(await exists(join(item.workspace.path, 'data.json'))).toBe(true)
    }
    time += 599_999
    await rounds(instance)
    for (const item of workspaces.filter(item => item.kind === 'media')) expect(await exists(join(item.workspace.path, 'page.html'))).toBe(true)
    time += 2
    await drain(instance, workspaces.filter(item => item.kind === 'media').map(item => item.paths))
    time += 86_400_000 - 600_002
    await rounds(instance)
    for (const item of workspaces.filter(item => item.kind === 'debug')) {
      expect(await exists(join(item.workspace.path, 'page.html'))).toBe(true)
      expect(await exists(join(item.workspace.path, 'data.json'))).toBe(true)
    }
    time += 2
    await drain(instance, workspaces.map(item => item.paths))
  })

  it.each([undefined, -1, Number.NaN, Number.POSITIVE_INFINITY])('T22 非法或缺省 retainMs=%s 使用 kind 默认 TTL', async retainMs => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    await disk.writeFile(join(workspace.path, 'file'), '默认期限')
    await workspace.release(retainMs)
    time += 599_999
    await rounds(instance)
    expect(await exists(join(workspace.path, 'file'))).toBe(true)
    time += 2
    await drain(instance, [paths])
  })

  it('T23 拒绝链接根，链接后代和目标原样保留，移除阻碍后继续清理', async () => {
    const external = join(root, 'external')
    await disk.mkdir(external)
    await disk.writeFile(join(external, 'keep'), '外部目标')
    const linkRoot = join(root, 'linked-root')
    await disk.symlink(external, linkRoot, 'junction')
    const linked = manager({}, { htmlRoot: linkRoot, lifecycle: core.createCacheLifecycle() })
    await expect(linked.createWorkspace('render')).rejects.toThrow('CACHE_LINK')
    const instance = manager()
    const workspace = await instance.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    const link = join(workspace.path, 'link')
    await disk.symlink(external, link, 'junction')
    try {
      await expect(workspace.cleanup()).rejects.toThrow('CACHE_LINK')
      await rounds(instance)
      expect(await disk.readFile(join(external, 'keep'), 'utf8')).toBe('外部目标')
      expect(await exists(workspace.path)).toBe(true)
      const media = await instance.createWorkspace('media')
      const mediaLink = join(media.path, 'linked-child')
      await disk.symlink(external, mediaLink, 'junction')
      expect(instance.isManaged(join(mediaLink, 'keep'))).toBe(false)
      await disk.unlink(mediaLink)
    } finally {
      if (await exists(link)) await disk.unlink(link)
      await disk.unlink(linkRoot)
    }
    await drain(instance, [paths])
    expect(await disk.readFile(join(external, 'keep'), 'utf8')).toBe('外部目标')
  })

  it('T23 控制记录伪造外部路径不授予删除权', async () => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    const external = join(root, '外部存档')
    await disk.mkdir(external)
    await disk.writeFile(join(external, 'keep'), '绝不能删除')
    await workspace.release(0)
    await disk.writeFile(join(paths.control, 'owner.json'), JSON.stringify({ ...paths.owner, originalName: external, tombName: '../../外部存档', phase: 'deleting' }))
    time += 72 * hour
    await rounds(manager({}, { lifecycle: core.createCacheLifecycle() }))
    expect(await disk.readFile(join(external, 'keep'), 'utf8')).toBe('绝不能删除')
    expect(await exists(workspace.path)).toBe(true)
  })

  it('T23 metadata 已删但 tomb rmdir 失败时 owner 留存，换代继续清理', async () => {
    const instance = manager()
    const workspace = await instance.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    await disk.writeFile(join(workspace.path, 'file'), 'payload')
    await workspace.release(0)
    const tomb = paths.tomb.replaceAll('\\', '/')
    let blocked = false
    io.before = event => {
      if (event.operation === 'rmdir' && event.path === tomb) { blocked = true; throw deny('最后目录删除失败') }
    }
    for (let round = 0; round < 300; round++) {
      if (blocked) break
      await sweep(instance)
    }
    expect(blocked).toBe(true)
    expect(await exists(join(paths.tomb, '.kkk-cache.json'))).toBe(false)
    expect(await exists(join(paths.control, 'owner.json'))).toBe(true)
    await instance.close()
    const next = manager({}, { generation: 1 })
    io.before = undefined
    await drain(next, [paths])
  })

  it.each(['dead', 'missing'] as const)('T24 正确 v1 的 %s claim 超过 orphan TTL 才恢复', async claimOwner => {
    const instance = manager()
    const workspace = await instance.createWorkspace('media')
    const paths = await ownedPaths(workspace)
    await disk.writeFile(join(workspace.path, 'file'), '孤儿 claim')
    await workspace.release(0)
    const claim = join(workspace.path, '.gc')
    await disk.mkdir(claim)
    if (claimOwner === 'dead') await disk.writeFile(join(claim, 'owner.json'), JSON.stringify({ version: 1, host: 'cache-test-host', pid: 300, nonce: 'dead-owner-123' }))
    time += 23 * hour
    await rounds(instance)
    expect(await exists(join(workspace.path, 'file'))).toBe(true)
    time += 2 * hour
    await drain(instance, [paths])
  })

  it('T24 v1 活租约保留，死租约先补控制记录再改名，裸历史目录不动', async () => {
    const mediaRoot = roots().mediaRoot
    await disk.mkdir(mediaRoot, { recursive: true })
    const live = join(mediaRoot, 'media-legacy-live')
    const dead = join(mediaRoot, 'media-legacy-dead')
    const unknown = join(mediaRoot, 'media-legacy-unknown')
    for (const [path, pid] of [[live, 200], [dead, 300]] as const) {
      await disk.mkdir(join(path, '.leases'), { recursive: true })
      const identity = { version: 1, host: 'cache-test-host', pid, nonce: `legacy-owner-${pid}` }
      await disk.writeFile(join(path, '.kkk-cache.json'), JSON.stringify({ ...identity, kind: 'media', createdAt: time }))
      await disk.writeFile(join(path, '.leases', `${identity.nonce}.json`), JSON.stringify(identity))
      await disk.writeFile(join(path, 'file'), path === live ? '活租约' : '死租约')
    }
    await disk.mkdir(unknown)
    await disk.writeFile(join(unknown, 'partial'), '未知历史数据')
    const instance = manager()
    time += 23 * hour
    await rounds(instance)
    expect(await exists(join(dead, 'file'))).toBe(true)
    let adopted: OwnedPaths | undefined
    io.before = async event => {
      if (event.operation === 'rename' && event.path === dead.replaceAll('\\', '/')) {
        const controlRoot = join(mediaRoot, '.kkkkkk-10086-control')
        for (const name of await disk.readdir(controlRoot)) {
          const control = join(controlRoot, name)
          const owner = await json(join(control, 'owner.json')) as OwnerRecord
          if (owner.originalName === basename(dead)) adopted = { original: dead, tomb: join(mediaRoot, owner.tombName), control, owner }
        }
        expect(adopted).toBeDefined()
        expect(adopted?.owner.phase).toBe('deleting')
      }
    }
    time += 2 * hour
    for (let round = 0; round < 400 && await exists(dead); round++) await sweep(instance)
    expect(adopted).toBeDefined()
    await drain(instance, [adopted!])
    expect(await disk.readFile(join(live, 'file'), 'utf8')).toBe('活租约')
    expect(await disk.readFile(join(unknown, 'partial'), 'utf8')).toBe('未知历史数据')
  })
})

describe('缓存空 tomb 收尾', () => {
  const prepareTomb = async (instance: CacheManager, payload = false): Promise<OwnedPaths> => {
    const workspace = await instance.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    if (payload) {
      const file = await disk.open(join(workspace.path, 'large.payload'), 'wx')
      try { await file.truncate(80 * 1024 * 1024) } finally { await file.close() }
    }
    await workspace.release(0)
    const failure = deny('保留待续 tomb')
    io.before = event => {
      if (payload
        ? event.operation === 'unlink' && event.path === join(paths.tomb, 'large.payload').replaceAll('\\', '/')
        : event.operation === 'rmdir' && event.path === paths.tomb.replaceAll('\\', '/')) throw failure
    }
    try { await expect(workspace.cleanup()).rejects.toBe(failure) } finally { io.before = undefined }
    expect(await exists(paths.original)).toBe(false)
    expect(await json(join(paths.control, 'owner.json'))).toMatchObject({ phase: 'deleting', workspaceNonce: paths.owner.workspaceNonce })
    expect(await exists(join(paths.tomb, '.gc'))).toBe(false)
    expect(await exists(join(paths.tomb, '.retention'))).toBe(false)
    expect(await proofs(paths)).toEqual([])
    if (!payload) expect(await disk.readdir(paths.tomb)).toEqual([])
    return paths
  }

  it('三个已恢复空 tomb 在同轮收尾，不新建 claim', async () => {
    const instance = manager()
    const paths: OwnedPaths[] = []
    for (let index = 0; index < 3; index++) paths.push(await prepareTomb(instance))
    const firstCandidate = lifecycle.inventory.get(paths[0]!.control)
    expect(firstCandidate).toBeDefined()
    firstCandidate!.first = true
    const round = await sweep(instance)
    expect(round.result.failed).toBe(0)
    expect(round.events.filter(event => event.operation === 'mkdir' && event.path.endsWith('/.gc'))).toEqual([])
    for (const [index, item] of paths.entries()) {
      expect(await exists(item.tomb), `第 ${index + 1} 个已恢复空 tomb 应在同轮消失`).toBe(false)
      expect(await exists(item.control), `第 ${index + 1} 个空 tomb 的控制目录应在同轮消失`).toBe(false)
      expect(await exists(item.original)).toBe(false)
      const controlFiles = round.files.filter(event => event.path.startsWith(`${item.control.replaceAll('\\', '/')}/`))
      expect(controlFiles.at(-1)?.path).toBe(join(item.control, 'owner.json').replaceAll('\\', '/'))
    }
    expect(round.result.deleted).toBe(3)
  })

  it('有内容 tomb 等下一轮取得首项资格，并让后面的空 tomb 收尾', async () => {
    const instance = manager()
    const first = await prepareTomb(instance)
    const content = await prepareTomb(instance, true)
    const last = await prepareTomb(instance)
    const firstCandidate = lifecycle.inventory.get(first.control)
    expect(firstCandidate).toBeDefined()
    firstCandidate!.first = true
    const round = await sweep(instance)
    expect(round.result).toMatchObject({ failed: 0, more: true })
    expect(round.events.filter(event => event.operation === 'mkdir' && event.path.endsWith('/.gc'))).toEqual([])
    expect(await gone(first)).toBe(true)
    expect(await gone(last), '有内容 tomb 不能挡住后面的空 tomb').toBe(true)
    expect(round.result.deleted).toBe(2)
    expect(await exists(join(content.control, 'owner.json'))).toBe(true)
    expect((await disk.stat(join(content.tomb, 'large.payload'))).size).toBe(80 * 1024 * 1024)
    const next = await sweep(instance)
    expect(next.result.failed).toBe(0)
    expect(next.files).toHaveLength(1)
    expect(next.files[0]).toMatchObject({ path: join(content.tomb, 'large.payload').replaceAll('\\', '/'), bytes: 80 * 1024 * 1024 })
    const claimIndex = next.events.findIndex(event => event.operation === 'mkdir' && event.path === join(content.tomb, '.gc').replaceAll('\\', '/'))
    const deletionIndex = next.events.findIndex(event => event.operation === 'unlink' && event.succeeded)
    expect(claimIndex).toBeGreaterThanOrEqual(0)
    expect(deletionIndex).toBeGreaterThan(claimIndex)
    await drain(instance, [content], 40)
  })

  it('当前对象刚清完残锁和凭据时仍跨轮，下一轮才收尾空 tomb', async () => {
    const instance = manager()
    const workspace = await instance.createWorkspace('render')
    const paths = await ownedPaths(workspace)
    await workspace.release(0)
    const failure = deny('保留已结束的 claim 残锁')
    io.before = event => {
      if (event.operation === 'unlink' && event.path.includes('/.gc/') && event.path.endsWith('/owner.json')) throw failure
    }
    await expect(workspace.cleanup()).rejects.toBe(failure)
    expect(await exists(join(paths.tomb, '.kkk-cache.json'))).toBe(false)
    expect(await exists(join(paths.tomb, '.gc'))).toBe(true)
    expect((await proofs(paths)).some(proof => proof.action === 'unlock' && proof.lockPath === '.gc')).toBe(true)
    await instance.close()
    io.before = undefined
    const next = manager({}, { generation: 1, lifecycle: core.createCacheLifecycle() })
    const recovery = await sweep(next)
    expect(recovery.result).toMatchObject({ failed: 0, more: true })
    expect(recovery.files.some(event => event.path.includes('/.gc/') && event.path.endsWith('/owner.json'))).toBe(true)
    expect(recovery.events.filter(event => event.operation === 'mkdir' && event.path === join(paths.tomb, '.gc').replaceAll('\\', '/'))).toEqual([])
    expect(await exists(join(paths.tomb, '.gc'))).toBe(false)
    expect(await exists(join(paths.tomb, '.retention'))).toBe(false)
    expect(await proofs(paths)).toEqual([])
    expect(await disk.readdir(paths.tomb), '刚清完残锁的空 tomb 必须留到独立新轮次').toEqual([])
    expect(await exists(join(paths.control, 'owner.json'))).toBe(true)
    const final = await sweep(next)
    expect(final.result.failed).toBe(0)
    expect(final.events.filter(event => event.operation === 'mkdir' && event.path.endsWith('/.gc'))).toEqual([])
    expect(await gone(paths)).toBe(true)
  })
})

describe('缓存删除同步段', () => {
  it('T15 路径逐级只查一次，取 stat 后直接发起文件和目录删除', async () => {
    const instance = manager()
    const removePath = Reflect.get(instance, 'removePath') as (path: string, round: DeleteRound) => Promise<boolean>
    const parent = join(root, 'delete-sync')
    await disk.mkdir(parent)
    const file = join(parent, 'payload')
    const directory = join(parent, 'empty')
    await disk.writeFile(file, '1234')
    await disk.mkdir(directory)
    const synchronous = await import('node:fs')
    const asynchronous = await import('node:fs/promises')
    const inspect = vi.spyOn(synchronous, 'lstatSync')
    const unlink = vi.spyOn(asynchronous, 'unlink')
    const rmdir = vi.spyOn(asynchronous, 'rmdir')
    const round: DeleteRound = { result: { scanned: 0, deleted: 0, bytes: 0, failed: 0 }, attempts: 0, number: 1, inUse: false }
    for (const target of [file, directory]) {
      const checked: string[] = []
      for (let ancestor = target; ancestor !== dirname(ancestor); ancestor = dirname(ancestor)) checked.unshift(ancestor)
      inspect.mockClear()
      const removing = track(removePath.call(instance, target, round))
      expect(inspect.mock.calls.map(args => String(args[0]))).toEqual(checked)
      expect(target === file ? unlink : rmdir, '返回 Promise 时必须已经发起删除，不能在 stat 后等待微任务').toHaveBeenCalledWith(target)
      expect(round.attempts).toBe(target === file ? 1 : 2)
      await expect(removing).resolves.toBe(true)
    }
    expect(round.result).toEqual({ scanned: 0, deleted: 1, bytes: 4, failed: 0 })
    expect(io.events.filter(deletion).map(event => [event.operation, event.succeeded])).toEqual([['unlink', true], ['rmdir', true]])
  })

  it('T15 缺失路径仍扣删除尝试，不占首项超大文件资格', async () => {
    const instance = manager({ deleteLimit: 2, deleteByteLimit: 4 })
    const removePath = Reflect.get(instance, 'removePath') as (path: string, round: DeleteRound) => Promise<boolean>
    const absent = join(root, 'missing.payload')
    const oversized = join(root, 'oversized.payload')
    const remaining = join(root, 'remaining.payload')
    await disk.writeFile(oversized, '12345678')
    await disk.writeFile(remaining, '1')
    const round: DeleteRound = { result: { scanned: 0, deleted: 0, bytes: 0, failed: 0 }, attempts: 0, number: 1, inUse: false }
    await expect(removePath.call(instance, absent, round)).resolves.toBe(true)
    expect(round.attempts).toBe(1)
    expect(round.result).toEqual({ scanned: 0, deleted: 0, bytes: 0, failed: 0 })
    expect(io.events.filter(deletion)).toEqual([{
      operation: 'unlink', path: absent.replaceAll('\\', '/'), target: undefined, bytes: 0, succeeded: false
    }])
    await expect(removePath.call(instance, oversized, round)).resolves.toBe(true)
    expect(round.attempts).toBe(2)
    expect(round.result).toEqual({ scanned: 0, deleted: 1, bytes: 8, failed: 0 })
    await expect(removePath.call(instance, remaining, round)).resolves.toBe(false)
    expect(round).toMatchObject({ attempts: 2, deleteStopped: true, result: { deleted: 1, bytes: 8, failed: 0, more: true } })
    expect(io.events.filter(deletion).map(event => [event.path, event.succeeded])).toEqual([
      [absent.replaceAll('\\', '/'), false],
      [oversized.replaceAll('\\', '/'), true]
    ])
    expect(await disk.readFile(remaining, 'utf8')).toBe('1')
  })

  it('T23 跨轮步骤重查祖先链接，路径与步骤保留各自的预算检查顺序', async () => {
    const instance = manager({ deleteLimit: 1 })
    const removePath = Reflect.get(instance, 'removePath') as (path: string, round: DeleteRound) => Promise<boolean>
    const removeStep = Reflect.get(instance, 'removeStep') as (step: { path: string, bytes: number, directory: boolean }, round: DeleteRound) => Promise<boolean>
    const parent = join(root, 'pending-parent')
    const external = join(root, 'external')
    await disk.mkdir(parent)
    await disk.mkdir(external)
    const target = join(parent, 'payload')
    await disk.writeFile(target, 'old')
    await disk.writeFile(join(external, 'payload'), 'protected')
    const stat = await disk.lstat(target)
    const step = { path: target, bytes: stat.size, directory: stat.isDirectory() }
    const stopped: DeleteRound = { result: { scanned: 0, deleted: 0, bytes: 0, failed: 0 }, attempts: 1, number: 1, inUse: false }
    const synchronous = await import('node:fs')
    const inspect = vi.spyOn(synchronous, 'lstatSync')
    await expect(removeStep.call(instance, step, stopped)).resolves.toBe(false)
    expect(inspect).not.toHaveBeenCalled()
    expect(stopped).toMatchObject({ attempts: 1, deleteStopped: true, result: { more: true } })
    await disk.rename(parent, `${parent}-original`)
    await disk.symlink(external, parent, 'junction')
    try {
      await expect(removePath.call(instance, target, stopped)).rejects.toThrow('CACHE_LINK')
      expect(stopped.attempts).toBe(1)
      inspect.mockClear()
      await expect(removeStep.call(instance, step, stopped)).resolves.toBe(false)
      expect(inspect).not.toHaveBeenCalled()
      const next: DeleteRound = { result: { scanned: 0, deleted: 0, bytes: 0, failed: 0 }, attempts: 0, number: 2, inUse: false }
      await expect(removeStep.call(instance, step, next)).rejects.toThrow('CACHE_LINK')
      expect(inspect.mock.calls.map(args => String(args[0]))).toContain(parent)
      expect(next.attempts).toBe(0)
      expect(next.result).toEqual({ scanned: 0, deleted: 0, bytes: 0, failed: 0 })
      expect(io.events.filter(deletion)).toEqual([])
      expect(await disk.readFile(join(external, 'payload'), 'utf8')).toBe('protected')
      expect(await disk.readFile(join(`${parent}-original`, 'payload'), 'utf8')).toBe('old')
    } finally {
      await disk.unlink(parent)
    }
  })
})
