const tokenKeys = {
  accessToken: 'kkkkkk-10086:accessToken',
  expiresAt: 'kkkkkk-10086:expiresAt'
} as const

export const authChangedEventName = 'kkk-auth-changed'

/**
 * 获取当前浏览器保存的插件会话令牌。
 */
export const getAccessToken = (): string | null => localStorage.getItem(tokenKeys.accessToken)

/**
 * 获取当前会话令牌的过期时间戳（毫秒）。
 */
export const getTokenExpiresAt = (): number | null => {
  const raw = localStorage.getItem(tokenKeys.expiresAt)
  if (!raw) return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * 判断当前浏览器是否已有可用的插件登录态。
 */
export const hasAuthToken = (): boolean => {
  const token = getAccessToken()
  if (!token) return false
  const expiresAt = getTokenExpiresAt()
  if (expiresAt !== null && Date.now() >= expiresAt) {
    return false
  }
  return true
}

/**
 * 保存插件会话令牌与过期时间，并通知应用更新登录态。
 */
export const setAuthTokens = (tokens: { accessToken: string; expiresAt?: number }): void => {
  localStorage.setItem(tokenKeys.accessToken, tokens.accessToken)
  if (tokens.expiresAt !== undefined) {
    localStorage.setItem(tokenKeys.expiresAt, String(tokens.expiresAt))
  } else {
    localStorage.removeItem(tokenKeys.expiresAt)
  }
  window.dispatchEvent(new Event(authChangedEventName))
}

/**
 * 更新访问令牌并通知应用重新检查登录态。
 */
export const setAccessToken = (token: string): void => {
  localStorage.setItem(tokenKeys.accessToken, token)
  window.dispatchEvent(new Event(authChangedEventName))
}

/**
 * 清除插件登录态并通知应用回到登录页。
 */
export const clearAuthTokens = (): void => {
  localStorage.removeItem(tokenKeys.accessToken)
  localStorage.removeItem(tokenKeys.expiresAt)
  window.dispatchEvent(new Event(authChangedEventName))
}
