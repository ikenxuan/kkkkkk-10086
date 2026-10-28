import fs from 'node:fs'
import os from 'node:os'
import { dirname, join, parse } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 三处跨平台路径处理的护栏，用例不依赖 CI 跑在哪个系统上：
 *
 * - `stripFileScheme` 显式传 `isWin`，Windows 与 POSIX 两种输入在任一系统上都覆盖；
 * - `Common.removeFile` 必须拿原始路径 unlink：Linux 上 `\` 是合法文件名字符，替换后删的是另一个文件；
 * - `isInsideTmpDir` 每组输入在两种系统上结论相同，所以期望值是写死的布尔。
 *
 * 前两处的期望值写成字面量而不是 `join` 构造：被测函数只做前缀/斜杠的字符串处理，不经过 `path`，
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
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { Theme: 0, removeCache: false } }
}))
vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class NetworksMock {}
}))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { pluginName: 'path-join-test' }
}))
// 语音收尾那组用例让 audioTrans 在「已是 SILK」处直接返回，走不到 ffmpeg，也不另落 .pcm 临时文件
vi.mock('silk-wasm', () => ({
  isSilk: () => true,
  isWav: () => false,
  encode: vi.fn(),
  getWavFileInfo: vi.fn()
}))

const { isInsideTmpDir, stripFileScheme } = await import('../../src/module/utils/media/UploadRecord')
// 故意不 mock Base：Common 一旦在求值期碰到 Base，收集期先死在 amagi-client 顶层的 kkkLogger.child（logger 替身没有 child），补上 child 还有 runtime/config 的顶层 await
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
    const failure = Object.assign(new Error('EACCES'), { code: 'EACCES' })
    const unlink = vi.spyOn(fs.promises, 'unlink').mockRejectedValue(failure)

    await expect(Common.removeFile(rawPath, true)).resolves.toBe(false)

    expect(unlink).toHaveBeenCalledExactlyOnceWith(rawPath)
    expect(loggerMock.error).toHaveBeenCalledExactlyOnceWith(`缓存文件: ${shownPath} 删除失败！`, failure)
  })

  // 直播预览录完即删、uploadFile 的 10 分钟定时器再删一次，第二次必然 ENOENT；记成 error 会混进错误卡的日志采集
  it('文件已经不在时算删除成功，不打 error 日志', async () => {
    const gone = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    const unlink = vi.spyOn(fs.promises, 'unlink').mockRejectedValue(gone)

    await expect(Common.removeFile(rawPath, true)).resolves.toBe(true)

    expect(unlink).toHaveBeenCalledExactlyOnceWith(rawPath)
    expect(loggerMock.error).not.toHaveBeenCalled()
  })
})

describe('isInsideTmpDir', () => {
  const cases: [name: string, tmpDir: string, filePath: string, inside: boolean][] = [
    ['正斜杠的 C:/Temp 与 join 的产物', 'C:/Temp', join('C:/Temp', 'u-1'), true],
    ['没规范化的 /tmp//kkk', '/tmp//kkk', join('/tmp//kkk', 'u-1'), true],
    ['相对路径 ./tmp', './tmp', join('./tmp', 'u-1'), true],
    ['以 .. 开头的文件名仍在目录内', 'C:/Temp', join('C:/Temp', '..mp3'), true],
    ['临时目录是根目录', parse(process.cwd()).root, join(parse(process.cwd()).root, 'u-1'), true],
    ['同前缀的兄弟目录', 'C:/Temp', 'C:/TempOther/x', false],
    ['目录本身', 'C:/Temp', 'C:/Temp', false],
    ['.. 逃出目录', 'C:/Temp', 'C:/Temp/../x', false],
    ['别的盘或别的根', 'C:/Temp', 'E:/music/a.mp3', false]
  ]

  it.each(cases)('%s', (_name, tmpDir, filePath, inside) => {
    expect(isInsideTmpDir(filePath, tmpDir)).toBe(inside)
  })
})

/**
 * 收尾判据真的用在了 UploadRecord 上：`TMP_DIR` 是模块求值时定死的常量，每组都要先换掉 `os.tmpdir()` 再重新导入。
 * `C:/Temp` 只在 Windows 上会被 `join` 改写分隔符，`./tmp` 在两种系统上都会被 `join` 规范掉，所以这一组在任一 CI 上都守得住。
 */
describe('UploadRecord 收尾删临时文件', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['C:/Temp', './tmp'])('TMP_DIR 为 %s 时删掉自己落盘的那份副本', async tmpDir => {
    vi.spyOn(os, 'tmpdir').mockReturnValue(tmpDir)
    vi.resetModules()
    const { default: UploadRecord } = await import('../../src/module/utils/media/UploadRecord')
    vi.stubGlobal('segment', { record: (file: unknown) => ({ type: 'record', file }) })
    const written: string[] = []
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async file => { written.push(String(file)) })
    vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from('#!SILK_V3'))
    vi.spyOn(fs, 'existsSync').mockReturnValue(true)
    const unlink = vi.spyOn(fs, 'unlink').mockImplementation((() => {}) as never)

    await UploadRecord({ bot: {} } as never, Buffer.from('audio'))

    expect(written).toHaveLength(1)
    expect(dirname(written[0] ?? '')).toBe(join(tmpDir, '.'))
    expect(unlink).toHaveBeenCalledOnce()
    expect(unlink.mock.calls[0]?.[0]).toBe(written[0])
  })
})
