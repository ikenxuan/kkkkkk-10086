import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createLoginSettler, LoginWatchStopped } from '../../src/module/platform/common/login-session'

const doubles = vi.hoisted(() => ({
  getAmagiClient: vi.fn(),
  buildAmagiRequestConfig: vi.fn(),
  Render: vi.fn(),
  readImageBytes: vi.fn(),
  mkdir: vi.fn(),
  modify: vi.fn(),
  writeFileSync: vi.fn()
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  getAmagiClient: doubles.getAmagiClient,
  buildAmagiRequestConfig: doubles.buildAmagiRequestConfig
}))
vi.mock('../../src/module/utils/config/Config', () => ({ default: { modify: doubles.modify } }))
vi.mock('../../src/module/utils/host/Common', () => ({ default: { tempDri: { default: '/tmp/kkk' }, mkdir: doubles.mkdir } }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: doubles.Render }))
vi.mock('../../src/module/utils/render/image-payload', () => ({
  readImageBytes: doubles.readImageBytes
}))
vi.mock('node:fs', () => ({ default: { writeFileSync: doubles.writeFileSync } }))

const { dylogin } = await import('../../src/module/platform/douyin/login')

const logs = { info: vi.fn(), mark: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

const setup = () => {
  const reply = vi.fn(async (_message: unknown, _quote?: boolean) => ({ message_id: 'login-message' }))
  const recallMsg = vi.fn(async () => {})
  const event = { reply, bot: { recallMsg } } as unknown as Parameters<typeof createLoginSettler>[0]
  return { login: createLoginSettler(event, '[测试登录]'), event, reply, recallMsg }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-13T00:00:00Z'))
  vi.stubGlobal('logger', logs)
  vi.stubGlobal('Bot', undefined)
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('createLoginSettler 冻结契约', () => {
  it('S1：非成功终态先到者保留，close 才执行', async () => {
    const { login } = setup()
    const first = vi.fn(async () => {})
    const second = vi.fn(async () => {})
    const fallback = vi.fn(async () => {})
    login.stop(first)
    login.stop(second)
    expect(first).not.toHaveBeenCalled()
    await login.close(fallback)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
    expect(fallback).not.toHaveBeenCalled()
  })

  it('S2：在途成功覆盖已选终态', async () => {
    const { login } = setup()
    const timeout = vi.fn(async () => {})
    const success = vi.fn(async () => {})
    login.stop(timeout)
    expect(() => login.succeed(success)).toThrow(LoginWatchStopped)
    expect(success).not.toHaveBeenCalled()
    await login.close(timeout)
    expect(success).toHaveBeenCalledTimes(1)
    expect(timeout).not.toHaveBeenCalled()
  })

  it('S3：stopWatch 先 abort 再抛带完整 logTag 的哨兵', () => {
    const { login } = setup()
    const task = vi.fn(async () => {})
    expect(() => login.stopWatch(task)).toThrow(new LoginWatchStopped('[测试登录] login watch stopped'))
    expect(login.signal.aborted).toBe(true)
    expect(task).not.toHaveBeenCalled()
  })

  it('S4：180 秒二维码在 110000ms 当场撤回，close 回复原超时句', async () => {
    const { login, event, reply, recallMsg } = setup()
    await login.tracker.send('二维码')
    expect(login.armScan(180)).toEqual({ ms: 110000, expiresHint: '此二维码 110 秒内有效，请及时扫码登录。' })
    await vi.advanceTimersByTimeAsync(109999)
    expect(recallMsg).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(recallMsg).toHaveBeenCalledExactlyOnceWith(event, 'login-message')
    expect(reply).toHaveBeenCalledTimes(1)
    await login.close(login.handleTimeout)
    expect(reply).toHaveBeenLastCalledWith('登录超时！二维码已失效！', true)
  })

  it('S5：重复 armScan 只留一只 timer', () => {
    const { login } = setup()
    login.armScan(180)
    login.armScan(60)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('S6：已 stop 时拒绝扫码，不置 scanned、不清现存 timer', () => {
    const { login } = setup()
    login.armScan(180)
    login.stop(async () => {})
    expect(login.acceptScanned()).toBe(false)
    expect(login.scanned).toBe(false)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('S6b：第一次扫码更新活值并清 timer，重复扫码返回 false', () => {
    const { login } = setup()
    login.armScan(180)
    expect(login.scanned).toBe(false)
    expect(login.acceptScanned()).toBe(true)
    expect(login.scanned).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(login.acceptScanned()).toBe(false)
  })

  it('S7：已 stop 后 beginChallenge 抛哨兵，不扫码、不撤回', async () => {
    const { login, recallMsg } = setup()
    await login.tracker.send('二维码')
    login.stop(async () => {})
    await expect(login.beginChallenge()).rejects.toThrow(LoginWatchStopped)
    expect(login.scanned).toBe(false)
    expect(recallMsg).not.toHaveBeenCalled()
  })

  it('S8：到点撤回未决时 finish 不发最终回复', async () => {
    const { login, reply, recallMsg } = setup()
    const pending = Promise.withResolvers<void>()
    recallMsg.mockReturnValueOnce(pending.promise)
    await login.tracker.send('二维码')
    login.armScan(180)
    vi.advanceTimersByTime(110000)
    const finished = login.finish('最终结论')
    await vi.advanceTimersByTimeAsync(0)
    expect(reply).not.toHaveBeenCalledWith('最终结论', true)
    pending.resolve()
    await finished
    expect(reply).toHaveBeenLastCalledWith('最终结论', true)
  })

  it('S8b：finish 等待的是已发起的那次撤回，不另撤一次后提前回复', async () => {
    const { login, reply, recallMsg } = setup()
    const pending = Promise.withResolvers<void>()
    recallMsg.mockReturnValueOnce(pending.promise)
    await login.tracker.send('二维码')
    login.armScan(180)
    vi.advanceTimersByTime(110000)
    expect(recallMsg).toHaveBeenCalledTimes(1)
    const finished = login.finish('最终结论')
    await vi.advanceTimersByTimeAsync(0)
    expect(recallMsg).toHaveBeenCalledTimes(1)
    expect(reply).toHaveBeenCalledTimes(1)
    pending.resolve()
    await finished
    expect(reply).toHaveBeenLastCalledWith('最终结论', true)
    expect(recallMsg).toHaveBeenCalledTimes(1)
  })

  it('S8c：人工构造 pendingRecall 未决时 bail 仍先发提示', async () => {
    const { login, reply } = setup()
    const pending = Promise.withResolvers<void>()
    // 合成收口次序样本，不代表超时后还能进入验证的业务路径。
    const recallAll = vi.spyOn(login.tracker, 'recallAll').mockReturnValueOnce(pending.promise)
    login.armScan(180)
    vi.advanceTimersByTime(110000)
    expect(recallAll).toHaveBeenCalledTimes(1)
    const bailed = login.bail('验证退出')
    expect(reply).toHaveBeenCalledExactlyOnceWith('验证退出', true)
    pending.resolve()
    await bailed
    expect(recallAll).toHaveBeenCalledTimes(2)
  })

  it('S9：空 settle 使用 fallback，已有 settle 不使用 fallback', async () => {
    const empty = setup().login
    const emptyFallback = vi.fn(async () => {})
    await empty.close(emptyFallback)
    expect(emptyFallback).toHaveBeenCalledTimes(1)

    const occupied = setup().login
    const task = vi.fn(async () => {})
    const fallback = vi.fn(async () => {})
    occupied.stop(task)
    await occupied.close(fallback)
    expect(task).toHaveBeenCalledTimes(1)
    expect(fallback).not.toHaveBeenCalled()
  })

  it('S9b：空和非空 settle 的 close 都先清 timer，之后不再撤回', async () => {
    for (const occupied of [false, true]) {
      const { login, recallMsg } = setup()
      const task = vi.fn(async () => { expect(vi.getTimerCount()).toBe(0) })
      await login.tracker.send('二维码')
      login.armScan(180)
      if (occupied) login.stop(task)
      await login.close(task)
      expect(task).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(110000)
      expect(recallMsg).not.toHaveBeenCalled()
    }
  })

  it('S10：settleCrash 忽略哨兵，其它异常仅登记首个 task 且不 abort', async () => {
    const { login } = setup()
    const ignored = vi.fn(async () => {})
    const fallback = vi.fn(async () => {})
    login.settleCrash(new LoginWatchStopped('[测试登录] login watch stopped'), ignored)
    await login.close(fallback)
    expect(ignored).not.toHaveBeenCalled()
    expect(fallback).toHaveBeenCalledTimes(1)

    const crashed = setup().login
    const first = vi.fn(async () => {})
    const second = vi.fn(async () => {})
    crashed.settleCrash(new Error('第一次异常'), first)
    crashed.settleCrash(new Error('第二次异常'), second)
    expect(first).not.toHaveBeenCalled()
    expect(crashed.signal.aborted).toBe(false)
    await crashed.close(fallback)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
    expect(fallback).toHaveBeenCalledTimes(1)

    const stopped = setup().login
    const stoppedTask = vi.fn(async () => {})
    stopped.stop(stoppedTask)
    stopped.settleCrash(new Error('终态后的异常'), second)
    await stopped.close(fallback)
    expect(stoppedTask).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
  })

  it('S11：handleLoginError 保留 logTag 与通用失败原句', async () => {
    const { login, reply } = setup()
    const error = new Error('会话失败')
    await login.handleLoginError(error)
    expect(logs.error).toHaveBeenCalledWith('[测试登录] 登录流程出错', error)
    expect(reply).toHaveBeenCalledExactlyOnceWith('登录过程出错，请查看控制台日志', true)
  })

  it('S12：failed 允许处理器正常返回，不 abort、不抢占 fallback', async () => {
    const { login } = setup()
    const error = { kind: 'param', code: 'PARAM_INVALID', message: '验证码错误' }
    const state = { phase: 'failed', error } as Parameters<typeof login.onState>[0]
    const handleFailure = vi.fn(() => {})
    const fallback = vi.fn(async () => {})
    expect(() => login.onState(state, handleFailure, '抖音')).not.toThrow()
    expect(handleFailure).toHaveBeenCalledExactlyOnceWith(error)
    expect(login.signal.aborted).toBe(false)
    await login.close(fallback)
    expect(fallback).toHaveBeenCalledTimes(1)
  })
})

describe('dylogin 入口异常收口', () => {
  it('S13：getAmagiClient 抛错仍返回 true 并发送通用失败句', async () => {
    const { event, reply } = setup()
    const error = new Error('客户端初始化失败')
    doubles.getAmagiClient.mockImplementationOnce(() => { throw error })
    await expect(dylogin(event)).resolves.toBe(true)
    expect(logs.error).toHaveBeenCalledWith('[抖音登录] 登录流程出错', error)
    expect(reply).toHaveBeenCalledExactlyOnceWith('登录过程出错，请查看控制台日志', true)
  })

  it('S14：免责声明发送抛错仍收口，退出时摘掉监听器', async () => {
    const { event, reply } = setup()
    const error = new Error('免责声明发送失败')
    const on = vi.fn()
    const off = vi.fn()
    const qrcode = vi.fn()
    doubles.getAmagiClient.mockReturnValueOnce({ events: { on, off }, douyin: { login: { qrcode } } })
    reply.mockRejectedValueOnce(error)
    await expect(dylogin(event)).resolves.toBe(true)
    expect(on).toHaveBeenCalledTimes(1)
    expect(off).toHaveBeenCalledWith('session:error', on.mock.calls[0]?.[1])
    expect(qrcode).not.toHaveBeenCalled()
    expect(logs.error).toHaveBeenCalledWith('[抖音登录] 登录流程出错', error)
    expect(reply).toHaveBeenCalledTimes(2)
    expect(reply).toHaveBeenLastCalledWith('登录过程出错，请查看控制台日志', true)
  })
})
