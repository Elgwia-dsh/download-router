/**
 * Phase 0 TaskStore interface (definition only; NO production implementation).
 *
 * Contract: docs/ARCHITECTURE.md section 7 and docs/TASK-LIFECYCLE.md.
 * Production drivers (FileTaskStore in Phase 1, optional SQLite) MUST satisfy
 * these semantics under real concurrency, cross-process access and crash
 * recovery. The Phase 0 MemoryTaskStore under test/fixtures/ is a test-only
 * reference fixture and does not prove durability or cross-process behavior.
 */

/** @typedef {'queued'|'inspecting'|'probing'|'running'|'verifying'|'completed'|'failed'|'canceled'|'interrupted'|'recovering'} TaskState */

/**
 * @typedef {Object} Lease
 * @property {string} workerId
 * @property {number} pid
 * @property {string} host
 * @property {number} leaseUntil epoch ms
 * @property {number} heartbeatAt epoch ms
 */

/**
 * @typedef {Object} TaskError
 * @property {string} code
 * @property {string} [message]
 * @property {boolean} [retryable]
 * @property {Object} [details]
 */

/**
 * @typedef {Object} TaskParams
 * @property {string} urlCanonical
 * @property {string} destCanonical
 * @property {'ytdlp'|'git'|null} special
 * @property {{algo:'sha256'|'md5', value:string, weakAlgo:boolean}|null} checksum
 * @property {boolean} mirrors
 * @property {boolean} refreshBaseline
 * @property {'on-demand'|'always'} verify
 * @property {number} timeoutMs
 * @property {'fail'|'rename'|'overwrite'} onConflict
 * @property {'explicit'|'explicit-alias'|'config'|'default'} onConflictSource
 * @property {'file'|'directory'|'multi_file'|'unknown'} [artifactType]
 * @property {Object} [policySnapshot]
 */

/**
 * @typedef {Object} TaskRecord
 * @property {string} taskId
 * @property {string} sessionId
 * @property {TaskState} state
 * @property {number} version initial 0; every successful update increments by 1
 * @property {number|string} createdAt
 * @property {number|string} updatedAt
 * @property {number|string|null} completedAt
 * @property {string|null} idempotencyKey
 * @property {string|null} destinationClaim normalized final target path
 * @property {TaskParams} params
 * @property {Object} request original/normalized request snapshot
 * @property {Lease|null} lease
 * @property {string|null} parentTaskId
 * @property {Object|null} progress
 * @property {Object|null} prediction
 * @property {Object} artifact presence/identity/identityCheck observations
 * @property {Object} verification status/algo/expected/actual/... (separate from artifact)
 * @property {Object|null} result
 * @property {TaskError|null} error
 */

/**
 * The seven normative TaskStore methods. create/get/update/list/delete/recover/cleanup.
 * All methods return Promises. Contract errors reject with an Error carrying a
 * registered .code (e.g. STALE_VERSION, DUPLICATE_ACTIVE_KEY, TASK_NOT_TERMINAL).
 */
export const TASK_STORE_METHODS = Object.freeze([
    'create', 'get', 'update', 'list', 'delete', 'recover', 'cleanup'
]);

export const TASK_STATES = Object.freeze([
    'queued', 'inspecting', 'probing', 'running', 'verifying',
    'completed', 'failed', 'canceled', 'interrupted', 'recovering'
]);

export const ACTIVE_TASK_STATES = Object.freeze([
    'queued', 'inspecting', 'probing', 'running', 'verifying', 'recovering'
]);

export const TERMINAL_TASK_STATES = Object.freeze(['completed', 'failed', 'canceled']);

/**
 * Non-terminal = active execution/recovery states UNION interrupted.
 * interrupted is NOT active, but it IS non-terminal and continues to occupy
 * idempotencyKey and destinationClaim until a terminal transition.
 */
export const NON_TERMINAL_TASK_STATES = Object.freeze([
    'queued', 'inspecting', 'probing', 'running', 'verifying', 'recovering', 'interrupted'
]);

export const ALLOWED_TRANSITIONS = Object.freeze({
    queued: Object.freeze(['inspecting', 'failed', 'canceled']),
    inspecting: Object.freeze(['probing', 'failed', 'canceled', 'interrupted']),
    probing: Object.freeze(['running', 'failed', 'canceled', 'interrupted']),
    running: Object.freeze(['verifying', 'failed', 'canceled', 'interrupted']),
    verifying: Object.freeze(['completed', 'failed', 'canceled', 'interrupted']),
    interrupted: Object.freeze(['recovering', 'failed', 'canceled']),
    recovering: Object.freeze(['running', 'queued', 'failed', 'canceled']),
    completed: Object.freeze([]),
    failed: Object.freeze([]),
    canceled: Object.freeze([])
});

/**
 * Assert an object exposes exactly the seven required TaskStore methods as
 * functions. Throws TypeError on violation; returns true otherwise.
 */
export function assertTaskStoreShape(store) {
    if (store === null || typeof store !== 'object') {
        throw new TypeError('TaskStore must be an object');
    }
    for (const method of TASK_STORE_METHODS) {
        if (typeof store[method] !== 'function') {
            throw new TypeError('TaskStore is missing required method: ' + method);
        }
    }
    return true;
}
