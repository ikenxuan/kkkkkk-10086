import { Base } from '../../../utils/host/Base.js';
import Common from '../../../utils/host/Common.js';
import Config from '../../../utils/config/Config.js';
import { Render } from '../../../utils/render/Render.js';
import { asAmagiResponse, runBilibiliDynamicPush } from './deliver.js';
import { buildAmagiRequestConfig, loadAmagiEnums } from '../../../utils/amagi/amagi-client.js';
import { withDownloadBucket } from '../../../utils/Network/DownloadBudget.js';
import { buildPushListGroupInfo, matchesGroup } from '../../common/push-list.js';
import { cleanOldDynamicCache, getBilibiliDB } from '../../../db/index.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
import { DEFAULT_BILIBILI_PUSH_TYPES, ensureConfigFields, normalizeBilibiliPushTypes, syncConfigToDatabase } from './subscription.js';
import { excludeAlreadyPushed, fetchBilibiliPushList } from './fetch.js';
const { DynamicType } = loadAmagiEnums();
export { DynamicType };
export { normalizeBilibiliPushTypes };
export class Bilibilipush extends Base {
    force = false;
    /**
     * @param e - 事件对象，定时任务触发时没有事件
     * @param force - 是否强制推送
     */
    constructor(e, force = false) {
        super(e);
        // 不拦 QQBot：开启全量消息后主动推送不受限；这里也不能提前 return，否则下面的 force 赋值会被跳过
        this.force = force;
    }
    /** 整段包在 `withDownloadBucket()` 里：主动推送不走 `runCoordinatedParse`，没有下载桶上下文时所有下载会落到 default 兜底桶，和别的平台抢额度 */
    async action() {
        return await withDownloadBucket('bilibili', async () => {
            try {
                await syncConfigToDatabase();
                ensureConfigFields(Config.pushlist.bilibili || []);
                const deletedCount = await cleanOldDynamicCache('bilibili', 1);
                if (deletedCount > 0) {
                    kkkLogger.info(`已清理 ${deletedCount} 条过期的B站动态缓存记录`);
                }
                const data = await this.getDynamicList(Config.pushlist.bilibili || []);
                const pushdata = await excludeAlreadyPushed(data.willbepushlist);
                if (Object.keys(pushdata).length === 0)
                    return true;
                if (this.force) {
                    return await this.forcepush(pushdata);
                }
                else {
                    return await this.getdata(pushdata);
                }
            }
            catch (error) {
                kkkLogger.error(error);
            }
        });
    }
    /**
     * 按动态类型渲染并发送；成功 true，失败 false
     * @param data - 包含动态相关信息的对象
     * @returns 成功 true，失败 false
     */
    async getdata(data) {
        return await runBilibiliDynamicPush(data, { amagi: this.amagi, e: this.e, setPushContext: v => { this.pushContext = v; } });
    }
    /**
     * 根据配置获取各 UP 当天的动态列表
     * @param userList - 用户列表
     * @returns 当天待推送的动态列表
     */
    async getDynamicList(userList) {
        return await fetchBilibiliPushList(userList, { amagi: this.amagi, setPushContext: v => { this.pushContext = v; } });
    }
    /**
     * 设置或更新指定 host_mid 的群订阅
     * @param data - 包含 card 对象
     * @returns 无返回值，订阅结果直接回复给用户
     */
    async setting(data) {
        const event = this.e;
        if (!event)
            return;
        const host_mid = Number(data.data.card.mid);
        const groupId = String(event.group_id ?? '');
        const botId = String(event.self_id ?? '');
        // 开关式命令：群里已订阅就取消，没订阅就添加；判断用快照够了，落盘时会拿磁盘最新值重新定位一次
        const snapshotItem = (Config.pushlist.bilibili ?? []).find(item => item.host_mid === host_mid);
        const isRemove = Boolean(snapshotItem?.group_id.some(entry => matchesGroup(entry, groupId)));
        // 落盘时从磁盘最新值重新定位、写成幂等（有则删 / 无则加）：别的群同时订阅同一 UP 时两边改动都能留下
        const saved = Config.update('pushlist', 'bilibili', (current) => {
            const list = Array.isArray(current) ? current : [];
            const index = list.findIndex(item => item.host_mid === host_mid);
            const item = index >= 0 ? list[index] : undefined;
            if (isRemove) {
                // 条目已经不在了：别处已经删过，直接认账
                if (!item)
                    return list;
                const remaining = item.group_id.filter(entry => !matchesGroup(entry, groupId));
                if (remaining.length === item.group_id.length)
                    return list;
                item.group_id = remaining;
                if (item.group_id.length === 0)
                    list.splice(index, 1);
                return list;
            }
            if (item) {
                if (item.group_id.some(entry => matchesGroup(entry, groupId)))
                    return list;
                item.group_id.push(`${groupId}:${botId}`);
                item.pushTypes = normalizeBilibiliPushTypes(item.pushTypes);
                return list;
            }
            list.push({
                switch: true,
                host_mid,
                group_id: [`${groupId}:${botId}`],
                remark: data.data.card.name,
                pushTypes: [...DEFAULT_BILIBILI_PUSH_TYPES]
            });
            return list;
        });
        if (!saved) {
            await event.reply?.('订阅配置保存失败，未执行本次数据库变更。');
            return;
        }
        try {
            const bilibiliDB = await getBilibiliDB();
            const isSubscribed = await bilibiliDB.isSubscribed(host_mid, groupId);
            if (isRemove && isSubscribed) {
                await bilibiliDB.unsubscribeBilibiliUser(groupId, host_mid);
            }
            else if (!isRemove && !isSubscribed) {
                await bilibiliDB.subscribeBilibiliUser(groupId, botId, host_mid, data.data.card.name);
            }
        }
        catch (error) {
            try {
                await event.reply?.('订阅配置已保存，数据库同步未完成。');
            }
            catch { }
            throw error;
        }
        if (isRemove) {
            await event.reply?.(`群：${event.group_name ?? ''}(${groupId})\n删除成功！${data.data.card.name}\nUID：${host_mid}`);
        }
        else {
            await event.reply?.(`群：${event.group_name ?? ''}(${groupId})\n添加成功！${data.data.card.name}\nUID：${host_mid}`);
            if (Config.bilibili?.push?.switch === false) {
                await event.reply?.('请发送「#kkk设置B站推送开启」以进行推送');
            }
        }
        await this.renderPushList();
    }
    /**
     * 手动触发推送；消息不含「全部」时只推本群订阅的 UP
     * @param data - 处理完成的推送列表
     */
    async forcepush(data) {
        const event = this.e;
        if (!event)
            return;
        const currentGroupId = String(event.group_id || '');
        const currentBotId = String(event.self_id || '');
        if (!(event.msg ?? '').includes('全部')) {
            const bilibiliDB = await getBilibiliDB();
            const subscriptions = await bilibiliDB.getGroupSubscriptions(currentGroupId);
            const subscribedUids = subscriptions.map(sub => sub.host_mid);
            const filteredData = {};
            for (const dynamicId in data) {
                const item = data[dynamicId];
                if (item && subscribedUids.includes(item.host_mid)) {
                    filteredData[dynamicId] = {
                        ...item,
                        targets: [{
                                groupId: currentGroupId,
                                botId: currentBotId
                            }]
                    };
                }
            }
            await this.getdata(filteredData);
        }
        else {
            await this.getdata(data);
        }
    }
    async renderPushList() {
        const event = this.e;
        if (!event)
            return;
        await syncConfigToDatabase();
        const bilibiliDB = await getBilibiliDB();
        const subscriptions = await bilibiliDB.getGroupSubscriptions(String(event.group_id ?? ''));
        if (!subscriptions || subscriptions.length === 0) {
            await event.reply?.(`当前群：${event.group_name ?? ''}(${event.group_id ?? ''})\n没有设置任何B站UP推送！\n可使用「#设置B站推送 + UP主UID」进行设置`);
            return;
        }
        const renderOpt = [];
        for (const subscription of subscriptions) {
            const host_mid = subscription.host_mid;
            const userInfo = asAmagiResponse(await this.amagi.bilibili.fetchUserCard({ host_mid }, buildAmagiRequestConfig()));
            const configItem = Config.pushlist.bilibili?.find(item => item.host_mid === host_mid);
            renderOpt.push({
                avatar_img: userInfo.data.data.card.face,
                username: userInfo.data.data.card.name,
                // card.mid 是数字，契约要字符串（模板直接把它当文本渲染）
                host_mid: String(userInfo.data.data.card.mid),
                fans: Common.count(userInfo.data.data.follower),
                total_favorited: Common.count(userInfo.data.data.like_num),
                following_count: Common.count(userInfo.data.data.card.attention),
                // 必须传：缺了这个字段卡片右上角那颗 ON/OFF 灯永远是 OFF
                switch: configItem?.switch !== false,
                // 契约要原始类型键数组：模板按键取 label，传拼好的中文串会让六个类型图标全灰
                pushTypes: normalizeBilibiliPushTypes(configItem?.pushTypes)
            });
        }
        const img = await Render('bilibili/userlist', {
            groupInfo: buildPushListGroupInfo(event),
            renderOpt
        });
        await event.reply?.(img);
    }
}
export { extractEmojisData, skipDynamic } from './deliver.js';
