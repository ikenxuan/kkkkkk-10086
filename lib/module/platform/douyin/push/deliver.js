import { isNewTaskAdmitted } from '../../../hot-reload/index.js';
import { withMediaTaskScope } from '../../../utils/cache/media-scope.js';
import { baseHeaders } from '../../../utils/Network/index.js';
import { Render } from '../../../utils/render/Render.js';
import Config from '../../../utils/config/Config.js';
import Common from '../../../utils/host/Common.js';
import { downloadVideo } from '../../../utils/host/upload.js';
import { getSharedParseCoordinator } from '../../../utils/parse/ParseCoordinator.js';
import { getErrorCode } from '../../../utils/primitives/error-message.js';
// 不从 '@/module/platform/douyin/index' 取：那个 barrel 在单测里被整体替身掉，漏导出一个符号就静默变成 undefined
import { getDouyinID } from '../getid.js';
import { collectDouyinVideoCandidates, pickDouyinVideoSource } from '../shared/video-quality.js';
import { buildDouyinWorkShareUrl, toDouyinShortUrl } from '../shared/share-url.js';
import { buildDouyinWorkImageMessages, resolveDouyinWorkCoverUrl } from '../shared/work-images.js';
import { buildDouyinFavoritePayload, buildDouyinRecommendPayload } from './list-card.js';
import { buildDouyinLivePayload } from '../shared/live.js';
import { getDouyinArticleCoverUrl, isDouyinArticle, isDouyinImage, isDouyinVideo, normalizeArticleImages, parseJsonSafely } from '../work-type.js';
import { isPushDelivered, makeGroupForwardMsg, runPushBatch, sendToGroup } from '../../common/push-send.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
import { isParseUnresolved } from '../../../utils/parse/parse-outcome.js';
import { DOUYIN_PUSH_TYPE_LABELS } from './subscription.js';
/**
 * 抖音基础请求头配置。
 *
 * 必须在调用时求值：写成模块级常量会把 Cookie 冻在 import 那一刻，之后 `#抖音登录` 换了 ck，
 * 推送路径仍旧带着旧 ck 直到重启。`Config.cookies` 本身是活 getter，每次取都重读配置。
 */
const douyinBaseHeaders = () => ({
    ...baseHeaders,
    Referer: 'https://www.douyin.com',
    Cookie: Config.cookies.douyin
});
/**
 * @param data - 待推送的抖音动态数据列表
 * @param e - 从 `DouYinpush` 实例借走的事件对象，二次解析下载视频要用；定时任务触发时没有
 * @returns - 返回处理结果，成功返回true
 */
export const runDouyinPush = async (data, e) => {
    try {
        if (Object.keys(data).length === 0)
            return true;
        await runPushBatch(data, {
            render: async (awemeId, pushItem) => {
                const card = await renderPushCard(awemeId, pushItem);
                return card.renderFailed ? null : card;
            },
            deliver: ({ target, item, card }) => deliverPushCard(target, item, card),
            afterDeliver: async ({ key, target, card }, { delivered }) => {
                if (delivered && Config.douyin?.push?.parsedynamic) {
                    await parsePushMedia(target, card, e, key);
                }
            },
            markPushed: async ({ target, item, card }) => {
                // 直播不写作品缓存，它的去重走待发目标
                if (!item.living) {
                    const { getDouyinDB } = await import('../../../db/index.js');
                    const douyinDB = await getDouyinDB();
                    await douyinDB.addAwemeCache(card.actualAwemeId, item.sec_uid, target.groupId, card.pushType);
                }
            }
        });
    }
    catch (error) {
        kkkLogger.error('获取抖音动态列表失败', error);
        return false;
    }
    return true;
};
/**
 * 渲染阶段：前奏日志、过滤判定、作品类型识别、出图。
 *
 * 和发送分开是因为这一段与 target 无关 —— 同一条作品推给 N 个群只该渲染一次，
 * 而下面两段每个 target 都要各跑一遍。
 *
 * @param awemeId - 推送列表的键，带 `post_`/`live_` 之类的类型前缀
 * @param pushItem - 待推送条目
 * @returns 发送阶段要用到的全部渲染产物
 */
const renderPushCard = async (awemeId, pushItem) => {
    const pushType = pushItem.pushType || (pushItem.living ? 'live' : 'post');
    const actualAwemeId = awemeId.replace(/^(post|favorite|recommend|live)_/, '');
    kkkLogger.mark(`
        ${logger.blue('开始处理并渲染抖音动态图片')}
        ${logger.blue('博主')}: ${logger.green(pushItem.remark)}${' '}
        ${logger.blue('推送类型')}: ${logger.magenta(DOUYIN_PUSH_TYPE_LABELS[pushType] || pushType)}
        ${logger.cyan('作品id')}：${logger.yellow(actualAwemeId)}
        ${logger.cyan('访问地址')}：${logger.green(pushType === 'live' ? 'https://live.douyin.com/' + (pushItem.Detail_Data?.room_data?.owner?.web_rid || '') : 'https://www.douyin.com/video/' + actualAwemeId)}`);
    const Detail_Data = pushItem.Detail_Data;
    const skip = await skipDynamic(pushItem);
    let img = false;
    let iddata;
    if (!skip) {
        const idAttempt = await getDouyinID(Detail_Data?.share_url || 'https://live.douyin.com/' + Detail_Data?.room_data?.owner?.web_rid, false);
        if (!isParseUnresolved(idAttempt))
            iddata = idAttempt.value;
    }
    const workData = Detail_Data;
    const workDetail = workData;
    const isArticle = isDouyinArticle(workDetail);
    const isVideo = isDouyinVideo(workDetail);
    const isImage = isDouyinImage(workDetail);
    if (!pushItem.living && iddata?.type === 'one_work')
        iddata.is_mp4 = isVideo;
    if (!skip) {
        if (pushItem.living && 'room_data' in pushItem.Detail_Data && Detail_Data.live_data) {
            const liveResponse = Detail_Data.live_data.data;
            const livePayload = liveResponse?.data;
            const liveItem = Array.isArray(livePayload) ? livePayload[0] : livePayload?.data?.[0];
            const partitionTitle = liveResponse?.partition_road_map?.partition?.title ||
                (!Array.isArray(livePayload) ? livePayload?.partition_road_map?.partition?.title : undefined);
            const profile = Detail_Data.user_info.data.user;
            img = await Render('douyin/live', buildDouyinLivePayload({
                anchor: profile,
                dynamicTYPE: '直播动态推送',
                liveItem,
                partitionTitle: partitionTitle || '',
                webRid: Detail_Data.room_data?.owner?.web_rid || liveItem?.owner?.web_rid || ''
            }));
        }
        else {
            const shareUrl = await toDouyinShortUrl(buildDouyinWorkShareUrl(workData, actualAwemeId, Config.douyin?.push?.shareType));
            // 喜欢/推荐列表有专用卡片：通用卡只有一个作者区，装不下「甲喜欢了乙的作品」里的甲，source_user_info 就是甲（订阅者）
            if (pushType === 'favorite' || pushType === 'recommend') {
                const listCardWork = {
                    author: workData.author,
                    coverUrl: await resolveDouyinWorkCoverUrl(workDetail),
                    createTime: Common.convertTimestampToDateTime(pushItem.create_time / 1000),
                    desc: workData.desc,
                    remark: pushItem.remark,
                    shareUrl,
                    statistics: workData.statistics
                };
                const subscriber = Detail_Data.source_user_info?.data?.user;
                img = pushType === 'favorite'
                    ? await Render('douyin/favorite-list', buildDouyinFavoritePayload({ ...listCardWork, liker: subscriber }))
                    : await Render('douyin/recommend-list', buildDouyinRecommendPayload({ ...listCardWork, recommender: subscriber }));
            }
            else {
                const isArticlePost = pushType === 'post' && isArticle;
                const feData = isArticlePost ? parseJsonSafely(workDetail?.article_info?.fe_data) : undefined;
                const bodyImage = isArticlePost ? normalizeArticleImages(feData?.image_list)[0] : undefined;
                img = await Render('douyin/dynamic', {
                    image_url: isArticlePost ? getDouyinArticleCoverUrl(workDetail) : await resolveDouyinWorkCoverUrl(workDetail),
                    ...(isArticlePost ? { article_body_image_url: bodyImage?.ai_high_image_url || bodyImage?.high_image_url || bodyImage?.origin_image_url || bodyImage?.markdown_url || '' } : {}),
                    desc: workData.desc === '' ? '该作品没有描述' : workData.desc,
                    dianzan: Common.count(workData.statistics.digg_count),
                    pinglun: Common.count(workData.statistics.comment_count),
                    share: Common.count(workData.statistics.share_count),
                    shouchang: Common.count(workData.statistics.collect_count),
                    create_time: Common.convertTimestampToDateTime(pushItem.create_time / 1000),
                    avater_url: 'https://p3-pc.douyinpic.com/aweme/1080x1080/' + (workData.user_info.data.user.avatar_larger.uri || ''),
                    share_url: shareUrl,
                    username: workData.author.nickname,
                    // unique_id 和 short_id 都是可选字段，而契约必填 string，两个都缺时必须落到兜底串而不是 undefined
                    抖音号: (workData.user_info.data.user.unique_id || workData.user_info.data.user.short_id) || '无法获取',
                    粉丝: Common.count(workData.user_info.data.user.follower_count),
                    获赞: Common.count(workData.user_info.data.user.total_favorited),
                    关注: Common.count(workData.user_info.data.user.following_count),
                    dynamicTYPE: `抖音${DOUYIN_PUSH_TYPE_LABELS[pushType] || '作品'}推送`
                });
            }
        }
    }
    return {
        actualAwemeId,
        iddata,
        img,
        isArticle,
        isImage,
        isVideo,
        pushType,
        // Render 返回 false 表示本次渲染失败，保留未推送状态供下次重试。
        renderFailed: !skip && img === false,
        skip,
        workData
    };
};
/**
 * 发卡 + 直播状态落库。
 *
 * 直播的去重标记写在这里而不是跟着作品缓存走：直播没有 aweme_id，必须等卡片已处理后，
 * 才通过 `completeLivePushTarget` 完成当前目标。
 *
 * @param target - 目标群与机器人账号
 * @param pushItem - 待推送条目
 * @param card - 渲染产物
 * @returns 宿主 sendMsg 的原样返回值；bot/群不存在时为 `PUSH_HANDLED_WITHOUT_SEND`
 */
const deliverPushCard = async (target, pushItem, card) => {
    const { groupId, botId } = target;
    // bot/群不存在时 sendToGroup 记为已处理，直播状态照记，防止 bot 上线后补发；但不虚构引用 id
    const status = await sendToGroup(botId, groupId, card.img);
    if (pushItem.living && 'room_data' in pushItem.Detail_Data && isPushDelivered(status)) {
        const { getDouyinDB } = await import('../../../db/index.js');
        const douyinDB = await getDouyinDB();
        await douyinDB.completeLivePushTarget(pushItem.sec_uid, target);
    }
    return status;
};
/**
 * 卡片之后的二次解析：视频下载、图集转发、文章跳过。
 *
 * 只有 `HOT_RELOAD_ADMISSION_CLOSED` 向外透传以通知批处理退出；其余媒体或入队异常都在本函数记日志，已发卡片仍由批处理的 finally 写入已推标记。
 *
 * @param target - 目标群与机器人账号
 * @param card - 渲染产物
 * @param e - 从 `DouYinpush` 实例借走的事件对象，下载视频要用
 * @param entryKey - 批处理条目的原始键
 * @returns
 */
const parsePushMedia = async (target, card, e, entryKey) => {
    const { groupId, botId } = target;
    const { actualAwemeId, iddata, isArticle, isImage, isVideo, workData } = card;
    try {
        if (isVideo) {
            if (!isNewTaskAdmitted()) {
                throw Object.assign(new Error('HOT_RELOAD_ADMISSION_CLOSED'), { code: 'HOT_RELOAD_ADMISSION_CLOSED' });
            }
            // 必须 await：排队或获槽入口抛出的准入关闭才能落进外层 catch 并透传给 runPushBatch，容量拒绝仍由外层记日志且不阻断已发卡片记账。
            await getSharedParseCoordinator().submitMedia('douyin', `q8:push:douyin:${entryKey}:${botId}:${groupId}`, 'q8:push:douyin', async () => await withMediaTaskScope({ removeCache: Boolean(Config.app.removeCache) }, async () => {
                try {
                    /**
                     * 视频下载地址：直接用 `url_list` 的签名直链，不跟随 `getLongLink()` 的跳转。
                     *
                     * 跟随跳转有两个代价：一是 302 会落到 cjjd14.com 这类 CDN，返回非 MP4 字节，下下来放不出来；
                     * 二是 `getLongLink()` 用的是完整 GET，为了拿最终 URL 把整条视频缓冲了一遍。
                     */
                    const source = workData.video && pickDouyinVideoSource(workData.video, {
                        autoResolution: Config.douyin.autoResolution,
                        // 读 .length 不是守卫：bit_rate 缺失时这行日志自己就抛，而且抛在下面把它交给 douyinProcessVideos 之前
                        skipAutoWhenEmptyBitRate: false,
                        videoQuality: Config.douyin.push?.pushVideoQuality,
                        maxAutoVideoSize: Config.douyin.push?.pushMaxAutoVideoSize,
                        filelimit: Config.upload.filelimit || 100,
                        describeSources: (bitRateCount) => `开始排除不符合条件的视频分辨率；\n
                      共拥有${logger.yellow(bitRateCount)}个视频源\n
                      视频ID：${logger.green(workData.aweme_id)}\n
                      分享链接：${logger.green(workData.share_url)}
                      `,
                        fallbackOrder: ['firstBitRate', 'h264']
                    });
                    if (!source?.url)
                        throw new Error('取不到可用的视频下载地址');
                    const downloadUrl = source.url;
                    await downloadVideo(e, {
                        video_url: downloadUrl,
                        title: { timestampTitle: `tmp_${Date.now()}.mp4`, originTitle: `${workData.desc}.mp4` },
                        headers: {
                            ...douyinBaseHeaders(),
                            Referer: downloadUrl,
                            Cookie: ''
                        },
                        // resource 键与解析侧同一格式，两条链路共用一本地址簿
                        candidates: collectDouyinVideoCandidates(source.playAddr),
                        resource: `douyin:${workData.aweme_id}:video`,
                        probeCdn: Config.douyin.douyinCdnProbe === true
                    }, {
                        active: true,
                        activeOption: { uin: botId, group_id: groupId },
                        ...(source.isByteVc1 ? { forceH264: true } : {})
                    });
                }
                catch (error) {
                    kkkLogger.error(error);
                }
            }));
        }
        else if (isImage && iddata?.type === 'one_work') {
            await withMediaTaskScope({ removeCache: Boolean(Config.app.removeCache) }, async () => {
                const temp = [];
                try {
                    const built = await buildDouyinWorkImageMessages(workData.images || [], {
                        staticRule: {
                            urlOrder: [2, 1, 0],
                            skipWhenMissing: false,
                            title: workData.desc || '抖音作品图片'
                        },
                        // 推送路径没有单独的实况图回退规则，取值与静态图同一条
                        liveFallbackRule: {
                            urlOrder: [2, 1, 0],
                            skipWhenMissing: false,
                            title: workData.desc || '抖音作品图片'
                        },
                        headers: douyinBaseHeaders(),
                        imageHeaders: douyinBaseHeaders(),
                        mergeMode: Config.douyin.liveImageMergeMode || 'independent',
                        bgmMusic: workData.music,
                        // 清理写在下面的 finally 里，中途抛错时要靠它拿到已落盘的文件
                        tempFileSink: temp
                    });
                    const imageres = built.messages;
                    // 一张都没解析出来时只放弃这次二次解析：从 getdata 整个返回会把同一轮里后面所有博主的作品一起丢掉（它们没写缓存，线上表现是「这一轮只推了前几条」），而当前这条的动态卡片其实已经发出去了
                    if (imageres.length) {
                        const forwardMsg = await makeGroupForwardMsg(botId, groupId, imageres, '作品图片');
                        // 群不存在那半边由 sendToGroup 兜，这里只剩转发消息没造出来的那半边
                        if (forwardMsg) {
                            await sendToGroup(botId, groupId, forwardMsg);
                        }
                        else {
                            kkkLogger.warn(`bot${botId}不存在或群${groupId}不存在`);
                        }
                    }
                    else {
                        kkkLogger.warn(`[抖音推送] 作品 ${workData.aweme_id || actualAwemeId} 没有可发送的图集内容，跳过二次解析`);
                    }
                }
                finally {
                    for (const item of temp)
                        await Common.removeFile(item.filepath, true);
                }
            });
        }
        else if (isArticle) {
            kkkLogger.debug(`[抖音推送] 文章作品 ${workData.aweme_id || actualAwemeId} 已发送动态卡片，跳过二次媒体解析`);
        }
    }
    catch (error) {
        if (getErrorCode(error) === 'HOT_RELOAD_ADMISSION_CLOSED')
            throw error;
        kkkLogger.error(error);
    }
};
/**
 * 判断标题是否有屏蔽词或屏蔽标签
 * @param PushItem 推送项
 * @returns 是否应该跳过推送
 */
export const skipDynamic = async (PushItem) => {
    if ('liveStatus' in PushItem.Detail_Data) {
        return false;
    }
    const tags = [];
    if (PushItem.Detail_Data.text_extra) {
        for (const item of PushItem.Detail_Data.text_extra) {
            if (item.hashtag_name) {
                tags.push(item.hashtag_name);
            }
        }
    }
    kkkLogger.debug(`检查作品是否需要过滤：${PushItem.Detail_Data.share_url}`);
    const { getDouyinDB } = await import('../../../db/index.js');
    const douyinDB = await getDouyinDB();
    return await douyinDB.shouldFilter(PushItem, tags);
};
