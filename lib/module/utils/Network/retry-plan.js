/**
 * 下载重试的退避与降速决策。
 *
 * 保持成不碰 IO 的纯函数是为了能单测：埋回 `attemptDownloadStream` 的 catch 块里，
 * 想钉住「403 等多久、断流降到多少」就得先造出一个会 403 的服务器，
 * 摘出来只要喂一个 AxiosError 形状就够了。
 */
import { isSslError } from './errors.js';
export const computeRetryPlan = (input) => {
    const { error, retryCount, throttle, willSwitchUrl, random = Math.random } = input;
    const is403or429 = error.response?.status === 403 || error.response?.status === 429;
    const isReset = error.code === 'ECONNRESET' || error.code === 'ECONNABORTED';
    const isTimeout = error.code === 'ETIMEDOUT';
    const sslError = isSslError(error);
    const nextSpeed = isReset && throttle.enabled && throttle.autoReduce
        ? Math.max(throttle.currentSpeed * 0.6, throttle.minSpeed)
        : throttle.currentSpeed;
    // 换新地址不必退避（慢/坏的是刚才那个节点），但 403 / 429 例外 —— 前者多半是签名过期、换节点拿到的还是同一批签名，后者按 IP 算也躲不掉
    const waitMs = willSwitchUrl && !is403or429
        ? 0
        : is403or429
            ? 3000 + random() * 2000
            : isReset
                ? 2000 + retryCount * 1000
                : isTimeout
                    ? 2000
                    : sslError
                        ? 1500 + retryCount * 500
                        : 1500 * (retryCount + 1);
    return { waitMs, nextSpeed };
};
