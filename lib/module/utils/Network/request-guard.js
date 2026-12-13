import { isRecord } from '../primitives/record.js';
/** 初次尝试之外的重试次数，2 即总共尝试 3 次。 */
export const DEFAULT_REQUEST_MAX_RETRIES = 2;
/** 按单次尝试计，不是整个请求的总时长。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_BACKOFF_BASE_MS = 250;
const DEFAULT_BACKOFF_MAX_MS = 5_000;
const RETRYABLE_NETWORK_CODES = new Set([
    'EAI_AGAIN',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTDOWN',
    'EHOSTUNREACH',
    'ENETDOWN',
    'ENETRESET',
    'ENETUNREACH',
    'ENOTFOUND',
    'EPIPE',
    'ESOCKETTIMEDOUT',
    'ETIMEDOUT',
    'ERR_NETWORK',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_CONNECT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_SOCKET'
]);
/** 单次尝试超时，不是整个请求超时。 */
export class RequestTimeoutError extends Error {
    code = 'ERR_REQUEST_TIMEOUT';
    timeoutMs;
    constructor(timeoutMs) {
        super(`Request timed out after ${timeoutMs}ms`);
        this.name = 'RequestTimeoutError';
        this.timeoutMs = timeoutMs;
    }
}
/**
 * 从各种错误形状里取 HTTP 状态码。axios 风格（`error.response.status`）与裸 `status` 都认。
 *
 * 裸 `status` 优先：外部下载器（`Networks`、分片下载）抛的错只带这一个字段，
 * 只认 `response.status` 的实现会把它们一律当成「没有状态码」。
 *
 * @param error 捕获到的错误
 * @returns 取到的状态码；认不出形状时为 undefined
 */
export const readErrorStatus = (error) => {
    if (!isRecord(error))
        return undefined;
    if (typeof error.status === 'number')
        return error.status;
    if (isRecord(error.response) && typeof error.response.status === 'number')
        return error.response.status;
    return undefined;
};
/** HTTP 4xx 优先级高于网络类错误码，格式错误／鉴权失败／业务拒绝这些不会被重试放大。 */
export const isRetryableRequestError = (error) => {
    if (error instanceof RequestTimeoutError)
        return true;
    const status = readErrorStatus(error);
    if (status === 408 || status === 429 || (status !== undefined && status >= 500 && status < 600))
        return true;
    if (status !== undefined && status >= 400 && status < 500)
        return false;
    if (!isRecord(error))
        return false;
    const code = typeof error.code === 'string' ? error.code.toUpperCase() : '';
    if (RETRYABLE_NETWORK_CODES.has(code))
        return true;
    const name = typeof error.name === 'string' ? error.name : '';
    if (name === 'TimeoutError' || name === 'NetworkError')
        return true;
    const cause = error.cause;
    return cause !== undefined && cause !== error && isRetryableRequestError(cause);
};
/** 单次尝试硬超时 + 保守重试；controller／timer 状态全在函数局部，并发的 guard 互不干扰。 */
export async function runWithRequestGuard(task, options = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const maxRetries = options.maxRetries ?? DEFAULT_REQUEST_MAX_RETRIES;
    validateOptions(timeoutMs, maxRetries);
    const backoff = options.backoff ?? defaultBackoff;
    const sleep = options.sleep ?? defaultSleep;
    throwIfExternallyAborted(options.signal);
    for (let attempt = 0;; attempt++) {
        try {
            return await runAttempt(task, timeoutMs, options.signal);
        }
        catch (error) {
            // 调用方的取消优先级高于超时／网络错误。
            throwIfExternallyAborted(options.signal);
            if (attempt >= maxRetries || !isRetryableRequestError(error))
                throw error;
            const retryNumber = attempt + 1;
            const delayMs = backoff(retryNumber, error);
            if (!Number.isFinite(delayMs) || delayMs < 0) {
                throw new RangeError('RequestGuard backoff must return a finite, non-negative delay');
            }
            await sleepWithCancellation(delayMs, sleep, options.signal);
        }
    }
}
const runAttempt = async (task, timeoutMs, externalSignal) => {
    throwIfExternallyAborted(externalSignal);
    const controller = new AbortController();
    let terminalCause;
    let timeoutError;
    let externalReason;
    let removeExternalListener = () => { };
    const timeoutPromise = new Promise((_resolve, reject) => {
        const timeoutId = setTimeout(() => {
            if (terminalCause !== undefined)
                return;
            terminalCause = 'timeout';
            timeoutError = new RequestTimeoutError(timeoutMs);
            controller.abort(timeoutError);
            reject(timeoutError);
        }, timeoutMs);
        removeExternalListener = () => {
            clearTimeout(timeoutId);
        };
    });
    let externalAbortPromise;
    if (externalSignal) {
        externalAbortPromise = new Promise((_resolve, reject) => {
            const onAbort = () => {
                if (terminalCause !== undefined)
                    return;
                terminalCause = 'external';
                externalReason = getAbortReason(externalSignal);
                controller.abort(externalReason);
                reject(externalReason);
            };
            const clearTimeoutOnly = removeExternalListener;
            removeExternalListener = () => {
                clearTimeoutOnly();
                externalSignal.removeEventListener('abort', onAbort);
            };
            if (externalSignal.aborted)
                onAbort();
            else
                externalSignal.addEventListener('abort', onAbort, { once: true });
        });
    }
    let taskPromise;
    try {
        taskPromise = Promise.resolve(task(controller.signal));
    }
    catch (error) {
        taskPromise = Promise.reject(error);
    }
    const normalizedTaskPromise = taskPromise.catch((error) => {
        if (terminalCause === 'timeout')
            throw timeoutError;
        if (terminalCause === 'external')
            throw externalReason;
        throw error;
    });
    try {
        return await Promise.race([
            normalizedTaskPromise,
            timeoutPromise,
            ...(externalAbortPromise ? [externalAbortPromise] : [])
        ]);
    }
    finally {
        removeExternalListener();
    }
};
const sleepWithCancellation = async (delayMs, sleep, externalSignal) => {
    throwIfExternallyAborted(externalSignal);
    const controller = new AbortController();
    let externallyAborted = false;
    let externalReason;
    let removeExternalListener = () => { };
    let externalAbortPromise;
    if (externalSignal) {
        externalAbortPromise = new Promise((_resolve, reject) => {
            const onAbort = () => {
                if (externallyAborted)
                    return;
                externallyAborted = true;
                externalReason = getAbortReason(externalSignal);
                controller.abort(externalReason);
                reject(externalReason);
            };
            removeExternalListener = () => {
                externalSignal.removeEventListener('abort', onAbort);
            };
            if (externalSignal.aborted)
                onAbort();
            else
                externalSignal.addEventListener('abort', onAbort, { once: true });
        });
    }
    let sleepPromise;
    try {
        sleepPromise = Promise.resolve(sleep(delayMs, controller.signal));
    }
    catch (error) {
        sleepPromise = Promise.reject(error);
    }
    const normalizedSleepPromise = sleepPromise.catch((error) => {
        if (externallyAborted)
            throw externalReason;
        throw error;
    });
    try {
        await Promise.race([
            normalizedSleepPromise,
            ...(externalAbortPromise ? [externalAbortPromise] : [])
        ]);
    }
    finally {
        removeExternalListener();
    }
};
const defaultBackoff = (retryNumber) => Math.min(DEFAULT_BACKOFF_MAX_MS, DEFAULT_BACKOFF_BASE_MS * 2 ** (retryNumber - 1));
const defaultSleep = async (delayMs, signal) => {
    await new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(getAbortReason(signal));
            return;
        }
        const onAbort = () => {
            clearTimeout(timeoutId);
            reject(getAbortReason(signal));
        };
        const timeoutId = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);
        signal.addEventListener('abort', onAbort, { once: true });
    });
};
const validateOptions = (timeoutMs, maxRetries) => {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new RangeError('RequestGuard timeoutMs must be a finite number greater than zero');
    }
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
        throw new RangeError('RequestGuard maxRetries must be a non-negative safe integer');
    }
};
const throwIfExternallyAborted = (signal) => {
    if (signal?.aborted)
        throw getAbortReason(signal);
};
const getAbortReason = (signal) => {
    if (signal.reason !== undefined)
        return signal.reason;
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    return error;
};
