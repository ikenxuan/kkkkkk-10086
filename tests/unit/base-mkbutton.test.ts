import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const version = vi.hoisted(() => ({
  BotName: 'TRSS-Yunzai',
  BotVersion: 'test-bot',
  version: 'test-plugin',
  pluginName: 'kkk',
  pluginPath: ''
}))

// 下面这组替身与 base-push-error-card.test.ts 相同：只为让 Base.ts 能静态加载，不碰宿主 lib/
vi.mock('../../src/module/utils/render/Render', () => ({ Render: vi.fn() }))
vi.mock('../../src/module/utils/config/Config', () => ({
  default: { cookies: {}, request: {}, pushlist: {}, upload: {}, app: {} },
  resolveProxy: () => false
}))
vi.mock('../../src/module/utils/Network/index', () => ({ Networks: class {}, baseHeaders: {} }))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  bilibiliFetcher: {},
  douyinFetcher: {},
  buildAmagiRequestConfig: vi.fn(() => ({}))
}))
vi.mock('../../src/runtime/config', () => ({ default: { masterQQ: [], master: [] } }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: version }))
vi.mock('../../src/module/utils/host/Common', () => ({ default: {} }))

import { Base } from '../../src/module/utils/host/Base'

/** `segment` 在全局声明里是必填，塞部分实现得先过一层 unknown */
const globalWithHost = globalThis as unknown as { segment?: unknown }
const originalSegment = globalWithHost.segment
// 照抄宿主 E:/Yunzai/lib/modules/oicq/index.js 的 button(...data)：每个实参是一行
const button = vi.fn((...data: unknown[]) => ({ type: 'button', data }))

beforeEach(() => {
  version.BotName = 'TRSS-Yunzai'
  button.mockClear()
  globalWithHost.segment = { button }
})

afterEach(() => {
  globalWithHost.segment = originalSegment
})

describe('Base#mkbutton（TRSS）', () => {
  it('二维数组：每个子数组展开成 segment.button 的一个实参（一行）', () => {
    const rows = [
      [{ text: '跳转到第x页', input: '#kkk选集 AbCdEf12 page:', send: false }],
      [{ text: '1', callback: '#kkk选集 AbCdEf12 1' }, { text: '2', callback: '#kkk选集 AbCdEf12 2' }],
      [{ text: '下一页', callback: '#kkk选集 AbCdEf12 page:2' }]
    ]

    const result = new Base().mkbutton(rows)

    expect(button).toHaveBeenCalledOnce()
    expect(button.mock.calls[0]).toHaveLength(3)
    expect(button.mock.calls[0]).toEqual(rows)
    expect(result).toEqual({ type: 'button', data: rows })
  })

  it('一维数组：整个数组仍是一行（既有调用点的行为不变）', () => {
    const row = [{ text: '第1集', callback: '第1集' }, { text: '第?集', input: '第' }]

    const result = new Base().mkbutton(row)

    expect(button).toHaveBeenCalledOnce()
    expect(button.mock.calls[0]).toEqual([row])
    expect(result).toEqual({ type: 'button', data: [row] })
  })

  it('mkMsg 把多行键盘挂在消息末尾', () => {
    const rows = [[{ text: '1', callback: 'a' }], [{ text: '2', callback: 'b' }]]

    const messages = new Base().mkMsg(['海报', '文字'], rows)

    expect(messages).toEqual(['海报', '文字', { type: 'button', data: rows }])
  })
})

describe('Base#mkbutton（非 TRSS）', () => {
  it('未知宿主返回 null、不调 segment.button', () => {
    version.BotName = 'unknown-host'

    expect(new Base().mkbutton([[{ text: '1', callback: 'a' }]])).toBeNull()
    expect(button).not.toHaveBeenCalled()
  })
})
