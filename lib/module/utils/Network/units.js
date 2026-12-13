/** 字节单位与体积格式化。下载各路都要拿它算门槛、打日志，独立出来免得每个模块自己写一遍字面量。 */
export const MB = 1024 * 1024;
export const formatBytes = (bytes) => {
    if (!Number.isFinite(bytes))
        return 'unknown';
    if (bytes >= MB)
        return `${(bytes / MB).toFixed(1)}MB`;
    if (bytes >= 1024)
        return `${(bytes / 1024).toFixed(1)}KB`;
    return `${bytes}B`;
};
/** 速率的人话形式，`formatBytes` 的口径加个 `/s`。判定日志和面板文案都用它，免得一处写 KB 一处写 MB */
export const formatSpeed = (bytesPerSecond) => `${formatBytes(bytesPerSecond)}/s`;
const SPEED_UNITS = {
    b: 1,
    k: 1024,
    kb: 1024,
    m: MB,
    mb: MB,
    g: 1024 * MB,
    gb: 1024 * MB
};
/**
 * 把 `1mb/s` 这类人话读成字节/秒，让用户不必自己换算。
 *
 * **裸数字按 KB/s 解释**，不是按现在的默认单位：老配置里 `downloadSlowFloor: 256`
 * 写的就是 256KB/s，改成按 MB/s 读会把它放大 1024 倍，于是每次下载都被判低速、
 * 一路重启到重试次数用完 —— 而用户那份 yaml 一个字都没改。
 *
 * 负数收成 0 而不是 undefined：0 是「关掉判定」，回落默认值等于把用户明确填的
 * 「别判」翻成「按默认判」。认不出来的写法才回落，那种情况下关掉判定更危险。
 *
 * @param value 配置里的原始值：数字（KB/s）或带单位的字符串
 * @returns 字节/秒；认不出来时返回 undefined，回落到什么由调用方决定
 */
export const parseBytesPerSecond = (value) => {
    if (typeof value === 'number') {
        if (!Number.isFinite(value))
            return undefined;
        return value > 0 ? value * 1024 : 0;
    }
    if (typeof value !== 'string')
        return undefined;
    const match = /^\s*(-?\d+(?:\.\d+)?)\s*(b|kb?|mb?|gb?)?\s*(?:\/\s*s|ps)?\s*$/i.exec(value);
    if (match === null)
        return undefined;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount))
        return undefined;
    if (amount <= 0)
        return 0;
    return amount * (SPEED_UNITS[(match[2] ?? 'kb').toLowerCase()] ?? 1024);
};
