import { registerDisposer } from '../../hot-reload/index.js';
import { getErrorMessage } from '../primitives/error-message.js';
import { kkkLogger } from '../primitives/logger.js';
import { createQrImage } from '../render/qr-image.js';
import { Render } from '../render/Render.js';
import { PLATFORM_LABELS } from '../template-contracts/index.js';
import { resolveFirstMaster, sendPrivate } from './sender.js';
/** 一次验证最多等多久：平台撤回窗口 120 秒，留 10 秒给网络与程序时延 */
const VERIFY_WINDOW_MS = 110_000;
/** 重放间隔 */
const POLL_INTERVAL_MS = 10_000;
/** 超时后同平台的冷却窗：这段时间内再撞风控不再发码，防刷屏 */
const COOLDOWN_MS = 60_000;
/** 按平台单飞：同平台已有验证在等时，后撞上的立刻出错误卡片，主人只收到一张码 */
const pendingPlatforms = new Set();
/** 冷却按平台记：抖音超时不该挡住快手、小红书的验证 */
const cooldownUntilByPlatform = new Map();
/** 热重载时让旧代在途的轮询下一拍退出，否则它会继续重放最多 110 秒 */
let abortController = new AbortController();
registerDisposer('riskVerify:pending', () => {
    abortController.abort();
    abortController = new AbortController();
    pendingPlatforms.clear();
    cooldownUntilByPlatform.clear();
});
/**
 * 验证海报：优先走 `other/verifyQr` 模板，渲染失败退回裸二维码。
 * @param url 平台官方验证页地址
 * @param label 平台中文名
 * @returns 摊平后可直接拼进消息数组的图片段
 */
const renderVerifyImages = async (url, label) => {
    try {
        const images = await Render('other/verifyQr', {
            share_url: url,
            platform: label,
            expiresHint: `请在 ${VERIFY_WINDOW_MS / 1000} 秒内完成`
        });
        if (images && images.length > 0)
            return images;
    }
    catch (error) {
        kkkLogger.warn(`[风控验证] 模板渲染失败，退回纯二维码: ${getErrorMessage(error)}`);
    }
    return [await createQrImage(url)];
};
/**
 * 把风控验证码私聊给主人，等他在手机上过码后放行原请求。
 *
 * 只认 `AmagiError` 与 probe 闭包，不认识 amagi 客户端；`false` 一律表示「没放行」，调用方抛首次的错误出错误卡片。
 * @param event 触发本次解析的事件，用来找该私聊哪个 Bot 的主人
 * @param failure 带 `rawError.challenge.url` 的首次失败
 * @param probe 重放原请求：已放行为 true，仍被风控拦为 false，其它失败直接抛
 * @returns 在决策线内放行时为 true
 * @throws probe 抛出的非风控错误原样上抛，错误卡片才显示真实原因而不是「触发风控」
 */
export const handleRiskChallenge = async (event, failure, probe) => {
    const url = failure.rawError.challenge?.url;
    const platform = failure.envelope.meta?.platform;
    if (!url || !platform)
        return false;
    const label = PLATFORM_LABELS[platform] ?? platform;
    if (Date.now() < (cooldownUntilByPlatform.get(platform) ?? 0)) {
        kkkLogger.debug(`[风控验证] ${label} 处于冷却窗内，跳过`);
        return false;
    }
    if (pendingPlatforms.has(platform))
        return false;
    // has 与 add 之间不能有 await，否则同一 tick 的两个 challenge 都能过闸
    pendingPlatforms.add(platform);
    const { signal } = abortController;
    try {
        const target = await resolveFirstMaster(event);
        if (!target) {
            kkkLogger.warn(`[风控验证] ${label} 需要人机验证，但没有可用的主人私聊目标`);
            return false;
        }
        const message = [
            `【${label}】需要一次人机验证\n` +
                '请用手机扫码，在打开的官方页面里完成验证。\n' +
                '完成后不需要回复：我会自动检测到并继续刚才的解析。\n' +
                `超过 ${VERIFY_WINDOW_MS / 1000} 秒未完成会自动放弃，可稍后重新触发。`,
            ...await renderVerifyImages(url, label)
        ];
        try {
            if (!await sendPrivate(target.botId, target.master, message)) {
                kkkLogger.warn(`[风控验证] ${label} 验证码没能私聊给主人，本次不做自动验证`);
                return false;
            }
        }
        catch (error) {
            kkkLogger.warn(`[风控验证] ${label} 验证码私聊给主人失败，本次不做自动验证: ${getErrorMessage(error)}`);
            return false;
        }
        // 送达之后才开始计时，私聊里写的秒数才对得上
        const deadline = Date.now() + VERIFY_WINDOW_MS;
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
            if (signal.aborted)
                return false;
            if (await probe()) {
                kkkLogger.mark(`[风控验证] ${label} 已放行（${platform}）`);
                return true;
            }
        }
        cooldownUntilByPlatform.set(platform, Date.now() + COOLDOWN_MS);
        kkkLogger.warn(`[风控验证] ${label} 在 ${VERIFY_WINDOW_MS / 1000}s 内未完成（已通知主人）`);
        return false;
    }
    finally {
        // 已 abort 的旧流程不碰表：disposer 清过了，此时表里的同平台条目属于重载后新起的流程
        if (!signal.aborted)
            pendingPlatforms.delete(platform);
    }
};
