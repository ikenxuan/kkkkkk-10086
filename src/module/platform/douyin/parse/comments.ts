import {
  createEmojiNode,
  createMentionNode,
  createRichTextDocument,
  createSearchKeywordNode,
  matchRichTextLineBreak,
  scanRichText,
  type RichTextDocument,
  type RichTextEmojiDefinition,
  type RichTextMatcher
} from '@kkk/richtext'
import type { DouyinCommentsPayload, RawDouyinComment } from '@/module/platform/douyin/types'
import { processDouyinImageUrl } from '@/module/platform/douyin/shared/work-images'
import Config from '@/module/utils/config/Config'
import { firstUrl } from '@/module/utils/primitives/record'
import { buildAmagiRequestConfig, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import { runWithRiskChallengeHandler } from '@/module/utils/amagi/soft-error'
import type { DouyinComment, DouyinSubComment, ExtraSearchText, RawTextExtra } from '@/module/utils/template-contracts'
import { pickChromiumImageUrl } from '@/module/utils/template-contracts/image-url'
import { kkkLogger } from '@/module/utils/primitives/logger'

/** 表情项 */
export interface DouyinEmoji {
  name?: string
  url?: string
}

/** 评论中的 @ 用户扩展 */
export interface ExtraSecUid {
  sec_uid: string
}

/**
 * 处理结果。`CommentsData` 是扁平数组，直接就是模板 `douyin/comment` 要的那个字段：塞包装对象进去时模板里 `CommentsData.length` 读到 undefined，不崩但静默出一张空评论图。
 */
export interface DouyinCommentResult {
  CommentsData: DouyinComment[]
  /** 评论区里出现过的图片/表情包直链，用于「评论图片收集」转发 */
  image_url: string[]
}

/** 搜索词在正文里的范围 */
interface DouyinSearchToken {
  start: number
  end: number
  text: string
  queryId: string
}

/** 正文里可以匹配的 @ 标记 */
interface DouyinMentionToken {
  text: string
  userId: string
}

const extractMentionSecUids = (textExtra: RawTextExtra[] | undefined): string[] | null => {
  if (!Array.isArray(textExtra) || textExtra.length === 0) return null

  const secUids = textExtra
    .map(item => item?.sec_uid)
    .filter((secUid): secUid is string => Boolean(secUid))

  return secUids.length > 0 ? secUids : null
}

const extractSearchText = (textExtra: RawTextExtra[] | undefined): ExtraSearchText[] | null => {
  if (!Array.isArray(textExtra) || textExtra.length === 0) return null

  const searchItems = textExtra
    .filter(item => Boolean(item?.search_text))
    .map(item => ({
      search_text: item.search_text!,
      search_query_id: item.search_query_id ?? ''
    }))

  return searchItems.length > 0 ? searchItems : null
}

/** 提取正文中的搜索词范围：抖音把高亮词单独放在 `text_extra`，要合回正文解析流程；只保留原文片段与 search_text 完全一致的，避免范围异常把正文切错位 */
const extractSearchTokens = (textExtra: RawTextExtra[] | undefined, text: string): DouyinSearchToken[] => {
  if (!Array.isArray(textExtra) || textExtra.length === 0 || !text) return []

  return textExtra
    .filter((item): item is RawTextExtra & { start: number, end: number, search_text: string } =>
      typeof item?.start === 'number' &&
      typeof item.end === 'number' &&
      typeof item.search_text === 'string' &&
      item.search_text.length > 0 &&
      item.start >= 0 &&
      item.end > item.start &&
      item.end <= text.length
    )
    .map(item => ({
      start: item.start,
      end: item.end,
      text: item.search_text,
      queryId: item.search_query_id ?? ''
    }))
    .filter(item => text.slice(item.start, item.end) === item.text)
    .sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start))
}

interface UserInfoResponse {
  data: { user: { sec_uid?: string, nickname?: string } }
}

/**
 * 按 `sec_uid` 反查当前昵称，生成正文里可匹配的 `@昵称` 标记；昵称长的排前面，避免短昵称先匹配上截断长的。
 * 接口没有历史昵称，改过名的 @ 会匹配不上，只能按纯文本渲染。
 */
const resolveMentionTokens = async (userIds: string[] | null): Promise<DouyinMentionToken[]> => {
  if (!userIds || userIds.length === 0) return []

  const uniqueUserIds = [...new Set(userIds)]

  const mentionTokens = await Promise.all(uniqueUserIds.map(async secUid => {
    try {
      // 失败就按纯文本渲染这个 @，不值得发码等 110 秒、占验证单飞位
      const userInfo = await runWithRiskChallengeHandler(undefined, () => douyinFetcher.fetchUserProfile({
        sec_uid: secUid
      }, buildAmagiRequestConfig())) as UserInfoResponse
      const nickname = userInfo.data.user.nickname?.trim()
      if (!nickname || userInfo.data.user.sec_uid !== secUid) return null
      return { text: `@${nickname}`, userId: secUid }
    } catch (error) {
      kkkLogger.warn(`[抖音] 获取 sec_uid 为 ${secUid} 的用户信息失败，该 @ 按纯文本渲染`, error)
      return null
    }
  }))

  return mentionTokens
    .filter((item): item is DouyinMentionToken => Boolean(item))
    .sort((a, b) => b.text.length - a.text.length)
}

/** 把评论原始文本解析成共享富文本 JSON，刻意不拼 HTML：文本节点由 React 转义，换行 / 表情 / @ / 搜索词各转成对应节点，模板侧只套样式 */
const buildDouyinRichText = async (
  text: string,
  emojiData: RichTextEmojiDefinition[],
  mentionUserIds: string[] | null,
  searchTokens: DouyinSearchToken[] = []
): Promise<RichTextDocument> => {
  const mentionTokens = await resolveMentionTokens(mentionUserIds)
  const emojiTokens = emojiData
    .filter(item => Boolean(item?.name) && Boolean(item?.url))
    .sort((a, b) => b.name.length - a.name.length)

  // 游标单调：越过某个 token 的 start 之后它就再也命中不了，起点落在前一个 token 内部的搜索词因此被静默丢掉
  let searchTokenIndex = 0
  const matchSearchToken: RichTextMatcher = (source, index) => {
    while (searchTokens[searchTokenIndex] && searchTokens[searchTokenIndex]!.start < index) {
      searchTokenIndex += 1
    }

    const token = searchTokens[searchTokenIndex]
    if (!token || token.start !== index) return null
    searchTokenIndex += 1

    return { consumed: token.end - index, node: createSearchKeywordNode(token.text, token.queryId) }
  }

  const matchMention: RichTextMatcher = (source, index) => {
    const matched = mentionTokens.find(item => source.startsWith(item.text, index))
    if (!matched) return null

    return { consumed: matched.text.length, node: createMentionNode(matched.text, matched.userId) }
  }

  const matchEmoji: RichTextMatcher = (source, index) => {
    const matched = emojiTokens.find(item => source.startsWith(item.name, index))
    if (!matched) return null

    return { consumed: matched.name.length, node: createEmojiNode(matched.name, matched.url) }
  }

  // 数组顺序就是同一下标上的优先级：搜索词 > 换行 > @ > 表情
  const nodes = scanRichText(text, [matchSearchToken, matchRichTextLineBreak, matchMention, matchEmoji])

  return createRichTextDocument(nodes, { platform: 'douyin' })
}

const processCommentImages = async (
  images: RawDouyinComment['image_list']
): Promise<{ images: string[], livePhotos: boolean[] }> => {
  const processedImages: string[] = []
  const livePhotos: boolean[] = []
  for (const image of images ?? []) {
    const imageUrl = pickChromiumImageUrl(image.origin_url?.url_list) ?? firstUrl(image.origin_url)
    if (!imageUrl) continue
    // 复用共享 HEIC 转换；探测或转码失败时退回原图地址，避免整批评论图丢失
    const processedImage = (await processDouyinImageUrl(imageUrl)) || imageUrl
    processedImages.push(processedImage)
    livePhotos.push(Boolean(image.live_video))
  }
  return { images: processedImages, livePhotos }
}

/** 把 data URL 换成宿主收得下的 base64:// 直链，其余原样 */
const toSendableImage = (url: string): string =>
  url.startsWith('data:image/jpeg;base64,')
    ? `base64://${url.replace('data:image/jpeg;base64,', '')}`
    : url

interface CommentRepliesResponse {
  data: { comments: RawDouyinComment[] | null }
}

/** 拉取一条评论下的子评论并转成模板要的形状。拉不到返回空数组：子评论是锦上添花，不能让它拖垮整张评论图 */
const fetchReplyComments = async (
  awemeId: string | undefined,
  commentId: string | undefined,
  emojiData: RichTextEmojiDefinition[],
  imageUrls: string[]
): Promise<DouyinSubComment[]> => {
  if (!awemeId || !commentId) return []

  let replyComment: CommentRepliesResponse
  try {
    // 失败就只画主评论，不值得发码等 110 秒、占验证单飞位
    replyComment = await runWithRiskChallengeHandler(undefined, () => douyinFetcher.fetchCommentReplies({
      aweme_id: awemeId,
      comment_id: commentId,
      number: Config.douyin.subCommentLimit
    }, buildAmagiRequestConfig())) as CommentRepliesResponse
  } catch (error) {
    kkkLogger.warn(`[抖音] 获取评论 ${commentId} 的子评论失败，该楼只渲染主评论`, error)
    return []
  }

  const replies = replyComment.data.comments
  if (!replies || replies.length === 0) return []

  const replyComments: DouyinSubComment[] = []
  for (const reply of replies) {
    const replyUserintextlongid = extractMentionSecUids(reply.text_extra)
    const replySearchTokens = extractSearchTokens(reply.text_extra, reply.text)
    const replyRichText = await buildDouyinRichText(reply.text, emojiData, replyUserintextlongid, replySearchTokens)

    const { images: replyImages, livePhotos: replyLivePhotos } = await processCommentImages(reply.image_list)
    const replyStickerUrl = reply.sticker?.animate_url?.url_list?.[0]

    let replyImageList: string[] | null = null
    let replyImageLivePhotos: boolean[] | undefined
    if (replyImages.length > 0) {
      replyImageList = replyImages
      replyImageLivePhotos = replyLivePhotos.some(Boolean) ? replyLivePhotos : undefined
      imageUrls.push(...replyImages.map(toSendableImage))
    } else if (replyStickerUrl) {
      replyImageList = [replyStickerUrl]
      imageUrls.push(replyStickerUrl)
    }

    replyComments.push({
      create_time: reply.create_time,
      nickname: reply.user.nickname ?? '',
      userimageurl: pickChromiumImageUrl(reply.user.avatar_thumb?.url_list) ?? '',
      text: replyRichText,
      digg_count: reply.digg_count,
      ip_label: reply.ip_label ?? '未知',
      text_extra: reply.text_extra ?? [],
      label_text: reply.label_text ?? '',
      image_list: replyImageList,
      imageLivePhotos: replyImageLivePhotos,
      cid: reply.cid ?? '',
      reply_to_reply_id: reply.reply_to_reply_id ?? '',
      reply_to_username: reply.reply_to_username ?? ''
    })
  }

  return replyComments
}

/**
 * @param data 完整的评论数据
 * @param emojidata 处理过后的 emoji 列表
 */
export async function douyinComments (
  data: DouyinCommentsPayload,
  emojidata: RichTextEmojiDefinition[] = []
): Promise<DouyinCommentResult> {
  const commentsData: DouyinComment[] = []
  const imageUrls: string[] = []
  if (data.data.comments === null) return { CommentsData: [], image_url: [] }

  let id = 1
  for (const comment of data.data.comments) {
    const text = comment.text
    // `|| null` 不多余：下游按「有没有贴纸」分支，firstUrl 取不到给的是空串，会当成存在的值落进渲染数据
    const sticker = firstUrl(comment.sticker?.animate_url) || null
    const userintextlongid = extractMentionSecUids(comment.text_extra)
    const search_text = extractSearchText(comment.text_extra)
    const searchTokens = extractSearchTokens(comment.text_extra, text)
    const richText = await buildDouyinRichText(text, emojidata, userintextlongid, searchTokens)

    const { images: processedImages, livePhotos: commentImageLivePhotos } = await processCommentImages(comment.image_list)

    // 收集评论图片与表情包，供「评论图片收集」合并转发
    imageUrls.push(...processedImages.map(toSendableImage))
    if (sticker) imageUrls.push(sticker)

    const replyComments = await fetchReplyComments(comment.aweme_id, comment.cid, emojidata, imageUrls)

    commentsData.push({
      id: id++,
      replyComment: replyComments.length > 0 ? replyComments : undefined,
      cid: comment.cid,
      aweme_id: comment.aweme_id,
      nickname: comment.user.nickname ?? '',
      userimageurl: pickChromiumImageUrl(comment.user.avatar_thumb?.url_list) ?? '',
      text: richText,
      digg_count: comment.digg_count,
      ip_label: comment.ip_label ?? '未知',
      // 时间戳原样透传（秒）：在这里格式化成「3分钟前」，模板拿到字符串再走 fromUnixTime 只会得到 Invalid Date
      create_time: comment.create_time,
      commentimage: processedImages.length > 0 ? processedImages : undefined,
      commentImageLivePhotos: commentImageLivePhotos.some(Boolean) ? commentImageLivePhotos : undefined,
      label_type: comment.label_type ?? -1,
      sticker: sticker ?? undefined,
      status_label: comment.label_list?.[0]?.text ?? undefined,
      is_At_user_id: userintextlongid,
      search_text,
      is_author_digged: comment.is_author_digged ?? false
    })
  }

  // 点赞多的排前面，作者评论再置顶。digg_count 保持数字，格式化成「1.2w」是模板的事，改成字符串后比较会按字典序乱序
  commentsData.sort((a, b) => b.digg_count - a.digg_count)

  const indexLabelTypeOne = commentsData.findIndex(comment => comment.label_type === 1)
  if (indexLabelTypeOne !== -1) {
    const authorComment = commentsData.splice(indexLabelTypeOne, 1)[0]
    if (authorComment) commentsData.unshift(authorComment)
  }

  return {
    CommentsData: commentsData,
    image_url: imageUrls
  }
}
