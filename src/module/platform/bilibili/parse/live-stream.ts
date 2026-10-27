import Config from '@/module/utils/config/Config'
import { at, isRecord } from '@/module/utils/primitives/record'
import { baseHeaders, Networks } from '@/module/utils/Network/index'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { bilibiliCdnHeaders } from '@/module/platform/bilibili/shared/cdn'

/**
 * B站直播拉流地址。自己打官方接口：amagi 6.x 没有直播 playurl 能力（`BilibiliMethodRoutes` 只有稿件/番剧的 stream，d.ts 里搜不到 `getRoomPlayInfo`）。
 * 不写重试：`Networks.getData()` 自带 429/403/SSL 重试与 3 次上限，再套一层会把退避时间乘起来。
 */

/** 直播流播放地址接口。`api.live.bilibili.com` 这一支不吃 wbi 签名，理由见 {@link fetchBilibiliLiveStream} */
const LIVE_PLAYURL_API = 'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo'

/** 画质编号 -> 中文名兜底表。正常用响应自带的 `g_qn_desc`，这张表只在它整个缺失时顶上，免得画质显示成裸数字 */
const QN_FALLBACK_NAMES: Record<number, string> = {
  30000: '杜比',
  20000: '4K',
  10000: '原画',
  400: '蓝光',
  250: '超清',
  150: '高清',
  80: '流畅'
}

/** {@link fetchBilibiliLiveStream} 的结果 */
export interface BilibiliLiveStreamPick {
  /** 拼好的可播地址（host + base_url + extra）；取不到时为空串 */
  url: string
  /** 选中的画质编号；取不到时为 0 */
  qn: number
  /** 画质中文名，优先用响应里的 `g_qn_desc`，查不到时回落成 `qn` 的字符串形式 */
  qualityName: string
  /** 实际命中的容器格式（`flv` / `fmp4` / `ts`），用于决定录制时的落盘后缀 */
  format: string
  /** 拉 CDN 流用的请求头，交给 `recordLiveStream` 原样带上（B站拉流缺 Referer 就是 403）；与取流接口那份只差 Cookie 置空 */
  headers: Record<string, string>
}

/** {@link listBilibiliLiveStreams} 结果里的一条：一个画质 × 一个协议一条 */
export interface BilibiliLiveStreamEntry {
  /** 画质编号 */
  qn: number
  /** 画质中文名 */
  qualityName: string
  /** 协议：`flv` 直连、`hls` 切片（m3u8） */
  protocol: 'flv' | 'hls'
  /** 实际命中的容器格式（`flv` / `fmp4` / `ts`） */
  format: string
  url: string
}

/** `stream[].protocol_name` -> 对外协议名（用户要的是播放器认的 FLV / M3U8）。表外的 protocol 一律不收 */
const PROTOCOL_NAMES: Record<string, 'flv' | 'hls'> = {
  http_stream: 'flv',
  http_hls: 'hls'
}

/** 遍历响应时收下的一条候选：一个 protocol × format × codec 的可播地址 */
interface PlayurlCombo {
  qn: number
  protocol: 'flv' | 'hls'
  format: string
  codec: string
  url: string
}

/** 拉 CDN 流（录制、预览）的请求头。B站的 CDN 校验 Referer，不带就是 403，Origin 一并给上更稳；Cookie 跟其它 B站资源请求一样发空串 */
const liveCdnHeaders = (roomId: number | string): Record<string, string> => ({
  ...(baseHeaders as Record<string, string>),
  Origin: 'https://live.bilibili.com',
  ...bilibiliCdnHeaders(`https://live.bilibili.com/${roomId}`)
})

/** 取流接口的请求头：在 CDN 那份上补回 ck，高码率档位对未登录用户会降级 */
const liveStreamHeaders = (roomId: number | string): Record<string, string> => ({
  ...liveCdnHeaders(roomId),
  Cookie: Config.cookies.bilibili
})

/** 从 `url_info` 项拼完整地址（`host` + `base_url` + `extra`）。`host` 或 `base_url` 缺一个就判失败：半截 URL 交给 ffmpeg 的报错长得像「ffmpeg 坏了」 */
const joinUrlInfo = (urlInfo: unknown, baseUrl: string): string => {
  if (!isRecord(urlInfo)) return ''
  const host = typeof urlInfo.host === 'string' ? urlInfo.host : ''
  const extra = typeof urlInfo.extra === 'string' ? urlInfo.extra : ''
  if (!host || !baseUrl) return ''
  return `${host}${baseUrl}${extra}`
}

/** 取 `g_qn_desc` 里的画质名；表缺失或没这一档时回落到本地表，再兜到数字本身 */
const readQualityName = (qnDesc: unknown, qn: number): string => {
  if (Array.isArray(qnDesc)) {
    for (const item of qnDesc) {
      if (!isRecord(item)) continue
      if (item.qn === qn && typeof item.desc === 'string' && item.desc) return item.desc
    }
  }
  return QN_FALLBACK_NAMES[qn] ?? String(qn)
}

/**
 * 拿一个可播的 B站直播流地址。响应层级 `data.playurl_info.playurl.stream[].format[].codec[].url_info[]` 每层都过 `isRecord`/`at`：任何一层缺失只返回空 `url`，不抛。
 * 不需要 wbi 签名（2026-08-31 真实房间实测 `code: 0`）；Cookie 仍带上，高码率档位对未登录用户会被降级。官方在 `qn` 不可用时自动降级并在响应里回报实际档位。
 * @param roomId 真实房间号（长号）。短号也能调通，但官方建议用长号
 * @param qn 期望画质，默认 10000（原画）。官方会在不可用时自动降级并在响应里回报实际档位
 * @returns 选中的地址、画质与拉 CDN 流用的请求头（不带 Cookie）；任何一层缺失都返回空 `url` 而不抛
 */
export const fetchBilibiliLiveStream = async (
  roomId: number | string,
  qn = 10000
): Promise<BilibiliLiveStreamPick> => {
  const response = await requestPlayurl(roomId, qn, liveStreamHeaders(roomId))
  return pickFromPlayurl(response, qn, liveCdnHeaders(roomId)).pick
}

/**
 * 打一次 `getRoomPlayInfo`。拆出来给 {@link listBilibiliLiveStreams} 复用，protocol/format/codec 组合只维护一份
 * @param roomId 房间号
 * @param qn 期望画质
 * @param headers `liveStreamHeaders` 造好的请求头
 * @returns 未解析的响应体
 */
const requestPlayurl = async (
  roomId: number | string,
  qn: number,
  headers: Record<string, string>
): Promise<unknown> => {
  const params = new URLSearchParams({
    room_id: String(roomId),
    // protocol 0=http-flv 1=http-hls，format 0=flv 1=ts 2=fmp4，codec 0=avc 1=hevc；全都多要一档，官方在某档不可用时是「不返回那一档」而不是报错
    protocol: '0,1',
    format: '0,1,2',
    codec: '0,1',
    qn: String(qn),
    platform: 'web',
    ptype: '8',
    dolby: '5',
    panorama: '1'
  })

  return await new Networks({
    url: `${LIVE_PLAYURL_API}?${params.toString()}`,
    headers
  }).getData<unknown>()
}

/**
 * 从一份 `getRoomPlayInfo` 响应里挑出可播地址，并顺带收集 `accept_qn`：官方一次只回被请求那一档，列清单只能按它逐个再问，放在同一次解析里不额外花请求。
 * @param requestedQn 入参画质，`current_qn` 缺失时的兜底
 * @param response 未解析的响应体
 * @param headers 拉 CDN 流用的请求头（`liveCdnHeaders` 造的），原样塞进结果
 * @returns 挑选结果与该房间可用的画质列表
 */
const pickFromPlayurl = (
  response: unknown,
  requestedQn: number,
  headers: Record<string, string>
): { pick: BilibiliLiveStreamPick, acceptQn: number[], combos: PlayurlCombo[] } => {
  const empty: BilibiliLiveStreamPick = {
    url: '',
    qn: 0,
    qualityName: '',
    format: '',
    headers
  }
  const qn = requestedQn
  const acceptQn: number[] = []
  const combos: PlayurlCombo[] = []

  if (!isRecord(response)) return { pick: empty, acceptQn, combos }
  const data = isRecord(response.data) ? response.data : undefined
  const playurlInfo = isRecord(data?.playurl_info) ? data.playurl_info : undefined
  const playurl = isRecord(playurlInfo?.playurl) ? playurlInfo.playurl : undefined
  if (!playurl) return { pick: empty, acceptQn, combos }

  const qnDesc = playurl.g_qn_desc
  const streams = Array.isArray(playurl.stream) ? playurl.stream : undefined
  let pick: BilibiliLiveStreamPick | undefined

  // 逐层遍历而不是只看 [0]：某一档 codec 给了空 url_info 是常见形态，只取首项会在「第一档空、第二档可用」时误判成拿不到流
  for (let streamIndex = 0; streamIndex < (streams?.length ?? 0); streamIndex++) {
    const stream = at(streams, streamIndex)
    if (!isRecord(stream)) continue
    const protocolName = typeof stream.protocol_name === 'string' ? stream.protocol_name : ''
    const protocol = PROTOCOL_NAMES[protocolName]
    const formats = Array.isArray(stream.format) ? stream.format : undefined

    for (let formatIndex = 0; formatIndex < (formats?.length ?? 0); formatIndex++) {
      const format = at(formats, formatIndex)
      if (!isRecord(format)) continue
      const formatName = typeof format.format_name === 'string' ? format.format_name : ''
      const codecs = Array.isArray(format.codec) ? format.codec : undefined

      for (let codecIndex = 0; codecIndex < (codecs?.length ?? 0); codecIndex++) {
        const codec = at(codecs, codecIndex)
        if (!isRecord(codec)) continue
        const codecName = typeof codec.codec_name === 'string' ? codec.codec_name : ''
        const baseUrl = typeof codec.base_url === 'string' ? codec.base_url : ''
        const urlInfos = Array.isArray(codec.url_info) ? codec.url_info : undefined

        // accept_qn 挂在每个 codec 上，合并去重是防上游给出不一致的版本；不能等挑中地址才做，第一个 codec 就命中时后面的根本轮不到
        for (const value of Array.isArray(codec.accept_qn) ? codec.accept_qn : []) {
          if (typeof value === 'number' && !acceptQn.includes(value)) acceptQn.push(value)
        }

        for (let urlIndex = 0; urlIndex < (urlInfos?.length ?? 0); urlIndex++) {
          const url = joinUrlInfo(at(urlInfos, urlIndex), baseUrl)
          if (!url) continue
          // 用响应回报的 current_qn 而不是入参 qn：官方降级后两者会不一致，显示给用户的必须是实际拿到的那一档
          const actualQn = typeof codec.current_qn === 'number' ? codec.current_qn : qn
          // 不在这里 return：accept_qn 和 combos 都要收满整份响应才准，提前退出会让列清单只看到一个组合
          pick ??= {
            url,
            qn: actualQn,
            qualityName: readQualityName(qnDesc, actualQn),
            format: formatName,
            headers
          }
          if (protocol) combos.push({ qn: actualQn, protocol, format: formatName, codec: codecName, url })
          break
        }
      }
    }
  }

  return { pick: pick ?? empty, acceptQn, combos }
}

/** 单次列清单最多打几次 `getRoomPlayInfo`。实测 `accept_qn` 是 4~6 个值，这个上限只是防上游把列表撑长的护栏 */
const MAX_QUALITY_REQUESTS = 6

/**
 * 列出直播间的拉流地址，一个画质 × 一个协议一条：protocol 维度展开（用户要 FLV 和 M3U8 各一份），codec 不展开（hevc 不少播放器放不了，优先 avc）。
 * 不改 {@link fetchBilibiliLiveStream}：录制路径在用它。最多 {@link MAX_QUALITY_REQUESTS} 次请求，顺序发（并发打同一接口会让退避叠加）；一条都拿不到返回空数组。
 * @param roomId 真实房间号（长号）
 * @returns 地址清单，按画质从高到低、同画质内 flv 在前；一条都拿不到时返回空数组
 */
export const listBilibiliLiveStreams = async (
  roomId: number | string
): Promise<BilibiliLiveStreamEntry[]> => {
  const headers = liveStreamHeaders(roomId)
  const cdnHeaders = liveCdnHeaders(roomId)
  const first = pickFromPlayurl(await requestPlayurl(roomId, 10000, headers), 10000, cdnHeaders)

  const entries: BilibiliLiveStreamEntry[] = []
  // key 是 `画质:协议`：同一档的 FLV 和 M3U8 是两条，而同一档同协议的 avc/hevc 只留一条
  const seen = new Set<string>()

  const collect = (combos: PlayurlCombo[], qualityName: (qn: number) => string): void => {
    // avc 排前面：同一个 (画质, 协议) 下先到先得，所以要让兼容性好的那个先到
    const ordered = [...combos].sort((a, b) => Number(b.codec === 'avc') - Number(a.codec === 'avc'))
    for (const combo of ordered) {
      const key = `${combo.qn}:${combo.protocol}`
      if (!combo.url || seen.has(key)) continue
      seen.add(key)
      entries.push({
        qn: combo.qn,
        qualityName: qualityName(combo.qn),
        protocol: combo.protocol,
        format: combo.format,
        url: combo.url
      })
    }
  }
  // 画质名只在 pick 里算过一次，这里按它回填：同一次响应里所有 combo 的 qn 都相同
  collect(first.combos, () => first.pick.qualityName || String(first.pick.qn))

  // 降序：accept_qn 的顺序是接口给的，不保证从高到低
  const rest = [...first.acceptQn]
    .sort((a, b) => b - a)
    .filter(qn => !seen.has(`${qn}:flv`) && !seen.has(`${qn}:hls`))
    .slice(0, MAX_QUALITY_REQUESTS - 1)

  for (const qn of rest) {
    // 一档失败不该拖掉整张清单：这一档没转码、或 CDN 单独拒了这一档都算常态
    try {
      const round = pickFromPlayurl(await requestPlayurl(roomId, qn, headers), qn, cdnHeaders)
      collect(round.combos, () => round.pick.qualityName || String(round.pick.qn))
    } catch (error) {
      kkkLogger.debug(`[B站] 取 qn=${qn} 的拉流地址失败，跳过`, error)
    }
  }

  // 画质降序、同画质内 flv 在前。协议分组由排版层（`common/live-stream-forward.ts`）再做一次
  return entries.sort((a, b) => b.qn - a.qn || Number(a.protocol === 'hls') - Number(b.protocol === 'hls'))
}
