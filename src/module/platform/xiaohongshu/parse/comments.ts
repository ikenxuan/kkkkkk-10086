import {
  createEmojiNode,
  createLineBreakNode,
  createMentionNode,
  createRichTextDocument,
  createTextNode,
  createTopicNode,
  createWebLinkNode,
  type RichTextDocument,
  type RichTextNode
} from '@kkk/richtext'
import type { XiaohongshuAtUser, XiaohongshuComment, XiaohongshuEmoji, XiaohongshuPicture, XiaohongshuTag, XiaohongshuUserInfo } from '@/module/platform/xiaohongshu/types'

interface EmojiTab {
  collection?: Array<{ emoji?: Array<{ image_name?: string, image?: string }> }>
}

interface EmojiPayload {
  data?: { data?: { emoji?: { tabs?: EmojiTab[] } }, emoji?: { tabs?: EmojiTab[] } }
  emoji?: { tabs?: EmojiTab[] }
}

export interface BuildTextOptions {
  stripTopicMarker?: boolean
}

/**
 * 时间戳 → `YYYY-MM-DD HH:mm` 文本，只给笔记头部用。
 *
 * 注意别拿它填模板里的 `create_time`：评论契约要的是毫秒 number，
 * 而这里拿不到时间会返回 `'未知时间'` —— 模板的 `if (!timestamp) return ''` 拦不住
 * 非空字符串，一路走到 date-fns 的 `format(Invalid Date, ...)` 抛
 * `RangeError: Invalid time value`（实测必炸）。要数字请用 {@link toMilliseconds}。
 */
export const formatTime = (timestamp: number | string | undefined): string => {
  const time = Number(timestamp)
  if (!time) return '未知时间'
  const date = new Date(time < 10000000000 ? time * 1000 : time)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 时间戳 → 毫秒。小红书同一个字段混着给秒和毫秒，拿不到就给 0（模板会当成空时间跳过） */
export const toMilliseconds = (timestamp: number | string | undefined): number => {
  const time = Number(timestamp)
  if (!Number.isFinite(time) || time <= 0) return 0
  return time < 10000000000 ? time * 1000 : time
}

export const normalizeTagNames = (tags: XiaohongshuTag[] | undefined): string[] => {
  if (!Array.isArray(tags)) return []
  return tags
    .map(tag => {
      if (typeof tag === 'string') return tag
      if (tag && typeof tag === 'object') return tag.name || tag.tag || ''
      return ''
    })
    .filter(Boolean)
}

/** `@昵称` 列表归一：统一带上一个 `@` 前缀，空项丢掉 */
export const normalizeAtUsers = (atUsers: XiaohongshuAtUser[] | undefined): string[] => {
  if (!Array.isArray(atUsers)) return []
  return atUsers
    .map(item => {
      if (typeof item === 'string' && item.trim()) return `@${item.trim().replace(/^@/, '')}`
      const nickname = typeof item === 'string' ? undefined : item?.nickname || item?.user_info?.nickname
      return nickname ? `@${String(nickname).trim().replace(/^@/, '')}` : ''
    })
    .filter(Boolean)
}

export const buildXiaohongshuEmojiList = (data: EmojiPayload | undefined): XiaohongshuEmoji[] => {
  const tabs = data?.data?.data?.emoji?.tabs || data?.data?.emoji?.tabs || data?.emoji?.tabs || []
  const result: XiaohongshuEmoji[] = []
  for (const tab of tabs) {
    for (const collection of tab?.collection || []) {
      for (const emoji of collection?.emoji || []) {
        if (emoji?.image_name) result.push({ name: emoji.image_name, url: emoji.image })
      }
    }
  }
  return result
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 富文本分词器：把 @昵称 / `[表情名]` / #话题# 拿出来，其余留给纯文本处理。
 *
 * `@` 后面的昵称可以带空格，所以不能用 `@\S+`，只能拿 `at_users` 里的真实昵称
 * 逐个建分支；长的排前面，避免「@小明」被「@小」抢先匹配。
 */
const buildXiaohongshuTokenRegExp = (mentions: string[]): RegExp => {
  const parts = mentions
    .map(name => name.replace(/^@/, ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    // 正文里可能带 @ 也可能不带（两种响应都见过），所以 @ 是可选的
    .map(name => `@?${escapeRegExp(name)}`)

  parts.push(
    '\\[[^[\\]]+\\]', // 表情字面量：[微笑R]
    '#[^#\\n]+#' // 话题：#话题名#
  )
  return new RegExp(parts.join('|'), 'g')
}

/** 纯文本 → 富文本节点：换行拆 lineBreak，裸 URL 拆 webLink，其余是 text */
const buildXiaohongshuPlainNodes = (text: string): RichTextNode[] => {
  const nodes: RichTextNode[] = []
  for (const part of text.split(/(\r?\n)/)) {
    if (part === '\n' || part === '\r\n') {
      nodes.push(createLineBreakNode())
      continue
    }
    if (!part) continue

    let lastIndex = 0
    for (const match of part.matchAll(/https?:\/\/[-\w._~:/?#[\]@!$&'()*+,;=%]+/g)) {
      if (match.index > lastIndex) nodes.push(createTextNode(part.slice(lastIndex, match.index)))
      nodes.push(createWebLinkNode(match[0], match[0]))
      lastIndex = match.index + match[0].length
    }
    if (lastIndex < part.length) nodes.push(createTextNode(part.slice(lastIndex)))
  }
  return nodes
}

/**
 * 把小红书正文 / 评论内容转成模板要的 {@link RichTextDocument}。
 *
 * 不能直接给模板纯字符串：`noteInfo` 和 `comment` 两条路由都是 `renderRichTextToReact(content, ...)`，
 * 拿到字符串当场在 `document.nodes.map()` 抛
 * `Cannot read properties of undefined (reading 'map')` —— 实测两条路由都必炸。
 *
 * @param text 正文 / 评论内容
 * @param emojiData 表情表，来自 {@link buildXiaohongshuEmojiList}
 * @param atUsers @ 用户列表
 * @param options 构建选项
 */
export const buildXiaohongshuRichText = (
  text: string | undefined,
  emojiData: XiaohongshuEmoji[] = [],
  atUsers: XiaohongshuAtUser[] = [],
  options: BuildTextOptions = {}
): RichTextDocument => {
  let raw = String(text || '')
  // 小红书的话题写法是 `#话题名[话题]#`，`[话题]` 只是个标记，不是表情
  if (options.stripTopicMarker) raw = raw.replace(/\[话题\]/g, '')
  raw = raw.trim()

  const toDocument = (nodes: RichTextNode[]): RichTextDocument =>
    createRichTextDocument(nodes, { platform: 'xiaohongshu' })
  if (!raw) return toDocument([])

  const emojiTable = new Map<string, string>()
  for (const emoji of emojiData) {
    if (emoji?.name && emoji?.url) emojiTable.set(emoji.name, emoji.url)
  }
  const mentions = normalizeAtUsers(atUsers)
  const mentionSet = new Set(mentions.map(name => name.replace(/^@/, '')))

  const nodes: RichTextNode[] = []
  let lastIndex = 0
  for (const match of raw.matchAll(buildXiaohongshuTokenRegExp(mentions))) {
    const token = match[0]
    const node = (() => {
      // 话题 token 里的 `[话题]` 就地摘掉（话题正则吃的是整个 `#话题名[话题]#`，不摘就直接印在话题标签上）：stripTopicMarker 只有笔记正文传、评论这条路没传，而评论里同样带这个标记；只动 token 内部，正文里单独出现的 `[话题]` 字样不受影响
      if (token.startsWith('#')) return createTopicNode(token.replace(/\[话题\]/g, ''))
      if (token.startsWith('[')) {
        const url = emojiTable.get(token)
        // 查不到图就当普通文字，别塞个空 src 进去（渲染器那边 sanitizeImageSource 会 trim）
        return url ? createEmojiNode(token, url) : null
      }
      const name = token.replace(/^@/, '')
      return mentionSet.has(name) ? createMentionNode(`@${name}`) : null
    })()
    if (!node) continue

    if (match.index > lastIndex) nodes.push(...buildXiaohongshuPlainNodes(raw.slice(lastIndex, match.index)))
    nodes.push(node)
    lastIndex = match.index + token.length
  }
  if (lastIndex < raw.length) nodes.push(...buildXiaohongshuPlainNodes(raw.slice(lastIndex)))

  return toDocument(nodes)
}

/** 评论图片 → 一个能用的 URL；拿不到给空串（调用点都按 falsy 处理） */
export const pickPictureUrl = (picture: XiaohongshuPicture | undefined): string => {
  if (typeof picture === 'string') return picture
  return picture?.url_default || picture?.url_pre || picture?.url || picture?.info_list?.[0]?.url || ''
}

/**
 * 模板只读 `pictures[0].url_default`，但契约里这 5 个字段全是必填，
 * 而小红书接口本来就带 height / width / info_list，所以按原样补齐，别只留一个 url。
 */
const normalizeCommentPicture = (picture: XiaohongshuPicture | undefined) => {
  const record = typeof picture === 'string' ? {} : picture ?? {}
  const url = pickPictureUrl(picture)
  return {
    height: Number(record.height) || 0,
    width: Number(record.width) || 0,
    url_pre: record.url_pre || url,
    url_default: url,
    info_list: (record.info_list ?? [])
      .map(item => ({ image_scene: item?.image_scene || '', url: item?.url || '' }))
      .filter(item => item.url)
  }
}

const normalizeUser = (user: XiaohongshuUserInfo = {}) => ({
  user_id: user.user_id || user.id || '',
  nickname: user.nickname || user.nick_name || '未知用户',
  image: user.image || user.avatar || user.avatar_url || user.avatar_url_default || '',
  xsec_token: user.xsec_token || ''
})

/**
 * 笔记互动数据 → `xiaohongshu/noteInfo` 契约的 `statistics`。
 *
 * `interact_info` 是接口原样透传的 `Record<string, unknown>`，而契约里 8 个字段全是必填。
 * 不能把原对象直接丢给模板：缺字段时 `formatNumber(undefined)` 会在页面上
 * 印出 4 个字面量 `'undefined'`（实测不崩，但很丑）。
 */
export const buildNoteStatistics = (interactInfo: Record<string, unknown> | undefined) => {
  const info = interactInfo ?? {}
  const count = (...keys: string[]): string | number => {
    for (const key of keys) {
      const value = info[key]
      if (typeof value === 'number' || (typeof value === 'string' && value)) return value
    }
    return 0
  }
  const flag = (key: string): boolean => info[key] === true || info[key] === 'true'
  return {
    liked: flag('liked'),
    liked_count: count('liked_count', 'like_count'),
    collected: flag('collected'),
    collected_count: count('collected_count'),
    comment_count: count('comment_count'),
    share_count: count('share_count'),
    followed: flag('followed'),
    relation: typeof info.relation === 'string' ? info.relation : ''
  }
}

/** 楼中楼条目：子评论接口比一级评论多带一个 `target_comment`（这条回复回的是谁） */
export type XiaohongshuReply = XiaohongshuComment & {
  target_comment?: { id?: string, user_info?: XiaohongshuUserInfo }
}

/**
 * 置顶优先 + 截到调用点给的条数，给渲染 payload 定评论顺序。
 *
 * 顺手把 `show_tags` 归一成 `string[]`，排序里的 `includes` 和模板契约的 `string[]` 才有意义。
 * 导出给 `sendComment`：子评论请求只对这里留下的一级评论发，两边必须是同一份截断。
 */
export const sortAndLimitComments = (
  comments: XiaohongshuComment[] | undefined,
  limit: number
): Array<XiaohongshuComment & { show_tags: string[] }> =>
  (Array.isArray(comments) ? comments : [])
    .map(comment => ({ ...comment, show_tags: normalizeTagNames(comment.show_tags) }))
    .sort((a, b) => Number(b.show_tags.includes('user_top')) - Number(a.show_tags.includes('user_top')))
    .slice(0, limit)

/**
 * 合并预览与接口取回的子评论：预览在前，新增的追加在后。
 *
 * 两类重复按 id 排除：同一条一级评论自带的预览；本次渲染的一级评论 —— 楼中楼偶尔会把同一条评论也挂在顶层，两处都画就重复了。
 * @param preview 一级评论响应自带的子评论
 * @param fetched 子评论接口取回的列表
 * @param topLevelIds 本次渲染的一级评论 id
 * @returns 去重后的子评论列表，不截断
 */
export const mergeSubComments = (
  preview: XiaohongshuReply[],
  fetched: XiaohongshuReply[],
  topLevelIds: ReadonlySet<string>
): XiaohongshuReply[] => {
  const seen = new Set<string>([...topLevelIds, ...preview.flatMap(item => item.id ? [item.id] : [])])
  const merged = [...preview]
  for (const item of fetched) {
    if (!item.id || seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }
  return merged
}

/** 调用点取回的楼中楼，见 {@link buildRenderComments} 的 `subReplies` */
export interface FetchedSubReplies {
  /** 一级评论 id → 子评论接口取回的列表；只登记取回了内容的那几条，没登记的照旧只画预览（最多 3 条，且不超过配置条数） */
  byCommentId: ReadonlyMap<string, XiaohongshuReply[]>
  /** 合并后最多画几条，即 `xiaohongshuSubCommentLimit()` */
  limit: number
}

/**
 * 评论列表 → `xiaohongshu/comment` 契约的 `CommentsData`。
 *
 * 这里刻意不写返回类型标注：写成 `unknown[]` 会把 `Render()` 的逐字段校验全关掉，
 * 于是 `content` 传字符串、`create_time` 传 `'未知时间'` 这两个必炸的 bug 没人拦。
 * 契约类型在 ktr/ 里，src/ 这个 program 的 rootDir 是 ./src，引进来就是 TS6059，
 * 所以让 TS 从字面量推断，漂移交给调用点的 `Render()` 抓。
 *
 * @param comments 接口原始评论
 * @param emojiData 表情表，来自 {@link buildXiaohongshuEmojiList}
 * @param noteId 笔记 ID，用于补齐评论上缺失的 `note_id`
 * @param limit 保留几条，由调用点用 `xiaohongshuCommentLimit()` 算好传进来 —— 取数条数和「要不要建评论支线」的判断必须是同一个值，这里再读一次配置就可能和那边对不上
 * @param subReplies 调用点取回的楼中楼；缺省时每条一级评论只画响应自带的预览
 * @param subCommentLimit 楼中楼条数配置，即 `xiaohongshuSubCommentLimit()`；没取回楼中楼时预览也截到它（最多 3 条），配 0 就不画
 */
export const buildRenderComments = (
  comments: XiaohongshuComment[] | undefined,
  emojiData: XiaohongshuEmoji[],
  noteId: string,
  limit: number,
  subReplies?: FetchedSubReplies,
  subCommentLimit = 3
) => {
  const pickId = (item: XiaohongshuComment): string =>
    item.id || item.comment_id || `${item.user_info?.user_id || 'user'}-${item.create_time || Date.now()}`
  const ordered = sortAndLimitComments(comments, limit)
  const topLevelIds = new Set(ordered.flatMap(comment => comment.id ? [comment.id] : []))
  const pickReplies = (comment: XiaohongshuComment): XiaohongshuReply[] => {
    const preview: XiaohongshuReply[] = Array.isArray(comment.sub_comments) ? comment.sub_comments : []
    const fetched = comment.id ? subReplies?.byCommentId.get(comment.id) : undefined
    // 合并后必须截到配置条数：接口按页给，预览 2 + 回 10 只重 1 条就是 11 条，比用户配的多
    if (subReplies && fetched) return mergeSubComments(preview, fetched, topLevelIds).slice(0, subReplies.limit)
    // 配置写的是「最多显示几条」，所以闸门没开时预览也得受它管；负数截成 0，免得 slice 从尾部丢
    return preview.slice(0, Math.min(3, Math.max(0, subCommentLimit)))
  }
  return ordered
    .map(comment => ({
      id: pickId(comment),
      note_id: comment.note_id || noteId,
      user_info: normalizeUser(comment.user_info),
      // 模板是 renderRichTextToReact(content, ...)，拿到字符串会在 document.nodes.map() 上抛
      content: buildXiaohongshuRichText(comment.content, emojiData, comment.at_users),
      create_time: toMilliseconds(comment.create_time),
      // 模板把 ip_location 原样渲染、没有空值分支，给空串就是一段突兀的留白，所以用「未知」兜底
      ip_location: comment.ip_location || '未知',
      // 模板里 formatXiaohongshuLikeCount(count: string) 先 Number(count) 再 `count || '0'`
      like_count: String(comment.like_count ?? 0),
      liked: Boolean(comment.liked),
      status: Number(comment.status) || 0,
      at_users: normalizeAtUsers(comment.at_users),
      show_tags: comment.show_tags,
      sub_comment_count: String(comment.sub_comment_count || 0),
      pictures: (Array.isArray(comment.pictures) ? comment.pictures : [])
        .map(picture => normalizeCommentPicture(picture))
        .filter(picture => picture.url_default),
      sub_comments: pickReplies(comment).map(item => ({
        id: pickId(item),
        note_id: item.note_id || comment.note_id || noteId,
        user_info: normalizeUser(item.user_info),
        content: buildXiaohongshuRichText(item.content, emojiData, item.at_users),
        create_time: toMilliseconds(item.create_time),
        // 同上：子评论模板也是原样渲染 ip_location
        ip_location: item.ip_location || '未知',
        like_count: String(item.like_count ?? 0),
        liked: Boolean(item.liked),
        status: Number(item.status) || 0,
        at_users: normalizeAtUsers(item.at_users),
        show_tags: normalizeTagNames(item.show_tags),
        // 子评论的 pictures 契约是裸 URL 数组，跟父级那个对象数组不一样
        pictures: (Array.isArray(item.pictures) ? item.pictures : [])
          .map(picture => pickPictureUrl(picture))
          .filter(Boolean),
        target_comment: item.target_comment?.id
          ? { id: item.target_comment.id, user_info: normalizeUser(item.target_comment.user_info) }
          : undefined
      }))
    }))
}
