import { runWithRequestGuard } from '../Network/request-guard.js';
const DEFAULT_REACTION_TIMEOUT_MS = 10_000;
/** 写成 Record 而不是 switch：漏一个状态是编译期缺键错误，不会静默落进某个分支。 */
const REACTION_TRANSITIONS = {
    queued: { to: 'EYES' },
    processing: { from: 'EYES', to: 'PROCESSING' },
    succeeded: { from: 'PROCESSING', to: 'SUCCESS' },
    failed: { from: 'PROCESSING', to: 'ERROR' }
};
const applyReactionState = async (manager, state, terminalDelayMs, signal) => {
    const { from, to } = REACTION_TRANSITIONS[state];
    if (from === undefined) {
        await manager.add(to, signal);
        return;
    }
    await manager.replace(from, to, terminalDelayMs, signal);
};
/** 把远端表情更新串行化，同时让它们留在解析主链路之外。 */
export const createEmojiParseReactionPort = (manager, options = {}) => {
    const terminalDelayMs = options.terminalDelayMs ?? 0;
    const timeoutMs = options.timeoutMs ?? DEFAULT_REACTION_TIMEOUT_MS;
    let sequence;
    return {
        setState(state) {
            const update = async () => {
                try {
                    await runWithRequestGuard(signal => applyReactionState(manager, state, terminalDelayMs, signal), { timeoutMs, maxRetries: 0 });
                }
                catch {
                    // 内存里的 coordinator 才是权威，表情回应尽力而为。
                }
            };
            sequence = sequence === undefined ? update() : sequence.then(update);
            return sequence;
        }
    };
};
