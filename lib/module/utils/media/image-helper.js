import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import axios, {} from 'axios';
import { currentMediaCacheManager, resolveEffectiveRemoveCache } from '../cache/media-scope.js';
import { getCurrentCacheManager } from '../cache/runtime.js';
import Common, {} from '../host/Common.js';
import Config, { resolveProxy } from '../config/Config.js';
import { runWithDownloadSlot } from '../Network/DownloadBudget.js';
import { RequestTimeoutError, runWithRequestGuard } from '../Network/request-guard.js';
import { getErrorMessage } from '../primitives/error-message.js';
import { sanitizeFilenameSegment } from './filename.js';
import { baseHeaders } from '../Network/index.js';
import { kkkLogger } from '../primitives/logger.js';
const IMAGE_EXT_RE = /\.(jpg|jpeg|png|gif|webp|bmp)$/i;
// 这里只清洗标题本身，扩展名由 getExtension 单独决定，所以用 segment 版；清洗规则（含 shell 元字符）统一在 utils/media/filename.ts，理由见那里的说明
const sanitizeFilename = (filename) => sanitizeFilenameSegment(filename, 50, 'image');
const getExtension = (imageUrl) => {
    try {
        const ext = path.extname(new URL(imageUrl).pathname);
        if (IMAGE_EXT_RE.test(ext))
            return ext;
    }
    catch {
        // URL 解析失败时使用默认扩展名。
    }
    return '.jpg';
};
const buildImageFilePath = (imageUrl, title, index) => {
    const ext = getExtension(imageUrl);
    const suffix = index === undefined ? '' : `_${index}`;
    const basename = resolveEffectiveRemoveCache()
        ? `tmp_${Date.now()}_${randomUUID()}${suffix}`
        : `${sanitizeFilename(title)}${suffix}`;
    return path.join(Common.tempDri.images, `${basename}${ext}`);
};
const downloadImageBuffer = async (imageUrl, headers = {}, context) => {
    if (imageUrl.startsWith('base64://'))
        return Buffer.from(imageUrl.replace(/^base64:\/\//, ''), 'base64');
    if (/^data:image\/\w+;base64,/.test(imageUrl)) {
        return Buffer.from(imageUrl.replace(/^data:image\/\w+;base64,/, ''), 'base64');
    }
    if (fs.existsSync(imageUrl))
        return await fs.promises.readFile(imageUrl);
    // 记入所属平台的连接预算：processImageUrls 是 Promise.all 全量展开的，一个 30 图的图集在这里会一次性开 30 条连接，额度由桶统一压住
    const download = async (signal) => {
        const response = await runWithDownloadSlot(async () => await axios.get(imageUrl, {
            responseType: 'arraybuffer',
            timeout: Config.request?.timeout || 30000,
            maxRedirects: 5,
            headers: { ...baseHeaders, ...headers },
            proxy: resolveProxy(Config.request?.proxy),
            signal
        }), { signal });
        signal?.throwIfAborted();
        return Buffer.from(response.data);
    };
    if (!context)
        return await download();
    let pending;
    let requestSignal;
    try {
        return await runWithRequestGuard(signal => {
            requestSignal = signal;
            pending = download(signal);
            return pending;
        }, { timeoutMs: 120000, maxRetries: 0, signal: context.signal });
    }
    catch (error) {
        await pending?.catch(() => { });
        context.signal.throwIfAborted();
        if (requestSignal?.aborted && requestSignal.reason === error && error instanceof RequestTimeoutError)
            context.onDownloadTimeout?.();
        throw error;
    }
};
const scheduleImageDelete = (filePath) => {
    if (!resolveEffectiveRemoveCache())
        return;
    if (currentMediaCacheManager()?.isManaged(filePath) ||
        getCurrentCacheManager()?.isManaged(filePath) ||
        (typeof Common.isOrphanManagedMediaFile === 'function' && Common.isOrphanManagedMediaFile(filePath))) {
        return;
    }
    let expectedIdentity;
    if (typeof Common.captureLegacyFileIdentity === 'function') {
        expectedIdentity = Common.captureLegacyFileIdentity(filePath);
    }
    else {
        const stat = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
        if (!stat?.isFile())
            return;
        const { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size } = stat;
        expectedIdentity = { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size };
    }
    if (!expectedIdentity)
        return;
    setTimeout(() => {
        Common.removeFile(filePath, true, expectedIdentity).catch((error) => {
            kkkLogger.debug(`[ImageHelper] 删除临时图片失败: ${getErrorMessage(error)}`);
        });
    }, 10 * 60 * 1000);
};
/** 图片发送方式：`upload` 节优先，`app` 节是旧位置，都没配按 `url` */
export const resolveImageSendMode = () => Config.upload?.imageSendMode || Config.app?.imageSendMode || 'url';
export const processImageUrl = async (imageUrl, title, index, headers = {}, context) => {
    context?.signal.throwIfAborted();
    if (!imageUrl)
        return imageUrl;
    const mode = resolveImageSendMode();
    if (mode === 'url' || imageUrl.startsWith('base64://') || imageUrl.startsWith('file://'))
        return imageUrl;
    try {
        if (mode === 'base64' && fs.existsSync(imageUrl)) {
            const stats = await fs.promises.stat(imageUrl);
            context?.signal.throwIfAborted();
            if (!Common.canEncodeBase64(stats.size)) {
                kkkLogger.warn('[ImageHelper] 图片 base64 编码将超过字符串长度上限，尝试使用本地文件路径');
                return `file://${imageUrl}`;
            }
        }
        const buffer = await downloadImageBuffer(imageUrl, headers, context);
        context?.signal.throwIfAborted();
        if (mode === 'base64') {
            if (Common.canEncodeBase64(buffer.length))
                return `base64://${buffer.toString('base64')}`;
            kkkLogger.warn('[ImageHelper] 图片 base64 编码将超过字符串长度上限，尝试使用本地文件路径');
        }
        const filePath = buildImageFilePath(imageUrl, title, index);
        context?.signal.throwIfAborted();
        await Common.mkdir(path.dirname(filePath));
        context?.signal.throwIfAborted();
        const managed = resolveEffectiveRemoveCache() && Boolean(context?.onTempFile);
        if (managed)
            context?.onTempFile?.(filePath);
        if (mode === 'base64') {
            try {
                await fs.promises.writeFile(filePath, buffer);
            }
            finally {
                if (!managed)
                    scheduleImageDelete(filePath);
            }
        }
        else {
            await fs.promises.writeFile(filePath, buffer);
            if (!managed)
                scheduleImageDelete(filePath);
        }
        context?.signal.throwIfAborted();
        return `file://${filePath}`;
    }
    catch (error) {
        context?.signal.throwIfAborted();
        kkkLogger.warn(`[ImageHelper] 图片处理失败，回退原始地址: ${getErrorMessage(error)}`);
        return imageUrl;
    }
};
export const processImageUrls = async (imageUrls, title, headers = {}, context) => {
    context?.signal.throwIfAborted();
    const pending = (imageUrls || []).map(async (url, index) => await processImageUrl(url, title, index, headers, context));
    if (!context)
        return await Promise.all(pending);
    const results = await Promise.allSettled(pending);
    context.signal.throwIfAborted();
    return results.map(result => {
        if (result.status === 'rejected')
            throw result.reason;
        return result.value;
    });
};
