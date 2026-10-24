import axios from 'axios'
import type { XiaohongshuNoteId } from './types'
import { parseSucceeded, parseUnresolved, type ParseAttempt } from '@/module/utils/parse/parse-outcome'
import { kkkLogger } from '@/module/utils/primitives/logger'

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const normalizeRedirectPath = (value: string): string =>
  /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(value) ? value : safeDecode(value)

const findRedirectPath = (link: string): string | undefined => {
  try {
    const url = new URL(link)
    const redirectPath = url.searchParams.get('redirectPath')
    if (redirectPath) return normalizeRedirectPath(redirectPath)
  } catch {
    // URL 不完整时落到下面的正则兜底
  }

  const redirectPath = /[?&]redirectPath=([^&#]+)/.exec(link)?.[1]
  return redirectPath ? normalizeRedirectPath(redirectPath) : undefined
}

export const resolveEffectiveLink = (link: string): string => {
  const redirectPath = findRedirectPath(link)
  if (redirectPath) return redirectPath

  const normalizedLink = safeDecode(link)
  const normalizedRedirectPath = normalizedLink === link ? undefined : findRedirectPath(normalizedLink)
  if (normalizedRedirectPath) return normalizedRedirectPath
  return normalizedLink
}

const describeLink = (link: string): string => {
  try {
    const url = new URL(link)
    return `${url.origin}${url.pathname}`
  } catch {
    return link.split(/[?#]/, 1)[0] || '<invalid-url>'
  }
}

const pickToken = (link: string): string | undefined => {
  try {
    const url = new URL(link)
    const queryToken = url.searchParams.get('xsec_token') || url.searchParams.get('XSEC_TOKEN')
    if (queryToken) return queryToken
    const hashToken = /(?:^|[?&#])(?:xsec_token|XSEC_TOKEN)=([^&#]+)/.exec(url.hash)?.[1]
    return hashToken ? safeDecode(hashToken) : undefined
  } catch {
    const token = /(?:^|[?&#])(?:xsec_token|XSEC_TOKEN)=([^&#]+)/.exec(link)?.[1]
    return token ? safeDecode(token) : undefined
  }
}

/** 与 supported-links 注册表的小红书 hosts 一致；不直接引注册表是因为它静态带着 Config */
const XIAOHONGSHU_HOST_SUFFIXES = ['xiaohongshu.com', 'xhslink.com', 'xhslink.cn']

/**
 * 短链展开前的主机校验：axios 会跟随重定向，不拦的话消息里伪装成小红书链接的内网地址也会被请求（SSRF）。
 * @param url 待展开的链接
 * @returns 主机是小红书自家域名或其子域时为 true；解析不了的串为 false
 */
const isXiaohongshuHost = (url: string): boolean => {
  try {
    const hostname = new URL(url).hostname.toLowerCase()
    return XIAOHONGSHU_HOST_SUFFIXES.some(suffix => hostname === suffix || hostname.endsWith(`.${suffix}`))
  } catch {
    return false
  }
}

/**
 * 解析小红书分享链接，提取笔记 ID 与 xsec_token。
 * @param url 小红书分享链接
 * @param log 是否打印解析结果
 */
export const getXiaohongshuID = async (url: string, log = true): Promise<ParseAttempt<XiaohongshuNoteId>> => {
  if (!isXiaohongshuHost(url)) {
    return parseUnresolved(`链接不是小红书域名，不展开；input=${describeLink(url)}`)
  }
  const response = await axios.get(url, {
    maxRedirects: 5,
    headers: {
      'User-Agent': 'Apifox/1.0.0 (https://apifox.com)'
    }
  }) as { request?: { res?: { responseUrl?: string } } }

  const longLink = response?.request?.res?.responseUrl || url
  const effectiveLink = resolveEffectiveLink(longLink)
  const normalizedLink = safeDecode(longLink)
  const normalizedInput = safeDecode(url)
  const token = pickToken(effectiveLink) || pickToken(normalizedLink) || pickToken(normalizedInput)
  const noteId = /xiaohongshu\.com\/(?:discovery\/item|explore)\/([0-9a-zA-Z]+)/.exec(effectiveLink)?.[1] ||
    /[?&]target_note_id=([0-9a-zA-Z]+)/.exec(effectiveLink)?.[1] ||
    /[?&]target_note_id=([0-9a-zA-Z]+)/.exec(normalizedLink)?.[1] ||
    /xiaohongshu\.com\/(?:discovery\/item|explore)\/([0-9a-zA-Z]+)/.exec(normalizedInput)?.[1]

  if (!noteId) {
    return parseUnresolved(`无法从链接中提取小红书笔记ID；note_id=missing；input=${describeLink(url)}；resolved=${describeLink(longLink)}`)
  }

  const result: XiaohongshuNoteId = {
    type: 'note',
    note_id: noteId,
    xsec_token: token
  }

  if (log) kkkLogger.debug(`[小红书] 链接解析结果: ${JSON.stringify(result)}`)
  return parseSucceeded(result)
}
