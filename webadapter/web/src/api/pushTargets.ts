import type { BotInfo, GroupBriefInfo, GroupMappingInfo } from '@/types/webui'

import { hostRequest } from '../host/request'

export type { BotInfo, GroupBriefInfo, GroupMappingInfo }

export const getPushBots = async (): Promise<BotInfo[]> => {
  return hostRequest<BotInfo[]>('GET', '/kkk/v1/bots', undefined, {
    fallbackMessage: '获取 Bot 列表失败'
  })
}

export const getPushBotGroups = async (botId: string): Promise<GroupBriefInfo[]> => {
  return hostRequest<GroupBriefInfo[]>('GET', `/kkk/v1/bots/${encodeURIComponent(botId)}/groups`, undefined, {
    fallbackMessage: '获取群列表失败'
  })
}

export const getPushMappingsBatch = async (
  items: Array<{ groupId: string; botId: string }>
): Promise<GroupMappingInfo[]> => {
  return hostRequest<GroupMappingInfo[]>(
    'POST',
    '/kkk/v1/groups/batch',
    { items },
    { fallbackMessage: '批量获取群聊映射信息失败' }
  )
}
