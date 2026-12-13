import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginContextDouble } from '../helpers/plugin-context'
import type { CommandEvent } from '../../src/types/message'

const config = vi.hoisted(() => ({
  app: { videoTool: true, defaulttool: true, priority: 500 },
  douyin: {} as { switch?: boolean, douyintool?: boolean }
}))
const DouyinPushPreviewMock = vi.hoisted(() => vi.fn())

vi.mock('../../src/module/utils/config/Config', () => ({ default: config }))
vi.mock('../../src/module/utils/ErrorHandler/index', () => ({ wrapWithErrorHandler: (fn: () => unknown) => async () => await fn() }))

// 真实模块会顺着 Base / Render / amagi 去要宿主 lib/config；本文件只测开关判断，不该走到渲染
vi.mock('../../src/module/platform/douyin/push/push-preview', () => ({
  DouyinPushPreview: DouyinPushPreviewMock
}))

vi.mock('../../src/module/utils/primitives/logger', () => ({
  kkkLogger: { mark: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

Object.assign(globalThis, { plugin: PluginContextDouble as unknown as typeof plugin })

const { kkkTestPush: TestPushApp } = await import('../../src/apps/testPush')

const SWITCH_OFF_REPLY = '抖音解析开关未开启'

/** 不带链接的作品命令：越过开关后停在「缺链接」那一句，不构造 DouyinPushPreview */
const runCommand = async () => {
  const reply = vi.fn()
  const event = { msg: '#测试抖音作品推送', user_id: 'master', self_id: 'bot', reply }
  const app = Object.assign(new TestPushApp(), { e: event })
  const handled = await app.testDouyinPush(event as unknown as CommandEvent)
  return { handled, reply }
}

describe('testPush 抖音解析开关：新键 switch 优先、旧键 douyintool 兜底，与 tools 同口径', () => {
  beforeEach(() => {
    DouyinPushPreviewMock.mockClear()
  })

  it.each([
    { name: 'switch: true 压过 douyintool: false → 放行', douyin: { switch: true, douyintool: false } },
    { name: '只有旧键 douyintool: true → 放行', douyin: { douyintool: true } }
  ])('$name', async ({ douyin }) => {
    config.douyin = douyin
    const { handled, reply } = await runCommand()

    expect(handled).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('请在命令后提供对应的作品链接')
    expect(reply).not.toHaveBeenCalledWith(SWITCH_OFF_REPLY)
    expect(DouyinPushPreviewMock).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'switch: false 压过 douyintool: true → 拒绝', douyin: { switch: false, douyintool: true } },
    { name: '两个键都缺 → 拒绝', douyin: {} }
  ])('$name', async ({ douyin }) => {
    config.douyin = douyin
    const { handled, reply } = await runCommand()

    expect(handled).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith(SWITCH_OFF_REPLY)
    expect(DouyinPushPreviewMock).not.toHaveBeenCalled()
  })
})
