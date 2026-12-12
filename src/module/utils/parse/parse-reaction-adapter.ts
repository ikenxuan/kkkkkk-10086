import type { EmojiReactionManager, EmojiType } from '@/module/utils/host/emoji-reaction'
import type { ParseReactionPort, ParseReactionState } from './ParseCoordinator'
import { runWithRequestGuard } from '@/module/utils/Network/request-guard'

type ReactionManager = Pick<EmojiReactionManager, 'add' | 'replace'>

export interface EmojiParseReactionOptions {
  /** 每次替换里旧表情在新表情落地后还留多久 —— 不止终态那一步。0 = 任何时刻只有一个表情。 */
  terminalDelayMs?: number
  /** 单次远端表情更新最多能占用串行队列多久。 */
  timeoutMs?: number
}

const DEFAULT_REACTION_TIMEOUT_MS = 10_000

/** 写成 Record 而不是 switch：漏一个状态是编译期缺键错误，不会静默落进某个分支。 */
const REACTION_TRANSITIONS: Record<ParseReactionState, { from?: EmojiType, to: EmojiType }> = {
  queued: { to: 'EYES' },
  processing: { from: 'EYES', to: 'PROCESSING' },
  succeeded: { from: 'PROCESSING', to: 'SUCCESS' },
  failed: { from: 'PROCESSING', to: 'ERROR' }
}

const applyReactionState = async (
  manager: ReactionManager,
  state: ParseReactionState,
  terminalDelayMs: number,
  signal: AbortSignal
): Promise<void> => {
  const { from, to } = REACTION_TRANSITIONS[state]

  if (from === undefined) {
    await manager.add(to, signal)
    return
  }

  await manager.replace(from, to, terminalDelayMs, signal)
}

/** 把远端表情更新串行化，同时让它们留在解析主链路之外。 */
export const createEmojiParseReactionPort = (
  manager: ReactionManager,
  options: EmojiParseReactionOptions = {}
): ParseReactionPort => {
  const terminalDelayMs = options.terminalDelayMs ?? 0
  const timeoutMs = options.timeoutMs ?? DEFAULT_REACTION_TIMEOUT_MS
  let sequence: Promise<void> | undefined

  return {
    setState (state) {
      const update = async (): Promise<void> => {
        try {
          await runWithRequestGuard(
            signal => applyReactionState(manager, state, terminalDelayMs, signal),
            { timeoutMs, maxRetries: 0 }
          )
        } catch {
          // 内存里的 coordinator 才是权威，表情回应尽力而为。
        }
      }

      sequence = sequence === undefined ? update() : sequence.then(update)
      return sequence
    }
  }
}
