/** 本模板的数据类型（路由 index.tsx 与 components/ 实现共用）。 */

/**
 * API错误组件属性接口
 */
export interface ApiErrorData {
  /** 错误类型 */
  type: 'business_error'
  /** 平台名称 */
  platform: 'douyin' | 'bilibili' | 'kuaishou' | 'xiaohongshu' | 'system' | 'unknown'
  /** 错误信息 */
  error: BusinessError
  /** 调用的方法名 */
  method: string
  /** 错误发生时间 */
  timestamp: string
  /** 收集到的日志信息 */
  logs?: LogEntry[]
  /** 触发命令 */
  triggerCommand?: string
  /** 框架版本 */
  frameworkVersion: string
  /** 插件版本 */
  pluginVersion: string
  /** 构建时间 */
  buildTime?: string
  /** Commit ID */
  commitHash?: string
  /** 适配器信息 */
  adapterInfo?: AdapterInfo
  /** 是否为验证流程 */
  isVerification?: boolean
  /** 验证链接 */
  verificationUrl?: string
  /** 分享链接（用于生成二维码） */
  share_url?: string
  /** amagi v7 的分层错误信息，只有这次失败来自 amagi 时才有，见 `collectAmagiDetail` */
  amagi?: AmagiErrorDetail
}

/**
 * amagi 跨平台统一的错误大类。
 *
 * 照 amagi 的 `ErrorKind` 手写：ktr 是独立模板树，amagi 又钉在预览构建上，不从包里 import。
 * src 侧 `diagnostics.ts` 的 `AMAGI_ERROR_KINDS` 用 `satisfies` 对着包里的联合，amagi 加一类时那边先编译失败。
 */
export type AmagiErrorKind =
  /** 入参不合法，本地就能判定，没有发出请求 */
  | 'validation'
  /** 需要登录 / cookie 失效 / 身份不足 */
  | 'auth'
  /** 限频，退避后可重试 */
  | 'rate_limit'
  /** 风控、验证码、需要人工介入 */
  | 'risk'
  /** 资源不存在、已删除、已下架 */
  | 'not_found'
  /** 有身份但无权限：地区限制、付费内容、隐私设置 */
  | 'forbidden'
  /** 平台侧不可用：5xx、维护、过载 */
  | 'unavailable'
  /** 传输层失败：连接重置、DNS、代理 */
  | 'network'
  /** 超时 */
  | 'timeout'
  /** 响应拿到了但解析不了：非 JSON、protobuf 损坏、反爬 HTML */
  | 'parse'
  /** amagi 自身的 bug */
  | 'internal'
  /** 平台返回了没见过的错误码 */
  | 'unknown'

/**
 * 参数校验的字段级错误
 */
export interface AmagiIssue {
  /** 点号路径，如 `verify.stdParams.token` */
  path: string
  /** 面向人的说明 */
  message: string
}

/**
 * amagi v7 的分层错误信息，白名单子集。
 *
 * 比上游少 `trace` 与 `raw`：trace 里每条 URL 都带签名参数，卡片会发回群里；
 * 响应体原文走 `BusinessError.rawBody`，那份已经脱敏。
 */
export interface AmagiErrorDetail {
  /** 平台标识（`bilibili` 这类），先取信封 `meta.platform`、没有时用调用方的平台；模板译成中文名，认不出的原样印 */
  platform?: string
  /** 错误大类，决定处置提示 */
  kind: AmagiErrorKind
  /** amagi 自己的字符串错误码（`RISK_CONTROL` 这类），模板只原样印 */
  code: string
  /** 错误说明：平台原文优先，平台没给文案时是 amagi 的兜底句 */
  reason: string
  /** `reason` 是不是平台返回的原文；网络失败、超时这类 amagi 自己写的说明为 false，缺省按 false 处理 */
  fromPlatform?: boolean
  /** 是否值得重试 */
  retryable: boolean
  /** 平台业务码，如 B站的 -352 */
  platformCode?: string
  /** 真实发生的 HTTP 状态 */
  httpStatus?: number
  /** 一次逻辑调用的 id，事件、日志共用 */
  requestId?: string
  /** 实际发出的请求数，含重试与翻页 */
  attempts?: number
  /** 从 fetcher 入口到信封返回的耗时（毫秒） */
  durationMs?: number
  /** 参数校验的字段级错误，通常只有 `kind === 'validation'` 时非空 */
  issues?: AmagiIssue[]
  /** 接口名：信封的 `meta.endpoint`（`bilibili.videoInfo` 这类），没有时是调用方给的方法名 */
  endpoint?: string
  /** 接口地址，只有 v6 兼容形状带；v7 契约不给，`meta.trace` 里的 URL 带签名参数不取 */
  requestUrl?: string
  /** 认得出的失败给的一句处置建议，认不出时没有 */
  advice?: string
}

/**
 * 业务错误类型
 */
export interface BusinessError {
  /** 错误消息 */
  message: string
  /** 错误名称 */
  name: string
  /** 调用栈信息 */
  stack: string
  /** 业务名称 */
  businessName: string
  /** 结构化诊断字段：接口类错误没有 JS 调用栈，改用键值对呈现 */
  diagnostics?: ErrorDiagnostic[]
  /** 自有属性转储（`util.inspect` 带 ANSI，已脱敏）；只有非 amagi 异常且带 message / name / stack 之外的自有属性时才有 */
  dump?: string
  /**
   * 响应体原文（已脱敏并截断）。只在响应体是纯文本 / HTML 时才有（反爬页、Argus 拦截）。
   *
   * 这种响应下诊断区那句说明必然是 amagi 的兜底句而不是平台说的话 ——
   * 平台究竟回了什么只在这里。对象形态的响应体一概不收，见 `collectRawBody`。
   * 有 `amagi` 时它印在诊断块的原文框里，否则单独一节。
   */
  rawBody?: string
}

/**
 * 结构化诊断条目
 */
export interface ErrorDiagnostic {
  /** 字段名 */
  label: string
  /** 字段值 */
  value: string
}

/**
 * 日志等级类型
 */
export type LogLevel = 'TRAC' | 'DEBU' | 'MARK' | 'INFO' | 'ERRO' | 'WARN' | 'FATA'

/**
 * 日志条目接口
 */
export interface LogEntry {
  /** 时间戳 */
  timestamp: string
  /** 日志等级 */
  level: LogLevel
  /** 日志内容 */
  message: string
  /** 原始日志字符串 */
  raw: string
}

/**
 * 适配器信息接口
 */
export interface AdapterInfo {
  name: string
  version: string
  protocol?: string
  platform?: string
  standard?: string
  [key: string]: unknown
}

/**
 * 错误处理组件属性接口
 * 定义错误处理组件的完整属性结构
 */
export interface HandlerErrorProps {
  /** 错误类型 */
  type: 'api_error' | 'internal_error' | 'business_error'
  /** 平台标识 */
  platform: string
  /** 错误对象 */
  error: BusinessError
  /** 方法名称 */
  method: string
  /** 时间戳 */
  timestamp: string
  /** 相关日志 */
  logs?: LogEntry[]
  /** 触发命令 */
  triggerCommand?: string
  /** 分享链接 */
  share_url?: string
  /** 模板类型 */
  templateType: string
  /** 模板名称 */
  templateName: string
}
