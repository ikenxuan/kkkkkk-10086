import type { Request, Response } from 'express'

import {
  checkAPIServerAuthKey,
  issueWebSession,
  rotateAPIServerAuthKey,
  verifyWebSession
} from '@/module/server/auth'
import Config from '@/module/utils/config/Config'
import { qqUserAvatarUrl } from '@/module/utils/primitives/avatar'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isRecord } from '@/module/utils/primitives/record'
import type { BotInfo, ConfigChange, GroupBriefInfo, GroupMappingInfo } from '@/types/webui'

import { buildConfigView, planConfigPatch } from './config-view'

type WebRouteHandler = (req: Request, res: Response) => void | Promise<void>

const MAX_BATCH_GROUPS = 200

const extractBearerToken = (req: Request): string => {
  const header = typeof req.headers?.authorization === 'string' ? req.headers.authorization : ''
  return /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim() ?? ''
}

const withWebSession = (handler: WebRouteHandler): WebRouteHandler => async (req, res) => {
  const token = extractBearerToken(req)
  if (!verifyWebSession(token)) {
    res.status(401).json({ ok: false, code: 'KKK_SESSION', message: '会话已失效，请重新登录' })
    return
  }
  await handler(req, res)
}

const qqGroupAvatarFallback = (groupId: string): string =>
  /^\d{5,}$/.test(groupId) ? `https://p.qlogo.cn/gh/${groupId}/${groupId}/640` : ''

const lookupHostBot = (botId: string): Record<string, unknown> | undefined => {
  if (typeof Bot === 'undefined') return undefined
  const direct: unknown = Reflect.get(Bot, botId)
  if (isRecord(direct)) return direct
  const numeric = Number(botId)
  if (Number.isFinite(numeric) && String(numeric) === botId) {
    const byNum: unknown = Reflect.get(Bot, numeric)
    if (isRecord(byNum)) return byNum
  }
  return undefined
}

const readGroupName = (info: unknown, fallbackId: string): string => {
  if (isRecord(info) && typeof info.group_name === 'string' && info.group_name) {
    return info.group_name
  }
  return fallbackId
}

const resolveBotGroupAvatar = (bot: Record<string, unknown>, groupId: string): string => {
  if (typeof bot.pickGroup === 'function') {
    try {
      const picked = (bot.pickGroup as (gid: string | number) => unknown)(Number(groupId) || groupId)
      if (isRecord(picked) && typeof picked.getAvatarUrl === 'function') {
        const url = (picked.getAvatarUrl as () => unknown)()
        if (typeof url === 'string' && url) return url
      }
    } catch {
      // 适配器 pickGroup/getAvatarUrl 失败时退回 QQ 群头像直链
    }
  }
  return qqGroupAvatarFallback(groupId)
}

const resolveBotAvatar = (bot: Record<string, unknown>, botId: string): string => {
  if (typeof bot.avatar === 'string' && bot.avatar) return bot.avatar
  return qqUserAvatarUrl(botId) ?? ''
}

const resolveBotName = (bot: Record<string, unknown>, botId: string): string =>
  typeof bot.nickname === 'string' && bot.nickname ? bot.nickname : botId

/**
 * A0 POST /kkk/v1/session：使用 API 服务密钥换取无状态 WebUI 会话令牌。
 *
 * @param req Express 请求对象
 * @param res Express 响应对象
 */
export const postWebSession = (req: Request, res: Response): void => {
  const rawAuthKey = isRecord(req.body) ? req.body.authKey : undefined
  if (rawAuthKey !== undefined && typeof rawAuthKey !== 'string') {
    res.status(400).json({ ok: false, message: '参数错误：authKey 必须是字符串' })
    return
  }

  const authKey = typeof rawAuthKey === 'string' ? rawAuthKey.trim() : ''
  if (!checkAPIServerAuthKey(authKey)) {
    if (!authKey) {
      res.status(400).json({ ok: false, message: '参数错误：authKey 必须是非空字符串' })
      return
    }
    kkkLogger.warn('[WebUI] POST /kkk/v1/session 登录失败：鉴权密钥校验未通过')
    res.status(401).json({ ok: false, code: 'KKK_LOGIN', message: '鉴权密钥错误' })
    return
  }

  try {
    const data = issueWebSession()
    res.status(200).json({ ok: true, data })
  } catch {
    kkkLogger.error('[WebUI] POST /kkk/v1/session 签发会话令牌失败')
    res.status(500).json({ ok: false, message: '签发会话令牌失败' })
  }
}

/**
 * A1 GET /kkk/v1/config：读取 WebUI 配置视图。
 *
 * @param req Express 请求对象
 * @param res Express 响应对象
 */
export const getWebConfig: WebRouteHandler = withWebSession(async (_req, res) => {
  try {
    const data = await buildConfigView()
    res.status(200).json({ ok: true, data })
  } catch {
    kkkLogger.error('[WebUI] GET /kkk/v1/config 读取配置视图失败')
    res.status(500).json({ ok: false, message: '读取配置失败' })
  }
})

/**
 * A2 PATCH /kkk/v1/config：按叶校验并写回配置，改动 pushlist 时同步数据库。
 *
 * @param req Express 请求对象
 * @param res Express 响应对象
 */
export const patchWebConfig: WebRouteHandler = withWebSession(async (req, res) => {
  const rawChanges = isRecord(req.body) ? req.body.changes : undefined
  if (!Array.isArray(rawChanges)) {
    res.status(400).json({ ok: false, message: '参数错误：changes 必须是数组', invalid: [] })
    return
  }

  const invalidShape: Array<{ path: string; reason: string }> = []
  const changes: ConfigChange[] = []
  for (let i = 0; i < rawChanges.length; i++) {
    const item = rawChanges[i]
    if (
      !isRecord(item) ||
      !Array.isArray(item.path) ||
      item.path.length === 0 ||
      !item.path.every((seg): seg is string => typeof seg === 'string' && seg.length > 0)
    ) {
      invalidShape.push({ path: `[${i}]`, reason: 'path 必须是非空字符串数组' })
      continue
    }
    changes.push({ path: item.path, value: item.value })
  }

  if (invalidShape.length > 0) {
    res.status(400).json({ ok: false, message: '参数错误：changes 项格式不正确', invalid: invalidShape })
    return
  }

  const plan = planConfigPatch(changes)
  if (!plan.ok) {
    res.status(400).json({
      ok: false,
      message: '配置校验失败',
      invalid: plan.errors.map(err => ({ path: err.path.join('.'), reason: err.message }))
    })
    return
  }

  const written: string[] = []
  const failed: Array<{ path: string; reason: string }> = []
  let pushlistChanged = false

  for (const [file, leaves] of plan.plans.entries()) {
    const ok = Config.modifyLeaves(file, leaves)
    const leafPaths = Object.keys(leaves).map(leaf => `${file}.${leaf}`)
    if (ok) {
      written.push(...leafPaths)
      if (file === 'pushlist') pushlistChanged = true
    } else {
      kkkLogger.error(`[WebUI] PATCH /kkk/v1/config 写入 ${file}.yaml 失败`)
      for (const p of leafPaths) {
        failed.push({ path: p, reason: `写入 ${file}.yaml 失败` })
      }
    }
  }

  if (pushlistChanged) {
    try {
      await Config.syncConfigToDatabase()
    } catch {
      kkkLogger.error('[WebUI] PATCH /kkk/v1/config 同步推送列表到数据库失败')
      failed.push({ path: 'pushlist', reason: '同步推送列表到数据库失败' })
    }
  }

  if (failed.length > 0) {
    res.status(500).json({
      ok: false,
      message: '部分配置文件写入失败',
      written,
      failed
    })
    return
  }

  res.status(200).json({ ok: true, data: { written } })
})

/**
 * A3 POST /kkk/v1/auth-key/rotate：轮换 API 服务密钥并为当前调用方签发新会话令牌。
 *
 * @param req Express 请求对象
 * @param res Express 响应对象
 */
export const postRotateAuthKey: WebRouteHandler = withWebSession((_req, res) => {
  if (!rotateAPIServerAuthKey()) {
    res.status(500).json({ ok: false, message: '轮换鉴权密钥失败，请检查 app.yaml 写权限' })
    return
  }

  try {
    const data = issueWebSession()
    res.status(200).json({ ok: true, data })
  } catch {
    kkkLogger.error('[WebUI] POST /kkk/v1/auth-key/rotate 签发新会话令牌失败')
    res.status(500).json({ ok: false, message: '签发新会话令牌失败' })
  }
})

/**
 * A4 GET /kkk/v1/bots：列出宿主当前在线 Bot。
 *
 * @param req Express 请求对象
 * @param res Express 响应对象
 */
export const getWebBots: WebRouteHandler = withWebSession((_req, res) => {
  const bots: BotInfo[] = []
  const uins = typeof Bot !== 'undefined' && Array.isArray(Bot.uin) ? Bot.uin : []

  for (const rawUin of uins) {
    const id = String(rawUin)
    const bot = lookupHostBot(id)
    if (!bot) continue
    bots.push({
      id,
      name: resolveBotName(bot, id),
      avatar: resolveBotAvatar(bot, id),
      isOnline: true
    })
  }

  res.status(200).json({ ok: true, data: bots })
})

/**
 * A5 GET /kkk/v1/bots/:botId/groups：列出指定 Bot 的群聊列表。
 *
 * @param req Express 请求对象
 * @param res Express 响应对象
 */
export const getWebBotGroups: WebRouteHandler = withWebSession((req, res) => {
  const botId = String(req.params?.botId ?? '')
  const bot = lookupHostBot(botId)
  if (!bot) {
    res.status(404).json({ ok: false, message: 'Bot 不在线或不存在' })
    return
  }

  const groups: GroupBriefInfo[] = []
  if (bot.gl instanceof Map) {
    for (const [rawGid, rawInfo] of bot.gl.entries()) {
      const id = String(rawGid)
      groups.push({
        id,
        name: readGroupName(rawInfo, id),
        avatar: resolveBotGroupAvatar(bot, id)
      })
    }
  }

  res.status(200).json({ ok: true, data: groups })
})

/**
 * A6 POST /kkk/v1/groups/batch：批量解析推送目标的群聊与 Bot 展示信息。
 *
 * @param req Express 请求对象
 * @param res Express 响应对象
 */
export const postWebGroupsBatch: WebRouteHandler = withWebSession((req, res) => {
  const rawGroups = isRecord(req.body) ? req.body.groups : undefined
  if (!Array.isArray(rawGroups) || rawGroups.length > MAX_BATCH_GROUPS) {
    res.status(400).json({ ok: false, message: `参数错误：groups 必须是长度不超过 ${MAX_BATCH_GROUPS} 的数组` })
    return
  }

  const results: GroupMappingInfo[] = rawGroups.map(item => {
    const groupId = isRecord(item) && item.groupId !== undefined ? String(item.groupId) : ''
    const botId = isRecord(item) && item.botId !== undefined ? String(item.botId) : ''
    const bot = lookupHostBot(botId)

    if (!bot) {
      return {
        groupId,
        botId,
        groupName: groupId,
        groupAvatar: qqGroupAvatarFallback(groupId),
        botName: botId,
        botAvatar: qqUserAvatarUrl(botId) ?? '',
        isOnline: false
      }
    }

    let groupInfo: unknown
    if (bot.gl instanceof Map) {
      groupInfo = bot.gl.get(groupId) ?? bot.gl.get(Number(groupId) || groupId)
    }

    return {
      groupId,
      botId,
      groupName: readGroupName(groupInfo, groupId),
      groupAvatar: resolveBotGroupAvatar(bot, groupId),
      botName: resolveBotName(bot, botId),
      botAvatar: resolveBotAvatar(bot, botId),
      isOnline: true
    }
  })

  res.status(200).json({ ok: true, data: results })
})
