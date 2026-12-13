import { Networks } from '../../utils/Network/index.js';
import { parseSucceeded, parseUnresolved } from '../../utils/parse/parse-outcome.js';
import { kkkLogger } from '../../utils/primitives/logger.js';
/**
 * 解析快手分享链接，提取作品 ID
 * @param url 分享链接
 * @returns 成功时携带作品 ID，无法识别时为 unresolved
 */
export async function GetKuaishouID(url) {
    const longLink = await new Networks({ url }).getLongLink();
    let result;
    const warnUnrecognized = () => {
        kkkLogger.warn(`[快手链接] 无法获取作品ID，无法识别的链接: ${longLink}`);
    };
    switch (true) {
        case /(?:[?&])photoId=/.test(longLink): {
            const workid = longLink.match(/[?&]photoId=([^&]+)/)?.[1];
            if (!workid) {
                warnUnrecognized();
                break;
            }
            result = {
                type: 'one_work',
                id: workid,
                photoId: workid,
                P: '快手'
            };
            break;
        }
        case /kuaishou\.com\/short-video\/([^?]+)/.test(longLink): {
            const workid = longLink.match(/short-video\/([^?]+)/);
            result = {
                type: 'one_work',
                id: workid?.[1],
                photoId: workid?.[1],
                P: '快手'
            };
            break;
        }
        default:
            warnUnrecognized();
            break;
    }
    kkkLogger.debug?.(result);
    return result ? parseSucceeded(result) : parseUnresolved(`快手链接里取不到作品ID: ${url}`);
}
