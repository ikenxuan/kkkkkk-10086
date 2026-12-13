import Common from '../../../utils/host/Common.js';
import { buildBilibiliLiveSessionId, parseBilibiliLiveStartedAt } from './live-status.js';
import { asAmagiResponse } from './deliver.js';
import { buildAmagiRequestConfig, loadAmagiEnums } from '../../../utils/amagi/amagi-client.js';
import { getBilibiliDB } from '../../../db/index.js';
import { getErrorMessage } from '../../../utils/primitives/error-message.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
import { normalizeBilibiliPushTypes } from './subscription.js';
const { DynamicType, MajorType } = loadAmagiEnums();
/** 将直播状态接口适配为现有动态推送链路使用的直播推荐项。 */
const createLiveDynamicItem = (sessionId, liveStartedAt, liveInfo, liveStatus) => {
    const content = JSON.stringify({
        live_play_info: {
            area_name: liveInfo.area_name || '',
            cover: liveInfo.user_cover || liveStatus.cover || '',
            online: liveInfo.online || 0,
            room_id: liveInfo.room_id,
            title: liveInfo.title || liveStatus.title || '',
            watched_show: {
                text_large: liveInfo.watched_show?.text_large || `${liveInfo.online || 0}人观看`
            }
        }
    });
    return {
        id_str: sessionId,
        type: DynamicType.LIVE_RCMD,
        modules: {
            module_author: {
                face: '',
                mid: 0,
                name: '',
                pendant: { image: '' },
                pub_ts: Math.floor(Date.parse(liveStartedAt) / 1000)
            },
            module_dynamic: {
                major: {
                    type: MajorType.LIVE_RCMD,
                    live_rcmd: { content }
                },
                topic: null
            },
            module_stat: {
                comment: { count: 0 },
                forward: { count: 0 },
                like: { count: 0 }
            }
        },
        orig: undefined
    };
};
const BILIBILI_PUSH_TYPE_TO_DYNAMIC_TYPE = {
    video: DynamicType.AV,
    draw: DynamicType.DRAW,
    word: DynamicType.WORD,
    live: DynamicType.LIVE_RCMD,
    forward: DynamicType.FORWARD,
    article: DynamicType.ARTICLE
};
const getDirectLivePushItems = async (userList, io) => {
    const handledUids = new Set();
    const willBePushList = {};
    const liveSubscriptions = userList.filter(item => (item.switch !== false && normalizeBilibiliPushTypes(item.pushTypes).includes('live')));
    for (const item of liveSubscriptions) {
        // 早于 fetchBilibiliPushList 里的赋值，直播直查出错也要拿得到群号；用 try/finally 收口是因为底下两个 try 都有 continue，漏一个就会把群号带给下一条订阅
        io.setPushContext({ groupWithBot: item.group_id });
        try {
            await collectDirectLivePushItem(item, handledUids, willBePushList, io.amagi);
        }
        finally {
            io.setPushContext(undefined);
        }
    }
    return { handledUids, willBePushList };
};
/** 直查单个 UP 的直播状态并落入待推送列表。从 {@link getDirectLivePushItems} 拆出来只为让 `pushContext` 能用一个 try/finally 覆盖整段 */
const collectDirectLivePushItem = async (item, handledUids, willBePushList, amagi) => {
    let liveStatus;
    try {
        const response = asAmagiResponse(await amagi.bilibili.fetchUserLiveStatus({
            host_mid: item.host_mid
        }, buildAmagiRequestConfig()));
        liveStatus = response.data.data;
    }
    catch (error) {
        const message = getErrorMessage(error);
        kkkLogger.warn(`[Bilibili 推送] UP主 ${item.remark || item.host_mid}（${item.host_mid}）直播状态直查失败，本轮回退到直播动态检测：${message}`);
        return;
    }
    if (liveStatus.roomStatus !== 1 || liveStatus.liveStatus !== 1 || liveStatus.roomid <= 0) {
        handledUids.add(item.host_mid);
        return;
    }
    try {
        const response = asAmagiResponse(await amagi.bilibili.fetchLiveRoomInfo({
            room_id: String(liveStatus.roomid)
        }, buildAmagiRequestConfig()));
        const liveInfo = response.data.data;
        /** 两个直播接口状态不一致时，以直播间详情为准。 */
        if (liveInfo.live_status !== 1) {
            handledUids.add(item.host_mid);
            return;
        }
        const sessionId = buildBilibiliLiveSessionId(item.host_mid, liveInfo.room_id, liveInfo.live_time);
        const liveStartedAt = parseBilibiliLiveStartedAt(liveInfo.live_time);
        if (!sessionId || !liveStartedAt) {
            throw new Error(`直播间 ${liveInfo.room_id} 未返回可用于场次去重的开播时间`);
        }
        const dynamic = createLiveDynamicItem(sessionId, liveStartedAt, liveInfo, liveStatus);
        willBePushList[sessionId] = {
            remark: item.remark || String(item.host_mid),
            host_mid: item.host_mid,
            create_time: dynamic.modules.module_author.pub_ts,
            targets: item.group_id.map(groupWithBot => {
                const [groupId, botId] = groupWithBot.split(':');
                return { groupId: groupId || '', botId: botId || '' };
            }),
            Dynamic_Data: dynamic,
            avatar_img: '',
            dynamic_type: DynamicType.LIVE_RCMD
        };
        handledUids.add(item.host_mid);
    }
    catch (error) {
        const message = getErrorMessage(error);
        kkkLogger.warn(`[Bilibili 推送] UP主 ${item.remark || item.host_mid}（${item.host_mid}）直播场次信息不完整，本轮回退到直播动态检测：${message}`);
    }
};
/** 为动态列表降级路径生成与直播状态直查一致的场次缓存键。 */
const resolveLiveDynamicCacheId = async (dynamic, hostMid, amagi) => {
    try {
        const content = dynamic.modules.module_dynamic.major?.live_rcmd?.content;
        if (!content)
            return dynamic.id_str;
        const liveData = JSON.parse(content);
        const roomId = Number(liveData.live_play_info.room_id);
        if (!Number.isFinite(roomId) || roomId <= 0)
            return dynamic.id_str;
        const response = asAmagiResponse(await amagi.bilibili.fetchLiveRoomInfo({
            room_id: String(roomId)
        }, buildAmagiRequestConfig()));
        const liveInfo = response.data.data;
        return buildBilibiliLiveSessionId(hostMid, liveInfo.room_id, liveInfo.live_time) || dynamic.id_str;
    }
    catch (error) {
        const message = getErrorMessage(error);
        kkkLogger.warn(`[Bilibili 推送] 直播动态 ${dynamic.id_str} 无法解析统一场次键，将使用动态ID去重：${message}`);
        return dynamic.id_str;
    }
};
/**
 * 根据配置获取各 UP 当天的动态列表
 * @param userList - 用户列表
 * @param io - 从 `Bilibilipush` 实例借走的取数器与 pushContext 写入能力
 * @returns 当天待推送的动态列表
 */
export const fetchBilibiliPushList = async (userList, io) => {
    const directLiveItems = await getDirectLivePushItems(userList, io);
    const willbepushlist = { ...directLiveItems.willBePushList };
    try {
        const filteredUserList = userList.filter(item => item.switch !== false);
        for (const item of filteredUserList) {
            try {
                const pushTypes = normalizeBilibiliPushTypes(item.pushTypes);
                const allowedDynamicTypes = new Set(pushTypes.map(type => BILIBILI_PUSH_TYPE_TO_DYNAMIC_TYPE[type]));
                if (directLiveItems.handledUids.has(item.host_mid)) {
                    allowedDynamicTypes.delete(DynamicType.LIVE_RCMD);
                }
                if (allowedDynamicTypes.size === 0)
                    continue;
                kkkLogger.debug(`[Bilibili 推送] 开始获取UP: ${item.remark}（${item.host_mid}） 的动态列表，推送类型：${pushTypes.join(', ')}`);
                // 同 douyin/push/fetch.ts：错误卡片从 amagi 的 Proxy 里出，那里够不到 item，先把订阅的 `群号:机器人账号` 记到实例上
                io.setPushContext({ groupWithBot: item.group_id });
                const dynamic_list = asAmagiResponse(await io.amagi.bilibili.fetchUserDynamicList({ host_mid: item.host_mid }, buildAmagiRequestConfig()));
                if (dynamic_list.data.data.items.length > 0) {
                    for (const dynamic of dynamic_list.data.data.items) {
                        const now = Date.now();
                        const createTime = dynamic.modules.module_author.pub_ts * 1000;
                        const timeDifference = (now - createTime);
                        const is_top = dynamic.modules.module_tag?.text === '置顶';
                        const timeDiffSeconds = Math.round(timeDifference / 1000);
                        const timeDiffHours = Math.round((timeDifference / 1000 / 60 / 60) * 100) / 100; // 保留2位小数
                        kkkLogger.debug(`
                前期获取该动态基本信息：
                UP主：${dynamic.modules.module_author.name}
                动态ID：${dynamic.id_str}
                发布时间：${Common.convertTimestampToDateTime(createTime / 1000)}
                发布时间戳（ms）：${createTime}
                当前时间戳（ms）：${now}
                时间差（ms）：${timeDifference} ms (${timeDiffSeconds}s) (${timeDiffHours}h)
                是否置顶：${is_top}
                是否在一天内：${timeDifference < 86400000 ? logger.green('true') : logger.red('false')}
                `);
                        // 置顶不单独开条件：`(is_top && 一天内) || 一天内` 恒等于「一天内」
                        if (timeDifference < 86400000) {
                            kkkLogger.debug(logger.green(`根据以上判断，shoulPush 为 true，将对该动态纳入当天推送列表：https://t.bilibili.com/${dynamic.id_str}\n`));
                            if (!allowedDynamicTypes.has(dynamic.type)) {
                                kkkLogger.debug(`UP主 ${item.remark || item.host_mid} 的动态 ${dynamic.id_str} 类型为「${dynamic.type}」，不在推送类型配置中，跳过`);
                                continue;
                            }
                            const targets = item.group_id.map(groupWithBot => {
                                const [groupId, botId] = groupWithBot.split(':');
                                return { groupId: groupId || '', botId: botId || '' };
                            });
                            const pushId = dynamic.type === DynamicType.LIVE_RCMD
                                ? await resolveLiveDynamicCacheId(dynamic, item.host_mid, io.amagi)
                                : dynamic.id_str;
                            if (!willbepushlist[pushId]) {
                                willbepushlist[pushId] = {
                                    remark: item?.remark || dynamic.modules.module_author.name,
                                    host_mid: item.host_mid,
                                    create_time: dynamic.modules.module_author.pub_ts,
                                    targets,
                                    Dynamic_Data: dynamic,
                                    avatar_img: dynamic.modules.module_author.face,
                                    dynamic_type: dynamic.type
                                };
                            }
                        }
                        else {
                            kkkLogger.debug(logger.yellow(`根据以上判断，shoulPush 为 false，跳过该动态：https://t.bilibili.com/${dynamic.id_str}\n`));
                        }
                    }
                }
                else {
                    kkkLogger.error(`「${item.remark}」的动态列表数量为零！`);
                }
            }
            catch (error) {
                // 单个 UP 失败只 warn 并跳过，不中断整轮：amagi 代理在非零 code 时会 throw，try 放循环外会让第一个失败的 UP 终止整个 for
                kkkLogger.warn(`[Bilibili 推送] UP主 ${item.remark}（${item.host_mid}）本轮跳过：${getErrorMessage(error)}`);
                continue;
            }
            finally {
                // 循环里有多个 continue，不清的话下一个 UP 出错时卡片会挂上上一个 UP 的群号
                io.setPushContext(undefined);
            }
        }
    }
    catch (error) {
        kkkLogger.error(error);
    }
    return { willbepushlist };
};
/**
 * 剔除已推送过的群，目标为空的动态整条删掉
 * @param willBePushList - 将要推送的列表
 * @returns 更新后的推送列表
 */
export const excludeAlreadyPushed = async (willBePushList) => {
    const bilibiliDB = await getBilibiliDB();
    for (const dynamicId in willBePushList) {
        const pushItem = willBePushList[dynamicId];
        if (!pushItem)
            continue;
        const newTargets = [];
        for (const target of pushItem.targets) {
            const isPushed = await bilibiliDB.isDynamicPushed(dynamicId, pushItem.host_mid, target.groupId);
            if (!isPushed) {
                newTargets.push(target);
            }
        }
        if (newTargets.length > 0) {
            pushItem.targets = newTargets;
        }
        else {
            delete willBePushList[dynamicId];
        }
    }
    return willBePushList;
};
