/**
 * 配置相关 API 接口
 */
import type { ConfigChange } from '../types/api'
import type { ConfigType } from '../types/config'
import { hostRequest, type SessionTokenData } from '../host/request'

/** API 基础 URL */
const API_BASE_URL = '/kkk/v1'

/**
 * 获取配置视图
 */
export const getConfig = async (): Promise<ConfigType> => {
  return hostRequest<ConfigType>('GET', `${API_BASE_URL}/config`, undefined, {
    fallbackMessage: '获取配置失败'
  })
}

/**
 * 按叶子路径提交配置变更
 */
export const patchConfig = async (changes: ConfigChange[]): Promise<{ written: string[] }> => {
  return hostRequest<{ written: string[] }>(
    'PATCH',
    `${API_BASE_URL}/config`,
    { changes },
    { fallbackMessage: '保存配置失败' }
  )
}

/**
 * 重新生成 API 服务密钥并获取新会话令牌
 */
export const rotateAuthKey = async (): Promise<SessionTokenData> => {
  return hostRequest<SessionTokenData>(
    'POST',
    `${API_BASE_URL}/auth-key/rotate`,
    undefined,
    { fallbackMessage: '重新生成 API 密钥失败' }
  )
}
