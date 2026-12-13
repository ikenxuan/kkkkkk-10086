/**
 * 一次下载尝试的全过程：挑地址、探 Range、三条下载路（多线程 / 外部工具 / 内建流）、
 * 两道看守、以及失败后的报地址簿与退避重试。
 *
 * 与 `Networks` 类分开，是为了让那个类维持「薄客户端」的体量。
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Config from '../config/Config.js';
import { getErrorMessage } from '../primitives/error-message.js';
import { isRecord } from '../primitives/record.js';
import { probeAndOrderCdnUrls } from './CdnProbe.js';
import { classifyCdnFailure, reportCdnFailure, reportCdnSuccess, resolveCdnCandidates } from './CdnRegistry.js';
import { getDownloadBudgetLimit } from './DownloadBudget.js';
import { createSlowDownloadError, createSlowSpeedGuard, isSlowDownloadAbort, SAMPLE_INTERVAL_MS, watchBackpressure } from './DownloadWatchdog.js';
import { downloadWithTool, isRetryableExternalFailure, resolveDownloadTool } from './ExternalDownloader.js';
import { downloadMultipart, MULTIPART_MIN_SIZE, probeRangeSupport } from './MultipartDownloader.js';
import { nextCdnCandidate, nextCdnCandidates, readUrlHost } from './cdn-candidates.js';
import { externalMinBytes, normalizeDownloadOptions } from './download-options.js';
import { delay, toAxiosError } from './errors.js';
import { computeRetryPlan } from './retry-plan.js';
import { ThrottleStream } from './ThrottleStream.js';
import { formatBytes, MB } from './units.js';
import { kkkLogger } from '../primitives/logger.js';
// 内建流的断流看守窗口；末次尝试交给 curl 时也用它，两条路判「卡死」的口径才一致
const STALL_TIMEOUT_MS = 30000;
// curl 的 --speed-limit 只收正整数，1 B/s 是它能表达的「零字节」：低于它持续 STALL_TIMEOUT_MS 就等于连接卡死
const STALL_FLOOR_BYTES_PER_SECOND = 1;
export const attemptDownloadStream = async (context, progressCallback, retryCount, options) => {
    const { url: primaryUrl, headers, userAgent, proxy, axiosInstance, timeout: connectTimeout, maxRetries, downloadBucket, signal, task, retry } = context;
    const { isLiveStream = false } = options;
    const normalized = normalizeDownloadOptions(options, Config.upload);
    // 直播上限只认归一化那一份；本文件再写一遍默认值就是两个独立字面量，改一处漏一处
    const liveStreamMaxSize = normalized.liveStreamMaxSize;
    // abort 时限同理由归一化统一给出，录制路径想录更久就传 `liveStreamMaxDurationMs`
    const liveStreamMaxDurationMs = normalized.liveStreamMaxDurationMs;
    const throttle = normalized.throttle;
    // 重试预算用尽的那一次不判低速：低速算节点失败、会换地址，而换地址就丢弃已下字节从 0 重来，于是真实带宽长期低于地板速的线路每次尝试都被判死、下载永远完不成
    const judgeSlow = normalized.slowGuard.enabled && retryCount < maxRetries;
    const filepath = context.filepath;
    if (!filepath)
        throw new TypeError('下载文件路径不能为空');
    // 测速和 Range 探测也是请求；排队等下载额度、或在重试退避里被取消的，拿到格子后在这里收住
    signal?.throwIfAborted();
    // `primaryUrl` 永远排最前；`Networks.url` 是 readonly，换地址不能改实例，只能每次尝试自己算出用哪条
    const candidates = resolveCdnCandidates(options.resource ?? '', [primaryUrl, ...(options.candidates ?? [])]);
    const tried = new Set(options.triedUrls ?? []);
    // 测速要先于挑地址：地址簿只知道「谁拒过我们」，而 0.1MB/s 的慢节点一直在正常响应；直播是 m3u8 / flv 流，Range 取样对它没有意义，不测
    const ordered = options.probeCdn === true && !isLiveStream && candidates.length > 1
        ? await probeAndOrderCdnUrls(nextCdnCandidates(candidates, tried), {
            headers,
            proxy
        })
        : candidates;
    const url = nextCdnCandidate(ordered, tried) ?? primaryUrl;
    const request = async (requestOptions) => {
        const config = {
            url,
            method: 'GET',
            responseType: requestOptions.responseType,
            signal: requestOptions.signal,
            timeout: 0,
            maxRedirects: 5,
            decompress: false,
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            proxy,
            headers: {
                'User-Agent': userAgent,
                Accept: '*/*',
                ...headers,
                ...requestOptions.headers
            }
        };
        if (url.startsWith('https:'))
            config.httpsAgent = context.httpsAgent;
        else if (url.startsWith('http:'))
            config.httpAgent = context.httpAgent;
        return await axiosInstance(config);
    };
    // 工具探测结果按进程缓存，只有本进程首次下载才真的 spawn；直播是没有总长的持续流，`--speed-limit` 和体积门槛都无从谈起，一律不交给外部工具
    const externalTool = isLiveStream
        ? 'builtin'
        : await resolveDownloadTool(Config.upload?.downloadExternalTool);
    const externalMinSize = externalMinBytes(Config.upload);
    const wantsMultipart = !isLiveStream && retryCount === 0 && Config.upload?.downloadMultiThread === true;
    // Range 探测两边共用（多线程靠它切片、外部下载器靠它比体积门槛），各探一遍等于为同一个事实多付一次往返
    let rangeProbe;
    if (wantsMultipart || externalTool !== 'builtin') {
        try {
            rangeProbe = await probeRangeSupport({ request, headers, signal });
        }
        catch (error) {
            // 探测失败按「不支持分片」回落是对的，被调用方取消则不是：回落下去就是一次没人要的整文件下载
            signal?.throwIfAborted();
            kkkLogger.debug(`服务器不满足分片下载条件，按单线程内建下载处理: ${getErrorMessage(error)}`);
        }
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), isLiveStream ? liveStreamMaxDurationMs : 90000);
    const onCallerAbort = () => controller.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    // 声明在 try 外面是为了让 catch 也看得见：`abort()` 之后 axios 抛的是它自己的 ERR_CANCELED，得靠这个引用把「为什么被取消」找回来
    let slowAbort;
    try {
        // 已经取消的 signal 不会再派发 abort 事件，上面挂的 listener 永远不响，只能在这里显式判一次
        signal?.throwIfAborted();
        let totalBytes = -1;
        let startByte = 0;
        // 换过地址就不能续传：两个镜像未必给出同一份字节流（抖音 `url_list[2]` 那种包装地址甚至可能给到另一个码率），接错了不报错，只产出一个能落盘、播不动的文件
        if (task.ownedUrl !== undefined && task.ownedUrl !== url) {
            if (fs.existsSync(filepath)) {
                fs.unlinkSync(filepath);
                kkkLogger.debug('[下载] 换了 CDN 地址，丢弃上一个地址下到的部分数据');
            }
            task.ownedUrl = undefined;
        }
        // 多线程下载放在 try 里面共用下面那套 catch，否则分片路上的 403 / 404 和低速判定到不了「换地址重试」，一个坏节点就能把整次下载判死；排在断点续传之前，因为它重建到独立 staging 再整体替换，先把目标文件截短纯属白做
        if (wantsMultipart && rangeProbe?.total !== undefined && rangeProbe.total >= MULTIPART_MIN_SIZE) {
            clearTimeout(timeoutId);
            // 报的是「桶的额度上限」而不是实际分片数：分片要在这个上限内、扣掉文件级已占的那一格之后再抢，抢到几格由 downloadMultipart 决定
            kkkLogger.debug(`启用多线程下载: 平台额度上限 ${getDownloadBudgetLimit()} 路, ${formatBytes(rangeProbe.total)}`);
            const result = await downloadMultipart({
                filepath,
                request,
                headers,
                total: rangeProbe.total,
                validator: rangeProbe.validator,
                concurrency: getDownloadBudgetLimit(),
                bucket: downloadBucket,
                maxRetries,
                maxSpeed: throttle.enabled ? throttle.currentSpeed : 0,
                // 低速阈值和另外几条路同源，判的是所有分片的合计速率 —— 细节见 MultipartDownloader。
                slowFloorBytesPerSecond: judgeSlow ? normalized.slowGuard.floorBytesPerSecond : 0,
                slowSustainMs: normalized.slowGuard.sustainMs,
                slowBackpressureSkipRatio: normalized.slowGuard.backpressureSkipRatio,
                stallTimeoutMs: STALL_TIMEOUT_MS,
                onProgress: progressCallback,
                // 分片路用自己的 controller，挂在这里的那个停不了它
                signal
            });
            reportCdnSuccess(url);
            return result;
        }
        if (!isLiveStream && task.ownedUrl === url && fs.existsSync(filepath)) {
            const stats = fs.statSync(filepath);
            startByte = Math.max(0, stats.size - 256 * 1024);
            if (startByte > 0 && startByte < stats.size) {
                fs.truncateSync(filepath, startByte);
                kkkLogger.debug(`检测到部分下载文件，截断到 ${formatBytes(startByte)} 后断点续传`);
            }
        }
        // 外部下载器同样放在 try 里面共用下面那套 catch；体积门槛在这里判而不是在探测之前判，因为门槛比的是文件体积、而体积正是 Range 探测的产物，探不到时一律回落内建 —— 那种服务器上外部工具的断点续传同样使不上
        if (externalTool !== 'builtin' && rangeProbe?.total !== undefined && rangeProbe.total >= externalMinSize) {
            clearTimeout(timeoutId);
            kkkLogger.debug(`[下载] 交给 ${externalTool} 下载，${formatBytes(rangeProbe.total)}`);
            const curlStallGuard = externalTool === 'curl' && normalized.slowGuard.enabled && !judgeSlow;
            try {
                signal?.throwIfAborted();
                if (startByte === 0) {
                    await fs.promises.mkdir(path.dirname(filepath), { recursive: true });
                    signal?.throwIfAborted();
                    await fs.promises.writeFile(filepath, '');
                    task.ownedUrl = url;
                    signal?.throwIfAborted();
                }
                const result = await downloadWithTool(externalTool, {
                    url,
                    filepath,
                    headers,
                    proxy,
                    connectTimeoutMs: connectTimeout,
                    // 和另外两条路同一道重试预算门控：末次尝试不判低速，否则地板速以下的线路每次都被判死、永远下不完；curl 上它变成 --speed-limit，wget 由 ExternalDownloader 里的看守盯着
                    // 末次只给 curl 留 1 B/s × 30 秒：它刻意不设 --max-time，这是唯一的卡死时限；wget 给 0，断流靠它自己的 --read-timeout
                    slowFloorBytesPerSecond: judgeSlow ? normalized.slowGuard.floorBytesPerSecond : curlStallGuard ? STALL_FLOOR_BYTES_PER_SECOND : 0,
                    slowSustainMs: curlStallGuard ? STALL_TIMEOUT_MS : normalized.slowGuard.sustainMs,
                    maxSpeedBytesPerSecond: throttle.enabled ? throttle.currentSpeed : 0,
                    // 总长交下去，wget 那条路的看守才做得出「快下完了就别判」的豁免，进度条也才有分母；这个值是上面 Range 探测量出来的，不必再问一次
                    totalBytes: rangeProbe.total,
                    resume: startByte > 0,
                    onProgress: progressCallback,
                    signal
                });
                reportCdnSuccess(url);
                return result;
            }
            catch (error) {
                // curl 判出的低速补上本仓的低速标记，好让下面的 catch 和「重试用尽时抛什么」走同一条路；不换成 createSlowDownloadError 是因为 curl 自带退出码的文案比我们凭空造一个速率数值更有用
                if (isRecord(error) && error.slow === true && error instanceof Error) {
                    slowAbort = Object.assign(error, { kkkSlowAbort: true });
                    throw slowAbort;
                }
                throw error;
            }
        }
        const httpsAgent = retryCount > 0
            ? new https.Agent({ keepAlive: false, timeout: 60000, rejectUnauthorized: false })
            : context.httpsAgent;
        const httpAgent = retryCount > 0
            ? new http.Agent({ keepAlive: false, timeout: 60000 })
            : context.httpAgent;
        const downloadConfig = {
            url,
            method: 'GET',
            responseType: 'stream',
            signal: controller.signal,
            timeout: 0,
            maxRedirects: 5,
            decompress: false,
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            headers: {
                'User-Agent': userAgent,
                Accept: '*/*',
                'Accept-Encoding': 'identity',
                Connection: retryCount > 0 ? 'close' : 'keep-alive',
                ...(startByte > 0 ? { Range: `bytes=${startByte}-` } : {}),
                ...headers
            }
        };
        if (url.startsWith('https:'))
            downloadConfig.httpsAgent = httpsAgent;
        else if (url.startsWith('http:'))
            downloadConfig.httpAgent = httpAgent;
        const response = await axiosInstance(downloadConfig);
        clearTimeout(timeoutId);
        const source = response.data;
        const onResponseError = () => { };
        source.on('error', onResponseError);
        const responseClosed = source.closed
            ? Promise.resolve()
            : new Promise(resolve => source.once('close', resolve));
        let writer;
        let writerClosed;
        try {
            signal?.throwIfAborted();
            if (response.status < 200 || response.status >= 300)
                throw new Error(`下载失败，状态码: ${response.status}`);
            if (startByte > 0 && response.status !== 206) {
                kkkLogger.warn('服务器不支持断点续传，将重新下载整个文件');
                startByte = 0;
                if (fs.existsSync(filepath))
                    fs.unlinkSync(filepath);
                task.ownedUrl = undefined;
            }
            if (response.status === 206 && response.headers['content-range']) {
                const rangeStart = Number(String(response.headers['content-range']).match(/bytes\s+(\d+)-/)?.[1]);
                if (Number.isFinite(rangeStart) && rangeStart !== startByte) {
                    kkkLogger.warn(`Content-Range 起始位置不匹配: 请求 ${startByte}, 实际 ${rangeStart}，将重新下载`);
                    if (task.ownedUrl === url) {
                        if (fs.existsSync(filepath))
                            fs.unlinkSync(filepath);
                        task.ownedUrl = undefined;
                    }
                    response.data.destroy?.();
                    throw new Error('Content-Range 起始位置不匹配');
                }
            }
            if (!isLiveStream && response.headers['content-length']) {
                const contentLength = parseInt(String(response.headers['content-length'])) || -1;
                totalBytes = response.status === 206 && contentLength > 0 ? startByte + contentLength : contentLength;
            }
            // 每路最多攒 3×hwm：慢盘时缓冲会涨满，32MB 四路并行就是 384MB；1MB 只在整秒级的间歇写停顿里掉速，Node 默认的 16KB 在几百毫秒的停顿里就掉速
            const bufferSize = MB;
            writer = fs.createWriteStream(filepath, {
                flags: startByte > 0 ? 'r+' : 'w',
                start: startByte > 0 ? startByte : undefined,
                highWaterMark: bufferSize
            });
            writerClosed = new Promise(resolve => writer?.once('close', resolve));
            if (startByte === 0)
                writer.once('open', () => { task.ownedUrl = url; });
            let downloadedBytes = startByte;
            let lastUpdate = 0;
            let lastChunkTime = Date.now();
            let stuckCheckInterval;
            const transform = new Transform({
                highWaterMark: bufferSize,
                transform(chunk, _encoding, callback) {
                    downloadedBytes += chunk.length;
                    lastChunkTime = Date.now();
                    if (isLiveStream && downloadedBytes >= liveStreamMaxSize) {
                        controller.abort();
                        callback(null, chunk);
                        return;
                    }
                    const now = Date.now();
                    if (now - lastUpdate > 2000) {
                        progressCallback(downloadedBytes, isLiveStream ? liveStreamMaxSize : totalBytes > 0 ? totalBytes : -1, isLiveStream);
                        lastUpdate = now;
                    }
                    callback(null, chunk);
                }
            });
            stuckCheckInterval = setInterval(() => {
                if (Date.now() - lastChunkTime > STALL_TIMEOUT_MS) {
                    controller.abort();
                    if (stuckCheckInterval)
                        clearInterval(stuckCheckInterval);
                }
            }, 5000);
            // 和上面的断流看守并存：断流盯「连接死了」，低速盯「连接活着但被掐着脖子」，后者数据一直在来、断流看守永远不会响；直播一律不判，那种下载的速率就是对端推流码率，本来就可能低于任何地板速
            const { floorBytesPerSecond, sustainMs, backpressureSkipRatio } = normalized.slowGuard;
            const slowGuard = judgeSlow && !isLiveStream
                ? createSlowSpeedGuard({ floorBytesPerSecond, sustainMs, backpressureSkipRatio })
                : undefined;
            let slowCheckInterval;
            let backpressure;
            if (slowGuard) {
                slowGuard.reset(Date.now());
                // 本地盘排不空写缓冲时源侧被暂停，这期间字节不动、网络却可能是好的，算进去就是把慢盘判成慢节点
                const meter = watchBackpressure(() => writer?.writableNeedDrain ?? false);
                backpressure = meter;
                slowCheckInterval = setInterval(() => {
                    const verdict = slowGuard.sample({ downloadedBytes, totalBytes, now: Date.now(), backpressureMs: meter.take() });
                    if (!verdict.triggered)
                        return;
                    const reason = createSlowDownloadError(verdict.bytesPerSecond, normalized.slowGuard.floorBytesPerSecond);
                    slowAbort = reason;
                    kkkLogger.warn(`[下载] ${reason.message}，掐掉重来并换一个地址`);
                    controller.abort();
                    if (slowCheckInterval)
                        clearInterval(slowCheckInterval);
                }, SAMPLE_INTERVAL_MS);
            }
            try {
                if (throttle.enabled) {
                    kkkLogger.debug(`启用限速下载: ${formatBytes(throttle.currentSpeed)}/s`);
                    await pipeline(response.data, new ThrottleStream(throttle.currentSpeed), transform, writer);
                }
                else {
                    await pipeline(response.data, transform, writer);
                }
            }
            finally {
                if (stuckCheckInterval)
                    clearInterval(stuckCheckInterval);
                if (slowCheckInterval)
                    clearInterval(slowCheckInterval);
                backpressure?.stop();
            }
            // `abort()` 和流的自然结束是并发的，掐掉的那一刻可能正好是最后一个块落盘，于是 pipeline 照样 resolve 而文件其实是完整的，所以只在真的没下完时才认领这次中断
            const complete = totalBytes > 0 && downloadedBytes >= totalBytes;
            if (slowAbort && !complete)
                throw slowAbort;
            const finalTotal = totalBytes > 0 ? totalBytes : downloadedBytes;
            progressCallback(downloadedBytes, finalTotal, isLiveStream);
            reportCdnSuccess(url);
            return { filepath, totalBytes: downloadedBytes };
        }
        finally {
            writer?.destroy();
            source.destroy();
            await Promise.all([writerClosed, responseClosed]);
            source.off('error', onResponseError);
        }
    }
    catch (error) {
        clearTimeout(timeoutId);
        // 先摘再递归：重试发生在这个 catch 里，等 finally 才摘的话每深一层就叠一个
        signal?.removeEventListener('abort', onCallerAbort);
        // 调用方取消排在一切之前：axios 的 ERR_CANCELED 不进地址簿，可流程照样会走进下面的重试，拿新 controller 再下一遍；抛 reason 而不是原错误，调用方才认得出是自己取消的
        signal?.throwIfAborted();
        const axiosError = toAxiosError(error);
        if (isLiveStream && axiosError.code === 'ERR_CANCELED') {
            const stats = await fs.promises.stat(filepath).catch(() => ({ size: 0 }));
            return { filepath, totalBytes: stats.size };
        }
        // 低速中断要认我们自己留的那份引用：走到这里时 axios 已经把 ERR_CANCELED 盖在 code 上，光看 axiosError 分不出「被限速掐掉」和「别的取消」
        const slow = slowAbort !== undefined || isSlowDownloadAbort(error);
        // 节点级失败（403/404/连不上）才换地址，限流和源站错误不换，理由写在 classifyCdnFailure 里；低速单独算一类，状态码是 200 但节点没法用。外部工具只剩退出码时（curl 22 / wget 8 说明是 HTTP 层拒绝，但几百解析不出来）`toAxiosError` 只搬 message 和 code，得拿原始 error 补判
        const failureKind = slow
            ? 'slow'
            : classifyCdnFailure(error) ?? (isRetryableExternalFailure(error) ? 'blocked' : null);
        if (failureKind !== null)
            reportCdnFailure(url, failureKind);
        const nextTried = failureKind !== null ? [...tried, url] : [...tried];
        const switchTo = failureKind !== null
            ? nextCdnCandidate(resolveCdnCandidates(options.resource ?? '', candidates), new Set(nextTried))
            : undefined;
        if (retryCount < maxRetries) {
            const { waitMs: wait, nextSpeed } = computeRetryPlan({
                error: axiosError,
                retryCount,
                throttle,
                willSwitchUrl: switchTo !== undefined
            });
            if (nextSpeed < throttle.currentSpeed) {
                kkkLogger.warn(`检测到下载断流，自动降速: ${formatBytes(throttle.currentSpeed)}/s -> ${formatBytes(nextSpeed)}/s`);
            }
            const reason = slow ? '下载持续低速' : `下载失败(${axiosError.code || axiosError.message})`;
            if (switchTo !== undefined) {
                kkkLogger.warn(`${reason}，换地址重试 (${retryCount + 1}/${maxRetries}): ${readUrlHost(switchTo)}`);
            }
            else {
                kkkLogger.warn(`${reason}，${Math.round(wait)}ms后重试 (${retryCount + 1}/${maxRetries})`);
            }
            if (wait > 0)
                await delay(wait);
            return await retry(retryCount + 1, {
                ...options,
                currentSpeed: nextSpeed,
                candidates,
                triedUrls: nextTried,
                lastUrl: url
            });
        }
        // 重试次数用完时优先抛我们自己那份错误，因为 `axiosError` 到这儿已经把原因丢干净了（内建路上 `abort()` 让 axios 抛的是 ERR_CANCELED，观测速率和地板速全没了）；多线程那条不需要，它抛的本来就是我们造的错误，`code` 会被 `toAxiosError` 原样搬过去
        if (slow && slowAbort !== undefined)
            throw slowAbort;
        throw axiosError;
    }
    finally {
        signal?.removeEventListener('abort', onCallerAbort);
    }
};
