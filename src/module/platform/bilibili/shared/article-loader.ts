import Common from '@/module/utils/host/Common'
import { processImageUrl } from '@/module/utils/media/image-helper'
import type { ImageProcessingContext } from '@/module/utils/media/image-helper'
import { bilibiliCdnHeaders } from './cdn'
import { buildBilibiliArticleCategories, buildBilibiliArticleRichText, buildBilibiliRichTextForwardNodes } from './dynamic-text'
import type { buildDynamicAuthorFields } from './dynamic-info'
import type { ArticleData } from '@/module/platform/bilibili/types'

/**
 * 专栏正文响应体。取 `buildBilibiliArticleRichText` 的入参类型而不是复用 `ArticleContent`：
 * 解析侧的 `ArticleContent` 把 `opus` 收窄成非 null，推送侧的 `BilibiliArticleContent` 允许 null，
 * 两条链路要都能传进来，这里就得跟富文本构建函数自己的入参一样宽。
 */
type ArticleContentInput = {
  opus?: Parameters<typeof buildBilibiliArticleRichText>[0]
  content?: string
  dyn_id_str?: string
  id?: string | number
}

/**
 * 专栏动态取数后的公共加工：标题/摘要/分享链接兜底、正文富文本、合并转发节点、分类与统计。
 *
 * 单独成文件而不是并进 `article.ts`：六个单测用 `vi.mock('.../bilibili/article')` 覆盖了整个模块，
 * 加在那里会被替身吞掉。
 *
 * 不碰正文配图列表：只有解析侧要它（显示评论卡图数），推送侧从来不取。放进来等于给推送侧
 * 加一次 `extractBilibiliArticleImages` 调用，而四个推送单测的 `./article` 替身根本没导出它。
 *
 * @param articleData - `fetchArticleInfo` 的 `data.data`
 * @param articleContent - `fetchArticleContent` 的 `data.data`
 * @param articleId - 专栏 ID，`dyn_id_str` 与 `content.id` 都缺时用它拼 `read/cv` 链接
 * @param fallbackTitle - `articleData.title` 为空时的标题兜底，由调用方从动态体里取
 * @returns 渲染信息卡与发送正文各自需要的字段
 */
export const loadBilibiliArticle = async (
  articleData: ArticleData,
  articleContent: ArticleContentInput,
  articleId: string,
  fallbackTitle: string | undefined
) => {
  const article = buildBilibiliArticleData(articleData, articleContent, articleId, fallbackTitle)
  return { ...article, forwardNodes: await prepareBilibiliArticleForwardNodes(article) }
}

/** 同步整理正文与海报共用的数据，配图准备由各调用方安排。 */
export const buildBilibiliArticleData = (
  articleData: ArticleData,
  articleContent: ArticleContentInput,
  articleId: string,
  fallbackTitle: string | undefined
) => {
  const title = articleData.title || fallbackTitle || 'B站专栏'
  const summary = articleData.summary || ''
  const shareUrl = articleContent.dyn_id_str
    ? `https://www.bilibili.com/opus/${articleContent.dyn_id_str}`
    : `https://www.bilibili.com/read/cv${articleContent.id || articleId}`
  const body = buildBilibiliArticleRichText(
    articleContent.opus,
    articleContent.content,
    Common.useDarkTheme()
  )
  return {
    articleData,
    title,
    summary,
    shareUrl,
    body,
    categories: buildBilibiliArticleCategories(articleData.categories),
    stats: articleData.stats || {}
  }
}

/** 推送可直接组合完整结果，解析则让配图拥有独立的准备期限。 */
export const prepareBilibiliArticleForwardNodes = (
  article: ReturnType<typeof buildBilibiliArticleData>,
  context?: ImageProcessingContext
) => buildBilibiliRichTextForwardNodes(article.body, {
  title: article.title,
  summary: article.summary,
  shareUrl: article.shareUrl,
  signal: context?.signal,
  imageResolver: (url, index) => processImageUrl(url, `${article.title}图片`, index, bilibiliCdnHeaders('https://www.bilibili.com/'), context)
})

/**
 * 专栏信息卡的模板载荷。
 *
 * 不写返回类型：两个 `Render('bilibili/dynamic/DYNAMIC_TYPE_ARTICLE')` 调用点靠推断拿模板契约校验。
 *
 * @param loaded - `buildBilibiliArticleData` 的结果
 * @param author - `buildDynamicAuthorFields` 的结果，含 `dynamicTYPE` 这类两条链路各异的文案
 */
export const buildArticleCardPayload = (
  loaded: ReturnType<typeof buildBilibiliArticleData>,
  author: ReturnType<typeof buildDynamicAuthorFields>
) => ({
  title: loaded.title,
  summary: loaded.summary,
  banner_url: loaded.articleData.banner_url || loaded.articleData.image_urls?.[0] || '',
  categories: loaded.categories,
  words: loaded.articleData.words || 0,
  body: loaded.body,
  stats: {
    view: loaded.stats.view ?? 0,
    like: loaded.stats.like ?? 0,
    favorite: loaded.stats.favorite ?? 0,
    reply: loaded.stats.reply ?? 0,
    share: loaded.stats.dynamic ?? loaded.stats.share ?? 0,
    dynamic: loaded.stats.dynamic ?? 0,
    coin: loaded.stats.coin ?? 0
  },
  ...author
})
