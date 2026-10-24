/**
 * 扫码登录地址解析的护栏。
 *
 * 这三个函数决定二维码里写的 host，而错了的症状是「扫了没反应」——手机连不上，
 * 插件侧一条日志都不会有。所以把三件 review 看不出来的事钉在这里：
 *
 * - **192.168/10 必须排在 172.16-31 之前**。Docker 网桥的 `172.17.0.1` 自己就是私网地址，
 *   只判「是不是私网」会把它当合法候选，而手机根本连不上那块网桥。
 * - **公网 IP 回显服务要逐个试**，且只认 IPv4：有些服务在故障时回 HTML 或 IPv6，
 *   原样塞进二维码等于给出一个必然失败的地址。
 * - **取不到公网 IP 要回落局域网**，不是回落空串或 `null`——那会拼出 `http://:4567`。
 */
import os from 'node:os'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const configMock = vi.hoisted(() => ({
  app: {} as { qrLoginAddrType?: string, qrLoginExternalAddr?: string }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/primitives/logger', () => ({
  kkkLogger: { debug: vi.fn(), warn: vi.fn(), mark: vi.fn(), info: vi.fn(), error: vi.fn() }
}))

const { getLocalIP, getPublicIP, resolveQrLoginHost } = await import('../../src/module/server/address')

/**
 * 造一份 `os.networkInterfaces()` 的返回值，按给定顺序排列网卡。
 * @param entries 网卡名 → 地址列表（`internal` 省略时按外部网卡算）
 * @returns 可直接喂给 spy 的网卡表
 */
const interfaces = (
  entries: Array<[string, Array<{ address: string, family?: string, internal?: boolean }>]>
): ReturnType<typeof os.networkInterfaces> => Object.fromEntries(
  entries.map(([name, addresses]) => [
    name,
    addresses.map(item => ({
      address: item.address,
      family: item.family ?? 'IPv4',
      internal: item.internal ?? false,
      netmask: '255.255.255.0',
      mac: '00:00:00:00:00:00',
      cidr: null
    }))
  ])
) as ReturnType<typeof os.networkInterfaces>

/**
 * 让 `fetch` 按顺序返回给定结果，`null` 表示这一跳抛网络错误。
 * @param results 每次调用的结果：字符串为 200 响应体，数字为状态码，null 为抛错
 * @returns 装上去的替身，便于断言调用次数
 */
const stubFetch = (results: Array<string | number | null>) => {
  let call = 0
  const fetchMock = vi.fn(async () => {
    const result = results[call++] ?? null
    if (result === null) throw new Error('network down')
    if (typeof result === 'number') return { ok: false, status: result, text: async () => '' } as Response
    return { ok: true, status: 200, text: async () => result } as Response
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  configMock.app = {}
})

describe('getLocalIP', () => {
  it('Docker 网桥排在前面时仍然挑 192.168 的那块网卡', () => {
    // 这一条就是 172.17.0.1 的回归：它落在 172.16-31 里，单判「是不是私网」会直接选中它
    vi.spyOn(os, 'networkInterfaces').mockReturnValue(interfaces([
      ['vEthernet (WSL)', [{ address: '172.17.0.1' }]],
      ['Wi-Fi', [{ address: '192.168.1.5' }]]
    ]))

    expect(getLocalIP()).toBe('192.168.1.5')
  })

  it('没有 192.168/10 时才用 172.16-31', () => {
    vi.spyOn(os, 'networkInterfaces').mockReturnValue(interfaces([
      ['eth0', [{ address: '172.20.3.4' }]]
    ]))

    expect(getLocalIP()).toBe('172.20.3.4')
  })

  it('172.15 与 172.32 不算私网，落到第一个候选上', () => {
    // 边界两侧各一个：写成 `startsWith('172.')` 会把这两个都当私网
    vi.spyOn(os, 'networkInterfaces').mockReturnValue(interfaces([
      ['eth0', [{ address: '172.15.0.9' }]],
      ['eth1', [{ address: '172.32.0.9' }]]
    ]))

    expect(getLocalIP()).toBe('172.15.0.9')
  })

  it('跳过 IPv6 与回环网卡', () => {
    vi.spyOn(os, 'networkInterfaces').mockReturnValue(interfaces([
      ['lo', [{ address: '127.0.0.1', internal: true }]],
      ['eth0', [{ address: 'fe80::1', family: 'IPv6' }, { address: '10.0.0.8' }]]
    ]))

    expect(getLocalIP()).toBe('10.0.0.8')
  })

  it('一块外部网卡都没有时回落 127.0.0.1', () => {
    // 回落成空串会让调用点拼出 `http://:4567`
    vi.spyOn(os, 'networkInterfaces').mockReturnValue(interfaces([
      ['lo', [{ address: '127.0.0.1', internal: true }]]
    ]))

    expect(getLocalIP()).toBe('127.0.0.1')
  })
})

describe('getPublicIP', () => {
  it('第一个服务就返回 IPv4 时不再试后面的', async () => {
    const fetchMock = stubFetch(['203.0.113.7\n'])

    expect(await getPublicIP()).toBe('203.0.113.7')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('抛错与非 200 都往下一个服务试', async () => {
    // 名单里只有三个回显服务，所以这里最多给三个结果，多给的那个永远取不到
    const fetchMock = stubFetch([null, 503, '198.51.100.9'])

    expect(await getPublicIP()).toBe('198.51.100.9')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('回了非 IPv4 的同样往下试', async () => {
    // 这两跳服务活着、状态码也是 200，只有 isIPv4 能把它们挡下来
    const fetchMock = stubFetch(['2001:db8::1', '<html>502 Bad Gateway</html>', '198.51.100.9'])

    expect(await getPublicIP()).toBe('198.51.100.9')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('全部服务都不可用时返回 null', async () => {
    stubFetch([null, null, null])

    expect(await getPublicIP()).toBeNull()
  })

  it('每一跳都带超时信号', async () => {
    // 没有 signal 的 fetch 在服务无响应时会一直挂着，命令侧就永远不回复
    const fetchMock = stubFetch(['203.0.113.7'])
    await getPublicIP()

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })
})

describe('resolveQrLoginHost', () => {
  beforeEach(() => {
    vi.spyOn(os, 'networkInterfaces').mockReturnValue(interfaces([
      ['Wi-Fi', [{ address: '192.168.1.5' }]]
    ]))
  })

  it('默认（局域网）直接用本机 IP，不发请求', async () => {
    const fetchMock = stubFetch(['203.0.113.7'])

    expect(await resolveQrLoginHost()).toBe('192.168.1.5')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('选了外部地址但手填了地址时就用手填的那个', async () => {
    configMock.app = { qrLoginAddrType: 'external', qrLoginExternalAddr: '  example.com  ' }
    const fetchMock = stubFetch(['203.0.113.7'])

    expect(await resolveQrLoginHost()).toBe('example.com')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('选了外部地址又没填时自动取公网 IP', async () => {
    configMock.app = { qrLoginAddrType: 'external', qrLoginExternalAddr: '' }
    stubFetch(['203.0.113.7'])

    expect(await resolveQrLoginHost()).toBe('203.0.113.7')
  })

  it('公网 IP 取不到时回落局域网地址', async () => {
    configMock.app = { qrLoginAddrType: 'external' }
    stubFetch([null, null, null])

    expect(await resolveQrLoginHost()).toBe('192.168.1.5')
  })
})
