import { constants } from 'node:buffer'
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** 最小可解析 JPEG：SOI + SOF0(height=64, width=96) + EOI */
const jpegFixture = Buffer.from([
  0xff, 0xd8,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x40, 0x00, 0x60,
  0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xd9
])
const mp4Fixture = Buffer.from('fake-mp4-bytes-for-live-photo', 'utf8')

const workspace = mkdtempSync(join(tmpdir(), 'kkkkkk-livephoto-'))

const configMock = vi.hoisted(() => ({
  app: {} as Record<string, unknown>,
  upload: {} as Record<string, unknown>,
  cookies: {} as Record<string, unknown>
}))

const renderMock = vi.hoisted(() => vi.fn())
/** Render 替身模块被求值的次数：vitest 首次有人 import 它时才跑 factory，计数就是「Render 何时被加载」 */
const renderModuleLoads = vi.hoisted(() => ({ count: 0 }))
const loopVideoWithTransitionMock = vi.hoisted(() => vi.fn())
const ffmpegMock = vi.hoisted(() => vi.fn())
const canEncodeBase64Mock = vi.hoisted(() => vi.fn<(byteLength: number) => boolean>().mockReturnValue(true))
const removeFileMock = vi.hoisted(() => vi.fn(async () => true))

vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    private readonly filepath: string
    private readonly url: string

    constructor (options: { url: string, filepath: string }) {
      this.url = options.url
      this.filepath = options.filepath
    }

    async downloadStream (): Promise<{ filepath: string, totalBytes: number }> {
      const payload = this.url.includes('not-an-image')
        ? Buffer.from('this is not a jpeg', 'utf8')
        : this.url.includes('live') ? mp4Fixture : jpegFixture
      mkdirSync(dirname(this.filepath), { recursive: true })
      writeFileSync(this.filepath, payload)
      return { filepath: this.filepath, totalBytes: payload.length }
    }
  }
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    canEncodeBase64: canEncodeBase64Mock,
    removeFile: removeFileMock,
    mkdir: async (directory: string) => {
      mkdirSync(directory, { recursive: true })
      return true
    },
    tempDri: {
      images: join(workspace, 'images'),
      video: join(workspace, 'video')
    }
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: configMock
}))

vi.mock('../../src/module/utils/render/Render', () => {
  renderModuleLoads.count++
  return { Render: renderMock }
})

vi.mock('../../src/module/utils/media/ffmpeg', () => ({
  ffmpeg: ffmpegMock,
  loopVideoWithTransition: loopVideoWithTransitionMock
}))

globalThis.logger = {
  warn: vi.fn(),
  debug: vi.fn(),
  mark: vi.fn(),
  error: vi.fn()
} as unknown as typeof logger

globalThis.segment = {
  image: (file: string) => ({ type: 'image', file }),
  video: (file: string) => ({ type: 'video', file })
} as unknown as typeof segment

const { buildLivePhotoMessages, buildLivePhotoTipMessage } = await import('../../src/module/platform/common/live-photo')
// import 完立刻取：后面的提示图用例会触发动态 import，计数随之变 1
const renderLoadsAtImport = renderModuleLoads.count

const staticUrl = 'https://example.com/static.jpg'
const liveVideoUrl = 'https://example.com/live-video.mp4'

/** 取出实况图产物的字节内容 */
const readMotionPhoto = (messages: Array<{ type: string, file: string }>): Buffer => {
  const image = messages.find(message => message.type === 'image')
  if (!image) throw new Error('未生成实况图消息')
  return readFileSync(image.file.replace(/^file:\/\//, ''))
}

beforeEach(() => {
  configMock.app = { livePhotoMode: 'video_and_livephoto', livePhotoSystem: 'google' }
  configMock.upload = {}
  configMock.cookies = {}
  renderMock.mockReset()
  ffmpegMock.mockReset()
  loopVideoWithTransitionMock.mockReset()
  loopVideoWithTransitionMock.mockResolvedValue({ success: true })
  canEncodeBase64Mock.mockReset().mockReturnValue(true)
  removeFileMock.mockClear()
  vi.mocked(logger.warn).mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('buildLivePhotoMessages system modes', () => {
  const systems = [
    {
      system: 'google',
      expected: ['GCamera:MotionPhoto="1"'],
      absent: ['MiCamera:XMPMeta', 'OpCamera:MotionPhotoOwner']
    },
    {
      system: 'xiaomi',
      expected: ['MiCamera:XMPMeta', 'GCamera:MicroVideoOffset'],
      absent: ['OpCamera:MotionPhotoOwner']
    },
    {
      system: 'oppo',
      expected: ['OpCamera:MotionPhotoOwner="oplus"', 'OpCamera:OLivePhotoVersion="2"'],
      absent: ['MiCamera:XMPMeta']
    }
  ]

  for (const { system, expected, absent } of systems) {
    it(`writes the ${system} motion photo metadata`, async () => {
      configMock.app.livePhotoSystem = system

      const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })
      const motionPhoto = readMotionPhoto(result.messages as Array<{ type: string, file: string }>)
      const text = motionPhoto.toString('binary')

      for (const marker of expected) expect(text).toContain(marker)
      for (const marker of absent) expect(text).not.toContain(marker)
      // 实况图由 JPEG 与视频拼接而成
      expect(motionPhoto.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
      expect(motionPhoto.subarray(-mp4Fixture.length)).toEqual(mp4Fixture)
      expect(result.generatedLivePhoto).toBe(true)
    })
  }

  it('appends the huawei/honor trailer instead of XMP metadata', async () => {
    configMock.app.livePhotoSystem = 'huawei_honor'

    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })
    const motionPhoto = readMotionPhoto(result.messages as Array<{ type: string, file: string }>)
    const text = motionPhoto.toString('binary')

    expect(text).toContain('LIVE_1915884')
    expect(text).not.toContain('x:xmpmeta')
    expect(motionPhoto.subarray(0, jpegFixture.length)).toEqual(jpegFixture)
  })

  it('falls back to google metadata for an unknown system', async () => {
    configMock.app.livePhotoSystem = 'nokia'

    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })
    const text = readMotionPhoto(result.messages as Array<{ type: string, file: string }>).toString('binary')

    expect(text).toContain('GCamera:MotionPhoto="1"')
    expect(text).not.toContain('MiCamera:XMPMeta')
  })

  it('injects an EXIF segment only for systems that require one', async () => {
    // 与生产代码 hasExifApp1 相同的 APP1 标记
    const exifApp1Marker = 'Exif' + String.fromCharCode(0, 0)

    configMock.app.livePhotoSystem = 'google'
    const google = readMotionPhoto((await buildLivePhotoMessages({
      platform: 'test', staticUrl, liveVideoUrl, index: 1
    })).messages as Array<{ type: string, file: string }>)

    configMock.app.livePhotoSystem = 'oppo'
    const oppo = readMotionPhoto((await buildLivePhotoMessages({
      platform: 'test', staticUrl, liveVideoUrl, index: 2
    })).messages as Array<{ type: string, file: string }>)

    expect(google.toString('binary')).not.toContain(exifApp1Marker)
    expect(oppo.toString('binary')).toContain(exifApp1Marker)
  })
})

describe('buildLivePhotoMessages generation modes', () => {
  it('produces both a looped video and a live photo by default', async () => {
    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })

    expect((result.messages as Array<{ type: string }>).map(message => message.type)).toEqual(['video', 'image'])
    expect(result.generatedLivePhoto).toBe(true)
  })

  it('produces only the looped video in video_only mode', async () => {
    configMock.app.livePhotoMode = 'video_only'

    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })

    expect((result.messages as Array<{ type: string }>).map(message => message.type)).toEqual(['video'])
    expect(result.generatedLivePhoto).toBe(false)
  })

  it('produces only the live photo in livephoto_only mode', async () => {
    configMock.app.livePhotoMode = 'livephoto_only'

    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })

    expect((result.messages as Array<{ type: string }>).map(message => message.type)).toEqual(['image'])
    expect(loopVideoWithTransitionMock).not.toHaveBeenCalled()
  })

  it('treats an unknown mode as video_and_livephoto', async () => {
    configMock.app.livePhotoMode = 'something_else'

    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })

    expect((result.messages as Array<{ type: string }>).map(message => message.type)).toEqual(['video', 'image'])
  })

  // 期望照抄上游 getDouyinLiveImageSendPolicy（0e785c9b）：不能拼动态照片的条目从不出 image，livephoto_only 下兜底出视频
  const capabilityCases = [
    { mode: 'video_and_livephoto', capable: false, expected: ['video'] },
    { mode: 'video_only', capable: false, expected: ['video'] },
    { mode: 'livephoto_only', capable: false, expected: ['video'] },
    { mode: 'video_and_livephoto', capable: true, expected: ['video', 'image'] },
    { mode: 'video_only', capable: true, expected: ['video'] },
    { mode: 'livephoto_only', capable: true, expected: ['image'] },
    { mode: 'video_and_livephoto', capable: undefined, expected: ['video', 'image'] },
    { mode: 'video_only', capable: undefined, expected: ['video'] },
    { mode: 'livephoto_only', capable: undefined, expected: ['image'] }
  ]

  for (const { mode, capable, expected } of capabilityCases) {
    it(`livePhotoCapable=${String(capable)} in ${mode} yields ${expected.join('+')}`, async () => {
      configMock.app.livePhotoMode = mode

      const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0, livePhotoCapable: capable })

      expect((result.messages as Array<{ type: string }>).map(message => message.type)).toEqual(expected)
      expect(result.generatedLivePhoto).toBe(expected.includes('image'))
      expect(loopVideoWithTransitionMock).toHaveBeenCalledTimes(expected.includes('video') ? 1 : 0)
    })
  }

  it('skips the looped video when ffmpeg reports a failure', async () => {
    loopVideoWithTransitionMock.mockResolvedValue({ success: false })

    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })

    expect((result.messages as Array<{ type: string }>).map(message => message.type)).toEqual(['image'])
  })

  const missingFieldCases = [
    { name: 'a missing static url', options: { liveVideoUrl } },
    { name: 'a missing live video url', options: { staticUrl } },
    { name: 'no options at all', options: {} }
  ]

  for (const { name, options } of missingFieldCases) {
    it(`returns no messages for ${name}`, async () => {
      const result = await buildLivePhotoMessages({ platform: 'test', index: 0, ...options })

      expect(result.messages).toEqual([])
      expect(result.generatedLivePhoto).toBe(false)
    })
  }

  it('falls back to no messages when the static image cannot become a JPEG', async () => {
    configMock.app.livePhotoSystem = 'google'
    // ffmpeg 转换失败时 buildGoogleMotionPhoto 抛错，整个流程回退
    ffmpegMock.mockResolvedValue({ status: false })

    const result = await buildLivePhotoMessages({
      platform: 'test',
      staticUrl: 'https://example.com/not-an-image.bin',
      liveVideoUrl,
      index: 0
    })

    expect(result.messages).toEqual([])
    expect(result.generatedLivePhoto).toBe(false)
    expect(ffmpegMock).toHaveBeenCalledTimes(1)
  })
})

describe('L1/L2 实况图 base64 出口与临时文件归属', () => {
  it.each([
    { mode: 'video_only', type: 'video', encodable: false },
    { mode: 'livephoto_only', type: 'image', encodable: false },
    { mode: 'video_only', type: 'video', encodable: true },
    { mode: 'livephoto_only', type: 'image', encodable: true }
  ])('$type 可编码=$encodable 时只检查最终产物并保留消息类型', async ({ mode, type, encodable }) => {
    configMock.app.livePhotoMode = mode
    configMock.upload = { videoSendMode: 'base64', imageSendMode: 'base64' }
    const context = { bgmPath: 'bgm.mp3', bgmDuration: 30, usedDuration: 2 }
    const nextContext = { ...context, usedDuration: 5 }
    loopVideoWithTransitionMock.mockImplementation(async ({ outputPath }: { outputPath: string }) => {
      writeFileSync(outputPath, mp4Fixture)
      return { success: true, context: nextContext }
    })
    canEncodeBase64Mock.mockReturnValue(encodable)
    const bytes = Buffer.from('abc')
    const fileSize = encodable ? bytes.length : Math.floor((constants.MAX_STRING_LENGTH - 9) / 4) * 3 + 1
    const stats = Object.assign(fs.statSync(import.meta.filename), { size: fileSize })
    const stat = vi.spyOn(fs, 'statSync').mockReturnValue(stats)
    const asyncStat = vi.spyOn(fs.promises, 'stat').mockResolvedValue(stats)
    const originalRead = fs.readFileSync
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(filepath => (
      typeof filepath === 'string' && (filepath.includes('_live_loop_') || basename(filepath).startsWith('MVIMG_'))
        ? bytes
        : originalRead(filepath)
    ))
    const encode = vi.spyOn(bytes, 'toString')

    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0, context })
    const paths = result.tempFiles.map(file => file.filepath)
    const targetPath = paths[2]
    expect(targetPath).toBeDefined()
    expect(paths).toEqual([
      expect.stringMatching(/test_static_.*_0\.jpg$/),
      expect.stringMatching(/test_live_src_.*_0\.mp4$/),
      expect.stringMatching(type === 'video' ? /test_live_loop_.*_0\.mp4$/ : /MVIMG_.*_0\.jpg$/)
    ])
    expect(result.messages).toEqual([{ type, file: encodable ? 'base64://YWJj' : `file://${targetPath}` }])
    expect(result.generatedLivePhoto).toBe(type === 'image')
    expect(result.context).toBe(type === 'video' ? nextContext : context)
    expect([...stat.mock.calls, ...asyncStat.mock.calls].map(([filepath]) => filepath)).toEqual([targetPath])
    expect(canEncodeBase64Mock).toHaveBeenCalledExactlyOnceWith(fileSize)
    expect(read.mock.calls.filter(([filepath]) => filepath === targetPath)).toHaveLength(encodable ? 1 : 0)
    expect(encode).toHaveBeenCalledTimes(encodable ? 1 : 0)
    if (encodable) {
      const readIndex = read.mock.calls.findIndex(([filepath]) => filepath === targetPath)
      expect(canEncodeBase64Mock.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[readIndex])
      expect(encode).toHaveBeenCalledWith('base64')
    }
    expect(logger.warn).toHaveBeenCalledTimes(encodable ? 0 : 1)
    expect(removeFileMock).not.toHaveBeenCalled()
  })

  it('非 base64 不增加 stat，连续上下文和全部四条清理路径仍交回调用方', async () => {
    const context = { bgmPath: 'bgm.mp3', bgmDuration: 30, usedDuration: 2 }
    const nextContext = { ...context, usedDuration: 5 }
    const controller = new AbortController()
    loopVideoWithTransitionMock.mockImplementation(async ({ outputPath }: { outputPath: string }) => {
      writeFileSync(outputPath, mp4Fixture)
      return { success: true, context: nextContext }
    })
    const stat = vi.spyOn(fs, 'statSync')
    const asyncStat = vi.spyOn(fs.promises, 'stat')
    const read = vi.spyOn(fs, 'readFileSync')

    const result = await buildLivePhotoMessages({
      platform: 'test', staticUrl, liveVideoUrl, index: 0, context, mergeMode: 'continuous', signal: controller.signal
    })
    const paths = result.tempFiles.map(file => file.filepath)
    expect(paths).toEqual([
      expect.stringMatching(/test_static_.*_0\.jpg$/),
      expect.stringMatching(/test_live_src_.*_0\.mp4$/),
      expect.stringMatching(/test_live_loop_.*_0\.mp4$/),
      expect.stringMatching(/MVIMG_.*_0\.jpg$/)
    ])
    expect(result.messages).toEqual([
      { type: 'video', file: `file://${paths[2]}` },
      { type: 'image', file: `file://${paths[3]}` }
    ])
    expect(result.context).toBe(nextContext)
    expect(result.generatedLivePhoto).toBe(true)
    expect(loopVideoWithTransitionMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      context, mergeMode: 'continuous', signal: controller.signal
    }))
    expect(stat).not.toHaveBeenCalled()
    expect(asyncStat).not.toHaveBeenCalled()
    expect(canEncodeBase64Mock).not.toHaveBeenCalled()
    expect(read.mock.calls.filter(([filepath]) => filepath === paths[2] || filepath === paths[3])).toEqual([])
    expect(removeFileMock).not.toHaveBeenCalled()
  })

  it.each(['video', 'image'])('%s 出口 stat 失败保留已登记清理路径，不误报本地回落成功', async type => {
    configMock.upload = {
      videoSendMode: type === 'video' ? 'base64' : 'file',
      imageSendMode: type === 'image' ? 'base64' : 'file'
    }
    loopVideoWithTransitionMock.mockImplementation(async ({ outputPath }: { outputPath: string }) => {
      writeFileSync(outputPath, mp4Fixture)
      return { success: true }
    })
    const failure = new Error(`${type} stat rejected`)
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(() => { throw failure })
    const asyncStat = vi.spyOn(fs.promises, 'stat').mockRejectedValue(failure)
    const read = vi.spyOn(fs, 'readFileSync')

    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })
    const paths = result.tempFiles.map(file => file.filepath)
    expect(paths).toEqual([
      expect.stringMatching(/test_static_.*_0\.jpg$/),
      expect.stringMatching(/test_live_src_.*_0\.mp4$/),
      expect.stringMatching(/test_live_loop_.*_0\.mp4$/),
      ...(type === 'image' ? [expect.stringMatching(/MVIMG_.*_0\.jpg$/)] : [])
    ])
    const targetPath = paths[type === 'video' ? 2 : 3]
    expect([...stat.mock.calls, ...asyncStat.mock.calls].map(([filepath]) => filepath)).toEqual([targetPath])
    expect(result.messages).toEqual([])
    expect(result.generatedLivePhoto).toBe(false)
    expect(result.context).toBeUndefined()
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith('[test] 实况图处理失败，将回退普通图片', failure)
    expect(read.mock.calls.filter(([filepath]) => filepath === targetPath)).toEqual([])
    expect(canEncodeBase64Mock).not.toHaveBeenCalled()
    expect(removeFileMock).not.toHaveBeenCalled()
  })

  it('循环生成失败不检查未生成视频，仍登记全部路径并保留实况图', async () => {
    configMock.upload.videoSendMode = 'base64'
    loopVideoWithTransitionMock.mockResolvedValue({ success: false })
    const stat = vi.spyOn(fs, 'statSync')
    const asyncStat = vi.spyOn(fs.promises, 'stat')

    const result = await buildLivePhotoMessages({ platform: 'test', staticUrl, liveVideoUrl, index: 0 })
    const paths = result.tempFiles.map(file => file.filepath)
    expect(paths).toEqual([
      expect.stringMatching(/test_static_.*_0\.jpg$/),
      expect.stringMatching(/test_live_src_.*_0\.mp4$/),
      expect.stringMatching(/test_live_loop_.*_0\.mp4$/),
      expect.stringMatching(/MVIMG_.*_0\.jpg$/)
    ])
    expect(result.messages).toEqual([{ type: 'image', file: `file://${paths[3]}` }])
    expect(result.generatedLivePhoto).toBe(true)
    expect(stat).not.toHaveBeenCalled()
    expect(asyncStat).not.toHaveBeenCalled()
    expect(canEncodeBase64Mock).not.toHaveBeenCalled()
    expect(removeFileMock).not.toHaveBeenCalled()
  })

  it('实况图生成失败保留 motion 路径，不尝试编码失败产物', async () => {
    configMock.upload.imageSendMode = 'base64'
    ffmpegMock.mockResolvedValue({ status: false })
    const stat = vi.spyOn(fs, 'statSync')
    const asyncStat = vi.spyOn(fs.promises, 'stat')

    const result = await buildLivePhotoMessages({
      platform: 'test', staticUrl: 'https://example.com/not-an-image.bin', liveVideoUrl, index: 0
    })
    expect(result.messages).toEqual([])
    expect(result.generatedLivePhoto).toBe(false)
    expect(result.tempFiles.map(file => file.filepath)).toEqual([
      expect.stringMatching(/test_static_.*_0\.jpg$/),
      expect.stringMatching(/test_live_src_.*_0\.mp4$/),
      expect.stringMatching(/test_live_loop_.*_0\.mp4$/),
      expect.stringMatching(/MVIMG_.*_0\.jpg$/)
    ])
    expect(stat).not.toHaveBeenCalled()
    expect(asyncStat).not.toHaveBeenCalled()
    expect(canEncodeBase64Mock).not.toHaveBeenCalled()
    expect(removeFileMock).not.toHaveBeenCalled()
  })

  it('循环生成中取消只交回源和半写产物，不重试、不自行清理或补发', async () => {
    configMock.upload = { videoSendMode: 'base64', imageSendMode: 'base64' }
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const completion = Promise.withResolvers<{ success: boolean }>()
    const failure = new Error('loop aborted')
    loopVideoWithTransitionMock.mockImplementation(({ outputPath }: { outputPath: string }) => {
      writeFileSync(outputPath, mp4Fixture.subarray(0, 2))
      started.resolve()
      return completion.promise
    })
    const stat = vi.spyOn(fs, 'statSync')
    const asyncStat = vi.spyOn(fs.promises, 'stat')
    const task = buildLivePhotoMessages({
      platform: 'test', staticUrl, liveVideoUrl, index: 0, signal: controller.signal
    })
    try {
      expect(await Promise.race([
        started.promise.then(() => 'started'),
        task.then(() => 'settled')
      ])).toBe('started')
      expect(removeFileMock).not.toHaveBeenCalled()
      controller.abort(failure)
      completion.reject(failure)
      const result = await task

      expect(result.messages).toEqual([])
      expect(result.generatedLivePhoto).toBe(false)
      expect(result.tempFiles.map(file => file.filepath)).toEqual([
        expect.stringMatching(/test_static_.*_0\.jpg$/),
        expect.stringMatching(/test_live_src_.*_0\.mp4$/),
        expect.stringMatching(/test_live_loop_.*_0\.mp4$/)
      ])
      expect(loopVideoWithTransitionMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ signal: controller.signal }))
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith('[test] 实况图处理失败，将回退普通图片', failure)
      expect(stat).not.toHaveBeenCalled()
      expect(asyncStat).not.toHaveBeenCalled()
      expect(canEncodeBase64Mock).not.toHaveBeenCalled()
      expect(removeFileMock).not.toHaveBeenCalled()
    } finally {
      completion.resolve({ success: false })
      await task
    }
  })
})

describe('buildLivePhotoTipMessage', () => {
  // 求值期加载 Render 会连带 puppeteer 与 runtime/config 的顶层 await，不 mock 这条链的测试整文件收集失败
  it('loads Render only when the tip image is needed, not at module evaluation', async () => {
    expect(renderLoadsAtImport).toBe(0)
    renderMock.mockResolvedValue(['rendered-tip'])

    await buildLivePhotoTipMessage()
    expect(renderModuleLoads.count).toBe(1)
  })

  it('returns the rendered tip image when rendering succeeds', async () => {
    renderMock.mockResolvedValue(['rendered-tip'])

    expect(await buildLivePhotoTipMessage()).toEqual(['rendered-tip'])
    // 不带 payload 是契约的一部分：这张图纯静态，组件不读 props.data。
    // 传了字段就会让调用方以为能改文案，而实际改不动（见 components/types.ts）。
    expect(renderMock).toHaveBeenCalledWith('other/live-photo-tip')
  })

  it('falls back to plain text when rendering throws', async () => {
    renderMock.mockRejectedValue(new Error('render down'))

    // 回退文本要跟图上写死的那两句说同一件事，别一个让点「查看原图」、一个让直接存相册。
    expect(await buildLivePhotoTipMessage()).toBe('保存原图：点击「查看原图」后保存到相册即可识别为实况照片')
  })
})
