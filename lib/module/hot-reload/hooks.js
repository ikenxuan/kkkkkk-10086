// 不能具名导入 registerHooks：原生 ESM 在链接期校验具名导出，低于 22.15 的 Node 没有它会让整个插件加载失败，降级判断根本走不到
import * as nodeModule from 'node:module';
import { kkkLogger } from '../utils/primitives/logger.js';
import { currentGeneration, GENERATION_QUERY, generationForSpecifier, isTemplateBundleUrl, MIN_NODE_VERSION, satisfiesVersion, shouldTagUrl, tagUrl, getRuntime } from './runtime.js';
/**
 * Node 版本是不是低于 `registerHooks` 的下限。
 *
 * 热重载不可用不一定是版本问题：版本够、`registerHooks` 却被替身或兼容层摘掉，或者安装时抛错，
 * 也会降级。两处提示文案都要按这一条分句，否则会对版本够的用户说「低于 22.15.0」、让他去升级。
 * @returns 版本低于 {@link MIN_NODE_VERSION} 时为 true
 */
export const isNodeVersionTooLow = () => !satisfiesVersion(process.versions.node, MIN_NODE_VERSION);
/**
 * 判断当前运行时能不能装热重载。
 *
 * 分两道：Node 版本够不够（`registerHooks` 是 22.15 才有的）、以及它真的是个函数
 * （被替身或兼容层摘掉过也要能识别出来）。
 * 结果缓存在跨代状态里，免得每次重载都重新解析一遍版本号。
 * @returns 支持热重载时为 true
 */
export const isHotReloadSupported = () => {
    const runtime = getRuntime();
    if (runtime.supported !== undefined)
        return runtime.supported;
    const supported = typeof nodeModule.registerHooks === 'function' && !isNodeVersionTooLow();
    runtime.supported = supported;
    return supported;
};
/**
 * 先沿现有钩子链解析，再用原始 specifier 选代次，覆盖旧 H0 可能写回的标记。
 * @param specifier 本次 resolve 的原始模块标识
 * @param context 包含父模块 URL 的解析上下文
 * @param nextResolve 钩子链中的下一步解析
 * @returns 原解析结果，或只覆盖了 URL 代次的结果
 */
const tagResolved = (specifier, context, nextResolve) => {
    const resolved = nextResolve(specifier, context);
    if (isTemplateBundleUrl(resolved.url)) {
        let parsed = new URL(resolved.url);
        if (!parsed.searchParams.has(GENERATION_QUERY))
            return resolved;
        if (isTemplateBundleUrl(specifier)) {
            const requested = new URL(specifier);
            const resolvedQuery = new URLSearchParams(parsed.search);
            const requestedQuery = new URLSearchParams(requested.search);
            resolvedQuery.delete(GENERATION_QUERY);
            requestedQuery.delete(GENERATION_QUERY);
            if (parsed.hash === requested.hash && resolvedQuery.toString() === requestedQuery.toString()) {
                parsed = requested;
            }
        }
        if (parsed.searchParams.has(GENERATION_QUERY)) {
            parsed.search = parsed.search.slice(1).split('&')
                .filter(parameter => !new URLSearchParams(`?${parameter}`).has(GENERATION_QUERY)).join('&');
        }
        return { ...resolved, url: parsed.href };
    }
    if (!shouldTagUrl(resolved.url))
        return resolved;
    // 显式标记优先：入口是 reload.js 以旧代身份请求新代
    const generation = generationForSpecifier(specifier, context.parentURL, currentGeneration());
    if (generation <= 0)
        return resolved;
    return { ...resolved, url: tagUrl(resolved.url, generation) };
};
/**
 * 单跳板现取跨代规则，避免每次换代都往钩子链上多挂一层。
 *
 * 每一代的 resolve 规则都要能正确加载下一版模块图。
 * 换类失败后旧代仍可能重新安装规则，不能假定规则引用只会向新代移动。
 *
 * 版本不够时不抛错 —— 热重载是增益功能，不该让整个插件加载不起来。
 * @returns 钩子已就位时为 true；运行时不支持或安装失败时为 false
 */
export const installGenerationHooks = () => {
    const runtime = getRuntime();
    if (!isHotReloadSupported()) {
        if (isNodeVersionTooLow()) {
            kkkLogger.info(`[热重载] 当前 Node ${process.versions.node} 低于 ${MIN_NODE_VERSION}，` +
                '已降级为不可重载（改完代码需重启 Bot）。升级 Node 即可启用 #kkk重载');
        }
        else {
            kkkLogger.info(`[热重载] 当前运行时（Node ${process.versions.node}）没有可用的 module.registerHooks，已降级为不可重载（改完代码需重启 Bot）`);
        }
        return false;
    }
    runtime.resolveHook = tagResolved;
    if (runtime.trampolineInstalled)
        return true;
    try {
        nodeModule.registerHooks({
            resolve: (s, c, n) => (getRuntime().resolveHook ?? tagResolved)(s, c, n)
        });
    }
    catch (error) {
        runtime.supported = false;
        kkkLogger.error('[热重载] 代次钩子安装失败，已降级为不可重载', error);
        return false;
    }
    runtime.trampolineInstalled = true;
    runtime.hooksInstalled = true;
    return true;
};
