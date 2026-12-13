/**
 * 锅巴（Guoba-Plugin）面板入口，同时是 src/module/guoba/ 的 barrel。
 *
 * 锅巴靠仓库根的 `guoba.support.js` 发现插件，所以**那个文件**的位置和文件名不能动；
 * 它只做一句 `export * from './lib/module/guoba/index.js'`，真正的入口是本文件，
 * 本文件挪位置就必须同步改那一句转发。
 *
 * 这里只留三件事：按顺序拼装各配置节的 schema、把面板数据读出来、把面板改动写回
 * 对应的 yaml。表单本身拆在同目录下——helpers.ts 是控件构造器，shared.ts 是跨节
 * 复用的候选项与片段，schemas/ 下一个面板分组一个文件。
 *
 * 这条路径是锅巴在框架启动后单独加载的，只能读写配置：一旦顺带初始化数据库、
 * 加载 app 或启动 API 服务，面板一打开就会重复执行插件的启动副作用。
 * 下面的 barrel 转发受同一条约束——只能挂纯声明式的表单模块。
 */
import * as sections from './schemas/index.js';
import { resolveForwardAuthorMode, validateCustomForwardAuthor } from '../utils/config/app-config.js';
import Config from '../utils/config/Config.js';
import { isRecord as isPlainRecord } from '../utils/primitives/record.js';
import { kkkLogger } from '../utils/primitives/logger.js';
export * from './helpers.js';
export * from './shared.js';
export * from './schemas/index.js';
/** 锅巴只允许写入 `getConfigData()` 暴露的九个配置域。 */
const CONFIG_NAMES = [
    'app', 'bilibili', 'cookies', 'douyin', 'kuaishou',
    'pushlist', 'request', 'upload', 'xiaohongshu'
];
const isConfigName = (name) => CONFIG_NAMES.some(configName => configName === name);
const authorFields = ['forwardAuthorMode', 'forwardAuthorAccount', 'forwardAuthorNickname'];
function collectForwardAuthor(entries) {
    const fields = {};
    let writeAt;
    for (const [key, value] of entries) {
        if (key === 'app' && isPlainRecord(value)) {
            for (const field of authorFields) {
                if (!Object.hasOwn(value, field))
                    continue;
                fields[field] = value[field];
                writeAt = 'app';
            }
        }
        else if (key.startsWith('app.')) {
            const field = authorFields.find(field => key === `app.${field}`);
            if (!field)
                continue;
            fields[field] = value;
            writeAt ??= key;
        }
    }
    return { fields, writeAt };
}
/**
 * 每个配置节文件自带 SOFT_GROUP_BEGIN，所以这个数组的顺序就是用户在面板上看到的
 * 分组顺序；`flat()` 之后必须与拆分前逐项一致，顺序变了等于把用户熟悉的面板重排。
 */
const schemas = [
    sections.basic,
    sections.douyin,
    sections.bilibili,
    sections.kuaishou,
    sections.xiaohongshu,
    sections.upload,
    sections.request
].flat();
/**
 * @returns 锅巴约定的 support 对象（pluginInfo + configInfo）
 */
export function supportGuoba() {
    return {
        pluginInfo: {
            name: 'kkkkkk-10086',
            title: 'kkkkkk-10086',
            author: '@ikenxuan',
            authorLink: 'https://github.com/ikenxuan',
            link: 'https://github.com/ikenxuan/kkkkkk-10086',
            isV3: true,
            isV2: false,
            description: '视频解析与推送配置已迁移到锅巴面板',
            icon: 'svg-spinners:blocks-shuffle-3',
            iconColor: '#00c3ff'
        },
        configInfo: {
            schemas,
            getConfigData() {
                const app = Config.app;
                return {
                    cookies: Config.cookies,
                    app: { ...app, forwardAuthorMode: resolveForwardAuthorMode(app) },
                    douyin: Config.douyin,
                    bilibili: Config.bilibili,
                    pushlist: Config.pushlist,
                    kuaishou: Config.kuaishou,
                    xiaohongshu: Config.xiaohongshu,
                    upload: Config.upload,
                    request: Config.request
                };
            },
            async setConfigData(data, { Result }) {
                try {
                    const touched = new Set();
                    const entries = [];
                    let cookiesEntry;
                    let cookiesState = 'unseen';
                    for (const [key, value] of Object.entries(data || {})) {
                        let cookieFields;
                        if (key === 'cookies' && isPlainRecord(value))
                            cookieFields = Object.entries(value);
                        else if (/^cookies\.[^.]+$/.test(key))
                            cookieFields = [[key.slice('cookies.'.length), value]];
                        if (!cookieFields) {
                            if (cookiesState === 'collecting' && key && !key.startsWith('.') && (key.includes('.') || isPlainRecord(value))) {
                                cookiesState = 'interrupted';
                            }
                            entries.push([key, value]);
                            continue;
                        }
                        if (cookiesState === 'interrupted') {
                            throw new Error('cookies 配置项交错，无法保持写入顺序；请将 cookies 对象和单层字段连续提交。');
                        }
                        if (!cookiesEntry) {
                            cookiesEntry = [key, Object.create(null)];
                            entries.push(cookiesEntry);
                            cookiesState = 'collecting';
                        }
                        for (const [field, item] of cookieFields)
                            cookiesEntry[1][field] = item;
                    }
                    const { fields, writeAt } = collectForwardAuthor(entries);
                    const current = writeAt ? Config.app : undefined;
                    for (let [key, value] of entries) {
                        if (!key)
                            continue;
                        if (key === writeAt) {
                            const proposed = { ...current, ...fields };
                            const mode = resolveForwardAuthorMode(proposed);
                            const patch = { ...(key === 'app' && isPlainRecord(value) ? value : {}), ...fields };
                            if (mode === 'custom') {
                                const author = validateCustomForwardAuthor(proposed);
                                if ('error' in author)
                                    return Result.error(author.error, new Error(author.error));
                            }
                            else {
                                delete patch.forwardAuthorAccount;
                                delete patch.forwardAuthorNickname;
                            }
                            if (fields.forwardAuthorMode !== mode || (!current?.forwardAuthorMode && mode === resolveForwardAuthorMode(current))) {
                                delete patch.forwardAuthorMode;
                            }
                            if (!Object.keys(patch).length)
                                continue;
                            key = 'app';
                            value = patch;
                        }
                        else if (key.startsWith('app.') && Object.hasOwn(fields, key.slice(4))) {
                            continue;
                        }
                        if (!key.includes('.') && isPlainRecord(value)) {
                            if (!isConfigName(key))
                                throw new Error(`未知配置域: ${key}`);
                            if (!Config.ModifyPro(key, value))
                                throw new Error(`配置写入失败: ${key}`);
                            touched.add(key);
                            continue;
                        }
                        const [filename, ...parts] = key.split('.');
                        if (!filename || parts.length === 0)
                            continue;
                        if (!isConfigName(filename))
                            throw new Error(`未知配置域: ${filename}`);
                        // 必须看 modify 的返回值（ModifyPro 那支同理）：yaml 解析失败时 YamlReader 拒写以保护原文件，丢了返回值就会「面板说存好了、磁盘一个字没动」，正是「设了 ck 却说未配置」的来源
                        const success = key === cookiesEntry?.[0]
                            ? Config.ModifyPro(filename, cookiesEntry[1])
                            : Config.modify(filename, parts.join('.'), value);
                        if (!success) {
                            throw new Error(`配置写入失败: ${key}（${filename}.yaml 可能存在语法错误，已拒绝写入以避免清空原文件）`);
                        }
                        touched.add(filename);
                    }
                    if (touched.has('pushlist'))
                        await Config.syncConfigToDatabase();
                    return Result.ok({}, '保存成功');
                }
                catch (error) {
                    kkkLogger.error('设置配置数据失败:', error);
                    return Result.error('保存失败', error);
                }
            }
        }
    };
}
