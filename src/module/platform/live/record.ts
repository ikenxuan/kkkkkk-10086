import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import Common from '@/module/utils/host/Common'
import Config from '@/module/utils/config/Config'
import { baseHeaders } from '@/module/utils/Network/index'
import { sanitizeFilenameSegment } from '@/module/utils/media/filename'
import { uploadFile } from '@/module/utils/host/upload'
import { recordLiveStream } from '@/module/utils/media/ffmpeg'
import { fromMilliseconds, reportMedia } from '@/module/utils/statistics/media-metrics'
import { DEFAULT_PARSE_TIMEOUT_MS } from '@/module/utils/parse/ParseCoordinator'
import { getDouyinID } from '@/module/platform/douyin/getid'
import { getBilibiliID } from '@/module/platform/bilibili/getid'
import { buildAmagiRequestConfig, douyinFetcher } from '@/module/utils/amagi/amagi-client'
// 下面这几个取流模块都不在各自平台的 barrel 里，只能深引用；别加进 barrel，那两个 barrel 被大量测试手写字面量 mock
import { pickDouyinLiveStream } from '@/module/platform/douyin/shared/live'
import { resolveDouyinLiveRoom } from '@/module/platform/douyin/parse/live-room'
import { fetchBilibiliLiveStream } from '@/module/platform/bilibili/parse/live-stream'
import type { CommandEvent } from '@/types/message'
import type { LiveRecordPlatform } from '@/module/platform/common/types'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isParseUnresolved } from '@/module/utils/parse/parse-outcome'

/** 配置缺项时的录制时长，秒。与 `config/default_config/*.yaml` 里的 `live.maxDuration` 同值 */
const DEFAULT_RECORD_SECONDS = 300

/** 录制收尾（探体积 + 上传上百 MB 按分钟计）要从录制时长里扣的余量，与 ParseCoordinator 的 `PARSE_DISPATCH_HEADROOM_MS` 同量级同理由 */
const LIVE_RECORD_UPLOAD_HEADROOM_MS = 120_000

/**
 * 单次录制硬上限，从协调器整次解析预算推导：录制跑在 `runCoordinatedParse` 里，超过预算协调器先判失败、放掉指纹和并发位，ffmpeg 却还在录，用户看到「失败了又成功」。
 * 要放宽去调 ParseCoordinator 的预算，别换成字面量。
 */
export const LIVE_RECORD_MAX_DURATION_MS = DEFAULT_PARSE_TIMEOUT_MS - LIVE_RECORD_UPLOAD_HEADROOM_MS

/**
 * B站直播容器格式 -> 落盘后缀。ffmpeg 按输出扩展名选封装器，写错等于把 ts 字节塞进 flv 封装。
 * `fmp4` 是唯一在外层 timeout SIGTERM 时会废掉的（moov 收尾才写）；正常路径 ffmpeg 靠 `-t` 自己收口，不为它单独转封装。
 */
const BILIBILI_LIVE_SUFFIX: Record<string, string> = {
  flv: 'flv',
  ts: 'ts',
  fmp4: 'mp4'
}

/** 一路可录的直播流，两个平台的解析结果在这里归一 */
export interface LiveSource {
  /** 拉流地址 */
  url: string
  /** 画质的中文名，只进提示语 */
  qualityName: string
  /** 落盘后缀，不带点 */
  suffix: string
  /** 录制时要带的请求头。B站的 CDN 校验 Referer，不带就是 403 */
  headers?: Record<string, string>
  /** 文件名主干，已过 `sanitizeFilenameSegment` */
  name: string
  /** 直播间标题，只进提示语 */
  title: string
}

/** 取流结果。失败原因直接带上给用户看的那句话：「录不到」有五六种原因，统一回「录制失败」等于把排查推给用户 */
export type LiveSourceResult = { ok: true, source: LiveSource } | { ok: false, message: string }

/**
 * 配置的录制时长换算成毫秒并按 {@link LIVE_RECORD_MAX_DURATION_MS} 截断。
 * 逐项 `live?.maxDuration || 默认值`：`getDefOrConfig` 是浅展开，用户只写了 `live.quality` 时 maxDuration 是 undefined，默认值不会逐键填进来。
 */
const resolveMaxDuration = (configuredSeconds: number | undefined): { ms: number, clamped: boolean } => {
  const seconds = Number(configuredSeconds) > 0 ? Number(configuredSeconds) : DEFAULT_RECORD_SECONDS
  const ms = seconds * 1000
  return ms > LIVE_RECORD_MAX_DURATION_MS
    ? { ms: LIVE_RECORD_MAX_DURATION_MS, clamped: true }
    : { ms, clamped: false }
}

/** 抖音：链接 -> 直播间 -> flv 档位 */
const resolveDouyinSource = async (url: string, quality?: string): Promise<LiveSourceResult> => {
  const idAttempt = await getDouyinID(url)
  const idData = isParseUnresolved(idAttempt) ? undefined : idAttempt.value
  if (idData?.type !== 'live_room_detail') {
    return { ok: false, message: '这条抖音链接不是直播间，录直播只认直播间链接' }
  }

  // 取数走裸 fetcher 而不是 Base 里那层带错误卡片的 amagi Proxy：那个 Proxy 挂在 DouYin 实例上（要先 new 一个解析器），而这里没有解析上下文
  const room = await resolveDouyinLiveRoom(
    { sec_uid: idData.sec_uid, room_id: idData.room_id },
    // 按 method 分支而不是 `douyinFetcher[method]` 下标取：下标要把整个函数断言掉，amagi 改了方法名时拿到的是 undefined、崩在运行时；分支写死真名则构建期就报错
    async (method, options) => method === 'fetchLiveRoomInfo'
      ? await douyinFetcher.fetchLiveRoomInfo(
        options as { web_rid: string, room_id?: string },
        buildAmagiRequestConfig()
      )
      : await douyinFetcher.fetchUserProfile(
        options as { sec_uid: string },
        buildAmagiRequestConfig()
      )
  )
  if (!room.living) {
    return { ok: false, message: `「${room.anchor.nickname}」未开播，没有流可以录` }
  }

  // 配置档位只是插到队首而非只认它（抖音某档没转码是常态，见 pickDouyinLiveStream）；`quality` 给了就顶掉配置值，预览录制走固定中档
  const pick = pickDouyinLiveStream(room.liveItem, quality || Config.douyin.live?.quality || 'FULL_HD1')
  if (!pick.url) {
    return { ok: false, message: '这个直播间没给出可用的 flv 拉流地址，录不了' }
  }

  return {
    ok: true,
    source: {
      url: pick.url,
      qualityName: pick.qualityName,
      // 抖音的 `flv_pull_url` 本来就是 flv，不需要换封装
      suffix: 'flv',
      // 抖音拉流实测不校验 Referer，仍照 tools.ts 直链下载的形状带上 UA 与 Referer，免得被 CDN 当成非浏览器流量；那句 as 同 bilibili/live-stream.ts，baseHeaders 实际值全是字符串，收窄的是类型不是内容
      headers: { ...(baseHeaders as Record<string, string>), Referer: 'https://live.douyin.com/' },
      name: sanitizeFilenameSegment(`抖音直播_${room.anchor.nickname}_${room.webRid}`),
      title: room.liveItem.title ?? ''
    }
  }
}

/** B站：链接 -> 房间号 -> playurl */
const resolveBilibiliSource = async (url: string, qn?: number): Promise<LiveSourceResult> => {
  const idAttempt = await getBilibiliID(url)
  const idData = isParseUnresolved(idAttempt) ? undefined : idAttempt.value
  if (idData?.type !== 'live_room_detail' || !idData.room_id) {
    return { ok: false, message: '这条B站链接不是直播间，录直播只认直播间链接' }
  }

  const roomId = String(idData.room_id)
  // `qn` 给了就顶掉配置值，理由同抖音那边：预览走固定中档
  const pick = await fetchBilibiliLiveStream(roomId, qn || Config.bilibili.live?.qn || 10000)
  if (!pick.url) {
    return { ok: false, message: '拿不到这个B站直播间的拉流地址，可能已关播或该画质不可用' }
  }

  return {
    ok: true,
    source: {
      url: pick.url,
      qualityName: pick.qualityName,
      suffix: BILIBILI_LIVE_SUFFIX[pick.format] ?? 'flv',
      // pick.headers 是 live-stream.ts 的 liveCdnHeaders 造的拉流 CDN 请求头（Cookie 空串，不是带 ck 的取流接口头）：B站拉流 CDN 校验 Referer，少了就是 403，在 ffmpeg 日志里长得像「地址失效」
      headers: pick.headers,
      name: sanitizeFilenameSegment(`B站直播_${roomId}`),
      title: ''
    }
  }
}

/** {@link resolveLiveSource} 的画质覆盖。两个平台的画质表达不同，所以分开给 */
export interface LiveSourceQualityOverride {
  /** 抖音的 flv 档位键，如 `SD1` */
  douyinQuality?: string
  /** B站的画质编号，如 250 */
  bilibiliQn?: number
}

/**
 * 从直播间链接取一路可录的流。导出给预览录制（`common/livePreview.ts`）复用：两条路对「不是直播间」「没开播」「拿不到地址」必须是同一套判据。
 * @param override 画质覆盖，不给就用各平台的录制配置
 * @param platform 已判定好的平台
 * @param url 直播间链接
 * @returns 取流结果，失败时带一句给用户看的话
 */
export const resolveLiveSource = async (
  platform: LiveRecordPlatform,
  url: string,
  override: LiveSourceQualityOverride = {}
): Promise<LiveSourceResult> =>
  platform === 'douyin'
    ? await resolveDouyinSource(url, override.douyinQuality)
    : await resolveBilibiliSource(url, override.bilibiliQn)

/**
 * 录一段直播并上传。跑在 `runCoordinatedParse` 里，不自己兜异常：抛出的错误交给统一错误层弹卡片，可预期的「录不到」走返回值。
 * @returns 文件真的发出去了才是 true
 * @param e 消息事件
 * @param platform 已判定好的平台
 * @param url 已从消息里抽出来的直播间链接
 */
export const recordLiveRoom = async (
  e: CommandEvent,
  platform: LiveRecordPlatform,
  url: string
): Promise<boolean> => {
  const resolved = await resolveLiveSource(platform, url)
  if (!resolved.ok) {
    await e.reply!(resolved.message)
    return false
  }

  const { source } = resolved
  const { ms: maxDurationMs, clamped } = resolveMaxDuration(
    platform === 'douyin' ? Config.douyin.live?.maxDuration : Config.bilibili.live?.maxDuration
  )
  if (clamped) {
    kkkLogger.warn(`[直播录制] 配置的录制时长超过单次上限，已截断到 ${LIVE_RECORD_MAX_DURATION_MS / 1000} 秒`)
  }

  // 目录正常在 `src/index.ts` 启动时就建好了，这里再兜一次：缺目录时 ffmpeg 只报一句 ENOENT，和「ffmpeg 没装」在日志上分不开
  await Common.mkdir(Common.tempDri.video)
  const outputPath = join(Common.tempDri.video, `${source.name}_${Date.now()}_${randomUUID()}.${source.suffix}`)

  const seconds = Math.round(maxDurationMs / 1000)
  await e.reply!(
    `开始录制${source.title ? `「${source.title}」` : ''}\n` +
    `画质：${source.qualityName}\n` +
    `时长：${seconds} 秒${clamped ? '（配置值超过单次上限，已截断）' : ''}\n` +
    '录完才会上传，这段时间里本群的其它解析都在排队'
  )

  const result = await recordLiveStream({
    url: source.url,
    outputPath,
    maxDurationMs,
    headers: source.headers
  })

  // `success` 的判据是「盘上有没有字节」而不是 ffmpeg 怎么退出的，所以走到这里就是真的一个字节都没录到：FFmpeg 没装、主播中途关播、或者拉流被 CDN 拒了
  if (!result.success) {
    await e.reply!('录制失败，一个字节都没拉到。检查 FFmpeg 是否可用，或者主播是不是已经关播了')
    return false
  }

  const sizeMB = await Common.getVideoFileSize(result.filePath)

  // 体积闸必须在这里判：`uploadFile` 没有体积门，`downloadVideo` 的 usefilelimit 判断在它自己函数体内、这条路不经过，不判的话用户等满五分钟只换来一次静默的发送失败
  if (Config.upload.usefilelimit && Config.upload.filelimit && sizeMB > Config.upload.filelimit) {
    await Common.removeFile(result.filePath, true)
    await e.reply!(
      `录好了 ${sizeMB.toFixed(1)}MB，但超过「视频上传拦截阈值」（${Config.upload.filelimit}MB），已删掉。\n` +
      '把录制时长调小、或者把阈值调大再试'
    )
    return false
  }

  // useGroupFile 不强制（照 `downloadVideo` 的算法：体积上限在 Base 的 MESSAGE_SEGMENT_VIDEO_LIMIT_MB，不按适配器分档），用户配的 usegroupfile 仍生效；度量在体积闸之后、发送之前上报（超限分支已 return，不该计入），durationMs 是录制的墙上时间，`-t` 收口时与流时长只差一个 ffmpeg 启动
  reportMedia({
    kind: 'video',
    durationMs: fromMilliseconds(result.durationMs),
    bytes: result.bytes
  })

  const sent = await uploadFile(
    e,
    {
      filepath: result.filePath,
      // 这一层的 totalBytes 单位是 MB，不是字节（见 `FileInfo` 的用法）
      totalBytes: sizeMB,
      originTitle: `${source.name}.${source.suffix}`
    },
    ''
  )

  if (!sent) {
    await e.reply!(`录像已落盘（${sizeMB.toFixed(1)}MB），但没能发出去，具体原因看日志`)
  }
  return sent
}
