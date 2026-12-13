import { Render } from '@/module/utils/render/Render'
import { buildAmagiRequestConfig } from '@/module/utils/amagi/amagi-client'
import { type ParseAttempt, parseSucceeded } from '@/module/utils/parse/parse-outcome'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { getSentMessageIds } from '@/module/utils/primitives/send-result'
import { pickChromiumImageUrl } from '@/module/utils/template-contracts/image-url'
import {
  buildEpisodeKeyboardRows,
  buildEpisodeSelectionText,
  createEpisodeSession,
  EPISODE_SELECTION_PAGE_SIZE,
  EPISODE_SELECTION_TTL_SECONDS,
  episodeSelectionOwner,
  episodeSelectionScope,
  notifyEpisodeSelectionTimeout,
  resolveSelectionMode,
  type EpisodeSelectionEventIds,
  type EpisodeSelectionMode,
  type EpisodeSession
} from '@/module/platform/common/episode-selection'
import { narrowApiResponse } from './content-guard'
import type { DouyinConstructorData, DouyinMixResponse, DouyinParseBranchIo } from '@/module/platform/douyin/types'

/** 单次最多拉的集数；amagi 每页 20 条自动翻页，200 集是 10 次串行签名请求 */
const MIX_EPISODE_LIMIT = 200

/**
 * 把合集作品列表整理成 `douyin/mix` 模板的数据，页码字段取第 1 页。
 * @param awemeList 接口返回的合集作品，顺序不限
 * @param selectionMode 选集交互方式
 * @returns `DouyinMixData`；剧集按集号倒序，最新一集在前
 * @throws 列表为空（合集已删或设为私密）
 */
export const buildDouyinMixPayload = (awemeList: NonNullable<DouyinMixResponse['data']['aweme_list']>, selectionMode: EpisodeSelectionMode) => {
  const first = awemeList[0]
  if (!first) {
    throw new Error('获取合集作品列表失败，可能是因为该合集已被删除或设置为私密。')
  }
  const { mix_info: mixInfo, author } = first
  // 只有短剧带计划总集数 total_episode，普通合集只有 updated_to_episode
  const total = mixInfo.statis.total_episode
  const isPlaylet = typeof total === 'number'
  const episodes = awemeList.map(aweme => ({
    episode: aweme.mix_info.statis.current_episode,
    aweme_id: aweme.aweme_id,
    // 末尾的话题标签对选集没用
    title: aweme.desc.replace(/#\S+/g, '').trim(),
    duration: aweme.video.duration,
    cover: pickChromiumImageUrl(aweme.video.cover?.url_list) ?? '',
    originCover: pickChromiumImageUrl(aweme.video.origin_cover?.url_list) ?? ''
  })).sort((a, b) => b.episode - a.episode)
  return {
    kind: isPlaylet ? 'playlet' as const : 'collection' as const,
    mix_name: mixInfo.mix_name,
    image_url: pickChromiumImageUrl(mixInfo.cover_url.url_list) ?? '',
    // 短剧每集文案都是同一段剧情简介；普通合集每集文案就是各自的标题，没有合集级简介
    desc: isPlaylet ? (episodes[0]?.title ?? '') : '',
    total_episode: isPlaylet ? total : mixInfo.statis.updated_to_episode,
    updated_to_episode: mixInfo.statis.updated_to_episode,
    author: {
      nickname: author.nickname,
      avatar: pickChromiumImageUrl(author.avatar_thumb.url_list) ?? '',
      short_id: author.unique_id === '' ? author.short_id : author.unique_id,
      follower_count: author.follower_count,
      verified: !!author.custom_verify || !!author.enterprise_verify_reason
    },
    statistics: {
      play_count: awemeList.reduce((sum, aweme) => sum + aweme.statistics.play_count, 0),
      digg_count: awemeList.reduce((sum, aweme) => sum + aweme.statistics.digg_count, 0),
      collect_count: awemeList.reduce((sum, aweme) => sum + aweme.statistics.collect_count, 0)
    },
    episodes,
    timeoutSeconds: EPISODE_SELECTION_TTL_SECONDS,
    selectionMode,
    posterPage: 1,
    posterPageSize: EPISODE_SELECTION_PAGE_SIZE
  }
}

/**
 * 合集支线（短剧与普通合集）：拉作品列表、建选集会话、发第 1 页海报。
 * @param data getid 的解析结果，这里只读 mix_id
 * @param io 发送与拼消息用的宿主能力，另带适配器名与本次的强制烧弹幕标记
 * @returns 选集会话；海报发送失败也照样返回（照上游保留会话，用户随后发集数仍能选上）
 */
export const runDouyinMixWork = async (
  data: DouyinConstructorData,
  io: DouyinParseBranchIo & {
    // 会话 scope 与发起人要读这三个键，DouyinRuntimeEvent 没声明它们（同 BilibiliEvent 的补法）
    e: DouyinParseBranchIo['e'] & EpisodeSelectionEventIds
    botadapter: string
    forceBurnDanmaku: boolean
  }
): Promise<ParseAttempt<EpisodeSession>> => {
  const response = narrowApiResponse<DouyinMixResponse>(await io.amagi.douyin.fetchMixAweme({
    mix_id: data.mix_id ?? '',
    number: MIX_EPISODE_LIMIT
  }, buildAmagiRequestConfig()), '合集作品列表')
  // 截断照样是成功信封：不打这行，用户看到缺集、日志里却没有风控痕迹
  const incomplete = response.meta?.incomplete
  if (incomplete) {
    kkkLogger.warn(`[抖音合集] ${data.mix_id} 翻页中途失败，只拿到 ${response.data.aweme_list?.length ?? 0} 集：kind=${incomplete.kind} code=${incomplete.code} ${incomplete.message}`)
  }
  const mode = resolveSelectionMode(io.botadapter, io.e)
  const isGroup = Boolean(io.e.isGroup || io.e.group_id)
  const payload = buildDouyinMixPayload(response.data.aweme_list ?? [], mode)
  // 下面闭包不许提 response：同作用域闭包共享上下文，提了整份原始 aweme_list 就跟着会话活到过期
  const session = createEpisodeSession({
    scope: episodeSelectionScope(io.e),
    platform: 'douyin-mix',
    title: payload.mix_name,
    mode,
    ownerId: episodeSelectionOwner(io.e),
    forceBurnDanmaku: io.forceBurnDanmaku,
    // total_episode 为 0 的短剧只有 updated_to_episode 可信
    totalEpisodes: Math.max(payload.total_episode, payload.updated_to_episode),
    // 短剧每集文案相同，不带 label，选中时回退到合集名
    episodes: payload.episodes.map(item => payload.kind === 'playlet'
      ? { episode: item.episode, target: item.aweme_id }
      : { episode: item.episode, target: item.aweme_id, label: item.title }),
    renderPage: page => Render('douyin/mix', { ...payload, posterPage: page }),
    compose: (poster, page, s) => io.mkMsg([...poster, buildEpisodeSelectionText(s, page)], mode === 'button' ? buildEpisodeKeyboardRows(s, page) : []),
    onTimeout: s => notifyEpisodeSelectionTimeout(io.send, s, isGroup)
  })
  const sentAt = Date.now()
  const res = await io.send(await session.buildReply(1))
  session.recordMessage(getSentMessageIds(res), sentAt)
  return parseSucceeded(session)
}
