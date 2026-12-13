import { baseHeaders, Networks } from '../../../utils/Network/index.js';
import Config from '../../../utils/config/Config.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
import { bilibiliCdnHeaders } from './cdn.js';
import { pickBilibiliStreamUrl } from './stream.js';
const qnd = {
    6: '极速 240P',
    16: '流畅 360P',
    32: '清晰480P',
    64: '高清720P',
    74: '高帧率 720P60',
    80: '高清 1080P',
    112: '高码率 1080P+',
    116: '高帧率 1080P60',
    120: '超清 4K',
    125: '真彩色 HDR ',
    126: '杜比视界',
    127: '超高清 8K'
};
/**
 * 检出符合大小的视频流信息对象
 * @param qualityOptions - 视频质量选项
 * @param [qualityOptions.qn] - qn值，视频清晰度标识
 * @param [qualityOptions.maxAutoVideoSize] - 自动挡可接受的最大视频文件大小，单位：MB。与 `upload.filelimit`
 * 同时生效、取更严者（filelimit 要开着 `usefilelimit` 才算数）；填 0 表示这一路不设限；两路都无有效值时兜底 100
 * @param qualityOptions.bvid - 视频BV号
 * @param qualityOptions.accept_description - 视频流清晰度列表
 * @param videoList - 包含所有清晰度的视频流信息对象
 * @param audioUrl - 音频流地址；无音轨的稿件传空串，自动挡算体积时只算视频
 * @returns 处理后的清晰度描述、视频流列表与选中的画质
 */
export const bilibiliProcessVideos = async (qualityOptions, videoList, audioUrl) => {
    // 刻意用 && 而不是上游的 ||：0 表示自动挡，任一为 0 就走自动挡；上游写法会让显式 qn: 0 落进手动挡、targetQuality 算成 0 而选到最低画质
    if (qualityOptions.qn !== 0 && Config.bilibili.videoQuality !== 0) {
        // || 80：videoQuality 缺省时 targetQuality 是 undefined，比较全 false 会落到最低画质
        const targetQuality = qualityOptions.qn || Config.bilibili.videoQuality || 80;
        let matchedVideo = videoList.find(video => video?.id === targetQuality);
        // 如果没有完全匹配的清晰度，找最接近的
        if (!matchedVideo) {
            const sortedVideos = [...videoList].sort((a, b) => a.id - b.id);
            const lowerVideos = sortedVideos.filter(video => video.id < targetQuality);
            const higherVideos = sortedVideos.filter(video => video.id > targetQuality);
            if (lowerVideos.length > 0) {
                matchedVideo = lowerVideos[lowerVideos.length - 1];
            }
            else if (higherVideos.length > 0) {
                matchedVideo = higherVideos[0];
            }
            else {
                matchedVideo = sortedVideos[0];
            }
        }
        // videoList 为空时 matchedVideo 是 undefined（未登录 / ck 失效 / 番剧无权限可达），守卫退回 accept_description[0] 再退 '未知'
        const matchedQuality = (matchedVideo?.id && qnd[matchedVideo?.id]) || qualityOptions.accept_description[0] || '未知';
        qualityOptions.accept_description = [matchedQuality];
        videoList = matchedVideo ? [matchedVideo] : [];
        return {
            accept_description: qualityOptions.accept_description,
            videoList,
            selectedQuality: matchedQuality
        };
    }
    // 自动选择逻辑（videoQuality === 0）
    const results = {};
    kkkLogger.info('开始获取视频大小...');
    for (const video of videoList) {
        try {
            const size = await getvideosize(pickBilibiliStreamUrl(video), audioUrl, qualityOptions.bvid);
            results[video.id] = size;
            kkkLogger.info(`视频ID ${video.id} (${qnd[video.id]}) 大小: ${size}`);
        }
        catch (error) {
            // 单条流 HEAD 失败不能带崩整个解析：记成必然超限的体积让它落选
            kkkLogger.error(`获取视频ID ${video.id} 大小时出错:`, error);
            results[video.id] = '999999MB';
        }
    }
    kkkLogger.info('所有视频大小结果:', results);
    // 两个上限取更严者：`maxAutoVideoSize` 只是画质偏好，`upload.filelimit` 是上传环节真会拒的硬闸（只在 usefilelimit 开着时算数）；只认前者会让面板上那一项白填，只认后者又会选中一条注定被上传拒掉的流
    const preferredMaxSize = qualityOptions?.maxAutoVideoSize ?? Config.bilibili.maxAutoVideoSize;
    const hardLimit = Config.upload.usefilelimit ? Config.upload.filelimit : undefined;
    // 任一填 0 表示该路不设限，靠 filter 滤掉
    const limits = [preferredMaxSize, hardLimit].filter((value) => typeof value === 'number' && value > 0);
    // 兜底 100：两项在 src/types/config/bilibili.ts 与 upload.ts 里都是可选字段，缺省时 `size <= undefined` 恒为 false，每条流都被判超限、直接掉进最低画质兜底，自动挡形同废掉
    const maxSize = limits.length > 0 ? Math.min(...limits) : 100;
    kkkLogger.info('最大允许大小:', maxSize, 'MB');
    let closestId = null;
    let smallestDifference = Infinity;
    // 在所有不超上限的清晰度里挑体积最大（也就是画质最好）的那个：`maxSize - size` 最小等价于 size 最大，严格小于让并列时保留先遍历到的 —— results 的键是数字字符串、JS 按数字升序枚举，所以并列留下的是较低清晰度
    Object.entries(results).forEach(([id, sizeStr]) => {
        const idNum = Number(id);
        const size = parseFloat(sizeStr.replace('MB', ''));
        kkkLogger.info(`检查视频ID ${idNum} (${qnd[idNum]}), 大小: ${size}MB`);
        if (size <= maxSize) {
            const difference = maxSize - size;
            if (difference < smallestDifference) {
                smallestDifference = difference;
                closestId = idNum;
            }
        }
    });
    kkkLogger.info('选中的视频ID:', closestId);
    let selectedQuality = '';
    if (closestId !== null) {
        const closestQuality = qnd[Number(closestId)] || '未知';
        qualityOptions.accept_description = qualityOptions.accept_description.filter(desc => desc === closestQuality);
        if (qualityOptions.accept_description.length === 0) {
            qualityOptions.accept_description = [closestQuality];
        }
        const video = videoList.find(video => video.id === Number(closestId));
        if (video) {
            videoList = [video];
        }
        selectedQuality = closestQuality;
    }
    else {
        // 没有清晰度符合上限时退回最低画质；空数组保持为空，让调用方的空流检查去报
        const lastVideo = [...videoList].pop();
        if (lastVideo) {
            videoList = [lastVideo];
        }
        const lastDescription = [...qualityOptions.accept_description].pop();
        if (lastDescription) {
            qualityOptions.accept_description = [lastDescription];
            selectedQuality = lastDescription;
        }
    }
    kkkLogger.warn('最终选中的画质:', selectedQuality);
    return {
        accept_description: qualityOptions.accept_description,
        videoList,
        selectedQuality
    };
};
const getContentRangeSize = (contentRange) => {
    const match = contentRange?.match(/\/(\d+)/);
    return match?.[1] ? parseInt(match[1], 10) : 0;
};
/**
 * @param videourl - 视频流URL
 * @param audiourl - 音频流URL；无音轨的稿件传空串，这一路不计入体积
 * @param bvid - 视频BV号，只用来拼 Referer
 * @returns 视频和音频总大小(MB)，保留2位小数；哪一路探不到就按 0 计
 */
export const getvideosize = async (videourl, audiourl, bvid) => {
    const streamHeaders = {
        ...baseHeaders,
        ...bilibiliCdnHeaders(`https://api.bilibili.com/video/${bvid}`)
    };
    // 探不到按 0 计、不往上抛：调用点只拿它做上传前的准入判断，0 会放行并继续下载（PCDN 地址本机解析不出来时，裸抛会在下载都没开始时带走整条支线）。`maxRetries: 0` 是因为 getHeaders 的重试不看状态码，默认 3 次把一次 403 放大成 4 次请求 + 6 秒退避
    const probeStreamSize = async (url) => {
        const headers = await new Networks({ url, headers: streamHeaders, maxRetries: 0 })
            .getHeaders()
            .catch((error) => {
            kkkLogger.warn('[B站] 探测流体积失败，按 0 计', error);
            return undefined;
        });
        return getContentRangeSize(headers?.['content-range']);
    };
    const videoSize = await probeStreamSize(videourl);
    // 没有音轨时 audiourl 是空串，对它发 HEAD 只会白等一次注定失败的请求
    let audioSize = 0;
    if (audiourl) {
        audioSize = await probeStreamSize(audiourl);
    }
    const videoSizeInMB = (videoSize / (1024 * 1024)).toFixed(2);
    const audioSizeInMB = (audioSize / (1024 * 1024)).toFixed(2);
    const totalSizeInMB = parseFloat(videoSizeInMB) + parseFloat(audioSizeInMB);
    return totalSizeInMB.toFixed(2);
};
