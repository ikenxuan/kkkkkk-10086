import { MAX_MEDIA_TASK_TIMEOUT_MS } from './media-tasks'
import { withDownloadBucket } from '@/module/utils/Network/DownloadBudget'
import {
  isParseSucceeded,
  isParseUnresolved,
  ParseUnresolvedSignal,
  type ParseAttempt
} from './parse-outcome'
import {
  ParseScheduler,
  type ParseSchedulerSnapshot,
  type ParseTask
} from './ParseScheduler'

export type ParseScopeType = 'group' | 'private'

export interface ParseScope {
  type: ParseScopeType
  id: string | number
}

export type ParseTarget =
  | {
    type: 'url'
    value: string
  }
  | {
    type: 'work-id'
    value: string
  }

export interface ParseJobIdentity {
  platform: string
  target: ParseTarget
  scope: ParseScope
  /** 只参与排队准入，不参与 fingerprint 去重。 */
  owner?: string | number
}

export type ParseReactionState = 'queued' | 'processing' | 'succeeded' | 'failed'

export interface ParseReactionPort {
  setState: (state: ParseReactionState) => void | PromiseLike<void>
}

export interface ParseCoordinatorOptions {
  concurrency?: number | (() => number)
  /** 整次解析的硬预算，默认 {@link DEFAULT_PARSE_TIMEOUT_MS}；这是最外层守卫，传得比 MAX_MEDIA_TASK_TIMEOUT_MS 小等于作废内层预算。 */
  timeoutMs?: number
}

// 下载支线可合法跑满 MAX_MEDIA_TASK_TIMEOUT_MS，之后还有上传/发送/清理；这只是余量不是第二个业务预算，留太多会让死掉的解析长期占并发位
const PARSE_DISPATCH_HEADROOM_MS = 120_000

// 不变量：外层守卫必须严格晚于内层最重支线放弃，否则表情先翻 ERROR 而视频随后照发、指纹提前摘除、并发提前释放。只允许写成「内层上限 + 收尾余量」，要调就调 PARSE_DISPATCH_HEADROOM_MS，不要换成字面量
export const DEFAULT_PARSE_TIMEOUT_MS = MAX_MEDIA_TASK_TIMEOUT_MS + PARSE_DISPATCH_HEADROOM_MS

const FINGERPRINT_VERSION = 'parse:v1:'

const requiredText = (value: string | number, label: string): string => {
  const normalized = String(value).trim()
  if (normalized.length === 0) {
    throw new TypeError(`${label} must not be empty`)
  }
  return normalized
}

const normalizePlatform = (platform: string): string => (
  requiredText(platform, 'platform').toLowerCase()
)

const normalizeUrl = (value: string): string => {
  const source = requiredText(value, 'target URL')
  let url: URL

  try {
    url = new URL(source)
  } catch {
    throw new TypeError('target URL must be an absolute HTTP or HTTPS URL')
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError('target URL must use HTTP or HTTPS')
  }

  url.hash = ''
  url.searchParams.sort()
  return url.href
}

const normalizeTarget = (target: ParseTarget): readonly [ParseTarget['type'], string] => {
  if (target.type === 'url') {
    return [target.type, normalizeUrl(target.value)]
  }

  if (target.type === 'work-id') {
    return [target.type, requiredText(target.value, 'work ID')]
  }

  throw new TypeError('target type must be url or work-id')
}

const normalizeScope = (scope: ParseScope): readonly [ParseScopeType, string] => {
  if (scope.type !== 'group' && scope.type !== 'private') {
    throw new TypeError('scope type must be group or private')
  }

  return [scope.type, requiredText(scope.id, 'scope ID')]
}

export const createParseFingerprint = (identity: ParseJobIdentity): string => {
  const normalized = [
    normalizePlatform(identity.platform),
    ...normalizeTarget(identity.target),
    ...normalizeScope(identity.scope)
  ]

  return `${FINGERPRINT_VERSION}${JSON.stringify(normalized)}`
}

const ignoreReactionFailure = (): void => {}

const notifyReaction = (
  port: ParseReactionPort | undefined,
  state: ParseReactionState
): void => {
  if (port === undefined) return

  try {
    Promise.resolve(port.setState(state)).catch(ignoreReactionFailure)
  } catch {
    // 表情只是状态提示，调度器才是权威
  }
}

export class ParseCoordinator {
  private readonly scheduler: ParseScheduler

  constructor (options: ParseCoordinatorOptions = {}) {
    this.scheduler = new ParseScheduler({
      concurrency: options.concurrency,
      // 不把 undefined 传下去：ParseScheduler 会退到 guard 的 60s，那是单次网络请求的尺度
      timeoutMs: options.timeoutMs ?? DEFAULT_PARSE_TIMEOUT_MS
    })
  }

  submit<T> (
    identity: ParseJobIdentity,
    task: ParseTask<ParseAttempt<T>>,
    reaction?: ParseReactionPort
  ): Promise<T> {
    const fingerprint = createParseFingerprint(identity)

    // withDownloadBucket 必须套在任务闭包里面：run() 在任务真正开始时进入，排队后启动的任务才继承得到桶上下文；两层闭包都要把 signal 接住往里递，'queued' 只能走 onEnqueue，去重命中的一方进不来所以不会重复发
    return this.scheduler.submit(fingerprint, async signal => await withDownloadBucket(identity.platform, async () => {
      notifyReaction(reaction, 'processing')

      try {
        const result = await task(signal)
        if (isParseUnresolved(result)) throw new ParseUnresolvedSignal(result)
        if (!isParseSucceeded(result)) {
          throw new TypeError('parse task must return an explicit parse outcome')
        }
        notifyReaction(reaction, 'succeeded')
        return result.value as T
      } catch (error) {
        notifyReaction(reaction, 'failed')
        throw error
      }
    }), identity.owner, () => notifyReaction(reaction, 'queued'))
  }

  getSnapshot (): ParseSchedulerSnapshot {
    return this.scheduler.getSnapshot()
  }
}

// 协调器实例归 apps/tools.ts 所有，runtime-report 不能反向引 apps 层（成环且触发命令注册），所以由 tools.ts 主动登记。
let activeCoordinator: ParseCoordinator | undefined

export const setActiveParseCoordinator = (coordinator: ParseCoordinator | undefined): void => {
  activeCoordinator = coordinator
}

/** 返回 undefined 表示还没有协调器登记（如只加载 utils 层的单测），诊断卡据此写「未初始化」而不是画一排 0。 */
export const getParseCoordinatorSnapshot = (): ParseSchedulerSnapshot | undefined =>
  activeCoordinator?.getSnapshot()
