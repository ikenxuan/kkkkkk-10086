import { Config, Version, Common, Render } from '@/module/utils/index'
import { bilibiliLogin } from '@/module/platform/bilibili/login'
import { dylogin } from '@/module/platform/douyin/login'
import { buildSettingsPayload, parseSettingCommand, SETTING_COMMAND_REGEX } from '@/module/settings/command'
import fs from 'fs'
import type { PluginTask } from 'trss-yunzai'
import type { ConfigReader } from '@/module/settings/command'
import type { CommandEvent } from '@/types/message'
import { kkkLogger } from '@/module/utils/primitives/logger'

const readConfig: ConfigReader = file => Config[file]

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
          reg: /^#?(kkk)?\s*设置抖音ck$/i,
          fnc: 'setdyck',
          permission: 'master'
        },
        {
          reg: /^#?(kkk)?\s*设置\s*([Bb]站)ck$/i,
          fnc: 'setbilick',
          permission: 'master'
        },
        {
          reg: /^#?(kkk)?\s*设置快手ck$/i,
          fnc: 'setksck',
          permission: 'master'
        },
        {
          reg: /^#?(kkk)?\s*设置小红书ck$/i,
          fnc: 'setxhsck',
          permission: 'master'
        },
        {
          reg: /^#?(kkk)?\s*[Bb]站\s*(扫码)?\s*登录$/i,
          fnc: 'Blogin',
          permission: 'master'
        },
        {
          reg: /^#?(kkk)?\s*抖音(扫码)?\s*登录$/i,
          fnc: 'dylogin',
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
        }
      ]
    })

    const task: PluginTask[] = []
    this.task = task
    if (Config.app.removeCache) {
      task.push({
        cron: '0 0 4 * * *',
        name: '[kkkkkk-10086] 视频缓存自动删除',
        fnc: async () => { await this.deltemp() },
        log: true
      })
    }
  }

  /**
   * 重新求值插件自己的模块图，并让宿主重建本插件的命令表。
   *
   * 两步是分开成败的：模块代次换成功了、宿主那步没成，整体仍算成功，只是退回
   * 「命令表照旧」—— 所以回复要按 `result.host` 分情况写。只在宿主那步没成时才提
   * 「命令要重启才生效」，成了还这么说会让用户白重启一次。
   * @param e 触发命令的事件
   * @returns 重载成功时为 true
   */
  async hotReload (e: CommandEvent): Promise<boolean> {
    const { reloadPlugin } = await import('@/module/hot-reload/index')
    const result = await reloadPlugin()

    if (!result.ok) {
      await e.reply!(`重载失败：${result.reason ?? '未知原因'}`)
      return false
    }

    const failedNote = result.failed > 0 ? `，${result.failed} 处撤销失败（详见日志）` : ''
    const hostNote = ((): string => {
      switch (result.host?.status) {
        case 'reloaded':
          return `命令表已重建（${result.host.registered} 个 app），新增或改名的命令已生效`
        case 'rolledBack':
          return `命令表重建失败已回滚（${result.host.reason ?? '未知原因'}），仍按旧命令表工作，改过命令的话要重启 Bot`
        case 'failed':
          return `命令表重建中途出错（${result.host.reason ?? '未知原因'}），宿主状态可能不一致，建议重启 Bot`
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

  async deltemp (): Promise<boolean> {
    await removeAllFiles(Common.tempDri.video)
      .then(() => kkkLogger.warn(Common.tempDri.video + '所有文件已删除'))
      .catch((err: unknown) => kkkLogger.error('删除文件时出错:', err))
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
   * @returns 命令已处理时为 true；项名没对上时为 false，交还宿主
   */
  async ConfigSetting (e: CommandEvent): Promise<boolean> {
    const command = parseSettingCommand(e.msg)
    if (!command) return false
    if (command.status === 'unknown') {
      await e.reply!('配置项不存在')
      return false
    }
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

  async Blogin (e: CommandEvent): Promise<boolean> {
    // 形参把 reply 声明为必填，命令事件上必然带 reply
    await bilibiliLogin(e as Parameters<typeof bilibiliLogin>[0])
    return true
  }

  async dylogin (e: CommandEvent): Promise<boolean> {
    await dylogin(e as Parameters<typeof dylogin>[0], {
      // 等待秒数由 dylogin 给，它把同一个数字写进了提示文案
      waitForCode: async (prompt, timeoutSeconds) => {
        await this.reply(prompt, true)
        const ctx = await this.awaitContext(false, timeoutSeconds, '验证码输入超时，登录失败')
        return ctx?.msg || ''
      }
    })
    return true
  }

  setdyck (): boolean {
    this.setContext('savedyck')
    this.reply('请在120秒内发送抖音ck\n教程：https://ikenxuan.github.io/kkkkkk-10086/docs/intro/other#%E9%85%8D%E7%BD%AE%E4%B8%8D%E5%90%8C%E5%B9%B3%E5%8F%B0%E7%9A%84-cookies', true)
    return true
  }

  savedyck (): boolean {
    Config.modify('cookies', 'douyin', String(this.e.msg))
    this.reply('设置成功！')
    this.finish('savedyck')
    return true
  }

  setbilick (): boolean {
    this.setContext('savebilick')
    this.reply('请在120秒内发送B站ck\n教程：https://ikenxuan.github.io/kkkkkk-10086/docs/intro/other#%E9%85%8D%E7%BD%AE%E4%B8%8D%E5%90%8C%E5%B9%B3%E5%8F%B0%E7%9A%84-cookies')
    return true
  }

  savebilick (): boolean {
    Config.modify('cookies', 'bilibili', String(this.e.msg))
    this.reply('设置成功！')
    this.finish('savebilick')
    return true
  }

  setksck (): boolean {
    this.setContext('saveksck')
    const img = `${Version}/plugins/kkkkkk-10086/resources/image/pic1.png`
    this.reply(['请发送快手ck\n', '教程：https://docs.qq.com/doc/DRExRWUh1a3l4bnlI\n', segment.image(img)])
    return true
  }

  saveksck (): boolean {
    Config.modify('cookies', 'kuaishou', String(this.e.msg))
    this.reply('设置成功！')
    this.finish('saveksck')
    return true
  }

  setxhsck (): boolean {
    this.setContext('savexhsck')
    this.reply('请在120秒内发送小红书ck')
    return true
  }

  savexhsck (): boolean {
    Config.modify('cookies', 'xiaohongshu', String(this.e.msg))
    this.reply('设置成功！')
    this.finish('savexhsck')
    return true
  }
}

function removeAllFiles (directory: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(directory)) {
      resolve()
      return
    }
    fs.readdir(directory, (err, files) => {
      if (err) {
        reject(err)
        return
      }
      const deletePromises = files.map(file => {
        const filePath = `${directory}/${file}`
        return new Promise<void>((resolve, reject) => {
          fs.unlink(filePath, err => err ? reject(err) : resolve())
        })
      })
      Promise.all(deletePromises).then(() => resolve()).catch(reject)
    })
  })
}
