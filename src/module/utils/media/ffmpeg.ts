/**
 * FFmpeg 工具类，ffmpeg/ffprobe/exec/stringifyError 源自 KarinJS/Karin 的 packages/core/src/utils/system。
 */
import {
  type ChildProcess,
  execFile as execFileCmd,
  type ExecFileException,
  type ExecFileOptions
} from 'node:child_process'
import { rm, stat } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { kkkLogger } from '@/module/utils/primitives/logger'

export interface FFmpegExecResult {
  status: boolean
  /**
   * `execFile` 的错误类型，`code` 可能是 string（信号退出时是 `null`、
   * spawn 失败时是 `'ENOENT'` 这种字符串），所以不是 `ExecException`。
   */
  error: ExecFileException | null
  stdout: string
  stderr: string
}

export interface FFmpegExecOptions extends ExecFileOptions {
  log?: boolean
  booleanResult?: boolean
  trim?: boolean
}

/**
 * 一条 ffmpeg / ffprobe 命令的参数数组。走 `execFile` 不经过 shell，每个元素都是
 * ffmpeg 看到的字面值：路径不要加引号，滤镜串里的单引号要保留。
 */
export type FFmpegArgs = readonly string[]

type FFmpegCallback = (success: boolean, resultPath: string) => boolean | Promise<boolean>

interface BaseFFmpegOptions {
  path: string
  path2?: string
  resultPath: string
  callback?: FFmpegCallback
}

export interface CompressionOptions extends BaseFFmpegOptions {
  targetBitrate?: number
  maxRate?: number
  bufSize?: number
  crf?: number
  compatibleOutput?: boolean
}

export interface NormalizedCompressionOptions extends BaseFFmpegOptions {
  targetBitrate: number
  maxRate: number
  bufSize: number
  crf: number
  compatibleOutput: boolean
}

export interface LoopVideoContext {
  bgmPath: string
  bgmDuration: number
  usedDuration: number
}

export interface LoopVideoOptions {
  inputPath: string
  outputPath: string
  loopCount: number
  staticImagePath: string
  transitionEnabled?: boolean
  bgmPath?: string
  mergeMode?: 'independent' | 'continuous'
  context?: LoopVideoContext
  signal?: AbortSignal
  killSignal?: FFmpegExecOptions['killSignal']
}

export interface NormalizedLoopVideoOptions extends LoopVideoOptions {
  loopCount: number
  transitionEnabled: boolean
  bgmPath: string | undefined
  mergeMode: 'independent' | 'continuous'
  context: LoopVideoContext | undefined
}

type OperationType = '二合一（视频 + 音频）' | '视频*3 + 音频' | '获取指定视频文件时长' | '压缩视频' | '录制直播流'

export const normalizeCompressionOptions = (
  options: CompressionOptions
): NormalizedCompressionOptions => {
  if (!options.targetBitrate) {
    throw new Error('压缩视频需要指定目标比特率')
  }
  return {
    ...options,
    targetBitrate: options.targetBitrate,
    maxRate: options.maxRate ?? options.targetBitrate * 1.5,
    bufSize: options.bufSize ?? options.targetBitrate * 2,
    crf: options.crf ?? 35,
    compatibleOutput: Boolean(options.compatibleOutput)
  }
}

export const normalizeLoopVideoOptions = (
  options: LoopVideoOptions
): NormalizedLoopVideoOptions => ({
  ...options,
  loopCount: Math.max(1, Number(options.loopCount) || 1),
  transitionEnabled: options.transitionEnabled ?? true,
  bgmPath: options.bgmPath,
  mergeMode: options.mergeMode ?? 'independent',
  context: options.context
})

/**
 * 「只读一个时长出来」的 ffprobe 参数。抽成函数是因为漏抄一两个 argv 元素不会报错，
 * 只是 stdout 变成整份 format 信息、parseFloat 出来是 NaN。
 * @param filePath 媒体文件路径，原样传给 ffprobe，不需要加引号
 */
export const durationProbeArgs = (filePath: string): string[] => [
  '-v', 'error',
  '-show_entries', 'format=duration',
  '-of', 'default=noprint_wrappers=1:nokey=1',
  filePath
]

/**
 * @template {OperationType} T
 * @typedef {T extends '二合一（视频 + 音频）' ? {status: boolean, error: Error|null, stdout: string, stderr: string} : T extends '视频*3 + 音频' ? {status: boolean, error: Error|null, stdout: string, stderr: string} : T extends '获取指定视频文件时长' ? number : T extends '压缩视频' ? string : never} MergeFileResult
 */

class FFmpeg {
  readonly type: OperationType

  /**
   * @param type 处理类型
   */
  constructor (type: OperationType) {
    this.type = type
  }

  /**
   * @description 使用FFmpeg处理视频文件
   * @template {OperationType} T
   * @param opt 配置选项
   * @param opt.path 输入视频文件路径
   * @param [opt.path2] 第二个输入文件路径(用于合成)
   * @param opt.resultPath 输出文件路径
   * @param [opt.callback] 处理完成后的回调函数
   * @param [opt.targetBitrate] 目标比特率(kb/s)
   * @param [opt.maxRate] 最大比特率(kb/s)
   * @param [opt.bufSize] 缓冲大小(kb)
   * @param [opt.crf] CRF值(压缩质量,0-51)
   * @returns 处理结果
   * @cspell:ignore ffprobe amix aout libx noprint nokey
   */
  async FFmpeg (opt: CompressionOptions): Promise<FFmpegExecResult | number | string> {
    if (!await checkFFmpegAvailable()) {
      throw new Error('FFmpeg工具未安装或不可用')
    }

    switch (this.type) {
      case '二合一（视频 + 音频）': {
        const result = await ffmpeg(['-y', '-i', opt.path, '-i', String(opt.path2), '-c', 'copy', opt.resultPath])
        if (result && typeof result === 'object' && 'status' in result) {
          result.status ? kkkLogger.mark(`视频合成成功！文件地址：${opt.resultPath}`) : kkkLogger.error(result)
          if (opt.callback) await opt.callback(result.status, opt.resultPath)
        }
        return /** @type {MergeFileResult<T>} */ (result)
      }
      case '视频*3 + 音频': {
        const result = await ffmpeg([
          '-y',
          '-stream_loop', '2',
          '-i', opt.path,
          '-i', String(opt.path2),
          // 滤镜图整串作为一个参数：`;` 在 shell 里是命令分隔符，在这里只是 ffmpeg 滤镜语法的一部分，execFile 不经过 shell 所以无需转义
          '-filter_complex', '[0:v]setpts=N/FRAME_RATE/TB[v];[0:a][1:a]amix=inputs=2:duration=shortest:dropout_transition=3[aout]',
          '-map', '[v]',
          '-map', '[aout]',
          '-c:v', 'libx264',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-shortest',
          opt.resultPath
        ])
        if (result && typeof result === 'object' && 'status' in result) {
          result.status ? kkkLogger.mark(`视频合成成功！文件地址：${opt.resultPath}`) : kkkLogger.error(result)
          if (opt.callback) await opt.callback(result.status, opt.resultPath)
        }
        return /** @type {MergeFileResult<T>} */ (result)
      }
      case '获取指定视频文件时长': {
        const result = await ffprobe(durationProbeArgs(opt.path))
        if (result && typeof result === 'object' && 'stdout' in result) {
          return parseFloat(parseFloat(String(result.stdout).trim()).toFixed(2))
        }
        return 0
      }
      case '压缩视频': {
        const normalized = normalizeCompressionOptions(opt)
        const compatibilityArgs: string[] = []
        if (normalized.compatibleOutput) {
          compatibilityArgs.push(
            '-map', '0:v:0',
            '-map', '0:a?',
            '-pix_fmt', 'yuv420p',
            '-tag:v', 'avc1',
            '-c:a', 'aac',
            '-profile:a', 'aac_low',
            '-b:a', '128k',
            '-movflags', '+faststart'
          )
        }
        const result = await ffmpeg([
          '-y',
          '-i', normalized.path,
          ...compatibilityArgs,
          '-b:v', `${normalized.targetBitrate}k`,
          '-maxrate', `${normalized.maxRate}k`,
          '-bufsize', `${normalized.bufSize}k`,
          '-crf', String(normalized.crf),
          '-preset', 'medium',
          '-c:v', 'libx264',
          // 滤镜串里的单引号是 ffmpeg 自己的引号（保护 scale 表达式里的逗号），不是 shell 的，所以原样保留
          '-vf', "scale='if(gte(iw/ih,16/9),1280,-1)':'if(gte(iw/ih,16/9),-1,720)',scale=ceil(iw/2)*2:ceil(ih/2)*2",
          normalized.resultPath
        ])
        if (result && typeof result === 'object' && 'status' in result) {
          if (result.status) {
            // 不删源：直播预览对同一个录像逐个订阅者调 uploadFile，源由 uploadFile 外层收尾删
            kkkLogger.mark(`视频已压缩并保存到: ${normalized.resultPath}`)
          } else {
            kkkLogger.error(normalized.path + ' 压缩失败！')
            kkkLogger.error(result)
          }
        }
        return normalized.resultPath
      }
      default:
        throw new Error(`不支持的处理类型: ${this.type}`)
    }
  }
}

// 延迟获取 FFmpeg 可执行文件路径，优先级：环境变量 > 默认值
const getFFmpegPath = () => process.env.FFMPEG_PATH || 'ffmpeg'
const getFFprobePath = () => process.env.FFPROBE_PATH || 'ffprobe'

// 只记成功：用户装上 ffmpeg 或换了 FFMPEG_PATH 后下一次就会重新探
let availablePath: string | undefined

/**
 * @description 检查ffmpeg工具是否可用
 * @returns
 */
const checkFFmpegAvailable = async (): Promise<boolean> => {
  try {
    const path = getFFmpegPath()
    if (availablePath === path) return true
    const available = await exec(path, ['-version'], { booleanResult: true })
    if (available) availablePath = path
    return available
  } catch (error) {
    kkkLogger.error('FFmpeg工具检查失败:', error)
    return false
  }
}

/**
 * @description 执行 FFmpeg 命令。参数是数组、不经过 shell（理由见 `exec`），
 * 路径不要自己加引号，滤镜串整个作为一个元素传。
 *
 * @param args - 参数数组（不含 'ffmpeg' 本身）
 * @param options - 执行选项
 * @param options.log - 是否打印执行日志
 * @param options.booleanResult - 是否只返回执行状态
 * @param options.trim - 是否去除输出内容的首尾空白
 * @param options.cwd - 命令执行的工作目录
 *
 * @example
 * // 转换视频格式
 * const result = await ffmpeg(['-i', 'input.mp4', 'output.avi'])
 *
 * @example
 * // 带空格的路径不需要引号，execFile 会原样传给 ffmpeg
 * const info = await ffmpeg(['-i', 'my video.mp4'], { log: true })
 */
export function ffmpeg (args: FFmpegArgs, options: FFmpegExecOptions & { booleanResult: true }): Promise<boolean>
export function ffmpeg (args: FFmpegArgs, options?: FFmpegExecOptions): Promise<FFmpegExecResult>
export async function ffmpeg (
  args: FFmpegArgs,
  options?: FFmpegExecOptions
): Promise<FFmpegExecResult | boolean> {
  if (options?.booleanResult) return await exec(getFFmpegPath(), args, { ...options, booleanResult: true })
  return await exec(getFFmpegPath(), args, options)
}

/**
 * @description 执行 FFprobe 命令。参数是数组、不经过 shell（理由见 `exec`）。
 *
 * @param args - 参数数组（不含 'ffprobe' 本身）
 * @param options - 执行选项
 * @param options.log - 是否打印执行日志
 * @param options.booleanResult - 是否只返回执行状态
 * @param options.trim - 是否去除输出内容的首尾空白
 * @param options.cwd - 命令执行的工作目录
 *
 * @example
 * const info = await ffprobe(['-i', 'input.mp4'])
 *
 * @example
 * const details = await ffprobe(['-i', 'input.mp4', '-show_format', '-show_streams'], { log: true })
 */
export function ffprobe (args: FFmpegArgs, options: FFmpegExecOptions & { booleanResult: true }): Promise<boolean>
export function ffprobe (args: FFmpegArgs, options?: FFmpegExecOptions): Promise<FFmpegExecResult>
export async function ffprobe (
  args: FFmpegArgs,
  options?: FFmpegExecOptions
): Promise<FFmpegExecResult | boolean> {
  if (options?.booleanResult) return await exec(getFFprobePath(), args, { ...options, booleanResult: true })
  return await exec(getFFprobePath(), args, options)
}

/**
 * @description 使用 FFmpeg 对文件进行处理
 * @template {OperationType} T
 * @param type - 处理方法类型
 * @param options - 处理选项参数
 * @param options.path 输入视频文件路径
 * @param [options.path2] 第二个输入文件路径(用于合成)
 * @param options.resultPath 输出文件路径
 * @param [options.callback] 处理完成后的回调函数
 * @param [options.targetBitrate] 目标比特率(kb/s)
 * @param [options.maxRate] 最大比特率(kb/s)
 * @param [options.bufSize] 缓冲大小(kb)
 * @param [options.crf] CRF值(压缩质量,0-51)
 * @returns 处理结果
 *
 * @example
 * // 合并视频文件
 * const result = await mergeFile('二合一（视频 + 音频）', {
 *   path: 'video.mp4',
 *   path2: 'audio.mp3',
 *   resultPath: 'output.mp4'
 * });
 */
export function mergeFile (
  type: '获取指定视频文件时长',
  options: BaseFFmpegOptions
): Promise<number>
export function mergeFile (
  type: '压缩视频',
  options: CompressionOptions
): Promise<string>
export function mergeFile (
  type: '二合一（视频 + 音频）' | '视频*3 + 音频',
  options: BaseFFmpegOptions
): Promise<FFmpegExecResult>
export async function mergeFile (
  type: OperationType,
  options: CompressionOptions
): Promise<FFmpegExecResult | number | string> {
  return await new FFmpeg(type).FFmpeg(options)
}

/**
 * 获取媒体时长（秒）
 * @param filePath 媒体文件路径
 * @returns
 */
export const getMediaDuration = async (filePath: string, options?: Pick<FFmpegExecOptions, 'signal' | 'killSignal'>): Promise<number> => {
  options?.signal?.throwIfAborted()
  const result = await ffprobe(durationProbeArgs(filePath), { ...options, trim: true })
  options?.signal?.throwIfAborted()
  const stdout = typeof result === 'object' && result?.stdout ? result.stdout : ''
  const duration = Number.parseFloat(stdout)
  return Number.isFinite(duration) ? duration : 0
}

/**
 * 获取媒体帧率（fps）
 * @param filePath 媒体文件路径
 * @returns
 */
export const getMediaFrameRate = async (filePath: string, options?: Pick<FFmpegExecOptions, 'signal' | 'killSignal'>): Promise<number> => {
  options?.signal?.throwIfAborted()
  const result = await ffprobe([
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=avg_frame_rate',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    filePath
  ], { ...options, trim: true })
  options?.signal?.throwIfAborted()
  const rate = typeof result === 'object' && result?.stdout ? result.stdout : ''
  if (!rate) return 30
  if (rate.includes('/')) {
    const [num, den] = rate.split('/', 2).map(value => Number(value))
    if (!num || !den) return 30
    return Math.round((num / den) * 100) / 100
  }
  const parsed = Number(rate)
  return parsed && !Number.isNaN(parsed) ? Math.round(parsed * 100) / 100 : 30
}

const hasAudioStream = async (filePath: string, options?: Pick<FFmpegExecOptions, 'signal' | 'killSignal'>): Promise<boolean> => {
  options?.signal?.throwIfAborted()
  const result = await ffprobe([
    '-v', 'error',
    '-select_streams', 'a:0',
    '-show_entries', 'stream=index',
    '-of', 'csv=p=0',
    filePath
  ], { ...options, trim: true })
  options?.signal?.throwIfAborted()
  return Boolean(typeof result === 'object' && result?.stdout)
}

/** 长任务的 argv 前缀：关掉 banner 与进度行，stderr 只剩真错误，不会顶满 maxBuffer */
export const FFMPEG_QUIET_ARGS = ['-hide_banner', '-loglevel', 'error', '-nostats'] as const
/** 长任务的 stdout/stderr 上限；Node 缺省 1MB，长转码一满就被它 kill */
export const FFMPEG_MAX_BUFFER = 16 * 1024 * 1024

/** 循环视频转码的 stdout/stderr 上限，理由同 `RECORD_LIVE_STREAM_MAX_BUFFER`：一满 Node 就杀进程 */
export const LOOP_VIDEO_MAX_BUFFER = FFMPEG_MAX_BUFFER

/**
 * 生成 Live Photo 风格循环视频，并按配置合并 BGM。
 * @param options
 * @param options.inputPath 输入视频
 * @param options.outputPath 输出视频
 * @param options.loopCount 循环次数
 * @param options.staticImagePath 静态图路径
 * @param [options.transitionEnabled=true] 是否添加静态图过渡
 * @param [options.bgmPath] BGM 路径
 * @param [options.mergeMode='independent'] BGM 合并模式
 * @param [options.context] 连续模式上下文
 * @param [options.signal] abort 时 Node 杀掉转码进程，超时后不再与后续任务抢 CPU
 * @returns
 * @cspell:ignore nostats loglevel
 */
export const loopVideoWithTransition = async (
  options: LoopVideoOptions
): Promise<{ success: boolean; context?: LoopVideoContext }> => {
  const {
    inputPath,
    outputPath,
    loopCount: safeLoopCount,
    staticImagePath,
    transitionEnabled,
    bgmPath,
    mergeMode,
    context,
    signal,
    killSignal
  } = normalizeLoopVideoOptions(options)
  if (signal?.aborted) return { success: false }
  // 2880×2160 的 xfade 能编几十分钟，进度行会顶满默认 1MB 的 maxBuffer，Node 随之杀进程并报 ERR_CHILD_PROCESS_STDIO_MAXBUFFER
  const quietArgs = [...FFMPEG_QUIET_ARGS]
  const execOptions = { signal, killSignal, maxBuffer: LOOP_VIDEO_MAX_BUFFER }
  const managedSignal = killSignal ? signal : undefined
  const probeOptions = { signal: managedSignal, killSignal }

  const duration = await getMediaDuration(inputPath, probeOptions)
  managedSignal?.throwIfAborted()
  const videoFps = await getMediaFrameRate(inputPath, probeOptions)
  managedSignal?.throwIfAborted()
  const fadeDuration = transitionEnabled ? Math.min(0.5, Math.max(0.12, duration * 0.18)) : 0
  const staticDuration = transitionEnabled ? 2.5 : 0
  const videoFadeOffset = transitionEnabled ? Math.max(0, duration - fadeDuration) : 0

  let inputArgs: string[] = ['-stream_loop', String(Math.max(0, safeLoopCount - 1)), '-i', inputPath]
  let filterComplex = '[0:v]setpts=PTS-STARTPTS,format=yuv420p,setsar=1[outv]'
  let composedDuration = duration * safeLoopCount

  if (transitionEnabled) {
    inputArgs = [
      '-stream_loop', String(Math.max(0, safeLoopCount)),
      '-i', inputPath,
      '-loop', '1',
      '-i', staticImagePath
    ]
    const splitLabels = Array.from({ length: safeLoopCount }, (_, index) => `[vsplit${index}]`).join('')
    const stillSplitLabels = Array.from({ length: safeLoopCount }, (_, index) => `[still${index}]`).join('')
    const filterParts = [
      `[0:v]setpts=PTS-STARTPTS,settb=1/1000,format=yuv420p,setsar=1,fps=${videoFps}[vbase]`,
      `[vbase]split=${safeLoopCount}${splitLabels}`,
      `[1:v]setpts=PTS-STARTPTS,settb=1/1000,format=yuv420p,setsar=1,fps=${videoFps}[still_base]`,
      `[still_base]split=${safeLoopCount}${stillSplitLabels}`
    ]

    for (let i = 0; i < safeLoopCount; i += 1) {
      const start = Math.max(0, duration * i)
      filterParts.push(`[vsplit${i}]trim=start=${start}:duration=${duration},setpts=PTS-STARTPTS,settb=1/1000[v${i}]`)
      filterParts.push(`[still${i}][v${i}]scale2ref=iw:ih:flags=lanczos[s${i}raw][v${i}r]`)
      filterParts.push(`[s${i}raw]trim=duration=${staticDuration},setpts=PTS-STARTPTS,settb=1/1000[s${i}]`)
    }

    let lastLabel = 'x_s0'
    composedDuration = duration
    filterParts.push(`[v0r][s0]xfade=transition=fade:duration=${fadeDuration}:offset=${videoFadeOffset}[${lastLabel}]`)
    composedDuration = composedDuration + staticDuration - fadeDuration

    for (let i = 1; i < safeLoopCount; i += 1) {
      const toVideoLabel = `x_v${i}`
      const toStillLabel = `x_s${i}`
      const offsetToVideo = Math.max(0, composedDuration - fadeDuration)
      filterParts.push(`[${lastLabel}][v${i}r]xfade=transition=fade:duration=${fadeDuration}:offset=${offsetToVideo}[${toVideoLabel}]`)
      composedDuration = composedDuration + duration - fadeDuration
      const offsetToStill = Math.max(0, composedDuration - fadeDuration)
      filterParts.push(`[${toVideoLabel}][s${i}]xfade=transition=fade:duration=${fadeDuration}:offset=${offsetToStill}[${toStillLabel}]`)
      composedDuration = composedDuration + staticDuration - fadeDuration
      lastLabel = toStillLabel
    }

    filterParts.push(`[${lastLabel}]null[outv]`)
    filterComplex = filterParts.join(';')
  }

  if (bgmPath) {
    const baseContext = context ?? {
      bgmPath,
      bgmDuration: await getMediaDuration(bgmPath, probeOptions),
      usedDuration: 0
    }
    managedSignal?.throwIfAborted()
    const bgmDuration = baseContext.bgmDuration || 1
    const totalDuration = transitionEnabled ? composedDuration : duration * safeLoopCount
    let bgmInputArgs: string[] = ['-i', bgmPath]
    const bgmInputIndex = transitionEnabled ? 2 : 1
    const bgmNeedLoop = totalDuration > bgmDuration

    if (mergeMode === 'continuous') {
      const bgmStartTime = baseContext.usedDuration % bgmDuration
      const remainingBgm = bgmDuration - bgmStartTime
      if (totalDuration <= remainingBgm) {
        bgmInputArgs = ['-ss', String(bgmStartTime), '-i', bgmPath]
      } else {
        const bgmLoopCount = Math.ceil(totalDuration / bgmDuration) + 1
        bgmInputArgs = ['-stream_loop', String(bgmLoopCount), '-ss', String(bgmStartTime), '-i', bgmPath]
      }
    } else if (bgmNeedLoop) {
      const bgmLoopCount = Math.max(0, Math.ceil(totalDuration / bgmDuration) - 1)
      bgmInputArgs = ['-stream_loop', String(bgmLoopCount), '-i', bgmPath]
    }

    const hasSourceAudio = await hasAudioStream(inputPath, probeOptions)
    managedSignal?.throwIfAborted()
    const audioFilter = hasSourceAudio
      ? `${filterComplex};[0:a][${bgmInputIndex}:a]amix=inputs=2:duration=longest:dropout_transition=3[aout]`
      : `${filterComplex};[${bgmInputIndex}:a]asetpts=PTS-STARTPTS[aout]`
    const result = await ffmpeg([
      ...quietArgs,
      '-y',
      ...inputArgs,
      ...bgmInputArgs,
      '-filter_complex', audioFilter,
      // `[outv]` 这类流标签不带引号：引号是用来躲 shell 的方括号 globbing 的，而 execFile 不经过 shell，ffmpeg 要看到的就是裸的 `[outv]`
      '-map', '[outv]',
      '-map', '[aout]',
      '-c:v', 'libx264',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-pix_fmt', 'yuv420p',
      '-shortest',
      outputPath
    ], execOptions)
    managedSignal?.throwIfAborted()

    let mergeContext: LoopVideoContext | undefined
    if (mergeMode === 'continuous') {
      const outputDuration = result.status ? await getMediaDuration(outputPath, probeOptions) : totalDuration
      managedSignal?.throwIfAborted()
      const validDuration = Number.isFinite(outputDuration) && outputDuration > 0 ? outputDuration : totalDuration
      mergeContext = {
        ...baseContext,
        usedDuration: (baseContext.usedDuration + validDuration) % bgmDuration
      }
    }

    result.status ? kkkLogger.debug(`Live Photo 效果视频生成成功: ${outputPath}`) : kkkLogger.error('Live Photo 效果视频生成失败', result)
    return { success: result.status, context: mergeContext }
  }

  const result = await ffmpeg([
    ...quietArgs,
    '-y',
    ...inputArgs,
    '-filter_complex', filterComplex,
    '-map', '[outv]',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    outputPath
  ], execOptions)
  managedSignal?.throwIfAborted()
  result.status ? kkkLogger.debug(`Live Photo 效果视频生成成功: ${outputPath}`) : kkkLogger.error('Live Photo 效果视频生成失败', result)
  return { success: result.status }
}

export interface RecordLiveStreamOptions {
  /** 直播流地址，优先 flv（理由见 `recordLiveStream` 的注释） */
  url: string
  /** 输出文件绝对路径 */
  outputPath: string
  /** 最长录制时长（毫秒） */
  maxDurationMs: number
  /** 额外请求头，比如 Referer / User-Agent（B站直播必须带 Referer，否则 403） */
  headers?: Record<string, string>
}

export interface RecordLiveStreamResult {
  success: boolean
  filePath: string
  /** 实际录了多久（毫秒），从发起 ffmpeg 到进程退出的墙上时间 */
  durationMs: number
  /** 落盘字节数，失败时是 0 */
  bytes: number
}

/**
 * 录制进程 stdout/stderr 的缓冲上限。`execFile` 的 maxBuffer 一满就直接 kill 进程，
 * 表现成「录了几分钟以后神秘失败」，所以长任务不能沿用 `exec` 那边的 Node 默认 1MB。
 */
export const RECORD_LIVE_STREAM_MAX_BUFFER = FFMPEG_MAX_BUFFER

/**
 * 外层 `timeout` 相对 `-t` 留出的余量，只在 ffmpeg 卡死（上游 TCP 半开）时兜底开枪。
 * 余量太小会把收尾写 index 的那一两秒误杀成半成品。
 */
export const RECORD_LIVE_STREAM_TIMEOUT_GRACE_MS = 30_000

/**
 * 把请求头拼成 ffmpeg 的输入侧选项。
 *
 * User-Agent 单独走 `-user_agent` 而不是塞进 `-headers`：ffmpeg 的 http 协议自带
 * `user_agent` 选项且一定会发，再写一行就有两个 UA 头，做 UA 校验的 CDN 认哪一个看实现，
 * 表现成「ffmpeg 随机 403」。其余头统一走 `-headers`，做名字到 flag 的映射表会让表外的头
 * （比如「丢了就 403」的 Referer）被静默丢掉。头名/头值里的 CR、LF 一律剔除，
 * 这些值来自远端页面，放任换行进去等于让远端往 header 块里插任意头。
 */
const buildLiveStreamHeaderArgs = (headers?: Record<string, string>): string[] => {
  if (!headers) return []
  const args: string[] = []
  const extraLines: string[] = []
  const strip = (value: string): string => value.replace(/[\r\n]/g, '')

  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = strip(String(rawName ?? '')).trim()
    if (!name) continue
    const value = strip(String(rawValue ?? '')).trim()
    if (!value) continue
    if (name.toLowerCase() === 'user-agent') {
      args.push('-user_agent', value)
      continue
    }
    extraLines.push(`${name}: ${value}`)
  }

  // 末尾那个 CRLF 不是多余的：ffmpeg 把这串原样拼进请求头块，少了它最后一行会和它后面的内容黏在一起
  if (extraLines.length > 0) args.push('-headers', `${extraLines.join('\r\n')}\r\n`)
  return args
}

/**
 * `stat` 出文件字节数，拿不到就算 0。吞异常是有意的：ENOENT 和 0 字节在调用处
 * 是同一个结论 —— 没东西。
 */
const statRecordedBytes = async (filePath: string): Promise<number> => {
  try {
    const stats = await stat(filePath)
    return stats.isFile() ? stats.size : 0
  } catch {
    return 0
  }
}

/**
 * 录制直播流到本地文件。不复用 `Network/download-pipeline.ts` 的 `isLiveStream` 支路，
 * 那条是「抓前 10MB 或前 120 秒」的探针而不是录制器。
 *
 * `-c copy` 不转码；`-t` 交给 ffmpeg 自己按时长收口（只有它知道当前帧时间戳到哪了）；
 * `-loglevel error -nostats` 关掉进度刷屏，否则 stderr 顶满 `RECORD_LIVE_STREAM_MAX_BUFFER`
 * 会让进程被 Node 杀掉。
 *
 * **容器限制**：优先传 flv —— 它是流式容器，SIGTERM 打断后已写入部分仍可播；mp4 的 moov
 * atom 收尾才写、m3u8 拿到的是残缺分片，中途打断整个文件就废了。调用方传 mp4/m3u8 时
 * 「半成功」路径的 `success: true` 只代表文件有字节，不代表能播，转封装不在本函数职责内。
 *
 * @param options 录制参数
 * @returns 录制结果；`success` 为 true 时 `bytes` 一定大于 0
 * @cspell:ignore nostats loglevel
 */
export const recordLiveStream = async (
  options: RecordLiveStreamOptions
): Promise<RecordLiveStreamResult> => {
  const operation: OperationType = '录制直播流'
  const { url, outputPath, maxDurationMs, headers } = options
  const startedAt = Date.now()

  // 前置校验用 checkFFmpegAvailable 而不是等 execFile 报 ENOENT：后者的错误里只有 `code: 'ENOENT'` 和 spawnargs，日志上和「输出目录不存在」长得差不多
  if (!await checkFFmpegAvailable()) {
    kkkLogger.error(`${operation}失败：FFmpeg 工具未安装或不可用`)
    return { success: false, filePath: outputPath, durationMs: Date.now() - startedAt, bytes: 0 }
  }

  // 下限 1 秒：`-t 0` 是「什么都不录」，负数直接让 ffmpeg 报参数错。小数合法，不取整。
  const durationSeconds = Math.max(1, maxDurationMs / 1000)

  const result = await ffmpeg([
    '-loglevel', 'error',
    '-nostats',
    '-y',
    // 请求头必须排在 `-i` 前面：它们是**输入侧**（http 协议）选项，放到 `-i` 后面会被当成输出选项，ffmpeg 不报错、头也不会发出去
    ...buildLiveStreamHeaderArgs(headers),
    '-i', url,
    '-c', 'copy',
    '-t', String(durationSeconds),
    outputPath
  ], {
    maxBuffer: RECORD_LIVE_STREAM_MAX_BUFFER,
    timeout: maxDurationMs + RECORD_LIVE_STREAM_TIMEOUT_GRACE_MS
  })

  const bytes = await statRecordedBytes(outputPath)
  const durationMs = Date.now() - startedAt

  if (result.status) {
    kkkLogger.mark(`${operation}完成：${outputPath}（${bytes} 字节 / ${durationMs}ms）`)
    return { success: true, filePath: outputPath, durationMs, bytes }
  }

  // 半成功。`exec` 那边 `status: !error`，而「被外层 timeout 的 SIGTERM 打断」一定带 error，按失败处理会丢掉一份能用的录像；flv 的流式特性让「盘上有没有内容」成为更准的判据
  if (bytes > 0) {
    kkkLogger.warn(`${operation}被中断，但文件可用：${outputPath}（${bytes} 字节 / ${durationMs}ms）`)
    return { success: true, filePath: outputPath, durationMs, bytes }
  }

  kkkLogger.error(`${operation}失败：${outputPath} 没有任何内容`, result)
  return { success: false, filePath: outputPath, durationMs, bytes }
}

/** 未传 `deadlineMs`（如定时推送）时的 H.264 兼容性转码独立超时上限（毫秒） */
export const DEFAULT_H264_TRANSCODE_TIMEOUT_MS = 180_000

export interface TranscodeH264Options {
  /** 截止时刻（毫秒时间戳）；传入时按剩余预算定时终止 ffmpeg */
  deadlineMs?: number
  /** 外部取消信号 */
  signal?: AbortSignal
  /** 未传 `deadlineMs` 时的独立超时上限（毫秒），默认 `DEFAULT_H264_TRANSCODE_TIMEOUT_MS` */
  timeoutMs?: number
  /** 可选覆盖 `-threads`（测试用） */
  threads?: number
}

const adaptiveTranscodeThreads = (): number => {
  const cores = availableParallelism()
  return cores <= 2 ? 1 : Math.min(4, cores - 1)
}

/**
 * 构造 H.264/AAC-LC 兼容性转码的 ffmpeg 参数数组（不改变分辨率）。
 * @param inputPath 输入视频路径
 * @param outputPath 输出视频路径
 * @param threads 编码线程数，缺省按本机可用核心数自适应取值
 * @returns ffmpeg 参数数组
 */
export const buildTranscodeH264Args = (
  inputPath: string,
  outputPath: string,
  threads: number = adaptiveTranscodeThreads()
): string[] => [
  '-y',
  '-i', inputPath,
  '-map', '0:v:0',
  '-map', '0:a?',
  '-c:v', 'libx264',
  '-preset', 'medium',
  '-crf', '23',
  '-pix_fmt', 'yuv420p',
  '-tag:v', 'avc1',
  '-threads', String(Math.max(1, Math.floor(threads))),
  '-c:a', 'aac',
  '-profile:a', 'aac_low',
  '-b:a', '128k',
  '-movflags', '+faststart',
  outputPath
]

/**
 * 将视频转为高兼容性 H.264/AAC-LC（不改变画面尺寸），受预算截止线或独立默认超时保护。
 * @param inputPath 输入视频路径
 * @param outputPath 输出视频路径
 * @param options 截止线、取消信号与超时配置
 * @returns 转码成功返回 true；超时、取消、非 0 退出或异常时清理未完成输出并返回 false
 */
export const transcodeVideoToH264 = async (
  inputPath: string,
  outputPath: string,
  options: TranscodeH264Options = {}
): Promise<boolean> => {
  if (options.signal?.aborted) return false

  const effectiveTimeoutMs = options.deadlineMs !== undefined
    ? options.deadlineMs - Date.now()
    : (options.timeoutMs ?? DEFAULT_H264_TRANSCODE_TIMEOUT_MS)

  if (effectiveTimeoutMs <= 0) {
    kkkLogger.warn(`视频兼容性转码跳过（剩余时间预算不足），保留原文件: ${inputPath}`)
    await rm(outputPath, { force: true }).catch(() => {})
    return false
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs)
  timer.unref?.()
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal

  try {
    const result = await ffmpeg(buildTranscodeH264Args(inputPath, outputPath, options.threads), {
      signal,
      timeout: 0
    })
    if (result.status && !signal.aborted) {
      kkkLogger.debug(`视频兼容性转码成功: ${outputPath}`)
      return true
    }
    kkkLogger.warn(`视频兼容性转码失败，保留原文件: ${inputPath}`, result)
  } catch (error) {
    kkkLogger.warn(`视频兼容性转码异常，保留原文件: ${inputPath}`, error)
  } finally {
    clearTimeout(timer)
  }

  await rm(outputPath, { force: true }).catch(() => {})
  return false
}

/**
 * @description 执行一个可执行文件，参数以数组传入、不经过 shell。
 *
 * 用 `execFile` 而不是 `exec`：后者把命令串交给 shell，拼进去的远端字符串都成了注入点
 * （实测标题里的反引号会真的执行）；execFile 逐个把 argv 交给内核，参数里有什么都只是字面值。
 * `utils/media/filename.ts` 的清洗仍保留 —— 那层管「能否安全落盘」，和这里的注入防护是两件事。
 *
 * @param file - 可执行文件路径
 * @param args - 参数数组，每个元素都是被执行程序看到的字面值
 * @param options - 执行选项
 * @param options.log - 是否打印执行日志
 * @param options.booleanResult - 是否只返回布尔值表示命令是否成功执行
 * @param options.trim - 是否去除输出内容的首尾空白
 * @param options.cwd - 命令执行的工作目录
 *
 * @example
 * const result = await exec('ffmpeg', ['-i', 'input.mp4', 'output.avi'])
 *
 * @example
 * const success = await exec('ffmpeg', ['-version'], { booleanResult: true })
 */
function exec (
  file: string,
  args: FFmpegArgs,
  options: FFmpegExecOptions & { booleanResult: true }
): Promise<boolean>
function exec (
  file: string,
  args: FFmpegArgs,
  options?: FFmpegExecOptions
): Promise<FFmpegExecResult>
function exec (
  file: string,
  args: FFmpegArgs,
  options?: FFmpegExecOptions
): Promise<FFmpegExecResult | boolean> {
  return new Promise(resolve => {
    if (options?.log) {
      kkkLogger.info([
        '[exec] 执行命令:',
        `pwd: ${options?.cwd || process.cwd()}`,
        `file: ${file}`,
        // 逐个参数打印，不拼成一行：拼起来会让「一个带空格的参数」和「两个参数」在日志里看起来一模一样，排查命令问题时正好需要区分
        `args: ${JSON.stringify(args)}`,
        `options: ${JSON.stringify(options)}`
      ].join('\n'))
    }

    // 同时给了 signal 与 killSignal 时自己 kill：execFile 转给 spawn 的 abort 只发 SIGTERM，且回调早于进程退出，紧接着删输出会撞 EBUSY
    const signal = options?.signal
    const selfKill = Boolean(signal && options?.killSignal)
    if (selfKill && signal?.aborted) {
      if (options?.booleanResult) return resolve(false)
      const error = Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
      return resolve({ status: false, error, stdout: '', stderr: '' })
    }
    // 缺省 maxBuffer 仍是 Node 的 1MB，长任务由调用方传 FFMPEG_MAX_BUFFER
    let execOptions: ExecFileOptions = options ?? {}
    if (selfKill) {
      const { signal: _signal, ...rest } = execOptions
      execOptions = rest
    }

    let settled = false
    const settle = (value: FFmpegExecResult | boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    // 先声明再赋值：替身可能在 execFile 调用内同步回调，此时还拿不到 child
    let child: ChildProcess | undefined
    const onAbort = () => child?.kill(options?.killSignal)

    // 自管 kill 不设等待上限：包装器型 FFMPEG_PATH 下孙进程不死，到点强行返回也省不下内存、还会让随后的删除撞 EBUSY
    child = execFileCmd(file, [...args], execOptions, (error, stdout, stderr) => {
      if (selfKill) signal?.removeEventListener('abort', onAbort)
      if (options?.log) {
        const info = stringifyError(error || undefined)
        if (info && typeof info === 'object' && 'message' in info && info.message) {
          info.message = `\x1b[91m${info.message}\x1b[0m`
        }
        kkkLogger.info([
          '[exec] 执行结果:',
          `stderr: ${stderr.toString()}`,
          `stdout: ${stdout.toString()}`,
          `error: ${JSON.stringify(info, null, 2)}`
        ].join('\n'))
      }

      let value: FFmpegExecResult | boolean
      if (options?.booleanResult) {
        value = !error
      } else {
        stdout = stdout.toString()
        stderr = stderr.toString()

        if (options?.trim) {
          stdout = stdout.trim()
          stderr = stderr.trim()
        }

        value = {
          status: !error,
          error,
          stdout,
          stderr
        }
      }

      // 透传 signal 时回调比进程退出早约 400ms，调用方紧接着删输出会撞 EBUSY，所以等 'exit'
      if (!selfKill && error?.code === 'ABORT_ERR' && child && child.exitCode === null && child.signalCode === null) {
        const timer = setTimeout(() => {
          kkkLogger.warn(`[exec] ${file} 被取消后 5 秒仍未退出，照常返回，残留文件可能删不掉`)
          settle(value)
        }, 5000)
        timer.unref()
        child.once('exit', () => {
          clearTimeout(timer)
          settle(value)
        })
        return
      }
      settle(value)
    })
    if (selfKill) signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 诊断日志用的错误序列化结果。三个具名字段固定存在（可能是 undefined），
 * 其余是 Node 挂在错误上的诊断字段，有就带上。
 */
interface SerializedExecError extends Record<string, unknown> {
  name: string | undefined
  message: string | undefined
  stack: string | undefined
}

/**
 * 把 `execFile` 的错误转成能被 `JSON.stringify` 打出来的普通对象。
 *
 * 必须手动摘字段：`name`/`message`/`stack` 在 `Error` 上不可枚举，`JSON.stringify(new Error())`
 * 会得到 `{}`。用 `...error` 是为了保住 `ExecFileException` 上可枚举的自有字段（最关键的是 `code`，
 * 它区分「程序没找到」和「程序跑了但报错」），且将来 Node 加字段时这里不用改。
 * 传 undefined 时三个字段都返回 undefined，`JSON.stringify` 会丢掉它们，成功那条打出来是 `error: {}`。
 *
 * @param error `execFile` 回调给的错误，命令成功时传 undefined
 * @returns 可直接交给 `JSON.stringify` 的普通对象
 */
const stringifyError = (error?: ExecFileException): SerializedExecError => {
  if (!error) return { name: undefined, message: undefined, stack: undefined }
  const { name, message, stack } = error
  return { ...error, name, message, stack }
}
