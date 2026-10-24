export interface CoverThemeStats {
  averageLuma: number
  darkRatio?: number
  brightRatio?: number
  vividRatio?: number
}

export interface CoverThemePixel {
  r: number
  g: number
  b: number
  alpha?: number
}

export interface CoverThemeDecision {
  useDarkTheme: boolean
  averageLuma: number
  darkRatio: number
  brightRatio: number
  vividRatio: number
}

type CoverThemeInput = CoverThemeStats | Uint8Array | readonly CoverThemePixel[] | null | undefined

type NormalizedPixel = CoverThemePixel

const relativeLuma = ({ r, g, b }: NormalizedPixel): number =>
  (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255

const rgbToHsl = ({ r, g, b }: NormalizedPixel): { h: number; s: number; l: number } => {
  const nr = r / 255
  const ng = g / 255
  const nb = b / 255
  const max = Math.max(nr, ng, nb)
  const min = Math.min(nr, ng, nb)
  const l = (max + min) / 2
  const d = max - min

  if (d === 0) return { h: 0, s: 0, l }

  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  switch (max) {
    case nr:
      h = (ng - nb) / d + (ng < nb ? 6 : 0)
      break
    case ng:
      h = (nb - nr) / d + 2
      break
    default:
      h = (nr - ng) / d + 4
      break
  }

  return { h: h / 6, s, l }
}

const isValidChannel = (value: number): boolean => Number.isFinite(value) && value >= 0 && value <= 255

const summarizePixels = (
  pixelCount: number,
  readPixel: (index: number) => NormalizedPixel | null
): CoverThemeStats | null => {
  if (!Number.isInteger(pixelCount) || pixelCount <= 0) return null

  const pixelStep = Math.max(1, Math.floor(pixelCount / 1800))
  let total = 0
  let lumaSum = 0
  let darkCount = 0
  let brightCount = 0
  let vividCount = 0

  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += pixelStep) {
    const pixel = readPixel(pixelIndex)
    if (!pixel) continue
    const alpha = pixel.alpha ?? 255
    if (!Number.isFinite(alpha) || alpha < 20 || alpha > 255) continue
    if (!isValidChannel(pixel.r) || !isValidChannel(pixel.g) || !isValidChannel(pixel.b)) continue

    const luma = relativeLuma(pixel)
    const { s, l } = rgbToHsl(pixel)
    total += 1
    lumaSum += luma
    if (luma < 0.38) darkCount += 1
    if (luma > 0.72) brightCount += 1
    if (s > 0.42 && l > 0.16 && l < 0.86) vividCount += 1
  }

  if (!total) return null

  return {
    averageLuma: lumaSum / total,
    darkRatio: darkCount / total,
    brightRatio: brightCount / total,
    vividRatio: vividCount / total
  }
}

const ratioOrFallback = (value: number | undefined, fallback: number): number | null => {
  if (value === undefined) return fallback
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null
}

const decisionFromStats = (stats: CoverThemeStats): CoverThemeDecision | null => {
  const { averageLuma } = stats
  if (!Number.isFinite(averageLuma) || averageLuma < 0 || averageLuma > 1) return null

  const darkRatio = ratioOrFallback(stats.darkRatio, averageLuma < 0.38 ? 1 : 0)
  const brightRatio = ratioOrFallback(stats.brightRatio, averageLuma > 0.72 ? 1 : 0)
  const vividRatio = ratioOrFallback(stats.vividRatio, 0)
  if (darkRatio === null || brightRatio === null || vividRatio === null) return null

  const shouldUseLight = averageLuma > 0.72 && brightRatio > 0.48 && vividRatio < 0.28 && darkRatio < 0.18
  const shouldUseDark = averageLuma < 0.54 || darkRatio > 0.34 || (vividRatio > 0.38 && averageLuma < 0.72)

  return {
    useDarkTheme: shouldUseLight ? false : shouldUseDark,
    averageLuma,
    darkRatio,
    brightRatio,
    vividRatio
  }
}

/** 根据封面像素或预计算统计值判断整张图的明暗倾向。 */
export const decideCoverTheme = (input: CoverThemeInput): CoverThemeDecision | null => {
  if (input instanceof Uint8Array) {
    if (input.byteLength === 0 || input.byteLength % 4 !== 0) return null
    const stats = summarizePixels(input.byteLength / 4, pixelIndex => {
      const offset = pixelIndex * 4
      return {
        r: input[offset] ?? 0,
        g: input[offset + 1] ?? 0,
        b: input[offset + 2] ?? 0,
        alpha: input[offset + 3] ?? 0
      }
    })
    return stats ? decisionFromStats(stats) : null
  }

  if (Array.isArray(input)) {
    const stats = summarizePixels(input.length, pixelIndex => {
      const pixel = input[pixelIndex]
      if (!pixel || typeof pixel !== 'object') return null
      return pixel
    })
    return stats ? decisionFromStats(stats) : null
  }

  if (input && typeof input === 'object' && 'averageLuma' in input) {
    return decisionFromStats(input as CoverThemeStats)
  }
  return null
}

const useDarkThemeByTime = (now: Date | number = new Date()): boolean => {
  const date = now instanceof Date ? now : new Date(now)
  const hour = date.getHours()
  return !(hour >= 6 && hour < 18)
}

/** 解析配置的主题模式；智能主题在封面不可用时回退到按时间自动切换。 */
export const resolveUseDarkTheme = (
  theme: number | undefined,
  cover?: Exclude<CoverThemeInput, undefined>,
  now: Date | number = new Date()
): boolean => {
  if (theme === 1) return false
  if (theme === 2) return true
  if (theme === 3) return decideCoverTheme(cover)?.useDarkTheme ?? useDarkThemeByTime(now)
  return useDarkThemeByTime(now)
}
