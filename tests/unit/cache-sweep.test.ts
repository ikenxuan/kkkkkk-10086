/**
 * `sweepDirectory` 在真实临时目录上跑：mtime 用 `utimes` 拨，`now` 注入固定时刻。
 */
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { sweepDirectory } from '../../src/module/utils/media/cache-sweep'

globalThis.logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

const NOW = Date.UTC(2026, 9, 30, 12)
const HOUR = 60 * 60 * 1000
const OLD = new Date(NOW - 3 * HOUR)
const FRESH = new Date(NOW - 60 * 1000)
const options = { olderThanMs: 2 * HOUR, now: NOW }

let root = ''

const exists = (path: string): boolean => fs.existsSync(path)

const writeFile = async (path: string, mtime: Date): Promise<void> => {
  await fs.promises.writeFile(path, 'x')
  await fs.promises.utimes(path, mtime, mtime)
}

const makeDir = async (path: string, mtime: Date): Promise<void> => {
  await fs.promises.mkdir(path, { recursive: true })
  await fs.promises.utimes(path, mtime, mtime)
}

beforeEach(async () => {
  root = await fs.promises.mkdtemp(join(tmpdir(), 'kkk-cache-sweep-'))
  await fs.promises.writeFile(join(root, '.owner-kkk-cache-sweep-test'), '')
  await fs.promises.utimes(join(root, '.owner-kkk-cache-sweep-test'), FRESH, FRESH)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.promises.rm(root, { recursive: true, force: true })
})

describe('sweepDirectory', () => {
  it('旧文件删、新文件留', async () => {
    await writeFile(join(root, 'old.mp4'), OLD)
    await writeFile(join(root, 'fresh.mp4'), FRESH)

    const result = await sweepDirectory(root, options)

    expect(exists(join(root, 'old.mp4'))).toBe(false)
    expect(exists(join(root, 'fresh.mp4'))).toBe(true)
    expect(result).toEqual({ removed: 1, skipped: 2, failed: 0 })
  })

  it('两层子目录递归：删空的子目录本身被删，非空的留着', async () => {
    await makeDir(join(root, 'a', 'b'), OLD)
    await writeFile(join(root, 'a', 'b', 'old.jpg'), OLD)
    await fs.promises.utimes(join(root, 'a', 'b'), OLD, OLD)
    await fs.promises.utimes(join(root, 'a'), OLD, OLD)
    await makeDir(join(root, 'c', 'd'), OLD)
    await writeFile(join(root, 'c', 'd', 'old.jpg'), OLD)
    await writeFile(join(root, 'c', 'd', 'fresh.jpg'), FRESH)
    await fs.promises.utimes(join(root, 'c', 'd'), OLD, OLD)
    await fs.promises.utimes(join(root, 'c'), OLD, OLD)

    const result = await sweepDirectory(root, options)

    expect(exists(join(root, 'a'))).toBe(false)
    expect(exists(join(root, 'c', 'd', 'old.jpg'))).toBe(false)
    expect(exists(join(root, 'c', 'd', 'fresh.jpg'))).toBe(true)
    // 空目录顺手删掉，不计入 removed
    expect(result.removed).toBe(2)
    expect(result.failed).toBe(0)
  })

  it('递归前就是空的、mtime 是新的子目录留着', async () => {
    await makeDir(join(root, 'just-created'), FRESH)

    await sweepDirectory(root, options)

    expect(exists(join(root, 'just-created'))).toBe(true)
  })

  it('子项全旧、目录 mtime 也旧的，删完子项后目录被删', async () => {
    await makeDir(join(root, 'album'), OLD)
    await writeFile(join(root, 'album', '1.jpg'), OLD)
    await writeFile(join(root, 'album', '2.jpg'), OLD)
    await fs.promises.utimes(join(root, 'album'), OLD, OLD)

    const result = await sweepDirectory(root, options)

    expect(exists(join(root, 'album'))).toBe(false)
    expect(result.removed).toBe(2)
  })

  it('指向目录外的链接只删链接本身，不进它指向的目录', async () => {
    const outside = await fs.promises.mkdtemp(join(tmpdir(), 'kkk-cache-sweep-outside-'))
    try {
      await writeFile(join(outside, 'keep.mp4'), OLD)
      // Windows 建目录链接要权限，junction 不要；两者对 lstat 都是链接
      await fs.promises.symlink(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')

      // 链接自己的 mtime 拨不动（junction 没有 lutimes），把 now 推到一天后，让链接也算旧
      const result = await sweepDirectory(root, { olderThanMs: 2 * HOUR, now: Date.now() + 24 * HOUR })

      expect(exists(join(outside, 'keep.mp4'))).toBe(true)
      expect(fs.existsSync(join(root, 'link'))).toBe(false)
      expect(result.failed).toBe(0)
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true })
    }
  })

  it('目录不存在时返回 0/0/0', async () => {
    expect(await sweepDirectory(join(root, 'missing'), options)).toEqual({ removed: 0, skipped: 0, failed: 0 })
  })

  it('unlink 失败计入 failed，firstFailure 带上错误码与路径，其余照删', async () => {
    const busy = join(root, 'busy.mp4')
    await writeFile(busy, OLD)
    await writeFile(join(root, 'old.mp4'), OLD)
    const realUnlink = fs.promises.unlink
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async path => {
      if (String(path) === busy) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
      await realUnlink(path)
    })

    const result = await sweepDirectory(root, options)

    expect(result).toEqual({ removed: 1, skipped: 1, failed: 1, firstFailure: { code: 'EBUSY', path: busy } })
    expect(exists(busy)).toBe(true)
    expect(exists(join(root, 'old.mp4'))).toBe(false)
  })

  it('删子目录时撞上 ENOTEMPTY（扫描途中又写进了文件）不计失败，目录留着', async () => {
    const album = join(root, 'album')
    await makeDir(album, OLD)
    await writeFile(join(album, '1.jpg'), OLD)
    await fs.promises.utimes(album, OLD, OLD)
    vi.spyOn(fs.promises, 'rmdir').mockRejectedValueOnce(Object.assign(new Error('directory not empty'), { code: 'ENOTEMPTY' }))

    const result = await sweepDirectory(root, options)

    expect(result).toEqual({ removed: 1, skipped: 1, failed: 0 })
    expect(exists(album)).toBe(true)
  })

  it('子目录读不了（非 ENOENT）计入 failed，父目录留着', async () => {
    const locked = join(root, 'locked')
    await makeDir(locked, OLD)
    const realReaddir = fs.promises.readdir
    // 第一次是根目录、照常读；根下只有一个子目录，第二次读的就是 locked
    vi.spyOn(fs.promises, 'readdir')
      .mockImplementationOnce(realReaddir)
      .mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }))

    const result = await sweepDirectory(root, options)

    expect(result).toEqual({ removed: 0, skipped: 1, failed: 1, firstFailure: { code: 'EACCES', path: locked } })
    expect(exists(locked)).toBe(true)
  })
})
