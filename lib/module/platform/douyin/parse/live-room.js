import { isRecord } from '../../../utils/primitives/record.js';
/** 和 `douyin.ts` 里 `narrowApiResponse` 同一句报错。没把那个泛型工具搬出来公用：这里只需要「不是对象就按接口异常抛」这一句；文案一致，因为用户看到的是同一类失败 */
const narrowResponse = (value, label) => {
    if (!isRecord(value))
        throw new Error(`${label}返回格式异常`);
    return value;
};
/** 直播间信息的两种嵌套形态（`data.data` 与 `data`）在这里统一收口，读房间列表和读主播 sec_uid 走同一份判据 */
const getLiveRoot = (response) => {
    const responseData = response.data;
    return isRecord(responseData.data) ? responseData.data : responseData;
};
/** 直播间响应里的主播 sec_uid：`live.douyin.com/{web_rid}` 直链只有 web_rid，卡片要的主播字段只有用户主页才给；web/enter 响应带 `user.sec_uid`，正好当「房间号 → 主播」那一跳，省一次搜索反查 */
export const getLiveAnchorSecUid = (response) => {
    const user = getLiveRoot(response).user;
    return isRecord(user) && typeof user.sec_uid === 'string' ? user.sec_uid : '';
};
export const getLivePayload = (response) => {
    const payload = getLiveRoot(response);
    const items = Array.isArray(payload.data)
        ? payload.data.filter((item) => isRecord(item))
        : [];
    const partition = isRecord(payload.partition_road_map)
        ? payload.partition_road_map
        : {};
    return { items, partition };
};
/**
 * 从「直播间链接解析出的定位字段」走到「可用的直播间数据」。webcast 分享链接只有 sec_uid、`live.douyin.com` 直链只有 web_rid，先把手上的补成另一个，再走同一套「主页数据 + 直播间信息数据」。
 * `直播间信息数据` 的 room_id 是内部房间号（主页的 `room_id_str`），不是 URL 里的 web_rid；amagi 的 zod 要求两者都是非空 string，少传一个直接抛 `invalid_type`，两条分支都成死路。
 * @param id 链接解析出来的定位字段，两个都可能缺（但不能同时缺）
 * @param fetchDouyin 取数客户端，见 {@link DouyinLiveApiFetcher}
 * @returns 主播在播时带上房间项与分区，未开播时只带主播（调用方要用昵称提示）
 */
export const resolveDouyinLiveRoom = async (id, fetchDouyin) => {
    let secUid = id.sec_uid ?? '';
    let webRid = id.room_id ?? '';
    if (!secUid) {
        if (!webRid)
            throw new Error('直播间链接缺少 sec_uid 与房间号，无法解析');
        // 只有 web_rid 时先探一次直播间：`web/enter` 认 web_rid，响应里的 user.sec_uid 就是反查主播主页所需的钥匙
        const roomProbe = narrowResponse(await fetchDouyin('fetchLiveRoomInfo', {
            room_id: webRid,
            web_rid: webRid
        }), '直播间信息数据');
        secUid = getLiveAnchorSecUid(roomProbe);
        if (!secUid)
            throw new Error('直播间信息数据未返回主播信息，可能已关播或抖音 Cookie 失效');
    }
    const userInfo = narrowResponse(await fetchDouyin('fetchUserProfile', {
        sec_uid: secUid
    }), '用户主页数据');
    const anchor = userInfo.data.user;
    if (anchor.live_status !== 1)
        return { living: false, anchor };
    const roomData = narrowResponse(JSON.parse(anchor.room_data || '{}'), '直播间房间数据');
    webRid = roomData.owner?.web_rid || webRid;
    const liveData = narrowResponse(await fetchDouyin('fetchLiveRoomInfo', {
        room_id: anchor.room_id_str || webRid,
        web_rid: webRid
    }), '直播间信息数据');
    const { items, partition } = getLivePayload(liveData);
    const liveItem = items[0];
    if (!liveItem)
        throw new Error('直播间信息数据返回格式异常');
    return {
        living: true,
        anchor,
        liveItem,
        partitionTitle: partition.partition?.title || '',
        webRid: webRid || liveItem.owner?.web_rid || ''
    };
};
