/**
 * APP 扫码登录：把 API 服务的地址与鉴权密钥编进二维码，私聊发给触发的主人。
 *
 * 二维码里带的是密钥本身，所以群里触发也只走私聊 —— 发在群里等于把 API 服务的凭据公开出去。
 */
import Config from '../module/utils/config/Config.js';
import { Render } from '../module/utils/render/Render.js';
import { wasMessageSent } from '../module/utils/primitives/send-result.js';
import { resolveQrLoginHost } from '../module/server/address.js';
import { ensureAPIServerAuthKey } from '../module/server/auth.js';
import { resolveTriggerAvatarUrl } from '../module/utils/primitives/avatar.js';
import { kkkLogger } from '../module/utils/primitives/logger.js';
/**
 * 只走私聊发二维码。
 * @param e 触发事件
 * @param message 渲染好的二维码消息段
 * @returns 真的发出去了时为 true
 */
const sendPrivately = async (e, message) => {
    if (e.isPrivate)
        return wasMessageSent(await e.reply?.(message));
    const userId = String(e.user_id ?? '');
    if (!userId)
        return false;
    const friend = e.bot?.pickFriend?.(userId) ?? Bot?.[String(e.self_id ?? '')]?.pickFriend?.(userId);
    if (!friend?.sendMsg)
        return false;
    return wasMessageSent(await friend.sendMsg(message));
};
export class kkkQrLogin extends plugin {
    constructor() {
        super({
            name: 'kkkkkk-10086-APP扫码登录',
            dsc: 'APP 扫码登录',
            event: 'message',
            priority: 100,
            rule: [
                {
                    // 不照上游写成 /^#?(kkk)?登录$/i：那个正则连光秃秃的「登录」都吃，于是群里任何非主人说一句「登录」都会收到一句「暂无权限」
                    reg: /^#?kkk\s*登录$/i,
                    fnc: 'appLogin',
                    permission: 'master'
                }
            ]
        });
    }
    /**
     * @param e 触发命令的事件
     * @returns 处理完毕时为 true
     */
    async appLogin(e) {
        if (!Config.app.APIServer) {
            await e.reply('API 服务未开启，二维码指向的端口是关着的。请先在锅巴面板打开「API 服务开关」并重启 Bot');
            return true;
        }
        const { pluginServerPort } = await import('../module/server/index.js');
        const port = pluginServerPort();
        if (port === undefined) {
            await e.reply('API 服务没在监听，或插件命令还是旧版本，请重启 Bot');
            return true;
        }
        const authKey = ensureAPIServerAuthKey();
        const host = await resolveQrLoginHost();
        const serverUrl = `http://${host}:${port}`;
        const rendered = await Render('other/qrlogin', {
            // 二维码编的就是这段 JSON，扫出来直接是连接信息
            share_url: JSON.stringify({ protocol: 'http', host, port, authKey }),
            serverUrl,
            avatarUrl: resolveTriggerAvatarUrl(e)
        });
        if (!rendered) {
            await e.reply('二维码渲染失败，请查看日志');
            return true;
        }
        if (!await sendPrivately(e, rendered)) {
            await e.reply('二维码发送失败，请先添加 Bot 为好友后重试');
            return true;
        }
        kkkLogger.mark(`[APP扫码登录] 二维码已私聊发送，服务地址 ${serverUrl}`);
        if (e.isGroup)
            await e.reply('登录二维码已私聊发送，请查收~');
        return true;
    }
}
