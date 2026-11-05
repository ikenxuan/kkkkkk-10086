/**
 * 「配置总览」(`#kkk设置`) 的开发面板 mock。
 *
 * 文案照抄 src/module/settings/catalog.ts 与 command.ts 的 buildSettingsPayload 输出（说明、示例命令、
 * 组间说明、`0-9999 条` 这种区间形状）。每组只挑几条有代表性的，不是全量清单 —— 面板要看的是排版分支。
 *
 * 分支覆盖：开关开 / 关、数值、未设置的数值、≤3 候选的分段胶囊、>3 候选的折行候选、
 * 两种 unknownValue 位置、重启角标、有 note / 无 note 的组、刚打开 / 刚关掉的开关、刚改的数值 / 多候选单选。
 * 深色不单列 mock：明暗由面板的主题切换（ctx.theme.mode）决定。
 *
 * 导出名带 `otherSettings` 前缀，原因同 other/runtime/mock.ts（.ktr/mock-registry.ts 会 export * 全部 mock）。
 */
import type { SettingsData } from './components/types'

type Group = SettingsData['groups'][number]
type Row = Group['items'][number]

const QUALITY_OPTIONS = ['自动根据大小选择', '540P', '720P', '1080P', '2K', '4K']

const BILIBILI_QUALITY_OPTIONS = [
  '自动根据大小选择', '240P 极速', '360P 流畅', '480P 清晰', '720P 高清', '720P60 高帧率',
  '1080P 高清', '1080P+ 高码率', '1080P60 高帧率', '4K 超清', '8K 超高清'
]

const THEME_OPTIONS = ['根据时间自动切换', '浅色', '深色', '智能场景（根据封面）']

const sw = (name: string, description: string, icon: string, on: boolean, needsRestart = false): Row => ({
  name, kind: 'switch', description, icon, on, command: `#kkk设置${name} ${on ? '关闭' : '开启'}`,
  ...(needsRestart ? { needsRestart } : {})
})

const num = (name: string, description: string, icon: string, value: number | undefined, unit: string, range: string, needsRestart = false): Row => ({
  name, kind: 'number', description, icon, range,
  value: value === undefined ? '未设置' : `${value}${unit}`,
  command: `#kkk设置${name} ${value ?? range.split('-')[0]}`,
  ...(needsRestart ? { needsRestart } : {})
})

const choice = (name: string, description: string, icon: string, labels: string[], active: string): Row => ({
  name, kind: 'choice', description, icon,
  command: `#kkk设置${name} ${labels.find(label => label !== active) ?? labels[0]}`,
  options: labels.map(label => ({ label, active: label === active }))
})

const groups = (): Group[] => [
  {
    title: '基础配置',
    note: '总开关与各平台解析开关：关掉立即生效，打开后几秒内自动重建命令表。「放出API服务」「API服务端口」改完要重启 Bot 才生效。',
    items: [
      sw('视频解析工具总开关', '所有平台链接解析的总闸，各平台的解析开关都受它管', 'power', true),
      sw('默认解析', '以最高优先级识别链接，抢在其它插件之前', 'zap', true),
      num('自定义优先级', '「默认解析」关闭后才生效，数值越小越先响应', 'order', 800, '', '0-114514'),
      sw('解析提示', '开始解析前先发一句「检测到链接，开始解析」', 'tip', false),
      num('解析并发数', '同时进行的解析任务数，建议保持默认 2 路', 'parallel', 2, '路', '1-16 路'),
      choice('渲染主题', '评论图、推送图等渲染图片用的主题', 'theme', THEME_OPTIONS, '根据时间自动切换'),
      num('渲染精度', '越高越清晰，图片也越大、渲染与发送更慢，建议 100', 'scale', 100, '%', '50-200 %'),
      sw('放出API服务', '放出解析 API 与视频预览，不含网页配置面板', 'server', false, true),
      num('API服务端口', 'API 服务监听的端口，需「放出API服务」打开才生效', 'port', 4567, '', '1-65535', true)
    ]
  },
  {
    title: '抖音配置',
    note: '自动画质大小与上传配置里的「视频拦截阈值」同时生效，谁更严以谁为准。推送列表用「#设置抖音推送 + 抖音号」配置。',
    items: [
      sw('抖音解析开关', '抖音链接解析的单独开关，受总开关影响', 'link', true),
      num('抖音评论数量', '评论图里放多少条评论，需在发送内容里勾选评论图', 'comment', 5, '条', '0-9999 条'),
      choice('抖音画质偏好', '目标档装不下时先降档，需「抖音自动分辨率」打开', 'quality', QUALITY_OPTIONS, '4K'),
      sw('抖音推送', '定时检查订阅账号的新作品并推送到群', 'bell', true)
    ]
  },
  {
    title: '哔哩哔哩',
    note: '720P60 起需要登录，1080P+ 起需要大会员。自动画质大小与「视频拦截阈值」谁更严以谁为准。推送列表用「#设置B站推送 + 用户UID」配置。',
    items: [
      sw('B站解析开关', 'B站链接解析的单独开关，受总开关影响', 'link', true),
      choice('B站画质偏好', '固定档位或按体积自动挑选；高档位要登录或大会员', 'quality', BILIBILI_QUALITY_OPTIONS, '自动根据大小选择'),
      choice('B站视频信息形式', '视频简介以文本还是图片的形式返回', 'info', ['文本', '图片'], '图片')
    ]
  },
  {
    title: '快手配置',
    items: [
      sw('快手解析开关', '快手链接解析的单独开关，受总开关影响', 'link', true),
      num('快手评论数量', '评论图里放多少条评论，需「快手评论解析」打开', 'count', 5, '条', '0-30 条')
    ]
  },
  {
    title: '上传配置',
    note: '想发 100MB 以上的视频，要打开「使用文件上传」并让「群文件上传阈值」保持 100 左右。「触发压缩阈值」兼作压缩目标体积，别跟着拦截阈值一起调大。',
    items: [
      choice('视频发送方式', '本地视频按文件、Base64 还是 URL 发出去', 'send', ['文件', 'Base64', 'URL'], '文件'),
      sw('视频上传拦截', '按视频体积判断要不要上传，阈值见「视频拦截阈值」', 'filter', true),
      num('视频拦截阈值', '视频超过这个体积就放弃上传，需「视频上传拦截」打开', 'size', 1536, 'MB', '5-114514 MB'),
      sw('使用文件上传', '用群文件发视频，私聊也行；超过 100MB 必须打开', 'folder', false)
    ]
  },
  {
    title: '请求配置',
    note: '代理的地址、端口与认证只能在锅巴面板或 request.yaml 里改。',
    items: [
      num('请求超时时间', '请求平台接口的超时时间', 'timer', 30000, 'ms', '5000-9999999 ms'),
      sw('代理开关', '请求经代理服务器发出', 'globe', false)
    ]
  }
]

/** 把某一行替换掉；`changed` 由调用方决定要不要带 */
const patch = (name: string, next: (row: Row) => Row): Group[] =>
  groups().map(group => ({ ...group, items: group.items.map(row => row.name === name ? next(row) : row) }))

/** 只看总览：开关有开有关、带重启角标、快手组没有 note */
export const otherSettingsOverview: SettingsData = {
  total: 62,
  groups: groups()
}

/** 刚打开 API 服务：开关行高亮，页头补一句要重启 */
export const otherSettingsChangedSwitch: SettingsData = {
  total: 62,
  changed: { name: '放出API服务', display: '开启', needsRestart: true },
  groups: patch('放出API服务', row => ({ ...row, on: true, command: '#kkk设置放出API服务 关闭', changed: true }))
}

/** 刚关掉抖音推送：高亮底色上的关态开关，页头不提重启 */
export const otherSettingsChangedSwitchOff: SettingsData = {
  total: 62,
  changed: { name: '抖音推送', display: '关闭', needsRestart: false },
  groups: patch('抖音推送', row => ({ ...row, on: false, command: '#kkk设置抖音推送 开启', changed: true }))
}

/** 刚改了一个数值项，不需要重启 */
export const otherSettingsChangedNumber: SettingsData = {
  total: 62,
  changed: { name: '渲染精度', display: '120%', needsRestart: false },
  groups: patch('渲染精度', row => ({ ...row, value: '120%', command: '#kkk设置渲染精度 120', changed: true }))
}

/** 刚改了 11 档的 B站 画质：右侧只印当前项，全部候选折行排在说明下面；页头是最长的那一档字号 */
export const otherSettingsChangedChoice: SettingsData = {
  total: 62,
  changed: { name: 'B站画质偏好', display: '1080P60 高帧率', needsRestart: false },
  groups: patch('B站画质偏好', () => ({
    ...choice('B站画质偏好', '固定档位或按体积自动挑选；高档位要登录或大会员', 'quality', BILIBILI_QUALITY_OPTIONS, '1080P60 高帧率'),
    changed: true
  }))
}

/**
 * 手改 yaml 填了候选表外的值：≤3 候选（视频发送方式）的告警在分段胶囊下面，
 * >3 候选（渲染主题）的告警顶替右侧当前项；顺带一条没配的数值项印「未设置」。
 */
export const otherSettingsUnknownValue: SettingsData = {
  total: 62,
  groups: groups().map(group => ({
    ...group,
    items: group.items.map(row => {
      if (row.name === '渲染主题') return { ...choice('渲染主题', row.description, 'theme', THEME_OPTIONS, ''), unknownValue: '9' }
      if (row.name === '视频发送方式') return { ...choice('视频发送方式', row.description, 'send', ['文件', 'Base64', 'URL'], ''), unknownValue: 'ftp' }
      if (row.name === '请求超时时间') return num('请求超时时间', row.description, 'timer', undefined, 'ms', '5000-9999999 ms')
      return row
    })
  }))
}
