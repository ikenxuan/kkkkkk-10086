var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CodePath } from '../../dir.js';
import { kkkLogger } from '../utils/primitives/logger.js';
import { runDisposers } from './disposers.js';
import { installGenerationHooks, isHotReloadSupported, isNodeVersionTooLow } from './hooks.js';
import { notifyMaster, preflightHostReload, reloadHostPlugin } from './host-reload.js';
import { GENERATION_QUERY, getRuntime, MIN_NODE_VERSION } from './runtime.js';
/**
 * 入口模块 URL。
 *
 * 指向 `lib/index.js` 而不是插件根的 `index.js`：后者只有一行 `export * from './lib/index.js'`，
 * 它自己在 `CodePath` 之外、不参与换代，于是重新 import 它拿回的仍是旧代的绑定。
 * 直接进 `lib/index.js` 才吃得到代次标记。
 */
const entryUrl = (generation) => {
    const href = pathToFileURL(join(CodePath, 'index.js')).href;
    const url = new URL(href);
    url.searchParams.set(GENERATION_QUERY, String(generation));
    return url.href;
};
const runSwitchController = async (options, bootstrap) => {
    const runtime = getRuntime();
    if (!isHotReloadSupported()) {
        return {
            ok: false,
            tornDown: false,
            reason: isNodeVersionTooLow()
                ? `当前 Node ${process.versions.node} 低于 ${MIN_NODE_VERSION}，热重载不可用`
                : '当前运行时的 module.registerHooks 不可用或安装失败，热重载不可用；启动日志里有详情',
            generation: runtime.generation,
            disposed: 0,
            failed: 0
        };
    }
    if (!installGenerationHooks()) {
        return {
            ok: false,
            tornDown: false,
            reason: '代次钩子未就位',
            generation: runtime.generation,
            disposed: 0,
            failed: 0
        };
    }
    if (runtime.reloading) {
        return {
            ok: false,
            tornDown: false,
            reason: '已有一次重载正在进行',
            generation: runtime.generation,
            disposed: 0,
            failed: 0
        };
    }
    if (bootstrap && !options.cleanupBootstrap) {
        return {
            ok: false,
            tornDown: false,
            reason: '引导入口收尾操作未提供',
            generation: runtime.generation,
            disposed: 0,
            failed: 0
        };
    }
    runtime.reloading = true;
    const previousPhase = runtime.switchPhase;
    const previousAdmitting = runtime.admittingNewTasks;
    const previousDeactivated = runtime.deactivated;
    let phase = 'preflight';
    let tornDown = false;
    let disposed = 0;
    let failed = 0;
    let host;
    let generation = runtime.generation;
    let entry;
    try {
        runtime.switchPhase = phase;
        if (options.preflightHost) {
            await options.preflightHost();
        }
        else if ('loader' in options || !options.importEntry) {
            const preflight = await preflightHostReload('loader' in options ? { loader: options.loader } : {});
            if (!preflight.ok)
                throw new Error(preflight.reason);
        }
        phase = 'closing_admission';
        runtime.switchPhase = phase;
        runtime.admittingNewTasks = false;
        runtime.deactivated = true;
        phase = 'revoking_old';
        runtime.switchPhase = phase;
        tornDown = true;
        const revoked = await runDisposers();
        disposed += revoked.disposed;
        failed += revoked.failed;
        phase = 'staging_new';
        runtime.switchPhase = phase;
        runtime.generation += 1;
        generation = runtime.generation;
        const importEntry = options.importEntry ?? (async (url) => await import(__rewriteRelativeImportExtension(url)));
        entry = await importEntry(entryUrl(generation));
        let apps;
        if (typeof entry === 'object' && entry !== null && 'apps' in entry) {
            const candidate = entry.apps;
            if (typeof candidate === 'object' && candidate !== null &&
                Object.values(candidate).every(App => typeof App === 'function')) {
                apps = candidate;
            }
        }
        phase = 'registering_host';
        runtime.switchPhase = phase;
        const useDefaultReloadHost = !options.importEntry || 'loader' in options;
        const reloadHost = options.reloadHost ?? (useDefaultReloadHost
            ? async (nextApps) => {
                const hostOptions = 'loader' in options ? { loader: options.loader, apps: nextApps } : { apps: nextApps };
                return await reloadHostPlugin(hostOptions);
            }
            : undefined);
        if (reloadHost) {
            try {
                host = await reloadHost(apps);
            }
            catch (error) {
                host = { status: 'failed', reason: error instanceof Error ? error.message : String(error), registered: 0 };
                throw error;
            }
            if (host.status !== 'reloaded' && host.status !== 'unchanged') {
                throw new Error(host.reason ?? `宿主注册失败：${host.status}`);
            }
        }
        phase = 'activating';
        runtime.switchPhase = phase;
        const staged = runtime.stagedActivation;
        if (staged?.generation === generation) {
            await staged.activate();
        }
        else if (typeof entry === 'object' && entry !== null && 'activate' in entry && typeof entry.activate === 'function') {
            await entry.activate();
        }
        else if (!options.importEntry) {
            throw new Error('新代入口未登记 staged activation');
        }
        if (bootstrap) {
            phase = 'cleaning_bootstrap';
            runtime.switchPhase = phase;
            await options.cleanupBootstrap?.();
        }
        runtime.switchPhase = 'idle';
        runtime.failedPhase = undefined;
        runtime.deactivated = false;
        runtime.deactivationReason = undefined;
        runtime.admittingNewTasks = true;
        if (host?.status === 'reloaded' && host.swapped !== true) {
            kkkLogger.info(`kkkkkk-10086 已重载（第 ${generation} 代）`);
        }
        if (host?.status === 'reloaded' && host.swapped === true && options.callerExplainsSwap !== true) {
            notifyMaster(`#kkk重载 已把消息命令换到新版（${host.registered} 个 app）；推送、清缓存、检查更新这些定时任务仍是旧版，要重启 Bot 才换`, '换类后的定时任务提示').catch(error => kkkLogger.warn('[热重载] 换类后的定时任务提示私聊失败', error));
        }
        kkkLogger.info(`[热重载] 已切到第 ${generation} 代（撤销 ${disposed} 处副作用，失败 ${failed} 处）`);
        return { ok: true, tornDown, generation, disposed, failed, host };
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (!tornDown) {
            runtime.switchPhase = previousPhase;
            runtime.admittingNewTasks = previousAdmitting;
            runtime.deactivated = previousDeactivated;
            return { ok: false, tornDown: false, reason, generation: runtime.generation, disposed, failed, host };
        }
        runtime.switchPhase = 'partial_stopped';
        runtime.failedPhase = phase;
        runtime.admittingNewTasks = false;
        runtime.deactivated = true;
        runtime.deactivationReason = reason;
        if (runtime.stagedActivation?.generation === generation)
            runtime.stagedActivation = undefined;
        const stagedCleanup = await runDisposers();
        disposed += stagedCleanup.disposed;
        failed += stagedCleanup.failed;
        kkkLogger.error(`[热重载] 第 ${generation} 代加载失败`, error);
        return { ok: false, tornDown: true, reason, generation, disposed, failed, host };
    }
    finally {
        runtime.reloading = false;
    }
};
/**
 * 按新代次求值入口，再驱动宿主重建命令表并激活新代。
 * @param options 测试注入点，以及调用方能否自己说明换类后果
 * @returns 本次重载的结果；失败原因见 `reason`，是否已撤过副作用见 `tornDown`
 */
export const reloadPlugin = async (options = {}) => await runSwitchController(options, false);
export const runBootstrapHotSwitch = async (options) => await runSwitchController(options, true);
