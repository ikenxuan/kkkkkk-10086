import { constants } from 'node:buffer'
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AxiosRequestConfig } from 'axios'
import { acquireDownloadSlot, getDownloadBudgetSnapshot, resetDownloadBudget, setDownloadBudgetLimitResolver } from '@/module/utils/Network/DownloadBudget'
import { runMediaTasks } from '@/module/utils/parse/media-tasks'
import { RequestTimeoutError } from '@/module/utils/Network/request-guard'
import { currentMediaDirectories, withMediaScope } from '@/module/utils/cache/media-scope'
import { CacheManager, createCacheLifecycle } from '@/module/utils/cache/workspace'

import type { BaseEvent } from '../../src/module/utils/primitives/types'

/**
 * removeCache 下临时文件名的两个集中出口：视频走 `downloadVideo`，图片走 `processImageUrl`。
 *
 * 调用方给的名字只带毫秒时间戳，同一毫秒开始的两条下载会撞名：视频那条被
 * download-pipeline 当成断点续传、接着别人的字节写；图片那条直接覆盖，发错图。
 * 两条都要求名字里另带随机段，且扩展名仍在末尾。
 */

const state = vi.hoisted(() => ({
  dir: '',
  removeCache: true,
  imageSendMode: 'file',
  /** 每次 `new Networks({ filepath })` 收到的落盘路径；探体积那次不带 filepath，不记 */
  downloadPaths: [] as string[]
}))

const commonMock = vi.hoisted(() => ({
  canEncodeBase64: vi.fn<(byteLength: number) => boolean>().mockReturnValue(true),
  mkdir: vi.fn(async (_directory: string) => true),
  removeFile: vi.fn(async (_filepath: string, _force?: boolean) => true)
}))

const axiosGetMock = vi.hoisted(() => vi.fn(async (url: string, _options?: AxiosRequestConfig) => ({ data: Buffer.from(url) })))

vi.mock('../../src/module/utils/host/Common', async () => {
  const actual = await vi.importActual<typeof import('../../src/module/utils/host/Common')>('../../src/module/utils/host/Common')
  return {
    default: {
      ...commonMock,
      get tempDri () {
        return Reflect.get(Object.getPrototypeOf(actual.default), 'tempDri', {
          traditionalDirectories: { default: state.dir, video: state.dir, images: state.dir }
        })
      }
    }
  }
})

vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    get app () { return { removeCache: state.removeCache } },
    get upload () { return { imageSendMode: state.imageSendMode } },
    request: {}
  },
  resolveProxy: () => false
}))

vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    constructor (options: { filepath?: string }) {
      if (options.filepath !== undefined) state.downloadPaths.push(options.filepath)
    }

    async getHeaders (): Promise<Record<string, string>> { return {} }

    // 只关心落盘路径：在这里断掉，后面的 uploadFile 一步都不走
    async downloadStream (): Promise<never> { throw new Error('下载替身：到此为止') }
  }
}))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', pluginName: 'kkk' }
}))

vi.mock('axios', () => ({
  default: { get: axiosGetMock }
}))

const { downloadVideo } = await import('../../src/module/utils/host/upload')
const { processImageUrl, processImageUrls } = await import('../../src/module/utils/media/image-helper')

state.dir = mkdtempSync(join(tmpdir(), 'kkk-temp-collision-'))

beforeEach(() => {
  state.removeCache = true
  state.imageSendMode = 'file'
  state.downloadPaths.length = 0
  commonMock.canEncodeBase64.mockReset().mockReturnValue(true)
  commonMock.mkdir.mockClear()
  commonMock.removeFile.mockClear()
  axiosGetMock.mockReset().mockImplementation(async url => ({ data: Buffer.from(url) }))
  vi.stubGlobal('logger', { warn: vi.fn() })
})

describe('媒体scope生产目录投影', () => {
  const setupScope = async () => {
    const cacheKey = Symbol.for('kkkkkk-10086.cache.lifecycle')
    const hotKey = Symbol.for('kkkkkk-10086.hot-reload.runtime')
    const globals = globalThis as Record<PropertyKey, unknown>
    const previousCache = globals[cacheKey]
    const previousHot = globals[hotKey]
    const root = await fs.promises.mkdtemp(join(tmpdir(), 'kkk-image-scope-'))
    const lifecycle = createCacheLifecycle()
    const clock = { now: 1000 }
    const manager = new CacheManager({
      htmlRoot: join(root, 'html'),
      mediaRoot: join(root, 'media'),
      lifecycle,
      generation: 0,
      now: () => clock.now,
      policy: { mediaTtlMs: 100, minAgeMs: 0 }
    })
    const workspaces: string[] = []
    const releases: Promise<void>[] = []
    const create = manager.createWorkspace.bind(manager)
    vi.spyOn(manager, 'createWorkspace').mockImplementation(async kind => {
      const workspace = await create(kind)
      workspaces.push(workspace.path)
      return {
        ...workspace,
        release: retainMs => {
          const pending = workspace.release(retainMs)
          releases.push(pending)
          return pending
        }
      }
    })
    const active = async (file: string) => {
      const workspace = dirname(dirname(file))
      const metadata = JSON.parse(await fs.promises.readFile(join(workspace, '.kkk-cache.json'), 'utf8'))
      const owner = JSON.parse(await fs.promises.readFile(join(dirname(workspace), '.kkkkkk-10086-control', metadata.workspaceNonce, 'owner.json'), 'utf8'))
      const stat = await fs.promises.lstat(workspace, { bigint: true })
      expect(owner).toMatchObject({ phase: 'ready', originalName: basename(workspace), workspaceNonce: metadata.workspaceNonce, dev: stat.dev.toString(), ino: stat.ino.toString() })
      expect(metadata).toMatchObject({ dev: owner.dev, ino: owner.ino })
      const leases = await fs.promises.readdir(join(workspace, '.leases'))
      expect(leases).toHaveLength(1)
      const lease = JSON.parse(await fs.promises.readFile(join(workspace, '.leases', leases[0]!), 'utf8'))
      expect(lease.workspaceNonce).toBe(metadata.workspaceNonce)
      expect(lifecycle.responsibilities.get(lease.nonce)).toMatchObject({ state: 'active' })
    }
    const collect = async (files: string[]) => {
      await Promise.all(releases)
      await manager.sweep()
      const controls: string[] = []
      for (const workspace of workspaces) {
        const metadata = JSON.parse(await fs.promises.readFile(join(workspace, '.kkk-cache.json'), 'utf8'))
        expect(metadata).toMatchObject({ lastEndedAt: clock.now, expiresAt: clock.now + 100 })
        const control = join(dirname(workspace), '.kkkkkk-10086-control', metadata.workspaceNonce)
        const owner = JSON.parse(await fs.promises.readFile(join(control, 'owner.json'), 'utf8'))
        controls.push(control, join(dirname(workspace), owner.tombName))
      }
      clock.now += 99
      await manager.sweep()
      for (const file of files) expect(existsSync(file)).toBe(true)
      clock.now += 2
      for (let round = 0; round < 8; round++) await manager.sweep()
      for (const target of [...workspaces, ...controls]) expect(existsSync(target)).toBe(false)
      expect(lifecycle.responsibilities.size).toBe(0)
    }
    const close = async () => {
      await Promise.allSettled(releases)
      await manager.close()
      if (previousCache === undefined) delete globals[cacheKey]
      else globals[cacheKey] = previousCache
      if (previousHot === undefined) delete globals[hotKey]
      else globals[hotKey] = previousHot
      await fs.promises.rm(root, { recursive: true, force: true })
    }
    return { root, manager, clock, workspaces, active, collect, close }
  }

  it('T03 真实image-helper跨await与重试沿用父目录，嵌套独立scope恢复且写前登记', async () => {
    const test = await setupScope()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { default: common } = await import('@/module/utils/host/Common')
    const recorded: string[] = []
    const urls = ['https://img.example.test/retry.jpg', 'https://img.example.test/retry.jpg', 'https://img.example.test/nested.jpg']
    const context = {
      signal: new AbortController().signal,
      onTempFile: (filepath: string) => {
        expect(existsSync(filepath)).toBe(false)
        expect(test.manager.isManaged(filepath)).toBe(true)
        recorded.push(filepath)
      }
    }
    try {
      const defaultPath = common.tempDri.default
      await withMediaScope(test.manager, async () => {
        const parent = common.tempDri
        expect(parent.default).toBe(defaultPath)
        expect(parent.video).toBe(currentMediaDirectories()?.video)
        expect(parent.images).toBe(currentMediaDirectories()?.images)
        const first = await processImageUrl(urls[0]!, 'scope', 0, {}, context)
        expect(first).toBe(`file://${recorded[0]}`)
        const second = await processImageUrl(urls[1]!, 'scope', 0, {}, context)
        expect(second).toBe(`file://${recorded[1]}`)
        expect(dirname(recorded[0]!)).toBe(parent.images)
        expect(dirname(recorded[1]!)).toBe(parent.images)
        expect(recorded[0]).not.toBe(recorded[1])
        await test.active(recorded[0]!)
        await withMediaScope(test.manager, async () => {
          expect(common.tempDri.images).not.toBe(parent.images)
          expect(common.tempDri.default).toBe(defaultPath)
          await processImageUrl(urls[2]!, 'scope', 0, {}, context)
          await test.active(recorded[2]!)
        })
        expect(common.tempDri).toEqual(parent)
        expect(test.workspaces).toHaveLength(2)
      })
      expect(recorded).toHaveLength(3)
      expect(recorded.map(filepath => readFileSync(filepath, 'utf8'))).toEqual(urls)
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      await test.collect(recorded)
    } finally {
      await test.close()
      vi.useRealTimers()
    }
  })

  it('T03 scope内半写跨守卫返回仍受保护，迟到写失败后才起算TTL', async () => {
    const test = await setupScope()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const writing = Promise.withResolvers<void>()
    const writeGate = Promise.withResolvers<void>()
    const disposed = Promise.withResolvers<void>()
    let filepath = ''
    let raw: Promise<string> | undefined
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async target => {
      filepath = String(target)
      writeFileSync(filepath, '半写')
      writing.resolve()
      await writeGate.promise
      throw new Error('半写失败')
    })
    const execution = withMediaScope(test.manager, () => runMediaTasks({
      image: {
        prepareTimeoutMs: 50,
        prepare: async signal => {
          raw = processImageUrl('https://img.example.test/partial.jpg', 'scope', 0, {}, {
            signal,
            onTempFile: target => {
              expect(existsSync(target)).toBe(false)
              expect(test.manager.isManaged(target)).toBe(true)
            }
          })
          try {
            await raw
          } finally {
            disposed.resolve()
          }
          return { send: async () => {} }
        }
      }
    }))
    const observed = execution.catch(error => error)
    try {
      await Promise.race([writing.promise, observed])
      await vi.advanceTimersByTimeAsync(50)
      expect(await observed).toMatchObject({ errors: [expect.objectContaining({ code: 'ERR_REQUEST_TIMEOUT' })] })
      test.clock.now += 1000
      await test.manager.sweep()
      expect(readFileSync(filepath, 'utf8')).toBe('半写')
      await test.active(filepath)
      writeGate.resolve()
      await disposed.promise
      await Promise.allSettled([raw])
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      await test.collect([filepath])
    } finally {
      writeGate.resolve()
      await Promise.allSettled([raw, execution, observed])
      await test.close()
      vi.useRealTimers()
    }
  })

  it('T04 存档遮断父scope，保留传统命名和内容且不新增owner', async () => {
    const test = await setupScope()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { default: common } = await import('@/module/utils/host/Common')
    const traditional = common.tempDri
    const archiveFiles: string[] = []
    const parentFiles: string[] = []
    commonMock.mkdir.mockImplementation(async directory => {
      await fs.promises.mkdir(directory, { recursive: true })
      return true
    })
    try {
      await withMediaScope(test.manager, async () => {
        const parent = common.tempDri
        const parentFile = join(parent.images, 'parent.jpg')
        writeFileSync(parentFile, '父任务')
        parentFiles.push(parentFile)
        state.removeCache = false
        await withMediaScope(undefined, async () => {
          expect(currentMediaDirectories()).toBeUndefined()
          expect(common.tempDri).toEqual(traditional)
          const uri = await processImageUrl('https://img.example.test/archive.jpg', 'archive', 0)
          const file = uri.slice('file://'.length)
          archiveFiles.push(file)
          expect(dirname(file)).toBe(state.dir)
          expect(basename(file)).toBe('archive_0.jpg')
          expect(readFileSync(file, 'utf8')).toBe('https://img.example.test/archive.jpg')
          expect(test.manager.isManaged(file)).toBe(false)
        })
        expect(common.tempDri).toEqual(parent)
        expect(test.workspaces).toHaveLength(1)
        await test.active(parentFile)
      })
      expect(vi.getTimerCount()).toBe(0)
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      await test.collect(parentFiles)
      for (const file of archiveFiles) expect(readFileSync(file, 'utf8')).toBe('https://img.example.test/archive.jpg')
    } finally {
      commonMock.mkdir.mockReset().mockResolvedValue(true)
      await test.close()
      vi.useRealTimers()
    }
  })
})

describe('S2 受管普通图片', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    resetDownloadBudget()
    setDownloadBudgetLimitResolver(() => 2)
    commonMock.removeFile.mockImplementation(async filepath => {
      rmSync(filepath, { force: true })
      return true
    })
  })

  afterEach(() => {
    resetDownloadBudget()
    commonMock.removeFile.mockReset().mockResolvedValue(true)
  })

  it('T02 等下载槽也计入120秒，排队超时不启动axios', async () => {
    const slots = await Promise.all([acquireDownloadSlot(), acquireDownloadSlot()])
    const notify = vi.fn()
    const url = 'https://img.example.test/queued.jpg'
    const task = processImageUrl(url, 'queued', 0, {}, {
      signal: new AbortController().signal,
      onDownloadTimeout: notify
    })
    try {
      expect(getDownloadBudgetSnapshot().buckets.find(bucket => bucket.bucket === 'default')?.queued).toBe(1)
      await vi.advanceTimersByTimeAsync(119999)
      expect(axiosGetMock).not.toHaveBeenCalled()
      expect(notify).not.toHaveBeenCalled()
      expect(getDownloadBudgetSnapshot().buckets.find(bucket => bucket.bucket === 'default')?.queued).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(getDownloadBudgetSnapshot().buckets.find(bucket => bucket.bucket === 'default')?.queued).toBe(0)
      expect(await task).toBe(url)
      expect(axiosGetMock).not.toHaveBeenCalled()
      expect(notify).toHaveBeenCalledTimes(1)
    } finally {
      for (const slot of slots) slot.release()
      await task
    }
  })

  it.each([
    { reject: false, parent: false },
    { reject: true, parent: false },
    { reject: false, parent: true },
    { reject: true, parent: true }
  ])('T02 传输超时等原下载 reject=$reject parent=$parent，再决定回退', async ({ reject, parent }) => {
    const entered = Promise.withResolvers<void>()
    const completion = Promise.withResolvers<Awaited<ReturnType<typeof axiosGetMock>>>()
    const controller = new AbortController()
    const reason = new Error('父准备已取消')
    const notify = vi.fn()
    const write = vi.spyOn(fs.promises, 'writeFile')
    const url = 'https://img.example.test/pending.jpg'
    let signal: AxiosRequestConfig['signal']
    let settled = false
    axiosGetMock.mockImplementationOnce((_url, options) => {
      signal = options?.signal
      entered.resolve()
      return completion.promise
    })
    const task = processImageUrl(url, 'pending', 0, { Referer: 'https://example.test/' }, {
      signal: controller.signal,
      onDownloadTimeout: notify
    })
    const observed = task.then(value => { settled = true; return { value } }, error => { settled = true; return { error } })
    try {
      await entered.promise
      expect(axiosGetMock.mock.calls[0]?.[1]?.headers).toMatchObject({ Referer: 'https://example.test/' })
      await vi.advanceTimersByTimeAsync(119999)
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(signal?.aborted).toBe(true)
      if (parent) controller.abort(reason)
      await vi.advanceTimersByTimeAsync(5001)
      expect(settled).toBe(false)
      expect(write).not.toHaveBeenCalled()
      expect(notify).not.toHaveBeenCalled()
      expect(axiosGetMock).toHaveBeenCalledTimes(1)
      if (reject) completion.reject(new Error('传输退出'))
      else completion.resolve({ data: Buffer.from('late') })
      expect(await observed).toEqual(parent ? { error: reason } : { value: url })
      expect(notify).toHaveBeenCalledTimes(parent ? 0 : 1)
      expect(write).not.toHaveBeenCalled()
      if (!parent) {
        expect(await processImageUrl('https://img.example.test/next.jpg', 'next', 1, {}, {
          signal: controller.signal
        })).toMatch(/^file:\/\//)
        expect(axiosGetMock).toHaveBeenCalledTimes(2)
      }
    } finally {
      completion.resolve({ data: Buffer.from('late') })
      await observed
    }
  })

  it('T02/T10 普通失败和URL直返不通知，父取消阻止直返', async () => {
    const notify = vi.fn()
    const controller = new AbortController()
    const context = { signal: controller.signal, onDownloadTimeout: notify }
    axiosGetMock.mockRejectedValueOnce(new Error('普通下载失败'))
    expect(await processImageUrl('https://img.example.test/fail.jpg', 'fail', 0, {}, context)).toBe('https://img.example.test/fail.jpg')
    state.imageSendMode = 'url'
    expect(await processImageUrl('https://img.example.test/direct.jpg', 'direct', 0, {}, context)).toBe('https://img.example.test/direct.jpg')
    expect(notify).not.toHaveBeenCalled()
    const reason = new Error('父取消')
    controller.abort(reason)
    await expect(processImageUrl('https://img.example.test/direct.jpg', 'direct', 0, {}, context)).rejects.toBe(reason)
    expect(axiosGetMock).toHaveBeenCalledTimes(1)
  })

  it('T02 普通下载失败即使带超时错误类型也不是本张期限通知', async () => {
    const notify = vi.fn()
    const url = 'https://img.example.test/upstream-timeout.jpg'
    axiosGetMock.mockRejectedValueOnce(new RequestTimeoutError(30000))
    expect(await processImageUrl(url, 'upstream', 0, {}, {
      signal: new AbortController().signal,
      onDownloadTimeout: notify
    })).toBe(url)
    expect(notify).not.toHaveBeenCalled()
    expect(axiosGetMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    { mode: 'url', input: 'https://img.example.test/direct.jpg', expected: 'https://img.example.test/direct.jpg' },
    { mode: 'base64', input: 'base64://YWJj', expected: 'base64://YWJj' },
    { mode: 'base64', input: 'file://source.jpg', expected: 'file://source.jpg' },
    { mode: 'base64', input: 'data:image/jpeg;base64,YWJj', expected: 'base64://YWJj' }
  ])('T10 $input 受管直返或本地编码不创建下载timer', async ({ mode, input, expected }) => {
    state.imageSendMode = mode
    const onTempFile = vi.fn()
    const onDownloadTimeout = vi.fn()
    expect(await processImageUrl(input, 'direct', 0, {}, {
      signal: new AbortController().signal, onTempFile, onDownloadTimeout
    })).toBe(expected)
    expect(axiosGetMock).not.toHaveBeenCalled()
    expect(onTempFile).not.toHaveBeenCalled()
    expect(onDownloadTimeout).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    { mode: 'file', reject: false },
    { mode: 'file', reject: true },
    { mode: 'base64', reject: false },
    { mode: 'base64', reject: true }
  ])('T08 $mode 文件交S1后，原send reject=$reject 前不清理', async ({ mode, reject }) => {
    state.imageSendMode = mode
    commonMock.canEncodeBase64.mockReturnValue(false)
    const paths: string[] = []
    const prepared = Promise.withResolvers<void>()
    const continuePrepare = Promise.withResolvers<void>()
    const sending = Promise.withResolvers<void>()
    const sendExit = Promise.withResolvers<void>()
    const disposed = Promise.withResolvers<void>()
    const writeFile = fs.promises.writeFile
    const write = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      expect(paths).toContain(args[0])
      await writeFile(...args)
    })
    const dispose = vi.fn(async () => {
      for (const filepath of paths) await commonMock.removeFile(filepath, true)
      disposed.resolve()
    })
    const task = runMediaTasks({
      image: {
        prepareTimeoutMs: 2_000_000,
        prepare: async signal => {
          await processImageUrl('https://img.example.test/owned.jpg', 'owned', 0, {}, {
            signal,
            onTempFile: filepath => { paths.push(filepath) }
          })
          prepared.resolve()
          await continuePrepare.promise
          return {
            send: async () => { sending.resolve(); await sendExit.promise },
            dispose
          }
        }
      }
    })
    const observed = task.catch((error: unknown) => error)
    try {
      await prepared.promise
      expect(paths).toHaveLength(1)
      expect(write).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(600001)
      expect(paths.every(filepath => existsSync(filepath))).toBe(true)
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      continuePrepare.resolve()
      await sending.promise
      await vi.advanceTimersByTimeAsync(60000)
      const result = await observed
      expect(result).toBeInstanceOf(AggregateError)
      if (!(result instanceof AggregateError)) throw new Error('缺少发送超时结果')
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]).toMatchObject({ timeoutMs: 60000 })
      expect(dispose).not.toHaveBeenCalled()
      expect(paths.every(filepath => existsSync(filepath))).toBe(true)
      if (reject) sendExit.reject(new Error('发送迟到失败'))
      else sendExit.resolve()
      await disposed.promise
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(commonMock.removeFile.mock.calls).toEqual(paths.map(filepath => [filepath, true]))
      expect(paths.every(filepath => !existsSync(filepath))).toBe(true)
    } finally {
      continuePrepare.resolve()
      sendExit.resolve()
      await observed
      await Promise.allSettled(dispose.mock.results.map(result => result.value))
    }
  })

  it.each([
    { mode: 'file', reject: false },
    { mode: 'file', reject: true },
    { mode: 'base64', reject: false },
    { mode: 'base64', reject: true }
  ])('T09 $mode write reject=$reject 前登记，父取消等写完后由prepare清理', async ({ mode, reject }) => {
    state.imageSendMode = mode
    commonMock.canEncodeBase64.mockReturnValue(false)
    const controller = new AbortController()
    const reason = new Error('写入期间父取消')
    const entered = Promise.withResolvers<void>()
    const completion = Promise.withResolvers<void>()
    const paths: string[] = []
    const send = vi.fn()
    let registeredBeforeWrite = false
    const write = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async filepath => {
      if (typeof filepath !== 'string') throw new Error('需要文件路径')
      registeredBeforeWrite = paths.includes(filepath)
      writeFileSync(filepath, 'partial')
      entered.resolve()
      await completion.promise
    })
    let settled = false
    const task = (async () => {
      try {
        await processImageUrl('https://img.example.test/write.jpg', 'write', 0, {}, {
          signal: controller.signal,
          onTempFile: filepath => { paths.push(filepath) }
        })
        send()
      } catch (error) {
        for (const filepath of paths) await commonMock.removeFile(filepath, true)
        throw error
      }
    })()
    const observed = task.then(() => { settled = true; return undefined }, error => { settled = true; return error })
    try {
      await entered.promise
      expect(registeredBeforeWrite).toBe(true)
      expect(paths).toHaveLength(1)
      controller.abort(reason)
      await vi.advanceTimersByTimeAsync(600001)
      expect(settled).toBe(false)
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      expect(paths.every(filepath => existsSync(filepath))).toBe(true)
      if (reject) completion.reject(new Error('部分写入失败'))
      else completion.resolve()
      expect(await observed).toBe(reason)
      expect(send).not.toHaveBeenCalled()
      expect(write).toHaveBeenCalledTimes(1)
      expect(commonMock.removeFile.mock.calls).toEqual(paths.map(filepath => [filepath, true]))
      expect(paths.every(filepath => !existsSync(filepath))).toBe(true)
    } finally {
      completion.resolve()
      await observed
    }
  })

  it('T09 批量父取消等待兄弟write也退出后再交还清理责任', async () => {
    const controller = new AbortController()
    const reason = new Error('整批取消')
    const entered = Promise.withResolvers<void>()
    const writes = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const paths: string[] = []
    let writing = 0
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async filepath => {
      if (typeof filepath !== 'string') throw new Error('需要文件路径')
      writeFileSync(filepath, 'partial')
      const completion = writes[writing++]
      if (writing === 2) entered.resolve()
      await completion?.promise
    })
    let settled = false
    const task = processImageUrls(['https://img.example.test/a.jpg', 'https://img.example.test/b.jpg'], 'batch', {}, {
      signal: controller.signal,
      onTempFile: filepath => { paths.push(filepath) }
    }).catch(async error => {
      for (const filepath of paths) await commonMock.removeFile(filepath, true)
      throw error
    })
    const observed = task.then(value => { settled = true; return { value } }, error => { settled = true; return { error } })
    try {
      await entered.promise
      expect(paths).toHaveLength(2)
      controller.abort(reason)
      writes[0]?.reject(new Error('第一张退出'))
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      expect(paths.every(filepath => existsSync(filepath))).toBe(true)
      writes[1]?.resolve()
      expect(await observed).toEqual({ error: reason })
      expect(commonMock.removeFile.mock.calls).toEqual(paths.map(filepath => [filepath, true]))
    } finally {
      for (const completion of writes) completion.resolve()
      await observed
    }
  })

  it.each([false, true])('T10 仅signal=%s 仍在600000ms由旧timer清理', async managed => {
    const uri = await processImageUrl('https://img.example.test/timer.jpg', 'timer', 0, {}, managed
      ? { signal: new AbortController().signal }
      : undefined)
    const filepath = uri.slice('file://'.length)
    await vi.advanceTimersByTimeAsync(599999)
    expect(existsSync(filepath)).toBe(true)
    expect(commonMock.removeFile).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(commonMock.removeFile).toHaveBeenCalledExactlyOnceWith(filepath, true, expect.objectContaining({
      dev: expect.any(BigInt),
      ino: expect.any(BigInt),
      birthtimeNs: expect.any(BigInt),
      ctimeNs: expect.any(BigInt),
      mtimeNs: expect.any(BigInt),
      size: expect.any(BigInt)
    }))
    expect(existsSync(filepath)).toBe(false)
  })

  it('T10 原文件不登记；本地副本仅接管新路径；removeCache=false不登记不删', async () => {
    const source = join(state.dir, 'managed-source.jpg')
    writeFileSync(source, 'source')
    const onTempFile = vi.fn()
    const context = { signal: new AbortController().signal, onTempFile }
    expect(await processImageUrl(`file://${source}`, 'source', 0, {}, context)).toBe(`file://${source}`)
    expect(onTempFile).not.toHaveBeenCalled()
    const copy = await processImageUrl(source, 'copy', 0, {}, context)
    expect(copy).not.toBe(`file://${source}`)
    expect(onTempFile).toHaveBeenCalledExactlyOnceWith(copy.slice('file://'.length))
    onTempFile.mockClear()
    state.removeCache = false
    const archived = await processImageUrl('https://img.example.test/archive.jpg', 'archive', 0, {}, context)
    expect(onTempFile).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(600001)
    expect(commonMock.removeFile).not.toHaveBeenCalled()
    expect([source, copy.slice(7), archived.slice(7)].every(filepath => existsSync(filepath))).toBe(true)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

afterAll(() => {
  rmSync(state.dir, { recursive: true, force: true })
})

/** 同一毫秒里两个调用方拼出来的同一个名字 */
const TIMESTAMP_TITLE = 'tmp_1793111173670.mp4'

const runDownload = async (title: { timestampTitle?: string, originTitle?: string }): Promise<void> => {
  await expect(downloadVideo({} as BaseEvent, { video_url: 'https://cdn.example.test/v.mp4', title })).rejects.toThrow('下载替身')
}

describe('downloadVideo 的临时文件名', () => {
  it('同一个 timestampTitle 的两次下载落到两个路径，扩展名仍在末尾', async () => {
    await runDownload({ timestampTitle: TIMESTAMP_TITLE })
    await runDownload({ timestampTitle: TIMESTAMP_TITLE })

    const [first, second] = state.downloadPaths
    expect(state.downloadPaths).toHaveLength(2)
    expect(first).not.toBe(second)
    for (const filepath of [first, second]) {
      expect(dirname(filepath)).toBe(state.dir)
      expect(basename(filepath)).toMatch(/^tmp_1793111173670_[0-9a-f-]{36}\.mp4$/)
    }
  })

  it('removeCache 关闭时按作品标题存档，不带随机段', async () => {
    state.removeCache = false

    await runDownload({ timestampTitle: TIMESTAMP_TITLE, originTitle: '作品标题' })

    expect(state.downloadPaths).toEqual([join(state.dir, '作品标题')])
  })
})

describe('processImageUrl 的临时文件名', () => {
  it('同一毫秒、同一序号的两张图落到两个文件，内容互不覆盖', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] })
    vi.setSystemTime(new Date('2026-10-27T10:00:00Z'))
    try {
      const [first, second] = await Promise.all([
        processImageUrl('https://img.example.test/first.jpg', 'title', 0),
        processImageUrl('https://img.example.test/second.jpg', 'title', 0)
      ])

      expect(first).not.toBe(second)
      for (const [uri, url] of [[first, 'https://img.example.test/first.jpg'], [second, 'https://img.example.test/second.jpg']]) {
        expect(uri.startsWith('file://')).toBe(true)
        const filepath = uri.slice('file://'.length)
        expect(basename(filepath)).toMatch(new RegExp(`^tmp_${Date.now()}_[0-9a-f-]{36}_0\\.jpg$`))
        expect(readFileSync(filepath, 'utf8')).toBe(url)
      }
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('I1 processImageUrl 的原文件归属', () => {
  it.each([false, true])('原文件可编码=%s 时先按 stat 判断，不接管调用者文件', async encodable => {
    state.imageSendMode = 'base64'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const source = join(state.dir, `caller_${encodable}.jpg`)
    const bytes = Buffer.from('abc')
    writeFileSync(source, bytes)
    const byteLimit = Math.floor((constants.MAX_STRING_LENGTH - 9) / 4) * 3
    const fileSize = encodable ? byteLimit : byteLimit + 1
    const stats = Object.assign(fs.statSync(source), { size: fileSize })
    const stat = vi.spyOn(fs, 'statSync').mockReturnValue(stats)
    const asyncStat = vi.spyOn(fs.promises, 'stat').mockResolvedValue(stats)
    const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValue(bytes)
    const syncRead = vi.spyOn(fs, 'readFileSync').mockReturnValue(bytes)
    const write = vi.spyOn(fs.promises, 'writeFile')
    const encode = vi.spyOn(bytes, 'toString')
    const warn = vi.spyOn(logger, 'warn')
    commonMock.canEncodeBase64.mockReturnValue(encodable)

    expect(await processImageUrl(source, 'caller')).toBe(encodable ? 'base64://YWJj' : `file://${source}`)
    expect([...stat.mock.calls, ...asyncStat.mock.calls].map(([filepath]) => filepath)).toEqual([source])
    expect(commonMock.canEncodeBase64.mock.calls).toEqual(encodable ? [[fileSize], [bytes.length]] : [[fileSize]])
    expect(read).toHaveBeenCalledTimes(encodable ? 1 : 0)
    if (encodable) {
      expect(read).toHaveBeenCalledWith(source)
      expect(commonMock.canEncodeBase64.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0])
    }
    expect(syncRead).not.toHaveBeenCalled()
    expect(axiosGetMock).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(commonMock.mkdir).not.toHaveBeenCalled()
    expect(encode).toHaveBeenCalledTimes(encodable ? 1 : 0)
    expect(warn).toHaveBeenCalledTimes(encodable ? 0 : 1)
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(commonMock.removeFile).not.toHaveBeenCalled()
    expect(existsSync(source)).toBe(true)
  })

  it.each([
    { mode: 'url', input: 'https://img.example.test/unchanged.jpg' },
    { mode: 'base64', input: 'base64://YWJj' },
    { mode: 'base64', input: 'file://caller.jpg' },
    { mode: 'base64', input: '' }
  ])('$mode 下 $input 保持直通', async ({ mode, input }) => {
    state.imageSendMode = mode
    const stat = vi.spyOn(fs, 'statSync')
    const asyncStat = vi.spyOn(fs.promises, 'stat')
    const read = vi.spyOn(fs.promises, 'readFile')
    const write = vi.spyOn(fs.promises, 'writeFile')

    expect(await processImageUrl(input, 'unchanged')).toBe(input)
    expect(stat).not.toHaveBeenCalled()
    expect(asyncStat).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(axiosGetMock).not.toHaveBeenCalled()
    expect(commonMock.canEncodeBase64).not.toHaveBeenCalled()
    expect(commonMock.removeFile).not.toHaveBeenCalled()
  })
})

describe('I2/I3 processImageUrl 的超限 Buffer 落盘', () => {
  it('两个下载 Buffer 各写一次且不编码，临时路径和内容互不覆盖', async () => {
    state.imageSendMode = 'base64'
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date('2026-11-19T10:00:00Z'))
    commonMock.canEncodeBase64.mockReturnValue(false)
    const firstBytes = Buffer.from('first')
    const secondBytes = Buffer.from('second')
    axiosGetMock.mockResolvedValueOnce({ data: firstBytes }).mockResolvedValueOnce({ data: secondBytes })
    const from = vi.spyOn(Buffer, 'from')
    const encode = vi.spyOn(Buffer.prototype, 'toString')
    const firstWriteCompletion = Promise.withResolvers<void>()
    const writeFile = fs.promises.writeFile
    const write = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args)
      if (Buffer.isBuffer(args[1]) && args[1].equals(firstBytes)) await firstWriteCompletion.promise
    })
    const warn = vi.spyOn(logger, 'warn')
    const urls = ['https://img.example.test/first.jpg', 'https://img.example.test/second.jpg']
    const tasks = urls.map(url => processImageUrl(url, 'title', 0))
    try {
      await tasks[1]
      expect(vi.getTimerCount()).toBe(1)
      firstWriteCompletion.resolve()
      const results = await Promise.all(tasks)

      expect(commonMock.canEncodeBase64.mock.calls).toEqual([[firstBytes.length], [secondBytes.length]])
      expect(write).toHaveBeenCalledTimes(2)
      expect(commonMock.mkdir).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenCalledTimes(2)
      expect(axiosGetMock).toHaveBeenCalledTimes(2)
      expect(encode.mock.calls.filter(([encoding]) => encoding === 'base64')).toEqual([])
      expect(results[0]).not.toBe(results[1])
      for (const [index, uri] of results.entries()) {
        expect(uri.startsWith('file://')).toBe(true)
        const filepath = uri.slice('file://'.length)
        const bytes = index === 0 ? firstBytes : secondBytes
        const downloaded = from.mock.results[from.mock.calls.findIndex(([input]) => Object.is(input, bytes))]
        expect(downloaded?.type).toBe('return')
        expect(write.mock.calls.filter(([target]) => target === filepath)).toHaveLength(1)
        expect(write.mock.calls.find(([target]) => target === filepath)?.[1]).toBe(downloaded?.value)
        expect(basename(filepath)).toMatch(new RegExp(`^tmp_${Date.now()}_[0-9a-f-]{36}_0\\.jpg$`))
        expect(readFileSync(filepath)).toEqual(bytes)
      }
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1)
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(commonMock.removeFile).toHaveBeenCalledTimes(2)
      expect(commonMock.removeFile.mock.calls).toEqual([results[1], results[0]].map(uri => [uri.slice('file://'.length), true, expect.objectContaining({
        dev: expect.any(BigInt),
        ino: expect.any(BigInt),
        birthtimeNs: expect.any(BigInt),
        ctimeNs: expect.any(BigInt),
        mtimeNs: expect.any(BigInt),
        size: expect.any(BigInt)
      })]))
    } finally {
      firstWriteCompletion.resolve()
      await Promise.allSettled(tasks)
      await Promise.allSettled(commonMock.removeFile.mock.results
        .filter(result => result.type === 'return')
        .map(result => result.value))
      vi.useRealTimers()
    }
  })

  it.each([
    { removeCache: true, reject: false },
    { removeCache: false, reject: false },
    { removeCache: true, reject: true },
    { removeCache: false, reject: true }
  ])('writeFile reject=$reject、removeCache=$removeCache 时清理倒计时始于 settle', async ({ removeCache, reject }) => {
    state.imageSendMode = 'base64'
    state.removeCache = removeCache
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    commonMock.canEncodeBase64.mockReturnValue(false)
    const url = 'https://img.example.test/partial.jpg'
    const bytes = Buffer.from('partial')
    axiosGetMock.mockResolvedValueOnce({ data: bytes })
    const writing = Promise.withResolvers<void>()
    const completion = Promise.withResolvers<void>()
    const failure = new Error('half-write rejected')
    const write = vi.spyOn(fs.promises, 'writeFile').mockImplementation((filepath) => {
      if (typeof filepath !== 'string') throw new Error('未收到图片落盘路径')
      writeFileSync(filepath, bytes.subarray(0, 2))
      writing.resolve()
      return completion.promise
    })
    const warn = vi.spyOn(logger, 'warn')
    const encode = vi.spyOn(Buffer.prototype, 'toString')
    const task = processImageUrl(url, 'partial', 0)
    try {
      expect(await Promise.race([
        writing.promise.then(() => 'writing'),
        task.then(() => 'settled')
      ])).toBe('writing')
      const filepath = write.mock.calls[0]?.[0]
      expect(typeof filepath).toBe('string')
      if (typeof filepath !== 'string') throw new Error('未收到图片落盘路径')
      expect(readFileSync(filepath)).toEqual(bytes.subarray(0, 2))
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1)
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      if (reject) completion.reject(failure)
      else completion.resolve()

      expect(await task).toBe(reject ? url : `file://${filepath}`)
      expect(write).toHaveBeenCalledTimes(1)
      expect(write.mock.calls[0]?.[1]).toEqual(bytes)
      expect(commonMock.canEncodeBase64).toHaveBeenCalledExactlyOnceWith(bytes.length)
      expect(encode.mock.calls.filter(([encoding]) => encoding === 'base64')).toEqual([])
      expect(warn).toHaveBeenCalledTimes(reject ? 2 : 1)
      if (reject) expect(warn).toHaveBeenCalledWith('[ImageHelper] 图片处理失败，回退原始地址: half-write rejected')
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1)
      expect(commonMock.removeFile).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      const expectedIdentity = expect.objectContaining({
        dev: expect.any(BigInt),
        ino: expect.any(BigInt),
        birthtimeNs: expect.any(BigInt),
        ctimeNs: expect.any(BigInt),
        mtimeNs: expect.any(BigInt),
        size: expect.any(BigInt)
      })
      expect(commonMock.removeFile.mock.calls).toEqual(removeCache ? [[filepath, true, expectedIdentity]] : [])
    } finally {
      completion.resolve()
      await task
      await Promise.allSettled(commonMock.removeFile.mock.results
        .filter(result => result.type === 'return')
        .map(result => result.value))
      vi.useRealTimers()
    }
  })

  it('裸路径 stat 失败保留原输入与错误日志，不清理调用者文件', async () => {
    state.imageSendMode = 'base64'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const source = join(state.dir, 'stat-failure.jpg')
    writeFileSync(source, 'abc')
    const failure = new Error('image stat rejected')
    vi.spyOn(fs, 'statSync').mockImplementation(() => { throw failure })
    vi.spyOn(fs.promises, 'stat').mockRejectedValue(failure)
    const read = vi.spyOn(fs.promises, 'readFile')
    const write = vi.spyOn(fs.promises, 'writeFile')
    const warn = vi.spyOn(logger, 'warn')

    expect(await processImageUrl(source, 'caller')).toBe(source)
    expect(warn).toHaveBeenCalledExactlyOnceWith('[ImageHelper] 图片处理失败，回退原始地址: image stat rejected')
    expect(read).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(axiosGetMock).not.toHaveBeenCalled()
    expect(commonMock.canEncodeBase64).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(commonMock.removeFile).not.toHaveBeenCalled()
    expect(existsSync(source)).toBe(true)
  })
})
