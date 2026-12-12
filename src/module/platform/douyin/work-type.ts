import { isRecord } from '@/module/utils/primitives/record'
/** 抖音作品中被类型判定读取的字段 */
export interface DouyinAweme {
  aweme_type?: number
  article_info?: {
    fe_data?: string
    article_content?: string
  }
  video?: {
    animated_cover?: { url_list?: string[] }
    dynamic_cover?: { url_list?: string[] }
    cover_original_scale?: { url_list?: string[] }
    cover?: { url_list?: string[] }
    origin_cover?: { url_list?: string[] }
  }
  images?: Array<{ url_list?: string[] }>
}

interface ArticleFeData {
  image_list?: Array<{ url_list?: string[], url?: string }>
}

interface ArticleContent {
  head_poster_list?: { url_list?: string[] }
}

export const parseJsonSafely = <T = Record<string, unknown>>(
  text: string | undefined,
  fallback: T = {} as T
): T => {
  try {
    return JSON.parse(text || '{}') as T
  } catch {
    return fallback
  }
}

export const isDouyinArticle = (aweme: DouyinAweme | undefined): boolean =>
  aweme?.aweme_type === 163 || Boolean(aweme?.article_info)

// aweme_type：0/4/55/61 是视频（4 为剧集合集，61 见上游 #371），68 图集，163 文章
export const isDouyinVideo = (aweme: DouyinAweme | undefined): boolean => !isDouyinArticle(aweme) && (
  aweme?.aweme_type === 0 ||
  aweme?.aweme_type === 4 ||
  aweme?.aweme_type === 55 ||
  aweme?.aweme_type === 61 ||
  (Boolean(aweme?.video) && !((aweme?.images?.length ?? 0) > 0))
)

export const isDouyinImage = (aweme: DouyinAweme | undefined): boolean =>
  !isDouyinArticle(aweme) && !isDouyinVideo(aweme) && (aweme?.images?.length ?? 0) > 0

const isHeicOrHeifUrl = (url: string): boolean => {
  let decoded = url
  try {
    decoded = decodeURIComponent(url)
  } catch {
    decoded = url
  }
  if (/^data:image\/hei[cf](?:;|,)/i.test(decoded)) return true
  try {
    const parsed = new URL(decoded, 'https://douyin-image.invalid')
    if (/\.hei[cf]$/i.test(parsed.pathname)) return true
    for (const [key, value] of parsed.searchParams) {
      if (/^(?:fmt|format|image[_-]?format|file[_-]?format|type|image[_-]?type|mime(?:[_-]?type)?|content[_-]?type)$/i.test(key) &&
        /^hei[cf]$|^image\/(?:x-)?hei[cf](?:\s*;|$)|\.hei[cf]$/i.test(value.trim())) return true
    }
    return false
  } catch {
    return /\.hei[cf]$/i.test(decoded)
  }
}

export const getDouyinArticleCoverUrl = (aweme: DouyinAweme | undefined): string => {
  for (const text of [aweme?.article_info?.fe_data, aweme?.article_info?.article_content]) {
    const data = parseJsonSafely<unknown>(text)
    if (!isRecord(data) || !isRecord(data.head_poster_list)) continue
    const urls = data.head_poster_list.url_list
    if (!Array.isArray(urls)) continue
    for (const url of urls) {
      if (typeof url === 'string' && url.trim() && !isHeicOrHeifUrl(url)) return url
    }
  }
  return ''
}

/**
 * 抖音图床低分辨率处理模板（如 `~tplv-dy-360p.jpeg`），命中说明该封面 URL 被 CDN 降质。
 * 详情接口没有 animated_cover，取封面会落到 cover_original_scale，而它的 url_list[0]
 * 常是这类降质模板；签名绑定在路径上，改 URL 无法还原原图，只能换一个没被降质的候选。
 */
const LOW_RES_COVER_PATTERN = /~tplv-[^/?]*(?:270p|360p|480p|540p)/i

export const getDouyinWorkCoverUrl = (aweme: DouyinAweme | undefined): string => {
  if (isDouyinVideo(aweme)) {
    // 旧实现直接取第一个字段的 url_list[0]，命中 cover_original_scale 的降质模板时就把糊图当封面。
    const candidates = [
      aweme?.video?.animated_cover,
      aweme?.video?.dynamic_cover,
      aweme?.video?.cover_original_scale,
      aweme?.video?.cover,
      aweme?.video?.origin_cover
    ].flatMap(field => field?.url_list ?? [])
    return candidates.find(url => !LOW_RES_COVER_PATTERN.test(url)) ?? candidates[0] ?? ''
  }

  if (isDouyinImage(aweme)) {
    return aweme?.images?.[0]?.url_list?.[2] ||
      aweme?.images?.[0]?.url_list?.[1] ||
      aweme?.images?.[0]?.url_list?.[0] ||
      ''
  }

  if (isDouyinArticle(aweme)) {
    const feData = parseJsonSafely<ArticleFeData>(aweme?.article_info?.fe_data)
    const content = parseJsonSafely<ArticleContent>(aweme?.article_info?.article_content)
    return feData?.image_list?.[0]?.url_list?.[0] ||
      feData?.image_list?.[0]?.url ||
      content?.head_poster_list?.url_list?.[0] ||
      aweme?.video?.cover?.url_list?.[0] ||
      ''
  }

  return ''
}

/** 图集里的单张实况图，取视频地址时读到的字段 */
export interface DouyinLiveImageVideo {
  play_addr_h264?: { uri?: string, url_list?: string[] }
  play_addr?: { uri?: string, url_list?: string[] }
}

/**
 * 取实况图的视频地址。
 *
 * 优先 `url_list` 的签名直链，实测理由有三条（都拿真实作品量过）：
 *
 * 1. **自己拼 `aweme.snssdk.com` 会在这条路上冷握手 5.7 秒**，直链是 0.3 秒。
 *    本仓库下载带 `Connection: close`，每次都是全新握手，等于每张实况图都在 5.7 秒的
 *    窗口里赌一次不被 reset —— 线上表现就是一个五张图的作品五张全 `ECONNRESET`，
 *    全部退化成静态图。
 * 2. **`ratio=1080p` 会覆盖已选中的档位**，服务端按 ratio 重新给流，挑好的 4K 白挑。
 * 3. `snssdk` 的 302 会落到 `*.ctydoh.cn:20080` 这类随机字串域名，直链稳定落在
 *    `douyinvod.com`。
 *
 * `url_list` 恒有 3 条候选（同 `pickDouyinPlayUrl`），所以按下标往后退即可；
 * 只有旧数据或异常响应才会退到最后那步 `uri` 拼接。
 */
export const getDouyinLiveVideoUrl = (imageItem: { video?: DouyinLiveImageVideo } | undefined): string => {
  const addrs = [imageItem?.video?.play_addr_h264, imageItem?.video?.play_addr]
  const direct = addrs.flatMap(addr => addr?.url_list ?? []).find(Boolean)
  if (direct) return direct
  // 兜底：接口没给 url_list 时才自己拼，代价见上面第 1、2 条。
  const uri = addrs.find(addr => addr?.uri)?.uri
  return uri ? `https://aweme.snssdk.com/aweme/v1/play/?video_id=${uri}&ratio=1080p&line=0` : ''
}

/**
 * 文章配图 → `douyin/article-work` 契约的 `images`。
 *
 * `fe_data.image_list` 是从 JSON 字符串里解出来的 `unknown[]`，而契约那四个 URL 字段都是必填。
 * 模板拿 `markdown_url` 当键，把正文 markdown 里的图换成 `ai_high_image_url` 这些高清版，
 * 所以缺了 `markdown_url` 的项换不了图，直接丢掉。
 */
export const normalizeArticleImages = (imageList: unknown[] | undefined) => {
  const pick = (record: Record<string, unknown>, key: string): string =>
    typeof record[key] === 'string' ? record[key] as string : ''
  return (Array.isArray(imageList) ? imageList : [])
    .filter(isRecord)
    .map(record => ({
      ai_high_image_url: pick(record, 'ai_high_image_url'),
      high_image_url: pick(record, 'high_image_url'),
      markdown_url: pick(record, 'markdown_url'),
      origin_image_url: pick(record, 'origin_image_url')
    }))
    .filter(image => image.markdown_url)
}
