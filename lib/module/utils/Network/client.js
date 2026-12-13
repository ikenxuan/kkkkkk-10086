import { constants as cryptoConstants } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import axios, {} from 'axios';
import { registerDisposer } from '../../hot-reload/index.js';
import Config, { resolveProxy } from '../config/Config.js';
import { runWithDownloadSlot } from './DownloadBudget.js';
import { attemptDownloadStream } from './download-pipeline.js';
import { delay, isSslError, toAxiosError } from './errors.js';
import { getRandomUserAgent } from './user-agent.js';
import { kkkLogger } from '../primitives/logger.js';
const ACTIVE_DOWNLOAD_PATHS_KEY = Symbol.for('kkk.network.active-download-paths');
const globalStore = globalThis;
export class Networks {
    axiosInstance;
    proxy;
    headers;
    url;
    type;
    method;
    body;
    timeout;
    headersTimeout;
    filepath;
    maxRetries;
    userAgent;
    httpAgent;
    httpsAgent;
    downloadBucket;
    signal;
    constructor(data) {
        this.headers = data.headers || {};
        this.url = data.url;
        this.type = data.type || 'json';
        this.method = data.method || 'GET';
        this.body = data.body || '';
        this.timeout = data.timeout || 30000;
        this.headersTimeout = data.headersTimeout || 3000;
        this.filepath = data.filepath;
        // `??` 而不是 `||`：`maxRetries: 0`（「一次就够，别重试」）用 `||` 会静默变成 3
        this.maxRetries = data.maxRetries ?? 3;
        this.downloadBucket = data.downloadBucket;
        this.signal = data.signal;
        this.userAgent = getRandomUserAgent();
        this.proxy = resolveProxy(Config.request?.proxy);
        const agentOptions = {
            keepAlive: true,
            keepAliveMsecs: 1000,
            maxSockets: 64,
            maxFreeSockets: 32,
            timeout: this.timeout,
            scheduling: 'fifo'
        };
        const httpsAgentOptions = {
            ...agentOptions,
            rejectUnauthorized: false,
            minVersion: 'TLSv1',
            maxVersion: 'TLSv1.3',
            secureOptions: cryptoConstants.SSL_OP_NO_SSLv2 | cryptoConstants.SSL_OP_NO_SSLv3 | cryptoConstants.SSL_OP_NO_COMPRESSION
        };
        this.httpAgent = new http.Agent(agentOptions);
        this.httpsAgent = new https.Agent(httpsAgentOptions);
        this.axiosInstance = axios.create({
            timeout: this.timeout,
            maxRedirects: 5,
            validateStatus: status => status >= 200 && status < 300
        });
    }
    getConfig(retryCount = 0) {
        const headers = {
            'User-Agent': this.userAgent,
            Accept: '*/*',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'Accept-Encoding': 'gzip, deflate, br',
            ...this.headers,
            ...(retryCount > 0 ? { 'Cache-Control': 'no-cache', Connection: 'close' } : {})
        };
        const config = {
            url: this.url,
            method: this.method,
            headers,
            responseType: this.type,
            timeout: this.timeout,
            proxy: this.proxy,
            data: this.method === 'POST' ? this.body : undefined
        };
        if (this.url.startsWith('https:'))
            config.httpsAgent = this.httpsAgent;
        else if (this.url.startsWith('http:'))
            config.httpAgent = this.httpAgent;
        return config;
    }
    async request(retryCount = 0) {
        try {
            return await this.axiosInstance(this.getConfig(retryCount));
        }
        catch (error) {
            const axiosError = toAxiosError(error);
            const isSSLError = isSslError(axiosError);
            if (axiosError.response?.status === 429 || axiosError.response?.status === 403) {
                if (retryCount < this.maxRetries) {
                    await delay(2000 + Math.random() * 1000 + retryCount * 1000);
                    return await this.request(retryCount + 1);
                }
            }
            else if (retryCount < this.maxRetries && (isSSLError || !axiosError.response)) {
                await delay(1000 * (retryCount + 1));
                return await this.request(retryCount + 1);
            }
            // 必须抛 Error 而不是裸字符串：ErrorHandler 的 normalizeError 拿不到 stack 时错误卡片的堆栈区不渲染
            throw axiosError;
        }
    }
    async getLongLink(url = '', retryCount = 0) {
        const targetUrl = url || this.url;
        try {
            const response = await this.axiosInstance.get(targetUrl, {
                ...this.getConfig(retryCount),
                timeout: 5000,
                maxRedirects: 5
            });
            return response.request?.res?.responseUrl || response.config?.url || targetUrl;
        }
        catch (error) {
            const axiosError = toAxiosError(error);
            if (retryCount < this.maxRetries) {
                await delay(1000 * (retryCount + 1));
                return await this.getLongLink(targetUrl, retryCount + 1);
            }
            kkkLogger.error(`获取重定向链接失败: ${axiosError.message}`);
            return targetUrl;
        }
    }
    async getLocation(retryCount = 0) {
        try {
            const response = await this.axiosInstance.get(this.url, {
                ...this.getConfig(retryCount),
                timeout: 3000,
                maxRedirects: 0,
                validateStatus: status => status >= 300 && status < 400
            });
            return String(response.headers.location || this.url);
        }
        catch (error) {
            const axiosError = toAxiosError(error);
            if (retryCount < this.maxRetries && axiosError.code !== 'ERR_BAD_REQUEST') {
                await delay(1000 * (retryCount + 1));
                return await this.getLocation(retryCount + 1);
            }
            kkkLogger.error(`获取首个302重定向地址失败: ${axiosError.message}`);
            return String(axiosError.response?.headers.location || this.url);
        }
    }
    async getData() {
        const result = await this.request();
        if (result.status === 429)
            throw new Error('触发速率限制');
        return result.data;
    }
    async getHeaders(retryCount = 0) {
        try {
            const config = this.getConfig(retryCount);
            const response = await this.axiosInstance.get(this.url, {
                ...config,
                timeout: this.headersTimeout,
                headers: { ...config.headers, Range: 'bytes=0-0' }
            });
            return response.headers;
        }
        catch (error) {
            const axiosError = toAxiosError(error);
            if (retryCount < this.maxRetries) {
                await delay(1000 * (retryCount + 1));
                return await this.getHeaders(retryCount + 1);
            }
            throw axiosError;
        }
    }
    /**
     * 下载到 `filepath`，整个过程占一格所属平台桶的连接额度。
     * 额度只在公开入口申请：私有重试复用任务，每层都申请会让重试在持有额度时再抢一格，桶满时整批互相等死。
     */
    async downloadStream(progressCallback, retryCount = 0, options = {}) {
        if (!this.filepath)
            throw new TypeError('下载文件路径不能为空');
        this.signal?.throwIfAborted();
        const resolvedPath = path.resolve(this.filepath);
        const key = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
        const activePaths = globalStore[ACTIVE_DOWNLOAD_PATHS_KEY] ??= new Map();
        if (activePaths.has(key)) {
            throw Object.assign(new Error('下载目标正被其他任务占用'), { code: 'KKK_DOWNLOAD_PATH_BUSY' });
        }
        const owner = Symbol('download-path-owner');
        activePaths.set(key, owner);
        const task = { ownedUrl: undefined };
        try {
            registerDisposer('network.active-download-paths', () => {
                if (activePaths.size === 0 && globalStore[ACTIVE_DOWNLOAD_PATHS_KEY] === activePaths) {
                    delete globalStore[ACTIVE_DOWNLOAD_PATHS_KEY];
                }
            });
            return await runWithDownloadSlot(async () => await this.attemptDownloadStream(progressCallback, retryCount, options, task), { bucket: this.downloadBucket, signal: this.signal });
        }
        finally {
            if (activePaths.get(key) === owner)
                activePaths.delete(key);
        }
    }
    /** `retry` 只回私有入口，复用同一任务，避免重复申请路径与额度。 */
    async attemptDownloadStream(progressCallback, retryCount, options, task) {
        return await attemptDownloadStream({
            url: this.url,
            headers: this.headers,
            userAgent: this.userAgent,
            proxy: this.proxy,
            httpAgent: this.httpAgent,
            httpsAgent: this.httpsAgent,
            axiosInstance: this.axiosInstance,
            timeout: this.timeout,
            maxRetries: this.maxRetries,
            filepath: this.filepath,
            downloadBucket: this.downloadBucket,
            signal: this.signal,
            task,
            retry: async (nextRetryCount, nextOptions) => await this.attemptDownloadStream(progressCallback, nextRetryCount, nextOptions, task)
        }, progressCallback, retryCount, options);
    }
}
