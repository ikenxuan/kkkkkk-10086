import Common from '../../../utils/host/Common.js';
import Config from '../../../utils/config/Config.js';
import { Networks, baseHeaders } from '../../../utils/Network/index.js';
import { Render } from '../../../utils/render/Render.js';
import UploadRecord from '../../../utils/media/UploadRecord.js';
import { downloadFile, downloadVideo, formatVideoLimitMessage, uploadFile } from '../../../utils/host/upload.js';
import { processImageUrl } from '../../../utils/media/image-helper.js';
import { sanitizeFilenameSegment } from '../../../utils/media/filename.js';
import { sendEventForward } from '../../../utils/host/event-forward.js';
import { withVideoWait, getVideoBudgetRemainingMs } from '../../../utils/parse/ParseScheduler.js';
import { resolveEffectiveRemoveCache } from '../../../utils/cache/media-scope.js';
import { buildAmagiRequestConfig } from '../../../utils/amagi/amagi-client.js';
import { runWithRiskChallengeHandler } from '../../../utils/amagi/soft-error.js';
import { getDouyinMusicUrl, getDouyinMusicUrlCandidates, pickReachableMusicUrl } from '../shared/music-url.js';
import { Emoji, mergeDouyinEmojiList, syncDouyinEmojiResourceOnce } from './emoji-res.js';
import { livePhotoBatchTimeoutMs, PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS, runMediaTasks } from '../../../utils/parse/media-tasks.js';
import { fromMilliseconds, reportMedia } from '../../../utils/statistics/media-metrics.js';
import { parseUnresolved } from '../../../utils/parse/parse-outcome.js';
import { burnDouyinDanmaku } from './danmaku.js';
import { BURN_UPLOAD_RESERVE_MS } from '../../../utils/media/ffmpeg-budget.js';
import { buildDouyinWorkImageMessages } from '../shared/work-images.js';
import { getUploadRecordEvent, hasDouyinContent, narrowApiResponse } from './content-guard.js';
import { douyinCommentLimit } from '../../common/comment-limit.js';
import { douyinComments } from './comments.js';
import { renderWorkImage } from './render.js';
import { isDouyinArticle, isDouyinVideo } from '../work-type.js';
import { buildDouyinPlayUrl, collectDouyinVideoCandidates, pickDouyinVideoSource } from '../shared/video-quality.js';
import { buildDouyinWorkShareUrl, toDouyinShortUrl } from '../shared/share-url.js';
import fs from 'fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { at, firstUrl } from '../../../utils/primitives/record.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
/** 各条支线的失败日志文案，键就是 `MediaTaskName`，漏一个会在类型检查时报出来 */
const MEDIA_TASK_LABELS = {
    poster: '作品信息海报/回复',
    video: '视频下载、弹幕烧录与发送',
    image: '图集/合辑/实况图与背景音乐发送',
    comment: '评论图渲染与发送',
    audio: '独立背景音乐发送'
};
const safeCommentFailure = (error) => {
    const message = error && typeof error === 'object' && 'message' in error ? error.message : error;
    const reason = typeof message === 'string' && message.split(/(?:\w+:\/\/|\/\/|[?&]|authorization|cookie|token|bearer|password|api[_-]?key|[\r\n])/i, 1)[0]?.trim();
    return reason || '未提供可公开的错误信息';
};
/**
 * 评论图页头「分辨率」，形如 `1080 x 1920`
 * @param playAddr - 选中那一路的 play_addr，每个档位宽高不同
 * @returns 宽高缺任意一边时返回 null，让模板整行不印
 */
const formatResolution = (playAddr) => {
    const { width, height } = playAddr ?? {};
    if (!width || !height)
        return null;
    return `${width} x ${height}`;
};
/**
 * 评论图页头「视频大小」：按候选顺序取第一个正的 data_size
 * @param addrs - 按优先级排好的 play_addr 候选，允许其中任意一项不存在
 * @returns MB 数字串（两位小数）；全缺给 '0.00'，模板 `{VideoSize}MB` 无守卫
 */
const formatVideoSize = (...addrs) => {
    for (const addr of addrs) {
        const size = Number(addr?.data_size);
        if (Number.isFinite(size) && size > 0)
            return (size / (1024 * 1024)).toFixed(2);
    }
    return '0.00';
};
const formatVideoStats = (statistics = {}) => [
    `\n点赞：${Common.count(statistics.digg_count)}`,
    `评论：${Common.count(statistics.comment_count)}`,
    `收藏：${Common.count(statistics.collect_count)}`,
    `分享：${Common.count(statistics.share_count)}`,
    statistics.recommend_count !== undefined ? `推荐：${Common.count(statistics.recommend_count)}` : ''
].filter(Boolean).join('\n');
const sendWorkForward = async (io, task, messages, legacyTitle, title, summary, prompt, signal, deadlineAt) => {
    const result = await sendEventForward(io.e, messages, legacyTitle, { title, preview: ['点击查看解析结果'], summary, prompt }, signal, deadlineAt);
    if (result.kind === 'failed')
        throw result.error;
    if (result.kind === 'confirmed')
        io.countOutput(task);
    if (result.kind === 'legacy')
        return await io.sendMedia(task, signal, result.message, deadlineAt);
};
/**
 * 取作品详情并算好各支线共用的判型、标题与记忆化表情表。
 * @param data - getid 的解析结果，这里只读 aweme_id
 * @param io - 判型标记要写回实例，所以整个 io 传进来
 * @returns 本次解析独占的可变上下文
 * @throws 作品详情缺失（作品被删或设为私密）时抛，由 parse() 的 try/catch 接住
 */
const createOneWorkContext = async (data, io) => {
    const VideoResponse = narrowApiResponse(await io.amagi.douyin.parseWork({
        aweme_id: data.aweme_id ?? ''
    }, buildAmagiRequestConfig()), '作品详情');
    if (VideoResponse.data.aweme_detail === null) {
        throw new Error('获取作品详情失败，可能是因为该作品已被删除或设置为私密。');
    }
    const VideoData = { data: { aweme_detail: VideoResponse.data.aweme_detail } };
    const isArticle = isDouyinArticle(VideoData.data.aweme_detail);
    const isVideo = isDouyinVideo(VideoData.data.aweme_detail);
    if (typeof io.flags.is_mp4 !== 'boolean')
        io.flags.is_mp4 = isVideo;
    let emojiListPromise;
    const getEmojiList = () => {
        emojiListPromise ??= (async () => {
            try {
                const emojiData = narrowApiResponse(
                // 失败就降级纯文字，不值得发码等 110 秒、占验证单飞位
                await runWithRiskChallengeHandler(undefined, () => io.amagi.douyin.fetchEmojiList({}, buildAmagiRequestConfig())), 'Emoji数据');
                const fromApi = Emoji(emojiData.data).filter((item) => typeof item.url === 'string' && item.url.length > 0);
                // 接口缺限时表情，并进本地资源包（emojiRes.ts）；同步刻意不 await，评论渲染不等这次网络往返
                syncDouyinEmojiResourceOnce().catch(() => { });
                return mergeDouyinEmojiList(fromApi);
            }
            catch (error) {
                kkkLogger.warn('[抖音] 获取表情列表失败，降级为纯文字', error);
                return [];
            }
        })();
        return emojiListPromise;
    };
    io.flags.is_slides = VideoData.data.aweme_detail.is_slides === true;
    // 统计用的内容形态，与下面渲染 `Type` 用的是同一套判定，保证统计口径和用户看到的一致
    io.flags.workType = isArticle ? 'article' : isVideo ? 'video' : io.flags.is_slides ? 'collection' : 'gallery';
    return {
        VideoData,
        isArticle,
        isVideo,
        g_title: isVideo
            ? sanitizeFilenameSegment(VideoData.data.aweme_detail.preview_title, 80, '抖音视频')
            : isArticle
                ? undefined
                : sanitizeFilenameSegment(VideoData.data.aweme_detail.preview_title, 50, '抖音图集'),
        imagenum: (VideoData.data.aweme_detail.images ?? []).length,
        getEmojiList,
        g_video_url: '',
        g_video_candidates: [],
        selectedVideo: undefined,
        isByteVc1: false,
        FPS: undefined,
        mp4size: '',
        video: null,
        cover: '',
        videoSent: false
    };
};
/**
 * 图集 / 合辑 / 实况图支线；文章没有 images，整段不适用
 * @param ctx - 本次解析的可变上下文
 * @param io - 发送与判型标记
 * @returns 视频、文章或关掉开关时返回 undefined
 */
const buildWorkImagesTask = (ctx, io) => {
    if (ctx.isVideo || ctx.isArticle || !hasDouyinContent('image'))
        return undefined;
    const { VideoData } = ctx;
    const { images } = VideoData.data.aweme_detail;
    const hasLiveImage = !io.flags.is_slides && !!images?.some(item => (item.clip_type ?? 2) !== 2);
    return {
        handlesMusic: images !== null && (io.flags.is_slides || hasLiveImage),
        prepare: async (signal) => {
            // 非视频且非文章时 g_title 必为字符串，`??` 只为收窄类型
            const title = ctx.g_title ?? '抖音图集';
            const imageHeaders = {
                Referer: 'https://www.douyin.com/',
                Cookie: Config.cookies.douyin || ''
            };
            const batchHeaders = {
                ...io.headers,
                Referer: 'https://www.douyin.com/',
                Cookie: ''
            };
            const mergeMode = Config.douyin.liveImageMergeMode || 'independent';
            switch (true) {
                // 图集
                case io.flags.is_slides === false && images !== null: {
                    // 构建中途抛错时返回值拿不到，已落盘的文件只能从这个 sink 里清
                    const tempFiles = [];
                    let transferred = false;
                    const dispose = async () => {
                        for (const item of tempFiles)
                            await Common.removeFile(item.filepath, true);
                    };
                    try {
                        const built = await buildDouyinWorkImageMessages(images || [], {
                            // 静态图优先 url_list[2]、实况图失败后的回退只认 [0]，两条下标顺序不能合并掉；无实况图那条路更短一档（只到 [1]），也不能并进来
                            staticRule: {
                                urlOrder: hasLiveImage ? [2, 1, 0] : [2, 1],
                                skipWhenMissing: false,
                                title
                            },
                            liveFallbackRule: { urlOrder: [0], skipWhenMissing: true, title },
                            headers: batchHeaders,
                            imageHeaders,
                            mergeMode,
                            signal,
                            itemTimeoutMs: { download: 120000, compose: 300000 },
                            imageContext: {
                                signal,
                                onTempFile: filepath => {
                                    if (resolveEffectiveRemoveCache())
                                        tempFiles.push({ filepath, totalBytes: 0 });
                                }
                            },
                            // 无实况图时压根不下 BGM：那条路没有实况图要配乐
                            bgmMusic: hasLiveImage ? VideoData.data.aweme_detail.music : undefined,
                            onStaticImage: !hasLiveImage && resolveEffectiveRemoveCache() === false
                                ? async (url, index) => {
                                    // 缓存是顺手的事：一张没存下就抛出去，会让整套已处理好的图集一张都不发
                                    try {
                                        await Common.mkdir(join(Common.tempDri.images, title));
                                        signal.throwIfAborted();
                                        const path = join(Common.tempDri.images, title, `${index + 1}.png`);
                                        const data = await new Networks({ url, type: 'arraybuffer', signal }).getData();
                                        signal.throwIfAborted();
                                        await fs.promises.writeFile(path, data);
                                    }
                                    catch (error) {
                                        signal.throwIfAborted();
                                        kkkLogger.error(`[抖音] 图集「${title}」第 ${index + 1} 张缓存失败`, error);
                                    }
                                }
                                : undefined,
                            tempFileSink: tempFiles
                        });
                        // 超时后守卫已判失败，晚到的半截结果不再补发
                        signal.throwIfAborted();
                        if (built.messages.at(-1) === false)
                            built.messages.pop();
                        transferred = true;
                        return {
                            dispose,
                            send: async (sendSignal, deadlineAt) => {
                                if (sendSignal.aborted || Date.now() >= deadlineAt)
                                    return;
                                if (hasLiveImage) {
                                    if (built.messages.length > 0) {
                                        await sendWorkForward(io, 'image', built.messages, '图集内容', '图集内容', `查看${built.messages.length}张图片/视频消息`, '抖音图集解析结果', sendSignal, deadlineAt);
                                    }
                                    if (!sendSignal.aborted && Date.now() < deadlineAt)
                                        io.flags.hasProcessedLiveImage = true;
                                }
                                else if (built.messages.length === 1) {
                                    await io.sendMedia('image', sendSignal, built.messages[0], deadlineAt);
                                }
                                else if (built.messages.length > 1) {
                                    await sendWorkForward(io, 'image', built.messages, '解析完的图集图片', '图片合集', `查看${built.messages.length}张图片消息`, '抖音图集解析结果', sendSignal, deadlineAt);
                                }
                            }
                        };
                    }
                    finally {
                        if (!transferred)
                            await dispose();
                    }
                }
                // 合辑
                case VideoData.data.aweme_detail.is_slides === true && images !== null: {
                    const images1 = images || [];
                    if (!images1.length) {
                        kkkLogger.debug('未获取到合辑的图片数据');
                    }
                    const tempFiles = [];
                    let transferred = false;
                    const dispose = async () => {
                        for (const item of tempFiles)
                            await Common.removeFile(item.filepath, true);
                    };
                    try {
                        const built = await buildDouyinWorkImageMessages(images1, {
                            staticRule: {
                                urlOrder: [0],
                                skipWhenMissing: true,
                                title: VideoData.data.aweme_detail.preview_title || '抖音图集'
                            },
                            liveFallbackRule: { urlOrder: [0], skipWhenMissing: true, title },
                            headers: batchHeaders,
                            imageHeaders,
                            mergeMode,
                            signal,
                            itemTimeoutMs: { download: 120000, compose: 300000 },
                            imageContext: {
                                signal,
                                onTempFile: filepath => {
                                    if (resolveEffectiveRemoveCache())
                                        tempFiles.push({ filepath, totalBytes: 0 });
                                }
                            },
                            bgmMusic: VideoData.data.aweme_detail.music,
                            tempFileSink: tempFiles
                        });
                        signal.throwIfAborted();
                        if (built.messages.at(-1) === false)
                            built.messages.pop();
                        transferred = true;
                        return {
                            dispose,
                            send: async (sendSignal, deadlineAt) => {
                                // 只接发送的错：构建失败要冒泡给 runMediaTasks 记成这条支线失败
                                try {
                                    if (sendSignal.aborted || Date.now() >= deadlineAt)
                                        return;
                                    // 全部下载失败时 images 为空，照发就是一条点不开的空转发
                                    if (built.messages.length === 0) {
                                        kkkLogger.warn(`抖音合辑解析未生成可发送内容，aweme_id=${VideoData.data.aweme_detail.aweme_id}`);
                                    }
                                    else {
                                        // 漏 await 会让 reject 变成 unhandledRejection，绕过 runMediaTasks
                                        await sendWorkForward(io, 'image', built.messages, '合辑内容', '合辑内容', `查看${built.messages.length}张图片/视频消息`, '抖音合辑解析结果', sendSignal, deadlineAt);
                                    }
                                }
                                catch (error) {
                                    kkkLogger.error(error);
                                }
                                if (!sendSignal.aborted && Date.now() < deadlineAt)
                                    io.flags.hasProcessedLiveImage = true;
                            }
                        };
                    }
                    finally {
                        if (!transferred)
                            await dispose();
                    }
                }
            }
            return { send: async () => { } };
        }
    };
};
/**
 * 文章也可单发背景音乐，不能用 `!isArticle` 限制语音。
 * 内部的判据同样不读 `is_mp4`：`modal_id=` 链接在 getid 里被硬编码成
 * `is_mp4: true`（getid.ts:105），图集走这条链时 BGM 会静默不发。
 * @param ctx - 本次解析的可变上下文
 * @param io - 发送与判型标记
 * @returns 视频、关掉开关或没有 music 时返回 undefined
 */
const buildWorkBgmTask = (ctx, io) => !ctx.isVideo && hasDouyinContent('music') && ctx.VideoData.data.aweme_detail.music
    ? {
        prepareTimeoutMs: livePhotoBatchTimeoutMs(ctx.imagenum),
        prepare: async (signal) => {
            const music = ctx.VideoData.data.aweme_detail.music;
            // 文章没有 g_title（读取点退回 desc），缓存目录也跟着退回它
            const title = ctx.g_title ?? sanitizeFilenameSegment(ctx.VideoData.data.aweme_detail.desc, 50, '抖音作品');
            // 逐个探活取第一条可达的镜像，全都不可达时退回旧行为让下游照原样报错
            const musicCandidates = getDouyinMusicUrlCandidates(music);
            const music_url = (await pickReachableMusicUrl(musicCandidates, { signal })) ?? getDouyinMusicUrl(music);
            signal.throwIfAborted();
            if (music_url === undefined)
                return { send: async () => { } };
            if (resolveEffectiveRemoveCache() === false) {
                try {
                    // 只有图集分支会顺手建这个目录，文章作品走不到它，直接写文件是 ENOENT
                    await Common.mkdir(join(Common.tempDri.images, title));
                    signal.throwIfAborted();
                    const path = join(Common.tempDri.images, title, 'BGM.mp3');
                    const data = await new Networks({ url: music_url, type: 'arraybuffer', signal }).getData();
                    signal.throwIfAborted();
                    await fs.promises.writeFile(path, data);
                }
                catch (error) {
                    signal.throwIfAborted();
                    kkkLogger.error(error);
                }
            }
            signal.throwIfAborted();
            const record = music_url
                ? await UploadRecord(getUploadRecordEvent(io.e), music_url, 0, !Config.douyin.sendHDrecord, undefined, signal)
                : undefined;
            signal.throwIfAborted();
            return {
                send: async (sendSignal, deadlineAt) => {
                    await io.sendMedia('audio', sendSignal, record, deadlineAt);
                }
            };
        }
    }
    : undefined;
/**
 * 图集与独立语音各自准备和发送；是否内嵌配乐由原图类型决定，不能等转码或发送结果。
 * @param ctx - 本次解析的可变上下文
 * @param io - 发送与判型标记
 * @param io.flags - 已处理配乐的标记，决定是否建立独立语音任务
 * @returns 图片与独立语音的可选阶段任务
 */
const buildWorkImageBranchTask = (ctx, io) => {
    const imagesTask = buildWorkImagesTask(ctx, io);
    const sendWorkBgm = !imagesTask?.handlesMusic && !io.flags.hasProcessedLiveImage ? buildWorkBgmTask(ctx, io) : undefined;
    return {
        image: imagesTask && {
            prepareTimeoutMs: livePhotoBatchTimeoutMs(ctx.imagenum),
            prepare: imagesTask.prepare
        },
        audio: sendWorkBgm
    };
};
/**
 * 视频源挑选留在 fan-out 之前（海报、视频、评论支线都读它的产物）；兜住它的异常，只让视频支线缺地址，封面与评论照发
 * @param ctx - 挑选产物写回这里
 * @returns 无返回值，失败只记日志
 */
const pickWorkVideoSource = (ctx) => {
    try {
        if (ctx.isVideo) {
            const video = ctx.VideoData.data.aweme_detail.video;
            ctx.video = video;
            // bit_rate 整条可能不下发，统一收成本地数组再用
            const bitRates = video.bit_rate ?? [];
            // 契约 VideoFPS 是 number，模板 {VideoFPS}Hz 无守卫，拿不到给 undefined
            ctx.FPS = Number(at(bitRates)?.FPS) || undefined;
            // 空列表时 douyinProcessVideos 会抛；这里还能退回顶层 play_addr_h264，所以不进自动画质分支
            const source = pickDouyinVideoSource(video, {
                autoResolution: Config.douyin.autoResolution,
                skipAutoWhenEmptyBitRate: true,
                videoQuality: Config.douyin.videoQuality,
                maxAutoVideoSize: Config.douyin.maxAutoVideoSize,
                filelimit: Config.upload.filelimit || 100,
                describeSources: (bitRateCount) => `开始排除不符合条件的视频分辨率；\n
              共拥有${logger.yellow(bitRateCount)}个视频源\n
              视频ID：${logger.green(ctx.VideoData.data.aweme_detail.aweme_id)}\n
              分享链接：${logger.green(ctx.VideoData.data.aweme_detail.share_url)}
              `,
                fallbackOrder: ['h264']
            });
            ctx.g_video_url = source.url;
            ctx.isByteVc1 = source.isByteVc1;
            if (source.selected) {
                // 回写 bit_rate 只留选中那一路，下游（卡片分辨率、体积）不会再读回接口给的第一条
                video.bit_rate = [source.selected];
                ctx.selectedVideo = source.selected;
            }
            ctx.g_video_candidates = collectDouyinVideoCandidates(source.playAddr);
            ctx.cover = firstUrl(video.animated_cover) || firstUrl(video.dynamic_cover) || firstUrl(video.cover_original_scale) || firstUrl(video.cover) || firstUrl(video.origin_cover);
            // 体积优先取选中那一路，其次真正下载的 h264，最后才是接口第一条，卡片上印的才是发出去的那条
            ctx.mp4size = formatVideoSize(ctx.selectedVideo?.play_addr, video.play_addr_h264, at(bitRates)?.play_addr);
            // 打真正要下载的那条地址，不是顶层 play_addr 拼的 snssdk 串
            kkkLogger.info('视频地址', ctx.g_video_url);
        }
    }
    catch (error) {
        kkkLogger.error('[抖音] 视频源挑选失败，本次只发封面与评论', error);
    }
};
/**
 * 详情图与评论图二维码的短链，同一次解析只签发一次（上游两处各调一次，本仓合并）。
 * 只能在 pickWorkVideoSource 之后调：视频分支读的是它写好的 selectedVideo。
 * @param ctx - 本次解析的可变上下文，签发结果挂在它上面随它释放
 * @returns 短链；签发失败时是原链接
 */
const workShortUrl = (ctx) => {
    const aweme = ctx.VideoData.data.aweme_detail;
    // 非视频与推送侧共用一套边界：'web' 只让 buildDouyinWorkShareUrl 跳过直链那支，判不出类型的作品落到作品页而不是 /note/
    ctx.shareUrl ??= toDouyinShortUrl(ctx.isVideo
        ? buildDouyinPlayUrl(ctx.selectedVideo?.play_addr ?? aweme.video.play_addr) ||
            `https://www.douyin.com/video/${aweme.aweme_id}`
        : buildDouyinWorkShareUrl(aweme, aweme.aweme_id, 'web'));
    return ctx.shareUrl;
};
/**
 * 不看作品类型，只看开关：renderWorkImage 是图集/文章信息图的唯一入口，加 isVideo 守卫会让它们没封面
 * @param ctx - 本次解析的可变上下文
 * @param io - 发送与判型标记
 * @returns 关掉开关时返回 undefined
 */
const buildVideoInfoTask = (ctx, io) => hasDouyinContent('video', 'info')
    ? {
        prepareTimeoutMs: 60000,
        prepare: async (signal) => {
            const tempFiles = [];
            let transferred = false;
            const dispose = async () => {
                for (const filepath of tempFiles)
                    await Common.removeFile(filepath, true);
            };
            try {
                const aweme = ctx.VideoData.data.aweme_detail;
                const statistics = aweme.statistics || {};
                const displayContent = Config.douyin.displayContent || ['cover', 'title', 'author', 'stats'];
                if (Config.douyin.videoInfoMode === 'text') {
                    // `cover` 只在视频分支赋值，图集/合辑/文章各自取封面
                    const coverImageUrl = ctx.isArticle
                        ? firstUrl(aweme.video?.origin_cover)
                        : ctx.isVideo
                            ? ctx.cover
                            : firstUrl(at(aweme.images));
                    const processedCover = await processImageUrl(coverImageUrl, aweme.desc || ctx.g_title || '抖音作品封面', 0, {
                        Referer: 'https://www.douyin.com/',
                        Cookie: Config.cookies.douyin || ''
                    }, {
                        signal,
                        onTempFile: filepath => {
                            if (resolveEffectiveRemoveCache())
                                tempFiles.push(filepath);
                        }
                    });
                    signal.throwIfAborted();
                    const contentMap = {
                        cover: segment.image(processedCover),
                        title: `\n标题：${aweme.desc || ctx.g_title}\n`,
                        author: `\n作者：${aweme.author?.nickname || '无法获取'}\n`,
                        stats: formatVideoStats(statistics)
                    };
                    const replyContent = [];
                    for (const item of Object.keys(contentMap)) {
                        if (displayContent.includes(item) && contentMap[item])
                            replyContent.push(contentMap[item]);
                    }
                    transferred = true;
                    return {
                        dispose,
                        send: async (sendSignal, deadlineAt) => {
                            if (replyContent.length)
                                await io.sendMedia('poster', sendSignal, replyContent, deadlineAt);
                        }
                    };
                }
                else {
                    let userProfile;
                    try {
                        // 失败就画缺粉丝数的信息图，不值得发码等 110 秒、占验证单飞位
                        const userProfileData = narrowApiResponse(await runWithRiskChallengeHandler(undefined, () => io.amagi.douyin.fetchUserProfile({
                            sec_uid: aweme.author.sec_uid ?? ''
                        }, buildAmagiRequestConfig())), '用户主页数据');
                        userProfile = userProfileData.data.user;
                    }
                    catch (error) {
                        kkkLogger.warn('[抖音] 获取作者主页信息失败，继续渲染视频信息图', error);
                    }
                    signal.throwIfAborted();
                    const shareLink = await workShortUrl(ctx);
                    signal.throwIfAborted();
                    const workInfoImg = await renderWorkImage({
                        // 按模板契约把 .data.user 包回 user_info 的整条响应形状，render.ts 才读得到高清头像和粉丝数
                        Detail_Data: userProfile ? { ...aweme, user_info: { data: { user: userProfile } } } : aweme,
                        create_time: aweme.create_time,
                        // 页脚二维码：视频从选中那一路的 play_addr 拼（顶层默认档 + ratio=1080p 会让扫码拿到另一条流）；非视频用规范短链
                        shareLink,
                        dynamicTypeLabel: ctx.isArticle ? '文章作品' : ctx.isVideo ? '视频作品' : io.flags.is_slides ? '合辑作品' : '图文作品',
                        // 关了 autoResolution 时没有「选中」这回事，selectedVideo 留 undefined，卡片就不印清晰度
                        videoSource: ctx.selectedVideo
                    });
                    signal.throwIfAborted();
                    transferred = true;
                    return {
                        dispose,
                        send: async (sendSignal, deadlineAt) => {
                            if (workInfoImg.length)
                                await io.sendMedia('poster', sendSignal, workInfoImg, deadlineAt);
                        }
                    };
                }
            }
            finally {
                if (!transferred)
                    await dispose();
            }
        }
    }
    : undefined;
/**
 * 视频支线：按需烧弹幕，烧不成退回原视频。
 * @param data - getid 的解析结果，取 aweme_id 做取数与断点续传的 resource 键
 * @param ctx - 本次解析的可变上下文，`videoSent` 写回这里
 * @param io - 发送与判型标记
 * @returns 非视频、没挑到地址或关掉开关时返回 undefined；闭包收守卫的 signal，超时后下载中止、不再上传
 */
const buildVideoTask = (data, ctx, io) => 
// g_video_url 空只有一种来路：上面那层 try/catch 兜住了视频源挑选失败。没地址可下就别启动这条支线，让封面和评论安静发完
ctx.isVideo && Boolean(ctx.g_video_url) && hasDouyinContent('video', 'video')
    ? async (signal) => {
        // 独立调用没有视频预算上下文时，仍保留原来的处理截止。
        const burnDeadlineMs = Date.now() + PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS - BURN_UPLOAD_RESERVE_MS;
        // 媒体度量只记一次，原视频与烧弹幕发的是同一条；video.duration 是毫秒
        reportMedia({ kind: 'video', durationMs: fromMilliseconds(ctx.video?.duration) });
        let danmakuList = [];
        // 原视频与烧弹幕下的是同一条，共用一次读取：测速结果按主机名缓存，先走哪条都只付一次开销
        const probeCdn = Config.douyin.douyinCdnProbe === true;
        const getTranscodeDeadlineMs = () => {
            const remainingMs = getVideoBudgetRemainingMs();
            return remainingMs === undefined ? undefined : Date.now() + remainingMs;
        };
        const sendOriginalVideo = async () => {
            ctx.videoSent = await downloadVideo(io.e, {
                video_url: ctx.g_video_url,
                title: {
                    timestampTitle: `tmp_${Date.now()}.mp4`,
                    originTitle: `${ctx.g_title}.mp4`
                },
                headers: {
                    ...baseHeaders,
                    Referer: ctx.g_video_url,
                    Cookie: ''
                },
                candidates: ctx.g_video_candidates,
                resource: `douyin:${data.aweme_id}:video`,
                probeCdn,
                signal
            }, {
                message_id: io.e.message_id === undefined ? undefined : String(io.e.message_id),
                ...(ctx.isByteVc1 ? { forceH264: true, deadlineMs: getTranscodeDeadlineMs(), signal } : {})
            });
        };
        if (io.flags.forceBurnDanmaku || Config.douyin.burnDanmaku) {
            try {
                // 失败就发原视频；等 110 秒还会吃掉视频支线 180 秒预算里下载与烧录的时间
                const danmakuData = narrowApiResponse(await runWithRiskChallengeHandler(undefined, () => io.amagi.douyin.fetchDanmakuList({
                    aweme_id: data.aweme_id ?? '',
                    duration: ctx.video?.duration || 0
                }, buildAmagiRequestConfig())), '弹幕数据');
                danmakuList = danmakuData?.data?.danmaku_list || danmakuData?.danmaku_list || [];
                kkkLogger.debug(`[抖音] 获取到 ${danmakuList.length} 条弹幕`);
            }
            catch (error) {
                kkkLogger.warn('[抖音] 获取弹幕失败，将发送原视频', error);
            }
        }
        if ((io.flags.forceBurnDanmaku || Config.douyin.burnDanmaku) && danmakuList.length > 0) {
            let downloadedVideoPath;
            let resultPath;
            let handedOff = false;
            let overLimitReplied = false;
            // 走 e.reply 不走 io.send：send 会把这条状态提示算成业务输出，上传失败时解析也被判成功
            const onBudgetStop = async (reason) => {
                if (!io.flags.forceBurnDanmaku)
                    return;
                try {
                    await io.e.reply(reason === 'killed' ? '弹幕烧录超时，改发原视频' : '预计来不及烧完弹幕，改发原视频');
                }
                catch (error) {
                    // 这里抛出会被 danmaku.ts 那条链记成「抖音弹幕烧录失败」，排查时指向 ffmpeg
                    kkkLogger.warn('[抖音] 弹幕烧录提示发送失败', error);
                }
            };
            try {
                const videoFile = await withVideoWait(() => downloadFile(ctx.g_video_url, {
                    title: `Douyin_V_tmp_${Date.now()}_${randomUUID()}.mp4`,
                    headers: {
                        ...baseHeaders,
                        Referer: 'https://www.douyin.com'
                    },
                    candidates: ctx.g_video_candidates,
                    resource: `douyin:${data.aweme_id}:video`,
                    probeCdn,
                    signal
                }));
                downloadedVideoPath = videoFile.filepath;
                if (downloadedVideoPath) {
                    resultPath = join(Common.tempDri.video, `Douyin_Danmaku_${Date.now()}_${randomUUID()}.mp4`);
                    const emojiList = await ctx.getEmojiList();
                    const remainingMs = getVideoBudgetRemainingMs();
                    const burnSucceeded = await burnDouyinDanmaku(downloadedVideoPath, danmakuList, resultPath, {
                        danmakuArea: Config.douyin.danmakuArea,
                        verticalMode: Config.douyin.verticalMode,
                        videoCodec: ctx.isByteVc1 ? 'h264' : Config.douyin.videoCodec,
                        audioCodec: ctx.isByteVc1 ? 'aac-lc' : 'copy',
                        danmakuFontSize: Config.douyin.danmakuFontSize,
                        danmakuOpacity: Config.douyin.danmakuOpacity,
                        emojiList,
                        deadlineMs: remainingMs === undefined ? burnDeadlineMs : Date.now() + remainingMs - BURN_UPLOAD_RESERVE_MS,
                        signal,
                        onBudgetStop
                    });
                    // 超时后守卫已判失败，烧好的结果不再上传；落到下面和「烧录失败」同一条清理
                    if (burnSucceeded && !signal.aborted) {
                        const size = await Common.getVideoFileSize(resultPath);
                        ctx.videoSent = await uploadFile(io.e, { filepath: resultPath, totalBytes: size, originTitle: ctx.g_title }, '');
                        return;
                    }
                    // 被截止线 kill 时外部 signal 未 abort，同样落到这里：本地已有原片，不再重下一遍
                    if (!burnSucceeded && !signal.aborted) {
                        const size = await Common.getVideoFileSize(downloadedVideoPath);
                        // 取整口径照 downloadVideo（upload.ts:328-329），否则 (limit, limit+1) MB 之间两边判得不一样
                        const sizeForLimit = parseInt(size.toFixed(2));
                        const filelimit = Config.upload.filelimit;
                        if (Config.upload.usefilelimit && filelimit && sizeForLimit > filelimit) {
                            // 体积已经量出来了，就地回超限并结束：回落 sendOriginalVideo() 会再下一遍，探不到体积时 uploadFile 还会把超限文件发出去
                            overLimitReplied = true;
                            await io.e.reply(formatVideoLimitMessage(ctx.g_title, size.toFixed(2), filelimit));
                        }
                        else {
                            // 删除交给 uploadFile 的 finally，与 downloadVideo → uploadFile 同一种归属
                            handedOff = true;
                            ctx.videoSent = await uploadFile(io.e, { filepath: downloadedVideoPath, totalBytes: size, originTitle: ctx.g_title }, '', ctx.isByteVc1 ? { forceH264: true, deadlineMs: getTranscodeDeadlineMs(), signal } : undefined);
                            return;
                        }
                    }
                }
            }
            catch (error) {
                // 被取消时守卫已记过一条失败，这句「将发送原视频」也不再成立
                if (!signal.aborted)
                    kkkLogger.warn('[抖音] 弹幕视频处理失败，将发送原视频', error);
            }
            finally {
                if (downloadedVideoPath && !handedOff)
                    await Common.removeFile(downloadedVideoPath, true);
            }
            if (resultPath)
                await Common.removeFile(resultPath, true);
            if (signal.aborted)
                return;
            // 收尾走完才回，超限时两个临时文件一样要删干净
            if (overLimitReplied)
                return;
            await sendOriginalVideo();
        }
        else {
            await sendOriginalVideo();
        }
    }
    : undefined;
/**
 * 评论图支线自己取数、渲染、发送，与海报/视频并发，谁先好谁先发
 * @param data - getid 的解析结果，只读 aweme_id
 * @param ctx - 本次解析的可变上下文
 * @param io - 发送与判型标记
 * @param progress - 记录评论支线失败时的阶段和用时
 * @returns 关掉开关、或评论条数不大于 0 时返回 undefined
 */
const buildCommentTask = (data, ctx, io, progress) => {
    // 闸门与取数共用这一次读取；0 必须在这里挡掉，端点的 `int().min(1)` 会把它打成 PARAM_INVALID
    const commentLimit = douyinCommentLimit();
    return hasDouyinContent('comment', 'comment') && commentLimit > 0
        ? async (signal, deadlineAt) => {
            // 取数留在闭包里：评论接口挂掉只记一条支线错误，视频照发；排在表情表之前省掉一次没用的请求
            const startedAt = Date.now();
            let stage = '取数';
            const detail = (stage, error) => `阶段：${stage}，耗时${Date.now() - startedAt}ms，原因：${safeCommentFailure(error)}`;
            // 普通回复返回失败回执，直连转发则把同一形状的回执作为异常抛出。
            const receiptFailure = (receipt) => {
                if (receipt === false)
                    return '宿主返回 false';
                if (receipt && typeof receipt === 'object' && 'error' in receipt && Array.isArray(receipt.error) && receipt.error.length) {
                    return receipt.error[0] ?? '宿主返回错误回执';
                }
                return undefined;
            };
            const logReceipt = (action, stage, receipt) => {
                const failure = receiptFailure(receipt);
                if (failure !== undefined)
                    kkkLogger.error(`[抖音] ${action}失败`, detail(stage, failure));
            };
            let commentsResult;
            try {
                const CommentsData = narrowApiResponse(await io.amagi.douyin.fetchWorkComments({
                    aweme_id: data.aweme_id ?? '',
                    // 面板写的是新键 numcomment，helper 统一「新键优先、旧键 numcomments 兜底」
                    number: commentLimit
                }, buildAmagiRequestConfig()), '评论数据');
                if (signal.aborted)
                    return;
                stage = '表情取数';
                const list = await ctx.getEmojiList();
                stage = '评论整理';
                commentsResult = await douyinComments(CommentsData, list);
                if (signal.aborted)
                    return;
                if (!commentsResult.CommentsData.length) {
                    stage = '空评论提示发送';
                    logReceipt('评论图渲染与发送任务', stage, await io.sendMedia('comment', signal, '这个作品没有评论 ~'));
                    return;
                }
            }
            catch (error) {
                progress.detail = detail(stage, error);
                throw error;
            }
            const aweme = ctx.VideoData.data.aweme_detail;
            let posterStage = '短链取数';
            const sendPoster = async () => {
                // 「大家都在搜」：只取评论区顶部那一组，其余场景（搜索页等）不是这张图要的
                const suggest = [];
                for (const item of aweme.suggest_words?.suggest_words ?? []) {
                    if (item.scene !== 'comment_top_rec')
                        continue;
                    for (const word of item.words ?? []) {
                        if (word.word)
                            suggest.push(word.word);
                    }
                }
                const shareUrl = await workShortUrl(ctx);
                if (signal.aborted)
                    return;
                posterStage = '渲染';
                const img = await Render('douyin/comment', {
                    Type: ctx.isArticle ? '文章' : ctx.isVideo ? '视频' : io.flags.is_slides ? '合辑' : '图集',
                    // 扁平数组，不是 { jsonArray } 包装：模板里 CommentsData.length / .map 直接读这个字段
                    CommentsData: commentsResult.CommentsData,
                    CommentLength: Config.douyin.realCommentCount
                        ? aweme.statistics.comment_count ?? 0
                        : commentsResult.CommentsData.length,
                    // 判型不能用 is_mp4：`modal_id=` 链接在 getid 里被硬编码成 true，图集照它去读 video.play_addr 会抛
                    share_url: shareUrl,
                    VideoSize: ctx.mp4size,
                    VideoFPS: ctx.FPS,
                    ImageLength: ctx.imagenum,
                    Region: aweme.region ?? '',
                    suggestWrod: suggest,
                    // 宽高取选中那一路；契约 `string | null`，缺一边给 null 而不是印「undefined x undefined」
                    Resolution: ctx.isVideo ? formatResolution(ctx.selectedVideo?.play_addr ?? at(ctx.video?.bit_rate)?.play_addr) : null,
                    maxDepth: Config.douyin.subCommentDepth ?? 6,
                    Author: aweme.author.nickname ?? '',
                    AuthorAvatar: firstUrl(aweme.author.avatar_thumb),
                    // 必填：VideoInfoHeader 直接解 props.Statistics.digg_count，缺了 SSR 当场抛
                    Statistics: {
                        digg_count: aweme.statistics.digg_count ?? 0,
                        comment_count: aweme.statistics.comment_count ?? 0,
                        share_count: aweme.statistics.share_count ?? 0,
                        collect_count: aweme.statistics.collect_count ?? 0
                    },
                    CreateTime: aweme.create_time
                });
                posterStage = '发送';
                logReceipt('评论海报', posterStage, await io.sendMedia('comment', signal, img));
            };
            const errors = [];
            const recordFailure = (action, stage, error) => {
                errors.push(error);
                const reason = detail(stage, receiptFailure(error) ?? error);
                progress.detail = progress.detail ? progress.detail + '；' + reason : reason;
                kkkLogger.error(`[抖音] ${action}失败`, reason);
            };
            const actions = [sendPoster().catch(error => recordFailure('评论海报', posterStage, error))];
            if (Config.douyin.commentImageCollection && commentsResult.image_url.length > 0) {
                let collectionStage = '素材处理';
                const sendCollection = async () => {
                    const imageMessages = await Promise.all(commentsResult.image_url.map(async (url, index) => segment.image(await processImageUrl(url, aweme.desc || ctx.g_title || '抖音评论图片', index, {
                        ...io.headers,
                        Referer: 'https://www.douyin.com/'
                    }))));
                    if (signal.aborted)
                        return;
                    collectionStage = '转发构造与发送';
                    const receipt = await sendWorkForward(io, 'comment', imageMessages, '评论图片收集', '评论图片收集', `查看${imageMessages.length}张图片`, '抖音评论解析结果', signal, deadlineAt);
                    logReceipt('评论图片收集', '转发发送', receipt);
                };
                actions.push(sendCollection().catch(error => recordFailure('评论图片收集', collectionStage, error)));
            }
            await Promise.all(actions);
            if (!io.confirmed.comment && errors.length) {
                if (errors.length === 1)
                    throw errors[0];
                throw new AggregateError(errors, '评论海报与图片收集均失败');
            }
        }
        : undefined;
};
/**
 * 单作品支线：取数、挑视频源、各支线 fan-out、收口对账。
 * @param data - getid 的解析结果
 * @param io - 发送、计数与收口用的宿主能力
 * @returns 与 parse() 其余支线同形状的解析结果
 * @throws 作品详情缺失时由 createOneWorkContext 抛出，交给 parse() 的 try/catch
 */
export const runDouyinOneWork = async (data, io) => {
    const ctx = await createOneWorkContext(data, io);
    const sendWorkImageBranch = buildWorkImageBranchTask(ctx, io);
    pickWorkVideoSource(ctx);
    const sendVideoInfo = buildVideoInfoTask(ctx, io);
    const sendVideo = buildVideoTask(data, ctx, io);
    const commentProgress = { detail: '' };
    const sendComment = buildCommentTask(data, ctx, io, commentProgress);
    const mediaResult = await runMediaTasks({
        poster: sendVideoInfo,
        video: sendVideo,
        image: sendWorkImageBranch.image,
        comment: sendComment,
        audio: sendWorkImageBranch.audio
    }, {
        context: io.context,
        // 图文支线按图数放宽（下载 + ffmpeg 逐张转码，线性于图数）；视频支线 180s：三次低速判定后末次尝试约剩 95s，低于地板速的线路只够下「线速 × 95s」以内的文件，超预算会中止下载
        taskTimeoutMs: {
            image: livePhotoBatchTimeoutMs(ctx.imagenum),
            // 评论取数各自有网络超时，宿主发送耗时不计入整支预算。
            comment: Infinity,
            video: PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS
        },
        onTaskFailure: ({ task, error }) => {
            kkkLogger.error(`[抖音] ${MEDIA_TASK_LABELS[task]}任务失败`, task === 'comment' ? commentProgress.detail || safeCommentFailure(error) : error);
        }
    }).catch((error) => {
        if (Object.values(io.confirmed).some(Boolean) && error instanceof AggregateError && error.message === 'All enabled media tasks failed')
            return undefined;
        throw error;
    });
    // 视频支线不经 send()：downloadVideo / uploadFile 不抛只返回 false，fulfilled 不等于已发出
    if (ctx.videoSent)
        io.countOutput();
    // 图集与语音都没发出且其中一路抛错时，保留原组合支线的失败合同。
    if (io.readOutputCount() === 0 &&
        mediaResult?.failures.some(failure => failure.task === 'image' || failure.task === 'audio') &&
        mediaResult.succeeded.every(task => task === 'image' || task === 'audio')) {
        throw new AggregateError(mediaResult.failures.map(failure => failure.error), 'All enabled media tasks failed');
    }
    if (io.readOutputCount() === 0 && mediaResult?.succeeded.includes('video')) {
        return parseUnresolved(`抖音 one_work 视频支线返回 false，视频未发出（限制提示或上传错误已由 downloadVideo/uploadFile 自行回复或记日志），aweme_id=${data.aweme_id ?? ''}`);
    }
    return io.finish();
};
