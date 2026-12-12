/**
 * `#kkk设置` 的可设置项清单。
 *
 * 清单只登记「哪个字段放出来、叫什么名字」，控件类型、取值范围、单位与候选项一律从
 * 锅巴 schema 现取（`src/module/guoba/schemas/`），免得手写的映射表和 yaml 各走各的。
 *
 * 另外三件事值得记一笔：
 * - 新旧同义键写入时一并落盘，表与理由在 `utils/config/app-config.ts` 的 `CONFIG_MIRRORS`。
 * - 密钥类（cookies、`app.APIServerAuthKey`）、数组、cron、推送列表一律不收：
 *   聊天窗口里设不了，也不该在图上印出来。
 * - 「改完要重启」只认清单条目上显式写的 `restart`，不从锅巴说明的措辞里猜：
 *   措辞一改（「重启生效」写成「需重载 Bot」），重启角标就会静默消失。
 */
import * as sections from '@/module/guoba/schemas/index'
import { getMirrorKeys } from '@/module/utils/config/app-config'
import { isRecord } from '@/module/utils/primitives/record'

import type { ConfigName } from '@/types/config'
import type { GuobaSchema, GuobaSchemaOption } from '@/types/guoba'

/** 控件类型：开关、带单位与范围的数值、固定选项单选 */
export type SettingKind = 'switch' | 'number' | 'choice'

/**
 * 总览图行首的图标键。模板侧（`other/settings`）把它映射成具体图标，
 * 这边只给语义，不认识图标库的名字。
 */
export type SettingIcon = 'power' | 'zap' | 'order' | 'tip' | 'parallel' | 'emoji' | 'trash' | 'update' | 'forward' | 'theme' | 'scale' | 'timer' | 'server' | 'port' | 'link' | 'comment' | 'count' | 'images' | 'audio' | 'quality' | 'size' | 'text' | 'bell' | 'video' | 'log' | 'shield' | 'info' | 'layout' | 'binary' | 'send' | 'image-send' | 'filter' | 'compress' | 'gauge' | 'folder' | 'globe'

/** 清单里的一条登记：字段路径与命令里用的名字 */
interface SettingEntry {
  /** 锅巴 schema 的 field，形如 `douyin.push.switch` */
  field: string
  /** 命令与总览图上用的名字 */
  name: string
  /** 总览图上的一句说明，从锅巴说明 / yaml 注释里压出来，两行以内 */
  description: string
  /** 行首图标 */
  icon: SettingIcon
  valueFormat?: 'decimal' | 'permission'
  /** 旧命令名；只参与匹配，不出现在图上 */
  aliases?: string[]
  /** 改完要重启 Bot 才生效：只在启动时用一次（只起一次的 API 服务） */
  restart?: true
}

const LOGIN_PERMISSION_DESCRIPTION = '下次扫码登录时生效；管理员按 Bot 主人判断，群管理员按群内身份判断'
const PUSH_PERMISSION_DESCRIPTION = '决定谁能设置推送，命令表重建后生效；管理员按 Bot 主人判断，群管理员按群内身份判断'

/**
 * 可设置项清单，顺序即总览图上的顺序（与锅巴面板的分组顺序一致）。
 *
 * 名字沿用旧命令，没有旧命令的才新取，这样老用户的习惯不用改。
 * `抖音推送` / `B站推送` 的名字跟着两处推送提示文案走（push.ts 里那两句
 * 「#kkk设置抖音推送开启」），旧的 `抖音推送开关` 退为别名。
 */
const SETTING_ENTRIES: readonly SettingEntry[] = [
  { field: 'app.videoTool', name: '视频解析工具总开关', description: '只关自动识别，#解析/#kkk解析/#弹幕解析 + 链接照旧按各平台开关解析', icon: 'power' },
  { field: 'app.defaulttool', name: '默认解析', description: '以最高优先级识别链接，抢在其它插件之前', icon: 'zap' },
  { field: 'app.priority', name: '自定义优先级', description: '「默认解析」关闭后才生效，数值越小越先响应', icon: 'order', aliases: ['优先级'] },
  { field: 'app.parseTip', name: '解析提示', description: '开始解析前先发一句「检测到链接，开始解析」', icon: 'tip' },
  { field: 'app.parseConcurrency', name: '解析并发数', description: '同时进行的解析任务数，建议保持默认 2 路', icon: 'parallel' },
  { field: 'app.EmojiReply', name: '表情回应', description: '给触发解析的消息贴表情，适配器或平台不支持时关掉', icon: 'emoji' },
  { field: 'app.removeCache', name: '缓存删除', description: '自动删除下载到本地的视频缓存；关掉要留意硬盘容量', icon: 'trash' },
  { field: 'app.cache.orphanHours', name: '缓存孤儿时限', description: '异常退出后受管遗留的保留时长，不解除活租约保护', icon: 'timer' },
  { field: 'app.cache.legacyHours', name: '缓存历史时限', description: '保留的兼容字段；未知目录和手工历史样本不清理', icon: 'timer' },
  { field: 'app.cache.mediaMinutes', name: '媒体保留时长', description: '最后一个消费者结束后的正常保留时长；容量限制仍适用', icon: 'timer' },
  { field: 'app.cache.maxFiles', name: '缓存文件上限', description: '普通受管缓存的文件数上限；活对象和年轻对象仍受保护', icon: 'count' },
  { field: 'app.cache.maxSizeMB', name: '缓存容量上限', description: '普通受管缓存的容量上限，按 1024² 字节换算 MB', icon: 'size' },
  { field: 'app.cache.sweepMinutes', name: '缓存清扫间隔', description: '维护清扫间隔；调度尚未接入，当前不会启动任务', icon: 'timer' },
  { field: 'app.cache.debugHours', name: '调试保留时长', description: '调试快照的正常保留时长；容量限制仍适用', icon: 'timer' },
  { field: 'app.cache.debugMaxFiles', name: '调试文件上限', description: '调试快照的文件数上限，与普通缓存分别计算', icon: 'count' },
  { field: 'app.cache.debugMaxSizeMB', name: '调试容量上限', description: '调试快照的容量上限，与普通缓存分别计算', icon: 'size' },
  { field: 'app.updateCheck', name: '自动检查更新', description: '每 6 小时检查一次，有新版本私聊主人推送更新日志', icon: 'update' },
  { field: 'app.sendforwardmsg', name: '发送合并转发消息', description: '解析结果用合并转发发送，多用于抖音', icon: 'forward' },
  { field: 'app.forwardAuthorMode', name: '转发节点署名', description: '自定义账号和昵称在锅巴或 YAML 中填写', icon: 'forward' },
  { field: 'app.Theme', name: '渲染主题', description: '评论图、推送图等渲染图片用的主题', icon: 'theme' },
  { field: 'app.ambientCover.coverOpacity', name: '封面氛围强度', description: '下次出图时，数值越大，背景中的封面越清晰', icon: 'theme', valueFormat: 'decimal' },
  { field: 'app.ambientCover.overlayEdgeOpacity', name: '封面边缘压色', description: '封面边缘渐变遮罩的不透明度，数值越大，边缘底色越浓', icon: 'theme', valueFormat: 'decimal' },
  { field: 'app.ambientCover.overlayMiddleOpacity', name: '封面中部压色', description: '封面中部渐变遮罩的不透明度，数值越大，中部底色越浓', icon: 'theme', valueFormat: 'decimal' },
  { field: 'app.renderScale', name: '渲染精度', description: '越高越清晰，图片也越大、渲染与发送更慢，建议 100', icon: 'scale' },
  { field: 'app.RenderWaitTime', name: '渲染等待时间', description: '截图前等待页面加载的时间，填 0 不等待', icon: 'timer' },
  { field: 'app.multiPageRender', name: '分页渲染', description: '先截出整图，再把长图按分页高度切开发送', icon: 'layout' },
  { field: 'app.multiPageHeight', name: '分页高度', description: '开启分页渲染后，每张切片最多保留多少像素高', icon: 'size' },
  { field: 'app.livePhotoSystem', name: 'LivePhoto兼容系统', description: '按所选手机系统生成实况照片；仅发送视频时不用选', icon: 'images' },
  { field: 'app.livePhotoMode', name: 'LivePhoto发送方式', description: '选择发送视频、实况照片或两者；素材不支持实况照片时发视频', icon: 'send' },
  { field: 'app.APIServer', name: '放出API服务', description: '放出解析 API 与视频预览，不含网页配置面板', icon: 'server', restart: true },
  { field: 'app.APIServerPort', name: 'API服务端口', description: 'API 服务监听的端口，需「放出API服务」打开才生效', icon: 'port', restart: true },
  { field: 'app.qrLoginAddrType', name: '扫码登录地址', description: '下一张 APP 登录二维码使用的地址；手机和服务器在同一网络时选局域网', icon: 'globe' },

  { field: 'douyin.switch', name: '抖音解析开关', description: '抖音链接解析的单独开关，受总开关影响', icon: 'link' },
  { field: 'douyin.loginPerm', name: '抖音扫码登录权限', description: LOGIN_PERMISSION_DESCRIPTION, icon: 'shield', valueFormat: 'permission' },
  { field: 'douyin.numcomment', name: '抖音评论数量', description: '评论图里放多少条评论，需在发送内容里勾选评论图', icon: 'comment' },
  { field: 'douyin.subCommentLimit', name: '抖音楼中楼条数', description: '获取一条评论的楼中楼时，向抖音请求的回复条数', icon: 'count' },
  { field: 'douyin.realCommentCount', name: '抖音真实评论数量', description: '评论图显示作品的真实评论总数，关闭则显示解析到的条数', icon: 'count' },
  { field: 'douyin.commentImageCollection', name: '抖音收集评论图片', description: '把评论区里的图片一并收进评论图', icon: 'images' },
  { field: 'douyin.sendHDrecord', name: '抖音高清语音', description: '图集 BGM 用高清语音发送，iOS 与 PC 端无法播放', icon: 'audio' },
  { field: 'douyin.autoResolution', name: '抖音自动分辨率', description: '按画质偏好挑视频源；关闭则用单档地址，最高只有 1080p', icon: 'quality' },
  { field: 'douyin.liveImageMergeMode', name: '抖音Live图合并模式', description: '图集中连续的实况图片生成视频时，合成一段或分别发送', icon: 'video' },
  { field: 'douyin.videoQuality', name: '抖音画质偏好', description: '目标档装不下时先降档，需「抖音自动分辨率」打开', icon: 'quality' },
  { field: 'douyin.maxAutoVideoSize', name: '抖音自动画质大小', description: '画质偏好为「自动」时的体积上限，填 0 不设限', icon: 'size' },
  { field: 'douyin.textMode', name: '抖音文本模式', description: '开启后直接输出文本，关闭则渲染成图片', icon: 'text' },
  { field: 'douyin.videoInfoMode', name: '抖音视频信息形式', description: '发送作品信息时，用文本还是图片展示', icon: 'info' },
  { field: 'douyin.burnDanmaku', name: '抖音烧录弹幕', description: '解析视频时自动把弹幕压进画面；关闭后仍可用 #弹幕解析', icon: 'video' },
  { field: 'douyin.danmakuArea', name: '抖音弹幕显示区域', description: '烧录时，弹幕可占画面高度的比例', icon: 'layout' },
  { field: 'douyin.danmakuFontSize', name: '抖音弹幕字号', description: '烧录到视频里的弹幕文字大小', icon: 'text' },
  { field: 'douyin.danmakuOpacity', name: '抖音弹幕不透明度', description: '烧录时弹幕文字的不透明度，数值越大越清楚', icon: 'theme' },
  { field: 'douyin.verticalMode', name: '抖音弹幕竖屏适配', description: '标准：只将宽高比至少为 1.7 的横屏视频转为竖屏；强制：所有视频都转为竖屏', icon: 'layout' },
  { field: 'douyin.videoCodec', name: '抖音弹幕视频编码', description: '选择烧录弹幕后的视频编码格式', icon: 'compress' },
  { field: 'douyin.push.switch', name: '抖音推送', description: '定时检查订阅账号的新作品并推送到群', icon: 'bell', aliases: ['抖音推送开关'] },
  { field: 'douyin.push.permission', name: '抖音推送设置权限', description: PUSH_PERMISSION_DESCRIPTION, icon: 'shield', valueFormat: 'permission' },
  { field: 'douyin.push.parsedynamic', name: '抖音推送解析', description: '推送图之外一并发送新作品的视频', icon: 'video' },
  { field: 'douyin.push.log', name: '抖音推送日志', description: '打印定时推送任务的日志', icon: 'log' },
  { field: 'douyin.push.shareType', name: '抖音推送二维码类型', description: '作品推送和预览的二维码指向抖音网页，或在有视频直链时指向下载地址', icon: 'link' },
  { field: 'douyin.push.pushVideoQuality', name: '抖音推送画质', description: '推送单独的画质偏好，需「抖音推送解析」打开', icon: 'quality' },
  { field: 'douyin.push.pushMaxAutoVideoSize', name: '抖音推送大小', description: '推送画质为「自动」时的体积上限', icon: 'size' },

  { field: 'bilibili.switch', name: 'B站解析开关', description: 'B站链接解析的单独开关，受总开关影响', icon: 'link' },
  { field: 'bilibili.loginPerm', name: 'B站扫码登录权限', description: '下次扫码登录或续期时生效；管理员按 Bot 主人判断，群管理员按群内身份判断', icon: 'shield', valueFormat: 'permission' },
  { field: 'bilibili.numcomment', name: 'B站评论数量', description: '评论图里放多少条评论，需在发送内容里勾选评论图', icon: 'comment' },
  { field: 'bilibili.realCommentCount', name: 'B站真实评论数量', description: '评论图显示作品的真实评论总数，关闭则显示解析到的条数', icon: 'count' },
  { field: 'bilibili.commentImageCollection', name: 'B站收集评论图片', description: '把评论区里的图片一并收进评论图', icon: 'images' },
  { field: 'bilibili.videopriority', name: 'B站内容优先', description: '优先保证视频能上传成功，可能会降低分辨率', icon: 'shield' },
  { field: 'bilibili.videoQuality', name: 'B站画质偏好', description: '固定档位或按体积自动挑选；高档位要登录或大会员', icon: 'quality' },
  { field: 'bilibili.maxAutoVideoSize', name: 'B站自动画质大小', description: '画质偏好为「自动」时的体积上限，填 0 不设限', icon: 'size' },
  { field: 'bilibili.videoInfoMode', name: 'B站视频信息形式', description: '视频简介以文本还是图片的形式返回', icon: 'info' },
  { field: 'bilibili.imageLayout', name: 'B站图文动态布局', description: '图文动态里有多张图时的排版方式', icon: 'layout' },
  { field: 'bilibili.burnDanmaku', name: 'B站烧录弹幕', description: '解析视频时自动把弹幕压进画面；关闭后仍可用 #弹幕解析', icon: 'video' },
  { field: 'bilibili.danmakuArea', name: 'B站弹幕显示区域', description: '烧录时，弹幕可占画面高度的比例', icon: 'layout' },
  { field: 'bilibili.danmakuFontSize', name: 'B站弹幕字号', description: '烧录到视频里的弹幕文字大小', icon: 'text' },
  { field: 'bilibili.danmakuOpacity', name: 'B站弹幕不透明度', description: '烧录时弹幕文字的不透明度，数值越大越清楚', icon: 'theme' },
  { field: 'bilibili.push.switch', name: 'B站推送', description: '定时检查订阅 UP 主的新动态并推送到群', icon: 'bell', aliases: ['B站推送开关'] },
  { field: 'bilibili.push.permission', name: 'B站推送设置权限', description: PUSH_PERMISSION_DESCRIPTION, icon: 'shield', valueFormat: 'permission' },
  { field: 'bilibili.push.parsedynamic', name: 'B站推送解析', description: '新动态是视频时，与推送图一同发送视频', icon: 'video' },
  { field: 'bilibili.push.log', name: 'B站推送日志', description: '打印定时推送任务的日志', icon: 'log' },
  { field: 'bilibili.push.pushVideoQuality', name: 'B站推送画质', description: '推送单独的画质偏好，需「B站推送解析」打开', icon: 'quality' },
  { field: 'bilibili.push.pushMaxAutoVideoSize', name: 'B站推送大小', description: '推送画质为「自动」时的体积上限', icon: 'size' },

  { field: 'kuaishou.switch', name: '快手解析开关', description: '快手链接解析的单独开关，受总开关影响', icon: 'link' },
  { field: 'kuaishou.loginPerm', name: '快手扫码登录权限', description: LOGIN_PERMISSION_DESCRIPTION, icon: 'shield', valueFormat: 'permission' },
  { field: 'kuaishou.kuaishoutip', name: '快手解析提示', description: '开始解析前先发一句「检测到快手链接，开始解析」', icon: 'tip' },
  { field: 'kuaishou.comment', name: '快手评论解析', description: '解析时附上评论图', icon: 'comment' },
  { field: 'kuaishou.numcomment', name: '快手评论数量', description: '评论图里放多少条评论，需「快手评论解析」打开', icon: 'count' },

  { field: 'xiaohongshu.switch', name: '小红书解析开关', description: '小红书链接解析的单独开关，受总开关影响', icon: 'link' },
  { field: 'xiaohongshu.loginPerm', name: '小红书扫码登录权限', description: LOGIN_PERMISSION_DESCRIPTION, icon: 'shield', valueFormat: 'permission' },
  { field: 'xiaohongshu.numcomment', name: '小红书评论数量', description: '评论图里放多少条评论，填 0 不发评论图', icon: 'comment' },
  { field: 'xiaohongshu.subCommentLimit', name: '小红书楼中楼条数', description: '每条评论下最多显示几条回复，≤2 不多发请求，需小红书 ck', icon: 'count' },
  { field: 'xiaohongshu.videoQuality', name: '小红书画质偏好', description: '固定档位，或按「小红书自动画质大小」自动挑选', icon: 'quality' },
  { field: 'xiaohongshu.maxAutoVideoSize', name: '小红书自动画质大小', description: '画质偏好为「自动」时的体积上限', icon: 'size' },

  { field: 'upload.sendbase64', name: '发送视频base64', description: '转成 base64 再发，适合云崽与机器人不在同一网络时', icon: 'binary' },
  { field: 'upload.videoSendMode', name: '视频发送方式', description: '本地视频按文件、Base64 还是 URL 发出去', icon: 'send' },
  { field: 'upload.imageSendMode', name: '图片发送方式', description: '网络图片按 URL、文件还是 Base64 发出去', icon: 'image-send' },
  { field: 'upload.usefilelimit', name: '视频上传拦截', description: '按视频体积判断要不要上传，阈值见「视频拦截阈值」', icon: 'filter' },
  { field: 'upload.filelimit', name: '视频拦截阈值', description: '视频超过这个体积就放弃上传，需「视频上传拦截」打开', icon: 'size' },
  { field: 'upload.compress', name: '压缩视频', description: '上传前先压缩视频，适合大文件', icon: 'compress' },
  { field: 'upload.compresstrigger', name: '触发压缩阈值', description: '超过这个体积才压缩，同时也是压缩的目标体积', icon: 'gauge' },
  { field: 'upload.compressvalue', name: '压缩后的值', description: '目前只用于提示文案，真正决定码率的是触发压缩阈值', icon: 'size' },
  { field: 'upload.usegroupfile', name: '使用文件上传', description: '用文件通道发视频；超过 1.5GB 才必须打开', icon: 'folder' },
  { field: 'upload.groupfilevalue', name: '群文件上传阈值', description: '开启文件上传后，超过此值改走文件通道，默认1536MB', icon: 'size' },
  { field: 'upload.downloadThrottle', name: '下载限速', description: '限制后续下载的速度；正在传输的文件不会中途改速', icon: 'gauge' },
  { field: 'upload.downloadMaxSpeed', name: '下载速度限制', description: '开启下载限速后的起始速度；若低于「最低下载速度」，按最低值起步', icon: 'gauge' },
  { field: 'upload.downloadAutoReduce', name: '断流自动降速', description: '开启下载限速后，遇到连接重置时降低重试速度', icon: 'gauge' },
  { field: 'upload.downloadMinSpeed', name: '最低下载速度', description: '断流后自动降速重试时使用的速度下限', icon: 'gauge' },

  { field: 'request.timeout', name: '请求超时时间', description: '请求平台接口的超时时间', icon: 'timer' },
  { field: 'request.proxy.switch', name: '代理开关', description: '请求经代理服务器发出', icon: 'globe' }
]

/** 总览图上的分组标题，键是 yaml 文件名；顺序由 {@link SETTING_ENTRIES} 决定 */
const GROUP_TITLES = {
  app: '基础配置',
  douyin: '抖音配置',
  bilibili: '哔哩哔哩',
  kuaishou: '快手配置',
  xiaohongshu: '小红书配置',
  upload: '上传配置',
  request: '请求配置'
} as const satisfies Partial<Record<ConfigName, string>>

/** 可设置项涉及的 yaml 文件：cookies、pushlist、amagi 一项都不放出来 */
export type SettingFile = keyof typeof GROUP_TITLES

/**
 * 总览图上夹在组卡之间的说明，只写实现或 yaml 注释里能对上的事实。
 *
 * 「哪几项要重启」不写在这里，由 {@link SETTING_GROUPS} 按 `needsRestart` 现算拼在后面，
 * 免得清单改了这里还挂着旧名单。
 */
const GROUP_NOTES: Partial<Record<SettingFile, string>> = {
  // 路由正则在 apps/tools.ts 加载期按开关过滤进 rule[]：关掉靠 supported-links.ts 的 isEnabled 实时拦下，打开要等 Config.watch 触发 scheduleConfigRebuild 重建 rule[]
  app: '总开关与各平台解析开关：关掉立即生效，打开后几秒内自动重建命令表。缓存策略当前仅保存配置，尚未接入生产清扫。接入后，重启或模块换代创建新实例时读取；保存不会改变当前实例及旧任务。',
  douyin: '自动画质大小与上传配置里的「视频拦截阈值」同时生效，谁更严以谁为准。推送列表用「#设置抖音推送 + 抖音号」配置。',
  bilibili: '720P60 起需要登录，1080P+ 起需要大会员。自动画质大小与「视频拦截阈值」谁更严以谁为准。推送列表用「#设置B站推送 + 用户UID」配置。',
  upload: '视频超过 1.5GB 才必须打开「使用文件上传」；开启后按「群文件上传阈值」分流，默认 1536MB。视频上传拦截仍独立生效。「触发压缩阈值」兼作压缩目标体积，不要跟着调大。',
  request: '代理的地址、端口与认证只能在锅巴面板或 request.yaml 里改。'
}

/** 一条已经和锅巴 schema 对齐的可设置项 */
export interface SettingItem {
  name: string
  valueFormat?: SettingEntry['valueFormat']
  /** 匹配用的全部名字（含别名），保留原大小写，比较时再统一小写 */
  matchNames: string[]
  kind: SettingKind
  /** 所属 yaml 文件 */
  file: SettingFile
  /** 文件内的点分路径，如 `push.switch` */
  key: string
  /** 同义键在文件内的点分路径 */
  mirrorKeys: string[]
  /** 数值项的下界 */
  min?: number
  /** 数值项的上界 */
  max?: number
  /** 数值项的单位，锅巴 schema 的 `addonAfter` */
  unit?: string
  /** 单选项的候选值 */
  options?: GuobaSchemaOption[]
  /** 改完要重启才生效，取自清单条目上显式写的 `restart` */
  needsRestart: boolean
  /** 总览图上的一句说明 */
  description: string
  /** 行首图标键 */
  icon: SettingIcon
}

/** 一个分组：一份 yaml 对应一组 */
export interface SettingGroup {
  file: SettingFile
  title: string
  items: SettingItem[]
  /** 夹在组卡之后的说明，没有可写的就不带 */
  note?: string
}

const schemaByField = ((): Map<string, GuobaSchema> => {
  const map = new Map<string, GuobaSchema>()
  for (const schema of Object.values(sections).flat()) {
    if (typeof schema.field === 'string') map.set(schema.field, schema)
  }
  return map
})()

const isSettingFile = (value: string): value is SettingFile => value in GROUP_TITLES

/**
 * 从锅巴 schema 的 `componentProps` 里取一个数字。
 *
 * 宿主把 `componentProps` 声明成 `object`，取值都得自己收窄。
 *
 * @param props 锅巴 schema 的 componentProps
 * @param key 要取的键
 * @returns 该键是有限数字时返回它，否则 undefined
 */
const numberProp = (props: unknown, key: string): number | undefined => {
  if (!isRecord(props)) return undefined
  const value = props[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 从锅巴 schema 的 `componentProps.options` 里取候选项。
 *
 * @param props 锅巴 schema 的 componentProps
 * @returns 形状合法的候选项数组，没有则 undefined
 */
const optionsProp = (props: unknown): GuobaSchemaOption[] | undefined => {
  if (!isRecord(props) || !Array.isArray(props.options)) return undefined
  const options = props.options.filter((option): option is GuobaSchemaOption =>
    isRecord(option) && typeof option.label === 'string' && (typeof option.value === 'string' || typeof option.value === 'number'))
  return options.length > 0 ? options : undefined
}

/**
 * 判断锅巴 schema 的控件类型。多选 `Select`（`componentProps.mode === 'multiple'`）
 * 不收：聊天窗口里一条命令只带一个值，设多选只能把别的值清掉。
 *
 * @param schema 锅巴表单项
 * @returns 对应的 {@link SettingKind}，不支持的控件返回 undefined
 */
const kindOf = (schema: GuobaSchema): SettingKind | undefined => {
  if (schema.component === 'Switch') return 'switch'
  if (schema.component === 'InputNumber' || schema.component === 'Slider') return 'number'
  if (schema.component === 'RadioGroup') return 'choice'
  if (schema.component === 'Select') {
    return isRecord(schema.componentProps) && schema.componentProps.mode === 'multiple' ? undefined : 'choice'
  }
  return undefined
}

/**
 * 把一条登记和它的锅巴 schema 合成一个可设置项。
 *
 * @param entry 清单里的登记
 * @returns 对齐后的可设置项；schema 不存在、控件类型不支持或字段路径不合法时返回 undefined
 */
const resolveItem = (entry: SettingEntry): SettingItem | undefined => {
  const schema = schemaByField.get(entry.field)
  if (!schema) return undefined
  const kind = kindOf(schema)
  if (!kind) return undefined

  const [file, ...parts] = entry.field.split('.')
  if (!file || !isSettingFile(file) || parts.length === 0) return undefined

  const unit = isRecord(schema.componentProps) && typeof schema.componentProps.addonAfter === 'string'
    ? schema.componentProps.addonAfter
    : ''

  return {
    name: entry.name,
    ...(entry.valueFormat ? { valueFormat: entry.valueFormat } : {}),
    matchNames: [entry.name, ...entry.aliases ?? []],
    kind,
    file,
    key: parts.join('.'),
    mirrorKeys: getMirrorKeys(entry.field),
    ...(kind === 'number' ? { min: numberProp(schema.componentProps, 'min'), max: numberProp(schema.componentProps, 'max') } : {}),
    ...(unit ? { unit } : {}),
    ...(kind === 'choice' ? { options: optionsProp(schema.componentProps) } : {}),
    needsRestart: entry.restart === true,
    description: entry.description,
    icon: entry.icon
  }
}

/**
 * 全部可设置项，按清单顺序。
 *
 * 对不上锅巴 schema 的登记静默跳过而不是抛错：这个模块在 app 求值时就会被引到，
 * 抛错等于整个 `#kkk设置` 连带 admin 的其它命令一起加载失败。脱节由
 * `tests/unit/kkk-settings.test.ts` 逐条钉住。
 */
export const SETTING_ITEMS: readonly SettingItem[] = SETTING_ENTRIES
  .map(resolveItem)
  .filter((item): item is SettingItem => item !== undefined)

/** 登记了却对不上锅巴 schema 的字段，给契约测试用 */
export const UNRESOLVED_SETTING_FIELDS: readonly string[] = SETTING_ENTRIES
  .filter(entry => resolveItem(entry) === undefined)
  .map(entry => entry.field)

/** 按 yaml 文件分组后的可设置项，组内与组间顺序都跟着清单 */
export const SETTING_GROUPS: readonly SettingGroup[] = (() => {
  const groups: SettingGroup[] = []
  for (const item of SETTING_ITEMS) {
    const last = groups.at(-1)
    if (last?.file === item.file) last.items.push(item)
    else groups.push({ file: item.file, title: GROUP_TITLES[item.file], items: [item] })
  }
  return groups.map(group => {
    const restart = group.items.filter(item => item.needsRestart).map(item => `「${item.name}」`)
    const note = [GROUP_NOTES[group.file], restart.length > 0 ? `${restart.join('')}改完要重启 Bot 才生效。` : undefined]
      .filter(part => part !== undefined)
      .join('')
    return note ? { ...group, note } : group
  })
})()

/**
 * 按名字（或别名）找可设置项，大小写不敏感。
 *
 * @param name 用户敲的项名
 * @returns 命中的可设置项，没有则 undefined
 */
export const findSettingItem = (name: string): SettingItem | undefined => {
  const needle = name.toLowerCase()
  return SETTING_ITEMS.find(item => item.matchNames.some(candidate => candidate.toLowerCase() === needle))
}
