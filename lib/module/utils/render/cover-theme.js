import { inflateSync } from 'node:zlib';
import Common from '../host/Common.js';
import Config from '../config/Config.js';
import { Networks } from '../Network/index.js';
import { kkkLogger } from '../primitives/logger.js';
import { decideCoverTheme } from './theme-decision.js';
/**
 * 智能主题（Config.app.Theme === 3）只对这几个模板生效：
 * 它们的氛围背景直接取自封面（AmbientCover），深浅跟随封面明暗观感最好。
 */
export const SMART_THEME_PATHS = new Set(['douyin/video-work', 'douyin/image-work', 'douyin/mix', 'bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD']);
/**
 * 从渲染数据里按路由取封面 URL。
 * @param path 渲染路由，如 `douyin/video-work`
 * @param data 渲染数据
 * @returns 封面 URL，取不到时为空串
 */
export const getCoverUrl = (path, data) => {
    if (!data || typeof data !== 'object')
        return '';
    if (path === 'douyin/video-work' || path === 'douyin/mix' || path === 'bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD') {
        const imageUrl = data.image_url;
        return typeof imageUrl === 'string' ? imageUrl : '';
    }
    if (path === 'douyin/image-work') {
        const imageList = data.image_list;
        const cover = imageList?.images?.find(image => typeof image.url === 'string' && image.url.length > 0);
        return typeof cover?.url === 'string' ? cover.url : '';
    }
    return '';
};
/** 经图片代理把任意格式封面转成 96x96 PNG，这样不用引图片解码库 */
export const buildProxyImageUrl = (url) => {
    if (!url || !url.startsWith('http'))
        return url;
    return `https://images.weserv.nl/?url=${encodeURIComponent(url)}&w=96&h=96&fit=cover&output=png`;
};
/**
 * 手工解码 8bit RGB/RGBA 的 PNG 为 RGBA 像素。
 * @param buffer PNG 文件内容
 * @returns RGBA 像素与尺寸；不是 PNG、位深不是 8 或颜色类型不支持时为 null
 */
export const decodePngToPixels = (buffer) => {
    if (buffer.length < 8 || buffer[0] !== 0x89 || buffer[1] !== 0x50)
        return null;
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idatChunks = [];
    while (offset + 8 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString('ascii', offset + 4, offset + 8);
        const chunkData = buffer.subarray(offset + 8, offset + 8 + length);
        if (type === 'IHDR') {
            width = chunkData.readUInt32BE(0);
            height = chunkData.readUInt32BE(4);
            bitDepth = chunkData[8] ?? 0;
            colorType = chunkData[9] ?? 0;
        }
        else if (type === 'IDAT') {
            idatChunks.push(chunkData);
        }
        else if (type === 'IEND') {
            break;
        }
        offset += 12 + length;
    }
    if (!width || !height || bitDepth !== 8)
        return null;
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
    if (!channels)
        return null;
    const raw = inflateSync(Buffer.concat(idatChunks));
    const stride = width * channels;
    const pixels = Buffer.alloc(width * height * 4);
    const prevRow = Buffer.alloc(stride);
    let rawOffset = 0;
    for (let y = 0; y < height; y++) {
        const filter = raw[rawOffset++] ?? 0;
        const curRow = Buffer.alloc(stride);
        for (let x = 0; x < stride; x++) {
            const val = raw[rawOffset++] ?? 0;
            const a = x >= channels ? curRow[x - channels] ?? 0 : 0;
            const b = prevRow[x] ?? 0;
            const c = x >= channels ? prevRow[x - channels] ?? 0 : 0;
            switch (filter) {
                case 0:
                    curRow[x] = val;
                    break;
                case 1:
                    curRow[x] = (val + a) & 0xff;
                    break;
                case 2:
                    curRow[x] = (val + b) & 0xff;
                    break;
                case 3:
                    curRow[x] = (val + ((a + b) >> 1)) & 0xff;
                    break;
                case 4: {
                    const p = a + b - c;
                    const pa = Math.abs(p - a);
                    const pb = Math.abs(p - b);
                    const pc = Math.abs(p - c);
                    curRow[x] = (val + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
                    break;
                }
            }
        }
        for (let x = 0; x < width; x++) {
            const pi = (y * width + x) * 4;
            const ci = x * channels;
            pixels[pi] = curRow[ci] ?? 0;
            pixels[pi + 1] = curRow[ci + 1] ?? 0;
            pixels[pi + 2] = curRow[ci + 2] ?? 0;
            pixels[pi + 3] = channels === 4 ? curRow[ci + 3] ?? 255 : 255;
        }
        curRow.copy(prevRow);
    }
    return { data: pixels, width, height };
};
/**
 * 拉取封面并解码为 RGBA 像素：先走图片代理（转 PNG），失败再试原 URL（本身就是 PNG 时能成）。
 * @param imageUrl 封面原始 URL
 * @returns RGBA 像素，两个候选都失败时为 null
 */
export const fetchCoverPixels = async (imageUrl) => {
    const candidates = Array.from(new Set([buildProxyImageUrl(imageUrl), imageUrl].filter(Boolean)));
    for (const candidate of candidates) {
        try {
            const body = await new Networks({
                url: candidate,
                type: 'arraybuffer',
                timeout: 10000,
                headers: { accept: 'image/png,image/apng,image/*,*/*;q=0.8' }
            }).getData();
            const decoded = decodePngToPixels(Buffer.from(body));
            if (decoded)
                return decoded.data;
        }
        catch (error) {
            kkkLogger.debug(`[Render] 封面智能主题取图失败，尝试候选图: ${candidate}`, error);
        }
    }
    return null;
};
/**
 * 解析模板应使用的明暗主题。
 * 只有智能主题且路由在 {@link SMART_THEME_PATHS} 里才取封面；其余一律 `Common.useDarkTheme()`。
 * @param path 渲染路由
 * @param data 渲染数据
 * @returns 是否使用深色主题
 */
export const resolveRenderTheme = async (path, data) => {
    if (Config.app.Theme === 3 && SMART_THEME_PATHS.has(path)) {
        const coverUrl = getCoverUrl(path, data);
        if (coverUrl) {
            const pixels = await fetchCoverPixels(coverUrl);
            const decision = pixels ? decideCoverTheme(pixels) : null;
            if (decision) {
                kkkLogger.info(`[Render] 封面智能主题: ${path} -> ${decision.useDarkTheme ? '深色' : '浅色'} ` +
                    `(luma=${decision.averageLuma.toFixed(2)}, dark=${decision.darkRatio.toFixed(2)}, ` +
                    `bright=${decision.brightRatio.toFixed(2)}, vivid=${decision.vividRatio.toFixed(2)})`);
                return decision.useDarkTheme;
            }
            kkkLogger.warn(`[Render] 封面智能主题: ${path} 封面取色失败，回退到按时间自动 (封面: ${coverUrl})`);
        }
    }
    return Common.useDarkTheme();
};
