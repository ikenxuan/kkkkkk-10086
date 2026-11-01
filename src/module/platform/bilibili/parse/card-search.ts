import { setTimeout as sleep } from 'node:timers/promises'

import type { BilibiliDBBase } from '@/module/db/bilibili'
import { getWbiSign } from '@/module/platform/bilibili/gen-params'
import { readRiskVoucher } from '@/module/platform/bilibili/risk-voucher'
import { buildAmagiRequestConfig, getAmagiClient } from '@/module/utils/amagi/amagi-client'
import Config from '@/module/utils/config/Config'
import { Networks, toAxiosError } from '@/module/utils/Network/index'
import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { readPath, readString } from '@/module/utils/primitives/record'

/** 搜索结果里给用户挑的一条 */
export interface CardCandidate {
  bvid: string
  title: string
  author: string
}

/** 按卡片标题反查 BV 号的结论 */
export type CardResolveResult = { kind: 'matched', bvid: string } | { kind: 'candidates', items: CardCandidate[] } | { kind: 'none' } | { kind: 'no-cookie' } | { kind: 'throttled' } | { kind: 'risk' } | { kind: 'failed' }

type SearchOutcome = { status: 'ok', items: CardCandidate[] } | { status: 'risk' } | { status: 'failed' }

type CardTitleCache = Pick<BilibiliDBBase, 'getCardTitleCache' | 'putCardTitleCache'>

const SEARCH_URL = 'https://api.bilibili.com/x/web-interface/wbi/search/type'
// 取自用户参考插件的 lastSearchTime；一次搜索是 nav + search 两个请求
const SEARCH_INTERVAL_MS = 2000
const EMPTY_RETRY_DELAY_MS = 600
const MAX_SEARCH_ITEMS = 20
const MAX_CANDIDATES = 5
// 第一页里短标题「恰好一条相等」多半是撞名，只给候选（Q6）
const MIN_MATCH_LENGTH = 4
const BVID_PATTERN = /^BV[1-9A-Za-z]{10}$/
// 卡片字段缺失时标题可能就是这些词，拿去搜只会搜到无关视频（照 maimai 的泛标题表）
const GENERIC_TITLE_WORDS = ['哔哩哔哩', 'bilibili', '视频', '弹幕', '分享', '网页链接', '抖音', '快手', '小红书']
const HTML_ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }

let lastSearchAt = 0

/**
 * 只去搜索高亮那一对标签、再解五个常见实体；去任意 `<…>` 会把「<上>」「&lt;中字&gt;」这类标题原文也删掉。
 * @param text 原始标题
 * @returns 可直接展示的标题
 */
const stripMarkup = (text: string): string =>
  text.replace(/<em class="keyword">|<\/em>/g, '').replace(/&(?:amp|lt|gt|quot|#39);/g, entity => HTML_ENTITIES[entity] ?? entity)

/**
 * 卡片标题与（已去过标签的）搜索结果标题走同一套归一化再比对；不去尖括号，否则「＜上＞」「＜下＞」会归成同一个串。
 * @param text 卡片标题或搜索结果标题
 * @returns 只剩文字的小写串，用作比对与缓存键
 */
export const normalizeCardTitle = (text: string): string =>
  text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '')

/**
 * @param normalized 归一化后的卡片标题
 * @returns 整串只由泛标题词组成（含空串）时为 true
 */
const isGenericTitle = (normalized: string): boolean =>
  GENERIC_TITLE_WORDS.reduce((rest, word) => rest.replaceAll(word, ''), normalized) === ''

/**
 * 两跳用同一个判定：HTTP 412 才算风控，普通对象上的 `response.status` 不认。
 * @param error 签名或搜索抛出的任意值
 * @returns 是否为 412
 */
const isRiskError = (error: unknown): boolean => toAxiosError(error).response?.status === 412

/**
 * 签名那一跳的 nav 请求 amagi 不设超时也不收 signal，这里只能不再等它。
 * @param url 待签名的搜索地址
 * @param timeout 超时毫秒数
 * @returns 签名返回的 `&wts=…&w_rid=…`
 * @throws 超时或签名失败时抛出
 */
const signWithTimeout = async (url: string, timeout: number): Promise<string> => {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      getWbiSign()(url, Config.cookies.bilibili),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`wbi 签名超时（${timeout}ms）`)), timeout)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * @param data 搜索接口的 `data`
 * @returns 合法 bvid 且带标题的前 20 条，按原序
 */
const readSearchItems = (data: unknown): CardCandidate[] => {
  const result = readPath(data, ['result'])
  if (!Array.isArray(result)) return []
  const items: CardCandidate[] = []
  for (const item of result.slice(0, MAX_SEARCH_ITEMS)) {
    const bvid = readString(item, ['bvid'])
    const title = readString(item, ['title'])
    if (!bvid || !BVID_PATTERN.test(bvid) || !title) continue
    items.push({ bvid, title: stripMarkup(title), author: readString(item, ['author']) ?? '' })
  }
  return items
}

/**
 * 一次搜索 = wbi 签名（nav）+ search 两个请求，都不重试。
 * @param keyword 卡片原标题（trim 后）
 * @returns 搜索结果，或风控 / 失败
 */
const searchBilibiliVideos = async (keyword: string): Promise<SearchOutcome> => {
  // #132：签名走 amagi 的裸 axios，先建 client 才会把代理钉到 axios defaults 上
  getAmagiClient()
  const { timeout } = buildAmagiRequestConfig()
  try {
    // 照 encWbi 删 !'()* 后 encodeURIComponent、键排序；URLSearchParams 把空格编成 +、~ 编成 %7E，发出的串就与签名算的不一致
    const params: Record<string, string> = { keyword, page: '1', search_type: 'video' }
    const query = Object.keys(params).sort().map(key => `${encodeURIComponent(key)}=${encodeURIComponent((params[key] ?? '').replace(/[!'()*]/g, ''))}`).join('&')
    const url = `${SEARCH_URL}?${query}`
    const sign = await signWithTimeout(url, timeout)
    // UA 用 Networks 的随机 UA：它不发 Sec-Ch-Ua，没有两者对不上的 -352 诱因
    const response = await new Networks({
      url: url + sign,
      headers: { Referer: 'https://www.bilibili.com/', Cookie: Config.cookies.bilibili },
      maxRetries: 0,
      timeout
    }).getData<unknown>()
    const code = readPath(response, ['code'])
    // 风控也可能是 code 0 + 只有 v_voucher 的 data，当空结果处理会多重试一次再回「没搜到」
    if (code === -412 || code === -352 || readRiskVoucher(response)) return { status: 'risk' }
    if (code !== 0) {
      kkkLogger.warn(`[B站卡片搜索] 失败：${readString(response, ['message']) ?? '接口返回异常'}（code: ${String(code)}）`)
      return { status: 'failed' }
    }
    return { status: 'ok', items: readSearchItems(readPath(response, ['data'])) }
  } catch (error) {
    if (isRiskError(error)) return { status: 'risk' }
    // 不把 error 交给 logger：两跳的 AxiosError.config.headers 里都带着 Cookie
    kkkLogger.warn(`[B站卡片搜索] 失败：${getErrorMessage(error)}（code: ${toAxiosError(error).response?.status ?? '-'}）`)
    return { status: 'failed' }
  }
}

/**
 * 缓存读写失败只当没缓存，不挡搜索。
 * @returns 缓存句柄；db 不可用时 undefined
 */
const openCardTitleCache = async (): Promise<CardTitleCache | undefined> => {
  try {
    const { getBilibiliDB } = await import('@/module/db/index')
    return await getBilibiliDB()
  } catch (error) {
    kkkLogger.warn(`[B站卡片搜索] 缓存不可用：${getErrorMessage(error)}`)
    return undefined
  }
}

/**
 * 按 QQBot 小程序卡片的标题反查 BV 号：先查缓存，再按限频搜索第一页，唯一完全相等才算命中。
 * @param title 卡片标题（trim 后）
 * @returns 判别联合，`kind` 决定调用方怎么回复
 */
export const resolveCardTitle = async (title: string): Promise<CardResolveResult> => {
  const normalized = normalizeCardTitle(title)
  if (isGenericTitle(normalized)) return { kind: 'none' }
  if (Config.cookies.bilibili === '') return { kind: 'no-cookie' }

  const cache = await openCardTitleCache()
  if (cache) {
    try {
      const cached = await cache.getCardTitleCache(normalized)
      if (cached) return { kind: 'matched', bvid: cached }
    } catch (error) {
      kkkLogger.warn(`[B站卡片搜索] 读缓存失败：${getErrorMessage(error)}`)
    }
  }

  // 检查与写入 lastSearchAt 之间不能有 await，否则并发的两条消息都能过闸
  const now = Date.now()
  if (now - lastSearchAt < SEARCH_INTERVAL_MS) return { kind: 'throttled' }
  lastSearchAt = now

  let outcome = await searchBilibiliVideos(title)
  if (outcome.status === 'ok' && outcome.items.length === 0) {
    // B站空结果是间歇性的，重试算同一次搜索、不重新过闸
    await sleep(EMPTY_RETRY_DELAY_MS)
    lastSearchAt = Date.now()
    outcome = await searchBilibiliVideos(title)
  }
  if (outcome.status === 'risk') return { kind: 'risk' }
  if (outcome.status === 'failed') return { kind: 'failed' }
  if (outcome.items.length === 0) return { kind: 'none' }

  const equal = outcome.items.filter(item => normalizeCardTitle(item.title) === normalized)
  const [only] = equal
  if (only && equal.length === 1 && normalized.length >= MIN_MATCH_LENGTH) {
    try {
      await cache?.putCardTitleCache(normalized, only.bvid)
    } catch (error) {
      kkkLogger.warn(`[B站卡片搜索] 写缓存失败：${getErrorMessage(error)}`)
    }
    return { kind: 'matched', bvid: only.bvid }
  }
  if (equal.length > 1) return { kind: 'candidates', items: equal.slice(0, MAX_CANDIDATES) }
  // 短标题唯一相等不自动命中，但它可能排在第 5 条之后，提到最前免得被截掉
  return { kind: 'candidates', items: [...equal, ...outcome.items.filter(item => item !== only)].slice(0, MAX_CANDIDATES) }
}
