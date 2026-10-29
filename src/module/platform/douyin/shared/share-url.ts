/** 作品二维码里放什么地址：解析与推送两侧都要，PLATFORM_LAYER 只许两边共引 shared/，所以不放 push/ */
import { buildAmagiRequestConfig, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import { kkkLogger } from '@/module/utils/primitives/logger'
import type { DouyinPushConfig } from '@/types/config'
import { buildDouyinPlayUrl, type DouyinPlayAddrLike } from './video-quality'
import { isDouyinArticle, isDouyinImage, type DouyinAweme } from '@/module/platform/douyin/work-type'

/**
 * 把分享链接换成抖音签发的 `v.douyin.com` 短链（二维码专用）。
 *
 * 短链由 amagi 的 `douyin.shortUrl` 端点签发：同一 target 恒得同一短码，
 * 内容比任何规范链接都短，能明显降低二维码密度。该端点免登录但仍要 `a_bogus` 签名，
 * 可能因签名或平台策略失败 —— 失败不阻塞推送与解析，回退原链接即可；风控挑战这类要等人处理的失败也不该为它挂起。
 * @param target - 待缩短的分享链接（规范链接或视频直链均可）
 * @returns 短链；签发失败时原样返回 target
 */
export const toDouyinShortUrl = async (target: string): Promise<string> => {
  try {
    const result = await douyinFetcher.fetchShortUrl({ target }, buildAmagiRequestConfig())
    const shortUrl = result.data?.data
    return typeof shortUrl === 'string' && shortUrl.length > 0 ? shortUrl : target
  } catch (error) {
    kkkLogger.debug(`[抖音短链] 签发失败，二维码回退原链接：${error instanceof Error ? error.message : String(error)}`)
    return target
  }
}

/**
 * 推送卡片（含 `#测试抖音推送` 预览）二维码的原链接，交给 {@link toDouyinShortUrl} 前的那一步。
 *
 * 契约里 share_url 必填 string、模板拿它做二维码，所以每条分支最后都落到一个非空地址。
 * @param work - 作品详情，只读类型判定字段与 `video.play_addr`
 * @param awemeId - 作品 id；推送侧取推送列表键去掉前缀的那段，与 `work.aweme_id` 同源
 * @param shareType - `douyin.push.shareType`，由调用方读配置传入
 * @returns 文章 / 图文的规范页，视频按 shareType 给作品页或播放直链
 */
export const buildDouyinWorkShareUrl = (
  work: DouyinAweme & { video?: { play_addr?: DouyinPlayAddrLike } },
  awemeId: string,
  shareType: DouyinPushConfig['shareType']
): string => {
  const workPageUrl = `https://www.douyin.com/video/${awemeId}`
  // 一律用无追踪参数的规范短链：跟完 share_url 的 302 只是多出一串追踪参数，白搭一次请求还拉高二维码密度
  return isDouyinArticle(work)
    ? `https://www.douyin.com/article/${awemeId}`
    : isDouyinImage(work)
      ? `https://www.douyin.com/note/${awemeId}`
      : shareType === 'web'
        ? workPageUrl
        // 直链模式让扫码直接拿到视频流；接口没给 play_addr 时退回作品页，模板契约的 share_url 不接受空串
        : buildDouyinPlayUrl(work.video?.play_addr) || workPageUrl
}
