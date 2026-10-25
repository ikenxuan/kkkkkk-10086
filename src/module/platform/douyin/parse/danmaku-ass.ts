import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { ClientPath, PluginPath } from '@/dir'
import { isRecord } from '@/module/utils/primitives/record'
import { escapeHtml } from '@/module/utils/primitives/html'
import type { DouyinDanmakuElem } from '@/module/platform/douyin/types'
import type {
  DanmakuLayout,
  DanmakuOverlay,
  DanmakuStrip,
  DouyinAssResult,
  DouyinDanmakuFontSize,
  DouyinDanmakuOptions,
  DouyinEmojiFetcher,
  DouyinEmojiInfo,
  DouyinStripRenderer,
  EmojiApiItem,
  LikedSelection,
  StripSegment,
  StripStyle,
  TrackInfo
} from './danmaku'
import { finiteOr } from './danmaku-ffmpeg'

/**
 * 弹幕中间产物的默认目录，与 `Common.tempDri` 同根（不引 Common 是怕把真 Config 链拖进单测）。
 * 必须在 cwd 之下：`runtime/puppeteer.ts` 的静态 HTML 拦截对越出 cwd 的路径返回 false，而 Windows 上 `tmpdir()` 常与 bot 不在一个盘。
 */
export const DEFAULT_DANMAKU_TEMP_DIR = join(ClientPath, 'temp', basename(PluginPath), 'danmaku')

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const FONT_SIZE_MAP: Record<DouyinDanmakuFontSize, { base: number, trackH: number }> = {
  small: { base: 25, trackH: 30 },
  medium: { base: 32, trackH: 38 },
  large: { base: 40, trackH: 46 }
}

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(maximum, Math.max(minimum, value))

/** 按上游那套「截断到 `w`」的约定格式化点赞数 */
export function formatLikeCount (count: number): string {
  if (count < 10000) return String(count)
  return `${(Math.floor(count / 1000) / 10).toFixed(1)}w`
}

export function splitDanmakuSegments (
  text: string,
  emojiList: readonly DouyinEmojiInfo[]
): StripSegment[] {
  const orderedEmoji = [...emojiList]
    .filter(emoji => emoji.name.length > 0)
    .sort((left, right) => right.name.length - left.name.length)
  const segments: StripSegment[] = []
  let buffer = ''
  let index = 0

  const pushBuffer = (): void => {
    if (buffer.length === 0) return
    segments.push({ type: 'text', content: buffer })
    buffer = ''
  }

  while (index < text.length) {
    const matched = orderedEmoji.find(emoji => text.startsWith(emoji.name, index))
    if (matched) {
      pushBuffer()
      segments.push({ type: 'emoji', name: matched.name, url: matched.url })
      index += matched.name.length
      continue
    }

    buffer += text[index]
    index += 1
  }

  pushBuffer()
  return segments
}

/** 挑出点赞数为正、该显示点赞角标的弹幕 */
export function selectLikedDanmaku (
  sortedDanmaku: readonly DouyinDanmakuElem[]
): LikedSelection {
  const candidates = sortedDanmaku.filter(danmaku => (danmaku.digg_count ?? 0) > 0)
  const target = Math.min(50, Math.max(5, Math.round(Math.sqrt(sortedDanmaku.length) * 1.5)))

  if (candidates.length === 0) {
    return { ids: new Set(), candidateCount: 0, target }
  }

  if (candidates.length <= target) {
    return {
      ids: new Set(candidates.map(danmaku => danmaku.danmaku_id)),
      candidateCount: candidates.length,
      target
    }
  }

  const byDiggDescending = [...candidates].sort(
    (left, right) => (right.digg_count ?? 0) - (left.digg_count ?? 0)
  )
  const cutoff = byDiggDescending[target - 1]?.digg_count ?? 0

  return {
    ids: new Set(
      byDiggDescending
        .filter(danmaku => (danmaku.digg_count ?? 0) >= cutoff)
        .map(danmaku => danmaku.danmaku_id)
    ),
    candidateCount: candidates.length,
    target
  }
}

const readEmojiItems = (payload: unknown): unknown[] => {
  if (Array.isArray(payload)) return payload
  if (!isRecord(payload)) return []
  if (Array.isArray(payload.emoji_list)) return payload.emoji_list
  if (isRecord(payload.data) && Array.isArray(payload.data.emoji_list)) {
    return payload.data.emoji_list
  }
  return []
}

const readEmojiUrl = (item: EmojiApiItem): string => {
  if (typeof item.url === 'string') return item.url
  if (!isRecord(item.emoji_url) || !Array.isArray(item.emoji_url.url_list)) return ''
  const firstUrl = item.emoji_url.url_list.find(value => typeof value === 'string')
  return typeof firstUrl === 'string' ? firstUrl : ''
}

/** 归一化注入的抖音表情响应。fetcher 缺失或失败一律按空列表处理，让引入本模块不触发任何网络请求 */
export async function fetchDouyinEmojiList (
  fetcher?: DouyinEmojiFetcher
): Promise<DouyinEmojiInfo[]> {
  if (!fetcher) return []

  try {
    const payload = await fetcher()
    const byName = new Map<string, DouyinEmojiInfo>()

    for (const rawItem of readEmojiItems(payload)) {
      if (!isRecord(rawItem)) continue
      const item = rawItem as EmojiApiItem
      const rawName = typeof item.name === 'string' ? item.name : item.display_name
      const name = typeof rawName === 'string' ? rawName.trim() : ''
      const url = readEmojiUrl(item).trim()
      if (!name || !url || byName.has(name)) continue
      byName.set(name, { name, url })
    }

    return [...byName.values()].sort((left, right) => right.name.length - left.name.length)
  } catch {
    return []
  }
}

const buildStripHtml = (
  segments: readonly StripSegment[],
  style: StripStyle,
  likeLabel: string | null
): string => {
  const content = segments.map(segment => {
    if (segment.type === 'text') return `<span class="text">${escapeHtml(segment.content)}</span>`
    return `<img class="emoji" src="${escapeHtml(segment.url)}" alt="${escapeHtml(segment.name)}">`
  }).join('')
  const badge = likeLabel === null
    ? ''
    : `<span class="like-badge"><span class="heart">♥</span>${escapeHtml(likeLabel)}</span>`
  const fontName = escapeHtml(style.fontName)

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
html,body{margin:0;padding:0;background:transparent;overflow:hidden}
#container{display:inline-flex;align-items:center;gap:0;white-space:nowrap;color:#fff;font-family:"${fontName}",sans-serif;font-size:${style.fontSize}px;font-weight:500;line-height:1;opacity:${style.opacity};text-shadow:0 0 2px #000,1px 1px 2px #000;padding:2px}
.text{display:inline-block}
.emoji{display:inline-block;width:1.15em;height:1.15em;object-fit:contain;vertical-align:middle;margin:0 .05em}
.like-badge{display:inline-flex;align-items:center;gap:.18em;margin-left:.3em;padding:.16em .38em;border-radius:999px;background:rgba(0,0,0,.55);font-size:.72em;text-shadow:none}
.heart{color:#fe2c55;font-size:1.1em}
</style>
</head>
<body><div id="container">${content}${badge}</div></body>
</html>`
}

const getPngSize = (buffer: Buffer): { width?: number, height?: number } => {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return {}
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (width <= 0 || height <= 0) return {}
  return { width, height }
}

const decodeBase64 = (value: string): Buffer | null => {
  const trimmed = value.trim()
  const payload = trimmed
    .replace(/^data:image\/png;base64,/i, '')
    .replace(/^base64:\/\//i, '')
    .replace(/\s/g, '')
  if (!payload || !/^[a-z0-9+/]+={0,2}$/i.test(payload)) return null

  try {
    return Buffer.from(payload, 'base64')
  } catch {
    return null
  }
}

const normalizePngBuffer = (value: unknown, seen = new WeakSet<object>()): Buffer | null => {
  if (Buffer.isBuffer(value)) return Buffer.from(value)
  if (typeof value === 'string') return decodeBase64(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      const buffer = normalizePngBuffer(item, seen)
      if (buffer) return buffer
    }
    return null
  }
  if (!isRecord(value) || seen.has(value)) return null
  seen.add(value)

  for (const key of ['data', 'base64', 'buffer', 'file']) {
    const buffer = normalizePngBuffer(value[key], seen)
    if (buffer) return buffer
  }
  return null
}

const defaultRenderStrip: DouyinStripRenderer = async request => {
  const { default: puppeteer } = await import('@/runtime/puppeteer')
  return await puppeteer.screenshotFile('kkkkkk-10086/douyin/danmaku-strip', request.htmlPath, {
    saveId: basename(request.htmlPath, '.html'),
    imgType: 'png',
    omitBackground: true,
    pageGotoParams: { waitUntil: 'networkidle0', timeout: 15000 }
  })
}

const hasEmoji = (text: string, emojiList: readonly DouyinEmojiInfo[]): boolean =>
  emojiList.some(emoji => emoji.name.length > 0 && text.includes(emoji.name))

const renderDanmakuStrip = async (
  text: string,
  likeLabel: string | null,
  emojiList: readonly DouyinEmojiInfo[],
  style: StripStyle,
  renderer: DouyinStripRenderer,
  tempDir: string,
  namespace: string,
  cache: Map<string, Promise<DanmakuStrip | null>>,
  tempFiles: string[]
): Promise<DanmakuStrip | null> => {
  const segments = splitDanmakuSegments(text, emojiList)
  const cacheKey = JSON.stringify({ text, likeLabel, style, segments })
  const cached = cache.get(cacheKey)
  if (cached) return await cached

  const pending = (async (): Promise<DanmakuStrip | null> => {
    const hash = createHash('sha256').update(cacheKey).digest('hex').slice(0, 16)
    const stem = `douyin_danmaku_${namespace}_${hash}`
    const htmlPath = join(tempDir, `${stem}.html`)
    const pngPath = join(tempDir, `${stem}.png`)
    const html = buildStripHtml(segments, style, likeLabel)
    tempFiles.push(htmlPath, pngPath)

    try {
      await mkdir(tempDir, { recursive: true })
      await writeFile(htmlPath, html, 'utf8')
      const rendered = await renderer({
        text,
        segments,
        likeLabel,
        html,
        htmlPath,
        fontSize: style.fontSize,
        fontName: style.fontName,
        opacity: style.opacity
      })
      const pngBuffer = normalizePngBuffer(rendered)
      if (!pngBuffer) return null
      const size = getPngSize(pngBuffer)
      if (!size.width || !size.height) return null
      await writeFile(pngPath, pngBuffer)
      return { text, pngPath, width: size.width, height: size.height }
    } catch {
      return null
    }
  })()

  cache.set(cacheKey, pending)
  return await pending
}

const prepareDanmakuStrips = async (
  sortedDanmaku: readonly DouyinDanmakuElem[],
  emojiList: readonly DouyinEmojiInfo[],
  liked: LikedSelection,
  style: StripStyle,
  options: DouyinDanmakuOptions
): Promise<{ strips: Map<string, DanmakuStrip>, tempFiles: string[] }> => {
  const strips = new Map<string, DanmakuStrip>()
  const tempFiles: string[] = []
  const needsStrip = (danmaku: DouyinDanmakuElem): boolean =>
    liked.ids.has(danmaku.danmaku_id) || hasEmoji(danmaku.text, emojiList)
  if (!sortedDanmaku.some(needsStrip)) return { strips, tempFiles }

  const cache = new Map<string, Promise<DanmakuStrip | null>>()
  const renderer = options.renderStrip ?? defaultRenderStrip
  const tempDir = options.tempDir ?? DEFAULT_DANMAKU_TEMP_DIR
  const namespace = randomUUID().replace(/-/g, '').slice(0, 10)

  for (const danmaku of sortedDanmaku) {
    if (!needsStrip(danmaku)) continue
    const likeLabel = liked.ids.has(danmaku.danmaku_id)
      ? formatLikeCount(danmaku.digg_count ?? 0)
      : null
    const strip = await renderDanmakuStrip(
      danmaku.text,
      likeLabel,
      emojiList,
      style,
      renderer,
      tempDir,
      namespace,
      cache,
      tempFiles
    )
    if (strip) strips.set(danmaku.danmaku_id, strip)
  }

  return { strips, tempFiles }
}

const toAssTime = (milliseconds: number): string => {
  const totalSeconds = Math.max(0, milliseconds) / 1000
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = Math.floor(totalSeconds % 60)
  const centiseconds = Math.floor((totalSeconds % 1) * 100)
  return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}.${centiseconds.toString().padStart(2, '0')}`
}

const estimateWidth = (text: string, fontSize: number): number => {
  let width = 0
  for (const character of text) {
    width += character.codePointAt(0)! > 127 ? fontSize : fontSize * 0.5
  }
  return Math.max(1, width)
}

const escapeAss = (text: string): string => text
  .replace(/\\/g, '\\\\')
  .replace(/\{/g, '\\{')
  .replace(/\}/g, '\\}')
  .replace(/\r?\n/g, '\\N')

const computeDanmakuLayout = (
  height: number,
  danmakuArea: number,
  danmakuFontSize: DouyinDanmakuFontSize,
  danmakuOpacity: number
): DanmakuLayout => {
  const safeHeight = Math.max(1, finiteOr(height, 1080))
  const fontScale = safeHeight / 1080
  const size = FONT_SIZE_MAP[danmakuFontSize]
  const fontSize = Math.max(1, Math.round(size.base * fontScale))
  const trackH = Math.max(fontSize + 1, Math.round(size.trackH * fontScale))
  const topMargin = Math.max(0, Math.round(5 * fontScale))
  const areaHeight = Math.max(fontSize, Math.floor(safeHeight * clamp(danmakuArea, 0.01, 1)) - topMargin)
  const trackCount = Math.max(1, Math.floor((areaHeight - fontSize) / trackH))
  const minGap = Math.max(1, Math.round(15 * fontScale))
  const stripFontSize = Math.max(1, Math.round(fontSize * 0.75))
  const alpha = Math.round((100 - clamp(danmakuOpacity, 0, 100)) * 2.55)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase()

  return { fontSize, stripFontSize, trackH, topMargin, trackCount, minGap, alpha }
}

const calcTrackDistance = (
  previous: TrackInfo,
  next: TrackInfo,
  canvasWidth: number,
  minGap: number
): number => {
  const previousSpeed = (canvasWidth + previous.textWidth) / previous.duration
  const nextSpeed = (canvasWidth + next.textWidth) / next.duration
  const elapsed = next.startTime - previous.startTime
  const previousRightAtEntry = canvasWidth - previousSpeed * elapsed + previous.textWidth
  let distance = canvasWidth - previousRightAtEntry - minGap

  if (nextSpeed > previousSpeed) {
    const elapsedAtNextEnd = next.startTime + next.duration - previous.startTime
    const previousRightAtNextEnd = canvasWidth - previousSpeed * elapsedAtNextEnd + previous.textWidth
    distance = Math.min(distance, -next.textWidth - previousRightAtNextEnd - minGap)
  }
  return distance
}

const allocateTrack = (
  lanes: TrackInfo[][],
  entry: TrackInfo,
  canvasWidth: number,
  minGap: number,
  preferFreeLane: boolean
): number => {
  const freeLanes: number[] = []
  let bestLane = -1
  let bestDistance = Number.POSITIVE_INFINITY

  for (let laneIndex = 0; laneIndex < lanes.length; laneIndex += 1) {
    const lane = lanes[laneIndex]
    if (!lane) continue

    let predecessorIndex = -1
    for (let itemIndex = lane.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const item = lane[itemIndex]
      if (item && item.startTime <= entry.startTime) {
        predecessorIndex = itemIndex
        break
      }
    }

    const predecessor = predecessorIndex >= 0 ? lane[predecessorIndex] : undefined
    const successor = predecessorIndex + 1 < lane.length ? lane[predecessorIndex + 1] : undefined
    const predecessorActive = predecessor !== undefined &&
      predecessor.startTime + predecessor.duration > entry.startTime
    const successorOverlaps = successor !== undefined &&
      entry.startTime + entry.duration > successor.startTime

    const predecessorDistance = predecessorActive
      ? calcTrackDistance(predecessor, entry, canvasWidth, minGap)
      : Number.POSITIVE_INFINITY
    if (predecessorActive && predecessorDistance < 0) continue
    if (successorOverlaps && calcTrackDistance(entry, successor, canvasWidth, minGap) < 0) continue

    if (!predecessorActive && !successorOverlaps) {
      freeLanes.push(laneIndex)
      continue
    }
    if (predecessorDistance < bestDistance) {
      bestDistance = predecessorDistance
      bestLane = laneIndex
    }
  }

  if (preferFreeLane && freeLanes.length > 0) return freeLanes[0] ?? -1
  if (bestLane >= 0) return bestLane
  return freeLanes[0] ?? -1
}

const insertIntoLane = (lane: TrackInfo[], entry: TrackInfo): void => {
  let index = lane.length - 1
  while (index >= 0) {
    const item = lane[index]
    if (!item || item.startTime <= entry.startTime) break
    index -= 1
  }
  lane.splice(index + 1, 0, entry)
}

const buildAssHeader = (
  width: number,
  height: number,
  fontName: string,
  layout: DanmakuLayout
): string => {
  const safeFontName = fontName.replace(/[\r\n,]/g, ' ').trim() || 'Microsoft YaHei'
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${Math.round(width)}
PlayResY: ${Math.round(height)}
ScaledBorderAndShadow: yes
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Scroll,${safeFontName},${layout.fontSize},&H${layout.alpha}FFFFFF,&H${layout.alpha}FFFFFF,&H${layout.alpha}000000,&H${layout.alpha}000000,0,0,0,0,100,100,0,0,1,0.8,0,2,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
}

const buildScrollDialogue = (
  text: string,
  entry: TrackInfo,
  trackIndex: number,
  canvasWidth: number,
  layout: DanmakuLayout
): string => {
  const y = layout.topMargin + trackIndex * layout.trackH + layout.fontSize
  return `Dialogue: 0,${toAssTime(entry.startTime)},${toAssTime(entry.startTime + entry.duration)},Scroll,,0,0,0,,{\\an7}{\\move(${canvasWidth},${y},${-entry.textWidth},${y})}${escapeAss(text)}\n`
}

const buildOverlay = (
  strip: DanmakuStrip,
  entry: TrackInfo,
  trackIndex: number,
  layout: DanmakuLayout
): DanmakuOverlay => {
  const textTop = layout.topMargin + trackIndex * layout.trackH + layout.fontSize
  const y = Math.max(0, Math.round(textTop + (layout.fontSize - strip.height) / 2))
  return {
    pngPath: strip.pngPath,
    startTime: entry.startTime,
    endTime: entry.startTime + entry.duration,
    y,
    moveW: entry.textWidth,
    width: strip.width,
    height: strip.height
  }
}

/** 生成纯 ASS 对白，外加透明 PNG 叠加层的描述 */
export async function generateDouyinASS (
  danmakuList: readonly DouyinDanmakuElem[],
  width: number,
  height: number,
  options: DouyinDanmakuOptions = {}
): Promise<DouyinAssResult> {
  const canvasWidth = Math.max(1, Math.round(finiteOr(width, 1080)))
  const canvasHeight = Math.max(1, Math.round(finiteOr(height, 1920)))
  const scrollTime = Math.max(0.1, finiteOr(options.scrollTime, 8))
  const opacity = clamp(finiteOr(options.danmakuOpacity, 70), 0, 100)
  const area = clamp(finiteOr(options.danmakuArea, 0.5), 0.01, 1)
  const fontName = options.fontName?.trim() || 'Microsoft YaHei'
  const fontSize = options.danmakuFontSize ?? 'medium'
  const layout = computeDanmakuLayout(canvasHeight, area, fontSize, opacity)
  const sortedDanmaku = [...danmakuList]
    .filter(danmaku => typeof danmaku.text === 'string' && danmaku.text.trim().length > 0)
    .sort((left, right) => left.offset_time - right.offset_time)

  const emojiList = options.emojiList ??
    await fetchDouyinEmojiList(options.emojiFetcher ?? options.fetchEmoji)
  const liked = selectLikedDanmaku(sortedDanmaku)
  const stripStyle: StripStyle = {
    fontSize: layout.stripFontSize,
    fontName,
    opacity: opacity / 100
  }
  const { strips, tempFiles } = await prepareDanmakuStrips(
    sortedDanmaku,
    emojiList,
    liked,
    stripStyle,
    options
  )

  const lanes: TrackInfo[][] = Array.from({ length: layout.trackCount }, () => [])
  const assLines: string[] = []
  const overlays: DanmakuOverlay[] = []
  let likedOverlayCount = 0
  let emojiOverlayCount = 0

  const placeDanmaku = (danmaku: DouyinDanmakuElem, preferFreeLane: boolean): void => {
    const strip = strips.get(danmaku.danmaku_id)
    const entry: TrackInfo = {
      startTime: Math.max(0, finiteOr(danmaku.offset_time, 0)),
      duration: scrollTime * 1000,
      textWidth: strip
        ? Math.max(estimateWidth(danmaku.text, layout.fontSize), strip.width)
        : estimateWidth(danmaku.text, layout.fontSize)
    }
    const trackIndex = allocateTrack(lanes, entry, canvasWidth, layout.minGap, preferFreeLane)
    if (trackIndex < 0) return
    const lane = lanes[trackIndex]
    if (!lane) return
    insertIntoLane(lane, entry)

    if (strip) {
      overlays.push(buildOverlay(strip, entry, trackIndex, layout))
      if (liked.ids.has(danmaku.danmaku_id)) likedOverlayCount += 1
      else emojiOverlayCount += 1
      return
    }
    assLines.push(buildScrollDialogue(danmaku.text, entry, trackIndex, canvasWidth, layout))
  }

  // 先排被选中的点赞弹幕，密集的普通弹幕才挤不掉它们的角标
  for (const danmaku of sortedDanmaku) {
    if (liked.ids.has(danmaku.danmaku_id)) placeDanmaku(danmaku, true)
  }
  for (const danmaku of sortedDanmaku) {
    if (!liked.ids.has(danmaku.danmaku_id)) placeDanmaku(danmaku, false)
  }

  return {
    ass: buildAssHeader(canvasWidth, canvasHeight, fontName, layout) + assLines.join(''),
    overlays,
    tempFiles,
    stats: {
      likedOverlays: likedOverlayCount,
      emojiOverlays: emojiOverlayCount,
      likedCandidates: liked.candidateCount,
      likedTarget: liked.target
    }
  }
}
