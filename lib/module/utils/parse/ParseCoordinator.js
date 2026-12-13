import { MAX_MEDIA_TASK_TIMEOUT_MS } from './media-tasks.js';
import { withDownloadBucket } from '../Network/DownloadBudget.js';
import { withMediaTaskScope } from '../cache/media-scope.js';
import Config from '../config/Config.js';
import { isParseSucceeded, isParseUnresolved, ParseUnresolvedSignal } from './parse-outcome.js';
import { ParseScheduler, PARSE_DISPATCH_HEADROOM_MS } from './ParseScheduler.js';
// 不变量：外层守卫必须严格晚于内层最重支线放弃，否则表情先翻 ERROR 而视频随后照发、指纹提前摘除、并发提前释放。只允许写成「内层上限 + 收尾余量」，要调就调 PARSE_DISPATCH_HEADROOM_MS，不要换成字面量
export const DEFAULT_PARSE_TIMEOUT_MS = MAX_MEDIA_TASK_TIMEOUT_MS + PARSE_DISPATCH_HEADROOM_MS;
const FINGERPRINT_VERSION = 'parse:v1:';
const requiredText = (value, label) => {
    const normalized = String(value).trim();
    if (normalized.length === 0) {
        throw new TypeError(`${label} must not be empty`);
    }
    return normalized;
};
const normalizePlatform = (platform) => (requiredText(platform, 'platform').toLowerCase());
const normalizeUrl = (value) => {
    const source = requiredText(value, 'target URL');
    let url;
    try {
        url = new URL(source);
    }
    catch {
        throw new TypeError('target URL must be an absolute HTTP or HTTPS URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new TypeError('target URL must use HTTP or HTTPS');
    }
    url.hash = '';
    url.searchParams.sort();
    return url.href;
};
const normalizeTarget = (target) => {
    if (target.type === 'url') {
        return [target.type, normalizeUrl(target.value)];
    }
    if (target.type === 'work-id') {
        return [target.type, requiredText(target.value, 'work ID')];
    }
    throw new TypeError('target type must be url or work-id');
};
const normalizeScope = (scope) => {
    if (scope.type !== 'group' && scope.type !== 'private') {
        throw new TypeError('scope type must be group or private');
    }
    return [scope.type, requiredText(scope.id, 'scope ID')];
};
export const createParseFingerprint = (identity) => {
    const normalized = [
        normalizePlatform(identity.platform),
        ...normalizeTarget(identity.target),
        ...normalizeScope(identity.scope)
    ];
    return `${FINGERPRINT_VERSION}${JSON.stringify(normalized)}`;
};
const ignoreReactionFailure = () => { };
const notifyReaction = (port, state) => {
    if (port === undefined)
        return;
    try {
        Promise.resolve(port.setState(state)).catch(ignoreReactionFailure);
    }
    catch {
        // 表情只是状态提示，调度器才是权威
    }
};
export class ParseCoordinator {
    scheduler;
    constructor(options = {}) {
        this.scheduler = new ParseScheduler({
            concurrency: options.concurrency,
            // 不把 undefined 传下去：ParseScheduler 会退到 guard 的 60s，那是单次网络请求的尺度
            timeoutMs: options.timeoutMs ?? DEFAULT_PARSE_TIMEOUT_MS,
            allowDeadlineRegistration: options.timeoutMs === undefined
        });
    }
    submit(identity, task, reaction) {
        const fingerprint = createParseFingerprint(identity);
        let accepted = false;
        // withDownloadBucket 必须套在任务闭包里面：run() 在任务真正开始时进入，排队后启动的任务才继承得到桶上下文；两层闭包都要把 signal 接住往里递，'queued' 只能走 onEnqueue，去重命中的一方进不来所以不会重复发
        const execution = this.scheduler.submit(fingerprint, async (signal, registerDeadline) => {
            signal.throwIfAborted();
            const removeCache = Boolean(Config.app.removeCache);
            return await withMediaTaskScope({ removeCache }, () => withDownloadBucket(identity.platform, async () => {
                // 工作区异步分配仍消耗原预算，交付后取消的任务不能开工。
                signal.throwIfAborted();
                notifyReaction(reaction, 'processing');
                const result = await task(signal, registerDeadline);
                if (isParseUnresolved(result))
                    throw new ParseUnresolvedSignal(result);
                if (!isParseSucceeded(result)) {
                    throw new TypeError('parse task must return an explicit parse outcome');
                }
                return result.value;
            }));
        }, identity.owner, () => {
            accepted = true;
            notifyReaction(reaction, 'queued');
        });
        if (accepted) {
            execution.then(() => notifyReaction(reaction, 'succeeded'), () => notifyReaction(reaction, 'failed'));
        }
        return execution;
    }
    submitMedia(platform, workKey, owner, task) {
        const bucket = normalizePlatform(platform);
        return this.scheduler.submitMedia(requiredText(workKey, 'media work key'), () => withDownloadBucket(bucket, task), owner);
    }
    getSnapshot() {
        return this.scheduler.getSnapshot();
    }
}
// 准入账本与配置读取口跨代保留，旧任务查实例不能重新绑定旧 Config。
const SHARED_COORDINATOR_KEY = Symbol.for('kkkkkk-10086.parse.coordinator');
const globalStore = globalThis;
const shared = globalStore[SHARED_COORDINATOR_KEY] ??= { concurrency: () => 2 };
export const bindSharedParseConcurrency = (readConcurrency) => {
    shared.concurrency = readConcurrency;
};
export const getSharedParseCoordinator = () => {
    shared.coordinator ??= new ParseCoordinator({ concurrency: () => shared.concurrency() });
    return shared.coordinator;
};
// 协调器的诊断登记归 apps/tools.ts 所有，runtime-report 不能反向引 apps 层（成环且触发命令注册），所以由 tools.ts 主动登记。
let activeCoordinator;
export const setActiveParseCoordinator = (coordinator) => {
    activeCoordinator = coordinator;
};
/** 返回 undefined 表示还没有协调器登记（如只加载 utils 层的单测），诊断卡据此写「未初始化」而不是画一排 0。 */
export const getParseCoordinatorSnapshot = () => activeCoordinator?.getSnapshot();
