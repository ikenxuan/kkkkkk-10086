/**
 * 「配置总览」(`#kkk设置`) 的开发面板 mock。
 *
 * 文案照抄 src/module/settings/catalog.ts 与 command.ts 的 buildSettingsPayload 输出（说明、示例命令、
 * 组间说明、`0-9999 条` 这种区间形状）。`fullCatalog()` 是默认配置下的全量清单，由 tests/unit/kkk-settings.test.ts
 * 的同步用例守着不过期；`groups()` 按名字从它挑几条有代表性的，面板要看的是排版分支。
 *
 * 分支覆盖：开关开 / 关、数值、未设置的数值、≤3 候选的分段胶囊、>3 候选的折行候选、>3 候选未设置
 * （全量清单里的小红书画质偏好故意不选中，真实默认是 4K）、两种 unknownValue 位置、重启角标、有 note / 无 note 的组、
 * 刚打开 / 刚关掉的开关、刚改的数值 / 多候选单选。
 * 深色不单列 mock：明暗由面板的主题切换（ctx.theme.mode）决定。
 *
 * 导出名带 `otherSettings` 前缀，原因同 other/runtime/mock.ts（.ktr/mock-registry.ts 会 export * 全部 mock）。
 */
import type { SettingsData } from './components/types'

type Group = SettingsData['groups'][number]
type Row = Group['items'][number]

const TOTAL = 105

const PERMISSIONS = ['所有人', '管理员', '主人', '群主', '群管理员']
const LOGIN_PERMISSION_DESCRIPTION = '下次扫码登录时生效；管理员按 Bot 主人判断，群管理员按群内身份判断'
const PUSH_PERMISSION_DESCRIPTION = '决定谁能设置推送，命令表重建后生效；管理员按 Bot 主人判断，群管理员按群内身份判断'
const LIVE_PHOTO_SYSTEMS = ['Google', 'Xiaomi', 'OPPO', 'Huawei / Honor']
const DANMAKU_AREAS = ['25%', '50%', '75%', '100%']
const DANMAKU_FONT_SIZES = ['小', '中', '大']

const QUALITY_OPTIONS = ['自动根据大小选择', '540P', '720P', '1080P', '2K', '4K']

const BILIBILI_QUALITY_OPTIONS = [
  '自动根据大小选择', '240P 极速', '360P 流畅', '480P 清晰', '720P 高清', '720P60 高帧率',
  '1080P 高清', '1080P+ 高码率', '1080P60 高帧率', '4K 超清', '8K 超高清'
]

const THEME_OPTIONS = ['根据时间自动切换', '浅色', '深色', '智能场景（根据封面）']

const VIDEO_SEND_OPTIONS = ['文件', 'Base64', 'URL']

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

const forwardAuthorRow = (active: '触发命令者' | '自定义' | 'Q群管家（默认）', invalid = false): Row => ({
  ...choice('转发节点署名', `${invalid ? '设置为自定义，本次发送用 Q群管家。' : ''}自定义账号和昵称在锅巴或 YAML 中填写`,
    'forward', ['触发命令者', '自定义', 'Q群管家（默认）'], active),
  command: `#kkk设置转发节点署名 ${active === '触发命令者' ? 'Q群管家（默认）' : '触发命令者'}`
})

/** 默认配置下的全量清单，组与行的顺序同 SETTING_GROUPS */
const fullCatalog = (): Group[] => [
  {
    title: '基础配置',
    note: '总开关与各平台解析开关：关掉立即生效，打开后几秒内自动重建命令表。缓存策略当前仅保存配置，尚未接入生产清扫。接入后，重启或模块换代创建新实例时读取；保存不会改变当前实例及旧任务。「放出API服务」「API服务端口」改完要重启 Bot 才生效。',
    items: [
      sw('视频解析工具总开关', '只关自动识别，#解析/#kkk解析/#弹幕解析 + 链接照旧按各平台开关解析', 'power', true),
      sw('默认解析', '以最高优先级识别链接，抢在其它插件之前', 'zap', true),
      num('自定义优先级', '「默认解析」关闭后才生效，数值越小越先响应', 'order', 800, '', '0-114514'),
      sw('解析提示', '开始解析前先发一句「检测到链接，开始解析」', 'tip', false),
      num('解析并发数', '同时进行的解析任务数，建议保持默认 2 路', 'parallel', 2, '路', '1-16 路'),
      sw('表情回应', '给触发解析的消息贴表情，适配器或平台不支持时关掉', 'emoji', true),
      sw('缓存删除', '自动删除下载到本地的视频缓存；关掉要留意硬盘容量', 'trash', true),
      num('缓存孤儿时限', '异常退出后受管遗留的保留时长，不解除活租约保护', 'timer', 24, '小时', '1-720 小时'),
      num('缓存历史时限', '保留的兼容字段；未知目录和手工历史样本不清理', 'timer', 168, '小时', '1-2160 小时'),
      num('媒体保留时长', '最后一个消费者结束后的正常保留时长；容量限制仍适用', 'timer', 10, '分钟', '1-1440 分钟'),
      num('缓存文件上限', '普通受管缓存的文件数上限；活对象和年轻对象仍受保护', 'count', 1000, '个', '10-100000 个'),
      num('缓存容量上限', '普通受管缓存的容量上限，按 1024² 字节换算 MB', 'size', 256, 'MB', '16-10240 MB'),
      num('缓存清扫间隔', '维护清扫间隔；调度尚未接入，当前不会启动任务', 'timer', 30, '分钟', '1-1440 分钟'),
      num('调试保留时长', '调试快照的正常保留时长；容量限制仍适用', 'timer', 24, '小时', '1-168 小时'),
      num('调试文件上限', '调试快照的文件数上限，与普通缓存分别计算', 'count', 50, '个', '1-1000 个'),
      num('调试容量上限', '调试快照的容量上限，与普通缓存分别计算', 'size', 64, 'MB', '1-1024 MB'),
      sw('自动检查更新', '每 6 小时检查一次，有新版本私聊主人推送更新日志', 'update', true),
      sw('发送合并转发消息', '解析结果用合并转发发送，多用于抖音', 'forward', true),
      forwardAuthorRow('Q群管家（默认）'),
      choice('渲染主题', '评论图、推送图等渲染图片用的主题', 'theme', THEME_OPTIONS, '智能场景（根据封面）'),
      num('封面氛围强度', '下次出图时，数值越大，背景中的封面越清晰', 'theme', 0.7, '', '0-1'),
      num('封面边缘压色', '封面边缘渐变遮罩的不透明度，数值越大，边缘底色越浓', 'theme', 0.9, '', '0-1'),
      num('封面中部压色', '封面中部渐变遮罩的不透明度，数值越大，中部底色越浓', 'theme', 0.2, '', '0-1'),
      num('渲染精度', '越高越清晰，图片也越大、渲染与发送更慢，建议 100', 'scale', 100, '%', '50-200 %'),
      num('渲染等待时间', '截图前等待页面加载的时间，填 0 不等待', 'timer', 60, '秒', '0-300 秒'),
      sw('分页渲染', '先截出整图，再把长图按分页高度切开发送', 'layout', true),
      num('分页高度', '开启分页渲染后，每张切片最多保留多少像素高', 'size', 12000, 'px', '1000-50000 px'),
      choice('LivePhoto兼容系统', '按所选手机系统生成实况照片；仅发送视频时不用选', 'images', LIVE_PHOTO_SYSTEMS, 'OPPO'),
      choice('LivePhoto发送方式', '选择发送视频、实况照片或两者；素材不支持实况照片时发视频', 'send', ['视频 + Live Photo', '仅视频', '仅 Live Photo'], '视频 + Live Photo'),
      sw('放出API服务', '放出解析 API 与视频预览，不含网页配置面板', 'server', false, true),
      num('API服务端口', 'API 服务监听的端口，需「放出API服务」打开才生效', 'port', 4567, '', '1-65535', true),
      choice('扫码登录地址', '下一张 APP 登录二维码使用的地址；手机和服务器在同一网络时选局域网', 'globe', ['局域网', '外部地址'], '局域网')
    ]
  },
  {
    title: '抖音配置',
    note: '自动画质大小与上传配置里的「视频拦截阈值」同时生效，谁更严以谁为准。推送列表用「#设置抖音推送 + 抖音号」配置。',
    items: [
      sw('抖音解析开关', '抖音链接解析的单独开关，受总开关影响', 'link', true),
      choice('抖音扫码登录权限', LOGIN_PERMISSION_DESCRIPTION, 'shield', PERMISSIONS, '主人'),
      num('抖音评论数量', '评论图里放多少条评论，需在发送内容里勾选评论图', 'comment', 5, '条', '0-9999 条'),
      num('抖音楼中楼条数', '获取一条评论的楼中楼时，向抖音请求的回复条数', 'count', 5, '条', '0-100 条'),
      sw('抖音真实评论数量', '评论图显示作品的真实评论总数，关闭则显示解析到的条数', 'count', false),
      sw('抖音收集评论图片', '把评论区里的图片一并收进评论图', 'images', true),
      sw('抖音高清语音', '图集 BGM 用高清语音发送，iOS 与 PC 端无法播放', 'audio', true),
      sw('抖音自动分辨率', '按画质偏好挑视频源；关闭则用单档地址，最高只有 1080p', 'quality', true),
      choice('抖音Live图合并模式', '图集中连续的实况图片生成视频时，合成一段或分别发送', 'video', ['连续合并', '独立发送'], '连续合并'),
      choice('抖音画质偏好', '目标档装不下时先降档，需「抖音自动分辨率」打开', 'quality', QUALITY_OPTIONS, '4K'),
      num('抖音自动画质大小', '画质偏好为「自动」时的体积上限，填 0 不设限', 'size', 50, 'MB', '0-9999 MB'),
      sw('抖音文本模式', '开启后直接输出文本，关闭则渲染成图片', 'text', false),
      choice('抖音视频信息形式', '发送作品信息时，用文本还是图片展示', 'info', ['文本', '图片'], '图片'),
      sw('抖音烧录弹幕', '解析视频时自动把弹幕压进画面；关闭后仍可用 #弹幕解析', 'video', false),
      choice('抖音弹幕显示区域', '烧录时，弹幕可占画面高度的比例', 'layout', DANMAKU_AREAS, '50%'),
      choice('抖音弹幕字号', '烧录到视频里的弹幕文字大小', 'text', DANMAKU_FONT_SIZES, '中'),
      num('抖音弹幕不透明度', '烧录时弹幕文字的不透明度，数值越大越清楚', 'theme', 70, '%', '0-100 %'),
      choice('抖音弹幕竖屏适配', '标准：只将宽高比至少为 1.7 的横屏视频转为竖屏；强制：所有视频都转为竖屏', 'layout', ['关闭', '标准', '强制'], '关闭'),
      choice('抖音弹幕视频编码', '选择烧录弹幕后的视频编码格式', 'compress', ['H.264', 'H.265', 'AV1'], 'H.265'),
      sw('抖音推送', '定时检查订阅账号的新作品并推送到群', 'bell', true),
      choice('抖音推送设置权限', PUSH_PERMISSION_DESCRIPTION, 'shield', PERMISSIONS, '主人'),
      sw('抖音推送解析', '推送图之外一并发送新作品的视频', 'video', false),
      sw('抖音推送日志', '打印定时推送任务的日志', 'log', true),
      choice('抖音推送二维码类型', '作品推送和预览的二维码指向抖音网页，或在有视频直链时指向下载地址', 'link', ['抖音网页', '视频下载直链'], '抖音网页'),
      choice('抖音推送画质', '推送单独的画质偏好，需「抖音推送解析」打开', 'quality', QUALITY_OPTIONS, '4K'),
      num('抖音推送大小', '推送画质为「自动」时的体积上限', 'size', 50, 'MB', '0-9999 MB')
    ]
  },
  {
    title: '哔哩哔哩',
    note: '720P60 起需要登录，1080P+ 起需要大会员。自动画质大小与「视频拦截阈值」谁更严以谁为准。推送列表用「#设置B站推送 + 用户UID」配置。',
    items: [
      sw('B站解析开关', 'B站链接解析的单独开关，受总开关影响', 'link', true),
      choice('B站扫码登录权限', '下次扫码登录或续期时生效；管理员按 Bot 主人判断，群管理员按群内身份判断', 'shield', PERMISSIONS, '主人'),
      num('B站评论数量', '评论图里放多少条评论，需在发送内容里勾选评论图', 'comment', 5, '条', '0-9999 条'),
      sw('B站真实评论数量', '评论图显示作品的真实评论总数，关闭则显示解析到的条数', 'count', false),
      sw('B站收集评论图片', '把评论区里的图片一并收进评论图', 'images', true),
      sw('B站内容优先', '优先保证视频能上传成功，可能会降低分辨率', 'shield', false),
      choice('B站画质偏好', '固定档位或按体积自动挑选；高档位要登录或大会员', 'quality', BILIBILI_QUALITY_OPTIONS, '自动根据大小选择'),
      num('B站自动画质大小', '画质偏好为「自动」时的体积上限，填 0 不设限', 'size', 50, 'MB', '0-9999 MB'),
      choice('B站视频信息形式', '视频简介以文本还是图片的形式返回', 'info', ['文本', '图片'], '图片'),
      choice('B站图文动态布局', '图文动态里有多张图时的排版方式', 'layout', ['自动', '纵向', '瀑布流', '网格'], '自动'),
      sw('B站烧录弹幕', '解析视频时自动把弹幕压进画面；关闭后仍可用 #弹幕解析', 'video', false),
      choice('B站弹幕显示区域', '烧录时，弹幕可占画面高度的比例', 'layout', DANMAKU_AREAS, '50%'),
      choice('B站弹幕字号', '烧录到视频里的弹幕文字大小', 'text', DANMAKU_FONT_SIZES, '中'),
      num('B站弹幕不透明度', '烧录时弹幕文字的不透明度，数值越大越清楚', 'theme', 70, '%', '0-100 %'),
      sw('B站推送', '定时检查订阅 UP 主的新动态并推送到群', 'bell', true),
      choice('B站推送设置权限', PUSH_PERMISSION_DESCRIPTION, 'shield', PERMISSIONS, '主人'),
      sw('B站推送解析', '新动态是视频时，与推送图一同发送视频', 'video', false),
      sw('B站推送日志', '打印定时推送任务的日志', 'log', true),
      choice('B站推送画质', '推送单独的画质偏好，需「B站推送解析」打开', 'quality', BILIBILI_QUALITY_OPTIONS, '自动根据大小选择'),
      num('B站推送大小', '推送画质为「自动」时的体积上限', 'size', 50, 'MB', '0-9999 MB')
    ]
  },
  {
    title: '快手配置',
    items: [
      sw('快手解析开关', '快手链接解析的单独开关，受总开关影响', 'link', true),
      choice('快手扫码登录权限', LOGIN_PERMISSION_DESCRIPTION, 'shield', PERMISSIONS, '主人'),
      sw('快手解析提示', '开始解析前先发一句「检测到快手链接，开始解析」', 'tip', true),
      sw('快手评论解析', '解析时附上评论图', 'comment', true),
      num('快手评论数量', '评论图里放多少条评论，需「快手评论解析」打开', 'count', 5, '条', '0-30 条')
    ]
  },
  {
    title: '小红书配置',
    items: [
      sw('小红书解析开关', '小红书链接解析的单独开关，受总开关影响', 'link', true),
      choice('小红书扫码登录权限', LOGIN_PERMISSION_DESCRIPTION, 'shield', PERMISSIONS, '主人'),
      num('小红书评论数量', '评论图里放多少条评论，填 0 不发评论图', 'comment', 10, '条', '0-9999 条'),
      num('小红书楼中楼条数', '每条评论下最多显示几条回复，≤2 不多发请求，需小红书 ck', 'count', 2, '条', '0-50 条'),
      choice('小红书画质偏好', '固定档位，或按「小红书自动画质大小」自动挑选', 'quality', QUALITY_OPTIONS, ''),
      num('小红书自动画质大小', '画质偏好为「自动」时的体积上限', 'size', 50, 'MB', '0-9999 MB')
    ]
  },
  {
    title: '上传配置',
    note: '视频超过 1.5GB 才必须打开「使用文件上传」；开启后按「群文件上传阈值」分流，默认 1536MB。视频上传拦截仍独立生效。「触发压缩阈值」兼作压缩目标体积，不要跟着调大。',
    items: [
      sw('发送视频base64', '转成 base64 再发，适合云崽与机器人不在同一网络时', 'binary', false),
      choice('视频发送方式', '本地视频按文件、Base64 还是 URL 发出去', 'send', VIDEO_SEND_OPTIONS, '文件'),
      choice('图片发送方式', '网络图片按 URL、文件还是 Base64 发出去', 'image-send', ['URL', '文件', 'Base64'], 'URL'),
      sw('视频上传拦截', '按视频体积判断要不要上传，阈值见「视频拦截阈值」', 'filter', true),
      num('视频拦截阈值', '视频超过这个体积就放弃上传，需「视频上传拦截」打开', 'size', 1536, 'MB', '5-114514 MB'),
      sw('压缩视频', '上传前先压缩视频，适合大文件', 'compress', false),
      num('触发压缩阈值', '超过这个体积才压缩，同时也是压缩的目标体积', 'gauge', 100, 'MB', '5-114514 MB'),
      num('压缩后的值', '目前只用于提示文案，真正决定码率的是触发压缩阈值', 'size', 50, 'MB', '5-114514 MB'),
      sw('使用文件上传', '用文件通道发视频；超过 1.5GB 才必须打开', 'folder', false),
      num('群文件上传阈值', '开启文件上传后，超过此值改走文件通道，默认1536MB', 'size', 1536, 'MB', '5-114514 MB'),
      sw('下载限速', '限制后续下载的速度；正在传输的文件不会中途改速', 'gauge', false),
      num('下载速度限制', '开启下载限速后的起始速度；若低于「最低下载速度」，按最低值起步', 'gauge', 10, 'MB/s', '1-1024 MB/s'),
      sw('断流自动降速', '开启下载限速后，遇到连接重置时降低重试速度', 'gauge', true),
      num('最低下载速度', '断流后自动降速重试时使用的速度下限', 'gauge', 1, 'MB/s', '1-1024 MB/s')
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

/** `groups()` 挑的代表性条目，按名字从全量清单里取，免得同一行抄两份、一份过期 */
const SAMPLE_ROWS = new Set([
  '视频解析工具总开关', '默认解析', '自定义优先级', '解析提示', '解析并发数', '渲染主题', '渲染精度', '放出API服务', 'API服务端口',
  '抖音解析开关', '抖音评论数量', '抖音画质偏好', '抖音推送',
  'B站解析开关', 'B站画质偏好', 'B站视频信息形式',
  '快手解析开关', '快手评论数量',
  '视频发送方式', '视频上传拦截', '视频拦截阈值', '使用文件上传',
  '请求超时时间', '代理开关'
])

/**
 * 代表性清单：从全量清单按名字挑行、去掉挑空的组。
 *
 * 渲染主题单独换成「根据时间自动切换」，与全量清单的默认值错开，两张图各露一种右侧当前项。
 *
 * @returns 代表性分组
 * @throws 名单里有全量清单查不到的名字（改名或删项后没跟着改名单）
 */
const groups = (sampleRows = SAMPLE_ROWS): Group[] => {
  const picked = fullCatalog()
    .map(group => ({
      ...group,
      items: group.items
        .filter(row => sampleRows.has(row.name))
        .map(row => row.name === '渲染主题' ? choice(row.name, row.description, row.icon, THEME_OPTIONS, '根据时间自动切换') : row)
    }))
    .filter(group => group.items.length > 0)
  const found = new Set(picked.flatMap(group => group.items.map(row => row.name)))
  const missing = [...sampleRows].filter(name => !found.has(name))
  if (missing.length > 0) throw new Error(`settings mock 的代表性条目在全量清单里找不到：${missing.join('、')}`)
  return picked
}

/** 把某一行替换掉；`changed` 由调用方决定要不要带，`source` 缺省取代表性清单 */
const patch = (name: string, next: (row: Row) => Row, source: () => Group[] = groups): Group[] =>
  source().map(group => ({ ...group, items: group.items.map(row => row.name === name ? next(row) : row) }))

/** 只看总览：开关有开有关、带重启角标、快手组没有 note */
export const otherSettingsOverview: SettingsData = {
  total: TOTAL,
  groups: groups()
}

/** 刚打开 API 服务：开关行高亮，页头补一句要重启 */
export const otherSettingsChangedSwitch: SettingsData = {
  total: TOTAL,
  changed: { name: '放出API服务', display: '开启', needsRestart: true },
  groups: patch('放出API服务', row => ({ ...row, on: true, command: '#kkk设置放出API服务 关闭', changed: true }))
}

/** 刚关掉抖音推送：高亮底色上的关态开关，页头不提重启 */
export const otherSettingsChangedSwitchOff: SettingsData = {
  total: TOTAL,
  changed: { name: '抖音推送', display: '关闭', needsRestart: false },
  groups: patch('抖音推送', row => ({ ...row, on: false, command: '#kkk设置抖音推送 开启', changed: true }))
}

/** 刚改了一个数值项，不需要重启 */
export const otherSettingsChangedNumber: SettingsData = {
  total: TOTAL,
  changed: { name: '渲染精度', display: '120%', needsRestart: false },
  groups: patch('渲染精度', row => ({ ...row, value: '120%', command: '#kkk设置渲染精度 120', changed: true }))
}

/** 刚改了 11 档的 B站 画质：右侧只印当前项，全部候选折行排在说明下面；页头是最长的那一档字号 */
export const otherSettingsChangedChoice: SettingsData = {
  total: TOTAL,
  changed: { name: 'B站画质偏好', display: '1080P60 高帧率', needsRestart: false },
  groups: patch('B站画质偏好', row => ({
    ...choice(row.name, row.description, row.icon, BILIBILI_QUALITY_OPTIONS, '1080P60 高帧率'),
    changed: true
  }))
}

/**
 * 手改 yaml 填了候选表外的值：≤3 候选（视频发送方式）的告警在分段胶囊下面，
 * >3 候选（渲染主题）的告警顶替右侧当前项；顺带一条没配的数值项印「未设置」。
 */
export const otherSettingsUnknownValue: SettingsData = {
  total: TOTAL,
  groups: groups().map(group => ({
    ...group,
    items: group.items.map(row => {
      if (row.name === '渲染主题') return { ...choice('渲染主题', row.description, 'theme', THEME_OPTIONS, ''), unknownValue: '9' }
      if (row.name === '视频发送方式') return { ...choice('视频发送方式', row.description, 'send', VIDEO_SEND_OPTIONS, ''), unknownValue: 'ftp' }
      if (row.name === '请求超时时间') return num('请求超时时间', row.description, 'timer', undefined, 'ms', '5000-9999999 ms')
      return row
    })
  }))
}

/** 清单全量、默认配置值：最长画布；小红书画质偏好没选中也没 unknownValue，右侧印「未设置」 */
export const otherSettingsFullCatalog: SettingsData = {
  total: TOTAL,
  groups: fullCatalog()
}

/** 全量目录上改视频拦截阈值：项名 + 值 12 字走 72px 页头，不需要重启 */
export const otherSettingsChangedDeep: SettingsData = {
  total: TOTAL,
  changed: { name: '视频拦截阈值', display: '2048MB', needsRestart: false },
  groups: patch('视频拦截阈值', row => ({ ...row, value: '2048MB', command: '#kkk设置视频拦截阈值 2048', changed: true }), fullCatalog)
}

export const otherSettingsChangedCache: SettingsData = {
  total: TOTAL,
  changed: { name: '缓存容量上限', display: '10240MB', needsRestart: false },
  groups: patch('缓存容量上限', row => ({ ...row, value: '10240MB', command: '#kkk设置缓存容量上限 10240', changed: true }), fullCatalog)
}

export const otherSettingsChangedLivePhoto: SettingsData = {
  total: TOTAL,
  changed: { name: 'LivePhoto兼容系统', display: 'Huawei / Honor', needsRestart: false },
  groups: patch('LivePhoto兼容系统', row => ({
    ...choice(row.name, row.description, row.icon, LIVE_PHOTO_SYSTEMS, 'Huawei / Honor'),
    changed: true
  }), () => groups(new Set(['LivePhoto兼容系统', 'LivePhoto发送方式'])))
}

export const otherSettingsChangedDanmakuArea: SettingsData = {
  total: TOTAL,
  changed: { name: 'B站弹幕显示区域', display: '25%', needsRestart: false },
  groups: patch('B站弹幕显示区域', row => ({
    ...choice(row.name, row.description, row.icon, DANMAKU_AREAS, '25%'),
    changed: true
  }), () => groups(new Set(['B站烧录弹幕', 'B站弹幕显示区域', 'B站弹幕字号', 'B站弹幕不透明度'])))
}

export const otherSettingsChangedDecimal: SettingsData = {
  total: TOTAL,
  changed: { name: '封面氛围强度', display: '0.37', needsRestart: false },
  groups: patch('封面氛围强度', row => ({
    ...num(row.name, row.description, row.icon, 0.37, '', '0-1'),
    changed: true
  }), () => groups(new Set(['封面氛围强度', '封面边缘压色', '封面中部压色'])))
}

export const otherSettingsChangedPermission: SettingsData = {
  total: TOTAL,
  changed: { name: '抖音推送设置权限', display: '群管理员', needsRestart: false },
  groups: patch('抖音推送设置权限', row => ({
    ...choice(row.name, row.description, row.icon, PERMISSIONS, '群管理员'),
    changed: true
  }), () => groups(new Set(['抖音扫码登录权限', '抖音推送设置权限'])))
}

const forwardAuthorGroups = (row: Row): Group[] =>
  patch(row.name, () => row, () => groups(new Set(['发送合并转发消息', row.name])))

export const otherSettingsForwardAuthorTrigger: SettingsData = {
  total: TOTAL,
  groups: forwardAuthorGroups(forwardAuthorRow('触发命令者'))
}

export const otherSettingsForwardAuthorCustom: SettingsData = {
  total: TOTAL,
  changed: { name: '转发节点署名', display: '自定义', needsRestart: false },
  groups: forwardAuthorGroups({ ...forwardAuthorRow('自定义'), changed: true })
}

export const otherSettingsForwardAuthorInvalidCustom: SettingsData = {
  total: TOTAL,
  groups: forwardAuthorGroups(forwardAuthorRow('自定义', true))
}
