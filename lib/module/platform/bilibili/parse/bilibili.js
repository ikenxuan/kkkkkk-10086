/* eslint-disable indent */
import { Base } from '../../../utils/host/Base.js';
import { Render } from '../../../utils/render/Render.js';
import Config from '../../../utils/config/Config.js';
import { Networks } from '../../../utils/Network/index.js';
import { mergeFile } from '../../../utils/media/ffmpeg.js';
import Common from '../../../utils/host/Common.js';
import { downloadFile, uploadFile, downloadVideo } from '../../../utils/host/upload.js';
import { processImageUrl } from '../../../utils/media/image-helper.js';
import { sanitizeFilenameSegment } from '../../../utils/media/filename.js';
import { wasMessageSent, getSentMessageIds } from '../../../utils/primitives/send-result.js';
import { withVideoWait, getVideoBudgetRemainingMs } from '../../../utils/parse/ParseScheduler.js';
import { resolveEffectiveRemoveCache } from '../../../utils/cache/media-scope.js';
import { buildAmagiRequestConfig, loadAmagiEnums } from '../../../utils/amagi/amagi-client.js';
import { burnDanmaku } from '../../common/danmaku.js';
import { buildEpisodeKeyboardRows, buildEpisodeSelectionText, createEpisodeSession, EPISODE_SELECTION_PAGE_SIZE, episodeSelectionOwner, episodeSelectionScope, notifyEpisodeSelectionTimeout, parseEpisodeNumber, resolveSelectionMode } from '../../common/episode-selection.js';
import { checkCk, genParams } from '../gen-params.js';
import { bilibiliComments } from './comments.js';
import { formatBilibiliVideoDescRichText, getHotBilibiliDanmaku } from '../shared/dynamic-text.js';
import { parseDynamicInfo } from './dynamic-parse.js';
import { parseLiveRoomDetail } from './live-parse.js';
import { hasBilibiliContent } from './content-guard.js';
import { bilibiliCommentLimit } from '../../common/comment-limit.js';
import { PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS, runMediaTasks } from '../../../utils/parse/media-tasks.js';
import { parseSucceeded, parseUnresolved } from '../../../utils/parse/parse-outcome.js';
import { isSoftFailure, softFetch, SOFT_ERROR_CODES } from '../../../utils/amagi/soft-error.js';
import { fromSeconds, reportMedia } from '../../../utils/statistics/media-metrics.js';
import fs from 'fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { at } from '../../../utils/primitives/record.js';
import { buildBangumiPayload } from './bangumi.js';
import { collectBilibiliStreamUrls, dedupeBilibiliVideoStreams, getBilibiliAcceptDescription, getBilibiliDash, getBilibiliDurl, getBilibiliPayload, getBilibiliStreamResolution, getBilibiliVideoStream, pickBilibiliStreamUrl, pickFirstBilibiliStreamUrl } from '../shared/stream.js';
import { formatVideoStats } from './text-stats.js';
import { bilibiliProcessVideos, getvideosize } from '../shared/video-quality.js';
import { resolveVideoPage } from './video-page.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
import { getErrorMessage } from '../../../utils/primitives/error-message.js';
import { BURN_UPLOAD_RESERVE_MS } from '../../../utils/media/ffmpeg-budget.js';
const { bilibiliApiUrls } = loadAmagiEnums();
/**
 * 链接解析出的类型 → 统计用的内容形态。
 * B站这边类型在构造时就定了（`data.type`），不像抖音要等作品详情回来才知道，
 * 所以直接查表，命中不了说明不是可解析的类型，留空让调用方跳过计数。
 */
const BILIBILI_WORK_TYPES = {
    one_video: 'video',
    bangumi_video_info: 'bangumi',
    dynamic_info: 'dynamic',
    live_room_detail: 'live'
};
export class Bilibili extends Base {
    type;
    STATUS;
    isVIP;
    Type;
    islogin;
    downloadfilename;
    forceBurnDanmaku;
    /** 本次解析的内容形态，供统计埋点读取 */
    workType;
    get botadapter() {
        // 测试和部分调用方会直接从原型创建轻量实例，此时构造器尚未设置 e。
        const adapter = this.e?.bot?.adapter;
        const adapterName = typeof adapter === 'string' ? adapter : adapter?.name;
        // Base 的类型承诺为 string，但本子类在无事件时返回 undefined；保留该运行时契约。
        return adapterName;
    }
    /**
     * @param e - 宿主消息事件
     * @param data - getid 解析出的资源 ID 数据
     * @param options - forceBurnDanmaku：本次强制烧弹幕
     */
    constructor(e, data = {}, options) {
        super(e);
        // 资源解析只会由带 reply 的消息事件触发；公开参数仍保持 BaseEvent 以兼容宿主事件类型。
        this.e = e;
        this.isVIP = false;
        this.Type = data?.type;
        this.workType = BILIBILI_WORK_TYPES[data?.type];
        this.islogin = data?.USER?.STATUS === 'isLogin';
        this.downloadfilename = '';
        this.forceBurnDanmaku = options?.forceBurnDanmaku ?? false;
        this.headers = this.headers || {};
        this.headers.Referer = 'https://www.bilibili.com/';
        this.headers.Cookie = Config.cookies.bilibili || '';
    }
    /** 打视频流 / 封面这类 CDN 资源用的头：地址自带签名，再带 Cookie 反而会被判风控；实例头里的 ck 只留给 playurl 这类 API */
    get mediaHeaders() {
        return { ...this.headers, Cookie: '' };
    }
    /**
     * @param iddata - getid 提取的资源 ID 数据
     * @returns 实际发出内容时 succeeded（番剧首解析的 value 是选集会话，交给 tools.ts 登记）；链接认得出来但没产出内容时 unresolved，由 runCoordinatedParse 翻成表情
     */
    async parse(iddata, context) {
        let sentContent = false;
        let businessBranchStarted = false;
        const originalReply = this.e.reply;
        const callReply = originalReply.bind(this.e);
        // 宿主 loader 发送抛错时 reply 返回 { error: [err] }，只有空消息才返回 false，判据交给 wasMessageSent
        this.e.reply = (async (...args) => {
            const result = await callReply(...args);
            if (businessBranchStarted && wasMessageSent(result))
                sentContent = true;
            return result;
        });
        try {
            context?.signal.throwIfAborted();
            if (this.Type === 'undefined')
                return parseUnresolved('无法识别的B站链接，getid 判为 type: undefined（原始链接见 [B站链接] 那条 warn）');
            !iddata?.Episode && (Config.app.parseTip || hasBilibiliContent('tip')) && await this.e.reply('检测到B站链接，开始解析');
            context?.signal.throwIfAborted();
            businessBranchStarted = true;
            switch (this.Type) {
                case 'one_video': {
                    const { outcome, sent } = await this.parseOneVideo(iddata, callReply, context);
                    if (sent)
                        sentContent = true;
                    if (outcome)
                        return outcome;
                    break;
                }
                case 'bangumi_video_info': {
                    const { outcome, sent, session } = await this.parseBangumiVideo(iddata, callReply, context);
                    if (sent)
                        sentContent = true;
                    if (outcome)
                        return outcome;
                    if (session)
                        return parseSucceeded(session);
                    break;
                }
                case 'dynamic_info': {
                    const outcome = await parseDynamicInfo(this, iddata, callReply, context);
                    if (outcome)
                        return outcome;
                    break;
                }
                case 'live_room_detail': {
                    const outcome = await parseLiveRoomDetail(this, iddata);
                    if (outcome)
                        return outcome;
                    break;
                }
                default:
                    return parseUnresolved(`未支持的B站资源类型 ${String(this.Type)}`);
            }
            return sentContent
                ? parseSucceeded()
                : parseUnresolved(`B站 ${String(this.Type)} 分支没有发送任何内容`);
        }
        catch (error) {
            // 技术异常原样上抛给 runCoordinatedParse 出错误卡；日志留在 try 内、传 error 保住堆栈
            kkkLogger.error(`[B站] ${this.Type} 解析失败`, error);
            throw error;
        }
        finally {
            this.e.reply = originalReply;
        }
    }
    /**
     * `one_video` 分支：视频信息、视频本体、评论图三路并发。
     *
     * 海报绕过自动记账壳，只有有效期内的回执才计成功；视频与评论沿用原发送路径。
     *
     * @param iddata - getid 提取的资源 ID 数据
     * @param callReply - `parse()` 包装前的原始 reply
     * @param context - 本次解析的取消信号与期限登记
     * @returns `outcome` 有值时调用点直接 return 它，`undefined` 时调用点继续走 `sentContent` 收口；`sent` 为真表示海报或视频确实发出去了
     */
    async parseOneVideo(iddata, callReply, context) {
        let sentContent = false;
        // getid 的匹配函数比提取正则宽松，能判成 one_video 却提不出 BV 号
        if (!iddata.bvid) {
            await this.e.reply('该视频链接缺少 BV 号，无法解析');
            return { outcome: parseUnresolved(`one_video 链接提不出 BV 号: ${JSON.stringify(iddata)}`), sent: sentContent };
        }
        // Amagi 以方法名分派固定响应；第三方边界在各调用点收窄到本文件读取的字段。
        const infoData = await this.amagi.bilibili.fetchVideoInfo({ bvid: iddata.bvid }, buildAmagiRequestConfig());
        context?.signal.throwIfAborted();
        const playUrlData = await this.amagi.bilibili.fetchVideoStreamUrl({
            avid: infoData.data.data.aid,
            cid: resolveVideoPage(infoData.data.data, iddata.p).cid
        }, buildAmagiRequestConfig());
        context?.signal.throwIfAborted();
        this.islogin = (await checkCk()).Status === 'isLogin';
        context?.signal.throwIfAborted();
        const { owner, pic, title, stat, desc } = infoData.data.data;
        const { name } = owner;
        const { coin, like, share, view, favorite, danmaku } = stat;
        this.downloadfilename = sanitizeFilenameSegment(title, 50, 'B站视频');
        const playUrlPayload = getBilibiliPayload(playUrlData);
        const playUrlStream = getBilibiliVideoStream(playUrlData);
        let videoSize = '';
        let correctList = { accept_description: [], videoList: [], selectedQuality: '未知' };
        let preparePlaybackPromise;
        const preparePlayback = () => {
            preparePlaybackPromise ||= (async () => {
                if (this.islogin && Config.bilibili.videopriority === false && playUrlPayload.dash?.video?.length) {
                    const simplify = dedupeBilibiliVideoStreams(playUrlPayload.dash.video);
                    playUrlPayload.dash.video = simplify;
                    // 无音轨稿件这里是空串，下游只算视频那一路的体积
                    const audioUrl = pickFirstBilibiliStreamUrl(playUrlPayload.dash.audio);
                    correctList = await bilibiliProcessVideos({
                        accept_description: playUrlPayload.accept_description || [],
                        bvid: infoData.data.data.bvid,
                        qn: Config.bilibili.videoQuality
                    }, simplify, audioUrl);
                    context?.signal.throwIfAborted();
                    playUrlPayload.dash.video = correctList.videoList;
                    playUrlPayload.accept_description = correctList.accept_description;
                    videoSize = await getvideosize(pickBilibiliStreamUrl(correctList.videoList[0]), audioUrl, infoData.data.data.bvid);
                    return;
                }
                videoSize = ((playUrlStream?.size || 0) / (1024 * 1024)).toFixed(2);
            })();
            return preparePlaybackPromise;
        };
        const sendVideoInfo = hasBilibiliContent('info', 'info') && (Config.bilibili?.displayContent || []).length > 0
            ? {
                prepareTimeoutMs: 60_000,
                prepare: async (signal) => {
                    let message;
                    if (Config.bilibili.videoInfoMode === 'image') {
                        const userProfileData = await this.amagi.bilibili.fetchUserCard({ host_mid: Number(owner.mid) }, buildAmagiRequestConfig());
                        signal.throwIfAborted();
                        let hotDanmaku = [];
                        if (Config.bilibili.showDanmakuInVideoInfo) {
                            const { cid: danmakuCid, duration: danmakuDuration } = resolveVideoPage(infoData.data.data, iddata.p);
                            hotDanmaku = getHotBilibiliDanmaku(await this.fetchVideoDanmakuList(danmakuCid, danmakuDuration), 20);
                            signal.throwIfAborted();
                        }
                        message = await Render('bilibili/videoInfo', {
                            share_url: 'https://b23.tv/' + infoData.data.data.bvid,
                            title,
                            // 模板对 desc 做 document.nodes.map()，必须是富文本
                            desc: formatBilibiliVideoDescRichText(infoData.data.data.desc_v2, desc),
                            stat: {
                                ...stat,
                                // 契约要 13 个必填，模板只读 7 个；缺的补同响应里的真实值或 0
                                aid: stat.aid ?? infoData.data.data.aid,
                                now_rank: stat.now_rank ?? 0,
                                his_rank: stat.his_rank ?? 0,
                                dislike: stat.dislike ?? 0,
                                evaluation: stat.evaluation ?? '',
                                vt: stat.vt ?? 0
                            },
                            bvid: infoData.data.data.bvid,
                            // 契约要秒级时间戳，传日期字符串会让 date-fns 抛 RangeError
                            ctime: infoData.data.data.ctime,
                            pic,
                            hotDanmaku,
                            owner: {
                                ...owner,
                                // 契约要 number，本地 VideoOwner.mid 是 number | string
                                mid: Number(owner.mid),
                                frame: userProfileData.data.data.card.pendant?.image || '',
                                name: userProfileData.data.data.card.name || owner.name,
                                face: userProfileData.data.data.card.face || owner.face
                            }
                        });
                    }
                    else {
                        const processedCover = await processImageUrl(pic, title || 'B站视频封面', 0, this.mediaHeaders, { signal });
                        signal.throwIfAborted();
                        const contentMap = {
                            cover: await segment.image(processedCover),
                            title: `\n📺 标题: ${title}\n`,
                            author: `\n👤 作者: ${name}\n`,
                            stats: formatVideoStats(view, danmaku, like, coin, share, favorite),
                            desc: `\n\n📝 简介: ${desc}`
                        };
                        signal.throwIfAborted();
                        const replyContent = [];
                        const fixedOrder = ['cover', 'title', 'author', 'stats', 'desc'];
                        fixedOrder.forEach(item => {
                            if ((Config.bilibili?.displayContent || []).includes(item) && contentMap[item]) {
                                replyContent.push(contentMap[item]);
                            }
                        });
                        if (replyContent.length > 0) {
                            message = this.mkMsg(replyContent, [
                                {
                                    text: '视频链接',
                                    link: 'https://b23.tv/' + infoData.data.data.bvid
                                }
                            ]);
                        }
                    }
                    signal.throwIfAborted();
                    return {
                        send: async (sendSignal, deadlineAt) => {
                            if (message === undefined || sendSignal.aborted || Date.now() >= deadlineAt)
                                return;
                            const receipt = await callReply(message);
                            if (sendSignal.aborted || Date.now() >= deadlineAt)
                                return;
                            if (wasMessageSent(receipt))
                                sentContent = true;
                        }
                    };
                }
            }
            : undefined;
        const sendVideo = hasBilibiliContent('video', 'video')
            ? async (signal) => {
                // 独立调用没有视频预算上下文时，仍保留原来的处理截止。
                const burnDeadlineMs = Date.now() + PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS - BURN_UPLOAD_RESERVE_MS;
                await preparePlayback();
                signal.throwIfAborted();
                let danmakuList = [];
                if (this.forceBurnDanmaku || Config.bilibili.burnDanmaku) {
                    const { cid, duration } = resolveVideoPage(infoData.data.data, iddata.p);
                    danmakuList = await this.fetchVideoDanmakuList(cid, duration);
                    signal.throwIfAborted();
                }
                if (Config.upload.usefilelimit && Number(videoSize) > Number(Config.upload.filelimit)) {
                    await this.e.reply(`设定的最大上传大小为 ${Config.upload.filelimit}MB\n当前解析到的视频大小为 ${Number(videoSize)}MB\n` + '视频太大了，还是去B站看吧~', true);
                    return;
                }
                // 度量在体积检查之后、发送之前：超限已 return 不计。duration 单位秒，videoSize 是「视频 + 音频」的 MB 字符串，换回字节
                const metricsDuration = resolveVideoPage(infoData.data.data, iddata.p).duration;
                const metricsBytes = Number(videoSize) > 0 ? Math.round(Number(videoSize) * 1024 * 1024) : undefined;
                reportMedia({
                    kind: 'video',
                    durationMs: fromSeconds(metricsDuration),
                    bytes: metricsBytes
                });
                // 群文件路径不经 this.e.reply，成功与否只能看上传层的返回值
                const sent = await this.getvideo(Config.bilibili.videopriority === true
                    ? { playUrlData, danmakuList, burnDeadlineMs }
                    : {
                        infoData: infoData.data, playUrlData, danmakuList, burnDeadlineMs
                    }, signal);
                if (sent)
                    sentContent = true;
            }
            : undefined;
        // 闸门与取数共用这一次读取；0 必须在建支线前挡掉，端点的 `int().positive()` 会把它打成 PARAM_INVALID
        const commentLimit = bilibiliCommentLimit();
        /** 评论图自己取数、渲染、发送，与上面两条分支并发；preparePlayback 记忆化，三处 await 只取一次 */
        const sendComment = hasBilibiliContent('comment', 'comment') && commentLimit > 0
            ? async (signal) => {
                await preparePlayback();
                signal.throwIfAborted();
                // isSoftFailure 只认返回值，裸 fetcher 遇到失败信封会抛
                const commentsData = await softFetch(async () => await this.amagi.bilibili.fetchComments({
                    number: commentLimit,
                    type: 1,
                    oid: infoData.data.data.aid.toString()
                    // 评论匿名取：带上登录态只会多一层风控交叉校验，这条接口本来不需要身份
                }, buildAmagiRequestConfig('')), SOFT_ERROR_CODES.bilibili);
                signal.throwIfAborted();
                // UP 主关评论区是正常拒绝：明确告知一句，不出空评论卡
                if (isSoftFailure(commentsData, SOFT_ERROR_CODES.bilibili)) {
                    await this.e.reply('UP主已关闭评论区，无法获取评论');
                    return;
                }
                const commentsdata = bilibiliComments(commentsData.data);
                if (!commentsdata?.length)
                    return;
                const commentImage = await Render('bilibili/comment', {
                    Type: '视频',
                    CommentsData: commentsdata,
                    CommentLength: Config.bilibili.realCommentCount ? Common.count(infoData.data.data.stat.reply) : String(commentsdata.length),
                    share_url: 'https://b23.tv/' + infoData.data.data.bvid,
                    Clarity: Config.bilibili.videopriority === true || !this.islogin ? (getBilibiliAcceptDescription(playUrlData)[0] || '未知') : correctList?.selectedQuality,
                    VideoSize: Config.bilibili.videopriority === true || !this.islogin ? ((playUrlStream?.size || 0) / (1024 * 1024)).toFixed(2) : videoSize,
                    Resolution: getBilibiliStreamResolution(playUrlStream),
                    ImageLength: 0,
                    shareurl: 'https://b23.tv/' + infoData.data.data.bvid,
                    AuthorAvatar: owner.face
                });
                signal.throwIfAborted();
                await this.e.reply(this.mkMsg(commentImage, [
                    {
                        text: '视频链接',
                        link: 'https://b23.tv/' + infoData.data.data.bvid
                    }
                ]));
            }
            : undefined;
        await runMediaTasks({
            poster: sendVideoInfo,
            video: sendVideo,
            comment: sendComment
        }, {
            context,
            // 只放宽视频支线：海报与评论卡就是取数加一次渲染，跟着放宽只会让卡死的渲染多挂两分钟
            taskTimeoutMs: { video: PARSE_VIDEO_DOWNLOAD_TIMEOUT_MS },
            onTaskFailure: ({ task, error }) => {
                const taskLabel = task === 'poster'
                    ? '视频信息海报/回复'
                    : task === 'video' ? '视频下载、弹幕烧录与发送' : '评论图渲染与发送';
                kkkLogger.error(`[Bilibili] ${taskLabel}任务失败`, error);
            }
        });
        return { sent: sentContent };
    }
    /**
     * `bangumi_video_info` 分支：首解析建选集会话并发第一张海报；带集号（选集进来的）时只取流下载。
     *
     * @param iddata - getid 提取的资源 ID 数据
     * @param callReply - `parse()` 包装前的原始 reply；进度提示走它，刻意不计入 sentContent
     * @param context - 本次解析的取消信号，选择会话不保存它
     * @returns `outcome` 有值时调用点直接 return 它，`undefined` 时调用点继续走 `sentContent` 收口；`sent` 为真表示视频或海报确实发出去了；`session` 是首解析建的选集会话，海报发送失败也照样带回
     */
    async parseBangumiVideo(iddata, callReply, context) {
        let sentContent = false;
        const videoInfo = await this.amagi.bilibili.fetchBangumiInfo({ [iddata.isEpid ? 'ep_id' : 'season_id']: iddata.realid }, buildAmagiRequestConfig());
        context?.signal.throwIfAborted();
        this.islogin = (await checkCk()).Status === 'isLogin';
        context?.signal.throwIfAborted();
        this.isVIP = (await checkCk()).isVIP;
        context?.signal.throwIfAborted();
        if (!videoInfo.data) {
            kkkLogger.warn(videoInfo.message, `错误码: ${videoInfo.code}`);
            return { outcome: parseUnresolved(`番剧信息接口失败：${videoInfo.message}（错误码 ${videoInfo.code}）`), sent: sentContent };
        }
        const result = videoInfo.data.result;
        const sourceEpisodes = result.episodes ?? [];
        if (sourceEpisodes.length === 0) {
            await this.e.reply('未获取到可解析的剧集，请稍后重试');
            return { outcome: parseUnresolved('番剧没有可解析的剧集'), sent: false };
        }
        if (!iddata.Episode) {
            const mode = resolveSelectionMode(this.botadapter, this.e);
            const episodes = sourceEpisodes.map((item, index) => ({ episode: index + 1, target: String(item.ep_id) })).reverse();
            // getid 给的 realid 带 ep 前缀；非 play 格式链接是字面量 'ep_id'，查不到就落第 1 页
            const linkedEpId = iddata.isEpid ? String(iddata.realid).replace(/^ep/i, '') : undefined;
            const sourceIndex = linkedEpId === undefined ? -1 : sourceEpisodes.findIndex(item => String(item.ep_id) === linkedEpId);
            const displayIndex = sourceIndex >= 0 ? sourceEpisodes.length - 1 - sourceIndex : -1;
            const initialPage = displayIndex >= 0 ? Math.floor(displayIndex / EPISODE_SELECTION_PAGE_SIZE) + 1 : 1;
            const replyTimeout = this.e.reply.bind(this.e);
            const isGroup = Boolean(this.e.isGroup || this.e.group_id);
            const session = createEpisodeSession({
                scope: episodeSelectionScope(this.e),
                platform: 'bilibili',
                title: result.title,
                mode,
                ownerId: episodeSelectionOwner(this.e),
                forceBurnDanmaku: this.forceBurnDanmaku,
                episodes,
                renderPage: page => Render('bilibili/bangumi', buildBangumiPayload(result, { selectionMode: mode, posterPage: page })),
                compose: (poster, page, s) => this.mkMsg([...poster, buildEpisodeSelectionText(s, page)], mode === 'button' ? buildEpisodeKeyboardRows(s, page) : []),
                onTimeout: s => notifyEpisodeSelectionTimeout(replyTimeout, s, isGroup)
            });
            const sentAt = Date.now();
            const message = await session.buildReply(initialPage);
            context?.signal.throwIfAborted();
            const res = await this.e.reply(message);
            context?.signal.throwIfAborted();
            session.recordMessage(getSentMessageIds(res), sentAt);
            // 发送失败也保留会话（照上游）：用户随后发「第3集」仍能选上
            return { sent: wasMessageSent(res), session };
        }
        const episode = parseEpisodeNumber(iddata.Episode);
        const info = episode === null ? undefined : sourceEpisodes[episode - 1];
        if (episode === null || !info) {
            return { outcome: parseUnresolved(`番剧没有第 ${iddata.Episode} 集`), sent: false };
        }
        this.downloadfilename = sanitizeFilenameSegment(info.share_copy, 50, '');
        // 进度提示走包装前的原始 reply，不计入 sentContent
        callReply(`收到请求，第${episode}集\n${this.downloadfilename}\n正在下载中`);
        const bangumidataBASEURL = bilibiliApiUrls.getBangumiStream({
            cid: info.cid || 0,
            ep_id: info.ep_id.toString() || ''
        });
        const Params = await genParams(bangumidataBASEURL);
        context?.signal.throwIfAborted();
        if (!this.islogin)
            await this.e.reply('B站ck未配置或已失效，无法获取视频流，可尝试【#B站登录】以配置新ck');
        context?.signal.throwIfAborted();
        const playUrlData = await new Networks({
            url: bangumidataBASEURL + Params,
            headers: this.headers
        }).getData();
        context?.signal.throwIfAborted();
        if (info.badge === '会员' && !this.isVIP) {
            kkkLogger.warn('该CK不是大会员，无法获取视频流');
            // 集号已认出、缺的是账号权限，表情传达不了「为什么」，所以这里额外回一句
            await this.e.reply('该集是大会员专享，当前B站账号不是大会员，无法获取视频流，可尝试【#B站登录】换一个大会员账号的ck');
            return { outcome: parseUnresolved(`第${episode}集 badge=会员，当前ck不是大会员，拿不到视频流: ${videoInfo.data.result.season_title}`), sent: sentContent };
        }
        if (Config.bilibili.videoQuality === 0) {
            const simplify = dedupeBilibiliVideoStreams(playUrlData.result.dash.video);
            playUrlData.result.dash.video = simplify;
            const correctList = await bilibiliProcessVideos({
                accept_description: playUrlData.result.accept_description || [],
                bvid: videoInfo.data.result.season_id.toString(),
                qn: Config.bilibili.videoQuality
            }, simplify, pickBilibiliStreamUrl(at(playUrlData.result.dash.audio)));
            context?.signal.throwIfAborted();
            playUrlData.result.dash.video = correctList.videoList;
            playUrlData.result.cept_description = correctList.accept_description;
        }
        const sent = await this.getvideo({ infoData: videoInfo.data, playUrlData }, context?.signal);
        context?.signal.throwIfAborted();
        if (sent)
            sentContent = true;
        return { sent: sentContent };
    }
    /**
     * 按 6 分钟一段并发取 protobuf 分段弹幕；时长缺失或为 0 时只取第一段（上游此时一段都不取）。
     * @param cid - 视频 cid
     * @param duration - 视频时长，单位秒
     * @returns 弹幕列表；进度超过 duration 的条目已丢弃，单段失败只丢那一段，整体失败返回空数组
     */
    async fetchVideoDanmakuList(cid, duration) {
        try {
            if (!cid)
                return [];
            const segmentCount = duration > 0 ? Math.ceil(duration / 360) : 1;
            // 按完成顺序 push，所以每条自带段号
            const failures = [];
            const segments = await Promise.all(Array.from({ length: segmentCount }, (_, i) => this.amagi.bilibili.fetchVideoDanmaku({ cid: Number(cid), segment_index: i + 1 }, buildAmagiRequestConfig())
                .then(res => res.data.elems ?? [])
                .catch((error) => {
                failures.push(`第 ${i + 1} 段：${getErrorMessage(error)}`);
                return [];
            })));
            const list = [];
            for (const elem of segments.flat()) {
                const progress = Math.max(0, Number(elem.progress) || 0);
                if (duration && progress > duration * 1000)
                    continue;
                // protobuf 解码开了 defaults，缺的 mode / fontsize 会是 0，所以用 ||；颜色 0 是真黑色，只补缺键
                list.push({
                    progress,
                    mode: Number(elem.mode || 1),
                    fontsize: Number(elem.fontsize || 25),
                    color: Number(elem.color ?? 16777215),
                    content: String(elem.content ?? '')
                });
            }
            if (failures.length > 0)
                kkkLogger.debug(`[B站] 弹幕 ${failures.length}/${segmentCount} 段获取失败，失败的段按无弹幕处理，首个失败：${failures[0]}`);
            kkkLogger.debug(`[B站] 获取到 ${list.length} 条弹幕（${segmentCount} 个分段）`);
            return list;
        }
        catch (error) {
            kkkLogger.warn('[B站] 获取弹幕失败，将发送原视频', error);
            return [];
        }
    }
    /**
     * 下载 dash 分离流并合成一个文件发出去，已登录 / 未登录两条路共用。
     * @param videoUrl dash 的视频流地址（无音轨）
     * @param audioUrl dash 的音频流地址
     * @param danmakuList 需要烧进画面的弹幕；空数组表示不烧
     * @param tag 临时文件名里的区分段，取 bvid / season_id 这类；缺省或空串时用 `<ms>_<uuid>`
     * @param videoCandidates 视频流的备用地址（含镜像与改写地址），缺省表示只有 `videoUrl` 一条
     * @param audioCandidates 音频流的备用地址
     * @param signal 媒体支线守卫的取消信号；拦下载与上传，烧录也收它、触发时终止 ffmpeg，合流仍停不下来
     * @param burnDeadlineMs 弹幕烧录截止时刻，到点终止烧录改发未烧的视频；缺省表示不限
     * @returns 合成后的视频是否确实发出去了（uploadFile 的返回值）
     */
    async downloadMergedStream({ videoUrl, audioUrl, danmakuList, tag, videoCandidates, audioCandidates, resourceKey, signal, burnDeadlineMs }) {
        const suffix = tag || `${Date.now()}_${randomUUID()}`;
        // 这两个流地址自带鉴权参数，再带 Cookie 反而会被判风控
        const streamHeaders = { Referer: this.headers?.Referer, Cookie: '' };
        // 资源键带上流类型：视频和音频的候选地址不能混；键由调用方给，tag 会退化成 `<ms>_<uuid>`
        const resourceBase = resourceKey ?? '';
        // 音频流也测速：它曾被单独掐到 0.07MB/s（视频流同时还有 10MB/s），而两条流是并发下的，跳过测速并不能蹭到视频那次的缓存
        const probeCdn = Config.bilibili.bilibiliCdnProbe === true;
        const [bmp4, bmp3] = await withVideoWait(() => Promise.all([
            downloadFile(videoUrl, {
                title: `Bil_V_${suffix}.mp4`,
                headers: streamHeaders,
                candidates: videoCandidates,
                resource: resourceBase ? `${resourceBase}:video` : undefined,
                probeCdn,
                signal
            }),
            downloadFile(audioUrl, {
                title: `Bil_A_${suffix}.mp3`,
                headers: streamHeaders,
                candidates: audioCandidates,
                resource: resourceBase ? `${resourceBase}:audio` : undefined,
                probeCdn,
                signal
            })
        ]));
        const videoFilePath = bmp4.filepath;
        const audioFilePath = bmp3.filepath;
        // 两路刚下完就超时：合流是一次停不下来的 ffmpeg，守卫已判失败就别起；排在「下载失败」那条 error 之前，免得超时再多记一条失败
        if (signal?.aborted) {
            await Common.removeFile(videoFilePath, true);
            await Common.removeFile(audioFilePath, true);
            return false;
        }
        if (!videoFilePath || !audioFilePath) {
            await Common.removeFile(videoFilePath, true);
            await Common.removeFile(audioFilePath, true);
            kkkLogger.error(`[Bilibili] 视频或音频流下载失败，无法合成: ${suffix}`);
            return false;
        }
        // FFmpeg 只 await 回调、不读它的返回值，上传结果要自己接出来
        let uploaded = false;
        await mergeFile('二合一（视频 + 音频）', {
            path: videoFilePath,
            path2: audioFilePath,
            resultPath: join(Common.tempDri.video, `Bil_Result_${suffix}.mp4`),
            callback: async (success, resultPath) => {
                if (!success) {
                    await Common.removeFile(videoFilePath, true);
                    await Common.removeFile(audioFilePath, true);
                    return false;
                }
                let sourcePath = resultPath;
                if ((this.forceBurnDanmaku || Config.bilibili.burnDanmaku) && danmakuList.length > 0) {
                    const burnPath = join(Common.tempDri.video, `Bil_Danmaku_${Date.now()}_${randomUUID()}.mp4`);
                    const remainingMs = getVideoBudgetRemainingMs();
                    const ok = await burnDanmaku('bilibili', resultPath, danmakuList, burnPath, {
                        danmakuArea: Config.bilibili.danmakuArea,
                        danmakuFontSize: Config.bilibili.danmakuFontSize,
                        danmakuOpacity: Config.bilibili.danmakuOpacity,
                        deadlineMs: remainingMs === undefined ? burnDeadlineMs : Date.now() + remainingMs - BURN_UPLOAD_RESERVE_MS,
                        signal,
                        onBudgetStop: reason => this.onBurnBudgetStop(reason)
                    });
                    if (ok) {
                        await Common.removeFile(resultPath, true);
                        sourcePath = burnPath;
                    }
                }
                const filePath = join(Common.tempDri.video, `${resolveEffectiveRemoveCache() ? `tmp_${Date.now()}_${randomUUID()}` : this.downloadfilename}.mp4`);
                fs.renameSync(sourcePath, filePath);
                kkkLogger.mark(`视频文件重命名完成: ${resultPath.split('/').pop()} -> ${filePath.split('/').pop()}`);
                kkkLogger.mark('正在尝试删除缓存文件');
                await Common.removeFile(videoFilePath, true);
                await Common.removeFile(audioFilePath, true);
                const stats = fs.statSync(filePath);
                const fileSizeInMB = Number((stats.size / (1024 * 1024)).toFixed(2));
                // 合流或烧录途中超时：转码停不下来，但结果不再上传；正常路径里替它收尾的是 uploadFile，这里只能自己删
                if (signal?.aborted) {
                    await Common.removeFile(filePath, true);
                    return false;
                }
                // 走不走群文件只听 upload.usegroupfile / groupfilevalue；upload.filelimit 是「多大就放弃上传」的闸门，不在这里用
                uploaded = await uploadFile(this.e, { filepath: filePath, totalBytes: fileSizeInMB, originTitle: this.downloadfilename }, '');
                return uploaded;
            }
        });
        return uploaded;
    }
    /**
     * 下载一条不需要合流的视频流：durl 单文件直链，或没有音轨的 dash 画面流。
     * @param videoUrl 视频流地址
     * @param danmakuList 需要烧进画面的弹幕；空数组表示不烧
     * @param videoCandidates 视频流的备用地址（含镜像与改写地址），缺省表示只有 `videoUrl` 一条
     * @param resource 下载层的 CDN 地址簿键；单文件流用 `:full`、无音轨的 dash 用 `:video`，共用键会互相污染候选清单
     * @param signal 媒体支线守卫的取消信号，缺省表示不经守卫；烧录也收它，触发时终止 ffmpeg
     * @param burnDeadlineMs 弹幕烧录截止时刻，到点终止烧录改发本地原片；缺省表示不限
     * @returns 视频是否确实发出去了
     */
    async downloadSingleStream({ videoUrl, danmakuList, videoCandidates, resource, signal, burnDeadlineMs }) {
        const probeCdn = Config.bilibili.bilibiliCdnProbe === true;
        if ((this.forceBurnDanmaku || Config.bilibili.burnDanmaku) && danmakuList.length > 0) {
            const videoFile = await withVideoWait(() => downloadFile(videoUrl, {
                title: `Bil_V_tmp_${Date.now()}_${randomUUID()}.mp4`,
                headers: this.mediaHeaders,
                candidates: videoCandidates,
                resource,
                probeCdn,
                signal
            }));
            if (videoFile.filepath) {
                const resultPath = join(Common.tempDri.video, `Bil_Danmaku_${Date.now()}_${randomUUID()}.mp4`);
                const remainingMs = getVideoBudgetRemainingMs();
                const ok = await burnDanmaku('bilibili', videoFile.filepath, danmakuList, resultPath, {
                    danmakuArea: Config.bilibili.danmakuArea,
                    danmakuFontSize: Config.bilibili.danmakuFontSize,
                    danmakuOpacity: Config.bilibili.danmakuOpacity,
                    deadlineMs: remainingMs === undefined ? burnDeadlineMs : Date.now() + remainingMs - BURN_UPLOAD_RESERVE_MS,
                    signal,
                    onBudgetStop: reason => this.onBurnBudgetStop(reason)
                });
                // 烧录失败或被截止线 kill 时源文件就是要发的原片，不删；交给 uploadFile 收尾
                if (ok || signal?.aborted)
                    await Common.removeFile(videoFile.filepath, true);
                if (ok && !signal?.aborted) {
                    const size = await Common.getVideoFileSize(resultPath);
                    return await uploadFile(this.e, { filepath: resultPath, totalBytes: size, originTitle: this.downloadfilename }, '');
                }
                // 超时后守卫已判失败，烧好的结果不再上传；正常路径里替它收尾的是 uploadFile，这里只能自己删
                if (ok)
                    await Common.removeFile(resultPath, true);
                // 本地已有原片，不再重下一遍；filelimit 在 sendVideo 里已判过
                if (!signal?.aborted) {
                    return await uploadFile(this.e, { filepath: videoFile.filepath, totalBytes: await Common.getVideoFileSize(videoFile.filepath), originTitle: this.downloadfilename }, '');
                }
            }
        }
        if (signal?.aborted)
            return false;
        return await downloadVideo(this.e, {
            video_url: videoUrl,
            title: { timestampTitle: `tmp_${Date.now()}.mp4`, originTitle: `${this.downloadfilename}.mp4` },
            headers: this.mediaHeaders,
            candidates: videoCandidates,
            resource,
            probeCdn,
            signal
        });
    }
    /**
     * 弹幕烧录被预算拦下或截止线 kill 时的回话；只有强制 `#弹幕解析` 才回，配置开关触发的只打 warn
     * @param reason 被拦的原因
     */
    async onBurnBudgetStop(reason) {
        if (!this.forceBurnDanmaku)
            return;
        await this.e.reply(reason === 'killed' ? '弹幕烧录超时，改发原视频' : '预计来不及烧完弹幕，改发原视频', true);
    }
    /**
     * @param infoData - 单视频 / 番剧的信息响应
     * @param playUrlData - 播放地址响应
     * @param danmakuList - 需要烧进画面的弹幕；空数组表示不烧
     * @param signal - 媒体支线守卫或本次选集解析的取消信号
     * @returns 视频是否确实发出去了，取自下载 / 上传层的返回值
     */
    async getvideo({ infoData, playUrlData, danmakuList = [], burnDeadlineMs }, signal) {
        if (Config.bilibili.videopriority === true)
            this.islogin = false;
        // 单个视频取 bvid，番剧取 season_id：临时文件名的区分段 + CDN 地址簿的资源键
        const isOneVideo = this.Type === 'one_video';
        const videoId = isOneVideo
            ? infoData && 'data' in infoData ? infoData.data.bvid : undefined
            : infoData && 'result' in infoData ? infoData.result.season_id : undefined;
        if (this.islogin) {
            const dash = getBilibiliDash(playUrlData);
            // 全部候选地址，首位仍是「优先非 PCDN」那条
            const videoCandidates = collectBilibiliStreamUrls(dash?.video?.[0]);
            const audioCandidates = collectBilibiliStreamUrls(dash?.audio?.[0]);
            const videoUrl = videoCandidates[0] ?? '';
            // 有画面没音轨的稿件是正常的，空串表示不需要合流；连音频一起判空会把它误报成取流失败
            const audioUrl = audioCandidates[0] ?? '';
            if (!videoUrl) {
                const videoStream = getBilibiliVideoStream(playUrlData);
                if (videoStream?.url) {
                    return await downloadVideo(this.e, { video_url: videoStream.url, title: { timestampTitle: `tmp_${Date.now()}.mp4`, originTitle: `${this.downloadfilename}.mp4` }, headers: this.mediaHeaders, signal });
                }
                kkkLogger.error(`无法下载视频,请配置CooKie后重试: ${String(videoId ?? '未知')}`);
                return false;
            }
            if (audioUrl) {
                return await this.downloadMergedStream({
                    videoUrl,
                    audioUrl,
                    videoCandidates,
                    audioCandidates,
                    resourceKey: videoId ? `bili:${videoId}` : undefined,
                    danmakuList,
                    // 有 videoId 时名字必须确定，跨调用续传靠它；退化成时间戳时同毫秒的两条解析会写进同一个文件
                    tag: String(videoId ?? `${Date.now()}_${randomUUID()}`),
                    signal,
                    burnDeadlineMs
                });
            }
            return await this.downloadSingleStream({
                videoUrl,
                danmakuList,
                videoCandidates,
                resource: videoId ? `bili:${videoId}:video` : undefined,
                signal,
                burnDeadlineMs
            });
        }
        else {
            // 未登录 / ck 失效 / 视频优先时发直链。必须同时认 durl 和 dash：amagi 按 cookie 是否为空分流，本插件按 checkCk 判登录，ck 填了但失效时只回 dash；dash 的 video 无音轨，有 audio 就合流
            const durl = getBilibiliDurl(playUrlData)[0];
            const durlUrl = durl?.url;
            const dash = getBilibiliDash(playUrlData);
            const dashVideoCandidates = collectBilibiliStreamUrls(dash?.video?.[0]);
            const dashAudioCandidates = collectBilibiliStreamUrls(dash?.audio?.[0]);
            // durl 也给 backup_url，形状与 dash 一样；这条路最常撞上 PCDN
            const durlCandidates = collectBilibiliStreamUrls(durl);
            // durl 是单文件直链（自带音轨），优先用；dash 需要合流，代价更高
            const videoUrl = durlUrl || dashVideoCandidates[0] || '';
            // 只有走 dash 且拿到音频流时才需要合流
            const audioUrl = durlUrl ? '' : (dashAudioCandidates[0] ?? '');
            const videoCandidates = durlUrl ? durlCandidates : dashVideoCandidates;
            if (!videoUrl) {
                kkkLogger.error(`无法下载视频：B站没有返回任何可用的视频流（durl 与 dash 均为空）: ${String(videoId ?? '未知')}`);
                await this.e.reply('没能取到该视频的下载地址，可能是分区限制或接口变更，可稍后再试。', true);
                return false;
            }
            if (!durlUrl) {
                kkkLogger.mark(Config.cookies.bilibili
                    ? '[Bilibili] 接口只返回了 dash 分离流，但本插件判定为未登录（ck 大概率已失效）；先按 dash 下载，建议用【#B站登录】更新 ck'
                    : '[Bilibili] 接口只返回了 dash 分离流，将走合流下载');
            }
            if (audioUrl) {
                // 走到这里必然是 dash（durlUrl 为空才会有 audioUrl），候选地址取 dash 那两路
                return await this.downloadMergedStream({
                    videoUrl,
                    audioUrl,
                    videoCandidates: dashVideoCandidates,
                    audioCandidates: dashAudioCandidates,
                    resourceKey: videoId ? `bili:${videoId}` : undefined,
                    danmakuList,
                    tag: String(videoId ?? `${Date.now()}_${randomUUID()}`),
                    signal,
                    burnDeadlineMs
                });
            }
            return await this.downloadSingleStream({
                videoUrl,
                danmakuList,
                videoCandidates,
                resource: videoId ? `bili:${videoId}:${durlUrl ? 'full' : 'video'}` : undefined,
                signal,
                burnDeadlineMs
            });
        }
    }
}
