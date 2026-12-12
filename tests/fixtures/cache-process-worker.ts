import { randomUUID } from 'node:crypto'
import promises from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import type { CacheKind, CacheManager, CachePolicy } from '@/module/utils/cache/workspace'

export type Fault = 'lease-unlink' | 'metadata' | 'control-done' | 'control-temporary' | 'control-directory' | 'control-final'
export interface Command {
  id: number
  action: 'create' | 'release' | 'retain' | 'read' | 'reader-release' | 'sweep' | 'faults' | 'seed-control' | 'pause-claim' | 'pause-deleting' | 'resume' | 'close' | 'exit'
  name?: string
  kind?: CacheKind
  file?: string
  retainMs?: number
  now?: number
  faults?: Fault[]
  stage?: 'done' | 'temporary' | 'directory' | 'final'
}
export interface ClaimIdentity {
  version: number
  plugin: string
  host: string
  pid: number
  processNonce: string
  generation: number
  workspaceNonce: string
  nonce: string
  dev: string
  ino: string
}
export interface Trace {
  operation: 'claim' | 'claim-end' | 'unlink-start' | 'unlink' | 'rmdir' | 'metadata' | 'fault'
  path: string
  tick: string
  pid: number
  succeeded?: boolean
  bytes?: number
  claimPid?: number
  claim?: ClaimIdentity
  fault?: Fault
}
export interface WorkerReply {
  id?: number
  type: 'ready' | 'result' | 'error' | 'trace' | 'paused' | 'exit'
  pid: number
  value?: unknown
  trace?: Trace
  error?: { message: string, code?: string }
}

const [rootArgument, token, policyArgument] = process.argv.slice(2)
if (!rootArgument || !token || !process.send) throw new Error('缓存进程夹具缺少测试根、所有者或 IPC')
const root = resolve(rootArgument)
if ((await promises.lstat(root)).isSymbolicLink() || await promises.realpath(root) !== root ||
  await promises.readFile(join(root, '.test-owner'), 'utf8') !== token) throw new Error('缓存进程夹具测试根身份不匹配')

const policy = JSON.parse(policyArgument ?? '{}') as Partial<CachePolicy>
let now = Date.now()
let faults = new Set<Fault>()
let pauseClaim = false
let pauseDeleting = false
let resumeClaim: (() => void) | undefined
let queue = Promise.resolve()
let stopping = false
const workspaces = new Map<string, {
  workspace: Awaited<ReturnType<CacheManager['createWorkspace']>>
  control: string
  tomb: string
  file: string
}>()
const readers = new Map<string, { handle: FileHandle, release: () => Promise<void> }>()
const claims = new Map<string, string>()
const actual = {
  rename: promises.rename.bind(promises),
  unlink: promises.unlink.bind(promises),
  rmdir: promises.rmdir.bind(promises),
  readFile: promises.readFile.bind(promises),
  lstat: promises.lstat.bind(promises)
}

const send = (reply: Omit<WorkerReply, 'pid'>): Promise<void> => new Promise((resolve, reject) => {
  if (!process.connected || !process.send) { reject(new Error('父进程 IPC 已关闭')); return }
  process.send({ ...reply, pid: process.pid }, error => error ? reject(error) : resolve())
})
const trace = async (event: Omit<Trace, 'tick' | 'pid'>, tick = process.hrtime.bigint().toString()): Promise<void> => {
  await send({ type: 'trace', trace: { ...event, tick, pid: process.pid } })
}
const safePath = (path: string): string => {
  const absolute = resolve(path)
  const part = relative(root, absolute)
  if (!part || part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part)) throw new Error('缓存进程夹具拒绝测试根外路径')
  return absolute
}
const readJson = async (path: string): Promise<Record<string, unknown>> =>
  JSON.parse(await actual.readFile(path, 'utf8')) as Record<string, unknown>
const exists = async (path: string): Promise<boolean> => {
  try { await promises.access(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}
const controlled = async (path: string): Promise<boolean> => {
  for (const item of workspaces.values()) {
    if (path.startsWith(`${item.control}${sep}`) || path === item.control) {
      return !(await exists(item.workspace.path)) && !(await exists(item.tomb))
    }
  }
  return false
}
const fail = async (path: string, fault: Fault): Promise<never> => {
  await trace({ operation: 'fault', path, fault })
  throw Object.assign(new Error('受控跨进程文件系统故障'), { code: 'EACCES' })
}
const claimAt = async (path: string): Promise<ClaimIdentity> => {
  const owner = await readJson(join(path, 'owner.json'))
  const stat = await actual.lstat(path, { bigint: true })
  return { ...owner, dev: stat.dev.toString(), ino: stat.ino.toString() } as ClaimIdentity
}
const endClaim = async (identity: ClaimIdentity | Record<string, unknown>, tick: string): Promise<void> => {
  const { version, plugin, host, pid, processNonce, generation, workspaceNonce, nonce, dev, ino } = identity
  if (typeof nonce !== 'string') return
  const path = claims.get(nonce)
  if (!path) return
  claims.delete(nonce)
  const claim = { version, plugin, host, pid, processNonce, generation, workspaceNonce, nonce, dev, ino } as ClaimIdentity
  await trace({ operation: 'claim-end', path, claim, succeeded: true }, tick)
}

promises.rename = async (from, to) => {
  const destination = String(to)
  if (pauseDeleting && basename(destination).startsWith('.kkkkkk-10086-gc-')) {
    pauseDeleting = false
    const path = join(String(from), '.gc')
    const claim = await claimAt(path)
    const gate = new Promise<void>(resolve => { resumeClaim = resolve })
    await send({ type: 'paused', value: { path, claim } })
    await gate
  }
  if (faults.has('metadata') && basename(destination) === '.kkk-cache.json') await fail(destination, 'metadata')
  const completion = basename(dirname(destination)) === 'done' &&
    destination.replaceAll('\\', '/').includes('/.kkkkkk-10086-control/')
    ? await readJson(String(from))
    : undefined
  // 结束时间取成功发布前，避免 IPC 调度把相邻持有区间误记成重叠。
  const publishingAt = process.hrtime.bigint().toString()
  await actual.rename(from, to)
  const publishedAt = process.hrtime.bigint().toString()
  if (basename(destination) === '.kkk-cache.json') await trace({ operation: 'metadata', path: destination, succeeded: true }, publishedAt)
  if (completion?.action === 'unlock' && completion.lockPath === '.gc') {
    await endClaim(completion, publishingAt)
  }
  if (basename(destination) === 'owner.json' && basename(dirname(destination)) === '.gc') {
    const path = dirname(destination)
    const claim = await claimAt(path)
    claims.set(claim.nonce, path)
    await trace({ operation: 'claim', path, claim, succeeded: true }, publishedAt)
    if (pauseClaim) {
      pauseClaim = false
      const gate = new Promise<void>(resolve => { resumeClaim = resolve })
      await send({ type: 'paused', value: { path, claim } })
      await gate
    }
  }
}
promises.unlink = async pathLike => {
  const path = String(pathLike)
  const normalized = path.replaceAll('\\', '/')
  if (faults.has('lease-unlink') && normalized.includes('/.leases/')) await fail(path, 'lease-unlink')
  if (await controlled(path)) {
    if (faults.has('control-done') && normalized.includes('/done/') && path.endsWith('.json')) await fail(path, 'control-done')
    if (faults.has('control-temporary') && basename(path).startsWith('.meta-')) await fail(path, 'control-temporary')
  }
  let bytes = 0
  let claim: ClaimIdentity | undefined
  try { bytes = (await actual.lstat(path)).size } catch {}
  const payload = basename(path) === 'payload.bin'
  const claimOwner = basename(path) === 'owner.json' && basename(dirname(path)) === '.gc'
  if (payload || claimOwner) {
    try { claim = await claimAt(payload ? join(dirname(path), '.gc') : dirname(path)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const claimPid = claim?.pid
  if (payload) await trace({ operation: 'unlink-start', path, claim, claimPid })
  const removingAt = process.hrtime.bigint().toString()
  try {
    await actual.unlink(path)
    await trace({ operation: 'unlink', path, bytes, claim, claimPid, succeeded: true })
    if (claimOwner && claim) await endClaim(claim, removingAt)
  } catch (error) {
    await trace({ operation: 'unlink', path, bytes: 0, claim, claimPid, succeeded: false })
    throw error
  }
}
promises.rmdir = async (...args: Parameters<typeof promises.rmdir>) => {
  const path = String(args[0])
  if (await controlled(path)) {
    if (faults.has('control-directory') && basename(path) === 'done') await fail(path, 'control-directory')
    if (faults.has('control-final') && [...workspaces.values()].some(item => item.control === path)) await fail(path, 'control-final')
  }
  try {
    await actual.rmdir(...args)
    await trace({ operation: 'rmdir', path, succeeded: true })
  } catch (error) {
    await trace({ operation: 'rmdir', path, succeeded: false })
    throw error
  }
}
syncBuiltinESMExports()

const { CacheManager: Manager, createCacheLifecycle } = await import('@/module/utils/cache/workspace')
const manager = new Manager({
  htmlRoot: join(root, 'html'),
  mediaRoot: join(root, 'media'),
  lifecycle: createCacheLifecycle(),
  generation: 0,
  now: () => now,
  policy
})

const shutdown = async (): Promise<void> => {
  if (stopping) return
  stopping = true
  resumeClaim?.()
  for (const reader of readers.values()) {
    try { await reader.handle.close() } finally { await reader.release() }
  }
  readers.clear()
  await manager.close()
}

const execute = async (command: Command): Promise<unknown> => {
  if (command.now !== undefined) now = command.now
  switch (command.action) {
    case 'create': {
      if (!command.name || workspaces.has(command.name)) throw new Error('工作区名字缺失或重复')
      const workspace = await manager.createWorkspace(command.kind ?? 'media')
      const file = join(workspace.path, 'payload.bin')
      await promises.writeFile(file, '真实进程 payload')
      const metadata = await readJson(join(workspace.path, '.kkk-cache.json'))
      const control = join(dirname(workspace.path), '.kkkkkk-10086-control', String(metadata.workspaceNonce))
      const owner = await readJson(join(control, 'owner.json'))
      const tomb = join(dirname(workspace.path), String(owner.tombName))
      const item = { workspace, control, tomb, file }
      workspaces.set(command.name, item)
      return { path: workspace.path, file, control, tomb }
    }
    case 'release': {
      const item = workspaces.get(command.name ?? '')
      if (!item) throw new Error('工作区不存在')
      await item.workspace.release(command.retainMs)
      return { released: true }
    }
    case 'retain': {
      if (!command.name || !command.file || readers.has(command.name)) throw new Error('读者参数不完整或重复')
      const file = safePath(command.file)
      let opened = false
      let handle: FileHandle | undefined
      let release: (() => Promise<void>) | undefined
      try {
        release = await manager.retainFile(file)
        handle = await promises.open(file, 'r')
        opened = true
        readers.set(command.name, { handle, release })
        const content = await handle.readFile('utf8')
        return { retained: true, opened, content }
      } catch (error) {
        try { await handle?.close() } finally { await release?.() }
        readers.delete(command.name)
        return { retained: false, opened, code: (error as NodeJS.ErrnoException).code, message: String(error) }
      }
    }
    case 'read': {
      const reader = readers.get(command.name ?? '')
      if (!reader) throw new Error('读者不存在')
      const buffer = Buffer.alloc(128)
      const result = await reader.handle.read(buffer, 0, buffer.length, 0)
      return { content: buffer.subarray(0, result.bytesRead).toString('utf8') }
    }
    case 'reader-release': {
      const reader = readers.get(command.name ?? '')
      if (!reader) throw new Error('读者不存在')
      try { await reader.handle.close() } finally { await reader.release() }
      readers.delete(command.name ?? '')
      return { released: true }
    }
    case 'sweep':
      return manager.sweep()
    case 'faults':
      faults = new Set(command.faults)
      return { faults: [...faults] }
    case 'seed-control': {
      const item = workspaces.get(command.name ?? '')
      if (!item) throw new Error('工作区不存在')
      await promises.mkdir(join(item.control, 'done'), { recursive: true })
      const records = await promises.readdir(join(item.control, 'done'))
      let releaseProof: string | undefined
      let releaseProofName: string | undefined
      for (const name of records) {
        if (!name.endsWith('.json')) continue
        const path = join(item.control, 'done', name)
        if ((await readJson(path)).action === 'release') {
          releaseProof = await actual.readFile(path, 'utf8')
          releaseProofName = name
        }
      }
      if (command.stage === 'done' && !releaseProof) throw new Error('缺少真实 release 完成凭据')
      const injected = join(item.control, 'done', releaseProofName ?? `${randomUUID()}.json`)
      const temporary = join(item.control, `.meta-${randomUUID()}`)
      let seeded = false
      const previous = promises.rmdir.bind(promises)
      promises.rmdir = async (...args: Parameters<typeof promises.rmdir>) => {
        await previous(...args)
        if (!seeded && String(args[0]) === item.tomb) {
          seeded = true
          await promises.mkdir(join(item.control, 'done'), { recursive: true })
          if (command.stage === 'done') await promises.writeFile(injected, releaseProof!)
          if (command.stage === 'temporary') await promises.writeFile(temporary, '{')
        }
      }
      syncBuiltinESMExports()
      return { injected, temporary }
    }
    case 'pause-claim':
      pauseClaim = true
      return { armed: true }
    case 'pause-deleting':
      pauseDeleting = true
      return { armed: true }
    case 'resume':
      resumeClaim?.()
      resumeClaim = undefined
      return { resumed: true }
    case 'close':
      await manager.close()
      return { closed: true }
    case 'exit':
      await shutdown()
      return { exiting: true }
  }
}

process.on('message', (message: Command) => {
  const run = async (): Promise<void> => {
    try {
      const value = await execute(message)
      await send({ id: message.id, type: 'result', value })
      if (message.action === 'exit') {
        await send({ type: 'exit' })
        process.disconnect()
      }
    } catch (error) {
      await send({ id: message.id, type: 'error', error: { message: String(error), code: (error as NodeJS.ErrnoException).code } })
    }
  }
  if (message.action === 'resume') run()
  else queue = queue.then(run)
})
process.once('disconnect', () => { shutdown().catch(() => { process.exitCode = 1 }) })
await send({ type: 'ready' })
