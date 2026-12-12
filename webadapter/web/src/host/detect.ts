export type HostKind = 'guoba' | 'qqbot' | 'dev'

export interface GuobaInjectedGlobals {
  apiBase?: string
  token?: string
}

export interface HostContext {
  kind: HostKind
  apiBase: string
  headers: Record<string, string>
}

const stripTrailingSlash = (value: string): string => value.replace(/\/+$/, '')

/**
 * 按 iframe query 参数与注入全局对象识别当前宿主环境。
 * 规则：__apiBase 优先判定为 guoba；其次 __webBase 判定为 qqbot；否则为 dev。
 * 不把原始 search 串或 token 写入任何非 headers 字段。
 *
 * @param search location.search 字符串
 * @param guobaGlobals 可选的 window.__GUOBA__ 注入对象
 * @returns 宿主类型、API 基址与宿主鉴权请求头
 */
export const detectHost = (search: string, guobaGlobals?: GuobaInjectedGlobals): HostContext => {
  const params = new URLSearchParams(search)
  const apiBaseParam = params.get('__apiBase')?.trim()
  const webBaseParam = params.get('__webBase')?.trim()

  if (apiBaseParam) {
    const token = params.get('token')?.trim() || guobaGlobals?.token?.trim() || ''
    const headers: Record<string, string> = {}
    if (token) {
      headers['guoba-access-token'] = token
    }
    return {
      kind: 'guoba',
      apiBase: stripTrailingSlash(apiBaseParam),
      headers
    }
  }

  if (webBaseParam) {
    return {
      kind: 'qqbot',
      apiBase: `${stripTrailingSlash(webBaseParam)}/api`,
      headers: {}
    }
  }

  return {
    kind: 'dev',
    apiBase: '',
    headers: {}
  }
}

/**
 * 读取当前浏览器窗口的宿主上下文。
 *
 * @returns 当前窗口的宿主上下文
 */
export const getCurrentHost = (): HostContext => {
  const search = typeof window !== 'undefined' ? window.location.search : ''
  const guobaGlobals = typeof window !== 'undefined'
    ? (window as unknown as { __GUOBA__?: GuobaInjectedGlobals }).__GUOBA__
    : undefined
  return detectHost(search, guobaGlobals)
}
