import { basename, dirname, relative, resolve } from 'node:path'
import { FFMPEG_QUIET_ARGS } from '@/module/utils/media/ffmpeg'
import type {
  CanvasInfo,
  DanmakuOverlay,
  DouyinFfmpegPlan,
  DouyinFfmpegPlanInput,
  DouyinVerticalMode,
  DouyinVideoCodec
} from './danmaku'

const OUTPUT_FPS = 60
const MAX_OUTPUT_WIDTH = 2160
const SOFTWARE_ENCODERS: Record<DouyinVideoCodec, string> = {
  h264: 'libx264',
  h265: 'libx265',
  av1: 'libsvtav1'
}
const SAFE_ENCODERS = new Set([
  'libx264',
  'libx265',
  'libsvtav1',
  'libaom-av1',
  'h264_nvenc',
  'hevc_nvenc',
  'av1_nvenc',
  'h264_qsv',
  'hevc_qsv',
  'av1_qsv',
  'h264_amf',
  'hevc_amf',
  'av1_amf'
])

export const finiteOr = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

const evenDimension = (value: number, fallback: number): number => {
  const rounded = Math.max(2, Math.round(finiteOr(value, fallback)))
  return rounded % 2 === 0 ? rounded : rounded - 1
}

export const calculateCanvas = (
  originalWidth: number,
  originalHeight: number,
  verticalMode: DouyinVerticalMode
): CanvasInfo => {
  const width = evenDimension(originalWidth, 1080)
  const height = evenDimension(originalHeight, 1920)
  if (verticalMode === 'off') return { width, height, isVertical: false }

  const isWide = width > height && width / height >= 1.7
  if (verticalMode === 'standard' && !isWide) {
    return { width, height, isVertical: false }
  }

  const targetWidth = evenDimension(Math.min(isWide ? height : width, MAX_OUTPUT_WIDTH), 1080)
  const targetHeight = evenDimension(targetWidth * 16 / 9, 1920)
  return { width: targetWidth, height: targetHeight, isVertical: true }
}

const escapeFilterPath = (path: string): string => path
  .replace(/\\/g, '/')
  .replace(/:/g, '\\:')
  .replace(/'/g, "\\'")
  .replace(/,/g, '\\,')

/**
 * 单个 argv 元素的清洗：只剔控制字符，不加引号。命令走 `execFile` 不经过 shell，引号会被 ffmpeg 当成文件名的一部分；`\0` 会让 Node 抛 ERR_INVALID_ARG_VALUE，换行在路径里本就不合法。
 */
const sanitizeArgument = (value: string): string => value.replace(/[\r\n\0]/g, '')

export const resolveEncoder = (encoder: string | undefined, codec: DouyinVideoCodec = 'h264'): string => {
  if (encoder && SAFE_ENCODERS.has(encoder)) return encoder
  return SOFTWARE_ENCODERS[codec]
}

const buildBaseFilter = (canvas: CanvasInfo, assPath: string): string => {
  const filters = [`fps=${OUTPUT_FPS}`]
  if (canvas.isVertical) {
    filters.push(
      `scale=${canvas.width}:${canvas.height}:force_original_aspect_ratio=decrease`,
      `pad=${canvas.width}:${canvas.height}:(ow-iw)/2:(oh-ih)/2:black`
    )
  }
  filters.push(`subtitles='${escapeFilterPath(assPath)}'`)
  return filters.join(',')
}

export const selectCommandCwd = (videoPath: string, outputPath: string): string => {
  const videoDirectory = dirname(resolve(videoPath))
  const outputDirectory = dirname(resolve(outputPath))
  return videoDirectory === outputDirectory ? videoDirectory : outputDirectory
}

export const toCommandPath = (cwd: string, path: string): string => {
  const relativePath = relative(cwd, resolve(path))
  return relativePath.length > 0 ? relativePath : basename(path)
}

interface OverlayInputData {
  overlays: DanmakuOverlay[]
  /** 摊平的 argv 片段：`['-i', 路径, '-i', 路径, ...]`，直接展开进整条参数数组 */
  inputArguments: string[]
  inputIndices: number[]
  inputCount: number
}

const planOverlayInputs = (
  overlays: readonly DanmakuOverlay[],
  cwd: string
): OverlayInputData => {
  const validOverlays = overlays.filter(overlay =>
    overlay.pngPath.length > 0 &&
    Number.isFinite(overlay.startTime) &&
    Number.isFinite(overlay.endTime) &&
    overlay.endTime > overlay.startTime
  )
  const inputIndexByPath = new Map<string, number>()
  const inputArguments: string[] = []
  const inputIndices = validOverlays.map(overlay => {
    const resolvedPath = resolve(overlay.pngPath)
    const existing = inputIndexByPath.get(resolvedPath)
    if (existing !== undefined) return existing
    const inputIndex = inputIndexByPath.size + 1
    inputIndexByPath.set(resolvedPath, inputIndex)
    // argv 里 `-i` 和它的值必须分开成两个元素，合成一串 ffmpeg 会当成一个认不出的选项名
    inputArguments.push('-i', sanitizeArgument(toCommandPath(cwd, resolvedPath)))
    return inputIndex
  })

  return {
    overlays: validOverlays,
    inputArguments,
    inputIndices,
    inputCount: inputIndexByPath.size
  }
}

const buildFilterComplex = (
  canvas: CanvasInfo,
  assPath: string,
  overlays: readonly DanmakuOverlay[],
  inputIndices: readonly number[],
  scrollTime: number
): string => {
  const parts = [`[0:v]${buildBaseFilter(canvas, assPath)}[base]`]
  const usageByInput = new Map<number, number>()
  for (const inputIndex of inputIndices) {
    usageByInput.set(inputIndex, (usageByInput.get(inputIndex) ?? 0) + 1)
  }

  const labelsByInput = new Map<number, string[]>()
  for (const [inputIndex, usageCount] of usageByInput) {
    if (usageCount === 1) {
      labelsByInput.set(inputIndex, [`${inputIndex}:v`])
      continue
    }
    const labels = Array.from({ length: usageCount }, (_, index) => `png${inputIndex}_${index}`)
    labelsByInput.set(inputIndex, labels)
    parts.push(`[${inputIndex}:v]split=${usageCount}${labels.map(label => `[${label}]`).join('')}`)
  }

  const usedByInput = new Map<number, number>()
  let previousLabel = 'base'
  overlays.forEach((overlay, index) => {
    const inputIndex = inputIndices[index]
    if (inputIndex === undefined) {
      throw new Error(`Missing PNG input index for overlay ${index}`)
    }
    const used = usedByInput.get(inputIndex) ?? 0
    usedByInput.set(inputIndex, used + 1)
    const imageLabel = labelsByInput.get(inputIndex)?.[used] ?? `${inputIndex}:v`
    const outputLabel = index === overlays.length - 1 ? 'vout' : `v${index}`
    const speed = ((canvas.width + Math.max(1, overlay.moveW)) / scrollTime).toFixed(3)
    const start = (Math.max(0, overlay.startTime) / 1000).toFixed(3)
    const end = (Math.max(0, overlay.endTime) / 1000).toFixed(3)
    const y = Math.max(0, Math.round(overlay.y))
    parts.push(
      `[${previousLabel}][${imageLabel}]overlay=x='${canvas.width}-(t-${start})*${speed}':y=${y}:enable='between(t,${start},${end})'[${outputLabel}]`
    )
    previousLabel = outputLabel
  })

  return parts.join(';')
}

/**
 * 各编码器的速度档参数：libsvtav1 不认 `medium`（退出码 127），libaom 没有 `-preset`，档位与上游一致。
 * @param encoder 实际使用的编码器
 * @returns 速度档 argv 片段
 */
const presetArguments = (encoder: string): string[] => {
  if (encoder === 'libsvtav1') return ['-preset', '6']
  if (encoder === 'libaom-av1') return ['-cpu-used', '4']
  return ['-preset', 'medium']
}

/** 拼出一条确定性的 FFmpeg 命令，不执行它 */
export function buildDouyinFfmpegPlan (input: DouyinFfmpegPlanInput): DouyinFfmpegPlan {
  const canvas = calculateCanvas(input.width, input.height, input.verticalMode ?? 'off')
  const scrollTime = Math.max(0.1, finiteOr(input.scrollTime, 8))
  const encoder = resolveEncoder(input.encoder)
  const audioCodecArguments = input.audioCodec === 'aac-lc'
    ? ['-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k']
    : ['-c:a', 'copy']
  const encoderArguments = [
    '-r', String(OUTPUT_FPS),
    '-c:v', encoder,
    ...presetArguments(encoder),
    '-crf', '23',
    '-pix_fmt', 'yuv420p',
    ...audioCodecArguments
  ]
  const cwd = selectCommandCwd(input.videoPath, input.outputPath)
  // 路径过 sanitizeArgument：控制字符在路径里本就不合法，`\0` 会让 Node 在 execFile 处直接抛（overlay 路径在 planOverlayInputs 里同样处理）
  const videoPath = sanitizeArgument(toCommandPath(cwd, input.videoPath))
  const outputPath = sanitizeArgument(toCommandPath(cwd, input.outputPath))
  // assPath 只进滤镜串（`subtitles='...'`），escapeFilterPath 管 ffmpeg 滤镜解析器的引号，和控制字符剔除是两件事，两层都要
  const assPath = toCommandPath(cwd, input.assPath)
  const overlayInputs = planOverlayInputs(input.overlays, cwd)
  const simpleFilter = buildBaseFilter(canvas, assPath)

  if (overlayInputs.overlays.length === 0) {
    return {
      args: [...FFMPEG_QUIET_ARGS, '-y', '-i', videoPath, '-vf', simpleFilter, ...encoderArguments, outputPath],
      filter: simpleFilter,
      cwd,
      tempFiles: [],
      canvas,
      overlayInputCount: 0
    }
  }

  const filterScriptPath = resolve(input.filterScriptPath ?? `${input.assPath}.filter_complex.txt`)
  const filterComplex = buildFilterComplex(
    canvas,
    assPath,
    overlayInputs.overlays,
    overlayInputs.inputIndices,
    scrollTime
  )
  return {
    args: [
      ...FFMPEG_QUIET_ARGS,
      '-y',
      '-i', videoPath,
      ...overlayInputs.inputArguments,
      '-filter_complex_script', toCommandPath(cwd, filterScriptPath),
      // argv 直传不经 shell，`[vout]` 就是 ffmpeg 看到的字面标签名，不能加引号
      '-map', '[vout]',
      '-map', '0:a?',
      ...encoderArguments,
      outputPath
    ],
    filter: filterComplex,
    filterComplex,
    filterScriptPath,
    cwd,
    tempFiles: [filterScriptPath],
    canvas,
    overlayInputCount: overlayInputs.inputCount
  }
}
