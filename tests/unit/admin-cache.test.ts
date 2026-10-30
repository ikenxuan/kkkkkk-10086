/**
 * `kkkAdmin` 的缓存清理：自动 task 的登记与目录选择、`#kkk删除缓存` 的回复与日志。
 *
 * 清扫函数全部替身，只断言调用参数与回复；`sweepStaleRenderDirs` 不替身会去扫宿主真实的 temp/html。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CommandEvent } from '../../src/types/message'

type SweepResult = { removed: number, skipped: number, failed: number, firstFailure?: { code: string, path: string } }
type RenderSweepResult = { removed: number, failed: number, firstFailure?: { code: string, path: string } }

const doubles = vi.hoisted(() => ({
  app: { removeCache: true },
  sweepDirectory: vi.fn(async (_dir: string, _options: { olderThanMs: number }): Promise<SweepResult> => ({ removed: 0, skipped: 0, failed: 0 })),
  sweepStaleRenderDirs: vi.fn(async (_maxAgeMs: number): Promise<RenderSweepResult> => ({ removed: 0, failed: 0 })),
  resolveImageSendMode: vi.fn(() => 'url')
}))

const DIRS = { video: 'C:/cache/video', images: 'C:/cache/images', danmaku: 'C:/cache/danmaku' }
const MINUTE = 60 * 1000

vi.mock('../../src/module/utils/index', () => ({
  Config: new Proxy({}, { get: (_target, prop) => prop === 'app' ? doubles.app : {} }),
  Render: vi.fn(),
  Version: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' },
  Common: { tempDri: { images: DIRS.images, video: DIRS.video } }
}))
vi.mock('../../src/module/utils/media/cache-sweep', () => ({ sweepDirectory: doubles.sweepDirectory }))
vi.mock('../../src/module/utils/media/image-helper', () => ({ resolveImageSendMode: doubles.resolveImageSendMode }))
vi.mock('../../src/module/utils/react-template/registry', () => ({ sweepStaleRenderDirs: doubles.sweepStaleRenderDirs }))
vi.mock('../../src/module/platform/douyin/parse/danmaku-ass', () => ({ DEFAULT_DANMAKU_TEMP_DIR: DIRS.danmaku }))

/** Yunzai `plugin` 基类的最小替身：把构造参数原样挂到实例上 */
class PluginDouble {
  constructor (options: Record<string, unknown> = {}) {
    Object.assign(this, options)
  }
}

Object.assign(globalThis, { plugin: PluginDouble as unknown as typeof plugin })
globalThis.logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

const { kkkAdmin: KkkAdmin } = await import('../../src/apps/admin')

type AdminTask = { name: string, cron: string, log: boolean, fnc: () => Promise<void> }
const tasksOf = (instance: InstanceType<typeof KkkAdmin>) => (instance as unknown as { task: AdminTask[] }).task

const createEvent = () => {
  const reply = vi.fn(async (_message: unknown) => ({ message_id: 'x' }))
  return { event: { msg: '#kkk删除缓存', reply } as unknown as CommandEvent, reply }
}

const sweptDirs = (): string[] => doubles.sweepDirectory.mock.calls.map(([dir]) => dir)
const warnLines = (): string[] => vi.mocked(logger.warn).mock.calls.map(args => args.join(' '))

/** 按目录给 sweepDirectory 定返回值，没列出的目录返回全 0 */
const sweepReturns = (byDir: Record<string, SweepResult>): void => {
  doubles.sweepDirectory.mockImplementation(async dir => byDir[dir] ?? { removed: 0, skipped: 0, failed: 0 })
}

beforeEach(() => {
  doubles.app.removeCache = true
  doubles.sweepDirectory.mockReset().mockResolvedValue({ removed: 0, skipped: 0, failed: 0 })
  doubles.sweepStaleRenderDirs.mockReset().mockResolvedValue({ removed: 0, failed: 0 })
  doubles.resolveImageSendMode.mockReset().mockReturnValue('url')
  vi.mocked(logger.warn).mockClear()
  vi.mocked(logger.error).mockClear()
  vi.mocked(logger.debug).mockClear()
})

describe('自动清缓存 task', () => {
  it('removeCache 为 false 时不登记', () => {
    doubles.app.removeCache = false
    expect(tasksOf(new KkkAdmin())).toEqual([])
  })

  it('removeCache 为 true 时每 30 分钟跑一次、不打完成日志，name 不变', () => {
    const [task, ...rest] = tasksOf(new KkkAdmin())
    expect(rest).toEqual([])
    expect(task).toMatchObject({ name: '[kkkkkk-10086] 视频缓存自动删除', cron: '0 */30 * * * *', log: false })
  })

  it('url 模式不清 images，video、danmaku 删 2 小时前的，ktr 残留按 1 小时', async () => {
    await tasksOf(new KkkAdmin())[0]!.fnc()

    expect(sweptDirs()).not.toContain(DIRS.images)
    expect(doubles.sweepDirectory).toHaveBeenCalledWith(DIRS.video, { olderThanMs: 120 * MINUTE })
    expect(doubles.sweepDirectory).toHaveBeenCalledWith(DIRS.danmaku, { olderThanMs: 120 * MINUTE })
    expect(doubles.sweepStaleRenderDirs).toHaveBeenCalledWith(60 * MINUTE)
  })

  it('file 模式连 images 一起清', async () => {
    doubles.resolveImageSendMode.mockReturnValue('file')
    await tasksOf(new KkkAdmin())[0]!.fnc()

    expect(doubles.sweepDirectory).toHaveBeenCalledWith(DIRS.images, { olderThanMs: 120 * MINUTE })
  })

  it('全部成功时汇总只打 debug，不打 warn', async () => {
    sweepReturns({ [DIRS.video]: { removed: 3, skipped: 0, failed: 0 } })
    await tasksOf(new KkkAdmin())[0]!.fnc()

    expect(warnLines()).toEqual([])
    expect(vi.mocked(logger.debug)).toHaveBeenCalled()
  })
})

describe('#kkk删除缓存', () => {
  it.each(['url', 'file', 'base64'])('%s 模式下也不清 images，video、danmaku 跳过 10 分钟内的文件', async mode => {
    doubles.resolveImageSendMode.mockReturnValue(mode)
    const { event } = createEvent()

    await new KkkAdmin().deltemp(event)

    expect(sweptDirs()).not.toContain(DIRS.images)
    expect(doubles.sweepDirectory).toHaveBeenCalledWith(DIRS.video, { olderThanMs: 10 * MINUTE })
    expect(doubles.sweepDirectory).toHaveBeenCalledWith(DIRS.danmaku, { olderThanMs: 10 * MINUTE })
    expect(doubles.sweepStaleRenderDirs).toHaveBeenCalledWith(60 * MINUTE)
  })

  it('全为 0 时回没有需要删除的缓存文件', async () => {
    const { event, reply } = createEvent()
    expect(await new KkkAdmin().deltemp(event)).toBe(true)
    expect(reply).toHaveBeenCalledWith('没有需要删除的缓存文件')
  })

  it('只删了文件时回删除数，video、danmaku、ktr 三者相加', async () => {
    sweepReturns({
      [DIRS.video]: { removed: 2, skipped: 0, failed: 0 },
      [DIRS.danmaku]: { removed: 1, skipped: 0, failed: 0 }
    })
    doubles.sweepStaleRenderDirs.mockResolvedValue({ removed: 1, failed: 0 })
    const { event, reply } = createEvent()

    await new KkkAdmin().deltemp(event)

    expect(reply).toHaveBeenCalledWith('已删除 4 个缓存文件')
    expect(warnLines()).toContain(`${DIRS.video}所有文件已删除`)
  })

  it('只删了 1 个 ktr 目录时回已删除 1 个缓存文件', async () => {
    doubles.sweepStaleRenderDirs.mockResolvedValue({ removed: 1, failed: 0 })
    const { event, reply } = createEvent()

    await new KkkAdmin().deltemp(event)

    expect(reply).toHaveBeenCalledWith('已删除 1 个缓存文件')
  })

  it('有跳过时附上跳过数', async () => {
    sweepReturns({ [DIRS.video]: { removed: 2, skipped: 3, failed: 0 } })
    const { event, reply } = createEvent()

    await new KkkAdmin().deltemp(event)

    expect(reply).toHaveBeenCalledWith('已删除 2 个缓存文件，跳过 3 个 10 分钟内仍在使用的文件')
  })

  it('有失败时附上失败数，并打一条带失败数与第一个失败的 code、path 的 warn', async () => {
    sweepReturns({
      [DIRS.video]: { removed: 2, skipped: 0, failed: 1, firstFailure: { code: 'EBUSY', path: 'C:/cache/video/a.mp4' } },
      [DIRS.danmaku]: { removed: 0, skipped: 0, failed: 1, firstFailure: { code: 'EPERM', path: 'C:/cache/danmaku/b.ass' } }
    })
    const { event, reply } = createEvent()

    expect(await new KkkAdmin().deltemp(event)).toBe(true)

    expect(reply).toHaveBeenCalledWith('已删除 2 个缓存文件，2 个删除失败（详见日志）')
    const summary = warnLines().filter(line => line.includes('EBUSY'))
    expect(summary).toHaveLength(1)
    expect(summary[0]).toContain('2')
    expect(summary[0]).toContain('C:/cache/video/a.mp4')
  })

  it('只有 ktr 目录失败时 warn 里带它的 path', async () => {
    doubles.sweepStaleRenderDirs.mockResolvedValue({ removed: 0, failed: 1, firstFailure: { code: 'EBUSY', path: 'C:/temp/html/kkkkkk-10086-ktr-x' } })
    const { event, reply } = createEvent()

    await new KkkAdmin().deltemp(event)

    expect(reply).toHaveBeenCalledWith('已删除 0 个缓存文件，1 个删除失败（详见日志）')
    expect(warnLines().some(line => line.includes('C:/temp/html/kkkkkk-10086-ktr-x'))).toBe(true)
  })

  it('清扫整体出错时仍回复并返回 true，error 日志原文不变', async () => {
    const failure = new Error('boom')
    doubles.sweepStaleRenderDirs.mockRejectedValue(failure)
    const { event, reply } = createEvent()

    expect(await new KkkAdmin().deltemp(event)).toBe(true)

    expect(reply).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith('删除文件时出错:', failure)
  })
})
