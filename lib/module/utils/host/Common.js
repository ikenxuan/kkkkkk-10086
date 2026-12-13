import { constants } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { registerDisposer } from '../../hot-reload/index.js';
import path, { join, sep } from 'node:path';
import { TempPath } from '../../../dir.js';
import { currentMediaDirectories, currentMediaCacheManager, resolveEffectiveRemoveCache } from '../cache/media-scope.js';
import { getCurrentCacheManager } from '../cache/runtime.js';
import { resolveUseDarkTheme } from '../render/theme-decision.js';
import Config from '../config/Config.js';
import { getErrorMessage } from '../primitives/error-message.js';
import { Networks } from '../Network/index.js';
import Version from '../diagnostics/Version.js';
import { SUPPORTED_PLATFORM_REGISTRY, buildPlatformRoutePattern } from '../../platform/supported-links.js';
import { isRecord } from '../primitives/record.js';
import { kkkLogger } from '../primitives/logger.js';
import { resolveBotAdapter } from '../ErrorHandler/adapter.js';
import { readImageSize } from '../media/image-header.js';
/** 扫码每像素的峰值字节数，按格式取 v3 实测最大值（JPEG 16.58、PNG 31.93、WebP 30.45 向上取整）；是实测值不是证明过的上界 */
const QR_SCAN_BYTES_PER_PIXEL = { png: 32, jpeg: 17, webp: 32 };
/** 扫码排队上限，不含正在扫的那一次：最多 8 个排队 + 1 个在扫，同时到 10 份时第 10 份不识别 */
const QR_SCAN_MAX_WAITING = 8;
export const captureLegacyFileIdentity = (filePath) => {
    const stat = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile())
        return undefined;
    const { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size } = stat;
    return { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size };
};
export const matchesLegacyFileIdentity = (filePath, expected) => {
    const current = captureLegacyFileIdentity(filePath);
    return current !== undefined && current.dev === expected.dev && current.ino === expected.ino &&
        current.birthtimeNs === expected.birthtimeNs && current.ctimeNs === expected.ctimeNs &&
        current.mtimeNs === expected.mtimeNs && current.size === expected.size;
};
/** 离线识别磁盘上的受管媒体工作区文件，避免无存活 manager 窗口下被直接 unlink 或触发懒建 */
export const isOrphanManagedMediaFile = (filePath) => {
    if (!filePath)
        return false;
    let current = path.dirname(path.resolve(filePath));
    for (;;) {
        if (/^media-[a-zA-Z0-9-]+$/.test(path.basename(current))) {
            try {
                const metaPath = join(current, '.kkk-cache.json');
                const metaStat = fs.lstatSync(metaPath, { throwIfNoEntry: false });
                if (metaStat?.isFile() && metaStat.size <= 4096) {
                    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                    if (isRecord(parsed) &&
                        parsed.version === 2 &&
                        parsed.kind === 'media' &&
                        typeof parsed.workspaceNonce === 'string' &&
                        /^[a-zA-Z0-9_-]+$/.test(parsed.workspaceNonce)) {
                        const ownerPath = join(path.dirname(current), '.kkkkkk-10086-control', parsed.workspaceNonce, 'owner.json');
                        if (fs.lstatSync(ownerPath, { throwIfNoEntry: false })?.isFile() === true)
                            return true;
                    }
                }
            }
            catch {
                // 元数据不可读时继续向上检查外层祖先目录
            }
        }
        const parent = path.dirname(current);
        if (parent === current)
            return false;
        current = parent;
    }
};
/** 预览登记的条数上限；`removeCache` 关着时条目没有 `expireAt`，只能靠它封顶 */
const MAX_VIDEO_PREVIEWS = 256;
// 与宿主 rule[] 同一套路由粗筛，平台开关不在这里看：引用/二维码只判「像不像可解析内容」，真正的判定在解析入口
const supportedLinkPatterns = SUPPORTED_PLATFORM_REGISTRY.map(buildPlatformRoutePattern);
const hasSupportedLink = (text) => supportedLinkPatterns.some(pattern => pattern.test(text));
/**
 * 判断 URL 是否可安全拉取：仅允许 http(s)，且主机不是本机/内网地址。
 * 用于拦截引用消息里伪装成图片地址的内网探测（localhost、私网 IP 字面量等）。
 * @remarks 不校验域名解析结果 —— 攻击者若控制 DNS 直接用自己的服务器即可，此处只挡内网字面量。
 */
const isSafePublicHttpUrl = (url) => {
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
        return false;
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
        const octets = ipv4.slice(1).map(Number);
        if (octets.some((value) => value > 255))
            return false;
        const [first, second = 0] = octets;
        if (first === 0 || first === 10 || first === 127)
            return false;
        if (first === 169 && second === 254)
            return false;
        if (first === 172 && second >= 16 && second <= 31)
            return false;
        if (first === 192 && second === 168)
            return false;
        if (first === 100 && second >= 64 && second <= 127)
            return false;
        return true;
    }
    if (host.startsWith('[') && host.endsWith(']')) {
        const value = host.slice(1, -1);
        if (value === '::' || value === '::1')
            return false;
        // URL 会把 [::ffff:127.0.0.1] 规范成 [::ffff:7f00:1]，上面的 IPv4 字面量判断接不住
        if (value.startsWith('::ffff:'))
            return false;
        const firstGroup = value.split(':')[0] ?? '';
        if (/^fe[89ab]/i.test(firstGroup))
            return false;
        if (/^f[cd]/i.test(firstGroup))
            return false;
    }
    return true;
};
class Tools {
    traditionalDirectories;
    videoPreviews = new Map();
    /** 串行扫码的队尾；`undefined` 表示此刻没有扫码在跑 */
    qrScanTail;
    /** 排队中、尚未开始扫的份数，满 `QR_SCAN_MAX_WAITING` 时新来的不扫 */
    qrScanWaiting = 0;
    constructor() {
        const defaultPath = join(TempPath, Version.pluginName);
        this.traditionalDirectories = {
            default: defaultPath,
            video: join(defaultPath, 'kkkdownload', 'video') + sep,
            images: join(defaultPath, 'kkkdownload', 'images') + sep
        };
        registerDisposer('videoPreviews', () => this.videoPreviews.clear());
    }
    get tempDri() {
        const directories = currentMediaDirectories();
        return directories ? { default: this.traditionalDirectories.default, ...directories } : this.traditionalDirectories;
    }
    /**
     * 登记一个可预览的视频，签发访问令牌；顺手淘汰已过期、已删除与超出条数上限的旧登记。
     * @param filePath 视频文件绝对路径
     * @param removeCache 文件是否会在 TTL 到期后被删
     * @param ttlMs 预览状态的生存时间（毫秒）
     * @param manager 受管文件所属代的缓存管理器
     * @returns 登记后的预览状态；`token` 是对外寻址句柄，文件不合规时为 `undefined`
     */
    registerVideoPreview(filePath, removeCache = resolveEffectiveRemoveCache(), ttlMs = 10 * 60 * 1000, manager) {
        const identity = this.readPreviewIdentity(filePath, manager);
        if (!identity)
            return undefined;
        const filename = path.basename(identity.filePath);
        const createdAt = Date.now();
        // 同一文件重复登记复用原令牌、只刷新生存期，不然同一个文件会有好几个入口
        const token = this.findPreviewByIdentity(identity)?.token ?? randomBytes(8).toString('hex');
        for (const entry of this.videoPreviews.values()) {
            if (entry.filePath === identity.filePath && entry.token !== token)
                entry.removedAt = createdAt;
        }
        const info = {
            ...identity,
            token,
            filename,
            removeCache: Boolean(removeCache),
            createdAt,
            expireAt: removeCache ? createdAt + ttlMs : undefined
        };
        // delete 再 set：Map 按插入顺序迭代，重复登记的要挪到队尾，否则下面会把刚刷新过的当成最旧的淘汰掉
        this.videoPreviews.delete(token);
        this.videoPreviews.set(token, info);
        // 清理放在复用令牌之后：反过来的话，同一文件过期后重新登记会换新令牌，已打开的预览页就断了
        for (const [key, entry] of this.videoPreviews) {
            if (entry.removedAt !== undefined || (entry.expireAt !== undefined && entry.expireAt < createdAt))
                this.videoPreviews.delete(key);
        }
        for (const key of this.videoPreviews.keys()) {
            if (this.videoPreviews.size <= MAX_VIDEO_PREVIEWS)
                break;
            this.videoPreviews.delete(key);
        }
        return info;
    }
    /**
     * @param token 预览令牌
     * @returns 命中的预览状态；没登记过的令牌为 `undefined`
     */
    getVideoPreview(token) {
        return this.videoPreviews.get(token);
    }
    /** 按文件与工作区身份反查，只供登记时复用令牌，不能拿来对外寻址 */
    findPreviewByIdentity(identity) {
        for (const info of this.videoPreviews.values()) {
            if (this.samePreviewIdentity(info, identity))
                return info;
        }
        return undefined;
    }
    previewLocation(filePath, manager) {
        const absolute = path.resolve(filePath);
        const workspaceIdentity = manager?.getMediaWorkspaceIdentity(absolute);
        const videoRoot = workspaceIdentity ? join(workspaceIdentity.path, 'video') : this.traditionalDirectories.video;
        const relative = path.relative(videoRoot, absolute);
        if (!relative || relative === '..' || relative.startsWith(`..${sep}`) || path.isAbsolute(relative))
            return undefined;
        return { filePath: absolute, workspaceIdentity };
    }
    readPreviewIdentity(filePath, manager) {
        try {
            const location = this.previewLocation(filePath, manager);
            if (!location)
                return undefined;
            const stat = fs.statSync(location.filePath, { bigint: true });
            if (!stat.isFile())
                return undefined;
            const { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size } = stat;
            return { ...location, fileIdentity: { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size } };
        }
        catch {
            return undefined;
        }
    }
    samePreviewIdentity(first, second) {
        return first.filePath === second.filePath && first.workspaceIdentity?.path === second.workspaceIdentity?.path &&
            first.workspaceIdentity?.nonce === second.workspaceIdentity?.nonce &&
            ['dev', 'ino', 'birthtimeNs', 'ctimeNs', 'mtimeNs', 'size'].every(key => first.fileIdentity[key] === second.fileIdentity[key]);
    }
    markVideoPreviewRemoved(token) {
        const info = this.videoPreviews.get(token);
        if (info)
            info.removedAt = Date.now();
    }
    /**
     * 令牌 → 可以安全读的视频绝对路径。
     *
     * 只认登记过的令牌：以前按文件名寻址且未登记时回落到临时目录，等于临时目录里谁的文件都能按名字拉走。
     * @param token 预览令牌
     * @param manager 受管文件所属代的缓存管理器
     * @param fallback 已打开 SSE 在登记被淘汰后保留的原记录
     * @returns 校验通过的绝对路径；令牌没登记、路径越界、文件缺失或身份变化时为 `null`
     */
    validateVideoRequest(token, manager, fallback) {
        if (!token)
            return null;
        const previewInfo = this.getVideoPreview(token) ?? fallback;
        if (!previewInfo)
            return null;
        const identity = this.readPreviewIdentity(previewInfo.filePath, manager);
        return identity && this.samePreviewIdentity(previewInfo, identity) ? identity.filePath : null;
    }
    async openVideoPreview(token, manager) {
        const info = this.getVideoPreview(token);
        if (!info)
            return undefined;
        let handle;
        let release = () => Promise.resolve();
        let handedOff = false;
        try {
            const location = this.previewLocation(info.filePath, manager);
            if (!location)
                return undefined;
            if (info.workspaceIdentity) {
                if (!manager)
                    return undefined;
                release = await manager.retainFile(info.filePath, info.workspaceIdentity.nonce);
            }
            handle = await fs.promises.open(info.filePath, 'r');
            const stat = await handle.stat({ bigint: true });
            if (!stat.isFile() || !this.samePreviewIdentity(info, { ...location, fileIdentity: stat }))
                return undefined;
            handedOff = true;
            return { handle, size: Number(stat.size), release };
        }
        catch {
            return undefined;
        }
        finally {
            if (!handedOff) {
                try {
                    await handle?.close();
                }
                finally {
                    await release();
                }
            }
        }
    }
    async tryScanImageQrCode(image, source = '消息图片') {
        if (!image)
            return null;
        try {
            kkkLogger.debug(`检测到${source}，尝试识别二维码`);
            const buffer = await this.getImageBuffer(image);
            if (!buffer)
                return null;
            const size = readImageSize(buffer);
            if (size) {
                const peak = size.width * size.height * QR_SCAN_BYTES_PER_PIXEL[size.format];
                const limit = os.totalmem() / 2;
                if (peak > limit) {
                    kkkLogger.warn(`${source}尺寸 ${size.width}×${size.height}，识别二维码预计占用 ${Math.round(peak / 1048576)}MB，超过本机内存的一半（${Math.round(limit / 1048576)}MB），跳过识别`);
                    return null;
                }
            }
            // 只在真要扫码时才加载，常驻要占十几 MB
            const { scan } = await import('@ikenxuan/qrcode');
            if (this.qrScanWaiting >= QR_SCAN_MAX_WAITING) {
                kkkLogger.debug(`${source}二维码识别排队已满（${QR_SCAN_MAX_WAITING} 个在等），跳过识别`);
                return null;
            }
            const prev = this.qrScanTail;
            if (prev)
                this.qrScanWaiting++;
            const run = prev
                ? prev.then(() => { this.qrScanWaiting--; return scan(buffer); })
                : scan(buffer);
            const tail = run.catch(() => undefined);
            this.qrScanTail = tail;
            let qrContent;
            try {
                qrContent = await run;
            }
            finally {
                if (this.qrScanTail === tail)
                    this.qrScanTail = undefined;
            }
            if (qrContent && hasSupportedLink(qrContent)) {
                kkkLogger.debug(`从${source}二维码中识别到支持的平台链接: ${qrContent}`);
                return qrContent;
            }
            if (qrContent)
                kkkLogger.debug(`识别到二维码内容但不是支持的平台: ${qrContent}`);
        }
        catch (error) {
            kkkLogger.warn(`识别${source}二维码失败: ${getErrorMessage(error)}`);
        }
        return null;
    }
    async getImageBuffer(image) {
        if (!image)
            return null;
        if (Buffer.isBuffer(image))
            return image;
        if (typeof image !== 'string')
            return null;
        if (image.startsWith('base64://'))
            return Buffer.from(image.replace(/^base64:\/\//, ''), 'base64');
        if (/^data:image\/\w+;base64,/.test(image)) {
            return Buffer.from(image.replace(/^data:image\/\w+;base64,/, ''), 'base64');
        }
        if (/^https?:\/\//i.test(image)) {
            if (!isSafePublicHttpUrl(image)) {
                kkkLogger.warn(`图片地址不是公网 http(s) 链接，跳过二维码识别: ${image}`);
                return null;
            }
            const data = await new Networks({ url: image, type: 'arraybuffer' }).getData();
            return Buffer.from(data);
        }
        if (fs.existsSync(image))
            return await fs.promises.readFile(image);
        return null;
    }
    async extractMessageText(messages, source = '消息') {
        let fallback = '';
        for (const msg of normalizeMessageSegments(messages)) {
            if (typeof msg === 'string') {
                const markdownText = await this.extractMarkdownText(msg, source);
                if (markdownText)
                    return markdownText;
                if (msg && hasSupportedLink(msg))
                    return msg;
                fallback ||= msg;
                continue;
            }
            if (msg.type === 'text' || msg.type === 'json') {
                const data = isRecord(msg.data) ? msg.data : undefined;
                const text = msg.text || (typeof msg.data === 'string' ? msg.data : '') || data?.text || data?.data || '';
                const normalized = typeof text === 'string' ? text : '';
                const markdownText = await this.extractMarkdownText(normalized, source);
                if (markdownText)
                    return markdownText;
                if (normalized && hasSupportedLink(normalized))
                    return normalized;
                fallback ||= normalized;
            }
            if (msg.type === 'image') {
                const data = isRecord(msg.data) ? msg.data : undefined;
                // 同一个地址常在 file 与 url 里各出现一次，按值去重免得重复下载解码；Buffer 按引用去重，不比内容
                const images = new Set([msg.file, msg.url, data?.file, data?.url].filter(Boolean));
                for (const image of images) {
                    const qrResult = await this.tryScanImageQrCode(image, source);
                    if (qrResult)
                        return qrResult;
                }
            }
        }
        return fallback;
    }
    async extractMarkdownText(text, source) {
        if (!text)
            return '';
        let content = text;
        try {
            const parsed = JSON.parse(text);
            if (isRecord(parsed) && parsed.type === 'markdown' && isRecord(parsed.data) && typeof parsed.data.content === 'string') {
                content = parsed.data.content;
            }
        }
        catch {
            // 普通文本不需要 JSON 解析
        }
        const imageRegex = /!\[.*?\]\((.*?)\)/g;
        let match;
        while ((match = imageRegex.exec(content)) !== null) {
            const image = match[1];
            if (!image)
                continue;
            const qrResult = await this.tryScanImageQrCode(image, `${source}中的 markdown 图片`);
            if (qrResult)
                return qrResult;
        }
        return content === text ? '' : content;
    }
    /**
     * 事件上有没有任何一种引用信号；imageQrCode 靠它零 IO 交还宿主。
     * `msg_elements` 判长度不判真值：QQBot-Plugin 对每条消息都写 `event.msg_elements || []`。
     * @param event 事件对象
     * @returns 四条引用分支任一入口条件成立时 true
     */
    hasQuoteSignal(event) {
        const legacyEvent = event;
        if (event.reply_id || event.source)
            return true;
        if (Array.isArray(legacyEvent.msg_elements) && legacyEvent.msg_elements.length > 0)
            return true;
        return normalizeMessageSegments(event.message).some(msg => typeof msg !== 'string' && msg.type === 'reply');
    }
    async getReplyMessage(event) {
        const legacyEvent = event;
        const botAdapter = resolveBotAdapter(event);
        const messages = normalizeMessageSegments(event.message);
        const currentMessageText = await this.extractMessageText(messages, '当前消息');
        if (currentMessageText && hasSupportedLink(currentMessageText))
            return currentMessageText;
        if (Version.BotName === 'TRSS-Yunzai' && event.reply_id && event.getReply) {
            const replyMsg = await event.getReply();
            if (replyMsg) {
                const sourceArray = Array.isArray(replyMsg) ? replyMsg : [replyMsg];
                const replyElements = sourceArray.flatMap(item => isRecord(item) && 'message' in item
                    ? normalizeMessageSegments(item.message)
                    : normalizeMessageSegments(item));
                const replyText = await this.extractMessageText(replyElements, '引用消息');
                if (replyText)
                    event.msg = replyText;
                // 段为空不算拿到：QQBot 本地没存时 getReply 回 `message: []`，被引用的正文只在后面的 msg_elements 里
                if (replyElements.length > 0)
                    return event.msg || '';
            }
        }
        if (botAdapter === 'ICQQ' && event.source) {
            const history = await (event.group || event.friend)?.getChatHistory?.(event.isGroup ? event.source.seq : event.source.time, 1);
            const message = history?.pop()?.message;
            const replyText = await this.extractMessageText(message, '引用消息');
            if (replyText)
                event.msg = replyText;
        }
        if (['LagrangeCore', 'Lagrange.OneBot', 'OneBotv11'].includes(botAdapter)) {
            const replyMsg = messages.find((msg) => typeof msg !== 'string' && msg.type === 'reply');
            if (replyMsg && event.bot?.sendApi) {
                const replyData = await event.bot.sendApi('get_msg', { message_id: replyMsg.id });
                const data = isRecord(replyData) && isRecord(replyData.data) ? replyData.data.message : undefined;
                const replyText = await this.extractMessageText(normalizeMessageSegments(data), '引用消息');
                if (replyText)
                    event.msg = replyText;
            }
        }
        if (botAdapter === 'QQBot') {
            const replyText = await this.extractMessageText(qqbotReplySegments(legacyEvent.msg_elements), '引用消息');
            if (replyText)
                event.msg = replyText;
        }
        return event.msg || '';
    }
    calculateBitrate(targetSizeMB, duration) {
        return (targetSizeMB * 1024 * 1024 * 8) / duration / 1024;
    }
    async getVideoFileSize(filePath) {
        try {
            return (await fs.promises.stat(filePath)).size / (1024 * 1024);
        }
        catch (error) {
            kkkLogger.error('获取文件大小时发生错误:', error);
            throw error;
        }
    }
    canEncodeBase64(byteLength) {
        return 4 * Math.ceil(byteLength / 3) + 'base64://'.length <= constants.MAX_STRING_LENGTH;
    }
    count(count) {
        if (count && count > 10000)
            return (count / 10000).toFixed(1) + '万';
        return count?.toString() || '无法获取';
    }
    async mkdir(dirname) {
        try {
            await fs.promises.mkdir(dirname, { recursive: true });
            return true;
        }
        catch {
            return false;
        }
    }
    captureLegacyFileIdentity(filePath) {
        return captureLegacyFileIdentity(filePath);
    }
    matchesLegacyFileIdentity(filePath, expected) {
        return matchesLegacyFileIdentity(filePath, expected);
    }
    isOrphanManagedMediaFile(filePath) {
        return isOrphanManagedMediaFile(filePath);
    }
    async removeFile(dirname, force = false, expectedIdentity) {
        const scopeManager = currentMediaCacheManager();
        const liveCurrentManager = getCurrentCacheManager();
        if (scopeManager?.isManaged(dirname) || liveCurrentManager?.isManaged(dirname) || isOrphanManagedMediaFile(dirname))
            return true;
        if (!resolveEffectiveRemoveCache() && !force)
            return true;
        // 归一化只给日志看：Linux 上 `\` 是合法文件名字符，拿替换后的路径去 unlink 会删错或删不掉
        const normalizedPath = dirname.replace(/\\/g, '/');
        try {
            if (expectedIdentity && !matchesLegacyFileIdentity(dirname, expectedIdentity))
                return true;
            await fs.promises.unlink(dirname);
            kkkLogger.mark(`缓存文件: ${normalizedPath} 删除成功！`);
            return true;
        }
        catch (error) {
            // 同一文件常有两个删除方（直播预览录完即删、uploadFile 10 分钟后再删一次），文件已不在就是目的已达成，不该记成 error 混进错误卡日志
            if (isRecord(error) && error.code === 'ENOENT')
                return true;
            kkkLogger.error(`缓存文件: ${normalizedPath} 删除失败！`, error);
            return false;
        }
    }
    convertTimestampToDateTime(timestamp) {
        const date = new Date(timestamp * 1000);
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    }
    getCurrentTime() {
        const now = new Date();
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    }
    useDarkTheme() {
        return resolveUseDarkTheme(Config.app.Theme);
    }
    /** 真的等 `ms` 毫秒再 resolve —— 不包 Promise 的 `setTimeout` 会让 `await` 变成零延迟 */
    async sleep(ms) {
        await new Promise(resolve => { setTimeout(resolve, ms); });
    }
}
function normalizeMessageSegments(value) {
    const values = Array.isArray(value) ? value : [value];
    return values.filter((item) => typeof item === 'string' || isRecord(item));
}
/**
 * QQBot 的 `msg_elements` 摊成 `extractMessageText` 认得的候选。
 *
 * QQBot-Plugin 自己在 `pick.js` 上挂了 `getReply`，TRSS 分支进得去，但它只读本地存储：
 * sqlite 才可能命中、redis 下恒为 null，私聊没存时回 `message: []`。所以 `msg_elements`
 * 仍是唯一稳定带着被引用正文的来源，不需要二次拉取。元素是 QQ 原始 payload 的透传（适配器只做
 * `event.msg_elements || []`），所以形状判定只能写在这里：
 *
 * - 文字、官机艾特：`content`
 * - 机器人自己发的图：`content` 里的 markdown `![...](url)`，交给 extractMarkdownText
 * - 用户发的图/语音/视频/文件：`attachments[]`，此时 `content` 是 `<faceType=…>` 或空串
 *
 * faceType 标记必须跳过，不是为了好看：`extractMessageText` 全扫完仍无链接时回第一段非空文字，
 * 而它是非空字符串 —— 不跳过的话「图片表情包」那种 content 与无码图并存的元素
 * 会把标记当成引用正文交出去。attachments 只取图片，扫二维码对语音视频文件没有意义。
 */
function qqbotReplySegments(elements) {
    const segments = [];
    for (const element of Array.isArray(elements) ? elements : []) {
        if (!isRecord(element))
            continue;
        const content = typeof element.content === 'string' ? element.content : '';
        if (content && !content.startsWith('<faceType='))
            segments.push(content);
        for (const attachment of Array.isArray(element.attachments) ? element.attachments : []) {
            if (!isRecord(attachment))
                continue;
            const contentType = typeof attachment.content_type === 'string' ? attachment.content_type : '';
            const url = attachment.url;
            if (contentType.startsWith('image/') && typeof url === 'string' && url) {
                segments.push({ type: 'image', url });
            }
        }
    }
    return segments;
}
export default new Tools();
