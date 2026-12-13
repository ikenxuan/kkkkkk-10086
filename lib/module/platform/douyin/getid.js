import { DOUYIN_HOST_SUFFIXES } from '../link-hosts.js';
import { baseHeaders, Networks } from '../../utils/Network/index.js';
import { parseSucceeded, parseUnresolved } from '../../utils/parse/parse-outcome.js';
import { kkkLogger } from '../../utils/primitives/logger.js';
/** 合集链接：短剧 302 到 /share/playlet/detail/<id>/，普通合集 302 到 /share/mix/detail/<id>/，非移动端 UA 再跳到 www.douyin.com/collection/<id> */
const MIX_PATH = /\/(?:share\/(?:playlet|mix)\/detail|collection)\/(\d+)/;
/**
 * 短链展开前的主机校验：下面两跳请求都会跟随重定向，不拦的话消息里伪装成抖音链接的内网地址也会被请求（SSRF）。
 * @param url 待展开的链接
 * @returns 主机是抖音自家域名或其子域时为 true；解析不了的串为 false
 */
const isDouyinHost = (url) => {
    try {
        const hostname = new URL(url).hostname.toLowerCase();
        return DOUYIN_HOST_SUFFIXES.some(suffix => hostname === suffix || hostname.endsWith(`.${suffix}`));
    }
    catch {
        return false;
    }
};
/**
 * 未解析状态与原始 ID 对象分开，避免失败哨兵进入下游
 * @param url 分享链接
 * @param log 是否记录日志
 */
export const getDouyinID = async (url, log = true) => {
    const reason = '无法识别的抖音链接，getid 判为 type: undefined（原始链接见 [抖音链接] 那条 warn）';
    // 直接返回而不是拿原串去套下面的模式：`https://任意站/video/123` 也会被认成作品号
    if (!isDouyinHost(url)) {
        if (log)
            kkkLogger.warn(`[抖音链接] 不是抖音域名，不展开: ${url}`);
        return parseUnresolved(reason);
    }
    let result;
    let longLink = '';
    try {
        longLink = await new Networks({
            url,
            headers: baseHeaders
        }).getLongLink();
        if (!longLink || longLink === '') {
            kkkLogger.error('获取抖音长链接失败，请稍后再试');
            return parseUnresolved(reason);
        }
        if (longLink === url) {
            const response = await fetch(longLink, { redirect: 'follow' });
            if (response.url && response.url !== url)
                longLink = response.url;
        }
        const urlPatterns = [
            [
                'live_webcast',
                url => url.includes('webcast.amemv.com'),
                url => {
                    const sec_uid = /sec_user_id=([^&]+)/.exec(url);
                    return {
                        type: 'live_room_detail',
                        sec_uid: sec_uid?.[1]
                    };
                }
            ],
            [
                'live_direct',
                url => url.includes('live.douyin.com'),
                url => {
                    // 用正则取路径首段而不是 `split('/').pop()`（分享链接普遍带 query、有时带尾斜杠，pop() 会把脏值或空串当房间号发出去）；取到的是 web_rid 而非接口要的 room_id_str，字段名沿用 `room_id` 是兼容既有消费方（pushPreview.ts 当 webRid 用），真正的 room_id 由消费方反查
                    const match = /live\.douyin\.com\/([A-Za-z\d_-]+)/.exec(url);
                    return {
                        type: 'live_room_detail',
                        room_id: match?.[1]
                    };
                }
            ],
            // 网页端合集页带 modal_id，排在 modal 之后会被当成单个作品
            ['mix', url => MIX_PATH.test(url), url => ({ type: 'mix_work', mix_id: MIX_PATH.exec(url)?.[1] })],
            [
                'work',
                url => /(?:video|article|note)\/\d+/.test(url),
                url => ({
                    type: 'one_work',
                    aweme_id: url.match(/(?:video|article|note)\/(\d+)/)?.[1]
                })
            ],
            [
                'slides',
                url => /slides\/\d+/.test(url),
                url => ({
                    type: 'one_work',
                    aweme_id: url.match(/slides\/(\d+)/)?.[1],
                    is_mp4: false
                })
            ],
            [
                'modal',
                url => /modal_id=(\d+)/.test(url),
                url => ({
                    type: 'one_work',
                    aweme_id: url.match(/modal_id=(\d+)/)?.[1],
                    is_mp4: true
                })
            ],
            [
                'user',
                url => /https:\/\/(?:www\.douyin\.com|www\.iesdouyin\.com)\/(?:share\/)?user\/\S+/.test(url),
                url => ({
                    type: 'user_dynamic',
                    sec_uid: url.match(/user\/([a-zA-Z0-9_-]+)\b/)?.[1]
                })
            ],
            // 排在最后，所以 query 里的 music_id 只会接管别的模式都不认的链接（对口型挑战分享的 share/trends 就只有这一种形式）
            [
                'music',
                url => /music\/\d+/.test(url) || /[?&]music_id=\d+/.test(url),
                url => ({
                    type: 'music_work',
                    music_id: (/music\/(\d+)/.exec(url) ?? /[?&]music_id=(\d+)/.exec(url))?.[1]
                })
            ]
        ];
        for (const [name, test, extract] of urlPatterns) {
            if (test(longLink)) {
                result = extract(longLink);
                if (log)
                    kkkLogger.info(`[抖音链接] 类型: ${name}`, result);
                break;
            }
        }
    }
    catch (error) {
        kkkLogger.error('[抖音链接] 解析失败:', error);
    }
    if (!result && log) {
        kkkLogger.warn(`[抖音链接] 无法识别的链接: ${longLink}`);
    }
    return result ? parseSucceeded(result) : parseUnresolved(reason);
};
