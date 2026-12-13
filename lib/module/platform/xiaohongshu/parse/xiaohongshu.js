import { Base } from '../../../utils/host/Base.js';
import { downloadVideo } from '../../../utils/host/upload.js';
import { wasMessageSent } from '../../../utils/primitives/send-result.js';
import { baseHeaders } from '../../../utils/Network/index.js';
import { Render } from '../../../utils/render/Render.js';
import Config from '../../../utils/config/Config.js';
import Common from '../../../utils/host/Common.js';
import { resolveEffectiveRemoveCache } from '../../../utils/cache/media-scope.js';
import { processImageUrl } from '../../../utils/media/image-helper.js';
import { sendEventForward } from '../../../utils/host/event-forward.js';
import { buildLivePhotoMessagesBatch, buildLivePhotoTipMessage, pickXiaohongshuImageUrl } from './live-photo.js';
import { buildNoteStatistics, buildRenderComments, buildXiaohongshuEmojiList, buildXiaohongshuRichText, formatTime, sortAndLimitComments } from './comments.js';
import { xiaohongshuCommentLimit, xiaohongshuSubCommentLimit } from '../../common/comment-limit.js';
import { buildAmagiRequestConfig, xiaohongshuFetcher } from '../../../utils/amagi/amagi-client.js';
import { runWithRiskChallengeHandler } from '../../../utils/amagi/soft-error.js';
import { buildXiaohongshuShareUrl } from './link.js';
import { getErrorMessage } from '../../../utils/primitives/error-message.js';
import { livePhotoBatchTimeoutMs, runMediaTasks, VIDEO_DOWNLOAD_TIMEOUT_MS } from '../../../utils/parse/media-tasks.js';
import { reportMedia } from '../../../utils/statistics/media-metrics.js';
import { parseSucceeded, parseUnresolved } from '../../../utils/parse/parse-outcome.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
import { isRecord } from '../../../utils/primitives/record.js';
/**
 * `onTaskFailure` 的日志文案。用 `Record<MediaTaskName, string>` 而不是四层三元：
 * 小红书四条支线把 union 用满了，Record 能让漏掉一条直接编译不过。
 */
const MEDIA_TASK_LABELS = {
    poster: '笔记信息卡渲染与发送',
    video: '视频下载与发送',
    image: '图集/实况图发送',
    comment: '评论图渲染与发送',
    audio: '独立背景音乐发送'
};
const buildShareUrl = (data) => buildXiaohongshuShareUrl(data.note_id, data.xsec_token);
const getNoteCard = (noteResponse) => noteResponse?.data?.data?.items?.[0]?.note_card;
const normalizeSendContent = () => Array.isArray(Config.xiaohongshu.sendContent) ? Config.xiaohongshu.sendContent : [];
/**
 * 按配置数量获取小红书评论。
 *
 * 翻页由 amagi 端点的 `paginate` 声明自己做完：只要传 `number`，游标就由它携带。
 * 这里不能自己接着 `cursor` 翻 —— 端点的 zod 参数表里没有 `cursor`，外部传进去会被静默丢掉，
 * 「下一页」请求与首页逐字相同，拿回来的是同一批评论。
 * fetchComments 参数用于隔离 API wrapper，也便于在不触碰真实网络的情况下验证取数参数。
 *
 * @param data 笔记 ID 与 xsec_token
 * @param limit 目标条数，由调用点用 `xiaohongshuCommentLimit()` 算好传进来，必须 > 0（0 在支线入口就已经跳过整条评论链路，不会走到这里）
 * @param fetchComments 可注入的取数函数，默认走模块级 fetcher
 */
export const fetchConfiguredNoteComments = async (data, limit, fetchComments = async (options) => {
    // 必须先落到无标注 const：直接 return 到有返回类型的位置，fetcher 的 TData 泛型会按上下文推断，等于不校验 amagi 的真实返回类型
    const result = await xiaohongshuFetcher.fetchNoteComments(options, buildAmagiRequestConfig());
    return result;
}) => await fetchComments({
    note_id: data.note_id,
    xsec_token: data.xsec_token || '',
    // 端点的 zod 把 number 卡在 500，超了整条评论支线会被 PARAM_INVALID 打掉，不如截到上限还能出图
    number: Math.min(500, limit)
});
/** 一次最多同时打几条一级评论的子评论请求（上游同值） */
const SUB_COMMENT_BATCH = 5;
/**
 * 取一条一级评论下的楼中楼。
 *
 * 失败只吞这一条并记 debug：评论图是尽力而为的展示，一条楼中楼取不到不该带崩整张图。
 * `sub_comment_count` 不是正数（含缺失、非数字）就不请求，`<= 0` 判不住 NaN。
 * @param comment 一级评论
 * @param note 笔记 ID 与 xsec_token
 * @param limit 目标条数，由调用点用 `xiaohongshuSubCommentLimit()` 算好传进来
 * @param fetchSubComments 可注入的取数函数，默认走模块级 fetcher
 * @returns 接口取回的子评论；失败或不用请求时为空数组
 */
export const fetchNoteSubComments = async (comment, note, limit, fetchSubComments = async (options) => {
    // 同 fetchConfiguredNoteComments：先落无标注 const，才真拿 amagi 的返回类型校验 NoteSubCommentsResponse；失败就返回空，不值得发码等 110 秒、占验证单飞位
    const result = await runWithRiskChallengeHandler(undefined, () => xiaohongshuFetcher.fetchSubComments(options, buildAmagiRequestConfig()));
    return result;
}) => {
    if (!comment.id || !(Number(comment.sub_comment_count) > 0))
        return [];
    try {
        const response = await fetchSubComments({
            note_id: note.note_id,
            root_comment_id: comment.id,
            xsec_token: note.xsec_token || '',
            // 端点 zod 把 number 卡在 500，与一级评论同一道上限
            number: Math.min(500, limit)
        });
        const fetched = response?.data?.data?.comments;
        return Array.isArray(fetched) ? fetched.filter(isRecord) : [];
    }
    catch (error) {
        kkkLogger.debug(`[xiaohongshu] 取子评论失败（${comment.id}）: ${error}`);
        return [];
    }
};
/**
 * 给最终会渲染的一级评论取楼中楼，每批 {@link SUB_COMMENT_BATCH} 条并发。
 *
 * 闸门：`subCommentLimit > 2`（预览本来就每条最多 2 条，≤2 请求回来也不会多）且配了小红书 ck（游客拿不到二级评论）。
 * @param comments 已经 `sortAndLimitComments` 截好的一级评论
 * @param note 笔记 ID 与 xsec_token
 * @param fetchSubComments 可注入的取数函数，透传给 {@link fetchNoteSubComments}
 * @param signal 评论任务的截止信号，截止后不再开始下一批请求
 * @returns 一级评论 id → 取回的子评论，只登记取回了内容的那几条；闸门没开时为 undefined，`buildRenderComments` 照旧只画预览
 */
export const fetchRenderedSubReplies = async (comments, note, fetchSubComments, signal) => {
    const limit = xiaohongshuSubCommentLimit();
    if (!(limit > 2 && Config.cookies.xiaohongshu !== ''))
        return undefined;
    const byCommentId = new Map();
    for (let index = 0; index < comments.length; index += SUB_COMMENT_BATCH) {
        if (signal?.aborted)
            break;
        await Promise.all(comments.slice(index, index + SUB_COMMENT_BATCH).map(async (comment) => {
            const fetched = await fetchNoteSubComments(comment, note, limit, fetchSubComments);
            if (comment.id && fetched.length > 0)
                byCommentId.set(comment.id, fetched);
        }));
    }
    return byCommentId;
};
const collectVideoStreams = (streamData) => {
    // 顺序即兼容性优先级，EF4-EF7 是小红书自有编码标签，排在标准编码之后
    const codecPriority = ['h265', 'h264', 'av1', 'h266', 'EF4', 'EF5', 'EF6', 'EF7'];
    const streams = [];
    for (const codec of codecPriority) {
        const codecStreams = streamData?.[codec];
        if (Array.isArray(codecStreams))
            streams.push(...codecStreams);
    }
    return streams;
};
const getQualityLevel = (stream) => {
    const pixels = (stream.width || 0) * (stream.height || 0);
    if (pixels >= 3840 * 2160)
        return '4k';
    if (pixels >= 2560 * 1440)
        return '2k';
    if (pixels >= 1920 * 1080)
        return '1080p';
    if (pixels >= 1280 * 720)
        return '720p';
    return '540p';
};
export const selectVideoStream = (streamData) => {
    const streams = collectVideoStreams(streamData);
    if (!streams.length)
        return null;
    const quality = Config.xiaohongshu.videoQuality || '4k';
    const qualityPriority = ['4k', '2k', '1080p', '720p', '540p'];
    const sorted = streams.sort((a, b) => (b.size || 0) - (a.size || 0));
    if (quality === 'adapt') {
        const limit = (Config.xiaohongshu.maxAutoVideoSize || 50) * 1024 * 1024;
        // adapt 的语义是「体积上限内挑最好的画质」，所以画质档是第一排序键、体积才是第二：只按体积降序找第一个不超限的会在「高清档反而更小」时选错（跨编码很常见，4k h265 40MB 与 1080p h264 45MB 同在 50MB 限内，纯比体积会退回 1080p）
        for (const item of qualityPriority) {
            const stream = sorted.find(stream => getQualityLevel(stream) === item && (stream.size || 0) <= limit);
            if (stream)
                return stream;
        }
        // 没有任何档塞得进上限时退回体积最小的，至少让它有机会发出去
        return sorted.at(-1);
    }
    const targetIndex = qualityPriority.indexOf(quality);
    const fallbackOrder = targetIndex >= 0
        ? [...qualityPriority.slice(targetIndex), ...qualityPriority.slice(0, targetIndex).reverse()]
        : qualityPriority;
    for (const item of fallbackOrder) {
        const stream = sorted.find(stream => getQualityLevel(stream) === item);
        if (stream)
            return stream;
    }
    return sorted[0];
};
export class Xiaohongshu extends Base {
    type;
    /**
     * 本次解析的内容形态，供统计埋点读取。
     * 笔记详情拿到之前判不出来，所以留到 parse 里取到笔记卡片之后再赋值。
     */
    workType;
    constructor(e, iddata) {
        super(e);
        this.e = e;
        this.type = iddata?.type;
    }
    async parse(data, context) {
        if (!Config.cookies.xiaohongshu) {
            await this.e.reply('我还没有小红书 Cookies，暂时无法解析');
            return parseUnresolved(`未配置小红书 Cookies；note_id=${data.note_id}`);
        }
        // 与本仓库其它平台（bilibili/douyin/kuaishou）保持一致：开了解析提示就先回一句，别让用户以为没反应
        if (Config.app.parseTip) {
            await this.e.reply('检测到小红书链接，开始解析');
        }
        const sendContent = normalizeSendContent();
        // 闸门、取数、截断共用这一个值：0 是面板选得出来的「不发评论图」，负数与非数字同样过不了 `> 0`，无效值到不了 API
        const commentLimit = xiaohongshuCommentLimit();
        const wantComment = sendContent.includes('comment') && commentLimit > 0;
        const noteData = await xiaohongshuFetcher.fetchNoteDetail({
            note_id: data.note_id,
            xsec_token: data.xsec_token || ''
        }, buildAmagiRequestConfig());
        const card = getNoteCard(noteData);
        if (!card) {
            // 失败信封在 wrapAmagiClient 已抛成 AmagiError，这里只剩「信封成功但 items 为空」
            throw new Error(`小红书笔记数据为空；note_id=${data.note_id}`);
        }
        // 统计口径与 noteInfo/comment 模板里的判定一致：有视频流算视频笔记，否则算图文
        this.workType = card.video ? 'video' : 'gallery';
        let emojiPromise;
        const getEmojiData = () => {
            emojiPromise ??= (async () => {
                try {
                    // 失败就纯文字渲染，不值得发码等 110 秒、占验证单飞位
                    const emojiList = await runWithRiskChallengeHandler(undefined, () => xiaohongshuFetcher.fetchEmojiList({}, buildAmagiRequestConfig()));
                    return buildXiaohongshuEmojiList(emojiList);
                }
                catch (error) {
                    kkkLogger.debug(`[小红书] 获取表情列表失败，使用纯文本渲染；note_id=${data.note_id}: ${getErrorMessage(error)}`);
                    return [];
                }
            })();
            return emojiPromise;
        };
        /**
         * image 与 video 两条支线的互斥判据，只在这里读一次。
         *
         * 有 `video` 字段就只跑 video 支线，没有就只跑 image 支线 —— 视频笔记不该跑
         * 图片循环，图文笔记也没有视频可下。所以下面虽然挂了四条支线，一次解析里
         * 实际同时在跑的最多三条。
         */
        const noteVideo = card.video;
        let emittedContent = false;
        const send = async (message, signal, deadlineAt) => {
            if (signal.aborted || Date.now() >= deadlineAt)
                return;
            const result = await this.e.reply(message);
            if (!signal.aborted && Date.now() < deadlineAt && wasMessageSent(result))
                emittedContent = true;
        };
        let sendNoteInfo;
        if (sendContent.includes('info')) {
            sendNoteInfo = {
                prepareTimeoutMs: 60000,
                prepare: async (signal) => {
                    const emojiData = await getEmojiData();
                    signal.throwIfAborted();
                    const noteInfoImg = await Render('xiaohongshu/noteInfo', {
                        title: card.title || '无标题',
                        desc: buildXiaohongshuRichText(card.desc, emojiData, [], { stripTopicMarker: true }),
                        statistics: buildNoteStatistics(card.interact_info),
                        note_id: card.note_id || data.note_id,
                        author: {
                            avatar: card.user?.avatar || card.user?.image || '',
                            nickname: card.user?.nickname || card.user?.nick_name || '未知用户',
                            user_id: card.user?.user_id || card.user?.id || ''
                        },
                        image_url: pickXiaohongshuImageUrl(card.image_list?.[0]) || card.video?.image?.url_default || card.video?.cover?.url_default || '',
                        time: formatTime(card.time),
                        ip_location: card.ip_location || '',
                        share_url: buildShareUrl(data),
                        image_list: card.video
                            ? [card.video.image?.url_default || card.video.cover?.url_default || pickXiaohongshuImageUrl(card.image_list?.[0]) || ''].filter(Boolean)
                            : (card.image_list || []).map(item => pickXiaohongshuImageUrl(item)).filter((item) => Boolean(item)),
                        is_video: Boolean(card.video)
                    });
                    signal.throwIfAborted();
                    // 宿主 loader 把发送异常吞成 `{ error: [err] }`（TRSS-Yunzai fa0a404，lib/plugins/loader.js:492-496），空消息直接返回 false，所以「reply 有返回值」不等于发出去了，判据交给 wasMessageSent
                    return { send: async (sendSignal, deadlineAt) => await send(noteInfoImg, sendSignal, deadlineAt) };
                }
            };
        }
        /**
         * 评论图支线：自己分页取数、自己渲染、自己发送。
         *
         * 不排在笔记信息卡之后：排在后面的话信息卡渲染多久评论图就得等多久，而两者之间只有
         * 本次解析内按需创建的表情 Promise，没有别的数据依赖，也不重复请求。
         * 「这个笔记没有评论」那句用户可见的反馈留在支线内部，别跟着挪走。
         */
        const sendComment = wantComment
            ? async (signal) => {
                const emojiData = await getEmojiData();
                if (signal.aborted)
                    return;
                const commentData = await fetchConfiguredNoteComments(data, commentLimit);
                if (signal.aborted)
                    return;
                const comments = commentData?.data?.data?.comments || [];
                if (!comments.length) {
                    await this.e.reply('这个笔记没有评论 ~');
                    return;
                }
                // 先截再取楼中楼：子评论请求只对最终会渲染的一级评论发
                const ordered = sortAndLimitComments(comments, commentLimit);
                const subReplies = await fetchRenderedSubReplies(ordered, data, undefined, signal);
                if (signal.aborted)
                    return;
                // 分页取数为了凑够 numcomment 条会多抓一整页，comments 里往往比实际渲染的多；CommentLength 是模板头部那句「评论数量：N条」，要跟真正渲染出来的卡片数一致，所以取切片后的长度而不是 comments.length 这个取数过程的中间量
                const renderComments = buildRenderComments(ordered, emojiData, card.note_id || data.note_id, commentLimit, subReplies, xiaohongshuSubCommentLimit());
                const commentListImg = await Render('xiaohongshu/comment', {
                    Type: card.video ? '视频' : '图文',
                    CommentsData: renderComments,
                    CommentLength: renderComments.length,
                    ImageLength: card.image_list?.length || 0,
                    share_url: buildShareUrl(data),
                    AuthorAvatar: card.user?.avatar || card.user?.image
                });
                if (signal.aborted)
                    return;
                const result = await this.e.reply(commentListImg);
                if (!signal.aborted && wasMessageSent(result))
                    emittedContent = true;
            }
            : undefined;
        /**
         * 图集/实况图支线：自己下载、自己合并转发、自己清理临时文件。
         *
         * `!noteVideo` 这个前置条件不能丢：视频笔记不该跑图片循环。
         * `finally` 里的清理留在支线内部 —— 它只清这条支线自己生成的那批临时文件。
         */
        let sendImages;
        if (!noteVideo && sendContent.includes('image')) {
            sendImages = {
                prepareTimeoutMs: livePhotoBatchTimeoutMs(card.image_list?.length ?? 0),
                prepare: async (signal) => {
                    const imageMessages = [];
                    const tempFiles = [];
                    let hasGeneratedLivePhoto = false;
                    let transferred = false;
                    const dispose = async () => {
                        for (const item of tempFiles) {
                            if (item?.filepath)
                                await Common.removeFile(item.filepath, true);
                        }
                    };
                    const imageContext = {
                        signal,
                        onTempFile: (filepath) => {
                            if (resolveEffectiveRemoveCache())
                                tempFiles.push({ filepath, totalBytes: 0 });
                        }
                    };
                    try {
                        const images = card.image_list || [];
                        // 先把整批的下载在窗口里滚起来（ffmpeg 仍然按序串行），再按下标消费；逐位对齐是关键，imageMessages 的顺序就是转发消息里图片的顺序
                        const livePhotoBatch = await buildLivePhotoMessagesBatch(images, signal, { download: 120000, compose: 300000 });
                        tempFiles.push(...livePhotoBatch.tempFiles);
                        signal.throwIfAborted();
                        hasGeneratedLivePhoto = livePhotoBatch.generatedLivePhoto;
                        for (const [index, item] of images.entries()) {
                            signal.throwIfAborted();
                            const livePhoto = livePhotoBatch.results[index];
                            if (livePhoto !== undefined && livePhoto.messages.length > 0) {
                                imageMessages.push(...livePhoto.messages);
                                continue;
                            }
                            const originalUrl = pickXiaohongshuImageUrl(item) ?? '';
                            const imageUrl = livePhoto?.timedOut
                                ? originalUrl
                                : await processImageUrl(originalUrl, card.title || '小红书图片', index, {
                                    Referer: 'https://www.xiaohongshu.com',
                                    Cookie: Config.cookies.xiaohongshu
                                }, imageContext);
                            signal.throwIfAborted();
                            if (imageUrl)
                                imageMessages.push(segment.image(imageUrl));
                        }
                        signal.throwIfAborted();
                        if (hasGeneratedLivePhoto) {
                            const tip = await buildLivePhotoTipMessage();
                            if (tip !== false)
                                imageMessages.push(tip);
                        }
                        // 超时后守卫已判失败，晚到的半截结果不再补发
                        signal.throwIfAborted();
                        transferred = true;
                        return {
                            dispose,
                            send: async (sendSignal, deadlineAt) => {
                                if (sendSignal.aborted || Date.now() >= deadlineAt)
                                    return;
                                if (imageMessages.length === 1) {
                                    await send(imageMessages[0], sendSignal, deadlineAt);
                                }
                                else if (imageMessages.length > 1) {
                                    const result = await sendEventForward(this.e, imageMessages, '小红书图集解析结果', {
                                        title: '图片合集', preview: ['点击查看解析结果'], summary: `查看${imageMessages.length}张图片/视频消息`, prompt: '小红书图集解析结果'
                                    }, sendSignal, deadlineAt);
                                    if (result.kind === 'failed')
                                        throw result.error;
                                    if (result.kind === 'confirmed')
                                        emittedContent = true;
                                    if (result.kind === 'legacy')
                                        await send(result.message, sendSignal, deadlineAt);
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
        }
        /**
         * 视频下载支线：只依赖 `noteVideo`，不等两张卡片渲染完。
         *
         * 「未找到可用的视频地址」只 return 这条支线，不提前结束整个 handler —— 那句用户可见的
         * 反馈照发，另外几条支线跟视频地址没关系，不该被它掐断。
         */
        const sendNoteVideo = noteVideo && sendContent.includes('video')
            ? async (signal) => {
                const stream = selectVideoStream(noteVideo.media?.stream);
                /*
                  两条地址都要带下去，而不是只把第二条当「第一条字段缺失时的替补」。
        
                  `stream.master_url` 和 `url_default` 是同一个作品的两条**不同**的下载地址
                  （前者出自选中那一路码流，后者是笔记自带的默认播放地址）。写成 `||` 只在前者
                  **字段不存在**时才会用到后者，而实际故障是字段拿得到、地址却回 403 / 404，
                  那种情况下 `||` 一步也帮不上，整次解析就跟着那一条地址一起失败。
        
                  交给下载层当候选清单，坏地址才会走到「换一条重试」那条路上。
                  `resource` 是地址簿的键，带上它这批地址还能在 5 分钟内被同一作品的重试复用。
                */
                const videoCandidates = [stream?.master_url, noteVideo.url_default].filter((url) => Boolean(url));
                const videoUrl = videoCandidates[0];
                if (!videoUrl) {
                    await this.e.reply('未找到可用的视频地址');
                    return;
                }
                const noteId = card.note_id || data.note_id;
                /*
                  媒体度量上报（和 douyin / bilibili 的视频分支同一位置：真要发视频了才记一条）。
                  这一条不能省：度量作用域是开着的，不上报就让小红书的媒体数恒为 0。
        
                  不带 `durationMs`：小红书当前的解析路径上没有时长字段（选流只看 width/height/size），
                  media-metrics 对此的约定就是留 undefined，写库端只累加条数、不动时长分母。
                  `bytes` 用选中那条流自报的 size，拿不到就是 undefined（上报处自己会归一）。
                */
                reportMedia({ kind: 'video', bytes: stream?.size });
                const sent = await downloadVideo(this.e, {
                    video_url: videoUrl,
                    title: {
                        timestampTitle: `tmp_${Date.now()}.mp4`,
                        originTitle: `${card.title || '小红书视频'}.mp4`
                    },
                    headers: {
                        ...baseHeaders,
                        Referer: 'https://www.xiaohongshu.com',
                        Cookie: Config.cookies.xiaohongshu
                    },
                    candidates: videoCandidates,
                    resource: noteId ? `xhs:${noteId}:video` : undefined,
                    // 守卫超时 abort 它：下载中止，下完的那一刻超时也不再上传
                    signal
                });
                if (sent)
                    emittedContent = true;
            }
            : undefined;
        /*
          四条支线并发跑：谁先好谁先发，顺序不再保证（笔记正文卡可能比评论卡晚到），
          和 douyin / bilibili 一致。笔记取数在 fan-out 之前完成，两张卡片在各自任务内
          等待同一份表情 Promise，让视频和图集不必等表情请求。
          image / video 靠 `noteVideo` 互斥，实际同时在跑的最多三条。
        */
        await runMediaTasks({
            poster: sendNoteInfo,
            video: sendNoteVideo,
            image: sendImages,
            comment: sendComment
        }, {
            context,
            /*
              只放宽两条重支线，两张卡片继续吃 60s 的默认兜底 —— 渲染卡死不该多挂 9 分钟。
      
              image 按图数算（`livePhotoBatchTimeoutMs`）：整批实况图的工作量线性于图数，
              而这里能拿到的图数就是 `card.image_list` 的长度。视频笔记走不到 image 支线，
              此时这个值算出来也没人用，留着比加个分支判断干净。
            */
            taskTimeoutMs: {
                image: livePhotoBatchTimeoutMs(card.image_list?.length ?? 0),
                video: VIDEO_DOWNLOAD_TIMEOUT_MS
            },
            onTaskFailure: ({ task, error }) => {
                kkkLogger.error(`[小红书] ${MEDIA_TASK_LABELS[task]}任务失败；note_id=${data.note_id}`, error);
            }
        });
        if (!emittedContent) {
            return parseUnresolved(`小红书未产生可发送内容；note_id=${data.note_id}；sendContent=${JSON.stringify(sendContent)}`);
        }
        return parseSucceeded();
    }
}
