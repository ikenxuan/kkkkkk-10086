import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CodePath, PluginPath } from '../../dir.js';
/**
 * 代次查询参数名。挂在插件自己的模块 URL 上，换一个值就等于换一张模块缓存表。
 *
 * 用 `kkk` 而不是宿主那种裸时间戳：宿主 `changePlugin` 用的是 `?<时间戳>`，
 * 两边同时作用在一个 specifier 上会互相覆盖，带个前缀才认得出是谁加的。
 */
export const GENERATION_QUERY = 'kkk';
/** `module.registerHooks` 从 Node 22.15 起可用，低于它整条热重载链都装不上 */
export const MIN_NODE_VERSION = '22.15.0';
/**
 * 跨代次共享的运行时状态。
 *
 * 必须挂在 `globalThis` 上而不是模块顶层：热重载的全部意义就是让插件自己的模块重新求值，
 * 而这张表恰恰要在新旧两代之间活下来 —— 放模块顶层的话，新代拿到的是一张空表，
 * 旧代登记的 disposer 全部失联，补丁和队列就永远撤不掉了。
 */
const RUNTIME_KEY = Symbol.for('kkkkkk-10086.hot-reload.runtime');
const globalStore = globalThis;
export const getRuntime = () => {
    const existing = globalStore[RUNTIME_KEY];
    if (existing) {
        existing.switchPhase ??= 'idle';
        existing.admittingNewTasks ??= false;
        existing.deactivated ??= false;
        existing.lastUnloadedGeneration ??= -1;
        existing.nativeUnloadPending ??= false;
        existing.currentMiaoTasks ??= new Set();
        return existing;
    }
    const created = {
        switchPhase: 'idle',
        admittingNewTasks: false,
        deactivated: false,
        generation: 0,
        lastUnloadedGeneration: -1,
        nativeUnloadPending: false,
        currentMiaoTasks: new Set(),
        disposers: new Map(),
        hooksInstalled: false,
        reloading: false
    };
    globalStore[RUNTIME_KEY] = created;
    return created;
};
export const registerStagedActivation = (stagedActivation) => {
    getRuntime().stagedActivation = stagedActivation;
};
export const activateStagedGeneration = async () => {
    const runtime = getRuntime();
    const staged = runtime.stagedActivation;
    if (!staged || staged.generation !== runtime.generation || runtime.switchPhase === 'partial_stopped')
        return false;
    await staged.activate();
    return true;
};
export const isNewTaskAdmitted = () => {
    const runtime = getRuntime();
    return runtime.admittingNewTasks === true && !runtime.deactivated && runtime.switchPhase !== 'partial_stopped';
};
export const tryAcquireInFlight = () => {
    const runtime = getRuntime();
    if (runtime.inFlightOwner !== undefined)
        return undefined;
    const owner = Symbol('bilibili credential refresh');
    runtime.inFlightOwner = owner;
    return owner;
};
export const releaseInFlight = (owner) => {
    const runtime = getRuntime();
    if (runtime.inFlightOwner === owner)
        delete runtime.inFlightOwner;
};
/** 当前代次。0 表示进程启动后的第一代，横幅据此只在首次加载时打 */
export const currentGeneration = () => getRuntime().generation;
/**
 * 比较点分版本号。
 *
 * 不用 `localeCompare` 也不用字符串比大小：`22.9` 和 `22.15` 按字符串比会得出
 * 「22.9 更大」，正好把唯一需要拦的那一档放过去。
 * @param actual 实际版本，形如 `v22.18.0` 或 `22.18.0`
 * @param required 需求版本，形如 `22.15.0`
 * @returns actual ≥ required 时为 true
 */
export const satisfiesVersion = (actual, required) => {
    const parse = (value) => value.replace(/^v/, '').split('.').map(part => Number.parseInt(part, 10) || 0);
    const left = parse(actual);
    const right = parse(required);
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const a = left[index] ?? 0;
        const b = right[index] ?? 0;
        if (a !== b)
            return a > b;
    }
    return true;
};
/** 插件自己的代码根目录 URL，用来判一个 specifier 是不是「本插件的模块」 */
const codeRootUrl = () => {
    const href = pathToFileURL(CodePath).href;
    return href.endsWith('/') ? href : `${href}/`;
};
export const isTemplateBundleUrl = (url) => url.split(/[?#]/, 1)[0] === pathToFileURL(join(PluginPath, 'lib', 'react-template', 'index.mjs')).href;
/**
 * 判断一个已解析的 URL 该不该跟着换代。
 *
 * 只认插件自己 `lib/`（开发期是 `src/`）下的文件：
 * - `node_modules` 里的包必须保持单例，跟着换代会让 amagi、sqlite3 各存一份，
 *   连接池和缓存全部翻倍；
 * - 宿主 `lib/**` 更不能动，那是别人的模块图。
 * @param url 已解析的模块 URL
 * @returns 属于本插件且应当参与换代时为 true
 */
export const shouldTagUrl = (url) => {
    if (!url.startsWith('file:'))
        return false;
    if (url.includes('/node_modules/'))
        return false;
    if (isTemplateBundleUrl(url))
        return false;
    return url.startsWith(codeRootUrl());
};
/**
 * 给 URL 打上代次标记；已有同名参数时覆盖。
 * @param url 已解析的模块 URL
 * @param generation 代次
 * @returns 带 `?kkk=<代次>` 的 URL
 */
export const tagUrl = (url, generation) => {
    const parsed = new URL(url);
    parsed.searchParams.set(GENERATION_QUERY, String(generation));
    return parsed.href;
};
/**
 * 从 URL 上读回代次。
 * @param url 模块 URL
 * @returns 读到的代次；没有标记时返回 undefined
 */
export const readGeneration = (url) => {
    if (!url || !url.startsWith('file:'))
        return undefined;
    try {
        const value = new URL(url).searchParams.get(GENERATION_QUERY);
        if (value === null)
            return undefined;
        const parsed = Number.parseInt(value, 10);
        return Number.isNaN(parsed) ? undefined : parsed;
    }
    catch {
        return undefined;
    }
};
/**
 * 入口由旧代请求新代，显式标记必须先于父代；子模块才跟随父代。
 *
 * 不读 `nextResolve` 的结果：旧 H0 仍在链上时，返回 URL 已可能被改写。
 * @param specifier 本次 resolve 的原始模块标识
 * @param parentUrl 父模块 URL
 * @param fallback 当前代次
 * @returns 应当使用的代次
 */
export const generationForSpecifier = (specifier, parentUrl, fallback) => {
    let explicit;
    try {
        explicit = readGeneration(new URL(specifier, parentUrl).href);
    }
    catch {
        explicit = undefined;
    }
    return explicit ?? readGeneration(parentUrl) ?? fallback;
};
