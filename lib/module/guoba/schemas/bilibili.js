/**
 * 「哔哩哔哩」分组：B 站解析参数、B 站推送参数，以及 pushlist.bilibili 推送列表子表单。
 *
 * B 站画质和动态类型这两组候选项只有本文件用到，就近放在这里而不是 shared.ts。
 */
import { divider, group, input, num, option, radio, select, sw } from '../helpers.js';
import { danmakuSchemas, displayContentOptions, permissionOptions, pushFilterSchemas, pushTargetSchema, sendContentOptions } from '../shared.js';
/**
 * 生效前提拼在各项的 `bottomHelpMessage` 末尾。
 *
 * 面板上做不到真正的联动置灰：schema 以 JSON 送到浏览器，函数会整个消失，
 * 锅巴的 `getDisable` 也没有字符串分支，所以上游那套 disabledRules 在这里只能是文案。
 */
const PARSE_GATE = '，需「B站解析开关」打开才生效';
/** 评论相关项还要「发送内容」里勾上「评论图」 */
const COMMENT_GATE = '，需「B站解析开关」打开、且「发送内容」里勾选「评论图」才生效';
const PUSH_GATE = '，需「B站推送」打开才生效';
const bilibiliQualityOptions = [
    option('自动根据大小选择', 0),
    option('240P 极速', 6),
    option('360P 流畅', 16),
    option('480P 清晰', 32),
    option('720P 高清', 64),
    option('720P60 高帧率', 74),
    option('1080P 高清', 80),
    option('1080P+ 高码率', 112),
    option('1080P60 高帧率', 116),
    option('4K 超清', 120),
    option('8K 超高清', 127)
];
const bilibiliDynamicTypeOptions = [
    option('视频动态', 'DYNAMIC_TYPE_AV'),
    option('图文动态', 'DYNAMIC_TYPE_DRAW'),
    option('文章动态', 'DYNAMIC_TYPE_ARTICLE')
];
/**
 * 直播画质编号，和上面那张稿件画质表**不是**同一套编号。
 *
 * 单独列一张是因为两边的数字含义完全不重叠（稿件的 80 是 1080P，直播这边 80 是流畅），
 * 复用 `bilibiliQualityOptions` 会让面板给出一批直播接口不认的档位。
 * 也刻意不带「自动根据大小选择」那一项：录制前拿不到时长与体积，没有可比的东西。
 */
const bilibiliLiveQnOptions = [
    option('杜比', 30000),
    option('4K', 20000),
    option('原画', 10000),
    option('蓝光', 400),
    option('超清', 250),
    option('高清', 150),
    option('流畅', 80)
];
const bilibiliPushListSchema = {
    field: 'pushlist.bilibili',
    label: 'B站推送列表',
    bottomHelpMessage: '配置 B 站 UP 主新动态推送',
    component: 'GSubForm',
    componentProps: {
        multiple: true,
        schemas: [
            sw('switch', '是否启用', '是否启用该推送'),
            num('host_mid', '用户 UID', 1, Number.MAX_SAFE_INTEGER, '', '比如原神的：\n401742377'),
            pushTargetSchema,
            input('remark', '备注', '可不填，推送过程中会自动获取'),
            select('pushTypes', '推送类型', [
                option('视频', 'video'),
                option('图文', 'draw'),
                option('纯文', 'word'),
                option('直播', 'live'),
                option('转发', 'forward'),
                option('专栏', 'article')
            ], '推送类型，可选：video、draw、word、live、forward、article', true),
            ...pushFilterSchemas
        ]
    }
};
export const bilibili = [
    group('哔哩哔哩'),
    divider('B站解析'),
    sw('bilibili.bilibilitool', 'B站解析开关（旧版键）', '受总开关影响'),
    sw('bilibili.switch', 'B站解析开关', '受总开关影响'),
    select('bilibili.bilibiliTip', 'B站解析选项（旧版键）', [
        option('提示信息', 'tip'),
        option('简介', 'info'),
        option('评论图', 'comment'),
        option('视频', 'video'),
        option('动态', 'dynamic'),
        option('直播', 'live')
    ], 'B站解析可选列表。面板上选的是中文、落盘存的是英文值（tip / info / comment / video / dynamic / live），旧配置里的中文值读取时自动归一化；已被「发送内容」取代，保留以兼容旧配置，可多选', true),
    select('bilibili.sendContent', '发送内容', sendContentOptions.filter(item => item.value !== 'image'), `解析时发送的内容，可选值：info、comment、video、live${PARSE_GATE}`, true),
    sw('bilibili.liveStreamForward', '直播地址清单转发消息', `直播解析时在直播间信息卡之外另发一条合并转发，一条节点一个拉流地址（各画质 × FLV / M3U8），方便长按复制到播放器里看。关掉只剩信息卡，还省下一次 getRoomPlayInfo 请求。与「B站直播录制」无关${PARSE_GATE}，且「发送内容」里要勾上「直播」`),
    select('bilibili.displayContent', '简介显示内容', displayContentOptions, `视频解析时简介显示的内容，可选值：cover(封面)、title(标题)、author(作者)、stats(视频统计信息)、desc(简介)，数组为空则不显示任何内容${PARSE_GATE}`, true),
    sw('bilibili.videopriority', '优先保内容', '开启后优先保证上传成功，可能降低分辨率'),
    radio('bilibili.videoQuality', '视频画质偏好', bilibiliQualityOptions, `B站视频画质偏好设置${PARSE_GATE}`),
    num('bilibili.maxAutoVideoSize', '自动画质最大视频大小', 0, 9999, 'MB', `仅画质偏好为 0（自动）时生效，且与「视频上传拦截阈值」同时生效、谁更严谁说话：填得比它大不会放开体积，因为超过那个值的视频在上传环节会被直接拒掉（需开着「使用视频上传拦截」才算数）。填 0 表示这一路不设限，两边都没有效值时兜底 100MB。固定档位时本项不生效，改由「视频上传拦截阈值」单独限体积${PARSE_GATE}`),
    num('bilibili.bilibilinumcomments', '评论解析数量（旧版键）', 0, 9999, '条', 'B站评论数量，设置接口返回的评论数量，范围1~无限条。已被「评论解析数量」取代，保留以兼容旧配置'),
    num('bilibili.numcomment', '评论解析数量', 0, 9999, '条', `B站评论数量（新项目配置名，兼容 bilibilinumcomments）${COMMENT_GATE}`),
    sw('bilibili.realCommentCount', '显示真实评论数量', `评论图是否显示真实评论数量，关闭则显示解析到的评论数量${COMMENT_GATE}`),
    sw('bilibili.commentImageCollection', '收集评论区图片', `是否收集评论区的图片${COMMENT_GATE}`),
    radio('bilibili.loginPerm', '扫码登录权限', permissionOptions, '谁可以触发扫码登录'),
    radio('bilibili.imageLayout', '图文动态布局', [
        option('自动', 'auto'),
        option('纵向', 'vertical'),
        option('瀑布流', 'waterfall'),
        option('网格', 'grid')
    ], '解析图文动态时，遇到多张图片时的页面布局方式：vertical、waterfall、grid、auto'),
    radio('bilibili.videoInfoMode', '视频信息返回形式', [
        option('文本', 'text'),
        option('图片', 'image')
    ], `视频信息返回形式：text、image${PARSE_GATE}`),
    sw('bilibili.showDanmakuInVideoInfo', '视频信息展示高频弹幕', `视频信息图片是否展示高频弹幕${PARSE_GATE}，且「视频信息返回形式」要选「图片」`),
    radio('bilibili.bilibiliCdnMode', 'CDN 地址处理方式', [
        option('自动', 'auto'),
        option('只用接口原地址', 'origin'),
        option('强制改写到镜像站', 'mirror')
    ], '决定要不要把播放地址的主机名改写到公网 upos 镜像站。改写只换主机名，路径与鉴权参数原样保留（B站 的签名按路径签发，跨镜像站通用）。auto：接口给的地址优先，只在它指向 PCDN（mcdn.bilivideo.cn / mcdn.bilivideo.com / szbdyd.com）时才补上改写地址当备用；origin：一个字都不改；mirror：一律先试镜像站，接口原地址退居备用。挂代理或在境外机器上跑的话 PCDN 域名解析不出来（getaddrinfo ENOTFOUND），选 mirror；本来就国内直连、PCDN 反而更快的环境选 origin'),
    sw('bilibili.bilibiliCdnProbe', 'CDN 测速自动选路', '下载前实测各候选地址再挑快的那个。测的是「首字节 + 一小段实际传输」而不是 ping：被限速的节点握手往往很快，只有真拉一段数据才分得出 0.1MB/s 和 10MB/s。每个地址最多 5 秒、只下 64KB，多个地址并发测，所以总耗时约等于最慢那个；结果按主机名缓存 10 分钟，接下来十分钟内的其它作品都直接复用。默认开：关掉之后「随机撞到被限速的节点」只能靠一次真实失败换来经验，而那次失败在用户那边就是一次解析失败。代价是碰到没测过的主机时多等最多 5 秒，同一台主机只付一次'),
    ...danmakuSchemas('bilibili'),
    divider('B站直播录制'),
    num('bilibili.live.maxDuration', '单次录制时长上限', 1, 7200, '秒', '录制走 ffmpeg 的 -t，时间到了自己收口，所以填多少就等多少：填 600 就是一条命令占住十分钟，期间该会话的其它解析都在排队。另一头是体积，直播流不转码、落盘大小约等于「码率 × 时长」，原画档一分钟就有几十 MB，录完还要过「视频上传拦截阈值」那道闸，超了等于白录一场。默认 300 秒'),
    radio('bilibili.live.qn', '录制画质', bilibiliLiveQnOptions, '直播的画质编号和上面稿件那套「视频画质偏好」不是同一张表（稿件的 80 是 1080P，直播这边 80 是流畅），所以候选项也是单独一份。这里没有「自动根据大小选择」：录制前拿不到时长也拿不到体积，无从比较。填的档位不可用时（没有大会员、主播没开那么高、或该档没转码）由 B站 自己降级，卡片上显示的是降级后实际拿到的那一档，不是这里填的值'),
    divider('B站推送'),
    sw('bilibili.push.switch', 'B站推送', '使用「#设置B站推送 + 用户UID」配置推送列表'),
    {
        field: 'bilibili.push.cron',
        label: 'Cron 表达式',
        bottomHelpMessage: `默认每 10 分钟推送一次：*/10 * * * *${PUSH_GATE}`,
        component: 'EasyCron',
        required: false
    },
    radio('bilibili.push.permission', '设置推送权限', permissionOptions, 'B站推送添加权限'),
    sw('bilibili.push.log', '定时任务日志', '打开或关闭定时任务日志'),
    sw('bilibili.push.parsedynamic', '是否解析动态', `最新动态可能是视频，可选是否与推送图片一同发送${PUSH_GATE}`),
    select('bilibili.push.parseDynamicTypes', '推送解析动态类型', bilibiliDynamicTypeOptions, `开启推送解析后选择需要解析的动态类型${PUSH_GATE}，且要打开「是否解析动态」`, true),
    radio('bilibili.push.pushVideoQuality', '推送视频画质偏好', bilibiliQualityOptions, `推送视频画质偏好设置${PUSH_GATE}，且要打开「是否解析动态」`),
    num('bilibili.push.pushMaxAutoVideoSize', '推送视频体积上限', 0, 9999, 'MB', `推送时遇到视频动态时解析的视频体积上限，仅在「pushVideoQuality」为 0 且「parsedynamic」为 true 时生效${PUSH_GATE}`),
    bilibiliPushListSchema
];
