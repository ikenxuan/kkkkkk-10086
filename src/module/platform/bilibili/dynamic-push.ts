import { baseHeaders, Common, Config, downloadFile, mergeFile, Render, sanitizeFilenameSegment, uploadFile, Version } from '@/module/utils/index'
import { buildBilibiliAdditionalCard, cover, generateDecorationCard, replacetext } from './dynamic-card'
import { buildDynamicAuthorFields, buildForwardAuthorBase, buildForwardLiveContent } from './dynamic-info'
import { buildForwardPayload, buildLiveRcmdPayload } from './dynamic-payload'
import { dedupeBilibiliVideoStreams, getBilibiliDash, getBilibiliPayload } from './stream'
import { bilibiliProcessVideos, getvideosize } from './videoQuality'
import {
  applyBilibiliEmojiTable,
  buildBilibiliArticleRichText,
  buildBilibiliRichTextForwardNodes,
  formatBilibiliVideoDescRichText
} from './dynamicText'
import { loadBilibiliArticle, buildArticleCardPayload } from './article-loader'
import { createBilibiliRichTextForwardMessage } from './richtext-message'
import { bilibiliFetcher, buildAmagiRequestConfig, loadAmagiEnums } from '@/module/utils/amagiClient'
import { buildDynamicImageMessages } from './dynamic-images'
import { bilibiliDB } from '@/module/db/index'
import type { BilibiliFilterPushItem } from '@/module/db/bilibili'
import common from '@/runtime/common'
import fs from 'node:fs'
import type { AmagiFetchers } from '@/module/utils/types'
import type { AmagiResponse, BiliUserProfile, BilibiliArticleContent, BilibiliArticleInfo, BilibiliLiveCard, BilibiliPushEvent, BilibiliVideoInfo, ForwardNodes, GroupSendable, RenderResult, WillBePushList } from './types'
import { kkkLogger } from '@/module/utils/logger'

const { DynamicType, MajorType } = loadAmagiEnums()

export const asAmagiResponse = <T>(value: unknown): AmagiResponse<T> => value as AmagiResponse<T>

/** 形状对齐 downloadFileOptions['headers'] */
const bilibiliBaseHeaders = {
  ...baseHeaders,
  Referer: 'https://api.bilibili.com/',
  Cookie: Config.cookies.bilibili
}

/**
 * 推送时的「二次解析」是否覆盖该动态类型。配置缺省按「全部允许」：`Config` 只做浅合并，用户写了 `push:` 这层就可能读不到 parseDynamicTypes，不能因此把二次解析整个关掉；显式空数组则一个都不解析。
 */
const isParseDynamicTypeAllowed = (dynamicType: string): boolean => {
  const configured = Config.bilibili?.push?.parseDynamicTypes
  if (!Array.isArray(configured)) return true
  return (configured as string[]).includes(dynamicType)
}

/** 动态推送从 `Bilibilipush` 实例借走的能力，只传这几样，免得 push.ts 与本模块互相 import */
export interface BilibiliDynamicPushIo {
  amagi: AmagiFetchers
  e: BilibiliPushEvent | undefined
  /** 错误卡片要从 amagi 的 Proxy 里够到群号，而那里够不到实例 */
  setPushContext: (value: { groupWithBot: string[] } | undefined) => void
}

/**
 * 一次推送的可变上下文。**每次调用新建**，绝不能提升成模块级：
 * 模块级会让两个群同时推送时互相覆盖，而四套 typecheck 和全部单测都不会报。
 */
interface BilibiliDynamicPushContext {
  /** 阶段一按动态类型改写（过滤命中、类型不支持、专栏取数失败），阶段二据此决定发不发、写不写已推标记 */
  skip: boolean
  /** 番剧/影视不下载视频，只发卡片；阶段一写、阶段二 AV 分支读 */
  send_video: boolean
  img: RenderResult
  /** 阶段一 AV 分支取到的视频详情，阶段二下载与合并都用它 */
  dycrad: BilibiliVideoInfo | undefined
  /** 阶段一 ARTICLE 分支备好的合并转发内容，阶段二发卡片前先发它 */
  articleForwardPayload: {
    body: ReturnType<typeof buildBilibiliArticleRichText>
    forwardNodes: Awaited<ReturnType<typeof buildBilibiliRichTextForwardNodes>>
    title: string
    summary: string
    shareUrl: string
  } | null
}

/**
 * 按动态类型渲染并发送；成功 true，失败 false
 * @param data - 包含动态相关信息的对象
 * @param io - 从 `Bilibilipush` 实例借走的取数、事件与 pushContext 写入能力
 * @returns 成功 true，失败 false
 */
export const runBilibiliDynamicPush = async (data: WillBePushList, io: BilibiliDynamicPushIo): Promise<boolean> => {
  const ctx: BilibiliDynamicPushContext = {
    skip: false,
    send_video: true,
    img: [],
    dycrad: undefined,
    articleForwardPayload: null
  }

  try {
    for (const dynamicId in data) {
      const dynamicItem = data[dynamicId]
      if (!dynamicItem) continue

      kkkLogger.mark(`
        ${logger.blue('开始处理并渲染B站动态图片')}
        ${logger.cyan('UP')}: ${logger.green(dynamicItem.remark)}
        ${logger.cyan('动态id')}：${logger.yellow(dynamicId)}
        ${logger.cyan('访问地址')}：${logger.green('https://t.bilibili.com/' + dynamicId)}`)

      ctx.skip = await skipDynamic(dynamicItem)
      ctx.send_video = true
      ctx.img = []
      ctx.dycrad = undefined
      ctx.articleForwardPayload = null

      // 放在 `if (!skip)` 之外：一旦有人加了不受 skip 保护的 amagi 调用，卡片会挂上上一条动态的群号；拼回 `群号:机器人账号` 是为了和 pushContext 收配置原文的口径一致（Base.ts parsePushTargets）
      io.setPushContext({
        groupWithBot: dynamicItem.targets.map(target => `${target.groupId}:${target.botId}`)
      })

      if (!ctx.skip) {
        const userINFO = asAmagiResponse<BiliUserProfile>(await io.amagi.bilibili.fetchUserCard({ host_mid: dynamicItem.host_mid }, buildAmagiRequestConfig()))
        const emojiResponse = asAmagiResponse<{ data?: { packages?: unknown } }>(await io.amagi.bilibili.fetchEmojiList({}, buildAmagiRequestConfig()))
        const emojiDATA = extractEmojisData(emojiResponse?.data?.data?.packages || [])

        switch (dynamicItem.dynamic_type) {
          /** 处理图文动态 */
          case DynamicType.DRAW: {
            if (dynamicItem.Dynamic_Data.modules.module_dynamic?.topic !== null && dynamicItem.Dynamic_Data.modules.module_dynamic && dynamicItem.Dynamic_Data.modules.module_dynamic.topic !== null) {
              const name = dynamicItem.Dynamic_Data.modules.module_dynamic.topic?.name
              dynamicItem.Dynamic_Data.modules.module_dynamic.major?.opus?.summary?.rich_text_nodes?.unshift({
                orig_text: name,
                text: name,
                type: 'topic',
                rid: dynamicItem.Dynamic_Data.modules.module_dynamic.topic?.id?.toString() || ''
              })
              if (dynamicItem.Dynamic_Data.modules.module_dynamic.major?.opus?.summary) {
                dynamicItem.Dynamic_Data.modules.module_dynamic.major.opus.summary.text = `${name}\n\n` + (dynamicItem.Dynamic_Data.modules.module_dynamic.major?.opus?.summary?.text || '')
              }
            }
            ctx.img = await Render('bilibili/dynamic/DYNAMIC_TYPE_DRAW',
              {
                image_url: cover(dynamicItem.Dynamic_Data.modules.module_dynamic.major?.opus?.pics ||
                  dynamicItem.Dynamic_Data.modules.module_dynamic.major?.draw?.items || []),
                text: replacetext(
                  dynamicItem.Dynamic_Data.modules.module_dynamic.major?.opus?.summary?.text || '',
                  dynamicItem.Dynamic_Data.modules.module_dynamic.major?.opus?.summary?.rich_text_nodes || []
                ),
                additional: buildBilibiliAdditionalCard(dynamicItem.Dynamic_Data.modules.module_dynamic.additional),
                // 'auto' 让模板按图片数自己挑布局，规则在 DYNAMIC_TYPE_DRAW.tsx 里
                imageLayout: 'auto',
                dianzan: Common.count(dynamicItem.Dynamic_Data.modules.module_stat.like.count),
                pinglun: Common.count(dynamicItem.Dynamic_Data.modules.module_stat.comment.count),
                share: Common.count(dynamicItem.Dynamic_Data.modules.module_stat.forward.count),
                dynamic_id: String(dynamicItem.Dynamic_Data.id_str),
                decoration_card: generateDecorationCard(dynamicItem.Dynamic_Data.modules.module_author?.decoration_card),
                ...buildDynamicAuthorFields({
                  card: userINFO?.data?.data?.card ?? {},
                  attention: userINFO?.data?.data?.card?.attention,
                  follower: userINFO?.data?.data?.follower,
                  likeNum: userINFO?.data?.data?.like_num,
                  createTime: Common.convertTimestampToDateTime(dynamicItem.Dynamic_Data.modules.module_author.pub_ts),
                  avatarUrl: dynamicItem.Dynamic_Data.modules.module_author.face,
                  frame: dynamicItem.Dynamic_Data.modules.module_author.pendant.image,
                  userShortId: dynamicItem.host_mid,
                  shareUrl: 'https://t.bilibili.com/' + dynamicItem.Dynamic_Data.id_str,
                  dynamicTYPE: '图文动态推送'
                })
              }
            )
            break
          }
          /** 处理纯文动态 */
          case DynamicType.WORD: {
            // 富文本构建一般已带 emoji 节点，剩下的 `[表情名]` 字面量再用表情表补一遍
            const text = applyBilibiliEmojiTable(
              replacetext(
                dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.text || '',
                dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.rich_text_nodes || []
              ),
              emojiDATA
            )
            ctx.img = await Render('bilibili/dynamic/DYNAMIC_TYPE_WORD',
              {
                text,
                additional: buildBilibiliAdditionalCard(dynamicItem.Dynamic_Data.modules.module_dynamic.additional),
                dianzan: Common.count(dynamicItem.Dynamic_Data.modules.module_stat.like.count),
                pinglun: Common.count(dynamicItem.Dynamic_Data.modules.module_stat.comment.count),
                share: Common.count(dynamicItem.Dynamic_Data.modules.module_stat.forward.count),
                dynamic_id: String(dynamicItem.Dynamic_Data.id_str),
                decoration_card: generateDecorationCard(dynamicItem.Dynamic_Data.modules.module_author?.decoration_card),
                ...buildDynamicAuthorFields({
                  card: userINFO.data.data.card,
                  attention: userINFO.data.data.card.attention,
                  follower: userINFO.data.data.follower,
                  likeNum: userINFO.data.data.like_num,
                  createTime: Common.convertTimestampToDateTime(dynamicItem.Dynamic_Data.modules.module_author.pub_ts),
                  avatarUrl: dynamicItem.Dynamic_Data.modules.module_author.face,
                  frame: dynamicItem.Dynamic_Data.modules.module_author.pendant.image,
                  userShortId: dynamicItem.host_mid,
                  shareUrl: 'https://t.bilibili.com/' + dynamicItem.Dynamic_Data.id_str,
                  dynamicTYPE: '纯文动态推送'
                })
              }
            )
            break
          }
          /** 处理视频动态 */
          case DynamicType.AV: {
            if (dynamicItem.Dynamic_Data.modules.module_dynamic.major?.type === 'MAJOR_TYPE_ARCHIVE') {
              const bvid = dynamicItem.Dynamic_Data?.modules.module_dynamic.major?.archive?.bvid || ''
              // 这一跳迁移前就是匿名取（`''`），原样保留：推送量大，带登录态更容易把 ck 推上风控
              const INFODATA = asAmagiResponse<{ data: BilibiliVideoInfo }>(await bilibiliFetcher.fetchVideoInfo({ bvid }, buildAmagiRequestConfig('')))
              ctx.dycrad = INFODATA.data.data

              if (INFODATA.data.data.redirect_url) {
                ctx.send_video = false
                kkkLogger.debug(`UP主：${INFODATA.data.data.owner.name} 的该动态类型为${logger.yellow('番剧或影视')}，默认跳过不下载，直达：${logger.green(INFODATA.data.data.redirect_url)}`)
              }
              ctx.img = await Render('bilibili/dynamic/DYNAMIC_TYPE_AV',
                {
                  // 契约是单张封面字符串，不是数组
                  image_url: INFODATA.data.data.pic,
                  text: replacetext(INFODATA.data.data.title, []),
                  desc: formatBilibiliVideoDescRichText(INFODATA.data.data.desc_v2, ctx.dycrad.desc || ''),
                  dynamic_text: replacetext(
                    dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.text || '',
                    dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.rich_text_nodes || []
                  ),
                  dianzan: Common.count(INFODATA.data.data.stat.like),
                  pinglun: Common.count(INFODATA.data.data.stat.reply),
                  share: Common.count(INFODATA.data.data.stat.share),
                  view: Common.count(ctx.dycrad.stat.view),
                  coin: Common.count(ctx.dycrad.stat.coin),
                  duration_text: dynamicItem.Dynamic_Data.modules.module_dynamic.major?.archive?.duration_text || '0:00',
                  page_length: INFODATA.data.data.pages?.length || 1,
                  dynamic_id: String(dynamicItem.Dynamic_Data.id_str),
                  decoration_card: generateDecorationCard(dynamicItem.Dynamic_Data.modules.module_author?.decoration_card),
                  ...buildDynamicAuthorFields({
                    card: userINFO.data.data.card,
                    attention: userINFO.data.data.card.attention,
                    follower: userINFO.data.data.follower,
                    likeNum: userINFO.data.data.like_num,
                    createTime: Common.convertTimestampToDateTime(INFODATA.data.data.ctime),
                    avatarUrl: INFODATA.data.data.owner.face,
                    frame: dynamicItem.Dynamic_Data.modules.module_author.pendant.image,
                    userShortId: dynamicItem.host_mid,
                    shareUrl: 'https://www.bilibili.com/video/' + bvid,
                    dynamicTYPE: '视频动态推送'
                  })
                }
              )
            }
            break
          }
          /** 处理直播动态 */
          case DynamicType.LIVE_RCMD: {
            const liveContent = dynamicItem.Dynamic_Data.modules.module_dynamic.major?.live_rcmd?.content
            if (!liveContent) {
              ctx.skip = true
              break
            }
            const liveCard = JSON.parse(liveContent) as BilibiliLiveCard
            ctx.img = await Render('bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD', buildLiveRcmdPayload({
              liveInfo: liveCard.live_play_info,
              card: userINFO.data.data.card,
              follower: userINFO.data.data.follower,
              moduleAuthor: dynamicItem.Dynamic_Data.modules.module_author,
              dynamicTYPE: '直播动态推送'
            }))
            break
          }
          /** 处理转发动态 */
          case DynamicType.FORWARD: {
            const text = replacetext(dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.text || '', dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.rich_text_nodes || [])
            const originalMajor = dynamicItem.Dynamic_Data.orig.modules.module_dynamic.major
            const originalAuthor = dynamicItem.Dynamic_Data.orig.modules.module_author
            // 同 bilibili.ts：用 IIFE 让每个分支直接 return 对应的键，TS 按联合类型逐个校验；`let param = {}` 逐分支赋值时漏字段拦不住
            const originalContent = (() => {
              const authorBase = buildForwardAuthorBase(originalAuthor)
              switch (dynamicItem.Dynamic_Data.orig.type) {
                case DynamicType.AV: {
                  const origDesc = dynamicItem.Dynamic_Data.orig.modules.module_dynamic.desc
                  return {
                    DYNAMIC_TYPE_AV: {
                      ...authorBase,
                      cover: originalMajor?.archive?.cover ?? '',
                      duration_text: originalMajor?.archive?.duration_text ?? '',
                      // 契约要 string，模板直接拼在「{play}观看 {danmaku}弹幕」里
                      play: Common.count(originalMajor?.archive?.stat?.play ?? 0),
                      danmaku: Common.count(originalMajor?.archive?.stat?.danmaku ?? 0),
                      // 模板对 title 走 renderRichTextToReact，必须是富文本
                      title: replacetext(originalMajor?.archive?.title ?? '', []),
                      // 模板读 `content.text.nodes.length` 没有短路，text 必须传
                      text: replacetext(origDesc?.text || '', origDesc?.rich_text_nodes || [])
                    }
                  }
                }
                case DynamicType.DRAW: {
                  const summary = originalMajor?.opus?.summary
                  return {
                    DYNAMIC_TYPE_DRAW: {
                      ...authorBase,
                      text: replacetext(summary?.text || '', summary?.rich_text_nodes || []),
                      image_url: cover(originalMajor?.opus?.pics || originalMajor?.draw?.items || [])
                    }
                  }
                }
                case DynamicType.WORD: {
                  const summary = originalMajor?.opus?.summary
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
                    originalMajor?.live_rcmd?.content,
                    `UP主：${dynamicItem.remark}的转发直播动态缺少直播卡片数据`
                  )
                }
                case DynamicType.FORWARD:
                default: {
                  kkkLogger.warn(`UP主：${dynamicItem.remark}的${logger.green('转发动态')}转发的原动态类型为「${logger.yellow(dynamicItem.Dynamic_Data.orig.type)}」暂未支持解析`)
                  return {}
                }
              }
            })()
            ctx.img = await Render('bilibili/dynamic/DYNAMIC_TYPE_FORWARD', buildForwardPayload({
              text,
              dynamicId: dynamicItem.Dynamic_Data.id_str,
              moduleAuthor: dynamicItem.Dynamic_Data.modules.module_author,
              stat: dynamicItem.Dynamic_Data.modules.module_stat,
              originalContent,
              author: buildDynamicAuthorFields({
                card: userINFO.data.data.card,
                attention: userINFO.data.data.card.attention,
                follower: userINFO.data.data.follower,
                likeNum: userINFO.data.data.like_num,
                // 跟同文件其他推送路由保持一致：pub_time 是可选的，pub_ts 才是必填时间戳
                createTime: Common.convertTimestampToDateTime(dynamicItem.Dynamic_Data.modules.module_author.pub_ts),
                avatarUrl: dynamicItem.Dynamic_Data.modules.module_author.face,
                frame: dynamicItem.Dynamic_Data.modules.module_author.pendant.image,
                userShortId: dynamicItem.Dynamic_Data.modules.module_author.mid,
                shareUrl: 'https://t.bilibili.com/' + dynamicItem.Dynamic_Data.id_str,
                dynamicTYPE: '转发动态推送'
              })
            }))
            break
          }
          case DynamicType.ARTICLE: {
            const articleIdValue = dynamicItem.Dynamic_Data.basic?.rid_str ||
              dynamicItem.Dynamic_Data.basic?.rid?.toString?.() ||
              dynamicItem.Dynamic_Data.modules?.module_dynamic?.major?.article?.id?.toString?.()
            const articleId = articleIdValue ? String(articleIdValue) : ''

            if (!articleId) {
              ctx.skip = true
              kkkLogger.warn(`UP主：${dynamicItem.remark} 的专栏动态缺少专栏 ID，跳过推送`)
              break
            }

            let articleData: BilibiliArticleInfo | undefined
            let articleContent: BilibiliArticleContent | undefined
            try {
              const [articleInfoBaseRaw, articleInfoRaw] = await Promise.all([
                io.amagi.bilibili.fetchArticleInfo({ id: articleId }, buildAmagiRequestConfig()),
                io.amagi.bilibili.fetchArticleContent({ id: articleId }, buildAmagiRequestConfig())
              ])
              articleData = asAmagiResponse<{ data: BilibiliArticleInfo }>(articleInfoBaseRaw).data.data
              articleContent = asAmagiResponse<{ data: BilibiliArticleContent }>(articleInfoRaw).data.data
            } catch (error) {
              // 整批动态共用最外层 try，取数抛错冲出去会把同批后面的动态一起丢掉
              ctx.skip = true
              kkkLogger.warn(`UP主：${dynamicItem.remark} 的专栏 ${articleId} 取数失败，跳过本次推送`, error)
              break
            }

            // 专栏被删除或设为私密时接口照常 200，data 却是 null
            if (!articleData || !articleContent) {
              ctx.skip = true
              kkkLogger.warn(`UP主：${dynamicItem.remark} 的专栏 ${articleId} 未返回内容，跳过本次推送`)
              break
            }

            const article = await loadBilibiliArticle(
              articleData,
              articleContent,
              articleId,
              dynamicItem.Dynamic_Data.modules.module_dynamic?.major?.article?.title
            )
            ctx.articleForwardPayload = {
              body: article.body,
              forwardNodes: article.forwardNodes,
              title: article.title,
              summary: article.summary,
              shareUrl: article.shareUrl
            }

            ctx.img = await Render('bilibili/dynamic/DYNAMIC_TYPE_ARTICLE', buildArticleCardPayload(article, buildDynamicAuthorFields({
              card: userINFO.data.data.card,
              attention: userINFO.data.data.card.attention,
              follower: userINFO.data.data.follower,
              likeNum: userINFO.data.data.like_num,
              createTime: dynamicItem.Dynamic_Data.modules.module_author.pub_time ||
                Common.convertTimestampToDateTime(dynamicItem.Dynamic_Data.modules.module_author.pub_ts),
              avatarUrl: userINFO.data.data.card.face,
              frame: dynamicItem.Dynamic_Data.modules.module_author.pendant.image,
              userShortId: userINFO.data.data.card.mid,
              shareUrl: article.shareUrl,
              dynamicTYPE: '专栏动态推送'
            })))
            break
          }
          /** 未处理的动态类型 */
          default: {
            ctx.skip = true
            kkkLogger.warn(`UP主：${dynamicItem.remark}「${dynamicItem.dynamic_type}」动态类型的暂未支持推送\n动态地址：${'https://t.bilibili.com/' + dynamicItem.Dynamic_Data.id_str}`)
            break
          }
        }
      }

      // Render 返回 false（截图超时、模板报错）时不能落到下面的假 message_id 兜底：那会写已推缓存，这条动态永远不再重试
      if (!ctx.skip && ctx.img === false) {
        kkkLogger.warn(`[Bilibili 推送] 动态 ${dynamicId} 渲染失败，保留未推送状态等待下一轮重试`)
        continue
      }

      for (const target of dynamicItem.targets) {
        // 「不必再重发」：被过滤跳过、发送成功、或 bot/群不存在的兜底。二次解析失败不改它 —— 卡片已经出去了，重发只会让群里看到两遍
        let cardDelivered = ctx.skip
        try {
          let status
          if (!ctx.skip) {
            const { groupId, botId } = target
            const group = Bot?.[botId]?.pickGroup(groupId)
            // 发送消息,如果bot不存在或群组不存在,则默认message_id为1,防止bot上线发一堆消息
            if (group) {
              if (dynamicItem.dynamic_type === DynamicType.ARTICLE && ctx.articleForwardPayload) {
                const forwardMessage = await createBilibiliRichTextForwardMessage(
                  ctx.articleForwardPayload.forwardNodes,
                  {
                    segmentFactory: {
                      text: value => segment.text?.(value) ?? value,
                      image: url => segment.image(url)
                    },
                    makeForwardMsg: async (messages, title) => {
                      if (Version.BotName === 'Miao-Yunzai') {
                        return await Bot.makeForwardMsg(messages.map(message => ({
                          user_id: 2854196310,
                          message
                        })) as ForwardNodes)
                      }
                      return await common.makeForwardMsg(Bot?.[botId], messages, title)
                    },
                    title: '专栏内容'
                  }
                )
                if (forwardMessage) await group.sendMsg(forwardMessage as GroupSendable)
              }
              status = ctx.img ? await group.sendMsg(ctx.img as GroupSendable) : { message_id: '1' }
            } else {
              kkkLogger.warn(`bot${botId}不存在或群${groupId}不存在`)
              status = { message_id: '1' }
            }
            cardDelivered = Boolean(status?.message_id)
            // parsedynamic 是「要不要顺带解析」的总开关，parseDynamicTypes 才是「解析哪些类型」，两者都要看
            if (Config.bilibili?.push?.parsedynamic && isParseDynamicTypeAllowed(dynamicItem.dynamic_type)) {
              switch (dynamicItem.dynamic_type) {
                case 'DYNAMIC_TYPE_AV': {
                  if (ctx.send_video) {
                    if (!ctx.dycrad) break
                    let videoSize = ''
                    const playUrlData = await io.amagi.bilibili.fetchVideoStreamUrl({
                      avid: ctx.dycrad.aid,
                      cid: ctx.dycrad.cid
                    }, buildAmagiRequestConfig())
                    const playUrlPayload = getBilibiliPayload(playUrlData)
                    const playUrlDash = getBilibiliDash(playUrlData)
                    const simplify = dedupeBilibiliVideoStreams(playUrlDash.video)
                    playUrlDash.video = simplify
                    const correctList = await bilibiliProcessVideos({
                      accept_description: playUrlPayload.accept_description ?? [],
                      bvid: ctx.dycrad.bvid,
                      qn: Config.bilibili.push.pushVideoQuality,
                      maxAutoVideoSize: Config.bilibili.push.pushMaxAutoVideoSize
                    }, simplify, playUrlDash.audio?.[0]?.base_url || '')
                    playUrlDash.video = correctList.videoList
                    playUrlPayload.accept_description = correctList.accept_description
                    videoSize = await getvideosize(
                      correctList.videoList?.[0]?.base_url || '',
                      playUrlDash.audio?.[0]?.base_url || '',
                      ctx.dycrad.bvid || ''
                    )
                    if ((Config.upload.usefilelimit && Number(videoSize) > Number(Config.upload.filelimit)) && !Config.upload.compress) {
                      Bot?.[botId]?.pickGroup(groupId) && await Bot?.[botId]?.pickGroup(groupId)?.sendMsg(
                        [
                          `设定的最大上传大小为 ${Config.upload.filelimit}MB\n当前解析到的视频大小为 ${Number(videoSize)}MB\n视频太大了，还是去B站看吧~`,
                          segment.reply(
                            status && typeof status === 'object' && 'message_id' in status
                              ? String(status.message_id)
                              : '1'
                          )
                        ]
                      )
                      break
                    }
                    kkkLogger.mark(`当前处于自动推送状态，解析到的视频大小为 ${logger.yellow(Number(videoSize))} MB`)
                    const infoData = asAmagiResponse<{ data: BilibiliVideoInfo }>(await io.amagi.bilibili.fetchVideoInfo({ bvid: ctx.dycrad.bvid }, buildAmagiRequestConfig()))
                    const mp4File = await downloadFile(
                      playUrlDash.video?.[0]?.base_url || '',
                      {
                        title: `Bil_V_${infoData.data.data.bvid}.mp4`,
                        headers: bilibiliBaseHeaders
                      }
                    )
                    const mp3File = await downloadFile(
                      playUrlDash.audio?.[0]?.base_url || '',
                      {
                        title: `Bil_A_${infoData.data.data.bvid}.mp3`,
                        headers: bilibiliBaseHeaders
                      }
                    )

                    if (mp4File.filepath && mp3File.filepath) {
                      await mergeFile('二合一（视频 + 音频）', {
                        path: mp4File.filepath,
                        path2: mp3File.filepath,
                        resultPath: Common.tempDri.video + `Bil_Result_${infoData.data.data.bvid}.mp4`,
                        callback: async (success, resultPath) => {
                          if (success) {
                            const filePath = Common.tempDri.video + `tmp_${Date.now()}.mp4`
                            fs.renameSync(resultPath, filePath)
                            kkkLogger.mark(`视频文件重命名完成: ${resultPath.split('/').pop()} -> ${filePath.split('/').pop()}`)
                            kkkLogger.mark('正在尝试删除缓存文件')
                            await Common.removeFile(mp4File.filepath, true)
                            await Common.removeFile(mp3File.filepath, true)

                            const stats = fs.statSync(filePath)
                            const fileSizeInMB = Number((stats.size / (1024 * 1024)).toFixed(2))
                            if (fileSizeInMB > (Config.upload?.groupfilevalue || 100)) {
                              return await uploadFile(
                                io.e ?? {},
                                { filepath: filePath, totalBytes: fileSizeInMB, originTitle: sanitizeFilenameSegment(infoData.data.data.desc, 50, 'B站视频') },
                                '',
                                { useGroupFile: true, active: true, activeOption: { group_id: groupId, uin: botId } }
                              )
                            } else {
                              /** 因为本地合成，没有视频直链 */
                              return await uploadFile(
                                io.e ?? {},
                                { filepath: filePath, totalBytes: fileSizeInMB },
                                '',
                                { active: true, activeOption: { group_id: groupId, uin: botId } }
                              )
                            }
                          } else {
                            await Common.removeFile(mp4File.filepath, true)
                            await Common.removeFile(mp3File.filepath, true)
                            return true
                          }
                        }
                      })
                    }
                  }
                  break
                }
                case 'DYNAMIC_TYPE_DRAW': {
                  const tempFiles: Array<{ filepath?: string }> = []
                  const images = (
                    dynamicItem.Dynamic_Data.modules.module_dynamic?.major &&
                    dynamicItem.Dynamic_Data.modules.module_dynamic?.major?.draw?.items
                  ) || dynamicItem.Dynamic_Data.modules.module_dynamic?.major?.opus?.pics || []

                  try {
                    const imgArray = await buildDynamicImageMessages(images, {
                      pickUrl: img2 => img2.src ?? img2.url,
                      livePhotoHeaders: {
                        ...bilibiliBaseHeaders,
                        Referer: 'https://www.bilibili.com/'
                      },
                      imageHeaders: bilibiliBaseHeaders,
                      title: dynamicItem.remark || 'B站动态图片',
                      tempFiles
                    })

                    // 发送必须留在 try 内、清理之前：非 base64 模式的实况图消息段只带 `file://` 路径（见 common/livePhoto.ts）；一张都没解析出来也只放弃本次二次解析，return false 会丢掉同轮后面所有 UP 的动态
                    if (imgArray.length) {
                      const forwardMsg = Version.BotName === 'Miao-Yunzai'
                        ? Bot?.makeForwardMsg(imgArray.map(img => ({
                          user_id: 2854196310,
                          message: img
                        })) as ForwardNodes)
                        : common?.makeForwardMsg(Bot?.[botId], imgArray, '动态图片')
                      if (Bot?.[botId]?.pickGroup(groupId) && forwardMsg) {
                        await Bot[botId].pickGroup(groupId).sendMsg(forwardMsg as GroupSendable)
                      } else {
                        kkkLogger.warn(`bot${botId}不存在或群${groupId}不存在`)
                      }
                    } else {
                      kkkLogger.warn(`[Bilibili 推送] 动态 ${dynamicId} 没有可发送的图片内容，跳过二次解析`)
                    }
                  } finally {
                    for (const item of tempFiles) {
                      if (item?.filepath) await Common.removeFile(item.filepath, true)
                    }
                  }
                  break
                }
              }
            }
          }
        } catch (e) {
          kkkLogger.error(e)
        } finally {
          // 只有确实送达（或被过滤跳过）才写已推标记：发送抛错（风控、网络抖动、消息过长）时写缓存等于永久吞掉这条动态
          if (cardDelivered) {
            await bilibiliDB?.addDynamicCache(
              dynamicId,
              dynamicItem.host_mid,
              target.groupId,
              dynamicItem.dynamic_type
            )
          }
        }
      }
    }
  } catch (e) {
    kkkLogger.error('推送动态列表失败', e)
    return false
  } finally {
    // 出了循环 pushContext 就不该再有值，留着会让后续任何走同一实例的接口错误挂上最后那条动态的群号
    io.setPushContext(undefined)
  }
  return true
}

/**
 * 从段落数据里抽出表情 {text, url} 列表
 * @param data - 表情数据的数组，每个元素是一个表情包
 * @returns 表情名称与图片地址的列表
 */
export const extractEmojisData = (data: unknown): Array<{ text: string, url: string }> => {
  if (!Array.isArray(data)) return []

  const emojis: Array<{ text: string, url: string }> = []
  for (const paragraph of data) {
    if (typeof paragraph !== 'object' || paragraph === null || !('emote' in paragraph) || !Array.isArray(paragraph.emote)) continue
    for (const emoji of paragraph.emote) {
      if (typeof emoji !== 'object' || emoji === null || !('text' in emoji) || !('url' in emoji)) continue
      if (emoji.text && emoji.url) emojis.push({ text: String(emoji.text), url: String(emoji.url) })
    }
  }
  return emojis
}

/**
 * 标题或话题标签命中屏蔽词 / 屏蔽标签时返回 true，表示跳过推送
 * @param PushItem - 推送项
 * @returns 是否应该跳过推送
 */
export const skipDynamic = async (PushItem: BilibiliFilterPushItem): Promise<boolean> => {
  const tags: string[] = []

  const moduleDynamic = PushItem.Dynamic_Data.modules?.module_dynamic
  if (moduleDynamic?.desc?.rich_text_nodes) {
    for (const node of moduleDynamic.desc.rich_text_nodes) {
      if (node.type === 'topic') {
        if (node.orig_text) {
          tags.push(node.orig_text)
        }
      }
    }
  }

  const originalMajor = PushItem.Dynamic_Data.orig?.modules?.module_dynamic?.major
  if (PushItem.Dynamic_Data.type === DynamicType.FORWARD && originalMajor) {
    const majorType = 'type' in originalMajor ? originalMajor.type : undefined
    if (
      majorType === MajorType.DRAW ||
      majorType === MajorType.OPUS ||
      majorType === MajorType.LIVE_RCMD
    ) {
      for (const node of originalMajor.opus?.summary?.rich_text_nodes ?? []) {
        if (node.type === 'topic' && node.orig_text) {
          tags.push(node.orig_text)
        }
      }
    }
  }

  kkkLogger.debug(`检查动态是否需要过滤：https://t.bilibili.com/${PushItem.Dynamic_Data.id_str}`)
  const shouldFilter = await bilibiliDB?.shouldFilter(PushItem, tags)
  return Boolean(shouldFilter)
}
