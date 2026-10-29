import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'

import type { ProxyConfig, ResolvedProxy } from '../../src/types/config'

/**
 * `getHeaders` 的探测预算。
 *
 * 第一组只验构造函数的取值，不发请求：`headersTimeout` 原来是 `getHeaders` 里写死的
 * `timeout: 3000`，而且它排在 `...config` 之后，把 `getConfig()` 已经设好的
 * `this.timeout` 盖掉 —— 调用方传什么都无效。
 */
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { request: {} },
  resolveProxy: (proxy: ProxyConfig | undefined): ResolvedProxy =>
    proxy?.switch
      ? { host: proxy.host, port: Number(proxy.port), protocol: proxy.protocol, auth: proxy.auth }
      : false
}))

// 重试间隔是真实 setTimeout（1+2+3 秒），这里只数请求次数，不等它
vi.mock('../../src/module/utils/Network/errors', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/module/utils/Network/errors')>(),
  delay: async () => {}
}))

const { Networks } = await import('../../src/module/utils/Network/client')

/**
 * 在回环地址起一个固定应答的服务，跑完即关
 * @param status 应答状态码
 * @param location 3xx 时的 Location 头
 * @param run 拿到服务地址后执行的探测
 * @returns 服务收到的请求次数与探测结果
 */
const withLocalServer = async (
  status: number,
  location: string | undefined,
  run: (url: string) => Promise<string>
): Promise<{ hits: number, result: string }> => {
  let hits = 0
  const server = createServer((_req, res) => {
    hits++
    res.writeHead(status, location ? { Location: location } : {})
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    const result = await run(`http://127.0.0.1:${port}/abc`)
    return { hits, result }
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

describe('Networks 的探测预算', () => {
  it('maxRetries: 0 不再被兜底成 3', () => {
    // `data.maxRetries || 3` 会把「一次就够，别重试」静默变成 3 次重试
    expect(new Networks({ url: 'https://example.com/a', maxRetries: 0 }).maxRetries).toBe(0)
  })

  it('不传时保持原来的 3 次重试与 3 秒探测', () => {
    const networks = new Networks({ url: 'https://example.com/a' })

    // 探体积的调用点现在一律显式传 0，吃这个默认值的是 request() 那十几处取数与下载
    expect(networks.maxRetries).toBe(3)
    expect(networks.headersTimeout).toBe(3000)
  })

  it('headersTimeout 与 timeout 各走各的', () => {
    const networks = new Networks({ url: 'https://example.com/a', timeout: 30000, headersTimeout: 8000 })

    expect(networks.timeout).toBe(30000)
    expect(networks.headersTimeout).toBe(8000)
  })
})

describe('Networks#getLocation 的请求次数', () => {
  it('302 一次拿到 Location', async () => {
    const { hits, result } = await withLocalServer(302, 'https://www.bilibili.com/video/BV1hop411c7mD', url =>
      new Networks({ url }).getLocation())

    expect(hits).toBe(1)
    expect(result).toBe('https://www.bilibili.com/video/BV1hop411c7mD')
  })

  it('200 过不了 3xx 校验且不是 ERR_BAD_REQUEST，重试满 3 次后回显入参', async () => {
    let input = ''
    const { hits, result } = await withLocalServer(200, undefined, url => {
      input = url
      return new Networks({ url }).getLocation()
    })

    expect(hits).toBe(4)
    expect(result).toBe(input)
  })

  it('404 是 ERR_BAD_REQUEST，不重试', async () => {
    const { hits } = await withLocalServer(404, undefined, url => new Networks({ url }).getLocation())

    expect(hits).toBe(1)
  })
})
