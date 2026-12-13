import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ParseScheduler } from '../../src/module/utils/parse/ParseScheduler'
import type { LivePreviewTicket } from '../../src/module/db/livePreview'
import type { LivePreviewRow } from '../../src/types/database'

const config = vi.hoisted(() => ({ app: { removeCache: false } }))
vi.mock('@/module/utils/config/Config', () => ({ default: config }))
const getCacheManager = vi.hoisted(() => vi.fn())
vi.mock('@/module/utils/cache/runtime', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/module/utils/cache/runtime')>(),
  getCacheManager
}))
const { getRuntime } = await import('../../src/module/hot-reload/runtime')
const hotReload = await import('../../src/module/hot-reload/index')
const { getMediaScopeStorage } = await import('../../src/module/utils/cache/runtime')
const { currentMediaDirectories, withMediaTaskScope } = await import('../../src/module/utils/cache/media-scope')
const { CacheManager, createCacheLifecycle } = await import('../../src/module/utils/cache/workspace')
const runtime = getRuntime()
let previousAdmission: Pick<typeof runtime, 'admittingNewTasks' | 'deactivated' | 'switchPhase'>

globalThis.logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  mark: vi.fn(),
  warn: vi.fn()
} as unknown as typeof logger

/** 落盘替身保留完整身份与单调 ID，避免假账本掩盖跨批误删。 */
const { rows, seedRows, resetLedger, ledger } = vi.hoisted(() => {
  const rows: LivePreviewRow[] = []
  let nextId = 1
  const identity = (ticket: LivePreviewTicket) => JSON.stringify([ticket.roomKey, ticket.selfId, ticket.sessionType, ticket.sessionId])
  const seedRows = (...tickets: LivePreviewTicket[]) => tickets.map(ticket => {
    const row = { ...ticket, id: nextId++, createdAt: '2026-11-16 00:00:00' }
    rows.push(row)
    return row
  })
  const ledger = {
    enqueue: async (ticket: LivePreviewTicket): Promise<{ status: 'accepted', id: number } | { status: 'duplicate', row: LivePreviewRow } | { status: 'rejected' }> => {
      const duplicate = rows.find(row => identity(row) === identity(ticket))
      if (duplicate) return { status: 'duplicate', row: { ...duplicate } }
      if (rows.length >= 2000 || rows.filter(row => row.roomKey === ticket.roomKey).length >= 100) return { status: 'rejected' }
      const [row] = seedRows(ticket)
      if (!row) throw new Error('测试账本未插入行')
      return { status: 'accepted', id: row.id }
    },
    maxPendingId: async () => Math.max(0, ...rows.map(row => row.id)),
    pendingPage: async (afterId: number, maxId: number, limit: number) => {
      expect(Number.isSafeInteger(afterId) && afterId >= 0).toBe(true)
      expect(Number.isSafeInteger(maxId) && maxId >= 0).toBe(true)
      expect(Number.isInteger(limit) && limit >= 1 && limit <= 100).toBe(true)
      return rows.filter(row => row.id > afterId && row.id <= maxId).sort((a, b) => a.id - b.id).slice(0, limit).map(row => ({ ...row }))
    },
    rowsByIds: async (roomKey: string, ids: readonly number[]) => {
      expect(ids.length).toBeLessThanOrEqual(100)
      return rows.filter(row => row.roomKey === roomKey && ids.includes(row.id)).sort((a, b) => a.id - b.id).map(row => ({ ...row }))
    },
    releaseRows: async (roomKey: string, ids: readonly number[]) => {
      const before = rows.length
      for (let index = rows.length - 1; index >= 0; index--) {
        const row = rows[index]!
        if (row.roomKey === roomKey && ids.includes(row.id)) rows.splice(index, 1)
      }
      return before - rows.length
    }
  }
  const resetLedger = () => {
    rows.length = 0
    nextId = 1
  }
  return { rows, seedRows, resetLedger, ledger }
})
const fakeDB = vi.hoisted(() => ({
  enqueue: vi.fn(ledger.enqueue),
  maxPendingId: vi.fn(ledger.maxPendingId),
  pendingPage: vi.fn(ledger.pendingPage),
  rowsByIds: vi.fn(ledger.rowsByIds),
  releaseRows: vi.fn(ledger.releaseRows),
  subscribers: vi.fn(async (roomKey: string) => rows.filter(row => row.roomKey === roomKey)),
  pending: vi.fn(async () => [...rows]),
  release: vi.fn(async (roomKey: string) => ledger.releaseRows(roomKey, rows.map(row => row.id)))
}))
const getLivePreviewDB = vi.hoisted(() => vi.fn(async (): Promise<typeof fakeDB | null> => fakeDB))

vi.mock('../../src/module/db/index', () => ({ getLivePreviewDB }))

const resolveLiveSource = vi.hoisted(() => vi.fn())
vi.mock('../../src/module/platform/live/record', () => ({ resolveLiveSource }))

const recordLiveStream = vi.hoisted(() => vi.fn())
vi.mock('../../src/module/utils/media/ffmpeg', () => ({ recordLiveStream }))

const submitMedia = vi.hoisted(() => vi.fn<(platform: string, workKey: string, owner: string, task: () => Promise<unknown>) => Promise<unknown>>())
const withVideoSend = vi.hoisted(() => vi.fn(async (_target: unknown, _kind: 'video' | 'video-file', operation: () => unknown) => await operation()))
const uploadFile = vi.hoisted(() => vi.fn<(e: unknown, options: unknown, caption: string) => Promise<boolean>>(async () => true))
vi.mock('../../src/module/utils/parse/ParseCoordinator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/module/utils/parse/ParseCoordinator')>()),
  getSharedParseCoordinator: () => ({ submitMedia })
}))
vi.mock('../../src/module/utils/host/upload', () => ({
  withVideoSend,
  uploadFile
}))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    mkdir: vi.fn(async () => true),
    get tempDri () { return currentMediaDirectories() ?? { video: '/tmp/video/' } },
    getVideoFileSize: vi.fn(async () => 3.2),
    removeFile: vi.fn(async () => true)
  }
}))
vi.mock('../../src/module/utils/media/filename', () => ({ sanitizeFilenameSegment: (value: string) => value }))

vi.mock('../../src/module/utils/statistics/media-metrics', () => ({
  fromMilliseconds: (value: number) => value,
  reportMedia: vi.fn()
}))

const {
  __awaitLivePreviewIdle,
  __resetLivePreviewQueue,
  stopLivePreviewQueue,
  enqueueLivePreview,
  livePreviewRoomKey,
  restoreLivePreviewQueue
} = await import('../../src/module/platform/live/preview')
const { currentRiskChallengeHandler, runWithRiskChallengeHandler } = await import('../../src/module/utils/amagi/soft-error')
const { default: Common } = await import('../../src/module/utils/host/Common')
const { reportMedia } = await import('../../src/module/utils/statistics/media-metrics')

/** 一个够用的事件替身：会话三件套 + reply */
const event = (options: { selfId?: string, groupId?: string, userId?: string } = {}) => ({
  self_id: options.selfId ?? '10001',
  ...(options.groupId === undefined ? { group_id: '999' } : { group_id: options.groupId }),
  ...(options.userId ? { user_id: options.userId } : {}),
  reply: vi.fn(async () => true)
})

/** 让取流成功并让录制真的产出字节 */
const arrangeSuccess = (): void => {
  resolveLiveSource.mockResolvedValue({
    ok: true,
    source: { url: 'https://pull.example.com/live.flv', qualityName: '高清', suffix: 'flv', name: '房间', title: '标题' }
  })
  recordLiveStream.mockResolvedValue({ success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 3355443 })
}

/** 门闩只控制外部依赖，不改生产切点；entered 区分未到达与尚未放行。 */
const gate = () => {
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const wait = vi.fn(async () => {
    entered.resolve()
    await released.promise
  })
  return { entered: entered.promise, wait, resolve: () => released.resolve(), reject: released.reject }
}

const waitForEntry = async (latch: ReturnType<typeof gate>) => {
  await vi.waitFor(() => expect(latch.wait).toHaveBeenCalled())
  await latch.entered
}

const ticket = (roomId: string, sessionId = '999', selfId = '10001', sessionType: 'group' | 'private' = 'group'): LivePreviewTicket => ({
  selfId, sessionId, sessionType, platform: 'douyin', roomKey: `douyin:${roomId}`, roomUrl: `https://live.douyin.com/${roomId}`
})

/** 造一个能被 pickGroup / pickFriend 取到会话的 bot 替身 */
const arrangeBot = (): { group: ReturnType<typeof vi.fn>, friend: ReturnType<typeof vi.fn>, pickGroup: ReturnType<typeof vi.fn> } => {
  const group = vi.fn(async () => true)
  const friend = vi.fn(async () => true)
  const pickGroup = vi.fn((_sessionId: string) => ({ sendMsg: group }))
  globalThis.Bot = {
    10001: {
      pickGroup,
      pickFriend: () => ({ sendMsg: friend })
    }
  } as never
  return { group, friend, pickGroup }
}

beforeEach(() => {
  previousAdmission = { admittingNewTasks: runtime.admittingNewTasks, deactivated: runtime.deactivated, switchPhase: runtime.switchPhase }
  Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
  config.app.removeCache = false
  getCacheManager.mockReset().mockImplementation(() => { throw new Error('测试不得访问生产缓存') })
  globalThis.segment = { video: (path: string) => ({ type: 'video', file: path }) } as never
  resetLedger()
  __resetLivePreviewQueue()
  vi.clearAllMocks()
  fakeDB.enqueue.mockReset().mockImplementation(ledger.enqueue)
  fakeDB.maxPendingId.mockReset().mockImplementation(ledger.maxPendingId)
  fakeDB.pendingPage.mockReset().mockImplementation(ledger.pendingPage)
  fakeDB.rowsByIds.mockReset().mockImplementation(ledger.rowsByIds)
  fakeDB.releaseRows.mockReset().mockImplementation(ledger.releaseRows)
  getLivePreviewDB.mockReset().mockResolvedValue(fakeDB)
  resolveLiveSource.mockReset()
  recordLiveStream.mockReset()
  submitMedia.mockReset().mockImplementation(async (_platform, _key, _owner, task) => await task())
  withVideoSend.mockClear()
  uploadFile.mockReset().mockResolvedValue(true)
  vi.mocked(Common.getVideoFileSize).mockReset().mockResolvedValue(3.2)
  vi.mocked(Common.removeFile).mockReset().mockResolvedValue(true)
  vi.mocked(reportMedia).mockReset()
})

afterEach(async () => {
  try {
    await __awaitLivePreviewIdle()
  } finally {
    Object.assign(runtime, previousAdmission)
    config.app.removeCache = false
  }
})

describe('CE04 后台预览媒体作用域', () => {
  let root: string
  let manager: InstanceType<typeof CacheManager>
  let lifecycle: ReturnType<typeof createCacheLifecycle>

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kkk-preview-ce04-'))
    lifecycle = createCacheLifecycle()
    manager = new CacheManager({ htmlRoot: join(root, 'html'), mediaRoot: join(root, 'media'), lifecycle, generation: 0 })
    getCacheManager.mockReturnValue(manager)
    arrangeSuccess()
  })

  afterEach(async () => {
    try {
      await __awaitLivePreviewIdle()
      await vi.waitFor(() => expect(lifecycle.responsibilities.size).toBe(0))
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([true, false])('CE04-T01 共享槽开工才快照 removeCache=%s，后续任务不复用工作区', async snapshot => {
    const { getSharedParseCoordinator } = await vi.importActual<typeof import('../../src/module/utils/parse/ParseCoordinator')>('../../src/module/utils/parse/ParseCoordinator')
    const coordinator = getSharedParseCoordinator()
    const occupied = gate()
    const fetching = gate()
    const holds = [0, 1].map(index => coordinator.submitMedia('douyin', 'ce04-hold-' + index, 'ce04-hold-' + index, occupied.wait))
    const scopes: ReturnType<ReturnType<typeof getMediaScopeStorage>['getStore']>[] = []
    const paths: string[] = []
    const createWorkspace = vi.spyOn(manager, 'createWorkspace')
    submitMedia.mockImplementation((platform, key, owner, task) => coordinator.submitMedia(platform, key, owner, task))
    resolveLiveSource.mockImplementation(async () => {
      scopes.push(getMediaScopeStorage().getStore())
      await fetching.wait()
      return { ok: true, source: { url: 'https://pull.example.com/live.flv', name: '房间', suffix: 'flv' } }
    })
    recordLiveStream.mockImplementation(async ({ outputPath }: { outputPath: string }) => {
      scopes.push(getMediaScopeStorage().getStore())
      paths.push(outputPath)
      return { success: true, filePath: outputPath, durationMs: 15000, bytes: 100 }
    })
    uploadFile.mockImplementation(async () => { scopes.push(getMediaScopeStorage().getStore()); return true })
    vi.mocked(Common.removeFile).mockImplementation(async () => { scopes.push(getMediaScopeStorage().getStore()); return true })
    try {
      await vi.waitFor(() => expect(occupied.wait).toHaveBeenCalledTimes(2))
      config.app.removeCache = !snapshot
      await enqueueLivePreview(event() as never, 'douyin', 'ce04-snapshot', 'https://live.douyin.com/ce04-snapshot')
      expect(coordinator.getSnapshot()).toMatchObject({ running: 2, queued: 1 })
      expect(resolveLiveSource).not.toHaveBeenCalled()
      expect(getCacheManager).not.toHaveBeenCalled()
      config.app.removeCache = snapshot
      occupied.resolve()
      await waitForEntry(fetching)
      config.app.removeCache = !snapshot
      fetching.resolve()
      await __awaitLivePreviewIdle()
      expect(scopes).toHaveLength(4)
      for (const scope of scopes) {
        expect(scope).toBe(scopes[0])
        expect(scope).toMatchObject({ removeCache: snapshot })
      }
      expect(createWorkspace).toHaveBeenCalledTimes(snapshot ? 1 : 0)
      expect(getCacheManager).toHaveBeenCalledTimes(snapshot ? 1 : 0)
      expect(paths[0]?.startsWith(snapshot ? root : join('/tmp/video/'))).toBe(true)
      config.app.removeCache = true
      await enqueueLivePreview(event() as never, 'douyin', 'ce04-next-scope', 'https://live.douyin.com/ce04-next-scope')
      await __awaitLivePreviewIdle()
      expect(scopes).toHaveLength(8)
      expect(scopes[4]).toMatchObject({ removeCache: true })
      expect(scopes[4]?.workspace?.path).not.toBe(scopes[0]?.workspace?.path)
      expect(createWorkspace).toHaveBeenCalledTimes(snapshot ? 2 : 1)
    } finally {
      occupied.resolve()
      fetching.resolve()
      await Promise.all(holds)
      await __awaitLivePreviewIdle()
      await vi.waitFor(() => expect(coordinator.getSnapshot().pending).toBe(0))
    }
  })

  it('CE04-T02 父 scope 结束后后台仍可消费，submitMedia 不继承媒体与风控 ALS', async () => {
    const launch = gate()
    const outerScopes: ReturnType<ReturnType<typeof getMediaScopeStorage>['getStore']>[] = []
    const handlers: ReturnType<typeof currentRiskChallengeHandler>[] = []
    let parent: ReturnType<ReturnType<typeof getMediaScopeStorage>['getStore']>
    submitMedia.mockImplementation(async (_platform, _key, _owner, task) => {
      outerScopes.push(getMediaScopeStorage().getStore())
      handlers.push(currentRiskChallengeHandler())
      await launch.wait()
      return await task()
    })
    try {
      await withMediaTaskScope({ removeCache: true, manager }, () => runWithRiskChallengeHandler(async () => true, async () => {
        parent = getMediaScopeStorage().getStore()
        await enqueueLivePreview(event() as never, 'douyin', 'ce04-parent', 'https://live.douyin.com/ce04-parent')
      }))
      await waitForEntry(launch)
      expect(parent?.ended).toBe(true)
      expect(outerScopes).toEqual([undefined])
      expect(handlers).toEqual([undefined])
      launch.resolve()
      await __awaitLivePreviewIdle()
      expect(uploadFile).toHaveBeenCalledTimes(1)
      expect(fakeDB.releaseRows).toHaveBeenCalledTimes(1)
    } finally {
      launch.resolve()
      await __awaitLivePreviewIdle()
    }
  })

  it.each([1, 2, 3])('CE04-T03 准入在第 %s 道启动/补读/出队检查关闭时保留 pending，不启动或自旋', async boundary => {
    const admitted = hotReload.isNewTaskAdmitted
    let checks = 0
    const admission = vi.spyOn(hotReload, 'isNewTaskAdmitted').mockImplementation(() => {
      if (++checks === boundary) runtime.admittingNewTasks = false
      return admitted()
    })
    try {
      await enqueueLivePreview(event() as never, 'douyin', 'ce04-closed', 'https://live.douyin.com/ce04-closed')
      await __awaitLivePreviewIdle()
      expect(submitMedia).not.toHaveBeenCalled()
      expect(resolveLiveSource).not.toHaveBeenCalled()
      expect(recordLiveStream).not.toHaveBeenCalled()
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      expect(rows).toHaveLength(1)
      expect(checks).toBeLessThanOrEqual(4)
    } finally {
      admission.mockRestore()
    }
  })

  it('CE04-T04 出队后准入拒绝等迟到入库再回队，重开后同一账本只消费一次', async () => {
    const launch = gate()
    const persisting = gate()
    const taskEntered = Promise.withResolvers<void>()
    let joining: Promise<unknown> | undefined
    let idle: Promise<void> | undefined
    let settled = false
    submitMedia.mockImplementationOnce(async (_platform, _key, _owner, task) => {
      await launch.wait()
      const result = task()
      taskEntered.resolve()
      return await result
    })
    try {
      await enqueueLivePreview(event() as never, 'douyin', 'ce04-return', 'https://live.douyin.com/ce04-return')
      await waitForEntry(launch)
      fakeDB.enqueue.mockImplementationOnce(async value => { await persisting.wait(); return ledger.enqueue(value) })
      joining = enqueueLivePreview(event({ groupId: 'late' }) as never, 'douyin', 'ce04-return', 'https://live.douyin.com/ce04-return')
      await waitForEntry(persisting)
      runtime.admittingNewTasks = false
      launch.resolve()
      await taskEntered.promise
      idle = __awaitLivePreviewIdle().then(() => { settled = true })
      expect(resolveLiveSource).not.toHaveBeenCalled()
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      expect(settled).toBe(false)
      persisting.resolve()
      await joining
      await idle
      expect(submitMedia).toHaveBeenCalledTimes(1)
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      expect(rows).toHaveLength(2)
      const ids = rows.map(row => row.id)
      runtime.admittingNewTasks = true
      await restoreLivePreviewQueue()
      await __awaitLivePreviewIdle()
      expect(submitMedia).toHaveBeenCalledTimes(2)
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(uploadFile).toHaveBeenCalledTimes(2)
      expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:ce04-return', ids)
      expect(rows).toHaveLength(0)
    } finally {
      launch.resolve()
      persisting.resolve()
      await joining
      await idle
      await __awaitLivePreviewIdle()
    }
  })

  it.each(['event', 'recovery'] as const)('CE04-T05 %s 已开工后关准入仍完成投递和清文件，不补读或启动下一项', async delivery => {
    config.app.removeCache = true
    const working = gate()
    const bot = arrangeBot()
    const releaseScopes: ReturnType<ReturnType<typeof getMediaScopeStorage>['getStore']>[] = []
    fakeDB.releaseRows.mockImplementation(async (roomKey, ids) => {
      releaseScopes.push(getMediaScopeStorage().getStore())
      return ledger.releaseRows(roomKey, ids)
    })
    resolveLiveSource.mockImplementation(async () => {
      if (delivery === 'event') await working.wait()
      return { ok: true, source: { url: 'https://pull.example.com/live.flv', name: '房间', suffix: 'flv' } }
    })
    recordLiveStream.mockImplementation(async ({ outputPath }: { outputPath: string }) => {
      expect(getMediaScopeStorage().getStore()?.removeCache).toBe(true)
      if (delivery === 'recovery') await working.wait()
      return { success: true, filePath: outputPath, durationMs: 15000, bytes: 100 }
    })
    const deliveryScopes: ReturnType<ReturnType<typeof getMediaScopeStorage>['getStore']>[] = []
    uploadFile.mockImplementation(async () => { deliveryScopes.push(getMediaScopeStorage().getStore()); return true })
    bot.group.mockImplementation(async () => { deliveryScopes.push(getMediaScopeStorage().getStore()); return true })
    vi.mocked(Common.removeFile).mockImplementation(async () => {
      expect(getMediaScopeStorage().getStore()).toBe(deliveryScopes[0])
      return true
    })
    try {
      if (delivery === 'event') {
        await enqueueLivePreview(event() as never, 'douyin', 'ce04-running', 'https://live.douyin.com/ce04-running')
        await enqueueLivePreview(event() as never, 'douyin', 'ce04-waiting', 'https://live.douyin.com/ce04-waiting')
      } else {
        seedRows(...Array.from({ length: 21 }, (_, index) => ticket('ce04-recovery-' + index)))
        await restoreLivePreviewQueue()
      }
      await waitForEntry(working)
      const first = rows[0]!
      runtime.admittingNewTasks = false
      working.resolve()
      await __awaitLivePreviewIdle()
      expect(resolveLiveSource).toHaveBeenCalledTimes(1)
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(deliveryScopes).toHaveLength(1)
      expect(deliveryScopes[0]?.removeCache).toBe(true)
      expect(Common.removeFile).toHaveBeenCalledTimes(1)
      expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith(first.roomKey, [first.id])
      expect(releaseScopes).toEqual([undefined])
      expect(rows).toHaveLength(delivery === 'event' ? 1 : 20)
      expect(fakeDB.pendingPage).toHaveBeenCalledTimes(delivery === 'event' ? 0 : 1)
    } finally {
      working.resolve()
      await __awaitLivePreviewIdle()
    }
  })

  it('CE04-T06 恢复发送等待时真实文件可读，releaseRows 脱离 scope，真实 release 完成才归还共享槽', async () => {
    config.app.removeCache = true
    const { getSharedParseCoordinator } = await vi.importActual<typeof import('../../src/module/utils/parse/ParseCoordinator')>('../../src/module/utils/parse/ParseCoordinator')
    const coordinator = getSharedParseCoordinator()
    const sending = gate()
    const releasing = gate()
    const bot = arrangeBot()
    const createWorkspace = manager.createWorkspace.bind(manager)
    let file = ''
    const releaseScopes: ReturnType<ReturnType<typeof getMediaScopeStorage>['getStore']>[] = []
    vi.spyOn(manager, 'createWorkspace').mockImplementation(async kind => {
      const workspace = await createWorkspace(kind)
      const release = workspace.release
      vi.spyOn(workspace, 'release').mockImplementation(async retainMs => { await releasing.wait(); await release(retainMs) })
      return workspace
    })
    submitMedia.mockImplementation((platform, key, owner, task) => coordinator.submitMedia(platform, key, owner, task))
    recordLiveStream.mockImplementation(async ({ outputPath }: { outputPath: string }) => {
      file = outputPath
      expect(file.startsWith(root)).toBe(true)
      await writeFile(file, 'preview-bytes')
      return { success: true, filePath: file, durationMs: 15000, bytes: 13 }
    })
    bot.group.mockImplementation(async () => {
      expect(getMediaScopeStorage().getStore()?.removeCache).toBe(true)
      await sending.wait()
      return true
    })
    vi.mocked(Common.removeFile).mockImplementation(async path => { await rm(path); return true })
    fakeDB.releaseRows.mockImplementation(async (roomKey, ids) => {
      releaseScopes.push(getMediaScopeStorage().getStore())
      return ledger.releaseRows(roomKey, ids)
    })
    try {
      seedRows(ticket('ce04-release'))
      await restoreLivePreviewQueue()
      await waitForEntry(sending)
      expect(file.startsWith(root)).toBe(true)
      expect(await readFile(file, 'utf8')).toBe('preview-bytes')
      expect(Common.removeFile).not.toHaveBeenCalled()
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, pending: 1 })
      runtime.admittingNewTasks = false
      sending.resolve()
      await __awaitLivePreviewIdle()
      await waitForEntry(releasing)
      expect(Common.removeFile).toHaveBeenCalledExactlyOnceWith(file, true)
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(fakeDB.releaseRows).toHaveBeenCalledTimes(1)
      expect(releaseScopes).toEqual([undefined])
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, pending: 0 })
      releasing.resolve()
      await vi.waitFor(() => expect(coordinator.getSnapshot()).toMatchObject({ running: 0, pending: 0 }))
    } finally {
      sending.resolve()
      releasing.resolve()
      await __awaitLivePreviewIdle()
      await vi.waitFor(() => expect(coordinator.getSnapshot()).toMatchObject({ running: 0, pending: 0 }))
      vi.mocked(Common.mkdir).mockReset().mockResolvedValue(true)
    }
  })
})

describe('Q8 预览准入与真实发送责任', () => {
  it('队满在取流和建文件前拒绝，释放账本后同身份可重入', async () => {
    const { getRuntime } = await import('@/module/hot-reload/runtime')
    const runtime = getRuntime()
    const previous = { admittingNewTasks: runtime.admittingNewTasks, deactivated: runtime.deactivated, switchPhase: runtime.switchPhase }
    Object.assign(runtime, { admittingNewTasks: true, deactivated: false, switchPhase: 'idle' })
    const { getSharedParseCoordinator } = await vi.importActual<typeof import('../../src/module/utils/parse/ParseCoordinator')>('../../src/module/utils/parse/ParseCoordinator')
    const { parseSucceeded } = await import('../../src/module/utils/parse/parse-outcome')
    const coordinator = getSharedParseCoordinator()
    const pending = Promise.withResolvers<void>()
    const hold = vi.fn(async () => { await pending.promise; return parseSucceeded() })
    // 填队避开被测媒体入口，绕过准入的变异才能检验生产 IO。
    const jobs = [0, 1].map(index => coordinator.submit({
      platform: 'douyin',
      target: { type: 'work-id', value: `q8:full:preview:${index}` },
      scope: { type: 'private', id: 'q8:full:preview' },
      owner: `q8:full:preview:${index}`
    }, hold))
    arrangeSuccess()
    const e = event()
    try {
      await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(2))
      jobs.push(...Array.from({ length: 10 }, (_, index) => coordinator.submit({
        platform: 'douyin',
        target: { type: 'work-id', value: `q8:queued:preview:${index}` },
        scope: { type: 'private', id: 'q8:full:preview' },
        owner: `q8:queued:preview:${index}`
      }, hold)))
      expect(getSharedParseCoordinator()).toBe(coordinator)
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 2, running: 2, queued: 10 })
      submitMedia.mockImplementation((platform, key, owner, task) => coordinator.submitMedia(platform, key, owner, task))
      await enqueueLivePreview(e as never, 'douyin', 'q8-full', 'https://live.douyin.com/q8-full')
      await __awaitLivePreviewIdle()
      expect(submitMedia).toHaveBeenCalledTimes(1)
      expect(resolveLiveSource).not.toHaveBeenCalled()
      expect(Common.mkdir).not.toHaveBeenCalled()
      expect(recordLiveStream).not.toHaveBeenCalled()
      expect(uploadFile).not.toHaveBeenCalled()
      expect(rows).toEqual([])
      expect(fakeDB.releaseRows).toHaveBeenCalledTimes(1)
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 2, running: 2, queued: 10 })
      pending.resolve()
      await Promise.all(jobs)
      await enqueueLivePreview(e as never, 'douyin', 'q8-full', 'https://live.douyin.com/q8-full')
      await __awaitLivePreviewIdle()
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(rows).toEqual([])
    } finally {
      pending.resolve()
      await Promise.all(jobs).finally(() => Object.assign(runtime, previous))
      await __awaitLivePreviewIdle()
      submitMedia.mockImplementation(async (_platform, _key, _owner, task) => await task())
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, queued: 0, pending: 0 })
    }
  })

  it('旧代停队后仍在录制，同房间新身份经真实共享准入独立进入并各自清账', async () => {
    const { getSharedParseCoordinator } = await vi.importActual<typeof import('../../src/module/utils/parse/ParseCoordinator')>('../../src/module/utils/parse/ParseCoordinator')
    const { registerDisposer } = await import('../../src/module/hot-reload/index')
    const coordinator = getSharedParseCoordinator()
    const oldRecording = gate()
    const newRecording = gate()
    const first = event({ groupId: 'q8-old-generation' })
    const second = event({ groupId: 'q8-new-generation' })
    let nextGeneration: typeof import('../../src/module/platform/live/preview') | undefined
    arrangeSuccess()
    submitMedia.mockImplementation((platform, key, owner, task) => coordinator.submitMedia(platform, key, owner, task))
    recordLiveStream
      .mockImplementationOnce(async () => { await oldRecording.wait(); return { success: true, filePath: '/tmp/video/old-generation.flv', durationMs: 15000, bytes: 100 } })
      .mockImplementationOnce(async () => { await newRecording.wait(); return { success: true, filePath: '/tmp/video/new-generation.flv', durationMs: 15000, bytes: 100 } })
    try {
      await enqueueLivePreview(first as never, 'douyin', 'q8-generation-overlap', 'https://live.douyin.com/q8-generation-overlap')
      await waitForEntry(oldRecording)
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 2, running: 1, queued: 0, pending: 1 })
      expect(await stopLivePreviewQueue(0)).toBe(0)
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, queued: 0, pending: 1 })
      vi.resetModules()
      nextGeneration = await import('../../src/module/platform/live/preview')
      expect((await vi.importActual<typeof import('../../src/module/utils/parse/ParseCoordinator')>('../../src/module/utils/parse/ParseCoordinator')).getSharedParseCoordinator()).toBe(coordinator)
      await nextGeneration.enqueueLivePreview(second as never, 'douyin', 'q8-generation-overlap', 'https://live.douyin.com/q8-generation-overlap')
      await vi.waitFor(() => expect(recordLiveStream).toHaveBeenCalledTimes(2))
      await newRecording.entered
      expect(submitMedia).toHaveBeenCalledTimes(2)
      expect(recordLiveStream).toHaveBeenCalledTimes(2)
      expect(coordinator.getSnapshot()).toMatchObject({ concurrency: 2, running: 2, queued: 0, pending: 2 })
      expect(rows.map(row => ({ id: row.id, sessionId: row.sessionId }))).toEqual([
        { id: 1, sessionId: 'q8-old-generation' },
        { id: 2, sessionId: 'q8-new-generation' }
      ])
      oldRecording.resolve()
      await __awaitLivePreviewIdle()
      expect(fakeDB.releaseRows.mock.calls).toEqual([['douyin:q8-generation-overlap', [1]]])
      expect(rows.map(row => ({ id: row.id, sessionId: row.sessionId }))).toEqual([{ id: 2, sessionId: 'q8-new-generation' }])
      expect(coordinator.getSnapshot()).toMatchObject({ running: 1, queued: 0, pending: 1 })
      expect(uploadFile).toHaveBeenCalledTimes(1)
      expect(uploadFile).toHaveBeenCalledWith(first, expect.objectContaining({ filepath: '/tmp/video/old-generation.flv' }), '')
      newRecording.resolve()
      await nextGeneration.__awaitLivePreviewIdle()
      expect(fakeDB.releaseRows.mock.calls).toEqual([
        ['douyin:q8-generation-overlap', [1]],
        ['douyin:q8-generation-overlap', [2]]
      ])
      expect(uploadFile).toHaveBeenCalledTimes(2)
      expect(uploadFile).toHaveBeenCalledWith(second, expect.objectContaining({ filepath: '/tmp/video/new-generation.flv' }), '')
      expect(recordLiveStream).toHaveBeenCalledTimes(2)
      expect(fakeDB.release).not.toHaveBeenCalled()
      expect(rows).toEqual([])
      expect(coordinator.getSnapshot()).toMatchObject({ running: 0, queued: 0, pending: 0 })
    } finally {
      oldRecording.resolve()
      newRecording.resolve()
      try {
        await Promise.all([__awaitLivePreviewIdle(), nextGeneration?.__awaitLivePreviewIdle()])
        await Promise.all([stopLivePreviewQueue(0), nextGeneration?.stopLivePreviewQueue(0)])
      } finally {
        submitMedia.mockImplementation(async (_platform, _key, _owner, task) => await task())
        recordLiveStream.mockReset()
        registerDisposer('livePreview:queue', () => stopLivePreviewQueue())
        vi.resetModules()
      }
    }
  })

  it('实时首发 pending 时不发次成员，清理 pending 时不复用共享槽', async () => {
    arrangeSuccess()
    const scheduler = new ParseScheduler({ concurrency: 1 })
    submitMedia.mockImplementation((_platform, key, owner, task) => scheduler.submitMedia(key, task, owner))
    const first = gate()
    const cleanup = gate()
    const send = vi.fn(async () => true)
    send.mockImplementationOnce(async () => { await first.wait(); return true })
    const firstEvent = event({ groupId: 'first' })
    const secondEvent = event({ groupId: 'second' })
    firstEvent.reply.mockImplementation(send)
    secondEvent.reply.mockImplementation(send)
    uploadFile.mockImplementation(async e => await (e as ReturnType<typeof event>).reply())
    vi.mocked(Common.removeFile).mockImplementationOnce(async () => { await cleanup.wait(); return true })
    await Promise.all([
      enqueueLivePreview(firstEvent as never, 'douyin', 'q8-pending', 'https://live.douyin.com/q8-pending'),
      enqueueLivePreview(secondEvent as never, 'douyin', 'q8-pending', 'https://live.douyin.com/q8-pending')
    ])
    await waitForEntry(first)
    const next = vi.fn(async () => true)
    const queued = scheduler.submitMedia('q8-next', next, 'q8-next')
    try {
      expect(send).toHaveBeenCalledTimes(1)
      expect(next).not.toHaveBeenCalled()
      first.resolve()
      await waitForEntry(cleanup)
      expect(send).toHaveBeenCalledTimes(2)
      expect(next).not.toHaveBeenCalled()
      expect(scheduler.getSnapshot().running).toBe(1)
    } finally {
      first.resolve()
      cleanup.resolve()
      await __awaitLivePreviewIdle()
      await queued
    }
    expect(next).toHaveBeenCalledTimes(1)
    expect(submitMedia).toHaveBeenCalledTimes(1)
    expect(submitMedia.mock.calls[0]?.slice(0, 3)).toEqual([
      'douyin', expect.stringMatching(/^q8:preview:douyin:q8-pending:[0-9a-f-]{36}$/), 'q8:preview:douyin:q8-pending'
    ])
  })

  it('恢复首个底层 sendMsg pending 时不启动次成员，scope 使用实际 Bot', async () => {
    arrangeSuccess()
    const { group, friend } = arrangeBot()
    const first = gate()
    group.mockImplementationOnce(async () => { await first.wait(); return true })
    seedRows(ticket('q8-recovery', 'group'), ticket('q8-recovery', 'friend', '10001', 'private'))
    await restoreLivePreviewQueue()
    await waitForEntry(first)
    try {
      expect(group).toHaveBeenCalledTimes(1)
      expect(friend).not.toHaveBeenCalled()
      expect(withVideoSend.mock.calls.map(call => call.slice(0, 2))).toEqual([[Bot[10001], 'video']])
    } finally {
      first.resolve()
      await __awaitLivePreviewIdle()
    }
    expect(friend).toHaveBeenCalledTimes(1)
    expect(withVideoSend.mock.calls.map(call => call.slice(0, 2))).toEqual([[Bot[10001], 'video'], [Bot[10001], 'video']])
    expect(submitMedia).toHaveBeenCalledTimes(1)
    expect(rows).toEqual([])
  })
})

describe('livePreviewRoomKey', () => {
  // 抖音 web_rid 和B站房间号都是纯数字，不带平台前缀会把两个平台的同号房间当成同一个
  it('带平台前缀', () => {
    expect(livePreviewRoomKey('douyin', '123456')).toBe('douyin:123456')
    expect(livePreviewRoomKey('bilibili', 123456)).toBe('bilibili:123456')
    expect(livePreviewRoomKey('douyin', '1')).not.toBe(livePreviewRoomKey('bilibili', '1'))
  })
})

describe('enqueueLivePreview 录制与发送', () => {
  it('录成功后只发文件，不带说明文字', async () => {
    arrangeSuccess()
    const e = event()

    await enqueueLivePreview(e as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).toHaveBeenCalledTimes(1)
    // 15 秒硬编码，不跟 live.maxDuration 走
    expect(recordLiveStream.mock.calls[0]![0].maxDurationMs).toBe(15000)
    expect(uploadFile).toHaveBeenCalledTimes(1)
    // 版式要求预览是一条独立的视频消息，不再附一句「刚才那个直播间的 15 秒预览」
    expect(e.reply).not.toHaveBeenCalled()
  })

  // 预览走固定中档，不跟用户配的录制画质
  it('取流用的是预览专用画质', async () => {
    arrangeSuccess()

    await enqueueLivePreview(event() as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await __awaitLivePreviewIdle()

    expect(resolveLiveSource).toHaveBeenCalledWith(
      'douyin',
      'https://live.douyin.com/123456',
      { douyinQuality: 'SD1', bilibiliQn: 250 }
    )
  })

  /*
    全程静默是设计：这条路径不是用户主动要的，关播、拿不到地址、一个字节没录到
    都不该在群里冒一条消息出来。
  */
  it('取流失败时一句话都不发', async () => {
    resolveLiveSource.mockResolvedValue({ ok: false, message: '未开播' })
    const e = event()

    await enqueueLivePreview(e as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).not.toHaveBeenCalled()
    expect(e.reply).not.toHaveBeenCalled()
    expect(uploadFile).not.toHaveBeenCalled()
    expect(reportMedia).not.toHaveBeenCalled()
    expect(Common.removeFile).not.toHaveBeenCalled()
    expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:123456', [1])
    expect(rows).toEqual([])
  })

  it('消费循环不继承首个入队那条解析的风控处理器：取流时读到的是 undefined', async () => {
    let seen: unknown = 'not-run'
    resolveLiveSource.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { ok: false, message: '未开播' }
    })

    await runWithRiskChallengeHandler(async () => true, () => enqueueLivePreview(event() as never, 'douyin', '123456', 'https://live.douyin.com/123456'))
    await __awaitLivePreviewIdle()

    expect(resolveLiveSource).toHaveBeenCalledOnce()
    expect(seen).toBeUndefined()
  })

  it('一个字节都没录到时也不发', async () => {
    resolveLiveSource.mockResolvedValue({
      ok: true,
      source: { url: 'https://pull.example.com/live.flv', qualityName: '高清', suffix: 'flv', name: '房间', title: '' }
    })
    recordLiveStream.mockResolvedValue({ success: false, filePath: '/tmp/video/a.flv', durationMs: 0, bytes: 0 })
    const e = event()

    await enqueueLivePreview(e as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await __awaitLivePreviewIdle()

    expect(e.reply).not.toHaveBeenCalled()
    expect(uploadFile).not.toHaveBeenCalled()
    expect(reportMedia).not.toHaveBeenCalled()
    expect(Common.removeFile).not.toHaveBeenCalled()
    expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:123456', [1])
    expect(rows).toEqual([])
  })

  it('录制返回前抛错时不删除未交还的产物', async () => {
    arrangeSuccess()
    const error = new Error('录制中断')
    recordLiveStream.mockRejectedValueOnce(error)
    const e = event()

    await enqueueLivePreview(e as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).toHaveBeenCalledOnce()
    expect(Common.getVideoFileSize).not.toHaveBeenCalled()
    expect(reportMedia).not.toHaveBeenCalled()
    expect(uploadFile).not.toHaveBeenCalled()
    expect(e.reply).not.toHaveBeenCalled()
    expect(Common.removeFile).not.toHaveBeenCalled()
    expect(logger.debug).toHaveBeenCalledWith('[直播预览] douyin:123456 录制失败', error)
    expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:123456', [1])
    expect(rows).toEqual([])
  })

  // 一项失败不该让后面排着的项跟着不跑
  it('一项抛异常不影响下一项', async () => {
    resolveLiveSource
      .mockRejectedValueOnce(new Error('取数炸了'))
      .mockResolvedValue({
        ok: true,
        source: { url: 'https://pull.example.com/live.flv', qualityName: '高清', suffix: 'flv', name: '房间', title: '' }
      })
    recordLiveStream.mockResolvedValue({ success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 100 })

    await enqueueLivePreview(event() as never, 'douyin', '111', 'https://live.douyin.com/111')
    await enqueueLivePreview(event() as never, 'douyin', '222', 'https://live.douyin.com/222')
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).toHaveBeenCalledTimes(1)
    // 成败都要放掉账本，否则失败那项会在下次重启时又试一遍
    expect(rows).toEqual([])
  })
})

describe('enqueueLivePreview 去重与并发', () => {
  it('同一个房间只录一次，但发给所有订阅者', async () => {
    arrangeSuccess()
    const first = event({ groupId: '999' })
    const second = event({ groupId: '888' })

    // 不 await 第一个：模拟两条消息几乎同时到达，第二个要落进同一项的订阅名单
    const pending = enqueueLivePreview(first as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await enqueueLivePreview(second as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await pending
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).toHaveBeenCalledTimes(1)
    expect(uploadFile).toHaveBeenCalledTimes(2)
    // 两个会话各收到一条视频，都不带说明文字
    expect(first.reply).not.toHaveBeenCalled()
    expect(second.reply).not.toHaveBeenCalled()
  })

  // 同一个会话把同一条链接连转三次，只该有一个订阅者、一次发送
  it('同一个会话重复转同一房间只发一次', async () => {
    arrangeSuccess()
    const e = event()

    const pending = enqueueLivePreview(e as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await enqueueLivePreview(e as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await pending
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).toHaveBeenCalledTimes(1)
    expect(uploadFile).toHaveBeenCalledTimes(1)
  })

  /*
    全局并发 1：ffmpeg 多路并行是真吃带宽和 CPU，而这条路径每条直播链接都会触发。
    判据是「任一时刻只有一个 recordLiveStream 在飞」，不是数总次数。
  */
  it('录制串行，不会两路同时在跑', async () => {
    resolveLiveSource.mockResolvedValue({
      ok: true,
      source: { url: 'https://pull.example.com/live.flv', qualityName: '高清', suffix: 'flv', name: '房间', title: '' }
    })
    let inFlight = 0
    let maxInFlight = 0
    recordLiveStream.mockImplementation(async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await Promise.resolve()
      inFlight--
      return { success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 100 }
    })

    await Promise.all([
      enqueueLivePreview(event() as never, 'douyin', '111', 'https://live.douyin.com/111'),
      enqueueLivePreview(event() as never, 'douyin', '222', 'https://live.douyin.com/222'),
      enqueueLivePreview(event() as never, 'douyin', '333', 'https://live.douyin.com/333')
    ])
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).toHaveBeenCalledTimes(3)
    expect(maxInFlight).toBe(1)
  })

  /*
    深度上限只拦「新房间」：满了之后再有人转已经在队里的房间，只是名单加一行，
    不多一次录制，没有理由拒绝。
  */
  it('队列满了丢新房间，但已在队里的房间仍能加订阅者', async () => {
    resolveLiveSource.mockResolvedValue({ ok: false, message: '未开播' })
    const blocked = gate()
    resolveLiveSource.mockImplementationOnce(async () => {
      await blocked.wait()
      return { ok: false, message: '未开播' }
    })

    const first = enqueueLivePreview(event() as never, 'douyin', 'room-0', 'https://live.douyin.com/room-0')
    try {
      await waitForEntry(blocked)
      for (let index = 1; index <= 25; index++) {
        await enqueueLivePreview(event() as never, 'douyin', `room-${index}`, `https://live.douyin.com/room-${index}`)
      }
      expect(new Set(rows.map(row => row.roomKey)).size).toBe(26)

      // 已在队里的房间再来一个会话，照样记进名单
      await enqueueLivePreview(event({ groupId: '888' }) as never, 'douyin', 'room-5', 'https://live.douyin.com/room-5')
      expect(rows.filter(row => row.roomKey === 'douyin:room-5')).toHaveLength(2)
    } finally {
      blocked.resolve()
      await Promise.allSettled([first])
      await __awaitLivePreviewIdle()
    }
    expect(resolveLiveSource).toHaveBeenCalledTimes(21)
    expect(rows.map(row => row.roomKey)).toEqual(Array.from({ length: 5 }, (_, index) => `douyin:room-${index + 21}`))
  })
})

describe('restoreLivePreviewQueue', () => {
  it('恢复发送拒绝后清理当前产物，跳过剩余订阅者并继续下一房间', async () => {
    arrangeSuccess()
    const { group, friend } = arrangeBot()
    const error = new Error('恢复发送失败')
    group.mockRejectedValueOnce(error)
    recordLiveStream
      .mockResolvedValueOnce({ success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 3355443 })
      .mockResolvedValueOnce({ success: true, filePath: '/tmp/video/b.flv', durationMs: 16000, bytes: 4194304 })
    seedRows(
      { selfId: '10001', sessionType: 'group', sessionId: '999', platform: 'douyin', roomKey: 'douyin:111', roomUrl: 'https://live.douyin.com/111' },
      { selfId: '10001', sessionType: 'private', sessionId: '777', platform: 'douyin', roomKey: 'douyin:111', roomUrl: 'https://live.douyin.com/111' },
      { selfId: '10001', sessionType: 'group', sessionId: '888', platform: 'douyin', roomKey: 'douyin:222', roomUrl: 'https://live.douyin.com/222' }
    )

    expect(await restoreLivePreviewQueue()).toBe(2)
    await __awaitLivePreviewIdle()

    expect(group).toHaveBeenCalledTimes(2)
    expect(group).toHaveBeenNthCalledWith(1, { type: 'video', file: '/tmp/video/a.flv' })
    expect(group).toHaveBeenNthCalledWith(2, { type: 'video', file: '/tmp/video/b.flv' })
    expect(friend).not.toHaveBeenCalled()
    expect(uploadFile).not.toHaveBeenCalled()
    expect(vi.mocked(reportMedia).mock.calls).toEqual([
      [{ kind: 'video', durationMs: 15000, bytes: 3355443 }],
      [{ kind: 'video', durationMs: 16000, bytes: 4194304 }]
    ])
    expect(logger.debug).toHaveBeenCalledWith('[直播预览] douyin:111 录制失败', error)
    expect(fakeDB.releaseRows.mock.calls).toEqual([['douyin:111', [1, 2]], ['douyin:222', [3]]])
    expect(rows).toEqual([])
    expect(Common.removeFile).toHaveBeenCalledWith('/tmp/video/b.flv', true)
    expect(vi.mocked(Common.removeFile).mock.calls.filter(([path]) => path === '/tmp/video/a.flv'))
      .toEqual([['/tmp/video/a.flv', true]])
  })

  it.each([
    { name: '事件上传拒绝后仍清理且不回滚统计', phase: 'upload', uploadCalls: 1, mediaCalls: 1, cleanupResult: true },
    { name: '取大小拒绝后仍清理且不统计或发送', phase: 'size', uploadCalls: 0, mediaCalls: 0, cleanupResult: true },
    { name: '统计抛错后仍清理且不重复统计或发送', phase: 'statistics', uploadCalls: 0, mediaCalls: 1, cleanupResult: true },
    { name: '发送拒绝且删除返回 false 时保留原错误并释放账本', phase: 'upload', uploadCalls: 1, mediaCalls: 1, cleanupResult: false }
  ])('$name', async ({ phase, uploadCalls, mediaCalls, cleanupResult }) => {
    arrangeSuccess()
    const { group, friend } = arrangeBot()
    const e = event()
    const error = new Error(`${phase} 失败`)
    if (phase === 'size') vi.mocked(Common.getVideoFileSize).mockRejectedValueOnce(error)
    if (phase === 'statistics') vi.mocked(reportMedia).mockImplementationOnce(() => { throw error })
    if (phase === 'upload') uploadFile.mockRejectedValueOnce(error)
    vi.mocked(Common.removeFile).mockResolvedValueOnce(cleanupResult)

    await enqueueLivePreview(e as never, 'douyin', '123456', 'https://live.douyin.com/123456')
    await __awaitLivePreviewIdle()

    expect(Common.getVideoFileSize).toHaveBeenCalledExactlyOnceWith('/tmp/video/a.flv')
    expect(reportMedia).toHaveBeenCalledTimes(mediaCalls)
    expect(uploadFile).toHaveBeenCalledTimes(uploadCalls)
    expect(group).not.toHaveBeenCalled()
    expect(friend).not.toHaveBeenCalled()
    expect(e.reply).not.toHaveBeenCalled()
    expect(logger.debug).toHaveBeenCalledWith('[直播预览] douyin:123456 录制失败', error)
    expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:123456', [1])
    expect(rows).toEqual([])
    expect(Common.removeFile).toHaveBeenCalledExactlyOnceWith('/tmp/video/a.flv', true)
  })

  it('最后一个投递和删除各自完成前都不释放账本', async () => {
    arrangeSuccess()
    const { group, friend } = arrangeBot()
    const finishSend = gate()
    const finishCleanup = gate()
    friend.mockImplementationOnce(async () => {
      await finishSend.wait()
      return true
    })
    vi.mocked(Common.removeFile).mockImplementationOnce(async () => {
      await finishCleanup.wait()
      return true
    })
    seedRows(
      { selfId: '10001', sessionType: 'group', sessionId: '999', platform: 'douyin', roomKey: 'douyin:123456', roomUrl: 'https://live.douyin.com/123456' },
      { selfId: '10001', sessionType: 'private', sessionId: '777', platform: 'douyin', roomKey: 'douyin:123456', roomUrl: 'https://live.douyin.com/123456' }
    )

    try {
      await restoreLivePreviewQueue()
      await waitForEntry(finishSend)
      expect(friend).toHaveBeenCalledOnce()
      expect(group).toHaveBeenCalledExactlyOnceWith({ type: 'video', file: '/tmp/video/a.flv' })
      expect(Common.removeFile).not.toHaveBeenCalled()
      expect(fakeDB.release).not.toHaveBeenCalled()
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      expect(rows).toHaveLength(2)

      finishSend.resolve()
      await waitForEntry(finishCleanup)
      expect(Common.removeFile).toHaveBeenCalledOnce()
      expect(fakeDB.release).not.toHaveBeenCalled()
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      expect(rows).toHaveLength(2)
    } finally {
      finishSend.resolve()
      finishCleanup.resolve()
      await __awaitLivePreviewIdle()
    }

    expect(Common.removeFile).toHaveBeenCalledExactlyOnceWith('/tmp/video/a.flv', true)
    expect(fakeDB.release).not.toHaveBeenCalled()
    expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:123456', [1, 2])
    expect(rows).toEqual([])
  })

  it('把账本里剩下的房间重新排队并录出来', async () => {
    arrangeSuccess()
    const { group } = arrangeBot()
    seedRows({
      selfId: '10001',
      sessionType: 'group',
      sessionId: '999',
      platform: 'douyin',
      roomKey: 'douyin:123456',
      roomUrl: 'https://live.douyin.com/123456'
    })

    expect(await restoreLivePreviewQueue()).toBe(1)
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).toHaveBeenCalledTimes(1)
    // 恢复出来的项没有事件对象，只能走主动发送；只发视频，不带说明文字
    expect(group).toHaveBeenCalledTimes(1)
    expect(group.mock.calls[0]![0]).toEqual({ type: 'video', file: '/tmp/video/a.flv' })
    expect(rows).toEqual([])
  })

  it('私聊那条走 pickFriend', async () => {
    arrangeSuccess()
    const { group, friend } = arrangeBot()
    seedRows({
      selfId: '10001',
      sessionType: 'private',
      sessionId: '777',
      platform: 'bilibili',
      roomKey: 'bilibili:654',
      roomUrl: 'https://live.bilibili.com/654'
    })

    await restoreLivePreviewQueue()
    await __awaitLivePreviewIdle()

    expect(friend).toHaveBeenCalledTimes(1)
    expect(group).not.toHaveBeenCalled()
  })

  // 多 bot 实例在线时用别的实例发消息是串台，取不到就该跳过而不是随便找一个
  it('找不到对应 self_id 的 bot 实例时跳过补发', async () => {
    arrangeSuccess()
    arrangeBot()
    seedRows({
      selfId: '20002',
      sessionType: 'group',
      sessionId: '999',
      platform: 'douyin',
      roomKey: 'douyin:123456',
      roomUrl: 'https://live.douyin.com/123456'
    })

    await restoreLivePreviewQueue()
    await __awaitLivePreviewIdle()

    // 录了，但没发出去；账本照样放掉，不留给下次重启再试
    expect(recordLiveStream).toHaveBeenCalledTimes(1)
    expect(rows).toEqual([])
  })

  it('账本为空时不启动任何录制', async () => {
    arrangeSuccess()
    arrangeBot()

    expect(await restoreLivePreviewQueue()).toBe(0)
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).not.toHaveBeenCalled()
  })

  // 同一个房间的多个订阅者在账本里是多行，但只该录一次
  it('同房间的多行只排一项', async () => {
    arrangeSuccess()
    const { group } = arrangeBot()
    for (const sessionId of ['999', '888']) {
      seedRows({
        selfId: '10001',
        sessionType: 'group',
        sessionId,
        platform: 'douyin',
        roomKey: 'douyin:123456',
        roomUrl: 'https://live.douyin.com/123456'
      })
    }

    expect(await restoreLivePreviewQueue()).toBe(1)
    await __awaitLivePreviewIdle()

    expect(recordLiveStream).toHaveBeenCalledTimes(1)
    // 两个会话各收到一条视频
    expect(group).toHaveBeenCalledTimes(2)
  })
})

describe('直播预览批次身份与准入合同', () => {
  it('Q1/Q2/Q8：恢复发送期间的新身份只进一个后续项，前面的房间保持 FIFO', async () => {
    arrangeSuccess()
    const { group } = arrangeBot()
    const sending = gate()
    const secondRecording = gate()
    const ids = seedRows(ticket('A')).map(row => row.id)
    const later = event({ groupId: 'B' })
    const duplicate = event({ groupId: 'B' })
    const closedDuplicate = event()
    const following = Array.from({ length: 3 }, (_, index) => event({ groupId: `following-${index}` }))
    group.mockImplementationOnce(async () => { await sending.wait(); return true })
    recordLiveStream
      .mockResolvedValueOnce({ success: true, filePath: '/tmp/video/first.flv', durationMs: 15000, bytes: 100 })
      .mockImplementationOnce(async () => {
        await secondRecording.wait()
        return { success: true, filePath: '/tmp/video/second.flv', durationMs: 15000, bytes: 100 }
      })
      .mockResolvedValueOnce({ success: true, filePath: '/tmp/video/third.flv', durationMs: 15000, bytes: 100 })
    const restoring = restoreLivePreviewQueue()
    try {
      expect(await restoring).toBe(1)
      await waitForEntry(sending)
      await enqueueLivePreview(event() as never, 'douyin', 'C', 'https://live.douyin.com/C')
      await enqueueLivePreview(later as never, 'douyin', 'A', 'https://live.douyin.com/A')
      await enqueueLivePreview(duplicate as never, 'douyin', 'A', 'https://live.douyin.com/A')
      await enqueueLivePreview(closedDuplicate as never, 'douyin', 'A', 'https://live.douyin.com/A')
      for (const next of following) await enqueueLivePreview(next as never, 'douyin', 'A', 'https://live.douyin.com/A')
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(uploadFile).not.toHaveBeenCalled()
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(5)
      expect(Common.removeFile).not.toHaveBeenCalled()
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      sending.resolve()
      await waitForEntry(secondRecording)
      expect(rows.some(row => row.sessionId === 'B')).toBe(true)
      expect(fakeDB.releaseRows).toHaveBeenNthCalledWith(1, 'douyin:A', ids)
      expect(resolveLiveSource.mock.calls.map(call => call[1])).toEqual(['https://live.douyin.com/A', 'https://live.douyin.com/C'])
    } finally {
      sending.resolve()
      secondRecording.resolve()
      await Promise.allSettled([restoring])
      await __awaitLivePreviewIdle()
    }
    expect(resolveLiveSource.mock.calls.map(call => call[1])).toEqual(['https://live.douyin.com/A', 'https://live.douyin.com/C', 'https://live.douyin.com/A'])
    expect(uploadFile.mock.calls.map(call => call[0])).toContain(later)
    expect(uploadFile.mock.calls.map(call => call[0])).not.toContain(duplicate)
    expect(uploadFile.mock.calls.map(call => call[0])).not.toContain(closedDuplicate)
    expect(uploadFile.mock.calls.slice(1).map(call => call[0])).toEqual([later, ...following])
    for (const next of [later, ...following]) {
      expect(uploadFile).toHaveBeenCalledWith(next, expect.objectContaining({ filepath: '/tmp/video/third.flv' }), '')
    }
    expect(recordLiveStream).toHaveBeenCalledTimes(3)
    expect(group).toHaveBeenCalledTimes(1)
    expect(rows).toEqual([])
    expect(fakeDB.release).not.toHaveBeenCalled()
  })

  it('Q2：首发查询内的预约等 ledger 结算，查询返回后 ledger 挂起时的新身份不混入旧批', async () => {
    arrangeSuccess()
    const querying = gate()
    const admitting = gate()
    const uploading = gate()
    const first = event({ groupId: 'A' })
    const beforeCut = event({ groupId: 'B' })
    const afterCut = event({ groupId: 'C' })
    fakeDB.rowsByIds.mockImplementationOnce(async (roomKey, ids) => {
      const snapshot = await ledger.rowsByIds(roomKey, ids)
      await querying.wait()
      return snapshot
    })
    fakeDB.enqueue.mockImplementation(async item => {
      const result = await ledger.enqueue(item)
      if (item.sessionId === 'B') await admitting.wait()
      return result
    })
    recordLiveStream
      .mockResolvedValueOnce({ success: true, filePath: '/tmp/video/first.flv', durationMs: 15000, bytes: 100 })
      .mockResolvedValueOnce({ success: true, filePath: '/tmp/video/second.flv', durationMs: 15000, bytes: 100 })
    uploadFile.mockImplementationOnce(async () => { await uploading.wait(); return true })
    const pending: Promise<unknown>[] = [enqueueLivePreview(first as never, 'douyin', 'A', 'https://live.douyin.com/A')]
    try {
      await waitForEntry(querying)
      pending.push(enqueueLivePreview(beforeCut as never, 'douyin', 'A', 'https://live.douyin.com/A'))
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(1)
      querying.resolve()
      await waitForEntry(admitting)
      expect(uploadFile).not.toHaveBeenCalled()
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      pending.push(enqueueLivePreview(afterCut as never, 'douyin', 'A', 'https://live.douyin.com/A'))
      admitting.resolve()
      await waitForEntry(uploading)
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(Common.removeFile).not.toHaveBeenCalled()
      expect(fakeDB.rowsByIds.mock.calls.at(-1)).toEqual(['douyin:A', [1, 2]])
    } finally {
      querying.resolve()
      admitting.resolve()
      uploading.resolve()
      await Promise.allSettled(pending)
      await __awaitLivePreviewIdle()
    }
    expect(uploadFile.mock.calls.map(call => call[0])).toEqual([first, beforeCut, afterCut])
    expect(uploadFile).toHaveBeenNthCalledWith(1, first, expect.objectContaining({ filepath: '/tmp/video/first.flv' }), '')
    expect(uploadFile).toHaveBeenNthCalledWith(2, beforeCut, expect.objectContaining({ filepath: '/tmp/video/first.flv' }), '')
    expect(uploadFile).toHaveBeenNthCalledWith(3, afterCut, expect.objectContaining({ filepath: '/tmp/video/second.flv' }), '')
    expect(fakeDB.releaseRows.mock.calls).toEqual([['douyin:A', [1, 2]], ['douyin:A', [3]]])
    expect(recordLiveStream).toHaveBeenCalledTimes(2)
    expect(fakeDB.subscribers).not.toHaveBeenCalled()
  })

  it('Q3：完整身份去重，恢复与事件重叠选首个事件，冒号字段不碰撞', async () => {
    arrangeSuccess()
    const { group, friend } = arrangeBot()
    const recording = gate()
    recordLiveStream.mockImplementationOnce(async () => {
      await recording.wait()
      return { success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 100 }
    })
    seedRows(ticket('A', 'same'), ticket('A', 'same', '20002'), ticket('A', 'same', '10001', 'private'))
    const events = [
      event({ groupId: 'same' }),
      event({ selfId: '20002', groupId: 'same' }),
      event({ groupId: '', userId: 'same' }),
      event({ selfId: 'a:group:b', groupId: 'c' }),
      event({ selfId: 'a', groupId: 'b:group:c' })
    ]
    const repeated = event({ groupId: 'same' })
    const restoring = restoreLivePreviewQueue()
    try {
      await restoring
      await waitForEntry(recording)
      for (const e of events) await enqueueLivePreview(e as never, 'douyin', 'A', 'https://live.douyin.com/A')
      await enqueueLivePreview(repeated as never, 'douyin', 'A', 'https://live.douyin.com/A')
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(2)
      expect(rows).toHaveLength(5)
    } finally {
      recording.resolve()
      await Promise.allSettled([restoring])
      await __awaitLivePreviewIdle()
    }
    expect(uploadFile.mock.calls.map(call => call[0])).toEqual(events)
    expect(group).not.toHaveBeenCalled()
    expect(friend).not.toHaveBeenCalled()
    expect(recordLiveStream).toHaveBeenCalledTimes(1)
    expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:A', [1, 2, 3, 4, 5])
  })

  it.each(['成功', '失败'] as const)('Q4/Q7：窄删%s前旧身份不进后续，只有成功销账后重试才是新请求', async outcome => {
    arrangeSuccess()
    const sending = gate()
    const deleting = gate()
    const first = event({ groupId: 'A' })
    const late = event({ groupId: 'A' })
    const next = event({ groupId: 'B' })
    const error = new Error('窄删失败')
    uploadFile.mockImplementationOnce(async () => { await sending.wait(); return true })
    fakeDB.releaseRows.mockImplementationOnce(async (roomKey, ids) => {
      await deleting.wait()
      return ledger.releaseRows(roomKey, ids)
    })
    const started = enqueueLivePreview(first as never, 'douyin', 'A', 'https://live.douyin.com/A')
    const pending: Promise<unknown>[] = [started]
    let idle: Promise<unknown> | undefined
    try {
      await waitForEntry(sending)
      await enqueueLivePreview(next as never, 'douyin', 'A', 'https://live.douyin.com/A')
      sending.resolve()
      await waitForEntry(deleting)
      const repeated = enqueueLivePreview(late as never, 'douyin', 'A', 'https://live.douyin.com/A')
      pending.push(repeated)
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(2)
      expect(rows.map(row => row.id)).toEqual([1, 2])
      expect(uploadFile.mock.calls.map(call => call[0])).toEqual([first])
      idle = __awaitLivePreviewIdle()
      const observed = idle.then(() => undefined, reason => reason)
      if (outcome === '失败') deleting.reject(error)
      else deleting.resolve()
      expect(await observed).toBe(outcome === '失败' ? error : undefined)
      await repeated
      await __awaitLivePreviewIdle()
      expect(uploadFile.mock.calls.map(call => call[0])).toEqual([first, next])
      expect(fakeDB.release).not.toHaveBeenCalled()
      expect(rows.map(row => row.id)).toEqual(outcome === '失败' ? [1] : [])
      await enqueueLivePreview(late as never, 'douyin', 'A', 'https://live.douyin.com/A')
      await __awaitLivePreviewIdle()
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(outcome === '失败' ? 2 : 3)
      expect(uploadFile.mock.calls.map(call => call[0])).toEqual(outcome === '失败' ? [first, next] : [first, next, late])
      expect(recordLiveStream).toHaveBeenCalledTimes(outcome === '失败' ? 2 : 3)
    } finally {
      sending.resolve()
      deleting.resolve()
      await Promise.allSettled([...pending, ...(idle ? [idle] : [])])
      await Promise.allSettled([__awaitLivePreviewIdle()])
    }
  })
})

describe('直播预览配额与失败合同', () => {
  it.each([
    { scope: '房间', outcome: '成功' },
    { scope: '房间', outcome: '失败' },
    { scope: '全局', outcome: '成功' },
    { scope: '全局', outcome: '失败' }
  ])('Q5/Q6/Q7：$scope 最后一格按到达顺序准入，窄删$outcome 决定何时归还', async ({ scope, outcome }) => {
    arrangeSuccess()
    const { group } = arrangeBot()
    const sending = gate()
    const deleting = gate()
    const nextRecording = gate()
    const error = new Error('配额销账失败')
    const isRoom = scope === '房间'
    const total = isRoom ? 99 : 1999
    for (let index = 0; index < total; index++) {
      seedRows(ticket(isRoom || index === 0 ? 'A' : `unloaded-${Math.floor(index / 100)}`, `old-${index}`))
    }
    const held = async () => { await sending.wait(); return true }
    group.mockImplementationOnce(held)
    uploadFile.mockImplementationOnce(held)
    recordLiveStream
      .mockResolvedValueOnce({ success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 100 })
      .mockImplementationOnce(async () => {
        await nextRecording.wait()
        return { success: true, filePath: '/tmp/video/b.flv', durationMs: 15000, bytes: 100 }
      })
    fakeDB.releaseRows.mockImplementationOnce(async (roomKey, ids) => {
      await deleting.wait()
      return ledger.releaseRows(roomKey, ids)
    })
    const winner = event({ groupId: 'winner' })
    const rejected = event({ groupId: 'rejected' })
    const winnerRoom = isRoom ? 'A' : 'new-1'
    const rejectedRoom = isRoom ? 'A' : 'new-2'
    const started = isRoom ? restoreLivePreviewQueue() : enqueueLivePreview(event({ groupId: 'old-0' }) as never, 'douyin', 'A', 'https://live.douyin.com/A')
    const pending: Promise<unknown>[] = [started]
    let idle: Promise<unknown> | undefined
    try {
      await waitForEntry(sending)
      const accepted = enqueueLivePreview(winner as never, 'douyin', winnerRoom, `https://live.douyin.com/${winnerRoom}`)
      const declined = enqueueLivePreview(rejected as never, 'douyin', rejectedRoom, `https://live.douyin.com/${rejectedRoom}`)
      pending.push(accepted, declined)
      await Promise.all([accepted, declined])
      expect(rows).toHaveLength(isRoom ? 100 : 2000)
      expect(rows.some(row => row.sessionId === 'winner')).toBe(true)
      expect(rows.some(row => row.sessionId === 'rejected')).toBe(false)
      expect(winner.reply).not.toHaveBeenCalled()
      expect(rejected.reply).toHaveBeenCalledExactlyOnceWith('直播预览待处理人数已达上限，本次未加入，请稍后再试。')
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      const admits = fakeDB.enqueue.mock.calls.length
      await enqueueLivePreview(event({ groupId: 'old-0' }) as never, 'douyin', 'A', 'https://live.douyin.com/A')
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(admits)
      sending.resolve()
      await waitForEntry(deleting)
      const admissions = fakeDB.enqueue.mock.calls.length
      const retry = enqueueLivePreview(rejected as never, 'douyin', rejectedRoom, `https://live.douyin.com/${rejectedRoom}`)
      pending.push(retry)
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(admissions)
      expect(rejected.reply).toHaveBeenCalledTimes(1)
      expect(rows).toHaveLength(isRoom ? 100 : 2000)
      expect(uploadFile.mock.calls.some(call => call[0] === rejected)).toBe(false)
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      idle = __awaitLivePreviewIdle()
      const observed = idle.then(() => undefined, reason => reason)
      if (outcome === '失败') deleting.reject(error)
      else deleting.resolve()
      await waitForEntry(nextRecording)
      await retry
      expect(rows.some(row => row.sessionId === 'old-0')).toBe(outcome === '失败')
      expect(rejected.reply).toHaveBeenCalledTimes(outcome === '失败' ? 2 : 1)
      expect(rows.some(row => row.sessionId === 'rejected')).toBe(outcome === '成功')
      expect(fakeDB.release).not.toHaveBeenCalled()
      nextRecording.resolve()
      expect(await observed).toBe(outcome === '失败' ? error : undefined)
    } finally {
      sending.resolve()
      deleting.resolve()
      nextRecording.resolve()
      await Promise.allSettled(pending)
      if (idle) await Promise.allSettled([idle])
      await Promise.allSettled([__awaitLivePreviewIdle()])
    }
    expect(uploadFile.mock.calls.some(call => call[0] === rejected)).toBe(outcome === '成功')
    if (!isRoom) {
      expect(fakeDB.pendingPage).not.toHaveBeenCalled()
      expect(rows.filter(row => row.roomKey.startsWith('douyin:unloaded-'))).toHaveLength(1998)
    }
  })

  it.each(['SQL', 'getter', 'reply'] as const)('Q9：%s 失败不留下空任务，原错误向入队调用方传播', async failure => {
    arrangeSuccess()
    const error = new Error(`${failure} 原错误`)
    const e = event()
    if (failure === 'SQL') fakeDB.enqueue.mockRejectedValueOnce(error)
    if (failure === 'getter') getLivePreviewDB.mockResolvedValueOnce(null)
    if (failure === 'reply') {
      seedRows(...Array.from({ length: 100 }, (_, index) => ticket('A', `old-${index}`)))
      e.reply.mockRejectedValueOnce(error)
    }
    const result = await enqueueLivePreview(e as never, 'douyin', 'A', 'https://live.douyin.com/A').then(() => undefined, reason => reason)
    if (failure === 'getter') expect(result).toBeInstanceOf(Error)
    else expect(result).toBe(error)
    await __awaitLivePreviewIdle()
    expect(recordLiveStream).not.toHaveBeenCalled()
    expect(resolveLiveSource).not.toHaveBeenCalled()
    expect(uploadFile).not.toHaveBeenCalled()
    expect(rows).toHaveLength(failure === 'reply' ? 100 : 0)
    expect(fakeDB.releaseRows).not.toHaveBeenCalled()
    if (failure === 'reply') await ledger.releaseRows('douyin:A', rows.map(row => row.id))
    await enqueueLivePreview(e as never, 'douyin', 'A', 'https://live.douyin.com/A')
    await __awaitLivePreviewIdle()
    expect(uploadFile).toHaveBeenCalledExactlyOnceWith(e, expect.anything(), '')
    expect(await stopLivePreviewQueue()).toBe(0)
  })
})

describe('直播预览有限恢复合同', () => {
  it('R1：201 个旧身份在同次启动按 100/100/1 重新录制并窄销账', async () => {
    arrangeSuccess()
    const { group, pickGroup } = arrangeBot()
    const recording = gate()
    const nextResolving = gate()
    const old = seedRows(...Array.from({ length: 201 }, (_, index) => ticket('A', `old-${index}`)))
    resolveLiveSource.mockImplementation(async () => {
      if (resolveLiveSource.mock.calls.length === 2) await nextResolving.wait()
      return {
        ok: true,
        source: { url: 'https://pull.example.com/live.flv', qualityName: '高清', suffix: 'flv', name: '房间', title: '标题' }
      }
    })
    recordLiveStream.mockImplementationOnce(async () => {
      await recording.wait()
      return { success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 100 }
    })
    const restoring = restoreLivePreviewQueue()
    let idle: Promise<void> | undefined
    try {
      expect(await restoring).toBe(1)
      await waitForEntry(recording)
      expect(rows).toHaveLength(201)
      expect(group).not.toHaveBeenCalled()
      idle = __awaitLivePreviewIdle()
      recording.resolve()
      expect(await Promise.race([
        nextResolving.entered.then(() => true),
        idle.then(() => false)
      ])).toBe(true)
      expect(nextResolving.wait).toHaveBeenCalledOnce()
      expect(fakeDB.releaseRows.mock.calls).toEqual([['douyin:A', old.slice(0, 100).map(row => row.id)]])
      expect(rows.map(row => row.id)).toEqual(old.slice(100).map(row => row.id))
    } finally {
      recording.resolve()
      nextResolving.resolve()
      await Promise.allSettled([restoring, ...(idle ? [idle] : [])])
      await __awaitLivePreviewIdle()
    }
    expect(recordLiveStream).toHaveBeenCalledTimes(3)
    expect(resolveLiveSource).toHaveBeenCalledTimes(3)
    expect(pickGroup.mock.calls.map(call => call[0])).toEqual(old.map(row => row.sessionId))
    expect(fakeDB.releaseRows.mock.calls).toEqual([
      ['douyin:A', old.slice(0, 100).map(row => row.id)],
      ['douyin:A', old.slice(100, 200).map(row => row.id)],
      ['douyin:A', old.slice(200).map(row => row.id)]
    ])
    expect(fakeDB.pendingPage.mock.calls.length).toBeLessThanOrEqual(8)
    for (const [index, call] of fakeDB.pendingPage.mock.calls.entries()) {
      expect(call[2]).toBeLessThanOrEqual(100)
      expect((await fakeDB.pendingPage.mock.results[index]!.value).length).toBeLessThanOrEqual(call[2])
    }
    expect(rows).toEqual([])
    expect(fakeDB.pending).not.toHaveBeenCalled()
    expect(fakeDB.subscribers).not.toHaveBeenCalled()
    expect(fakeDB.release).not.toHaveBeenCalled()
  })

  it('R2/R4：2101 条旧账超过 20 房间，1900 个认领加 100 个页槽不再接候选', async () => {
    arrangeSuccess()
    const { group } = arrangeBot()
    const page = gate()
    const recording = gate()
    seedRows(...Array.from({ length: 2101 }, (_, index) => ticket(`room-${Math.floor(index / 100)}`, `old-${index}`)))
    let inFlightPages = 0
    let maxPages = 0
    fakeDB.pendingPage.mockImplementation(async (afterId, maxId, limit) => {
      inFlightPages++
      maxPages = Math.max(maxPages, inFlightPages)
      try {
        const result = await ledger.pendingPage(afterId, maxId, limit)
        if (afterId === 1900) await page.wait()
        return result
      } finally {
        inFlightPages--
      }
    })
    recordLiveStream.mockImplementationOnce(async () => {
      await recording.wait()
      return { success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 100 }
    })
    const restoring = restoreLivePreviewQueue()
    try {
      await waitForEntry(page)
      expect(fakeDB.pendingPage).toHaveBeenCalledTimes(20)
      expect(fakeDB.pendingPage.mock.calls.at(-1)).toEqual([1900, 2101, 100])
      const previous = await Promise.all(fakeDB.pendingPage.mock.results.slice(0, 19).map(result => result.value))
      expect(previous.flat()).toHaveLength(1900)
      expect(new Set(previous.flat().map(row => row.roomKey)).size).toBe(19)
      expect(previous.flat().length + fakeDB.pendingPage.mock.calls.at(-1)![2]).toBe(2000)
      expect(recordLiveStream).not.toHaveBeenCalled()
      const newEvent = event({ groupId: 'new' })
      await enqueueLivePreview(newEvent as never, 'douyin', 'room-0', 'https://live.douyin.com/room-0')
      expect(newEvent.reply).toHaveBeenCalledExactlyOnceWith('直播预览待处理人数已达上限，本次未加入，请稍后再试。')
      expect(fakeDB.enqueue).not.toHaveBeenCalled()
      const duplicate = event({ groupId: 'old-0' })
      await enqueueLivePreview(duplicate as never, 'douyin', 'room-0', 'https://live.douyin.com/room-0')
      expect(duplicate.reply).not.toHaveBeenCalled()
      expect(fakeDB.enqueue).not.toHaveBeenCalled()
      page.resolve()
      expect(await restoring).toBe(20)
      await waitForEntry(recording)
      const rejectedByDB = event({ groupId: 'still-full' })
      await enqueueLivePreview(rejectedByDB as never, 'douyin', 'new-room', 'https://live.douyin.com/new-room')
      expect(rejectedByDB.reply).toHaveBeenCalledExactlyOnceWith('直播预览待处理人数已达上限，本次未加入，请稍后再试。')
      expect(rows).toHaveLength(2101)
    } finally {
      page.resolve()
      recording.resolve()
      await Promise.allSettled([restoring])
      await __awaitLivePreviewIdle()
    }
    expect(group.mock.calls.length + uploadFile.mock.calls.length).toBe(2101)
    expect(recordLiveStream).toHaveBeenCalledTimes(22)
    expect(fakeDB.releaseRows.mock.calls.every(([, ids]) => ids.length <= 100)).toBe(true)
    expect(maxPages).toBe(1)
    expect(fakeDB.pendingPage.mock.calls.length).toBeLessThanOrEqual(50)
    for (const [index, call] of fakeDB.pendingPage.mock.calls.entries()) {
      expect((await fakeDB.pendingPage.mock.results[index]!.value).length).toBeLessThanOrEqual(call[2])
    }
    expect(fakeDB.pending).not.toHaveBeenCalled()
    expect(fakeDB.subscribers).not.toHaveBeenCalled()
    expect(rows).toEqual([])
  })

  it('R4：已有 1950 个身份时只预留并查询剩余 50 个页槽', async () => {
    arrangeSuccess()
    const recording = gate()
    const page = gate()
    recordLiveStream.mockImplementationOnce(async () => {
      await recording.wait()
      return { success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 100 }
    })
    fakeDB.pendingPage.mockImplementationOnce(async (afterId, maxId, limit) => {
      const result = await ledger.pendingPage(afterId, maxId, limit)
      await page.wait()
      return result
    })
    const pending: Promise<unknown>[] = []
    try {
      pending.push(enqueueLivePreview(event({ groupId: 'old-0' }) as never, 'douyin', 'room-0', 'https://live.douyin.com/room-0'))
      await waitForEntry(recording)
      for (let index = 1; index < 1950; index++) {
        const roomId = `room-${Math.floor(index / 100)}`
        await enqueueLivePreview(event({ groupId: `old-${index}` }) as never, 'douyin', roomId, `https://live.douyin.com/${roomId}`)
      }
      expect(rows).toHaveLength(1950)
      const restoring = restoreLivePreviewQueue()
      pending.push(restoring)
      await waitForEntry(page)
      expect(fakeDB.pendingPage.mock.calls).toEqual([[0, 1950, 50]])
      expect(fakeDB.enqueue.mock.calls.length + fakeDB.pendingPage.mock.calls[0]![2]).toBe(2000)
      const rejected = event({ groupId: 'new' })
      await enqueueLivePreview(rejected as never, 'douyin', 'room-19', 'https://live.douyin.com/room-19')
      expect(rejected.reply).toHaveBeenCalledExactlyOnceWith('直播预览待处理人数已达上限，本次未加入，请稍后再试。')
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(1950)
      page.resolve()
      expect(await restoring).toBe(0)
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(new Set(rows.map(row => row.roomKey)).size - recordLiveStream.mock.calls.length).toBe(19)
      for (const [index, call] of fakeDB.pendingPage.mock.calls.entries()) {
        expect(call[2]).toBeLessThanOrEqual(50)
        expect((await fakeDB.pendingPage.mock.results[index]!.value).length).toBeLessThanOrEqual(call[2])
      }
    } finally {
      page.resolve()
      recording.resolve()
      await Promise.allSettled(pending)
      await __awaitLivePreviewIdle()
    }
    expect(uploadFile).toHaveBeenCalledTimes(1950)
    expect(recordLiveStream).toHaveBeenCalledTimes(20)
    expect(fakeDB.pending).not.toHaveBeenCalled()
    expect(fakeDB.subscribers).not.toHaveBeenCalled()
    expect(rows).toEqual([])
  })

  it('R3：交错 ID 遇满批停在未认领行之前，删除前页不让后页漏发', async () => {
    arrangeSuccess()
    const { pickGroup } = arrangeBot()
    const old = []
    for (let index = 0; index < 102; index++) {
      old.push(...seedRows(ticket('A', `A-${index}`)))
      if (index < 3) old.push(...seedRows(ticket(`other-${index}`, `other-${index}`)))
    }
    expect(await restoreLivePreviewQueue()).toBe(4)
    await __awaitLivePreviewIdle()
    expect(resolveLiveSource.mock.calls.map(call => call[1])).toEqual([
      'https://live.douyin.com/A', 'https://live.douyin.com/other-0',
      'https://live.douyin.com/other-1', 'https://live.douyin.com/other-2', 'https://live.douyin.com/A'
    ])
    expect(pickGroup.mock.calls.map(call => call[0]).sort()).toEqual(old.map(row => row.sessionId).sort())
    expect(fakeDB.releaseRows.mock.calls.flatMap(([, ids]) => ids).sort((a, b) => a - b)).toEqual(old.map(row => row.id))
    expect(rows).toEqual([])
    expect(fakeDB.pendingPage.mock.calls.some(([afterId]) => afterId === 103)).toBe(true)
  })

  it('R4a：满队候选结算为 DB-only 时，H 内旧 B 仍由原游标在本次启动补读', async () => {
    arrangeSuccess()
    const { pickGroup } = arrangeBot()
    const page = gate()
    const admittingC = gate()
    for (let index = 0; index < 100; index++) seedRows(ticket(`old-${Math.min(18, Math.floor(index / 5))}`, `old-${index}`))
    seedRows(ticket('B', 'B'))
    fakeDB.pendingPage.mockImplementation(async (afterId, maxId, limit) => {
      const result = await ledger.pendingPage(afterId, maxId, limit)
      if (afterId === 100 && page.wait.mock.calls.length === 0) await page.wait()
      return result
    })
    fakeDB.enqueue.mockImplementation(async item => {
      if (item.roomKey === 'douyin:C') await admittingC.wait()
      return ledger.enqueue(item)
    })
    const restoring = restoreLivePreviewQueue()
    const pending: Promise<unknown>[] = [restoring]
    const b = event({ groupId: 'B' })
    try {
      await waitForEntry(page)
      const cAdmission = enqueueLivePreview(event({ groupId: 'C' }) as never, 'douyin', 'C', 'https://live.douyin.com/C')
      const bAdmission = enqueueLivePreview(b as never, 'douyin', 'B', 'https://live.douyin.com/B')
      pending.push(cAdmission, bAdmission)
      expect(fakeDB.enqueue).not.toHaveBeenCalled()
      expect(fakeDB.pendingPage.mock.calls.at(-1)).toEqual([100, 101, 100])
      const owned: LivePreviewRow[] = await fakeDB.pendingPage.mock.results[0]!.value
      expect(owned).toHaveLength(100)
      expect(new Set(owned.map(row => row.roomKey)).size).toBe(19)
      expect(recordLiveStream).not.toHaveBeenCalled()
      page.resolve()
      await waitForEntry(admittingC)
      expect(fakeDB.pendingPage).toHaveBeenCalledTimes(2)
      admittingC.resolve()
      await Promise.all([cAdmission, bAdmission])
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(2)
      expect(await fakeDB.enqueue.mock.results[0]!.value).toEqual({ status: 'accepted', id: 102 })
      expect(await fakeDB.enqueue.mock.results[1]!.value).toMatchObject({ status: 'duplicate', row: { id: 101 } })
      expect(new Set([...owned.map(row => row.roomKey), fakeDB.enqueue.mock.calls[0]![0].roomKey]).size).toBe(20)
      const restored = await restoring
      expect(restored).toBeGreaterThanOrEqual(19)
      expect(restored).toBeLessThanOrEqual(20)
      await __awaitLivePreviewIdle()
      expect(pickGroup.mock.calls.filter(call => call[0] === 'B')).toHaveLength(1)
      expect(uploadFile.mock.calls.some(call => call[0] === b)).toBe(false)
      expect(fakeDB.releaseRows.mock.calls.filter(([roomKey]) => roomKey === 'douyin:B')).toEqual([['douyin:B', [101]]])
      expect(fakeDB.pendingPage.mock.calls.filter(([afterId]) => afterId === 100).length).toBeGreaterThanOrEqual(2)
      expect(fakeDB.pendingPage.mock.calls.length).toBeLessThanOrEqual(25)
      for (const [index, call] of fakeDB.pendingPage.mock.calls.entries()) {
        expect(call[2]).toBeLessThanOrEqual(100)
        expect((await fakeDB.pendingPage.mock.results[index]!.value).length).toBeLessThanOrEqual(call[2])
      }
      expect(fakeDB.pending).not.toHaveBeenCalled()
      expect(fakeDB.subscribers).not.toHaveBeenCalled()
      expect(rows).toEqual([])
    } finally {
      page.resolve()
      admittingC.resolve()
      await Promise.allSettled(pending)
      await __awaitLivePreviewIdle()
    }
  })

  it.each(['duplicate', 'reject'] as const)('R4b：只有旧 B 候选时在链外等待 %s，同次恢复自然收口', async outcome => {
    arrangeSuccess()
    const { group } = arrangeBot()
    const page = gate()
    const admitting = gate()
    const error = new Error('B 准入失败')
    seedRows(ticket('B', 'B'))
    fakeDB.pendingPage.mockImplementationOnce(async (afterId, maxId, limit) => {
      const result = await ledger.pendingPage(afterId, maxId, limit)
      await page.wait()
      return result
    })
    fakeDB.enqueue.mockImplementationOnce(async item => {
      await admitting.wait()
      return ledger.enqueue(item)
    })
    const restoring = restoreLivePreviewQueue()
    const pending: Promise<unknown>[] = [restoring]
    const b = event({ groupId: 'B' })
    try {
      await waitForEntry(page)
      const admission = enqueueLivePreview(b as never, 'douyin', 'B', 'https://live.douyin.com/B')
      const observed = admission.then(() => undefined, reason => reason)
      pending.push(observed)
      expect(fakeDB.enqueue).not.toHaveBeenCalled()
      expect(fakeDB.pendingPage.mock.calls).toEqual([[0, 1, 100]])
      page.resolve()
      await waitForEntry(admitting)
      expect(fakeDB.pendingPage).toHaveBeenCalledTimes(1)
      expect(recordLiveStream).not.toHaveBeenCalled()
      expect(rows.map(row => row.id)).toEqual([1])
      if (outcome === 'reject') admitting.reject(error)
      else admitting.resolve()
      expect(await observed).toBe(outcome === 'reject' ? error : undefined)
      const restored = await restoring
      expect(restored).toBeGreaterThanOrEqual(0)
      expect(restored).toBeLessThanOrEqual(20)
      await __awaitLivePreviewIdle()
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(group).toHaveBeenCalledTimes(outcome === 'reject' ? 1 : 0)
      expect(uploadFile).toHaveBeenCalledTimes(outcome === 'duplicate' ? 1 : 0)
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(1)
      expect(fakeDB.releaseRows.mock.calls).toEqual([['douyin:B', [1]]])
      expect(fakeDB.pendingPage.mock.calls.length).toBeLessThanOrEqual(3)
      for (const [index, call] of fakeDB.pendingPage.mock.calls.entries()) {
        expect(call[2]).toBeLessThanOrEqual(100)
        expect((await fakeDB.pendingPage.mock.results[index]!.value).length).toBeLessThanOrEqual(call[2])
      }
      expect(fakeDB.pending).not.toHaveBeenCalled()
      expect(fakeDB.subscribers).not.toHaveBeenCalled()
      expect(rows).toEqual([])
    } finally {
      page.resolve()
      admitting.resolve()
      await Promise.allSettled(pending)
      await __awaitLivePreviewIdle()
    }
  })

  it.each(['DB-only', 'duplicate', 'reject'] as const)('R4a/R4b：%s 交接释放页槽后，入口恰好预约剩余预算且不重复计数', async outcome => {
    arrangeSuccess()
    const { pickGroup } = arrangeBot()
    const page = gate()
    const admitting = gate()
    const recording = gate()
    const probing = gate()
    const error = new Error('B 准入失败')
    const isDBOnly = outcome === 'DB-only'
    if (isDBOnly) {
      for (let index = 0; index < 100; index++) seedRows(ticket(`old-${Math.min(18, Math.floor(index / 5))}`, `old-${index}`))
    }
    const [oldB] = seedRows(ticket('B', 'B'))
    fakeDB.pendingPage.mockImplementation(async (afterId, maxId, limit) => {
      const result = await ledger.pendingPage(afterId, maxId, limit)
      if (afterId === (isDBOnly ? 100 : 0) && page.wait.mock.calls.length === 0) await page.wait()
      return result
    })
    fakeDB.enqueue.mockImplementation(async item => {
      if (item.roomKey.startsWith('douyin:budget-probe-')) await probing.wait()
      else if (item.roomKey === (isDBOnly ? 'douyin:C' : 'douyin:B')) await admitting.wait()
      return ledger.enqueue(item)
    })
    recordLiveStream.mockImplementationOnce(async () => {
      await recording.wait()
      return { success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 100 }
    })
    const restoring = restoreLivePreviewQueue()
    const pending: Promise<unknown>[] = [restoring]
    const b = event({ groupId: 'B' })
    try {
      await waitForEntry(page)
      expect(fakeDB.pendingPage.mock.calls.at(-1)).toEqual(isDBOnly ? [100, 101, 100] : [0, 1, 100])
      if (isDBOnly) pending.push(enqueueLivePreview(event({ groupId: 'C' }) as never, 'douyin', 'C', 'https://live.douyin.com/C'))
      const admission = enqueueLivePreview(b as never, 'douyin', 'B', 'https://live.douyin.com/B')
      const observed = admission.then(() => undefined, reason => reason)
      pending.push(observed)
      expect(fakeDB.enqueue).not.toHaveBeenCalled()
      page.resolve()
      await waitForEntry(admitting)
      expect(fakeDB.pendingPage).toHaveBeenCalledTimes(isDBOnly ? 2 : 1)
      if (!isDBOnly) expect(recordLiveStream).not.toHaveBeenCalled()
      if (outcome === 'reject') admitting.reject(error)
      else admitting.resolve()
      expect(await observed).toBe(outcome === 'reject' ? error : undefined)
      await restoring
      await waitForEntry(recording)
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(isDBOnly ? 2 : 1)
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      expect(rows.find(row => row.roomKey === 'douyin:B')?.id).toBe(oldB!.id)
      if (isDBOnly) {
        expect(await fakeDB.enqueue.mock.results[0]!.value).toEqual({ status: 'accepted', id: 102 })
        expect(await fakeDB.enqueue.mock.results[1]!.value).toMatchObject({ status: 'duplicate', row: { id: 101 } })
      }
      const pressure = Array.from({ length: isDBOnly ? 1900 : 2000 }, (_, index) => event({ groupId: `probe-${index}` }))
      for (const [index, request] of pressure.entries()) {
        const roomId = `budget-probe-${Math.floor(index / 100)}`
        pending.push(enqueueLivePreview(request as never, 'douyin', roomId, `https://live.douyin.com/${roomId}`))
      }
      await waitForEntry(probing)
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(isDBOnly ? 3 : 2)
      expect(pressure.map(request => request.reply.mock.calls.length)).toEqual([
        ...Array.from({ length: isDBOnly ? 1899 : 1999 }, () => 0), 1
      ])
      expect(pressure.at(-1)!.reply).toHaveBeenCalledExactlyOnceWith('直播预览待处理人数已达上限，本次未加入，请稍后再试。')
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
    } finally {
      page.resolve()
      admitting.resolve()
      probing.resolve()
      recording.resolve()
      await Promise.allSettled(pending)
      await __awaitLivePreviewIdle()
    }
    expect(pickGroup.mock.calls.filter(call => call[0] === 'B')).toHaveLength(outcome === 'duplicate' ? 0 : 1)
    expect(uploadFile.mock.calls.some(call => call[0] === b)).toBe(outcome === 'duplicate')
    expect(fakeDB.releaseRows.mock.calls.filter(([roomKey]) => roomKey === 'douyin:B')).toEqual([['douyin:B', [oldB!.id]]])
    expect(rows.some(row => row.id === oldB!.id)).toBe(false)
    expect(fakeDB.pending).not.toHaveBeenCalled()
    expect(fakeDB.subscribers).not.toHaveBeenCalled()
  })
})

describe('直播预览恢复边界与失败合同', () => {
  it('R5/Q1/Q8：H 以上的队满后续身份留账，腾位和重复 restore 都不接管', async () => {
    arrangeSuccess()
    const { group } = arrangeBot()
    const sending = gate()
    seedRows(ticket('A', 'A'), ...Array.from({ length: 20 }, (_, index) => ticket(`old-${index}`, `old-${index}`)))
    group.mockImplementationOnce(async () => { await sending.wait(); return true })
    const restoring = restoreLivePreviewQueue()
    const b = event({ groupId: 'B' })
    try {
      expect(await restoring).toBe(20)
      await waitForEntry(sending)
      for (let index = 0; index < 20; index++) {
        await enqueueLivePreview(event() as never, 'douyin', `queued-${index}`, `https://live.douyin.com/queued-${index}`)
      }
      await enqueueLivePreview(b as never, 'douyin', 'A', 'https://live.douyin.com/A')
      await enqueueLivePreview(event({ groupId: 'B' }) as never, 'douyin', 'A', 'https://live.douyin.com/A')
      expect(rows).toHaveLength(42)
      expect(rows.find(row => row.sessionId === 'B')?.id).toBe(42)
      expect(await restoreLivePreviewQueue()).toBe(0)
      expect(fakeDB.maxPendingId).toHaveBeenCalledTimes(1)
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(uploadFile).not.toHaveBeenCalled()
    } finally {
      sending.resolve()
      await Promise.allSettled([restoring])
      await __awaitLivePreviewIdle()
    }
    expect(resolveLiveSource.mock.calls.map(call => call[1])).toEqual([
      'https://live.douyin.com/A', ...Array.from({ length: 19 }, (_, index) => `https://live.douyin.com/old-${index}`),
      'https://live.douyin.com/queued-0', 'https://live.douyin.com/old-19'
    ])
    expect(group).toHaveBeenCalledTimes(21)
    expect(uploadFile).toHaveBeenCalledTimes(1)
    expect(uploadFile.mock.calls.some(call => call[0] === b)).toBe(false)
    expect(rows.map(row => [row.id, row.sessionId])).toEqual([
      ...Array.from({ length: 19 }, (_, index) => [index + 23, '999']),
      [42, 'B']
    ])
    expect(fakeDB.releaseRows).toHaveBeenNthCalledWith(1, 'douyin:A', [1])
    expect(fakeDB.pendingPage.mock.calls.every(([, maxId]) => maxId === 21)).toBe(true)
  })

  it.each(['首读', '补读'] as const)('R6：%s 页在途时 stop，返回页不再认领，下代继续原账', async phase => {
    arrangeSuccess()
    arrangeBot()
    const page = gate()
    const old = seedRows(...Array.from({ length: phase === '首读' ? 1 : 201 }, (_, index) => ticket('A', `old-${index}`)))
    fakeDB.pendingPage.mockImplementation(async (afterId, maxId, limit) => {
      const result = await ledger.pendingPage(afterId, maxId, limit)
      const shouldBlock = phase === '首读' || fakeDB.releaseRows.mock.calls.length > 0
      if (shouldBlock && page.wait.mock.calls.length === 0) await page.wait()
      return result
    })
    const restoring = restoreLivePreviewQueue()
    let stopping: Promise<unknown> | undefined
    try {
      await waitForEntry(page)
      stopping = stopLivePreviewQueue()
      const recorded = recordLiveStream.mock.calls.length
      expect(recorded).toBe(phase === '首读' ? 0 : 1)
      page.resolve()
      await stopping
      await restoring
      await __awaitLivePreviewIdle()
      expect(recordLiveStream).toHaveBeenCalledTimes(recorded)
      expect(rows.map(row => row.id)).toEqual(old.slice(phase === '首读' ? 0 : 100).map(row => row.id))
      const pendingIds = rows.map(row => row.id)
      __resetLivePreviewQueue()
      await restoreLivePreviewQueue()
      await __awaitLivePreviewIdle()
      expect(fakeDB.releaseRows.mock.calls.flatMap(([, ids]) => ids)).toEqual(old.map(row => row.id))
      expect(pendingIds.length).toBe(phase === '首读' ? 1 : 101)
      expect(rows).toEqual([])
    } finally {
      page.resolve()
      await Promise.allSettled([restoring, ...(stopping ? [stopping] : [])])
      await __awaitLivePreviewIdle()
    }
  })

  it.each(['取流失败', '零字节', '录制抛错', '发送抛错'] as const)('R7：%s 只结束已认领的 100 人，剩下 101 人仍在本次启动完成', async failure => {
    arrangeSuccess()
    const { group } = arrangeBot()
    seedRows(...Array.from({ length: 201 }, (_, index) => ticket('A', `old-${index}`)))
    if (failure === '取流失败') resolveLiveSource.mockResolvedValueOnce({ ok: false, message: '未开播' })
    if (failure === '零字节') recordLiveStream.mockResolvedValueOnce({ success: false, filePath: '/tmp/video/empty.flv', durationMs: 0, bytes: 0 })
    if (failure === '录制抛错') recordLiveStream.mockRejectedValueOnce(new Error('录制失败'))
    if (failure === '发送抛错') group.mockRejectedValueOnce(new Error('发送失败'))
    await restoreLivePreviewQueue()
    await __awaitLivePreviewIdle()
    expect(resolveLiveSource).toHaveBeenCalledTimes(3)
    expect(recordLiveStream).toHaveBeenCalledTimes(failure === '取流失败' ? 2 : 3)
    expect(group).toHaveBeenCalledTimes(failure === '发送抛错' ? 102 : 101)
    expect(fakeDB.releaseRows.mock.calls.map(([, ids]) => ids.length)).toEqual([100, 100, 1])
    expect(Common.removeFile).toHaveBeenCalledTimes(failure === '发送抛错' ? 3 : 2)
    expect(fakeDB.release).not.toHaveBeenCalled()
    expect(rows).toEqual([])
  })

  it('R7：旧批窄删失败保留归属，其他房间腾位补读也不重录失败的 ID', async () => {
    arrangeSuccess()
    const { pickGroup } = arrangeBot()
    const deleting = gate()
    const error = new Error('恢复窄删失败')
    seedRows(ticket('A', 'A-0'), ticket('B', 'B'))
    seedRows(...Array.from({ length: 200 }, (_, index) => ticket('A', `A-${index + 1}`)))
    const failedIds = rows.filter(row => row.roomKey === 'douyin:A').slice(0, 100).map(row => row.id)
    const allSessions = rows.map(row => row.sessionId).sort()
    fakeDB.releaseRows.mockImplementationOnce(async (roomKey, ids) => {
      await deleting.wait()
      return ledger.releaseRows(roomKey, ids)
    })
    const restoring = restoreLivePreviewQueue()
    let idle: Promise<unknown> | undefined
    try {
      expect(await restoring).toBe(2)
      await waitForEntry(deleting)
      expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:A', failedIds)
      idle = __awaitLivePreviewIdle()
      const observed = idle.then(() => undefined, reason => reason)
      deleting.reject(error)
      expect(await observed).toBe(error)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('douyin:A'), error)
      await __awaitLivePreviewIdle()
      expect(rows.map(row => row.id)).toEqual(failedIds)
      expect(pickGroup.mock.calls.map(call => call[0]).sort()).toEqual(allSessions)
      expect(resolveLiveSource.mock.calls.map(call => call[1])).toEqual([
        'https://live.douyin.com/A', 'https://live.douyin.com/B', 'https://live.douyin.com/A', 'https://live.douyin.com/A'
      ])
      expect(fakeDB.releaseRows.mock.calls.map(([, ids]) => ids.length)).toEqual([100, 1, 100, 1])
      expect(fakeDB.releaseRows.mock.calls.slice(1).flatMap(([, ids]) => ids).some(id => failedIds.includes(id))).toBe(false)
      expect(fakeDB.release).not.toHaveBeenCalled()
    } finally {
      deleting.resolve()
      await Promise.allSettled([restoring, ...(idle ? [idle] : [])])
      await Promise.allSettled([__awaitLivePreviewIdle()])
    }
  })

  it('R7：消费后补页失败记录后台错误，idle 仍拒绝原对象且未认领行保留', async () => {
    arrangeSuccess()
    const { group } = arrangeBot()
    const rereading = gate()
    const error = new Error('消费后补页失败')
    const old = seedRows(...Array.from({ length: 101 }, (_, index) => ticket('A', `old-${index}`)))
    fakeDB.pendingPage.mockImplementation(async (afterId, maxId, limit) => {
      if (fakeDB.releaseRows.mock.calls.length > 0) await rereading.wait()
      return ledger.pendingPage(afterId, maxId, limit)
    })
    const restoring = restoreLivePreviewQueue()
    let idle: Promise<void> | undefined
    try {
      expect(await restoring).toBe(1)
      await waitForEntry(rereading)
      expect(group).toHaveBeenCalledTimes(100)
      expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:A', old.slice(0, 100).map(row => row.id))
      expect(rows.map(row => row.id)).toEqual([old[100]!.id])
      idle = __awaitLivePreviewIdle()
      const observed = idle.then(() => undefined, reason => reason)
      rereading.reject(error)
      expect(await observed).toBe(error)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('[直播预览]'), error)
      expect(recordLiveStream).toHaveBeenCalledOnce()
      expect(Common.removeFile).toHaveBeenCalledExactlyOnceWith('/tmp/video/a.flv', true)
      expect(rows.map(row => row.id)).toEqual([old[100]!.id])
      expect(fakeDB.release).not.toHaveBeenCalled()
    } finally {
      rereading.resolve()
      await Promise.allSettled([restoring, ...(idle ? [idle] : [])])
      await Promise.allSettled([__awaitLivePreviewIdle()])
    }
  })

  it('R7：首次恢复后页失败仍拒绝原对象，已认领旧批无需新消息便消费销账', async () => {
    arrangeSuccess()
    const { group } = arrangeBot()
    const nextPage = gate()
    const recording = gate()
    const error = new Error('首次恢复第二页失败')
    const old = seedRows(ticket('A', 'old-A'))
    fakeDB.pendingPage
      .mockImplementationOnce(ledger.pendingPage)
      .mockImplementationOnce(async () => {
        await nextPage.wait()
        return []
      })
    recordLiveStream.mockImplementationOnce(async () => {
      await recording.wait()
      return { success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 100 }
    })
    const restoring = restoreLivePreviewQueue()
    const observed = restoring.then(() => undefined, reason => reason)
    let idle: Promise<void> | undefined
    try {
      await waitForEntry(nextPage)
      expect(fakeDB.pendingPage.mock.calls).toEqual([[0, 1, 100], [1, 1, 100]])
      expect(resolveLiveSource).not.toHaveBeenCalled()
      nextPage.reject(error)
      expect(await observed).toBe(error)
      idle = __awaitLivePreviewIdle()
      expect(await Promise.race([
        recording.entered.then(() => true),
        idle.then(() => false)
      ])).toBe(true)
      expect(recording.wait).toHaveBeenCalledOnce()
      expect(group).not.toHaveBeenCalled()
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      recording.resolve()
      await idle
      expect(resolveLiveSource).toHaveBeenCalledExactlyOnceWith(
        'douyin', 'https://live.douyin.com/A', { douyinQuality: 'SD1', bilibiliQn: 250 }
      )
      expect(group).toHaveBeenCalledExactlyOnceWith({ type: 'video', file: '/tmp/video/a.flv' })
      expect(Common.removeFile).toHaveBeenCalledExactlyOnceWith('/tmp/video/a.flv', true)
      expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:A', old.map(row => row.id))
      expect(fakeDB.enqueue).not.toHaveBeenCalled()
      expect(fakeDB.release).not.toHaveBeenCalled()
      expect(rows).toEqual([])
    } finally {
      nextPage.resolve()
      recording.resolve()
      await Promise.allSettled([restoring, observed, ...(idle ? [idle] : [])])
      await Promise.allSettled([__awaitLivePreviewIdle()])
    }
  })

  it('R6：准入在途时 stop，结算只留账且不认领，下一代才录制发送', async () => {
    arrangeSuccess()
    const { group } = arrangeBot()
    const admitting = gate()
    fakeDB.enqueue.mockImplementationOnce(async item => {
      await admitting.wait()
      return ledger.enqueue(item)
    })
    const started = enqueueLivePreview(event() as never, 'douyin', 'A', 'https://live.douyin.com/A')
    let stopping: Promise<unknown> | undefined
    try {
      await waitForEntry(admitting)
      stopping = stopLivePreviewQueue()
      expect(resolveLiveSource).not.toHaveBeenCalled()
      admitting.resolve()
      await started
      await stopping
      await __awaitLivePreviewIdle()
      expect(rows.map(row => row.id)).toEqual([1])
      expect(recordLiveStream).not.toHaveBeenCalled()
      expect(uploadFile).not.toHaveBeenCalled()
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
      await enqueueLivePreview(event({ groupId: 'late' }) as never, 'douyin', 'A', 'https://live.douyin.com/A')
      expect(fakeDB.enqueue).toHaveBeenCalledTimes(1)
      __resetLivePreviewQueue()
      expect(await restoreLivePreviewQueue()).toBe(1)
      await __awaitLivePreviewIdle()
      expect(recordLiveStream).toHaveBeenCalledTimes(1)
      expect(group).toHaveBeenCalledTimes(1)
      expect(uploadFile).not.toHaveBeenCalled()
      expect(rows).toEqual([])
    } finally {
      admitting.resolve()
      await Promise.allSettled([started, ...(stopping ? [stopping] : [])])
      await __awaitLivePreviewIdle()
    }
  })
})

describe('stopLivePreviewQueue 跨代安全', () => {
  it('关闸后不再起新的消费循环', async () => {
    arrangeSuccess()
    await stopLivePreviewQueue()

    await enqueueLivePreview(event() as never, 'douyin', '123456', 'https://live.douyin.com/123456')

    // 关了闸就不该再录：旧代关闸之后新代才去读账本，两代同时录的窗口就是这样堵上的
    expect(recordLiveStream).not.toHaveBeenCalled()
  })

  it('等正在录的那一项收尾之后才返回', async () => {
    arrangeSuccess()
    const finishRecording = gate()
    const finishCleanup = gate()
    recordLiveStream.mockImplementationOnce(async () => {
      await finishRecording.wait()
      return { success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 3355443 }
    })
    vi.mocked(Common.removeFile).mockImplementationOnce(async () => {
      await finishCleanup.wait()
      return true
    })

    const enqueued = enqueueLivePreview(
      event() as never, 'douyin', '123456', 'https://live.douyin.com/123456'
    )
    let stopped = false
    let stopping: Promise<void> | undefined
    try {
      await enqueued
      // 等录制真的进到 FFmpeg 那一步，而不是数事件循环回合
      await waitForEntry(finishRecording)
      stopping = stopLivePreviewQueue().then(() => { stopped = true })
      // 录制还没结束，stop 不该先返回 —— 先返回就等于新代可以在旧代还在录的时候开工
      expect(stopped).toBe(false)
      finishRecording.resolve()
      await waitForEntry(finishCleanup)
      expect(stopped).toBe(false)
      expect(fakeDB.releaseRows).not.toHaveBeenCalled()
    } finally {
      finishRecording.resolve()
      finishCleanup.resolve()
      await Promise.allSettled([enqueued, ...(stopping ? [stopping] : [])])
      await __awaitLivePreviewIdle()
    }
    expect(stopped).toBe(true)
    expect(fakeDB.releaseRows).toHaveBeenCalledExactlyOnceWith('douyin:123456', [1])
  })

  it('待处理的项丢回账本，新代能原样捡回去', async () => {
    arrangeSuccess()
    const finishRecording = gate()
    recordLiveStream.mockImplementationOnce(async () => {
      await finishRecording.wait()
      return { success: true, filePath: '/tmp/video/a.flv', durationMs: 15000, bytes: 3355443 }
    })

    const enqueued = enqueueLivePreview(event() as never, 'douyin', '111', 'https://live.douyin.com/111')
    let stopping: Promise<number> | undefined
    try {
      await enqueued
      await waitForEntry(finishRecording)
      // 第二个房间排在队里等，它就是「待处理」的那一项
      await enqueueLivePreview(event() as never, 'douyin', '222', 'https://live.douyin.com/222')
      stopping = stopLivePreviewQueue()
      finishRecording.resolve()
      expect(await stopping).toBe(1)
    } finally {
      finishRecording.resolve()
      await Promise.allSettled([enqueued, ...(stopping ? [stopping] : [])])
      await __awaitLivePreviewIdle()
    }

    // 丢掉不等于丢失：那一行在账本里仍是 pending
    expect(rows.some(row => row.roomKey === 'douyin:222')).toBe(true)

    // 新代重新求值相当于一张干净的内存队列，再从账本捡回去
    __resetLivePreviewQueue()
    const restored = await restoreLivePreviewQueue()
    expect(restored).toBeGreaterThanOrEqual(1)
    await __awaitLivePreviewIdle()
  })

  it('__resetLivePreviewQueue 会把闸放回去，否则后续用例全部录不动', async () => {
    arrangeSuccess()
    await stopLivePreviewQueue()
    __resetLivePreviewQueue()
    rows.length = 0

    await enqueueLivePreview(event() as never, 'douyin', '333', 'https://live.douyin.com/333')
    await __awaitLivePreviewIdle()
    expect(recordLiveStream).toHaveBeenCalledTimes(1)
  })
})
