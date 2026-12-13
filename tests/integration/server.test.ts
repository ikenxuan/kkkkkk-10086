import { spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import { createRequire } from 'node:module'
import type { FileHandle } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import fs, { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server } from 'node:http'
import { join, resolve } from 'node:path'
import Common from '../../src/module/utils/host/Common'
import { CacheManager, createCacheLifecycle, type CacheLifecycle } from '../../src/module/utils/cache/workspace'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import express from 'express'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type Mock } from 'vitest'

// 提到 hoisted 里是为了让用例能直接改 cookie；绝不能 importOriginal 加载真 Config，initCfg 会静默改写用户的 config/config/*.yaml
const configMock = vi.hoisted(() => ({
  amagi: { cookies: {} as Record<string, string | undefined> },
  cookies: {},
  app: { APIServerAuthKey: 'test-auth-key' } as Record<string, unknown>,
  modify: vi.fn<typeof import('@/module/utils/config/Config').default.modify>(() => true)
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: configMock
}))

const previewRoot = await vi.hoisted(async () => {
  const [nodeFs, nodePath, nodeOs] = await Promise.all([import('node:fs'), import('node:path'), import('node:os')])
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'kkk-server-preview-'))
})

vi.mock('../../src/dir', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/dir')>(),
  TempPath: previewRoot
}))
vi.mock('../../src/module/utils/Network/index', () => ({ Networks: class NetworksMock {} }))

const routeFactories = {
  createBilibiliRoutes: () => express.Router(),
  createDouyinRoutes: () => express.Router(),
  createKuaishouRoutes: () => express.Router(),
  createXiaohongshuRoutes: () => express.Router()
}

// 路由把建造时收到的 cookie 回显出来，用例才能证明请求真落到了按当前 cookie 建的那份 Router 上
const createEchoRoutes = (cookie?: string | null) => express.Router().get('/ping', (_req, res) => {
  res.json({ cookie: cookie ?? null })
})

const createCountingRoutes = () => ({
  createBilibiliRoutes: vi.fn(createEchoRoutes),
  createDouyinRoutes: vi.fn(createEchoRoutes),
  createKuaishouRoutes: vi.fn(createEchoRoutes),
  createXiaohongshuRoutes: vi.fn(createEchoRoutes)
})

let serverModule: typeof import('../../src/module/server/index')
const temporaryDirectories: string[] = []

/** `/api` 与 `/amagi/api` 都挂了鉴权守卫，取数路由的用例一律要带上密钥 */
const authHeaders = { Authorization: `Bearer ${String(configMock.app.APIServerAuthKey)}` }

const closeServer = async (server: Server): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  })
}

const createVideoApp = async () => (await createTokenPreviewApp()).app

let PREVIEW_TOKEN = ''

/** 按令牌登记了一份预览的服务，依赖形状同 `Common` 那三个方法 */
const createTokenPreviewApp = async () => {
  await mkdir(Common.tempDri.video, { recursive: true })
  const directory = await mkdtemp(join(Common.tempDri.video, 'server-'))
  temporaryDirectories.push(directory)
  const videoPath = join(directory, 'tmp_1700000000000.mp4')
  await writeFile(videoPath, Buffer.from('0123456789'))
  const preview = Common.registerVideoPreview(videoPath, false)
  if (!preview) throw new Error('预览登记失败')
  PREVIEW_TOKEN = preview.token

  const validateVideoRequest = vi.fn((token: string) => Common.validateVideoRequest(token))
  const app = serverModule.createPluginServer({
    amagiRoutes: routeFactories,
    validateVideoRequest
  })
  return { app, videoPath, validateVideoRequest }
}

const mockPreviewStream = (create: () => Readable) => {
  const open = fs.promises.open
  return vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode)
    vi.spyOn(handle, 'createReadStream').mockImplementation(() => {
      const stream = create()
      stream._destroy = (error, done) => { handle.close().then(() => done(error), closeError => done(closeError)) }
      return stream as fs.ReadStream
    })
    return handle
  })
}

const deferred = () => {
  let resolve = (): void => {}
  const promise = new Promise<void>(_resolve => { resolve = _resolve })
  return { promise, resolve }
}

const createManagedPreview = async (lifecycle: CacheLifecycle = createCacheLifecycle(), generation = 1) => {
  const root = await mkdtemp(join(tmpdir(), 'kkk-d05-managed-'))
  temporaryDirectories.push(root)
  const clock = { now: Date.now() }
  const manager = new CacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media'), lifecycle, generation, now: () => clock.now })
  const workspace = await manager.createWorkspace('media')
  await mkdir(join(workspace.path, 'video'))
  const file = join(workspace.path, 'video', 'video.mp4')
  await writeFile(file, '0123456789')
  const preview = Common.registerVideoPreview(file, true, undefined, manager)
  if (!preview) throw new Error('受管预览登记失败')
  const identity = manager.getMediaWorkspaceIdentity(file)
  if (!identity) throw new Error('工作区身份缺失')
  const control = join(root, 'media', '.kkkkkk-10086-control', identity.nonce)
  const consumers = () => [...lifecycle.responsibilities.values()].filter((record): record is Extract<typeof record, { type: 'release' | 'allocation' }> => record.type === 'release' && record.workspace.owner.workspaceNonce === identity.nonce)
  return { root, clock, lifecycle, manager, workspace, file, preview, control, consumers }
}

const startSweepWorker = async (root: string) => {
  const require = createRequire(import.meta.url)
  const loader = createRequire(require.resolve('vitest/package.json')).resolve('tsx')
  const core = pathToFileURL(resolve('src/module/utils/cache/workspace.ts')).href
  const child = spawn(process.execPath, ['--import', pathToFileURL(loader).href, '--input-type=module', '--eval', `
    import { CacheManager, createCacheLifecycle } from ${JSON.stringify(core)};
    let now = Date.now();
    const manager = new CacheManager({ htmlRoot: ${JSON.stringify(join(root, 'html'))}, mediaRoot: ${JSON.stringify(join(root, 'media'))}, lifecycle: createCacheLifecycle(), generation: 0, now: () => now });
    process.on('message', async message => {
      if (message.action === 'exit') { await manager.close(); process.disconnect(); return; }
      now = message.now;
      process.send({ result: await manager.sweep() });
    });
    process.send({ ready: true });
  `], { cwd: resolve('.'), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4096) })
  const closed = new Promise<void>(resolve => { child.once('close', () => resolve()) })
  await Promise.race([once(child, 'message'), closed.then(() => { throw new Error(`sweep 子进程启动失败：${stderr}`) })])
  return {
    sweep: async (now: number): Promise<void> => {
      const result = once(child, 'message')
      child.send({ action: 'sweep', now })
      await result
    },
    stop: async (): Promise<void> => {
      if (child.connected) child.send({ action: 'exit' })
      await closed
      expect(stderr).toBe('')
      expect(child.exitCode).toBe(0)
    }
  }
}

const proofPath = (control: string, id: string) => join(control, 'done', `${id}.json`)

const expectReleaseMerged = (workspace: string, leaseId: string, endedAt: number) => {
  expect(leaseId).not.toBe('')
  expect(fs.existsSync(join(workspace, '.leases', `${leaseId}.json`))).toBe(false)
  // 正常 release 会把 done 合入元数据，再删 lease 和 done；关闭老代则留下 done 由新代续清
  expect(JSON.parse(fs.readFileSync(join(workspace, '.kkk-cache.json'), 'utf8'))).toMatchObject({ lastEndedAt: endedAt, expiresAt: endedAt + 600_000 })
}

const holdReadStreams = (file: string) => {
  const handles: FileHandle[] = []
  const entries: Array<{ handle: FileHandle, stream: fs.ReadStream, read: ReturnType<typeof deferred>, close: ReturnType<typeof deferred>, closing: ReturnType<typeof deferred>, closed: ReturnType<typeof deferred>, range: boolean }> = []
  const open = fs.promises.open
  const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (path, flags, mode) => {
    const handle = await open(path, flags, mode)
    if (resolve(String(path)) !== resolve(file)) return handle
    handles.push(handle)
    const create = handle.createReadStream.bind(handle)
    vi.spyOn(handle, 'createReadStream').mockImplementation(options => {
      const range = options?.start !== undefined
      const stream = create({ ...options, highWaterMark: 1 })
      const entry = { handle, stream, read: deferred(), close: deferred(), closing: deferred(), closed: deferred(), range }
      const read = stream._read.bind(stream)
      let reads = 0
      stream._read = size => {
        if (range && reads++ === 0) read(size)
        else entry.read.promise.then(() => { if (!stream.destroyed) read(size) })
      }
      const destroy = stream._destroy.bind(stream)
      stream._destroy = (error, callback) => {
        entry.closing.resolve()
        entry.close.promise.then(() => destroy(error, callback))
      }
      stream.once('close', entry.closed.resolve)
      entries.push(entry)
      return stream
    })
    return handle
  })
  return { entries, handles, spy, unblock: () => { for (const entry of entries) { entry.read.resolve(); entry.close.resolve() } } }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(async directory => {
    await rm(directory, { recursive: true, force: true })
  }))
  expect(configMock.modify).not.toHaveBeenCalled()
})

beforeAll(async () => {
  serverModule = await import('../../src/module/server/index')
})

afterAll(async () => {
  await rm(previewRoot, { recursive: true, force: true })
})

describe('D05 受管 HTTP 预览', () => {
  it('D05 HT01 边界与淘汰：受管文件只能在已认领工作区的 video 内登记', async () => {
    const item = await createManagedPreview()
    try {
      expect(Common.registerVideoPreview(item.file, false)).toBeUndefined()
      const unowned = join(item.root, 'media', 'media-unowned', 'video', 'video.mp4')
      await mkdir(join(item.root, 'media', 'media-unowned', 'video'), { recursive: true })
      await writeFile(unowned, '0123456789')
      expect(Common.registerVideoPreview(unowned, false, undefined, item.manager)).toBeUndefined()
      await mkdir(join(item.workspace.path, 'images'))
      const image = join(item.workspace.path, 'images', 'video.mp4')
      await writeFile(image, '0123456789')
      expect(item.manager.getMediaWorkspaceIdentity(image)).toBeDefined()
      expect(Common.registerVideoPreview(image, false, undefined, item.manager)).toBeUndefined()
    } finally {
      await item.workspace.release()
      await item.manager.close()
    }
  })

  it('D05 HT02 普通错误：登记 nonce 错误时 HTTP 拒绝且不打开文件', async () => {
    const item = await createManagedPreview()
    const identity = item.manager.getMediaWorkspaceIdentity(item.file)
    if (!identity) throw new Error('工作区身份缺失')
    const identitySpy = vi.spyOn(item.manager, 'getMediaWorkspaceIdentity').mockReturnValueOnce({ ...identity, nonce: crypto.randomUUID() })
    const preview = Common.registerVideoPreview(item.file, true, undefined, item.manager)
    identitySpy.mockRestore()
    if (!preview) throw new Error('预览登记失败')
    const openSpy = vi.spyOn(fs.promises, 'open')
    const server = serverModule.createPluginServer({ amagiRoutes: routeFactories, previewCacheManager: item.manager }).listen(0)
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${preview.token}`)
      expect(response.status).toBe(404)
      expect(await response.text()).toContain('视频文件不存在或文件名非法')
      expect(openSpy.mock.calls.filter(([file]) => resolve(String(file)) === resolve(item.file))).toHaveLength(0)
      expect(item.consumers()).toHaveLength(1)
      expect(fs.readFileSync(item.file, 'utf8')).toBe('0123456789')
    } finally {
      openSpy.mockRestore()
      await closeServer(server)
      await item.workspace.release()
      await item.manager.close()
    }
  })

  it.each(['missing', 'identity', 'stat', 'range', 'create', 'create-range'] as const)('D05 HT02 普通错误：%s 后关闭句柄并归还真实租约一次', async failure => {
    const item = await createManagedPreview()
    const retain = item.manager.retainFile.bind(item.manager)
    let leaseId = ''
    let releases = 0
    const retainSpy = vi.spyOn(item.manager, 'retainFile').mockImplementation(async (file, nonce) => {
      const before = new Set(item.consumers().map(record => record.id))
      const release = await retain(file, nonce)
      const record = item.consumers().find(record => !before.has(record.id))
      if (!record) throw new Error('真实消费者租约缺失')
      leaseId = record.id
      expect(fs.existsSync(join(item.workspace.path, '.leases', `${leaseId}.json`))).toBe(true)
      if (failure === 'missing') await rm(item.file)
      if (failure === 'identity') {
        await writeFile(item.file, 'abcdefghij')
        fs.utimesSync(item.file, 1_700_000_000, 1_700_000_001)
      }
      return async () => { releases++; await release() }
    })
    const handles: FileHandle[] = []
    const open = fs.promises.open
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode)
      if (resolve(String(file)) === resolve(item.file)) {
        handles.push(handle)
        if (failure === 'stat') vi.spyOn(handle, 'stat').mockRejectedValue(new Error('EIO'))
        if (failure === 'create' || failure === 'create-range') vi.spyOn(handle, 'createReadStream').mockImplementation(() => { throw new Error('EIO') })
      }
      return handle
    })
    const server = serverModule.createPluginServer({ amagiRoutes: routeFactories, previewCacheManager: item.manager }).listen(0)
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${item.preview.token}`, failure === 'range' || failure === 'create-range' ? { headers: { Range: failure === 'range' ? 'bytes=9-12' : 'bytes=2-5' } } : undefined)
      expect(response.status).toBe(failure === 'range' ? 416 : 404)
      expect(await response.text()).toContain(failure === 'range' ? '请求范围不满足' : '视频文件不存在或文件名非法')
      await vi.waitFor(() => expectReleaseMerged(item.workspace.path, leaseId, item.clock.now))
      expect(releases).toBe(1)
      expect(handles).toHaveLength(failure === 'missing' ? 0 : 1)
      for (const handle of handles) expect(handle.fd).toBe(-1)
    } finally {
      openSpy.mockRestore()
      retainSpy.mockRestore()
      await closeServer(server)
      await item.workspace.release()
      await item.manager.close()
    }
  })

  it('D05 HT02 普通错误：租约 pending 时客户端断开，结算后不开源流', async () => {
    const item = await createManagedPreview()
    const admitted = deferred()
    const allow = deferred()
    const retain = item.manager.retainFile.bind(item.manager)
    let leaseId = ''
    let releases = 0
    const retainSpy = vi.spyOn(item.manager, 'retainFile').mockImplementation(async (file, nonce) => {
      const before = new Set(item.consumers().map(record => record.id))
      const release = await retain(file, nonce)
      const record = item.consumers().find(record => !before.has(record.id))
      if (!record) throw new Error('真实消费者租约缺失')
      leaseId = record.id
      admitted.resolve()
      await allow.promise
      return async () => { releases++; await release() }
    })
    const held = holdReadStreams(item.file)
    const server = serverModule.createPluginServer({ amagiRoutes: routeFactories, previewCacheManager: item.manager }).listen(0)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
    const req = request(`http://127.0.0.1:${address.port}/kkk/v1/stream/${item.preview.token}`)
    req.on('error', () => {})
    const closed = new Promise<void>(resolve => req.once('close', () => resolve()))
    const response = vi.fn()
    req.on('response', response)
    req.end()
    try {
      await admitted.promise
      expect(fs.existsSync(proofPath(item.control, leaseId))).toBe(false)
      req.destroy()
      await closed
      allow.resolve()
      await vi.waitFor(() => expect(releases).toBe(1))
      expect(held.entries).toHaveLength(0)
      expect(response).not.toHaveBeenCalled()
      await vi.waitFor(() => expectReleaseMerged(item.workspace.path, leaseId, item.clock.now))
      for (const handle of held.handles) expect(handle.fd).toBe(-1)
    } finally {
      allow.resolve()
      req.destroy()
      held.unblock()
      await vi.waitFor(() => expect(releases).toBe(1))
      held.spy.mockRestore()
      retainSpy.mockRestore()
      await closeServer(server)
      await item.workspace.release()
      await item.manager.close()
    }
  })

  it('D05 HT02 两条读流：全量与 Range 各持真实租约，fd close 后才结束且按 TTL 跨进程回收', async () => {
    const item = await createManagedPreview()
    const held = holdReadStreams(item.file)
    const worker = await startSweepWorker(item.root)
    const server = serverModule.createPluginServer({ amagiRoutes: routeFactories, previewCacheManager: item.manager }).listen(0)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
    const origin = `http://127.0.0.1:${address.port}`
    const full = fetch(`${origin}/kkk/v1/stream/${item.preview.token}`).then(async response => ({ status: response.status, body: await response.text() }))
    const rangeData = deferred()
    const rangeRequest = request(`${origin}/kkk/v1/stream/${item.preview.token}`, { headers: { Range: 'bytes=2-9' } }, response => {
      expect(response.statusCode).toBe(206)
      expect(response.headers['content-range']).toBe('bytes 2-9/10')
      response.once('data', chunk => { expect(String(chunk)).toBe('2'); rangeData.resolve() })
      response.on('error', () => {})
    })
    rangeRequest.on('error', () => {})
    try {
      await vi.waitFor(() => expect(held.entries).toHaveLength(1))
      rangeRequest.end()
      await rangeData.promise
      await vi.waitFor(() => expect(held.entries).toHaveLength(2))
      const fullEntry = held.entries.find(entry => !entry.range)
      const rangeEntry = held.entries.find(entry => entry.range)
      if (!fullEntry || !rangeEntry) throw new Error('两条真实源流缺失')
      const records = item.consumers().filter(record => record.id !== item.consumers()[0]?.id)
      expect(records).toHaveLength(2)
      for (const record of records) {
        expect(record.state).toBe('active')
        expect(fs.existsSync(join(item.workspace.path, '.leases', `${record.id}.json`))).toBe(true)
        expect(fs.existsSync(proofPath(item.control, record.id))).toBe(false)
      }
      await item.workspace.release()
      item.clock.now += 1_200_001
      const wall = vi.spyOn(Date, 'now').mockReturnValue(item.clock.now)
      try {
        expect(item.clock.now).toBeGreaterThan(item.preview.expireAt ?? 0)
        expect(Common.validateVideoRequest(item.preview.token, item.manager)).toBe(resolve(item.file))
        expect(Common.registerVideoPreview(item.file, true, undefined, item.manager)?.token).toBe(item.preview.token)
      } finally {
        wall.mockRestore()
      }
      await worker.sweep(item.clock.now)
      expect(fs.existsSync(item.file)).toBe(true)
      expect(fs.existsSync(join(item.control, 'owner.json'))).toBe(true)
      fullEntry.close.resolve()
      fullEntry.read.resolve()
      expect(await full).toEqual({ status: 200, body: '0123456789' })
      await fullEntry.closed.promise
      await vi.waitFor(() => expect(item.consumers().filter(record => record.state === 'active')).toHaveLength(1))
      const remaining = item.consumers().find(record => record.state === 'active')
      if (!remaining) throw new Error('Range 消费者租约缺失')
      const released = records.find(record => record.id !== remaining.id)
      if (!released) throw new Error('全量消费者租约缺失')
      await vi.waitFor(() => {
        expectReleaseMerged(item.workspace.path, released.id, item.clock.now)
        expect(item.lifecycle.control).toBeUndefined()
      })
      rangeRequest.destroy()
      await rangeEntry.closing.promise
      expect(rangeEntry.handle.fd).not.toBe(-1)
      expect(fs.existsSync(proofPath(item.control, remaining.id))).toBe(false)
      await worker.sweep(item.clock.now)
      expect(fs.existsSync(item.file)).toBe(true)
      expect(fs.existsSync(join(item.control, 'owner.json'))).toBe(true)
      expect(fs.existsSync(join(item.workspace.path, '.leases', `${remaining.id}.json`))).toBe(true)
      rangeEntry.close.resolve()
      await rangeEntry.closed.promise
      await vi.waitFor(() => expectReleaseMerged(item.workspace.path, remaining.id, item.clock.now))
      expect(rangeEntry.handle.fd).toBe(-1)
      expect(remaining).toMatchObject({ state: 'ended', endedAt: item.clock.now, retainMs: 600_000 })
      item.clock.now += 599_999
      await worker.sweep(item.clock.now)
      expect(fs.existsSync(item.file)).toBe(true)
      item.clock.now++
      for (let round = 0; round < 80 && fs.existsSync(item.workspace.path); round++) await worker.sweep(item.clock.now)
      expect(fs.existsSync(item.workspace.path)).toBe(false)
      for (let round = 0; round < 80 && fs.existsSync(item.control); round++) await worker.sweep(item.clock.now)
      expect(fs.existsSync(item.control)).toBe(false)
    } finally {
      rangeRequest.destroy()
      server.closeAllConnections()
      held.unblock()
      await Promise.allSettled([full, ...held.entries.map(entry => entry.closed.promise)])
      held.spy.mockRestore()
      await closeServer(server)
      await item.workspace.release()
      await item.manager.close()
      await worker.stop()
    }
  })

  it.each([false, true])('D05 HT02 两条读流：Range=%s 读错先于 close 时仍保留租约', async range => {
    const item = await createManagedPreview()
    const held = holdReadStreams(item.file)
    const server = serverModule.createPluginServer({ amagiRoutes: routeFactories, previewCacheManager: item.manager }).listen(0)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
    const req = request(`http://127.0.0.1:${address.port}/kkk/v1/stream/${item.preview.token}`, range ? { headers: { Range: 'bytes=2-5' } } : {}, response => {
      response.resume()
      response.on('error', () => {})
    })
    req.on('error', () => {})
    req.end()
    try {
      await vi.waitFor(() => expect(held.entries).toHaveLength(1))
      const entry = held.entries[0]
      const record = item.consumers().find(record => record.id !== item.consumers()[0]?.id)
      if (!entry || !record) throw new Error('真实源流或租约缺失')
      entry.stream.emit('error', new Error('EIO: i/o error'))
      await entry.closing.promise
      expect(entry.handle.fd).not.toBe(-1)
      expect(record.state).toBe('active')
      expect(fs.existsSync(proofPath(item.control, record.id))).toBe(false)
      entry.close.resolve()
      await entry.closed.promise
      await vi.waitFor(() => expectReleaseMerged(item.workspace.path, record.id, item.clock.now))
      expect(record).toMatchObject({ state: 'ended', endedAt: item.clock.now })
    } finally {
      req.destroy()
      server.closeAllConnections()
      held.unblock()
      await Promise.all(held.entries.map(entry => entry.closed.promise))
      held.spy.mockRestore()
      await closeServer(server)
      await item.workspace.release()
      await item.manager.close()
    }
  })

  it('D05 HT02 两条读流：Range 正常耗尽返回精确区间并关闭 fd', async () => {
    const item = await createManagedPreview()
    let leaseId = ''
    const retain = item.manager.retainFile.bind(item.manager)
    const retainSpy = vi.spyOn(item.manager, 'retainFile').mockImplementation(async (file, nonce) => {
      const before = new Set(item.consumers().map(record => record.id))
      const release = await retain(file, nonce)
      leaseId = item.consumers().find(record => !before.has(record.id))?.id ?? ''
      return release
    })
    const handles: FileHandle[] = []
    const open = fs.promises.open
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode)
      if (resolve(String(file)) === resolve(item.file)) handles.push(handle)
      return handle
    })
    const server = serverModule.createPluginServer({ amagiRoutes: routeFactories, previewCacheManager: item.manager }).listen(0)
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${item.preview.token}`, { headers: { Range: 'bytes=2-5' } })
      expect(response.status).toBe(206)
      expect(response.headers.get('content-range')).toBe('bytes 2-5/10')
      expect(response.headers.get('content-length')).toBe('4')
      expect(await response.text()).toBe('2345')
      await vi.waitFor(() => expectReleaseMerged(item.workspace.path, leaseId, item.clock.now))
      expect(handles).toHaveLength(1)
      expect(handles[0]?.fd).toBe(-1)
    } finally {
      spy.mockRestore()
      retainSpy.mockRestore()
      await closeServer(server)
      await item.workspace.release()
      await item.manager.close()
    }
  })
  it('D05 HT02 淘汰与换代：清表与服务停止不提前撤销老流，新代接续结束责任', async () => {
    const item = await createManagedPreview()
    const held = holdReadStreams(item.file)
    const oldServer = serverModule.startPluginServer({ amagiRoutes: routeFactories, previewCacheManager: item.manager, port: 0 })
    const address = oldServer.address()
    if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
    const oldRead = fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${item.preview.token}`).then(response => response.text()).catch(() => undefined)
    let nextManager: CacheManager | undefined
    let nextRead: Promise<string> | undefined
    const nextReleased = deferred()
    let restoreRetain: (() => void) | undefined
    try {
      await vi.waitFor(() => expect(held.entries).toHaveLength(1))
      const oldEntry = held.entries[0]
      const oldRecord = item.consumers().find(record => record.id !== item.consumers()[0]?.id)
      if (!oldEntry || !oldRecord) throw new Error('老代源流或租约缺失')
      await item.workspace.release()
      await mkdir(Common.tempDri.video, { recursive: true })
      const fillers = await mkdtemp(join(Common.tempDri.video, 'd05-fill-'))
      temporaryDirectories.push(fillers)
      for (let n = 0; n < 256; n++) {
        const file = join(fillers, `${n}.mp4`)
        fs.writeFileSync(file, 'x')
        expect(Common.registerVideoPreview(file, false)).toBeDefined()
      }
      expect(Common.videoPreviews.size).toBe(256)
      expect(Common.getVideoPreview(item.preview.token)).toBeUndefined()
      expect(oldRecord.state).toBe('active')
      expect(fs.existsSync(item.file)).toBe(true)
      expect(fs.existsSync(join(item.workspace.path, '.leases', `${oldRecord.id}.json`))).toBe(true)
      const { getRuntime } = await import('../../src/module/hot-reload/runtime')
      const disposer = getRuntime().disposers.get('videoPreviews')
      if (!disposer) throw new Error('预览登记 disposer 缺失')
      await disposer.dispose()
      expect(Common.videoPreviews.size).toBe(0)
      expect(Common.validateVideoRequest(item.preview.token, item.manager)).toBeNull()
      expect(oldEntry.handle.fd).not.toBe(-1)
      await serverModule.stopPluginServer()
      await oldEntry.closing.promise
      expect(oldRecord.state).toBe('active')
      expect(fs.existsSync(proofPath(item.control, oldRecord.id))).toBe(false)
      await item.manager.close()
      nextManager = new CacheManager({ htmlRoot: join(item.root, 'html'), mediaRoot: join(item.root, 'media'), lifecycle: item.lifecycle, generation: 2, now: () => item.clock.now })
      const retain = nextManager.retainFile.bind(nextManager)
      restoreRetain = vi.spyOn(nextManager, 'retainFile').mockImplementation(async (file, nonce) => {
        const release = await retain(file, nonce)
        return () => release().finally(nextReleased.resolve)
      }).mockRestore
      const nextPreview = Common.registerVideoPreview(item.file, true, undefined, nextManager)
      if (!nextPreview) throw new Error('新代预览登记失败')
      const nextServer = serverModule.startPluginServer({ amagiRoutes: routeFactories, previewCacheManager: nextManager, port: 0 })
      const nextAddress = nextServer.address()
      if (!nextAddress || typeof nextAddress === 'string') throw new Error('server did not bind a TCP port')
      nextRead = fetch(`http://127.0.0.1:${nextAddress.port}/kkk/v1/stream/${nextPreview.token}`).then(response => response.text())
      await vi.waitFor(() => expect(held.entries).toHaveLength(2))
      const nextEntry = held.entries[1]
      if (!nextEntry) throw new Error('新代源流缺失')
      expect(item.consumers().some(record => record.state === 'active' && record.lease.generation === 2)).toBe(true)
      nextEntry.close.resolve()
      nextEntry.read.resolve()
      expect(await nextRead).toBe('0123456789')
      await nextReleased.promise
      expect(oldRecord.state).toBe('active')
      expect(oldEntry.handle.fd).not.toBe(-1)
      oldEntry.close.resolve()
      await oldEntry.closed.promise
      await vi.waitFor(() => expect(fs.existsSync(proofPath(item.control, oldRecord.id))).toBe(true))
      expect(JSON.parse(fs.readFileSync(proofPath(item.control, oldRecord.id), 'utf8'))).toMatchObject({ action: 'release', generation: 1, leaseNonce: oldRecord.id })
      for (let round = 0; round < 80 && fs.existsSync(proofPath(item.control, oldRecord.id)); round++) await nextManager.sweep()
      expect(fs.existsSync(proofPath(item.control, oldRecord.id))).toBe(false)
      expect(fs.existsSync(join(item.workspace.path, '.leases', `${oldRecord.id}.json`))).toBe(false)
      expect(fs.existsSync(item.file)).toBe(true)
    } finally {
      await serverModule.stopPluginServer()
      held.unblock()
      await Promise.allSettled([oldRead, ...(nextRead ? [nextRead] : []), ...held.entries.map(entry => entry.closed.promise)])
      held.spy.mockRestore()
      restoreRetain?.()
      await item.workspace.release()
      await item.manager.close()
      await nextManager?.close()
    }
  })

  it('D05 HT02 普通错误：错误 nonce 与未认领路径不能取得空租约', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kkk-d05-nonce-'))
    temporaryDirectories.push(root)
    const manager = new CacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media'), lifecycle: createCacheLifecycle(), generation: 1 })
    try {
      const workspace = await manager.createWorkspace('media')
      await mkdir(join(workspace.path, 'video'))
      const file = join(workspace.path, 'video', 'video.mp4')
      await writeFile(file, '0123456789')
      await expect(manager.retainFile(file, crypto.randomUUID())).rejects.toThrow('CACHE_IDENTITY')
      await expect(manager.retainFile(join(root, 'media', 'media-unowned', 'video', 'video.mp4'), crypto.randomUUID())).rejects.toThrow('CACHE_IDENTITY')
      await workspace.release()
    } finally {
      await manager.close()
    }
  })
  it('D05 HT01 同文件与替换：不同工作区同名文件不串线', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kkk-d05-'))
    temporaryDirectories.push(root)
    const manager = new CacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media'), lifecycle: createCacheLifecycle(), generation: 1 })
    try {
      const a = await manager.createWorkspace('media')
      const b = await manager.createWorkspace('media')
      const fileA = join(a.path, 'video', 'video.mp4')
      const fileB = join(b.path, 'video', 'video.mp4')
      await mkdir(join(a.path, 'video'))
      await mkdir(join(b.path, 'video'))
      await writeFile(fileA, 'abcdefghij')
      await writeFile(fileB, '0123456789')
      const previewA = Common.registerVideoPreview(fileA, false, undefined, manager)
      const previewB = Common.registerVideoPreview(fileB, false, undefined, manager)
      expect(previewA).toBeDefined()
      expect(previewB).toBeDefined()
      if (!previewA || !previewB) throw new Error('受管预览登记失败')
      expect(previewA.token).not.toBe(previewB.token)
      const app = serverModule.createPluginServer({ amagiRoutes: routeFactories, previewCacheManager: manager })
      const server = app.listen(0)
      try {
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
        const origin = `http://127.0.0.1:${address.port}`
        expect(await (await fetch(`${origin}/kkk/v1/stream/${previewA.token}`)).text()).toBe('abcdefghij')
        expect(await (await fetch(`${origin}/kkk/v1/stream/${previewB.token}`)).text()).toBe('0123456789')
        const controller = new AbortController()
        try {
          const events = await fetch(`${origin}/kkk/v1/video/${previewA.token}/events`, { signal: controller.signal })
          const reader = events.body?.getReader()
          if (!reader) throw new Error('SSE response has no body')
          const initial = new TextDecoder().decode((await reader.read()).value)
          const payload = JSON.parse(initial.replace(/^data: /, '').trim()) as Record<string, unknown>
          expect(Object.keys(payload).sort()).toEqual(['createdAt', 'filename', 'remainingMs', 'removeCache', 'removed', 'serverNow'].sort())
          expect(payload.removed).toBe(false)
          await writeFile(fileA, 'ABCDEFGHIJ')
          fs.utimesSync(fileA, 1_700_000_000, 1_700_000_001)
          expect((await fetch(`${origin}/kkk/v1/stream/${previewA.token}`)).status).toBe(404)
          expect((await fetch(`${origin}/kkk/ssr/video/${previewA.token}`)).status).toBe(404)
          const deleted = new TextDecoder().decode((await reader.read()).value)
          expect(JSON.parse(deleted.replace(/^data: /, '').trim())).toMatchObject({ filename: 'video.mp4', removed: true })
          expect((await reader.read()).done).toBe(true)
          const replacement = Common.registerVideoPreview(fileA, false, undefined, manager)
          if (!replacement) throw new Error('预览登记失败')
          expect(replacement.token).not.toBe(previewA.token)
          expect(await (await fetch(`${origin}/kkk/v1/stream/${replacement.token}`)).text()).toBe('ABCDEFGHIJ')
        } finally {
          controller.abort()
        }
      } finally {
        await closeServer(server)
      }
      await a.release()
      await b.release()
    } finally {
      await manager.close()
    }
  })
})

describe('createPluginServer', () => {
  it('creates an app without listening and serves the health route', async () => {
    const app = serverModule.createPluginServer({ amagiRoutes: routeFactories })
    const listenSpy = vi.spyOn(app, 'listen')

    expect(listenSpy).not.toHaveBeenCalled()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/health`)

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        ok: true,
        plugin: 'kkkkkk-10086',
        // 不写死版本号：这里要证明的是 health 路由把插件版本报出来了，
        // 不是某个具体版本。写死会让每次 release-please 撞版本号都挂一次。
        version: JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
      })
      expect(listenSpy).toHaveBeenCalledTimes(1)
    } finally {
      await closeServer(server)
    }
  })

  it('serves the complete registered video without a Range header', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${PREVIEW_TOKEN}`)

      expect(response.status).toBe(200)
      expect(response.headers.get('accept-ranges')).toBe('bytes')
      expect(response.headers.get('content-length')).toBe('10')
      expect(await response.text()).toBe('0123456789')
    } finally {
      await closeServer(server)
    }
  })

  it('serves an isolated registered video through byte ranges', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${PREVIEW_TOKEN}`, {
        headers: { Range: 'bytes=2-5' }
      })

      expect(response.status).toBe(206)
      expect(response.headers.get('content-range')).toBe('bytes 2-5/10')
      expect(await response.text()).toBe('2345')
    } finally {
      await closeServer(server)
    }
  })

  it('rejects a byte range that extends beyond the video', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${PREVIEW_TOKEN}`, {
        headers: { Range: 'bytes=8-12' }
      })

      expect(response.status).toBe(416)
      expect(await response.text()).toBe('请求范围不满足')
    } finally {
      await closeServer(server)
    }
  })

  it('returns 404 for an unregistered filename', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/not-registered.mp4`)

      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({
        success: false,
        code: 404,
        message: '视频文件不存在或文件名非法'
      })
    } finally {
      await closeServer(server)
    }
  })

  // 令牌还在、文件已被 uploadFile 的 10 分钟定时器删掉：这是正常时序，不该是 500
  it('令牌有效但文件已被删掉时回 404', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'kkkkkk-server-'))
    temporaryDirectories.push(directory)
    const app = serverModule.createPluginServer({
      amagiRoutes: routeFactories,
      validateVideoRequest: token => token === PREVIEW_TOKEN ? join(directory, 'removed.mp4') : null,
      getVideoPreview: () => undefined,
      markVideoPreviewRemoved: () => {}
    })
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${PREVIEW_TOKEN}`)

      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ success: false, code: 404 })
    } finally {
      await closeServer(server)
    }
  })

  it('读盘在发出任何字节前就出错时回 404 JSON，不挂起也不带 video/mp4 头', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)
    const readSpy = mockPreviewStream(() => {
      const stream = new Readable({ read () {} })
      setImmediate(() => stream.destroy(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })))
      return stream as fs.ReadStream
    })

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${PREVIEW_TOKEN}`)

      expect(response.status).toBe(404)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(await response.json()).toMatchObject({ success: false, code: 404 })
    } finally {
      readSpy.mockRestore()
      await closeServer(server)
    }
  })

  it('传到一半读盘出错时掐断连接，客户端收到中断而不是等到超时', async () => {
    const app = await createVideoApp()
    const server = app.listen(0)
    const readSpy = mockPreviewStream(() => {
      const stream = new Readable({ read () {} })
      stream.push(Buffer.from('01234'))
      setImmediate(() => stream.destroy(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })))
      return stream as fs.ReadStream
    })

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${PREVIEW_TOKEN}`)

      expect(response.status).toBe(200)
      // Content-Length 是 10、只到了 5 个字节：连接被掐断，读 body 必须报错
      await expect(response.text()).rejects.toThrow()
    } finally {
      readSpy.mockRestore()
      await closeServer(server)
    }
  })

  it('预览页用令牌拼视频流与 SSE 地址，不把磁盘文件名放进 URL', async () => {
    const { app, videoPath, validateVideoRequest } = await createTokenPreviewApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const origin = `http://127.0.0.1:${address.port}`
      const response = await fetch(`${origin}/kkk/ssr/video/${PREVIEW_TOKEN}`)
      const html = await response.text()

      expect(response.status).toBe(200)
      expect(html).not.toContain('filePath')
      expect(html).not.toContain(videoPath)
      expect(html).not.toContain(JSON.stringify(videoPath).slice(1, -1))
      expect(html).toContain('"filename":"tmp_1700000000000.mp4"')
      expect(html).toMatch(/<[^>]+ id="preview-countdown"[^>]*>不删除<\//)
      expect(html).toContain(`/kkk/v1/stream/${PREVIEW_TOKEN}`)
      expect(html).toContain(`/kkk/v1/video/${PREVIEW_TOKEN}/events`)
      expect(html).not.toContain('/kkk/v1/stream/tmp_1700000000000.mp4')

      const stream = await fetch(`${origin}/kkk/v1/stream/${PREVIEW_TOKEN}`)
      expect(stream.status).toBe(200)
      expect(await stream.text()).toBe('0123456789')
      validateVideoRequest.mockReturnValueOnce(null)
      const invalid = await fetch(`${origin}/kkk/ssr/video/${PREVIEW_TOKEN}`)
      expect(invalid.status).toBe(404)
    } finally {
      await closeServer(server)
    }
  })

  it('预览页拿文件名访问是 404', async () => {
    const { app } = await createTokenPreviewApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/ssr/video/tmp_1700000000000.mp4`)

      expect(response.status).toBe(404)
    } finally {
      await closeServer(server)
    }
  })

  it('SSE 推送不带服务器本地路径与令牌', async () => {
    const { app, videoPath } = await createTokenPreviewApp()
    const server = app.listen(0)
    const controller = new AbortController()

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const response = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/video/${PREVIEW_TOKEN}/events`, {
        signal: controller.signal
      })
      const reader = response.body?.getReader()
      if (!reader) throw new Error('SSE response has no body')
      const { value } = await reader.read()
      const chunk = new TextDecoder().decode(value)
      const payload = JSON.parse(chunk.replace(/^data: /, '').trim()) as Record<string, unknown>

      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(payload).toMatchObject({ filename: 'tmp_1700000000000.mp4', removed: false })
      expect(payload).not.toHaveProperty('filePath')
      expect(payload).not.toHaveProperty('token')
      expect(chunk).not.toContain(videoPath.replaceAll('\\', '\\\\'))
    } finally {
      controller.abort()
      await closeServer(server)
    }
  })

  it('rebuilds a platform router when its cookie changes, and again when it changes back (only the current cookie is remembered)', async () => {
    const routes = createCountingRoutes()
    const app = serverModule.createPluginServer({ amagiRoutes: routes })
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const ping = async (prefix: string) => {
        const response = await fetch(`http://127.0.0.1:${address.port}${prefix}/bilibili/ping`, {
          headers: authHeaders
        })
        return response.json()
      }

      configMock.amagi.cookies.bilibili = 'SESSDATA=first'
      expect(await ping('/api')).toEqual({ cookie: 'SESSDATA=first' })
      expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
      expect(routes.createBilibiliRoutes).toHaveBeenLastCalledWith('SESSDATA=first')

      expect(await ping('/amagi/api')).toEqual({ cookie: 'SESSDATA=first' })
      expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)

      configMock.amagi.cookies.bilibili = 'SESSDATA=second'
      expect(await ping('/api')).toEqual({ cookie: 'SESSDATA=second' })
      expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(2)
      expect(routes.createBilibiliRoutes).toHaveBeenLastCalledWith('SESSDATA=second')

      configMock.amagi.cookies.bilibili = 'SESSDATA=first'
      expect(await ping('/amagi/api')).toEqual({ cookie: 'SESSDATA=first' })
      expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(3)
      expect(routes.createBilibiliRoutes).toHaveBeenLastCalledWith('SESSDATA=first')
      expect(routes.createDouyinRoutes).not.toHaveBeenCalled()
    } finally {
      delete configMock.amagi.cookies.bilibili
      await closeServer(server)
    }
  })
})

describe('API 鉴权守卫', () => {
  /**
   * 起一个带回显路由的服务，返回取数端点与预览端点各自的状态码取法。
   *
   * 两组端点必须在同一个 app 上测：守卫是 `app.use('/api', ...)` 挂的，
   * 分开起服务就证明不了「预览页没被这个守卫波及」。
   */
  const withServer = async (
    run: (port: number, server: Server) => Promise<void>,
    app = serverModule.createPluginServer({ amagiRoutes: createCountingRoutes() })
  ): Promise<void> => {
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      await run(address.port, server)
    } finally {
      await closeServer(server)
    }
  }

  const requestBody = async (
    app: express.Express,
    path: string,
    headers: OutgoingHttpHeaders,
    body?: Iterable<Buffer>
  ) => {
    let client: ClientRequest | undefined
    let response: IncomingMessage | undefined
    let server: Server | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    let requestClosed = Promise.resolve()
    let responseClosed = Promise.resolve()
    let requestError: unknown
    let sentBytes = 0
    let receivedBytes = 0
    const responseChunks: Buffer[] = []
    const chunks = body?.[Symbol.iterator]()
    let writeBody = () => {}

    await withServer(async (port, listener) => {
      server = listener
      try {
        await new Promise<void>((resolve, reject) => {
          const outgoing = request({
            hostname: '127.0.0.1',
            port,
            path,
            method: 'POST',
            agent: false,
            headers: { Connection: 'close', ...headers }
          })
          client = outgoing
          outgoing.on('error', reject)
          requestClosed = new Promise<void>(resolve => outgoing.once('close', resolve))
          let responseEnded = false
          outgoing.once('finish', () => {
            if (responseEnded) resolve()
          })
          outgoing.once('response', incoming => {
            response = incoming
            incoming.on('error', reject)
            responseClosed = new Promise<void>(resolve => incoming.once('close', resolve))
            incoming.once('aborted', () => reject(new Error('响应体读取中断')))
            incoming.once('close', () => {
              if (!incoming.readableEnded) reject(new Error('响应体尚未读完就关闭'))
            })
            incoming.on('data', (chunk: Buffer) => {
              receivedBytes += chunk.length
              if (receivedBytes > 64 * 1024) {
                reject(new Error('测试响应体超过 64KiB'))
                return
              }
              responseChunks.push(chunk)
            })
            incoming.once('end', () => {
              responseEnded = true
              if (!chunks || outgoing.writableFinished) resolve()
            })
          })
          writeBody = () => {
            if (!chunks) return
            try {
              for (let chunk = chunks.next(); !chunk.done; chunk = chunks.next()) {
                sentBytes += chunk.value.length
                if (!outgoing.write(chunk.value)) return
              }
              outgoing.removeListener('drain', writeBody)
              outgoing.end()
            } catch (error) {
              reject(error)
            }
          }
          deadline = setTimeout(() => reject(new Error('请求级截止：5000ms 内未完成响应体')), 5000)
          if (chunks) outgoing.on('drain', writeBody)
          outgoing.flushHeaders()
          if (chunks) writeBody()
        })
      } catch (error) {
        requestError = error
      } finally {
        clearTimeout(deadline)
        deadline = undefined
        client?.removeListener('drain', writeBody)
        chunks?.return?.()
        client?.destroy()
        response?.destroy()
        await Promise.all([requestClosed, responseClosed])
      }
    }, app)

    const cleanup = {
      deadlineCleared: deadline === undefined,
      requestDestroyed: client?.destroyed,
      requestClosed: client?.closed,
      responseDestroyed: response?.destroyed ?? true,
      responseClosed: response?.closed ?? true,
      drainListeners: client?.listenerCount('drain'),
      serverClosed: server?.listening === false
    }
    expect(cleanup).toEqual({
      deadlineCleared: true,
      requestDestroyed: true,
      requestClosed: true,
      responseDestroyed: true,
      responseClosed: true,
      drainListeners: 0,
      serverClosed: true
    })
    if (requestError instanceof Error) {
      requestError.message += `；清理断言已通过 ${JSON.stringify(cleanup)}；已发送 body=${sentBytes} 字节；请求 end=${client?.writableEnded}`
    }
    return {
      error: requestError,
      status: response?.statusCode,
      headers: response?.headers,
      text: Buffer.concat(responseChunks).toString('utf8'),
      sentBytes,
      requestEnded: client?.writableEnded
    }
  }

  describe('鉴权先于请求体解析', () => {
    const routes = createCountingRoutes()
    const handler = vi.fn((req: express.Request, res: express.Response) => { res.json(req.body) })
    let app: express.Express
    const unauthorizedMessage = '鉴权失败：请在 Authorization 头里带上 Bearer 密钥'
    const unauthorizedBody = { success: false, code: 401, message: unauthorizedMessage, error: unauthorizedMessage }

    beforeAll(() => {
      routes.createBilibiliRoutes.mockImplementation(cookie => createEchoRoutes(cookie).post('/body', handler))
      app = serverModule.createPluginServer({ amagiRoutes: routes })
    })

    afterEach(() => {
      handler.mockClear()
      for (const factory of Object.values(routes)) factory.mockClear()
    })

    describe.each(['/api', '/amagi/api'])('%s', prefix => {
      it.each<{ name: string, headers: Record<string, string> }>([
        { name: '缺少凭据', headers: {} },
        { name: '凭据不匹配', headers: { Authorization: 'Bearer wrong-key' } }
      ])('A1 $name 的畸形 JSON 优先返回原 401', async ({ headers }) => {
        await withServer(async port => {
          const response = await fetch(`http://127.0.0.1:${port}${prefix}/bilibili/body`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: '{"broken":'
          })
          const text = await response.text()

          for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
          expect(handler).not.toHaveBeenCalled()
          expect(response.status).toBe(401)
          expect(response.headers.get('www-authenticate')).toBe('Bearer')
          expect(JSON.parse(text)).toEqual(unauthorizedBody)
        }, app)
      })

      it.each([
        { name: 'A2 JSON', contentType: 'application/json', length: 64 * 1024 },
        { name: 'A2 urlencoded', contentType: 'application/x-www-form-urlencoded', length: 64 * 1024 },
        { name: 'A3 超过 10mb 的 JSON', contentType: 'application/json', length: 10 * 1024 * 1024 + 1 }
      ])('$name 只发请求头也先返回 401，截止前后均完成清理', async ({ contentType, length }) => {
        const result = await requestBody(app, `${prefix}/bilibili/body`, {
          'Content-Type': contentType,
          'Content-Length': length
        })

        expect(result.sentBytes).toBe(0)
        expect(result.requestEnded).toBe(false)
        for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
        expect(handler).not.toHaveBeenCalled()
        if (result.error) throw result.error
        expect(result.status).toBe(401)
        expect(result.headers?.['www-authenticate']).toBe('Bearer')
        expect(JSON.parse(result.text)).toEqual(unauthorizedBody)
      }, 15000)

      it.each([
        { name: 'JSON', contentType: 'application/json', body: '{"item":{"name":"视频","count":2}}', expected: { item: { name: '视频', count: 2 } } },
        { name: '嵌套 urlencoded', contentType: 'application/x-www-form-urlencoded', body: 'item[name]=%E8%A7%86%E9%A2%91&item[count]=2', expected: { item: { name: '视频', count: '2' } } }
      ])('A4 合法凭据的 $name 经过真实 parser，handler 恰好调用一次', async ({ contentType, body, expected }) => {
        await withServer(async port => {
          const response = await fetch(`http://127.0.0.1:${port}${prefix}/bilibili/body`, {
            method: 'POST',
            headers: { ...authHeaders, 'Content-Type': contentType },
            body
          })

          expect(response.status).toBe(200)
          expect(await response.json()).toEqual(expected)
          expect(handler).toHaveBeenCalledTimes(1)
          expect(handler.mock.calls[0]?.[0].body).toEqual(expected)
        }, app)
      })

      it('A5 合法凭据的畸形 JSON 保持 parser 400，不调用工厂或 handler', async () => {
        await withServer(async port => {
          const response = await fetch(`http://127.0.0.1:${port}${prefix}/bilibili/body`, {
            method: 'POST',
            headers: { ...authHeaders, 'Content-Type': 'application/json' },
            body: '{"broken":'
          })
          await response.text()

          for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
          expect(handler).not.toHaveBeenCalled()
          expect(response.status).toBe(400)
          expect(response.headers.get('www-authenticate')).toBeNull()
        }, app)
      })

      it('A6 合法凭据的完整 JSON 超过 10mb 一个字节，保持 parser 413', async () => {
        const length = 10 * 1024 * 1024 + 1
        const body = function * () {
          const start = Buffer.from('{"value":"')
          const end = Buffer.from('"}')
          const block = Buffer.alloc(64 * 1024, 'a')
          yield start
          let remaining = length - start.length - end.length
          while (remaining > 0) {
            const size = Math.min(remaining, block.length)
            yield block.subarray(0, size)
            remaining -= size
          }
          yield end
        }
        const result = await requestBody(app, `${prefix}/bilibili/body`, {
          ...authHeaders,
          'Content-Type': 'application/json',
          'Content-Length': length
        }, body())

        for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
        expect(handler).not.toHaveBeenCalled()
        if (result.error) throw result.error
        expect(result.sentBytes).toBe(length)
        expect(result.requestEnded).toBe(true)
        expect(result.status).toBe(413)
        expect(result.headers?.['www-authenticate']).toBeUndefined()
      }, 15000)

      it('A10 无 Bearer 的 CORS 预检保持 204 和允许头，不调用平台路由', async () => {
        await withServer(async port => {
          const response = await fetch(`http://127.0.0.1:${port}${prefix}/bilibili/body`, {
            method: 'OPTIONS',
            headers: {
              Origin: 'http://localhost',
              'Access-Control-Request-Method': 'POST',
              'Access-Control-Request-Headers': 'authorization,content-type'
            }
          })

          expect(response.status).toBe(204)
          expect(response.headers.get('access-control-allow-origin')).toBe('*')
          expect(response.headers.get('access-control-allow-methods')).toBe('GET,HEAD,PUT,PATCH,POST,DELETE')
          expect(response.headers.get('access-control-allow-headers')).toBe('authorization,content-type')
          expect(response.headers.get('www-authenticate')).toBeNull()
          expect(await response.text()).toBe('')
          for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
          expect(handler).not.toHaveBeenCalled()
        }, app)
      })
    })

    it('A8 无 Bearer 可访问字体和入口，无效预览事件令牌仍为 404', async () => {
      const { templateFonts } = await import('../../src/module/utils/render/template-fonts')
      expect(templateFonts.length).toBeGreaterThan(0)
      expect(templateFonts.missing).toEqual([])
      await withServer(async port => {
        for (const font of templateFonts) {
          const response = await fetch(`http://127.0.0.1:${port}${font.stylesheetUrl}`)
          expect(response.status).toBe(200)
          expect(response.headers.get('content-type')).toContain('text/css')
          expect(await response.text()).toContain('@font-face')
        }

        const entry = await fetch(`http://127.0.0.1:${port}/kkk`)
        expect(entry.status).toBe(200)
        expect(await entry.json()).toMatchObject({ ok: true, message: 'Web 配置面板已迁移到锅巴面板' })

        const invalid = await fetch(`http://127.0.0.1:${port}/kkk/v1/video/not-registered/events`)
        expect(invalid.status).toBe(404)
        expect(await invalid.json()).toMatchObject({ success: false, code: 404, message: '预览信息不存在' })
        for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
        expect(handler).not.toHaveBeenCalled()
      }, app)
    })

    it('A9 无 Bearer 的公开路径仍经过全局 JSON parser', async () => {
      await withServer(async port => {
        const response = await fetch(`http://127.0.0.1:${port}/kkk/health`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"broken":'
        })
        await response.text()

        expect(response.status).toBe(400)
        expect(response.headers.get('www-authenticate')).toBeNull()
        for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
        expect(handler).not.toHaveBeenCalled()
      }, app)
    })
  })

  it('没有密钥的取数请求一律 401，并带上 WWW-Authenticate', async () => {
    await withServer(async port => {
      for (const prefix of ['/api', '/amagi/api']) {
        const response = await fetch(`http://127.0.0.1:${port}${prefix}/bilibili/ping`)

        expect(response.status, prefix).toBe(401)
        expect(response.headers.get('www-authenticate')).toBe('Bearer')
        expect(await response.json()).toMatchObject({ success: false, code: 401 })
      }
    })
  })

  it('密钥不对也是 401', async () => {
    await withServer(async port => {
      const response = await fetch(`http://127.0.0.1:${port}/api/bilibili/ping`, {
        headers: { Authorization: 'Bearer wrong-key' }
      })

      expect(response.status).toBe(401)
    })
  })

  it('同长度但不相等的密钥同样 401', async () => {
    // 等长是刻意的：timingSafeEqual 要求两段等长，先各自 sha256 再比才不会在这里抛
    await withServer(async port => {
      const sameLength = 'x'.repeat(String(configMock.app.APIServerAuthKey).length)
      const response = await fetch(`http://127.0.0.1:${port}/api/bilibili/ping`, {
        headers: { Authorization: `Bearer ${sameLength}` }
      })

      expect(response.status).toBe(401)
    })
  })

  it('配置里没有密钥时直接放行，无需 Authorization 头', async () => {
    const saved = configMock.app.APIServerAuthKey
    configMock.app.APIServerAuthKey = ''
    try {
      await withServer(async port => {
        const response = await fetch(`http://127.0.0.1:${port}/api/bilibili/ping`)

        expect(response.status).toBe(200)
      })
    } finally {
      configMock.app.APIServerAuthKey = saved
    }
  })

  it('视频预览与健康检查不受守卫影响', async () => {
    // 这几条是发在聊天里给人直接点开的，挂上鉴权等于预览功能整个报废
    const app = await createVideoApp()
    const server = app.listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')

      const stream = await fetch(`http://127.0.0.1:${address.port}/kkk/v1/stream/${PREVIEW_TOKEN}`)
      expect(stream.status).toBe(200)

      const health = await fetch(`http://127.0.0.1:${address.port}/kkk/health`)
      expect(health.status).toBe(200)
    } finally {
      await closeServer(server)
    }
  })

  it('改了配置里的密钥立即生效，不用重启服务', async () => {
    // 守卫逐请求读配置就是为了这个：锅巴面板改完密钥，旧密钥必须马上失效
    await withServer(async port => {
      const ping = async (key: string) => (await fetch(`http://127.0.0.1:${port}/api/bilibili/ping`, {
        headers: { Authorization: `Bearer ${key}` }
      })).status

      expect(await ping('test-auth-key')).toBe(200)

      configMock.app.APIServerAuthKey = 'rotated-key'
      expect(await ping('test-auth-key')).toBe(401)
      expect(await ping('rotated-key')).toBe(200)

      configMock.app.APIServerAuthKey = 'test-auth-key'
    })
  })

  describe('fallback 生命周期', () => {
    const withAuthInstance = async (run: (context: {
      auth: typeof import('@/module/server/auth')
      app: express.Express
      generated: Mock<typeof crypto.randomBytes>
      handler: Mock<express.RequestHandler>
      routes: ReturnType<typeof createCountingRoutes>
      expectedWrites: string[]
    }) => Promise<void>): Promise<void> => {
      expect(configMock.modify).not.toHaveBeenCalled()
      const savedServer = serverModule
      const savedKey = configMock.app.APIServerAuthKey
      const savedModify = configMock.modify.getMockImplementation()
      const generated = vi.fn(crypto.randomBytes)
      const expectedWrites: string[] = []
      vi.resetModules()
      vi.doMock('node:crypto', () => ({ ...crypto, randomBytes: generated }))

      try {
        configMock.app.APIServerAuthKey = ''
        configMock.modify.mockImplementation(() => false)
        const auth = await import('@/module/server/auth')
        serverModule = await import('@/module/server/index')
        const routes = createCountingRoutes()
        const handler = vi.fn<express.RequestHandler>((_req, res) => { res.json({ ok: true }) })
        routes.createBilibiliRoutes.mockImplementation(cookie => createEchoRoutes(cookie).get('/lifecycle', handler))
        const app = serverModule.createPluginServer({ amagiRoutes: routes })
        await run({ auth, app, generated, handler, routes, expectedWrites })
      } finally {
        try {
          expect(configMock.modify.mock.calls).toEqual(expectedWrites.map(value => ['app', 'APIServerAuthKey', value]))
        } finally {
          serverModule = savedServer
          configMock.app.APIServerAuthKey = savedKey
          configMock.modify.mockReset()
          if (savedModify) configMock.modify.mockImplementation(savedModify)
          vi.doUnmock('node:crypto')
          generated.mockRestore()
          vi.resetModules()
        }
      }
    }

    const expectKeyAccess = async (port: number, key: string, status: 200 | 401): Promise<void> => {
      for (const prefix of ['/api', '/amagi/api']) {
        const response = await fetch(`http://127.0.0.1:${port}${prefix}/bilibili/lifecycle`, {
          headers: { Authorization: `Bearer ${key}` }
        })
        await response.text()
        expect(response.status, prefix).toBe(status)
        if (status === 401) expect(response.headers.get('www-authenticate'), prefix).toBe('Bearer')
      }
    }

    it('T1 拒写后重复 ensure 复用非空值，同实例两前缀均可访问', async () => {
      await withAuthInstance(async ({ auth, app, generated, handler, routes, expectedWrites }) => {
        const key = auth.ensureAPIServerAuthKey()
        expectedWrites.push(key)
        expect(key.trim()).not.toBe('')
        expect(auth.ensureAPIServerAuthKey()).toBe(key)
        expect(configMock.app.APIServerAuthKey).toBe('')
        expect(generated).toHaveBeenCalledTimes(1)
        expect(generated).toHaveBeenCalledWith(24)
        expect(configMock.modify).toHaveBeenCalledTimes(1)
        expect(configMock.modify).toHaveBeenCalledWith('app', 'APIServerAuthKey', key)

        await withServer(async port => {
          await expectKeyAccess(port, key, 200)
          expect(handler).toHaveBeenCalledTimes(2)
          expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
          expect(routes.createDouyinRoutes).not.toHaveBeenCalled()
          expect(routes.createKuaishouRoutes).not.toHaveBeenCalled()
          expect(routes.createXiaohongshuRoutes).not.toHaveBeenCalled()
          expect(generated).toHaveBeenCalledTimes(1)
          expect(configMock.modify).toHaveBeenCalledTimes(1)
        }, app)
      })
    })

    it('T0 新实例无有效配置时两前缀均放行，且不生成、不写入密钥', async () => {
      await withAuthInstance(async ({ auth, app, generated, handler, routes }) => {
        expect(auth.resolveAPIServerAuthKey()).toBe('')
        await withServer(async port => {
          await expectKeyAccess(port, 'unconfigured-test-key', 200)
          expect(handler).toHaveBeenCalledTimes(2)
          expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
          expect(generated).not.toHaveBeenCalled()
          expect(configMock.modify).not.toHaveBeenCalled()
          expect(configMock.app.APIServerAuthKey).toBe('')
        }, app)
      })
    })

    describe.each([
      { name: '空串', cleared: '' },
      { name: '纯空白', cleared: ' \t\n ' },
      { name: '非字符串', cleared: 42 }
    ])('T2 清空为$name', ({ cleared }) => {
      it('R1 resolve 选用有效配置后，旧拒写 fallback 不随清空复活', async () => {
        await withAuthInstance(async ({ auth, app, generated, handler, routes, expectedWrites }) => {
          const oldKey = auth.ensureAPIServerAuthKey()
          expectedWrites.push(oldKey)
          expect(oldKey.trim()).not.toBe('')
          expect(configMock.app.APIServerAuthKey).toBe('')
          expect(generated).toHaveBeenCalledTimes(1)
          expect(configMock.modify).toHaveBeenCalledTimes(1)
          expect(configMock.modify).toHaveBeenCalledWith('app', 'APIServerAuthKey', oldKey)
          const configured = 'configured-replacement-key'
          expect(configured).not.toBe(oldKey)
          configMock.app.APIServerAuthKey = ` ${configured} `
          expect(auth.resolveAPIServerAuthKey()).toBe(configured)

          await withServer(async port => {
            await expectKeyAccess(port, oldKey, 401)
            expect(handler).not.toHaveBeenCalled()
            for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
            expect(generated).toHaveBeenCalledTimes(1)
            expect(configMock.modify).toHaveBeenCalledTimes(1)

            configMock.app.APIServerAuthKey = cleared
            expect(auth.resolveAPIServerAuthKey()).toBe('')
            await expectKeyAccess(port, oldKey, 200)
            expect(handler).toHaveBeenCalledTimes(2)
            expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
            expect(generated).toHaveBeenCalledTimes(1)
            expect(configMock.modify).toHaveBeenCalledTimes(1)
            expect(configMock.app.APIServerAuthKey).toBe(cleared)
          }, app)
        })
      })

      it('R2 ensure 同步写成功后立即清空，不经第二次读取也不得复活', async () => {
        await withAuthInstance(async ({ auth, app, generated, handler, routes, expectedWrites }) => {
          configMock.modify.mockImplementation((_name, key, value) => {
            configMock.app[key] = value
            return true
          })
          const key = auth.ensureAPIServerAuthKey()
          expectedWrites.push(key)
          expect(key.trim()).not.toBe('')
          expect(configMock.app.APIServerAuthKey).toBe(key)
          configMock.app.APIServerAuthKey = cleared
          expect(generated).toHaveBeenCalledTimes(1)
          expect(configMock.modify).toHaveBeenCalledTimes(1)
          expect(configMock.modify).toHaveBeenCalledWith('app', 'APIServerAuthKey', key)

          await withServer(async port => {
            expect(auth.resolveAPIServerAuthKey()).toBe('')
            await expectKeyAccess(port, key, 200)
            expect(handler).toHaveBeenCalledTimes(2)
            expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
            expect(generated).toHaveBeenCalledTimes(1)
            expect(configMock.modify).toHaveBeenCalledTimes(1)
            expect(configMock.app.APIServerAuthKey).toBe(cleared)
          }, app)
        })
      })
    })

    it('T3 旧值退出后再拒写生成新值，同阶段重复 ensure 不再生成或写入', async () => {
      await withAuthInstance(async ({ auth, app, generated, handler, routes, expectedWrites }) => {
        const oldKey = auth.ensureAPIServerAuthKey()
        expectedWrites.push(oldKey)
        expect(oldKey.trim()).not.toBe('')
        expect(generated).toHaveBeenCalledTimes(1)
        expect(configMock.modify).toHaveBeenCalledTimes(1)
        expect(configMock.modify).toHaveBeenNthCalledWith(1, 'app', 'APIServerAuthKey', oldKey)
        configMock.app.APIServerAuthKey = 'configured-between-stages'
        expect(auth.resolveAPIServerAuthKey()).toBe('configured-between-stages')
        configMock.app.APIServerAuthKey = ''

        const newKey = auth.ensureAPIServerAuthKey()
        expectedWrites.push(newKey)
        expect(newKey.trim()).not.toBe('')
        expect(newKey).not.toBe(oldKey)
        expect(auth.ensureAPIServerAuthKey()).toBe(newKey)
        expect(configMock.app.APIServerAuthKey).toBe('')
        expect(generated).toHaveBeenCalledTimes(2)
        expect(generated).toHaveBeenNthCalledWith(2, 24)
        expect(configMock.modify).toHaveBeenCalledTimes(2)
        expect(configMock.modify).toHaveBeenNthCalledWith(2, 'app', 'APIServerAuthKey', newKey)

        await withServer(async port => {
          await expectKeyAccess(port, oldKey, 401)
          expect(handler).not.toHaveBeenCalled()
          for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
          await expectKeyAccess(port, newKey, 200)
          expect(handler).toHaveBeenCalledTimes(2)
          expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
          expect(generated).toHaveBeenCalledTimes(2)
          expect(configMock.modify).toHaveBeenCalledTimes(2)
        }, app)
      })
    })

    it('T4 Q8 两次读取间未观察到的配置写入和清空不撤销拒写 fallback', async () => {
      await withAuthInstance(async ({ auth, app, generated, handler, routes, expectedWrites }) => {
        const key = auth.ensureAPIServerAuthKey()
        expectedWrites.push(key)
        expect(key.trim()).not.toBe('')
        expect(auth.resolveAPIServerAuthKey()).toBe(key)
        configMock.app.APIServerAuthKey = 'unobserved-configured-key'
        configMock.app.APIServerAuthKey = ''
        expect(auth.resolveAPIServerAuthKey()).toBe(key)
        expect(auth.ensureAPIServerAuthKey()).toBe(key)
        expect(configMock.modify).toHaveBeenCalledTimes(1)
        expect(configMock.modify).toHaveBeenCalledWith('app', 'APIServerAuthKey', key)

        await withServer(async port => {
          await expectKeyAccess(port, key, 200)
          expect(handler).toHaveBeenCalledTimes(2)
          expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
          expect(generated).toHaveBeenCalledTimes(1)
          expect(configMock.modify).toHaveBeenCalledTimes(1)
          expect(configMock.app.APIServerAuthKey).toBe('')
        }, app)
      })
    })

    it.each([
      { name: '无配置时不继承未落盘旧值', configured: '' },
      { name: '有持久配置时读取配置而非旧值', configured: 'persisted-instance-key' }
    ])('T5 新模块实例$name', async ({ configured }) => {
      let oldKey = ''
      await withAuthInstance(async ({ auth, app, generated, handler, expectedWrites }) => {
        oldKey = auth.ensureAPIServerAuthKey()
        expectedWrites.push(oldKey)
        expect(oldKey.trim()).not.toBe('')
        expect(configMock.app.APIServerAuthKey).toBe('')
        expect(configMock.modify).toHaveBeenCalledTimes(1)
        expect(configMock.modify).toHaveBeenCalledWith('app', 'APIServerAuthKey', oldKey)
        await withServer(async port => {
          await expectKeyAccess(port, oldKey, 200)
          expect(handler).toHaveBeenCalledTimes(2)
          expect(generated).toHaveBeenCalledTimes(1)
          expect(configMock.modify).toHaveBeenCalledTimes(1)
        }, app)
      })

      await withAuthInstance(async ({ auth, app, generated, handler, routes }) => {
        configMock.app.APIServerAuthKey = configured
        expect(auth.resolveAPIServerAuthKey()).toBe(configured)
        await withServer(async port => {
          if (configured) {
            await expectKeyAccess(port, oldKey, 401)
            expect(handler).not.toHaveBeenCalled()
            for (const factory of Object.values(routes)) expect(factory).not.toHaveBeenCalled()
            await expectKeyAccess(port, configured, 200)
          } else {
            await expectKeyAccess(port, oldKey, 200)
          }
          expect(handler).toHaveBeenCalledTimes(2)
          expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
          expect(generated).not.toHaveBeenCalled()
          expect(configMock.modify).not.toHaveBeenCalled()
          expect(configMock.app.APIServerAuthKey).toBe(configured)
        }, app)
      })
    })

    it('意外 throw 保留原异常和已生成 fallback，后续 ensure 与守卫继续复用', async () => {
      await withAuthInstance(async ({ auth, app, generated, handler, routes, expectedWrites }) => {
        const failure = new Error('模拟配置写入异常')
        configMock.modify.mockImplementation(() => { throw failure })
        let caught: unknown
        try {
          auth.ensureAPIServerAuthKey()
        } catch (error) {
          caught = error
        }
        const key = auth.resolveAPIServerAuthKey()
        expectedWrites.push(key)
        expect(caught).toBe(failure)
        expect(key.trim()).not.toBe('')
        expect(auth.ensureAPIServerAuthKey()).toBe(key)
        expect(configMock.app.APIServerAuthKey).toBe('')
        expect(generated).toHaveBeenCalledTimes(1)
        expect(configMock.modify).toHaveBeenCalledTimes(1)
        expect(configMock.modify).toHaveBeenCalledWith('app', 'APIServerAuthKey', key)

        await withServer(async port => {
          await expectKeyAccess(port, key, 200)
          expect(handler).toHaveBeenCalledTimes(2)
          expect(routes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
          expect(generated).toHaveBeenCalledTimes(1)
          expect(configMock.modify).toHaveBeenCalledTimes(1)
        }, app)
      })
    })
  })
})

describe('startPluginServer', () => {
  it('returns the same listener and only builds each platform router on first request, shared by both prefixes', async () => {
    const singletonRoutes = createCountingRoutes()

    const first = serverModule.startPluginServer({
      amagiRoutes: singletonRoutes,
      port: 0
    })

    try {
      const second = serverModule.startPluginServer({
        amagiRoutes: singletonRoutes,
        port: 0
      })

      expect(second).toBe(first)
      expect(singletonRoutes.createBilibiliRoutes).not.toHaveBeenCalled()
      expect(singletonRoutes.createDouyinRoutes).not.toHaveBeenCalled()
      expect(singletonRoutes.createKuaishouRoutes).not.toHaveBeenCalled()
      expect(singletonRoutes.createXiaohongshuRoutes).not.toHaveBeenCalled()

      await new Promise<void>(resolve => { first.listening ? resolve() : first.once('listening', resolve) })
      const address = first.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')

      const viaApi = await fetch(`http://127.0.0.1:${address.port}/api/bilibili/ping`, { headers: authHeaders })
      expect(await viaApi.json()).toEqual({ cookie: null })
      expect(singletonRoutes.createBilibiliRoutes).toHaveBeenCalledTimes(1)

      const viaAmagi = await fetch(`http://127.0.0.1:${address.port}/amagi/api/bilibili/ping`, { headers: authHeaders })
      expect(await viaAmagi.json()).toEqual({ cookie: null })
      expect(singletonRoutes.createBilibiliRoutes).toHaveBeenCalledTimes(1)
      expect(singletonRoutes.createDouyinRoutes).not.toHaveBeenCalled()
    } finally {
      await serverModule.stopPluginServer()
    }
  })

  it('CE08 复用已监听实例时同步更新 previewCacheManager 与 isPreviewAdmitted，停止后清空活动上下文', async () => {
    const itemA = await createManagedPreview(createCacheLifecycle(), 1)
    const itemB = await createManagedPreview(createCacheLifecycle(), 2)
    const fileA = join(itemA.workspace.path, 'video', 'a.mp4')
    const fileB = join(itemB.workspace.path, 'video', 'b.mp4')
    await writeFile(fileA, 'aaaaaaaaaa')
    await writeFile(fileB, 'bbbbbbbbbb')
    const previewA = Common.registerVideoPreview(fileA, true, undefined, itemA.manager)
    const previewB = Common.registerVideoPreview(fileB, true, undefined, itemB.manager)
    if (!previewA || !previewB) throw new Error('受管预览登记失败')

    const first = serverModule.startPluginServer({
      amagiRoutes: createCountingRoutes(),
      previewCacheManager: itemA.manager,
      isPreviewAdmitted: () => false,
      port: 0
    })

    try {
      await new Promise<void>(resolve => {
        if (first.listening) resolve()
        else first.once('listening', resolve)
      })
      const address = first.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const origin = `http://127.0.0.1:${address.port}`

      const blocked = await fetch(`${origin}/kkk/v1/stream/${previewA.token}`)
      expect(blocked.status).toBe(503)

      const second = serverModule.startPluginServer({
        previewCacheManager: itemA.manager,
        isPreviewAdmitted: () => true
      })
      expect(second).toBe(first)
      expect(await (await fetch(`${origin}/kkk/v1/stream/${previewA.token}`)).text()).toBe('aaaaaaaaaa')
      expect((await fetch(`${origin}/kkk/v1/stream/${previewB.token}`)).status).toBe(404)

      const third = serverModule.startPluginServer({
        previewCacheManager: itemB.manager,
        isPreviewAdmitted: () => true
      })
      expect(third).toBe(first)
      expect(await (await fetch(`${origin}/kkk/v1/stream/${previewB.token}`)).text()).toBe('bbbbbbbbbb')

      const fourth = serverModule.startPluginServer({
        isPreviewAdmitted: () => false
      })
      expect(fourth).toBe(first)
      expect((await fetch(`${origin}/kkk/v1/stream/${previewB.token}`)).status).toBe(503)

      await serverModule.stopPluginServer()
      const restarted = serverModule.startPluginServer({
        amagiRoutes: createCountingRoutes(),
        port: 0
      })
      await new Promise<void>(resolve => {
        if (restarted.listening) resolve()
        else restarted.once('listening', resolve)
      })
      const restartedAddress = restarted.address()
      if (!restartedAddress || typeof restartedAddress === 'string') throw new Error('server did not bind a TCP port')
      const restartedOrigin = `http://127.0.0.1:${restartedAddress.port}`
      expect((await fetch(`${restartedOrigin}/kkk/v1/stream/${previewB.token}`)).status).toBe(404)
    } finally {
      await serverModule.stopPluginServer()
      await itemA.workspace.release()
      await itemA.manager.close()
      await itemB.workspace.release()
      await itemB.manager.close()
    }
  })
})

describe('CE08 HTTP 视频预览准入守卫', () => {
  it('准入关闭时三条预览路由均返回 503 且不标记预览已移除，非预览路由不受阻断，恢复准入后同一令牌正常返回 200/206', async () => {
    const item = await createManagedPreview()
    let admitted = false
    const markRemoved = vi.fn((token: string) => Common.markVideoPreviewRemoved(token))
    const validateSpy = vi.fn((token: string, fallback?: NonNullable<ReturnType<typeof Common.getVideoPreview>>) =>
      Common.validateVideoRequest(token, item.manager, fallback))
    const openSpy = vi.fn((token: string) => Common.openVideoPreview(token, item.manager))
    const server = serverModule.createPluginServer({
      amagiRoutes: createCountingRoutes(),
      previewCacheManager: item.manager,
      isPreviewAdmitted: () => admitted,
      markVideoPreviewRemoved: markRemoved,
      validateVideoRequest: validateSpy,
      openVideoPreview: openSpy
    }).listen(0)

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const origin = `http://127.0.0.1:${address.port}`
      const token = item.preview.token

      for (const path of [
        `/kkk/ssr/video/${token}`,
        `/kkk/v1/video/${token}/events`,
        `/kkk/v1/stream/${token}`
      ]) {
        const res = await fetch(`${origin}${path}`)
        expect(res.status, path).toBe(503)
        expect(await res.json(), path).toEqual({
          success: false,
          code: 503,
          message: '插件热切换或部分停止期间暂不接纳新预览请求',
          error: '插件热切换或部分停止期间暂不接纳新预览请求'
        })
      }

      expect(markRemoved).not.toHaveBeenCalled()
      expect(validateSpy).not.toHaveBeenCalled()
      expect(openSpy).not.toHaveBeenCalled()
      expect(Common.getVideoPreview(token)?.removedAt).toBeUndefined()

      expect((await fetch(`${origin}/kkk`)).status).toBe(200)
      expect((await fetch(`${origin}/kkk/health`)).status).toBe(200)
      expect((await fetch(`${origin}/api/bilibili/ping`, { headers: authHeaders })).status).toBe(200)

      admitted = true
      expect((await fetch(`${origin}/kkk/ssr/video/${token}`)).status).toBe(200)
      const fullRes = await fetch(`${origin}/kkk/v1/stream/${token}`)
      expect(fullRes.status).toBe(200)
      expect(await fullRes.text()).toBe('0123456789')
      const rangeRes = await fetch(`${origin}/kkk/v1/stream/${token}`, { headers: { Range: 'bytes=2-5' } })
      expect(rangeRes.status).toBe(206)
      expect(await rangeRes.text()).toBe('2345')
    } finally {
      await closeServer(server)
      await item.workspace.release()
      await item.manager.close()
    }
  })

  it('已建立的流式 /stream 与 SSE /events 连接在准入中途关闭后不被中断', async () => {
    const item = await createManagedPreview()
    const held = holdReadStreams(item.file)
    let admitted = true
    const server = serverModule.createPluginServer({
      amagiRoutes: routeFactories,
      previewCacheManager: item.manager,
      isPreviewAdmitted: () => admitted
    }).listen(0)
    const sseController = new AbortController()

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('server did not bind a TCP port')
      const origin = `http://127.0.0.1:${address.port}`
      const token = item.preview.token

      const inflightStream = fetch(`${origin}/kkk/v1/stream/${token}`).then(async res => ({
        status: res.status,
        body: await res.text()
      }))
      await vi.waitFor(() => expect(held.entries).toHaveLength(1))

      const sseRes = await fetch(`${origin}/kkk/v1/video/${token}/events`, { signal: sseController.signal })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body?.getReader()
      if (!reader) throw new Error('SSE response has no body')
      const firstChunk = new TextDecoder().decode((await reader.read()).value)
      expect(JSON.parse(firstChunk.replace(/^data: /, '').trim())).toMatchObject({ removed: false })

      admitted = false
      expect((await fetch(`${origin}/kkk/v1/stream/${token}`)).status).toBe(503)
      expect((await fetch(`${origin}/kkk/v1/video/${token}/events`)).status).toBe(503)

      const nextSse = await reader.read()
      expect(nextSse.done).toBe(false)
      const secondChunk = new TextDecoder().decode(nextSse.value)
      expect(JSON.parse(secondChunk.replace(/^data: /, '').trim())).toMatchObject({ removed: false })

      held.entries[0]!.close.resolve()
      held.entries[0]!.read.resolve()
      expect(await inflightStream).toEqual({ status: 200, body: '0123456789' })
    } finally {
      sseController.abort()
      held.unblock()
      await Promise.all(held.entries.map(entry => entry.closed.promise))
      held.spy.mockRestore()
      server.closeAllConnections()
      await closeServer(server)
      await item.workspace.release()
      await item.manager.close()
    }
  })
})
