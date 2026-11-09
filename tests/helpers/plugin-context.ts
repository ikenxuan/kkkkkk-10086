/**
 * 宿主 `plugin` 上下文方法的替身，语义对照宿主 fa0a404 的 `E:\Yunzai\lib\plugins\plugin.js:86-131`：
 * `stateArr[conKey][type] = this.e`、同 type 再设会清掉旧的、超时后按 `timeout` 文案回话
 * （空串时 `reply` 因 `!msg` 直接返回 false，即静默超时）。
 *
 * 做成共享 helper 是因为选集类用例要断言「上下文有没有被 finish」「超时有没有回话」，
 * 在每个测试文件里各手搓一份 stateArr，语义漂移了没人发现。
 */
export interface ContextEvent {
  self_id?: unknown
  group_id?: unknown
  user_id?: unknown
  reply?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

const SymbolTimeout = Symbol('Timeout')

type StoredContext = ContextEvent & { [SymbolTimeout]?: ReturnType<typeof setTimeout> }

const stateArr: Record<string, Record<string, StoredContext>> = {}

export class PluginContextDouble {
  name = 'your-plugin'
  e!: ContextEvent

  constructor (options: Record<string, unknown> = {}) {
    Object.assign(this, options)
  }

  reply (msg: unknown = '', quote = false, data: Record<string, unknown> = {}): unknown {
    if (!this.e?.reply || !msg) return false
    return this.e.reply(msg, quote, data)
  }

  conKey (isGroup = false): string {
    return `${this.name}.${String(this.e.self_id)}.${String(isGroup ? this.e.group_id : this.e.user_id)}`
  }

  setContext (type: string, isGroup?: boolean, time = 120, timeout = '操作超时已取消'): ContextEvent {
    const key = this.conKey(isGroup)
    stateArr[key] ??= {}
    const oldContext = stateArr[key][type]
    if (oldContext) clearTimeout(oldContext[SymbolTimeout])

    const context: StoredContext = this.e
    stateArr[key][type] = context
    if (time) {
      context[SymbolTimeout] = setTimeout(() => {
        if (stateArr[key]?.[type] !== context) return
        delete stateArr[key][type]
        if (!Object.keys(stateArr[key]).length) delete stateArr[key]
        this.reply(timeout, true)
      }, time * 1000)
    }
    return context
  }

  getContext (type?: string, isGroup?: boolean): unknown {
    if (type) return stateArr[this.conKey(isGroup)]?.[type]
    return stateArr[this.conKey(isGroup)]
  }

  finish (type: string, isGroup?: boolean): void {
    const key = this.conKey(isGroup)
    const context = stateArr[key]?.[type]
    if (context) {
      clearTimeout(context[SymbolTimeout])
      delete stateArr[key][type]
      if (!Object.keys(stateArr[key]).length) delete stateArr[key]
    }
  }
}

export const resetPluginContexts = (): void => {
  for (const key of Object.keys(stateArr)) {
    for (const context of Object.values(stateArr[key] ?? {})) clearTimeout(context[SymbolTimeout])
    delete stateArr[key]
  }
}

/** dispatchWithContext 只依赖宿主 plugin 基类的这两个方法，接口收窄到此以便传真实的 app 类 */
interface ContextHolder {
  getContext: (type?: string, isGroup?: boolean) => unknown
}

/**
 * 按宿主 fa0a404 的 `loader.js:253-266` 调上下文：handler 接收原事件，实例的 `this.e` 是新消息。
 * `ret ||=` 取得首个真值后不再调用后续 handler；有上下文时，只有 `'continue'` 会让宿主继续派发。
 * 此 helper 的 undefined 既可能表示无上下文，也可能来自 handler 无返回值；后一种情况宿主仍结束派发。
 */
export const dispatchWithContext = async (
  AppClass: new () => ContextHolder,
  e: ContextEvent
): Promise<unknown> => {
  const app = Object.assign(new AppClass(), { e })
  const context = {
    ...(app.getContext() as Record<string, ContextEvent> | undefined),
    ...(app.getContext(undefined, true) as Record<string, ContextEvent> | undefined)
  }
  if (Object.keys(context).length === 0) return undefined
  let ret: unknown
  for (const fnc of Object.keys(context)) {
    const handler = (app as unknown as Record<string, (original: ContextEvent) => Promise<unknown>>)[fnc]
    ret ||= await handler!.call(app, context[fnc]!)
  }
  return ret
}
