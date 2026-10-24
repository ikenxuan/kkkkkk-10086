import { afterEach, describe, expect, it, vi } from 'vitest'

const bootstrapMocks = vi.hoisted(() => {
  let resolveDirectoryCreation = (): void => {}
  let directoryCreation = Promise.resolve()
  // 每个用例一份未决的目录创建，上一个用例 resolve 过的 promise 不能带进下一个
  const resetDirectoryCreation = (): void => {
    directoryCreation = new Promise<void>(resolve => {
      resolveDirectoryCreation = resolve
    })
  }
  resetDirectoryCreation()
  return {
    mkdir: vi.fn(() => directoryCreation),
    loadApps: vi.fn(async () => ({ apps: {}, loadedFiles: [], failedFiles: [] })),
    initAllDatabases: vi.fn(async () => {}),
    installHostLoaderPatch: vi.fn(async () => ({ installed: false, restore: () => 'noop' as const })),
    resolveDirectoryCreation: () => resolveDirectoryCreation(),
    resetDirectoryCreation
  }
})

vi.mock('../../src/module/loader/host-loader-patch', () => ({
  installHostLoaderPatch: bootstrapMocks.installHostLoaderPatch
}))

vi.mock('../../src/module/loader/index', () => ({
  loadApps: bootstrapMocks.loadApps
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    tempDri: {
      images: '/tmp/kkkkkk-images/',
      video: '/tmp/kkkkkk-video/'
    },
    mkdir: bootstrapMocks.mkdir
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: { app: { APIServer: false } }
}))

vi.mock('../../src/module/db/index', () => ({
  initAllDatabases: bootstrapMocks.initAllDatabases
}))

// 只为挡掉 db / FFmpeg 那条重依赖链，顺序断言在 tests/contracts/bootstrap.test.ts 里
vi.mock('../../src/module/platform/live/preview', () => ({
  restoreLivePreviewQueue: vi.fn(async () => 0)
}))

describe('Task 3 bootstrap ordering', () => {
  afterEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    bootstrapMocks.installHostLoaderPatch.mockImplementation(async () => ({
      installed: false,
      restore: () => 'noop' as const
    }))
    bootstrapMocks.resetDirectoryCreation()
  })

  it('continues to load apps when loader patch diagnostics throw', async () => {
    const logError = vi.fn()
    globalThis.logger = {
      info: vi.fn(),
      error: logError,
      warn: vi.fn(() => { throw new Error('warn failed') }),
      red: (value: string) => value
    } as never
    bootstrapMocks.installHostLoaderPatch.mockImplementationOnce(async () => {
      logger.warn('unsupported host loader')
      return { installed: false, restore: () => 'noop' as const }
    })

    const entryPromise = import('../../src/index')
    bootstrapMocks.resolveDirectoryCreation()
    await entryPromise

    expect(bootstrapMocks.installHostLoaderPatch).toHaveBeenCalledOnce()
    expect(bootstrapMocks.loadApps).toHaveBeenCalledOnce()
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('宿主 loader 补丁'),
      expect.objectContaining({ message: 'warn failed' })
    )
  })

  it('waits for temporary directories before scanning apps', async () => {
    globalThis.logger = {
      info: vi.fn(),
      error: vi.fn(),
      red: (value: string) => value
    } as never

    const entryPromise = import('../../src/index')

    await vi.waitFor(() => {
      expect(bootstrapMocks.initAllDatabases).toHaveBeenCalledOnce()
      expect(bootstrapMocks.mkdir).toHaveBeenCalledTimes(2)
    })
    expect(bootstrapMocks.loadApps).not.toHaveBeenCalled()

    bootstrapMocks.resolveDirectoryCreation()
    await entryPromise

    expect(bootstrapMocks.loadApps).toHaveBeenCalledOnce()
  })
})
