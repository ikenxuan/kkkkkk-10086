import fs from 'fs'
import path from 'node:path'
import { FFMPEG_MAX_BUFFER, FFMPEG_QUIET_ARGS, ffmpeg, ffprobe } from '@/module/utils/media/ffmpeg'
import { runBudgetedBurn, shouldStartBurn, type BurnStopReason } from '@/module/utils/media/ffmpeg-budget'
import { kkkLogger } from '@/module/utils/primitives/logger'

/** 弹幕来源平台 */
export type DanmakuSource = 'bilibili'

/** B站弹幕原始条目 */
export interface DanmakuItem {
  progress?: number | string
  content?: string
  mode?: number | string
}

/** 弹幕烧录选项 */
export interface DanmakuOptions {
  danmakuFontSize?: string
  scrollTime?: number | string
  danmakuOpacity?: number | string
  danmakuArea?: number | string
  fontName?: string
  /** 烧录截止时刻（毫秒时间戳）；不传就不预估、不定时 */
  deadlineMs?: number
  /** 外部取消，触发时终止 ffmpeg */
  signal?: AbortSignal
  /** 被预算拦下或被截止线 kill 时调用，调用方在这里回话 */
  onBudgetStop?: (reason: BurnStopReason) => unknown
}

interface NormalizedDanmaku {
  time: number
  text?: string
  mode: number
}

interface VideoResolution {
  width: number
  height: number
  /** 秒；读不到时为 0 */
  duration: number
}

/** 烧录编码器；速度表的 key 跟着它走，换编码器时先验与样本不会串用 */
const BILIBILI_BURN_ENCODER = 'libx264'

const FONT_SIZE = {
  small: { size: 28, track: 38 },
  medium: { size: 36, track: 48 },
  large: { size: 46, track: 60 }
}

type FontSizeName = keyof typeof FONT_SIZE

const isFontSizeName = (value: unknown): value is FontSizeName =>
  value === 'small' || value === 'medium' || value === 'large'

const escapeAss = (text: unknown): string => String(text || '')
  .replace(/\\/g, '\\\\')
  .replace(/\{/g, '\\{')
  .replace(/\}/g, '\\}')
  .replace(/\r?\n/g, ' ')

const secondsToAssTime = (seconds: number): string => {
  const safe = Math.max(0, Number(seconds) || 0)
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const wholeSeconds = Math.floor(safe % 60)
  const centiseconds = Math.floor((safe - Math.floor(safe)) * 100)
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(wholeSeconds).padStart(2, '0')}.${String(centiseconds).padStart(2, '0')}`
}

const normalizeFilterPath = (filepath: string): string => filepath
  .replace(/\\/g, '/')
  .replace(/^([A-Za-z]):/, '$1\\:')
  .replace(/'/g, "\\'")

const getVideoResolution = async (filepath: string): Promise<VideoResolution> => {
  const result = await ffprobe([
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height:format=duration',
    '-of', 'json',
    filepath
  ])
  if (result?.status && result.stdout) {
    try {
      const parsed = JSON.parse(result.stdout) as { streams?: Array<{ width?: number, height?: number }>, format?: { duration?: string | number } }
      const stream = parsed?.streams?.[0]
      const duration = Number(parsed?.format?.duration)
      if (stream?.width && stream?.height) {
        return { width: stream.width, height: stream.height, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 }
      }
    } catch {
      // 解析失败时使用下方默认分辨率
    }
  }
  return { width: 1920, height: 1080, duration: 0 }
}

const normalizeDanmaku = (item: DanmakuItem): NormalizedDanmaku => {
  return {
    time: Number(item.progress || 0) / 1000,
    text: item.content,
    mode: Number(item.mode || 1)
  }
}

const generateAss = (
  danmakuList: DanmakuItem[],
  width: number,
  height: number,
  options: DanmakuOptions = {}
): string => {
  const font = isFontSizeName(options.danmakuFontSize) ? FONT_SIZE[options.danmakuFontSize] : FONT_SIZE.medium
  const scrollTime = Number(options.scrollTime || 8)
  const opacity = Math.round((100 - Math.max(0, Math.min(100, Number(options.danmakuOpacity ?? 70)))) * 2.55)
  const alpha = opacity.toString(16).padStart(2, '0').toUpperCase()
  const area = Math.max(0.25, Math.min(1, Number(options.danmakuArea || 0.5)))
  const topMargin = 24
  const trackCount = Math.max(1, Math.floor((height * area - topMargin) / font.track))
  const tracks = Array.from({ length: trackCount }, () => 0)

  const header = `[Script Info]
Title: kkk Danmaku
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${options.fontName || 'Microsoft YaHei'},${font.size},&H${alpha}FFFFFF,&H${alpha}FFFFFF,&H80000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`

  const lines: string[] = []
  const items = danmakuList
    .map(normalizeDanmaku)
    .filter(item => item.text && item.time >= 0)
    .sort((a, b) => a.time - b.time)

  for (const item of items) {
    let trackIndex = tracks.findIndex(end => end <= item.time)
    if (trackIndex < 0) trackIndex = Math.floor(item.time * 10) % trackCount
    tracks[trackIndex] = item.time + 1.2

    const y = topMargin + trackIndex * font.track
    const start = secondsToAssTime(item.time)
    const end = secondsToAssTime(item.time + scrollTime)
    const text = escapeAss(item.text)

    if (item.mode === 5) {
      lines.push(`Dialogue: 0,${start},${end},Default,,0,0,0,,{\\an8\\pos(${Math.floor(width / 2)},${y + font.size})}${text}`)
    } else if (item.mode === 4) {
      lines.push(`Dialogue: 0,${start},${end},Default,,0,0,0,,{\\an2\\pos(${Math.floor(width / 2)},${height - y})}${text}`)
    } else {
      const textWidth = Math.max(font.size * 4, text.length * font.size)
      lines.push(`Dialogue: 0,${start},${end},Default,,0,0,0,,{\\move(${width},${y},-${textWidth},${y})}${text}`)
    }
  }

  return `${header}\n${lines.join('\n')}\n`
}

/**
 * 将弹幕烧录进视频
 * @param source 弹幕来源平台
 * @param videoPath 源视频路径
 * @param danmakuList 弹幕列表
 * @param outputPath 输出视频路径
 * @param options 弹幕样式选项
 */
export const burnDanmaku = async (
  source: DanmakuSource,
  videoPath: string,
  danmakuList: DanmakuItem[] | null | undefined,
  outputPath: string,
  options: DanmakuOptions = {}
): Promise<boolean> => {
  if (!danmakuList?.length) return false
  const resolution = await getVideoResolution(videoPath)
  const work = { key: `${source}:${BILIBILI_BURN_ENCODER}`, pixelSeconds: resolution.width * resolution.height * resolution.duration }
  // 已被外部取消时不再回「超预算」，那句话对已放弃的任务没有意义
  if (options.signal?.aborted) return false
  if (!shouldStartBurn('B站', work, options.deadlineMs)) {
    await options.onBudgetStop?.('over-budget')
    return false
  }
  const assPath = videoPath.replace(/\.[^.]+$/, `_${source}_danmaku.ass`)
  await fs.promises.writeFile(assPath, generateAss(danmakuList, resolution.width, resolution.height, options), 'utf8')

  let ok = false
  try {
    const assFilterPath = normalizeFilterPath(assPath)
    ok = await runBudgetedBurn('B站', work, { deadlineMs: options.deadlineMs, signal: options.signal, onBudgetStop: options.onBudgetStop }, async signal => {
      // normalizeFilterPath 的转义是 ffmpeg 滤镜解析器自己的引号规则（Windows 盘符的 `:`、路径里的 `'`），跟 shell 无关，execFile 不会替它处理
      const result = await ffmpeg([
        ...FFMPEG_QUIET_ARGS,
        '-y',
        '-i', videoPath,
        '-vf', `subtitles='${assFilterPath}'`,
        '-c:v', BILIBILI_BURN_ENCODER,
        '-preset', 'medium',
        '-crf', '23',
        '-c:a', 'copy',
        outputPath
      ], { signal, killSignal: 'SIGKILL', maxBuffer: FFMPEG_MAX_BUFFER })
      // 被截止线或外部取消终止时 runBudgetedBurn 已打 warn 或由守卫记失败，这里不再报 error
      if (!result?.status && !signal?.aborted) kkkLogger.error(`[Danmaku] ${source} 弹幕烧录失败`, result)
      return Boolean(result?.status)
    })
    return ok
  } finally {
    fs.unlink(assPath, () => { })
    // 半截产物不留在磁盘上，自管 kill 的回调在进程退出后才到，这时删得掉；输出与输入同路径时 ffmpeg 必败，删的就是用户唯一的源视频
    if (!ok && path.resolve(outputPath) !== path.resolve(videoPath)) await fs.promises.rm(outputPath, { force: true }).catch(() => {})
  }
}
