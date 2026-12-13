import { Base } from '../../../utils/host/Base.js';
import { Render } from '../../../utils/render/Render.js';
import Config from '../../../utils/config/Config.js';
import Common from '../../../utils/host/Common.js';
import { cleanOldDynamicCache, getDouyinDB } from '../../../db/index.js';
import { buildAmagiRequestConfig } from '../../../utils/amagi/amagi-client.js';
import { withDownloadBucket } from '../../../utils/Network/DownloadBudget.js';
import { buildPushListGroupInfo, matchesGroup } from '../../common/push-list.js';
import { getDouyinLiveVideoUrl } from '../work-type.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
import { checkremark, DEFAULT_DOUYIN_PUSH_TYPES, ensureConfigFields, normalizePushTypes, syncConfigToDatabase } from './subscription.js';
import { fetchDouyinPushList } from './fetch.js';
import { isDouyinProfileResponse } from './resolve-user.js';
import { runDouyinPush } from './deliver.js';
export { normalizePushTypes };
/**
 * 取 Live 图的视频地址。
 *
 * 实现在 `workType.ts`，这里只做 re-export 保持既有导入路径。
 */
export { getDouyinLiveVideoUrl };
export class DouYinpush extends Base {
    /** 是否强制推送（忽略已推送记录） */
    force = false;
    /**
     * @param e 事件对象，定时任务触发时没有事件
     * @param force 是否强制推送
     */
    constructor(e, force = false) {
        super(e);
        // 不拦 QQBot：开启全量消息后主动推送不再受限
        this.force = force;
    }
    /**
     * 整段包在 `withDownloadBucket()` 里，是因为主动推送**不走** `runCoordinatedParse`，
     * 于是 ParseCoordinator 铺的下载桶上下文在这条路上是空的 —— 不套的话这一轮推送里
     * 所有下载都会落到 default 兜底桶，和别的平台抢同一份额度。
     */
    async action() {
        return await withDownloadBucket('douyin', async () => {
            try {
                await syncConfigToDatabase();
                const deletedCount = await cleanOldDynamicCache('douyin', 1);
                if (deletedCount > 0) {
                    kkkLogger.info(`已清理 ${deletedCount} 条过期的抖音作品缓存记录`);
                }
                await ensureConfigFields(Config.pushlist.douyin || [], this.amagi);
                if (await checkremark(this.amagi))
                    return true;
                const data = await this.getDynamicList(Config.pushlist.douyin || []);
                if (Object.keys(data).length === 0)
                    return true;
                if (this.force)
                    return await this.forcepush(data);
                else
                    return await this.getdata(data);
            }
            catch (error) {
                kkkLogger.error(error);
            }
        });
    }
    /**
     * @param data - 待推送的抖音动态数据列表
     * @returns - 返回处理结果，成功返回true
     */
    async getdata(data) {
        return await runDouyinPush(data, this.e);
    }
    /**
     * @param userList - 抖音推送项列表
     * @returns 将要推送的列表
     */
    async getDynamicList(userList) {
        return await fetchDouyinPushList(userList, { amagi: this.amagi, force: this.force, setPushContext: v => { this.pushContext = v; } });
    }
    /**
     * @param data 抖音的搜索结果数据。需要接口返回的原始数据
     * @returns
     */
    async setting(data) {
        const userCard = Array.isArray(data.data)
            ? data.data.find(item => item.card_unique_name === 'user')
            : undefined;
        if (!userCard) {
            throw new Error('未找到用户信息');
        }
        const sec_uid = userCard.user_list?.[0]?.user_info?.sec_uid;
        if (!sec_uid) {
            throw new Error('无法获取用户sec_uid');
        }
        return await this.settingBySecUid(sec_uid);
    }
    /**
     * 订阅/取消订阅的正体，只依赖 sec_uid。从 {@link setting} 里拆出来，是为了让免签名那条路
     * 不必为了复用这段逻辑去伪造一份搜索结果的形状。
     *
     * @param sec_uid 用户 sec_uid
     */
    async settingBySecUid(sec_uid) {
        const event = this.e;
        const groupId = String(event.group_id);
        const botId = String(event.self_id);
        const UserInfoData = await this.amagi.douyin.fetchUserProfile({ sec_uid }, buildAmagiRequestConfig());
        if (!isDouyinProfileResponse(UserInfoData)) {
            throw new Error('获取用户信息失败');
        }
        const user_shortid = UserInfoData.data.user.unique_id || UserInfoData.data.user.short_id;
        if (!user_shortid) {
            throw new Error('无法获取用户抖音号');
        }
        // 这条命令是开关式的：群里已经订阅了就取消，没订阅就添加。判断用快照就够 —— 真正落盘时会拿磁盘上的最新值重新定位一次，所以快照过期不影响写入的正确性
        const snapshotItem = (Config.pushlist.douyin ?? []).find(item => item.sec_uid === sec_uid);
        const isRemove = Boolean(snapshotItem?.group_id.some(entry => matchesGroup(entry, groupId)));
        // 落盘：从磁盘上的最新值重新定位条目，改动写成幂等的（有则删 / 无则加）。这样即使这期间别的群也在订阅同一个博主，两边的改动都能留下来 —— 换成整份数组覆盖写就会用一份过期快照把对方抹掉
        const saved = Config.update('pushlist', 'douyin', (current) => {
            const list = Array.isArray(current) ? current : [];
            const index = list.findIndex(item => item.sec_uid === sec_uid);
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
                item.pushTypes = normalizePushTypes(item.pushTypes);
                return list;
            }
            list.push({
                switch: true,
                sec_uid,
                group_id: [`${groupId}:${botId}`],
                remark: UserInfoData.data.user.nickname,
                short_id: user_shortid,
                pushTypes: [...DEFAULT_DOUYIN_PUSH_TYPES]
            });
            return list;
        });
        if (!saved) {
            await event.reply('订阅配置保存失败，未执行本次数据库变更。');
            return;
        }
        try {
            const douyinDB = await getDouyinDB();
            const isSubscribed = await douyinDB.isSubscribed(sec_uid, groupId);
            if (isRemove && isSubscribed) {
                await douyinDB.unsubscribeDouyinUser(groupId, sec_uid);
            }
            else if (!isRemove && !isSubscribed) {
                await douyinDB.subscribeDouyinUser(groupId, botId, sec_uid, user_shortid, UserInfoData.data.user.nickname);
            }
        }
        catch (error) {
            try {
                await event.reply('订阅配置已保存，数据库同步未完成。');
            }
            catch { }
            throw error;
        }
        if (isRemove) {
            await event.reply(`群：${event.group_name}(${groupId})\n删除成功！${UserInfoData.data.user.nickname}\n抖音号：${user_shortid}`);
        }
        else {
            await event.reply(`群：${event.group_name}(${groupId})\n添加成功！${UserInfoData.data.user.nickname}\n抖音号：${user_shortid}`);
            if (Config.douyin.push && Config.douyin.push.switch === false) {
                await event.reply('请发送「#kkk设置抖音推送开启」以进行推送');
            }
        }
        await this.renderPushList();
    }
    async renderPushList() {
        const event = this.e;
        await syncConfigToDatabase();
        const groupId = String(event.group_id);
        const douyinDB = await getDouyinDB();
        const subscriptions = await douyinDB.getGroupSubscriptions(groupId);
        if (!subscriptions || subscriptions.length === 0) {
            await event.reply(`当前群：${event.group_name}(${groupId})\n没有设置任何抖音博主推送！\n可使用「#设置抖音推送 + 抖音号」进行设置`);
            return;
        }
        const renderOpt = [];
        for (const subscription of subscriptions) {
            const sec_uid = subscription.sec_uid;
            const userInfo = await this.amagi.douyin.fetchUserProfile({ sec_uid }, buildAmagiRequestConfig());
            if (!isDouyinProfileResponse(userInfo)) {
                kkkLogger.warn(`获取用户信息失败（${sec_uid}），推送列表跳过这一条`);
                continue;
            }
            const configItem = Config.pushlist.douyin?.find(item => item.sec_uid === sec_uid);
            renderOpt.push({
                avatar_img: userInfo.data.user.avatar_larger.url_list?.[0] || '',
                username: userInfo.data.user.nickname,
                // unique_id 和 short_id 都是可选字段，契约必填 string
                short_id: (userInfo.data.user.unique_id || userInfo.data.user.short_id) || '无法获取',
                fans: Common.count(userInfo.data.user.follower_count),
                total_favorited: Common.count(userInfo.data.user.total_favorited),
                following_count: Common.count(userInfo.data.user.following_count),
                // 卡片右上角那颗 ON/OFF 灯读的就是这个字段
                switch: configItem?.switch !== false,
                // 契约要的是原始类型键数组：模板里按 pushTypeConfig 的键做 `props.pushTypes?.includes('post')`，传拼好的中文串 includes 永远匹配不上，图标全是灰的
                pushTypes: normalizePushTypes(configItem?.pushTypes)
            });
        }
        if (renderOpt.length === 0)
            throw new Error('获取用户信息失败');
        const img = await Render('douyin/userlist', {
            groupInfo: buildPushListGroupInfo(event),
            renderOpt
        });
        await event.reply(img);
    }
    /**
     * @param data 处理完成的推送列表
     */
    async forcepush(data) {
        const event = this.e;
        const currentGroupId = String(event.group_id || '');
        const currentBotId = String(event.self_id || '');
        if (!event.msg?.includes('全部')) {
            const douyinDB = await getDouyinDB();
            const subscriptions = await douyinDB.getGroupSubscriptions(currentGroupId);
            const subscribedUids = subscriptions.map(sub => sub.sec_uid);
            const filteredData = {};
            for (const awemeId in data) {
                const pushItem = data[awemeId];
                if (pushItem && subscribedUids.includes(pushItem.sec_uid)) {
                    filteredData[awemeId] = {
                        ...pushItem,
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
}
export { skipDynamic } from './deliver.js';
