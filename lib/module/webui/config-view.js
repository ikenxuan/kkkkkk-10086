import { numberProp, optionsProp, schemaByField } from '../guoba/schema-lookup.js';
import { getReleaseChannel } from '../tooling/release-channel.js';
import { getMirrorKeys, isDefaultTool, isVideoToolEnabled } from '../utils/config/app-config.js';
import Config, {} from '../utils/config/Config.js';
import Version from '../utils/diagnostics/Version.js';
import { kkkLogger } from '../utils/primitives/logger.js';
import { isRecord, readPath } from '../utils/primitives/record.js';
const FORBIDDEN_TARGETS = new Set(['app.APIServerAuthKey', 'cookies.bilibiliRefreshToken']);
const COOKIE_PLATFORMS = new Set(['bilibili', 'douyin', 'kuaishou', 'xiaohongshu']);
const PLATFORM_MODULES = new Set(['douyin', 'bilibili', 'kuaishou', 'xiaohongshu']);
/** 上游 app 视图里来自 upload.yaml 的 13 个搬域键 */
const APP_UPLOAD_VIEW_KEYS = new Set([
    'videoSendMode',
    'usefilelimit',
    'filelimit',
    'compress',
    'compresstrigger',
    'compressvalue',
    'usegroupfile',
    'groupfilevalue',
    'imageSendMode',
    'downloadThrottle',
    'downloadMaxSpeed',
    'downloadAutoReduce',
    'downloadMinSpeed'
]);
/** 7 模块主视图已直接暴露的底层配置字段（`<file>.<leaf>`） */
const PRIMARY_TARGET_FIELDS = new Set([
    // amagi
    'request.timeout',
    'request.User-Agent',
    'request.proxy.switch',
    'request.proxy.host',
    'request.proxy.port',
    'request.proxy.protocol',
    'request.proxy.auth.username',
    'request.proxy.auth.password',
    'cookies.bilibili',
    'cookies.douyin',
    'cookies.kuaishou',
    'cookies.xiaohongshu',
    'app.APIServer',
    'app.APIServerMount',
    'app.APIServerPort',
    // app
    'app.defaulttool',
    'app.priority',
    'app.removeCache',
    'app.renderScale',
    'app.Theme',
    'app.ambientCover.coverOpacity',
    'app.ambientCover.overlayEdgeOpacity',
    'app.ambientCover.overlayMiddleOpacity',
    'app.RenderWaitTime',
    'app.UpdateNotifyChannels',
    'app.EmojiReply',
    'app.parseTip',
    'app.fakeForward',
    'app.errorLogSendTo',
    'app.multiPageRender',
    'app.multiPageHeight',
    'app.livePhotoSystem',
    'app.livePhotoMode',
    'app.qrLoginAddrType',
    'app.qrLoginExternalAddr',
    ...Array.from(APP_UPLOAD_VIEW_KEYS, key => `upload.${key}`),
    // douyin
    'douyin.switch',
    'douyin.sendContent',
    'douyin.numcomment',
    'douyin.subCommentLimit',
    'douyin.commentImageCollection',
    'douyin.liveImageMergeMode',
    'douyin.videoQuality',
    'douyin.maxAutoVideoSize',
    'douyin.loginPerm',
    'douyin.videoInfoMode',
    'douyin.displayContent',
    'douyin.burnDanmaku',
    'douyin.danmakuArea',
    'douyin.danmakuFontSize',
    'douyin.danmakuOpacity',
    'douyin.verticalMode',
    'douyin.videoCodec',
    'douyin.push.switch',
    'douyin.push.permission',
    'douyin.push.cron',
    'douyin.push.parsedynamic',
    'douyin.push.shareType',
    'douyin.push.pushVideoQuality',
    'douyin.push.pushMaxAutoVideoSize',
    // bilibili
    'bilibili.switch',
    'bilibili.sendContent',
    'bilibili.numcomment',
    'bilibili.realCommentCount',
    'bilibili.commentImageCollection',
    'bilibili.videoQuality',
    'bilibili.maxAutoVideoSize',
    'bilibili.loginPerm',
    'bilibili.imageLayout',
    'bilibili.videoInfoMode',
    'bilibili.displayContent',
    'bilibili.burnDanmaku',
    'bilibili.danmakuArea',
    'bilibili.danmakuFontSize',
    'bilibili.danmakuOpacity',
    'bilibili.verticalMode',
    'bilibili.videoCodec',
    'bilibili.push.switch',
    'bilibili.push.permission',
    'bilibili.push.cron',
    'bilibili.push.parsedynamic',
    'bilibili.push.parseDynamicTypes',
    'bilibili.push.pushVideoQuality',
    'bilibili.push.pushMaxAutoVideoSize',
    // kuaishou
    'kuaishou.switch',
    'kuaishou.loginPerm',
    // xiaohongshu
    'xiaohongshu.switch',
    'xiaohongshu.sendContent',
    'xiaohongshu.numcomment',
    'xiaohongshu.subCommentLimit',
    'xiaohongshu.videoQuality',
    'xiaohongshu.maxAutoVideoSize',
    'xiaohongshu.loginPerm'
]);
/** 全部旧同义键（`<file>.<oldKey>`），由 app-config 的镜像表动态生成 */
const OLD_MIRROR_FIELDS = (() => {
    const set = new Set();
    for (const field of schemaByField.keys()) {
        const file = field.split('.')[0];
        if (!file)
            continue;
        for (const mirror of getMirrorKeys(field)) {
            set.add(`${file}.${mirror}`);
        }
    }
    return set;
})();
/** 读侧 local 分节与写侧 local.* PATCH 共用的白名单 */
export const LOCAL_ALLOWED_FIELDS = (() => {
    const set = new Set(['app.videoTool']);
    for (const field of schemaByField.keys()) {
        if (FORBIDDEN_TARGETS.has(field))
            continue;
        if (OLD_MIRROR_FIELDS.has(field))
            continue;
        if (PRIMARY_TARGET_FIELDS.has(field))
            continue;
        set.add(field);
    }
    return set;
})();
async function callLegacyLookup(receiver, method, id) {
    if (typeof method !== 'function')
        return undefined;
    return await Reflect.apply(method, receiver, [id]);
}
const setNested = (target, segments, value) => {
    let current = target;
    for (let i = 0; i < segments.length - 1; i++) {
        const key = segments[i];
        if (!key)
            return;
        const next = current[key];
        if (isRecord(next)) {
            current = next;
        }
        else {
            const created = {};
            current[key] = created;
            current = created;
        }
    }
    const leaf = segments[segments.length - 1];
    if (leaf)
        current[leaf] = value;
};
const toProxyView = (proxy) => {
    if (!proxy)
        return undefined;
    return {
        switch: Boolean(proxy.switch),
        host: proxy.host ?? '',
        port: Number(proxy.port || 0),
        protocol: proxy.protocol === 'https' ? 'https' : 'http',
        ...(proxy.auth ? { auth: { username: proxy.auth.username ?? '', password: proxy.auth.password ?? '' } } : {})
    };
};
/**
 * 构建 WebUI 所需的 7 模块 + local + meta 配置视图。
 *
 * 复用 `getDefOrConfig()` 的深拷贝结果，不加工缓存原件；
 * pushlist 的数据库过滤字段合并沿用原 `Config.All()` 语义（B站侧会调用 `getOrCreateBilibiliUser`）。
 *
 * @param deps 可选依赖注入（测试时传入临时目录的 Cfg 实例与 db 替身）
 * @returns WebUI 配置视图
 */
export async function buildConfigView(deps = {}) {
    const cfg = deps.cfg ?? Config;
    const app = cfg.getDefOrConfig('app');
    const upload = cfg.getDefOrConfig('upload');
    const request = cfg.getDefOrConfig('request');
    const cookies = cfg.getDefOrConfig('cookies');
    const douyin = cfg.getDefOrConfig('douyin');
    const bilibili = cfg.getDefOrConfig('bilibili');
    const kuaishou = cfg.getDefOrConfig('kuaishou');
    const xiaohongshu = cfg.getDefOrConfig('xiaohongshu');
    const pushlist = cfg.getDefOrConfig('pushlist');
    const pushDouyin = Array.isArray(pushlist.douyin) ? pushlist.douyin : [];
    const pushBilibili = Array.isArray(pushlist.bilibili) ? pushlist.bilibili : [];
    const dbModule = deps.getDouyinDB && deps.getBilibiliDB ? undefined : await import('../db/index.js');
    const douyinDB = await (deps.getDouyinDB ?? dbModule.getDouyinDB)();
    const bilibiliDB = await (deps.getBilibiliDB ?? dbModule.getBilibiliDB)();
    try {
        for (const item of pushDouyin) {
            const filterWords = await callLegacyLookup(douyinDB, douyinDB.getFilterWords, item.sec_uid);
            const filterTags = await callLegacyLookup(douyinDB, douyinDB.getFilterTags, item.sec_uid);
            const userInfo = await callLegacyLookup(douyinDB, douyinDB.getDouyinUser, item.sec_uid);
            if (userInfo)
                item.filterMode = userInfo.filterMode || 'blacklist';
            item.Keywords = filterWords;
            item.Tags = filterTags;
        }
        for (const item of pushBilibili) {
            const filterWords = await callLegacyLookup(bilibiliDB, bilibiliDB.getFilterWords, String(item.host_mid));
            const filterTags = await callLegacyLookup(bilibiliDB, bilibiliDB.getFilterTags, String(item.host_mid));
            const userInfo = await callLegacyLookup(bilibiliDB, bilibiliDB.getOrCreateBilibiliUser, String(item.host_mid));
            if (userInfo)
                item.filterMode = userInfo.filterMode || 'blacklist';
            item.Keywords = filterWords;
            item.Tags = filterTags;
        }
    }
    catch (error) {
        kkkLogger.error(`从数据库获取过滤配置时出错: ${String(error)}`);
    }
    const byFile = {
        app,
        upload,
        request,
        cookies,
        douyin,
        bilibili,
        kuaishou,
        xiaohongshu,
        pushlist
    };
    const local = {};
    for (const field of LOCAL_ALLOWED_FIELDS) {
        const [file, ...rest] = field.split('.');
        if (!file || rest.length === 0)
            continue;
        const configName = file;
        const value = field === 'app.videoTool'
            ? isVideoToolEnabled(app)
            : readPath(byFile[configName], rest);
        if (value === undefined)
            continue;
        local[configName] ??= {};
        setNested(local[configName], rest, value);
    }
    const videoSendMode = upload.videoSendMode || (upload.sendbase64 ? 'base64' : 'file');
    return {
        amagi: {
            timeout: request.timeout ?? 10000,
            'User-Agent': request['User-Agent'] ?? '',
            ...(request.proxy ? { proxy: toProxyView(request.proxy) } : {}),
            cookies: {
                bilibili: typeof cookies.bilibili === 'string' ? cookies.bilibili : '',
                douyin: typeof cookies.douyin === 'string' ? cookies.douyin : '',
                kuaishou: typeof cookies.kuaishou === 'string' ? cookies.kuaishou : '',
                xiaohongshu: typeof cookies.xiaohongshu === 'string' ? cookies.xiaohongshu : ''
            },
            APIServer: Boolean(app.APIServer),
            APIServerMount: Boolean(app.APIServerMount),
            APIServerPort: app.APIServerPort ?? 4567
        },
        app: {
            videoTool: isDefaultTool(app),
            priority: app.priority ?? 100,
            removeCache: Boolean(app.removeCache),
            renderScale: app.renderScale ?? 100,
            Theme: app.Theme ?? 0,
            ambientCover: {
                coverOpacity: app.ambientCover?.coverOpacity ?? 0.35,
                overlayEdgeOpacity: app.ambientCover?.overlayEdgeOpacity ?? 0.5,
                overlayMiddleOpacity: app.ambientCover?.overlayMiddleOpacity ?? 0.2
            },
            RenderWaitTime: app.RenderWaitTime ?? 0,
            UpdateNotifyChannels: Array.isArray(app.UpdateNotifyChannels) ? app.UpdateNotifyChannels : [],
            EmojiReply: Boolean(app.EmojiReply),
            parseTip: Boolean(app.parseTip),
            fakeForward: Boolean(app.fakeForward),
            errorLogSendTo: Array.isArray(app.errorLogSendTo) ? app.errorLogSendTo : [],
            multiPageRender: Boolean(app.multiPageRender),
            multiPageHeight: app.multiPageHeight ?? 12000,
            livePhotoSystem: app.livePhotoSystem ?? 'google',
            livePhotoMode: app.livePhotoMode ?? 'video_and_livephoto',
            qrLoginAddrType: app.qrLoginAddrType ?? 'lan',
            qrLoginExternalAddr: app.qrLoginExternalAddr ?? '',
            videoSendMode,
            usefilelimit: Boolean(upload.usefilelimit),
            filelimit: upload.filelimit ?? 100,
            compress: Boolean(upload.compress),
            compresstrigger: upload.compresstrigger ?? 100,
            compressvalue: upload.compressvalue ?? 50,
            usegroupfile: Boolean(upload.usegroupfile),
            groupfilevalue: upload.groupfilevalue ?? 1536,
            imageSendMode: upload.imageSendMode ?? 'url',
            downloadThrottle: Boolean(upload.downloadThrottle),
            downloadMaxSpeed: upload.downloadMaxSpeed ?? 10,
            downloadAutoReduce: Boolean(upload.downloadAutoReduce),
            downloadMinSpeed: upload.downloadMinSpeed ?? 1
        },
        douyin: douyin,
        bilibili: bilibili,
        kuaishou: kuaishou,
        xiaohongshu: xiaohongshu,
        pushlist: {
            douyin: pushDouyin,
            bilibili: pushBilibili
        },
        local,
        meta: {
            version: deps.version ?? Version.version,
            channel: deps.channel ?? getReleaseChannel(),
            authKeySet: typeof app.APIServerAuthKey === 'string' && app.APIServerAuthKey.trim().length > 0
        }
    };
}
const translatePath = (path) => {
    if (path.length < 2 || path.some(segment => typeof segment !== 'string' || segment.length === 0)) {
        return undefined;
    }
    const [root, second, ...rest] = path;
    if (root === 'local') {
        if (path.length < 3 || !second)
            return undefined;
        const leaf = rest.join('.');
        const targetField = `${second}.${leaf}`;
        if (FORBIDDEN_TARGETS.has(targetField) || !LOCAL_ALLOWED_FIELDS.has(targetField))
            return undefined;
        return { file: second, leaf, targetField };
    }
    if (root === 'amagi') {
        if (path.length === 2 && (second === 'timeout' || second === 'User-Agent')) {
            return { file: 'request', leaf: second, targetField: `request.${second}` };
        }
        if (path.length === 2 && (second === 'APIServer' || second === 'APIServerMount' || second === 'APIServerPort')) {
            return { file: 'app', leaf: second, targetField: `app.${second}` };
        }
        if (second === 'cookies' && rest.length === 1 && rest[0] && COOKIE_PLATFORMS.has(rest[0])) {
            return { file: 'cookies', leaf: rest[0], targetField: `cookies.${rest[0]}` };
        }
        if (second === 'proxy' && rest.length >= 1) {
            const leaf = `proxy.${rest.join('.')}`;
            const targetField = `request.${leaf}`;
            if (!PRIMARY_TARGET_FIELDS.has(targetField))
                return undefined;
            if (targetField === 'request.proxy.port') {
                return { file: 'request', leaf, targetField, transform: value => String(value) };
            }
            return { file: 'request', leaf, targetField };
        }
        return undefined;
    }
    if (root === 'app') {
        if (path.length === 2 && second === 'videoTool') {
            return { file: 'app', leaf: 'defaulttool', targetField: 'app.defaulttool' };
        }
        if (path.length === 2 && second && APP_UPLOAD_VIEW_KEYS.has(second)) {
            return { file: 'upload', leaf: second, targetField: `upload.${second}` };
        }
        const leaf = path.slice(1).join('.');
        const targetField = `app.${leaf}`;
        if (FORBIDDEN_TARGETS.has(targetField) || !PRIMARY_TARGET_FIELDS.has(targetField))
            return undefined;
        return { file: 'app', leaf, targetField };
    }
    if (root && PLATFORM_MODULES.has(root)) {
        const leaf = path.slice(1).join('.');
        const targetField = `${root}.${leaf}`;
        if (!PRIMARY_TARGET_FIELDS.has(targetField) || !schemaByField.has(targetField))
            return undefined;
        return { file: root, leaf, targetField };
    }
    if (root === 'pushlist' && path.length === 2 && (second === 'douyin' || second === 'bilibili')) {
        return { file: 'pushlist', leaf: second, targetField: `pushlist.${second}` };
    }
    return undefined;
};
const validateTargetValue = (targetField, value) => {
    if (targetField === 'pushlist.douyin' || targetField === 'pushlist.bilibili') {
        return Array.isArray(value) ? undefined : '推送列表必须是数组';
    }
    if (targetField === 'request.proxy.port') {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65535) {
            return '代理端口必须是 0~65535 之间的整数';
        }
        return undefined;
    }
    const schema = schemaByField.get(targetField);
    if (!schema)
        return undefined;
    if (schema.component === 'Switch') {
        return typeof value === 'boolean' ? undefined : '开关项必须是布尔值';
    }
    if (schema.component === 'InputNumber' || schema.component === 'Slider') {
        if (typeof value !== 'number' || !Number.isFinite(value))
            return '数值项必须是有限数字';
        const min = numberProp(schema.componentProps, 'min');
        const max = numberProp(schema.componentProps, 'max');
        if (min !== undefined && value < min)
            return `数值不能小于 ${min}`;
        if (max !== undefined && value > max)
            return `数值不能大于 ${max}`;
        return undefined;
    }
    if (schema.component === 'RadioGroup') {
        const options = optionsProp(schema.componentProps);
        if (options && !options.some(opt => opt.value === value))
            return '取值不在允许的选项范围内';
        return undefined;
    }
    if (schema.component === 'Select') {
        const options = optionsProp(schema.componentProps);
        const isMultiple = isRecord(schema.componentProps) && schema.componentProps.mode === 'multiple';
        if (isMultiple) {
            if (!Array.isArray(value))
                return '多选项必须是数组';
            if (options && !value.every(item => options.some(opt => opt.value === item)))
                return '多选项包含不在允许范围内的值';
            return undefined;
        }
        if (options && !options.some(opt => opt.value === value))
            return '取值不在允许的选项范围内';
        return undefined;
    }
    if (schema.component === 'Input' || schema.component === 'InputPassword' || schema.component === 'InputTextArea') {
        if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) {
            return '文本项必须是字符串或数字';
        }
    }
    return undefined;
};
/**
 * 纯函数：把前端按叶 PATCH 列表翻译为「按配置文件分组的叶子写入计划」，同时按本仓锅巴 schema 做值校验。
 * 任意一条路径或值非法时整批拒收。
 *
 * @param changes 前端提交的改动列表
 * @returns 写入计划或校验错误列表
 */
export function planConfigPatch(changes) {
    const errors = [];
    const plans = new Map();
    for (const change of changes) {
        const translated = translatePath(change.path);
        if (!translated) {
            errors.push({ path: change.path, message: '未知配置路径' });
            continue;
        }
        const validationError = validateTargetValue(translated.targetField, change.value);
        if (validationError) {
            errors.push({ path: change.path, message: validationError });
            continue;
        }
        const writeValue = translated.transform ? translated.transform(change.value) : change.value;
        const fileLeaves = plans.get(translated.file) ?? [];
        fileLeaves.push([translated.leaf, writeValue]);
        for (const mirrorKey of getMirrorKeys(translated.targetField)) {
            fileLeaves.push([mirrorKey, writeValue]);
        }
        plans.set(translated.file, fileLeaves);
    }
    if (errors.length > 0)
        return { ok: false, errors };
    return { ok: true, plans };
}
/**
 * 校验并按叶写盘，返回成功、校验失败（400）或跨文件部分失败（207）结果。
 *
 * @param changes 前端提交的改动列表
 * @param deps 可选依赖注入
 * @param type 配置来源目录
 * @returns PATCH 响应体
 */
export async function applyConfigPatch(changes, deps = {}, type = 'config') {
    const plan = planConfigPatch(changes);
    if (!plan.ok) {
        return {
            ok: false,
            status: 400,
            message: '配置校验失败',
            errors: plan.errors
        };
    }
    const cfg = deps.cfg ?? Config;
    const results = [];
    let hasFailure = false;
    for (const [file, leaves] of plan.plans.entries()) {
        const success = cfg.modifyLeaves(file, leaves, type);
        if (!success) {
            hasFailure = true;
            results.push({ file, success: false, message: `写入 ${file}.yaml 失败` });
        }
        else {
            results.push({ file, success: true });
        }
    }
    const config = await buildConfigView(deps);
    if (hasFailure) {
        return {
            ok: false,
            status: 207,
            message: '部分配置文件写入失败',
            config,
            results
        };
    }
    return {
        ok: true,
        config,
        results
    };
}
