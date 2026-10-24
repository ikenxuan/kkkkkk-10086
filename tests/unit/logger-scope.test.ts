import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { kkkLogger } from '../../src/module/utils/primitives/logger'
import { createLogContext } from '../../src/module/utils/ErrorHandler/log-context'

const globalWithHost = globalThis as unknown as { Bot?: unknown; logger?: unknown }

const originalBot = globalWithHost.Bot
const originalLogger = globalWithHost.logger

/** 装一个假 Bot.makeLog，返回它好断言参数 */
const stubHost = (): ReturnType<typeof vi.fn> => {
  const makeLog = vi.fn()
  globalWithHost.Bot = { makeLog }
  return makeLog
}

beforeEach(() => {
  globalWithHost.Bot = undefined
  globalWithHost.logger = undefined
})

afterEach(() => {
  if (originalBot === undefined) delete globalWithHost.Bot
  else globalWithHost.Bot = originalBot
  if (originalLogger === undefined) delete globalWithHost.logger
  else globalWithHost.logger = originalLogger
})

describe('kkkLogger 的模块上下文', () => {
  // 全仓 300 多处裸调用，签名一破全得改
  describe('向后兼容', () => {
    it('裸调用的参数一个字都不改', () => {
      const makeLog = stubHost()

      kkkLogger.info('宿主已就绪', 42)

      expect(makeLog).toHaveBeenCalledWith('info', ['宿主已就绪', 42], 'kkk')
    })

    it('七个级别都还在，且都能裸调用', () => {
      const makeLog = stubHost()

      for (const level of ['trace', 'debug', 'mark', 'info', 'warn', 'error', 'fatal'] as const) {
        kkkLogger[level]('一行')
      }

      expect(makeLog.mock.calls.map(call => call[0])).toEqual(
        ['trace', 'debug', 'mark', 'info', 'warn', 'error', 'fatal']
      )
      expect(makeLog.mock.calls.every(call => call[1][0] === '一行')).toBe(true)
    })

    it('宿主没就绪时仍回落到全局 logger', () => {
      const calls: Array<[string, unknown[]]> = []
      globalWithHost.logger = { info: (...args: unknown[]) => calls.push(['info', args]) }

      kkkLogger.info('宿主未就绪', 42)

      expect(calls).toEqual([['info', ['宿主未就绪', 42]]])
    })
  })

  describe('child 派生', () => {
    it('上下文以 [scope] 出现在消息体最前', () => {
      const makeLog = stubHost()

      kkkLogger.child('douyin').warn('取数失败')

      expect(makeLog).toHaveBeenCalledWith('warn', ['[douyin] 取数失败'], 'kkk')
    })

    it('LOG_ID 仍是 kkk，上下文不进它', () => {
      // 宿主 makeLogID 按 log_align 的长度居中补齐，默认 "  TRSSYz  " 只有 10 格：
      // kkk:bilibili 会被截成 kkk:bilib.，且每个上下文占的宽度都不同，正好毁掉那列对齐
      const makeLog = stubHost()

      kkkLogger.child('bilibili').info('一行')

      expect(makeLog.mock.calls.at(-1)?.[2]).toBe('kkk')
    })

    it('嵌套 child 用冒号连起来', () => {
      const makeLog = stubHost()

      kkkLogger.child('douyin').child('comments').info('拉取评论')

      expect(makeLog).toHaveBeenCalledWith('info', ['[douyin:comments] 拉取评论'], 'kkk')
    })

    it('派生出来的不影响根出口', () => {
      const makeLog = stubHost()
      const scoped = kkkLogger.child('douyin')

      scoped.info('带上下文')
      kkkLogger.info('不带上下文')

      expect(makeLog.mock.calls[0]?.[1]).toEqual(['[douyin] 带上下文'])
      expect(makeLog.mock.calls[1]?.[1]).toEqual(['不带上下文'])
    })

    it('首参不是字符串时上下文单独插一项', () => {
      const makeLog = stubHost()
      const error = new Error('boom')

      kkkLogger.child('render').error(error)

      expect(makeLog).toHaveBeenCalledWith('error', ['[render]', error], 'kkk')
    })

    it('前缀拼进首参，%s 占位符不错位', () => {
      // 独立插一项会让 util.format 拿 '[scope]' 当格式串，后面的 %s 全对不上
      const makeLog = stubHost()

      kkkLogger.child('douyin').info('清晰度 %s', '1080p')

      expect(makeLog).toHaveBeenCalledWith('info', ['[douyin] 清晰度 %s', '1080p'], 'kkk')
    })

    it('回落到全局 logger 时一样带上下文', () => {
      const calls: unknown[][] = []
      globalWithHost.logger = { warn: (...args: unknown[]) => calls.push(args) }

      kkkLogger.child('amagi').warn('api:error')

      expect(calls).toEqual([['[amagi] api:error']])
    })
  })

  describe('错误卡片的日志采集', () => {
    it('采到的那条也带上下文，否则卡片上分不出来源', async () => {
      globalWithHost.logger = { info: vi.fn(), warn: vi.fn() }
      const context = createLogContext()

      await context.run(() => {
        kkkLogger.child('bilibili').info('开始解析')
        kkkLogger.info('没有上下文的一条')
      })

      expect(context.logs().map(log => log.message)).toEqual([
        '[bilibili] 开始解析',
        '没有上下文的一条'
      ])
    })

    it('占位符在采集里也被正确展开', () => {
      globalWithHost.logger = { info: vi.fn() }
      const context = createLogContext()

      context.run(() => {
        kkkLogger.child('douyin').info('清晰度 %s', '1080p')
      })

      expect(context.logs().map(log => log.message)).toEqual(['[douyin] 清晰度 1080p'])
    })
  })
})
