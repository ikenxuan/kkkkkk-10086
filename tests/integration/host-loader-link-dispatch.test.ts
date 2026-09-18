import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { installHostLoaderPatch, type HostLoaderPatchResult } from '../../src/module/loader/host-loader-patch'

interface HostLoader {
  priority: unknown[]
  groupCD: Record<string, unknown>
  singleCD: Record<string, unknown>
  msgThrottle: Record<string, unknown>
  checkLimit: (event: HostEvent, config: GroupConfig) => boolean
  setLimit: (event: HostEvent, config: GroupConfig) => void
}

interface HostEvent {
  group?: { mute_left: number, all_muted: boolean, is_admin: boolean, is_owner: boolean }
  message?: unknown[]
  isPrivate?: boolean
  group_id: string
  user_id: string
  self_id: string
  raw_message: string
  msg: string
}

interface GroupConfig {
  singleCD: number
  groupCD?: number
}

const loaderUrl = new URL('../../../../lib/plugins/loader.js', import.meta.url).href
const descriptors = new Map<PropertyKey, PropertyDescriptor | undefined>()
let loader: HostLoader
let patchResult: HostLoaderPatchResult | undefined

beforeAll(async () => {
  const noOp = (): void => {}
  globalThis.Bot = {
    makeLog: noOp,
    fsStat: vi.fn(),
    sleep: vi.fn(),
    sleepTimeout: Symbol('sleepTimeout'),
    once: vi.fn(),
    String
  } as unknown as typeof Bot
  globalThis.logger = {
    trace: noOp,
    debug: noOp,
    info: noOp,
    warn: noOp,
    error: noOp,
    mark: noOp,
    red: String,
    cyan: String,
    blue: String,
    yellow: String,
    green: String
  } as unknown as typeof logger
  const previousCwd = process.cwd()
  process.chdir(new URL('../../../..', import.meta.url).pathname.replace(/^\/(?:([A-Za-z]:))/, '$1'))
  try {
    loader = (await import(loaderUrl)).default as HostLoader
  } finally {
    process.chdir(previousCwd)
  }
})

const restoreDescriptor = (key: PropertyKey): void => {
  const descriptor = descriptors.get(key)
  if (descriptor) Object.defineProperty(loader, key, descriptor)
  else delete (loader as unknown as Record<PropertyKey, unknown>)[key]
}

const clearBucket = (bucket: Record<string, unknown>): void => {
  for (const key of Object.keys(bucket)) delete bucket[key]
}

afterEach(() => {
  patchResult?.restore()
  patchResult = undefined
  restoreDescriptor('checkLimit')
  restoreDescriptor('setLimit')
  descriptors.clear()
  loader.priority.splice(0, loader.priority.length)
  clearBucket(loader.groupCD)
  clearBucket(loader.singleCD)
  clearBucket(loader.msgThrottle)
})

const makeEvent = (msg: string, rawMessage = msg): HostEvent => ({
  group: { mute_left: 0, all_muted: false, is_admin: false, is_owner: false },
  message: [{ type: 'text', text: msg }],
  group_id: 'integration-group',
  user_id: 'integration-user',
  self_id: 'integration-bot',
  raw_message: rawMessage,
  msg
})

describe('real host loader supported-link cooldown dispatch', () => {
  it('does not read or write singleCD for supported links, but keeps it for ordinary commands', () => {
    descriptors.set('checkLimit', Object.getOwnPropertyDescriptor(loader, 'checkLimit'))
    descriptors.set('setLimit', Object.getOwnPropertyDescriptor(loader, 'setLimit'))
    const originalCheckLimit = loader.checkLimit
    const originalSetLimit = loader.setLimit
    const supported = makeEvent('https://www.bilibili.com/video/BV1xx411c7mD')
    const ordinary = makeEvent('#普通命令')
    const config = { singleCD: 60_000 }
    const cooldownKey = `${supported.group_id}.${supported.user_id}`
    loader.singleCD[cooldownKey] = true

    const result = installHostLoaderPatch({ loader, warn: vi.fn() })
    if (result instanceof Promise) throw new Error('显式 loader 安装不应异步')
    patchResult = result
    expect(result.installed).toBe(true)
    expect(originalCheckLimit.call(loader, supported, config)).toBe(false)
    expect(loader.checkLimit(supported, config)).toBe(true)

    delete loader.singleCD[cooldownKey]
    originalSetLimit.call(loader, supported, config)
    expect(loader.singleCD[cooldownKey]).toBe(true)
    delete loader.singleCD[cooldownKey]
    loader.setLimit(supported, config)
    expect(loader.singleCD[cooldownKey]).toBeUndefined()

    loader.setLimit(ordinary, config)
    expect(loader.singleCD[cooldownKey]).toBe(true)
    expect(loader.checkLimit(ordinary, config)).toBe(false)
  })
})
