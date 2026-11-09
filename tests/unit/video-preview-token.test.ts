import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 预览按令牌寻址的护栏。三条预览路由不鉴权（聊天里给人直接点开），访问控制只剩令牌本身：
 *
 * - 磁盘文件名可被枚举或泄露（不删缓存时就是作品标题，重命名日志里也会打出来），不能当访问凭据；
 * - 以前没登记的文件名会回落到临时目录里找，临时目录里谁的文件都能按名字拉走。
 */

// Tools 在模块求值时就按 TempPath 定死临时目录，所以目录要在 hoisted 里先建好；不替换的话视频会写进仓库真实的 temp/
const state = await vi.hoisted(async () => {
  const [nodeFs, nodePath, nodeOs] = await Promise.all([import('node:fs'), import('node:path'), import('node:os')])
  const clientPath = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'kkk-preview-'))
  return { clientPath, tempPath: nodePath.join(clientPath, 'temp') }
})

vi.mock('../../src/dir', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/dir')>(),
  TempPath: state.tempPath
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { Theme: 0, removeCache: false } }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class NetworksMock {}
}))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginName: 'preview-test' }
}))

// 故意不 mock Base：Common 一旦在求值期碰到 Base，就会带进 amagi-client 与 runtime/config 顶层 await 这批宿主求值，收集期直接失败
const { default: Common } = await import('../../src/module/utils/host/Common')

const writeVideo = (name: string): string => {
  fs.mkdirSync(Common.tempDri.video, { recursive: true })
  const file = join(Common.tempDri.video, name)
  fs.writeFileSync(file, '0123456789')
  return file
}

afterAll(() => {
  fs.rmSync(state.clientPath, { recursive: true, force: true })
})

describe('registerVideoPreview', () => {
  it('签发 16 位十六进制令牌，与文件名无关', () => {
    const info = Common.registerVideoPreview(writeVideo('tmp_1700000000001.mp4'), false)

    expect(info.token).toMatch(/^[0-9a-f]{16}$/)
    expect(info.token).not.toContain('1700000000001')
    expect(info.filename).toBe('tmp_1700000000001.mp4')
  })

  it('同一个文件重复登记复用令牌，不多开入口', () => {
    const file = writeVideo('tmp_1700000000002.mp4')

    const first = Common.registerVideoPreview(file, false)
    const second = Common.registerVideoPreview(file, true, 60_000)

    expect(second.token).toBe(first.token)
    expect(Common.getVideoPreview(first.token)?.removeCache).toBe(true)
  })

  it('不同文件拿到不同令牌', () => {
    const a = Common.registerVideoPreview(writeVideo('tmp_1700000000003.mp4'), false)
    const b = Common.registerVideoPreview(writeVideo('tmp_1700000000004.mp4'), false)

    expect(a.token).not.toBe(b.token)
  })
})

describe('validateVideoRequest', () => {
  it('令牌换得到文件绝对路径', () => {
    const file = writeVideo('tmp_1700000000005.mp4')
    const { token } = Common.registerVideoPreview(file, false)

    expect(Common.validateVideoRequest(token)).toBe(resolve(file))
  })

  it('拿磁盘文件名来寻址一律拒绝，登记过的也不行', () => {
    const file = writeVideo('tmp_1700000000006.mp4')
    Common.registerVideoPreview(file, false)

    expect(Common.validateVideoRequest('tmp_1700000000006.mp4')).toBeNull()
  })

  it('临时目录里没登记过的文件按名字拉不走', () => {
    writeVideo('someone-else.mp4')

    expect(Common.validateVideoRequest('someone-else.mp4')).toBeNull()
  })

  it('登记的路径逃出临时目录时拒绝', () => {
    const outside = join(tmpdir(), `kkk-outside-${process.pid}.mp4`)
    fs.writeFileSync(outside, 'x')
    try {
      const { token } = Common.registerVideoPreview(outside, false)

      expect(Common.validateVideoRequest(token)).toBeNull()
    } finally {
      fs.rmSync(outside, { force: true })
    }
  })

  it('文件被删之后令牌失效', () => {
    const file = writeVideo('tmp_1700000000007.mp4')
    const { token } = Common.registerVideoPreview(file, false)
    fs.rmSync(file)

    expect(Common.validateVideoRequest(token)).toBeNull()
  })

  it('空串与未知令牌都是 null', () => {
    expect(Common.validateVideoRequest('')).toBeNull()
    expect(Common.validateVideoRequest('0000000000000000')).toBeNull()
  })
})

describe('markVideoPreviewRemoved', () => {
  it('按令牌标记，按文件名标不动', () => {
    const file = writeVideo('tmp_1700000000008.mp4')
    const { token } = Common.registerVideoPreview(file, false)

    Common.markVideoPreviewRemoved('tmp_1700000000008.mp4')
    expect(Common.getVideoPreview(token)?.removedAt).toBeUndefined()

    Common.markVideoPreviewRemoved(token)
    expect(Common.getVideoPreview(token)?.removedAt).toEqual(expect.any(Number))
  })
})

// Common 是模块级单例，前面的 describe 已经登记过条目，所以这里只断言自己登记的，或先登记够数把旧的挤出去
describe('登记表的淘汰', () => {
  const fakePath = (name: string): string => join(Common.tempDri.video, name)

  afterEach(() => {
    vi.useRealTimers()
  })

  it('登记时清掉已过期的', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const a = Common.registerVideoPreview(fakePath('expire_a.mp4'), true, 60_000)
    vi.setSystemTime(Date.now() + 60_001)
    const b = Common.registerVideoPreview(fakePath('expire_b.mp4'), true, 60_000)

    expect(Common.getVideoPreview(a.token)).toBeUndefined()
    expect(Common.getVideoPreview(b.token)).toBeDefined()
  })

  it('登记时清掉已标记删除的', () => {
    const a = Common.registerVideoPreview(fakePath('removed_a.mp4'), false)
    Common.markVideoPreviewRemoved(a.token)
    Common.registerVideoPreview(fakePath('removed_b.mp4'), false)

    expect(Common.getVideoPreview(a.token)).toBeUndefined()
  })

  it('还没到期的不动', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const a = Common.registerVideoPreview(fakePath('fresh_a.mp4'), true, 60_000)
    vi.setSystemTime(Date.now() + 59_000)
    Common.registerVideoPreview(fakePath('fresh_b.mp4'), true, 60_000)

    expect(Common.getVideoPreview(a.token)).toBeDefined()
  })

  it('墙钟前跳后直到再次登记才淘汰预览，文件仍在', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_700_000_000_000)
    const fileA = writeVideo('k3_wall_a.mp4')
    const a = Common.registerVideoPreview(fileA, true, 600_000)

    vi.setSystemTime(1_700_000_600_001)
    expect(Common.getVideoPreview(a.token)).toBeDefined()
    expect(Common.validateVideoRequest(a.token)).toBe(resolve(fileA))
    expect(fs.existsSync(fileA)).toBe(true)

    Common.registerVideoPreview(writeVideo('k3_wall_b.mp4'), true, 600_000)
    expect(Common.getVideoPreview(a.token)).toBeUndefined()
    expect(Common.validateVideoRequest(a.token)).toBeNull()
    expect(fs.existsSync(fileA)).toBe(true)
  })

  it.each([
    { ttlMs: 0, boundary: 1_700_000_000_000 },
    { ttlMs: 60_000, boundary: 1_700_000_060_000 }
  ])('TTL=$ttlMs：等号时保留，下一毫秒登记时淘汰', ({ ttlMs, boundary }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_700_000_000_000)
    const a = Common.registerVideoPreview(fakePath(`k3_equal_${ttlMs}_a.mp4`), true, ttlMs)
    expect(Common.getVideoPreview(a.token)).toBeDefined()

    vi.setSystemTime(boundary)
    Common.registerVideoPreview(fakePath(`k3_equal_${ttlMs}_b.mp4`), true, ttlMs)
    expect(Common.getVideoPreview(a.token)).toBeDefined()

    vi.setSystemTime(boundary + 1)
    Common.registerVideoPreview(fakePath(`k3_equal_${ttlMs}_c.mp4`), true, ttlMs)
    expect(Common.getVideoPreview(a.token)).toBeUndefined()
  })

  it('超过 256 条淘汰最旧的', () => {
    const first = Common.registerVideoPreview(fakePath('cap_first.mp4'), false)
    let last = first
    for (let n = 0; n < 256; n++) last = Common.registerVideoPreview(fakePath(`evict_${n}.mp4`), false)

    expect(Common.getVideoPreview(first.token)).toBeUndefined()
    expect(Common.getVideoPreview(last.token)).toBeDefined()
    expect(Common.videoPreviews.size).toBe(256)
  })

  it('重复登记的挪到队尾，不被当成最旧的淘汰', () => {
    const keep = Common.registerVideoPreview(fakePath('keep.mp4'), false)
    const fillers = Array.from({ length: 255 }, (_, n) => Common.registerVideoPreview(fakePath(`fill_${n}.mp4`), false))
    const again = Common.registerVideoPreview(fakePath('keep.mp4'), false)
    Common.registerVideoPreview(fakePath('fill_last.mp4'), false)

    expect(again.token).toBe(keep.token)
    expect(Common.getVideoPreview(keep.token)?.token).toBe(keep.token)
    expect(Common.getVideoPreview(fillers[0]!.token)).toBeUndefined()
  })

  it('过期后同一文件重新登记仍复用令牌', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = Common.registerVideoPreview(fakePath('reuse_a.mp4'), true, 60_000)
    vi.setSystemTime(Date.now() + 60_001)
    const second = Common.registerVideoPreview(fakePath('reuse_a.mp4'), true, 60_000)

    expect(second.token).toBe(first.token)
    expect(Common.getVideoPreview(second.token)).toBeDefined()
  })
})
