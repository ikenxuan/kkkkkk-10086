import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path, { join, sep } from 'node:path'
import { scan } from '@ikenxuan/qrcode'
import type { HostMessageSegments, MessageContent, MessageElement, MessageEvent, MessageMedia, MessageSegment } from '@/types/message'
import { Base } from './Base'
import Config from './Config'
import { getErrorMessage } from './error-message'
import { Networks } from './Network/index'
import Version from './Version'
import { SUPPORTED_PLATFORM_REGISTRY, buildPlatformRoutePattern } from '@/module/platform/supported-links'
import { isRecord } from './record'
import { kkkLogger } from './logger'

interface VideoPreview {
  /** 对外寻址用的随机令牌：预览页、视频流、SSE 都只认它，磁盘文件名 `tmp_<毫秒>.mp4` 一猜就中 */
  token: string
  filename: string
  filePath: string
  removeCache: boolean
  createdAt: number
  expireAt?: number
  removedAt?: number
}

// 与宿主 rule[] 同一套路由粗筛，平台开关不在这里看：引用/二维码只判「像不像可解析内容」，真正的判定在解析入口
const supportedLinkPatterns = SUPPORTED_PLATFORM_REGISTRY.map(buildPlatformRoutePattern)

/**
 * 判断 URL 是否可安全拉取：仅允许 http(s)，且主机不是本机/内网地址。
 * 用于拦截引用消息里伪装成图片地址的内网探测（localhost、私网 IP 字面量等）。
 * @remarks 不校验域名解析结果 —— 攻击者若控制 DNS 直接用自己的服务器即可，此处只挡内网字面量。
 */
const isSafePublicHttpUrl = (url: string): boolean => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number)
    if (octets.some((value) => value > 255)) return false
    const [first, second = 0] = octets
    if (first === 0 || first === 10 || first === 127) return false
    if (first === 169 && second === 254) return false
    if (first === 172 && second >= 16 && second <= 31) return false
    if (first === 192 && second === 168) return false
    if (first === 100 && second >= 64 && second <= 127) return false
    return true
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    const value = host.slice(1, -1)
    if (value === '::' || value === '::1') return false
    // URL 会把 [::ffff:127.0.0.1] 规范成 [::ffff:7f00:1]，上面的 IPv4 字面量判断接不住
    if (value.startsWith('::ffff:')) return false
    const firstGroup = value.split(':')[0] ?? ''
    if (/^fe[89ab]/i.test(firstGroup)) return false
    if (/^f[cd]/i.test(firstGroup)) return false
  }
  return true
}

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
class Tools {
  readonly tempDri: { default: string; video: string; images: string }
  readonly videoPreviews = new Map<string, VideoPreview>()

  constructor () {
    const defaultPath = join(Version.clientPath, 'temp', Version.pluginName)
    this.tempDri = {
      default: defaultPath,
      video: join(defaultPath, 'kkkdownload', 'video') + sep,
      images: join(defaultPath, 'kkkdownload', 'images') + sep
    }
  }

  /**
   * 登记一个可预览的视频，签发访问令牌。
   * @param filePath 视频文件绝对路径
   * @param removeCache 文件是否会在 TTL 到期后被删
   * @param ttlMs 预览状态的生存时间（毫秒）
   * @returns 登记后的预览状态；`token` 是对外寻址句柄
   */
  registerVideoPreview (filePath: string, removeCache = Config.app.removeCache, ttlMs = 10 * 60 * 1000): VideoPreview {
    const filename = path.basename(filePath)
    const createdAt = Date.now()
    // 同一文件重复登记复用原令牌、只刷新生存期，不然同一个文件会有好几个入口
    const token = this.findPreviewByFilename(filename)?.token ?? randomBytes(8).toString('hex')
    const info: VideoPreview = {
      token,
      filename,
      filePath,
      removeCache: Boolean(removeCache),
      createdAt,
      expireAt: removeCache ? createdAt + ttlMs : undefined
    }
    this.videoPreviews.set(token, info)
    return info
  }

  /**
   * @param token 预览令牌
   * @returns 命中的预览状态；没登记过的令牌为 `undefined`
   */
  getVideoPreview (token: string): VideoPreview | undefined {
    return this.videoPreviews.get(token)
  }

  /** 按磁盘文件名反查，只供登记时复用令牌，不能拿来对外寻址 */
  private findPreviewByFilename (filename: string): VideoPreview | undefined {
    for (const info of this.videoPreviews.values()) {
      if (info.filename === filename) return info
    }
    return undefined
  }

  markVideoPreviewRemoved (token: string): void {
    const info = this.videoPreviews.get(token)
    if (info) info.removedAt = Date.now()
  }

  /**
   * 令牌 → 可以安全读的视频绝对路径。
   *
   * 只认登记过的令牌：以前按文件名寻址且未登记时回落到临时目录，等于临时目录里谁的文件都能按名字拉走。
   * @param token 预览令牌
   * @returns 校验通过的绝对路径；令牌没登记、路径逃出临时目录或文件已不在时为 `null`
   */
  validateVideoRequest (token: string): string | null {
    if (!token) return null
    const previewInfo = this.getVideoPreview(token)
    if (!previewInfo) return null
    const videoPath = previewInfo.filePath
    const resolvedVideoDir = path.resolve(this.tempDri.video)
    const resolvedPath = path.resolve(videoPath)
    if (!resolvedPath.startsWith(resolvedVideoDir + path.sep) && resolvedPath !== resolvedVideoDir) return null
    if (!fs.existsSync(resolvedPath)) return null
    return resolvedPath
  }

  async tryScanImageQrCode (image: MessageMedia, source = '消息图片'): Promise<string | null> {
    if (!image) return null
    try {
      kkkLogger.debug(`检测到${source}，尝试识别二维码`)
      const buffer = await this.getImageBuffer(image)
      if (!buffer) return null
      const qrContent = await scan(buffer)
      if (qrContent && supportedLinkPatterns.some(pattern => pattern.test(qrContent))) {
        kkkLogger.debug(`从${source}二维码中识别到支持的平台链接: ${qrContent}`)
        return qrContent
      }
      if (qrContent) kkkLogger.debug(`识别到二维码内容但不是支持的平台: ${qrContent}`)
    } catch (error: unknown) {
      kkkLogger.warn(`识别${source}二维码失败: ${getErrorMessage(error)}`)
    }
    return null
  }

  async getImageBuffer (image: MessageMedia): Promise<Buffer | null> {
    if (!image) return null
    if (Buffer.isBuffer(image)) return image
    if (typeof image !== 'string') return null
    if (image.startsWith('base64://')) return Buffer.from(image.replace(/^base64:\/\//, ''), 'base64')
    if (/^data:image\/\w+;base64,/.test(image)) {
      return Buffer.from(image.replace(/^data:image\/\w+;base64,/, ''), 'base64')
    }
    if (/^https?:\/\//i.test(image)) {
      if (!isSafePublicHttpUrl(image)) {
        kkkLogger.warn(`图片地址不是公网 http(s) 链接，跳过二维码识别: ${image}`)
        return null
      }
      const data = await new Networks({ url: image, type: 'arraybuffer' }).getData<ArrayBuffer>()
      return Buffer.from(data)
    }
    if (fs.existsSync(image)) return await fs.promises.readFile(image)
    return null
  }

  async extractMessageText (messages: MessageContent | HostMessageSegments | null | undefined, source = '消息'): Promise<string> {
    for (const msg of normalizeMessageSegments(messages)) {
      if (typeof msg === 'string') {
        const markdownText = await this.extractMarkdownText(msg, source)
        if (markdownText) return markdownText
        if (msg) return msg
        continue
      }
      if (msg.type === 'text' || msg.type === 'json') {
        const data = isRecord(msg.data) ? msg.data : undefined
        const text = msg.text || (typeof msg.data === 'string' ? msg.data : '') || data?.text || data?.data || ''
        const normalized = typeof text === 'string' ? text : ''
        const markdownText = await this.extractMarkdownText(normalized, source)
        if (markdownText) return markdownText
        if (normalized) return normalized
      }
      if (msg.type === 'image') {
        const data = isRecord(msg.data) ? msg.data : undefined
        const images = [msg.file, msg.url, data?.file, data?.url]
        for (const image of images) {
          if (!image) continue
          const qrResult = await this.tryScanImageQrCode(image as MessageMedia, source)
          if (qrResult) return qrResult
        }
      }
    }
    return ''
  }

  async extractMarkdownText (text: string, source: string): Promise<string> {
    if (!text) return ''
    let content = text
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed) && parsed.type === 'markdown' && isRecord(parsed.data) && typeof parsed.data.content === 'string') {
        content = parsed.data.content
      }
    } catch {
      // 普通文本不需要 JSON 解析
    }
    const imageRegex = /!\[.*?\]\((.*?)\)/g
    let match: RegExpExecArray | null
    while ((match = imageRegex.exec(content)) !== null) {
      const image = match[1]
      if (!image) continue
      const qrResult = await this.tryScanImageQrCode(image, `${source}中的 markdown 图片`)
      if (qrResult) return qrResult
    }
    return content === text ? '' : content
  }

  async getReplyMessage (event: MessageEvent): Promise<string> {
    const legacyEvent = event as MessageEvent & Record<string, unknown>
    const botAdapter = new Base(legacyEvent).botadapter
    const messages = normalizeMessageSegments(event.message)
    const currentMessageText = await this.extractMessageText(messages, '当前消息')
    if (currentMessageText && supportedLinkPatterns.some(pattern => pattern.test(currentMessageText))) return currentMessageText

    if (Version.BotName === 'TRSS-Yunzai' && event.reply_id && event.getReply) {
      const replyMsg = await event.getReply()
      if (replyMsg) {
        const sourceArray = Array.isArray(replyMsg) ? replyMsg : [replyMsg]
        const replyElements = sourceArray.flatMap(item =>
          isRecord(item) && 'message' in item
            ? normalizeMessageSegments(item.message)
            : normalizeMessageSegments(item)
        )
        const replyText = await this.extractMessageText(replyElements, '引用消息')
        if (replyText) event.msg = replyText
      }
    }
    if (botAdapter === 'ICQQ' && event.source) {
      const history = await (event.group || event.friend)?.getChatHistory?.(event.isGroup ? event.source.seq : event.source.time, 1)
      const message = history?.pop()?.message
      const replyText = await this.extractMessageText(message, '引用消息')
      if (replyText) event.msg = replyText
    }
    if (['LagrangeCore', 'Lagrange.OneBot', 'OneBotv11'].includes(botAdapter)) {
      const replyMsg = messages.find((msg): msg is MessageElement => typeof msg !== 'string' && msg.type === 'reply')
      if (replyMsg && event.bot?.sendApi) {
        const replyData = await event.bot.sendApi('get_msg', { message_id: replyMsg.id })
        const data = isRecord(replyData) && isRecord(replyData.data) ? replyData.data.message : undefined
        const replyText = await this.extractMessageText(normalizeMessageSegments(data), '引用消息')
        if (replyText) event.msg = replyText
      }
    }
    if (botAdapter === 'QQBot') {
      const replyText = await this.extractMessageText(qqbotReplySegments(legacyEvent.msg_elements), '引用消息')
      if (replyText) event.msg = replyText
    }
    return event.msg || ''
  }

  chineseToArabic (chineseNumber: string): number {
    const numbers: Record<string, number> = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
    const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 }
    let result = 0
    let temp = 0
    let unit = 1
    for (let i = chineseNumber.length - 1; i >= 0; i--) {
      const char = chineseNumber[i]
      if (!char) continue
      if (char in units) {
        unit = units[char] ?? 1
        if (unit >= 10000) {
          result += temp * unit
          temp = 0
        }
      } else if (char in numbers) {
        temp += (numbers[char] ?? 0) * (unit > 1 ? unit : 1)
        unit = 1
      }
    }
    return result + temp
  }

  formatCookies (cookies: string[]): string {
    return cookies.map(cookie => {
      const [nameValue] = cookie.split(';').map(part => part.trim())
      const [name, value] = (nameValue || '').split('=')
      return `${name}=${value}`
    }).join('; ')
  }

  calculateBitrate (targetSizeMB: number, duration: number): number {
    return (targetSizeMB * 1024 * 1024 * 8) / duration / 1024
  }

  async getVideoFileSize (filePath: string): Promise<number> {
    try {
      return (await fs.promises.stat(filePath)).size / (1024 * 1024)
    } catch (error: unknown) {
      kkkLogger.error('获取文件大小时发生错误:', error)
      throw error
    }
  }

  count (count: number | null | undefined): string {
    if (count && count > 10000) return (count / 10000).toFixed(1) + '万'
    return count?.toString() || '无法获取'
  }

  async mkdir (dirname: string): Promise<boolean> {
    try {
      await fs.promises.mkdir(dirname, { recursive: true })
      return true
    } catch {
      return false
    }
  }

  async removeFile (dirname: string, force = false): Promise<boolean> {
    if (!Config.app.removeCache && !force) return true
    const normalizedPath = dirname.replace(/\\/g, '/')
    try {
      await fs.promises.unlink(normalizedPath)
      kkkLogger.mark(`缓存文件: ${normalizedPath} 删除成功！`)
      return true
    } catch (error: unknown) {
      kkkLogger.error(`缓存文件: ${normalizedPath} 删除失败！`, error)
      return false
    }
  }

  convertTimestampToDateTime (timestamp: number): string {
    const date = new Date(timestamp * 1000)
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }

  getCurrentTime (): string {
    const now = new Date()
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
  }

  useDarkTheme (): boolean {
    return resolveUseDarkTheme(Config.app.Theme)
  }

  timeSince (timestamp: number): string {
    const seconds = Math.floor((Date.now() - timestamp) / 1000)
    const minutes = Math.floor(seconds / 60)
    const hours = Math.floor(minutes / 60)
    const remainingSeconds = seconds % 60
    const remainingMinutes = minutes % 60
    if (hours > 0) return `${hours}小时${remainingMinutes}分钟${remainingSeconds}秒`
    if (minutes > 0) return `${minutes}分钟${remainingSeconds}秒`
    return `${seconds}秒`
  }

  /** 真的等 `ms` 毫秒再 resolve —— 不包 Promise 的 `setTimeout` 会让 `await` 变成零延迟 */
  async sleep (ms: number): Promise<void> {
    await new Promise<void>(resolve => { setTimeout(resolve, ms) })
  }
}

function normalizeMessageSegments (value: unknown): MessageSegment[] {
  const values = Array.isArray(value) ? value : [value]
  return values.filter((item): item is MessageSegment => typeof item === 'string' || isRecord(item))
}

/**
 * QQBot 的 `msg_elements` 摊成 `extractMessageText` 认得的候选。
 *
 * 这个适配器不提供 `getMsg` / `getChatHistory` / `sendApi`，宿主因此永远造不出
 * `e.getReply`，上面那三条分支一条都进不去；但它是唯一**直接下发被引用消息正文**的
 * 适配器，不需要二次拉取。元素是 QQ 原始 payload 的透传（适配器只做
 * `event.msg_elements || []`），所以形状判定只能写在这里：
 *
 * - 文字、官机艾特：`content`
 * - 机器人自己发的图：`content` 里的 markdown `![...](url)`，交给 extractMarkdownText
 * - 用户发的图/语音/视频/文件：`attachments[]`，此时 `content` 是 `<faceType=…>` 或空串
 *
 * faceType 标记必须跳过，不是为了好看：`extractMessageText` 命中第一个非空结果就返回，
 * 而它是非空字符串 —— 不跳过的话「图片表情包」那种 content 与 attachments 并存的元素
 * 永远落不到图片上。attachments 只取图片，扫二维码对语音视频文件没有意义。
 */
function qqbotReplySegments (elements: unknown): MessageSegment[] {
  const segments: MessageSegment[] = []
  for (const element of Array.isArray(elements) ? elements : []) {
    if (!isRecord(element)) continue

    const content = typeof element.content === 'string' ? element.content : ''
    if (content && !content.startsWith('<faceType=')) segments.push(content)

    for (const attachment of Array.isArray(element.attachments) ? element.attachments : []) {
      if (!isRecord(attachment)) continue
      const contentType = typeof attachment.content_type === 'string' ? attachment.content_type : ''
      const url = attachment.url
      if (contentType.startsWith('image/') && typeof url === 'string' && url) {
        segments.push({ type: 'image', url })
      }
    }
  }
  return segments
}

export default new Tools()
