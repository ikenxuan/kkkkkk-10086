import { Config, Common, Render } from '@/module/utils/index'
import { buildSettingsPayload, parseSettingCommand, SETTING_COMMAND_REGEX, SETTING_FALLBACK_REGEX } from '@/module/settings/command'
import type { PluginTask } from 'trss-yunzai'
import type { ConfigReader } from '@/module/settings/command'
import type { CommandEvent } from '@/types/message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { sweepDirectory } from '@/module/utils/media/cache-sweep'
import { resolveImageSendMode } from '@/module/utils/media/image-helper'
import { sweepStaleRenderDirs } from '@/module/utils/react-template/registry'
import { DEFAULT_DANMAKU_TEMP_DIR } from '@/module/platform/douyin/parse/danmaku-ass'

const readConfig: ConfigReader = file => Config[file]

const MINUTE = 60 * 1000

/**
 * 清 video、danmaku（可选 images）里超龄的文件和 ktr 渲染残留，最后打一条汇总日志。
 *
 * 有失败时汇总打 warn：默认日志级别看不到 debug，手动命令回复里的「详见日志」要能在 warn 里找到东西。
 * @param olderThanMs video、danmaku、images 的保留窗口，mtime 落在窗口内的文件留着
 * @param includeImages 是否连 images 一起清；手动命令不清，`removeCache` 关闭时那里存着抖音图集归档
 * @returns 三类目录相加的删除数、跳过数、失败数（ktr 一个目录算 1 个）
 */
const sweepCacheDirs = async (olderThanMs: number, includeImages: boolean): Promise<{ removed: number, skipped: number, failed: number }> => {
  const dirs = [Common.tempDri.video, ...includeImages ? [Common.tempDri.images] : [], DEFAULT_DANMAKU_TEMP_DIR]
  const results = []
  for (const dir of dirs) results.push(await sweepDirectory(dir, { olderThanMs }))
  results.push({ skipped: 0, ...await sweepStaleRenderDirs(60 * MINUTE) })

  const total = { removed: 0, skipped: 0, failed: 0 }
  for (const result of results) {
    total.removed += result.removed
    total.skipped += result.skipped
    total.failed += result.failed
  }
  const firstFailure = results.find(result => result.firstFailure)?.firstFailure
  if (firstFailure) {
    kkkLogger.warn(`[缓存清理] 删除 ${total.removed} 项，${total.failed} 项删除失败，第一个失败：${firstFailure.code} ${firstFailure.path}`)
  } else {
    kkkLogger.debug(`[缓存清理] 删除 ${total.removed} 项，跳过 ${total.skipped} 个仍在保留期内的文件`)
  }
  return total
}

export class kkkAdmin extends plugin<'message'> {
  constructor () {
    super({
      name: 'kkkkkk-10086-设置',
      event: 'message',
      priority: 100,
      rule: [
        {
          reg: SETTING_COMMAND_REGEX,
          fnc: 'ConfigSetting',
          permission: 'master'
        },
        {
          reg: /^#kkk设置$/,
          fnc: 'index_Settings',
          permission: 'master'
        },
        {
          reg: /^#?kkk删除缓存$/,
          fnc: 'deltemp',
          permission: 'master'
        },
        {
          reg: /^#?kkk重载$/,
          fnc: 'hotReload',
          permission: 'master'
        },
        {
          reg: SETTING_FALLBACK_REGEX,
          fnc: 'settingNotFound',
          permission: 'master'
        }
      ]
    })

    const task: PluginTask[] = []
    this.task = task
    if (Config.app.removeCache) {
      task.push({
        cron: '0 */30 * * * *',
        name: '[kkkkkk-10086] 视频缓存自动删除',
        fnc: async () => { await sweepCacheDirs(120 * MINUTE, resolveImageSendMode() !== 'url') },
        log: false
      })
    }
  }

  /**
   * 模块换代成功后，宿主命令表重建失败也返回 true，回复按 `result.host` 区分。
   *
   * 撤过副作用后入口加载失败，旧服务不能回滚，需提示重启 Bot。
   * 命令表回滚会混用旧命令表和新版服务，必须单独说明，不能沿用重载成功的前缀。
   * 命令表重建成功时不提示重启；未重建时说明新增或改名的命令仍需重启才生效。
   * @param e 触发命令的事件
   * @returns 模块代次切换成功时为 true
   */
  async hotReload (e: CommandEvent): Promise<boolean> {
    const { reloadPlugin } = await import('@/module/hot-reload/index')
    const result = await reloadPlugin({ callerExplainsSwap: true })

    if (!result.ok) {
      await e.reply!(result.tornDown
        ? `重载失败，部分服务已停止，请重启 Bot（${result.reason ?? '未知原因'}）`
        : `重载失败：${result.reason ?? '未知原因'}`)
      return false
    }

    if (result.host?.status === 'rolledBack') {
      await e.reply!(`重载失败，命令表回滚到旧版本，与新版服务混用，请重启 Bot（${result.host.reason ?? '未知原因'}）`)
      return true
    }

    const failedNote = result.failed > 0 ? `，${result.failed} 处撤销失败（详见日志）` : ''
    const hostNote = ((): string => {
      switch (result.host?.status) {
        case 'reloaded':
          return result.host.swapped
            ? `命令处理已换到新代（${result.host.registered} 个 app）；定时任务仍是旧代，改了推送相关的代码要重启 Bot`
            : `命令表已重建（${result.host.registered} 个 app），新增或改名的命令已生效`
        case 'failed':
          return result.host.hostUntouched
            ? `命令处理没换到新代（${result.host.reason ?? '未知原因'}），仍按旧命令表工作，与新版服务混用，请重启 Bot`
            : `命令表重建中途出错（${result.host.reason ?? '未知原因'}），宿主状态可能不一致，建议重启 Bot`
        default:
          return `命令表未重建（${result.host?.reason ?? '未执行'}），新增或改名的命令仍需重启 Bot 才生效`
      }
    })()

    await e.reply!(
      `已重载到第 ${result.generation} 代，撤销 ${result.disposed} 处副作用${failedNote}\n` +
      hostNote
    )
    return true
  }

  /**
   * `#kkk删除缓存`：清 video、danmaku 与 ktr 残留，跳过 10 分钟内改过的文件（可能正在下载或上传）。
   *
   * 不清 images：`removeCache` 关闭时抖音图集与 BGM 长期存在那里。处理结果一律回复，返回 false 会交给后面的插件、用户什么都看不到。
   * @param e 触发命令的事件
   * @returns 恒为 true
   */
  async deltemp (e: CommandEvent): Promise<boolean> {
    try {
      const { removed, skipped, failed } = await sweepCacheDirs(10 * MINUTE, false)
      kkkLogger.warn(Common.tempDri.video + '所有文件已删除')
      if (removed + skipped + failed === 0) {
        await e.reply!('没有需要删除的缓存文件')
        return true
      }
      const skippedNote = skipped > 0 ? `，跳过 ${skipped} 个 10 分钟内仍在使用的文件` : ''
      const failedNote = failed > 0 ? `，${failed} 个删除失败（详见日志）` : ''
      await e.reply!(`已删除 ${removed} 个缓存文件${skippedNote}${failedNote}`)
    } catch (err: unknown) {
      kkkLogger.error('删除文件时出错:', err)
      await e.reply!('删除缓存时出错，详见日志')
    }
    return true
  }

  /**
   * `#kkk设置<项><值>`：校验通过才写配置，写完回总览图并高亮刚改的那一项。
   *
   * 非法值回提示、不落盘。主键写失败（用户 yaml 解析不了，YamlReader 拒写）就停、同义旧键也不碰：
   * 只改了旧键的话，按 `新 ?? 旧` 读的地方仍是旧值、裸读旧键的地方却是新值，比两边都没改更糟。
   * 主键写成功后同义旧键逐个都写，有没写进去的就如实回一句、不出图，免得回执上印着没存全的值。
   * 截图失败时 Render 返回 false、宿主不发空消息，这时退回一句纯文本，配置已经落盘不能没有回执。
   * @param e 触发命令的事件
   * @returns 命令已处理时为 true；整条命令不归这条规则时为 false，交还宿主
   */
  async ConfigSetting (e: CommandEvent): Promise<boolean> {
    const command = parseSettingCommand(e.msg)
    if (!command) return false
    if (command.status === 'invalid') {
      await e.reply!(command.hint)
      return true
    }

    const { item, value, display } = command
    // videoSendMode 走 ModifyPro('app')：那里会同步写 sendbase64（上传侧按两者取或），不在这边另写一份联动
    const written = item.file === 'upload' && item.key === 'videoSendMode'
      ? Config.ModifyPro('app', { videoSendMode: value })
      : Config.modify(item.file, item.key, value)
    if (!written) {
      await e.reply!(`「${item.name}」没能写入 config/config/${item.file}.yaml，这个文件可能有语法错误，修好后再试`)
      return true
    }
    const failedMirrors = item.mirrorKeys.filter(key => !Config.modify(item.file, key, value))
    if (failedMirrors.length > 0) {
      await e.reply!(`「${item.name}」已设为${display}，但旧键 ${failedMirrors.join('、')} 没能写入 config/config/${item.file}.yaml，再发一次这条命令补上`)
      return true
    }
    const image = await Render('other/settings', buildSettingsPayload(readConfig, { item, display }))
    await e.reply!(image || `已将「${item.name}」设为${display}${item.needsRestart ? '，这一项要重启 Bot 才生效' : ''}（总览图没能生成）`)
    return true
  }

  async index_Settings (e: CommandEvent): Promise<boolean> {
    const image = await Render('other/settings', buildSettingsPayload(readConfig))
    await e.reply!(image || '设置总览图没能生成。改单项发 #kkk设置<项><值>，完整配置在锅巴面板里看')
    return true
  }

  async settingNotFound (e: CommandEvent): Promise<boolean> {
    await e.reply!('找不到这个设置项，发送 #kkk设置 查看全部可设置项')
    return true
  }
}
