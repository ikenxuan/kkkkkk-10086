import { Base } from '../../../utils/host/Base.js';
import Config from '../../../utils/config/Config.js';
import { Render } from '../../../utils/render/Render.js';
import { wasMessageSent } from '../../../utils/primitives/send-result.js';
import { buildAmagiRequestConfig } from '../../../utils/amagi/amagi-client.js';
import { parseSucceeded, parseUnresolved } from '../../../utils/parse/parse-outcome.js';
import { hasDouyinContent, narrowApiResponse } from './content-guard.js';
import { runDouyinMusicWork } from './music-work.js';
import { runDouyinMixWork } from './mix-work.js';
import { runDouyinOneWork } from './one-work.js';
import { buildDouyinLiveHeadline, buildDouyinLivePayload, listDouyinLiveStreams } from '../shared/live.js';
import { resolveDouyinLiveRoom } from './live-room.js';
import { resolveDouyinWorkCoverUrl } from '../shared/work-images.js';
import { isDouyinVideo } from '../work-type.js';
import { pickChromiumImageUrl } from '../../../utils/template-contracts/image-url.js';
import { buildLiveStreamForward } from '../../common/live-stream-forward.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
const isDouyinDataType = (value) => [
    'one_work',
    'work_comments',
    'user_mix_videos',
    'user_dynamic',
    'user_profile',
    'live_room_detail',
    'liveroom_def',
    'emoji_list',
    'music_work',
    'mix_work',
    'suggest_words',
    'search_info',
    'undefined'
].includes(value);
const hasReplyPayload = (payload) => payload !== false && payload !== undefined && payload !== null && (!Array.isArray(payload) || payload.length > 0);
export class DouYin extends Base {
    type;
    is_mp4;
    is_slides;
    /**
     * 本次解析的内容形态，供统计埋点读取。
     * 取不到时只是不记「内容形态」这个维度，解析总次数照常累计。
     */
    workType;
    forceBurnDanmaku;
    hasProcessedLiveImage;
    constructor(e, iddata, options) {
        super(e);
        if (!e.reply)
            throw new Error('抖音解析事件缺少回复方法');
        this.e = e;
        this.type = isDouyinDataType(iddata.type) ? iddata.type : 'undefined';
        this.is_mp4 = iddata?.is_mp4;
        this.is_slides = false;
        this.forceBurnDanmaku = options?.forceBurnDanmaku ?? false;
        this.hasProcessedLiveImage = false;
    }
    async parse(data, context) {
        try {
            if (this.type === 'undefined')
                return parseUnresolved('无法识别的抖音链接，getid 判为 type: undefined（原始链接见 [抖音链接] 那条 warn）');
            let outputCount = 0;
            const confirmed = { poster: false, image: false, comment: false, audio: false };
            const countOutput = (task) => {
                outputCount += 1;
                if (task)
                    confirmed[task] = true;
            };
            const reply = this.e.reply.bind(this.e);
            // 宿主 loader 把发送异常吞成 `{ error: [err] }`（TRSS-Yunzai fa0a404，lib/plugins/loader.js:492-496），空消息直接返回 false，所以「reply 有返回值」不等于发出去了，判据交给 wasMessageSent
            const sendWithSignal = async (task, signal, deadlineAt, ...args) => {
                if (signal?.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt) || !hasReplyPayload(args[0]))
                    return undefined;
                const result = await reply(...args);
                if (!signal?.aborted && (deadlineAt === undefined || Date.now() < deadlineAt) && wasMessageSent(result)) {
                    countOutput(task);
                }
                return result;
            };
            const send = sendWithSignal.bind(null, undefined, undefined, undefined);
            const finish = (value) => outputCount > 0
                ? parseSucceeded(value)
                : parseUnresolved(`抖音 ${this.type} 解析未产生任何业务回复或媒体，aweme_id=${data.aweme_id ?? ''}, music_id=${data.music_id ?? ''}, sec_uid=${data.sec_uid ?? ''}, room_id=${data.room_id ?? ''}`);
            if (Config.app.parseTip || hasDouyinContent('tip')) {
                await reply('检测到抖音链接，开始解析');
            }
            switch (this.type) {
                case 'one_work': {
                    return await runDouyinOneWork(data, {
                        amagi: this.amagi,
                        e: this.e,
                        headers: this.headers,
                        // 判型标记直接给实例本身：解析结束后调用方仍能从实例上读到它们
                        flags: this,
                        context,
                        send,
                        sendMedia: (task, signal, message, deadlineAt) => sendWithSignal(task, signal, deadlineAt, message),
                        confirmed,
                        countOutput,
                        readOutputCount: () => outputCount,
                        finish
                    });
                }
                case 'user_dynamic': {
                    this.workType = 'dynamic';
                    const UserVideoListData = narrowApiResponse(await this.amagi.douyin.fetchUserVideoList({
                        sec_uid: data.sec_uid ?? ''
                    }, buildAmagiRequestConfig()), '用户主页视频列表数据');
                    const UserInfoData = narrowApiResponse(await this.amagi.douyin.fetchUserProfile({
                        sec_uid: data.sec_uid ?? ''
                    }, buildAmagiRequestConfig()), '用户主页数据');
                    const awemeList = UserVideoListData?.data?.aweme_list || UserVideoListData?.aweme_list || [];
                    const user = UserInfoData.data.user;
                    const timeoutSeconds = 120;
                    const displayVideos = await Promise.all(awemeList.slice(0, 16).map(async (aweme, index) => {
                        const isVideo = isDouyinVideo(aweme);
                        return {
                            aweme_id: aweme.aweme_id,
                            index: index + 1,
                            title: aweme.desc || aweme.item_title || '无标题',
                            cover: await resolveDouyinWorkCoverUrl(aweme),
                            duration: aweme.video?.duration || 0,
                            // 给原始秒级时间戳：模板 formatDouyinPublishTime 自己算相对时间，非数字会印「发布时间未知」
                            create_time: Number(aweme.create_time) || 0,
                            is_top: aweme.is_top === 1,
                            is_video: isVideo,
                            // 统计数给原始数字，模板自己有 formatCount 做万/亿换算
                            statistics: {
                                like_count: Number(aweme.statistics?.digg_count) || 0,
                                comment_count: Number(aweme.statistics?.comment_count) || 0,
                                share_count: Number(aweme.statistics?.share_count) || 0,
                                collect_count: Number(aweme.statistics?.collect_count) || 0
                            },
                            music: aweme.music
                                ? { title: aweme.music.title || '', author: aweme.music.author || '' }
                                : undefined
                        };
                    }));
                    const img = await Render('douyin/user_profile', {
                        user: {
                            head_image: pickChromiumImageUrl(user.cover_and_head_image_info?.profile_cover_list?.[0]?.cover_url?.url_list) ?? '',
                            nickname: user.nickname || '未知用户',
                            short_id: user.unique_id || user.short_id || '无法获取',
                            avatar: pickChromiumImageUrl(user.avatar_larger?.url_list, user.avatar_thumb?.url_list) ?? '',
                            signature: user.signature || '这个用户很懒，还没有签名',
                            follower_count: Number(user.follower_count) || 0,
                            following_count: Number(user.following_count) || 0,
                            total_favorited: Number(user.total_favorited) || 0,
                            verified: Boolean(user.custom_verify || user.enterprise_verify_reason),
                            ip_location: user.ip_location || ''
                        },
                        videos: displayVideos,
                        timeoutSeconds
                    });
                    await send(img);
                    if (!displayVideos.length)
                        return finish();
                    return finish({
                        type: 'douyin_user_selection',
                        timeoutSeconds,
                        videos: displayVideos.map(item => ({
                            aweme_id: item.aweme_id,
                            title: item.title,
                            index: item.index
                        }))
                    });
                }
                case 'mix_work': {
                    // 合集与番剧同是「先选集再解析」，口径沿用番剧；首解析不记统计，这个值实际不落库
                    this.workType = 'bangumi';
                    return await runDouyinMixWork(data, {
                        amagi: this.amagi,
                        e: this.e,
                        send,
                        mkMsg: (msg, btns) => this.mkMsg(msg, btns),
                        botadapter: this.botadapter,
                        forceBurnDanmaku: this.forceBurnDanmaku
                    });
                }
                case 'music_work': {
                    this.workType = 'music';
                    return await runDouyinMusicWork(data, {
                        amagi: this.amagi,
                        e: this.e,
                        send,
                        mkMsg: (msg, btns) => this.mkMsg(msg, btns),
                        finish
                    });
                }
                case 'live_room_detail': {
                    this.workType = 'live';
                    if (!hasDouyinContent('live', 'live'))
                        return parseUnresolved('抖音直播解析已关闭');
                    // 补号 → 拉直播间的时序只在 live-room.ts 写一份（录制入口同用）；传 this.amagi 而非裸 fetcher，接口报错才出错误卡片
                    const room = await resolveDouyinLiveRoom({ sec_uid: data.sec_uid, room_id: data.room_id }, async (method, options) => method === 'fetchLiveRoomInfo'
                        ? await this.amagi.douyin.fetchLiveRoomInfo(options, buildAmagiRequestConfig())
                        : await this.amagi.douyin.fetchUserProfile(options, buildAmagiRequestConfig()));
                    if (!room.living) {
                        await send(`「${room.anchor.nickname}」\n未开播，正在休息中~`);
                        return finish();
                    }
                    const img = await Render('douyin/live', buildDouyinLivePayload({
                        anchor: room.anchor,
                        dynamicTYPE: '直播间信息',
                        liveItem: room.liveItem,
                        partitionTitle: room.partitionTitle,
                        webRid: room.webRid
                    }));
                    await send(img);
                    // 地址清单是卡片装不下的东西，所以另发一条；地址就在上面那份已经拉到的 liveItem 里，这里不发任何新请求
                    if (Config.douyin.liveStreamForward === true) {
                        const streamForward = await buildLiveStreamForward(this.e, buildDouyinLiveHeadline({
                            anchor: room.anchor,
                            liveItem: room.liveItem,
                            webRid: room.webRid,
                            // 内部房间号，不是 URL 里的 web_rid。两个都可能缺，缺了就回落到 web_rid 那条链
                            roomId: room.anchor.room_id_str || room.liveItem.id_str || '',
                            secUid: room.anchor.sec_uid ?? ''
                        }), listDouyinLiveStreams(room.liveItem));
                        if (streamForward)
                            await send(streamForward);
                    }
                    // 15 秒预览排进独立队列即返回，链接按 share_url 形状重建供重启恢复；必须动态 import：livePreview 静态引的 FFmpeg 求值期会经 host/Common 去 await 宿主 lib/config，静态引入会炸掉没 mock 这条链的单测
                    if (room.webRid) {
                        const { enqueueLivePreview } = await import('../../live/preview.js');
                        await enqueueLivePreview(this.e, 'douyin', room.webRid, `https://live.douyin.com/${room.webRid}`);
                    }
                    return finish();
                }
                default:
                    return parseUnresolved(`未支持的抖音资源类型 ${String(this.type)}`);
            }
        }
        catch (error) {
            // 各媒体支线已记录失败详情，展开聚合错误会把评论请求配置带进日志。
            const alreadyLogged = this.type === 'one_work' && error instanceof AggregateError && error.message === 'All enabled media tasks failed';
            // 异常必须继续抛，调用方靠 wrapWithErrorHandler 出错误卡片；日志留在这里：外层 logger.error 已在 logContext.run() 之外，写不进错误卡片的日志区
            kkkLogger.error(`[抖音] ${this.type} 解析失败`, alreadyLogged ? error.message : error);
            throw error;
        }
    }
}
