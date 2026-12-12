import { clearAuthTokens, getAccessToken, setAuthTokens } from '../auth/token'
import { getCurrentHost } from './detect'

export interface PartialFailureItem {
  path: string
  reason: string
}

export interface ApiRequestError extends Error {
  status?: number
  code?: string
  written?: string[]
  failed?: PartialFailureItem[]
  invalid?: PartialFailureItem[]
}

export interface SessionTokenData {
  token: string
  expiresAt: number
}

interface RawEnvelope<T = unknown> {
  ok?: boolean
  code?: string
  data?: T
  message?: string
  error?: string
  written?: string[]
  failed?: PartialFailureItem[]
  invalid?: PartialFailureItem[]
}

const HOST_SESSION_EXPIRED_MESSAGE = '宿主登录已失效，请刷新宿主页面后重新登录'

const buildError = (
  message: string,
  extra?: Pick<ApiRequestError, 'status' | 'code' | 'written' | 'failed' | 'invalid'>
): ApiRequestError => {
  const err = new Error(message) as ApiRequestError
  if (extra) {
    if (extra.status !== undefined) err.status = extra.status
    if (extra.code !== undefined) err.code = extra.code
    if (extra.written !== undefined) err.written = extra.written
    if (extra.failed !== undefined) err.failed = extra.failed
    if (extra.invalid !== undefined) err.invalid = extra.invalid
  }
  return err
}

/**
 * 发起指向插件后端的原生 fetch 请求。
 * 每次调用时动态读取 globalThis.fetch，确保兼容 guoba-next 的 fetch shim。
 *
 * @param method HTTP 方法
 * @param path 以 /kkk/v1/... 开头的接口路径
 * @param body 可选的 JSON 请求体
 * @param options 附加选项（是否跳过 Authorization 头）
 * @returns 解包后的响应 data
 */
export const hostRequest = async <T>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  options?: { skipAuth?: boolean; fallbackMessage?: string }
): Promise<T> => {
  const host = getCurrentHost()
  const url = `${host.apiBase}${path}`
  const headers: Record<string, string> = {
    ...host.headers
  }

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }

  if (!options?.skipAuth) {
    const token = getAccessToken()
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }
  }

  // 每次调用时读取 globalThis.fetch，不缓存引用以兼容 guoba-next 的 head shim
  const fetchImpl = globalThis.fetch
  const response = await fetchImpl(url, {
    method,
    headers,
    credentials: 'same-origin',
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  })

  let payload: RawEnvelope<T> | null = null
  try {
    payload = (await response.json()) as RawEnvelope<T>
  } catch {
    payload = null
  }

  if (response.status === 401) {
    if (payload?.code === 'KKK_SESSION') {
      clearAuthTokens()
      throw buildError(payload.message || '会话已失效，请重新登录', {
        status: 401,
        code: 'KKK_SESSION'
      })
    }
    if (payload?.code === 'KKK_LOGIN') {
      throw buildError(payload.message || 'API 服务密钥无效', {
        status: 401,
        code: 'KKK_LOGIN'
      })
    }
    // 宿主自身的 401（如 QQBot / guoba-next 会话过期）：不清本插件令牌
    throw buildError(HOST_SESSION_EXPIRED_MESSAGE, {
      status: 401,
      code: payload?.code
    })
  }

  if (!response.ok || payload?.ok === false) {
    throw buildError(
      payload?.message || payload?.error || options?.fallbackMessage || `请求失败（HTTP ${response.status}）`,
      {
        status: response.status,
        code: payload?.code,
        written: payload?.written,
        failed: payload?.failed,
        invalid: payload?.invalid
      }
    )
  }

  return payload?.data as T
}

/**
 * 使用 API 服务密钥登录并换取插件会话令牌。
 *
 * @param authKey 用户输入的 API 服务密钥
 * @returns 登录成功的会话令牌与过期时间戳
 */
export const loginWithAuthKey = async (authKey: string): Promise<SessionTokenData> => {
  const trimmed = authKey.trim()
  if (!trimmed) {
    throw buildError('请输入 API 服务密钥')
  }

  const data = await hostRequest<SessionTokenData>(
    'POST',
    '/kkk/v1/session',
    { authKey: trimmed },
    { skipAuth: true, fallbackMessage: '登录失败，请检查 API 服务密钥' }
  )

  if (!data?.token) {
    throw buildError('登录响应缺少会话令牌')
  }

  setAuthTokens({
    accessToken: data.token,
    expiresAt: data.expiresAt
  })
  return data
}
