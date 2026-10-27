/**
 * 「业务出错卡片」(other/handlerError) 的开发面板 mock。
 *
 * 契约用的是 `ApiErrorData`，不是同文件里的 `HandlerErrorProps` ——
 * 后者是死代码（声明处之外零引用），contracts/template-data-map.ts 把
 * 'other/handlerError' 映射到的是 ApiErrorData。照 HandlerErrorProps 写会多出
 * templateType / templateName 两个模板根本不读的字段，还缺一堆真字段。
 *
 * 关于不用 `defineMock`、以及导出名为什么带模板前缀，见 other/runtime/mock.ts 顶部的说明。
 *
 * 这几个导出覆盖的是这张卡片真正会分叉的路径：
 * - errorBusinessPlain：ErrorHandler/render.ts 那条「JS 业务异常」，有真调用栈、无诊断字段
 * - errorBusinessWithDump：同一条路径，但异常带着 message / name / stack 之外的自有属性，多出「对象转储」区块
 * - errorVerificationWithDiagnostics：Base.ts 那条「接口错误」，没有 JS 调用栈、改用结构化诊断，
 *   同时带上 B站风控的人机验证二维码
 * - errorQQBotAdapter：QQBot 适配器，专盯「协议标准」那格的出字
 * - errorAmagiDiagnosis：amagi v7 失败（B站 HTTP 412 回 HTML 拦截页，risk/ANTIBOT_PAGE），走「解析库错误诊断」块（chip、原文框、网格、参数问题、本仓附加三行），
 *   适配器是 name ≠ protocol 的 NapCat，盯协议实现格「名字与协议不同字才另印」那条分支
 * - errorAmagiWithoutMeta：信封没带 meta 的 amagi 失败，「平台」格退回调用方的平台，请求归因几格都不画
 * - errorAmagiPlatformMessage：平台自己回了文案，reason 标签叫「平台原文」的唯一一种；errorAmagiDiagnosis（有响应体原文）
 *   与 errorAmagiNetworkFailure（超时，平台文案与响应体都没有）是另两种，标签都叫「错误说明」
 * - errorFullCommitHash：构建元数据只有 40 位完整 commit、没有短哈希，看「次要信息」那一行装不装得下
 *
 * 前四个与 errorFullCommitHash 没有 `amagi`：v7 下两条出卡路径遇到 amagi 失败都会带上它，没有它的是非 amagi 异常或 v6 残缺形状。
 */
import type { ApiErrorData } from './components/types'

const ESC = String.fromCharCode(27)
/** 照 render.ts 的 `dumpOf` 给值上色：灰改成 `90;2`、字符串由绿改红 */
const ansi = (code: string, text: string): string => `${ESC}[${code}m${text}${ESC}[39m`

/**
 * 抖音解析抛出的普通业务异常。
 *
 * logs 的顺序照抄生产端：`ctx.logs.slice().reverse()` 先铺（真日志**倒序**、最新在最上），
 * 再把合成的「群:/用户:」两行追加到**末尾**。顺序反了面板上看不出问题，线上却会把
 * 上下文行插到日志中间。
 */
export const errorBusinessPlain: ApiErrorData = {
  type: 'business_error',
  platform: 'douyin',
  error: {
    name: 'TypeError',
    message: "Cannot read properties of undefined (reading 'play_addr')",
    // 生产端这里是真实 JS 调用栈；模板按 `stackText !== ''` 决定要不要渲染「失败详情」区块
    stack: [
      "TypeError: Cannot read properties of undefined (reading 'play_addr')",
      '    at buildVideoInfoTask (/root/Yunzai/plugins/kkkkkk-10086/lib/module/platform/douyin/one-work.js:389:86)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
      '    at async runDouyinOneWork (/root/Yunzai/plugins/kkkkkk-10086/lib/module/platform/douyin/one-work.js:584:31)',
      '    at async DouYin.parse (/root/Yunzai/plugins/kkkkkk-10086/lib/module/platform/douyin/douyin.js:68:34)',
      '    at async kkkTools._douyin (/root/Yunzai/plugins/kkkkkk-10086/lib/apps/tools.js:440:109)'
    ].join('\n'),
    businessName: '抖音解析'
  },
  method: '抖音解析',
  // 生产端是 new Date().toISOString()，这一格模板自己格式化，别提前排版
  timestamp: '2026-08-25T14:23:41.882Z',
  logs: [
    { timestamp: '22:23:41.880', level: 'ERRO', message: '[抖音] 视频地址解析失败，接口返回结构与预期不符', raw: '[22:23:41.880][ERRO] [抖音] 视频地址解析失败，接口返回结构与预期不符' },
    { timestamp: '22:23:41.417', level: 'WARN', message: '[抖音] aweme_detail.video 缺少 play_addr 字段，可能命中了图文作品', raw: '[22:23:41.417][WARN] [抖音] aweme_detail.video 缺少 play_addr 字段，可能命中了图文作品' },
    { timestamp: '22:23:40.964', level: 'INFO', message: '[抖音] 接口返回 status_code=0，aweme_id=7398452137894563074', raw: '[22:23:40.964][INFO] [抖音] 接口返回 status_code=0，aweme_id=7398452137894563074' },
    { timestamp: '22:23:40.213', level: 'INFO', message: '[抖音] 开始请求作品详情接口', raw: '[22:23:40.213][INFO] [抖音] 开始请求作品详情接口' },
    { timestamp: '22:23:39.876', level: 'MARK', message: '[抖音] 识别到短链 https://v.douyin.com/iQ8kTfBz/', raw: '[22:23:39.876][MARK] [抖音] 识别到短链 https://v.douyin.com/iQ8kTfBz/' },
    // 「群:/用户:」是 buildContextLogEntries 合成的条目，没有发生时刻，timestamp 必须留空串走模板的 `log.timestamp ? <legend> : null` 分支，填假时间会在图上凭空多出两个时间戳
    { timestamp: '', level: 'INFO', message: '群: 114514', raw: '群: 114514' },
    { timestamp: '', level: 'INFO', message: '用户: 1919810', raw: '用户: 1919810' }
  ],
  triggerCommand: 'https://v.douyin.com/iQ8kTfBz/',
  frameworkVersion: '3.1.6',
  pluginVersion: '2.39.3',
  // 已经是 formatBuildTime 的产物；模板还要用 `yyyy年MM月dd日 HH:mm` 反解出「多久以前」，换 ISO 会解析失败、那半句相对时间静默消失
  buildTime: '2026年08月25日 21:40',
  commitHash: '77e7636',
  adapterInfo: {
    // 取协议端真名而不是平台名，长度不受控，这一格是 break-all 不裁字
    name: 'LLOneBot',
    version: '8.1.8',
    platform: 'QQ',
    protocol: 'llonebot',
    standard: 'onebot11',
    // communication 只靠 `[key: string]: unknown` 索引签名合法，但模板确实读它；漏了这格会印出 "undefined" 而 TS 一声不响
    communication: 'webSocketServer'
  }
}

/**
 * 下载阶段连接被重置：异常上挂着 code / config / request / cause 这些首行之外的自有属性。
 *
 * `dump` 照抄 render.ts 的 `dumpOf` 对同形状异常的实测输出：config / request 按键名整值脱敏，
 * cause 的调用帧走 `90;2` 灰显。模板对 dump 只认 ANSI、不做结构高亮。
 */
export const errorBusinessWithDump: ApiErrorData = {
  type: 'business_error',
  platform: 'douyin',
  error: {
    name: 'AxiosError',
    message: 'read ECONNRESET',
    stack: [
      'AxiosError: read ECONNRESET',
      '    at RedirectableRequest.handleRequestError (/root/Yunzai/plugins/kkkkkk-10086/node_modules/axios/lib/adapters/http.js:620:25)',
      '    at RedirectableRequest.emit (node:events:518:28)',
      '    at async Networks.downloadStream (/root/Yunzai/plugins/kkkkkk-10086/lib/module/utils/Network/client.js:231:24)',
      '    at async downloadFile (/root/Yunzai/plugins/kkkkkk-10086/lib/module/utils/host/upload.js:812:38)',
      '    at async kkkTools._douyin (/root/Yunzai/plugins/kkkkkk-10086/lib/apps/tools.js:440:109)'
    ].join('\n'),
    businessName: '抖音解析',
    dump: [
      '{',
      `  code: ${ansi('31', "'ECONNRESET'")},`,
      `  config: ${ansi('31', "'[已脱敏]'")},`,
      `  request: ${ansi('31', "'[已脱敏]'")},`,
      '  cause: Error: read ECONNRESET',
      `  ${ansi('90;2', '    at TLSWrap.onStreamRead (node:internal/stream_base_commons:216:20)')} {`,
      `    errno: ${ansi('33', '-104')},`,
      `    code: ${ansi('31', "'ECONNRESET'")},`,
      `    syscall: ${ansi('31', "'read'")}`,
      '  }',
      '}'
    ].join('\n')
  },
  method: '抖音解析',
  timestamp: '2026-08-25T15:02:18.546Z',
  logs: [
    { timestamp: '23:02:18.541', level: 'ERRO', message: '[抖音] 视频下载失败：read ECONNRESET', raw: '[23:02:18.541][ERRO] [抖音] 视频下载失败：read ECONNRESET' },
    { timestamp: '23:02:09.307', level: 'INFO', message: '[抖音] 开始下载视频，大小 48.6 MB', raw: '[23:02:09.307][INFO] [抖音] 开始下载视频，大小 48.6 MB' },
    { timestamp: '23:02:08.952', level: 'MARK', message: '[抖音] 识别到短链 https://v.douyin.com/iQ8kTfBz/', raw: '[23:02:08.952][MARK] [抖音] 识别到短链 https://v.douyin.com/iQ8kTfBz/' },
    { timestamp: '', level: 'INFO', message: '群: 114514', raw: '群: 114514' },
    { timestamp: '', level: 'INFO', message: '用户: 1919810', raw: '用户: 1919810' }
  ],
  triggerCommand: 'https://v.douyin.com/iQ8kTfBz/',
  frameworkVersion: '3.1.6',
  pluginVersion: '2.39.3',
  buildTime: '2026年08月25日 21:40',
  commitHash: '77e7636',
  adapterInfo: {
    name: 'LLOneBot',
    version: '8.1.8',
    platform: 'QQ',
    protocol: 'llonebot',
    standard: 'onebot11',
    communication: 'webSocketServer'
  }
}

/**
 * B站风控：接口类错误 + 人机验证二维码。
 *
 * `stack` 刻意给空串：这条路径（Base.ts 的 buildApiErrorImage）拿到的是接口返回的错误码，
 * 压根没有 JS 调用栈，所以改用 `error.diagnostics` 的键值对呈现。
 * 模板的 `hasFailureDetail = stackText !== '' || diagnostics.length > 0` 正是为这个场景写的 ——
 * 给 stack 编一段假堆栈就把这条分支盖掉了，诊断区块永远测不到。
 */
export const errorVerificationWithDiagnostics: ApiErrorData = {
  type: 'business_error',
  platform: 'bilibili',
  error: {
    name: '-352',
    message: '请求被风控拦截，需要完成人机验证',
    stack: '',
    businessName: 'B站解析',
    // label / value 与 Base.ts 的 collectApiDiagnostics 一一对应，该函数会 filter 掉空值，所以这里不留空字符串项
    diagnostics: [
      { label: '平台', value: 'bilibili' },
      { label: '接口', value: '视频详情' },
      { label: '业务码', value: '-352' },
      { label: '请求类型', value: 'GET' },
      { label: '错误描述', value: '风控校验失败，请完成验证后重试' },
      { label: '接口地址', value: 'https://api.bilibili.com/x/web-interface/wbi/view?bvid=BV1Gx411A7Nz' }
    ]
  },
  method: 'B站解析',
  timestamp: '2026-08-25T14:31:07.204Z',
  logs: [
    { timestamp: '22:31:07.201', level: 'ERRO', message: '[B站] 接口返回 code=-352，进入风控验证流程', raw: '[22:31:07.201][ERRO] [B站] 接口返回 code=-352，进入风控验证流程' },
    { timestamp: '22:31:06.885', level: 'WARN', message: '[B站] 已申请极验挑战，gt=ac597a4506fc1ac0e0a1e5e9a4c3e1b2', raw: '[22:31:06.885][WARN] [B站] 已申请极验挑战，gt=ac597a4506fc1ac0e0a1e5e9a4c3e1b2' },
    { timestamp: '22:31:06.342', level: 'INFO', message: '[B站] SESSDATA 有效，正在请求 wbi 签名接口', raw: '[22:31:06.342][INFO] [B站] SESSDATA 有效，正在请求 wbi 签名接口' },
    { timestamp: '22:31:05.918', level: 'MARK', message: '[B站] 识别到 BV1Gx411A7Nz', raw: '[22:31:05.918][MARK] [B站] 识别到 BV1Gx411A7Nz' },
    // 主动推送场景连事件对象都没有，这里是群聊触发，两行都在（同上，timestamp 为空串）
    { timestamp: '', level: 'INFO', message: '群: 233666888', raw: '群: 233666888' },
    { timestamp: '', level: 'INFO', message: '用户: 1919810', raw: '用户: 1919810' }
  ],
  triggerCommand: 'https://www.bilibili.com/video/BV1Gx411A7Nz',
  frameworkVersion: '3.1.6',
  pluginVersion: '2.39.3',
  buildTime: '2026年08月25日 21:40',
  commitHash: '77e7636',
  adapterInfo: {
    // Milky：协议实现格按 name 走 getAdapterLogoPath、协议标准格按 standard 走 standardLogoOf，两格都落到 Milky.png；name 与 protocol 同字，实现格只印一次
    name: 'Milky',
    version: '0.1.0',
    platform: 'QQ',
    protocol: 'milky',
    standard: 'milky',
    communication: 'webSocketClient'
  },
  isVerification: true,
  // 二维码那块的门是 `isVerification && verificationUrl`，两个都得给；URL 形状照抄 riskControl.ts:156，极验的 gt / challenge 都是 32 位 hex
  verificationUrl: 'https://karin-plugin-kkk-docs.vercel.app/geetest?v=3&gt=ac597a4506fc1ac0e0a1e5e9a4c3e1b2&challenge=7f3c9d18b25e4a6f80d1c2b3a4958607'
}

/**
 * QQBot（官方 Bot 开放平台）适配器下的错误卡。
 *
 * 存在意义是盯「协议标准」那格的出字：`standard` 存的是小写 `qqbot`（角标判定
 * `includes('onebot')` 大小写敏感，不能为了好看改它），模板的 `formatStandard`
 * 负责查表出 `QQBot` —— 走兜底的 `_.upperFirst(_.camelCase('qqbot'))` 会把品牌名里
 * 的连续大写压掉，出成大小写不一的 `Qqbot`。
 *
 * QQBot 走官方 API，不属于任何 OneBot 标准，所以三格互不相同：
 * platform=QQBot（对接平台）、standard=qqbot（协议标准）、protocol=qqbot（协议实现）。
 */
export const errorQQBotAdapter: ApiErrorData = {
  type: 'business_error',
  platform: 'douyin',
  error: {
    name: 'Error',
    message: '主动消息发送失败：主动消息推送数量已达上限',
    stack: '',
    businessName: '抖音推送',
    diagnostics: [
      { label: '接口', value: '/v2/groups/{group_openid}/messages' },
      { label: '响应码', value: '22009' },
      { label: '错误描述', value: 'push message is limited' },
      { label: '建议', value: '官方 Bot 的主动推送有每月配额，超出后需等次月重置或申请提额' }
    ]
  },
  method: '抖音推送',
  timestamp: '2026-08-26T02:14:52.881Z',
  logs: [
    { timestamp: '10:14:52.878', level: 'ERRO', message: '[抖音] 推送失败：push message is limited (22009)', raw: '[10:14:52.878][ERRO] [抖音] 推送失败：push message is limited (22009)' },
    { timestamp: '10:14:52.104', level: 'INFO', message: '[抖音] 正在向 2 个群推送 @柴犬阿柴 的新作品', raw: '[10:14:52.104][INFO] [抖音] 正在向 2 个群推送 @柴犬阿柴 的新作品' },
    { timestamp: '10:14:51.663', level: 'MARK', message: '[抖音] 检测到新作品 7412963855104871234', raw: '[10:14:51.663][MARK] [抖音] 检测到新作品 7412963855104871234' },
    // 主动推送没有事件对象，群号来自推送配置；用户那行本来就不存在
    { timestamp: '', level: 'INFO', message: '群: 8A3F2C91D7E64B05', raw: '群: 8A3F2C91D7E64B05' }
  ],
  frameworkVersion: '3.1.6',
  pluginVersion: '2.39.3',
  buildTime: '2026年08月26日 09:52',
  commitHash: '50d2e8b',
  adapterInfo: {
    name: 'QQBot',
    version: '1.0.32',
    platform: 'QQBot',
    protocol: 'qqbot',
    standard: 'qqbot',
    // QQBot 主动外连官方网关（wss://api.sgroup.qq.com/websocket），是客户端方向
    communication: 'webSocketClient'
  }
}

/**
 * amagi v7 失败：B站 HTTP 412 回了一整页 HTML 拦截页，走 ErrorHandler/render.ts 那条路径。
 *
 * 形状照 amagi dist：bilibiliJudge 先过 verdictFromNonJsonBody，非空字符串响应体判成 `risk/ANTIBOT_PAGE`，轮不到 -412 那一支；
 * 字符串里取不出业务码与文案，所以没有 `platform`、message 是兜底句；ANTIBOT_PAGE 不在 videoInfo 的 retryOn 里，只请求一次。
 * `error.name` / `message` 照抄 `AmagiError` 的 describeFailure 输出；模板在 `amagi` 在场时不印这一句，
 * 留着它是为了让面板能看出 errorSummary 确实被藏了。
 * `diagnostics` 是 collectApiDiagnostics 对同一个失败的输出（业务码退到 HTTP 状态），amagi 在场时模板不印它；块内附加的三行读 `amagi`
 * 的 endpoint / requestUrl / advice，与诊断行里的接口 / 接口地址 / 建议同源。
 * 下面两样是为了一张图点到每一行而补的，这种失败里其实没有：v7 契约不带 requestUrl（「接口地址」只在 v6 残缺形状上才有）；
 * `issues` 只在 validation 时非空。建议那句是真产出：B站 HTTP 412 且没有平台码的拦截页，与业务码 -412 给同一句 IP 风控建议。
 */
export const errorAmagiDiagnosis: ApiErrorData = {
  type: 'business_error',
  platform: 'bilibili',
  error: {
    name: 'AmagiError',
    message: '[risk/ANTIBOT_PAGE] 平台返回了反爬页面 (bilibili.videoInfo HTTP 412 requestId=req_7f3c9d18 attempts=1)',
    stack: [
      'AmagiError: [risk/ANTIBOT_PAGE] 平台返回了反爬页面 (bilibili.videoInfo HTTP 412 requestId=req_7f3c9d18 attempts=1)',
      '    at toAmagiError (./lib/module/utils/amagi/amagi-client.js:142:15)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
      '    at async fetchVideoPage (./lib/module/platform/bilibili/video-page.js:18:20)',
      '    at async Bilibili.parse (./lib/module/platform/bilibili/bilibili.js:96:22)',
      '    at async kkkTools._bilibili (./lib/apps/tools.js:512:9)'
    ].join('\n'),
    businessName: 'B站解析',
    diagnostics: [
      { label: '平台', value: 'bilibili' },
      { label: '接口', value: 'bilibili.videoInfo' },
      { label: '业务码', value: '412' },
      { label: '错误分类', value: 'risk/ANTIBOT_PAGE' },
      { label: '错误描述', value: '平台返回了反爬页面' },
      { label: '接口地址', value: 'https://api.bilibili.com/x/web-interface/view?bvid=BV1Gx411A7Nz' },
      { label: 'HTTP 状态', value: '412 Precondition Failed' },
      { label: '可重试', value: '是' },
      { label: '请求次数', value: '1' },
      { label: '耗时', value: '2417ms' },
      { label: 'requestId', value: 'req_7f3c9d18' },
      { label: '参数问题', value: 'bvid: 长度应为 12 位；p: 应为正整数' },
      { label: '建议', value: '当前出口 IP 被服务端风控，没有验证码可过，等一会儿再试；反复触发就得换出口或配代理' }
    ],
    // collectRawBody 的产物：脱敏后的拦截页，键名留着、值换成 [已脱敏]
    rawBody: '<html><head><title>412 Precondition Failed</title></head><body><h1>请求被拦截</h1><p>由于触发哔哩哔哩安全风控策略，该次访问请求被拒绝。</p><script>window.__risk={"token":"[已脱敏]","ts":1756132267}</script></body></html>'
  },
  amagi: {
    platform: 'bilibili',
    kind: 'risk',
    code: 'ANTIBOT_PAGE',
    reason: '平台返回了反爬页面',
    fromPlatform: false,
    retryable: true,
    httpStatus: 412,
    requestId: 'req_7f3c9d18',
    attempts: 1,
    durationMs: 2417,
    issues: [
      { path: 'bvid', message: '长度应为 12 位' },
      { path: 'p', message: '应为正整数' }
    ],
    endpoint: 'bilibili.videoInfo',
    requestUrl: 'https://api.bilibili.com/x/web-interface/view?bvid=BV1Gx411A7Nz',
    advice: '当前出口 IP 被服务端风控，没有验证码可过，等一会儿再试；反复触发就得换出口或配代理'
  },
  method: 'B站解析',
  timestamp: '2026-08-25T14:31:07.204Z',
  logs: [
    { timestamp: '22:31:07.201', level: 'ERRO', message: '[B站] 视频详情获取失败：平台返回了反爬页面 (HTTP 412)', raw: '[22:31:07.201][ERRO] [B站] 视频详情获取失败：平台返回了反爬页面 (HTTP 412)' },
    { timestamp: '22:31:05.918', level: 'MARK', message: '[B站] 识别到 BV1Gx411A7Nz', raw: '[22:31:05.918][MARK] [B站] 识别到 BV1Gx411A7Nz' },
    { timestamp: '', level: 'INFO', message: '群: 233666888', raw: '群: 233666888' },
    { timestamp: '', level: 'INFO', message: '用户: 1919810', raw: '用户: 1919810' }
  ],
  triggerCommand: 'https://www.bilibili.com/video/BV1Gx411A7Nz',
  frameworkVersion: '3.1.6',
  pluginVersion: '2.39.3',
  buildTime: '2026年08月25日 21:40',
  commitHash: '77e7636',
  adapterInfo: {
    // name 与 protocol 不同字：协议实现格在 protocol 后另印 name；name 带 napcat 字样，徽标按 getAdapterLogoPath 落到 napcat.webp
    name: 'NapCat.Onebot',
    version: '4.18.9',
    platform: 'QQ',
    protocol: 'napcat',
    standard: 'onebot11',
    communication: 'webSocketServer'
  }
}

/**
 * 信封没带 meta 的 amagi 失败：amagi-client 的 `toFailureEnvelope` 照传 `result.meta`，残缺形状这里就是空的。
 *
 * 平台格退回调用方给的 `douyin`（collectAmagiDetail 的第二个参数）；请求 ID、请求次数、耗时都缺，
 * 盯「拿不到就不画」，不印空格或「未知」。接口名也只在 meta 上，附加三行只剩建议。
 */
export const errorAmagiWithoutMeta: ApiErrorData = {
  ...errorAmagiDiagnosis,
  platform: 'douyin',
  error: {
    name: 'AmagiError',
    message: '[unknown/UNKNOWN_ERROR] 请求失败 (平台码 500)',
    stack: 'AmagiError: [unknown/UNKNOWN_ERROR] 请求失败 (平台码 500)\n    at toAmagiError (./lib/module/utils/amagi/amagi-client.js:142:15)',
    businessName: '抖音解析',
    diagnostics: [
      { label: '平台', value: 'douyin' },
      { label: '业务码', value: '500' },
      { label: '错误分类', value: 'unknown/UNKNOWN_ERROR' },
      { label: '错误描述', value: '请求失败' },
      { label: '可重试', value: '否' },
      { label: '建议', value: '接口没有返回可用原因，通常是接口侧临时拒答，稍后再试' }
    ]
  },
  amagi: {
    platform: 'douyin',
    kind: 'unknown',
    code: 'UNKNOWN_ERROR',
    reason: '请求失败',
    retryable: false,
    platformCode: '500',
    issues: [],
    advice: '接口没有返回可用原因，通常是接口侧临时拒答，稍后再试'
  },
  method: '抖音解析',
  logs: [
    { timestamp: '22:31:07.201', level: 'ERRO', message: '[抖音] 作品详情获取失败：请求失败 (500)', raw: '[22:31:07.201][ERRO] [抖音] 作品详情获取失败：请求失败 (500)' }
  ],
  triggerCommand: 'https://v.douyin.com/iRNBho6u/'
}

/**
 * 平台自己回了文案：B站 -404 的 JSON 信封，amagi 的 fromVerdict 把 `message` 同时填进契约的 `message` 与 `platform.message`。
 *
 * 只有这一种情况 reason 的标签叫「平台原文」。响应体是对象，collectRawBody 不收，所以也没有原文框。
 */
export const errorAmagiPlatformMessage: ApiErrorData = {
  ...errorAmagiDiagnosis,
  error: {
    name: 'AmagiError',
    message: '[not_found/NOT_FOUND] 啥都木有 (bilibili.videoInfo 平台码 -404 HTTP 200 requestId=req_2b81e0c4 attempts=1)',
    stack: 'AmagiError: [not_found/NOT_FOUND] 啥都木有 (bilibili.videoInfo 平台码 -404 HTTP 200 requestId=req_2b81e0c4 attempts=1)\n    at toAmagiError (./lib/module/utils/amagi/amagi-client.js:142:15)',
    businessName: 'B站解析',
    diagnostics: [
      { label: '平台', value: 'bilibili' },
      { label: '接口', value: 'bilibili.videoInfo' },
      { label: '业务码', value: '-404' },
      { label: '错误分类', value: 'not_found/NOT_FOUND' },
      { label: '错误描述', value: '啥都木有' },
      { label: 'HTTP 状态', value: '200 OK' },
      { label: '可重试', value: '否' },
      { label: '请求次数', value: '1' },
      { label: '耗时', value: '186ms' },
      { label: 'requestId', value: 'req_2b81e0c4' }
    ]
  },
  amagi: {
    platform: 'bilibili',
    kind: 'not_found',
    code: 'NOT_FOUND',
    reason: '啥都木有',
    fromPlatform: true,
    retryable: false,
    platformCode: '-404',
    httpStatus: 200,
    requestId: 'req_2b81e0c4',
    attempts: 1,
    durationMs: 186,
    issues: [],
    endpoint: 'bilibili.videoInfo'
  },
  logs: [
    { timestamp: '22:31:07.201', level: 'ERRO', message: '[B站] 视频详情获取失败：啥都木有 (-404)', raw: '[22:31:07.201][ERRO] [B站] 视频详情获取失败：啥都木有 (-404)' }
  ]
}

/**
 * 网络失败：请求超时、一个字节的响应都没拿到，契约上只有 TransportError 的 errno 进 `platform.code`。
 *
 * reason 是 amagi 自己拼的那句，没有 platform.message 也没有响应体，标签叫「错误说明」。
 */
export const errorAmagiNetworkFailure: ApiErrorData = {
  ...errorAmagiWithoutMeta,
  error: {
    name: 'AmagiError',
    message: '[timeout/TIMEOUT] 网络请求失败 [ECONNABORTED]: timeout of 10000ms exceeded（已尝试 3 次） (douyin.videoWork 平台码 ECONNABORTED requestId=req_d41c7a02 attempts=3)',
    stack: 'AmagiError: [timeout/TIMEOUT] 网络请求失败 [ECONNABORTED]: timeout of 10000ms exceeded（已尝试 3 次） (douyin.videoWork 平台码 ECONNABORTED requestId=req_d41c7a02 attempts=3)\n    at toAmagiError (./lib/module/utils/amagi/amagi-client.js:142:15)',
    businessName: '抖音解析',
    diagnostics: [
      { label: '平台', value: 'douyin' },
      { label: '接口', value: 'douyin.videoWork' },
      { label: '业务码', value: 'ECONNABORTED' },
      { label: '错误分类', value: 'timeout/TIMEOUT' },
      { label: '错误描述', value: '网络请求失败 [ECONNABORTED]: timeout of 10000ms exceeded（已尝试 3 次）' },
      { label: '可重试', value: '是' },
      { label: '请求次数', value: '3' },
      { label: '耗时', value: '30482ms' },
      { label: 'requestId', value: 'req_d41c7a02' }
    ]
  },
  amagi: {
    platform: 'douyin',
    kind: 'timeout',
    code: 'TIMEOUT',
    reason: '网络请求失败 [ECONNABORTED]: timeout of 10000ms exceeded（已尝试 3 次）',
    fromPlatform: false,
    retryable: true,
    platformCode: 'ECONNABORTED',
    requestId: 'req_d41c7a02',
    attempts: 3,
    durationMs: 30482,
    issues: [],
    endpoint: 'douyin.videoWork'
  },
  logs: [
    { timestamp: '22:31:37.683', level: 'ERRO', message: '[抖音] 作品详情获取失败：网络请求失败 [ECONNABORTED]', raw: '[22:31:37.683][ERRO] [抖音] 作品详情获取失败：网络请求失败 [ECONNABORTED]' }
  ]
}

/**
 * 构建元数据里只有完整 commit：render.ts 取的是 `shortCommitHash || commitHash`，短哈希缺了就印 40 位全长。
 *
 * 「次要信息」那一行（Built Time / Commit Hash / Plugin / Framework）每项不折行、整行可换行，这张专门看全长哈希下末项会不会被挤出卡片。
 */
export const errorFullCommitHash: ApiErrorData = {
  ...errorBusinessPlain,
  commitHash: '77e7636c4b2a9f1e8d3c5b7a6f0e2d4c8b1a3f59'
}
