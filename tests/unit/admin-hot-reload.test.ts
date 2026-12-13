import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { reloadPlugin } from '@/module/hot-reload/index'
import type { CommandEvent } from '@/types/message'

vi.mock('@/module/utils/config/Config', () => ({
  default: new Proxy({}, { get: (_target, prop) => prop === 'app' ? { removeCache: true } : {} })
}))
vi.mock('@/module/utils/render/Render', () => ({ Render: vi.fn() }))
vi.mock('@/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', version: 'test', pluginName: 'kkkkkk-10086' }
}))
vi.mock('@/module/utils/host/Common', () => ({ default: { tempDri: { images: 'C:/cache/images', video: 'C:/cache/video' } } }))
vi.mock('@/module/utils/media/image-helper', () => ({ resolveImageSendMode: vi.fn(() => 'url') }))
vi.mock('@/module/platform/douyin/parse/danmaku-ass', () => ({ DEFAULT_DANMAKU_TEMP_DIR: 'C:/cache/danmaku' }))

/** 不加载宿主基类，避免构造测试 app 时触碰宿主。 */
class PluginDouble {
  constructor (options: Record<string, unknown> = {}) {
    Object.assign(this, options)
  }
}

const reloadPluginMock = vi.fn<typeof reloadPlugin>()
const reply = vi.fn<NonNullable<CommandEvent['reply']>>()
let admin: InstanceType<typeof import('@/apps/admin').kkkAdmin>
let event: CommandEvent

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  vi.stubGlobal('plugin', PluginDouble)
  vi.stubGlobal('logger', {
    trace: vi.fn(), debug: vi.fn(), mark: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn()
  })
  vi.doMock('@/module/hot-reload/index', () => ({ reloadPlugin: reloadPluginMock }))

  const { kkkAdmin: KkkAdmin } = await import('@/apps/admin')
  admin = new KkkAdmin()
  event = { msg: '#kkk重载', isPrivate: true, isGroup: false, reply }
})

afterEach(() => {
  vi.doUnmock('@/module/hot-reload/index')
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('kkkAdmin 热重载回话', () => {
  it('撤过副作用后失败会要求重启', async () => {
    reloadPluginMock.mockResolvedValue({
      ok: false,
      generation: 1,
      disposed: 0,
      failed: 0,
      tornDown: true,
      reason: 'x'
    })

    expect(await admin.hotReload(event)).toBe(false)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('重载失败，部分服务已停止，请重启 Bot（x）（第 1 代）')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 1 代'])
  })

  it('前置失败保留原失败回话', async () => {
    reloadPluginMock.mockResolvedValue({
      ok: false,
      generation: 0,
      disposed: 0,
      failed: 0,
      tornDown: false,
      reason: 'x'
    })

    expect(await admin.hotReload(event)).toBe(false)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('重载失败：x')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual([])
  })

  it('命令表回滚单独说明新旧混用', async () => {
    reloadPluginMock.mockResolvedValue({
      ok: true,
      generation: 1,
      disposed: 0,
      failed: 0,
      tornDown: true,
      host: { status: 'rolledBack', registered: 2, reason: 'x' }
    })

    expect(await admin.hotReload(event)).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('重载失败，命令表回滚到旧版本，与新版服务混用，请重启 Bot（x）（第 1 代）')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 1 代'])
    expect(reply).not.toHaveBeenCalledWith(expect.stringContaining('已重载到第'))
  })

  it('TRSS 重建成功保留原回话', async () => {
    reloadPluginMock.mockResolvedValue({
      ok: true,
      generation: 1,
      disposed: 0,
      failed: 0,
      tornDown: true,
      host: { status: 'reloaded', registered: 2 }
    })

    expect(await admin.hotReload(event)).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('已重载到第 1 代，撤销 0 处副作用\n命令表已重建（2 个 app），新增或改名的命令已生效；重载会累计加载模块，建议重启 Bot 释放内存')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 1 代'])
  })

  it('TRSS 中途失败保留宿主状态提示', async () => {
    reloadPluginMock.mockResolvedValue({
      ok: true,
      generation: 1,
      disposed: 0,
      failed: 0,
      tornDown: true,
      host: { status: 'failed', registered: 2, reason: 'x' }
    })

    expect(await admin.hotReload(event)).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('已重载到第 1 代，撤销 0 处副作用\n命令表重建中途出错（x），宿主状态可能不一致，建议重启 Bot')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 1 代'])
  })

  it('unchanged 保留原未重建回话', async () => {
    reloadPluginMock.mockResolvedValue({
      ok: true,
      generation: 1,
      disposed: 0,
      failed: 0,
      tornDown: true,
      host: { status: 'unchanged', registered: 2 }
    })

    expect(await admin.hotReload(event)).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('已重载到第 1 代，撤销 0 处副作用\n命令表未重建（未执行），新增或改名的命令仍需重启 Bot 才生效')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 1 代'])
  })

  it('新 admin 声明自己会解释换类后果', async () => {
    reloadPluginMock.mockResolvedValueOnce({
      ok: true,
      generation: 1,
      disposed: 0,
      failed: 0,
      tornDown: true,
      host: { status: 'reloaded', registered: 2 }
    })

    expect(await admin.hotReload(event)).toBe(true)
    expect(reloadPluginMock).toHaveBeenCalledWith({ callerExplainsSwap: true })
    expect(reloadPluginMock).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('已重载到第 1 代，撤销 0 处副作用\n命令表已重建（2 个 app），新增或改名的命令已生效；重载会累计加载模块，建议重启 Bot 释放内存')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 1 代'])
  })

  it('Miao 换类成功说明定时任务仍是旧代', async () => {
    reloadPluginMock.mockResolvedValueOnce({
      ok: true,
      generation: 1,
      disposed: 0,
      failed: 0,
      tornDown: true,
      host: { status: 'reloaded', swapped: true, registered: 2 }
    })

    expect(await admin.hotReload(event)).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('已重载到第 1 代，撤销 0 处副作用\n命令处理已换到新代（2 个 app）；定时任务仍是旧代，改了推送相关的代码要重启 Bot')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 1 代'])
  })

  it('换类构造失败说明旧命令与新服务混用', async () => {
    reloadPluginMock.mockResolvedValueOnce({
      ok: true,
      generation: 1,
      disposed: 0,
      failed: 0,
      tornDown: true,
      host: { status: 'failed', hostUntouched: true, registered: 2, reason: 'x' }
    })

    expect(await admin.hotReload(event)).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('已重载到第 1 代，撤销 0 处副作用\n命令处理没换到新代（x），仍按旧命令表工作，与新版服务混用，请重启 Bot')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 1 代'])
    expect(reply).not.toHaveBeenCalledWith(expect.stringContaining('宿主状态可能不一致'))
  })

  it.each([
    { name: '前置拒绝', reason: '当前运行时不支持热重载' },
    { name: '安装失败', reason: '代次钩子未就位，请重启 Bot' },
    { name: '忙碌', reason: '已有一次重载正在进行，请稍后再试' }
  ])('A1 $name 不把历史第 7 代当成本次换代', async ({ reason }) => {
    reloadPluginMock.mockResolvedValueOnce({
      ok: false,
      generation: 7,
      disposed: 0,
      failed: 0,
      tornDown: false,
      reason
    })

    expect(await admin.hotReload(event)).toBe(false)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith(`重载失败：${reason}`)
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual([])
    expect(reloadPluginMock).toHaveBeenCalledTimes(1)
    expect(reloadPluginMock).toHaveBeenCalledWith({ callerExplainsSwap: true })
  })

  it('A2 普通重建保留撤销失败计数，本次代数与累计建议各一次', async () => {
    reloadPluginMock.mockResolvedValueOnce({
      ok: true,
      generation: 7,
      disposed: 3,
      failed: 2,
      tornDown: true,
      host: { status: 'reloaded', registered: 4 }
    })

    expect(await admin.hotReload(event)).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith('已重载到第 7 代，撤销 3 处副作用，2 处撤销失败（详见日志）\n命令表已重建（4 个 app），新增或改名的命令已生效；重载会累计加载模块，建议重启 Bot 释放内存')
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 7 代'])
    expect(reloadPluginMock).toHaveBeenCalledTimes(1)
    expect(reloadPluginMock).toHaveBeenCalledWith({ callerExplainsSwap: true })
  })

  it.each<{
    name: string
    host: Awaited<ReturnType<typeof reloadPlugin>>['host']
    expected: string
  }>([
    {
      name: 'unchanged',
      host: { status: 'unchanged', registered: 2, reason: '命令表形状未变化' },
      expected: '已重载到第 7 代，撤销 3 处副作用\n命令表未重建（命令表形状未变化），新增或改名的命令仍需重启 Bot 才生效'
    },
    {
      name: 'unsupported',
      host: { status: 'unsupported', registered: 0, reason: '宿主没有重建接口' },
      expected: '已重载到第 7 代，撤销 3 处副作用\n命令表未重建（宿主没有重建接口），新增或改名的命令仍需重启 Bot 才生效'
    },
    {
      name: '无 host',
      host: undefined,
      expected: '已重载到第 7 代，撤销 3 处副作用\n命令表未重建（未执行），新增或改名的命令仍需重启 Bot 才生效'
    }
  ])('A2 $name 保留具体原因且不追加笼统建议', async ({ host, expected }) => {
    reloadPluginMock.mockResolvedValueOnce({
      ok: true,
      generation: 7,
      disposed: 3,
      failed: 0,
      tornDown: true,
      host
    })

    expect(await admin.hotReload(event)).toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledWith(expected)
    expect(String(reply.mock.calls[0]?.[0]).match(/第 \d+ 代/g) ?? []).toEqual(['第 7 代'])
    expect(reloadPluginMock).toHaveBeenCalledTimes(1)
    expect(reloadPluginMock).toHaveBeenCalledWith({ callerExplainsSwap: true })
  })
})
