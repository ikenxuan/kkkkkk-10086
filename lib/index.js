import { loadApps } from './module/loader/index.js';
import Common from './module/utils/host/Common.js';
import Config from './module/utils/config/Config.js';
import { resolveCacheConfig } from './module/utils/config/app-config.js';
import { getCacheManager, resolveProductionCacheOptions, runProductionCacheSweep, startProductionCacheSweepScheduler } from './module/utils/cache/runtime.js';
import { currentGeneration, getHotReloadRuntime, installGenerationHooks, isNewTaskAdmitted, registerDisposer, registerStagedActivation } from './module/hot-reload/index.js';
import { recordCommandShapeBaseline } from './module/hot-reload/host-reload.js';
import { kkkLogger } from './module/utils/primitives/logger.js';
import { installOneBotVideoBridge } from './runtime/onebot-video.js';
// 钩子只影响装上之后的 resolve，这里是插件模块图的根，必须抢在其余 import 之前，往下的动态 import 才带得上代次
installGenerationHooks();
// 静态 import 在模块体之前就求值完了，所以这里量的是模块体自身那段：建目录、补丁、loadApps、初始化数据库 —— 也就是能优化的那一半
const loadStart = process.hrtime.bigint();
const stagePluginInternal = async () => {
    installGenerationHooks();
    // 库文件被锁或损坏时只放弃数据库功能：这里是插件模块图的根，不包就连 #kkk帮助 和能改配置的 admin app 一起没了
    try {
        const { initAllDatabases } = await import('./module/db/index.js');
        await initAllDatabases();
    }
    catch (error) {
        kkkLogger.error('[数据库] 初始化失败，解析记录与推送订阅本次不可用', error);
    }
    // 定义需要创建的目录
    const dirs = [
        Common.tempDri.images,
        Common.tempDri.video
    ];
    // 并行创建所有目录
    try {
        await Promise.all(dirs.map(dir => Common.mkdir(dir)));
        kkkLogger.info('所有目录创建成功');
    }
    catch (e) {
        kkkLogger.error('创建目录失败', e);
    }
    let patch = { installed: false, restore: () => 'noop' };
    // 宿主形状变化时只放弃补丁，不能阻断本插件 apps 加载
    try {
        const { installHostLoaderPatch } = await import('./module/loader/host-loader-patch.js');
        patch = await installHostLoaderPatch();
        if (patch.installed) {
            // 登记成 disposer 才能保证「旧代 restore → 新代 install」的顺序；反过来新代会复用旧代的 restore，旧代再撤一次就把补丁整个掀掉，singleCD 放行从此失效
            registerDisposer('hostLoaderPatch', () => {
                const status = patch.restore();
                // conflict 表示补丁方法被第三方换过，这一代没干净撤下来；不留日志的话下一代会叠在别人的包装上，谁都看不出来
                if (status === 'conflict') {
                    kkkLogger.warn('[宿主 loader 补丁] 撤销时发现方法已被第三方替换，未完全还原');
                }
            });
        }
    }
    catch (error) {
        kkkLogger.error('[宿主 loader 补丁] 安装异常，已跳过', error);
    }
    registerDisposer('oneBotVideoBridge', installOneBotVideoBridge());
    // 加载apps
    const { apps, failedFiles } = await loadApps();
    for (const { file, error } of failedFiles) {
        kkkLogger.error(`载入插件错误：${file}`, error);
    }
    if (currentGeneration() !== 0 && failedFiles.length > 0) {
        throw new AggregateError(failedFiles.map(({ error }) => error), `插件加载失败：${failedFiles.map(({ file }) => file).join('、')}`);
    }
    recordCommandShapeBaseline(apps);
    const manager = getCacheManager(resolveProductionCacheOptions(Config.app));
    const generation = currentGeneration();
    let activated = false;
    let activatingPromise;
    const activate = async () => {
        const runtime = getHotReloadRuntime();
        if (activated || runtime.generation !== generation || runtime.switchPhase === 'partial_stopped')
            return;
        if (activatingPromise)
            return activatingPromise;
        activatingPromise = (async () => {
            activated = true;
            runtime.admittingNewTasks = true;
            runtime.deactivated = false;
            runtime.deactivationReason = undefined;
            runtime.nativeUnloadPending = false;
            // 必须排在 apps 与建目录之后：恢复出来的项会立刻录制并主动发消息，要 `Bot[self_id]` 就位、要往 tempDri.video 落盘
            try {
                const { restoreLivePreviewQueue } = await import('./module/platform/live/preview.js');
                // 不 await：账本里可能有二十个房间，逐个录是分钟级的，会把插件加载卡死在启动阶段
                restoreLivePreviewQueue().catch(error => kkkLogger.error('[直播预览] 队列恢复失败', error));
            }
            catch (error) {
                // 预览模块闭包里有 db、FFmpeg、Render，任一个求值期抛错都不该拖垮已经载好的 apps
                kkkLogger.error('[直播预览] 模块加载失败，本次不恢复预览队列', error);
            }
            if (Config.app.APIServer) {
                // 模块求值期抛错会让 index.js 整个 reject，已经载好的 apps 跟着丢掉
                try {
                    const { startPluginServer, stopPluginServer } = await import('./module/server/index.js');
                    await startPluginServer({
                        previewCacheManager: manager,
                        isPreviewAdmitted: () => isNewTaskAdmitted()
                    });
                    // `serverInstance` 是模块级的，新代拿到的是 null，不关掉旧代的监听就会撞 EADDRINUSE
                    registerDisposer('pluginServer', () => stopPluginServer());
                }
                catch (error) {
                    kkkLogger.error('[API 服务] 模块加载失败，本次不启动 API 服务', error);
                }
            }
            startProductionCacheSweepScheduler({
                intervalMs: resolveCacheConfig(Config.app).sweepMinutes * 60_000,
                legacyPeriodicEnabled: Boolean(Config.app.removeCache)
            });
            runProductionCacheSweep('startup').catch(error => kkkLogger.warn('缓存启动清扫失败', error));
        })();
        return activatingPromise;
    };
    registerStagedActivation({ generation, activate });
    return {
        staged: { apps, manager, generation, activate },
        appsLoaded: failedFiles.length === 0,
        patch
    };
};
export const stagePlugin = async () => (await stagePluginInternal()).staged;
const { staged, patch, appsLoaded } = await stagePluginInternal();
const { apps } = staged;
export { apps };
const runtime = getHotReloadRuntime();
if (runtime.switchPhase !== 'idle' && runtime.switchPhase !== 'partial_stopped') {
    // 控制器在途切换阶段仅完成准备段，留给控制器在宿主注册成功后激活
}
else if (runtime.nativeUnloadPending) {
    if (patch.isJiuLi && !patch.changePluginInstalled) {
        runtime.switchPhase = 'partial_stopped';
        runtime.admittingNewTasks = false;
        runtime.deactivated = true;
        runtime.nativeUnloadPending = false;
        runtime.deactivationReason = 'JiuLi changePlugin 跳板不可修补，无法确认单插件重载注册完成';
    }
}
else if (patch.isJiuLi) {
    runtime.admittingNewTasks = false;
    runtime.deactivated = true;
    runtime.deactivationReason = patch.changePluginInstalled
        ? 'JiuLi 冷启动缺少全注册完成信号，等待 #kkk重载 或原生 #重载 激活'
        : 'JiuLi 冷启动缺少全注册完成信号且 changePlugin 跳板不可修补，等待 #kkk重载 激活';
    const bot = globalThis.Bot;
    const { isRegistrationComplete } = patch;
    if (staged.generation === 0 && appsLoaded && patch.changePluginInstalled && isRegistrationComplete &&
        typeof bot?.once === 'function' && typeof bot.off === 'function') {
        const activation = runtime.stagedActivation;
        const tryActivate = () => {
            if (runtime.generation !== staged.generation || runtime.lastUnloadedGeneration >= staged.generation ||
                runtime.switchPhase !== 'idle' || runtime.nativeUnloadPending || !isRegistrationComplete(apps))
                return;
            if (activation)
                activation.retryColdStart = undefined;
            staged.activate().catch(error => {
                if (runtime.generation !== staged.generation)
                    return;
                runtime.switchPhase = 'partial_stopped';
                runtime.admittingNewTasks = false;
                runtime.deactivated = true;
                runtime.deactivationReason = 'JiuLi 冷启动激活失败，等待 #kkk重载 恢复';
                kkkLogger.error(runtime.deactivationReason, error);
            });
        };
        // JiuLi 超时后会先上线再补注册，迟到的插件只能在首次分发时复核注册表。
        const onOnline = () => {
            if (activation)
                activation.retryColdStart = tryActivate;
            tryActivate();
        };
        if (bot.stat?.online === 2) {
            if (activation)
                activation.retryColdStart = tryActivate;
        }
        else {
            bot.once('online', onOnline);
        }
        registerDisposer('jiuLiOnline', () => {
            bot.off('online', onOnline);
            if (activation)
                activation.retryColdStart = undefined;
        });
    }
}
else {
    await staged.activate();
    // 横幅只在进程首次加载时打。热重载每换一代都重打一遍五行，刷屏且会让人误以为 Bot 重启了
    if (currentGeneration() === 0) {
        // 大于 1 秒就按秒印：启动慢的时候 `12.34s` 比 `12340ms` 好读
        const elapsedMs = Number(process.hrtime.bigint() - loadStart) / 1e6;
        const elapsed = elapsedMs >= 1000 ? `${parseFloat((elapsedMs / 1000).toFixed(2))}s` : `${Math.round(elapsedMs)}ms`;
        kkkLogger.info('---------- ₍˄·͈༝·͈˄*₎◞ ̑̑ -----------');
        kkkLogger.info(`kkkkkk-10086初始化~ 耗时 ${elapsed}`);
        kkkLogger.info('Created By ikenxuan');
        kkkLogger.info('交流群：795874649');
        kkkLogger.info('---------------------------------');
    }
}
