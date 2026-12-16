import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_REQUEST_TIMEOUT_MS, RequestTimeoutError } from '../Network/request-guard.js';
export class ParseQueueCapacityError extends Error {
    scope;
    limit;
    code = 'ERR_PARSE_QUEUE_CAPACITY';
    constructor(scope, limit) {
        super(`Parse queue ${scope} capacity of ${limit} was reached`);
        this.scope = scope;
        this.limit = limit;
        this.name = 'ParseQueueCapacityError';
    }
}
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_MAX_QUEUED = 10;
const DEFAULT_MAX_QUEUED_PER_OWNER = 3;
// 下载支线可合法跑满 MAX_MEDIA_TASK_TIMEOUT_MS，之后还有上传/发送/清理；这只是余量不是第二个业务预算，留太多会让死掉的解析长期占并发位
export const PARSE_DISPATCH_HEADROOM_MS = 120_000;
const normalizeOwner = (owner) => {
    if (typeof owner === 'number')
        return Number.isFinite(owner) ? String(owner) : undefined;
    if (typeof owner !== 'string')
        return undefined;
    const normalized = owner.trim();
    return normalized === '' ? undefined : normalized;
};
class ProcessingBudget {
    duration;
    controller = new AbortController();
    consumed = 0;
    resumedAt = Date.now();
    exclusions = 0;
    timer;
    ended = false;
    constructor(duration) {
        this.duration = duration;
        this.arm();
    }
    remaining() {
        return Math.max(0, this.duration - this.consumed - (this.exclusions === 0 ? Date.now() - this.resumedAt : 0));
    }
    check() {
        if (!this.ended && this.remaining() === 0)
            this.controller.abort(new RequestTimeoutError(this.duration));
        this.controller.signal.throwIfAborted();
    }
    extend(remaining) {
        if (this.ended)
            return false;
        if (remaining > this.remaining()) {
            this.duration += remaining - this.remaining();
            if (this.exclusions === 0)
                this.arm();
        }
        return true;
    }
    exclude() {
        this.controller.signal.throwIfAborted();
        if (this.ended)
            return () => { };
        this.check();
        if (this.exclusions++ === 0) {
            this.consumed += Date.now() - this.resumedAt;
            clearTimeout(this.timer);
        }
        return () => {
            if (this.ended || --this.exclusions > 0)
                return;
            this.resumedAt = Date.now();
            this.arm();
        };
    }
    run(operation, parentSignal) {
        return new Promise((resolve, reject) => {
            const signal = this.controller.signal;
            const parentAbort = () => this.controller.abort(parentSignal?.reason);
            const finish = () => {
                this.ended = true;
                clearTimeout(this.timer);
                signal.removeEventListener('abort', abort);
                parentSignal?.removeEventListener('abort', parentAbort);
            };
            const abort = () => {
                finish();
                reject(signal.reason);
            };
            signal.addEventListener('abort', abort, { once: true });
            parentSignal?.addEventListener('abort', parentAbort, { once: true });
            if (parentSignal?.aborted)
                parentAbort();
            Promise.resolve().then(() => {
                this.check();
                return operation();
            }).then(value => {
                if (this.ended)
                    return;
                this.check();
                finish();
                resolve(value);
            }).catch(error => {
                if (this.ended)
                    return;
                try {
                    this.check();
                }
                catch (expired) {
                    error = expired;
                }
                finish();
                reject(error);
            });
        });
    }
    arm() {
        clearTimeout(this.timer);
        if (this.duration === Infinity)
            return;
        this.timer = setTimeout(() => this.controller.abort(new RequestTimeoutError(this.duration)), this.remaining());
    }
}
// 旧代下载完成后仍须找到同一任务令牌和预算，存储不能随模块换代重建。
const TASK_SCOPE_KEY = Symbol.for('kkkkkk-10086.parse.task-scope');
const globalStore = globalThis;
const taskStorage = globalStore[TASK_SCOPE_KEY] ??= new AsyncLocalStorage();
export const beginTaskResponsibility = () => {
    const task = taskStorage.getStore()?.task;
    if (!task)
        return () => { };
    task.count++;
    let released = false;
    return () => {
        if (released)
            return;
        released = true;
        task.count--;
        task.releaseSlot();
    };
};
export const withVideoWait = async (operation) => {
    const scope = taskStorage.getStore();
    const release = beginTaskResponsibility();
    const resumes = [];
    try {
        if (scope?.totalBudget)
            resumes.push(scope.totalBudget.exclude());
        if (scope?.videoBudget && scope.videoBudget !== scope.totalBudget)
            resumes.push(scope.videoBudget.exclude());
        return await operation();
    }
    finally {
        for (const resume of resumes)
            resume();
        release();
    }
};
export const getVideoBudgetRemainingMs = () => taskStorage.getStore()?.videoBudget?.remaining();
export const runWithProcessingBudget = (operation, timeoutMs, parentSignal, kind = 'independent') => {
    const budget = new ProcessingBudget(timeoutMs);
    const current = taskStorage.getStore();
    const scope = kind === 'total'
        ? { ...current, totalBudget: budget }
        : { ...current, videoBudget: kind === 'video' ? budget : undefined };
    const resume = timeoutMs === Infinity ? current?.totalBudget?.exclude() : undefined;
    return taskStorage.run(scope, () => budget.run(() => operation(budget.controller.signal, Date.now() + budget.remaining()), parentSignal)).finally(resume);
};
export class ParseScheduler {
    concurrency;
    maxQueued;
    maxQueuedPerOwner;
    timeoutMs;
    allowDeadlineRegistration;
    onState;
    queue = [];
    pending = new Map();
    queuedByOwner = new Map();
    running = 0;
    constructor(options = {}) {
        const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
        if (typeof concurrency !== 'function' && (!Number.isInteger(concurrency) || concurrency < 1)) {
            throw new RangeError('concurrency must be a positive integer');
        }
        const maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED;
        if (!Number.isInteger(maxQueued) || maxQueued < 0) {
            throw new RangeError('maxQueued must be a non-negative integer');
        }
        const maxQueuedPerOwner = options.maxQueuedPerOwner ?? DEFAULT_MAX_QUEUED_PER_OWNER;
        if (!Number.isInteger(maxQueuedPerOwner) || maxQueuedPerOwner < 0) {
            throw new RangeError('maxQueuedPerOwner must be a non-negative integer');
        }
        const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new RangeError('timeoutMs must be a finite number greater than zero');
        }
        this.concurrency = concurrency;
        this.maxQueued = maxQueued;
        this.maxQueuedPerOwner = maxQueuedPerOwner;
        this.timeoutMs = timeoutMs;
        this.allowDeadlineRegistration = options.allowDeadlineRegistration ?? false;
        this.onState = options.onState;
    }
    submit(fingerprint, task, ownerOrOnEnqueue, onEnqueue) {
        return this.enqueue(fingerprint, task, false, ownerOrOnEnqueue, onEnqueue);
    }
    submitMedia(fingerprint, task, owner) {
        return this.enqueue(fingerprint, task, true, owner);
    }
    enqueue(fingerprint, task, directMedia, ownerOrOnEnqueue, onEnqueue) {
        const duplicate = this.pending.get(fingerprint);
        if (duplicate !== undefined) {
            this.emit({ fingerprint, state: 'deduplicated' });
            return duplicate.promise;
        }
        const owner = typeof ownerOrOnEnqueue === 'function' ? undefined : ownerOrOnEnqueue;
        const enqueueCallback = typeof ownerOrOnEnqueue === 'function' ? ownerOrOnEnqueue : onEnqueue;
        if (this.queue.length >= this.maxQueued) {
            return Promise.reject(new ParseQueueCapacityError('global', this.maxQueued));
        }
        const normalizedOwner = normalizeOwner(owner);
        if (normalizedOwner !== undefined && (this.queuedByOwner.get(normalizedOwner) ?? 0) >= this.maxQueuedPerOwner) {
            return Promise.reject(new ParseQueueCapacityError('owner', this.maxQueuedPerOwner));
        }
        let resolveTask;
        let rejectTask;
        const promise = new Promise((resolve, reject) => {
            resolveTask = resolve;
            rejectTask = reject;
        });
        const pendingTask = {
            fingerprint,
            owner: normalizedOwner,
            task,
            directMedia,
            logicalSettled: false,
            promise,
            resolve: resolveTask,
            reject: rejectTask,
            state: 'queued'
        };
        this.pending.set(fingerprint, pendingTask);
        this.queue.push(pendingTask);
        if (normalizedOwner !== undefined) {
            this.queuedByOwner.set(normalizedOwner, (this.queuedByOwner.get(normalizedOwner) ?? 0) + 1);
        }
        this.emit({ fingerprint, state: 'queued' });
        try {
            enqueueCallback?.();
        }
        catch {
            // 见上面的 @param 说明。
        }
        this.drain();
        return promise;
    }
    getSnapshot() {
        return {
            concurrency: this.currentConcurrency(),
            running: this.running,
            queued: this.queue.length,
            pending: this.pending.size
        };
    }
    /**
     * 函数形态读的是用户手改的配置，不合法或取值抛错都退回默认值而不抛：抛了会让整条解析链在派发时炸掉。
     * @returns 这一刻生效的并发上限
     */
    currentConcurrency() {
        if (typeof this.concurrency !== 'function')
            return this.concurrency;
        try {
            const value = this.concurrency();
            return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_CONCURRENCY;
        }
        catch {
            return DEFAULT_CONCURRENCY;
        }
    }
    drain() {
        const limit = this.currentConcurrency();
        while (this.running < limit) {
            const task = this.queue.shift();
            if (task === undefined)
                return;
            this.start(task);
        }
    }
    start(task) {
        task.state = 'running';
        if (task.owner !== undefined) {
            const queued = (this.queuedByOwner.get(task.owner) ?? 1) - 1;
            if (queued === 0)
                this.queuedByOwner.delete(task.owner);
            else
                this.queuedByOwner.set(task.owner, queued);
        }
        this.running += 1;
        this.emit({ fingerprint: task.fingerprint, state: 'running' });
        const responsibility = {
            count: 0,
            releaseSlot: () => {
                if (!task.logicalSettled || responsibility.count > 0 || released)
                    return;
                released = true;
                this.running -= 1;
                this.drain();
            }
        };
        let released = false;
        task.responsibility = responsibility;
        taskStorage.run({ task: responsibility }, () => {
            Promise.resolve()
                .then(() => task.directMedia ? task.task(new AbortController().signal) : this.runWithDeadline(task.task))
                .then(result => this.succeed(task, result), error => this.fail(task, error));
        });
    }
    runWithDeadline(task) {
        let registered = false;
        return runWithProcessingBudget(signal => {
            const budget = taskStorage.getStore().totalBudget;
            const registerDeadline = (deadlineAt) => {
                if (signal.aborted)
                    return false;
                try {
                    budget.check();
                }
                catch {
                    return false;
                }
                const now = Date.now();
                if (!this.allowDeadlineRegistration || registered || !Number.isFinite(deadlineAt) || deadlineAt <= now)
                    return false;
                if (!budget.extend(deadlineAt - now))
                    return false;
                registered = true;
                return true;
            };
            return task(signal, registerDeadline);
        }, this.timeoutMs, undefined, 'total');
    }
    succeed(task, result) {
        this.release(task);
        this.emit({
            fingerprint: task.fingerprint,
            state: 'succeeded',
            result
        });
        task.resolve(result);
        task.responsibility?.releaseSlot();
    }
    fail(task, error) {
        this.release(task);
        this.emit({
            fingerprint: task.fingerprint,
            state: 'failed',
            error
        });
        task.reject(error);
        task.responsibility?.releaseSlot();
    }
    release(task) {
        task.logicalSettled = true;
        if (this.pending.get(task.fingerprint) === task) {
            this.pending.delete(task.fingerprint);
        }
    }
    emit(payload) {
        if (this.onState === undefined)
            return;
        try {
            this.onState({
                ...payload,
                snapshot: this.getSnapshot()
            });
        }
        catch {
            // 诊断回调不能影响解析队列本身。
        }
    }
}
