import common from '../../../runtime/common.js';
/** 协议的展示名：`hls` 显示成播放器认的 `M3U8`；表外的（B站 `ts`/`fmp4`）直接大写 */
const PROTOCOL_LABELS = {
    flv: 'FLV',
    hls: 'M3U8'
};
/** 协议在转发里的先后：FLV 全列完再列 M3U8。表外的排最后 */
const PROTOCOL_ORDER = ['flv', 'hls'];
/** 节点行首的图标，按协议分。表外的没有图标，不硬编一个 */
const PROTOCOL_ICONS = {
    flv: '🎥',
    hls: '📡'
};
/**
 * 拉流地址清单做成合并转发：第一条节点是房间信息，之后一条节点一个地址（六到八条带签名的长链塞一条消息在手机上没法读，散开才能单独长按复制），协议为第一排序键、画质第二。
 * 不判适配器：`common.makeForwardMsg` 在 TRSS-Yunzai 上恒可用（lib/common/common.js 兜底走 `Bot.makeForwardMsg`，只返回 node、不抛），不支持的适配器最坏是难看。清单为空返回 undefined，调用点跳过发送。
 * @param e 触发这次解析的事件
 * @param headline 第一条节点的房间信息
 * @param entries 地址清单
 * @returns 可以直接交给 `e.reply` 的转发消息；清单为空时返回 undefined，调用点跳过发送
 */
export const buildLiveStreamForward = async (e, headline, entries) => {
    if (entries.length === 0)
        return undefined;
    const nodes = [buildHeadlineNode(headline)];
    for (const entry of sortByProtocol(entries)) {
        const icon = PROTOCOL_ICONS[entry.protocol.toLowerCase()] ?? '';
        const label = PROTOCOL_LABELS[entry.protocol.toLowerCase()] ?? entry.protocol.toUpperCase();
        nodes.push(`${icon}${label}_${entry.qualityName}：${entry.url}`);
    }
    // 转发描述刻意传空串：宿主 lib/common/common.js 里 `if (dec) forwardMsg.push(...)`，给了会多出一条额外节点
    return await common.makeForwardMsg(e, nodes, '');
};
/**
 * 拼第一条节点。图片和文字放同一节点：拆成两条会让图和说明在转发列表里分两行
 * @param headline 房间信息
 * @returns 一条节点的内容
 */
const buildHeadlineNode = (headline) => {
    const lines = [
        headline.title && `📺标题：${headline.title}`,
        headline.author && `🎤作者：${headline.author}`,
        headline.online && `🏄‍♂️在线人数：${headline.online}`,
        headline.shareUrl && `🔗在线地址：${headline.shareUrl}`
    ].filter(Boolean);
    return headline.imageUrl
        ? [segment.image(headline.imageUrl), lines.join('\n')]
        : lines.join('\n');
};
/**
 * 协议优先、原顺序其次。表外协议给比表长的名次排到最后（直接用 `indexOf` 的 -1 会排到最前）。
 * 同协议内不再排序：入参已按画质从高到低给（见 `listDouyinLiveStreams`）。
 * @param entries 地址清单
 * @returns 排好序的新数组
 */
const sortByProtocol = (entries) => {
    const rank = (protocol) => {
        const index = PROTOCOL_ORDER.indexOf(protocol.toLowerCase());
        return index === -1 ? PROTOCOL_ORDER.length : index;
    };
    // 稳定排序：Array.prototype.sort 在 V8 上对同名次的元素保序，所以同协议内保持入参顺序
    return [...entries].sort((a, b) => rank(a.protocol) - rank(b.protocol));
};
