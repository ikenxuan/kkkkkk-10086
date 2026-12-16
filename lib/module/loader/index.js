var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AppsPath } from '../../dir.js';
import { currentGeneration, getHotReloadRuntime, runDisposers } from '../hot-reload/index.js';
const isDiagnosticOrRetryRule = (className, fncName) => (className === 'kkkAdmin' && fncName === 'hotReload') ||
    (className === 'kkkHelp' && fncName === 'version');
const defaultExemptRules = (className) => {
    if (className === 'kkkAdmin')
        return [{ reg: '^#?kkk重载$', fnc: 'hotReload' }];
    if (className === 'kkkHelp')
        return [{ reg: '^#?kkk版本$', fnc: 'version' }];
    return [];
};
const enterPartialStopped = (error) => {
    const runtime = getHotReloadRuntime();
    runtime.switchPhase = 'partial_stopped';
    runtime.failedPhase ??= 'registering_host';
    runtime.admittingNewTasks = false;
    runtime.deactivated = true;
    runtime.deactivationReason = error instanceof Error ? error.message : String(error);
};
export function wrapAppClass(OriginalApp, options) {
    const className = OriginalApp.name;
    const classGeneration = options?.classGeneration ?? currentGeneration();
    const forceDegraded = options?.degradedShell === true;
    const isDegradedState = () => {
        const runtime = getHotReloadRuntime();
        return forceDegraded ||
            classGeneration <= runtime.lastUnloadedGeneration ||
            (runtime.switchPhase === 'partial_stopped' && classGeneration === runtime.generation);
    };
    const mountOnUnload = (instance, originalOnUnload) => {
        instance.onUnload = async () => {
            const runtime = getHotReloadRuntime();
            if ((runtime.switchPhase === 'idle' || runtime.switchPhase === 'partial_stopped') &&
                classGeneration > runtime.lastUnloadedGeneration) {
                runtime.admittingNewTasks = false;
                runtime.deactivated = true;
                runtime.lastUnloadedGeneration = Math.max(runtime.lastUnloadedGeneration, classGeneration);
                if (originalOnUnload)
                    await originalOnUnload();
                await runDisposers();
                runtime.generation += 1;
                runtime.switchPhase = 'idle';
                runtime.failedPhase = undefined;
                runtime.nativeUnloadPending = true;
                return;
            }
            runtime.lastUnloadedGeneration = Math.max(runtime.lastUnloadedGeneration, classGeneration);
        };
    };
    function WrappedApp(...args) {
        const newTarget = new.target ?? WrappedApp;
        if (isDegradedState()) {
            let instance;
            let existingRules;
            try {
                instance = Reflect.construct(OriginalApp, args, newTarget);
                if (Array.isArray(instance.rule)) {
                    existingRules = instance.rule;
                }
            }
            catch {
                instance = Object.create(newTarget.prototype);
                instance.name = className === 'kkkAdmin' ? 'kkk设置' : className === 'kkkHelp' ? 'kkk帮助' : className;
                instance.dsc = instance.name;
                instance.event = 'message';
                instance.priority = className === 'kkkAdmin' ? 30 : 5000;
            }
            instance.task = [];
            instance.rule = existingRules
                ? existingRules.filter(item => isDiagnosticOrRetryRule(className, item?.fnc))
                : defaultExemptRules(className);
            const originalOnUnload = typeof instance.onUnload === 'function'
                ? instance.onUnload.bind(instance)
                : undefined;
            instance.init = () => undefined;
            mountOnUnload(instance, originalOnUnload);
            return instance;
        }
        let instance;
        try {
            instance = Reflect.construct(OriginalApp, args, newTarget);
        }
        catch (error) {
            enterPartialStopped(error);
            throw error;
        }
        const isExecutionBlocked = () => {
            const runtime = getHotReloadRuntime();
            if (classGeneration <= runtime.lastUnloadedGeneration)
                return true;
            if (runtime.deactivated)
                runtime.stagedActivation?.retryColdStart?.();
            return runtime.deactivated;
        };
        if (Array.isArray(instance.rule)) {
            const wrappedMethods = new Set();
            for (const ruleItem of instance.rule) {
                const fncName = ruleItem?.fnc;
                if (typeof fncName !== 'string' || isDiagnosticOrRetryRule(className, fncName) || wrappedMethods.has(fncName)) {
                    continue;
                }
                const candidate = instance[fncName];
                if (typeof candidate !== 'function')
                    continue;
                wrappedMethods.add(fncName);
                const originalMethod = candidate;
                instance[fncName] = function (...methodArgs) {
                    if (isExecutionBlocked())
                        return false;
                    return Reflect.apply(originalMethod, this, methodArgs);
                };
            }
        }
        const wrapTaskEntry = (entry) => {
            if (!entry || typeof entry !== 'object')
                return entry;
            const taskRecord = entry;
            if (typeof taskRecord.fnc !== 'function')
                return entry;
            const originalFnc = taskRecord.fnc;
            return {
                ...taskRecord,
                fnc: function (...taskArgs) {
                    if (isExecutionBlocked())
                        return undefined;
                    return Reflect.apply(originalFnc, this, taskArgs);
                }
            };
        };
        if (Array.isArray(instance.task)) {
            instance.task = instance.task.map(wrapTaskEntry);
        }
        else if (instance.task && typeof instance.task === 'object') {
            instance.task = wrapTaskEntry(instance.task);
        }
        if (typeof instance.init === 'function') {
            const originalInit = instance.init.bind(instance);
            instance.init = (...initArgs) => {
                if (isDegradedState())
                    return undefined;
                try {
                    const result = originalInit(...initArgs);
                    if (result && typeof result.then === 'function') {
                        return result.catch((error) => {
                            enterPartialStopped(error);
                            throw error;
                        });
                    }
                    return result;
                }
                catch (error) {
                    enterPartialStopped(error);
                    throw error;
                }
            };
        }
        const originalOnUnload = typeof instance.onUnload === 'function'
            ? instance.onUnload.bind(instance)
            : undefined;
        mountOnUnload(instance, originalOnUnload);
        return instance;
    }
    Object.setPrototypeOf(WrappedApp.prototype, OriginalApp.prototype);
    Object.setPrototypeOf(WrappedApp, OriginalApp);
    Object.defineProperty(WrappedApp, 'name', { value: className, configurable: true });
    return WrappedApp;
}
export function createDegradedAppShell(OriginalApp) {
    return wrapAppClass(OriginalApp, { degradedShell: true });
}
function isConstructable(value) {
    if (typeof value !== 'function' || !value.prototype)
        return false;
    try {
        Reflect.construct(String, [], value);
        return true;
    }
    catch {
        return false;
    }
}
/** 导出是给 `tests/contracts/apps.test.ts` 用的：那条断言要跑这里的原件，而不是抄一份规则 */
export function getPluginConstructor(module, file) {
    const exports = Object.entries(module);
    const pluginExport = exports[0];
    if (exports.length !== 1 || !pluginExport || pluginExport[0] === 'default' || !isConstructable(pluginExport[1])) {
        throw new Error(`${file} must export exactly one named plugin constructor`);
    }
    return pluginExport[1];
}
export function compareAppFilenames(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}
export async function loadAppsFrom(appsDir) {
    const entries = await readdir(appsDir, { withFileTypes: true });
    const files = entries
        .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
        .map(entry => entry.name)
        .sort(compareAppFilenames);
    const imports = files.map(file => import(__rewriteRelativeImportExtension(pathToFileURL(join(appsDir, file)).href)));
    const results = await Promise.allSettled(imports);
    const apps = {};
    const loadedFiles = [];
    const failedFiles = [];
    files.forEach((file, index) => {
        const result = results[index];
        if (!result || result.status === 'rejected') {
            failedFiles.push({ file, error: result?.reason ?? new Error(`Missing import result for ${file}`) });
            return;
        }
        try {
            Object.defineProperty(apps, basename(file, '.js'), {
                value: wrapAppClass(getPluginConstructor(result.value, file)),
                enumerable: true,
                writable: true,
                configurable: true
            });
            loadedFiles.push(file);
        }
        catch (error) {
            failedFiles.push({ file, error });
        }
    });
    return { apps, loadedFiles, failedFiles };
}
export async function loadApps() {
    return await loadAppsFrom(AppsPath);
}
