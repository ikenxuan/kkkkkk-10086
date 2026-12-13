import Common from '../../../utils/host/Common.js';
/**
 * 考虑到不同字符的显示宽度不同（如中文、emoji等）
 * @param str - 要计算宽度的字符串
 * @returns 字符串的显示宽度
 */
export const getStringDisplayWidth = (str) => {
    let width = 0;
    for (let i = 0; i < str.length; i++) {
        const code = str.codePointAt(i);
        if (!code)
            continue;
        // 处理emoji和特殊Unicode字符
        if (code > 0xFFFF) {
            width += 2;
            i++; // 跳过代理对的后半部分
        }
        else if ( // 处理中文字符和其他全角字符
        (code >= 0x3000 && code <= 0x9FFF) || // 中文字符范围
            (code >= 0xFF00 && code <= 0xFFEF) || // 全角ASCII、全角标点
            code === 0x2026 || // 省略号
            code === 0x2014 || // 破折号
            (code >= 0x2E80 && code <= 0x2EFF) || // CJK部首补充
            (code >= 0x3000 && code <= 0x303F) || // CJK符号和标点
            (code >= 0x31C0 && code <= 0x31EF) || // CJK笔画
            (code >= 0x3200 && code <= 0x32FF) || // 封闭式CJK字母和月份
            (code >= 0x3300 && code <= 0x33FF) || // CJK兼容
            (code >= 0xAC00 && code <= 0xD7AF) || // 朝鲜文音节
            (code >= 0xF900 && code <= 0xFAFF) || // CJK兼容表意文字
            (code >= 0xFE30 && code <= 0xFE4F) // CJK兼容形式
        ) {
            width += 2;
        }
        else if (code === 0x200D || (code >= 0xFE00 && code <= 0xFE0F) || (code >= 0x1F3FB && code <= 0x1F3FF)) { // emoji修饰符和连接符，不占宽度
            width += 0;
        }
        else { // 普通ASCII字符
            width += 1;
        }
    }
    return width;
};
/**
 * @param col1 - 第一列文本
 * @param col2 - 第二列文本
 * @param targetLength - 目标长度
 * @returns 对齐后的文本
 */
export const alignTwoColumns = (col1, col2, targetLength) => {
    const col1Width = getStringDisplayWidth(col1);
    const spacesNeeded = targetLength - col1Width + 5; // 5是两列之间的固定间距
    return col1 + ' '.repeat(spacesNeeded) + col2;
};
/**
 * 格式化视频统计信息为三行，每行两个数据项，并保持对齐
 * @param view - 播放量
 * @param danmaku - 弹幕数
 * @param like - 点赞数
 * @param coin - 投币数
 * @param share - 转发数
 * @param favorite - 收藏数
 * @returns 格式化后的统计信息字符串
 */
export const formatVideoStats = (view, danmaku, like, coin, share, favorite) => {
    const viewText = `📊 播放量: ${Common.count(view)}`;
    const danmakuText = `💬 弹幕: ${Common.count(danmaku)}`;
    const likeText = `👍 点赞: ${Common.count(like)}`;
    const coinText = `🪙 投币: ${Common.count(coin)}`;
    const shareText = `🔄 转发: ${Common.count(share)}`;
    const favoriteText = `⭐ 收藏: ${Common.count(favorite)}`;
    const firstColItems = [viewText, likeText, shareText];
    const maxFirstColLength = Math.max(...firstColItems.map(item => getStringDisplayWidth(item)));
    const line1 = alignTwoColumns(viewText, danmakuText, maxFirstColLength);
    const line2 = alignTwoColumns(likeText, coinText, maxFirstColLength);
    const line3 = alignTwoColumns(shareText, favoriteText, maxFirstColLength);
    return `${line1}\n${line2}\n${line3}`;
};
