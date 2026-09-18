import { Base, baseHeaders, Common, Config, downloadFile, mergeFile, Render, uploadFile, Version, sanitizeFilenameSegment } from '@/module/utils/index'
import { buildBilibiliAdditionalCard, cover, generateDecorationCard, replacetext } from './dynamic-card'
import { buildDynamicAuthorFields, buildForwardAuthorBase, buildForwardLiveContent } from './dynamic-info'
import { buildForwardPayload, buildLiveRcmdPayload } from './dynamic-payload'
import { dedupeBilibiliVideoStreams, getBilibiliDash, getBilibiliPayload } from './stream'
import { bilibiliProcessVideos, getvideosize } from './videoQuality'
import { buildBilibiliLiveSessionId, parseBilibiliLiveStartedAt } from './live-status'
import {
  applyBilibiliEmojiTable,
  buildBilibiliArticleRichText,
  buildBilibiliRichTextForwardNodes,
  formatBilibiliVideoDescRichText
} from './dynamicText'
import { loadBilibiliArticle, buildArticleCardPayload } from './article-loader'
import { createBilibiliRichTextForwardMessage } from './richtext-message'
import { bilibiliFetcher, buildAmagiRequestConfig } from '@/module/utils/amagiClient'
import { buildDynamicImageMessages } from './dynamic-images'
import { withDownloadBucket } from '@/module/utils/Network/DownloadBudget'
import { buildPushListGroupInfo, matchesGroup } from '@/module/platform/common/pushList'
import { bilibiliDB, cleanOldDynamicCache } from '@/module/db/index'
import type { BilibiliFilterPushItem } from '@/module/db/bilibili'
import common from '@/runtime/host/common'
import type { BilibiliPushItem as BilibiliPushConfigItem } from '@/types/config'
import fs from 'node:fs'
import { getErrorMessage } from '@/module/utils/error-message'
import { loadAmagiEnums } from '@/module/utils/amagiClient'
import type { AmagiResponse, BiliUserDynamic, BiliUserProfile, BilibiliArticleContent, BilibiliArticleInfo, BilibiliDynamicItem, BilibiliDynamicPayload, BilibiliLiveCard, BilibiliLiveRoomInfo, BilibiliPushEvent, BilibiliPushTarget, BilibiliUserLiveStatus, BilibiliVideoInfo, ForwardNodes, GroupSendable, RenderResult, WillBePushList } from './types'
import { kkkLogger } from '@/module/utils/logger'

const { DynamicType, MajorType } = loadAmagiEnums()

const asAmagiResponse = <T>(value: unknown): AmagiResponse<T> => value as AmagiResponse<T>

/** 将直播状态接口适配为现有动态推送链路使用的直播推荐项。 */
const createLiveDynamicItem = (
  sessionId: string,
  liveStartedAt: string,
  liveInfo: BilibiliLiveRoomInfo['data'],
  liveStatus: BilibiliUserLiveStatus['data']
): BilibiliDynamicItem => {
  const content = JSON.stringify({
    live_play_info: {
      area_name: liveInfo.area_name || '',
      cover: liveInfo.user_cover || liveStatus.cover || '',
      online: liveInfo.online || 0,
      room_id: liveInfo.room_id,
      title: liveInfo.title || liveStatus.title || '',
      watched_show: {
        text_large: liveInfo.watched_show?.text_large || `${liveInfo.online || 0}人观看`
      }
    }
  })

  return {
    id_str: sessionId,
    type: DynamicType.LIVE_RCMD,
    modules: {
      module_author: {
        face: '',
        mid: 0,
        name: '',
        pendant: { image: '' },
        pub_ts: Math.floor(Date.parse(liveStartedAt) / 1000)
      },
      module_dynamic: {
        major: {
          type: MajorType.LIVE_RCMD,
          live_rcmd: { content }
        },
        topic: null
      },
      module_stat: {
        comment: { count: 0 },
        forward: { count: 0 },
        like: { count: 0 }
      }
    },
    orig: undefined as unknown as BilibiliDynamicPayload
  }
}

export { DynamicType }

/** 形状对齐 downloadFileOptions['headers'] */
const bilibiliBaseHeaders = {
  ...baseHeaders,
  Referer: 'https://api.bilibili.com/',
  Cookie: Config.cookies.bilibili
}

const DEFAULT_BILIBILI_PUSH_TYPES = ['video', 'draw', 'word', 'live', 'forward', 'article'] as const
type BilibiliPushType = typeof DEFAULT_BILIBILI_PUSH_TYPES[number]

const BILIBILI_PUSH_TYPE_TO_DYNAMIC_TYPE: Record<BilibiliPushType, string> = {
  video: DynamicType.AV,
  draw: DynamicType.DRAW,
  word: DynamicType.WORD,
  live: DynamicType.LIVE_RCMD,
  forward: DynamicType.FORWARD,
  article: DynamicType.ARTICLE
}

const isBilibiliPushType = (value: unknown): value is BilibiliPushType => (
  typeof value === 'string' && (DEFAULT_BILIBILI_PUSH_TYPES as readonly string[]).includes(value)
)

/**
 * 推送时的「二次解析」是否覆盖该动态类型。配置缺省按「全部允许」：`Config` 只做浅合并，用户写了 `push:` 这层就可能读不到 parseDynamicTypes，不能因此把二次解析整个关掉；显式空数组则一个都不解析。
 */
const isParseDynamicTypeAllowed = (dynamicType: string): boolean => {
  const configured = Config.bilibili?.push?.parseDynamicTypes
  if (!Array.isArray(configured)) return true
  return (configured as string[]).includes(dynamicType)
}

export const normalizeBilibiliPushTypes = (pushTypes: unknown): BilibiliPushType[] => {
  if (!Array.isArray(pushTypes) || pushTypes.length === 0) return [...DEFAULT_BILIBILI_PUSH_TYPES]
  const result: BilibiliPushType[] = []
  for (const type of pushTypes) {
    if (isBilibiliPushType(type) && !result.includes(type)) result.push(type)
  }
  return result.length > 0 ? result : [...DEFAULT_BILIBILI_PUSH_TYPES]
}

export class Bilibilipush extends Base {
  declare e: BilibiliPushEvent | undefined
  force = false
  /**
   * @param {*} [e] - 事件对象，定时任务触发时没有事件
   * @param {boolean} [force=false] - 是否强制推送
   */
  constructor (e?: BilibiliPushEvent, force = false) {
    super(e)
    // 不拦 QQBot：开启全量消息后主动推送不受限（原先在构造函数里 return 还会漏掉下面的 force 赋值）
    this.force = force
  }

  /** 整段包在 `withDownloadBucket()` 里：主动推送不走 `runCoordinatedParse`，没有下载桶上下文时所有下载会落到 default 兜底桶，和别的平台抢额度 */
  async action (): Promise<boolean | void> {
    return await withDownloadBucket('bilibili', async () => {
      try {
        await this.syncConfigToDatabase()
        this.ensureConfigFields(Config.pushlist.bilibili || [])
        const deletedCount = await cleanOldDynamicCache('bilibili', 1)
        if (deletedCount > 0) {
          kkkLogger.info(`已清理 ${deletedCount} 条过期的B站动态缓存记录`)
        }

        const data = await this.getDynamicList(Config.pushlist.bilibili || [])
        const pushdata = await this.excludeAlreadyPushed(data.willbepushlist)

        if (Object.keys(pushdata).length === 0) return true

        if (this.force) {
          return await this.forcepush(pushdata)
        } else {
          return await this.getdata(pushdata)
        }
      } catch (error) {
        kkkLogger.error(error)
      }
    })
  }

  async syncConfigToDatabase (): Promise<void> {
    if (!Config.pushlist.bilibili || Config.pushlist.bilibili.length === 0) {
      return
    }

    await bilibiliDB?.syncConfigSubscriptions(Config.pushlist.bilibili)
  }

  /**
   * 补全新版推送字段，让旧配置可直接运行
   * @param {bilibiliPushItem[]} pushList 推送配置列表
   */
  ensureConfigFields (pushList: BilibiliPushConfigItem[]): void {
    if (!pushList.length) return

    // 改动直接算在磁盘上的最新值上，不用参数里那份快照落盘（那样会覆盖掉这期间别处的写入）。
    // 参数只用来判断「值不值得开一次读写」，省掉每轮推送都读一遍 yaml。
    const needsFix = pushList.some(item =>
      item.switch === undefined ||
      !Array.isArray(item.pushTypes) ||
      item.pushTypes.join(',') !== normalizeBilibiliPushTypes(item.pushTypes).join(',')
    )
    if (!needsFix) return

    Config.update('pushlist', 'bilibili', (current: BilibiliPushConfigItem[] | undefined) => {
      const list = Array.isArray(current) ? current : []
      let changed = false
      for (const item of list) {
        const pushTypes = normalizeBilibiliPushTypes(item.pushTypes)
        if (!Array.isArray(item.pushTypes) || item.pushTypes.join(',') !== pushTypes.join(',')) {
          item.pushTypes = pushTypes
          changed = true
        }
        if (item.switch === undefined) {
          item.switch = true
          changed = true
        }
      }
      return changed ? list : undefined
    })
  }

  /**
   * 按动态类型渲染并发送；成功 true，失败 false
   * @param {WillBePushList} data - 包含动态相关信息的对象
   * @returns {Promise<boolean>} - 返回处理结果，成功返回true，失败返回false
   */
  async getdata (data: WillBePushList): Promise<boolean> {
    try {
      for (const dynamicId in data) {
        const dynamicItem = data[dynamicId]
        if (!dynamicItem) continue

        kkkLogger.mark(`
        ${logger.blue('开始处理并渲染B站动态图片')}
        ${logger.cyan('UP')}: ${logger.green(dynamicItem.remark)}
        ${logger.cyan('动态id')}：${logger.yellow(dynamicId)}
        ${logger.cyan('访问地址')}：${logger.green('https://t.bilibili.com/' + dynamicId)}`)

        let skip = await skipDynamic(dynamicItem)
        let send_video = true
        let img: RenderResult = []
        let dycrad: BilibiliVideoInfo | undefined
        let articleForwardPayload: {
          body: ReturnType<typeof buildBilibiliArticleRichText>
          forwardNodes: Awaited<ReturnType<typeof buildBilibiliRichTextForwardNodes>>
          title: string
          summary: string
          shareUrl: string
        } | null = null

        // 放在 `if (!skip)` 之外：一旦有人加了不受 skip 保护的 amagi 调用，卡片会挂上上一条动态的群号。
        // 拼回 `群号:机器人账号` 是为了和 pushContext 收配置原文的口径一致（Base.ts parsePushTargets）。
        this.pushContext = {
          groupWithBot: dynamicItem.targets.map(target => `${target.groupId}:${target.botId}`)
        }

        if (!skip) {
          const userINFO = asAmagiResponse<BiliUserProfile>(await this.amagi.bilibili.fetchUserCard({ host_mid: dynamicItem.host_mid, typeMode: 'strict' }, Config.cookies.bilibili, buildAmagiRequestConfig()))
          const emojiResponse = asAmagiResponse<{ data?: { packages?: unknown } }>(await this.amagi.bilibili.fetchEmojiList({}, Config.cookies.bilibili, buildAmagiRequestConfig()))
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
              img = await Render('bilibili/dynamic/DYNAMIC_TYPE_DRAW',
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
              // 表情先交给富文本构建（B 站的 rich_text_nodes 一般已带 emoji 节点），
              // 剩下的 `[表情名]` 字面量再用表情表补一遍
              const text = applyBilibiliEmojiTable(
                replacetext(
                  dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.text || '',
                  dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.rich_text_nodes || []
                ),
                emojiDATA
              )
              img = await Render('bilibili/dynamic/DYNAMIC_TYPE_WORD',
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
                const INFODATA = asAmagiResponse<{ data: BilibiliVideoInfo }>(await bilibiliFetcher.fetchVideoInfo({ bvid, typeMode: 'strict' }, '', buildAmagiRequestConfig()))
                dycrad = INFODATA.data.data

                if (INFODATA.data.data.redirect_url) {
                  send_video = false
                  kkkLogger.debug(`UP主：${INFODATA.data.data.owner.name} 的该动态类型为${logger.yellow('番剧或影视')}，默认跳过不下载，直达：${logger.green(INFODATA.data.data.redirect_url)}`)
                }
                img = await Render('bilibili/dynamic/DYNAMIC_TYPE_AV',
                  {
                    // 契约是单张封面字符串，不是数组
                    image_url: INFODATA.data.data.pic,
                    text: replacetext(INFODATA.data.data.title, []),
                    desc: formatBilibiliVideoDescRichText(INFODATA.data.data.desc_v2, dycrad.desc || ''),
                    dynamic_text: replacetext(
                      dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.text || '',
                      dynamicItem.Dynamic_Data.modules.module_dynamic.desc?.rich_text_nodes || []
                    ),
                    dianzan: Common.count(INFODATA.data.data.stat.like),
                    pinglun: Common.count(INFODATA.data.data.stat.reply),
                    share: Common.count(INFODATA.data.data.stat.share),
                    view: Common.count(dycrad.stat.view),
                    coin: Common.count(dycrad.stat.coin),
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
                skip = true
                break
              }
              const liveCard = JSON.parse(liveContent) as BilibiliLiveCard
              img = await Render('bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD', buildLiveRcmdPayload({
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
              img = await Render('bilibili/dynamic/DYNAMIC_TYPE_FORWARD', buildForwardPayload({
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
                skip = true
                kkkLogger.warn(`UP主：${dynamicItem.remark} 的专栏动态缺少专栏 ID，跳过推送`)
                break
              }

              let articleData: BilibiliArticleInfo | undefined
              let articleContent: BilibiliArticleContent | undefined
              try {
                const [articleInfoBaseRaw, articleInfoRaw] = await Promise.all([
                  this.amagi.bilibili.fetchArticleInfo({ id: articleId, typeMode: 'strict' }, Config.cookies.bilibili, buildAmagiRequestConfig()),
                  this.amagi.bilibili.fetchArticleContent({ id: articleId, typeMode: 'strict' }, Config.cookies.bilibili, buildAmagiRequestConfig())
                ])
                articleData = asAmagiResponse<{ data: BilibiliArticleInfo }>(articleInfoBaseRaw).data.data
                articleContent = asAmagiResponse<{ data: BilibiliArticleContent }>(articleInfoRaw).data.data
              } catch (error) {
                // 整批动态共用最外层 try，取数抛错冲出去会把同批后面的动态一起丢掉
                skip = true
                kkkLogger.warn(`UP主：${dynamicItem.remark} 的专栏 ${articleId} 取数失败，跳过本次推送`, error)
                break
              }

              // 专栏被删除或设为私密时接口照常 200，data 却是 null
              if (!articleData || !articleContent) {
                skip = true
                kkkLogger.warn(`UP主：${dynamicItem.remark} 的专栏 ${articleId} 未返回内容，跳过本次推送`)
                break
              }

              const article = await loadBilibiliArticle(
                articleData,
                articleContent,
                articleId,
                dynamicItem.Dynamic_Data.modules.module_dynamic?.major?.article?.title
              )
              articleForwardPayload = {
                body: article.body,
                forwardNodes: article.forwardNodes,
                title: article.title,
                summary: article.summary,
                shareUrl: article.shareUrl
              }

              img = await Render('bilibili/dynamic/DYNAMIC_TYPE_ARTICLE', buildArticleCardPayload(article, buildDynamicAuthorFields({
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
              skip = true
              kkkLogger.warn(`UP主：${dynamicItem.remark}「${dynamicItem.dynamic_type}」动态类型的暂未支持推送\n动态地址：${'https://t.bilibili.com/' + dynamicItem.Dynamic_Data.id_str}`)
              break
            }
          }
        }

        // Render 返回 false（截图超时、模板报错）时不能落到下面的假 message_id 兜底：那会写已推缓存，这条动态永远不再重试
        if (!skip && img === false) {
          kkkLogger.warn(`[Bilibili 推送] 动态 ${dynamicId} 渲染失败，保留未推送状态等待下一轮重试`)
          continue
        }

        for (const target of dynamicItem.targets) {
          // 这条卡片是否已经「不必再重发」：被过滤跳过、发送成功、或 bot/群不存在的兜底。
          // 二次解析（视频/图集/专栏）失败不改变它 —— 卡片已经出去了，重发只会让群里看到两遍。
          let cardDelivered = skip
          try {
            let status
            if (!skip) {
              const { groupId, botId } = target
              const group = Bot?.[botId]?.pickGroup(groupId)
              // 发送消息,如果bot不存在或群组不存在,则默认message_id为1,防止bot上线发一堆消息
              if (group) {
                if (dynamicItem.dynamic_type === DynamicType.ARTICLE && articleForwardPayload) {
                  const forwardMessage = await createBilibiliRichTextForwardMessage(
                    articleForwardPayload.forwardNodes,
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
                status = img ? await group.sendMsg(img as GroupSendable) : { message_id: '1' }
              } else {
                kkkLogger.warn(`bot${botId}不存在或群${groupId}不存在`)
                status = { message_id: '1' }
              }
              cardDelivered = Boolean(status?.message_id)
              // parsedynamic 是「要不要顺带解析」的总开关，parseDynamicTypes 才是「解析哪些类型」，两者都要看
              if (Config.bilibili?.push?.parsedynamic && isParseDynamicTypeAllowed(dynamicItem.dynamic_type)) {
                switch (dynamicItem.dynamic_type) {
                  case 'DYNAMIC_TYPE_AV': {
                    if (send_video) {
                      if (!dycrad) break
                      let videoSize = ''
                      const playUrlData = await this.amagi.bilibili.fetchVideoStreamUrl({
                        avid: dycrad.aid,
                        cid: dycrad.cid,
                        typeMode: 'strict'
                      }, Config.cookies.bilibili, buildAmagiRequestConfig())
                      const playUrlPayload = getBilibiliPayload(playUrlData)
                      const playUrlDash = getBilibiliDash(playUrlData)
                      const simplify = dedupeBilibiliVideoStreams(playUrlDash.video)
                      playUrlDash.video = simplify
                      const correctList = await bilibiliProcessVideos({
                        accept_description: playUrlPayload.accept_description ?? [],
                        bvid: dycrad.bvid,
                        qn: Config.bilibili.push.pushVideoQuality,
                        maxAutoVideoSize: Config.bilibili.push.pushMaxAutoVideoSize
                      }, simplify, playUrlDash.audio?.[0]?.base_url || '')
                      playUrlDash.video = correctList.videoList
                      playUrlPayload.accept_description = correctList.accept_description
                      videoSize = await getvideosize(
                        correctList.videoList?.[0]?.base_url || '',
                        playUrlDash.audio?.[0]?.base_url || '',
                        dycrad.bvid || ''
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
                      const infoData = asAmagiResponse<{ data: BilibiliVideoInfo }>(await this.amagi.bilibili.fetchVideoInfo({ bvid: dycrad.bvid, typeMode: 'strict' }, Config.cookies.bilibili, buildAmagiRequestConfig()))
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
                                  this.e ?? {},
                                  { filepath: filePath, totalBytes: fileSizeInMB, originTitle: sanitizeFilenameSegment(infoData.data.data.desc, 50, 'B站视频') },
                                  '',
                                  { useGroupFile: true, active: true, activeOption: { group_id: groupId, uin: botId } }
                                )
                              } else {
                                /** 因为本地合成，没有视频直链 */
                                return await uploadFile(
                                  this.e ?? {},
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

                      // 发送必须留在 try 内、清理之前：非 base64 模式的实况图消息段只带 `file://` 路径（见 common/livePhoto.ts），文件删了路径就失效。
                      // 一张都没解析出来只放弃本次二次解析，不能 return false：那会把同一轮后面所有 UP 的动态一起丢掉，而当前卡片已经发出去了。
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
      // 这个循环逐条覆盖 pushContext，出了循环就不该再有值 ——
      // 留着会让后续任何走同一实例的接口错误挂上最后那条动态的群号
      this.pushContext = undefined
    }
    return true
  }

  async getDirectLivePushItems (
    userList: BilibiliPushConfigItem[]
  ): Promise<{ handledUids: Set<number>, willBePushList: WillBePushList }> {
    const handledUids = new Set<number>()
    const willBePushList: WillBePushList = {}
    const liveSubscriptions = userList.filter(item => (
      item.switch !== false && normalizeBilibiliPushTypes(item.pushTypes).includes('live')
    ))

    for (const item of liveSubscriptions) {
      // 这里早于 getDynamicList 里的 pushContext 赋值，直播直查出错也要拿得到群号。
      // 用 try/finally 收口而不是在各 catch 里清：底下两个 try 都有 continue，漏一个就会把群号带给下一条订阅。
      this.pushContext = { groupWithBot: item.group_id }
      try {
        await this.collectDirectLivePushItem(item, handledUids, willBePushList)
      } finally {
        this.pushContext = undefined
      }
    }

    return { handledUids, willBePushList }
  }

  /** 直查单个 UP 的直播状态并落入待推送列表。从 {@link getDirectLivePushItems} 拆出来只为让 `pushContext` 能用一个 try/finally 覆盖整段 */
  private async collectDirectLivePushItem (
    item: BilibiliPushConfigItem,
    handledUids: Set<number>,
    willBePushList: WillBePushList
  ): Promise<void> {
    let liveStatus: BilibiliUserLiveStatus['data']
    try {
      const response = asAmagiResponse<BilibiliUserLiveStatus>(await this.amagi.bilibili.fetchUserLiveStatus({
        host_mid: item.host_mid,
        typeMode: 'strict'
      }, Config.cookies.bilibili, buildAmagiRequestConfig()))
      liveStatus = response.data.data
    } catch (error) {
      const message = getErrorMessage(error)
      kkkLogger.warn(`[Bilibili 推送] UP主 ${item.remark || item.host_mid}（${item.host_mid}）直播状态直查失败，本轮回退到直播动态检测：${message}`)
      return
    }

    if (liveStatus.roomStatus !== 1 || liveStatus.liveStatus !== 1 || liveStatus.roomid <= 0) {
      handledUids.add(item.host_mid)
      return
    }

    try {
      const response = asAmagiResponse<BilibiliLiveRoomInfo>(await this.amagi.bilibili.fetchLiveRoomInfo({
        room_id: String(liveStatus.roomid),
        typeMode: 'strict'
      }, Config.cookies.bilibili, buildAmagiRequestConfig()))
      const liveInfo = response.data.data

      /** 两个直播接口状态不一致时，以直播间详情为准。 */
      if (liveInfo.live_status !== 1) {
        handledUids.add(item.host_mid)
        return
      }

      const sessionId = buildBilibiliLiveSessionId(item.host_mid, liveInfo.room_id, liveInfo.live_time)
      const liveStartedAt = parseBilibiliLiveStartedAt(liveInfo.live_time)
      if (!sessionId || !liveStartedAt) {
        throw new Error(`直播间 ${liveInfo.room_id} 未返回可用于场次去重的开播时间`)
      }

      const dynamic = createLiveDynamicItem(sessionId, liveStartedAt, liveInfo, liveStatus)
      willBePushList[sessionId] = {
        remark: item.remark || String(item.host_mid),
        host_mid: item.host_mid,
        create_time: dynamic.modules.module_author.pub_ts,
        targets: item.group_id.map(groupWithBot => {
          const [groupId, botId] = groupWithBot.split(':')
          return { groupId: groupId || '', botId: botId || '' }
        }),
        Dynamic_Data: dynamic,
        avatar_img: '',
        dynamic_type: DynamicType.LIVE_RCMD
      }
      handledUids.add(item.host_mid)
    } catch (error) {
      const message = getErrorMessage(error)
      kkkLogger.warn(`[Bilibili 推送] UP主 ${item.remark || item.host_mid}（${item.host_mid}）直播场次信息不完整，本轮回退到直播动态检测：${message}`)
    }
  }

  /** 为动态列表降级路径生成与直播状态直查一致的场次缓存键。 */
  async resolveLiveDynamicCacheId (dynamic: BilibiliDynamicItem, hostMid: number): Promise<string> {
    try {
      const content = dynamic.modules.module_dynamic.major?.live_rcmd?.content
      if (!content) return dynamic.id_str
      const liveData = JSON.parse(content) as BilibiliLiveCard
      const roomId = Number(liveData.live_play_info.room_id)
      if (!Number.isFinite(roomId) || roomId <= 0) return dynamic.id_str

      const response = asAmagiResponse<BilibiliLiveRoomInfo>(await this.amagi.bilibili.fetchLiveRoomInfo({
        room_id: String(roomId),
        typeMode: 'strict'
      }, Config.cookies.bilibili, buildAmagiRequestConfig()))
      const liveInfo = response.data.data
      return buildBilibiliLiveSessionId(hostMid, liveInfo.room_id, liveInfo.live_time) || dynamic.id_str
    } catch (error) {
      const message = getErrorMessage(error)
      kkkLogger.warn(`[Bilibili 推送] 直播动态 ${dynamic.id_str} 无法解析统一场次键，将使用动态ID去重：${message}`)
      return dynamic.id_str
    }
  }

  /**
   * 根据配置获取各 UP 当天的动态列表
   * @param {bilibiliPushItem[]} userList - 用户列表
   * @returns {Promise<{willbepushlist: WillBePushList}>}
   */
  async getDynamicList (userList: BilibiliPushConfigItem[]): Promise<{ willbepushlist: WillBePushList }> {
    const directLiveItems = await this.getDirectLivePushItems(userList)
    const willbepushlist: WillBePushList = { ...directLiveItems.willBePushList }

    try {
      const filteredUserList = userList.filter(item => item.switch !== false)
      for (const item of filteredUserList) {
        try {
          const pushTypes = normalizeBilibiliPushTypes(item.pushTypes)
          const allowedDynamicTypes = new Set(pushTypes.map(type => BILIBILI_PUSH_TYPE_TO_DYNAMIC_TYPE[type]))
          if (directLiveItems.handledUids.has(item.host_mid)) {
            allowedDynamicTypes.delete(DynamicType.LIVE_RCMD)
          }
          if (allowedDynamicTypes.size === 0) continue
          kkkLogger.debug(`[Bilibili 推送] 开始获取UP: ${item.remark}（${item.host_mid}） 的动态列表，推送类型：${pushTypes.join(', ')}`)
          // 同 douyin/push.ts：错误卡片从 amagi 的 Proxy 里出，那里够不到 item，
          // 先把订阅的 `群号:机器人账号` 记到实例上。
          this.pushContext = { groupWithBot: item.group_id }
          const dynamic_list = asAmagiResponse<BiliUserDynamic>(await this.amagi.bilibili.fetchUserDynamicList({ host_mid: item.host_mid, typeMode: 'strict' }, Config.cookies.bilibili, buildAmagiRequestConfig()))
          if (dynamic_list.data.data.items.length > 0) {
            for (const dynamic of dynamic_list.data.data.items) {
              const now = Date.now()
              const createTime = dynamic.modules.module_author.pub_ts * 1000
              const timeDifference = (now - createTime)

              const is_top = dynamic.modules.module_tag?.text === '置顶'

              const timeDiffSeconds = Math.round(timeDifference / 1000)
              const timeDiffHours = Math.round((timeDifference / 1000 / 60 / 60) * 100) / 100 // 保留2位小数

              kkkLogger.debug(`
                前期获取该动态基本信息：
                UP主：${dynamic.modules.module_author.name}
                动态ID：${dynamic.id_str}
                发布时间：${Common.convertTimestampToDateTime(createTime / 1000)}
                发布时间戳（ms）：${createTime}
                当前时间戳（ms）：${now}
                时间差（ms）：${timeDifference} ms (${timeDiffSeconds}s) (${timeDiffHours}h)
                是否置顶：${is_top}
                是否在一天内：${timeDifference < 86400000 ? logger.green('true') : logger.red('false')}
                `)

              // 置顶不再单独开条件：`(is_top && 一天内) || 一天内` 恒等于「一天内」
              if (timeDifference < 86400000) {
                kkkLogger.debug(logger.green(`根据以上判断，shoulPush 为 true，将对该动态纳入当天推送列表：https://t.bilibili.com/${dynamic.id_str}\n`))
                if (!allowedDynamicTypes.has(dynamic.type)) {
                  kkkLogger.debug(`UP主 ${item.remark || item.host_mid} 的动态 ${dynamic.id_str} 类型为「${dynamic.type}」，不在推送类型配置中，跳过`)
                  continue
                }

                const targets = item.group_id.map(groupWithBot => {
                  const [groupId, botId] = groupWithBot.split(':')
                  return { groupId: groupId || '', botId: botId || '' }
                })

                const pushId = dynamic.type === DynamicType.LIVE_RCMD
                  ? await this.resolveLiveDynamicCacheId(dynamic, item.host_mid)
                  : dynamic.id_str

                if (!willbepushlist[pushId]) {
                  willbepushlist[pushId] = {
                    remark: item?.remark || dynamic.modules.module_author.name,
                    host_mid: item.host_mid,
                    create_time: dynamic.modules.module_author.pub_ts,
                    targets,
                    Dynamic_Data: dynamic,
                    avatar_img: dynamic.modules.module_author.face,
                    dynamic_type: dynamic.type
                  }
                }
              } else {
                kkkLogger.debug(logger.yellow(`根据以上判断，shoulPush 为 false，跳过该动态：https://t.bilibili.com/${dynamic.id_str}\n`))
              }
            }
          } else {
            kkkLogger.error(`「${item.remark}」的动态列表数量为零！`)
          }
        } catch (error) {
          // 单个 UP 失败只 warn 并跳过，不中断整轮：amagi 代理在非零 code 时会 throw，try 放循环外会让第一个失败的 UP 终止整个 for
          kkkLogger.warn(
            `[Bilibili 推送] UP主 ${item.remark}（${item.host_mid}）本轮跳过：${getErrorMessage(error)}`
          )
          continue
        } finally {
          // 循环里有多个 continue，不清的话下一个 UP 出错时卡片会挂上上一个 UP 的群号
          this.pushContext = undefined
        }
      }
    } catch (error) {
      kkkLogger.error(error)
    }
    return { willbepushlist }
  }

  /**
   * 剔除已推送过的群，目标为空的动态整条删掉
   * @param {WillBePushList} willBePushList - 将要推送的列表
   * @returns {Promise<WillBePushList>} 更新后的推送列表
   */
  async excludeAlreadyPushed (willBePushList: WillBePushList): Promise<WillBePushList> {
    for (const dynamicId in willBePushList) {
      const pushItem = willBePushList[dynamicId]
      if (!pushItem) continue
      const newTargets: BilibiliPushTarget[] = []

      for (const target of pushItem.targets) {
        const isPushed = await bilibiliDB?.isDynamicPushed(dynamicId, pushItem.host_mid, target.groupId)

        if (!isPushed) {
          newTargets.push(target)
        }
      }

      if (newTargets.length > 0) {
        pushItem.targets = newTargets
      } else {
        delete willBePushList[dynamicId]
      }
    }

    return willBePushList
  }

  /**
   * 设置或更新指定 host_mid 的群订阅
   * @param {BiliUserProfile} data - 包含 card 对象
   * @returns {Promise<void>}
   */
  async setting (data: BiliUserProfile): Promise<void> {
    const event = this.e
    if (!event) return
    const host_mid = Number(data.data.card.mid)
    const groupId = String(event.group_id ?? '')
    const botId = String(event.self_id ?? '')

    const isSubscribed = await bilibiliDB?.isSubscribed(host_mid, groupId)

    // 这条命令是开关式的：群里已经订阅了就取消，没订阅就添加。判断用快照就够 ——
    // 真正落盘时会拿磁盘上的最新值重新定位一次，所以快照过期不影响写入的正确性。
    const snapshotItem = (Config.pushlist.bilibili ?? []).find(item => item.host_mid === host_mid)
    const isRemove = Boolean(snapshotItem?.group_id.some(entry => matchesGroup(entry, groupId)))

    // 顺序执行数据库操作和消息发送
    if (isRemove) {
      if (isSubscribed) {
        await bilibiliDB?.unsubscribeBilibiliUser(groupId, host_mid)
      }
      await event.reply?.(`群：${event.group_name ?? ''}(${groupId})\n删除成功！${data.data.card.name}\nUID：${host_mid}`)
    } else {
      await bilibiliDB?.subscribeBilibiliUser(groupId, botId, host_mid, data.data.card.name)
      await event.reply?.(`群：${event.group_name ?? ''}(${groupId})\n添加成功！${data.data.card.name}\nUID：${host_mid}`)

      if (Config.bilibili?.push?.switch === false) {
        await event.reply?.('请发送「#kkk设置B站推送开启」以进行推送')
      }
    }

    // 落盘时从磁盘最新值重新定位、写成幂等（有则删 / 无则加）：别的群同时订阅同一 UP 时两边改动都能留下
    Config.update('pushlist', 'bilibili', (current: BilibiliPushConfigItem[] | undefined) => {
      const list = Array.isArray(current) ? current : []
      const index = list.findIndex(item => item.host_mid === host_mid)

      const item = index >= 0 ? list[index] : undefined

      if (isRemove) {
        // 条目已经不在了：别处已经删过，直接认账
        if (!item) return list
        const groupIndex = item.group_id.findIndex(entry => matchesGroup(entry, groupId))
        if (groupIndex >= 0) item.group_id.splice(groupIndex, 1)
        if (item.group_id.length === 0) list.splice(index, 1)
        return list
      }

      if (item) {
        if (!item.group_id.some(entry => matchesGroup(entry, groupId))) {
          item.group_id.push(`${groupId}:${botId}`)
        }
        item.pushTypes = normalizeBilibiliPushTypes(item.pushTypes)
        return list
      }

      list.push({
        switch: true,
        host_mid,
        group_id: [`${groupId}:${botId}`],
        remark: data.data.card.name,
        pushTypes: [...DEFAULT_BILIBILI_PUSH_TYPES]
      })
      return list
    })

    await this.renderPushList()
  }

  /**
   * 手动触发推送；消息不含「全部」时只推本群订阅的 UP
   * @param {WillBePushList} data - 处理完成的推送列表
   */
  async forcepush (data: WillBePushList): Promise<void> {
    const event = this.e
    if (!event) return
    const currentGroupId = String(event.group_id || '')
    const currentBotId = String(event.self_id || '')

    if (!(event.msg ?? '').includes('全部')) {
      const subscriptions = await bilibiliDB?.getGroupSubscriptions(currentGroupId)
      const subscribedUids = subscriptions?.map(sub => sub.host_mid) || []

      const filteredData: WillBePushList = {}

      for (const dynamicId in data) {
        const item = data[dynamicId]
        if (item && subscribedUids.includes(item.host_mid)) {
          filteredData[dynamicId] = {
            ...item,
            targets: [{
              groupId: currentGroupId,
              botId: currentBotId
            }]
          }
        }
      }

      await this.getdata(filteredData)
    } else {
      await this.getdata(data)
    }
  }

  async renderPushList (): Promise<void> {
    const event = this.e
    if (!event) return
    await this.syncConfigToDatabase()
    const subscriptions = await bilibiliDB?.getGroupSubscriptions(String(event.group_id ?? ''))

    if (!subscriptions || subscriptions.length === 0) {
      await event.reply?.(`当前群：${event.group_name ?? ''}(${event.group_id ?? ''})\n没有设置任何B站UP推送！\n可使用「#设置B站推送 + UP主UID」进行设置`)
      return
    }

    const renderOpt = []

    for (const subscription of subscriptions) {
      const host_mid = subscription.host_mid
      const userInfo = asAmagiResponse<BiliUserProfile>(await this.amagi.bilibili.fetchUserCard({ host_mid, typeMode: 'strict' }, Config.cookies.bilibili, buildAmagiRequestConfig()))
      const configItem = Config.pushlist.bilibili?.find(item => item.host_mid === host_mid)

      renderOpt.push({
        avatar_img: userInfo.data.data.card.face,
        username: userInfo.data.data.card.name,
        // card.mid 是数字，契约要字符串（模板直接把它当文本渲染）
        host_mid: String(userInfo.data.data.card.mid),
        fans: Common.count(userInfo.data.data.follower),
        total_favorited: Common.count(userInfo.data.data.like_num),
        following_count: Common.count(userInfo.data.data.card.attention),
        // 原来漏了这个字段，卡片右上角那颗 ON/OFF 灯永远是 OFF
        switch: configItem?.switch !== false,
        // 契约要原始类型键数组：模板按键取 label，传拼好的中文串会让六个类型图标全灰
        pushTypes: normalizeBilibiliPushTypes(configItem?.pushTypes)
      })
    }

    const img = await Render('bilibili/userlist', {
      groupInfo: buildPushListGroupInfo(event),
      renderOpt
    })
    await event.reply?.(img)
  }
}

/**
 * 从段落数据里抽出表情 {text, url} 列表
 * @param {unknown[]} data - 表情数据的数组，每个元素包含一个表情包的信息
 * @returns {Array<{text: string, url: string}>} 返回一个对象数组，每个对象包含text(表情名称)和url(表情图片地址)属性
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
 * @param {BilibiliPushItem} PushItem - 推送项
 * @returns {Promise<boolean>} 是否应该跳过推送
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
