import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { CachePolicy, SweepResult } from '@/module/utils/cache/workspace'
import type { ClaimIdentity, Command, Fault, Trace, WorkerReply } from '../fixtures/cache-process-worker'

interface Location { path: string, file: string, control: string, tomb: string }
interface Waiter { resolve: (reply: WorkerReply) => void, reject: (error: Error) => void, timer: ReturnType<typeof setTimeout> }
interface Worker {
  child: ChildProcess
  pid: number
  traces: Trace[]
  closed: Promise<void>
  request: <Result = unknown>(command: Omit<Command, 'id'>) => Promise<Result>
  paused: () => Promise<WorkerReply>
  stop: (crash?: boolean) => Promise<void>
}

let root: string
let token: string
let time: number
const workers: Worker[] = []
const ownedPids = new Set<number>()
const pending = new Set<Promise<unknown>>()
const hour = 3_600_000
const repository = resolve(fileURLToPath(new URL('../../', import.meta.url)))
const fixture = fileURLToPath(new URL('../fixtures/cache-process-worker.ts', import.meta.url))

const track = <Result>(promise: Promise<Result>): Promise<Result> => {
  pending.add(promise)
  promise.then(() => pending.delete(promise), () => pending.delete(promise))
  return promise
}
const exists = async (path: string): Promise<boolean> => {
  try { await access(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}

const start = async (policy: Partial<CachePolicy> = {}): Promise<Worker> => {
  const projectRequire = createRequire(import.meta.url)
  const anchor = projectRequire.resolve('vitest/package.json')
  let loader: string
  try { loader = createRequire(anchor).resolve('tsx') } catch (cause) {
    throw new Error('W04 环境阻断：仓库 vitest 依赖链无法解析 tsx', { cause })
  }
  const installed = await realpath(join(repository, 'node_modules'))
  const loaderPath = await realpath(loader)
  const part = relative(installed, loaderPath)
  if (!part || part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part)) {
    throw new Error('W04 环境阻断：tsx 未解析到本仓 node_modules')
  }
  const child = spawn(process.execPath, ['--import', pathToFileURL(loaderPath).href, fixture, root, token, JSON.stringify(policy)], {
    cwd: repository,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  })
  const requests = new Map<number, Waiter>()
  const notices = new Map<string, Waiter>()
  const received = new Map<string, WorkerReply>()
  const traces: Trace[] = []
  let sequence = 0
  let stderr = ''
  let exited = false
  let closeResolve: () => void = () => {}
  const closed = new Promise<void>(resolve => { closeResolve = resolve })
  child.stderr?.on('data', (chunk: Buffer) => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_384) })
  const rejectWaiters = (error: Error): void => {
    for (const waiter of [...requests.values(), ...notices.values()]) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    requests.clear()
    notices.clear()
  }
  child.on('error', error => {
    rejectWaiters(error)
    if (child.pid === undefined) { exited = true; closeResolve() }
  })
  child.once('exit', (code, signal) => {
    exited = true
    rejectWaiters(new Error(`缓存子进程提前退出：code=${code} signal=${signal}\n${stderr}`))
    closeResolve()
  })
  child.on('message', (reply: WorkerReply) => {
    if (reply.type === 'trace' && reply.trace) { traces.push(reply.trace); return }
    if (reply.id !== undefined) {
      const waiter = requests.get(reply.id)
      if (!waiter) return
      clearTimeout(waiter.timer)
      requests.delete(reply.id)
      if (reply.type === 'error') waiter.reject(Object.assign(new Error(reply.error?.message), { code: reply.error?.code }))
      else waiter.resolve(reply)
      return
    }
    const waiter = notices.get(reply.type)
    if (waiter) {
      clearTimeout(waiter.timer)
      notices.delete(reply.type)
      waiter.resolve(reply)
    } else received.set(reply.type, reply)
  })
  const notice = (type: string): Promise<WorkerReply> => {
    if (exited) return Promise.reject(new Error(`子进程已经退出\n${stderr}`))
    const ready = received.get(type)
    if (ready) { received.delete(type); return Promise.resolve(ready) }
    return track(new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        notices.delete(type)
        reject(new Error(`等待子进程 ${type} 超时\n${stderr}`))
      }, 15_000)
      notices.set(type, { resolve, reject, timer })
    }))
  }
  const request = <Result>(command: Omit<Command, 'id'>): Promise<Result> => track(new Promise((resolve, reject) => {
    if (exited || !child.connected) { reject(new Error(`子进程已退出\n${stderr}`)); return }
    const id = ++sequence
    const timer = setTimeout(() => {
      requests.delete(id)
      reject(new Error(`缓存子进程命令超时：${command.action}\n${stderr}`))
    }, 30_000)
    requests.set(id, { resolve: reply => resolve(reply.value as Result), reject, timer })
    child.send({ ...command, id }, error => {
      if (!error) return
      const waiter = requests.get(id)
      if (waiter) { clearTimeout(waiter.timer); requests.delete(id); waiter.reject(error) }
    })
  }))
  const worker: Worker = {
    child,
    pid: child.pid ?? -1,
    traces,
    closed,
    request,
    paused: () => notice('paused'),
    stop: async (crash = false) => {
      if (exited) return
      if (!ownedPids.has(worker.pid) || child.pid !== worker.pid) throw new Error('拒绝终止非本用例创建的进程')
      try {
        if (!crash) await request({ action: 'exit' })
      } finally {
        if (!exited && (crash || !child.connected)) child.kill()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            closed,
            new Promise<never>((resolve, reject) => {
              timer = setTimeout(() => { child.kill(); reject(new Error('等待子进程 exit 超时')) }, 10_000)
            })
          ])
        } finally {
          if (timer) clearTimeout(timer)
          if (!exited) { child.kill(); await closed }
        }
      }
    }
  }
  workers.push(worker)
  if (child.pid !== undefined) ownedPids.add(child.pid)
  const ready = await notice('ready')
  expect(ready.pid).toBe(child.pid)
  expect(worker.pid).toBeGreaterThan(0)
  return worker
}

const sweep = async (worker: Worker, now = time): Promise<SweepResult> => {
  const offset = worker.traces.length
  const result = await worker.request<SweepResult>({ action: 'sweep', now })
  const events = worker.traces.slice(offset)
  const attempts = events.filter(event => event.operation === 'unlink' || event.operation === 'rmdir' ||
    (event.operation === 'fault' && event.fault !== 'metadata'))
  const deleted = events.filter(event => event.operation === 'unlink' && event.succeeded)
  expect(result.scanned).toBeLessThanOrEqual(500)
  expect(attempts.length).toBeLessThanOrEqual(100)
  expect(result.deleted).toBe(deleted.length)
  expect(result.bytes).toBe(deleted.reduce((total, event) => total + (event.bytes ?? 0), 0))
  if (result.bytes > 64 * 1024 * 1024) expect(deleted).toHaveLength(1)
  return result
}
const rounds = async (worker: Worker, count = 20): Promise<void> => {
  for (let round = 0; round < count; round++) await sweep(worker)
}
const drain = async (worker: Worker, locations: Location[], limit = 600): Promise<void> => {
  for (let round = 0; round < limit; round++) {
    await sweep(worker)
    let done = true
    for (const location of locations) {
      if (await exists(location.path) || await exists(location.tomb) || await exists(location.control)) { done = false; break }
    }
    if (done) break
  }
  for (const location of locations) {
    expect(await exists(location.path), location.path).toBe(false)
    expect(await exists(location.tomb), location.tomb).toBe(false)
    expect(await exists(location.control), location.control).toBe(false)
  }
}
const assertExclusiveClaims = (location: Location, reapers: Worker[]): void => {
  const lockPaths = new Set([join(location.path, '.gc'), join(location.tomb, '.gc')])
  const payloadPaths = new Set([location.file, join(location.tomb, 'payload.bin')])
  const events = reapers.flatMap(worker => worker.traces).filter(event =>
    ((event.operation === 'claim' || event.operation === 'claim-end') && lockPaths.has(event.path)) ||
    ((event.operation === 'unlink-start' || event.operation === 'unlink') && payloadPaths.has(event.path))
  ).sort((left, right) => BigInt(left.tick) < BigInt(right.tick) ? -1 : BigInt(left.tick) > BigInt(right.tick) ? 1 : 0)
  let held: Trace | undefined
  let deleting: Trace | undefined
  for (const event of events) {
    if (event.operation === 'claim') {
      expect(held, '同一工作区有效 claim 的持有区间不能重叠').toBeUndefined()
      expect(deleting, '上一处理区间结束前不能交给下一 claim').toBeUndefined()
      expect(event.claim).toMatchObject({
        version: 2,
        plugin: 'kkkkkk-10086',
        pid: event.pid,
        workspaceNonce: basename(location.control),
        generation: 0,
        host: expect.any(String),
        processNonce: expect.any(String),
        nonce: expect.any(String),
        dev: expect.stringMatching(/^\d+$/),
        ino: expect.stringMatching(/^\d+$/)
      })
      expect(event.claim?.processNonce.length).toBeGreaterThan(0)
      expect(event.claim?.nonce.length).toBeGreaterThan(0)
      held = event
    } else if (event.operation === 'claim-end') {
      expect(held, 'claim 结束必须对应一次有效发布').toBeDefined()
      expect(event.pid).toBe(held?.pid)
      expect(event.claim).toEqual(held?.claim)
      expect(deleting, 'payload 处理完成前不能结束 claim').toBeUndefined()
      held = undefined
    } else if (event.operation === 'unlink-start') {
      expect(deleting, '两个 reaper 的 payload 删除尝试区间不能重叠').toBeUndefined()
      expect(held, '每次 payload 删除尝试都必须持有有效 claim').toBeDefined()
      expect(event.pid).toBe(held?.pid)
      expect(event.claim).toEqual(held?.claim)
      deleting = event
    } else {
      expect(deleting, '成功或失败的 unlink 都必须有开始记录').toBeDefined()
      expect(event.pid).toBe(deleting?.pid)
      expect(event.path).toBe(deleting?.path)
      expect(event.claim).toEqual(deleting?.claim)
      deleting = undefined
    }
  }
  expect(held, '清完后 claim 持有区间必须结束').toBeUndefined()
  expect(deleting, '清完后不能遗留删除尝试').toBeUndefined()
  expect(events.filter(event => event.operation === 'unlink-start'), '失败的第二次尝试也不能被忽略').toHaveLength(1)
}

beforeEach(async () => {
  token = randomUUID()
  // Windows runner 的 tmpdir() 可能返回 8.3 短路径，需先规范化为 realpath
  const baseTmp = await realpath(tmpdir())
  root = await realpath(await mkdtemp(join(baseTmp, 'kkk-cache-process-')))
  await writeFile(join(root, '.test-owner'), token)
  time = Date.now()
})

afterEach(async () => {
  const stopped = await Promise.allSettled(workers.splice(0).map(worker => worker.stop(true)))
  await Promise.allSettled([...pending])
  ownedPids.clear()
  const absolute = resolve(root)
  const baseTmp = await realpath(tmpdir())
  const part = relative(resolve(baseTmp), absolute)
  expect(part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)).toBe(true)
  expect(await realpath(absolute)).toBe(absolute)
  expect((await lstat(absolute)).isSymbolicLink()).toBe(false)
  expect(await readFile(join(absolute, '.test-owner'), 'utf8')).toBe(token)
  await rm(absolute, { recursive: true, force: true })
  expect(stopped.filter(result => result.status === 'rejected')).toEqual([])
})

describe('缓存真实进程租约与退出恢复', () => {
  it('T18 真实 producer 活着时受保护，异常退出后到 orphan 窗口才回收', async () => {
    const producer = await start()
    const reaper = await start()
    const location = await producer.request<Location>({ action: 'create', name: 'producer', now: time })
    time += 23 * hour
    await rounds(reaper)
    expect(await readFile(location.file, 'utf8')).toBe('真实进程 payload')
    await producer.stop(true)
    await producer.closed
    await rounds(reaper)
    expect(await exists(location.file)).toBe(true)
    time += 2 * hour
    await drain(reaper, [location])
  }, 90_000)

  it('T19 reader 先取得真实租约，两个 reaper 不删打开的 payload，释放后只由有效 claim 删除一次', async () => {
    const producer = await start()
    const reader = await start({ mediaTtlMs: 10 })
    const first = await start()
    const second = await start()
    const location = await producer.request<Location>({ action: 'create', name: 'shared', now: time })
    await producer.request({ action: 'release', name: 'shared', retainMs: 0, now: time })
    const retained = await reader.request<{ retained: boolean, opened: boolean, content: string }>({
      action: 'retain', name: 'reader', file: location.file, now: time
    })
    expect(retained).toMatchObject({ retained: true, opened: true, content: '真实进程 payload' })
    const leaseNames = await readdir(join(location.path, '.leases'))
    const leases = await Promise.all(leaseNames.map(async name => ({
      name,
      value: JSON.parse(await readFile(join(location.path, '.leases', name), 'utf8')) as Record<string, unknown>
    })))
    const readerLease = leases.find(lease => lease.value.pid === reader.pid)
    expect(readerLease).toBeDefined()
    time += 72 * hour
    for (let round = 0; round < 20; round++) {
      await Promise.all([sweep(first), sweep(second)])
      expect(await reader.request({ action: 'read', name: 'reader' })).toEqual({ content: '真实进程 payload' })
    }
    expect(await exists(location.file)).toBe(true)
    expect([...first.traces, ...second.traces].filter(event => event.operation === 'unlink-start' && event.path.endsWith('payload.bin'))).toEqual([])
    await reader.request({ action: 'reader-release', name: 'reader', now: time })
    const completion = join(location.control, 'done', readerLease!.name)
    if (await exists(completion)) {
      expect(JSON.parse(await readFile(completion, 'utf8'))).toMatchObject({
        ...readerLease!.value,
        action: 'release',
        leaseNonce: readerLease!.value.nonce,
        endedAt: time,
        retainMs: 10
      })
    } else {
      expect(await exists(join(location.path, '.leases', readerLease!.name))).toBe(false)
      expect(JSON.parse(await readFile(join(location.path, '.kkk-cache.json'), 'utf8'))).toMatchObject({
        lastEndedAt: time,
        expiresAt: time + 10
      })
    }
    time += 11
    for (let round = 0; round < 600; round++) {
      await Promise.all([sweep(first), sweep(second)])
      if (!(await exists(location.path)) && !(await exists(location.tomb)) && !(await exists(location.control))) break
    }
    expect(await exists(location.path)).toBe(false)
    expect(await exists(location.tomb)).toBe(false)
    expect(await exists(location.control)).toBe(false)
    assertExclusiveClaims(location, [first, second])
    const payloadDeletes = [...first.traces, ...second.traces].filter(event => event.operation === 'unlink' && event.path.endsWith('payload.bin'))
    expect(payloadDeletes).toHaveLength(1)
    expect(payloadDeletes[0]?.succeeded).toBe(true)
    expect(payloadDeletes[0]?.claimPid).toBe(payloadDeletes[0]?.pid)
  }, 120_000)

  it.each(['claim', 'deleting'] as const)('T19 清扫先到 %s 时公开 retainFile 在业务 open 前拒绝，另一 reaper 不能抢活 claim', async stage => {
    const producer = await start()
    const first = await start()
    const second = await start()
    const reader = await start()
    const location = await producer.request<Location>({ action: 'create', name: 'race', now: time })
    await producer.request({ action: 'release', name: 'race', retainMs: 0, now: time })
    await first.request({ action: stage === 'claim' ? 'pause-claim' : 'pause-deleting' })
    const paused = first.paused()
    let claimed = false
    paused.then(() => { claimed = true }, () => {})
    const sweeping = track((async () => {
      for (let round = 0; round < 100; round++) {
        if (claimed) break
        await first.request<SweepResult>({ action: 'sweep', now: time + 1 })
      }
      expect(claimed).toBe(true)
    })())
    try {
      const notification = await paused
      const held = notification.value as { path: string, claim: ClaimIdentity }
      expect(held.path).toBe(join(location.path, '.gc'))
      const ownerPath = join(held.path, 'owner.json')
      const ownerText = await readFile(ownerPath, 'utf8')
      const owner = JSON.parse(ownerText) as Record<string, unknown>
      const directory = await lstat(held.path, { bigint: true })
      expect(owner).toMatchObject({
        version: 2,
        plugin: 'kkkkkk-10086',
        pid: first.pid,
        workspaceNonce: basename(location.control),
        processNonce: expect.any(String),
        nonce: expect.any(String)
      })
      expect(held.claim).toEqual({ ...owner, dev: directory.dev.toString(), ino: directory.ino.toString() })
      if (stage === 'deleting') {
        const workspaceOwner = JSON.parse(await readFile(join(location.control, 'owner.json'), 'utf8')) as Record<string, unknown>
        const workspaceStat = await lstat(location.path, { bigint: true })
        expect(workspaceOwner).toMatchObject({
          phase: 'deleting',
          originalName: basename(location.path),
          dev: workspaceStat.dev.toString(),
          ino: workspaceStat.ino.toString()
        })
        expect(await exists(location.tomb)).toBe(false)
        expect(await readFile(location.file, 'utf8')).toBe('真实进程 payload')
      }
      const result = await reader.request<{ retained: boolean, opened: boolean }>({
        action: 'retain', name: 'reader', file: location.file, now: time + 1
      })
      expect(result).toMatchObject({ retained: false, opened: false })
      await rounds(second)
      expect(second.traces.filter(event => event.operation === 'claim')).toEqual([])
      expect(second.traces.filter(event => (event.operation === 'unlink-start' || event.operation === 'unlink') && event.path.endsWith('payload.bin'))).toEqual([])
      expect(first.traces.filter(event => event.operation === 'claim-end')).toEqual([])
      expect(await readFile(ownerPath, 'utf8')).toBe(ownerText)
      expect(await exists(location.file)).toBe(true)
    } finally {
      await first.request({ action: 'resume' })
      await sweeping
    }
    await drain(first, [location])
    assertExclusiveClaims(location, [first, second])
    const deleted = [...first.traces, ...second.traces].filter(event => event.operation === 'unlink' && event.path.endsWith('payload.bin'))
    expect(deleted).toHaveLength(1)
    expect(deleted[0]?.succeeded).toBe(true)
    expect(deleted[0]?.pid).toBe(first.pid)
    expect(deleted[0]?.claimPid).toBe(first.pid)
  }, 120_000)

  it.each(['metadata', 'lease-unlink'] as const)('T20 %s 单独失败实际命中，活 producer 的完成凭据恢复且另一活租约仍保护', async fault => {
    const producer = await start()
    const reaper = await start()
    const finished = await producer.request<Location>({ action: 'create', name: 'finished', now: time })
    const active = await producer.request<Location>({ action: 'create', name: 'active', now: time })
    const metadataPath = join(finished.path, '.kkk-cache.json')
    const metadataBefore = await readFile(metadataPath, 'utf8')
    const leaseNames = await readdir(join(finished.path, '.leases'))
    expect(leaseNames).toHaveLength(1)
    const leasePath = join(finished.path, '.leases', leaseNames[0]!)
    const lease = JSON.parse(await readFile(leasePath, 'utf8')) as Record<string, unknown>
    const leaseStat = await lstat(leasePath, { bigint: true })
    const offset = producer.traces.length
    await producer.request({ action: 'faults', faults: [fault] })
    await producer.request({ action: 'release', name: 'finished', retainMs: 0, now: time })
    const events = producer.traces.slice(offset)
    const failures = events.filter(event => event.operation === 'fault')
    expect(failures.length).toBeGreaterThan(0)
    expect(failures.every(event => event.fault === fault && event.path === (fault === 'metadata' ? metadataPath : leasePath))).toBe(true)
    expect(await readdir(join(finished.path, '.leases'))).toHaveLength(1)
    const metadataAfter = await readFile(metadataPath, 'utf8')
    if (fault === 'metadata') {
      expect(metadataAfter).toBe(metadataBefore)
      expect(events.filter(event => event.operation === 'metadata')).toEqual([])
    } else {
      expect(JSON.parse(metadataAfter)).toMatchObject({ lastEndedAt: time, expiresAt: time })
      const published = events.findIndex(event => event.operation === 'metadata' && event.path === metadataPath && event.succeeded)
      expect(published).toBeGreaterThanOrEqual(0)
      expect(events.findIndex(event => event.operation === 'fault')).toBeGreaterThan(published)
    }
    const proofs = await readdir(join(finished.control, 'done'))
    expect(proofs.some(name => name.endsWith('.json'))).toBe(true)
    const proof = JSON.parse(await readFile(join(finished.control, 'done', `${String(lease.nonce)}.json`), 'utf8')) as Record<string, unknown>
    expect(proof).toMatchObject({
      ...lease,
      action: 'release',
      workspaceNonce: basename(finished.control),
      leaseNonce: lease.nonce,
      leaseDev: leaseStat.dev.toString(),
      leaseIno: leaseStat.ino.toString(),
      endedAt: time,
      retainMs: 0
    })
    await producer.request({ action: 'faults', faults: [] })
    time += 72 * hour
    await drain(reaper, [finished])
    expect(await readFile(active.file, 'utf8')).toBe('真实进程 payload')
    expect(producer.child.exitCode).toBeNull()
    expect(producer.child.signalCode).toBeNull()
  }, 90_000)

  it.each(['done', 'temporary', 'directory', 'final'] as const)('T23 控制目录 %s 删除失败保留身份，真实退出重启后按顺序清完', async stage => {
    const producer = await start()
    const location = await producer.request<Location>({ action: 'create', name: 'control', kind: 'render', now: time })
    await producer.request({ action: 'faults', faults: ['lease-unlink', 'metadata'] })
    await producer.request({ action: 'release', name: 'control', retainMs: 0, now: time })
    await producer.request({ action: 'seed-control', name: 'control', stage })
    const fault: Fault = `control-${stage}`
    await producer.request({ action: 'faults', faults: [fault] })
    let blocked = false
    for (let round = 0; round < 400; round++) {
      await sweep(producer)
      blocked = producer.traces.some(event => event.operation === 'fault' && event.path.startsWith(location.control))
      if (blocked) break
    }
    expect(blocked).toBe(true)
    expect(await exists(location.path)).toBe(false)
    expect(await exists(location.tomb)).toBe(false)
    expect(await exists(join(location.control, 'owner.json'))).toBe(stage !== 'final')
    if (stage === 'final') expect(await readdir(location.control)).toEqual([])
    await producer.stop(true)
    await producer.closed
    time += 25 * hour
    const restarted = await start()
    await drain(restarted, [location])
    const deleted = restarted.traces.filter(event => event.operation === 'unlink' && event.succeeded && event.path.startsWith(`${location.control}${sep}`))
    if (stage !== 'final') expect(deleted.at(-1)?.path).toBe(join(location.control, 'owner.json'))
    const removed = restarted.traces.filter(event => event.operation === 'rmdir' && event.succeeded && (event.path === location.control || event.path.startsWith(`${location.control}${sep}`)))
    expect(removed.at(-1)?.path).toBe(location.control)
  }, 120_000)
})
