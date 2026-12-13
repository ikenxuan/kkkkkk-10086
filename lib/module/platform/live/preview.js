import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Common from '../../utils/host/Common.js';
import { getSharedParseCoordinator } from '../../utils/parse/ParseCoordinator.js';
import { sanitizeFilenameSegment } from '../../utils/media/filename.js';
import { uploadFile, withVideoSend } from '../../utils/host/upload.js';
import { recordLiveStream } from '../../utils/media/ffmpeg.js';
import { fromMilliseconds, reportMedia } from '../../utils/statistics/media-metrics.js';
import { getLivePreviewDB } from '../../db/index.js';
import { resolveLiveSource } from './record.js';
import { isNewTaskAdmitted, registerDisposer } from '../../hot-reload/index.js';
import Config from '../../utils/config/Config.js';
import { withMediaTaskScope } from '../../utils/cache/media-scope.js';
import { getMediaScopeStorage } from '../../utils/cache/runtime.js';
import { getErrorCode } from '../../utils/primitives/error-message.js';
import { kkkLogger } from '../../utils/primitives/logger.js';
import { wasMessageSent } from '../../utils/primitives/send-result.js';
import { runWithRiskChallengeHandler } from '../../utils/amagi/soft-error.js';
/**
 * 预览时长，秒。
 *
 * 硬编码而不是开配置项：这条路径**每次**解析直播链接都会触发，不是用户主动要的录制。
 * 15 秒够看清主播在干什么，中档画质下落盘几 MB，撞不上体积闸；一旦开成配置项，
 * 有人填 300 就等于给自己造了一个每条链接都录五分钟的队列。
 * 想录长的走 `#kkk录直播`，那条路有自己的 `live.maxDuration`。
 */
const PREVIEW_DURATION_MS = 15_000;
/**
 * 预览用的画质：抖音 flv 的 `SD1`、B站的 250（超清）。
 *
 * 不跟 `live.quality` / `live.qn` 走 —— 那两个是给主动录制用的，默认是原画。
 * 预览要的是快和小：中档在手机上看得清，原画在无条件触发的前提下纯属浪费带宽。
 * 取不到这一档时两边的取流层都会自动往下试其它档，所以「这一档没转码」不会变成失败。
 */
const PREVIEW_DOUYIN_QUALITY = 'SD1';
const PREVIEW_BILIBILI_QN = 250;
/**
 * 队列深度上限。
 *
 * 并发 1 + 每项 15 秒，意味着消费速度是每 15 秒一项，排到第 20 项已经是五分钟后 ——
 * 那时候预览的画面和用户当初转的那一刻早就没关系了。满了丢新的而不是丢最旧的：
 * 早先排上的那些人已经等了更久，把他们挤掉更亏。
 */
const MAX_QUEUE_DEPTH = 20;
const MAX_BATCH_SIZE = 100;
const MAX_IDENTITIES = 2000;
const CAPACITY_REPLY = '直播预览待处理人数已达上限，本次未加入，请稍后再试。';
/** roomKey -> 待处理项。Map 同时充当去重表：同一个房间只会有一项 */
const queue = new Map();
const identities = new Map();
let operations = Promise.resolve();
let pageSlots = 0;
let recovery = null;
/**
 * 正在录的那一项。
 *
 * 去重不能只看 `queue`：{@link drain} 一开始就把项从 Map 里删掉了（删了才能表示
 * 「已认领」），于是录制期间同一个房间再被转一次会在 Map 里查不到、又建一项、又录一遍。
 * 所以「在队里」和「正在录」两处都要查。
 */
let active = null;
/** 消费循环的句柄。非空表示循环正在跑，用它保证全局并发 1 */
let draining = null;
/**
 * 停机闸。置位后 {@link startDraining} 不再起新的消费循环。
 *
 * 热重载要用：旧代的 `queue` / `active` 只有旧代自己看得见，新代的
 * {@link restoreLivePreviewQueue} 查不到它们，会把账本里同一批行再排一次队 ——
 * 同一个房间两代同时录。所以换代前先由 {@link stopLivePreviewQueue} 把这一代关掉。
 */
let stopped = false;
/**
 * 组装去重键。
 *
 * 带平台前缀：抖音的 web_rid 和B站的房间号都是纯数字，不加前缀会让两个平台的
 * 同号房间被当成同一个。
 * @param platform 平台
 * @param roomId 房间号
 * @returns 形如 `douyin:123456`
 */
export const livePreviewRoomKey = (platform, roomId) => `${platform}:${roomId}`;
/**
 * 从事件里读出「重启后还能把消息发回来」所需的三个字段。
 *
 * `self_id` 必须记：多 bot 实例同时在线时，用别的实例去 pickGroup 是串台。
 * 群号取不到就按私聊处理 —— 私聊事件没有 group_id，而 `user_id` 两种场景都有。
 * @param e 触发解析的事件
 * @returns 会话定位信息；连 user_id 都没有时返回 undefined
 */
const readSession = (e) => {
    const selfId = e.self_id === undefined || e.self_id === null ? '' : String(e.self_id);
    const groupId = e.group_id === undefined || e.group_id === null ? '' : String(e.group_id);
    const userId = e.user_id === undefined || e.user_id === null ? '' : String(e.user_id);
    if (!selfId)
        return undefined;
    if (groupId)
        return { selfId, sessionType: 'group', sessionId: groupId };
    if (userId)
        return { selfId, sessionType: 'private', sessionId: userId };
    return undefined;
};
const identityKey = (roomKey, session) => JSON.stringify([roomKey, session.selfId, session.sessionType, session.sessionId]);
const withLedger = (operation) => {
    const result = operations.then(operation);
    operations = result.then(() => undefined, () => undefined);
    return result;
};
const requireLedger = async () => {
    const db = await getLivePreviewDB();
    if (!db)
        throw new Error('[直播预览] 落盘账本不可用');
    return db;
};
const replyCapacityLimit = async (e) => {
    if (!wasMessageSent(await e.reply?.(CAPACITY_REPLY)))
        kkkLogger.debug('[直播预览] 限额拒绝提示未送达');
};
const claimJob = (platform, roomKey, roomUrl) => {
    if (active?.roomKey === roomKey && active.accepting && active.members.size < MAX_BATCH_SIZE)
        return active;
    const waiting = queue.get(roomKey);
    if (waiting)
        return waiting.accepting && waiting.members.size < MAX_BATCH_SIZE ? waiting : undefined;
    if (queue.size >= MAX_QUEUE_DEPTH)
        return undefined;
    const job = {
        jobId: randomUUID(),
        platform,
        roomKey,
        roomUrl,
        members: new Map(),
        accepting: true,
        releaseFailed: false,
        ledger: Promise.resolve()
    };
    queue.set(roomKey, job);
    return job;
};
const forgetMember = (key, member) => {
    if (identities.get(key) === member)
        identities.delete(key);
    const job = member.job;
    job?.members.delete(key);
    if (job && job !== active && job.members.size === 0 && queue.get(job.roomKey) === job)
        queue.delete(job.roomKey);
    member.event = undefined;
    member.job = undefined;
};
const nextReadyJob = () => {
    const [job] = queue.values();
    if (job && Array.from(job.members.values()).some(member => member.id !== undefined))
        return job;
    return undefined;
};
const ownedIds = (job) => Array.from(job.members.values()).flatMap(member => member.id === undefined ? [] : [member.id]).sort((left, right) => left - right);
/**
 * 把一个直播间排进预览队列。
 *
 * 入队、开始录、录失败不发状态消息，仅限额拒绝需要明确反馈。
 * 这条路径不是用户主动要的，每条直播链接都多两三条状态提示只会变成噪音。
 *
 * ## 认领必须在 await 之前
 *
 * 「查队列 → await 落盘 → 写队列」这个顺序有竞态：同一个直播间的两条消息几乎同时到达时，
 * 两边都在 await 里，各自看到的都是「队列里没有」，于是各自建一项、各录一次。
 * 所以对 `queue` 的读改写全部挤在第一个 await 之前 —— 单线程下没有 await 就没有交错点，
 * 这就是这里的去重保证。落盘放在认领之后，它的完成时机由 `job.ledger` 串起来。
 * @param e 触发解析的事件
 * @param platform 平台
 * @param roomId 房间号，用来组去重键
 * @param roomUrl 直播间链接，重启后重新取流要用
 */
export const enqueueLivePreview = async (e, platform, roomId, roomUrl) => {
    const session = readSession(e);
    if (!session) {
        kkkLogger.debug('[直播预览] 事件里没有 self_id 或会话号，跳过');
        return;
    }
    if (stopped)
        return;
    const roomKey = livePreviewRoomKey(platform, roomId);
    const key = identityKey(roomKey, session);
    const existing = identities.get(key);
    if (existing) {
        if (!existing.event && existing.job?.accepting)
            existing.event = e;
        return existing.result;
    }
    if (identities.size + pageSlots >= MAX_IDENTITIES) {
        await replyCapacityLimit(e);
        return;
    }
    const job = claimJob(platform, roomKey, roomUrl);
    const member = { event: e, job, result: Promise.resolve() };
    identities.set(key, member);
    job?.members.set(key, member);
    const admission = withLedger(async () => {
        try {
            const db = await requireLedger();
            const result = await db.enqueue({ ...session, platform, roomKey, roomUrl });
            if (result.status === 'rejected') {
                forgetMember(key, member);
                return false;
            }
            if (stopped || !job) {
                forgetMember(key, member);
                if (!stopped)
                    kkkLogger.debug(`[直播预览] 队列已满（${MAX_QUEUE_DEPTH}），丢弃 ${roomKey}`);
                return true;
            }
            member.id = result.status === 'accepted' ? result.id : result.row.id;
            return true;
        }
        catch (error) {
            forgetMember(key, member);
            kkkLogger.debug(`[直播预览] ${roomKey} 落盘失败`, error);
            throw error;
        }
    });
    member.result = admission.then(async (accepted) => {
        if (!accepted)
            await replyCapacityLimit(e);
    }).finally(startDraining);
    const settled = admission.then(() => undefined, () => undefined);
    if (job)
        job.ledger = job.ledger.then(() => settled);
    // 认领已经在上面同步做完了，这里 await 只是让调用点的「入队完成」包含落盘，不影响去重；录制本身不在这条 await 上，那才是「不占解析预算」的关键
    await member.result;
};
/**
 * 启动消费循环。已经在跑就什么都不做 —— 这是「全局并发 1」的全部实现。
 */
const startDraining = () => {
    if (draining || stopped || !isNewTaskAdmitted() || recovery?.filling || (!nextReadyJob() && !recovery?.hasMore))
        return;
    // 取流失败只记 debug，不值得为没人要的预览发码等 110 秒；包在单例这层，免得整个循环继承首个入队那条解析的处理器
    draining = getMediaScopeStorage().run(undefined, () => runWithRiskChallengeHandler(undefined, () => drain()));
    draining.catch(error => {
        kkkLogger.debug(`[直播预览] ${active?.roomKey ?? '恢复补读'} 队列消费失败`, error);
    }).finally(() => {
        const releaseFailed = active?.releaseFailed;
        active = null;
        draining = null;
        // 收尾时队列又非空：最后一项录制期间有新的进来，接着跑而不是等下一次入队来唤醒
        if (!stopped && isNewTaskAdmitted() && (nextReadyJob() || (releaseFailed && recovery?.hasMore)))
            startDraining();
    });
};
/** 顺序消费队列。一项失败不影响下一项 */
const drain = async () => {
    for (;;) {
        if (stopped || !isNewTaskAdmitted())
            break;
        let job = nextReadyJob();
        if (!job && recovery?.hasMore) {
            await fillRecovery(recovery);
            if (stopped || !isNewTaskAdmitted())
                break;
            job = nextReadyJob();
        }
        if (!job || !isNewTaskAdmitted())
            break;
        // 从 Map 移到 active：两处合起来才是完整的去重域（见 active 的注释）
        queue.delete(job.roomKey);
        active = job;
        try {
            await getSharedParseCoordinator().submitMedia(job.platform, `q8:preview:${job.roomKey}:${job.jobId}`, `q8:preview:${job.roomKey}`, () => runJob(job));
        }
        catch (error) {
            if (getErrorCode(error) === 'HOT_RELOAD_ADMISSION_CLOSED') {
                await job.ledger;
                if (!stopped)
                    queue.set(job.roomKey, job);
                active = null;
                break;
            }
            kkkLogger.debug(`[直播预览] ${job.roomKey} 录制失败`, error);
        }
        job.accepting = false;
        await job.ledger;
        const finished = job;
        await withLedger(async () => {
            try {
                const db = await requireLedger();
                await db.releaseRows(finished.roomKey, ownedIds(finished));
                for (const [key, member] of finished.members)
                    forgetMember(key, member);
                active = null;
            }
            catch (error) {
                finished.releaseFailed = true;
                throw error;
            }
        });
        if (!stopped && isNewTaskAdmitted() && recovery?.hasMore)
            await fillRecovery(recovery);
    }
};
/**
 * 录一项并发给它的所有订阅者。
 * @param job 队列项
 */
const runJob = async (job) => withMediaTaskScope({ removeCache: Boolean(Config.app.removeCache) }, async () => {
    const resolved = await resolveLiveSource(job.platform, job.roomUrl, {
        douyinQuality: PREVIEW_DOUYIN_QUALITY,
        bilibiliQn: PREVIEW_BILIBILI_QN
    });
    // 关播、拿不到地址都在这里收口。静默是设计：用户没要过这段预览
    if (!resolved.ok) {
        kkkLogger.debug(`[直播预览] ${job.roomKey} 取流失败：${resolved.message}`);
        return;
    }
    const { source } = resolved;
    await Common.mkdir(Common.tempDri.video);
    const outputPath = join(Common.tempDri.video, `${sanitizeFilenameSegment(`预览_${source.name}`)}_${Date.now()}_${randomUUID()}.${source.suffix}`);
    const result = await recordLiveStream({
        url: source.url,
        outputPath,
        maxDurationMs: PREVIEW_DURATION_MS,
        headers: source.headers
    });
    // `success` 的判据是盘上有没有字节，所以走到这里就是真的一个字节都没录到
    if (!result.success) {
        kkkLogger.debug(`[直播预览] ${job.roomKey} 一个字节都没录到`);
        return;
    }
    try {
        const sizeMB = await Common.getVideoFileSize(result.filePath);
        reportMedia({
            kind: 'video',
            durationMs: fromMilliseconds(result.durationMs),
            bytes: result.bytes
        });
        await deliver(job, result.filePath, sizeMB, `${source.name}.${source.suffix}`);
    }
    finally {
        await Common.removeFile(result.filePath, true);
    }
});
/**
 * 把录好的文件发给所有订阅者。
 *
 * 运行期的订阅者用 `e.reply` 那条路（`uploadFile` 要的就是事件对象）；
 * 账本里那些没有对应事件的行走 {@link deliverToRow}。两条路都走一遍，
 * 靠会话标识去重 —— 重启前入队、重启后又被同一个会话转了一次的情况会两边都在。
 * @param job 队列项
 * @param filePath 录好的文件
 * @param sizeMB 文件体积（MB）
 * @param originTitle 发送时用的文件名
 */
const deliver = async (job, filePath, sizeMB, originTitle) => {
    const cutoff = await withLedger(async () => {
        const db = await requireLedger();
        await db.rowsByIds(job.roomKey, ownedIds(job));
        job.accepting = false;
        return { ledger: job.ledger };
    });
    await cutoff.ledger;
    const rows = await withLedger(async () => {
        const db = await requireLedger();
        return db.rowsByIds(job.roomKey, ownedIds(job));
    });
    for (const member of job.members.values()) {
        if (member.id === undefined || !member.event)
            continue;
        // 只发视频，不带说明文字：版式要求预览是一条独立的视频消息
        await uploadFile(member.event, { filepath: filePath, totalBytes: sizeMB, originTitle }, '');
    }
    for (const row of rows) {
        const member = job.members.get(identityKey(job.roomKey, row));
        if (!member || member.id !== row.id || member.event)
            continue;
        await deliverToRow(row, filePath);
    }
};
/**
 * 重启后补发那条路：没有事件对象，只能拿 self_id 去找 bot 实例主动发。
 *
 * `Bot[selfId]` 而不是裸 `Bot`：多实例在线时后者是随机挑一个已登录的号，
 * 消息会从别的 bot 发出去（串台）。这个形状和 `Base.ts` 里压缩完成那条通知一致。
 *
 * 这条路发的是本地文件路径而不是走 `uploadFile` —— 那个函数要事件对象，
 * 而这里根本没有。代价是拿不到群文件那条大文件通道，但 15 秒的预览用不上。
 * @param row 账本行
 * @param filePath 录好的文件
 */
const deliverToRow = async (row, filePath) => {
    const bot = typeof Bot === 'undefined' ? undefined : Bot[row.selfId];
    if (!bot) {
        kkkLogger.debug(`[直播预览] 找不到 bot 实例 ${row.selfId}，跳过补发`);
        return;
    }
    const target = row.sessionType === 'group'
        ? bot.pickGroup?.(row.sessionId)
        : bot.pickFriend?.(row.sessionId);
    if (!target?.sendMsg) {
        kkkLogger.debug(`[直播预览] ${row.selfId} 取不到会话 ${row.sessionId}，跳过补发`);
        return;
    }
    await withVideoSend(bot, 'video', () => target.sendMsg(segment.video(filePath)));
};
const fillRecovery = (state) => {
    state.filling ??= (async () => {
        let restored = 0;
        for (;;) {
            if (stopped || recovery !== state || !state.hasMore)
                break;
            const page = await withLedger(async () => {
                if (stopped || recovery !== state)
                    return { restored: 0, paused: true };
                const db = await requireLedger();
                if (stopped || recovery !== state)
                    return { restored: 0, paused: true };
                if (state.maxId === null)
                    state.maxId = await db.maxPendingId();
                if (stopped || recovery !== state)
                    return { restored: 0, paused: true };
                const limit = Math.min(MAX_BATCH_SIZE, MAX_IDENTITIES - identities.size);
                if (limit <= 0) {
                    for (const member of identities.values()) {
                        if (member.id === undefined)
                            return { restored: 0, paused: true, blocked: member.result };
                    }
                    return { restored: 0, paused: true };
                }
                pageSlots = limit;
                try {
                    const rows = await db.pendingPage(state.afterId, state.maxId, limit);
                    if (stopped || recovery !== state)
                        return { restored: 0, paused: true };
                    if (rows.length === 0)
                        state.hasMore = false;
                    let added = 0;
                    for (const row of rows) {
                        pageSlots--;
                        if (row.platform !== 'douyin' && row.platform !== 'bilibili') {
                            state.afterId = row.id;
                            continue;
                        }
                        const key = identityKey(row.roomKey, row);
                        const existing = identities.get(key);
                        if (existing) {
                            const owner = existing.job;
                            if (existing.id === row.id && owner && (owner === active || queue.get(row.roomKey) === owner || owner.releaseFailed)) {
                                state.afterId = row.id;
                                continue;
                            }
                            return { restored: added, paused: true, blocked: existing.id === undefined ? existing.result : undefined };
                        }
                        const waiting = queue.has(row.roomKey);
                        const job = claimJob(row.platform, row.roomKey, row.roomUrl);
                        if (!job)
                            return { restored: added, paused: true };
                        const member = { id: row.id, job, result: Promise.resolve() };
                        identities.set(key, member);
                        job.members.set(key, member);
                        if (job !== active && !waiting)
                            added++;
                        state.afterId = row.id;
                    }
                    return { restored: added, paused: false };
                }
                finally {
                    if (recovery === state)
                        pageSlots = 0;
                }
            });
            restored += page.restored;
            if (stopped || recovery !== state)
                break;
            if (!page.paused)
                continue;
            if (!page.blocked || nextReadyJob())
                break;
            await page.blocked.catch(() => undefined);
            if (stopped || recovery !== state || nextReadyJob())
                break;
        }
        return restored;
    })().finally(() => {
        state.filling = null;
    });
    return state.filling;
};
/**
 * 启动时把账本里剩下的项重新排队。
 *
 * 只重排，不在这里判直播还在不在播 —— {@link runJob} 的取流那一步本来就会判，
 * 关播时它返回「没开播」并静默收场。多写一次开播状态查询等于多一次请求、多一处判据。
 *
 * 恢复成员没有事件：`e` 序列化不了，没有新事件附着时录完只走
 * {@link deliverToRow} 那条主动发送的路。
 * @returns 重新排队的房间数
 */
export const restoreLivePreviewQueue = async () => {
    if (stopped)
        return 0;
    if (recovery) {
        await recovery.filling;
        return 0;
    }
    const state = { maxId: null, afterId: 0, hasMore: true, filling: null };
    recovery = state;
    const restored = await fillRecovery(state).catch(error => {
        if (nextReadyJob())
            startDraining();
        throw error;
    });
    if (restored > 0) {
        kkkLogger.info(`[直播预览] 从账本恢复 ${restored} 个直播间的预览录制`);
    }
    startDraining();
    return restored;
};
/**
 * 停掉这一代的预览队列，并等正在录的那一项收尾。
 *
 * 热重载专用。刻意另开一个导出而不是把 `__resetLivePreviewQueue` 改成生产可用：
 * 那个函数把 `draining` 直接置 null 就返回，而正在跑的 `drain()` 并不会因此停下 ——
 * 它录完照样 `releaseRows` 放掉本批账本行。新代此时已经按「还是 pending」把同一个
 * 房间排了队，于是两代同时在录，旧代的 release 还会把新代要用的账本行删掉。
 * 这里的语义是「先关闸、再等收尾」，两件事都做到才轮得到新代去读账本。
 *
 * 待处理的项直接丢掉不清账本：它们在账本里仍是 pending，新代
 * {@link restoreLivePreviewQueue} 会原样捡回去，没有谁会丢。
 * @param timeoutMs 等待正在录的那一项的最长时间；超时就放手，不阻塞重载
 * @returns 被丢回账本的待处理项数
 */
export const stopLivePreviewQueue = async (timeoutMs = 30_000) => {
    stopped = true;
    const pendingCount = queue.size;
    queue.clear();
    recovery = null;
    pageSlots = 0;
    for (const [key, member] of identities) {
        if (member.job !== active)
            forgetMember(key, member);
    }
    const current = draining;
    try {
        // 超时只是放手不等，不取消录制：FFmpeg 那一段有自己的时长上限，强行中断反而会留下半个文件
        await Promise.race([
            Promise.all([current, operations]),
            new Promise(resolve => { setTimeout(resolve, timeoutMs).unref?.(); })
        ]);
    }
    finally {
        identities.clear();
    }
    return pendingCount;
};
// 换代前必须先关这一代的队列，否则新代的 restoreLivePreviewQueue 会把账本里同一批行再排一次，同一个房间两代同时录
registerDisposer('livePreview:queue', () => stopLivePreviewQueue());
/** 测试用：清掉内存队列。生产路径不该调它 */
export const __resetLivePreviewQueue = () => {
    queue.clear();
    identities.clear();
    operations = Promise.resolve();
    pageSlots = 0;
    recovery = null;
    active = null;
    draining = null;
    stopped = false;
};
/**
 * 测试用：等到队列跑空。
 *
 * 消费循环是个不带定时器的 promise 链，`enqueueLivePreview` 故意不 await 它
 * （那就等于把录制拉回解析路径上了）。所以测试只能等条件成立：
 * 一轮 drain 收尾时可能又启动了下一轮，所以要循环 await 而不是只 await 一次。
 * 兜一个真实时钟的超时，免得逻辑写错时测试挂死而不是翻红。
 * @param timeoutMs 最长等待时间
 */
export const __awaitLivePreviewIdle = async (timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        // 每轮重新读：`draining` 由 startDraining 的 finally 改写，写在 while 条件里会被 no-unmodified-loop-condition 判成不变量
        const current = draining ?? recovery?.filling;
        if (!current)
            return;
        if (Date.now() > deadline)
            throw new Error('直播预览队列在超时前没有跑空');
        await current;
    }
};
