/**
 * 「帮助页面」(`#kkk帮助`) 的开发面板 mock。
 *
 * 文案与图标照抄 src/module/help/content.ts 的 buildHelpGroups，并按 src/apps/help.ts 的
 * buildMenuForRole 过滤后的形状填：`roles` 已被摘掉，空分组整组消失，`list` 是 menu 摊平后的副本。
 * Help.tsx 只读 `title` 与 `menu`，`list` 是契约必填才照填。
 */
import type { HelpData, MenuGroup } from './components/types'

const masterMenu: MenuGroup[] = [
  {
    title: '常用功能',
    items: [
      // 描述由 enabledPlatforms() 按平台开关拼出，这里是四个平台全开时的样子
      { title: '自动识别分享链接进行解析', description: '支持「抖音」「哔哩哔哩」「快手」「小红书」', icon: 'ph:link-fill' },
      { title: '「#解析」「#kkk解析」「#弹幕解析」', description: '在解析功能关闭的情况下，可对引用消息进行解析；弹幕解析仅适用于「抖音」「哔哩哔哩」', icon: 'ph:magic-wand-fill' },
      { title: '#kkk录直播 + 直播间链接', description: '支持「抖音」「哔哩哔哩」的直播间链接；单次最长录 10 分钟，录完整段后作为文件上传，期间本群其它解析都在排队', icon: 'ph:record-fill' },
      { title: '#kkk解析统计', description: '查看当前群组的解析统计数据，包括各平台解析次数、使用用户数等', icon: 'ph:chart-bar-fill' },
      { title: '#kkk全局解析统计', description: '查看全局解析统计数据，包括所有群组的解析情况、趋势分析和群组排行', icon: 'ph:chart-line-up-fill' }
    ]
  },
  {
    title: '推送相关',
    items: [
      { title: '#抖音/B站推送列表', description: '查看当前群的订阅推送列表', icon: 'ph:list-checks-fill' },
      // 描述里的 \n 靠 whitespace-pre-line 换行，是全菜单唯一的多行描述
      { title: '#抖音/B站全部?强制推送', description: '全部强制推送：手动模拟一次定时任务；\n强制推送：只在触发群模拟一次定时任务；\n已推送过的不会再推送', icon: 'ph:paper-plane-right-fill' },
      { title: '#设置抖音/B站推送 开启/关闭', description: '开启或关闭对应平台的推送，几秒内自动生效', icon: 'ph:toggle-right-fill' },
      { title: '#kkk推送全局忽略 + 链接', description: '对抖音作品或B站动态进行全局忽略，所有群组的推送标记为已处理', icon: 'ph:arrows-clockwise-fill' }
    ],
    subGroups: [
      {
        title: '在群聊中再发送一次即可取消订阅',
        items: [
          { title: '#设置抖音推送 + 抖音号', description: '在群聊中发送以对该群订阅该抖音博主的作品更新；也支持 #订阅抖音推送', icon: 'ph:bell-fill' },
          { title: '#设置B站推送 + UP主UID', description: '在群聊中发送以对该群订阅该B站UP主的稿件/动态更新；也支持 #订阅B站推送', icon: 'ph:bell-fill' }
        ]
      }
    ]
  },
  {
    title: '设置相关',
    items: [
      { title: '#kkk设置推送机器人 + Bot ID', description: '一键更换推送机器人', icon: 'ph:robot-fill' },
      { title: '#抖音登录', description: '使用抖音APP扫码登录获取 Cookies', icon: 'logos:tiktok-icon' },
      { title: '#B站登录', description: '使用哔哩哔哩APP扫码登录获取 Cookies', icon: { name: 'streamline-ultimate:bilibili-logo-bold', color: '#7fe1fa' } },
      { title: '锅巴面板', description: '在锅巴插件管理中配置 kkkkkk-10086', icon: 'ph:sliders-horizontal-fill' }
    ]
  },
  {
    title: '其他',
    items: [
      { title: '#kkk版本', description: '查看插件、宿主、Node.js、适配器与系统资源等运行环境诊断信息', icon: 'ph:monitor-fill' },
      { title: '#kkk更新日志', description: '查看插件目录 git 里最近的提交记录', icon: 'ph:scroll-fill' },
      { title: '「#kkk更新」「#kkk强制更新」', description: '拉取并安装插件更新', icon: 'ph:arrows-clockwise-fill' }
    ]
  }
]

// 与 src/apps/help.ts 同一个摊平写法，不导出以免在面板上多出一个空条目
const flattenMenu = (menu: MenuGroup[]): HelpData['list'] => menu.flatMap(group => [
  ...group.items.map(({ title, description }) => ({ title, description })),
  ...(group.subGroups?.flatMap(sub => sub.items.map(({ title, description }) => ({ title, description }))) ?? [])
])

export const otherHelpBasic: HelpData = {
  title: 'KKK插件帮助页面',
  role: 'master',
  menu: masterMenu,
  list: flattenMenu(masterMenu)
}

// 普通成员：推送权限默认 master，「推送相关」连子分组一起被滤空而整组消失，「设置相关」同理
const memberMenu: MenuGroup[] = [
  {
    title: '常用功能',
    items: [
      // 只开了两个平台时 enabledPlatforms() 的拼法
      { title: '自动识别分享链接进行解析', description: '支持「抖音」「哔哩哔哩」', icon: 'ph:link-fill' },
      { title: '「#解析」「#kkk解析」「#弹幕解析」', description: '在解析功能关闭的情况下，可对引用消息进行解析；弹幕解析仅适用于「抖音」「哔哩哔哩」', icon: 'ph:magic-wand-fill' },
      { title: '#kkk录直播 + 直播间链接', description: '支持「抖音」「哔哩哔哩」的直播间链接；单次最长录 10 分钟，录完整段后作为文件上传，期间本群其它解析都在排队', icon: 'ph:record-fill' },
      { title: '#kkk解析统计', description: '查看当前群组的解析统计数据，包括各平台解析次数、使用用户数等', icon: 'ph:chart-bar-fill' }
    ]
  },
  {
    title: '其他',
    items: [
      { title: '#kkk版本', description: '查看插件、宿主、Node.js、适配器与系统资源等运行环境诊断信息', icon: 'ph:monitor-fill' },
      { title: '#kkk更新日志', description: '查看插件目录 git 里最近的提交记录', icon: 'ph:scroll-fill' }
    ]
  }
]

export const otherHelpMember: HelpData = {
  ...otherHelpBasic,
  role: 'member',
  menu: memberMenu,
  list: flattenMenu(memberMenu)
}
