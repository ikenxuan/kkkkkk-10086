import type { AmagiError as AmagiErrorContract } from '@ikenxuan/amagi'

import Version from '@/module/utils/diagnostics/Version'
import { isRecord } from '@/module/utils/primitives/record'
import { readRiskVoucher } from '@/module/platform/bilibili/risk-voucher'

/**
 * 把栈帧里的绝对路径压成相对路径：错误卡片会直接回到群里，绝对路径会把服务器目录结构
 * 和系统用户名（`C:/Users/某人/...`）一起贴出去。
 *
 * 住在 ErrorHandler 而不是 Base.ts：两条出卡路径都要用它，而 Base.ts 本来就在
 * import ErrorHandler 里的东西，反向依赖会成环。
 */
export const scrubStackPaths = (stack: string): string => {
  // 两边先归一成正斜杠再比：Windows 上 `Version.pluginPath` 带的是反斜杠而栈已归一化过，不统一的话 replaceAll 一个都匹配不上、清洗静默失效
  const pluginPath = Version.pluginPath?.replace(/\\/g, '/')
  if (!pluginPath) return stack
  const yunzaiRoot = pluginPath.replace(/\/plugins\/[^/]+$/, '')
  const normalized = stack.replace(/\\/g, '/').replaceAll(pluginPath, '.')
  return yunzaiRoot && yunzaiRoot !== pluginPath
    ? normalized.replaceAll(yunzaiRoot, '<yunzai>')
    : normalized
}

/** 只认字符串 / 数字，其余（对象、null、undefined）一律当空 —— 别让 `[object Object]` 印到卡片上 */
const asText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''

/**
 * 清洗要印到卡片上的字符串值。
 *
 * 必须在拷贝时逐个值清洗、不能对 inspect 的输出整体清洗：inspect 会把引号里的 Windows 路径转义成 `\\`，
 * `scrubStackPaths` 再把反斜杠转成 `/` 就得到 `E://Yunzai//…`，跟插件路径对不上，清洗静默失效。
 * 同一个坑对响应体原文也成立 —— 里面的 JSON 转义会被一并改坏，所以没清掉路径时一律退回原文。
 * @param text 原始字符串
 * @returns 清洗后的字符串；没命中任何本机路径时原样返回
 */
export const scrubDumpString = (text: string): string => {
  const scrubbed = scrubStackPaths(text)
  // scrubStackPaths 会顺手把所有反斜杠转成 `/`，没清掉路径就退回原文，别把响应体里的 JSON 转义改坏
  return scrubbed === text.replace(/\\/g, '/') ? text : scrubbed
}

/** 响应体原文的印字上限：反爬页可能是整份 HTML，全印会把卡片撑到几十屏 */
const RAW_BODY_LIMIT = 500

const REDACTED_VALUE = '[已脱敏]'

/**
 * 文本里 `键=值` / `"键": "值"` 形态的敏感值。
 *
 * 键名表与 `render.ts` 的 `SENSITIVE_DUMP_KEY` 同源，但那条按键名整值替换、只对结构化对象有效；
 * 响应体原文是一整块扁平文本，只能连值一起吃掉。
 */
const SENSITIVE_TEXT_VALUE =
  /((?:cookie|authorization|token|ticket|sessdata|secret|passw\w*|csrf|bili_jct|v_voucher|uifid|verify_?fp|a_?bogus|x_?bogus|msToken|s_?signature)["']?\s*[:=]\s*["']?)([^"'&;,\s}]{4,})/gi

/**
 * 取响应体原文，给卡片的「响应体原文」块。
 *
 * **只收字符串 body** —— 那正是 amagi 判 `ANTIBOT_PAGE` 的情形（反爬页、Argus 拦截）。
 * 这种响应下诊断区那条「错误描述」必然是 amagi 自己的兜底句，因为它的 `extractPlatformMessage`
 * 只认对象、拿字符串 body 一律返回 undefined；平台究竟回了什么只有这里能看到。
 *
 * **对象 body 一概不收**：那份信息已由「业务码」与「错误描述」覆盖，而 B站 `-352` 的
 * `v_voucher` 正是挂在对象形态的 `data` 上（见 `bilibili/riskVoucher.ts` 那张路径表），
 * 整份印出去等于把验证凭据发到群里。
 *
 * 收下来的文本仍要过脱敏：反爬页自己也可能嵌验证 token。按键名匹配能挡住 `token=…` 这类写法，
 * 但挡不住不带键名的裸串 —— 那种情况靠 500 字截断限制暴露面，不保证清零。
 *
 * @param error 抛出来的 `AmagiError`，或 `Base.ts` 整理过的记录
 * @returns 脱敏并截断后的响应体原文；body 不是非空字符串时为 undefined
 */
export const collectRawBody = (error: unknown): string | undefined => {
  const record = isRecord(error) ? error : {}
  const inner = isRecord(record.rawError) ? record.rawError : {}
  // `data` 是 AmagiError 归一好的位置（构造时取的 error.raw），`rawError.raw` 是 v7 裸契约
  const raw = typeof record.data === 'string' ? record.data : inner.raw
  if (typeof raw !== 'string' || raw.trim() === '') return undefined

  const redacted = scrubDumpString(raw).replace(SENSITIVE_TEXT_VALUE, `$1${REDACTED_VALUE}`)
  return redacted.length > RAW_BODY_LIMIT
    ? `${redacted.slice(0, RAW_BODY_LIMIT)}…（共 ${redacted.length} 字符）`
    : redacted
}

/** 按顺序取第一个能印在卡片上的值 */
export const pick = (...values: unknown[]): string => values.map(asText).find(Boolean) || ''

/** 纯限流/反爬类的业务码：没有交互式恢复动作，用户唯一能做的就是等 */
const THROTTLED_CODES: Readonly<Record<string, readonly number[]>> = {
  bilibili: [-412, -509, -799]
}

/** B站 gaia 风控码。带不带 `v_voucher` 决定它有没有交互式出路，见 {@link resolveFailureAdvice} */
const RISK_CONTROL_CODE = -352

/** B站账号未登录：Cookie 全局共用，一次失效所有订阅一起报 */
const NOT_LOGGED_IN_CODE = -101

/**
 * 整个平台一起中招的业务码：所有订阅同时报同一个码，推送错误卡片按「平台×码」去重。
 *
 * 不能拿 amagi 的 `kind === 'risk'` 代替：7.0.0-beta.10 的 bilibiliJudge 只把 -412 判成 risk，
 * 最常刷屏的 -352 落在 unknown。-101 不并进 {@link THROTTLED_CODES}：那张表还决定卡片建议「只能等」，
 * 而 -101 的出路是重新登录。`api-cache.ts` 的失败缓存表刻意不收 -352，两边不共用一张表。
 * @param platform 平台名
 * @param code 已经归一成数字的业务码
 * @returns 是 {@link THROTTLED_CODES}、B站 {@link RISK_CONTROL_CODE} 或 B站 {@link NOT_LOGGED_IN_CODE} 时为 true
 */
export const isPlatformWideFailureCode = (platform: string, code: number): boolean =>
  THROTTLED_CODES[platform]?.includes(code) === true ||
  (platform === 'bilibili' && (code === RISK_CONTROL_CODE || code === NOT_LOGGED_IN_CODE))

/**
 * 认得出来的失败给一句人话，认不出来返回空串由调用方 filter 掉 —— 猜一句比不说更糟。
 *
 * 两处易混的判据：B站 -412 没有 voucher 也没有验证码可过（riskControl 只认 -352），
 * 不是 -352 的同类；而 -352 本身也分两种，带 `v_voucher` 的由 `riskControl` 接手发二维码，
 * 不带的连「申请验证码」都进不去（实测信封只有 `{code, message, ttl}`，见 amagiClient 的
 * `logRiskControlShape`），处境同 -412。
 *
 * @param platform 平台名
 * @param code 已经取好的业务码
 * @param inner amagi v7 的结构化错误契约
 * @param error 原始失败对象。判 voucher 要从根上走路径，`inner` 已经剥掉了一层
 */
const resolveFailureAdvice = (
  platform: string,
  code: string,
  inner: Record<string, unknown>,
  error: unknown
): string => {
  const numeric = Number(code)
  const httpStatus = isRecord(inner.http) ? inner.http.status : undefined
  // HTML 拦截页没有平台码，HTTP 412 是唯一信号；要求无平台码，是为了不盖住装在 412 里回来的 -352 的 voucher 分支
  const blockedPage = platform === 'bilibili' && httpStatus === 412 && !isRecord(inner.platform)
  if (THROTTLED_CODES[platform]?.includes(numeric) || blockedPage) {
    return '当前出口 IP 被服务端风控，没有验证码可过，等一会儿再试；反复触发就得换出口或配代理'
  }
  // 判据必须复用 readRiskVoucher —— 它同时是 `riskControl.match` 的判据，各写一份的下场是卡片说「没有验证码可过」而策略同时在发二维码
  if (platform === 'bilibili' && numeric === RISK_CONTROL_CODE && !readRiskVoucher(error)) {
    return 'B站这次没下发验证凭据，没有验证码可过。先查「请求配置」里的 User-Agent 是不是粘错了（把 header 名一起粘进值里最常见，实测就是这么撞上的）；确认没问题就是出口 IP 被风控，等一会儿再试或换出口 / 配代理'
  }
  // 不能拿「平台没给码」当判据：toFailureEnvelope 会把顶层 code 透传进 platform.code，抖音那个占位的 500 正落在这个位置上，于是两个条件互斥、这一句永远发不出去
  if (platform === 'douyin' && numeric === 500 && (inner.kind === undefined || inner.kind === 'unknown')) {
    return '接口没有返回可用原因，通常是接口侧临时拒答，稍后再试'
  }
  // 461 / 471 是 redcaptcha 的 antiSpider / antiSpam，响应体照样是 `code: 0`，只能按 HTTP 状态认；`error.challenge` 里的验证页地址带会话票据，不往卡片上印
  if (platform === 'xiaohongshu' && (httpStatus === 461 || httpStatus === 471)) {
    return '小红书拦下了这次请求，马上重试没用：多半是请求过频或分享链接的令牌失效，少数才是人机验证。隔几分钟再试，持续出现再换出口或 Cookie'
  }
  return ''
}

/**
 * 接口、接口地址、建议三项的取值，诊断行与 amagi 块共用这一份，两处印出来的才不会是两套说法。
 * 接口格先认 `meta.endpoint`：它是 amagi `api:error` 日志里的那个名字，两条出卡路径印同一个值才能拿去对日志。
 * @param platform 平台名，用来选那句建议
 * @param method 接口方法名，信封没有 `meta.endpoint` 时的兜底
 * @param error 原始失败对象，判 voucher 要从根上走路径
 * @param inner amagi v7 的结构化错误契约
 * @param meta 信封上的 `meta`
 * @param code 已经取好的业务码
 * @returns 三项的值，取不到的是空串
 */
const describeCall = (
  platform: string,
  method: string | undefined,
  error: unknown,
  inner: Record<string, unknown>,
  meta: Record<string, unknown>,
  code: string
) => ({
  endpoint: pick(meta.endpoint, method),
  requestUrl: pick(inner.requestUrl, inner.request_url),
  advice: resolveFailureAdvice(platform, code, inner, error)
})

/**
 * 把 amagi v7 的分层报错整理成键值对，供模板的故障详情区独立展示。
 *
 * 两条出卡路径共用（`Base.ts` 的 `buildApiErrorImage`、`render.ts` 的 `renderErrorReport`）：
 * `normalizeError` 只读 name / message / stack，而 v7 真正有定位价值的 `kind` / `error.code` /
 * `platform.code` / `requestId` 只活在 `AmagiError` 上，少了这一步卡片一个诊断字段都没有。
 *
 * **刻意不渲染 `meta.trace`**：卡片会直接发回群里，而 trace 里每条 URL 都带签名参数。
 * 上游渲染它，本仓的字段集是白名单子集 —— 这是对用户的承诺，不是漏了。
 * 同理 `issues[].received` 只取 `path` 与 `message`：收到的值可能就是 cookie 本身。
 *
 * @param platform 平台名，用来选那句建议；留空时退到 `meta.platform`
 * @param method 接口方法名，信封没有 `meta.endpoint` 时的兜底；业务路径只有 businessName，传 undefined
 * @param error 抛出来的 `AmagiError`，或任意对象
 */
export const collectApiDiagnostics = (
  platform: string,
  method: string | undefined,
  error: unknown
): Array<{ label: string, value: string }> => {
  const record = isRecord(error) ? error : {}
  // v7 的结构化契约在 `rawError`（AmagiError 实例）或 `error`（Base.ts 整理过的记录）上，两种都认
  const inner = isRecord(record.rawError)
    ? record.rawError
    : isRecord(record.error)
      ? record.error
      : isRecord(record.data)
        ? record.data
        : {}
  const platformError = isRecord(inner.platform) ? inner.platform : {}
  const http = isRecord(inner.http) ? inner.http : {}
  const envelope = isRecord(record.envelope) ? record.envelope : {}
  const meta = isRecord(envelope.meta) ? envelope.meta : {}
  // `record.code` 是 AmagiError 归一好的数字码，v7 裸契约只有 `platform.code`
  const code = pick(platformError.code, record.code)
  const durationMs = asText(meta.durationMs)
  const issues = Array.isArray(inner.issues) ? inner.issues : []
  const call = describeCall(platform, method, error, inner, meta, code)

  return [
    { label: '平台', value: pick(platform, meta.platform) },
    { label: '接口', value: call.endpoint },
    { label: '业务码', value: code },
    { label: '错误分类', value: [asText(inner.kind), asText(inner.code)].filter(Boolean).join('/') },
    // 这三个 v6 键留着兜底：v7 的 compat 导出仍声明它们，而 toFailureEnvelope 的合成分支就是承认残缺形状在生产里真实存在
    { label: '请求类型', value: pick(inner.requestType, inner.request_type) },
    { label: '错误描述', value: pick(inner.message, platformError.message, inner.errorDescription, inner.amagiMessage) },
    { label: '接口地址', value: call.requestUrl },
    { label: 'HTTP 状态', value: [asText(http.status), asText(http.statusText)].filter(Boolean).join(' ') },
    { label: '可重试', value: typeof inner.retryable === 'boolean' ? (inner.retryable ? '是' : '否') : '' },
    { label: '请求次数', value: asText(meta.attempts) },
    { label: '耗时', value: durationMs && `${durationMs}ms` },
    { label: 'requestId', value: asText(meta.requestId) },
    {
      label: '参数问题',
      value: issues
        .map(issue => isRecord(issue) ? [asText(issue.path), asText(issue.message)].filter(Boolean).join(': ') : '')
        .filter(Boolean)
        .join('；')
    },
    { label: '建议', value: call.advice }
  ].filter(item => item.value !== '')
}

/** 只认有限数字：`NaN` / 字符串数字印到格子里都像解析出错 */
const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** amagi 的 12 个错误大类。`satisfies` 让 amagi 加一类时这里编译失败，模板侧手写的联合才不会悄悄落后 */
const AMAGI_ERROR_KINDS = {
  validation: true,
  auth: true,
  rate_limit: true,
  risk: true,
  not_found: true,
  forbidden: true,
  unavailable: true,
  network: true,
  timeout: true,
  parse: true,
  internal: true,
  unknown: true
} as const satisfies Record<AmagiErrorContract['kind'], true>

/**
 * 模板按 kind 查处置提示表，认不出的 kind 会让整张卡渲染失败，所以这里先收窄。
 * @param value 契约上的 `kind`
 * @returns 是 amagi 已知大类时为 true
 */
const isAmagiErrorKind = (value: unknown): value is keyof typeof AMAGI_ERROR_KINDS =>
  typeof value === 'string' && Object.hasOwn(AMAGI_ERROR_KINDS, value)

/**
 * 把 amagi v7 的分层报错整理成卡片「解析库错误诊断」块要的结构化字段。
 *
 * 字段集与 {@link collectApiDiagnostics} 是同一份白名单：**不取 `meta.trace`**，卡片会直接发回群里，
 * 而 trace 里每条 URL 都带签名参数（上游会印，本仓不印，这是对用户的承诺）；
 * `issues` 只留 `path` 与 `message`，`received` 可能就是 cookie 本身。
 * 响应体原文也不在这里取：模板的原文框直接用 {@link collectRawBody} 脱敏过的那份，免得多出一条未脱敏的通道。
 *
 * 按契约形状认、不用 `instanceof`：`Base.ts` 传进来的是拆好的记录，契约在 `error` 上；`AmagiError` 实例的在 `rawError` 上。
 *
 * @param error 抛出来的 `AmagiError`，或 `Base.ts` 整理过的记录
 * @param platform 调用方知道的平台名，信封没带 `meta.platform`（合成信封）时用它
 * @param method 接口方法名，信封没有 `meta.endpoint` 时的兜底
 * @returns 结构化诊断字段；不是 amagi v7 失败（kind / code / retryable 不齐、或 kind 认不出）时为 undefined
 */
export const collectAmagiDetail = (error: unknown, platform = '', method?: string) => {
  const record = isRecord(error) ? error : {}
  const inner = isRecord(record.rawError) ? record.rawError : isRecord(record.error) ? record.error : {}
  const { kind, code, retryable } = inner
  if (!isAmagiErrorKind(kind) || typeof code !== 'string' || typeof retryable !== 'boolean') return undefined

  const platformError = isRecord(inner.platform) ? inner.platform : {}
  const http = isRecord(inner.http) ? inner.http : {}
  const envelope = isRecord(record.envelope) ? record.envelope : {}
  const meta = isRecord(envelope.meta) ? envelope.meta : {}
  const issues = Array.isArray(inner.issues) ? inner.issues : []
  // 平台名先认信封 meta，契约里的 `platform` 是 `{ code, message }` 业务码对象、不是平台名
  const platformName = pick(meta.platform, platform)
  const call = describeCall(platformName, method, error, inner, meta, pick(platformError.code, record.code))

  return {
    platform: platformName || undefined,
    kind,
    code,
    // 平台原文里可能夹着本机路径（内部错误的 message），同响应体一样先清洗再上卡
    reason: scrubDumpString(asText(inner.message)),
    // amagi 的 fromVerdict 把同一句平台文案同时填进 message 与 platform.message，网络失败、超时、参数校验这几条路只有它自己的话、没有 platform.message
    fromPlatform: asText(platformError.message) !== '',
    retryable,
    platformCode: asText(platformError.code) || undefined,
    httpStatus: asFiniteNumber(http.status),
    requestId: asText(meta.requestId) || undefined,
    attempts: asFiniteNumber(meta.attempts),
    durationMs: asFiniteNumber(meta.durationMs),
    issues: issues
      .filter(isRecord)
      .map(issue => ({ path: asText(issue.path), message: asText(issue.message) }))
      .filter(issue => issue.path !== '' || issue.message !== ''),
    endpoint: call.endpoint || undefined,
    requestUrl: call.requestUrl || undefined,
    advice: call.advice || undefined
  }
}
