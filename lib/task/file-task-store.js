/**
 * download-router — 生产 FileTaskStore（Phase 1，零依赖，Node >=18）。
 *
 * 契约：docs/ARCHITECTURE.md 7 + docs/TASK-LIFECYCLE.md + docs/API-CONTRACT.md。
 * - 唯一权威状态：<dataDir>/tasks/<taskId>/state.json（临时文件 + rename 原子替换）
 * - 同实例单写者队列串行；跨进程用 <dataDir>/locks/store.lock 短锁互斥（拿不到 STORE_BUSY）
 * - 所有读写均从磁盘重新加载，保证多个进程看到同一状态；返回深拷贝
 * - cleanup 只删任务记录/任务暂存目录，绝不删用户最终文件
 * - 进程内/跨进程 CAS、non-terminal key/claim 唯一、lease/recover 语义与 Memory 契约一致
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { isErrorCode } from '../policy/errors.js';
import {
    TASK_STATES, TERMINAL_TASK_STATES, NON_TERMINAL_TASK_STATES, ALLOWED_TRANSITIONS
} from './task-store.js';

const ALL_STATES_SET = new Set(TASK_STATES);
const TERMINAL_SET = new Set(TERMINAL_TASK_STATES);
const NON_TERMINAL_SET = new Set(NON_TERMINAL_TASK_STATES);
const BLOCKED_PATCH_KEYS = new Set(['taskId', 'sessionId', 'createdAt', 'idempotencyKey', 'destinationClaim', 'params']);
const TERMINAL_WHITELIST = new Set(['artifact', 'verification', 'result']);

function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function clone(v) { return structuredClone(v); }
function makeErr(code, message, details) {
    if (!isErrorCode(code)) code = 'INVALID_ARGUMENT';
    const e = new Error(message || code);
    e.name = 'TaskStoreError';
    e.code = code;
    if (details !== undefined) e.details = clone(details);
    return e;
}
function toMs(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v !== '') {
        const parsed = Date.parse(v);
        if (Number.isFinite(parsed)) return parsed;
    }
    return NaN;
}
function encodeCursor(offset) { return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url'); }
function decodeCursor(cursor) {
    if (typeof cursor !== 'string' || cursor === '') return null;
    try {
        const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (!isObject(parsed) || !Number.isInteger(parsed.offset) || parsed.offset < 0) return null;
        return parsed.offset;
    } catch { return null; }
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (e) { return e?.code === 'EPERM'; }
}
function safeTaskId(id) {
    return typeof id === 'string' && id !== '' && id !== '.' && id !== '..' && basename(id) === id && !/[\\/<>:"|?*\x00-\x1f]/.test(id);
}

/**
 * createFileTaskStore({ dataDir, now?, lockTimeoutMs?, lockRetryMs?, enableTestHooks? })
 * 返回七个规范方法；enableTestHooks=true 时追加 __injectCorrupt/__setTempDir/__failCleanup（仅测试用）。
 */
export function createFileTaskStore({ dataDir, now = () => Date.now(), lockTimeoutMs = 3000, lockRetryMs = 10, enableTestHooks = false, readOnly = false } = {}) {
    if (typeof dataDir !== 'string' || dataDir === '') throw new TypeError('dataDir is required');
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    const tasksDir = join(dataDir, 'tasks');
    const locksDir = join(dataDir, 'locks');
    const lockPath = join(locksDir, 'store.lock');
    if (!readOnly) {
        mkdirSync(tasksDir, { recursive: true });
        mkdirSync(locksDir, { recursive: true });
    }
    let tail = Promise.resolve();
    const host = hostname();

    function currentMs() {
        const value = Number(now());
        if (!Number.isFinite(value)) throw makeErr('STORE_IO_ERROR', 'clock returned a non-finite value');
        return value;
    }
    function serial(fn) {
        const run = tail.then(() => fn());
        tail = run.then(() => undefined, () => undefined);
        return run;
    }
    function validateId(taskId, field = 'taskId') {
        if (!safeTaskId(taskId)) throw makeErr('INVALID_ARGUMENT', field + ' must be a safe non-empty string', { field });
    }
    function validateLease(lease) {
        if (!isObject(lease)) throw makeErr('INVALID_ARGUMENT', 'lease must be an object');
        if (typeof lease.workerId !== 'string' || lease.workerId === '') throw makeErr('INVALID_ARGUMENT', 'lease.workerId required');
        if (typeof lease.pid !== 'number' || !Number.isFinite(lease.pid)) throw makeErr('INVALID_ARGUMENT', 'lease.pid must be a number');
        if (typeof lease.host !== 'string' || lease.host === '') throw makeErr('INVALID_ARGUMENT', 'lease.host required');
        const until = toMs(lease.leaseUntil);
        if (!Number.isFinite(until)) throw makeErr('INVALID_ARGUMENT', 'lease.leaseUntil must be epoch ms or ISO date');
        const hb = lease.heartbeatAt === undefined ? currentMs() : toMs(lease.heartbeatAt);
        if (!Number.isFinite(hb)) throw makeErr('INVALID_ARGUMENT', 'lease.heartbeatAt must be epoch ms or ISO date');
        return { workerId: lease.workerId, pid: lease.pid, host: lease.host, leaseUntil: until, heartbeatAt: hb };
    }

    function ensureWritable() { if (readOnly) throw makeErr('STORE_IO_ERROR', 'read-only TaskStore cannot mutate state'); }
    async function withStoreLock(fn) {
        if (readOnly) return await fn();
        const start = Date.now();
        mkdirSync(locksDir, { recursive: true });
        for (;;) {
            let fd;
            let acquired = false;
            try {
                try {
                    fd = openSync(lockPath, 'wx');
                    writeSync(fd, JSON.stringify({ pid: process.pid, host, token: randomBytes(8).toString('hex'), createdAt: new Date().toISOString() }), 0, 'utf8');
                    closeSync(fd); fd = undefined;
                    acquired = true;
                } catch (lockErr) {
                    // 只有确实由本次 open('wx') 拿到 fd（刚创建）时才清理；EEXIST 绝不能删掉别人的活锁。
                    if (fd !== undefined) { try { closeSync(fd); } catch { /* noop */ } try { unlinkSync(lockPath); } catch { /* noop */ } }
                    throw lockErr;
                }
                try { return await fn(); }
                finally {
                    // Windows：其他进程短暂读锁/释放句柄时 unlink 可能 EPERM/EBUSY，重试避免遗留带活 PID 的锁。
                    for (let i = 0; i < 40; i++) {
                        try { unlinkSync(lockPath); break; }
                        catch (e) {
                            if (!['EPERM', 'EACCES', 'EBUSY', 'ENOENT'].includes(e?.code)) break;
                            if (e?.code === 'ENOENT') break;
                            await sleep(5);
                        }
                    }
                }
            } catch (e) {
                // Windows 并发创建/删除同文件时 open('wx') 可能返回 EPERM/EACCES 而不是 EEXIST：
                // 若锁文件仍在且是活 owner，按竞争重试；若文件不存在且环境持续拒绝，则是真实权限错误。
                let contention = e?.code === 'EEXIST';
                if ((e?.code === 'EPERM' || e?.code === 'EACCES') && existsSync(lockPath)) contention = true;
                if ((e?.code === 'EPERM' || e?.code === 'EACCES') && !existsSync(lockPath)) {
                    if (Date.now() - start < lockTimeoutMs) { await sleep(Math.max(1, lockRetryMs)); continue; }
                    throw e;
                }
                if (!contention) {
                    if (e?.code === 'ENOENT' || e?.code === 'EROFS') throw e;
                    // fn() 抛出的业务错误保持原 code（TaskStoreError），不误判为锁竞争。
                    throw e;
                }
                let info = null;
                try { info = JSON.parse(readFileSync(lockPath, 'utf8')); } catch { info = null; }
                if (info && info.host === host && Number.isInteger(info.pid) && !pidAlive(info.pid)) {
                    try { unlinkSync(lockPath); } catch { /* noop */ }
                    continue;
                }
                if (Date.now() - start >= lockTimeoutMs) {
                    throw makeErr('STORE_BUSY', 'task store is locked by another process', { lockPath, owner: info?.pid ?? null });
                }
                await sleep(Math.max(1, lockRetryMs));
            }
        }
    }

    function taskDir(id) { return join(tasksDir, id); }
    function statePath(id) { return join(taskDir(id), 'state.json'); }
    function tempDirMarkerFile(id) { return join(taskDir(id), 'tempdir.json'); }
    function cleanupFailMarker(id) { return join(taskDir(id), 'cleanup-fail.flag'); }

    function readState(id) {
        const file = statePath(id);
        if (!existsSync(file)) return { kind: 'missing' };
        let raw;
        try { raw = readFileSync(file, 'utf8'); } catch { return { kind: 'corrupt', reason: 'io' }; }
        let rec;
        try { rec = JSON.parse(raw); } catch { return { kind: 'corrupt', reason: 'json' }; }
        if (!isObject(rec) || rec.taskId !== id || !ALL_STATES_SET.has(rec.state) || typeof rec.version !== 'number' || !isObject(rec.params) || !isObject(rec.artifact) || !isObject(rec.verification)) {
            return { kind: 'corrupt', reason: 'shape' };
        }
        return { kind: 'ok', rec };
    }

    function writeState(rec) {
        const dir = taskDir(rec.taskId);
        mkdirSync(dir, { recursive: true });
        const target = statePath(rec.taskId);
        const tmp = join(dir, `state.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
        try {
            writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8');
            renameSync(tmp, target);
        } catch (e) {
            try { unlinkSync(tmp); } catch { /* noop */ }
            throw makeErr('STORE_IO_ERROR', 'failed to persist task state: ' + (e?.message || e), { taskId: rec.taskId });
        }
    }

    function scanTaskDirs() {
        let entries;
        try { entries = readdirSync(tasksDir, { withFileTypes: true }); }
        catch (e) { if (e?.code === 'ENOENT') return []; throw makeErr('STORE_IO_ERROR', 'failed to list tasks dir: ' + (e?.message || e)); }
        const out = [];
        for (const ent of entries) {
            if (!ent.isDirectory()) continue;
            const id = ent.name;
            if (!safeTaskId(id)) continue;
            if (id.includes('.corrupt-')) continue;
            out.push(id);
        }
        out.sort();
        return out;
    }

    function loadAllValid() {
        const records = [];
        for (const id of scanTaskDirs()) {
            const s = readState(id);
            if (s.kind === 'ok') records.push(s.rec);
        }
        return records;
    }

    function expireCandidates(records, query) {
        const stateSet = query.states ? new Set(query.states) : null;
        const out = [];
        for (const rec of records) {
            if (query.sessionId !== undefined && rec.sessionId !== query.sessionId) continue;
            if (stateSet && !stateSet.has(rec.state)) continue;
            if (query.idempotencyKey !== undefined && rec.idempotencyKey !== query.idempotencyKey) continue;
            if (query.destinationClaim !== undefined && rec.destinationClaim !== query.destinationClaim) continue;
            if (query.leaseExpiredBefore !== undefined) {
                if (!NON_TERMINAL_SET.has(rec.state)) continue;
                if (!rec.lease || !(toMs(rec.lease.leaseUntil) < query.leaseExpiredBefore)) continue;
            }
            out.push(rec);
        }
        out.sort((a, b) => {
            const ta = toMs(a.createdAt); const tb = toMs(b.createdAt);
            if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
            const sa = String(a.createdAt); const sb = String(b.createdAt);
            if (sa !== sb) return sa < sb ? -1 : 1;
            return a.taskId < b.taskId ? -1 : (a.taskId > b.taskId ? 1 : 0);
        });
        return out;
    }

    function tempDirsFor(id, rec) {
        const out = [];
        try {
            const override = JSON.parse(readFileSync(tempDirMarkerFile(id), 'utf8'));
            if (typeof override?.dir === 'string' && override.dir) out.push(override.dir);
        } catch { /* no override */ }
        if (rec && typeof rec.destinationClaim === 'string' && rec.destinationClaim) {
            const staging = join(dirname(rec.destinationClaim), '.dsh-dl-staging', id);
            if (!out.includes(staging)) out.push(staging);
        }
        return out;
    }

    function removeStagingDir(path, id) {
        if (!existsSync(path)) return;
        // 仅删除受管的 .dsh-dl-staging/<taskId> 目录，避免误删用户文件。
        if (!path.endsWith(join('.dsh-dl-staging', id))) return;
        rmSync(path, { recursive: true, force: true });
    }

    const store = {
        create(record, opts = {}) {
            return serial(() => withStoreLock(() => {
                ensureWritable();
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (!isObject(record)) throw makeErr('INVALID_ARGUMENT', 'record must be an object');
                validateId(record.taskId);
                if (typeof record.sessionId !== 'string' || record.sessionId === '') throw makeErr('INVALID_ARGUMENT', 'sessionId is required');
                if (record.state !== 'queued') throw makeErr('INVALID_ARGUMENT', 'initial state must be queued', { state: record.state });
                if (record.version !== undefined && record.version !== 0) throw makeErr('INVALID_ARGUMENT', 'initial version must be 0', { version: record.version });
                if (record.idempotencyKey !== undefined && record.idempotencyKey !== null && (typeof record.idempotencyKey !== 'string' || record.idempotencyKey === '')) throw makeErr('INVALID_ARGUMENT', 'idempotencyKey must be null or a non-empty string');
                if (record.destinationClaim !== undefined && record.destinationClaim !== null && (typeof record.destinationClaim !== 'string' || record.destinationClaim === '')) throw makeErr('INVALID_ARGUMENT', 'destinationClaim must be null or a non-empty string');
                if (!isObject(record.params)) throw makeErr('INVALID_ARGUMENT', 'params must be an object');
                if (!isObject(record.artifact)) throw makeErr('INVALID_ARGUMENT', 'artifact must be an object');
                if (!isObject(record.verification)) throw makeErr('INVALID_ARGUMENT', 'verification must be an object');
                if (existsSync(taskDir(record.taskId))) throw makeErr('DUPLICATE_TASK_ID', 'taskId already exists', { taskId: record.taskId });
                const idemKey = record.idempotencyKey === undefined ? null : record.idempotencyKey;
                const claim = record.destinationClaim === undefined ? null : record.destinationClaim;
                for (const existing of loadAllValid()) {
                    if (!NON_TERMINAL_SET.has(existing.state)) continue;
                    if (idemKey !== null && existing.idempotencyKey === idemKey) throw makeErr('DUPLICATE_ACTIVE_KEY', 'non-terminal task already owns idempotencyKey', { idempotencyKey: idemKey, existingTaskId: existing.taskId });
                    if (claim !== null && existing.destinationClaim === claim) throw makeErr('DESTINATION_CLAIM_CONFLICT', 'non-terminal task already owns destinationClaim', { destinationClaim: claim, existingTaskId: existing.taskId });
                }
                const ts = currentMs();
                const input = clone(record);
                const stored = {
                    ...input, state: 'queued', version: 0, createdAt: ts, updatedAt: ts, completedAt: null,
                    idempotencyKey: idemKey, destinationClaim: claim, lease: null,
                    request: input.request === undefined ? {} : input.request,
                    parentTaskId: input.parentTaskId === undefined ? null : input.parentTaskId,
                    progress: input.progress === undefined ? null : input.progress,
                    prediction: input.prediction === undefined ? null : input.prediction,
                    result: input.result === undefined ? null : input.result,
                    error: input.error === undefined ? null : input.error,
                    artifact: input.artifact, verification: input.verification,
                };
                writeState(stored);
                return clone(stored);
            }));
        },

        get(taskId, opts = {}) {
            return serial(() => withStoreLock(() => {
                validateId(taskId);
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (opts.sessionId !== undefined && typeof opts.sessionId !== 'string') throw makeErr('INVALID_ARGUMENT', 'sessionId must be a string');
                const s = readState(taskId);
                if (s.kind !== 'ok') return null;
                if (opts.sessionId !== undefined && s.rec.sessionId !== opts.sessionId) return null;
                return clone(s.rec);
            }));
        },

        update(taskId, patch, opts) {
            return serial(() => withStoreLock(() => {
                ensureWritable();
                validateId(taskId);
                if (!isObject(patch)) throw makeErr('INVALID_ARGUMENT', 'patch must be an object');
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts with expectedVersion is required');
                if (typeof opts.expectedVersion !== 'number' || !Number.isInteger(opts.expectedVersion) || opts.expectedVersion < 0) throw makeErr('INVALID_ARGUMENT', 'opts.expectedVersion must be a non-negative integer');
                if (opts.sessionId !== undefined && typeof opts.sessionId !== 'string') throw makeErr('INVALID_ARGUMENT', 'opts.sessionId must be a string');
                if (opts.expectedStates !== undefined) {
                    if (!Array.isArray(opts.expectedStates) || opts.expectedStates.some((s) => !ALL_STATES_SET.has(s))) throw makeErr('INVALID_ARGUMENT', 'opts.expectedStates must be an array of TaskState values');
                }
                if (opts.leaseOwner !== undefined && (typeof opts.leaseOwner !== 'string' || opts.leaseOwner === '')) throw makeErr('INVALID_ARGUMENT', 'opts.leaseOwner must be a non-empty string');
                if (opts.leaseTimeoutMs !== undefined && (typeof opts.leaseTimeoutMs !== 'number' || !Number.isFinite(opts.leaseTimeoutMs) || opts.leaseTimeoutMs < 0)) throw makeErr('INVALID_ARGUMENT', 'opts.leaseTimeoutMs must be a non-negative number');
                const s = readState(taskId);
                if (s.kind !== 'ok' || (opts.sessionId !== undefined && s.rec.sessionId !== opts.sessionId)) throw makeErr('TASK_NOT_FOUND', 'task not found', { taskId });
                const rec = s.rec;
                if (rec.version !== opts.expectedVersion) throw makeErr('STALE_VERSION', 'expectedVersion does not match current version', { taskId, expectedVersion: opts.expectedVersion, actualVersion: rec.version });
                if (opts.expectedStates !== undefined && !opts.expectedStates.includes(rec.state)) throw makeErr('STATE_CONFLICT', 'current state is not in expectedStates', { taskId, state: rec.state, expectedStates: opts.expectedStates });
                for (const key of Object.keys(patch)) {
                    if (BLOCKED_PATCH_KEYS.has(key)) throw makeErr('INVALID_ARGUMENT', 'patch must not modify ' + key, { field: key });
                }
                const isTerminal = TERMINAL_SET.has(rec.state);
                if (isTerminal) {
                    for (const key of Object.keys(patch)) {
                        if (!TERMINAL_WHITELIST.has(key)) {
                            if (key === 'state' || key === 'lease') throw makeErr('ILLEGAL_TRANSITION', 'terminal task cannot transition or change lease', { taskId, field: key });
                            throw makeErr('INVALID_ARGUMENT', 'terminal task only allows artifact/verification/result observation updates', { field: key });
                        }
                    }
                    for (const key of Object.keys(patch)) rec[key] = clone(patch[key]);
                    rec.version += 1;
                    rec.updatedAt = currentMs();
                    writeState(rec);
                    return clone(rec);
                }
                const nowMs = currentMs();
                const currentLease = rec.lease;
                if (currentLease) {
                    const expired = !(toMs(currentLease.leaseUntil) > nowMs);
                    if (opts.leaseOwner !== undefined) {
                        if (currentLease.workerId !== opts.leaseOwner) throw makeErr('LEASE_OWNED_BY_OTHER', 'lease is owned by another worker', { taskId, owner: currentLease.workerId, leaseOwner: opts.leaseOwner });
                        if (expired) throw makeErr('LEASE_EXPIRED', 'lease has expired', { taskId, leaseOwner: opts.leaseOwner });
                    }
                    if (patch.lease !== undefined && isObject(patch.lease) && patch.lease.workerId !== undefined && patch.lease.workerId !== currentLease.workerId) {
                        if (opts.leaseOwner === undefined || opts.leaseOwner !== patch.lease.workerId || opts.leaseOwner !== currentLease.workerId) throw makeErr('LEASE_OWNED_BY_OTHER', 'lease is owned by another worker', { taskId, owner: currentLease.workerId });
                    }
                } else if (opts.leaseOwner !== undefined) {
                    throw makeErr('LEASE_OWNED_BY_OTHER', 'task has no lease for leaseOwner', { taskId, leaseOwner: opts.leaseOwner });
                }
                let newLease;
                if (patch.lease !== undefined) {
                    newLease = patch.lease === null ? null : validateLease(patch.lease);
                    if (opts.leaseOwner !== undefined && newLease && newLease.workerId !== opts.leaseOwner) throw makeErr('LEASE_OWNED_BY_OTHER', 'cannot renew or assign lease to a different worker', { taskId, leaseOwner: opts.leaseOwner });
                }
                let nextState = rec.state;
                if (patch.state !== undefined) {
                    if (!ALL_STATES_SET.has(patch.state)) throw makeErr('INVALID_ARGUMENT', 'patch.state is invalid', { state: patch.state });
                    if (patch.state === rec.state || !ALLOWED_TRANSITIONS[rec.state].includes(patch.state)) throw makeErr('ILLEGAL_TRANSITION', 'illegal state transition ' + rec.state + ' -> ' + patch.state, { taskId, from: rec.state, to: patch.state });
                    nextState = patch.state;
                }
                if (patch.lease !== undefined) rec.lease = newLease;
                for (const key of Object.keys(patch)) {
                    if (key === 'state' || key === 'lease' || key === 'version' || key === 'updatedAt' || key === 'completedAt') continue;
                    rec[key] = clone(patch[key]);
                }
                rec.state = nextState;
                if (TERMINAL_SET.has(nextState)) { rec.lease = null; rec.completedAt = currentMs(); }
                rec.version += 1;
                rec.updatedAt = currentMs();
                writeState(rec);
                return clone(rec);
            }));
        },

        list(query = {}) {
            return serial(() => withStoreLock(() => {
                if (!isObject(query)) throw makeErr('INVALID_ARGUMENT', 'query must be an object');
                const q = {};
                if (query.sessionId !== undefined) { if (typeof query.sessionId !== 'string' || query.sessionId === '') throw makeErr('INVALID_ARGUMENT', 'query.sessionId must be a non-empty string'); q.sessionId = query.sessionId; }
                if (query.states !== undefined) { if (!Array.isArray(query.states) || query.states.some((s) => !ALL_STATES_SET.has(s))) throw makeErr('INVALID_ARGUMENT', 'query.states must be an array of TaskState values'); q.states = query.states.slice(); }
                if (query.idempotencyKey !== undefined) { if (typeof query.idempotencyKey !== 'string') throw makeErr('INVALID_ARGUMENT', 'query.idempotencyKey must be a string'); q.idempotencyKey = query.idempotencyKey; }
                if (query.destinationClaim !== undefined) { if (typeof query.destinationClaim !== 'string') throw makeErr('INVALID_ARGUMENT', 'query.destinationClaim must be a string'); q.destinationClaim = query.destinationClaim; }
                if (query.leaseExpiredBefore !== undefined) { if (typeof query.leaseExpiredBefore !== 'number' || !Number.isFinite(query.leaseExpiredBefore)) throw makeErr('INVALID_ARGUMENT', 'query.leaseExpiredBefore must be a finite number'); q.leaseExpiredBefore = query.leaseExpiredBefore; }
                let limit = 100;
                if (query.limit !== undefined) { if (typeof query.limit !== 'number' || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > 1000) throw makeErr('INVALID_ARGUMENT', 'query.limit must be an integer between 1 and 1000'); limit = query.limit; }
                let offset = 0;
                if (query.cursor !== undefined) { const decoded = decodeCursor(query.cursor); if (decoded === null) throw makeErr('INVALID_ARGUMENT', 'query.cursor is invalid'); offset = decoded; }
                const filtered = expireCandidates(loadAllValid(), q);
                const page = filtered.slice(offset, offset + limit).map(clone);
                const result = { items: page };
                if (offset + limit < filtered.length) result.nextCursor = encodeCursor(offset + limit);
                return result;
            }));
        },

        delete(taskId, opts = {}) {
            return serial(() => withStoreLock(() => {
                ensureWritable();
                validateId(taskId);
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (opts.sessionId !== undefined && typeof opts.sessionId !== 'string') throw makeErr('INVALID_ARGUMENT', 'sessionId must be a string');
                if (opts.expectedVersion !== undefined && (typeof opts.expectedVersion !== 'number' || !Number.isInteger(opts.expectedVersion) || opts.expectedVersion < 0)) throw makeErr('INVALID_ARGUMENT', 'opts.expectedVersion must be a non-negative integer');
                const s = readState(taskId);
                if (s.kind !== 'ok' || (opts.sessionId !== undefined && s.rec.sessionId !== opts.sessionId)) throw makeErr('TASK_NOT_FOUND', 'task not found', { taskId });
                if (!TERMINAL_SET.has(s.rec.state)) throw makeErr('TASK_NOT_TERMINAL', 'only terminal tasks can be deleted', { taskId, state: s.rec.state });
                if (opts.expectedVersion !== undefined && s.rec.version !== opts.expectedVersion) throw makeErr('STALE_VERSION', 'expectedVersion does not match current version', { taskId, expectedVersion: opts.expectedVersion, actualVersion: s.rec.version });
                try { rmSync(taskDir(taskId), { recursive: true, force: true }); }
                catch (e) { throw makeErr('STORE_IO_ERROR', 'failed to delete task: ' + (e?.message || e), { taskId }); }
            }));
        },

        recover(opts = {}) {
            return serial(() => withStoreLock(() => {
                ensureWritable();
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (typeof opts.now !== 'number' || !Number.isFinite(opts.now)) throw makeErr('INVALID_ARGUMENT', 'opts.now must be epoch milliseconds');
                if (opts.leaseTimeoutMs !== undefined && (typeof opts.leaseTimeoutMs !== 'number' || !Number.isFinite(opts.leaseTimeoutMs) || opts.leaseTimeoutMs < 0)) throw makeErr('INVALID_ARGUMENT', 'opts.leaseTimeoutMs must be a non-negative number');
                if (opts.workerId !== undefined && (typeof opts.workerId !== 'string' || opts.workerId === '')) throw makeErr('INVALID_ARGUMENT', 'opts.workerId must be a non-empty string');
                const result = { interrupted: [], recoverable: [], skipped: [], corrupt: [] };
                for (const id of scanTaskDirs()) {
                    const s = readState(id);
                    if (s.kind === 'corrupt') {
                        result.corrupt.push(id);
                        try {
                            const iso = new Date().toISOString().replace(/[:.]/g, '-');
                            renameSync(taskDir(id), taskDir(`${id}.corrupt-${iso}`));
                        } catch { /* keep corrupt in place if isolate fails */ }
                        continue;
                    }
                    if (s.kind !== 'ok') continue;
                    const rec = s.rec;
                    if (TERMINAL_SET.has(rec.state)) continue;
                    if (rec.state === 'queued' || rec.state === 'recovering') { result.skipped.push(rec.taskId); continue; }
                    if (rec.state === 'interrupted') {
                        if (rec.lease && toMs(rec.lease.leaseUntil) > opts.now) { result.skipped.push(rec.taskId); continue; }
                        rec.state = 'recovering'; rec.lease = null; rec.version += 1; rec.updatedAt = opts.now;
                        writeState(rec);
                        result.interrupted.push(rec.taskId); result.recoverable.push(rec.taskId);
                        continue;
                    }
                    if (rec.lease && toMs(rec.lease.leaseUntil) > opts.now) { result.skipped.push(rec.taskId); continue; }
                    rec.state = 'recovering'; rec.lease = null; rec.version += 1; rec.updatedAt = opts.now;
                    writeState(rec);
                    result.interrupted.push(rec.taskId); result.recoverable.push(rec.taskId);
                }
                result.interrupted.sort(); result.recoverable.sort(); result.skipped.sort(); result.corrupt.sort();
                return result;
            }));
        },

        cleanup(opts = {}) {
            return serial(() => withStoreLock(() => {
                ensureWritable();
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (typeof opts.now !== 'number' || !Number.isFinite(opts.now)) throw makeErr('INVALID_ARGUMENT', 'opts.now must be epoch milliseconds');
                let retentionMs;
                if (opts.retentionMs !== undefined) {
                    if (typeof opts.retentionMs !== 'number' || !Number.isFinite(opts.retentionMs) || opts.retentionMs < 0) throw makeErr('INVALID_ARGUMENT', 'opts.retentionMs must be a non-negative finite number');
                    retentionMs = opts.retentionMs;
                } else {
                    const days = opts.retentionDays === undefined ? 30 : opts.retentionDays;
                    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) throw makeErr('INVALID_ARGUMENT', 'opts.retentionDays must be a positive finite number');
                    retentionMs = days * 86400000;
                }
                if (opts.dryRun !== undefined && typeof opts.dryRun !== 'boolean') throw makeErr('INVALID_ARGUMENT', 'opts.dryRun must be a boolean');
                const dryRun = opts.dryRun === true;
                const cutoff = opts.now - retentionMs;
                const result = { removedTasks: [], removedTempDirs: [], skippedActive: [], errors: [] };
                const candidates = [];
                for (const rec of loadAllValid()) {
                    if (!TERMINAL_SET.has(rec.state)) { result.skippedActive.push(rec.taskId); continue; }
                    const ended = toMs(rec.completedAt !== null && rec.completedAt !== undefined ? rec.completedAt : rec.updatedAt);
                    if (Number.isFinite(ended) && ended <= cutoff) candidates.push(rec);
                }
                candidates.sort((a, b) => a.taskId < b.taskId ? -1 : (a.taskId > b.taskId ? 1 : 0));
                for (const rec of candidates) {
                    const id = rec.taskId;
                    const temps = tempDirsFor(id, rec);
                    if (dryRun) {
                        result.removedTasks.push(id);
                        for (const dir of temps) if (!result.removedTempDirs.includes(dir)) result.removedTempDirs.push(dir);
                        continue;
                    }
                    if (existsSync(cleanupFailMarker(id))) { result.errors.push({ taskId: id, message: 'injected cleanup failure' }); continue; }
                    try {
                        for (const dir of temps) {
                            try { removeStagingDir(dir, id); result.removedTempDirs.push(dir); }
                            catch (e) { result.errors.push({ taskId: id, path: dir, message: String(e?.message || e) }); }
                        }
                        rmSync(taskDir(id), { recursive: true, force: true });
                        result.removedTasks.push(id);
                    } catch (e) { result.errors.push({ taskId: id, message: String(e?.message || e) }); }
                }
                result.skippedActive.sort(); result.removedTasks.sort(); result.removedTempDirs.sort();
                return result;
            }));
        },
    };

    if (enableTestHooks) {
        store.__injectCorrupt = (taskId) => {
            validateId(taskId);
            mkdirSync(taskDir(taskId), { recursive: true });
            writeFileSync(statePath(taskId), '{not valid json', 'utf8');
        };
        store.__setTempDir = (taskId, dir) => {
            validateId(taskId);
            if (!existsSync(taskDir(taskId))) throw makeErr('TASK_NOT_FOUND', 'task not found', { taskId });
            if (typeof dir !== 'string' || dir === '') throw makeErr('INVALID_ARGUMENT', 'dir required');
            writeFileSync(tempDirMarkerFile(taskId), JSON.stringify({ dir }), 'utf8');
        };
        store.__failCleanup = (taskId) => {
            validateId(taskId);
            if (!existsSync(taskDir(taskId))) throw makeErr('TASK_NOT_FOUND', 'task not found', { taskId });
            writeFileSync(cleanupFailMarker(taskId), '1', 'utf8');
        };
    }
    return store;
}
