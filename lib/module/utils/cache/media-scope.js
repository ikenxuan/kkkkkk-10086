import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isNewTaskAdmitted } from '../../hot-reload/index.js';
import Config from '../config/Config.js';
import { beginTaskResponsibility } from '../parse/ParseScheduler.js';
import { kkkLogger } from '../primitives/logger.js';
import { getCacheManager, getMediaScopeStorage, resolveProductionCacheOptions } from './runtime.js';
const endUse = (scope) => {
    scope.uses--;
    if (scope.uses === 0) {
        scope.ended = true;
        Promise.resolve().then(() => scope.workspace.release()).catch(error => {
            kkkLogger.warn('媒体作用域释放失败', error);
        }).finally(scope.releaseResponsibility);
    }
};
const currentScope = () => {
    const scope = getMediaScopeStorage().getStore();
    if (scope?.ended)
        throw new Error('MEDIA_SCOPE_ENDED');
    return scope;
};
export const withMediaScope = async (manager, operation) => {
    const storage = getMediaScopeStorage();
    if (!manager)
        return await storage.run(undefined, operation);
    const releaseResponsibility = beginTaskResponsibility();
    const workspace = await manager.createWorkspace('media').catch(error => {
        releaseResponsibility();
        throw error;
    });
    const directories = { video: join(workspace.path, 'video'), images: join(workspace.path, 'images') };
    try {
        await mkdir(directories.video);
        await mkdir(directories.images);
    }
    catch (error) {
        try {
            await workspace.release(0);
        }
        catch (releaseError) {
            kkkLogger.warn('媒体作用域释放失败', releaseError);
        }
        finally {
            releaseResponsibility();
        }
        throw error;
    }
    const scope = { removeCache: true, manager, workspace, directories, uses: 1, ended: false, releaseResponsibility };
    return await storage.run(scope, async () => {
        try {
            return await operation();
        }
        finally {
            endUse(scope);
        }
    });
};
export const withMediaTaskScope = async ({ removeCache, manager, requireAdmission = true }, operation) => {
    if (requireAdmission && !isNewTaskAdmitted()) {
        throw Object.assign(new Error('HOT_RELOAD_ADMISSION_CLOSED'), { code: 'HOT_RELOAD_ADMISSION_CLOSED' });
    }
    if (removeCache)
        return await withMediaScope(manager ?? getCacheManager(resolveProductionCacheOptions(Config.app)), operation);
    return await getMediaScopeStorage().run({ removeCache: false, manager: undefined, workspace: undefined, directories: undefined, uses: 0, ended: false }, operation);
};
export const currentRemoveCacheSnapshot = () => getMediaScopeStorage().getStore()?.removeCache;
export const resolveEffectiveRemoveCache = () => currentRemoveCacheSnapshot() ?? Boolean(Config.app.removeCache);
export const currentMediaCacheManager = () => getMediaScopeStorage().getStore()?.manager;
export const currentMediaDirectories = () => currentScope()?.directories;
export const beginMediaUse = () => {
    const scope = currentScope();
    if (!scope?.removeCache)
        return () => { };
    scope.uses++;
    let ended = false;
    return () => {
        if (ended)
            return;
        ended = true;
        endUse(scope);
    };
};
