import { kkkLogger } from '@/module/utils/primitives/logger'
import { getRuntime, type DisposerEntry } from './runtime'

/**
 * 登记一处模块级副作用的撤销函数。
 *
 * 重名覆盖而不是追加：同一个模块在新一代里重新求值时会再调一次这里，
 * 追加的话旧代那条会留在表上，下次重载被调第二次。
 *
 * 不是每个模块都要登记 —— 只有「重新求值也撤不掉」的那种才要。
 * 靠 `strategy.name` 去重的注册表（如 `ErrorHandler/strategy.ts`）重复注册是替换，
 * 不需要 disposer。
 * @param name 登记名，同名覆盖
 * @param dispose 撤销函数，允许返回 Promise
 */
export const registerDisposer = (name: string, dispose: () => unknown): void => {
  const runtime = getRuntime()
  runtime.disposers.set(name, { name, dispose, generation: runtime.generation })
}

/**
 * 撤销并清空登记表。
 *
 * 逆序执行：后登记的多半依赖先登记的（补丁装在队列之后，就该先撤补丁），
 * 顺序撤会让后者在前者已经消失的前提下跑。
 *
 * 每一条都单独收口 —— 一条撤不掉不能挡住其余的，否则一次失败就把整张表卡死，
 * 之后每次重载都从同一条开始崩。
 * @returns 成功与失败的条数
 */
export const runDisposers = async (): Promise<{ disposed: number, failed: number }> => {
  const runtime = getRuntime()
  const entries: DisposerEntry[] = [...runtime.disposers.values()].reverse()
  runtime.disposers.clear()

  let disposed = 0
  let failed = 0
  for (const entry of entries) {
    try {
      await entry.dispose()
      disposed++
    } catch (error) {
      failed++
      kkkLogger.error(`[热重载] 撤销副作用失败：${entry.name}`, error)
    }
  }
  return { disposed, failed }
}

/** 当前登记的副作用名，给诊断和测试读 */
export const listDisposers = (): string[] => [...getRuntime().disposers.keys()]
