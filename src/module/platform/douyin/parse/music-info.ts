/**
 * 抖音原声（`music_work`）取数，两条腿。取数一律走 amagi，本模块只负责读响应。
 *
 * 1. {@link fetchDouyinMusicDetail} —— `fetchMusicInfo`（`music/detail`）。一次请求就带 mp3、
 *    权威 `user_count` 和 `original_musician_display_name`；要 `x-secsdk-web-signature`，
 *    amagi 签不出来时恒 403。
 * 2. {@link resolveDouyinMusicInfo} —— `fetchGuestMusicInfo` / `fetchGuestMusicAwemeList`
 *    两条免鉴权接口 + `parseWork` 补 mp3。免 cookie、免签名，所以第 1 条挂了照样出得来卡片，
 *    别因为第 1 条好了就删掉它。缺口：本体没有 `play_url`、`user_count` 只有近似值。
 *
 * 两条都挂时不在这里发明失败提示，调用方退回带错误卡片的 `fetchMusicInfo`。
 *
 * 两条腿都可能交出没有 `play_url` 的本体，那时调用方再走 {@link fetchDouyinMusicPlayUrl} 单独补 mp3。
 */

import { buildAmagiRequestConfig, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import { runWithRiskChallengeHandler } from '@/module/utils/amagi/soft-error'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isRecord } from '@/module/utils/primitives/record'

import type { DouyinMusicInfo, UrlResource } from '@/module/platform/douyin/types'

export interface GuestMusicFetchOptions {
  fetchGuestMusicInfo?: (musicId: string) => Promise<unknown>
}

export interface ResolveDouyinMusicOptions extends GuestMusicFetchOptions {
  fetchGuestMusicAwemeList?: (musicId: string, number: number) => Promise<unknown>
  /** 取源作品用，由调用方自己带 requestConfig；不传就只拿原声本体 */
  parseWork?: (awemeId: string) => Promise<unknown>
  /** 最多试几个源作品，默认 3 —— 目的是拿到 mp3，不是遍历作品 */
  maxWorkAttempts?: number
  count?: number
}

export interface FetchDouyinMusicDetailOptions {
  /** 打 `music/detail`，由调用方自己带 requestConfig；不传就直接返回 `null` */
  fetchMusicInfo?: (musicId: string) => Promise<unknown>
}

export interface FetchDouyinMusicPlayUrlOptions {
  /** 打签名版 `music/aweme`，由调用方自己带 requestConfig */
  fetchMusicAwemeList?: (musicId: string, number: number) => Promise<unknown>
  /** 取几条作品，默认 10 —— 目的是撞到一条带 `play_url` 的，不是遍历作品 */
  count?: number
}

export interface ResolvedDouyinMusic {
  music_info: DouyinMusicInfo
  source: 'music_detail' | 'guest' | 'guest+work'
  /** 提供 mp3 的那个作品；没取到时是空串 */
  sourceAwemeId: string
}

/** 从 amagi 的原样信封里剥一个字段，两层 `data` 都看（不同路径的嵌套层数不一样） */
const readEnvelope = (response: unknown, field: string): unknown => {
  if (!isRecord(response)) return undefined
  const data = isRecord(response.data) ? response.data : undefined
  const nested = isRecord(data?.data) ? data.data : undefined
  return data?.[field] ?? nested?.[field]
}

/** `extra` 是一段 JSON 字符串，`owner_nickname` / `high_level_follow_info` 只在里面 */
const readMusicExtra = (music: unknown): Record<string, unknown> => {
  if (!isRecord(music) || typeof music.extra !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(music.extra)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 「创建这条原声的那个作品」的 aweme_id，从 `extra` 的原始文本里正则抠，不走 `JSON.parse`：
 * `extract_item_id` 在 JSON 里是数字，19 位超出 MAX_SAFE_INTEGER 必然丢精度
 * （`…246902` → `…247000`）。拿丢精度的 id 去 `parseWork` 不报错，只是查不到作品。
 */
export const readDouyinMusicSourceAwemeId = (music: unknown): string => {
  if (!isRecord(music) || typeof music.extra !== 'string') return ''
  return /"extract_item_id"\s*:\s*(\d+)/.exec(music.extra)?.[1] ?? ''
}

/** 游客接口取原声本体，失败返回 `null` */
export const fetchGuestDouyinMusicInfo = async (
  musicId: string | undefined | null,
  options: GuestMusicFetchOptions = {}
): Promise<Record<string, unknown> | null> => {
  const id = String(musicId ?? '').trim()
  if (!id) return null

  // 失败就落到带错误卡的 fetchMusicInfo；在这里等 110 秒超时会让那条主请求撞进冷却、失去过码机会
  const request = options.fetchGuestMusicInfo ?? (async (mid: string) =>
    await runWithRiskChallengeHandler(undefined, () => douyinFetcher.fetchGuestMusicInfo({ music_id: mid }, buildAmagiRequestConfig())))

  try {
    const info = readEnvelope(await request(id), 'music_info')
    return isRecord(info) && typeof info.mid === 'string' && info.mid !== '' ? info : null
  } catch (error) {
    // 原声不存在时抖音回非 0 的 status_code，被抛成 AmagiError —— 干净的失败信号，吞掉走兜底
    kkkLogger.debug(`[抖音原声] 游客接口取原声失败 music_id=${id}`, error)
    return null
  }
}

/**
 * 「用了这个原声的作品」的 aweme_id 列表，只在 `extract_item_id` 缺失时用来找个能出 mp3 的
 * 源作品。这里的 `aweme_id` 是字符串，没有精度问题。
 */
export const fetchGuestDouyinMusicAwemeIds = async (
  musicId: string | undefined | null,
  options: ResolveDouyinMusicOptions = {}
): Promise<string[]> => {
  const id = String(musicId ?? '').trim()
  if (!id) return []

  const requested = options.count ?? 0
  const count = Number.isSafeInteger(requested) && requested > 0 ? requested : 10
  const request = options.fetchGuestMusicAwemeList ?? (async (mid: string, number: number) =>
    await douyinFetcher.fetchGuestMusicAwemeList({ music_id: mid, number }, buildAmagiRequestConfig()))

  try {
    const list = readEnvelope(await request(id, count), 'aweme_list')
    if (!Array.isArray(list)) return []
    return list
      .map((item: unknown) => (isRecord(item) && typeof item.aweme_id === 'string' ? item.aweme_id : ''))
      .filter(Boolean)
  } catch (error) {
    kkkLogger.debug(`[抖音原声] 游客接口取作品列表失败 music_id=${id}`, error)
    return []
  }
}

const firstNonEmptyString = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return ''
}

/**
 * 原声的「作曲/作者」显示名：显示名 → owner_nickname → extra 里的 owner_nickname → author。
 * 回落必须走 firstNonEmptyString 这种显式逐个判空：在载荷里直接写 `a || b === '' ? c : d`，运算符优先级会让它先算 `b === ''`。
 */
export const getDouyinMusicianName = (music: unknown): string => {
  if (!isRecord(music)) return ''
  const extra = readMusicExtra(music)
  return firstNonEmptyString(
    music.original_musician_display_name,
    music.owner_nickname,
    extra.owner_nickname,
    music.author
  )
}

/**
 * 「多少个作品用了这条原声」。游客的 `music_info` 没有 `user_count`，只在
 * `extra.high_level_follow_info` 里，而那本身又是一段 JSON 字符串，所以要解两层。
 */
const readMusicUseCount = (guestExtra: Record<string, unknown>): number | null => {
  const raw = guestExtra.high_level_follow_info
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    const count = Number(isRecord(parsed) ? parsed.music_use_count : NaN)
    return Number.isFinite(count) && count > 0 ? count : null
  } catch {
    return null
  }
}

/**
 * 把游客接口的原声本体和源作品上的完整 music 对象合成一个 `music_info`，形状保持和
 * `fetchMusicInfo` 一致。三个字段不能指望 spread 顺序：`mid` 认游客那个字符串；
 * 作品里的 `user_count` 恒为 0，真值在游客的 `extra`；`owner_nickname` 游客本体没有。
 */
export const mergeDouyinMusicInfo = (guestInfo: unknown, workMusic?: unknown): DouyinMusicInfo => {
  const guest = isRecord(guestInfo) ? guestInfo : {}
  const work = isRecord(workMusic) ? workMusic : {}
  const guestExtra = readMusicExtra(guest)
  const merged: Record<string, unknown> = { ...guest, ...work }

  const mid = firstNonEmptyString(guest.mid, work.mid, work.id_str)
  if (mid) merged.mid = mid

  const workCount = Number(work.user_count)
  if (!Number.isFinite(workCount) || workCount <= 0) {
    const useCount = readMusicUseCount(guestExtra)
    merged.user_count = useCount ?? (Number.isFinite(workCount) ? workCount : 0)
  }

  const nickname = firstNonEmptyString(work.owner_nickname, guestExtra.owner_nickname)
  if (nickname) merged.owner_nickname = nickname

  // 超集，唯一对不上的是 `id`：游客接口不下发，且它本来就是丢了精度那份
  return merged as unknown as DouyinMusicInfo
}

/** 作品上的 music 对象。带 `play_url` 才算有效，排掉游客作品列表里那种空壳 music */
const readWorkMusic = (response: unknown): Record<string, unknown> | undefined => {
  const aweme = readEnvelope(response, 'aweme_detail')
  const music = isRecord(aweme) && isRecord(aweme.music) ? aweme.music : undefined
  return music && isRecord(music.play_url) ? music : undefined
}

/**
 * 游客那条腿：本体 + 源作品补 mp3，游客接口也挂了才返回 `null`。
 * `parseWork` 失败不致命，只是结果没有 `play_url` —— 卡片照出，音频那步跳过。
 */
export const resolveDouyinMusicInfo = async (
  musicId: string | undefined | null,
  deps: ResolveDouyinMusicOptions = {}
): Promise<ResolvedDouyinMusic | null> => {
  const id = String(musicId ?? '').trim()
  if (!id) return null

  const guest = await fetchGuestDouyinMusicInfo(id, deps)
  if (!guest) return null

  const parseWork = deps.parseWork
  const requestedAttempts = deps.maxWorkAttempts ?? 0
  const maxAttempts = Number.isSafeInteger(requestedAttempts) && requestedAttempts > 0 ? requestedAttempts : 3
  const tried = new Set<string>()
  let workMusic: Record<string, unknown> | undefined
  let sourceAwemeId = ''

  const tryWork = async (awemeId: string): Promise<boolean> => {
    if (!parseWork || !awemeId || tried.has(awemeId) || tried.size >= maxAttempts) return false
    tried.add(awemeId)
    try {
      const music = readWorkMusic(await parseWork(awemeId))
      if (!music) return false
      workMusic = music
      sourceAwemeId = awemeId
      return true
    } catch (error) {
      // 源作品可能已删、私密，或这次被 Argus 拦下 —— 都只影响 mp3，不影响原声本体
      kkkLogger.debug(`[抖音原声] 源作品 ${awemeId} 取数失败，换下一个候选`, error)
      return false
    }
  }

  if (parseWork) {
    // 首选 extra 里那个「创建这条原声的作品」，一次请求就够；缺失才去问作品列表
    if (!await tryWork(readDouyinMusicSourceAwemeId(guest))) {
      for (const awemeId of await fetchGuestDouyinMusicAwemeIds(id, deps)) {
        if (await tryWork(awemeId) || tried.size >= maxAttempts) break
      }
    }
  }

  const music_info = mergeDouyinMusicInfo(guest, workMusic)
  kkkLogger.mark(
    `[抖音原声] 游客接口取数成功 music_id=${id} 源作品=${sourceAwemeId || '无'} 音频=${workMusic ? '有' : '无'}`
  )
  return { music_info, source: workMusic ? 'guest+work' : 'guest', sourceAwemeId }
}

/**
 * 取 `music_info`。判据是认得出这条原声（有 `mid` 或 `id_str`），
 * 刻意不要求 `play_url` —— 拿不到 mp3 也出卡片。
 */
const readMusicDetail = (response: unknown): Record<string, unknown> | undefined => {
  const music = readEnvelope(response, 'music_info')
  if (!isRecord(music)) return undefined
  return firstNonEmptyString(music.mid, music.id_str) ? music : undefined
}

/**
 * 主通道：amagi 的 `fetchMusicInfo`（`music/detail`）。失败一律归一成 `null`、不上抛 ——
 * 否则游客那条兜底走不到。签不出 `x-secsdk-web-signature` 时这条恒 403，落到游客是设计意图。
 */
export const fetchDouyinMusicDetail = async (
  musicId: string | undefined | null,
  deps: FetchDouyinMusicDetailOptions = {}
): Promise<ResolvedDouyinMusic | null> => {
  const id = String(musicId ?? '').trim()
  const fetchMusicInfo = deps.fetchMusicInfo
  if (!id || !fetchMusicInfo) return null

  let music: Record<string, unknown> | undefined
  try {
    music = readMusicDetail(await fetchMusicInfo(id))
  } catch (error) {
    kkkLogger.debug(`[抖音原声] music/detail 取数失败，退回游客接口 music_id=${id}`, error)
    return null
  }
  if (!music) {
    kkkLogger.debug(`[抖音原声] music/detail 没回可用的 music_info，退回游客接口 music_id=${id}`)
    return null
  }

  kkkLogger.mark(
    `[抖音原声] music/detail 取数成功 music_id=${id} 字段=${Object.keys(music).length} 音频=${isRecord(music.play_url) ? '有' : '无'}`
  )
  return { music_info: music as unknown as DouyinMusicInfo, source: 'music_detail', sourceAwemeId: '' }
}

/**
 * 本体没有 `play_url` 时单独补 mp3：签名版 `music/aweme` 列表里每条作品的 `music` 都是完整对象。
 *
 * `music/detail` 对个别原声回 `status_code: 0` 却不下发 `play_url`、也不说原因
 * （实测 `7615190032671902464`），而游客本体从来就没有这个字段，于是两条腿都交出
 * 0 条候选、原声整条没了。列表里的作品用的就是这条原声，取谁的 `play_url` 都对。
 *
 * 只把 `play_url` 捞回去、不整个 merge 进本体：作品上的 `user_count` 恒为 0，
 * 会把 `music/detail` 的权威值顶掉（同 {@link mergeDouyinMusicInfo} 里那条）。
 *
 * @param musicId 原声 id，要字符串真值（`mid` / `id_str`）
 * @param options 取数口与条数
 * @returns 第一条真有地址的 `play_url`；列表空或全无地址时 `undefined`
 */
export const fetchDouyinMusicPlayUrl = async (
  musicId: string | undefined | null,
  options: FetchDouyinMusicPlayUrlOptions = {}
): Promise<UrlResource | undefined> => {
  const id = String(musicId ?? '').trim()
  if (!id) return undefined

  const requested = options.count ?? 0
  const count = Number.isSafeInteger(requested) && requested > 0 ? requested : 10
  const request = options.fetchMusicAwemeList ?? (async (mid: string, number: number) =>
    await douyinFetcher.fetchMusicAwemeList({ music_id: mid, number }, buildAmagiRequestConfig()))

  try {
    const list = readEnvelope(await request(id, count), 'aweme_list')
    if (!Array.isArray(list)) return undefined
    for (const item of list) {
      const music = isRecord(item) && isRecord(item.music) ? item.music : undefined
      const play = isRecord(music?.play_url) ? music.play_url : undefined
      if (!play) continue
      const urls = Array.isArray(play.url_list) ? (play.url_list as unknown[]) : []
      // 整条都是空串的 play_url 实测存在，有键不等于有地址
      if (firstNonEmptyString(play.uri, ...urls)) return play as UrlResource
    }
    kkkLogger.debug(`[抖音原声] 签名版作品列表里没有带地址的 play_url music_id=${id}`)
    return undefined
  } catch (error) {
    // 这条要 cookie + secsdk 签名，没登录态时恒失败 —— 干净的失败信号，吞掉只是没 mp3
    kkkLogger.debug(`[抖音原声] 签名版作品列表取 mp3 失败 music_id=${id}`, error)
    return undefined
  }
}
