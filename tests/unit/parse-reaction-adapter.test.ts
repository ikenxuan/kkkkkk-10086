import { describe, expect, it, vi } from 'vitest'

import { createEmojiParseReactionPort } from '../../src/module/utils/parse/parse-reaction-adapter'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

const deferred = <T>(): Deferred<T> => {
  let resolveDeferred!: (value: T) => void
  const promise = new Promise<T>(resolve => {
    resolveDeferred = resolve
  })
  return { promise, resolve: resolveDeferred }
}

describe('createEmojiParseReactionPort', () => {
  it('serializes the queued, processing, and terminal reactions without blocking the caller', async () => {
    const queued = deferred<boolean>()
    const calls: string[] = []
    const manager = {
      add: vi.fn(async (emoji: unknown) => {
        calls.push(`add:${String(emoji)}`)
        return await queued.promise
      }),
      replace: vi.fn(async (from: unknown, to: unknown) => {
        calls.push(`replace:${String(from)}->${String(to)}`)
        return true
      })
    }
    const port = createEmojiParseReactionPort(manager, { terminalDelayMs: 0 })

    const queuedState = port.setState('queued')
    const processingState = port.setState('processing')
    const successState = port.setState('succeeded')

    expect(manager.add).toHaveBeenCalledWith('EYES')
    expect(manager.replace).not.toHaveBeenCalled()

    queued.resolve(true)
    await Promise.all([queuedState, processingState, successState])

    // 顺序就是用户看到的那三格：排队中的 EYES 必须先落地，PROCESSING 才能顶掉它。
    expect(calls).toEqual([
      'add:EYES',
      'replace:EYES->PROCESSING',
      'replace:PROCESSING->SUCCESS'
    ])
    expect(manager.replace).toHaveBeenNthCalledWith(1, 'EYES', 'PROCESSING', 0)
    expect(manager.replace).toHaveBeenNthCalledWith(2, 'PROCESSING', 'SUCCESS', 0)
  })

  it('defaults the replacement delay to zero so no two reactions coexist', async () => {
    const manager = {
      add: vi.fn(async () => true),
      replace: vi.fn(async () => true)
    }
    const port = createEmojiParseReactionPort(manager)

    await Promise.all([
      port.setState('queued'),
      port.setState('processing'),
      port.setState('succeeded')
    ])

    expect(manager.add).toHaveBeenCalledWith('EYES')
    expect(manager.replace).toHaveBeenNthCalledWith(1, 'EYES', 'PROCESSING', 0)
    expect(manager.replace).toHaveBeenNthCalledWith(2, 'PROCESSING', 'SUCCESS', 0)
  })

  it('continues to the later states when the queued reaction fails', async () => {
    const manager = {
      add: vi.fn(async () => await Promise.reject(new Error('unsupported adapter'))),
      replace: vi.fn(async () => true)
    }
    const port = createEmojiParseReactionPort(manager, { terminalDelayMs: 0 })

    await Promise.all([
      port.setState('queued'),
      port.setState('processing'),
      port.setState('failed')
    ])

    expect(manager.replace).toHaveBeenNthCalledWith(1, 'EYES', 'PROCESSING', 0)
    expect(manager.replace).toHaveBeenNthCalledWith(2, 'PROCESSING', 'ERROR', 0)
  })

  it('times out a stuck queued reaction before applying the later states', async () => {
    const manager = {
      add: vi.fn(() => new Promise<boolean>(() => {})),
      replace: vi.fn(async () => true)
    }
    const port = createEmojiParseReactionPort(manager, {
      terminalDelayMs: 0,
      timeoutMs: 20
    })

    const updates = Promise.all([
      port.setState('queued'),
      port.setState('processing'),
      port.setState('failed')
    ])
    const settled = await Promise.race([
      updates.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 200))
    ])

    expect(settled).toBe(true)
    expect(manager.replace).toHaveBeenNthCalledWith(1, 'EYES', 'PROCESSING', 0)
    expect(manager.replace).toHaveBeenNthCalledWith(2, 'PROCESSING', 'ERROR', 0)
  })
})
