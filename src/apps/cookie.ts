import { join } from 'node:path'
import { ResourcePath } from '@/dir'
import Config from '@/module/utils/config/Config'
import { bilibiliLogin, bilibiliRefreshLogin } from '@/module/platform/bilibili/login'
import { dylogin } from '@/module/platform/douyin/login'
import { kuaishouLogin } from '@/module/platform/kuaishou/login'
import { xiaohongshuLogin } from '@/module/platform/xiaohongshu/login'
import { rejectGroupRoleInPrivate, toLoginPermission } from '@/module/utils/host/rule-permission'
import type { CookiesConfig } from '@/types/config'
import type { CommandEvent } from '@/types/message'

// B站分支保留原式 `设置\s*([Bb]站)` 的 \s*，其余三支原式没有；这样合并后命中集合逐字不变
const COOKIE_COMMAND_REGEX = /^#?(kkk)?\s*设置(?<platform>抖音|\s*[Bb]站|快手|小红书)ck$/i

/** 一个平台的 ck 录入目标 */
interface CookieTarget {
  /** cookies.yaml 的键 */
  key: keyof CookiesConfig
  /** 是否引用原消息回复 */
  quote?: boolean
  /** 录入提示；`segment` 是宿主全局，惰性求值 */
  prompt: () => Parameters<plugin['reply']>[0]
}

/** 平台标签（捕获组 trim + 小写）→ 录入目标 */
const COOKIE_TARGETS: Record<string, CookieTarget> = {
  抖音: { key: 'douyin', quote: true, prompt: () => '请在120秒内发送抖音ck\n教程：https://ikenxuan.github.io/kkkkkk-10086/docs/intro/other#%E9%85%8D%E7%BD%AE%E4%B8%8D%E5%90%8C%E5%B9%B3%E5%8F%B0%E7%9A%84-cookies' },
  b站: { key: 'bilibili', prompt: () => '请在120秒内发送B站ck\n教程：https://ikenxuan.github.io/kkkkkk-10086/docs/intro/other#%E9%85%8D%E7%BD%AE%E4%B8%8D%E5%90%8C%E5%B9%B3%E5%8F%B0%E7%9A%84-cookies' },
  快手: { key: 'kuaishou', prompt: () => ['请发送快手ck\n', '教程：https://docs.qq.com/doc/DRExRWUh1a3l4bnlI\n', segment.image(`file://${join(ResourcePath, 'image', 'pic1.png')}`)] },
  小红书: { key: 'xiaohongshu', prompt: () => '请在120秒内发送小红书ck' }
}

const cookieTargetOf = (msg: unknown): CookieTarget | undefined =>
  COOKIE_TARGETS[COOKIE_COMMAND_REGEX.exec(String(msg))?.groups?.platform?.trim().toLowerCase() ?? '']

export class kkkCookie extends plugin<'message'> {
  constructor () {
    super({
      name: 'kkkkkk-10086-ck管理',
      dsc: '平台 cookie 录入、扫码登录与 B站登录态续期',
      event: 'message',
      priority: 100,
      rule: [
        {
          reg: COOKIE_COMMAND_REGEX,
          fnc: 'setCookie',
          permission: 'master'
        },
        {
          reg: /^#?(kkk)?\s*[Bb]站\s*(扫码)?\s*登录$/i,
          fnc: 'loginBilibili',
          // 宿主每条消息都现读 rule.permission（loader.js 的 filtPermission），写成 getter 改 loginPerm 不用重启
          get permission () { return toLoginPermission(Config.bilibili.loginPerm) }
        },
        {
          reg: /^#?(kkk)?\s*抖音(扫码)?\s*登录$/i,
          fnc: 'loginDouyin',
          get permission () { return toLoginPermission(Config.douyin.loginPerm) }
        },
        {
          reg: /^#?(kkk)?\s*[Bb]站\s*(登录态)?\s*(续期|刷新)$/i,
          fnc: 'refreshBilibili',
          get permission () { return toLoginPermission(Config.bilibili.loginPerm) }
        },
        {
          reg: /^#?(kkk)?\s*快手(扫码)?\s*登录$/i,
          fnc: 'loginKuaishou',
          get permission () { return toLoginPermission(Config.kuaishou.loginPerm) }
        },
        {
          reg: /^#?(kkk)?\s*小红书(扫码)?\s*登录$/i,
          fnc: 'loginXiaohongshu',
          get permission () { return toLoginPermission(Config.xiaohongshu.loginPerm) }
        }
      ]
    })
  }

  setCookie (e: CommandEvent): boolean {
    const target = cookieTargetOf(e.msg)
    if (!target) return false
    this.setContext('saveCookie')
    this.reply(target.prompt(), target.quote)
    return true
  }

  /** @param original 发起 #设置xxck 的原事件（宿主把它当上下文实参传进来）；平台从它重新取，不存模块级状态，热重载后照样取得到 */
  saveCookie (original: CommandEvent): boolean {
    // 宿主只拼 text 段并 trim，非文字或纯空白的消息到这里是 undefined 或空串；不 finish，录入窗口剩下的时间里还能补发文字
    if (!this.e.msg) {
      this.reply('这条消息里没有文字，请把 ck 作为文字直接发送')
      return true
    }
    const written = Config.modify('cookies', cookieTargetOf(original.msg)!.key, String(this.e.msg))
    this.reply(written ? '设置成功！' : 'ck 没能写入 config/config/cookies.yaml，这个文件可能有语法错误，修好后再试')
    this.finish('saveCookie')
    return true
  }

  async loginBilibili (e: CommandEvent): Promise<boolean> {
    if (await rejectGroupRoleInPrivate(e, Config.bilibili.loginPerm)) return true
    // 形参把 reply 声明为必填，命令事件上必然带 reply
    await bilibiliLogin(e as Parameters<typeof bilibiliLogin>[0])
    return true
  }

  async loginDouyin (e: CommandEvent): Promise<boolean> {
    if (await rejectGroupRoleInPrivate(e, Config.douyin.loginPerm)) return true
    await dylogin(e as Parameters<typeof dylogin>[0], {
      // 等待秒数由 dylogin 给，它把同一个数字写进了提示文案
      waitForCode: async (prompt, timeoutSeconds) => {
        await this.reply(prompt, true)
        const ctx = await this.awaitContext(false, timeoutSeconds)
        return ctx?.msg || ''
      }
    })
    return true
  }

  async refreshBilibili (e: CommandEvent): Promise<boolean> {
    if (await rejectGroupRoleInPrivate(e, Config.bilibili.loginPerm)) return true
    await bilibiliRefreshLogin(e as Parameters<typeof bilibiliRefreshLogin>[0])
    return true
  }

  async loginKuaishou (e: CommandEvent): Promise<boolean> {
    if (await rejectGroupRoleInPrivate(e, Config.kuaishou.loginPerm)) return true
    await kuaishouLogin(e as Parameters<typeof kuaishouLogin>[0], {
      waitForConfirm: (prompt, timeoutSeconds) => this.confirmByReply(prompt, timeoutSeconds)
    })
    return true
  }

  async loginXiaohongshu (e: CommandEvent): Promise<boolean> {
    if (await rejectGroupRoleInPrivate(e, Config.xiaohongshu.loginPerm)) return true
    await xiaohongshuLogin(e as Parameters<typeof xiaohongshuLogin>[0], {
      waitForConfirm: (prompt, timeoutSeconds) => this.confirmByReply(prompt, timeoutSeconds)
    })
    return true
  }

  /**
   * 发出验证提示，等同一用户回任意一条消息当作「已完成」。
   * 不传超时文案：宿主 setContext 有 resolve 时不发它，超时提示由登录流程拿到 false 后自己回
   * @param prompt 验证提示
   * @param timeoutSeconds 等待秒数
   * @returns 等到回复为 true，超时或被同名上下文顶掉为 false
   */
  private async confirmByReply (prompt: string, timeoutSeconds: number): Promise<boolean> {
    await this.reply(prompt, true)
    const ctx = await this.awaitContext(false, timeoutSeconds)
    return Boolean(ctx)
  }
}
