/**
 * 配置文件解析状态登记处，`#kkk版本` 的诊断卡据此列出「哪些配置正在退回默认值」。
 *
 * 解析失败的 yaml 会被当成 `{}`、整份退化成默认值，而 `initCfg()` 只 `continue`
 * （补默认值等于清掉用户配置）。走诊断卡而不是启动推送：推送每次重启刷屏，
 * 且配置加载期没有 Bot 和事件对象。
 */
import { basename, dirname } from 'node:path';
/** 按绝对路径登记，同一个文件反复解析只留最后一次结果 */
const degradedFiles = new Map();
// YAML 报错自带多行源码片段和指示箭头，诊断卡只有一行位置
const summarizeReason = (error) => {
    const raw = error instanceof Error ? error.message : String(error);
    return raw.split('\n')[0]?.trim() || '未知原因';
};
/**
 * @param file 配置文件绝对路径
 * @param error 解析器抛出的错误
 */
export const recordConfigParseFailure = (file, error) => {
    degradedFiles.set(file, {
        file: basename(file),
        directory: basename(dirname(file)),
        reason: summarizeReason(error)
    });
};
/**
 * 文件改好后 chokidar 清缓存、下次读重新解析时摘掉登记，否则诊断卡一直挂着已修好的告警。
 * @param file 配置文件绝对路径
 */
export const recordConfigParseSuccess = (file) => {
    degradedFiles.delete(file);
};
/**
 * @returns 当前解析失败的配置文件，按文件名排序；全部正常时是空数组
 */
export const getDegradedConfigSnapshot = () => [...degradedFiles.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
/** 仅供测试 */
export const resetConfigHealth = () => {
    degradedFiles.clear();
};
