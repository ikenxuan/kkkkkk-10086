import type { CookiesConfig } from './cookies'

export interface ProxyAuth {
  username: string
  password: string
}

export interface ProxyConfig {
  switch: boolean
  host: string
  port: string
  /** 代理协议类型，http 或 https */
  protocol: string
  auth: ProxyAuth
}

/**
 * 交给请求层的 proxy 形状。不走代理时必须是 `false`：`ProxyConfig` 本身是个真值对象，
 * axios 会当成「有代理」，空的鉴权字段当场报 `ERR_BAD_OPTION | Invalid proxy authorization`。
 */
export type ResolvedProxy = false | {
  host: string
  port: number
  protocol: string
  auth: ProxyAuth
}

export interface RequestConfig {
  /** 请求超时时间，单位毫秒 */
  timeout: number
  'User-Agent': string
  proxy: ProxyConfig
}

/** `Config.amagi` 合成的配置：request 与 cookies 两份 yaml 加上 app 里的 API 服务开关，没有对应的单份 yaml */
export interface AmagiConfig {
  timeout?: number
  'User-Agent'?: string
  proxy?: ResolvedProxy
  cookies: CookiesConfig
  APIServer?: boolean
  APIServerMount?: boolean
  APIServerPort?: number
}
