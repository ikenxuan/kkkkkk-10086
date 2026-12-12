import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { beginMediaUse, currentMediaDirectories } from '@/module/utils/cache/media-scope'
import { runBudgetedBurn, shouldStartBurn, type BurnStopReason } from '@/module/utils/media/ffmpeg-budget'
import { kkkLogger } from '@/module/utils/primitives/logger'
import type { DouyinDanmakuElem } from '@/module/platform/douyin/types'
import { DEFAULT_DANMAKU_TEMP_DIR, generateDouyinASS } from './danmaku-ass'
import {
  buildDouyinFfmpegPlan,
  calculateCanvas,
  resolveEncoder,
  selectCommandCwd,
  toCommandPath
} from './danmaku-ffmpeg'

/** 一个抖音表情占位符及其图片地址 */
export interface DouyinEmojiInfo {
  name: string
  url: string
}

/** 一条弹幕拆出的有序片段，文字或表情 */
export type StripSegment = { type: 'text', content: string } | { type: 'emoji', name: string, url: string }

/** 挑出「该显示点赞角标」的弹幕之后的结果 */
export interface LikedSelection {
  ids: Set<string>
  candidateCount: number
  target: number
}

export type DouyinVideoCodec = 'h264' | 'h265' | 'av1'
export type DouyinAudioCodec = 'copy' | 'aac-lc'
export type DouyinVerticalMode = 'off' | 'standard' | 'force'
export type DouyinDanmakuFontSize = 'small' | 'medium' | 'large'

/** 注入式弹幕条渲染器的入参 */
export interface DouyinStripRenderRequest {
  text: string
  segments: readonly StripSegment[]
  likeLabel: string | null
  html: string
  htmlPath: string
  fontSize: number
  fontName: string
  opacity: number
}

/** 渲染器可以返回 Buffer、base64 串，或一个 Yunzai 图片 segment */
export type DouyinStripRenderer = (request: DouyinStripRenderRequest) => Promise<unknown>
export type DouyinEmojiFetcher = () => Promise<unknown>

export interface DouyinCommandResult {
  status: boolean
  stdout?: string
  stderr?: string
  error?: unknown
}

export interface DouyinCommandOptions {
  cwd?: string
  timeout?: number
  /** 截止线或外部取消，abort 时终止进程；没有时不带这个键 */
  signal?: AbortSignal
}

/** 执行一条 ffmpeg / ffprobe 命令。参数是 argv 数组而非命令串：底层走 `execFile` 不经过 shell（理由见 `utils/media/ffmpeg.ts` 的 `exec`），每个元素都是程序看到的字面值，路径不加引号、滤镜串整串一个元素 */
export type DouyinCommandRunner = (
  args: readonly string[],
  options?: DouyinCommandOptions
) => Promise<DouyinCommandResult | boolean>

/** 与宿主无关的选项，所有宿主服务都可注入 */
export interface DouyinDanmakuOptions {
  danmakuArea?: number
  verticalMode?: DouyinVerticalMode
  scrollTime?: number
  danmakuOpacity?: number
  fontName?: string
  removeSource?: boolean
  videoCodec?: DouyinVideoCodec
  audioCodec?: DouyinAudioCodec
  danmakuFontSize?: DouyinDanmakuFontSize
  /** ASS / HTML / PNG 中间产物的目录，缺省优先取当前受管媒体目录、无受管作用域时回退 `DEFAULT_DANMAKU_TEMP_DIR`；自定义时也要在宿主根（ClientPath）之下，否则 runtime/puppeteer.ts 的 dealTpl 替身判越界返回 false，弹幕条截图随之被放弃 */
  tempDir?: string
  /** 调用方持有的列表，同一轮解析里的其它工作共用 */
  emojiList?: readonly DouyinEmojiInfo[]
  /** 首选的表情 fetcher 名 */
  emojiFetcher?: DouyinEmojiFetcher
  /** 供集成代码用的兼容别名 */
  fetchEmoji?: DouyinEmojiFetcher
  /** 自定义的透明弹幕条渲染器 */
  renderStrip?: DouyinStripRenderer
  /** 测试 / 集成用，覆盖本地 FFmpeg 助手 */
  ffmpegRunner?: DouyinCommandRunner
  /** 测试 / 集成用，覆盖本地 FFprobe 助手 */
  ffprobeRunner?: DouyinCommandRunner
  /** 可选的安全编码器覆盖值 */
  encoder?: string
  /** 烧录截止时刻（毫秒时间戳）；不传就不预估、不定时 */
  deadlineMs?: number
  /** 外部取消，触发时终止 ffmpeg */
  signal?: AbortSignal
  /** 被预算拦下或被截止线 kill 时调用，调用方在这里回话 */
  onBudgetStop?: (reason: BurnStopReason) => unknown
}

export interface DanmakuStrip {
  text: string
  pngPath: string
  width: number
  height: number
}

/** 一张在视频上移动的透明 PNG 的描述 */
export interface DanmakuOverlay {
  pngPath: string
  startTime: number
  endTime: number
  y: number
  /** 轨道仲裁与 FFmpeg 位移公式共用的宽度 */
  moveW: number
  /** 解析出的 PNG 尺寸，留给诊断与测试用 */
  width: number
  height: number
}

/** ASS 生成结果，含 PNG 叠加层与它们的临时文件 */
export interface DouyinAssResult {
  ass: string
  overlays: DanmakuOverlay[]
  tempFiles: string[]
  stats: {
    likedOverlays: number
    emojiOverlays: number
    likedCandidates: number
    likedTarget: number
  }
}

export interface DouyinFfmpegPlanInput {
  videoPath: string
  outputPath: string
  assPath: string
  /** 叠加层滤镜图脚本的可选落盘位置 */
  filterScriptPath?: string
  width: number
  height: number
  overlays: readonly DanmakuOverlay[]
  scrollTime?: number
  verticalMode?: DouyinVerticalMode
  encoder?: string
  audioCodec?: DouyinAudioCodec
}

export interface DouyinFfmpegPlan {
  /** ffmpeg 的 argv，直接交给 `DouyinCommandRunner`；不经过 shell，路径里的空格 / 引号 / 元字符都不用转义 */
  args: string[]
  filter: string
  filterComplex?: string
  filterScriptPath?: string
  cwd: string
  tempFiles: string[]
  canvas: { width: number, height: number, isVertical: boolean }
  overlayInputCount: number
}

export interface EmojiApiItem {
  name?: unknown
  url?: unknown
  display_name?: unknown
  emoji_url?: unknown
}

export interface StripStyle {
  fontSize: number
  fontName: string
  opacity: number
}

export interface DanmakuLayout {
  fontSize: number
  stripFontSize: number
  trackH: number
  topMargin: number
  trackCount: number
  minGap: number
  alpha: string
}

export interface TrackInfo {
  startTime: number
  duration: number
  textWidth: number
}

export interface CanvasInfo {
  width: number
  height: number
  isVertical: boolean
}

const defaultFfprobeRunner: DouyinCommandRunner = async (args, options) => {
  const { ffprobe } = await import('@/module/utils/media/ffmpeg')
  return await ffprobe(args, options)
}

const defaultFfmpegRunner: DouyinCommandRunner = async (args, options) => {
  const { ffmpeg, FFMPEG_MAX_BUFFER } = await import('@/module/utils/media/ffmpeg')
  // SIGKILL 让 exec 自己 kill 并等进程退出，随后删半截产物才不撞 EBUSY
  return await ffmpeg(args, { ...options, killSignal: 'SIGKILL', maxBuffer: FFMPEG_MAX_BUFFER })
}

const readCommandStdout = (result: DouyinCommandResult | boolean): string =>
  typeof result === 'boolean' ? '' : result.stdout ?? ''

/**
 * 探视频宽高与时长。csv 输出第一行是 `宽x高`，第二行是时长。
 * @param videoPath 源视频
 * @param runner ffprobe 执行器
 * @param cwd 命令工作目录
 * @returns 宽高读不到时回落 1080x1920；时长读不到时为 0，此时不做烧录预估
 */
const getDouyinVideoInfo = async (
  videoPath: string,
  runner: DouyinCommandRunner,
  cwd: string
): Promise<{ width: number, height: number, duration: number }> => {
  try {
    const result = await runner(
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height:format=duration',
        '-of', 'csv=s=x:p=0',
        toCommandPath(cwd, videoPath)
      ],
      { cwd, timeout: 10_000 }
    )
    const [sizeLine = '', durationLine = ''] = readCommandStdout(result).trim().split(/\r?\n/)
    const match = sizeLine.trim().match(/^(\d+)x(\d+)$/)
    if (match) {
      const width = Number(match[1])
      const height = Number(match[2])
      const duration = Number(durationLine.trim())
      if (width > 0 && height > 0) return { width, height, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 }
    }
  } catch {
    // 回落到抖音常见的竖屏尺寸，保住「原视频照发」这条路
  }
  return { width: 1080, height: 1920, duration: 0 }
}

const commandSucceeded = (result: DouyinCommandResult | boolean): boolean =>
  typeof result === 'boolean' ? result : result.status === true

const removeTemporaryFile = async (path: string): Promise<void> => {
  try {
    await rm(path, { force: true })
  } catch {
    // 清理失败绝不能改变媒体发送的结果
  }
}

/** 用仓库的 FFmpeg 辅助把生成的 ASS / PNG 叠层烧进视频。所有集成失败都返回 false，调用方继续发原视频 */
export async function burnDouyinDanmaku (
  videoPath: string,
  danmakuList: readonly DouyinDanmakuElem[],
  outputPath: string,
  options: DouyinDanmakuOptions = {}
): Promise<boolean> {
  if (!existsSync(videoPath) || resolve(videoPath) === resolve(outputPath)) return false

  const releaseMediaUse = beginMediaUse()
  const temporaryFiles: string[] = []
  let succeeded = false
  try {
    const tempDir = options.tempDir ?? currentMediaDirectories()?.video ?? DEFAULT_DANMAKU_TEMP_DIR
    await mkdir(tempDir, { recursive: true })
    await mkdir(dirname(outputPath), { recursive: true })

    const commandCwd = selectCommandCwd(videoPath, outputPath)
    const ffprobeRunner = options.ffprobeRunner ?? defaultFfprobeRunner
    const resolution = await getDouyinVideoInfo(videoPath, ffprobeRunner, commandCwd)
    const canvas = calculateCanvas(
      resolution.width,
      resolution.height,
      options.verticalMode ?? 'off'
    )
    const codec = options.videoCodec ?? 'h264'
    const encoder = resolveEncoder(options.encoder, codec)
    // 竖屏放大后的画布才是 ffmpeg 真正编码的尺寸，所以 key 里不用再带 verticalMode
    const work = { key: `douyin:${encoder}`, pixelSeconds: canvas.width * canvas.height * resolution.duration }
    // 已被外部取消时不再回「超预算」；预检放在弹幕条截图之前，截图要起宿主 Chromium
    if (options.signal?.aborted) return false
    if (!shouldStartBurn('抖音', work, options.deadlineMs)) {
      await options.onBudgetStop?.('over-budget')
      return false
    }
    const result = await generateDouyinASS(
      danmakuList,
      canvas.width,
      canvas.height,
      { ...options, tempDir }
    )
    temporaryFiles.push(...result.tempFiles)

    const assStem = createHash('sha256')
      .update(`${videoPath}:${outputPath}:${randomUUID()}`)
      .digest('hex')
      .slice(0, 16)
    const assPath = join(tempDir, `douyin_danmaku_${assStem}.ass`)
    temporaryFiles.push(assPath)
    await writeFile(assPath, result.ass, 'utf8')

    const filterScriptPath = join(tempDir, `douyin_danmaku_${assStem}.filter_complex.txt`)
    const plan = buildDouyinFfmpegPlan({
      videoPath,
      outputPath,
      assPath,
      filterScriptPath,
      width: resolution.width,
      height: resolution.height,
      overlays: result.overlays,
      scrollTime: options.scrollTime,
      verticalMode: options.verticalMode,
      encoder,
      audioCodec: options.audioCodec
    })
    temporaryFiles.push(...plan.tempFiles)
    if (plan.filterScriptPath && plan.filterComplex) {
      await writeFile(plan.filterScriptPath, plan.filterComplex, 'utf8')
    }

    const ffmpegRunner = options.ffmpegRunner ?? defaultFfmpegRunner
    succeeded = await runBudgetedBurn('抖音', work, { deadlineMs: options.deadlineMs, signal: options.signal, onBudgetStop: options.onBudgetStop }, signal =>
      ffmpegRunner(plan.args, { cwd: plan.cwd, timeout: 0, ...(signal ? { signal } : {}) }).then(commandSucceeded))

    if (succeeded && options.removeSource && resolve(videoPath) !== resolve(outputPath)) {
      await removeTemporaryFile(videoPath)
    }
    return succeeded
  } catch (error) {
    // false 是真正的控制流：烧录是可选步骤，失败退回原视频、不上抛；但不能再是裸 catch，否则持续失败时查不到原因（同 common/danmaku.ts:201）
    kkkLogger.error('[Danmaku] 抖音弹幕烧录失败', error)
    return false
  } finally {
    // 失败、跳过、被 kill 都不留半截产物；输出与输入同路径已在 try 外拦掉，这里删不到源视频
    await Promise.all([...temporaryFiles, ...(succeeded ? [] : [outputPath])].map(removeTemporaryFile))
    releaseMediaUse()
  }
}
