import fs from 'fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, parse } from 'node:path';
import { classifyCdnFailure, reportCdnFailure, resolveCdnCandidates } from '../Network/CdnRegistry.js';
import { Networks, baseHeaders } from '../Network/index.js';
import { beginMediaUse, currentMediaCacheManager, currentMediaDirectories, resolveEffectiveRemoveCache } from '../cache/media-scope.js';
import { getCurrentCacheManager } from '../cache/runtime.js';
import Version from '../diagnostics/Version.js';
import Config from '../config/Config.js';
import { sanitizeFilename } from '../media/filename.js';
import { getErrorMessage } from '../primitives/error-message.js';
import { isRecord } from '../primitives/record.js';
import { wasMessageSent } from '../primitives/send-result.js';
import { kkkLogger } from '../primitives/logger.js';
import { resolveBotAdapter } from '../ErrorHandler/adapter.js';
import { withVideoWait } from '../parse/ParseScheduler.js';
import { withOneBotVideoScope } from '../../../runtime/onebot-video.js';
import Common, {} from './Common.js';
export const withVideoSend = (target, kind, operation) => withVideoWait(() => withOneBotVideoScope(target, kind, operation));
const defaultUploadFileDependencies = {
    resolveBotAdapter
};
const toMessageTarget = (value) => isRecord(value) ? value : undefined;
/**
 * 读取首个发送结果的原始 message_id，拿不到可引用的 id 时返回 `undefined`。
 *
 * 必须拆数组：QQBot（wind-trace/Yunzai-QQBot-Plugin index.js:807）的 message_id
 * 是数组，当标量塞进引用元素会拼出坏的引用。
 * 取到的值原样返回、不做 String() 转换——宿主自己也是原样传的
 * （lib/plugins/loader.js:486），OneBot 的 message_id 是数字，所以数字 0 也算有效。
 *
 * @param value 宿主 `sendMsg` / `e.reply` 的原样返回值
 * @returns 可放进引用元素的 id；缺失、空串或拿不到返回值时为 `undefined`
 */
export const readMessageId = (value) => {
    const result = Array.isArray(value) ? value[0] : value;
    const messageId = isRecord(result) ? result.message_id : undefined;
    const id = Array.isArray(messageId) ? messageId[0] : messageId;
    return (typeof id === 'string' && id !== '') || typeof id === 'number' ? id : undefined;
};
/**
 * @param e 消息事件
 * @param videoUrl 视频直链
 * @param [options] 上传参数
 * @returns
 */
const sendVideoUrl = async (e, videoUrl, options) => {
    if (!videoUrl)
        return false;
    const isActiveMessage = options?.active && options?.activeOption;
    const target = isActiveMessage && options?.activeOption?.uin
        ? Bot?.[options.activeOption.uin]?.pickGroup(options.activeOption.group_id)
        : toMessageTarget(e.isGroup ? e.group : e.friend);
    try {
        const videoMessage = segment.video(videoUrl);
        const status = await withVideoSend(isActiveMessage && options?.activeOption ? Bot?.[options.activeOption.uin] : e.bot, 'video', () => isActiveMessage
            ? target?.sendMsg?.(videoMessage || videoUrl)
            : e.reply?.(videoMessage || videoUrl));
        return wasMessageSent(status);
    }
    catch (error) {
        kkkLogger.warn(`视频URL发送失败，回退本地下载上传: ${getErrorMessage(error)}`);
        return false;
    }
};
/**
 * 消息内嵌视频段实测能扛住的体积上限，单位 MB。
 *
 * 实测上限而非协议规定值。不按适配器分档：多数适配器（QQBot 自己也上了分片上传）
 * 都能发到这个量级，而「要不要走群文件」本就该由 `upload.usegroupfile` /
 * `upload.groupfilevalue` 表达，不该由体积强制。
 */
const MESSAGE_SEGMENT_VIDEO_LIMIT_MB = 102;
/**
 * 远程 URL 直发前的体积门：**已知**体积超过消息段上限时才拦。
 *
 * 为什么探不到体积也要放行：`downloadVideo` 开头那次 `getHeaders()` 只是尽力而为 ——
 * 源站不返回 `content-range`（不支持 Range、CDN 抹掉响应头、鉴权失败只回 200 等）时
 * 体积会算成 0。这在实际使用里是**常态而不是异常**，所以 0 只表示「不知道」，
 * 绝不能当成「小」或「大」来用：一旦让未知体积去堵这条路，所有拿不到响应头的源站
 * 都会永久失去远程直发能力，而它们本来是发得出去的。
 *
 * 因此这里的语义被刻意收窄成「我确定它太大」，不确定就一律放行，让 `sendVideoUrl`
 * 照旧去试 —— 它失败会返回 false，调用点的 `&&` 短路自然回落到下载那条路，
 * 兜底一直都在，多试一次的代价远小于误堵一条本来可用的通道。
 *
 * @param sizeInMB 探测到的体积，单位 MB；0 / NaN / 负数都表示「探不到」
 * @returns true 表示「确定装不下」，此时不该再走远程直发
 */
export const isRemoteVideoTooLargeForUrlSend = (sizeInMB) => {
    if (!Number.isFinite(sizeInMB) || sizeInMB <= 0)
        return false;
    return sizeInMB > MESSAGE_SEGMENT_VIDEO_LIMIT_MB;
};
/**
 * 群文件通道用不了时的统一出口：如实报失败，而不是假装发送成功。
 *
 * @param botAdapter 适配器名称
 * @param sizeInMB 没发出去的文件体积，单位 MB
 * @returns 恒为 false，供调用处直接 return
 */
const failGroupFileChannel = (botAdapter, sizeInMB) => {
    kkkLogger.error(`群文件上传通道不可用：${botAdapter} 的当前会话没有对应的上传接口，${sizeInMB.toFixed(1)}MB 的文件未能发出`);
    return false;
};
/**
 * @param e 消息事件
 * @param file 包含本地视频文件信息的对象
 * @param videoUrl 视频直链，无则传空字符串
 * @param [options] 上传参数
 * @returns
 */
export const uploadFile = async (e, file, videoUrl, options, dependencies = defaultUploadFileDependencies) => {
    // 压缩会把 file.filepath 换成产物；源与产物都只由下面的 finally 定时删，早返回和压缩途中抛错也走它
    const sourcePath = file.filepath;
    const releaseHandles = [];
    const acquireManagedFile = async (targetPath) => {
        const scopeManager = currentMediaCacheManager();
        const scopeDirs = currentMediaDirectories();
        const scopeWorkspacePath = scopeDirs ? dirname(scopeDirs.video) : undefined;
        if (scopeManager && scopeWorkspacePath && scopeManager.getMediaWorkspaceIdentity(targetPath)?.path === scopeWorkspacePath) {
            releaseHandles.push(beginMediaUse());
            return;
        }
        const liveCurrentManager = getCurrentCacheManager();
        const retainManager = [liveCurrentManager, scopeManager].find(m => m?.isManaged(targetPath));
        const isOrphanManaged = typeof Common.isOrphanManagedMediaFile === 'function' && Common.isOrphanManagedMediaFile(targetPath);
        if (retainManager !== undefined) {
            releaseHandles.push(await retainManager.retainFile(targetPath));
            return;
        }
        if (isOrphanManaged) {
            throw Object.assign(new Error('CACHE_CLOSED'), { code: 'CACHE_CLOSED' });
        }
    };
    await acquireManagedFile(sourcePath);
    let transcodedPath;
    try {
        let newFileSize = file.totalBytes;
        const isActiveMessage = options?.active && options?.activeOption;
        if (Config.upload?.compress && file.totalBytes > (Config.upload.compresstrigger || 100)) {
            const { mergeFile } = await import('../media/ffmpeg.js');
            const duration = await mergeFile('获取指定视频文件时长', { path: file.filepath, resultPath: '' });
            kkkLogger.warn(logger.yellow(`视频大小 (${file.totalBytes} MB) 触发压缩条件，正在压缩...`));
            const compressMsg = `视频大小 (${file.totalBytes} MB) 触发压缩条件，正在压缩至${Config.upload.compressvalue} MB...`;
            const msg1 = isActiveMessage && options?.activeOption
                ? await Bot?.[options.activeOption.uin]?.pickGroup(options.activeOption.group_id)?.sendMsg(compressMsg)
                : await e.reply(compressMsg);
            const startTime = Date.now();
            const targetBitrate = Common.calculateBitrate(Config.upload.compresstrigger || 80, Number(duration)) * 0.75;
            const compressedPath = await mergeFile('压缩视频', {
                path: file.filepath,
                targetBitrate,
                compatibleOutput: Boolean(options?.forceH264),
                resultPath: join(Common.tempDri.video, `tmp_${Date.now()}_${randomUUID()}.mp4`)
            });
            file.filepath = String(compressedPath);
            if (file.filepath !== sourcePath)
                await acquireManagedFile(file.filepath);
            newFileSize = await Common.getVideoFileSize(file.filepath);
            const compressTime = ((Date.now() - startTime) / 1000).toFixed(1);
            kkkLogger.debug(`压缩完成: ${file.totalBytes.toFixed(1)}MB → ${newFileSize.toFixed(1)}MB`);
            // ICQQ 的 segment 没有 reply 工厂，所以直接构造标准引用元素；这条通知只是附带提示，发不出去也不能拦住后面的视频上传
            try {
                const messageId = readMessageId(msg1);
                const resultMsg = [
                    `压缩完成: ${newFileSize.toFixed(1)}MB，耗时: ${compressTime}秒`,
                    // 宿主类型只声明了字符串 id；这里的断言不做转换，OneBot 的数字 id 原样进引用元素，String() 包一层反而对不上
                    ...(messageId !== undefined ? [{ type: 'reply', id: messageId }] : [])
                ];
                if (isActiveMessage && options?.activeOption) {
                    await Bot?.[options.activeOption.uin]?.pickGroup(options.activeOption.group_id)?.sendMsg(resultMsg);
                }
                else {
                    await e.reply(resultMsg);
                }
            }
            catch (error) {
                kkkLogger.warn(`压缩完成通知发送失败，继续上传视频: ${getErrorMessage(error)}`);
            }
        }
        else if (options?.forceH264 === true) {
            const { transcodeVideoToH264 } = await import('../media/ffmpeg.js');
            const candidatePath = join(Common.tempDri.video, `tmp_h264_${Date.now()}_${randomUUID()}.mp4`);
            const transcoded = await transcodeVideoToH264(sourcePath, candidatePath, {
                deadlineMs: options.deadlineMs,
                signal: options.signal
            });
            if (transcoded) {
                transcodedPath = candidatePath;
                file.filepath = candidatePath;
                await acquireManagedFile(candidatePath);
                newFileSize = await Common.getVideoFileSize(candidatePath);
            }
            else {
                kkkLogger.warn(`ByteVC1 视频转码 H.264 失败，回退发送原视频: ${sourcePath}`);
            }
        }
        const botAdapter = dependencies.resolveBotAdapter(e);
        if (Version.BotName === 'TRSS-Yunzai' && botAdapter === 'LagrangeCore') {
            kkkLogger.warn('TRSS-Yunzai & Lagrange插件暂不支持上传视频，请使用ws链接Lagrange.Onebot');
            return false;
        }
        /**
         * 确定上传方式：调用方的「必须走群文件」优先，其次才是用户配置的偏好。
         *
         * 为什么要尊重调用方传值：那个 true 表达的是**事实**而不是偏好 ——「这个体积塞不进消息段」。
         * 目前只剩 bilibili/push/deliver.ts 一处在传，那是「体积已越过 groupfilevalue 分流线」的分支。
         * 消息段发不出去时，另一个选择不是「发在聊天里」，而是「发不出去」，所以必须尊重。
         * 「我压根不想收这么大的文件」有 `usefilelimit` / `filelimit` 专门表达，不该由这里代劳。
         *
         * 为什么是 `||` 而不是 `??`：
         *   `??` 只在 null / undefined 时回落，可 downloadVideo **总是**传一个算好的布尔值，
         *   小文件那次传的就是 false。用 `??` 会让这个 false 连用户配置一起吃掉：
         *   usegroupfile=true、groupfilevalue=50 时，60MB 的视频（60 < 102，适配器说「不必须」）
         *   会被判成 false 而走消息段，用户设的 50MB 分流线就此失效。
         *   传入的 false 语义是「不强制」，不是「禁止」，所以两个判据取或：
         *   必要性成立、或者用户偏好成立，就走群文件。
         *   显式写 `=== true` 是为了让 undefined 和 false 走同一条路，不依赖真值转换。
         *
         * 结果不要写回 `options.useGroupFile`：仓库里没有任何地方在 uploadFile 返回后读这个字段
         * （调用点传的都是临时字面量对象），写回只会悄悄改写调用方的入参。
         */
        const sendCurrentFile = async (currentPath, currentSize) => {
            const requiredByCaller = options?.useGroupFile === true;
            const preferredByConfig = Boolean(Config.upload?.usegroupfile) && currentSize > (Config.upload?.groupfilevalue || 1536);
            const useGroupFile = requiredByCaller || preferredByConfig;
            let File;
            const useBase64Video = Config.upload.videoSendMode === 'base64' || Config.upload.sendbase64;
            if (useBase64Video && !useGroupFile) {
                if (Common.canEncodeBase64((await fs.promises.stat(currentPath)).size)) {
                    File = `base64://${fs.readFileSync(currentPath).toString('base64')}`;
                    kkkLogger.mark('已开启base64转换...');
                }
                else {
                    File = `file://${currentPath}`;
                    kkkLogger.warn('视频 base64 编码将超过字符串长度上限，尝试使用本地文件路径');
                }
            }
            else {
                File = useGroupFile ? currentPath : `file://${currentPath}`;
            }
            const effectiveRemoveCache = resolveEffectiveRemoveCache();
            const previewManager = [currentMediaCacheManager(), getCurrentCacheManager()].find(m => m?.isManaged(currentPath)) ?? currentMediaCacheManager() ?? getCurrentCacheManager();
            const preview = previewManager !== undefined
                ? Common.registerVideoPreview(currentPath, effectiveRemoveCache, undefined, previewManager)
                : Common.registerVideoPreview(currentPath, effectiveRemoveCache);
            // 预览按随机令牌寻址，不在这里印出来就没人拿得到入口
            if (Config.app.APIServer && preview)
                kkkLogger.mark(`临时预览地址：/kkk/ssr/video/${preview.token}`);
            try {
                const msgType = isActiveMessage ? '主动' : '被动';
                const uploadType = useGroupFile ? '群文件' : '消息';
                kkkLogger.mark(`${msgType}消息: ${currentSize.toFixed(1)}MB 通过${uploadType}上传`);
                const bot = isActiveMessage && options?.activeOption ? Bot?.[options.activeOption.uin] : e.bot;
                const target = isActiveMessage && options?.activeOption?.uin
                    ? Bot?.[options.activeOption.uin]?.pickGroup(options.activeOption.group_id)
                    : toMessageTarget(e.isGroup ? e.group : e.friend);
                if (useGroupFile) {
                    /**
                     * 发之前先确认群文件接口真的存在。
                     *
                     * 三条分支都不能写成可选链（`await target!.fs?.upload?.(File)`）：接口缺失时整句被
                     * 静默吞掉，紧接着照样 `return true` —— 文件没发出去，却向上报成功。
                     * ICQQ 的私聊必然踩中：icqq 里只有 Group 挂着群文件系统（lib/group.d.ts 的
                     * `readonly fs: Gfs`），Friend 上压根没有 fs 这个属性。
                     *
                     * 「通道不可用」必须如实报出来，让日志和返回值都能看见。
                     */
                    if (botAdapter === 'ICQQ') {
                        if (!target?.fs?.upload)
                            return failGroupFileChannel(botAdapter, currentSize);
                        await withVideoSend(bot, 'video-file', () => target.fs.upload(File));
                    }
                    else if (['LagrangeCore', 'OneBotv11', 'Lagrange.OneBot'].includes(botAdapter)) {
                        if (!target?.sendFile)
                            return failGroupFileChannel(botAdapter, currentSize);
                        await withVideoSend(bot, 'video-file', () => target.sendFile(File));
                    }
                    else {
                        if (!target?.sendMsg)
                            return failGroupFileChannel(botAdapter, currentSize);
                        await withVideoSend(bot, 'video-file', () => target.sendMsg(segment.file(File)));
                    }
                    return true;
                }
                else {
                    const status = await withVideoSend(bot, 'video', () => isActiveMessage
                        ? target?.sendMsg?.(segment.video(File) || videoUrl)
                        : e.reply(segment.video(File) || videoUrl));
                    return wasMessageSent(status);
                }
            }
            catch (error) {
                const code = error?.code;
                if (code === 'CACHE_CLOSED' || code === 'CACHE_CLAIMED' || code === 'CACHE_IDENTITY')
                    throw error;
                if (options && options.active === false) {
                    await e.reply?.('视频文件上传失败' + JSON.stringify(error, null, 2));
                }
                kkkLogger.error('视频文件上传错误,' + String(error));
                return false;
            }
        };
        const sent = await sendCurrentFile(file.filepath, newFileSize);
        if (!sent && transcodedPath && file.filepath === transcodedPath) {
            kkkLogger.warn(`转码后视频发送失败，回退尝试发送原视频: ${sourcePath}`);
            file.filepath = sourcePath;
            return await sendCurrentFile(sourcePath, file.totalBytes);
        }
        return sent;
    }
    finally {
        while (releaseHandles.length > 0) {
            const release = releaseHandles.pop();
            if (release)
                await release();
        }
        // 用 if 而不是 `a && b && c` 链：宿主的 logger.info 落到 log4js 的 `Logger.prototype[levelMethod]`，那个函数没有 return，&& 链会在第二项短路、后面的 setTimeout 从来没注册过 —— removeCache 默认是 true，而普通解析路径（downloadVideo -> uploadFile）的缓存视频就靠这一处删，于是只增不减
        if (resolveEffectiveRemoveCache()) {
            for (const filepath of new Set([sourcePath, file.filepath, ...(transcodedPath ? [transcodedPath] : [])])) {
                if (currentMediaCacheManager()?.isManaged(filepath) ||
                    getCurrentCacheManager()?.isManaged(filepath) ||
                    (typeof Common.isOrphanManagedMediaFile === 'function' && Common.isOrphanManagedMediaFile(filepath))) {
                    continue;
                }
                let expectedIdentity;
                if (typeof Common.captureLegacyFileIdentity === 'function') {
                    expectedIdentity = Common.captureLegacyFileIdentity(filepath);
                }
                else {
                    const stat = fs.lstatSync(filepath, { bigint: true, throwIfNoEntry: false });
                    if (!stat?.isFile())
                        continue;
                    const { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size } = stat;
                    expectedIdentity = { dev, ino, birthtimeNs, ctimeNs, mtimeNs, size };
                }
                if (!expectedIdentity)
                    continue;
                kkkLogger.info(`文件 ${filepath} 将在 10 分钟后删除`);
                setTimeout(() => Common.removeFile(filepath, false, expectedIdentity), 10 * 60 * 1000);
            }
        }
    }
};
/**
 * 逐个候选地址探一次体积，返回第一个答上来的响应头。
 *
 * 全都答不上时返回 `undefined` 而不是抛：体积只用来做上传前的准入判断，
 * 探不到就当未知继续走下载 —— 真正的下载还有一轮自己的换地址重试。
 *
 * 顺手把失败的节点报进地址簿：这一次探测的结论对紧接着的下载有用，
 * 下载层排序时就会把这些主机挪到队尾，不用再撞一遍。
 *
 * @param downloadOpt 下载参数，用它的 `video_url` / `candidates` / `resource`
 */
const probeVideoSize = async (downloadOpt) => {
    const candidates = resolveCdnCandidates(downloadOpt.resource ?? '', [downloadOpt.video_url, ...(downloadOpt.candidates ?? [])]);
    const targets = candidates.length > 0 ? candidates : [downloadOpt.video_url];
    for (const url of targets) {
        try {
            // `maxRetries: 0`：探测失败就换下一条候选，而 `getHeaders` 的重试不看状态码，留着默认 3 次会把一条 403 放大成 4 次请求 + 6 秒退避
            const headers = await new Networks({ url, headers: downloadOpt.headers ?? baseHeaders, maxRetries: 0 }).getHeaders();
            return headers;
        }
        catch (error) {
            const kind = classifyCdnFailure(error);
            if (kind !== null)
                reportCdnFailure(url, kind);
            kkkLogger.debug(`[下载] 体积探测失败（${getErrorMessage(error)}），换下一个地址`);
        }
    }
    kkkLogger.debug('[下载] 所有候选地址都没能探到体积，按未知体积继续');
    return undefined;
};
/**
 * 超限文案只有这一份：抖音烧弹幕支线自己也量出了体积，判超限时回的是同一句，两处各写一遍迟早写成两种说法。
 *
 * `filelimit` 由调用点显式传进来，函数不读 `Config`，这样它才是真的纯函数、单测能直接引用它。
 *
 * @param originTitle - 视频文件名；缺失时用固定占位串，与用户实际看到的保持一致
 * @param fileSizeInMB - 已保留两位小数的体积（MB），与判超限的取整口径同源
 * @param filelimit - 用户设定的上限（MB）
 * @returns 可直接发给用户的整句
 */
export const formatVideoLimitMessage = (originTitle, fileSizeInMB, filelimit) => `视频：「${originTitle ?? 'Error: 文件名获取失败'}」大小 (${fileSizeInMB} MB) 超出最大限制（设定值：${filelimit} MB），已取消上传`;
/**
 * 下载后上传到群
 * @param e 事件
 * @param downloadOpt 下载参数
 * @param [uploadOpt] 上传参数
 * @returns
 */
export const downloadVideo = async (e, downloadOpt, uploadOpt) => {
    if (downloadOpt.signal?.aborted)
        return false;
    // 探体积**不能**决定整次解析的生死：它只为上传前的准入判断服务，拿不到时下游有「未知体积」这条分支（`fileSizeContent === 0` 的处理）。所以逐个候选地址探、全答不出就当未知继续走下载（下载层自己还有一轮换地址重试，见 `Networks.attemptDownloadStream`）—— 裸 `getHeaders()` 会在节点回 403 时重试三次然后抛，连下载都没开始整条就炸，表现成「同一个链接有时能解析有时不能」，实际是负载均衡把人随机分到了一个拒绝服务的节点
    const fileHeaders = await probeVideoSize(downloadOpt);
    const fileSizeContent = fileHeaders?.['content-range']?.match(/\/(\d+)/) ? parseInt(fileHeaders['content-range']?.match(/\/(\d+)/)[1], 10) : 0;
    const fileSizeInMB = (fileSizeContent / (1024 * 1024)).toFixed(2);
    const fileSize = parseInt(parseFloat(fileSizeInMB).toFixed(2));
    if (Config.upload.usefilelimit && Config.upload.filelimit && fileSize > Config.upload.filelimit) {
        const message = formatVideoLimitMessage(downloadOpt.title.originTitle, fileSizeInMB, Config.upload.filelimit);
        if (uploadOpt?.active && uploadOpt?.activeOption) {
            await Bot?.[uploadOpt.activeOption.uin]?.pickGroup(uploadOpt.activeOption.group_id)?.sendMsg(message);
        }
        else {
            await e.reply?.(message);
        }
        return false;
    }
    const botAdapter = resolveBotAdapter(e);
    /**
     * 远程 URL 直发的准入判断。体积由函数开头那次 `getHeaders()` 顺带探到，
     * 这里只是把它拿来用，**不会为此再发一次 HTTP 请求**。
     *
     * 体积门只对 `botAdapter === 'QQBot'` 那条**自动**分流生效，对 videoSendMode === 'url' 不生效：
     *   - QQBot 这条是插件替用户做的决定（没人要求过），给它加上体积感知本就是插件的份内事；
     *   - `videoSendMode === 'url'` 是用户自己拨的开关。上限那个数字的实测背景是
     *     「消息段装本地字节」，换成 Lagrange / NapCat 这类适配器发远程直链时是否同样受限，
     *     仓库里没有任何测量支撑。拿一个外推来的上限去悄悄推翻用户的显式配置，
     *     比多试一次失败的发送要糟得多 —— 何况试失败也只是回落到下载那条路，兜底一直都在。
     *
     * 顺带得到一个逃生口：QQBot 用户若觉得这道门判错了（自家源站的大视频其实发得出去），
     * 把 videoSendMode 设成 url 就能显式绕开它，不必改代码。
     */
    const remoteUrlRequestedByUser = Config.upload.videoSendMode === 'url';
    const blockedBySize = !remoteUrlRequestedByUser && isRemoteVideoTooLargeForUrlSend(parseFloat(fileSizeInMB));
    const canSendRemoteVideo = downloadOpt.video_url && !uploadOpt?.forceLocal && !uploadOpt?.forceH264 && !Config.upload.compress && !blockedBySize && (botAdapter === 'QQBot' || remoteUrlRequestedByUser);
    if (blockedBySize) {
        kkkLogger.mark(`视频大小 (${fileSizeInMB} MB) 超出 ${botAdapter} 消息段上限，跳过URL直发，改走下载上传`);
    }
    else if (canSendRemoteVideo && fileSizeContent === 0) {
        // 探不到体积是常态（源站不给 content-range）不是异常，所以用 debug 而不是 warn；留这条是为了日后排查「这么大的视频怎么还走了URL直发」时有迹可循
        kkkLogger.debug('视频体积未知（未取到 content-range），仍尝试远程URL直发');
    }
    if (canSendRemoteVideo && await sendVideoUrl(e, downloadOpt.video_url, uploadOpt)) {
        kkkLogger.mark(`视频大小 (${fileSizeInMB} MB) 已通过URL发送，跳过本地下载`);
        return true;
    }
    // 调用方的时间戳只到毫秒，两条下载同一毫秒开始就撞名，后到的那条会被 download-pipeline 当成断点续传、接着别人的字节写；后缀插在扩展名前，调用方给的 .mp4 仍在末尾
    const tempName = parse(downloadOpt.title.timestampTitle || 'temp');
    // 下载文件。备用地址要一路带下去 —— 这里是绝大多数视频下载的入口，漏了它就等于只有 downloadMergedStream 那一条路享受到换地址重试
    let res = await withVideoWait(() => downloadFile(downloadOpt.video_url, {
        title: resolveEffectiveRemoveCache() ? `${tempName.name}_${randomUUID()}${tempName.ext}` : processFilename(downloadOpt.title.originTitle || 'video', 50),
        headers: downloadOpt.headers || baseHeaders,
        isLiveStream: downloadOpt.isLiveStream,
        liveStreamMaxSize: downloadOpt.liveStreamMaxSize,
        liveStreamMaxDurationMs: downloadOpt.liveStreamMaxDurationMs,
        candidates: downloadOpt.candidates,
        resource: downloadOpt.resource,
        probeCdn: downloadOpt.probeCdn,
        signal: downloadOpt.signal
    }));
    res = { ...res, ...downloadOpt.title };
    res.totalBytes = Number((res.totalBytes / (1024 * 1024)).toFixed(2));
    // 下完的那一刻正好超时：守卫已判失败，这时再上传就是一条没人等的孤儿消息；uploadFile 一旦交给适配器就取消不了，只能在这里拦
    if (downloadOpt.signal?.aborted)
        return false;
    // 体积不强制走群文件：多数适配器（QQBot 也上了分片上传）都能发到这个量级，走不走群文件交给 uploadFile 按 usegroupfile / groupfilevalue 决定，也就是只听用户偏好
    return await uploadFile(e, res, downloadOpt.video_url, uploadOpt);
};
/**
 * @param videoUrl 下载地址
 * @param opt 配置选项，包括标题、请求头、直播流选项、取消信号等
 * @returns 返回一个包含文件路径和总字节数的对象
 * @throws `opt.signal` 已取消或下载途中被取消时抛出它的 reason
 */
export const downloadFile = async (videoUrl, opt) => {
    opt.signal?.throwIfAborted();
    const startTime = Date.now();
    // 进度回调挂在 axios stream 的 data 事件上，一个 50MB 的视频能触发几百上千次；两个游标都是这次下载私有的，跨下载共享会让第二个文件的开头几十个百分点不打印
    let lastPct = -1;
    let lastPulseAt = 0;
    const { filepath, totalBytes } = await new Networks({
        url: videoUrl,
        headers: opt.headers ?? baseHeaders,
        filepath: join(Common.tempDri.video, opt.title),
        timeout: 30000,
        signal: opt.signal
    }).downloadStream((downloadedBytes, totalBytes, isLiveStream) => {
        const elapsed = Math.max(0.1, (Date.now() - startTime) / 1000);
        const downloaded = Math.max(0, downloadedBytes || 0);
        const speedNum = downloaded / elapsed / 1048576;
        const speed = speedNum >= 0.1 ? speedNum.toFixed(1) : speedNum.toFixed(2);
        const dlMB = (downloaded / 1048576).toFixed(1);
        const color = Version.BotName === 'TRSS-Yunzai'
            ? (c) => logger.hex(c)
            : (c) => logger.chalk?.hex(c) ?? logger.hex(c);
        const barLen = 45;
        const isValidTotal = typeof totalBytes === 'number' && !isNaN(totalBytes) && isFinite(totalBytes) && totalBytes > 1 && totalBytes !== -1;
        if (!isValidTotal) {
            // 总大小未知就算不出百分点，而这条脉冲条本来也只表示「还活着」，所以按 1 秒心跳节流：按整 MB 节流的话，慢速直播流可能几分钟不动一次，看着像卡死
            const now = Date.now();
            if (now - lastPulseAt < 1000)
                return;
            lastPulseAt = now;
            const pulse = Math.sin(elapsed * 2) * 0.5 + 0.5;
            const fillCount = Math.floor(pulse * barLen * 0.6) + Math.floor(barLen * 0.2);
            const anim = '█'.repeat(fillCount) + '░'.repeat(barLen - fillCount);
            kkkLogger.info(`⬇️  ${opt.title} [${anim}] ${color('#00BFFF')(dlMB)} MB | ${speed} MB/s 下载中...\r`);
        }
        else {
            const pct = Math.min(100, Math.max(0, downloaded / totalBytes * 100));
            const pctInt = Math.floor(pct);
            if (pctInt === lastPct)
                return;
            lastPct = pctInt;
            const fill = Math.floor(pct / 100 * barLen);
            const bar = `[${'█'.repeat(Math.max(0, fill))}${'░'.repeat(Math.max(0, barLen - fill))}]`;
            const totalMB = (totalBytes / 1048576).toFixed(1);
            if (isLiveStream) {
                // 直播流：橙色进度条
                kkkLogger.info(`⬇️  ${opt.title} ${color('#FFA500')(bar)} ${color('#FFA500')(pct.toFixed(1) + '%')} ${dlMB}/${totalMB} MB | ${speed} MB/s 直播流\r`);
            }
            else {
                // 普通文件：红→绿渐变进度条
                const hex = `#${Math.floor(255 - 255 * pct / 100).toString(16).padStart(2, '0')}${Math.floor(255 * pct / 100).toString(16).padStart(2, '0')}00`;
                // 防止速度过快/过慢导致异常
                const remainingBytes = Math.max(0, totalBytes - downloaded);
                const remain = speedNum > 0.01 && remainingBytes > 0 ? remainingBytes / (speedNum * 1048576) : 0;
                const time = remain > 3600 ? `${Math.floor(remain / 3600)}h ${Math.floor((remain % 3600) / 60)}min` : remain > 60 ? `${Math.floor(remain / 60)}min ${Math.floor(remain % 60)}s` : remain > 0 ? `${Math.floor(remain)}s` : '0s';
                kkkLogger.info(`⬇️  ${opt.title} ${color(hex)(bar)} ${color(hex)(pct.toFixed(1) + '%')} ${dlMB}/${totalMB} MB | ${speed} MB/s 剩余: ${time}\r`);
            }
        }
    }, 0, {
        isLiveStream: opt.isLiveStream,
        liveStreamMaxSize: opt.liveStreamMaxSize,
        liveStreamMaxDurationMs: opt.liveStreamMaxDurationMs,
        candidates: opt.candidates,
        resource: opt.resource,
        probeCdn: opt.probeCdn
    });
    return { filepath, totalBytes };
};
/**
 * 保留文件扩展名
 *
 * 清洗规则统一在 utils/media/filename.ts：这个名字来自远端作品标题，除了文件系统非法
 * 字符，shell 元字符（反引号、$、;、& 等）也一起剔掉。注入这条路已经由
 * ffmpeg.ts 的 execFile + 参数数组封死，这里剔元字符是为了文件名本身好用
 * （别的工具、别人的脚本、日志里都少一堆需要转义的东西）。
 *
 * @param filename 原始文件名
 * @param [maxLength=50] 最大长度（不包括扩展名）
 * @returns 处理后的文件名
 */
const processFilename = (filename, maxLength = 50) => {
    return sanitizeFilename(filename, maxLength, 'video');
};
