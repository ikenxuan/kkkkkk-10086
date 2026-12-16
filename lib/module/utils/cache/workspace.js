import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { lstat, mkdir, open, opendir, rename, rmdir, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { getErrorCode } from '../primitives/error-message.js';
const HOUR = 3_600_000;
const PLUGIN = 'kkkkkk-10086';
const META = '.kkk-cache.json';
const LEASES = '.leases';
const CLAIM = '.gc';
const RETENTION = '.retention';
const CONTROL = '.kkkkkk-10086-control';
const GC_PREFIX = '.kkkkkk-10086-gc-';
const MAX_JSON_BYTES = 4096;
const MAX_DEPTH = 32;
const MAX_INVENTORY = 2048;
const ORDINARY_LIMIT = 1920;
const CONTROL_LIMIT = 128;
const emptyTotals = () => ({ general: { files: 0, bytes: 0 }, debug: { files: 0, bytes: 0 } });
const defaults = {
    orphanTtlMs: 24 * HOUR,
    legacyTtlMs: 7 * 24 * HOUR,
    mediaTtlMs: 10 * 60_000,
    debugTtlMs: 24 * HOUR,
    minAgeMs: HOUR,
    maxFiles: 1000,
    maxBytes: 256 * 1024 * 1024,
    debugMaxFiles: 50,
    debugMaxBytes: 64 * 1024 * 1024,
    scanLimit: 500,
    deleteLimit: 100,
    deleteByteLimit: 64 * 1024 * 1024
};
export const createCacheLifecycle = () => ({
    processNonce: randomUUID(),
    generation: 0,
    responsibilities: new Map(),
    inventory: new Map(),
    passTotals: emptyTotals(),
    completedTotals: emptyTotals(),
    round: 0,
    turn: 0
});
const missing = (error) => getErrorCode(error) === 'ENOENT';
const cacheError = (code) => Object.assign(new Error(code), { code });
const noop = async () => { };
const nonceValid = (value) => typeof value === 'string' && /^[a-zA-Z0-9-]{8,80}$/.test(value);
const inside = (root, path) => {
    const part = relative(root, path);
    return Boolean(part) && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
};
const prefix = (kind) => kind === 'media' ? 'media-' : kind === 'debug' ? 'kkkkkk-10086-debug-' : 'kkkkkk-10086-ktr-';
const controlPath = (workspace) => join(workspace.root, CONTROL, workspace.owner.workspaceNonce);
const originalPath = (workspace) => join(workspace.root, workspace.owner.originalName);
const tombPath = (workspace) => join(workspace.root, workspace.owner.tombName);
const fileIdValid = (value) => typeof value === 'string'
    ? /^(?:0|[1-9][0-9]*)$/.test(value)
    : Number.isSafeInteger(value) && Number(value) >= 0;
const sameDirectory = (stat, identity) => stat.dev.toString() === identity.dev.toString() && stat.ino.toString() === identity.ino.toString();
const identityValid = (value) => {
    if (!value || typeof value !== 'object')
        return false;
    const identity = value;
    if (typeof identity.host !== 'string' || !identity.host || identity.host.length >= 256 ||
        !Number.isSafeInteger(identity.pid) || Number(identity.pid) <= 0 || !nonceValid(identity.nonce))
        return false;
    if (identity.version === 1)
        return true;
    return identity.version === 2 && identity.plugin === PLUGIN && nonceValid(identity.workspaceNonce) &&
        nonceValid(identity.processNonce) && Number.isSafeInteger(identity.generation) && Number(identity.generation) >= 0;
};
const metadataValid = (value) => {
    if (!identityValid(value))
        return false;
    const metadata = value;
    return ['render', 'media', 'debug'].includes(metadata.kind) && Number.isFinite(metadata.createdAt) &&
        (metadata.releasedAt === undefined || Number.isFinite(metadata.releasedAt)) &&
        (metadata.lastEndedAt === undefined || Number.isFinite(metadata.lastEndedAt)) &&
        (metadata.expiresAt === undefined || Number.isFinite(metadata.expiresAt));
};
const sameIdentity = (left, right) => left.version === right.version &&
    left.host === right.host && left.pid === right.pid && left.nonce === right.nonce &&
    (left.version === 1 || (right.version === 2 && left.plugin === right.plugin &&
        left.workspaceNonce === right.workspaceNonce && left.processNonce === right.processNonce && left.generation === right.generation));
const ownerValid = (value, root, nonce, media) => {
    if (!identityValid(value) || value.version !== 2 || value.workspaceNonce !== nonce || value.nonce !== nonce)
        return false;
    const owner = value;
    if (!['render', 'media', 'debug'].includes(owner.kind) || (owner.kind === 'media') !== media ||
        !Number.isFinite(owner.createdAt) || !['preparing', 'ready', 'deleting'].includes(owner.phase) ||
        owner.tombName !== `${GC_PREFIX}${nonce}` || !inside(root, join(root, owner.originalName)))
        return false;
    const validName = owner.legacy
        ? identityValid(owner.legacy) && owner.legacy.version === 1 && owner.legacy.nonce === nonce &&
            new RegExp(`^${owner.kind === 'render' ? 'kkkkkk-10086-(?:ktr|render)-' : prefix(owner.kind)}[a-zA-Z0-9-]+$`).test(owner.originalName)
        : owner.originalName === `${prefix(owner.kind)}${nonce}`;
    return Boolean(validName) && (owner.dev === undefined || fileIdValid(owner.dev)) &&
        (owner.ino === undefined || fileIdValid(owner.ino)) &&
        (owner.phase === 'preparing' || (owner.dev !== undefined && owner.ino !== undefined));
};
const matchesMetadata = (metadata, owner) => metadata.kind === owner.kind &&
    metadata.createdAt === owner.createdAt && sameIdentity(metadata, owner.legacy ?? owner);
const completionValid = (value, workspace, nonce) => {
    if (!identityValid(value) || value.version !== 2 || value.workspaceNonce !== workspace.owner.workspaceNonce || value.nonce !== nonce)
        return false;
    const proof = value;
    if (proof.action === 'release') {
        return proof.leaseNonce === nonce && Number.isFinite(proof.endedAt) &&
            Number.isFinite(proof.retainMs) && proof.retainMs >= 0 &&
            (proof.leaseDev === undefined || fileIdValid(proof.leaseDev)) &&
            (proof.leaseIno === undefined || fileIdValid(proof.leaseIno));
    }
    if (proof.action === 'unlock') {
        return /^\.(?:gc|retention)(?:\/recovery){0,32}$/.test(proof.lockPath) &&
            fileIdValid(proof.dev) && fileIdValid(proof.ino);
    }
    return proof.action === 'allocation' && sameIdentity(proof, { ...workspace.owner, nonce }) &&
        (proof.dev === undefined || (fileIdValid(proof.dev) && proof.dev.toString() === workspace.owner.dev?.toString())) &&
        (proof.ino === undefined || (fileIdValid(proof.ino) && proof.ino.toString() === workspace.owner.ino?.toString()));
};
/** 逐级拒绝链接，配置根和 Windows junction 也在检查范围内。 */
const assertSafeSync = (path) => {
    const absolute = resolve(path);
    let current = parse(absolute).root;
    let target;
    for (const component of absolute.slice(current.length).split(sep).filter(Boolean)) {
        current = join(current, component);
        try {
            if (current === absolute)
                target = lstatSync(current, { bigint: true, throwIfNoEntry: false });
            const stat = current === absolute ? target : lstatSync(current, { throwIfNoEntry: false });
            if (!stat)
                return;
            if (stat.isSymbolicLink())
                throw cacheError('CACHE_LINK');
            if (current !== absolute && !stat.isDirectory())
                throw cacheError('CACHE_SPECIAL_FILE');
        }
        catch (error) {
            if (missing(error))
                return;
            throw error;
        }
    }
    return target;
};
/** 读取大小在 stat 和 read 两处设限，文件中途增长也不能突破上限。 */
const readJson = async (path) => {
    const before = assertSafeSync(path) ?? await lstat(path);
    if (!before.isFile() || before.size > MAX_JSON_BYTES)
        throw cacheError('CACHE_METADATA');
    const handle = await open(path, 'r');
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_JSON_BYTES)
            throw cacheError('CACHE_METADATA');
        const buffer = Buffer.alloc(MAX_JSON_BYTES + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > MAX_JSON_BYTES)
            throw cacheError('CACHE_METADATA');
        return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    }
    finally {
        await handle.close();
    }
};
const readJsonSync = (path) => {
    const stat = assertSafeSync(path) ?? lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES)
        throw cacheError('CACHE_METADATA');
    const descriptor = openSync(path, 'r');
    try {
        const buffer = Buffer.alloc(MAX_JSON_BYTES + 1);
        const bytes = readSync(descriptor, buffer, 0, buffer.length, 0);
        if (bytes > MAX_JSON_BYTES)
            throw cacheError('CACHE_METADATA');
        return JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
    }
    finally {
        closeSync(descriptor);
    }
};
const statSafe = async (path) => {
    const stat = assertSafeSync(path);
    if (stat)
        return stat;
    const absolute = resolve(path);
    if (absolute !== parse(absolute).root)
        return;
    try {
        return await lstat(path, { bigint: true });
    }
    catch (error) {
        if (!missing(error))
            throw error;
    }
};
const closeWalk = async (walk) => {
    if (!walk)
        return;
    for (const frame of walk.frames) {
        if (frame.directory)
            await frame.directory.close();
        frame.directory = undefined;
    }
};
export class CacheManager {
    htmlRoot;
    mediaRoot;
    policy;
    now;
    host;
    pid;
    alive;
    onWarning;
    lifecycle;
    generation;
    admitted = 0;
    admissionDrain;
    closing;
    closed = false;
    constructor(options) {
        this.htmlRoot = resolve(options.htmlRoot);
        this.mediaRoot = resolve(options.mediaRoot);
        if (this.htmlRoot === this.mediaRoot || inside(this.htmlRoot, this.mediaRoot) || inside(this.mediaRoot, this.htmlRoot)) {
            throw cacheError('CACHE_OVERLAPPING_ROOTS');
        }
        this.lifecycle = options.lifecycle;
        this.generation = options.generation;
        const roots = this.lifecycle.roots;
        if (roots && (roots.htmlRoot !== this.htmlRoot || roots.mediaRoot !== this.mediaRoot))
            throw cacheError('CACHE_ROOTS_CHANGED');
        this.lifecycle.roots ??= { htmlRoot: this.htmlRoot, mediaRoot: this.mediaRoot };
        this.lifecycle.generation = Math.max(this.lifecycle.generation, this.generation);
        this.policy = { ...defaults };
        for (const key of Object.keys(defaults)) {
            const value = options.policy?.[key];
            if (value !== undefined && Number.isFinite(value) && value >= 0)
                this.policy[key] = key.endsWith('Ms') ? value : Math.floor(value);
        }
        this.policy.scanLimit = Math.min(this.policy.scanLimit, 500);
        this.policy.deleteLimit = Math.min(this.policy.deleteLimit, 100);
        this.policy.deleteByteLimit = Math.min(this.policy.deleteByteLimit, 64 * 1024 * 1024);
        this.now = options.now ?? Date.now;
        this.host = options.host ?? hostname();
        this.pid = options.pid ?? process.pid;
        this.alive = options.isProcessAlive ?? (pid => {
            try {
                process.kill(pid, 0);
                return true;
            }
            catch (error) {
                return getErrorCode(error) !== 'ESRCH';
            }
        });
        this.onWarning = options.onWarning;
    }
    warn(code) {
        try {
            this.onWarning?.(code);
        }
        catch { }
    }
    identity(workspaceNonce, nonce = randomUUID()) {
        return { version: 2, plugin: PLUGIN, host: this.host, pid: this.pid, processNonce: this.lifecycle.processNonce, generation: this.generation, workspaceNonce, nonce };
    }
    protectedLease(identity) {
        if (identity.host !== this.host)
            return true;
        try {
            return this.alive(identity.pid) !== false;
        }
        catch {
            return true;
        }
    }
    reserve(record) {
        let count = 0;
        for (const value of this.lifecycle.responsibilities.values())
            if (value.pool === record.pool)
                count++;
        if (count >= (record.pool === 'ordinary' ? ORDINARY_LIMIT : CONTROL_LIMIT))
            throw cacheError('CACHE_BACKPRESSURE');
        this.lifecycle.responsibilities.set(record.id, record);
    }
    admit() {
        if (this.closed || this.generation !== this.lifecycle.generation)
            throw cacheError('CACHE_CLOSED');
        this.admitted++;
    }
    leave() {
        this.admitted--;
        if (this.admitted === 0) {
            this.admissionDrain?.resolve();
            this.admissionDrain = undefined;
        }
    }
    async exclusive(operation) {
        if (this.lifecycle.control || this.generation !== this.lifecycle.generation)
            return false;
        const promise = Promise.resolve().then(operation);
        this.lifecycle.control = promise;
        try {
            await promise;
        }
        finally {
            if (this.lifecycle.control === promise)
                this.lifecycle.control = undefined;
        }
        return true;
    }
    async publish(path, value, temporaryNonce = randomUUID(), allocated) {
        assertSafeSync(path);
        const content = JSON.stringify(value);
        if (Buffer.byteLength(content) > MAX_JSON_BYTES)
            throw cacheError('CACHE_METADATA');
        const temporary = join(dirname(path), `.meta-${temporaryNonce}`);
        const handle = await open(temporary, 'wx', 0o600);
        try {
            const stat = await handle.stat({ bigint: true });
            allocated?.({ dev: stat.dev.toString(), ino: stat.ino.toString() });
            await handle.writeFile(content);
        }
        finally {
            await handle.close();
        }
        const existing = await statSafe(path);
        if (existing && !existing.isFile())
            throw cacheError('CACHE_METADATA');
        await rename(temporary, path);
    }
    async putMetadata(path, metadata) {
        await this.publish(join(path, META), metadata);
    }
    async putOwner(workspace) {
        await this.publish(join(controlPath(workspace), 'owner.json'), workspace.owner);
    }
    async locate(workspace) {
        const owner = workspace.owner;
        for (const path of [originalPath(workspace), tombPath(workspace)]) {
            const stat = await statSafe(path);
            if (!stat)
                continue;
            if (owner.phase === 'preparing' && owner.dev === undefined && owner.ino === undefined && path === originalPath(workspace) && stat.isDirectory())
                return path;
            if (!stat.isDirectory() || owner.dev === undefined || owner.ino === undefined || !sameDirectory(stat, { dev: owner.dev, ino: owner.ino })) {
                throw cacheError('CACHE_IDENTITY');
            }
            return path;
        }
    }
    async readOwner(workspace) {
        const value = await readJson(join(controlPath(workspace), 'owner.json'));
        if (!ownerValid(value, workspace.root, workspace.owner.workspaceNonce, workspace.root === this.mediaRoot) ||
            !sameIdentity(value, workspace.owner))
            throw cacheError('CACHE_IDENTITY');
        return value;
    }
    async metadata(workspace, path) {
        const value = await readJson(join(path, META));
        if (!metadataValid(value) || !matchesMetadata(value, workspace.owner))
            throw cacheError('CACHE_METADATA');
        return value;
    }
    proof(record) {
        if (record.type === 'allocation')
            return { ...record.workspace.owner, action: 'allocation', dev: record.workspace.owner.dev, ino: record.workspace.owner.ino };
        return {
            ...record.lease,
            action: 'release',
            leaseNonce: record.id,
            endedAt: record.endedAt,
            retainMs: record.retainMs,
            leaseDev: record.leaseIdentity?.dev,
            leaseIno: record.leaseIdentity?.ino,
            rollback: record.rollback
        };
    }
    async publishEnded(record) {
        try {
            if (!(await statSafe(controlPath(record.workspace))))
                return false;
            const owner = await this.readOwner(record.workspace);
            if (owner.phase === 'deleting' && record.type === 'release' && !record.rollback) {
                if (!(await this.locate(record.workspace))) {
                    if (!record.cleanup)
                        this.lifecycle.responsibilities.delete(record.id);
                    return true;
                }
            }
            await mkdir(join(controlPath(record.workspace), 'done'), { recursive: true });
            const proof = this.proof(record);
            await this.publish(join(controlPath(record.workspace), 'done', `${proof.nonce}.json`), proof);
            record.persisted = true;
            if (!record.cleanup)
                this.lifecycle.responsibilities.delete(record.id);
            return true;
        }
        catch {
            this.warn(record.type === 'allocation' ? 'CACHE_ALLOCATION_ROLLBACK' : 'CACHE_RELEASE');
            return false;
        }
    }
    releaseLease(record) {
        let pending;
        return (retainMs) => {
            pending ??= (async () => {
                record.state = 'ended';
                record.endedAt = this.now();
                record.retainMs = retainMs !== undefined && Number.isFinite(retainMs) && retainMs >= 0
                    ? retainMs
                    : record.workspace.owner.kind === 'media' ? this.policy.mediaTtlMs : record.workspace.owner.kind === 'debug' ? this.policy.debugTtlMs : 0;
                try {
                    if (!(await this.publishEnded(record)))
                        return;
                    if (this.closed || this.lifecycle.generation !== this.generation)
                        return;
                    await this.exclusive(async () => { await this.mergeRelease(record.workspace, this.proof(record)); });
                }
                catch {
                    this.warn('CACHE_RELEASE');
                }
            })();
            return pending;
        };
    }
    async createWorkspace(kind) {
        this.admit();
        let record;
        try {
            if (!['render', 'media', 'debug'].includes(kind))
                throw cacheError('CACHE_KIND');
            const root = kind === 'media' ? this.mediaRoot : this.htmlRoot;
            for (;;) {
                const nonce = randomUUID();
                const owner = { ...this.identity(nonce, nonce), kind, createdAt: this.now(), originalName: `${prefix(kind)}${nonce}`, tombName: `${GC_PREFIX}${nonce}`, phase: 'preparing' };
                const workspace = { root, owner };
                const lease = this.identity(nonce);
                record = { type: 'allocation', pool: 'ordinary', id: lease.nonce, workspace, lease, state: 'allocating', persisted: false, directoryCreated: false };
                this.reserve(record);
                assertSafeSync(root);
                await mkdir(root, { recursive: true });
                assertSafeSync(join(root, CONTROL));
                await mkdir(join(root, CONTROL), { recursive: true });
                try {
                    await mkdir(controlPath(workspace));
                }
                catch (error) {
                    if (getErrorCode(error) !== 'EEXIST')
                        throw error;
                    this.lifecycle.responsibilities.delete(record.id);
                    continue;
                }
                const controlStat = await lstat(controlPath(workspace), { bigint: true });
                record.controlIdentity = { dev: controlStat.dev.toString(), ino: controlStat.ino.toString() };
                await this.putOwner(workspace);
                try {
                    await mkdir(originalPath(workspace));
                }
                catch (error) {
                    if (getErrorCode(error) !== 'EEXIST')
                        throw error;
                    record.state = 'ended';
                    try {
                        await this.rollbackAllocation(record);
                    }
                    catch {
                        this.warn('CACHE_ALLOCATION_ROLLBACK');
                    }
                    continue;
                }
                record.directoryCreated = true;
                const stat = await lstat(originalPath(workspace), { bigint: true });
                owner.dev = stat.dev.toString();
                owner.ino = stat.ino.toString();
                await this.putOwner(workspace);
                await this.putMetadata(originalPath(workspace), { ...owner, kind, createdAt: owner.createdAt });
                await mkdir(join(originalPath(workspace), LEASES));
                await this.publish(join(originalPath(workspace), LEASES, `${lease.nonce}.json`), lease, lease.nonce, identity => { if (record)
                    record.leaseIdentity = identity; });
                owner.phase = 'ready';
                await this.putOwner(workspace);
                record.type = 'release';
                record.state = 'active';
                const consumer = record;
                const release = this.releaseLease(consumer);
                let pending;
                const cleanup = () => {
                    if (kind === 'debug')
                        return release();
                    pending ??= this.cleanupWorkspace(consumer, release).finally(() => { pending = undefined; });
                    return pending;
                };
                return { path: originalPath(workspace), cleanup, release };
            }
        }
        catch (error) {
            if (record && this.lifecycle.responsibilities.has(record.id)) {
                record.state = 'ended';
                record.type = 'allocation';
                record.workspace.owner.phase = 'preparing';
                if (record.directoryCreated)
                    await this.publishEnded(record);
                try {
                    await this.rollbackAllocation(record);
                }
                catch {
                    this.warn('CACHE_ALLOCATION_ROLLBACK');
                }
            }
            throw error;
        }
        finally {
            this.leave();
        }
    }
    mediaWorkspace(filePath) {
        const absolute = resolve(filePath);
        if (!inside(this.mediaRoot, absolute))
            return;
        const components = relative(this.mediaRoot, absolute).split(sep);
        const name = components[0];
        if (components.length < 2 || !name || !/^media-[a-zA-Z0-9-]+$/.test(name))
            return;
        const path = join(this.mediaRoot, name);
        try {
            assertSafeSync(absolute);
            const metadata = readJsonSync(join(path, META));
            if (!metadataValid(metadata) || metadata.kind !== 'media' || metadata.version !== 2)
                return;
            const owner = readJsonSync(join(this.mediaRoot, CONTROL, metadata.workspaceNonce, 'owner.json'));
            const stat = lstatSync(path, { bigint: true });
            if (ownerValid(owner, this.mediaRoot, metadata.workspaceNonce, true) &&
                owner.originalName === name && matchesMetadata(metadata, owner) && stat.isDirectory() &&
                owner.dev !== undefined && owner.ino !== undefined &&
                sameDirectory(stat, { dev: owner.dev, ino: owner.ino }))
                return { root: this.mediaRoot, owner };
        }
        catch { }
    }
    isManaged(filePath) { return this.mediaWorkspace(filePath) !== undefined; }
    getMediaWorkspaceIdentity(filePath) {
        const workspace = this.mediaWorkspace(filePath);
        return workspace ? { path: originalPath(workspace), nonce: workspace.owner.workspaceNonce } : undefined;
    }
    async retainFile(filePath, expectedWorkspaceNonce) {
        const workspace = this.mediaWorkspace(filePath);
        if (expectedWorkspaceNonce !== undefined && (!workspace || workspace.owner.workspaceNonce !== expectedWorkspaceNonce))
            throw cacheError('CACHE_IDENTITY');
        if (!workspace)
            return noop;
        if (workspace.owner.phase !== 'ready')
            throw cacheError('CACHE_CLAIMED');
        this.admit();
        const lease = this.identity(workspace.owner.workspaceNonce);
        const record = { type: 'release', pool: 'ordinary', id: lease.nonce, workspace, lease, state: 'allocating', persisted: false, directoryCreated: true };
        let lock;
        try {
            this.reserve(record);
            let admitted = false;
            for (let attempt = 0; attempt < 20 && !admitted; attempt++) {
                admitted = await this.exclusive(async () => {
                    const path = await this.locate(workspace);
                    if (path !== originalPath(workspace) || (await this.readOwner(workspace)).phase !== 'ready')
                        throw cacheError('CACHE_CLAIMED');
                    lock = await this.acquireLock(workspace, RETENTION);
                    if (!lock)
                        throw cacheError('CACHE_RETENTION_BUSY');
                    try {
                        if (await statSafe(join(path, CLAIM)))
                            throw cacheError('CACHE_CLAIMED');
                        await this.metadata(workspace, path);
                        await this.publish(join(path, LEASES, `${lease.nonce}.json`), lease, lease.nonce, identity => { record.leaseIdentity = identity; });
                        if (await statSafe(join(path, CLAIM)))
                            throw cacheError('CACHE_CLAIMED');
                    }
                    finally {
                        await this.finishUnlock(lock);
                    }
                });
                if (!admitted)
                    await new Promise(resolve => setTimeout(resolve, 5));
            }
            if (!admitted)
                throw cacheError('CACHE_RETENTION_BUSY');
            record.state = 'active';
            return this.releaseLease(record);
        }
        catch (error) {
            if (this.lifecycle.responsibilities.has(record.id)) {
                record.state = 'ended';
                record.endedAt = this.now();
                record.retainMs = 0;
                record.rollback = true;
                await this.publishEnded(record);
            }
            throw error;
        }
        finally {
            this.leave();
        }
    }
    takeScan(round) {
        if (!round)
            return true;
        if (round.result.scanned >= Math.min(this.policy.scanLimit, round.scanStop ?? this.policy.scanLimit))
            return false;
        round.result.scanned++;
        return true;
    }
    hasBudget(round) {
        return !round.deleteStopped && round.attempts < this.policy.deleteLimit &&
            round.result.scanned < Math.min(this.policy.scanLimit, round.scanStop ?? this.policy.scanLimit) &&
            !(round.result.deleted > 0 && round.result.bytes >= this.policy.deleteByteLimit);
    }
    fail(round, error, code, workspace) {
        if (round) {
            const key = workspace && controlPath(workspace);
            round.result.failed++;
            if (key && key === round.target)
                round.firstError ??= error;
            round.result.more = true;
            for (const record of this.lifecycle.responsibilities.values()) {
                if ((record.type === 'release' || record.type === 'allocation') && record.cleanup &&
                    controlPath(record.workspace) === key)
                    record.cleanup.error ??= error;
            }
        }
        this.warn(code);
    }
    async removeStep(input, round) {
        let step;
        if (typeof input === 'string') {
            const stat = assertSafeSync(input);
            if (stat && !stat.isFile() && !stat.isDirectory())
                throw cacheError('CACHE_SPECIAL_FILE');
            step = { path: input, bytes: Number(stat?.size ?? 0), directory: stat?.isDirectory() ?? false };
        }
        else
            step = input;
        if (round && (round.deleteStopped || round.attempts >= this.policy.deleteLimit ||
            (round.result.deleted > 0 && round.result.bytes + step.bytes > this.policy.deleteByteLimit) ||
            (round.result.deleted > 0 && round.result.bytes >= this.policy.deleteByteLimit))) {
            round.deleteStopped = true;
            round.result.more = true;
            return false;
        }
        if (typeof input !== 'string')
            assertSafeSync(step.path);
        if (round)
            round.attempts++;
        try {
            if (step.directory)
                await rmdir(step.path);
            else
                await unlink(step.path);
        }
        catch (error) {
            if (missing(error))
                return true;
            throw error;
        }
        if (round && !step.directory) {
            round.result.deleted++;
            round.result.bytes += step.bytes;
        }
        return true;
    }
    async removePath(path, round) {
        return await this.removeStep(path, round);
    }
    async completion(workspace, nonce, round) {
        if (!this.takeScan(round))
            return;
        try {
            const value = await readJson(join(controlPath(workspace), 'done', `${nonce}.json`));
            if (!completionValid(value, workspace, nonce))
                throw cacheError('CACHE_COMPLETION');
            return value;
        }
        catch (error) {
            if (!missing(error))
                throw error;
        }
    }
    async lockSnapshot(workspace, relativePath) {
        const path = await this.locate(workspace);
        if (!path)
            return;
        const lockPath = join(path, relativePath);
        const stat = await statSafe(lockPath);
        if (!stat)
            return;
        if (!stat.isDirectory())
            throw cacheError('CACHE_LOCK');
        let identity;
        try {
            const value = await readJson(join(lockPath, 'owner.json'));
            if (!identityValid(value) || (value.version === 2 && value.workspaceNonce !== workspace.owner.workspaceNonce))
                throw cacheError('CACHE_LOCK');
            identity = value;
        }
        catch (error) {
            if (!missing(error))
                throw error;
        }
        return { relativePath, identity, dev: stat.dev.toString(), ino: stat.ino.toString() };
    }
    async matchesLock(record) {
        if (record.dev === undefined || record.ino === undefined)
            return false;
        const snapshot = await this.lockSnapshot(record.workspace, record.relativePath);
        return Boolean(snapshot && sameDirectory(snapshot, { dev: record.dev, ino: record.ino }) &&
            (snapshot.identity ? sameIdentity(snapshot.identity, record.identity) : record.ownerRemoved));
    }
    async acquireLock(workspace, relativePath, round, parent, recovery) {
        if (relativePath.split('/').length > MAX_DEPTH + 1)
            return;
        const path = await this.locate(workspace);
        if (!path)
            return;
        const identity = this.identity(workspace.owner.workspaceNonce);
        const record = {
            type: 'unlock',
            pool: 'control',
            id: identity.nonce,
            workspace,
            identity,
            relativePath,
            state: 'allocating',
            persisted: false,
            ownerRemoved: false,
            parent,
            recoveryStage: parent ? 'parent-owner' : undefined
        };
        this.reserve(record);
        const lockPath = join(path, relativePath);
        try {
            assertSafeSync(lockPath);
            await mkdir(lockPath);
        }
        catch (error) {
            this.lifecycle.responsibilities.delete(record.id);
            if (missing(error))
                return;
            if (getErrorCode(error) !== 'EEXIST')
                throw error;
            if (!parent)
                await this.recoverLock(workspace, relativePath, round, undefined, recovery);
            return;
        }
        try {
            const stat = await lstat(lockPath, { bigint: true });
            record.dev = stat.dev.toString();
            record.ino = stat.ino.toString();
            await this.publish(join(lockPath, 'owner.json'), identity, identity.nonce);
            record.state = 'active';
            return record;
        }
        catch (error) {
            record.ownerRemoved = true;
            await this.finishUnlock(record, round);
            throw error;
        }
    }
    async publishUnlock(record) {
        record.state = 'ended';
        if (record.dev === undefined || record.ino === undefined)
            return false;
        const proof = { ...record.identity, action: 'unlock', lockPath: record.relativePath, dev: record.dev, ino: record.ino };
        try {
            await mkdir(join(controlPath(record.workspace), 'done'), { recursive: true });
            await this.publish(join(controlPath(record.workspace), 'done', `${record.id}.json`), proof);
            record.persisted = true;
            return true;
        }
        catch {
            this.warn('CACHE_UNLOCK');
            return false;
        }
    }
    async finishUnlock(record, round, pause = false) {
        record.state = 'ended';
        try {
            if (!(await this.matchesLock(record))) {
                this.lifecycle.responsibilities.delete(record.id);
                this.warn('CACHE_UNLOCK_REPLACED');
                return;
            }
            if (await this.publishUnlock(record)) {
                if (!pause) {
                    await this.recoverLock(record.workspace, record.relativePath, round, {
                        relativePath: record.relativePath, identity: record.identity, dev: record.dev, ino: record.ino
                    }, record.recovery ??= {});
                }
                this.lifecycle.responsibilities.delete(record.id);
            }
            else if (!pause) {
                const path = await this.locate(record.workspace);
                if (!path) {
                    this.lifecycle.responsibilities.delete(record.id);
                    return;
                }
                if (!record.ownerRemoved) {
                    if (!(await this.removePath(join(path, record.relativePath, 'owner.json'), round)))
                        return;
                    record.ownerRemoved = true;
                }
                if (await this.removePath(join(path, record.relativePath), round))
                    this.lifecycle.responsibilities.delete(record.id);
            }
        }
        catch (error) {
            this.fail(round, error, 'CACHE_UNLOCK', record.workspace);
            if (record.persisted)
                this.lifecycle.responsibilities.delete(record.id);
        }
    }
    async recoverLock(workspace, relativePath, round, expected, progress = {}) {
        if (round && !this.hasBudget(round))
            return false;
        for (const record of this.lifecycle.responsibilities.values()) {
            if (record.type === 'unlock' && record.parent && record.workspace.owner.workspaceNonce === workspace.owner.workspaceNonce &&
                record.workspace.root === workspace.root && record.parent.relativePath === relativePath) {
                if (!record.persisted)
                    return await this.resumeRecovery(record, round);
                expected ??= record.parent;
            }
        }
        if (progress.relativePath !== relativePath) {
            progress.relativePath = relativePath;
            progress.snapshot = undefined;
            progress.checked = false;
            progress.ended = false;
            progress.child = undefined;
        }
        if (!progress.snapshot) {
            if (!this.takeScan(round))
                return false;
            progress.snapshot = await this.lockSnapshot(workspace, relativePath);
        }
        const snapshot = progress.snapshot;
        if (!snapshot)
            return true;
        if (!snapshot.identity && !expected) {
            for (const record of this.lifecycle.responsibilities.values()) {
                if (record.type === 'unlock' && record.persisted && record.ownerRemoved &&
                    record.relativePath === relativePath && record.workspace.root === workspace.root &&
                    record.workspace.owner.workspaceNonce === workspace.owner.workspaceNonce &&
                    record.dev !== undefined && record.ino !== undefined && sameDirectory(snapshot, { dev: record.dev, ino: record.ino })) {
                    expected = { ...snapshot, identity: record.identity };
                    break;
                }
            }
        }
        if (expected && (!sameDirectory(snapshot, expected) ||
            (snapshot.identity && (!expected.identity || !sameIdentity(snapshot.identity, expected.identity))))) {
            if (round)
                round.blocked = true;
            return false;
        }
        if (expected)
            progress.ended = true;
        if (!progress.ended && snapshot.identity && !progress.checked) {
            if (round && round.result.scanned >= Math.min(this.policy.scanLimit, round.scanStop ?? this.policy.scanLimit))
                return false;
            const proof = await this.completion(workspace, snapshot.identity.nonce, round);
            progress.checked = true;
            progress.ended = Boolean(proof?.action === 'unlock' && sameIdentity(proof, snapshot.identity) &&
                proof.lockPath === relativePath && sameDirectory(proof, snapshot));
        }
        if (!progress.ended) {
            if (snapshot.identity && this.protectedLease(snapshot.identity)) {
                progress.snapshot = undefined;
                progress.checked = false;
                if (round)
                    round.blocked = true;
                return false;
            }
            const path = await this.locate(workspace);
            const stat = path && await statSafe(join(path, relativePath));
            if (!stat || this.now() - Number(stat.mtimeNs) / 1_000_000 < this.policy.orphanTtlMs) {
                if (round)
                    round.blocked = true;
                return false;
            }
        }
        const parent = snapshot.identity ? snapshot : expected ?? snapshot;
        const childPath = `${relativePath}/recovery`;
        if (childPath.split('/').length > MAX_DEPTH + 1) {
            if (round)
                round.blocked = true;
            return false;
        }
        const existing = await this.lockSnapshot(workspace, childPath);
        if (existing) {
            if (await this.recoverLock(workspace, childPath, round, undefined, progress.child ??= {})) {
                progress.snapshot = undefined;
                progress.checked = false;
                progress.ended = false;
                progress.child = undefined;
            }
            return false;
        }
        if (round && round.attempts >= this.policy.deleteLimit)
            return false;
        const recovery = await this.acquireLock(workspace, childPath, round, parent);
        if (!recovery) {
            progress.snapshot = undefined;
            progress.checked = false;
            progress.ended = false;
            progress.child = undefined;
            return false;
        }
        for (const record of this.lifecycle.responsibilities.values()) {
            if (record.type === 'unlock' && record.persisted && record.parent &&
                record.workspace.root === workspace.root && record.workspace.owner.workspaceNonce === workspace.owner.workspaceNonce &&
                record.parent.relativePath === parent.relativePath && sameDirectory(record.parent, parent) &&
                (!record.parent.identity || (parent.identity && sameIdentity(record.parent.identity, parent.identity)))) {
                this.lifecycle.responsibilities.delete(record.id);
            }
        }
        const complete = await this.resumeRecovery(recovery, round);
        if (!this.lifecycle.responsibilities.has(recovery.id)) {
            progress.snapshot = undefined;
            progress.checked = false;
            progress.ended = false;
            progress.child = undefined;
        }
        return complete;
    }
    async resumeRecovery(record, round) {
        const parent = record.parent;
        if (!parent)
            return false;
        if (round && !this.hasBudget(round))
            return false;
        if (record.persisted) {
            const complete = await this.recoverLock(record.workspace, parent.relativePath, round, parent, record.recovery ??= {});
            if (complete)
                this.lifecycle.responsibilities.delete(record.id);
            return complete;
        }
        if (!this.takeScan(round))
            return false;
        try {
            const path = await this.locate(record.workspace);
            if (!path) {
                this.lifecycle.responsibilities.delete(record.id);
                return true;
            }
            const parentPath = join(path, parent.relativePath);
            const ownPath = join(path, record.relativePath);
            if (record.recoveryStage === 'parent-owner') {
                if (!(await this.matchesLock(record)))
                    throw cacheError('CACHE_UNLOCK_REPLACED');
                const current = await this.lockSnapshot(record.workspace, parent.relativePath);
                if (!current || !sameDirectory(current, parent) ||
                    (current.identity && (!parent.identity || !sameIdentity(current.identity, parent.identity)))) {
                    record.parentReplaced = true;
                    if (round)
                        round.blocked = true;
                }
                else {
                    if (parent.identity && !record.parentTemporaryRemoved) {
                        const temporary = join(parentPath, `.meta-${parent.identity.nonce}`);
                        if (await statSafe(temporary)) {
                            if (!(await this.removePath(temporary, round)))
                                return false;
                        }
                        record.parentTemporaryRemoved = true;
                    }
                    if (current.identity && !(await this.removePath(join(parentPath, 'owner.json'), round)))
                        return false;
                }
                record.recoveryStage = 'self-owner';
            }
            if (record.recoveryStage === 'self-owner') {
                if (!(await this.matchesLock(record)))
                    throw cacheError('CACHE_UNLOCK_REPLACED');
                if (!(await this.removePath(join(ownPath, 'owner.json'), round)))
                    return false;
                record.ownerRemoved = true;
                record.recoveryStage = 'self-directory';
            }
            if (record.recoveryStage === 'self-directory') {
                if (!(await this.matchesLock(record)))
                    throw cacheError('CACHE_UNLOCK_REPLACED');
                if (!(await this.removePath(ownPath, round)))
                    return false;
                record.recoveryStage = 'parent-directory';
            }
            if (record.recoveryStage === 'parent-directory' && !record.parentReplaced) {
                const stat = await statSafe(parentPath);
                if (stat && (!stat.isDirectory() || !sameDirectory(stat, parent)))
                    throw cacheError('CACHE_UNLOCK_REPLACED');
                if (!(await this.removeStep({ path: parentPath, bytes: Number(stat?.size ?? 0), directory: stat?.isDirectory() ?? false }, round)))
                    return false;
            }
            this.lifecycle.responsibilities.delete(record.id);
            if (record.parentReplaced)
                return false;
            if (parent.identity)
                await this.removePath(join(controlPath(record.workspace), 'done', `${parent.identity.nonce}.json`), round);
            return true;
        }
        catch (error) {
            this.fail(round, error, 'CACHE_UNLOCK', record.workspace);
            if (getErrorCode(error) === 'CACHE_UNLOCK_REPLACED')
                this.lifecycle.responsibilities.delete(record.id);
            else
                await this.publishUnlock(record);
            return false;
        }
    }
    async mergeProof(workspace, path, proof) {
        const metadata = await this.metadata(workspace, path);
        if (proof.workspaceNonce !== workspace.owner.workspaceNonce)
            throw cacheError('CACHE_COMPLETION');
        const merged = {
            ...metadata,
            lastEndedAt: Math.max(metadata.lastEndedAt ?? metadata.releasedAt ?? 0, proof.endedAt),
            expiresAt: Math.max(metadata.expiresAt ?? 0, proof.endedAt + proof.retainMs)
        };
        if (merged.expiresAt !== metadata.expiresAt || merged.lastEndedAt !== metadata.lastEndedAt)
            await this.putMetadata(path, merged);
        return merged;
    }
    async removeLease(workspace, path, proof, round, progress = {}) {
        const leasePath = join(path, LEASES, `${proof.leaseNonce}.json`);
        const temporary = join(path, LEASES, `.meta-${proof.leaseNonce}`);
        progress.stage ??= 'lease';
        while (progress.stage !== 'done') {
            const target = progress.stage === 'lease' ? leasePath : temporary;
            const stat = await statSafe(target);
            if (stat) {
                if (!stat.isFile())
                    throw cacheError('CACHE_LEASE');
                if (progress.checked && !sameDirectory(stat, progress.checked))
                    progress.checked = undefined;
                if (!progress.checked) {
                    if (!this.takeScan(round))
                        return false;
                    if (proof.rollback) {
                        if (proof.leaseDev === undefined || proof.leaseIno === undefined ||
                            !sameDirectory(stat, { dev: proof.leaseDev, ino: proof.leaseIno }))
                            throw cacheError('CACHE_IDENTITY');
                    }
                    else {
                        const lease = await readJson(target);
                        if (!identityValid(lease) || !sameIdentity(lease, proof))
                            throw cacheError('CACHE_LEASE');
                    }
                    progress.checked = { dev: stat.dev.toString(), ino: stat.ino.toString() };
                }
                if (!(await this.removePath(target, round)))
                    return false;
            }
            progress.checked = undefined;
            progress.stage = progress.stage === 'lease' ? 'temporary' : 'done';
        }
        return await this.removePath(join(controlPath(workspace), 'done', `${proof.nonce}.json`), round);
    }
    async mergeRelease(workspace, proof, round) {
        let lock;
        try {
            const path = await this.locate(workspace);
            if (!path)
                return;
            for (let attempt = 0; attempt < (round ? 1 : 20); attempt++) {
                lock = await this.acquireLock(workspace, RETENTION, round);
                if (lock)
                    break;
                if (!round)
                    await new Promise(resolve => setTimeout(resolve, 5));
            }
            if (!lock)
                return;
            await this.mergeProof(workspace, path, proof);
            await this.removeLease(workspace, path, proof, round);
        }
        finally {
            if (lock)
                await this.finishUnlock(lock, round);
        }
    }
    /** 流式后序遍历只保留有限深度，暂停删除时关闭句柄并保存当前路径。 */
    async walkDelete(walk, round, excluded = new Set()) {
        walk.root ??= walk.frames[0]?.path;
        if (walk.pending)
            return walk.pending;
        while (walk.frames.length > 0) {
            const frame = walk.frames.at(-1);
            if (frame.complete) {
                walk.frames.pop();
                const step = { path: frame.path, bytes: 0, directory: true };
                walk.pending = step;
                return step;
            }
            if (!frame.directory) {
                const stat = await statSafe(frame.path);
                if (!stat) {
                    walk.frames.pop();
                    continue;
                }
                if (!stat.isDirectory())
                    throw cacheError('CACHE_SPECIAL_FILE');
                const scanner = this.lifecycle.scanner;
                if (scanner?.inspected?.walk === walk) {
                    let opened = walk.frames.filter(item => item.directory).length +
                        scanner.cursors.filter(item => item.directory).length;
                    for (const cursor of scanner.cursors) {
                        if (opened < MAX_DEPTH + 1)
                            break;
                        if (!cursor.directory)
                            continue;
                        await cursor.directory.close();
                        cursor.directory = undefined;
                        cursor.replayUntil = cursor.lastName;
                        opened--;
                    }
                }
                frame.directory = await opendir(frame.path, { bufferSize: 1 });
            }
            if (!this.takeScan(round))
                return;
            const entry = await frame.directory.read();
            if (!entry) {
                await frame.directory.close();
                frame.directory = undefined;
                frame.complete = true;
                continue;
            }
            if ((walk.frames.length === 1 && excluded.has(entry.name)) || entry.name === walk.skipped)
                continue;
            const path = join(frame.path, entry.name);
            const stat = await statSafe(path);
            if (!stat)
                continue;
            if (stat.isDirectory()) {
                if (walk.frames.length > MAX_DEPTH)
                    throw cacheError('CACHE_DEPTH');
                walk.frames.push({ path, complete: false });
            }
            else if (stat.isFile()) {
                const step = { path, bytes: Number(stat.size), directory: false };
                walk.pending = step;
                return step;
            }
            else
                throw cacheError('CACHE_SPECIAL_FILE');
        }
    }
    async drainWalk(walk, round, excluded, removeRoot = true) {
        walk.root ??= walk.frames[0]?.path;
        while (round.attempts < this.policy.deleteLimit) {
            const step = await this.walkDelete(walk, round, excluded);
            if (!step)
                return walk.frames.length === 0;
            if (step.directory && step.path === walk.root && !removeRoot) {
                walk.pending = undefined;
                return true;
            }
            if (!(await this.removeStep(step, round)))
                return false;
            walk.pending = undefined;
            if (round.result.deleted > 0 && round.result.bytes >= this.policy.deleteByteLimit)
                return false;
        }
        return false;
    }
    remember(candidate) {
        const key = controlPath(candidate.workspace);
        this.lifecycle.inventory.delete(key);
        this.makeInventoryRoom(1 + Number(Boolean(this.lifecycle.scanner?.inspected)));
        this.lifecycle.inventory.set(key, candidate);
    }
    makeInventoryRoom(reserved) {
        while (this.lifecycle.inventory.size + reserved > MAX_INVENTORY) {
            const first = this.lifecycle.inventory.keys().next().value;
            if (first)
                this.lifecycle.inventory.delete(first);
        }
    }
    async inspect(candidate, walk, round) {
        const step = await this.walkDelete(walk, round, new Set([META, CLAIM, RETENTION, LEASES]));
        if (!step)
            return walk.frames.length === 0;
        walk.pending = undefined;
        if (!step.directory && !basename(step.path).startsWith('.meta-')) {
            candidate.files++;
            candidate.bytes += step.bytes;
            const stat = await statSafe(step.path);
            if (stat) {
                // 容量计龄用整毫秒时钟，先在纳秒域向上取整，避免提前淘汰或错过整点。
                const modifiedMs = Number((stat.mtimeNs + 999999n) / 1000000n);
                candidate.modified = Math.max(candidate.modified, modifiedMs);
            }
        }
        return false;
    }
    async scanStep(round) {
        if (round.scanComplete)
            return;
        this.lifecycle.scanner ??= {
            cursors: [this.htmlRoot, join(this.htmlRoot, CONTROL), this.mediaRoot, join(this.mediaRoot, CONTROL)]
                .map(path => ({ path, finished: false })),
            next: 0
        };
        const scanner = this.lifecycle.scanner;
        if (scanner.inspected) {
            const { candidate, walk } = scanner.inspected;
            let complete = false;
            try {
                if (!(await this.inspect(candidate, walk, round)))
                    return;
                const total = candidate.workspace.owner.kind === 'debug' ? this.lifecycle.passTotals.debug : this.lifecycle.passTotals.general;
                total.files += candidate.files;
                total.bytes += candidate.bytes;
                complete = true;
            }
            catch (error) {
                candidate.protected = true;
                this.fail(round, error, 'CACHE_SCAN_ENTRY', candidate.workspace);
            }
            await closeWalk(walk);
            scanner.inspected = undefined;
            if (complete)
                this.remember(candidate);
            return;
        }
        const cursor = scanner.cursors[scanner.next % scanner.cursors.length];
        scanner.next++;
        if (cursor.finished) {
            if (scanner.cursors.every(item => item.finished)) {
                this.lifecycle.completedTotals = this.lifecycle.passTotals;
                this.lifecycle.passTotals = emptyTotals();
                this.lifecycle.scanner = undefined;
                round.scanComplete = true;
            }
            return;
        }
        if (!this.takeScan(round))
            return;
        try {
            if (!cursor.directory) {
                assertSafeSync(cursor.path);
                cursor.directory = await opendir(cursor.path, { bufferSize: 1 });
            }
            const entry = await cursor.directory.read();
            if (!entry) {
                await cursor.directory.close();
                cursor.directory = undefined;
                cursor.finished = true;
                cursor.replayUntil = undefined;
                return;
            }
            if (cursor.replayUntil) {
                if (entry.name === cursor.replayUntil)
                    cursor.replayUntil = undefined;
                return;
            }
            cursor.lastName = entry.name;
            if (!entry.isDirectory() || entry.isSymbolicLink())
                return;
            let workspace;
            if (basename(cursor.path) === CONTROL) {
                if (!nonceValid(entry.name))
                    return;
                const root = dirname(cursor.path);
                try {
                    const value = await readJson(join(cursor.path, entry.name, 'owner.json'));
                    if (!ownerValid(value, root, entry.name, root === this.mediaRoot))
                        throw cacheError('CACHE_OWNER');
                    workspace = { root, owner: value };
                }
                catch (error) {
                    if (!missing(error))
                        throw error;
                    const path = join(cursor.path, entry.name);
                    const stat = await statSafe(path);
                    if (stat && this.now() - Number(stat.mtimeNs) / 1_000_000 >= this.policy.orphanTtlMs) {
                        try {
                            await this.removeStep({ path, bytes: 0, directory: true }, round);
                        }
                        catch (cleanupError) {
                            if (getErrorCode(cleanupError) !== 'ENOTEMPTY' && getErrorCode(cleanupError) !== 'EEXIST')
                                throw cleanupError;
                        }
                    }
                    return;
                }
            }
            else {
                if (!/^(?:media-|kkkkkk-10086-(?:ktr|render|debug)-)[a-zA-Z0-9-]+$/.test(entry.name))
                    return;
                const path = join(cursor.path, entry.name);
                const metadata = await readJson(join(path, META));
                if (!metadataValid(metadata) || metadata.version !== 1 || (metadata.kind === 'media') !== (cursor.path === this.mediaRoot))
                    return;
                const existing = await statSafe(join(cursor.path, CONTROL, metadata.nonce, 'owner.json'));
                if (existing)
                    return;
                const stat = await lstat(path, { bigint: true });
                const owner = {
                    ...this.identity(metadata.nonce, metadata.nonce),
                    kind: metadata.kind,
                    createdAt: metadata.createdAt,
                    originalName: entry.name,
                    tombName: `${GC_PREFIX}${metadata.nonce}`,
                    phase: 'ready',
                    dev: stat.dev.toString(),
                    ino: stat.ino.toString(),
                    legacy: { version: 1, host: metadata.host, pid: metadata.pid, nonce: metadata.nonce }
                };
                workspace = { root: cursor.path, owner };
            }
            const candidate = { workspace, files: 0, bytes: 0, modified: workspace.owner.createdAt, protected: false };
            this.lifecycle.inventory.delete(controlPath(workspace));
            this.makeInventoryRoom(1);
            scanner.inspected = { candidate, walk: { frames: [] } };
            const path = await this.locate(workspace);
            if (!path || workspace.owner.phase !== 'ready') {
                scanner.inspected = undefined;
                this.remember(candidate);
                return;
            }
            const metadata = await this.metadata(workspace, path);
            candidate.modified = Math.max(metadata.createdAt, metadata.releasedAt ?? 0);
            scanner.inspected.walk.frames.push({ path, complete: false });
        }
        catch (error) {
            await closeWalk(scanner.inspected?.walk);
            scanner.inspected = undefined;
            if (missing(error)) {
                if (!cursor.directory)
                    cursor.finished = true;
            }
            else
                this.fail(round, error, 'CACHE_SCAN_ENTRY');
        }
    }
    capacity(candidate) {
        const bucket = candidate.workspace.owner.kind === 'debug' ? 'debug' : 'general';
        const complete = this.lifecycle.completedTotals[bucket];
        const partial = this.lifecycle.passTotals[bucket];
        let files = 0;
        let bytes = 0;
        for (const value of this.lifecycle.inventory.values()) {
            if ((value.workspace.owner.kind === 'debug') === (bucket === 'debug')) {
                files += value.files;
                bytes += value.bytes;
            }
        }
        const maxFiles = bucket === 'debug' ? this.policy.debugMaxFiles : this.policy.maxFiles;
        const maxBytes = bucket === 'debug' ? this.policy.debugMaxBytes : this.policy.maxBytes;
        return (Math.max(files, partial.files, complete.files) > maxFiles || Math.max(bytes, partial.bytes, complete.bytes) > maxBytes) &&
            this.now() - candidate.modified >= this.policy.minAgeMs;
    }
    newJob(candidate, round) {
        if (!this.hasBudget(round)) {
            round.result.more = true;
            return;
        }
        const job = {
            type: 'delete',
            pool: 'control',
            id: randomUUID(),
            workspace: candidate.workspace,
            phase: 'claim',
            lastEndedAt: 0,
            active: false,
            capacity: this.capacity(candidate),
            modified: candidate.modified,
            files: candidate.files,
            bytes: candidate.bytes,
            recovered: candidate.first
        };
        this.reserve(job);
        this.lifecycle.task = job.id;
        this.lifecycle.inventory.delete(controlPath(candidate.workspace));
        return job;
    }
    async closeJob(job) {
        if (job.directory)
            await job.directory.close();
        job.directory = undefined;
        await closeWalk(job.walk);
        job.walk = undefined;
    }
    async pauseJob(job, round, forget = false) {
        await this.closeJob(job);
        for (const id of [job.retention, job.gc]) {
            const lock = id ? this.lifecycle.responsibilities.get(id) : undefined;
            if (lock?.type === 'unlock')
                await this.finishUnlock(lock, round, !round || round.attempts >= this.policy.deleteLimit);
        }
        job.retention = undefined;
        job.gc = undefined;
        if (forget || job.workspace.owner.phase === 'deleting') {
            this.remember({ workspace: job.workspace, files: job.files, bytes: job.bytes, modified: job.modified, protected: false, first: job.recovered });
            this.lifecycle.responsibilities.delete(job.id);
            if (this.lifecycle.task === job.id)
                this.lifecycle.task = undefined;
        }
        else {
            job.phase = 'claim';
            job.pendingName = undefined;
            job.proof = undefined;
            job.proofStage = undefined;
            job.removal = undefined;
            job.lease = undefined;
        }
    }
    async finishJob(job) {
        await this.closeJob(job);
        this.lifecycle.responsibilities.delete(job.id);
        this.lifecycle.inventory.delete(controlPath(job.workspace));
        if (this.lifecycle.task === job.id)
            this.lifecycle.task = undefined;
        const bucket = job.workspace.owner.kind === 'debug' ? 'debug' : 'general';
        for (const totals of [this.lifecycle.passTotals, this.lifecycle.completedTotals]) {
            totals[bucket].files = Math.max(0, totals[bucket].files - job.files);
            totals[bucket].bytes = Math.max(0, totals[bucket].bytes - job.bytes);
        }
    }
    async nextName(job, path, round) {
        if (job.pendingName)
            return job.pendingName;
        if (!job.directory) {
            assertSafeSync(path);
            try {
                job.directory = await opendir(path, { bufferSize: 1 });
            }
            catch (error) {
                if (missing(error))
                    return null;
                throw error;
            }
        }
        if (!this.takeScan(round))
            return;
        const entry = await job.directory.read();
        if (entry) {
            job.pendingName = entry.name;
            return entry.name;
        }
        await job.directory.close();
        job.directory = undefined;
        return null;
    }
    async validateDone(job, path, round) {
        const donePath = join(controlPath(job.workspace), 'done');
        const name = await this.nextName(job, donePath, round);
        if (name === undefined)
            return false;
        if (name === null)
            return true;
        if (name.startsWith('.meta-')) {
            job.pendingName = undefined;
            return false;
        }
        const nonce = name.endsWith('.json') ? name.slice(0, -5) : '';
        if (!nonceValid(nonce))
            throw cacheError('CACHE_COMPLETION');
        if (!job.proof) {
            if (!this.takeScan(round))
                return false;
            const proof = await readJson(join(donePath, name));
            if (!completionValid(proof, job.workspace, nonce))
                throw cacheError('CACHE_COMPLETION');
            if (proof.action !== 'release') {
                job.pendingName = undefined;
                return false;
            }
            job.proof = proof;
            job.proofStage = 'check';
        }
        const proof = job.proof;
        if (job.proofStage === 'check') {
            const leasePath = join(path, LEASES, `${proof.leaseNonce}.json`);
            const stat = await statSafe(leasePath);
            if (stat && !proof.rollback) {
                if (!this.takeScan(round))
                    return false;
                const lease = await readJson(leasePath);
                if (!identityValid(lease) || !sameIdentity(lease, proof))
                    throw cacheError('CACHE_COMPLETION');
            }
            job.proofStage = 'merge';
        }
        if (job.proofStage === 'merge') {
            job.metadata = await this.mergeProof(job.workspace, path, proof);
            job.lastEndedAt = Math.max(job.lastEndedAt, proof.endedAt);
            job.proofStage = 'remove';
        }
        if (!(await this.removeLease(job.workspace, path, proof, round, job.removal ??= {})))
            return false;
        job.proof = undefined;
        job.proofStage = undefined;
        job.removal = undefined;
        job.pendingName = undefined;
        return false;
    }
    async validateLease(job, path, round) {
        const name = await this.nextName(job, join(path, LEASES), round);
        if (name === undefined)
            return false;
        if (name === null)
            return true;
        const leasePath = join(path, LEASES, name);
        if (!job.lease) {
            if (!this.takeScan(round))
                return false;
            const value = await readJson(leasePath);
            if (!identityValid(value) || (value.version === 2 && value.workspaceNonce !== job.workspace.owner.workspaceNonce))
                throw cacheError('CACHE_LEASE');
            if (name !== `${value.nonce}.json`)
                throw cacheError('CACHE_LEASE');
            job.lease = value;
        }
        const value = job.lease;
        if (!job.proof) {
            if (round.result.scanned >= this.policy.scanLimit)
                return false;
            const proof = await this.completion(job.workspace, value.nonce, round);
            if (proof?.action === 'release' && sameIdentity(proof, value)) {
                job.proof = proof;
                job.proofStage = 'merge';
            }
            else if (this.protectedLease(value)) {
                job.active = true;
            }
            else {
                const stat = await lstat(leasePath);
                if (this.now() - Math.max(job.workspace.owner.createdAt, stat.mtimeMs) < this.policy.orphanTtlMs)
                    job.active = true;
                else
                    job.orphan = true;
            }
        }
        if (job.proof) {
            if (job.proofStage === 'merge') {
                job.metadata = await this.mergeProof(job.workspace, path, job.proof);
                job.lastEndedAt = Math.max(job.lastEndedAt, job.proof.endedAt);
                job.proofStage = 'remove';
            }
            if (!(await this.removeLease(job.workspace, path, job.proof, round, job.removal ??= {})))
                return false;
        }
        job.proof = undefined;
        job.proofStage = undefined;
        job.removal = undefined;
        job.lease = undefined;
        job.pendingName = undefined;
        return false;
    }
    async recoverTomb(job, round) {
        const path = await this.locate(job.workspace);
        if (!path) {
            job.phase = 'control';
            return true;
        }
        job.recoveryPosition ??= 0;
        while (job.recoveryPosition < 2) {
            const name = job.recoveryPosition === 0 ? RETENTION : CLAIM;
            const snapshot = await this.lockSnapshot(job.workspace, name);
            if (snapshot) {
                if (!(await this.recoverLock(job.workspace, name, round, undefined, job.recovery ??= {})))
                    return false;
                job.recoveryChanged = true;
            }
            job.recovery = undefined;
            job.recoveryPosition++;
        }
        if (job.recoveryDone)
            return true;
        const name = await this.nextName(job, join(controlPath(job.workspace), 'done'), round);
        if (name === undefined)
            return false;
        if (name !== null) {
            if (name.startsWith('.meta-')) {
                if (!(await this.removePath(join(controlPath(job.workspace), 'done', name), round)))
                    return false;
                job.recoveryChanged = true;
            }
            else {
                const nonce = name.endsWith('.json') ? name.slice(0, -5) : '';
                if (!nonceValid(nonce))
                    throw cacheError('CACHE_COMPLETION');
                if (!job.recoveryProof) {
                    if (!this.takeScan(round))
                        return false;
                    const value = await readJson(join(controlPath(job.workspace), 'done', name));
                    if (!completionValid(value, job.workspace, nonce))
                        throw cacheError('CACHE_COMPLETION');
                    job.recoveryProof = value;
                }
                const proof = job.recoveryProof;
                if (proof.action === 'unlock') {
                    const lock = await this.lockSnapshot(job.workspace, proof.lockPath);
                    if (lock) {
                        if (!sameDirectory(proof, lock) || (lock.identity && !sameIdentity(proof, lock.identity)))
                            throw cacheError('CACHE_UNLOCK_REPLACED');
                        if (!(await this.recoverLock(job.workspace, proof.lockPath, round, { ...lock, identity: proof }, job.recovery ??= {})))
                            return false;
                    }
                }
                if (!(await this.removePath(join(controlPath(job.workspace), 'done', name), round)))
                    return false;
                job.recoveryChanged = true;
            }
            job.pendingName = undefined;
            job.recoveryProof = undefined;
            job.recovery = undefined;
            return false;
        }
        job.recoveryDone = true;
        if (job.recoveryChanged) {
            job.recovered = true;
            job.readyRound = round.number + 1;
            job.recoveryChanged = false;
            round.result.more = true;
            return false;
        }
        job.recovered = true;
        return true;
    }
    async claimJob(job, round) {
        const workspace = job.workspace;
        let path = await this.locate(workspace);
        if (!path && !(await statSafe(controlPath(workspace)))) {
            await this.finishJob(job);
            return false;
        }
        if (workspace.owner.legacy && !(await statSafe(join(controlPath(workspace), 'owner.json')))) {
            if (!path) {
                await this.finishJob(job);
                return false;
            }
            assertSafeSync(join(workspace.root, CONTROL));
            await mkdir(join(workspace.root, CONTROL), { recursive: true });
            try {
                await mkdir(controlPath(workspace));
                await this.putOwner(workspace);
            }
            catch (error) {
                if (getErrorCode(error) !== 'EEXIST')
                    throw error;
                const value = await readJson(join(controlPath(workspace), 'owner.json'));
                if (!ownerValid(value, workspace.root, workspace.owner.workspaceNonce, workspace.root === this.mediaRoot) ||
                    !value.legacy || !sameIdentity(value.legacy, workspace.owner.legacy))
                    throw cacheError('CACHE_IDENTITY');
                workspace.owner = value;
            }
        }
        else
            workspace.owner = await this.readOwner(workspace);
        if (workspace.owner.phase === 'preparing' && !job.allocation) {
            if (round.result.scanned >= this.policy.scanLimit)
                return false;
            const proof = await this.completion(workspace, workspace.owner.workspaceNonce, round);
            if (proof?.action === 'allocation')
                job.allocation = true;
            if (!job.allocation && (this.protectedLease(workspace.owner) || this.now() - workspace.owner.createdAt < this.policy.orphanTtlMs)) {
                await this.finishJob(job);
                return false;
            }
        }
        path = await this.locate(workspace);
        if (!path) {
            job.phase = 'control';
            return true;
        }
        if (workspace.owner.phase === 'deleting' || path === tombPath(workspace)) {
            workspace.owner.phase = 'deleting';
            if (job.readyRound && job.readyRound > round.number)
                return false;
            if (!(await this.recoverTomb(job, round)))
                return false;
            if (!(await this.locate(workspace))) {
                job.phase = 'control';
                return true;
            }
            if (path === originalPath(workspace)) {
                if (round.result.deleted > 0)
                    return false;
                const lock = await this.acquireLock(workspace, CLAIM, round, undefined, job.recovery ??= {});
                if (!lock)
                    return false;
                job.gc = lock.id;
                await rename(path, tombPath(workspace));
                path = tombPath(workspace);
                job.phase = 'delete';
            }
            else {
                job.phase = 'payload';
            }
            job.walk ??= { frames: [{ path, complete: false }] };
            return true;
        }
        if (workspace.owner.phase === 'preparing') {
            if (workspace.owner.dev === undefined || workspace.owner.ino === undefined) {
                if (!(await this.removeStep({ path: originalPath(workspace), bytes: 0, directory: true }, round)))
                    return false;
                job.phase = 'control';
                return true;
            }
            job.allocation = true;
        }
        const held = job.gc ? this.lifecycle.responsibilities.get(job.gc) : undefined;
        const gc = held?.type === 'unlock' ? held : await this.acquireLock(workspace, CLAIM, round, undefined, job.recovery ??= {});
        if (!gc)
            return false;
        if (held && !(await this.matchesLock(gc)))
            throw cacheError('CACHE_UNLOCK_REPLACED');
        job.gc = gc.id;
        const retention = await this.acquireLock(workspace, RETENTION, round, undefined, job.recovery ??= {});
        if (!retention)
            return false;
        job.retention = retention.id;
        path = await this.locate(workspace);
        if (path !== originalPath(workspace))
            throw cacheError('CACHE_IDENTITY');
        if (job.allocation) {
            job.phase = 'inspect';
            job.walk = { frames: [{ path, complete: false }] };
        }
        else {
            job.metadata = await this.metadata(workspace, path);
            job.lastEndedAt = job.metadata.lastEndedAt ?? job.metadata.releasedAt ?? 0;
            job.phase = 'done';
        }
        return true;
    }
    async advanceJob(job, round) {
        while (!round.deleteStopped && round.attempts < this.policy.deleteLimit) {
            const scanned = round.result.scanned;
            const attempts = round.attempts;
            const phase = job.phase;
            if (round.result.deleted > 0 && round.result.bytes >= this.policy.deleteByteLimit)
                return;
            if (job.phase === 'claim') {
                if (!(await this.claimJob(job, round)))
                    return;
            }
            else if (job.phase === 'done') {
                const path = await this.locate(job.workspace);
                if (!path) {
                    job.phase = 'control';
                    continue;
                }
                if (await this.validateDone(job, path, round))
                    job.phase = 'leases';
            }
            else if (job.phase === 'leases') {
                const path = await this.locate(job.workspace);
                if (!path) {
                    job.phase = 'control';
                    continue;
                }
                if (!(await this.validateLease(job, path, round))) {
                    if (job.active) {
                        round.inUse = true;
                        await this.pauseJob(job, round, true);
                        this.lifecycle.inventory.delete(controlPath(job.workspace));
                        return;
                    }
                    if (round.result.scanned === scanned && round.attempts === attempts)
                        return;
                    continue;
                }
                const metadata = await this.metadata(job.workspace, path);
                const releasedAt = Math.max(metadata.lastEndedAt ?? metadata.releasedAt ?? 0, job.lastEndedAt);
                if (releasedAt > 0 && metadata.releasedAt !== releasedAt)
                    await this.putMetadata(path, { ...metadata, releasedAt });
                const expiresAt = metadata.expiresAt;
                const expired = expiresAt !== undefined ? this.now() >= expiresAt : this.now() - metadata.createdAt >= this.policy.orphanTtlMs;
                const oldEnough = this.now() - Math.max(job.modified, releasedAt) >= this.policy.minAgeMs;
                if ((!expired && !(job.capacity && oldEnough)) || (job.orphan && this.now() - metadata.createdAt < this.policy.orphanTtlMs)) {
                    await this.pauseJob(job, round, true);
                    this.lifecycle.inventory.delete(controlPath(job.workspace));
                    return;
                }
                job.phase = 'inspect';
                job.walk = { frames: [{ path, complete: false }] };
            }
            else if (job.phase === 'inspect') {
                const walk = job.walk;
                const step = await this.walkDelete(walk, round, new Set([CLAIM, RETENTION]));
                if (step) {
                    walk.pending = undefined;
                    continue;
                }
                if (walk.frames.length > 0)
                    return;
                const workspace = job.workspace;
                workspace.owner.phase = 'deleting';
                await this.putOwner(workspace);
                await rename(originalPath(workspace), tombPath(workspace));
                job.phase = 'delete';
                job.walk = { frames: [{ path: tombPath(workspace), complete: false }] };
            }
            else if (job.phase === 'payload') {
                const path = await this.locate(job.workspace);
                if (!path) {
                    job.phase = 'control-scan';
                    job.walk = undefined;
                    continue;
                }
                job.walk ??= { frames: [{ path, complete: false }] };
                const step = await this.walkDelete(job.walk, round, new Set([META, CLAIM, RETENTION]));
                if (!step && job.walk.frames.length > 0)
                    return;
                await closeWalk(job.walk);
                if ((!step || (step.directory && step.path === path)) &&
                    !(await statSafe(join(path, META))) && !(await statSafe(join(path, CLAIM))) && !(await statSafe(join(path, RETENTION)))) {
                    if (!(await this.removeStep({ path, bytes: 0, directory: true }, round)))
                        return;
                    job.walk = undefined;
                    job.phase = 'control-scan';
                    continue;
                }
                if (round.result.deleted > 0) {
                    job.readyRound = round.number + 1;
                    round.result.more = true;
                    return;
                }
                const lock = await this.acquireLock(job.workspace, CLAIM, round, undefined, job.recovery ??= {});
                if (!lock) {
                    job.phase = 'claim';
                    job.recoveryPosition = 0;
                    job.recoveryDone = false;
                    job.recovered = false;
                    return;
                }
                job.gc = lock.id;
                job.phase = 'delete';
            }
            else if (job.phase === 'delete') {
                const path = await this.locate(job.workspace);
                if (!path) {
                    job.phase = 'control';
                    continue;
                }
                job.walk ??= { frames: [{ path, complete: false }] };
                const complete = await this.drainWalk(job.walk, round, new Set([META, CLAIM, RETENTION]), false);
                if (!complete)
                    return;
                job.walk = undefined;
                if (!(await this.removePath(join(path, META), round)))
                    return;
                job.payloadComplete = true;
                job.phase = 'unlock';
            }
            else if (job.phase === 'unlock') {
                for (const id of [job.retention, job.gc]) {
                    const record = id && this.lifecycle.responsibilities.get(id);
                    if (record && record.type === 'unlock')
                        await this.finishUnlock(record, round, round.attempts >= this.policy.deleteLimit);
                }
                job.retention = undefined;
                job.gc = undefined;
                job.phase = 'claim';
                job.recovered = false;
                job.recoveryPosition = 0;
                job.recoveryChanged = true;
                job.recovery = undefined;
                job.recoveryDone = false;
                const path = await this.locate(job.workspace);
                if (!path) {
                    job.phase = 'control';
                    continue;
                }
                if (!(await statSafe(join(path, RETENTION))) && !(await statSafe(join(path, CLAIM)))) {
                    if (await this.removeStep({ path, bytes: 0, directory: true }, round)) {
                        job.phase = 'control';
                        continue;
                    }
                }
                round.result.more = true;
                return;
            }
            else if (job.phase === 'control-scan') {
                if (await this.locate(job.workspace))
                    throw cacheError('CACHE_IDENTITY');
                const root = controlPath(job.workspace);
                if (!(await statSafe(root))) {
                    await this.finishJob(job);
                    return;
                }
                if (!job.controlOwnerRemoved) {
                    job.walk ??= { frames: [{ path: root, complete: false }] };
                    const step = await this.walkDelete(job.walk, round, new Set(['owner.json']));
                    if (!step && job.walk.frames.length > 0)
                        return;
                    await closeWalk(job.walk);
                }
                job.phase = 'control';
            }
            else if (job.phase === 'control') {
                if (await this.locate(job.workspace))
                    throw cacheError('CACHE_IDENTITY');
                const root = controlPath(job.workspace);
                const stat = await statSafe(root);
                if (!stat) {
                    await this.finishJob(job);
                    return;
                }
                if (!job.controlOwnerRemoved) {
                    job.walk ??= { frames: [{ path: root, complete: false }] };
                    if (!(await this.drainWalk(job.walk, round, new Set(['owner.json']), false))) {
                        await closeWalk(job.walk);
                        job.phase = 'control-scan';
                        return;
                    }
                    job.walk = undefined;
                }
                if (!job.controlOwnerRemoved) {
                    if (!(await this.removePath(join(root, 'owner.json'), round)))
                        return;
                    job.controlOwnerRemoved = true;
                }
                if (!(await this.removeStep({ path: root, bytes: 0, directory: true }, round)))
                    return;
                await this.finishJob(job);
                return;
            }
            if (round.result.scanned === scanned && round.attempts === attempts && job.phase === phase)
                return;
        }
    }
    round(target) {
        return {
            result: { scanned: 0, deleted: 0, bytes: 0, failed: 0 },
            attempts: 0,
            number: ++this.lifecycle.round,
            target: target && controlPath(target),
            inUse: false
        };
    }
    async rollbackAllocation(record, round) {
        const run = async (budget) => {
            const workspace = record.workspace;
            const control = controlPath(workspace);
            if (!record.controlIdentity) {
                this.lifecycle.responsibilities.delete(record.id);
                return;
            }
            const stat = await statSafe(control);
            if (!stat) {
                this.lifecycle.responsibilities.delete(record.id);
                return;
            }
            if (!sameDirectory(stat, record.controlIdentity))
                throw cacheError('CACHE_IDENTITY');
            const ownerPath = join(control, 'owner.json');
            if (!record.directoryCreated) {
                const walk = { frames: [{ path: control, complete: false }] };
                try {
                    if (!(await this.drainWalk(walk, budget, new Set(['owner.json']), false)))
                        return;
                    if (await statSafe(ownerPath)) {
                        await this.readOwner(workspace);
                        if (!(await this.removePath(ownerPath, budget)))
                            return;
                    }
                    if (await this.removeStep({ path: control, bytes: 0, directory: true }, budget))
                        this.lifecycle.responsibilities.delete(record.id);
                }
                finally {
                    await closeWalk(walk);
                }
                return;
            }
            let validOwner = false;
            try {
                await this.readOwner(workspace);
                validOwner = true;
            }
            catch (error) {
                if (!missing(error))
                    throw error;
            }
            if (!validOwner)
                await this.putOwner(workspace);
            await this.publishEnded(record);
            this.remember({ workspace, files: 0, bytes: 0, modified: workspace.owner.createdAt, protected: false });
            if (!this.lifecycle.task) {
                const job = this.newJob({ workspace, files: 0, bytes: 0, modified: workspace.owner.createdAt, protected: false }, budget);
                if (job) {
                    job.allocation = true;
                    await this.advanceJob(job, budget);
                    if (job.phase === 'delete' || job.phase === 'unlock')
                        await this.suspendDeletion(job, budget);
                }
            }
            if (!(await statSafe(ownerPath)) && !(await statSafe(control)))
                this.lifecycle.responsibilities.delete(record.id);
        };
        if (round)
            await run(round);
        else
            await this.exclusive(async () => { await run(this.round(record.workspace)); });
    }
    async retryResponsibilities(round, limit) {
        const selected = [];
        for (const record of this.lifecycle.responsibilities.values()) {
            if ((record.type === 'release' || record.type === 'allocation') && record.state !== 'ended')
                continue;
            if (record.type === 'delete')
                continue;
            if (record.type === 'unlock' && record.state === 'active' && !record.parent)
                continue;
            selected.push(record.id);
            if (selected.length >= limit)
                break;
        }
        for (const id of selected) {
            if (!this.hasBudget(round))
                return;
            const record = this.lifecycle.responsibilities.get(id);
            if (!record || record.type === 'delete')
                continue;
            if (!(record.type === 'unlock' && record.parent) && !this.takeScan(round))
                return;
            this.lifecycle.responsibilities.delete(id);
            this.lifecycle.responsibilities.set(id, record);
            try {
                if (record.type === 'unlock') {
                    if (record.parent)
                        await this.resumeRecovery(record, round);
                    else
                        await this.finishUnlock(record, round);
                }
                else if (record.type === 'allocation') {
                    await this.rollbackAllocation(record, round);
                }
                else if (!record.persisted && !(await this.publishEnded(record))) {
                    this.fail(round, cacheError('CACHE_RELEASE'), 'CACHE_RELEASE_RETRY', record.workspace);
                }
            }
            catch (error) {
                this.fail(round, error, 'CACHE_RETRY', record.workspace);
            }
        }
    }
    async suspendDeletion(job, round) {
        if (job.type !== 'delete' || !this.lifecycle.responsibilities.has(job.id))
            return;
        await closeWalk(job.walk);
        if (job.directory)
            await job.directory.close();
        job.directory = undefined;
        for (const id of [job.retention, job.gc]) {
            const record = id ? this.lifecycle.responsibilities.get(id) : undefined;
            if (record?.type === 'unlock')
                await this.finishUnlock(record, round, true);
        }
        job.retention = undefined;
        job.gc = undefined;
        job.phase = 'claim';
        job.recovered = false;
        job.recoveryPosition = 0;
        job.recoveryChanged = true;
        job.recovery = undefined;
        job.recoveryDone = false;
        job.recoveryProof = undefined;
        round.result.more = true;
    }
    async runSweep(target) {
        const round = this.round(target);
        if (this.closed || this.generation !== this.lifecycle.generation || this.policy.scanLimit < 1 || this.policy.deleteLimit < 1)
            return round.result;
        let currentWorkspace = target;
        const execute = async () => {
            const existingTask = this.lifecycle.task ? this.lifecycle.responsibilities.get(this.lifecycle.task) : undefined;
            let task = existingTask?.type === 'delete' ? existingTask : undefined;
            if (target && task && controlPath(task.workspace) !== controlPath(target)) {
                currentWorkspace = task.workspace;
                await this.pauseJob(task, round, true);
                task = undefined;
            }
            currentWorkspace = target;
            if (target && !task)
                task = this.newJob({ workspace: target, files: 0, bytes: 0, modified: target.owner.createdAt, protected: false }, round);
            let firstKey;
            let firstDeleting = false;
            if (!task && !target) {
                for (const [key, candidate] of this.lifecycle.inventory) {
                    if (!candidate.first)
                        continue;
                    firstKey = key;
                    firstDeleting = candidate.workspace.owner.phase === 'deleting';
                    break;
                }
            }
            currentWorkspace = undefined;
            const lane = this.lifecycle.turn++ % 3;
            const smallBudget = this.policy.scanLimit < 4;
            const firstOpportunity = (task
                ? task.workspace.owner.phase === 'deleting' && (task.recovered || task.phase === 'payload')
                : firstDeleting) && (!smallBudget || lane === 2);
            if (!firstOpportunity && !target) {
                const retryLimit = Math.floor(this.policy.scanLimit / 4);
                if (!smallBudget || lane === 0) {
                    round.scanStop = smallBudget ? this.policy.scanLimit : retryLimit;
                    try {
                        await this.retryResponsibilities(round, Math.max(1, retryLimit));
                    }
                    finally {
                        round.scanStop = undefined;
                    }
                }
            }
            if (!target && !firstOpportunity && (!smallBudget || lane === 1) && round.result.scanned < this.policy.scanLimit) {
                const scanEnd = Math.min(this.policy.scanLimit, round.result.scanned + Math.max(1, Math.floor(this.policy.scanLimit / 3)));
                let advances = 0;
                round.scanStop = scanEnd;
                try {
                    while (!round.scanComplete && round.result.scanned < scanEnd && advances++ < 8 + this.policy.scanLimit)
                        await this.scanStep(round);
                }
                finally {
                    round.scanStop = undefined;
                }
            }
            if (!task && this.lifecycle.task) {
                const pending = this.lifecycle.responsibilities.get(this.lifecycle.task);
                if (pending?.type === 'delete')
                    task = pending;
            }
            if (!task && !target) {
                const candidate = (firstKey ? this.lifecycle.inventory.get(firstKey) : undefined) ?? this.lifecycle.inventory.values().next().value;
                if (candidate) {
                    currentWorkspace = candidate.workspace;
                    task = this.newJob(candidate, round);
                }
            }
            const visited = new Set();
            while (task && this.hasBudget(round)) {
                const key = controlPath(task.workspace);
                visited.add(key);
                currentWorkspace = task.workspace;
                round.inUse = false;
                const scanned = round.result.scanned;
                const attempts = round.attempts;
                try {
                    round.blocked = false;
                    const failures = round.result.failed;
                    await this.advanceJob(task, round);
                    if (task.phase === 'delete' || task.phase === 'unlock')
                        await this.suspendDeletion(task, round);
                    if (task.phase === 'control') {
                        await closeWalk(task.walk);
                        task.phase = 'control-scan';
                    }
                    if ((round.blocked || round.result.failed > failures) && this.lifecycle.responsibilities.has(task.id)) {
                        task.recovered = false;
                        await this.pauseJob(task, round, true);
                    }
                    else if (!target && task.readyRound && task.readyRound > round.number && this.hasBudget(round)) {
                        await this.pauseJob(task, round, true);
                    }
                }
                catch (error) {
                    this.fail(round, error, 'CACHE_DELETE', task.workspace);
                    task.failedRound = round.number;
                    task.recovered = false;
                    await this.pauseJob(task, round, true);
                }
                for (const record of this.lifecycle.responsibilities.values()) {
                    if ((record.type === 'release' || record.type === 'allocation') && record.cleanup && controlPath(record.workspace) === key) {
                        record.cleanup.attempted = true;
                        record.cleanup.inUse = round.inUse;
                    }
                }
                if (this.lifecycle.responsibilities.has(task.id)) {
                    if (task.phase === 'claim' && this.hasBudget(round) && !round.blocked && (!task.readyRound || task.readyRound <= round.number) &&
                        (round.result.scanned > scanned || round.attempts > attempts))
                        continue;
                    break;
                }
                if (target || !this.hasBudget(round))
                    break;
                task = undefined;
                for (const [path, candidate] of this.lifecycle.inventory) {
                    if (visited.has(path))
                        continue;
                    currentWorkspace = candidate.workspace;
                    task = this.newJob(candidate, round);
                    break;
                }
            }
            currentWorkspace = undefined;
            if (firstOpportunity && !target && round.result.scanned < this.policy.scanLimit)
                await this.scanStep(round);
            if (firstOpportunity && !target && round.result.scanned < this.policy.scanLimit && round.result.bytes < this.policy.deleteByteLimit) {
                await this.retryResponsibilities(round, Math.max(1, Math.floor(this.policy.scanLimit / 4)));
            }
            let pending = false;
            for (const record of this.lifecycle.responsibilities.values()) {
                if (record.type === 'delete' || record.type === 'unlock' || record.state === 'ended') {
                    pending = true;
                    break;
                }
            }
            round.result.more ||= Boolean(this.lifecycle.scanner || this.lifecycle.inventory.size > 0 || pending);
        };
        try {
            if (!(await this.exclusive(execute)))
                round.result.more = true;
        }
        catch (error) {
            this.fail(round, error, 'CACHE_SWEEP', currentWorkspace);
        }
        if (target && round.inUse)
            throw cacheError('CACHE_IN_USE');
        if (target && round.firstError)
            throw round.firstError;
        return round.result;
    }
    async cleanupWorkspace(record, release) {
        if (!this.lifecycle.responsibilities.has(record.id))
            this.reserve(record);
        const request = record.cleanup = { attempted: false };
        try {
            await release();
            if (this.closed || this.generation !== this.lifecycle.generation)
                return;
            const workspace = record.workspace;
            this.remember({ workspace, files: 0, bytes: 0, modified: workspace.owner.createdAt, protected: false });
            while (this.lifecycle.running || this.lifecycle.control) {
                await (this.lifecycle.running ?? this.lifecycle.control)?.catch(noop);
                if (request.attempted || request.error)
                    break;
            }
            if (!request.attempted && !request.error) {
                const running = this.runSweep(workspace);
                this.lifecycle.running = running;
                try {
                    await running;
                }
                finally {
                    if (this.lifecycle.running === running)
                        this.lifecycle.running = undefined;
                }
            }
            if (request.inUse)
                throw cacheError('CACHE_IN_USE');
            if (request.error)
                throw request.error;
        }
        finally {
            record.cleanup = undefined;
            if (record.persisted)
                this.lifecycle.responsibilities.delete(record.id);
        }
    }
    sweep() {
        if (this.closed || this.generation !== this.lifecycle.generation)
            return Promise.resolve({ scanned: 0, deleted: 0, bytes: 0, failed: 0 });
        if (this.lifecycle.running)
            return this.lifecycle.running;
        const running = this.runSweep();
        this.lifecycle.running = running;
        running.finally(() => { if (this.lifecycle.running === running)
            this.lifecycle.running = undefined; }).catch(noop);
        return running;
    }
    close() {
        this.closed = true;
        this.closing ??= (async () => {
            if (this.admitted > 0) {
                this.admissionDrain ??= Promise.withResolvers();
                await this.admissionDrain.promise;
            }
            await this.lifecycle.running?.catch(noop);
            await this.lifecycle.control?.catch(noop);
            if (this.generation !== this.lifecycle.generation)
                return;
            const scanner = this.lifecycle.scanner;
            if (scanner) {
                for (const cursor of scanner.cursors)
                    if (cursor.directory)
                        await cursor.directory.close();
                await closeWalk(scanner.inspected?.walk);
                this.lifecycle.scanner = undefined;
                this.lifecycle.passTotals = emptyTotals();
            }
            const task = this.lifecycle.task ? this.lifecycle.responsibilities.get(this.lifecycle.task) : undefined;
            if (task?.type === 'delete')
                await this.pauseJob(task, undefined, true);
        })();
        return this.closing;
    }
}
