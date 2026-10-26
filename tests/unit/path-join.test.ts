import fs from 'node:fs'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 两处跨平台路径处理的护栏，用例不依赖 CI 跑在哪个系统上：
 *
 * - `stripFileScheme` 显式传 `isWin`，Windows 与 POSIX 两种输入在任一系统上都覆盖；
 * - `Common.removeFile` 必须拿原始路径 unlink：Linux 上 `\` 是合法文件名字符，替换后删的是另一个文件。
 *
 * 期望值写成字面量而不是 `join` 构造：被测函数只做前缀/斜杠的字符串处理，不经过 `path`，
 * 用 `join` 反而会在 Windows 上把期望值的分隔符改掉。
 */

const loggerMock = vi.hoisted(() => ({
  mark: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn()
}))

vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: loggerMock }))
vi.mock('../../src/module/utils/host/Base', () => ({
  Base: { getBotAdapterName: () => '' }
}))
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { Theme: 0, removeCache: false } }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class NetworksMock {}
}))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginName: 'path-join-test' }
}))

const { stripFileScheme } = await import('../../src/module/utils/media/UploadRecord')
const { default: Common } = await import('../../src/module/utils/host/Common')

describe('stripFileScheme (Windows)', () => {
  it('WHATWG 形式 file:///E:/... 去掉盘符前那个斜杠', () => {
    expect(stripFileScheme('file:///E:/Yunzai/temp/a.mp3', true)).toBe('E:/Yunzai/temp/a.mp3')
  })

  it('本仓自己拼的 file://E:\\... 只剥前缀，反斜杠原样保留', () => {
    const local = String.raw`E:\Yunzai\temp\a.mp3`
    expect(stripFileScheme(`file://${local}`, true)).toBe(local)
  })

  it('小写盘符同样认', () => {
    expect(stripFileScheme('file:///c:/a.mp3', true)).toBe('c:/a.mp3')
  })

  it('file:///tmp/a.mp3 这类没有盘符的不砍斜杠（icqq 会砍成相对路径）', () => {
    expect(stripFileScheme('file:///tmp/a.mp3', true)).toBe('/tmp/a.mp3')
  })

  it('不带 file:// 的路径原样返回，开头的 / 不被误砍', () => {
    expect(stripFileScheme('/data/a.mp3', true)).toBe('/data/a.mp3')
    const local = String.raw`E:\Yunzai\temp\a.mp3`
    expect(stripFileScheme(local, true)).toBe(local)
  })
})

describe('stripFileScheme (POSIX)', () => {
  it('file:///home/u/a.mp3 保留根目录斜杠，不变成相对路径', () => {
    expect(stripFileScheme('file:///home/u/a.mp3', false)).toBe('/home/u/a.mp3')
  })

  it('/E:/ 在 POSIX 上是合法目录名，不按盘符处理', () => {
    expect(stripFileScheme('file:///E:/a.mp3', false)).toBe('/E:/a.mp3')
  })

  it('不带 file:// 的路径原样返回', () => {
    expect(stripFileScheme('/home/u/a.mp3', false)).toBe('/home/u/a.mp3')
    expect(stripFileScheme('relative/a.mp3', false)).toBe('relative/a.mp3')
  })
})

describe('stripFileScheme（共有行为）', () => {
  it('%20 与 # 都不解码，与宿主 lib/util.js 的 Buffer() 一致', () => {
    expect(stripFileScheme('file:///srv/My%20Music/a#1.mp3', false)).toBe('/srv/My%20Music/a#1.mp3')
    expect(stripFileScheme('file:///E:/My%20Music/a#1.mp3', true)).toBe('E:/My%20Music/a#1.mp3')
  })

  it('缺省按运行平台判断', () => {
    const sample = 'file:///E:/a.mp3'
    expect(stripFileScheme(sample)).toBe(stripFileScheme(sample, os.platform() === 'win32'))
  })
})

describe('Common.removeFile', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    loggerMock.mark.mockClear()
    loggerMock.error.mockClear()
  })

  // Linux 上这是 /tmp 下一个名字里带反斜杠的文件，不是两级目录
  const rawPath = String.raw`/tmp/kkk\clip.mp4`
  const shownPath = '/tmp/kkk/clip.mp4'

  it('unlink 用原始路径，日志展示归一化后的路径', async () => {
    const unlink = vi.spyOn(fs.promises, 'unlink').mockResolvedValue(undefined)

    await expect(Common.removeFile(rawPath, true)).resolves.toBe(true)

    expect(unlink).toHaveBeenCalledExactlyOnceWith(rawPath)
    expect(loggerMock.mark).toHaveBeenCalledExactlyOnceWith(`缓存文件: ${shownPath} 删除成功！`)
  })

  it('unlink 失败时返回 false，错误日志同样展示归一化路径', async () => {
    const failure = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    const unlink = vi.spyOn(fs.promises, 'unlink').mockRejectedValue(failure)

    await expect(Common.removeFile(rawPath, true)).resolves.toBe(false)

    expect(unlink).toHaveBeenCalledExactlyOnceWith(rawPath)
    expect(loggerMock.error).toHaveBeenCalledExactlyOnceWith(`缓存文件: ${shownPath} 删除失败！`, failure)
  })
})
