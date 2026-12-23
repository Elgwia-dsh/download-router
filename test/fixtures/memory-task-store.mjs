/**
 * TEST-ONLY in-memory TaskStore fixture. NOT a production implementation.
 *
 * Limitations (must also be stated in test output/docs):
 * - Does NOT verify disk persistence, temp-file + rename, fsync or crash recovery.
 * - Does NOT verify cross-process locks, multiple OS processes or real crashes.
 * - Does NOT verify disk-full, permission errors or Windows filesystem semantics.
 * - Does NOT verify performance or data scale.
 * Passing the Phase 0 contract suite with this fixture is only a prerequisite
 * for Phase 1 production FileTaskStore work, not production readiness.
 */
import { isErrorCode } from '../../lib/policy/errors.js';
import {
    TASK_STATES,
    TERMINAL_TASK_STATES,
    NON_TERMINAL_TASK_STATES,
    ALLOWED_TRANSITIONS
} from '../../lib/task/task-store.js';

const ALL_STATES_SET = new Set(TASK_STATES);
const TERMINAL_SET = new Set(TERMINAL_TASK_STATES);
const NON_TERMINAL_SET = new Set(NON_TERMINAL_TASK_STATES);
const BLOCKED_PATCH_KEYS = new Set(['taskId', 'sessionId', 'createdAt', 'idempotencyKey', 'destinationClaim', 'params']);
const TERMINAL_WHITELIST = new Set(['artifact', 'verification', 'result']);

function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clone(v) {
    return structuredClone(v);
}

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

function encodeCursor(offset) {
    return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
    if (typeof cursor !== 'string' || cursor === '') return null;
    try {
        const raw = Buffer.from(cursor, 'base64url').toString('utf8');
        const parsed = JSON.parse(raw);
        if (!isObject(parsed) || !Number.isInteger(parsed.offset) || parsed.offset < 0) return null;
        return parsed.offset;
    } catch {
        return null;
    }
}

export function createMemoryTaskStore({ now = () => Date.now() } = {}) {
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    const records = new Map();
    const corruptIds = new Set();
    const tempDirs = new Map();
    const cleanupFailures = new Set();
    let clockOffset = 0;
    let tail = Promise.resolve();

    function currentMs() {
        const value = Number(now()) + clockOffset;
        if (!Number.isFinite(value)) throw makeErr('STORE_IO_ERROR', 'injected clock returned a non-finite value');
        return value;
    }

    function serial(fn) {
        const run = tail.then(() => fn());
        tail = run.then(() => undefined, () => undefined);
        return run;
    }

    function validateId(taskId, field) {
        if (typeof taskId !== 'string' || taskId === '') throw makeErr('INVALID_ARGUMENT', field + ' must be a non-empty string', { field });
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

    function expireCandidates(query) {
        const stateSet = query.states ? new Set(query.states) : null;
        const out = [];
        for (const rec of records.values()) {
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
            const ta = toMs(a.createdAt);
            const tb = toMs(b.createdAt);
            if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
            const sa = String(a.createdAt);
            const sb = String(b.createdAt);
            if (sa !== sb) return sa < sb ? -1 : 1;
            return a.taskId < b.taskId ? -1 : (a.taskId > b.taskId ? 1 : 0);
        });
        return out;
    }

    const store = {
        create(record, opts = {}) {
            return serial(() => {
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (!isObject(record)) throw makeErr('INVALID_ARGUMENT', 'record must be an object');
                if (typeof record.taskId !== 'string' || record.taskId === '') throw makeErr('INVALID_ARGUMENT', 'taskId is required');
                if (typeof record.sessionId !== 'string' || record.sessionId === '') throw makeErr('INVALID_ARGUMENT', 'sessionId is required');
                if (record.state !== 'queued') throw makeErr('INVALID_ARGUMENT', 'initial state must be queued', { state: record.state });
                if (record.version !== undefined && record.version !== 0) throw makeErr('INVALID_ARGUMENT', 'initial version must be 0', { version: record.version });
                if (record.idempotencyKey !== undefined && record.idempotencyKey !== null && (typeof record.idempotencyKey !== 'string' || record.idempotencyKey === '')) {
                    throw makeErr('INVALID_ARGUMENT', 'idempotencyKey must be null or a non-empty string');
                }
                if (record.destinationClaim !== undefined && record.destinationClaim !== null && (typeof record.destinationClaim !== 'string' || record.destinationClaim === '')) {
                    throw makeErr('INVALID_ARGUMENT', 'destinationClaim must be null or a non-empty string');
                }
                if (!isObject(record.params)) throw makeErr('INVALID_ARGUMENT', 'params must be an object');
                if (!isObject(record.artifact)) throw makeErr('INVALID_ARGUMENT', 'artifact must be an object');
                if (!isObject(record.verification)) throw makeErr('INVALID_ARGUMENT', 'verification must be an object');
                if (records.has(record.taskId)) throw makeErr('DUPLICATE_TASK_ID', 'taskId already exists', { taskId: record.taskId });
                const idemKey = record.idempotencyKey === undefined ? null : record.idempotencyKey;
                const claim = record.destinationClaim === undefined ? null : record.destinationClaim;
                for (const existing of records.values()) {
                    if (!NON_TERMINAL_SET.has(existing.state)) continue;
                    if (idemKey !== null && existing.idempotencyKey === idemKey) {
                        throw makeErr('DUPLICATE_ACTIVE_KEY', 'non-terminal task already owns idempotencyKey', { idempotencyKey: idemKey, existingTaskId: existing.taskId });
                    }
                    if (claim !== null && existing.destinationClaim === claim) {
                        throw makeErr('DESTINATION_CLAIM_CONFLICT', 'non-terminal task already owns destinationClaim', { destinationClaim: claim, existingTaskId: existing.taskId });
                    }
                }
                const ts = currentMs();
                const input = clone(record);
                const stored = {
                    ...input,
                    taskId: input.taskId,
                    sessionId: input.sessionId,
                    state: 'queued',
                    version: 0,
                    createdAt: ts,
                    updatedAt: ts,
                    completedAt: null,
                    idempotencyKey: idemKey,
                    destinationClaim: claim,
                    params: input.params,
                    request: input.request === undefined ? {} : input.request,
                    lease: null,
                    parentTaskId: input.parentTaskId === undefined ? null : input.parentTaskId,
                    progress: input.progress === undefined ? null : input.progress,
                    prediction: input.prediction === undefined ? null : input.prediction,
                    artifact: input.artifact,
                    verification: input.verification,
                    result: input.result === undefined ? null : input.result,
                    error: input.error === undefined ? null : input.error
                };
                records.set(stored.taskId, stored);
                return clone(stored);
            });
        },

        get(taskId, opts = {}) {
            return serial(() => {
                validateId(taskId, 'taskId');
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (opts.sessionId !== undefined && typeof opts.sessionId !== 'string') throw makeErr('INVALID_ARGUMENT', 'sessionId must be a string');
                const rec = records.get(taskId);
                if (!rec) return null;
                if (opts.sessionId !== undefined && rec.sessionId !== opts.sessionId) return null;
                return clone(rec);
            });
        },

        update(taskId, patch, opts) {
            return serial(() => {
                validateId(taskId, 'taskId');
                if (!isObject(patch)) throw makeErr('INVALID_ARGUMENT', 'patch must be an object');
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts with expectedVersion is required');
                if (typeof opts.expectedVersion !== 'number' || !Number.isInteger(opts.expectedVersion) || opts.expectedVersion < 0) {
                    throw makeErr('INVALID_ARGUMENT', 'opts.expectedVersion must be a non-negative integer');
                }
                if (opts.sessionId !== undefined && typeof opts.sessionId !== 'string') throw makeErr('INVALID_ARGUMENT', 'opts.sessionId must be a string');
                if (opts.expectedStates !== undefined) {
                    if (!Array.isArray(opts.expectedStates) || opts.expectedStates.some((s) => !ALL_STATES_SET.has(s))) {
                        throw makeErr('INVALID_ARGUMENT', 'opts.expectedStates must be an array of TaskState values');
                    }
                }
                if (opts.leaseOwner !== undefined && (typeof opts.leaseOwner !== 'string' || opts.leaseOwner === '')) {
                    throw makeErr('INVALID_ARGUMENT', 'opts.leaseOwner must be a non-empty string');
                }
                if (opts.leaseTimeoutMs !== undefined && (typeof opts.leaseTimeoutMs !== 'number' || !Number.isFinite(opts.leaseTimeoutMs) || opts.leaseTimeoutMs < 0)) {
                    throw makeErr('INVALID_ARGUMENT', 'opts.leaseTimeoutMs must be a non-negative number');
                }
                const rec = records.get(taskId);
                if (!rec || (opts.sessionId !== undefined && rec.sessionId !== opts.sessionId)) {
                    throw makeErr('TASK_NOT_FOUND', 'task not found', { taskId });
                }
                if (rec.version !== opts.expectedVersion) {
                    throw makeErr('STALE_VERSION', 'expectedVersion does not match current version', { taskId, expectedVersion: opts.expectedVersion, actualVersion: rec.version });
                }
                if (opts.expectedStates !== undefined && !opts.expectedStates.includes(rec.state)) {
                    throw makeErr('STATE_CONFLICT', 'current state is not in expectedStates', { taskId, state: rec.state, expectedStates: opts.expectedStates });
                }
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
                    return clone(rec);
                }

                const nowMs = currentMs();
                const currentLease = rec.lease;
                if (currentLease) {
                    const expired = !(toMs(currentLease.leaseUntil) > nowMs);
                    if (opts.leaseOwner !== undefined) {
                        if (currentLease.workerId !== opts.leaseOwner) {
                            throw makeErr('LEASE_OWNED_BY_OTHER', 'lease is owned by another worker', { taskId, owner: currentLease.workerId, leaseOwner: opts.leaseOwner });
                        }
                        if (expired) throw makeErr('LEASE_EXPIRED', 'lease has expired', { taskId, leaseOwner: opts.leaseOwner });
                    }
                    if (patch.lease !== undefined && isObject(patch.lease) && patch.lease.workerId !== undefined && patch.lease.workerId !== currentLease.workerId) {
                        // A non-owner may not steal a lease through update; takeover is recover-only.
                        if (opts.leaseOwner === undefined || opts.leaseOwner !== patch.lease.workerId || opts.leaseOwner !== currentLease.workerId) {
                            throw makeErr('LEASE_OWNED_BY_OTHER', 'lease is owned by another worker', { taskId, owner: currentLease.workerId });
                        }
                    }
                } else if (opts.leaseOwner !== undefined) {
                    throw makeErr('LEASE_OWNED_BY_OTHER', 'task has no lease for leaseOwner', { taskId, leaseOwner: opts.leaseOwner });
                }

                let newLease;
                if (patch.lease !== undefined) {
                    newLease = patch.lease === null ? null : validateLease(patch.lease);
                    if (opts.leaseOwner !== undefined && newLease && newLease.workerId !== opts.leaseOwner) {
                        throw makeErr('LEASE_OWNED_BY_OTHER', 'cannot renew or assign lease to a different worker', { taskId, leaseOwner: opts.leaseOwner });
                    }
                }
                let nextState = rec.state;
                if (patch.state !== undefined) {
                    if (!ALL_STATES_SET.has(patch.state)) throw makeErr('INVALID_ARGUMENT', 'patch.state is invalid', { state: patch.state });
                    if (patch.state === rec.state || !ALLOWED_TRANSITIONS[rec.state].includes(patch.state)) {
                        throw makeErr('ILLEGAL_TRANSITION', 'illegal state transition ' + rec.state + ' -> ' + patch.state, { taskId, from: rec.state, to: patch.state });
                    }
                    nextState = patch.state;
                }
                if (patch.lease !== undefined) rec.lease = newLease;
                for (const key of Object.keys(patch)) {
                    if (key === 'state' || key === 'lease' || key === 'version' || key === 'updatedAt' || key === 'completedAt') continue;
                    rec[key] = clone(patch[key]);
                }
                rec.state = nextState;
                if (TERMINAL_SET.has(nextState)) {
                    rec.lease = null;
                    rec.completedAt = currentMs();
                }
                rec.version += 1;
                rec.updatedAt = currentMs();
                return clone(rec);
            });
        },

        list(query = {}) {
            return serial(() => {
                if (!isObject(query)) throw makeErr('INVALID_ARGUMENT', 'query must be an object');
                const q = {};
                if (query.sessionId !== undefined) {
                    if (typeof query.sessionId !== 'string' || query.sessionId === '') throw makeErr('INVALID_ARGUMENT', 'query.sessionId must be a non-empty string');
                    q.sessionId = query.sessionId;
                }
                if (query.states !== undefined) {
                    if (!Array.isArray(query.states) || query.states.some((s) => !ALL_STATES_SET.has(s))) {
                        throw makeErr('INVALID_ARGUMENT', 'query.states must be an array of TaskState values');
                    }
                    q.states = query.states.slice();
                }
                if (query.idempotencyKey !== undefined) {
                    if (typeof query.idempotencyKey !== 'string') throw makeErr('INVALID_ARGUMENT', 'query.idempotencyKey must be a string');
                    q.idempotencyKey = query.idempotencyKey;
                }
                if (query.destinationClaim !== undefined) {
                    if (typeof query.destinationClaim !== 'string') throw makeErr('INVALID_ARGUMENT', 'query.destinationClaim must be a string');
                    q.destinationClaim = query.destinationClaim;
                }
                if (query.leaseExpiredBefore !== undefined) {
                    if (typeof query.leaseExpiredBefore !== 'number' || !Number.isFinite(query.leaseExpiredBefore)) {
                        throw makeErr('INVALID_ARGUMENT', 'query.leaseExpiredBefore must be a finite number');
                    }
                    q.leaseExpiredBefore = query.leaseExpiredBefore;
                }
                let limit = 100;
                if (query.limit !== undefined) {
                    if (typeof query.limit !== 'number' || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > 1000) {
                        throw makeErr('INVALID_ARGUMENT', 'query.limit must be an integer between 1 and 1000');
                    }
                    limit = query.limit;
                }
                let offset = 0;
                if (query.cursor !== undefined) {
                    const decoded = decodeCursor(query.cursor);
                    if (decoded === null) throw makeErr('INVALID_ARGUMENT', 'query.cursor is invalid');
                    offset = decoded;
                }
                const filtered = expireCandidates(q);
                const page = filtered.slice(offset, offset + limit).map(clone);
                const result = { items: page };
                if (offset + limit < filtered.length) result.nextCursor = encodeCursor(offset + limit);
                return result;
            });
        },

        delete(taskId, opts = {}) {
            return serial(() => {
                validateId(taskId, 'taskId');
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (opts.sessionId !== undefined && typeof opts.sessionId !== 'string') throw makeErr('INVALID_ARGUMENT', 'opts.sessionId must be a string');
                if (opts.expectedVersion !== undefined && (typeof opts.expectedVersion !== 'number' || !Number.isInteger(opts.expectedVersion) || opts.expectedVersion < 0)) {
                    throw makeErr('INVALID_ARGUMENT', 'opts.expectedVersion must be a non-negative integer');
                }
                const rec = records.get(taskId);
                if (!rec || (opts.sessionId !== undefined && rec.sessionId !== opts.sessionId)) {
                    throw makeErr('TASK_NOT_FOUND', 'task not found', { taskId });
                }
                if (!TERMINAL_SET.has(rec.state)) throw makeErr('TASK_NOT_TERMINAL', 'only terminal tasks can be deleted', { taskId, state: rec.state });
                if (opts.expectedVersion !== undefined && rec.version !== opts.expectedVersion) {
                    throw makeErr('STALE_VERSION', 'expectedVersion does not match current version', { taskId, expectedVersion: opts.expectedVersion, actualVersion: rec.version });
                }
                records.delete(taskId);
                tempDirs.delete(taskId);
                cleanupFailures.delete(taskId);
            });
        },

        recover(opts = {}) {
            return serial(() => {
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (typeof opts.now !== 'number' || !Number.isFinite(opts.now)) throw makeErr('INVALID_ARGUMENT', 'opts.now must be epoch milliseconds');
                if (opts.leaseTimeoutMs !== undefined && (typeof opts.leaseTimeoutMs !== 'number' || !Number.isFinite(opts.leaseTimeoutMs) || opts.leaseTimeoutMs < 0)) {
                    throw makeErr('INVALID_ARGUMENT', 'opts.leaseTimeoutMs must be a non-negative number');
                }
                if (opts.workerId !== undefined && (typeof opts.workerId !== 'string' || opts.workerId === '')) {
                    throw makeErr('INVALID_ARGUMENT', 'opts.workerId must be a non-empty string');
                }
                const result = { interrupted: [], recoverable: [], skipped: [], corrupt: [] };
                for (const id of [...corruptIds].sort()) result.corrupt.push(id);
                for (const rec of records.values()) {
                    if (TERMINAL_SET.has(rec.state)) continue;
                    // queued tasks are simply waiting for a scheduler and never owned partial work;
                    // already-recovering tasks are left alone so repeated recover is idempotent.
                    if (rec.state === 'queued' || rec.state === 'recovering') {
                        result.skipped.push(rec.taskId);
                        continue;
                    }
                    if (rec.state === 'interrupted') {
                        if (rec.lease && toMs(rec.lease.leaseUntil) > opts.now) {
                            result.skipped.push(rec.taskId);
                            continue;
                        }
                        rec.state = 'recovering';
                        rec.lease = null;
                        rec.version += 1;
                        rec.updatedAt = opts.now;
                        result.interrupted.push(rec.taskId);
                        result.recoverable.push(rec.taskId);
                        continue;
                    }
                    // inspecting / probing / running / verifying
                    if (rec.lease && toMs(rec.lease.leaseUntil) > opts.now) {
                        result.skipped.push(rec.taskId);
                        continue;
                    }
                    // Expired or missing lease: take over via recover only. Occupancy is NOT released.
                    rec.state = 'recovering';
                    rec.lease = null;
                    rec.version += 1;
                    rec.updatedAt = opts.now;
                    result.interrupted.push(rec.taskId);
                    result.recoverable.push(rec.taskId);
                }
                result.interrupted.sort();
                result.recoverable.sort();
                result.skipped.sort();
                return result;
            });
        },

        cleanup(opts = {}) {
            return serial(() => {
                if (!isObject(opts)) throw makeErr('INVALID_ARGUMENT', 'opts must be an object');
                if (typeof opts.now !== 'number' || !Number.isFinite(opts.now)) throw makeErr('INVALID_ARGUMENT', 'opts.now must be epoch milliseconds');
                let retentionMs;
                if (opts.retentionMs !== undefined) {
                    if (typeof opts.retentionMs !== 'number' || !Number.isFinite(opts.retentionMs) || opts.retentionMs < 0) {
                        throw makeErr('INVALID_ARGUMENT', 'opts.retentionMs must be a non-negative finite number');
                    }
                    retentionMs = opts.retentionMs;
                } else {
                    const days = opts.retentionDays === undefined ? 30 : opts.retentionDays;
                    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) {
                        throw makeErr('INVALID_ARGUMENT', 'opts.retentionDays must be a positive finite number');
                    }
                    retentionMs = days * 86400000;
                }
                if (opts.dryRun !== undefined && typeof opts.dryRun !== 'boolean') throw makeErr('INVALID_ARGUMENT', 'opts.dryRun must be boolean');
                const dryRun = opts.dryRun === true;
                const cutoff = opts.now - retentionMs;
                const result = { removedTasks: [], removedTempDirs: [], skippedActive: [], errors: [] };
                const candidates = [];
                for (const rec of records.values()) {
                    if (!TERMINAL_SET.has(rec.state)) {
                        result.skippedActive.push(rec.taskId);
                        continue;
                    }
                    const ended = toMs(rec.completedAt !== null && rec.completedAt !== undefined ? rec.completedAt : rec.updatedAt);
                    if (Number.isFinite(ended) && ended <= cutoff) candidates.push(rec.taskId);
                }
                for (const id of candidates.sort()) {
                    if (dryRun) {
                        result.removedTasks.push(id);
                        if (tempDirs.has(id)) result.removedTempDirs.push(tempDirs.get(id));
                        continue;
                    }
                    if (cleanupFailures.has(id)) {
                        result.errors.push({ taskId: id, message: 'injected cleanup failure' });
                        continue;
                    }
                    records.delete(id);
                    result.removedTasks.push(id);
                    if (tempDirs.has(id)) {
                        result.removedTempDirs.push(tempDirs.get(id));
                        tempDirs.delete(id);
                    }
                }
                result.skippedActive.sort();
                result.removedTasks.sort();
                result.removedTempDirs.sort();
                return result;
            });
        },

        // --- Test-only helpers (not part of the TaskStore contract) ---
        snapshot() {
            return {
                tasks: [...records.values()].map(clone),
                corrupt: [...corruptIds].sort(),
                tempDirs: Object.fromEntries([...tempDirs.entries()])
            };
        },
        advanceTime(ms) {
            if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) throw makeErr('INVALID_ARGUMENT', 'advanceTime requires a non-negative finite number');
            clockOffset += ms;
        },
        __injectCorrupt(taskId) {
            if (typeof taskId !== 'string' || taskId === '') throw makeErr('INVALID_ARGUMENT', 'corrupt taskId must be a non-empty string');
            corruptIds.add(taskId);
            records.delete(taskId);
        },
        __setTempDir(taskId, dir) {
            if (typeof taskId !== 'string' || taskId === '' || typeof dir !== 'string' || dir === '') throw makeErr('INVALID_ARGUMENT', 'taskId and dir are required');
            tempDirs.set(taskId, dir);
        },
        __failCleanup(taskId) {
            if (typeof taskId !== 'string' || taskId === '') throw makeErr('INVALID_ARGUMENT', 'taskId required');
            cleanupFailures.add(taskId);
        }
    };

    return store;
}