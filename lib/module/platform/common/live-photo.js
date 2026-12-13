import fs from 'node:fs';
import path from 'node:path';
import { Networks, baseHeaders } from '../../utils/Network/index.js';
import Common from '../../utils/host/Common.js';
import Config from '../../utils/config/Config.js';
import { resolveEffectiveRemoveCache } from '../../utils/cache/media-scope.js';
import { getDownloadBudgetLimit } from '../../utils/Network/DownloadBudget.js';
import { RequestTimeoutError, runWithRequestGuard } from '../../utils/Network/request-guard.js';
import { ffmpeg, loopVideoWithTransition } from '../../utils/media/ffmpeg.js';
import { getErrorMessage } from '../../utils/primitives/error-message.js';
import { isRecord } from '../../utils/primitives/record.js';
import { kkkLogger } from '../../utils/primitives/logger.js';
const xmpHeaderBuffer = Buffer.from('http://ns.adobe.com/xap/1.0/\u0000', 'utf8');
const oppoExifHex = 'FFE100724578696600004D4D002A0000000800040100000400000001000005A001010004000000010000043C87690004000000010000003E011200030000000100000000000000000002928600020000000E0000005C920800040000000100000000000000006F706C75735F3833383836303800';
const xiaomiExifHex = 'FFE1007E4578696600004D4D002A0000000800040100000400000001000005A001010004000000010000043C01120003000000010000000087690004000000010000003E000000000003889700010000000101000000920800040000000100000000928600020000000E00000068000000006F706C75735F3833383836303800';
const huaweiHonorLiveIdFallback = 1915884;
const getLivePhotoMode = () => {
    const mode = Config.app.livePhotoMode;
    if (mode === 'video_and_livephoto' || mode === 'video_only' || mode === 'livephoto_only')
        return mode;
    return 'video_and_livephoto';
};
const getMotionPhotoSystem = () => {
    const system = Config.app.livePhotoSystem;
    if (system === 'google' || system === 'xiaomi' || system === 'oppo' || system === 'huawei_honor')
        return system;
    return 'google';
};
const getTimestampName = () => `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
/** 渲染失败时的纯文本回退，措辞照抄提示图上那两句：图和文本说的必须是同一件事，否则用户会按错的那条做 */
const livePhotoTipText = '保存原图：点击「查看原图」后保存到相册即可识别为实况照片';
export const buildLivePhotoTipMessage = async () => {
    try {
        // 静态引 Render 会把 puppeteer 与 runtime/config 的顶层 await 带进本模块的求值链
        const { Render } = await import('../../utils/render/Render.js');
        // 不传 payload：这张图是纯静态的，文案写死在组件 JSX 里（见 components/types.ts）。
        return await Render('other/live-photo-tip');
    }
    catch (error) {
        kkkLogger.warn(`[实况图] 提示图渲染失败，使用文本回退: ${getErrorMessage(error)}`);
        return livePhotoTipText;
    }
};
const downloadToFile = async (url, filepath, headers, signal) => {
    signal?.throwIfAborted();
    await Common.mkdir(path.dirname(filepath));
    signal?.throwIfAborted();
    return await new Networks({
        url,
        filepath,
        headers,
        timeout: 30000,
        signal
    }).downloadStream(() => { });
};
const loopVideo = async (inputPath, outputPath, options = {}) => {
    if (options.killSignal)
        options.signal?.throwIfAborted();
    await Common.mkdir(path.dirname(outputPath));
    if (options.killSignal)
        options.signal?.throwIfAborted();
    const result = await loopVideoWithTransition({
        inputPath,
        outputPath,
        loopCount: options.loopCount || 3,
        staticImagePath: options.staticImagePath || inputPath,
        transitionEnabled: options.transitionEnabled !== false && Boolean(options.staticImagePath),
        bgmPath: options.bgmPath,
        mergeMode: options.mergeMode,
        context: options.context,
        signal: options.signal,
        killSignal: options.killSignal
    });
    if (options.killSignal)
        options.signal?.throwIfAborted();
    if (result?.success)
        return result;
    kkkLogger.warn('[实况图] 循环视频生成失败', result);
    return { success: false };
};
const isJpegBuffer = (buffer) => buffer.length > 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
const getJpegDimensions = (jpegBuffer) => {
    let offset = 2;
    while (offset + 9 < jpegBuffer.length) {
        if (jpegBuffer[offset] !== 0xff) {
            offset += 1;
            continue;
        }
        const marker = jpegBuffer[offset + 1];
        if (marker === undefined)
            return null;
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            offset += 2;
            continue;
        }
        if (offset + 3 >= jpegBuffer.length)
            return null;
        const segmentLength = jpegBuffer.readUInt16BE(offset + 2);
        if (segmentLength < 2 || offset + 2 + segmentLength > jpegBuffer.length)
            return null;
        const isSofMarker = (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf);
        if (isSofMarker && segmentLength >= 7) {
            const height = jpegBuffer.readUInt16BE(offset + 5);
            const width = jpegBuffer.readUInt16BE(offset + 7);
            return width > 0 && height > 0 ? { width, height } : null;
        }
        offset += 2 + segmentLength;
    }
    return null;
};
const buildExifSegment = (hex, width, height) => {
    const exifBuffer = Buffer.from(hex, 'hex');
    exifBuffer[28] = (width >> 24) & 0xff;
    exifBuffer[29] = (width >> 16) & 0xff;
    exifBuffer[30] = (width >> 8) & 0xff;
    exifBuffer[31] = width & 0xff;
    exifBuffer[40] = (height >> 24) & 0xff;
    exifBuffer[41] = (height >> 16) & 0xff;
    exifBuffer[42] = (height >> 8) & 0xff;
    exifBuffer[43] = height & 0xff;
    return exifBuffer;
};
const getSystemExifHex = (system) => {
    if (system === 'oppo')
        return oppoExifHex;
    if (system === 'xiaomi')
        return xiaomiExifHex;
    return null;
};
const hasExifApp1 = (jpegBuffer) => jpegBuffer.includes(Buffer.from('Exif\u0000\u0000', 'binary'));
const buildMotionPhotoXmp = (videoLength, presentationTimestampUs, system, hdrGainMapLength = 0) => {
    if (system === 'oppo') {
        const containerItems = [
            '<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0" /></rdf:li>'
        ];
        if (hdrGainMapLength > 0) {
            containerItems.push(`<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="GainMap" Item:Length="${hdrGainMapLength}" Item:Padding="0" /></rdf:li>`);
        }
        containerItems.push(`<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${videoLength}" /></rdf:li>`);
        return '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 5.1.0-jc003">' +
            '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
            '<rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" xmlns:OpCamera="http://ns.oplus.com/photos/1.0/camera/" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/" ' +
            'hdrgm:Version="1.0" ' +
            `GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1" GCamera:MotionPhotoPresentationTimestampUs="${presentationTimestampUs}" OpCamera:MotionPhotoPrimaryPresentationTimestampUs="${presentationTimestampUs}" OpCamera:MotionPhotoOwner="oplus" OpCamera:OLivePhotoVersion="2" OpCamera:VideoLength="${videoLength}">` +
            '<Container:Directory><rdf:Seq>' +
            containerItems.join('') +
            '</rdf:Seq></Container:Directory></rdf:Description></rdf:RDF></x:xmpmeta>';
    }
    if (system === 'xiaomi') {
        return '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 5.1.0-jc003">' +
            '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
            '<rdf:Description rdf:about="" xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" xmlns:MiCamera="http://ns.xiaomi.com/photos/1.0/camera/" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/" ' +
            `GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1" GCamera:MotionPhotoPresentationTimestampUs="${presentationTimestampUs}" GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1" GCamera:MicroVideoOffset="${videoLength}" GCamera:MicroVideoPresentationTimestampUs="${presentationTimestampUs}" MiCamera:XMPMeta="&lt;?xml version=&apos;1.0&apos; encoding=&apos;UTF-8&apos; standalone=&apos;yes&apos; ?&gt;">` +
            '<Container:Directory><rdf:Seq>' +
            '<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0" /></rdf:li>' +
            `<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${videoLength}" Item:Padding="0" /></rdf:li>` +
            '</rdf:Seq></Container:Directory></rdf:Description></rdf:RDF></x:xmpmeta>';
    }
    return '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 5.1.0-jc003">' +
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
        '<rdf:Description rdf:about="" xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/" ' +
        `GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1" GCamera:MotionPhotoPresentationTimestampUs="${presentationTimestampUs}">` +
        '<Container:Directory><rdf:Seq>' +
        '<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0" /></rdf:li>' +
        `<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${videoLength}" Item:Padding="0" /></rdf:li>` +
        '</rdf:Seq></Container:Directory></rdf:Description></rdf:RDF></x:xmpmeta>';
};
const injectXmpToJpeg = (jpegBuffer, xmpPacket, system) => {
    if (!isJpegBuffer(jpegBuffer))
        throw new Error('输入图片不是 JPEG 格式');
    const xmpPayload = Buffer.concat([xmpHeaderBuffer, Buffer.from(xmpPacket, 'utf8')]);
    const app1Length = xmpPayload.length + 2;
    if (app1Length > 65535)
        throw new Error('XMP 数据过大，无法写入 JPEG APP1');
    const app1Segment = Buffer.alloc(4);
    app1Segment[0] = 0xff;
    app1Segment[1] = 0xe1;
    app1Segment.writeUInt16BE(app1Length, 2);
    const dimensions = getJpegDimensions(jpegBuffer);
    const exifHex = getSystemExifHex(system);
    const needExif = !hasExifApp1(jpegBuffer) && dimensions && exifHex;
    const exifSegment = needExif ? buildExifSegment(exifHex, dimensions.width, dimensions.height) : null;
    return Buffer.concat([jpegBuffer.subarray(0, 2), ...(exifSegment ? [exifSegment] : []), app1Segment, xmpPayload, jpegBuffer.subarray(2)]);
};
const readOrConvertToJpeg = async (imagePath, options) => {
    options?.signal?.throwIfAborted();
    const sourceBuffer = fs.readFileSync(imagePath);
    if (isJpegBuffer(sourceBuffer))
        return sourceBuffer;
    const tempJpegPath = path.join(Common.tempDri.images, `motion_${getTimestampName()}.jpg`);
    // ffmpeg 失败或被杀时可能已写了半个文件，所以它也得在 try 里
    try {
        const result = await ffmpeg(['-y', '-i', imagePath, '-frames:v', '1', '-q:v', '2', tempJpegPath], options);
        options?.signal?.throwIfAborted();
        if (!result?.status)
            throw new Error(`图片转换 JPEG 失败: ${imagePath}`);
        return fs.readFileSync(tempJpegPath);
    }
    finally {
        fs.rmSync(tempJpegPath, { force: true });
    }
};
const detectHdrGainMap = (imageBuffer) => {
    try {
        const xmpStart = imageBuffer.indexOf('http://ns.adobe.com/xap/1.0/');
        if (xmpStart === -1)
            return 0;
        const marker = 'Item:Semantic="GainMap"';
        const markerIndex = imageBuffer.indexOf(marker, xmpStart);
        if (markerIndex === -1)
            return 0;
        const xmpSection = imageBuffer.subarray(xmpStart, xmpStart + 4096).toString('utf8');
        const gainMapSection = xmpSection.slice(xmpSection.indexOf(marker));
        const lengthMatch = gainMapSection.match(/Item:Length="(\d+)"/);
        if (lengthMatch?.[1])
            return Number.parseInt(lengthMatch[1], 10);
        return 463255;
    }
    catch (error) {
        kkkLogger.debug?.('HDR GainMap 检测失败', error);
        return 0;
    }
};
const buildGoogleMotionPhoto = async ({ imagePath, videoPath, outputPath, presentationTimestampUs = 0, hdrGainMapLength, signal, killSignal }) => {
    signal?.throwIfAborted();
    const system = getMotionPhotoSystem();
    const imageBuffer = await readOrConvertToJpeg(imagePath, { signal, killSignal });
    signal?.throwIfAborted();
    const videoBuffer = fs.readFileSync(videoPath);
    const resolvedTimestampUs = presentationTimestampUs < 0 ? 0 : presentationTimestampUs;
    const resolvedHdrGainMapLength = system === 'oppo' ? (hdrGainMapLength ?? detectHdrGainMap(imageBuffer)) : 0;
    const outputBuffer = system === 'huawei_honor'
        ? Buffer.concat([imageBuffer, Buffer.from(`v2_f35              409:1000            LIVE_${resolvedTimestampUs > 0 ? Math.floor(resolvedTimestampUs) : huaweiHonorLiveIdFallback}`, 'utf8')])
        : Buffer.concat([injectXmpToJpeg(imageBuffer, buildMotionPhotoXmp(videoBuffer.length, resolvedTimestampUs, system, resolvedHdrGainMapLength), system), videoBuffer]);
    await Common.mkdir(path.dirname(outputPath));
    signal?.throwIfAborted();
    fs.writeFileSync(outputPath, outputBuffer);
    return true;
};
/** 不能拼动态照片的条目在 livephoto_only 下兜底出视频，否则这张图在合并转发里整个消失 */
const getGenerationPlan = (item) => {
    const mode = getLivePhotoMode();
    return {
        video: mode === 'video_and_livephoto' || mode === 'video_only' || (mode === 'livephoto_only' && item.livePhotoCapable === false),
        livePhoto: (mode === 'video_and_livephoto' || mode === 'livephoto_only') && item.livePhotoCapable !== false
    };
};
/** 下载一张图的静态图和实况视频。不抛异常：批量入口先并发跑起若干张再逐个 await，reject 会变成 unhandled rejection */
const downloadLivePhotoSources = async (item, shared) => {
    const plan = getGenerationPlan(item);
    if (!item.staticUrl || !item.liveVideoUrl || (!plan.video && !plan.livePhoto)) {
        return { kind: 'skipped' };
    }
    const platform = shared.platform || 'livephoto';
    const headers = shared.headers || baseHeaders;
    const name = getTimestampName();
    const index = item.index || 0;
    const staticPath = path.join(Common.tempDri.images, `${platform}_static_${name}_${index}.jpg`);
    const liveVideoPath = path.join(Common.tempDri.video, `${platform}_live_src_${name}_${index}.mp4`);
    // 写入前先登记：下载中途失败会留下写了一半的文件，只收成功的那份会漏掉它
    const tempFiles = [
        { filepath: staticPath, totalBytes: 0 },
        { filepath: liveVideoPath, totalBytes: 0 }
    ];
    const { staticUrl, liveVideoUrl } = item;
    // 两个下载互不依赖，并发跑；用 allSettled 而不是 all：两个写入都结束了才返回，否则调用方清理时另一半还在写
    const download = (signal) => Promise.allSettled([
        downloadToFile(staticUrl, staticPath, headers, signal),
        downloadToFile(liveVideoUrl, liveVideoPath, headers, signal)
    ]);
    let pending;
    let downloaded;
    try {
        downloaded = shared.itemTimeoutMs
            ? await runWithRequestGuard(signal => {
                pending = download(signal);
                return pending;
            }, { timeoutMs: shared.itemTimeoutMs.download, maxRetries: 0, signal: shared.signal })
            : await download();
    }
    catch (error) {
        await pending;
        return { kind: 'failed', tempFiles, error, ...(error instanceof RequestTimeoutError ? { timedOut: true } : {}) };
    }
    const [staticResult, videoResult] = downloaded;
    // 两个分支分开写而不是三元：TS 只在各自的 if 里才把 PromiseSettledResult 收窄成 rejected，合成三元的话 else 侧读不到 .reason
    if (staticResult.status === 'rejected') {
        return { kind: 'failed', tempFiles, error: staticResult.reason };
    }
    if (videoResult.status === 'rejected') {
        return { kind: 'failed', tempFiles, error: videoResult.reason };
    }
    return {
        kind: 'ready',
        tempFiles,
        staticFile: staticResult.value,
        liveVideo: videoResult.value,
        loopPath: path.join(Common.tempDri.video, `${platform}_live_loop_${name}_${index}.mp4`),
        motionPath: path.join(Common.tempDri.images, `MVIMG_${name}_${index}.jpg`)
    };
};
/**
 * 把一张图的下载产物转码成消息段。必须串行调用：`continuous` 模式下 `context` 是上一轮喂下一轮的数据链，且 ffmpeg 并发只会抢 CPU。
 * 不抛异常：失败时返回空 messages；`tempFiles` 是函数级累加器，catch 里也能把已产出的临时文件带回去。
 */
const composeLivePhoto = async (download, item, shared, context) => {
    const platform = shared.platform || 'livephoto';
    const plan = getGenerationPlan(item);
    const messages = [];
    const tempFiles = [];
    let nextContext = context;
    const compose = async (signal) => {
        signal?.throwIfAborted();
        if (plan.video) {
            // 写入前先登记：超时 abort 杀掉 ffmpeg 时写了一半的循环视频也得删
            tempFiles.push({ filepath: download.loopPath, totalBytes: 0 });
            const loopResult = await loopVideo(download.liveVideo.filepath, download.loopPath, {
                staticImagePath: download.staticFile.filepath,
                bgmPath: shared.bgmPath,
                mergeMode: shared.mergeMode,
                context: nextContext,
                loopCount: item.loopCount,
                signal: signal ?? shared.signal,
                killSignal: shared.itemTimeoutMs ? 'SIGTERM' : undefined
            });
            signal?.throwIfAborted();
            if (loopResult.success) {
                let videoPath = `file://${download.loopPath}`;
                if (Config.upload.videoSendMode === 'base64') {
                    const stats = await fs.promises.stat(download.loopPath);
                    signal?.throwIfAborted();
                    if (Common.canEncodeBase64(stats.size)) {
                        videoPath = `base64://${fs.readFileSync(download.loopPath).toString('base64')}`;
                    }
                    else {
                        kkkLogger.warn('[实况图] 循环视频 base64 编码将超过字符串长度上限，尝试使用本地文件路径');
                    }
                }
                messages.push(segment.video(videoPath));
                nextContext = loopResult.context || nextContext;
            }
        }
        if (plan.livePhoto) {
            signal?.throwIfAborted();
            tempFiles.push({ filepath: download.motionPath, totalBytes: 0 });
            const built = await buildGoogleMotionPhoto({
                imagePath: download.staticFile.filepath,
                videoPath: download.liveVideo.filepath,
                outputPath: download.motionPath,
                signal,
                killSignal: shared.itemTimeoutMs ? 'SIGTERM' : undefined
            });
            signal?.throwIfAborted();
            if (built) {
                let imagePath = `file://${download.motionPath}`;
                if (Config.upload.imageSendMode === 'base64') {
                    const stats = await fs.promises.stat(download.motionPath);
                    signal?.throwIfAborted();
                    if (Common.canEncodeBase64(stats.size)) {
                        imagePath = `base64://${fs.readFileSync(download.motionPath).toString('base64')}`;
                    }
                    else {
                        kkkLogger.warn('[实况图] 实况图 base64 编码将超过字符串长度上限，尝试使用本地文件路径');
                    }
                }
                messages.push(segment.image(imagePath));
            }
        }
        return {
            messages,
            tempFiles,
            generatedLivePhoto: messages.some(message => isRecord(message) && message.type === 'image'),
            context: nextContext
        };
    };
    let pending;
    try {
        return shared.itemTimeoutMs
            ? await runWithRequestGuard(signal => {
                pending = compose(signal);
                return pending;
            }, { timeoutMs: shared.itemTimeoutMs.compose, maxRetries: 0, signal: shared.signal })
            : await compose();
    }
    catch (error) {
        await pending?.catch(() => { });
        kkkLogger.warn(`[${platform}] 实况图处理失败，将回退普通图片`, error);
        return { messages: [], tempFiles, generatedLivePhoto: false, ...(shared.itemTimeoutMs && error instanceof RequestTimeoutError ? { timedOut: true } : {}) };
    }
};
/** 契约：失败时返回 `messages: []`，调用方据此回退成普通图片；`tempFiles` 在失败路径下也照样带回 */
export const buildLivePhotoMessages = async (options) => {
    const download = await downloadLivePhotoSources(options, options);
    if (download.kind === 'skipped') {
        return { messages: [], tempFiles: [], generatedLivePhoto: false };
    }
    if (download.kind === 'failed') {
        kkkLogger.warn(`[${options.platform || 'livephoto'}] 实况图处理失败，将回退普通图片`, download.error);
        return { messages: [], tempFiles: download.tempFiles, generatedLivePhoto: false };
    }
    const composed = await composeLivePhoto(download, options, options, options.context);
    return {
        messages: composed.messages,
        tempFiles: [...download.tempFiles, ...composed.tempFiles],
        generatedLivePhoto: composed.generatedLivePhoto,
        context: composed.context
    };
};
/**
 * 批量生成实况图：下载按滑动窗口并发推进，ffmpeg 严格按序单线程消费。窗口让磁盘峰值与图集大小无关（30 图全量落盘约 100MB），又不像逐张下完再转那样让 I/O 和 CPU 互相白等。
 * 结果数组与 `items` 逐位对齐，不做实况图的位置传 `{}`。
 */
export const buildLivePhotoMessagesBatch = async (items, shared = {}) => {
    const results = [];
    const tempFiles = [];
    let generatedLivePhoto = false;
    let context = shared.context;
    if (shared.itemTimeoutMs)
        shared.signal?.throwIfAborted();
    if (items.length === 0)
        return { results, tempFiles, generatedLivePhoto, context };
    const requestedWindow = Math.trunc(Number(shared.windowSize));
    const windowSize = Number.isFinite(requestedWindow) && requestedWindow > 0
        ? requestedWindow
        : Math.max(1, getDownloadBudgetLimit());
    const platform = shared.platform || 'livephoto';
    const pending = new Map();
    let nextToStart = 0;
    const itemAt = (index) => {
        const item = items[index] ?? {};
        // index 只进临时文件名；调用方没显式给序号时用数组下标，保证同一批里不重名。
        return item.index === undefined ? { ...item, index } : item;
    };
    const ensureStarted = (index) => {
        const existing = pending.get(index);
        if (existing !== undefined)
            return existing;
        const task = downloadLivePhotoSources(itemAt(index), shared);
        pending.set(index, task);
        if (nextToStart <= index)
            nextToStart = index + 1;
        return task;
    };
    // pending 装的正是「已开始下载、未被 ffmpeg 消费」的图，所以 `pending.size <= windowSize` 这条不变式就等价于磁盘峰值受窗口约束
    const fillWindow = () => {
        while (!shared.signal?.aborted && nextToStart < items.length && pending.size < windowSize)
            ensureStarted(nextToStart);
    };
    fillWindow();
    for (let index = 0; index < items.length; index += 1) {
        if (shared.signal?.aborted)
            break;
        const download = await ensureStarted(index);
        pending.delete(index);
        if (download.kind !== 'skipped')
            tempFiles.push(...download.tempFiles);
        if (shared.itemTimeoutMs && shared.signal?.aborted)
            break;
        // 先补窗口再交给 ffmpeg：转码是串行的 CPU 活，下载要趁它跑的时候继续推进，否则窗口就退化成「下一张、转一张」的白等
        fillWindow();
        if (download.kind === 'skipped') {
            results[index] = { messages: [], generatedLivePhoto: false };
            continue;
        }
        if (download.kind === 'failed') {
            // 单张失败只影响这一张：调用方看到空 messages 就把它回退成普通图片。
            kkkLogger.warn(`[${platform}] 实况图处理失败，将回退普通图片`, download.error);
            results[index] = { messages: [], generatedLivePhoto: false, ...(download.timedOut ? { timedOut: true } : {}) };
            continue;
        }
        const composed = await composeLivePhoto(download, itemAt(index), shared, context);
        tempFiles.push(...composed.tempFiles);
        if (shared.itemTimeoutMs && shared.signal?.aborted)
            break;
        // 连续 BGM 模式靠这一行串成一条链，所以上面那个 await 不能改成并发。
        context = composed.context ?? context;
        generatedLivePhoto = generatedLivePhoto || composed.generatedLivePhoto;
        // 按下标回填、不是按完成顺序 push —— 转发消息里图片的顺序就是这个数组的顺序。
        results[index] = { messages: composed.messages, generatedLivePhoto: composed.generatedLivePhoto, ...(composed.timedOut ? { timedOut: true } : {}) };
    }
    // 以下只在 abort 跳出时有活：已开始的下载照样落盘，等它们收尾再把临时文件交出去，否则每次超时漏一批
    for (const download of await Promise.all(pending.values())) {
        if (download.kind !== 'skipped')
            tempFiles.push(...download.tempFiles);
    }
    if (shared.itemTimeoutMs && shared.signal?.aborted) {
        if (resolveEffectiveRemoveCache()) {
            for (const file of tempFiles)
                await Common.removeFile(file.filepath);
        }
        shared.signal.throwIfAborted();
    }
    // 剩下的位置补空结果，保住「与 items 逐位对齐」，调用方据此回退普通图片
    while (results.length < items.length)
        results.push({ messages: [], generatedLivePhoto: false });
    return { results, tempFiles, generatedLivePhoto, context };
};
