import type { VideoQuality } from '@/types/config'

import { at } from '@/module/utils/primitives/record'
import { parseJsonSafely } from '@/module/platform/douyin/work-type'
import { kkkLogger } from '@/module/utils/primitives/logger'

/**
 * 抖音清晰度档位，从高到低。
 *
 * 是 `Config.douyin.videoQuality` 取值域的**超集**：既不含 `adapt`（那是模式而不是档位），
 * 又多一个 `480p`。抖音确实会给出整个作品只有 480p 的情况（实测样本「到洪崖洞了」两条
 * `bit_rate` 的 `definition` 全是 `480p`），所以**识别域**必须认得 480p —— 认不出会让
 * 整个作品一条档位都分不出来，直接掉进「取体积最小那条」的兜底分支，把更差的源发出去。
 *
 * **配置域**不开放选 480p：`VideoQuality` 是抖音和小红书共用的类型，而
 * `xiaohongshu.ts` 的 `qualityPriority` 不认识 480p，放进去会让那边 `indexOf` 拿到 -1。
 * 用户配 `540p` 遇到纯 480p 作品时，靠 `buildFallbackOrder` 向下回落照样能拿到 480p。
 */
export type DouyinQualityLevel = '4k' | '2k' | '1080p' | '720p' | '540p' | '480p'

/** 档位优先级，从高到低。480p 垫在最低档（480 < 540），是回落链的终点。 */
const QUALITY_PRIORITY: DouyinQualityLevel[] = ['4k', '2k', '1080p', '720p', '540p', '480p']

/**
 * 档位 → 卡片上展示的标签，沿用抖音 Web 端播放器的说法。
 *
 * 比 `QUALITY_PRIORITY` 多担一层责任：这里是给人看的，所以 480p 也要有词条 ——
 * 识别域认得 480p 却没有标签，纯 480p 作品的卡片会印出空清晰度。
 */
const QUALITY_LABEL: Record<DouyinQualityLevel, string> = {
  '4k': '超清4K',
  '2k': '超清2K',
  '1080p': '高清1080P',
  '720p': '高清720P',
  '540p': '标清540P',
  '480p': '标清480P'
}

/**
 * `video_extra.definition` → 内部档位名。
 *
 * 抖音把 2K 记作 `1440p`，而配置项 `videoQuality` 用的是 `2k`，这张表是两套词表唯一的翻译点，
 * 配置域不需要跟着上游改。
 */
const DEFINITION_TO_LEVEL: Record<string, DouyinQualityLevel> = {
  '4k': '4k',
  '2k': '2k',
  '1440p': '2k',
  '1080p': '1080p',
  '720p': '720p',
  '540p': '540p',
  '480p': '480p'
}

/** `bit_rate[]` 里挑源用得到的字段，只声明真正读的那几个 */
export interface DouyinBitRateItem {
  format?: string
  gear_name?: string
  is_bytevc1?: number
  v_gear_id?: string
  /** 位深，HDR 档为 `'10'` */
  HDR_bit?: string
  HDR_type?: string
  video_extra?: string
  play_addr: {
    data_size: number
    /** 该档位的实际宽高，卡片上的「分辨率」印的就是这两个数 */
    width?: number
    height?: number
    uri?: string
    url_key?: string
    url_list?: string[]
  }
}

/** 拼播放地址用得到的 `play_addr` 字段 */
export interface DouyinPlayAddrLike {
  uri?: string
  url_key?: string
  url_list?: string[]
}

/** `pickDouyinVideoSource` 读取的视频对象最小契约 */
export interface DouyinVideoLike<T extends DouyinBitRateItem = DouyinBitRateItem> {
  bit_rate?: T[]
  play_addr_h264?: DouyinPlayAddrLike
  play_addr_265?: DouyinPlayAddrLike
}

/** 判断 URL 或 `url_key` 是否包含 ByteVC2 标识（不区分大小写） */
export const isByteVc2Url = (url: string | undefined): boolean => {
  if (!url) return false
  const lower = url.toLowerCase()
  return lower.includes('bytevc2') || lower.includes('bvc2')
}

/** 判断 `bit_rate` 档位是否为 ByteVC2 编码 */
export const isByteVc2Item = (item: DouyinBitRateItem | undefined | null): boolean => {
  if (!item) return false
  if (typeof item.is_bytevc1 === 'number' && item.is_bytevc1 > 1) return true
  if (isByteVc2Url(item.play_addr?.url_key)) return true
  if (item.v_gear_id && /bvc2/i.test(item.v_gear_id)) return true
  const extra = parseJsonSafely<{ v_gear_id?: unknown }>(item.video_extra)
  if (typeof extra?.v_gear_id === 'string' && /bvc2/i.test(extra.v_gear_id)) return true
  return false
}

const isByteVc1Item = (item: DouyinBitRateItem | undefined | null): boolean =>
  item?.is_bytevc1 === 1

const isByteVc2Address = (
  addr: DouyinPlayAddrLike | undefined | null,
  byteVc2Videos: readonly DouyinBitRateItem[]
): boolean => {
  if (!addr) return false
  if (isByteVc2Url(addr.url_key)) return true
  if (addr.url_list?.some(url => isByteVc2Url(url))) return true
  return byteVc2Videos.some(source =>
    addr.url_list?.some(url => source.play_addr?.url_list?.includes(url))
  )
}

/**
 * 拼一条 `aweme.snssdk.com` 的播放地址，作为签名直链之外的**兜底**。
 *
 * 只在 `url_list` 为空、或者里面每一条都下载失败时才该被用到，
 * 绝不能顶掉 `url_list[0]`：那条是带签名的 CDN 直链，
 * `pickDouyinPlayUrl` 的注释里记了为什么它必须排在最前。
 *
 * **这条地址永远排在候选清单的最末尾。** 它不是「更差的画质」，而是更慢：
 * 实测这个域名的冷启动握手要多花 ~5.7s（同一作品、同一网络下与签名直链对比），
 * 因为它要先做一次抖音侧的负载均衡再 302 到真正的 CDN。
 * 谁想把它挪前面「省一次 url_list 解析」，先把那 5.7s 补回来。
 *
 * query 用 `URLSearchParams` 拼而不是手拼：上游那份写的是 `?video_id=${uri}&&file_id=${fileId}`，
 * 两个 `&` 会在 query 里夹出一个空参数；交给它之后分隔符和转义都不用操心，
 * `uri` 里出现特殊字符也不会拼坏。
 * @param playAddr - `bit_rate[]` 项或 `images[].video.play_addr_h264` 的 play_addr 对象
 * @returns 完整播放地址；`uri` 缺失时返回空串，由调用方决定怎么兜
 */
export const buildDouyinPlayUrl = (playAddr?: DouyinPlayAddrLike | null): string => {
  const uri = playAddr?.uri
  if (!uri) return ''

  const params = new URLSearchParams({ video_id: uri })
  // url_list[2] 是 www.douyin.com 的包装地址，`file_id` 只在它的 query 里，抖音靠这个参数把请求路由到与签名直链同一份文件；取不到就只带 video_id，那样也能播，只是可能落到另一路转码结果
  const fileId = extractFileId(playAddr?.url_list)
  if (fileId) params.set('file_id', fileId)

  return `https://aweme.snssdk.com/aweme/v1/play/?${params.toString()}`
}

/**
 * 一路 `play_addr` 的完整候选清单：全部签名直链在前，`snssdk` 兜底垫在最后。
 *
 * 解析与推送两条链路都要把这份清单交给下载层 —— 只给一条地址的话，节点 403 或限速时
 * 换无可换，几次重试全打在同一个坏节点上，与重试预算一起白费。
 * @param playAddr - `bit_rate[]` 项或 `play_addr_h264` 的 play_addr 对象
 * @returns 候选地址；一条都取不到时返回空数组
 */
export const collectDouyinVideoCandidates = (playAddr?: DouyinPlayAddrLike | null): string[] =>
  [...(playAddr?.url_list ?? []).filter(Boolean), buildDouyinPlayUrl(playAddr)].filter(Boolean)

/**
 * 从包装地址的 query 里取 `file_id`。
 *
 * 不写死下标 2：实测 `url_list` 的长度在 2~3 之间浮动，写死会在只有两条时漏掉。
 * @param urlList - `play_addr.url_list`
 * @returns file_id，取不到时 undefined
 */
const extractFileId = (urlList?: string[]): string | undefined => {
  for (const url of urlList ?? []) {
    try {
      const fileId = new URL(url).searchParams.get('file_id')
      if (fileId) return fileId
    } catch {
      // 不是合法 URL 就跳过，拼不出 file_id 不是致命错误
    }
  }
  return undefined
}

export interface DouyinVideoPickOptions {
  /** 画质偏好，`adapt` 为按体积上限自动挑最高档 */
  videoQuality?: VideoQuality
  /** `adapt` 模式的体积上限（MB） */
  maxAutoVideoSize?: number
  /** 硬体积上限（MB），固定档位模式也受它约束 */
  filelimit?: number
}

/**
 * 判定单条视频源的清晰度档位。
 *
 * `video_extra.definition` 是主判据：十一个作品 120 条 mp4 档实测 100% 有值、100% 与 ffprobe
 * 吻合。不能拿 `play_addr.width × height` 反推 —— 抖音允许非标准比例，实测见过 `1900×3378`
 * 的最高档，按像素匹配落不到任何标准档，而 `definition` 直接给 `4k`。
 * @param video - 视频源对象
 * @returns 档位名，认不出时返回 undefined
 */
export const getDouyinQualityLevel = (video: DouyinBitRateItem): DouyinQualityLevel | undefined => {
  const definition = parseJsonSafely<{ definition?: string }>(video.video_extra).definition
  const level = definition ? DEFINITION_TO_LEVEL[definition] : undefined
  return level ?? guessLevelFromGearName(video.gear_name ?? '')
}

/**
 * 从 `gear_name` 猜档位，只在 `video_extra.definition` 缺失时兜底。
 *
 * 实测中 `definition` 一次都没缺过，所以这条路没被走过 —— 但兜底存在的意义就是应对字段消失。
 * 认不出来返回 undefined 交给调用方，不默认落到 540p 污染分档。
 * @param gearName - 视频源的 gear_name
 * @returns 档位名，认不出时返回 undefined
 */
const guessLevelFromGearName = (gearName: string): DouyinQualityLevel | undefined => {
  // `_4_` 的语义是「该作品的最高档」。上游写的 `includes('lowest_4')` 会漏掉 `ame_bvc1_vip_direct_vs_r1_adapt_lower_4_1`（实测样本里它恰好是码率最高的那条 4K），漏判等于把最高清的源丢掉；`(?:^|_)4_` 不会误吃 `1440`：那两个 `4` 前面是 `1` 和 `4`
  if (/(?:^|_)4_\d+$/.test(gearName)) return '4k'
  if (gearName.includes('1440')) return '2k'
  if (gearName.includes('1080')) return '1080p'
  if (gearName.includes('720')) return '720p'
  if (gearName.includes('540')) return '540p'
  // 480 排在 540 之后，跟着档位从高到低的顺序写；实测样本里 `normal_480_0` 与 `comet_bvc1_r3_adapt_lowest_480_1` 走的都是 definition 主判据，这条只在 video_extra 消失时兜底
  if (gearName.includes('480')) return '480p'
  return undefined
}

/**
 * 把选中的源格式化成卡片上展示的清晰度标签。
 *
 * 传入的必须是 {@link douyinProcessVideos} 选中的那一路源 —— 卡片写的清晰度要和实际下载的
 * 那一路一致，否则会出现「卡片写 4K、实际下载 720p」的错位。
 * @param video - 选中的视频源
 * @returns 形如 `超清4K`；档位认不出时返回空串，交给调用方决定要不要展示
 */
export const formatDouyinQualityLabel = (video: DouyinBitRateItem | undefined | null): string => {
  if (!video) return ''
  const level = getDouyinQualityLevel(video)
  return level ? QUALITY_LABEL[level] : ''
}

/**
 * 卡片上「分辨率」那一栏要的三个字段。
 *
 * 宽高取自 `play_addr`（**选中那一路的**，不是顶层 `video.play_addr`）：抖音每个档位的
 * `play_addr` 各带自己的宽高，顶层那份是默认档的，拿它会和卡片写的档位名对不上。
 */
export interface DouyinResolutionInfo {
  height: number
  width: number
  name: string
}

/**
 * 把选中的源整理成卡片上的分辨率信息。
 * @param video - {@link douyinProcessVideos} 选中的那一路源
 * @returns 三个字段齐了才返回对象；缺任何一个就返回 undefined，让卡片整块不渲染
 */
export const buildDouyinResolutionInfo = (
  video: DouyinBitRateItem | undefined | null
): DouyinResolutionInfo | undefined => {
  const { width, height } = video?.play_addr ?? {}
  // 宽高缺一个就整块不给：卡片第二行印的是「width × height px」，少一半会印成「1080 × undefined px」，比不印更难看
  if (!width || !height) return undefined
  // 档位认不出时同样整块不给：第一行是档位名、第二行才是像素，只留像素会印出一行空标签顶在上面，比不印更像渲染坏了
  const name = formatDouyinQualityLabel(video)
  if (!name) return undefined
  return { width, height, name }
}

/**
 * 这条源本身是不是 HDR。
 *
 * 判据是逐条的，不是整个作品的：真 HDR 作品里 HDR 档与一条同分辨率的 SDR 档成对出现
 * （同 `quality_type`，只差 profile 和 pix_fmt），所以不能用顶层 `is_source_HDR`，
 * 那会把 SDR 孪生也标成 HDR。
 *
 * 只有卡片用它 —— 挑源不再排除 HDR，所以选中的源是不是 HDR 由体积和档位决定，
 * 卡片必须照着**选中那一路**标，不能标作品有没有 HDR 档。
 * @param video - 视频源对象
 * @returns 是否为 HDR 源
 */
export const isDouyinHdrStream = (video: DouyinBitRateItem): boolean => {
  if (/hdr/i.test(video.gear_name ?? '')) return true
  if (video.HDR_type && video.HDR_type !== '0') return true
  return Number(video.HDR_bit) > 8
}

/**
 * 同档位内的取源顺序：体积从大到小（同分辨率下体积大 = 码率高）。
 * @param a - 视频源 A
 * @param b - 视频源 B
 * @returns 排序比较值
 */
const bySizeDesc = (a: DouyinBitRateItem, b: DouyinBitRateItem): number =>
  b.play_addr.data_size - a.play_addr.data_size

/**
 * @param videos - 视频源数组
 * @returns 档位 → 该档位下的视频源
 */
const groupByQualityLevel = <T extends DouyinBitRateItem>(videos: T[]): Map<DouyinQualityLevel, T[]> => {
  const grouped = new Map<DouyinQualityLevel, T[]>()
  for (const video of videos) {
    const level = getDouyinQualityLevel(video)
    if (!level) {
      kkkLogger.debug(`[douyin] 认不出清晰度档位，跳过该源：gear_name=${video.gear_name}`)
      continue
    }
    const bucket = grouped.get(level)
    if (bucket) bucket.push(video)
    else grouped.set(level, [video])
  }
  grouped.forEach(bucket => bucket.sort(bySizeDesc))
  return grouped
}

/**
 * 固定档位模式下的回落顺序：先往低档找，再往高档找。
 * @param target - 目标档位
 * @returns 从目标档位开始的完整尝试顺序
 */
const buildFallbackOrder = (target: DouyinQualityLevel): DouyinQualityLevel[] => {
  const index = QUALITY_PRIORITY.indexOf(target)
  if (index < 0) return QUALITY_PRIORITY
  return [...QUALITY_PRIORITY.slice(index), ...QUALITY_PRIORITY.slice(0, index).reverse()]
}

/**
 * 从 `bit_rate` 里挑出唯一一路可下载的源。
 *
 * **档位是第一排序键、体积是第二。** 只按体积降序取「不超上限的最大那条」会跨档选错：
 * H.265 的高分辨率条目常比 H.264 的低分辨率条目更小，实测样本里 500MB 预算下 4K 只要
 * 491.9MB，却会被 497.6MB 的 2K 抢走。小红书那条路径（`xiaohongshu.ts` 的
 * `selectVideoStream`）同样是这么排的。
 *
 * HDR 档不排除：QQ 认得 HDR，不会把 HLG 片源渲染成偏灰发白。它的体积恒为该作品的全局最大
 * （四个真 HDR 样本 4/4），所以在自己档位里排第一，装得下就会被选中；装不下则顺着同档的
 * SDR 孪生往下走，不用降档。
 * @param videos - `aweme_detail.video.bit_rate` 数组
 * @param options - 挑源参数
 * @returns 选中的视频源
 * @throws 一条源都没有时抛，交给调用方回退顶层 `play_addr_h264`
 */
export const douyinProcessVideos = <T extends DouyinBitRateItem>(
  videos: T[],
  options: DouyinVideoPickOptions = {}
): T => {
  const supportedVideos = videos.filter(video => !isByteVc2Item(video))
  // dash 是 App 端流媒体专用，下载和 Web 播放都只认 mp4
  const mp4Candidates = supportedVideos.filter(video => video.format !== 'dash')
  if (mp4Candidates.length === 0) {
    // 只剩 dash（或压根没给源）时没得挑，回退第一条非 ByteVC2 源让调用方自己判；空数组不能走 reduce
    const fallback = supportedVideos.find(video => !isByteVc1Item(video)) ?? supportedVideos[0]
    if (!fallback) throw new Error('接口没有返回任何视频源')
    return fallback
  }

  // 优先筛选 H.264 源，仅当不存在可用 H.264 源时才落到 ByteVC1 集合
  const h264Candidates = mp4Candidates.filter(video => !isByteVc1Item(video))
  const candidates = h264Candidates.length > 0 ? h264Candidates : mp4Candidates

  const quality = options.videoQuality || 'adapt'
  const filelimit = options.filelimit
  // 两个上限同时生效、谁更严谁说话（`filelimit` 是上传通道的硬闸门，超了 `Base.ts` 直接 `return false` 并回「已取消上传」；`maxAutoVideoSize` 只是画质偏好，按设计仅 adapt 生效）：写成 `maxAutoVideoSize || filelimit` 会在用户把前者（能填到 9999）调得比后者（最低 5）大时选中一条注定被上传环节拒掉的流，而同一作品里更小的档本来发得出去。0 / undefined 都表示这一路不设限，filter 滤掉后再取 min，两个都没给就是 Infinity
  const limits = quality === 'adapt'
    ? [options.maxAutoVideoSize, filelimit]
    : [filelimit]
  const effective = limits.filter((value): value is number => typeof value === 'number' && value > 0)
  const sizeLimitBytes = effective.length > 0 ? Math.min(...effective) * 1024 * 1024 : Infinity

  const grouped = groupByQualityLevel(candidates)
  const order = quality === 'adapt' ? QUALITY_PRIORITY : buildFallbackOrder(quality as DouyinQualityLevel)

  for (const level of order) {
    // 组内已按体积降序，第一条不超限的就是该档位里码率最高的可用源
    const picked = grouped.get(level)?.find(video => video.play_addr.data_size <= sizeLimitBytes)
    if (picked) {
      kkkLogger.debug(`[douyin] 选中 ${level}，体积 ${(picked.play_addr.data_size / (1024 * 1024)).toFixed(2)}MB`)
      return picked
    }
  }

  // 没有任何档塞得进上限（或所有源的档位都认不出），退回体积最小的那条，至少让它有机会发出去
  const smallest = candidates.reduce((min, video) => video.play_addr.data_size < min.play_addr.data_size ? video : min)
  kkkLogger.debug(`[douyin] 无档位满足体积上限，退回最小源 ${(smallest.play_addr.data_size / (1024 * 1024)).toFixed(2)}MB`)
  return smallest
}
/** 优先 url_list[0] 的签名直链：[2] 是 aweme/v1/play 包装地址，302 可能落到返回非 MP4 字节的坏 CDN */
export const pickDouyinPlayUrl = (playAddr?: { url_list?: string[] }): string =>
  playAddr?.url_list?.[0] || playAddr?.url_list?.[1] || playAddr?.url_list?.[2] || ''

/** 自动画质关掉、或自动挑选没选出东西时，按什么顺序回退取下载地址 */
export type DouyinVideoFallbackAddr = 'firstBitRate' | 'h264'

export interface DouyinVideoSourceOptions extends DouyinVideoPickOptions {
  /** 关掉时整条不进自动挑选，直接走 `fallbackOrder` */
  autoResolution?: boolean
  /**
   * `bit_rate` 为空列表时跳过自动挑选。
   *
   * 解析侧传 `true`：空列表时 `douyinProcessVideos` 会抛，而它还能退回顶层 `play_addr_h264`。
   * 推送侧传 `false`：那边是**故意**让日志行与挑选一起抛出去的（见调用点注释），不能替它加守卫。
   */
  skipAutoWhenEmptyBitRate?: boolean
  /** 自动挑选真正开跑前打的那行 debug；两条链路的文案缩进不同，所以留给调用方给字面量 */
  describeSources?: (bitRateCount: number) => string
  /** 自动挑选没结果时的回退取址顺序，逐个取第一个非空 */
  fallbackOrder: readonly DouyinVideoFallbackAddr[]
}

export interface DouyinVideoSourceResult<T extends DouyinBitRateItem> {
  /** 下载用的地址，一条都取不到时是空串 */
  url: string
  /** 自动挑选选中的那一路；没进自动挑选时是 `undefined` */
  selected?: T
  /** `url` 取自哪个 play_addr：候选清单必须从它生成，拿别的 play_addr 凑会让主地址与备胎指向不同转码结果 */
  playAddr?: DouyinPlayAddrLike
  /** 选中或回退的源是否为 ByteVC1（H.265） */
  isByteVc1: boolean
}

/**
 * 解析与推送两条链路共用的视频源挑选：按配置决定进不进自动画质，再取下载地址。
 *
 * 两边的差异全部参数化（空列表守卫、回退取址顺序、debug 文案、画质配置键），
 * 行为与合并前逐字一致。**选中那一路回写 `video.bit_rate` 只有解析侧要做**，
 * 那是调用点的副作用，不下沉进来。
 * @param video - `aweme_detail.video`，读 `bit_rate`、`play_addr_h264` 与 `play_addr_265`
 * @param options - 两条链路的差异都在这里
 * @returns 下载地址、它来自的 play_addr、自动挑选选中的视频源以及是否为 ByteVC1
 * @throws 自动挑选内部抛出的错误原样向上抛，由调用方的 try/catch 接住
 */
export const pickDouyinVideoSource = <T extends DouyinBitRateItem> (
  video: DouyinVideoLike<T>,
  options: DouyinVideoSourceOptions
): DouyinVideoSourceResult<T> => {
  const rawBitRates = video.bit_rate ?? []
  const byteVc2Videos = rawBitRates.filter(isByteVc2Item)
  const usableBitRates = rawBitRates.filter(item => !isByteVc2Item(item))
  const skipAuto = usableBitRates.length === 0 && (options.skipAutoWhenEmptyBitRate === true || byteVc2Videos.length > 0)
  if (options.autoResolution && !skipAuto) {
    if (options.describeSources) kkkLogger.debug(options.describeSources(usableBitRates.length))
    const picked = douyinProcessVideos(usableBitRates, {
      videoQuality: options.videoQuality,
      maxAutoVideoSize: options.maxAutoVideoSize,
      filelimit: options.filelimit
    })
    return {
      url: pickDouyinPlayUrl(picked.play_addr),
      selected: picked,
      playAddr: picked.play_addr,
      isByteVc1: isByteVc1Item(picked)
    }
  }
  for (const addr of options.fallbackOrder) {
    if (addr === 'firstBitRate') {
      const first = usableBitRates.find(item => !isByteVc1Item(item)) ?? at(usableBitRates)
      if (!first || isByteVc2Address(first.play_addr, byteVc2Videos)) continue
      const url = pickDouyinPlayUrl(first.play_addr)
      if (url) return { url, playAddr: first.play_addr, isByteVc1: isByteVc1Item(first) }
      continue
    }
    if (!isByteVc2Address(video.play_addr_h264, byteVc2Videos)) {
      const h264Url = pickDouyinPlayUrl(video.play_addr_h264)
      if (h264Url) return { url: h264Url, playAddr: video.play_addr_h264, isByteVc1: false }
    }
    if (!isByteVc2Address(video.play_addr_265, byteVc2Videos)) {
      const h265Url = pickDouyinPlayUrl(video.play_addr_265)
      if (h265Url) return { url: h265Url, playAddr: video.play_addr_265, isByteVc1: true }
    }
  }
  return { url: '', isByteVc1: false }
}
