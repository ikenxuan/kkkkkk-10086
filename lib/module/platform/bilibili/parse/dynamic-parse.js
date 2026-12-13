import Common from '../../../utils/host/Common.js';
import Config from '../../../utils/config/Config.js';
import { Render } from '../../../utils/render/Render.js';
import { baseHeaders } from '../../../utils/Network/index.js';
import { sendEventForward } from '../../../utils/host/event-forward.js';
import { resolveEffectiveRemoveCache } from '../../../utils/cache/media-scope.js';
import { buildAmagiRequestConfig, loadAmagiEnums } from '../../../utils/amagi/amagi-client.js';
import { countBilibiliRichTextImages, formatBilibiliVideoDescRichText } from '../shared/dynamic-text.js';
import { extractBilibiliArticleImages } from './article.js';
import { buildArticleCardPayload, buildBilibiliArticleData, prepareBilibiliArticleForwardNodes } from '../shared/article-loader.js';
import { buildDynamicAuthorFields, buildForwardAuthorBase, buildForwardOriginalContent } from '../shared/dynamic-info.js';
import { buildForwardPayload, buildLiveRcmdPayload } from '../shared/dynamic-payload.js';
import { mapBilibiliRichTextNodesToSegments } from '../shared/richtext-message.js';
import { buildDynamicImageMessages } from '../shared/dynamic-images.js';
import { buildBilibiliAdditionalCard, cover, generateDecorationCard, replacetext } from '../shared/dynamic-card.js';
import { bilibiliCdnHeaders } from '../shared/cdn.js';
import { bilibiliComments, mapping_table, oid } from './comments.js';
import { hasBilibiliContent } from './content-guard.js';
import { bilibiliCommentLimit } from '../../common/comment-limit.js';
import { isSoftFailure, SOFT_ERROR_CODES, softFetch } from '../../../utils/amagi/soft-error.js';
import { livePhotoBatchTimeoutMs, runMediaTasks } from '../../../utils/parse/media-tasks.js';
import { parseSucceeded, parseUnresolved } from '../../../utils/parse/parse-outcome.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
import { wasMessageSent } from '../../../utils/primitives/send-result.js';
const { DynamicType } = loadAmagiEnums();
/** `dynamic_info` 三条支线的失败日志文案，键就是 `MediaTaskName` */
const DYNAMIC_TASK_LABELS = {
    poster: '正文卡渲染与发送',
    video: '视频下载与发送',
    image: '图片下载与发送',
    comment: '评论图渲染与发送',
    audio: '语音准备与发送'
};
/** 图文、纯图 */
const parseDrawDynamic = async (scope) => {
    const { ctx, dynamicInfo, getUserCard, runDynamicTasks, reply } = scope;
    const pics = dynamicInfo.data.data.item.modules.module_dynamic.major.opus.pics || [];
    const sendImages = {
        prepareTimeoutMs: livePhotoBatchTimeoutMs(pics.length),
        prepare: async (signal) => {
            const tempFiles = [];
            const dispose = async () => {
                for (const item of tempFiles) {
                    if (item?.filepath)
                        await Common.removeFile(item.filepath, true);
                }
            };
            let transferred = false;
            try {
                const imgArray = await buildDynamicImageMessages(pics, {
                    pickUrl: item => item?.url,
                    // 图片 CDN 地址自带签名，再带 Cookie 反而会被判风控；显式置空，不留给下游默认头去决定
                    livePhotoHeaders: { ...baseHeaders, ...bilibiliCdnHeaders('https://www.bilibili.com/') },
                    imageHeaders: bilibiliCdnHeaders('https://www.bilibili.com/'),
                    title: dynamicInfo.data.data.item.modules.module_author?.name || 'B站动态图片',
                    tempFiles,
                    signal,
                    itemTimeoutMs: { download: 120_000, compose: 300_000 },
                    imageContext: {
                        signal,
                        onTempFile: filepath => {
                            if (resolveEffectiveRemoveCache())
                                tempFiles.push({ filepath });
                        }
                    }
                });
                // 超时后守卫已判失败，晚到的半截结果不再补发
                signal.throwIfAborted();
                if (imgArray.at(-1) === false)
                    imgArray.pop();
                transferred = true;
                return {
                    dispose,
                    send: async (sendSignal, deadlineAt) => {
                        if (sendSignal.aborted || Date.now() >= deadlineAt)
                            return;
                        if (imgArray.length === 1)
                            await reply(imgArray[0], sendSignal, deadlineAt);
                        if (imgArray.length > 1) {
                            if (['QQBot', 'KOOKBot'].includes(ctx.botadapter))
                                await reply(imgArray, sendSignal, deadlineAt);
                            else {
                                await scope.forward(imgArray, '动态图片', {
                                    title: '图片合集', preview: ['点击查看解析结果'], summary: `查看${imgArray.length}张图片消息`, prompt: 'B站图文动态解析结果'
                                }, sendSignal, deadlineAt);
                            }
                        }
                    }
                };
            }
            finally {
                if (!transferred)
                    await dispose();
            }
        }
    };
    const sendPoster = {
        prepareTimeoutMs: 60_000,
        prepare: async (signal) => {
            const userProfileData = await getUserCard();
            signal.throwIfAborted();
            if ('topic' in dynamicInfo.data.data.item.modules.module_dynamic && dynamicInfo.data.data.item.modules.module_dynamic.topic !== null) {
                const name = dynamicInfo.data.data.item.modules.module_dynamic.topic?.name;
                dynamicInfo.data.data.item.modules.module_dynamic.major.opus.summary.rich_text_nodes.unshift({
                    orig_text: name,
                    jump_url: '',
                    text: name,
                    type: 'topic'
                });
                const summary = dynamicInfo.data.data.item.modules.module_dynamic.major.opus.summary;
                if (summary) {
                    summary.text = `${name}\n\n` + (summary.text || '');
                }
            }
            const poster = await Render('bilibili/dynamic/DYNAMIC_TYPE_DRAW', {
                image_url: cover(pics),
                text: replacetext(dynamicInfo.data.data.item.modules.module_dynamic.major?.opus?.summary?.text || '', dynamicInfo.data.data.item.modules.module_dynamic.major?.opus?.summary?.rich_text_nodes || []),
                additional: buildBilibiliAdditionalCard(dynamicInfo.data.data.item.modules.module_dynamic.additional),
                // 选择 'auto' 时由模板按图片数挑布局。
                imageLayout: Config.bilibili.imageLayout ?? 'auto',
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
            });
            signal.throwIfAborted();
            return { send: (sendSignal, deadlineAt) => reply(poster, sendSignal, deadlineAt) };
        }
    };
    await runDynamicTasks({
        poster: sendPoster,
        image: pics.length > 0 ? sendImages : undefined,
        imageCount: pics.length,
        comment: {
            share_url: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
            ImageLength: dynamicInfo.data.data.item.modules?.module_dynamic?.major?.draw?.items?.length || 0
        }
    });
};
/** 纯文 */
const parseWordDynamic = async (scope) => {
    const { ctx, dynamicInfo, getUserCard, runDynamicTasks } = scope;
    const summary = dynamicInfo.data.data.item.modules.module_dynamic.major.opus.summary;
    const text = replacetext(summary?.text || '', summary?.rich_text_nodes || []);
    await runDynamicTasks({
        poster: async () => {
            const userProfileData = await getUserCard();
            await ctx.e.reply(await Render('bilibili/dynamic/DYNAMIC_TYPE_WORD', {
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
            }));
        },
        comment: {
            share_url: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
            ImageLength: dynamicInfo.data.data.item.modules?.module_dynamic?.major?.draw?.items?.length || 0
        }
    });
};
/** 转发动态 */
const parseForwardDynamic = async (scope) => {
    const { ctx, dynamicInfo, getUserCard } = scope;
    // 转发动态只有一张卡、不出评论图，没有第二条支线可并发，维持裸 await
    const userProfileData = await getUserCard();
    const text = replacetext(dynamicInfo.data.data.item.modules.module_dynamic.desc.text, dynamicInfo.data.data.item.modules.module_dynamic.desc.rich_text_nodes);
    // 两条 warn 文案由调用方传：UP 主名解析侧取名片、推送侧取订阅备注，不是同一个字段
    const originalContent = buildForwardOriginalContent({
        origType: dynamicInfo.data.data.item.orig.type,
        authorBase: buildForwardAuthorBase(dynamicInfo.data.data.item.orig?.modules?.module_author),
        major: dynamicInfo.data.data.item.orig.modules.module_dynamic.major,
        desc: dynamicInfo.data.data.item.orig.modules.module_dynamic.desc,
        unsupportedTypeWarning: `UP主：${userProfileData.data.data.card.name}的${logger.green('转发动态')}转发的原动态类型为「${logger.yellow(dynamicInfo.data.data.item.orig.type)}」暂未支持解析`,
        missingLiveContentWarning: `UP主：${userProfileData.data.data.card.name}的转发直播动态缺少直播卡片数据`
    });
    await ctx.e.reply(await Render('bilibili/dynamic/DYNAMIC_TYPE_FORWARD', buildForwardPayload({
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
    })));
};
/** 视频动态 */
const parseAvDynamic = async (scope) => {
    const { ctx, dynamicInfo, getUserCard, runDynamicTasks } = scope;
    if (dynamicInfo.data.data.item.modules.module_dynamic.major.type === 'MAJOR_TYPE_ARCHIVE') {
        const bvid = dynamicInfo.data.data.item.modules.module_dynamic.major.archive.bvid;
        await runDynamicTasks({
            poster: async () => {
                const [INFODATA, userProfileData] = await Promise.all([
                    ctx.amagi.bilibili.fetchVideoInfo({ bvid }, buildAmagiRequestConfig()),
                    getUserCard()
                ]);
                const img = await Render('bilibili/dynamic/DYNAMIC_TYPE_AV', {
                    // 契约是单张封面字符串，不是数组
                    image_url: INFODATA.data.data.pic,
                    text: replacetext(INFODATA.data.data.title, []),
                    desc: formatBilibiliVideoDescRichText(INFODATA.data.data.desc_v2, INFODATA.data.data.desc || ''),
                    dynamic_text: replacetext(dynamicInfo.data.data.item.modules.module_dynamic.desc?.text || '', dynamicInfo.data.data.item.modules.module_dynamic.desc?.rich_text_nodes || []),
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
                });
                await ctx.e.reply(img);
            },
            comment: {
                share_url: 'https://www.bilibili.com/video/' + bvid,
                ImageLength: dynamicInfo.data.data.item.modules?.module_dynamic?.major?.draw?.items?.length || 0
            }
        });
    }
};
/** 直播动态 */
const parseLiveRcmdDynamic = async (scope) => {
    const { ctx, dynamicInfo, getUserCard } = scope;
    const dynamicCARD = JSON.parse(dynamicInfo.data.data.item.modules.module_dynamic.major.live_rcmd.content);
    const userINFO = await getUserCard();
    const img = await Render('bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD', buildLiveRcmdPayload({
        liveInfo: dynamicCARD.live_play_info,
        card: userINFO.data.data.card,
        follower: userINFO.data.data.follower,
        moduleAuthor: dynamicInfo.data.data.item.modules.module_author,
        dynamicTYPE: '直播动态'
    }));
    await ctx.e.reply(img);
};
/** 文章/专栏动态 */
const parseArticleDynamic = async (scope) => {
    const { ctx, dynamicInfo, getUserCard, runDynamicTasks, reply } = scope;
    const articleIdValue = dynamicInfo.data.data.item.basic?.rid_str ||
        dynamicInfo.data.data.item.basic?.rid?.toString?.() ||
        dynamicInfo.data.data.item.modules?.module_dynamic?.major?.article?.id?.toString?.();
    const articleId = articleIdValue ? String(articleIdValue) : '';
    if (!articleId) {
        await ctx.e.reply('该专栏动态缺少专栏 ID，暂时无法解析');
        return parseUnresolved(`专栏动态 ${dynamicInfo.data.data.item.id_str} 缺少专栏 ID（basic.rid_str / basic.rid / major.article.id 都为空）`);
    }
    const [articleInfoBase, articleInfo] = await Promise.all([
        ctx.amagi.bilibili.fetchArticleInfo({ id: articleId }, buildAmagiRequestConfig()),
        ctx.amagi.bilibili.fetchArticleContent({ id: articleId }, buildAmagiRequestConfig())
    ]);
    const articleData = articleInfoBase.data.data;
    const articleContent = articleInfo.data.data;
    // 专栏被删除或设为私密时接口照常 200，data 却是 null，不挡住就在 loadBilibiliArticle 里炸成错误卡
    if (!articleData || !articleContent) {
        await ctx.e.reply('这篇专栏可能已被删除或设为私密，暂时无法解析');
        return parseUnresolved(`专栏 ${articleId} 接口返回空数据（fetchArticleInfo.data.data: ${articleData ? 'ok' : 'null'}，fetchArticleContent.data.data: ${articleContent ? 'ok' : 'null'}）`);
    }
    const articleImages = extractBilibiliArticleImages(articleContent);
    const article = buildBilibiliArticleData(articleData, articleContent, articleId, dynamicInfo.data.data.item.modules.module_dynamic?.major?.article?.title);
    // 正文（合并转发）与信息卡拆成两条支线：正文里一张图挂掉不该带走信息卡和评论卡
    const sendArticleBody = {
        prepareTimeoutMs: livePhotoBatchTimeoutMs(countBilibiliRichTextImages(article.body)),
        prepare: async (signal) => {
            const tempFiles = [];
            const dispose = async () => {
                for (const file of tempFiles)
                    await Common.removeFile(file, true);
            };
            let transferred = false;
            try {
                const forwardNodes = await prepareBilibiliArticleForwardNodes(article, {
                    signal,
                    onTempFile: file => {
                        if (resolveEffectiveRemoveCache())
                            tempFiles.push(file);
                    }
                });
                signal.throwIfAborted();
                transferred = true;
                return {
                    dispose,
                    send: async (sendSignal, deadlineAt) => {
                        if (sendSignal.aborted || Date.now() >= deadlineAt)
                            return;
                        const messages = mapBilibiliRichTextNodesToSegments(forwardNodes, {
                            text: value => segment.text?.(value) ?? value,
                            image: url => segment.image(url)
                        });
                        if (messages.length) {
                            await scope.forward(messages, '专栏内容', {
                                title: '专栏内容', preview: ['点击查看解析结果'], summary: `查看${messages.length}条专栏内容`, prompt: 'B站专栏动态解析结果'
                            }, sendSignal, deadlineAt);
                        }
                    }
                };
            }
            finally {
                if (!transferred)
                    await dispose();
            }
        }
    };
    const sendArticleCard = {
        prepareTimeoutMs: 60_000,
        prepare: async (signal) => {
            const userProfileData = await getUserCard();
            signal.throwIfAborted();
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
            })));
            signal.throwIfAborted();
            return { send: (sendSignal, deadlineAt) => reply(img, sendSignal, deadlineAt) };
        }
    };
    await runDynamicTasks({
        poster: sendArticleCard,
        image: sendArticleBody,
        imageCount: countBilibiliRichTextImages(article.body),
        comment: { share_url: article.shareUrl, ImageLength: articleImages.length }
    });
};
// 用 Map 而不是对象字面量：动态类型来自接口，查对象会从 Object.prototype 上取到 `toString` 这类继承成员，原来的 switch 在这种 type 上落 default
const DYNAMIC_PARSERS = new Map([
    [DynamicType.WORD, parseWordDynamic],
    [DynamicType.FORWARD, parseForwardDynamic],
    [DynamicType.AV, parseAvDynamic],
    [DynamicType.LIVE_RCMD, parseLiveRcmdDynamic],
    [DynamicType.ARTICLE, parseArticleDynamic]
]);
/**
 * `parse()` 原来的 `case 'dynamic_info'`。
 *
 * 图文与专栏动态按各支线的期限确认回执；其他动态仍由 `parse()` 的 `ctx.e.reply` 记账。
 *
 * @param ctx - 调用点直接传 `this`
 * @param iddata - getid 提取的资源 ID 数据
 * @param callReply - 本次解析绑定的宿主发送函数
 * @returns `ParseAttempt` 等价于原来的提前 return；`undefined` 等价于原来的 `break`，调用点继续走 `sentContent` 收口
 */
export const parseDynamicInfo = async (ctx, iddata, callReply = ctx.e.reply.bind(ctx.e), context) => {
    if (!hasBilibiliContent('dynamic'))
        return parseUnresolved('B站动态解析已关闭');
    // getid 的匹配函数比提取正则宽松，能判成 dynamic_info 却提不出动态 ID
    if (!iddata.dynamic_id) {
        await ctx.e.reply('该动态链接缺少动态 ID，无法解析');
        return parseUnresolved(`dynamic_info 链接提不出动态 ID: ${JSON.stringify(iddata)}`);
    }
    const dynamicInfo = await ctx.amagi.bilibili.fetchDynamicDetail({ dynamic_id: iddata.dynamic_id }, buildAmagiRequestConfig());
    const dynamicType = dynamicInfo.data.data.item.type;
    const isDraw = dynamicType === DynamicType.DRAW;
    const localReceipts = isDraw || dynamicType === DynamicType.ARTICLE;
    let drawSent = false;
    let noticeFailure;
    const reply = async (message, signal, deadlineAt) => {
        if (!signal) {
            await ctx.e.reply(message);
            return;
        }
        if (signal.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt))
            return;
        const receipt = await callReply(message);
        if (!signal.aborted && (deadlineAt === undefined || Date.now() < deadlineAt) && wasMessageSent(receipt))
            drawSent = true;
    };
    const fetchComments = async (signal) => {
        const commentLimit = bilibiliCommentLimit();
        if (!hasBilibiliContent('comment', 'comment') || dynamicType === DynamicType.LIVE_RCMD || !(commentLimit > 0))
            return false;
        let rawCommentsData;
        try {
            rawCommentsData = await softFetch(async () => await ctx.amagi.bilibili.fetchComments({
                type: mapping_table(dynamicType),
                oid: oid(dynamicInfo.data),
                number: commentLimit
                // 评论匿名取，同 bilibili.ts：带登录态只会多一层风控交叉校验
            }, buildAmagiRequestConfig('')), SOFT_ERROR_CODES.bilibili);
        }
        catch (error) {
            // 硬失败也塌回 false：评论图是附加内容，取不到只该少一张卡，不能让整条动态都不发
            kkkLogger.error('[Bilibili] 动态评论取数失败，本次不发评论图', error);
            return false;
        }
        if (signal?.aborted)
            return false;
        if (!isSoftFailure(rawCommentsData, SOFT_ERROR_CODES.bilibili))
            return rawCommentsData;
        try {
            if (localReceipts)
                await callReply('UP主已关闭评论区，无法获取评论');
            else
                await reply('UP主已关闭评论区，无法获取评论', signal);
        }
        catch (error) {
            if (signal && !signal.aborted)
                noticeFailure = { error };
            throw error;
        }
        return false;
    };
    const prefetchedComments = localReceipts ? undefined : await fetchComments();
    /** 评论图渲染 + 发送；不自己 try/catch，失败由 runMediaTasks 逐支线上报 */
    const sendCommentCard = async (options, signal) => {
        const commentsData = prefetchedComments ?? await fetchComments(signal);
        if (!commentsData || signal?.aborted)
            return;
        const commentsdata = bilibiliComments(commentsData.data);
        await reply(await Render('bilibili/comment', {
            Type: '动态',
            CommentsData: commentsdata,
            CommentLength: String(commentsdata?.length || 0),
            share_url: options.share_url,
            ImageLength: options.ImageLength,
            // 契约里 Resolution 必填，动态没有视频流，模板也只在 Type === '视频' 时显示这一格
            Resolution: null,
            shareurl: '动态分享链接',
            AuthorAvatar: dynamicInfo.data.data.item.modules.module_author.face
        }), signal);
    };
    /** UP 主名片：懒取 + 记忆化，挂掉只带走正文卡；转发动态的嵌套分支会再读一次 */
    let userCardPromise;
    const getUserCard = async () => {
        userCardPromise ??= ctx.amagi.bilibili.fetchUserCard({
            host_mid: Number(dynamicInfo.data.data.item.modules.module_author.mid)
        }, buildAmagiRequestConfig());
        return await userCardPromise;
    };
    /** 一种动态类型的收尾：正文 / 图片 / 评论卡并发，一条失败不影响其它 */
    const runDynamicTasks = async (tasks) => {
        await runMediaTasks({
            poster: tasks.poster,
            image: tasks.image,
            comment: signal => sendCommentCard(tasks.comment, localReceipts ? signal : undefined)
        }, {
            context,
            // 图片支线含实况图生成（下载 + ffmpeg），工作量线性于图数，同 douyin/小红书口径
            taskTimeoutMs: { image: livePhotoBatchTimeoutMs(tasks.imageCount ?? 0) },
            onTaskFailure: ({ task, error }) => {
                kkkLogger.error(`[Bilibili] 动态${DYNAMIC_TASK_LABELS[task]}任务失败`, error);
            }
        });
    };
    const forward = async (messages, legacyTitle, preview, signal, deadlineAt) => {
        const result = await sendEventForward(ctx.e, messages, legacyTitle, preview, signal, deadlineAt);
        if (result.kind === 'failed')
            throw result.error;
        if (result.kind === 'confirmed')
            drawSent = true;
        if (result.kind === 'legacy')
            await reply(result.message, signal, deadlineAt);
    };
    const scope = { ctx, dynamicInfo, getUserCard, runDynamicTasks, context, reply, forward };
    if (localReceipts) {
        try {
            const outcome = isDraw ? await parseDrawDynamic(scope) : await parseArticleDynamic(scope);
            if (outcome)
                return outcome;
        }
        catch (error) {
            if (!drawSent && !noticeFailure)
                throw error;
        }
        if (drawSent)
            return parseSucceeded();
        if (noticeFailure)
            throw noticeFailure.error;
        return;
    }
    const parseDynamic = DYNAMIC_PARSERS.get(dynamicType);
    if (parseDynamic)
        return await parseDynamic(scope);
    const unknownItem = dynamicInfo.data.data.item;
    await ctx.e.reply(`该动态类型「${unknownItem.type}」暂未支持解析`);
    return parseUnresolved(`未支持的动态类型 ${unknownItem.type}`);
};
