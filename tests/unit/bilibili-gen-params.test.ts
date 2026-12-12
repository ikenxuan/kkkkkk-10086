import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  config: { cookies: { bilibili: '' } },
  request: { timeout: 4321 },
  fetchLoginStatus: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  buildAmagiRequestConfig: vi.fn(),
  sign: vi.fn<(url: string | URL, cookie: string) => Promise<string>>(),
  require: vi.fn<(id: string) => unknown>()
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: mocks.config }))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  bilibiliFetcher: { fetchLoginStatus: mocks.fetchLoginStatus },
  buildAmagiRequestConfig: mocks.buildAmagiRequestConfig
}))
vi.mock('node:module', async importOriginal => {
  const actual = await importOriginal<typeof import('node:module')>()
  return {
    ...actual,
    createRequire: (filename: string | URL) =>
      String(filename).replaceAll('\\', '/').endsWith('/src/module/platform/bilibili/gen-params.ts')
        ? mocks.require
        : actual.createRequire(filename)
  }
})

describe('B8E B站签名加载与参数行为保持', () => {
  const apiURL = 'https://example.invalid/play'
  let subject: typeof import('../../src/module/platform/bilibili/gen-params')

  beforeEach(async () => {
    vi.resetModules()
    mocks.config.cookies.bilibili = 'bilibili'
    mocks.fetchLoginStatus.mockReset().mockResolvedValue({ data: { data: { vipStatus: 1 } } })
    mocks.buildAmagiRequestConfig.mockReset().mockReturnValue(mocks.request)
    mocks.sign.mockReset().mockResolvedValue('signed=1')
    mocks.require.mockReset().mockReturnValue({ wbi_sign: mocks.sign })
    subject = await import('../../src/module/platform/bilibili/gen-params')
  })

  afterEach(() => {
    vi.resetModules()
  })

  it('空 cookie 不查询、不加载签名、不签名', async () => {
    mocks.config.cookies.bilibili = ''
    await expect(subject.genParams(apiURL)).resolves.toBe('&platform=html5')
    expect(mocks.fetchLoginStatus).not.toHaveBeenCalled()
    expect(mocks.buildAmagiRequestConfig).not.toHaveBeenCalled()
    expect(mocks.require).not.toHaveBeenCalled()
    expect(mocks.sign).not.toHaveBeenCalled()
  })

  it.each([1, 0])('VIP=%i 的返回和先查询再签名顺序保持', async vipStatus => {
    mocks.fetchLoginStatus.mockResolvedValue({ data: { data: { vipStatus } } })
    await expect(subject.genParams(apiURL)).resolves.toBe(vipStatus === 1 ? '&fnval=16&fourk=1&signed=1' : '&qn=64&fnval=16')
    expect(mocks.fetchLoginStatus).toHaveBeenCalledExactlyOnceWith({}, mocks.request)
    expect(mocks.sign).toHaveBeenCalledExactlyOnceWith(apiURL, mocks.config.cookies.bilibili)
    expect(mocks.fetchLoginStatus.mock.invocationCallOrder[0]).toBeLessThan(mocks.sign.mock.invocationCallOrder[0]!)
    expect(mocks.require).toHaveBeenCalledExactlyOnceWith('@ikenxuan/amagi')
  })

  it('成功签名函数缓存，不缓存签名结果', async () => {
    expect(subject.getWbiSign()).toBe(mocks.sign)
    expect(subject.getWbiSign()).toBe(mocks.sign)
    await subject.genParams(apiURL)
    await subject.genParams(apiURL)
    expect(mocks.require).toHaveBeenCalledExactlyOnceWith('@ikenxuan/amagi')
    expect(mocks.sign).toHaveBeenCalledTimes(2)
    expect(mocks.fetchLoginStatus).toHaveBeenCalledTimes(2)
  })

  it('加载失败原样抛出且下次重新加载', () => {
    const failure = new Error('B8E 签名模块加载失败')
    mocks.require.mockImplementationOnce(() => { throw failure })
    let caught: unknown
    try {
      subject.getWbiSign()
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(failure)
    expect(subject.getWbiSign()).toBe(mocks.sign)
    expect(subject.getWbiSign()).toBe(mocks.sign)
    expect(mocks.require).toHaveBeenCalledTimes(2)
  })

  it('登录查询失败原样抛出，不开始签名', async () => {
    const failure = new Error('B8E 登录查询失败')
    mocks.fetchLoginStatus.mockRejectedValue(failure)
    await expect(subject.genParams(apiURL)).rejects.toBe(failure)
    expect(mocks.require).not.toHaveBeenCalled()
    expect(mocks.sign).not.toHaveBeenCalled()
  })

  it.each([1, 0])('VIP=%i 的签名失败继续原样抛出', async vipStatus => {
    const failure = new Error('B8E 签名失败')
    mocks.fetchLoginStatus.mockResolvedValue({ data: { data: { vipStatus } } })
    mocks.sign.mockRejectedValue(failure)
    await expect(subject.genParams(apiURL)).rejects.toBe(failure)
    expect(mocks.sign).toHaveBeenCalledTimes(1)
  })

  it.each([null, {}, { data: {} }, { data: { data: null } }])('异常登录响应 %j 仍在签名后抛出', async response => {
    mocks.fetchLoginStatus.mockResolvedValue(response)
    await expect(subject.genParams(apiURL)).rejects.toBeInstanceOf(TypeError)
    expect(mocks.sign).toHaveBeenCalledExactlyOnceWith(apiURL, mocks.config.cookies.bilibili)
  })
})
