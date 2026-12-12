import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'

interface OneBotRequest {
  action: string
  params: Record<string, unknown>
  echo: string
}

interface OneBotResponse extends Record<string, unknown> {
  retcode: number
  data?: Record<string, unknown>
  msg?: string
  wording?: string
}

interface OneBotSocket extends Pick<EventEmitter, 'on' | 'off'> {
  readyState: number
  sendMsg: (request: OneBotRequest) => unknown
}

interface OneBotTarget {
  adapter: { name: string, echo: Map<string, ReturnType<typeof Promise.withResolvers<OneBotResponse>>> }
  ws: OneBotSocket
  sendApi: (action: string, params?: Record<string, unknown>) => Promise<unknown>
}

interface VideoScope {
  target: OneBotTarget
  socket: OneBotSocket
  kind: 'video' | 'video-file'
  live: boolean
}

interface WrapperRecord {
  target: OneBotTarget
  original: OneBotTarget['sendApi']
  wrapper: OneBotTarget['sendApi']
  scopes: number
}

// 旧代下载完成后才进入发送，scope 与实例包装不能随模块换代失效。
const STATE_KEY = Symbol.for('kkkkkk-10086.onebot-video')
const globalStore = globalThis as typeof globalThis & {
  [STATE_KEY]?: {
    storage: AsyncLocalStorage<VideoScope>
    wrappers: WeakMap<object, WrapperRecord>
    installations: number
  }
}
const state = globalStore[STATE_KEY] ??= {
  storage: new AsyncLocalStorage<VideoScope>(),
  wrappers: new WeakMap<object, WrapperRecord>(),
  installations: 0
}

const oneBotTarget = (target: unknown): OneBotTarget | undefined => {
  if (!target || typeof target !== 'object') return
  const bot = target as Partial<OneBotTarget>
  if (bot.adapter?.name !== 'OneBotv11' || !(bot.adapter.echo instanceof Map)) return
  if (!bot.ws || typeof bot.ws.readyState !== 'number' || typeof bot.ws.sendMsg !== 'function' ||
    typeof bot.ws.on !== 'function' || typeof bot.ws.off !== 'function' || typeof bot.sendApi !== 'function') return
  return bot as OneBotTarget
}

const restore = (record: WrapperRecord): void => {
  if (state.installations === 0 && record.scopes === 0 && record.target.sendApi === record.wrapper) {
    record.target.sendApi = record.original
  }
}

const wrap = (target: OneBotTarget): WrapperRecord => {
  const existing = state.wrappers.get(target)
  if (existing) {
    if (target.sendApi === existing.original) target.sendApi = existing.wrapper
    return existing
  }
  const record: WrapperRecord = {
    target,
    original: target.sendApi,
    scopes: 0,
    wrapper: function (this: OneBotTarget, ...args) {
      const scope = state.storage.getStore()
      const [action, params] = args
      const isVideo = scope?.kind === 'video' && action === 'send_msg' && params &&
        ('group_id' in params || 'user_id' in params) && !('guild_id' in params || 'channel_id' in params) &&
        Array.isArray(params.message) && params.message.some(segment => segment?.type === 'video')
      const isVideoFile = scope?.kind === 'video-file' && (action === 'upload_group_file' || action === 'upload_private_file')
      if (!scope?.live || scope.target !== target || scope.socket !== target.ws || this !== target ||
        !params || (!isVideo && !isVideoFile)) return record.original.apply(this, args)

      const socket = scope.socket
      const echo = randomUUID()
      const request = { action, params, echo }
      if (socket.readyState !== 1) return Promise.reject(Bot.makeError('连接已断开', request))
      const pending = Promise.withResolvers<OneBotResponse>()
      let settled = false
      const finish = (settle: () => void): void => {
        if (settled) return
        settled = true
        target.adapter.echo.delete(echo)
        socket.off('close', onClose)
        settle()
      }
      const onClose = (): void => finish(() => pending.reject(Bot.makeError('连接已断开', request)))
      target.adapter.echo.set(echo, {
        promise: pending.promise,
        resolve: response => finish(() => pending.resolve(response)),
        reject: error => finish(() => pending.reject(error))
      })
      socket.on('close', onClose)
      try {
        socket.sendMsg(request)
      } catch (error) {
        finish(() => pending.reject(error))
      }
      return pending.promise.then(response => {
        if (response.retcode !== 0 && response.retcode !== 1) {
          throw Bot.makeError(response.msg || response.wording || '', request, { error: response })
        }
        const data = response.data
        return data
          ? new Proxy(response, {
            get: (value, prop) => Reflect.get(data, prop) ?? Reflect.get(value, prop)
          })
          : response
      })
    }
  }
  state.wrappers.set(target, record)
  target.sendApi = record.wrapper
  return record
}

export function installOneBotVideoBridge (): () => void {
  state.installations++
  for (const value of Object.values(Bot)) {
    const target = oneBotTarget(value)
    if (target) wrap(target)
  }
  const onConnect = (event: { bot?: unknown }): void => {
    const target = oneBotTarget(event.bot)
    if (target) wrap(target)
  }
  Bot.addListener('connect', onConnect)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    Bot.off('connect', onConnect)
    state.installations--
    for (const value of Object.values(Bot)) {
      if (!value || typeof value !== 'object') continue
      const record = state.wrappers.get(value)
      if (record) restore(record)
    }
  }
}

export async function withOneBotVideoScope<T> (
  target: unknown,
  kind: 'video' | 'video-file',
  operation: () => T | PromiseLike<T>
): Promise<T> {
  const bot = oneBotTarget(target)
  if (!bot) return await operation()
  const record = wrap(bot)
  const scope: VideoScope = { target: bot, socket: bot.ws, kind, live: true }
  record.scopes++
  try {
    return await state.storage.run(scope, operation)
  } finally {
    scope.live = false
    record.scopes--
    restore(record)
  }
}
