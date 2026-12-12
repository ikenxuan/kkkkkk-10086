/**
 * API 服务的鉴权。
 *
 * 密钥留空时自动生成并写回 `config/config/app.yaml`：让用户自己去想一串随机串、
 * 再手抄进 yaml，实际结果只会是没人配、端口一直那么开着。
 *
 * 守卫只挂 `/api` 与 `/amagi/api`。那两组路由会把用户的 cookie 带去上游平台，
 * 露出去等于把账号交出去；而 `/kkk/v1/stream`、`/kkk/v1/video` 与 `/kkk/ssr/video`
 * 下面那几条是发在聊天里给人点开看的预览页，加上鉴权反而用不了。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { RequestHandler } from 'express'
import Config from '@/module/utils/config/Config'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { sendUnauthorized } from './response'

/**
 * `Config.modify` 拒写时用的进程内密钥。
 *
 * 用户 yaml 解析不动时写回必然失败，每次都现生成一把新的等于让刚发出去的二维码立刻失效；
 * 每一代热重载都从空串重来；写回成功或选用有效配置时清空，避免配置清空后旧密钥复活。
 */
let fallbackKey = ''

/** 48 个十六进制字符 */
const generateAuthKey = (): string => randomBytes(24).toString('hex')

/**
 * 先各自摘要再比较：`timingSafeEqual` 要求两段等长，而按字符逐位比会漏出密钥长度的时序侧信道。
 * @param provided 请求带来的密钥
 * @param expected 当前生效的密钥
 * @returns 两者一致时为 true
 */
const isSameKey = (provided: string, expected: string): boolean =>
  timingSafeEqual(
    createHash('sha256').update(provided).digest(),
    createHash('sha256').update(expected).digest()
  )

/**
 * 选用有效配置时清空旧临时值，不生成密钥、不写盘。
 * @returns 配置里的值，否则为尚未退出的临时密钥；都没有时为空串
 */
export const resolveAPIServerAuthKey = (): string => {
  const configured = Config.app.APIServerAuthKey
  if (typeof configured === 'string' && configured.trim()) {
    fallbackKey = ''
    return configured.trim()
  }
  return fallbackKey
}

/**
 * 拿到一把可用的密钥，空值时生成并写回配置。
 *
 * 写回失败时保留临时密钥供同代复用；写回成功后只依赖配置，不留旧值兜底。
 * @returns 当前生效的 API 服务密钥
 */
export const ensureAPIServerAuthKey = (): string => {
  const current = resolveAPIServerAuthKey()
  if (current) return current

  const generated = generateAuthKey()
  fallbackKey = generated
  if (Config.modify('app', 'APIServerAuthKey', generated)) {
    fallbackKey = ''
    kkkLogger.mark('[API 服务] 已生成鉴权密钥并写入 config/config/app.yaml')
  } else {
    kkkLogger.warn('[API 服务] 鉴权密钥写回 app.yaml 失败，本次运行使用临时密钥，重启后会变化')
  }
  return generated
}

/**
 * 逐请求读密钥，好让锅巴里改完立即生效。
 *
 * 读不到密钥时一律拒绝：密钥由 #kkk登录 生成或用户手填，两者都没有就是空，空密钥放行等于把接口敞开
 * @returns 可直接 `app.use` 的守卫
 */
export const createApiAuthGuard = (): RequestHandler => (req, res, next) => {
  const expected = resolveAPIServerAuthKey()
  if (!expected) {
    res.setHeader('WWW-Authenticate', 'Bearer')
    sendUnauthorized(res, 'API 服务未配置鉴权密钥，已拒绝访问')
    return
  }

  const header = req.headers.authorization ?? ''
  const provided = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim() ?? ''
  if (!provided || !isSameKey(provided, expected)) {
    res.setHeader('WWW-Authenticate', 'Bearer')
    sendUnauthorized(res, '鉴权失败：请在 Authorization 头里带上 Bearer 密钥')
    return
  }

  next()
}
