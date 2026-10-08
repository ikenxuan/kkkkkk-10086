import { Config } from '@/module/utils/index'
import { isRecord } from '@/module/utils/record'
import { kkkLogger } from '@/module/utils/logger'
import { expandBilibiliCdnCandidates, isUposMirrorUrl } from './cdn'
import type { BilibiliDash, BilibiliPayload, BilibiliStreamUrls, BilibiliVideoStream } from '@/module/platform/bilibili/types'

/** B站 PCDN 主机名（IP 编进域名的 mcdn.bilivideo.cn 与 szbdyd.com）：只有国内运营商 DNS 解析得出，其余环境下载必失败 */
const BILIBILI_PCDN_HOST = /(^|\.)(mcdn\.bilivideo\.cn|szbdyd\.com)$/i

/** 一路流上的全部地址，按「主地址在前」排好。两种流的键名不同，见 {@link BilibiliStreamUrls.url}。 */
const readStreamUrls = (stream: BilibiliStreamUrls | undefined): string[] =>
  [stream?.base_url, stream?.url, ...(stream?.backup_url ?? [])]
    .filter((url): url is string => typeof url === 'string' && url.length > 0)

const isPcdnUrl = (url: string): boolean => {
  try {
    return BILIBILI_PCDN_HOST.test(new URL(url).hostname)
  } catch {
    return false
  }
}

/**
 * 按 `[base_url, ...backup_url]` 挑第一个非 PCDN 的地址；全是 PCDN 才退回 base_url。
 * @param stream 带 base_url / backup_url 的流对象
 * @returns 可用于下载的地址；一个都没有时返回空串
 */
export const pickBilibiliStreamUrl = (stream: BilibiliStreamUrls | undefined): string => {
  const candidates = readStreamUrls(stream)
  if (candidates.length === 0) return ''
  const direct = candidates.find(url => !isPcdnUrl(url))
  if (direct) return direct
  kkkLogger.warn('[Bilibili] 播放地址只给到 PCDN 节点，本机若解析不了该域名下载会失败：' + candidates[0])
  return candidates[0]!
}

/**
 * 多路流里第一条挑得出地址的，逐条套 {@link pickBilibiliStreamUrl}；挑到即停，免得全是 PCDN 时每条都告警一次。
 * @param streams 同一类型的多路流（如 dash.audio）；无音轨稿件这里缺失或为空
 * @returns 第一条非空地址；一条都没有时返回空串
 */
export const pickFirstBilibiliStreamUrl = (streams: ReadonlyArray<BilibiliStreamUrls | undefined> | undefined): string => {
  for (const stream of streams ?? []) {
    const url = pickBilibiliStreamUrl(stream)
    if (url) return url
  }
  return ''
}

/**
 * 一路流的全部候选地址（接口镜像 + 改写地址），下载层靠它在节点 403 / 404 / 限速时换下一条。
 * `bilibiliCdnMode`：origin 只去重；mirror 把 upos 镜像顶到最前；auto 只在指到 PCDN 时补改写地址。
 * @param stream 带 base_url / backup_url 的流对象
 * @returns 排好序的候选地址；一条都没有时返回空数组
 */
export const collectBilibiliStreamUrls = (stream: BilibiliStreamUrls | undefined): string[] => {
  const raw = readStreamUrls(stream)
  if (raw.length === 0) return []

  const mode = Config.bilibili.bilibiliCdnMode ?? 'auto'
  if (mode === 'origin') return [...new Set(raw)]

  const expanded = expandBilibiliCdnCandidates(raw)
  if (mode !== 'mirror') return expanded

  // 镜像顶到最前，原地址留作 404 时的兜底
  const mirrors = expanded.filter(url => isUposMirrorUrl(url))
  const rest = expanded.filter(url => !isUposMirrorUrl(url))
  return mirrors.length > 0 ? [...mirrors, ...rest] : expanded
}

/** 保留每个清晰度 ID 首次出现的视频流，不修改调用方数组。 */
export const dedupeBilibiliVideoStreams = <T extends BilibiliVideoStream>(streams?: readonly T[]): T[] => {
  if (!streams) return []
  const ids = new Set<number>()
  return streams.filter((stream) => {
    if (ids.has(stream.id)) return false
    ids.add(stream.id)
    return true
  })
}

export const getBilibiliPayload = (response: unknown): BilibiliPayload => {
  const root = isRecord(response) ? response : undefined
  const data = root && isRecord(root.data) ? root.data : undefined
  const candidate = (data && isRecord(data.data) && data.data) || data ||
    (root && isRecord(root.result) && root.result) || root

  // Amagi 的包装层级因接口而异；这里只声明本文件实际读取的播放字段。
  return candidate as BilibiliPayload | undefined || {}
}
export const getBilibiliDurl = (response: unknown): BilibiliVideoStream[] => getBilibiliPayload(response).durl || []
export const getBilibiliDash = (response: unknown): BilibiliDash => getBilibiliPayload(response).dash || {}
export const getBilibiliAcceptDescription = (response: unknown): string[] => getBilibiliPayload(response).accept_description || []
export const getBilibiliVideoStream = (response: unknown): BilibiliVideoStream | null => {
  const payload = getBilibiliPayload(response)
  return payload.durl?.[0] || payload.dash?.video?.[0] || null
}

/** 视频流分辨率文本（`1920x1080`）；契约 Resolution 必填，dash 条目带宽高、durl 不带，取不到返回 null */
export const getBilibiliStreamResolution = (stream: BilibiliVideoStream | null): string | null => {
  const width = Number(stream?.width)
  const height = Number(stream?.height)
  return width > 0 && height > 0 ? `${width}x${height}` : null
}
