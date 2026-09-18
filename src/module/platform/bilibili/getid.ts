import { baseHeaders, Networks } from '@/module/utils/index'
import { bilibiliFetcher, buildAmagiRequestConfig } from '@/module/utils/amagiClient'
import Config from '@/module/utils/Config'
import { kkkLogger } from '@/module/utils/logger'

/** B站数据类型 */
export type BilibiliDataType =
  | 'one_video'
  | 'nock_video'
  | 'video_playurl'
  | 'work_comments'
  | 'bangumi_video_info'
  | 'bangumi_video_playurl'
  | 'user_dynamic'
  | 'dynamic_info'
  | 'dynamic_card'
  | 'user_profile'
  | 'live_room_detail'
  | 'liveroom_def'
  | 'emoji_list'
  | 'new_login_qrcode'
  | 'check_qrcode'
  | 'login_basic_info'
  | 'undefined'

/** B站链接解析结果 */
export interface BilibiliIdData {
  type: BilibiliDataType
  /** 集数（可选） */
  Episode?: string
  bvid?: string
  /** 分P页码 */
  p?: number
  /** 活动页视频的 bvid */
  id?: string
  /** realid 是否为 epid */
  isEpid?: boolean
  realid?: string
  dynamic_id?: string
  room_id?: string
}

/** av 号转 BV 号的返回结构，仅声明本文件读取的字段 */
interface ConvertAvToBvResult {
  data: {
    data: {
      bvid: string
    }
  }
}

/** getid 的可注入依赖，仅供测试替换真实 amagi。`typeMode` 必须是字面量：amagi 严格重载按 `typeMode: 'strict'` 挑返回类型，宽化成 string 两个重载都匹配不上 */
export interface BilibiliIdDependencies {
  convertAvToBv: (options: { avid: number, typeMode: 'strict' }) => Promise<ConvertAvToBvResult>
}

let defaultDependencies: BilibiliIdDependencies | undefined

const getDefaultDependencies = (): BilibiliIdDependencies => {
  defaultDependencies ??= {
    convertAvToBv: async (options) =>
      await bilibiliFetcher.convertAvToBv(options, Config.cookies.bilibili, buildAmagiRequestConfig()) as ConvertAvToBvResult
  }
  return defaultDependencies
}

/** 链接模式匹配表项：[类型名称, 匹配函数, 提取函数] */
type UrlPattern = [string, (url: string) => boolean, (url: string) => BilibiliIdData | Promise<BilibiliIdData>]

/** 补全缺失的协议头：`src/apps/tools.ts` 的提取正则把 `https?://` 写成可选，裸域名会原样传进来，不补的话 `getLongLink()` 白跑三次重试、`new URL()` 再抛 Invalid URL */
const ensureAbsoluteUrl = (link: string): string => {
  if (!link) return link
  return /^[a-z][a-z\d+.-]*:\/\//i.test(link) ? link : `https://${link.replace(/^\/+/, '')}`
}

/** `new URL()` 失败时返回 undefined：匹配函数里裸调抛异常会中断整张模式表，后面的直播间等类型再也匹配不到，而长链接来自网络、不保证合法 */
const parseUrlSafely = (link: string): URL | undefined => {
  try {
    return new URL(link)
  } catch {
    return undefined
  }
}

/**
 * 从直播间链接里取房间号。房间号不一定紧跟域名：手机端 / QQ 分享是 `live.bilibili.com/h5/<房间号>`，网页版还有 `/blanc/<房间号>`。
 * 不走 `new URL()` 取 pathname：`getLongLink()` 请求失败时原样回显入参，长链接可能连协议头都没有。
 */
const extractLiveRoomId = (link: string): string | undefined =>
  /live\.bilibili\.com(?:\/[^/?#]*)*?\/(\d+)(?:[/?#]|$)/.exec(link)?.[1]

/**
 * 解析 B站 分享链接，返回作品 ID 对象；`dependencies` 缺省用统一 B站 API wrapper
 * @param url 分享链接
 * @param log 是否记录日志
 * @param dependencies 可注入的 av 号转换实现，缺省使用统一 B站 API wrapper
 */
export const getBilibiliID = async (
  url: string,
  log = true,
  dependencies: BilibiliIdDependencies = getDefaultDependencies()
): Promise<BilibiliIdData> => {
  let result: BilibiliIdData = { type: 'undefined' }
  let longLink = ''
  const absoluteUrl = ensureAbsoluteUrl(url)
  try {
    longLink = await new Networks({
      url: absoluteUrl,
      headers: baseHeaders
    }).getLongLink()

    if (!longLink || longLink === '') {
      kkkLogger.error('获取B站长链接失败，请稍后再试')
      return { type: 'undefined' }
    }

    // 长链接和入参一样说明 getLongLink() 没跟出重定向，用 fetch 再试一次；
    // 比较对象必须是补过协议的 absoluteUrl，拿原始 url 比时裸域名输入永远不相等，这条兜底会被无声跳过
    if (longLink === absoluteUrl) {
      const response = await fetch(longLink, { redirect: 'follow' })
      if (response.url && response.url !== absoluteUrl) longLink = response.url
    }

    const urlPatterns: UrlPattern[] = [
      // 视频链接
      [
        'video',
        (url) => /video[/-]([A-Za-z0-9]+)\/?/.test(url) && !url.includes('video-quick'),
        async (url) => {
          const bvideoMatch = /video[/-]([A-Za-z0-9]+)\/?|bvid=([A-Za-z0-9]+)/.exec(url)
          // bvid 来自正则、分P页码来自 URL 解析。解析不出来时只丢页码、仍然返回 bvid，
          // 比整条链接解析失败强
          const pParam = parseUrlSafely(url)?.searchParams.get('p') ?? /[?&]p=(\d+)/.exec(url)?.[1]
          const pValue = pParam ? parseInt(pParam, 10) : undefined
          let bvid = bvideoMatch ? bvideoMatch[1] || bvideoMatch[2] : undefined
          if (bvid && bvid.toLowerCase().startsWith('av')) {
            const avid = parseInt(bvid.replace(/^av/i, ''))
            const convertResult = await dependencies.convertAvToBv({ avid, typeMode: 'strict' })
            bvid = convertResult.data.data.bvid
          }
          return {
            type: 'one_video',
            bvid,
            ...(pValue !== undefined && { p: pValue })
          }
        }
      ],
      // 活动视频链接
      [
        'festival',
        (url) => /festival\/([A-Za-z0-9]+)/.test(url),
        (url) => {
          const festivalMatch = /festival\/([A-Za-z0-9]+)\?bvid=([A-Za-z0-9]+)/.exec(url)
          return {
            type: 'one_video',
            id: festivalMatch ? festivalMatch[2] : undefined
          }
        }
      ],
      // 番剧链接
      [
        'bangumi',
        (url) => /\/bangumi\/play\/(\w+)/.test(url) || /play\/(\S+?)\??/.test(url),
        (url) => {
          const isBangumiPlayFormat = /\/bangumi\/play\/(\w+)/.test(url)
          let id = ''
          let realid = ''
          let isEpid = false

          const playMatch = /(?:\/bangumi)?\/play\/(\w+)/.exec(url)
          id = playMatch?.[1] ?? ''

          if (id) {
            if (id.startsWith('ss')) {
              realid = isBangumiPlayFormat ? id : 'season_id'
            } else if (id.startsWith('ep')) {
              realid = isBangumiPlayFormat ? id : 'ep_id'
              isEpid = true
            }
          }

          return {
            type: 'bangumi_video_info',
            isEpid,
            realid
          }
        }
      ],
      // 动态链接
      [
        'dynamic',
        (url) => {
          const parsedUrl = parseUrlSafely(url)
          const hostname = parsedUrl?.hostname ?? ''
          const pathname = parsedUrl?.pathname ?? ''
          return (
            /^https:\/\/(?:t|www)\.bilibili\.com\/(?:opus\/)?(\d+)/.test(url) ||
            (hostname === 't.bilibili.com' && /^\/\d+/.test(pathname)) ||
            (hostname === 'www.bilibili.com' && /^\/opus\/\d+/.test(pathname))
          )
        },
        (url) => {
          const parsedUrl = parseUrlSafely(url)
          const hostname = parsedUrl?.hostname ?? ''
          const pathname = parsedUrl?.pathname ?? ''
          const match = /^https:\/\/(?:t|www)\.bilibili\.com\/(?:opus\/)?(\d+)/.exec(url) ||
            (hostname === 't.bilibili.com' && pathname.match(/^\/(\d+)/)) ||
            (hostname === 'www.bilibili.com' && pathname.match(/^\/opus\/(\d+)/))

          return {
            type: 'dynamic_info',
            dynamic_id: match ? match?.[1] : undefined
          }
        }
      ],
      // 直播间链接
      [
        'live',
        (url) => url.includes('live.bilibili.com'),
        (url) => ({
          type: 'live_room_detail',
          room_id: extractLiveRoomId(url)
        })
      ]
    ]

    for (const [name, test, extract] of urlPatterns) {
      if (test(longLink)) {
        const extractResult = extract(longLink)
        result = extractResult instanceof Promise ? await extractResult : extractResult
        if (log) kkkLogger.info(`[B站链接] 类型: ${name}`, result)
        break
      }
    }
  } catch (error) {
    kkkLogger.error('[B站链接] 解析失败:', error)
  }
  if (result.type === 'undefined' && log) {
    kkkLogger.warn('[B站链接] 无法识别的链接:', longLink)
  }
  return result
}
