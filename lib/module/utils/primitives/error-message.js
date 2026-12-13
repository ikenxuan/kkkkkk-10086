// unknown -> 一句话文本，鸭子类型优先读 .message（裸对象、跨 realm Error 都能出内容），任何输入不抛；与 ErrorHandler/render.ts normalizeError（结构化卡片）、ffmpeg.ts stringifyError（日志序列化）分工不同，勿合并
import { isRecord } from './record.js';
// 原型为 null 的对象没有 toString，String() 会抛
const stringifyUnknown = (value) => {
    try {
        return String(value);
    }
    catch {
        return Object.prototype.toString.call(value);
    }
};
/**
 * @param error catch 到的任意值
 * @returns 可直接拼进日志或回复文本的字符串，任何输入都不抛
 */
export const getErrorMessage = (error) => {
    if (typeof error === 'object' && error !== null) {
        try {
            // 不用 `'message' in error`：message 是会抛的 getter 时 `in` 不触发但读取会抛
            const message = Reflect.get(error, 'message');
            if (message)
                return stringifyUnknown(message);
        }
        catch {
            // getter 抛了就当没有 message
        }
    }
    return stringifyUnknown(error);
};
/**
 * 兜底值不在这里定：清缓存记失败要 `'UNKNOWN'`，下载与 CDN 分类拿它比对要空串，各自在调用点 `??`
 * @param error catch 到的任意值
 * @returns 错误上的字符串 `code`（`ENOENT`、`ECONNRESET`、`MULTIPART_*` 这类），没有时为 undefined
 */
export const getErrorCode = (error) => isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
