/**
 * API 服务的鉴权。
 *
 * 密钥留空时自动生成并写回 `config/config/app.yaml`：让用户自己去想一串随机串、
 * 再手抄进 yaml，实际结果只会是没人配、端口一直那么开着。
 *
 * 守卫只挂 `/api` 与 `/amagi/api`。那两组路由会把用户的 cookie 带去上游平台，
 * 露出去等于把账号交出去；而 `/kkk/v1/stream`、`/kkk/v1/video` 与 `/kkk/ssr/video`
 * 下面那几条是发在聊天里给人点开看的预览页，加上鉴权反而用不了。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import Config from '../utils/config/Config.js';
import { kkkLogger } from '../utils/primitives/logger.js';
import { sendUnauthorized } from './response.js';
/**
 * `Config.modify` 拒写时用的进程内密钥。
 *
 * 用户 yaml 解析不动时写回必然失败，每次都现生成一把新的等于让刚发出去的二维码立刻失效；
 * 每一代热重载都从空串重来；写回成功或选用有效配置时清空，避免配置清空后旧密钥复活。
 */
let fallbackKey = '';
/** 48 个十六进制字符 */
const generateAuthKey = () => randomBytes(24).toString('hex');
/**
 * 先各自摘要再比较：`timingSafeEqual` 要求两段等长，而按字符逐位比会漏出密钥长度的时序侧信道。
 * @param provided 请求带来的密钥
 * @param expected 当前生效的密钥
 * @returns 两者一致时为 true
 */
const isSameKey = (provided, expected) => timingSafeEqual(createHash('sha256').update(provided).digest(), createHash('sha256').update(expected).digest());
/**
 * 选用有效配置时清空旧临时值，不生成密钥、不写盘。
 * @returns 配置里的值，否则为尚未退出的临时密钥；都没有时为空串
 */
export const resolveAPIServerAuthKey = () => {
    const configured = Config.app.APIServerAuthKey;
    if (typeof configured === 'string' && configured.trim()) {
        fallbackKey = '';
        return configured.trim();
    }
    return fallbackKey;
};
/**
 * 拿到一把可用的密钥，空值时生成并写回配置。
 *
 * 写回失败时保留临时密钥供同代复用；写回成功后只依赖配置，不留旧值兜底。
 * @returns 当前生效的 API 服务密钥
 */
export const ensureAPIServerAuthKey = () => {
    const current = resolveAPIServerAuthKey();
    if (current)
        return current;
    const generated = generateAuthKey();
    fallbackKey = generated;
    if (Config.modify('app', 'APIServerAuthKey', generated)) {
        fallbackKey = '';
        kkkLogger.mark('[API 服务] 已生成鉴权密钥并写入 config/config/app.yaml');
    }
    else {
        kkkLogger.warn('[API 服务] 鉴权密钥写回 app.yaml 失败，本次运行使用临时密钥，重启后会变化');
    }
    return generated;
};
/**
 * 逐请求读密钥，好让锅巴里改完立即生效。
 *
 * 未配置密钥时直接放行；配置了密钥时校验 Authorization Bearer 头。
 * @returns 可直接 `app.use` 的守卫
 */
export const createApiAuthGuard = () => (req, res, next) => {
    const expected = resolveAPIServerAuthKey();
    if (!expected) {
        next();
        return;
    }
    const header = req.headers.authorization ?? '';
    const provided = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim() ?? '';
    if (!provided || !isSameKey(provided, expected)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        sendUnauthorized(res, '鉴权失败：请在 Authorization 头里带上 Bearer 密钥');
        return;
    }
    next();
};
const WEB_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WEB_SESSION_PREFIX = 'kkk-webui-session:';
const signWebSession = (expiresAt, key) => createHmac('sha256', key).update(`${WEB_SESSION_PREFIX}${expiresAt}`).digest('hex');
/**
 * 轮换 API 服务密钥并写回 `config/config/app.yaml`。
 *
 * 写盘失败时不改动 `fallbackKey`，确保既有密钥与会话令牌不受影响。
 * @returns 写回成功时为 true
 */
export const rotateAPIServerAuthKey = () => {
    const generated = generateAuthKey();
    if (Config.modify('app', 'APIServerAuthKey', generated)) {
        fallbackKey = '';
        kkkLogger.mark('[API 服务] 已轮换鉴权密钥并写入 config/config/app.yaml');
        return true;
    }
    kkkLogger.warn('[API 服务] 轮换鉴权密钥写回 app.yaml 失败，保留原有密钥');
    return false;
};
/**
 * 校验调用方提交的密钥是否与当前生效的 API 服务密钥一致。
 *
 * 当前无生效密钥时直接放行，与 `createApiAuthGuard` 保持同一口径。
 * @param provided 调用方提交的密钥
 * @returns 校验通过时为 true
 */
export const checkAPIServerAuthKey = (provided) => {
    const expected = resolveAPIServerAuthKey();
    if (!expected)
        return true;
    if (!provided)
        return false;
    return isSameKey(provided, expected);
};
/**
 * 基于当前生效密钥签发 7 天有效期的无状态 WebUI 会话令牌。
 *
 * @returns 含令牌与过期时间戳（毫秒）的对象
 * @throws 无（未配置密钥时返回无密钥会话标识 `open`，后续一旦设置密钥即自动失效）
 */
export const issueWebSession = () => {
    const key = resolveAPIServerAuthKey();
    const expiresAt = Date.now() + WEB_SESSION_TTL_MS;
    if (!key)
        return { token: 'open', expiresAt };
    const sig = signWebSession(expiresAt, key);
    return { token: `${expiresAt}.${sig}`, expiresAt };
};
/**
 * 校验无状态 WebUI 会话令牌：未配置密钥时直接放行；已配置时校验格式、过期时间与 HMAC 签名。
 *
 * @param token 待校验的令牌字符串
 * @returns 有效时为 true
 */
export const verifyWebSession = (token) => {
    const key = resolveAPIServerAuthKey();
    if (!key)
        return true;
    if (!token)
        return false;
    const dotIndex = token.indexOf('.');
    if (dotIndex <= 0 || dotIndex !== token.lastIndexOf('.'))
        return false;
    const expiresStr = token.slice(0, dotIndex);
    const sig = token.slice(dotIndex + 1);
    if (!/^\d+$/.test(expiresStr) || !sig)
        return false;
    const expiresAt = Number(expiresStr);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())
        return false;
    return isSameKey(sig, signWebSession(expiresAt, key));
};
