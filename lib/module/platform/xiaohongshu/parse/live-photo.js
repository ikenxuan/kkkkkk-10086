import { baseHeaders } from '../../../utils/Network/index.js';
import Config from '../../../utils/config/Config.js';
import { buildLivePhotoMessages as buildCommonLivePhotoMessages, buildLivePhotoMessagesBatch as buildCommonLivePhotoMessagesBatch, buildLivePhotoTipMessage } from '../../common/live-photo.js';
export { buildLivePhotoTipMessage };
export const pickXiaohongshuImageUrl = (image) => {
    if (typeof image === 'string')
        return image;
    return image?.url_default || image?.url_pre || image?.url || image?.info_list?.[0]?.url;
};
export const getXiaohongshuLivePhotoVideo = (streamData) => {
    if (!streamData)
        return null;
    for (const codec of ['h264', 'h265', 'av1', 'h266']) {
        const streams = streamData[codec];
        if (Array.isArray(streams) && streams.length > 0) {
            return streams[0] ?? null;
        }
    }
    return null;
};
/** 整批小红书图片共用的请求头 */
const xiaohongshuLivePhotoHeaders = () => ({
    ...baseHeaders,
    Referer: 'https://www.xiaohongshu.com',
    Cookie: Config.cookies.xiaohongshu
});
/** 把一张小红书图片翻译成实况图批量入口认识的条目。不是实况图就返回空条目。 */
const toLivePhotoBatchItem = (image) => {
    const staticUrl = pickXiaohongshuImageUrl(image);
    const livePhotoVideo = getXiaohongshuLivePhotoVideo(image?.stream);
    if (!image?.live_photo || !staticUrl || !livePhotoVideo?.master_url)
        return {};
    return { staticUrl, liveVideoUrl: livePhotoVideo.master_url };
};
export const buildLivePhotoMessages = async (image, index) => {
    const item = toLivePhotoBatchItem(image);
    if (item.staticUrl === undefined) {
        return { messages: [], tempFiles: [], generatedLivePhoto: false };
    }
    return await buildCommonLivePhotoMessages({
        platform: 'xiaohongshu',
        ...item,
        index,
        headers: xiaohongshuLivePhotoHeaders()
    });
};
/**
 * 整篇笔记的图片一次过：下载滑动窗口并发，ffmpeg 按序串行。
 * 结果和输入 `images` 逐位对齐，非实况图的位置是空 messages。
 * @param images - 笔记的图片数组，顺序即结果顺序
 * @param [signal] - 超时守卫的 signal：abort 后停下剩余转码并杀掉在跑的 ffmpeg
 * @returns
 */
export const buildLivePhotoMessagesBatch = async (images, signal, itemTimeoutMs) => {
    return await buildCommonLivePhotoMessagesBatch(images.map(toLivePhotoBatchItem), {
        platform: 'xiaohongshu',
        headers: xiaohongshuLivePhotoHeaders(),
        signal,
        itemTimeoutMs
    });
};
