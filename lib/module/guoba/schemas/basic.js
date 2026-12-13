/**
 * 「基础配置」分组：四个平台的 Cookie，以及 app 的全局开关、渲染与媒体、API 服务。
 *
 * cookies 和 app 是两个 yaml，但在面板上共用同一个 SOFT_GROUP_BEGIN 分组，所以放在
 * 同一个文件里——本目录按面板分组切分，不按 yaml 文件名切分。
 */
import { divider, group, input, num, option, password, radio, select, slider, sw } from '../helpers.js';
const forwardAuthorMode = radio('app.forwardAuthorMode', '转发节点署名', [
    option('触发命令者', 'trigger'),
    option('自定义', 'custom'),
    option('Q群管家（默认）', 'manager')
], '账号和昵称仅自定义时生效');
export const basic = [
    group('基础配置'),
    divider('Cookie 配置'),
    password('cookies.douyin', '抖音 Cookie', '登录 https://www.douyin.com/ 获取请求头中的 Cookie，或使用 #kkk设置抖音ck 查看教程'),
    password('cookies.bilibili', 'B站 Cookie', '不设置时视频画质通常受限，登录 https://www.bilibili.com/ 获取请求头中的 Cookie'),
    password('cookies.kuaishou', '快手 Cookie', '登录 https://www.kuaishou.com/new-reco 获取请求头中的 Cookie'),
    password('cookies.xiaohongshu', '小红书 Cookie', '登录 https://www.xiaohongshu.com/ 获取请求头中的 Cookie'),
    divider('全局开关'),
    sw('app.videotool', '总开关', '视频解析工具总开关，关闭后可使用 解析/kkk解析/弹幕解析 + 视频分享链接代替'),
    sw('app.videoTool', '总开关（新版键）', '兼容 Karin 新配置名，建议与总开关保持一致'),
    sw('app.defaulttool', '默认解析', '识别最高优先级'),
    num('app.priority', '解析优先级', 0, 114514, '', '默认解析关闭后生效'),
    sw('app.parseTip', '解析提示', '发送“检测到链接，开始解析”提示'),
    num('app.parseConcurrency', '解析并发数', 1, 16, '路', '控制同时解析任务数，建议保持默认 2 路'),
    sw('app.EmojiReply', '表情回应', '适配器或平台不支持时可关闭'),
    sw('app.removeCache', '删除视频缓存', '自动删除下载到本地的视频缓存。保存目录云崽下的temp/kkkkkk-10086/kkkdownload，若要关闭请随时留意硬盘容量'),
    sw('app.updateCheck', '自动检查更新', '每 6 小时检查一次插件更新，发现新版本时私聊主人推送更新日志。同一个版本只提醒一次'),
    select('app.UpdateNotifyChannels', '额外提醒的渠道', [
        option('正式版（master）', 'stable'),
        option('预览版（preview）', 'rc'),
        option('测试版（dev 源码，需自行构建）', 'beta')
    ], '当前安装的分支总会检查（本地版没有对应渠道，只查这里选的），这里选的是另外还要提醒的渠道。留空只提醒当前分支；需「自动检查更新」开启', true),
    sw('app.sendforwardmsg', '发送合并转发消息', '发送合并转发消息，可能多用于抖音解析'),
    { ...forwardAuthorMode, componentProps: { ...forwardAuthorMode.componentProps, optionType: 'button' } },
    input('app.forwardAuthorAccount', '账号'),
    input('app.forwardAuthorNickname', '昵称'),
    select('app.errorLogSendTo', '错误日志接收者', [
        option('主人', 'master'),
        option('全部主人', 'allMasters'),
        option('触发者', 'trigger')
    ], '遇到错误时谁会收到错误日志？可选值：master、allMasters、trigger', true),
    divider('缓存策略'),
    num('app.cache.orphanHours', '缓存孤儿时限', 1, 720, '小时', '异常退出后受管遗留的保留时长，不解除活租约保护。当前仅保存配置，尚未接入生产清扫；接入后由新进程或模块换代创建的新实例读取，保存不改变当前实例及旧任务'),
    num('app.cache.legacyHours', '缓存历史时限', 1, 2160, '小时', '保留的兼容字段；未知目录和手工历史样本不清理'),
    num('app.cache.mediaMinutes', '媒体保留时长', 1, 1440, '分钟', '最后一个消费者结束后的正常保留时长；容量限制仍适用'),
    num('app.cache.maxFiles', '缓存文件上限', 10, 100000, '个', '普通受管缓存的文件数上限；活对象和年轻对象仍受保护'),
    num('app.cache.maxSizeMB', '缓存容量上限', 16, 10240, 'MB', '普通受管缓存的容量上限，按 1024² 字节换算 MB'),
    num('app.cache.sweepMinutes', '缓存清扫间隔', 1, 1440, '分钟', '维护清扫间隔；调度尚未接入，当前不会启动任务'),
    num('app.cache.debugHours', '调试保留时长', 1, 168, '小时', '调试快照的正常保留时长；容量限制仍适用'),
    num('app.cache.debugMaxFiles', '调试文件上限', 1, 1000, '个', '调试快照的文件数上限，与普通缓存分别计算'),
    num('app.cache.debugMaxSizeMB', '调试容量上限', 1, 1024, 'MB', '调试快照的容量上限，与普通缓存分别计算'),
    divider('渲染与媒体'),
    radio('app.Theme', '主题配置', [
        option('根据时间自动切换', 0),
        option('浅色', 1),
        option('深色', 2),
        option('智能场景（根据封面）', 3)
    ], '评论图、推送图主题配置'),
    slider('app.ambientCover.coverOpacity', '封面氛围强度', 0, 1, 0.01, '模糊封面层不透明度'),
    slider('app.ambientCover.overlayEdgeOpacity', '封面边缘压色', 0, 1, 0.01, '主题色压色罩两端不透明度'),
    slider('app.ambientCover.overlayMiddleOpacity', '封面中部压色', 0, 1, 0.01, '主题色压色罩中间带不透明度'),
    num('app.renderScale', '渲染精度', 50, 200, '%', '可选值50~200，建议100。设置高精度会提高图片的精细度，但因图片较大可能会影响渲染与发送速度'),
    num('app.RenderWaitTime', '渲染等待时间', 0, 300, '秒', '传递 0 可禁用等待'),
    sw('app.multiPageRender', '分页渲染', '将模板渲染成多页图片以降低渲染器压力'),
    num('app.multiPageHeight', '分页高度', 1000, 50000, 'px', '分页渲染时，每页的高度，需「分页渲染」打开才生效'),
    radio('app.livePhotoSystem', 'Live Photo 兼容系统', [
        option('Google', 'google'),
        option('Xiaomi', 'xiaomi'),
        option('OPPO', 'oppo'),
        option('Huawei / Honor', 'huawei_honor')
    ], 'Live Photo 兼容系统，可选值：google、xiaomi、oppo、huawei_honor。需「Live Photo 发送方式」不是「仅视频」才生效'),
    radio('app.livePhotoMode', 'Live Photo 发送方式', [
        option('视频 + Live Photo', 'video_and_livephoto'),
        option('仅视频', 'video_only'),
        option('仅 Live Photo', 'livephoto_only')
    ], 'Live Photo 发送方式，可选值：video_and_livephoto、video_only、livephoto_only'),
    divider('API 服务（非配置面板）'),
    sw('app.APIServer', 'API 服务开关', '仅放出解析 API 与视频预览，不再提供 Web 配置面板。改完要重启 Bot 才生效'),
    num('app.APIServerPort', 'API 服务端口', 1, 65535, '', 'API服务端口，需「API 服务开关」打开才生效。改完要重启 Bot 才生效'),
    sw('app.APIServerMount', '挂载到框架 HTTP 服务', 'Yunzai 版当前保留配置，独立 API 服务仍使用端口启动'),
    // 用 input 而不是 password()：那个构造器写死了「建议配置」的占位文案，而这个键留空是正常状态（会自动生成）
    input('app.APIServerAuthKey', 'API 服务密钥', '调用 /api 与 /amagi/api 时要在请求头带上 Authorization: Bearer <密钥>。留空时启动会自动生成并写回 app.yaml；改这里会让已经发出去的密钥立即失效，需重新用 #kkk登录 取二维码', 'InputPassword'),
    divider('扫码登录'),
    radio('app.qrLoginAddrType', '扫码登录地址', [
        option('局域网', 'lan'),
        option('外部地址', 'external')
    ], '生成 APP 登录二维码时使用的服务器地址，可选值：lan、external。手机与服务器在同一网络选「局域网」'),
    input('app.qrLoginExternalAddr', '扫码登录外部地址', '公网 IP 或域名，如 123.45.67.89 或 example.com。修改此配置项需要先将「扫码登录地址」改为「外部地址」；留空时尝试自动获取公网 IP，取不到则回退局域网地址')
];
