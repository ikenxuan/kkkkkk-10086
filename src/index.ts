import { loadApps } from '@/module/loader/index'
import Common from '@/module/utils/host/Common'
import Config from '@/module/utils/config/Config'
import { currentGeneration, installGenerationHooks, registerDisposer } from '@/module/hot-reload/index'
import { recordCommandShapeBaseline } from '@/module/hot-reload/host-reload'
import { kkkLogger } from '@/module/utils/primitives/logger'

// 钩子只影响装上之后的 resolve，这里是插件模块图的根，必须抢在其余 import 之前，往下的动态 import 才带得上代次
installGenerationHooks()

// 静态 import 在模块体之前就求值完了，所以这里量的是模块体自身那段：建目录、补丁、loadApps、初始化数据库 —— 也就是能优化的那一半
const loadStart = process.hrtime.bigint()

// 库文件被锁或损坏时只放弃数据库功能：这里是插件模块图的根，不包就连 #kkk帮助 和能改配置的 admin app 一起没了
try {
  const { initAllDatabases } = await import('@/module/db/index')
  await initAllDatabases()
} catch (error) {
  kkkLogger.error('[数据库] 初始化失败，解析记录与推送订阅本次不可用', error)
}

// 定义需要创建的目录
const dirs = [
  Common.tempDri.images,
  Common.tempDri.video
]

// 并行创建所有目录
try {
  await Promise.all(dirs.map(dir => Common.mkdir(dir)))
  kkkLogger.info('所有目录创建成功')
} catch (e) {
  kkkLogger.error('创建目录失败', e)
}

// 宿主形状变化时只放弃补丁，不能阻断本插件 apps 加载
try {
  const { installHostLoaderPatch } = await import('@/module/loader/host-loader-patch')
  const patch = await installHostLoaderPatch()
  if (patch.installed) {
    // 登记成 disposer 才能保证「旧代 restore → 新代 install」的顺序；反过来新代会复用旧代的 restore，旧代再撤一次就把补丁整个掀掉，singleCD 放行从此失效
    registerDisposer('hostLoaderPatch', () => {
      const status = patch.restore()
      // conflict 表示补丁方法被第三方换过，这一代没干净撤下来；不留日志的话下一代会叠在别人的包装上，谁都看不出来
      if (status === 'conflict') {
        kkkLogger.warn('[宿主 loader 补丁] 撤销时发现方法已被第三方替换，未完全还原')
      }
    })
  }
} catch (error) {
  kkkLogger.error('[宿主 loader 补丁] 安装异常，已跳过', error)
}

// 加载apps
const { apps, failedFiles } = await loadApps()
recordCommandShapeBaseline(apps)
for (const { file, error } of failedFiles) {
  kkkLogger.error(`载入插件错误：${file}`, error)
}

// 必须排在 apps 与建目录之后：恢复出来的项会立刻录制并主动发消息，要 `Bot[self_id]` 就位、要往 tempDri.video 落盘
try {
  const { restoreLivePreviewQueue } = await import('@/module/platform/live/preview')
  // 不 await：账本里可能有二十个房间，逐个录是分钟级的，会把插件加载卡死在启动阶段
  restoreLivePreviewQueue().catch(error => kkkLogger.error('[直播预览] 队列恢复失败', error))
} catch (error) {
  // 预览模块闭包里有 db、FFmpeg、Render，任一个求值期抛错都不该拖垮已经载好的 apps
  kkkLogger.error('[直播预览] 模块加载失败，本次不恢复预览队列', error)
}

export { apps }

// 横幅只在进程首次加载时打。热重载每换一代都重打一遍五行，刷屏且会让人误以为 Bot 重启了
if (currentGeneration() === 0) {
  // 大于 1 秒就按秒印：启动慢的时候 `12.34s` 比 `12340ms` 好读
  const elapsedMs = Number(process.hrtime.bigint() - loadStart) / 1e6
  const elapsed = elapsedMs >= 1000 ? `${parseFloat((elapsedMs / 1000).toFixed(2))}s` : `${Math.round(elapsedMs)}ms`
  kkkLogger.info('---------- ₍˄·͈༝·͈˄*₎◞ ̑̑ -----------')
  kkkLogger.info(`kkkkkk-10086初始化~ 耗时 ${elapsed}`)
  kkkLogger.info('Created By ikenxuan')
  kkkLogger.info('交流群：795874649')
  kkkLogger.info('---------------------------------')
} else {
  kkkLogger.info(`kkkkkk-10086 已重载（第 ${currentGeneration()} 代）`)
}

if (Config.app.APIServer) {
  // 模块求值期抛错会让 index.js 整个 reject，已经载好的 apps 跟着丢掉
  try {
    const { startPluginServer, stopPluginServer } = await import('@/module/server/index')
    startPluginServer()
    // `serverInstance` 是模块级的，新代拿到的是 null，不关掉旧代的监听就会撞 EADDRINUSE
    registerDisposer('pluginServer', () => stopPluginServer())
  } catch (error) {
    kkkLogger.error('[API 服务] 模块加载失败，本次不启动 API 服务', error)
  }
}
