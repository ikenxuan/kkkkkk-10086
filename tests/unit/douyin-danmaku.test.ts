import { existsSync } from 'node:fs'
import { access, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { crc32 } from 'node:zlib'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

const screenshotMock = vi.hoisted(() => vi.fn())
const screenshotFileMock = vi.hoisted(() => vi.fn())
const ffmpegMock = vi.hoisted(() => vi.fn())

// 只换 ffmpeg：FFMPEG_QUIET_ARGS 被 danmaku-ffmpeg 静态引用，FFMPEG_MAX_BUFFER 由 defaultFfmpegRunner 动态解构，都要保留真值
vi.mock('../../src/module/utils/media/ffmpeg', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/module/utils/media/ffmpeg')>(),
  ffmpeg: ffmpegMock
}))

vi.mock('../../src/runtime/puppeteer', () => ({
  default: {
    screenshot: screenshotMock,
    screenshots: vi.fn(),
    screenshotFile: screenshotFileMock,
    screenshotsFile: vi.fn()
  }
}))

const configAppState = vi.hoisted(() => ({ removeCache: true as boolean | undefined }))

vi.mock('@/module/utils/config/Config', () => ({
  default: { app: configAppState }
}))

// burnDouyinDanmaku 的失败分支现在会记日志再降级，所以这个文件也得和其余 26 个用例文件
// 一样先把全局 logger 补上，否则 catch 块自己抛 ReferenceError，把「退回无弹幕原视频」
// 的优雅降级变成硬失败。
globalThis.logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  mark: vi.fn(),
  blue: (value: string) => value,
  green: (value: string) => value,
  magenta: (value: string) => value,
  cyan: (value: string) => value,
  yellow: (value: string) => value,
  red: (value: string) => value
} as unknown as typeof logger

import {
  burnDouyinDanmaku,
  type DanmakuOverlay,
  type DouyinCommandOptions,
  type DouyinEmojiInfo,
  type DouyinStripRenderRequest
} from '@/module/platform/douyin/parse/danmaku'
import type { DouyinDanmakuElem } from '@/module/platform/douyin/types'
import {
  DEFAULT_DANMAKU_TEMP_DIR,
  fetchDouyinEmojiList,
  formatLikeCount,
  generateDouyinASS,
  selectLikedDanmaku,
  splitDanmakuSegments
} from '@/module/platform/douyin/parse/danmaku-ass'
import { buildDouyinFfmpegPlan } from '@/module/platform/douyin/parse/danmaku-ffmpeg'
import { currentMediaDirectories, withMediaTaskScope } from '@/module/utils/cache/media-scope'
import { CacheManager, createCacheLifecycle } from '@/module/utils/cache/workspace'

const temporaryDirectories: string[] = []

const createTemporaryDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'kkkkkk-douyin-danmaku-'))
  temporaryDirectories.push(directory)
  return directory
}

// 默认目录落在真实 cwd 下（temp/ 已 gitignore），先记下跑前还不存在的那几层，收尾由深到浅只删空目录
const createdDefaultDirectories: string[] = []
for (let directory = DEFAULT_DANMAKU_TEMP_DIR; !existsSync(directory); directory = dirname(directory)) {
  createdDefaultDirectories.push(directory)
}

/** 与 `runtime/puppeteer.ts` 静态 HTML 拦截同一判据：相对 cwd 不能为空、不能以 `..` 越出、不能仍是绝对路径（跨盘） */
const expectInsideCwd = (path: string): void => {
  const relativePath = relative(process.cwd(), path)
  expect(relativePath, path).not.toBe('')
  expect(relativePath === '..' || relativePath.startsWith(`..${sep}`), path).toBe(false)
  expect(isAbsolute(relativePath), path).toBe(false)
}

/** 只有签名与 IHDR 块的 PNG 头，CRC 按内容算好 */
const createPng = (width: number, height: number): Buffer => {
  const png = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
  png.writeUInt32BE(13, 8)
  png.write('IHDR', 12, 'latin1')
  png.writeUInt32BE(width, 16)
  png.writeUInt32BE(height, 20)
  png.writeUInt32BE(crc32(png.subarray(12, 29)), 29)
  return png
}

const makeDanmaku = (
  danmakuId: string,
  diggCount?: number,
  text = danmakuId,
  offsetTime = 0
): DouyinDanmakuElem => ({
  danmaku_id: danmakuId,
  offset_time: offsetTime,
  text,
  ...(diggCount === undefined ? {} : { digg_count: diggCount })
})

const emojiList: DouyinEmojiInfo[] = [
  { name: '[抱抱你]', url: 'https://emoji.example/hug-long.png' },
  { name: '[笑哭]', url: 'https://emoji.example/laugh.png' },
  { name: '[抱抱]', url: 'https://emoji.example/hug.png' }
]

afterEach(async () => {
  screenshotMock.mockReset()
  screenshotFileMock.mockReset()
  vi.restoreAllMocks()
  await Promise.all(temporaryDirectories.splice(0).map(async directory => {
    await rm(directory, { recursive: true, force: true })
  }))
})

afterAll(async () => {
  for (const directory of createdDefaultDirectories) {
    await rmdir(directory).catch(() => undefined)
  }
})

describe('formatLikeCount', () => {
  it.each([
    [0, '0'],
    [14, '14'],
    [9999, '9999']
  ])('keeps a sub-threshold like count %d as %s', (count, expected) => {
    expect(formatLikeCount(count)).toBe(expected)
  })

  it.each([
    [10000, '1.0w'],
    [24800, '2.4w'],
    [24999, '2.4w'],
    [1001900, '100.1w']
  ])('truncates the ten-thousand unit for %d instead of rounding it up', (count, expected) => {
    expect(formatLikeCount(count)).toBe(expected)
  })
})

describe('splitDanmakuSegments', () => {
  it('preserves the order of mixed text and emoji placeholders', () => {
    expect(splitDanmakuSegments('开场[抱抱你]中间[笑哭]结尾', emojiList)).toEqual([
      { type: 'text', content: '开场' },
      { type: 'emoji', name: '[抱抱你]', url: 'https://emoji.example/hug-long.png' },
      { type: 'text', content: '中间' },
      { type: 'emoji', name: '[笑哭]', url: 'https://emoji.example/laugh.png' },
      { type: 'text', content: '结尾' }
    ])
  })

  it('prefers a longer placeholder even when emoji definitions are unsorted', () => {
    const shortPrefix = { name: '[抱抱', url: 'https://emoji.example/hug-prefix.png' }
    expect(splitDanmakuSegments('[抱抱你]', [shortPrefix, emojiList[0]])).toEqual([
      { type: 'emoji', name: '[抱抱你]', url: 'https://emoji.example/hug-long.png' }
    ])
  })

  it('does not emit empty text segments around adjacent emoji placeholders', () => {
    expect(splitDanmakuSegments('[笑哭][抱抱]未收录[未知]', emojiList)).toEqual([
      { type: 'emoji', name: '[笑哭]', url: 'https://emoji.example/laugh.png' },
      { type: 'emoji', name: '[抱抱]', url: 'https://emoji.example/hug.png' },
      { type: 'text', content: '未收录[未知]' }
    ])
  })

  it('falls back to one plain-text segment when no emoji definitions are available', () => {
    expect(splitDanmakuSegments('文字[笑哭]', [])).toEqual([
      { type: 'text', content: '文字[笑哭]' }
    ])
  })
})

describe('selectLikedDanmaku', () => {
  it('returns an empty selection when no danmaku has a positive like count', () => {
    const selection = selectLikedDanmaku([
      makeDanmaku('missing'),
      makeDanmaku('zero', 0),
      makeDanmaku('negative', -1)
    ])

    expect(selection).toEqual({
      ids: new Set(),
      candidateCount: 0,
      target: 5
    })
  })

  it('selects every positive candidate when the candidate count is within the target', () => {
    const selection = selectLikedDanmaku([
      makeDanmaku('first', 1),
      makeDanmaku('ignored', 0),
      makeDanmaku('second', 8)
    ])

    expect(selection).toEqual({
      ids: new Set(['first', 'second']),
      candidateCount: 2,
      target: 5
    })
  })

  it('scales the target with total volume, selects the most-liked entries, and keeps input order intact', () => {
    const danmaku = Array.from({ length: 100 }, (_, index) => makeDanmaku(`dm-${index}`, index + 1))
    const originalOrder = danmaku.map(item => item.danmaku_id)

    const selection = selectLikedDanmaku(danmaku)

    expect(selection.target).toBe(15)
    expect(selection.candidateCount).toBe(100)
    expect(selection.ids).toEqual(new Set(Array.from({ length: 15 }, (_, index) => `dm-${index + 85}`)))
    expect(danmaku.map(item => item.danmaku_id)).toEqual(originalOrder)
  })

  it('keeps all candidates tied at the target cutoff', () => {
    const selection = selectLikedDanmaku([
      makeDanmaku('nine', 9),
      makeDanmaku('eight', 8),
      makeDanmaku('seven', 7),
      makeDanmaku('six', 6),
      makeDanmaku('five-a', 5),
      makeDanmaku('five-b', 5),
      makeDanmaku('zero-a', 0),
      makeDanmaku('zero-b', 0),
      makeDanmaku('zero-c', 0)
    ])

    expect(selection.target).toBe(5)
    expect(selection.candidateCount).toBe(6)
    expect(selection.ids).toEqual(new Set(['nine', 'eight', 'seven', 'six', 'five-a', 'five-b']))
  })
})

describe('fetchDouyinEmojiList', () => {
  it('normalizes the upstream response, filters invalid rows, and sorts longer names first', async () => {
    const result = await fetchDouyinEmojiList(async () => ({
      data: {
        emoji_list: [
          { display_name: '[抱抱]', emoji_url: { url_list: ['https://emoji.example/hug.png'] } },
          { display_name: '', emoji_url: { url_list: ['https://emoji.example/invalid.png'] } },
          { display_name: '[抱抱你]', emoji_url: { url_list: ['https://emoji.example/hug-long.png'] } },
          { display_name: '[无图]', emoji_url: { url_list: [] } }
        ]
      }
    }))

    expect(result).toEqual([
      { name: '[抱抱你]', url: 'https://emoji.example/hug-long.png' },
      { name: '[抱抱]', url: 'https://emoji.example/hug.png' }
    ])
  })

  it('returns an empty list when no integration fetcher exists or the injected request fails', async () => {
    expect(await fetchDouyinEmojiList()).toEqual([])
    expect(await fetchDouyinEmojiList(async () => {
      throw new Error('offline')
    })).toEqual([])
  })
})

describe('generateDouyinASS', () => {
  it('routes the default strip renderer through the static-file Puppeteer API', async () => {
    const tempDir = await createTemporaryDirectory()
    screenshotFileMock.mockResolvedValue(createPng(64, 20))

    const result = await generateDouyinASS([
      makeDanmaku('default-renderer', 0, '默认[笑哭]')
    ], 1080, 1920, {
      tempDir,
      emojiList
    })

    expect(screenshotMock).not.toHaveBeenCalled()
    expect(screenshotFileMock).toHaveBeenCalledWith(
      'kkkkkk-10086/douyin/danmaku-strip',
      expect.stringMatching(/douyin_danmaku_.*\.html$/),
      expect.objectContaining({
        saveId: expect.stringMatching(/^douyin_danmaku_.*$/),
        imgType: 'png',
        omitBackground: true,
        pageGotoParams: { waitUntil: 'networkidle0', timeout: 15000 }
      })
    )
    expect(screenshotFileMock.mock.calls[0]?.[2]).not.toHaveProperty('tplFile')
    expect(result.overlays).toHaveLength(1)
  })

  it('defaults strip HTML into a directory under process.cwd() so the static-file intercept accepts it', async () => {
    screenshotFileMock.mockResolvedValue(createPng(64, 20))

    const result = await generateDouyinASS([
      makeDanmaku('default-dir', 0, '默认目录[笑哭]')
    ], 1080, 1920, { emojiList })
    await Promise.all(result.tempFiles.map(async file => await rm(file, { force: true })))

    expect(screenshotFileMock).toHaveBeenCalledTimes(1)
    const htmlPath = String(screenshotFileMock.mock.calls[0]?.[1])
    expectInsideCwd(htmlPath)
    expect(dirname(htmlPath)).toBe(DEFAULT_DANMAKU_TEMP_DIR)
    expect(result.overlays).toHaveLength(1)
  })

  it('renders emoji strips, reads PNG dimensions, and reuses one render for identical content', async () => {
    const tempDir = await createTemporaryDirectory()
    const renderStrip = vi.fn(async (_request: DouyinStripRenderRequest) => createPng(321, 45))

    const result = await generateDouyinASS([
      makeDanmaku('emoji-1', 0, '相同[笑哭]', 0),
      makeDanmaku('emoji-2', 0, '相同[笑哭]', 2000)
    ], 1080, 1920, {
      tempDir,
      emojiFetcher: async () => emojiList,
      renderStrip
    })

    expect(renderStrip).toHaveBeenCalledTimes(1)
    expect(renderStrip.mock.calls[0]?.[0]).toMatchObject({
      text: '相同[笑哭]',
      likeLabel: null
    })
    expect(renderStrip.mock.calls[0]?.[0].html).toContain('https://emoji.example/laugh.png')
    expect(result.overlays).toHaveLength(2)
    expect(result.overlays[0]).toMatchObject({ width: 321, height: 45, moveW: 321 })
    expect(result.overlays[1]?.pngPath).toBe(result.overlays[0]?.pngPath)
    expect(result.stats).toMatchObject({ likedOverlays: 0, emojiOverlays: 2 })
  })

  it('normalizes Buffer, plain base64, and Yunzai image segment render results', async () => {
    const png = createPng(19, 7)
    const base64 = png.toString('base64')
    const renderResults: unknown[] = [
      png,
      base64,
      { type: 'image', data: `base64://${base64}` },
      [{ type: 'image', data: base64 }]
    ]

    for (const [index, renderResult] of renderResults.entries()) {
      const tempDir = await createTemporaryDirectory()
      const result = await generateDouyinASS([
        makeDanmaku(`emoji-${index}`, 0, '[笑哭]')
      ], 1080, 1920, {
        tempDir,
        emojiFetcher: async () => emojiList,
        renderStrip: async () => renderResult
      })

      expect(result.overlays[0]).toMatchObject({ width: 19, height: 7 })
    }
  })

  it('drops the strip overlay when the rendered PNG header fails its IHDR CRC check', async () => {
    const tempDir = await createTemporaryDirectory()
    const png = createPng(19, 7)
    png.writeUInt32BE((png.readUInt32BE(29) ^ 1) >>> 0, 29)

    const result = await generateDouyinASS([
      makeDanmaku('bad-crc', 0, '文字[笑哭]')
    ], 1080, 1920, {
      tempDir,
      emojiFetcher: async () => emojiList,
      renderStrip: async () => png
    })

    expect(result.overlays).toEqual([])
    expect(result.ass).toContain('文字[笑哭]')
  })

  it('falls back to a plain ASS dialogue when strip rendering fails', async () => {
    const tempDir = await createTemporaryDirectory()
    const result = await generateDouyinASS([
      makeDanmaku('fallback', 0, '文字[笑哭]')
    ], 1080, 1920, {
      tempDir,
      emojiFetcher: async () => emojiList,
      renderStrip: async () => {
        throw new Error('renderer unavailable')
      }
    })

    expect(result.overlays).toEqual([])
    expect(result.ass).toContain('文字[笑哭]')
    expect(result.stats.emojiOverlays).toBe(0)
  })

  it('reuses an explicit emoji list across calls without invoking either fetcher alias', async () => {
    const tempDir = await createTemporaryDirectory()
    const sharedEmojiList = Object.freeze([
      Object.freeze({ name: '[共享]', url: 'https://emoji.example/shared.png' })
    ]) satisfies readonly DouyinEmojiInfo[]
    const emojiFetcher = vi.fn(async () => emojiList)
    const fetchEmoji = vi.fn(async () => emojiList)
    const requests: DouyinStripRenderRequest[] = []

    for (const danmakuId of ['shared-first', 'shared-second']) {
      await generateDouyinASS([
        makeDanmaku(danmakuId, 0, '复用[共享]')
      ], 1080, 1920, {
        tempDir,
        emojiList: sharedEmojiList,
        emojiFetcher,
        fetchEmoji,
        renderStrip: async request => {
          requests.push(request)
          return createPng(120, 24)
        }
      })
    }

    expect(emojiFetcher).not.toHaveBeenCalled()
    expect(fetchEmoji).not.toHaveBeenCalled()
    expect(requests).toHaveLength(2)
    expect(requests.every(request => request.segments.some(segment =>
      segment.type === 'emoji' && segment.url === sharedEmojiList[0].url
    ))).toBe(true)
    expect(sharedEmojiList).toEqual([
      { name: '[共享]', url: 'https://emoji.example/shared.png' }
    ])
  })

  it('arbitrates liked danmaku first and includes its formatted like badge in the strip HTML', async () => {
    const tempDir = await createTemporaryDirectory()
    const requests: DouyinStripRenderRequest[] = []

    const result = await generateDouyinASS([
      makeDanmaku('normal', 0, '普通[笑哭]'),
      makeDanmaku('liked', 24800, '高赞')
    ], 500, 100, {
      danmakuArea: 0.05,
      tempDir,
      emojiFetcher: async () => emojiList,
      renderStrip: async request => {
        requests.push(request)
        return createPng(120, 16)
      }
    })

    const likedRequest = requests.find(request => request.likeLabel !== null)
    expect(likedRequest).toMatchObject({ text: '高赞', likeLabel: '2.4w' })
    expect(likedRequest?.html).toContain('like-badge')
    expect(likedRequest?.html).toContain('2.4w')
    expect(result.overlays).toHaveLength(1)
    expect(result.stats).toMatchObject({
      likedOverlays: 1,
      emojiOverlays: 0,
      likedCandidates: 1,
      likedTarget: 5
    })
  })
})

describe('buildDouyinFfmpegPlan', () => {
  const baseDirectory = resolve('media files')
  const baseInput = {
    videoPath: join(baseDirectory, 'source.mp4'),
    outputPath: join(baseDirectory, 'output.mp4'),
    assPath: join(baseDirectory, 'source_danmaku.ass'),
    filterScriptPath: join(baseDirectory, 'douyin-filter.txt'),
    width: 1080,
    height: 1920,
    scrollTime: 8,
    encoder: 'libx264'
  } as const

  it('uses relative paths from the output directory for an ordinary subtitles filter', () => {
    const plan = buildDouyinFfmpegPlan({ ...baseInput, overlays: [] })

    expect(plan.cwd).toBe(dirname(baseInput.outputPath))
    // 逐元素比对整条 argv，而不是在拼好的命令串里找子串：这才是真正交给
    // execFile 的东西。顺带钉住「路径不带引号」——argv 里带引号的话 ffmpeg
    // 会把字面量的 `"` 当成文件名的一部分，那种 bug 用 toContain 是看不出来的。
    expect(plan.args).toEqual([
      '-hide_banner', '-loglevel', 'error', '-nostats',
      '-y',
      '-i', 'source.mp4',
      '-vf', "fps=60,subtitles='source_danmaku.ass'",
      '-r', '60',
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      'output.mp4'
    ])
    expect(plan.args).not.toContain('-filter_complex')
    // 绝对路径不该出现在任何一个参数里（cwd 已经切到输出目录）
    expect(plan.args.some(argument => argument.includes(baseDirectory))).toBe(false)
    expect(plan.tempFiles).toEqual([])
  })

  it('deduplicates PNG inputs and moves the timed graph into a temporary filter script', () => {
    const overlay: DanmakuOverlay = {
      pngPath: join(baseDirectory, 'strip.png'),
      startTime: 1000,
      endTime: 9000,
      y: 12,
      moveW: 200,
      width: 200,
      height: 32
    }
    const plan = buildDouyinFfmpegPlan({
      ...baseInput,
      overlays: [overlay, { ...overlay, startTime: 2000, endTime: 10000 }]
    })

    expect(plan.args.slice(0, 4)).toEqual(['-hide_banner', '-loglevel', 'error', '-nostats'])
    // 相邻两个元素：选项名和它的值在 argv 里必须分开
    const scriptIndex = plan.args.indexOf('-filter_complex_script')
    expect(scriptIndex).toBeGreaterThan(-1)
    expect(plan.args[scriptIndex + 1]).toBe('douyin-filter.txt')
    // 大滤镜图走脚本文件，不进 argv
    expect(plan.args).not.toContain('-filter_complex')
    // 同一个 PNG 复用一个输入，不重复 -i
    expect(plan.args.filter(argument => argument.endsWith('strip.png'))).toHaveLength(1)
    // 标签名不带引号：方括号以前要写成 `"[vout]"` 躲 shell 通配符，argv 直传后必须是裸的
    expect(plan.args).toContain('[vout]')
    expect(plan.args).not.toContain('"[vout]"')
    expect(plan.filterComplex).toContain("overlay=x='1080-(t-1.000)*160.000'")
    expect(plan.filterComplex).toContain("enable='between(t,1.000,9.000)'")
    expect(plan.filterScriptPath).toBe(baseInput.filterScriptPath)
    expect(plan.tempFiles).toEqual([baseInput.filterScriptPath])
  })

  it('keeps a large overlay graph out of the Windows command line', () => {
    const overlays: DanmakuOverlay[] = Array.from({ length: 400 }, (_, index) => ({
      pngPath: join(baseDirectory, `strip-${index % 4}.png`),
      startTime: index * 100,
      endTime: index * 100 + 8000,
      y: index % 20,
      moveW: 200,
      width: 200,
      height: 32
    }))

    const plan = buildDouyinFfmpegPlan({ ...baseInput, overlays })

    expect(plan.filterComplex?.length).toBeGreaterThan(30_000)
    // 改成 argv 之后这条限制依然要守：Windows 的 CreateProcess 把整个 argv
    // 拼成一条命令行（上限 32767 字符），所以「大滤镜图必须走脚本文件」
    // 和以前一样是硬要求，只是现在量的是参数总长而不是命令串长度
    expect(plan.args.join(' ').length).toBeLessThan(2_000)
    expect(plan.args.some(argument => argument.includes('between(t'))).toBe(false)
    expect(plan.overlayInputCount).toBe(4)
  })

  it('D1 libsvtav1 uses a numeric preset instead of medium', () => {
    const plan = buildDouyinFfmpegPlan({ ...baseInput, encoder: 'libsvtav1', overlays: [] })

    const presetIndex = plan.args.indexOf('-preset')
    expect(plan.args.slice(presetIndex, presetIndex + 2)).toEqual(['-preset', '6'])
    expect(plan.args).not.toContain('medium')
  })

  it('D2 libaom-av1 uses -cpu-used and no -preset', () => {
    const plan = buildDouyinFfmpegPlan({ ...baseInput, encoder: 'libaom-av1', overlays: [] })

    const cpuIndex = plan.args.indexOf('-cpu-used')
    expect(plan.args.slice(cpuIndex, cpuIndex + 2)).toEqual(['-cpu-used', '4'])
    expect(plan.args).not.toContain('-preset')
  })

  it('S08 audioCodec=aac-lc 时将音轨重编码为 AAC-LC，默认保留 copy', () => {
    const defaultPlan = buildDouyinFfmpegPlan({ ...baseInput, overlays: [] })
    expect(defaultPlan.args).toContain('-c:a')
    expect(defaultPlan.args[defaultPlan.args.indexOf('-c:a') + 1]).toBe('copy')
    expect(defaultPlan.args).not.toContain('aac_low')

    const aacPlan = buildDouyinFfmpegPlan({ ...baseInput, encoder: 'libx264', audioCodec: 'aac-lc', overlays: [] })
    expect(aacPlan.args).toContain('libx264')
    const caIdx = aacPlan.args.indexOf('-c:a')
    expect(aacPlan.args.slice(caIdx, caIdx + 6)).toEqual(['-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k'])
  })
})

describe('burnDouyinDanmaku', () => {
  it('uses injected ffprobe/ffmpeg runners and returns false instead of blocking the original video on failure', async () => {
    const tempDir = await createTemporaryDirectory()
    const videoPath = join(tempDir, 'source video.mp4')
    const outputPath = join(tempDir, 'output video.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))

    const ffprobeRunner = vi.fn(async () => {
      throw new Error('probe unavailable')
    })
    const ffmpegRunner = vi.fn(async (_args: readonly string[]) => {
      throw new Error('encode failed')
    })

    await expect(burnDouyinDanmaku(videoPath, [
      makeDanmaku('plain', 0, '纯文字弹幕')
    ], outputPath, {
      tempDir,
      emojiFetcher: async () => [],
      ffprobeRunner,
      ffmpegRunner
    })).resolves.toBe(false)

    expect(ffprobeRunner).toHaveBeenCalledTimes(1)
    expect(ffmpegRunner).toHaveBeenCalledTimes(1)
    // 滤镜串整个是一个 argv 元素，所以找「某个元素包含 subtitles=」而不是搜整条命令串
    expect(ffmpegRunner.mock.calls[0]?.[0]?.some(argument => argument.includes('subtitles='))).toBe(true)
  })

  it('writes and cleans a filter script while reusing explicit emoji data and one PNG input', async () => {
    const tempDir = await createTemporaryDirectory()
    const videoPath = join(tempDir, 'source video.mp4')
    const outputPath = join(tempDir, 'output video.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))

    const sharedEmojiList = Object.freeze([
      Object.freeze({ name: '[共享]', url: 'https://emoji.example/shared.png' })
    ]) satisfies readonly DouyinEmojiInfo[]
    const emojiFetcher = vi.fn(async () => emojiList)
    const renderStrip = vi.fn(async () => createPng(200, 32))
    let ffmpegArgs: readonly string[] = []
    let filterScriptPath = ''
    let filterScript = ''

    const ffprobeRunner = vi.fn(async (args: readonly string[], options?: DouyinCommandOptions) => {
      // 带空格的路径以裸值出现在 argv 里，不再带引号 —— execFile 不经过 shell，
      // 引号留着会变成文件名的一部分
      expect(args).toContain('source video.mp4')
      expect(args.join(' ')).not.toContain(tempDir)
      expect(options).toEqual({ cwd: tempDir, timeout: 10_000 })
      return { status: true, stdout: '1080x1920' }
    })
    const ffmpegRunner = vi.fn(async (args: readonly string[], options?: DouyinCommandOptions) => {
      ffmpegArgs = args
      expect(options).toEqual({ cwd: tempDir, timeout: 0 })
      // argv 里选项和它的值是相邻两个元素，取值就是取下一个元素，不用再正则剥引号
      const scriptArgument = args[args.indexOf('-filter_complex_script') + 1]
      expect(scriptArgument).toBeTruthy()
      filterScriptPath = resolve(options?.cwd ?? '', scriptArgument ?? '')
      filterScript = await readFile(filterScriptPath, 'utf8')
      return { status: true }
    })

    await expect(burnDouyinDanmaku(videoPath, [
      makeDanmaku('shared-first', 0, '复用[共享]', 0),
      makeDanmaku('shared-second', 0, '复用[共享]', 9000)
    ], outputPath, {
      tempDir,
      emojiList: sharedEmojiList,
      emojiFetcher,
      renderStrip,
      ffprobeRunner,
      ffmpegRunner
    })).resolves.toBe(true)

    expect(emojiFetcher).not.toHaveBeenCalled()
    expect(renderStrip).toHaveBeenCalledTimes(1)
    expect(ffmpegArgs).toContain('-filter_complex_script')
    // 滤镜图始终走脚本文件，不作为 -filter_complex 的内联值
    expect(ffmpegArgs).not.toContain('-filter_complex')
    // 路径全部相对 cwd，绝对路径不出现在参数里
    expect(ffmpegArgs.join(' ')).not.toContain(tempDir)
    // 两条弹幕复用同一个 PNG，只有一个 .png 输入
    expect(ffmpegArgs.filter(argument => argument.endsWith('.png'))).toHaveLength(1)
    expect(filterScript).toContain('split=2')
    expect(filterScript).toContain("overlay=x='")
    expect(filterScriptPath).not.toBe('')
    await expect(access(filterScriptPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps every intermediate file under process.cwd() by default and still cleans them all up', async () => {
    const mediaDirectory = await createTemporaryDirectory()
    const videoPath = join(mediaDirectory, 'source.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))
    screenshotFileMock.mockResolvedValue(createPng(200, 32))
    const preexisting = new Set(existsSync(DEFAULT_DANMAKU_TEMP_DIR) ? await readdir(DEFAULT_DANMAKU_TEMP_DIR) : [])
    let scriptPath = ''
    let created: string[] = []

    await expect(burnDouyinDanmaku(videoPath, [
      makeDanmaku('default-dir', 0, '默认目录[笑哭]')
    ], join(mediaDirectory, 'output.mp4'), {
      emojiList,
      ffprobeRunner: async () => ({ status: true, stdout: '1080x1920' }),
      // 断言不能写在 runner 里：burnDouyinDanmaku 的 catch 会把断言失败吞成 false，这里只取证
      ffmpegRunner: async (args, options) => {
        scriptPath = resolve(options?.cwd ?? '', args[args.indexOf('-filter_complex_script') + 1] ?? '')
        created = (await readdir(dirname(scriptPath)))
          .filter(name => name.startsWith('douyin_danmaku_') && !preexisting.has(name))
        return { status: true }
      }
    })).resolves.toBe(true)

    expectInsideCwd(String(screenshotFileMock.mock.calls[0]?.[1]))
    expectInsideCwd(scriptPath)
    expect(created.map(name => name.slice(name.indexOf('.'))).sort())
      .toEqual(['.ass', '.filter_complex.txt', '.html', '.png'])
    for (const name of created) {
      await expect(access(join(dirname(scriptPath), name))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('D3 skips before rendering strips when the estimate exceeds the deadline', async () => {
    const tempDir = await createTemporaryDirectory()
    const videoPath = join(tempDir, 'source.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))
    const renderStrip = vi.fn(async () => createPng(200, 32))
    const ffmpegRunner = vi.fn(async () => ({ status: true }))
    const onBudgetStop = vi.fn()

    await expect(burnDouyinDanmaku(videoPath, [
      makeDanmaku('slow', 0, '超时[笑哭]')
    ], join(tempDir, 'output.mp4'), {
      tempDir,
      emojiList,
      renderStrip,
      ffprobeRunner: async () => ({ status: true, stdout: '1080x1920\n600\n' }),
      ffmpegRunner,
      deadlineMs: Date.now() + 60_000,
      onBudgetStop
    })).resolves.toBe(false)

    expect(ffmpegRunner).not.toHaveBeenCalled()
    expect(renderStrip).not.toHaveBeenCalled()
    expect(onBudgetStop).toHaveBeenCalledTimes(1)
    expect(onBudgetStop).toHaveBeenCalledWith('over-budget')
  })

  it('D8 skips silently when the external signal is already aborted, even over budget', async () => {
    const tempDir = await createTemporaryDirectory()
    const videoPath = join(tempDir, 'source.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))
    const renderStrip = vi.fn(async () => createPng(200, 32))
    const ffmpegRunner = vi.fn(async () => ({ status: true }))
    const onBudgetStop = vi.fn()
    const controller = new AbortController()
    controller.abort()

    await expect(burnDouyinDanmaku(videoPath, [
      makeDanmaku('aborted', 0, '已取消')
    ], join(tempDir, 'output.mp4'), {
      tempDir,
      emojiList,
      renderStrip,
      ffprobeRunner: async () => ({ status: true, stdout: '1080x1920\n600\n' }),
      ffmpegRunner,
      deadlineMs: Date.now() + 60_000,
      signal: controller.signal,
      onBudgetStop
    })).resolves.toBe(false)

    expect(ffmpegRunner).not.toHaveBeenCalled()
    expect(renderStrip).not.toHaveBeenCalled()
    expect(onBudgetStop).not.toHaveBeenCalled()
  })

  it('D4 removes the partial output when ffmpeg reports failure', async () => {
    const tempDir = await createTemporaryDirectory()
    const videoPath = join(tempDir, 'source.mp4')
    const outputPath = join(tempDir, 'output.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))

    await expect(burnDouyinDanmaku(videoPath, [makeDanmaku('plain', 0, '纯文字弹幕')], outputPath, {
      tempDir,
      emojiFetcher: async () => [],
      ffprobeRunner: async () => ({ status: true, stdout: '1080x1920' }),
      ffmpegRunner: async () => {
        await writeFile(outputPath, Buffer.from('partial'))
        return { status: false }
      }
    })).resolves.toBe(false)

    await expect(access(outputPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('D5 hands an external signal to the runner only when there is one', async () => {
    const tempDir = await createTemporaryDirectory()
    const videoPath = join(tempDir, 'source video.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))
    const ffmpegRunner = vi.fn(async (_args: readonly string[], _options?: DouyinCommandOptions) => ({ status: true }))
    const controller = new AbortController()
    const burn = (signal?: AbortSignal) => burnDouyinDanmaku(videoPath, [makeDanmaku('plain', 0, '纯文字弹幕')], join(tempDir, 'output video.mp4'), {
      tempDir,
      emojiFetcher: async () => [],
      ffprobeRunner: async () => ({ status: true, stdout: '1080x1920' }),
      ffmpegRunner,
      ...(signal ? { signal } : {})
    })

    await expect(burn(controller.signal)).resolves.toBe(true)
    await expect(burn()).resolves.toBe(true)

    expect(ffmpegRunner.mock.calls[0]?.[1]).toEqual({ cwd: tempDir, timeout: 0, signal: controller.signal })
    expect(ffmpegRunner.mock.calls[1]?.[1]).toEqual({ cwd: tempDir, timeout: 0 })
  })

  it('D6 kills the runner at the deadline, reports killed and leaves no output', async () => {
    const tempDir = await createTemporaryDirectory()
    const videoPath = join(tempDir, 'source.mp4')
    const outputPath = join(tempDir, 'output.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))
    const onBudgetStop = vi.fn()
    let listening = false
    const ffmpegRunner = vi.fn(async (_args: readonly string[], options?: DouyinCommandOptions) => {
      await writeFile(outputPath, Buffer.from('partial'))
      return await new Promise<{ status: boolean }>(resolve => {
        options?.signal?.addEventListener('abort', () => resolve({ status: false }), { once: true })
        listening = true
      })
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const pending = burnDouyinDanmaku(videoPath, [makeDanmaku('plain', 0, '纯文字弹幕')], outputPath, {
        tempDir,
        emojiFetcher: async () => [],
        ffprobeRunner: async () => ({ status: true, stdout: '1080x1920' }),
        ffmpegRunner,
        deadlineMs: Date.now() + 60_000,
        onBudgetStop
      })
      // runner 被调用时真实 writeFile 还没完，先推时钟会让 abort 落在挂监听之前
      await vi.waitFor(() => expect(listening).toBe(true))
      await vi.advanceTimersByTimeAsync(60_000)

      await expect(pending).resolves.toBe(false)
    } finally {
      vi.useRealTimers()
    }
    expect(onBudgetStop).toHaveBeenCalledTimes(1)
    expect(onBudgetStop).toHaveBeenCalledWith('killed')
    await expect(access(outputPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('D7 the default ffmpeg runner asks exec to self-kill with a large buffer', async () => {
    const tempDir = await createTemporaryDirectory()
    const videoPath = join(tempDir, 'source video.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))
    ffmpegMock.mockReset()
    ffmpegMock.mockResolvedValue({ status: true })

    await burnDouyinDanmaku(videoPath, [makeDanmaku('plain', 0, '纯文字弹幕')], join(tempDir, 'output video.mp4'), {
      tempDir,
      emojiFetcher: async () => [],
      ffprobeRunner: async () => ({ status: true, stdout: '1080x1920' }),
      deadlineMs: Date.now() + 60_000
    })

    expect(ffmpegMock).toHaveBeenCalledTimes(1)
    expect(ffmpegMock.mock.calls[0]?.[1]).toMatchObject({
      cwd: tempDir,
      timeout: 0,
      signal: expect.any(AbortSignal),
      killSignal: 'SIGKILL',
      maxBuffer: 16777216
    })
  })
})

describe('CE01-T05 / HV09 受管弹幕临时目录与生命周期持责', () => {
  it('HV09 受管 scope 下中间产物落入受管 video 目录，true→false 在途不漂移，FFmpeg 挂起防跨代 sweep 回收且 finally 后才落盘释放', async () => {
    const cacheRoot = await createTemporaryDirectory()
    const ioDir = await createTemporaryDirectory()
    const videoPath = join(ioDir, 'source.mp4')
    const outputPath = join(ioDir, 'output.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))

    const lifecycle = createCacheLifecycle()
    const makeManager = (generation: number): CacheManager => new CacheManager({
      htmlRoot: join(cacheRoot, 'html'),
      mediaRoot: join(cacheRoot, 'media'),
      lifecycle,
      generation,
      policy: { mediaTtlMs: 0, minAgeMs: 0 }
    })
    const gen0 = makeManager(0)
    let gen1: CacheManager | undefined
    const directTempFiles: string[] = []
    const ffmpegEntered = Promise.withResolvers<void>()
    const ffmpegResume = Promise.withResolvers<void>()
    let burnTask: Promise<boolean> | undefined

    try {
      configAppState.removeCache = true
      await withMediaTaskScope({ removeCache: true, manager: gen0, requireAdmission: false }, async () => {
        const directDir = currentMediaDirectories()!.video
        expect(directDir).not.toBe(DEFAULT_DANMAKU_TEMP_DIR)
        const directResult = await generateDouyinASS([
          makeDanmaku('direct-1', 20, '直调一[笑哭]', 0),
          makeDanmaku('direct-2', 30, '直调二[抱抱]', 300)
        ], 1080, 1920, {
          emojiList,
          renderStrip: async request => {
            configAppState.removeCache = false
            await writeFile(request.htmlPath, request.html, 'utf8')
            return createPng(180, 34)
          }
        })
        directTempFiles.push(...directResult.tempFiles)
        expect(directResult.tempFiles.length).toBeGreaterThanOrEqual(4)
        for (const file of directResult.tempFiles) {
          expect(dirname(file)).toBe(directDir)
        }
      })

      configAppState.removeCache = true
      let managedVideoDir = ''
      let scriptPath = ''
      const stripDirs: string[] = []
      let inFlightFiles: string[] = []

      await withMediaTaskScope({ removeCache: true, manager: gen0, requireAdmission: false }, async () => {
        managedVideoDir = currentMediaDirectories()!.video
        expect(managedVideoDir).not.toBe(DEFAULT_DANMAKU_TEMP_DIR)
        burnTask = burnDouyinDanmaku(videoPath, [
          makeDanmaku('burn-1', 100, '第一条[笑哭]', 0),
          makeDanmaku('burn-2', 200, '第二条[抱抱]', 400)
        ], outputPath, {
          emojiList,
          ffprobeRunner: async () => ({ status: true, stdout: '1080x1920' }),
          renderStrip: async request => {
            stripDirs.push(dirname(request.htmlPath))
            configAppState.removeCache = false
            await writeFile(request.htmlPath, request.html, 'utf8')
            return createPng(200, 36)
          },
          ffmpegRunner: async (args, options) => {
            scriptPath = resolve(options?.cwd ?? '', args[args.indexOf('-filter_complex_script') + 1] ?? '')
            inFlightFiles = (await readdir(managedVideoDir)).filter(name => name.startsWith('douyin_danmaku_'))
            ffmpegEntered.resolve()
            await ffmpegResume.promise
            await writeFile(outputPath, Buffer.from('burned-video'))
            return { status: true }
          }
        })
        await ffmpegEntered.promise
      })

      expect(configAppState.removeCache).toBe(false)
      expect(stripDirs).toEqual([managedVideoDir, managedVideoDir])
      expect(dirname(scriptPath)).toBe(managedVideoDir)
      const suffixes = new Set(inFlightFiles.map(name => name.slice(name.indexOf('.'))))
      expect([...suffixes].sort()).toEqual(['.ass', '.filter_complex.txt', '.html', '.png'])

      const workspaceDir = dirname(managedVideoDir)
      const metadata = JSON.parse(await readFile(join(workspaceDir, '.kkk-cache.json'), 'utf8')) as { workspaceNonce: string }
      const [leaseName] = await readdir(join(workspaceDir, '.leases'))
      expect(leaseName).toBeDefined()
      const lease = JSON.parse(await readFile(join(workspaceDir, '.leases', leaseName!), 'utf8')) as { nonce: string }
      const donePath = join(dirname(workspaceDir), '.kkkkkk-10086-control', metadata.workspaceNonce, 'done', leaseName!)
      expect(lifecycle.responsibilities.get(lease.nonce)).toMatchObject({ state: 'active' })
      await expect(access(donePath)).rejects.toMatchObject({ code: 'ENOENT' })

      await gen0.close()
      gen1 = makeManager(1)
      await gen1.sweep()

      for (const name of inFlightFiles) {
        const content = await readFile(join(managedVideoDir, name))
        expect(content.byteLength).toBeGreaterThan(0)
      }

      ffmpegResume.resolve()
      await expect(burnTask).resolves.toBe(true)
      expect((await readFile(outputPath)).toString('utf8')).toBe('burned-video')

      for (const name of inFlightFiles) {
        await expect(access(join(managedVideoDir, name))).rejects.toMatchObject({ code: 'ENOENT' })
      }

      await vi.waitFor(async () => {
        expect(JSON.parse(await readFile(donePath, 'utf8'))).toMatchObject({ leaseNonce: lease.nonce })
        expect(lifecycle.responsibilities.size).toBe(0)
      })
      for (let round = 0; round < 8; round++) await gen1.sweep()
      await expect(access(workspaceDir)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      ffmpegResume.resolve()
      await burnTask?.catch(() => {})
      await vi.waitFor(() => {
        expect(lifecycle.responsibilities.size).toBe(0)
      })
      configAppState.removeCache = true
      await Promise.all(directTempFiles.map(file => rm(file, { force: true })))
      await gen0.close()
      await gen1?.close()
    }
  })

  it('HV09 非受管 scope（false→true 反向锁定）、无 scope 回退及显式 options.tempDir 优先', async () => {
    const cacheRoot = await createTemporaryDirectory()
    const ioDir = await createTemporaryDirectory()
    const customTempDir = await createTemporaryDirectory()
    const videoPath = join(ioDir, 'source.mp4')
    const outputPath = join(ioDir, 'output.mp4')
    await writeFile(videoPath, Buffer.from('video-stub'))

    const lifecycle = createCacheLifecycle()
    const gen0 = new CacheManager({
      htmlRoot: join(cacheRoot, 'html'),
      mediaRoot: join(cacheRoot, 'media'),
      lifecycle,
      generation: 0,
      policy: { mediaTtlMs: 0, minAgeMs: 0 }
    })
    const preexisting = new Set(existsSync(DEFAULT_DANMAKU_TEMP_DIR) ? await readdir(DEFAULT_DANMAKU_TEMP_DIR) : [])
    const trackedDefaultFiles = new Set<string>()

    try {
      configAppState.removeCache = false
      const stripDirs: string[] = []
      let unmanagedScriptDir = ''
      let unmanagedBurnCreated: string[] = []
      const directInFalseScopeDirs: string[] = []

      await withMediaTaskScope({ removeCache: false, manager: gen0, requireAdmission: false }, async () => {
        const ok = await burnDouyinDanmaku(videoPath, [
          makeDanmaku('unmanaged-1', 50, '非受管一[笑哭]', 0),
          makeDanmaku('unmanaged-2', 60, '非受管二[抱抱]', 300)
        ], outputPath, {
          emojiList,
          ffprobeRunner: async () => ({ status: true, stdout: '1080x1920' }),
          renderStrip: async request => {
            stripDirs.push(dirname(request.htmlPath))
            trackedDefaultFiles.add(request.htmlPath)
            configAppState.removeCache = true
            await writeFile(request.htmlPath, request.html, 'utf8')
            return createPng(180, 34)
          },
          ffmpegRunner: async (args, options) => {
            const script = resolve(options?.cwd ?? '', args[args.indexOf('-filter_complex_script') + 1] ?? '')
            unmanagedScriptDir = dirname(script)
            unmanagedBurnCreated = (await readdir(unmanagedScriptDir))
              .filter(name => name.startsWith('douyin_danmaku_') && !preexisting.has(name))
              .map(name => join(unmanagedScriptDir, name))
            for (const fullPath of unmanagedBurnCreated) trackedDefaultFiles.add(fullPath)

            const directAss = await generateDouyinASS([
              makeDanmaku('unmanaged-direct', 15, '挂起直调[笑哭]', 0)
            ], 1080, 1920, {
              emojiList,
              renderStrip: async request => {
                trackedDefaultFiles.add(request.htmlPath)
                await writeFile(request.htmlPath, request.html, 'utf8')
                return createPng(160, 32)
              }
            })
            for (const file of directAss.tempFiles) {
              directInFalseScopeDirs.push(dirname(file))
              trackedDefaultFiles.add(file)
              await rm(file, { force: true })
            }
            await writeFile(outputPath, Buffer.from('unmanaged-video'))
            return { status: true }
          }
        })
        expect(ok).toBe(true)
      })

      expect(configAppState.removeCache).toBe(true)
      expect(stripDirs).toEqual([DEFAULT_DANMAKU_TEMP_DIR, DEFAULT_DANMAKU_TEMP_DIR])
      expect(unmanagedScriptDir).toBe(DEFAULT_DANMAKU_TEMP_DIR)
      expect(directInFalseScopeDirs).toEqual([DEFAULT_DANMAKU_TEMP_DIR, DEFAULT_DANMAKU_TEMP_DIR])
      expect(lifecycle.responsibilities.size).toBe(0)
      await expect(access(join(cacheRoot, 'media'))).rejects.toMatchObject({ code: 'ENOENT' })
      for (const fullPath of unmanagedBurnCreated) {
        await expect(access(fullPath)).rejects.toMatchObject({ code: 'ENOENT' })
      }

      const noScopeAss = await generateDouyinASS([
        makeDanmaku('no-scope', 10, '无作用域[笑哭]', 0)
      ], 1080, 1920, {
        emojiList,
        renderStrip: async request => {
          trackedDefaultFiles.add(request.htmlPath)
          await writeFile(request.htmlPath, request.html, 'utf8')
          return createPng(160, 32)
        }
      })
      expect(noScopeAss.tempFiles.map(file => dirname(file))).toEqual([
        DEFAULT_DANMAKU_TEMP_DIR,
        DEFAULT_DANMAKU_TEMP_DIR
      ])
      for (const file of noScopeAss.tempFiles) {
        trackedDefaultFiles.add(file)
        await rm(file, { force: true })
      }

      let customScriptDir = ''
      let customCreated: string[] = []
      let managedVideoDir = ''
      await withMediaTaskScope({ removeCache: true, manager: gen0, requireAdmission: false }, async () => {
        managedVideoDir = currentMediaDirectories()!.video
        const customDirect = await generateDouyinASS([
          makeDanmaku('custom-direct', 10, '显式目录直调[笑哭]', 0)
        ], 1080, 1920, {
          tempDir: customTempDir,
          emojiList,
          renderStrip: async request => {
            await writeFile(request.htmlPath, request.html, 'utf8')
            return createPng(160, 32)
          }
        })
        expect(customDirect.tempFiles.map(file => dirname(file))).toEqual([customTempDir, customTempDir])
        for (const file of customDirect.tempFiles) await rm(file, { force: true })

        const ok = await burnDouyinDanmaku(videoPath, [
          makeDanmaku('custom-burn', 30, '显式目录烧录[笑哭]', 0)
        ], join(ioDir, 'custom-out.mp4'), {
          tempDir: customTempDir,
          emojiList,
          ffprobeRunner: async () => ({ status: true, stdout: '1080x1920' }),
          renderStrip: async request => {
            await writeFile(request.htmlPath, request.html, 'utf8')
            return createPng(180, 34)
          },
          ffmpegRunner: async (args, options) => {
            const script = resolve(options?.cwd ?? '', args[args.indexOf('-filter_complex_script') + 1] ?? '')
            customScriptDir = dirname(script)
            customCreated = (await readdir(customTempDir)).filter(name => name.startsWith('douyin_danmaku_'))
            return { status: true }
          }
        })
        expect(ok).toBe(true)
        expect(await readdir(managedVideoDir)).toEqual([])
      })

      expect(customScriptDir).toBe(customTempDir)
      expect(customCreated.length).toBeGreaterThanOrEqual(4)
      for (const name of customCreated) {
        await expect(access(join(customTempDir, name))).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally {
      configAppState.removeCache = true
      for (const fullPath of trackedDefaultFiles) {
        await rm(fullPath, { force: true }).catch(() => undefined)
      }
      await gen0.close()
    }
  })
})
