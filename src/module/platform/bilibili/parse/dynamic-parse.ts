import { Common, Config, Render, baseHeaders } from '@/module/utils/index'
import { buildAmagiRequestConfig, loadAmagiEnums } from '@/module/utils/amagiClient'
import common from '@/runtime/common'
import { formatBilibiliVideoDescRichText } from '@/module/platform/bilibili/shared/dynamic-text'
import { extractBilibiliArticleImages } from './article'
import { buildArticleCardPayload, loadBilibiliArticle } from '@/module/platform/bilibili/shared/article-loader'
import { buildDynamicAuthorFields, buildForwardAuthorBase, buildForwardLiveContent } from '@/module/platform/bilibili/shared/dynamic-info'
import { buildForwardPayload, buildLiveRcmdPayload } from '@/module/platform/bilibili/shared/dynamic-payload'
import { createBilibiliRichTextForwardMessage } from '@/module/platform/bilibili/shared/richtext-message'
import { buildDynamicImageMessages } from '@/module/platform/bilibili/shared/dynamic-images'
import { buildBilibiliAdditionalCard, cover, generateDecorationCard, replacetext } from '@/module/platform/bilibili/shared/dynamic-card'
import { bilibiliComments, mapping_table, oid } from './comments'
import { hasBilibiliContent } from './content-guard'
import { bilibiliCommentLimit } from '@/module/platform/common/commentLimit'
import { isSoftFailure, SOFT_ERROR_CODES, softFetch } from '@/module/utils/softError'
import { livePhotoBatchTimeoutMs, type MediaTaskName, runMediaTasks } from '@/module/utils/MediaTasks'
import { type ParseAttempt, parseUnresolved } from '@/module/utils/parse-outcome'
import { kkkLogger } from '@/module/utils/logger'
import type { AmagiFetchers } from '@/module/utils/types'
import type { ArticleContentResponse, ArticleInfoResponse, BilibiliEvent, BilibiliResourceIdData as BilibiliIdData, CommentsResponse, DynamicInfoResponse, LiveCardData, UserProfileResponse, VideoInfoResponse } from '@/module/platform/bilibili/types'

const { DynamicType } = loadAmagiEnums()

/** `dynamic_info` 三条支线的失败日志文案，键就是 `MediaTaskName` */
const DYNAMIC_TASK_LABELS: Record<MediaTaskName, string> = {
  poster: '正文卡渲染与发送',
  video: '视频下载与发送',
  image: '图片下载与发送',
  comment: '评论图渲染与发送'
}

/** `parse()` 搬出来的动态分支要用到的那几个实例成员，`Bilibili` 靠结构兼容直接当参数传 */
export interface DynamicParseContext {
  e: BilibiliEvent
  amagi: AmagiFetchers
  readonly botadapter: string
}

/** `runDynamicTasks` 的入参：正文与图片支线按动态类型可有可无，评论卡那一格每种类型都要给 */
interface DynamicTasks {
  poster?: () => Promise<void>
  image?: (signal: AbortSignal) => Promise<void>
  comment: { share_url: string, ImageLength: number }
  imageCount?: number
}

/** 各动态类型 handler 共用的前置产物 */
interface DynamicParseScope {
  ctx: DynamicParseContext
  dynamicInfo: DynamicInfoResponse
  getUserCard: () => Promise<UserProfileResponse>
  runDynamicTasks: (tasks: DynamicTasks) => Promise<void>
}

/** 标在 const 上而不是写成返回类型标注：后者会让只收尾、不 return 的 handler 撞 TS2355 */
type DynamicParser = (scope: DynamicParseScope) => Promise<ParseAttempt | undefined>

/** 图文、纯图 */
const parseDrawDynamic: DynamicParser = async scope => {
  const { ctx, dynamicInfo, getUserCard, runDynamicTasks } = scope
  const pics = dynamicInfo.data.data.item.modules.module_dynamic.major.opus.pics || []

  const sendImages = async (signal: AbortSignal): Promise<void> => {
    const tempFiles: Array<{ filepath?: string }> = []
    const imgArray = await buildDynamicImageMessages(pics, {
      pickUrl: item => item?.url,
      livePhotoHeaders: {
        ...baseHeaders,
        Referer: 'https://www.bilibili.com/'
      },
      imageHeaders: {
        Referer: 'https://www.bilibili.com/',
        Cookie: Config.cookies.bilibili || ''
      },
      title: dynamicInfo.data.data.item.modules.module_author?.name || 'B站动态图片',
      tempFiles,
      signal
    })

    try {
      // 超时后守卫已判失败，晚到的半截结果不再补发
      if (signal.aborted) return
      if (imgArray.length === 1) await ctx.e.reply(imgArray[0])
      if (imgArray.length > 1) await ctx.e.reply(['QQBot', 'KOOKBot'].includes(ctx.botadapter) ? imgArray : await common.makeForwardMsg(ctx.e, imgArray, '动态图片'))
    } finally {
      for (const item of tempFiles) {
        if (item?.filepath) await Common.removeFile(item.filepath, true)
      }
    }
  }

  const sendPoster = async (): Promise<void> => {
    const userProfileData = await getUserCard()
    if ('topic' in dynamicInfo.data.data.item.modules.module_dynamic && dynamicInfo.data.data.item.modules.module_dynamic.topic !== null) {
      const name = dynamicInfo.data.data.item.modules.module_dynamic.topic?.name
      dynamicInfo.data.data.item.modules.module_dynamic.major.opus.summary.rich_text_nodes.unshift({
        orig_text: name,
        jump_url: '',
        text: name,
        type: 'topic'
      })
      const summary = dynamicInfo.data.data.item.modules.module_dynamic.major.opus.summary
      if (summary) {
        summary.text = `${name}\n\n` + (summary.text || '')
      }
    }

    await ctx.e.reply(await Render('bilibili/dynamic/DYNAMIC_TYPE_DRAW', {
      image_url: cover(pics),
      text: replacetext(
        dynamicInfo.data.data.item.modules.module_dynamic.major?.opus?.summary?.text || '',
        dynamicInfo.data.data.item.modules.module_dynamic.major?.opus?.summary?.rich_text_nodes || []
      ),
      additional: buildBilibiliAdditionalCard(dynamicInfo.data.data.item.modules.module_dynamic.additional),
      // 'auto' 让模板按图片数自己挑布局，规则在 DYNAMIC_TYPE_DRAW.tsx
      imageLayout: 'auto',
      dianzan: Common.count(dynamicInfo.data.data.item.modules.module_stat.like.count),
      pinglun: Common.count(dynamicInfo.data.data.item.modules.module_stat.comment.count),
      share: Common.count(dynamicInfo.data.data.item.modules.module_stat.forward.count),
      dynamic_id: String(dynamicInfo.data.data.item.id_str),
      decoration_card: generateDecorationCard(dynamicInfo.data.data.item.modules.module_author.decoration_card),
      ...buildDynamicAuthorFields({
        card: userProfileData.data.data.card,
        attention: userProfileData.data.data.card.attention,
        follower: userProfileData.data.data.follower,
        likeNum: userProfileData.data.data.like_num,
        createTime: dynamicInfo.data.data.item.modules.module_author.pub_time,
        avatarUrl: dynamicInfo.data.data.item.modules.module_author.face,
        frame: dynamicInfo.data.data.item.modules.module_author.pendant.image,
        userShortId: dynamicInfo.data.data.item.modules.module_author.mid,
        shareUrl: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
        dynamicTYPE: '图文动态'
      })
    }))
  }

  await runDynamicTasks({
    poster: sendPoster,
    image: pics.length > 0 ? sendImages : undefined,
    imageCount: pics.length,
    comment: {
      share_url: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
      ImageLength: dynamicInfo.data.data.item.modules?.module_dynamic?.major?.draw?.items?.length || 0
    }
  })
}

/** 纯文 */
const parseWordDynamic: DynamicParser = async scope => {
  const { ctx, dynamicInfo, getUserCard, runDynamicTasks } = scope
  const summary = dynamicInfo.data.data.item.modules.module_dynamic.major.opus.summary
  const text = replacetext(summary?.text || '', summary?.rich_text_nodes || [])

  await runDynamicTasks({
    poster: async () => {
      const userProfileData = await getUserCard()
      await ctx.e.reply(
        await Render('bilibili/dynamic/DYNAMIC_TYPE_WORD', {
          text,
          additional: buildBilibiliAdditionalCard(dynamicInfo.data.data.item.modules.module_dynamic.additional),
          dianzan: Common.count(dynamicInfo.data.data.item.modules.module_stat.like.count),
          pinglun: Common.count(dynamicInfo.data.data.item.modules.module_stat.comment.count),
          share: Common.count(dynamicInfo.data.data.item.modules.module_stat.forward.count),
          dynamic_id: String(dynamicInfo.data.data.item.id_str),
          decoration_card: generateDecorationCard(dynamicInfo.data.data.item.modules.module_author.decoration_card),
          ...buildDynamicAuthorFields({
            card: dynamicInfo.data.data.card || userProfileData.data.data.card,
            attention: userProfileData.data.data.card.attention,
            follower: dynamicInfo.data.data.follower,
            likeNum: userProfileData.data.data.like_num,
            createTime: dynamicInfo.data.data.item.modules.module_author.pub_time,
            avatarUrl: dynamicInfo.data.data.item.modules.module_author.face,
            frame: dynamicInfo.data.data.item.modules.module_author.pendant.image,
            userShortId: dynamicInfo.data.data.item.modules.module_author.mid,
            shareUrl: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
            dynamicTYPE: '纯文动态'
          })
        })
      )
    },
    comment: {
      share_url: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
      ImageLength: dynamicInfo.data.data.item.modules?.module_dynamic?.major?.draw?.items?.length || 0
    }
  })
}

/** 转发动态 */
const parseForwardDynamic: DynamicParser = async scope => {
  const { ctx, dynamicInfo, getUserCard } = scope
  // 转发动态只有一张卡、不出评论图，没有第二条支线可并发，维持裸 await
  const userProfileData = await getUserCard()
  const text = replacetext(
    dynamicInfo.data.data.item.modules.module_dynamic.desc.text,
    dynamicInfo.data.data.item.modules.module_dynamic.desc.rich_text_nodes
  )
  // 用 IIFE 逐分支 return，让 TS 按联合类型校验每个分支的必填字段
  const originalContent = (() => {
    const author = dynamicInfo.data.data.item.orig?.modules?.module_author
    const authorBase = buildForwardAuthorBase(author)
    switch (dynamicInfo.data.data.item.orig.type) {
      case DynamicType.AV: {
        const archive = dynamicInfo.data.data.item.orig.modules.module_dynamic.major.archive
        const origDesc = dynamicInfo.data.data.item.orig.modules.module_dynamic.desc
        return {
          DYNAMIC_TYPE_AV: {
            ...authorBase,
            cover: archive.cover,
            duration_text: archive.duration_text,
            // 契约要 string，模板直接拼在「{play}观看 {danmaku}弹幕」里
            play: Common.count(archive.stat.play ?? archive.stat.view),
            danmaku: Common.count(archive.stat.danmaku),
            // 模板对 title 走 renderRichTextToReact，必须是富文本
            title: replacetext(archive.title, []),
            // 模板读 content.text.nodes.length 没有短路，text 必传
            text: replacetext(origDesc?.text || '', origDesc?.rich_text_nodes || [])
          }
        }
      }
      case DynamicType.DRAW: {
        const summary = dynamicInfo.data.data.item.orig.modules.module_dynamic.major.opus.summary
        return {
          DYNAMIC_TYPE_DRAW: {
            ...authorBase,
            text: replacetext(summary?.text || '', summary?.rich_text_nodes || []),
            image_url: cover(dynamicInfo.data.data.item.orig.modules.module_dynamic.major?.opus?.pics ||
              dynamicInfo.data.data.item.orig.modules.module_dynamic.major?.draw?.items || [])
          }
        }
      }
      case DynamicType.WORD: {
        const summary = dynamicInfo.data.data.item.orig.modules.module_dynamic.major.opus.summary
        return {
          DYNAMIC_TYPE_WORD: {
            ...authorBase,
            text: replacetext(summary?.text || '', summary?.rich_text_nodes || [])
          }
        }
      }
      case DynamicType.LIVE_RCMD: {
        return buildForwardLiveContent(
          authorBase,
          dynamicInfo.data.data.item.orig.modules.module_dynamic.major?.live_rcmd?.content,
          `UP主：${userProfileData.data.data.card.name}的转发直播动态缺少直播卡片数据`
        )
      }
      case DynamicType.FORWARD:
      default: {
        kkkLogger.warn(`UP主：${userProfileData.data.data.card.name}的${logger.green('转发动态')}转发的原动态类型为「${logger.yellow(dynamicInfo.data.data.item.orig.type)}」暂未支持解析`)
        return {}
      }
    }
  })()
  await ctx.e.reply(
    await Render('bilibili/dynamic/DYNAMIC_TYPE_FORWARD', buildForwardPayload({
      text,
      dynamicId: dynamicInfo.data.data.item.id_str,
      moduleAuthor: dynamicInfo.data.data.item.modules.module_author,
      stat: dynamicInfo.data.data.item.modules.module_stat,
      originalContent,
      author: buildDynamicAuthorFields({
        card: userProfileData.data.data.card,
        attention: userProfileData.data.data.card.attention,
        follower: userProfileData.data.data.follower,
        likeNum: userProfileData.data.data.like_num,
        createTime: dynamicInfo.data.data.item.modules.module_author.pub_time,
        avatarUrl: dynamicInfo.data.data.item.modules.module_author.face,
        frame: dynamicInfo.data.data.item.modules.module_author.pendant.image,
        userShortId: dynamicInfo.data.data.item.modules.module_author.mid,
        shareUrl: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
        dynamicTYPE: '转发动态解析'
      })
    }))
  )
}

/** 视频动态 */
const parseAvDynamic: DynamicParser = async scope => {
  const { ctx, dynamicInfo, getUserCard, runDynamicTasks } = scope
  if (dynamicInfo.data.data.item.modules.module_dynamic.major.type === 'MAJOR_TYPE_ARCHIVE') {
    const bvid = dynamicInfo.data.data.item.modules.module_dynamic.major.archive.bvid
    await runDynamicTasks({
      poster: async () => {
        const [INFODATA, userProfileData] = await Promise.all([
          ctx.amagi.bilibili.fetchVideoInfo({ bvid }, buildAmagiRequestConfig()) as Promise<VideoInfoResponse>,
          getUserCard()
        ])

        const img = await Render('bilibili/dynamic/DYNAMIC_TYPE_AV',
          {
            // 契约是单张封面字符串，不是数组
            image_url: INFODATA.data.data.pic,
            text: replacetext(INFODATA.data.data.title, []),
            desc: formatBilibiliVideoDescRichText(INFODATA.data.data.desc_v2, INFODATA.data.data.desc || ''),
            dynamic_text: replacetext(
              dynamicInfo.data.data.item.modules.module_dynamic.desc?.text || '',
              dynamicInfo.data.data.item.modules.module_dynamic.desc?.rich_text_nodes || []
            ),
            dianzan: Common.count(INFODATA.data.data.stat.like),
            pinglun: Common.count(INFODATA.data.data.stat.reply),
            share: Common.count(INFODATA.data.data.stat.share),
            view: Common.count(INFODATA.data.data.stat.view),
            coin: Common.count(INFODATA.data.data.stat.coin),
            duration_text: dynamicInfo.data.data.item.modules.module_dynamic.major.archive.duration_text,
            page_length: INFODATA.data.data.pages?.length || 1,
            dynamic_id: String(dynamicInfo.data.data.item.id_str),
            decoration_card: generateDecorationCard(dynamicInfo.data.data.item.modules.module_author.decoration_card),
            ...buildDynamicAuthorFields({
              card: userProfileData.data.data.card,
              attention: userProfileData.data.data.card.attention,
              follower: userProfileData.data.data.follower,
              likeNum: userProfileData.data.data.like_num,
              createTime: Common.convertTimestampToDateTime(INFODATA.data.data.ctime),
              avatarUrl: INFODATA.data.data.owner.face,
              frame: dynamicInfo.data.data.item.modules.module_author.pendant.image,
              userShortId: userProfileData.data.data.card.mid,
              shareUrl: 'https://www.bilibili.com/video/' + bvid,
              dynamicTYPE: '视频动态'
            })
          }
        )
        await ctx.e.reply(img)
      },
      comment: {
        share_url: 'https://www.bilibili.com/video/' + bvid,
        ImageLength: dynamicInfo.data.data.item.modules?.module_dynamic?.major?.draw?.items?.length || 0
      }
    })
  }
}

/** 直播动态 */
const parseLiveRcmdDynamic: DynamicParser = async scope => {
  const { ctx, dynamicInfo, getUserCard } = scope
  const dynamicCARD = JSON.parse(dynamicInfo.data.data.item.modules.module_dynamic.major.live_rcmd.content) as LiveCardData
  const userINFO = await getUserCard()
  const img = await Render('bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD', buildLiveRcmdPayload({
    liveInfo: dynamicCARD.live_play_info,
    card: userINFO.data.data.card,
    follower: userINFO.data.data.follower,
    moduleAuthor: dynamicInfo.data.data.item.modules.module_author,
    dynamicTYPE: '直播动态'
  }))
  await ctx.e.reply(img)
}

/** 文章/专栏动态 */
const parseArticleDynamic: DynamicParser = async scope => {
  const { ctx, dynamicInfo, getUserCard, runDynamicTasks } = scope
  const articleIdValue = dynamicInfo.data.data.item.basic?.rid_str ||
    dynamicInfo.data.data.item.basic?.rid?.toString?.() ||
    dynamicInfo.data.data.item.modules?.module_dynamic?.major?.article?.id?.toString?.()
  const articleId = articleIdValue ? String(articleIdValue) : ''

  if (!articleId) {
    await ctx.e.reply('该专栏动态缺少专栏 ID，暂时无法解析')
    return parseUnresolved(`专栏动态 ${dynamicInfo.data.data.item.id_str} 缺少专栏 ID（basic.rid_str / basic.rid / major.article.id 都为空）`)
  }

  const [articleInfoBase, articleInfo] = await Promise.all([
    ctx.amagi.bilibili.fetchArticleInfo({ id: articleId }, buildAmagiRequestConfig()),
    ctx.amagi.bilibili.fetchArticleContent({ id: articleId }, buildAmagiRequestConfig())
  ]) as [ArticleInfoResponse, ArticleContentResponse]
  const articleData = articleInfoBase.data.data
  const articleContent = articleInfo.data.data
  // 专栏被删除或设为私密时接口照常 200，data 却是 null，不挡住就在 loadBilibiliArticle 里炸成错误卡
  if (!articleData || !articleContent) {
    await ctx.e.reply('这篇专栏可能已被删除或设为私密，暂时无法解析')
    return parseUnresolved(`专栏 ${articleId} 接口返回空数据（fetchArticleInfo.data.data: ${articleData ? 'ok' : 'null'}，fetchArticleContent.data.data: ${articleContent ? 'ok' : 'null'}）`)
  }

  const articleImages = extractBilibiliArticleImages(articleContent)
  const article = await loadBilibiliArticle(
    articleData,
    articleContent,
    articleId,
    dynamicInfo.data.data.item.modules.module_dynamic?.major?.article?.title
  )

  // 正文（合并转发）与信息卡拆成两条支线：正文里一张图挂掉不该带走信息卡和评论卡
  const sendArticleBody = async (): Promise<void> => {
    const forwardMessage = await createBilibiliRichTextForwardMessage(article.forwardNodes, {
      segmentFactory: {
        text: value => segment.text?.(value) ?? value,
        image: url => segment.image(url)
      },
      makeForwardMsg: (messages, forwardTitle) => common.makeForwardMsg(ctx.e, messages, forwardTitle),
      title: '专栏内容'
    })
    if (forwardMessage) await ctx.e.reply(forwardMessage)
  }

  const sendArticleCard = async (): Promise<void> => {
    const userProfileData = await getUserCard()
    const img = await Render('bilibili/dynamic/DYNAMIC_TYPE_ARTICLE', buildArticleCardPayload(article, buildDynamicAuthorFields({
      card: userProfileData.data.data.card,
      attention: userProfileData.data.data.card.attention,
      follower: userProfileData.data.data.follower,
      likeNum: userProfileData.data.data.like_num,
      createTime: dynamicInfo.data.data.item.modules.module_author.pub_time ||
        Common.convertTimestampToDateTime(dynamicInfo.data.data.item.modules.module_author.pub_ts),
      avatarUrl: userProfileData.data.data.card.face,
      frame: dynamicInfo.data.data.item.modules.module_author.pendant.image,
      userShortId: userProfileData.data.data.card.mid,
      shareUrl: article.shareUrl,
      dynamicTYPE: '专栏动态解析'
    })))
    await ctx.e.reply(img)
  }

  await runDynamicTasks({
    poster: sendArticleCard,
    image: sendArticleBody,
    imageCount: articleImages.length,
    comment: { share_url: article.shareUrl, ImageLength: articleImages.length }
  })
}

// 用 Map 而不是对象字面量：动态类型来自接口，查对象会从 Object.prototype 上取到 `toString` 这类继承成员，原来的 switch 在这种 type 上落 default
const DYNAMIC_PARSERS = new Map<string, DynamicParser>([
  [DynamicType.DRAW, parseDrawDynamic],
  [DynamicType.WORD, parseWordDynamic],
  [DynamicType.FORWARD, parseForwardDynamic],
  [DynamicType.AV, parseAvDynamic],
  [DynamicType.LIVE_RCMD, parseLiveRcmdDynamic],
  [DynamicType.ARTICLE, parseArticleDynamic]
])

/**
 * `parse()` 原来的 `case 'dynamic_info'`。
 *
 * 不回传 `sentContent`：`parse()` 给 `this.e.reply` 包了一层记账壳，拿到同一个 `ctx.e` 就自动置位。
 *
 * @param ctx - 调用点直接传 `this`
 * @param iddata - getid 提取的资源 ID 数据
 * @returns `ParseAttempt` 等价于原来的提前 return；`undefined` 等价于原来的 `break`，调用点继续走 `sentContent` 收口
 */
export const parseDynamicInfo = async (ctx: DynamicParseContext, iddata: BilibiliIdData): Promise<ParseAttempt | undefined> => {
  if (!hasBilibiliContent('动态')) return parseUnresolved('B站动态解析已关闭')
  // getid 的匹配函数比提取正则宽松，能判成 dynamic_info 却提不出动态 ID
  if (!iddata.dynamic_id) {
    await ctx.e.reply('该动态链接缺少动态 ID，无法解析')
    return parseUnresolved(`dynamic_info 链接提不出动态 ID: ${JSON.stringify(iddata)}`)
  }
  const dynamicInfo = await ctx.amagi.bilibili.fetchDynamicDetail({ dynamic_id: iddata.dynamic_id }, buildAmagiRequestConfig()) as DynamicInfoResponse
  // 评论图的唯一闸门，四种动态类型共用；commentsData 是各分支唯一要看的哨兵
  const commentLimit = bilibiliCommentLimit()
  let rawCommentsData: CommentsResponse | false = false
  if (
    hasBilibiliContent('评论图', 'comment') &&
    dynamicInfo.data.data.item.type !== DynamicType.LIVE_RCMD &&
    commentLimit > 0
  ) {
    try {
      // 同上：下面的 isSoftFailure 读返回值，裸 fetcher 会抛，所以这里也要包。
      rawCommentsData = await softFetch(
        async () => await ctx.amagi.bilibili.fetchComments({
          type: mapping_table(dynamicInfo.data.data.item.type),
          oid: oid(dynamicInfo.data),
          number: commentLimit
          // 评论匿名取，同 bilibili.ts：带登录态只会多一层风控交叉校验
        }, buildAmagiRequestConfig('')),
        SOFT_ERROR_CODES.bilibili
      ) as CommentsResponse
    } catch (error) {
      // 硬失败也塌回 false：评论图是附加内容，取不到只该少一张卡，不能让整条动态都不发
      kkkLogger.error('[Bilibili] 动态评论取数失败，本次不发评论图', error)
    }
  }
  // 软失败塌回 false 哨兵，否则守卫放行后会发出一张空评论卡
  const commentsSoftClosed = rawCommentsData !== false &&
    isSoftFailure(rawCommentsData, SOFT_ERROR_CODES.bilibili)
  if (commentsSoftClosed) await ctx.e.reply('UP主已关闭评论区，无法获取评论')
  const commentsData: CommentsResponse | false = commentsSoftClosed ? false : rawCommentsData
  /** 评论图渲染 + 发送；不自己 try/catch，失败由 runMediaTasks 逐支线上报 */
  const sendCommentCard = async (options: { share_url: string, ImageLength: number }): Promise<void> => {
    if (!commentsData) return
    const commentsdata = bilibiliComments(commentsData.data)
    await ctx.e.reply(await Render('bilibili/comment', {
      Type: '动态',
      CommentsData: commentsdata,
      CommentLength: String(commentsdata?.length || 0),
      share_url: options.share_url,
      ImageLength: options.ImageLength,
      // 契约里 Resolution 必填，动态没有视频流，模板也只在 Type === '视频' 时显示这一格
      Resolution: null,
      shareurl: '动态分享链接',
      AuthorAvatar: dynamicInfo.data.data.item.modules.module_author.face
    }))
  }

  /** UP 主名片：懒取 + 记忆化，挂掉只带走正文卡；转发动态的嵌套分支会再读一次 */
  let userCardPromise: Promise<UserProfileResponse> | undefined
  const getUserCard = async (): Promise<UserProfileResponse> => {
    userCardPromise ??= ctx.amagi.bilibili.fetchUserCard({
      host_mid: Number(dynamicInfo.data.data.item.modules.module_author.mid)
    }, buildAmagiRequestConfig()) as Promise<UserProfileResponse>
    return await userCardPromise
  }

  /** 一种动态类型的收尾：正文 / 图片 / 评论卡并发，一条失败不影响其它 */
  const runDynamicTasks = async (tasks: DynamicTasks): Promise<void> => {
    await runMediaTasks({
      poster: tasks.poster,
      image: tasks.image,
      comment: async () => { await sendCommentCard(tasks.comment) }
    }, {
      // 图片支线含实况图生成（下载 + ffmpeg），工作量线性于图数，同 douyin/小红书口径
      taskTimeoutMs: { image: livePhotoBatchTimeoutMs(tasks.imageCount ?? 0) },
      onTaskFailure: ({ task, error }) => {
        kkkLogger.error(`[Bilibili] 动态${DYNAMIC_TASK_LABELS[task]}任务失败`, error)
      }
    })
  }

  const scope: DynamicParseScope = { ctx, dynamicInfo, getUserCard, runDynamicTasks }
  const parseDynamic = DYNAMIC_PARSERS.get(dynamicInfo.data.data.item.type)
  if (parseDynamic) return await parseDynamic(scope)
  const unknownItem = dynamicInfo.data.data.item
  await ctx.e.reply(`该动态类型「${unknownItem.type}」暂未支持解析`)
  return parseUnresolved(`未支持的动态类型 ${unknownItem.type}`)
}
