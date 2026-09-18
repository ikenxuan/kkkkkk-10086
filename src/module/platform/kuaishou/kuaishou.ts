import type { AxiosRequestConfig } from 'axios'
import { Base, Config, Render, Networks, downloadVideo, wasMessageSent } from '@/module/utils/index'
import { kuaishouCommentLimit } from '@/module/platform/common/commentLimit'
import { runMediaTasks, VIDEO_DOWNLOAD_TIMEOUT_MS } from '@/module/utils/MediaTasks'
import { reportMedia } from '@/module/utils/media-metrics'
import { parseSucceeded, parseUnresolved, type ParseAttempt } from '@/module/utils/parse-outcome'
import comments, { type KuaishouEmoji } from './comments'
import { fetchKuaishouEmojiList, fetchKuaishouWorkComments } from './getdata'
import { kkkLogger } from '@/module/utils/logger'

interface KuaishouPhoto {
  photoUrl?: string
  caption?: string
  viewCount?: number
  likeCount?: number
}

interface KuaishouVideoDetail {
  status?: number
  photo: KuaishouPhoto
}

/** KuaishouData.GetData 返回的聚合数据 */
export interface KuaishouActionPayload {
  VideoData?: {
    data?: {
      data?: { visionVideoDetail?: KuaishouVideoDetail }
      visionVideoDetail?: KuaishouVideoDetail
    }
  }
  /** 评论支线自己按它取评论，见 {@link fetchKuaishouWorkComments} */
  photoId?: string
}

/** 表情表响应，两种嵌套深度都见过（同 `comments.ts` 的 RawCommentPayload） */
interface KuaishouEmojiPayload {
  data?: {
    data?: { visionBaseEmoticons?: { iconUrls?: Record<string, string> } }
    visionBaseEmoticons?: { iconUrls?: Record<string, string> }
  }
}

/**
 * 探测视频体积用的请求头。
 *
 * 迁移前 `KuaishouData` 的构造函数会把 `Referer` / `Origin` / `Host` / `X-Requested-With`
 * 以及快手 ck **直接写进 `this.headers`** —— 而 `Base` 的 `this.headers` 就是
 * `Network/user-agent.ts` 里那个**模块级共享**的 `baseHeaders` 对象，赋值等于全局修改：
 * 一次快手解析之后，抖音 / B站 / 小红书的默认请求头里也带上了 `Host: www.kuaishou.com`
 * 和用户的快手 Cookie。
 *
 * 迁移到 amagi 后 cookie 与业务请求头都由 amagi 自己组装（`getKuaishouDefaultConfig`），
 * 那段污染代码随 `getdata.ts` 的重写一起删掉了。但**下面这次 HEAD 探测不走 amagi**，
 * 它是本仓库自己用 `Networks` 发的；而它之前恰好是靠那份污染拿到 `Referer` 的。
 * 所以在这里显式补上，免得把污染删掉的同时静默丢掉防盗链头。
 *
 * 只补 `Referer` / `Origin`：`Host` 由 axios 按 URL 自己算（写死会指错 CDN 域名），
 * Cookie 对取 `content-length` 没有必要，也不该把 ck 发给视频 CDN。
 */
const kuaishouMediaHeaders = (base: AxiosRequestConfig['headers']): AxiosRequestConfig['headers'] => ({
  ...(base as Record<string, unknown>),
  Referer: 'https://www.kuaishou.com/',
  Origin: 'https://www.kuaishou.com'
})

export default class KuaiShou extends Base {
  constructor (e: ConstructorParameters<typeof Base>[0] = {}, _Iddata?: unknown) {
    super()
    this.e = e
  }

  async parse (data: KuaishouActionPayload): Promise<ParseAttempt> {
    const videoDetail = data.VideoData?.data?.data?.visionVideoDetail || data.VideoData?.data?.visionVideoDetail

    if (videoDetail?.status !== 1) {
      await this.e!.reply!('不支持解析的视频')
      return parseUnresolved(`快手作品状态不支持解析: ${String(videoDetail?.status)}`)
    }
    ;(Config.app.parseTip || Config.kuaishou.kuaishoutip) && await this.e!.reply!('检测到快手链接，开始解析')

    /*
      `video_url` 两条支线都要用（评论卡的 share_url / HEAD 探测、以及视频下载本身），
      所以留在 fan-out 之前。上面 `status !== 1` 的早退和解析提示同理。
    */
    const video_url = videoDetail.photo.photoUrl

    /*
      评论卡的两道闸门，和 fetch 用的是同一个数量值。

      `Config.kuaishou.comment` 在 `config/default_config/kuaishou.yaml` 和锅巴面板里
      一直都有（`guoba/schemas/kuaishou.ts`「快手评论解析」），但**没有任何代码读它** ——
      用户在面板上把它关掉，评论卡照发。键不存在时按 true 算，跟 yaml 的默认值一致，
      也就不会动到没配过这一项的用户。

      数量走 `kuaishouCommentLimit()`：面板把它注册成 `num(..., 0, 30)`，0 是选得出来的
      值、语义就是不发评论图，而旧实现那句 `numcomment || kuaishounumcomments || 5`
      会把 0 一路兜回 5。抖音、B站早就走这个 helper 了，快手是最后一个。
    */
    const commentLimit = kuaishouCommentLimit()
    const wantComment = Config.kuaishou.comment !== false && commentLimit > 0
    let producedOutput = false

    /**
     * 评论卡片支线：自己取评论与表情、自己探体积、自己渲染、自己发送。
     *
     * 取数必须留在这个闭包里：原来它在 `KuaishouData.GetData` 的 `Promise.all` 里，
     * 评论接口一挂那个 all 就 reject、`parse` 根本不会被调用 —— 下面 runMediaTasks
     * 的 allSettled 容错救不了 `parse` 之前就抛掉的取数，视频跟着一起不发。
     *
     * 探体积和渲染**必须跟着按序跑**：`VideoSize` 就是 `getHeaders()` 探回来的
     * `content-length`，把 HEAD 探测拆成另一条并发支线会让 Render 拿到还没探到的体积。
     * 能和视频下载并发的是「整条评论卡」，不是它内部的这几步。
     */
    const sendComment = wantComment
      ? async (): Promise<void> => {
        const [commentsPayload, emojiPayload] = await Promise.all([
          fetchKuaishouWorkComments(data.photoId),
          // 表情表拿不到就退成纯文字（抖音、小红书已经是这个行为），不该带走整张评论卡
          fetchKuaishouEmojiList().catch((error: unknown) => {
            kkkLogger.warn('[快手] 获取表情列表失败，降级为纯文字', error)
            return undefined
          })
        ])
        const emojiData = (emojiPayload as KuaishouEmojiPayload | undefined)?.data
        const emojiList = emojiData?.data?.visionBaseEmoticons?.iconUrls || emojiData?.visionBaseEmoticons?.iconUrls || {}
        const transformedData: KuaishouEmoji[] = Object.entries(emojiList).map(([name, path]) => {
          return { name, url: `https:${path}` }
        })
        const CommentsData = await comments(commentsPayload as Parameters<typeof comments>[0], transformedData, commentLimit)
        const videoheaders = await new Networks({ url: video_url as string, headers: kuaishouMediaHeaders(this.headers) }).getHeaders()
        const Size = videoheaders['content-length'] ? parseInt(videoheaders['content-length'], 10) : 0
        const videoSizeInMB = (Size / (1024 * 1024)).toFixed(2)
        const img = await Render(
          'kuaishou/comment',
          {
            Type: '视频',
            viewCount: videoDetail.photo.viewCount,
            CommentsData,
            // 契约要 number：模板里是 `CommentLength > 0` 这种数值比较，传字符串时 '0' > 0 为 false 但 '3' > 0 为 true，
            // 靠隐式转换蒙对不如直接给数字
            CommentLength: CommentsData?.length ?? 0,
            // photoUrl 是可选字段，契约里 share_url 必填 string；拿不到就给空串，别把 undefined 塞进模板
            share_url: video_url || '',
            VideoSize: videoSizeInMB,
            likeCount: videoDetail.photo.likeCount
          }
        )
        // 宿主 loader 把发送异常吞成 `{ error: [err] }`（lib/plugins/loader.js:471-475），
        // 空消息才返回 false，所以「reply 有返回值」不等于发出去了，判据交给 wasMessageSent
        const replyResult = await this.e!.reply!(img)
        if (wasMessageSent(replyResult)) producedOutput = true
      }
      : undefined

    /** 视频下载支线：只依赖 `video_url`，不等评论卡渲染完 */
    const sendVideo = async (): Promise<void> => {
      const sent = await downloadVideo(this.e as Parameters<typeof downloadVideo>[0], {
        video_url: video_url as string,
        title: {
          timestampTitle: `tmp_${Date.now()}.mp4`,
          originTitle: `${videoDetail.photo.caption || '快手作品'}.mp4`
        }
      })
      if (sent) {
        producedOutput = true
        reportMedia({ kind: 'video' })
      }
    }

    await runMediaTasks({
      video: sendVideo,
      comment: sendComment
    }, {
      /*
        只放宽视频下载这一条。评论卡那条是「处理评论数据 + 一次 HEAD 探测 + 一次渲染」，
        60s 的默认兜底本来就够，跟着放宽只会让卡死的渲染多挂 9 分钟。
      */
      taskTimeoutMs: { video: VIDEO_DOWNLOAD_TIMEOUT_MS },
      onTaskFailure: ({ task, error }) => {
        const taskLabel = task === 'video' ? '视频下载与发送' : '评论图渲染与发送'
        kkkLogger.error(`[快手] ${taskLabel}任务失败`, error)
      }
    })

    if (!producedOutput) return parseUnresolved('快手作品没有产生可发送内容')
    return parseSucceeded()
  }
}
