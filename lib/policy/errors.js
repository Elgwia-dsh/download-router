/**
 * Phase 0 policy error registry.
 * Pure constants/helpers only; no I/O, no network, no clocks.
 */
export const ERROR_CODES = Object.freeze({
    INVALID_ARGUMENT: Object.freeze({ category: 'argument', retryable: false }),
    INVALID_URL: Object.freeze({ category: 'argument', retryable: false }),
    CONFLICTING_PARAMS: Object.freeze({ category: 'argument', retryable: false }),
    WAIT_BUDGET_TOO_LARGE: Object.freeze({ category: 'argument', retryable: false }),
    INVALID_CHECKSUM: Object.freeze({ category: 'checksum', retryable: false }),
    UNSUPPORTED_CHECKSUM_ALGO: Object.freeze({ category: 'checksum', retryable: false }),
    CHECKSUM_REQUIRED: Object.freeze({ category: 'checksum', retryable: false }),
    OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY: Object.freeze({ category: 'conflict', retryable: false }),
    DESTINATION_EXISTS: Object.freeze({ category: 'conflict', retryable: false }),
    DESTINATION_DENIED: Object.freeze({ category: 'security', retryable: false }),
    DESTINATION_BUSY: Object.freeze({ category: 'conflict', retryable: true }),
    DESTINATION_CREATED_CONCURRENTLY: Object.freeze({ category: 'conflict', retryable: true }),
    RENAME_EXHAUSTED: Object.freeze({ category: 'conflict', retryable: false }),
    TASK_PARAMETER_CONFLICT: Object.freeze({ category: 'task', retryable: false }),
    TASK_ALREADY_ACTIVE: Object.freeze({ category: 'task', retryable: false }),
    TASK_RECOVERY_PENDING: Object.freeze({ category: 'task', retryable: true }),
    ARTIFACT_MISSING: Object.freeze({ category: 'artifact', retryable: false }),
    ARTIFACT_NOT_REGULAR: Object.freeze({ category: 'artifact', retryable: false }),
    ARTIFACT_IDENTITY_UNAVAILABLE: Object.freeze({ category: 'artifact', retryable: false }),
    ARTIFACT_CHANGED_DURING_VERIFICATION: Object.freeze({ category: 'artifact', retryable: true }),
    REUSE_IDENTITY_MISMATCH: Object.freeze({ category: 'reuse', retryable: false }),
    REUSE_EXPIRED: Object.freeze({ category: 'reuse', retryable: false }),
    REUSE_VERIFY_REQUIRED: Object.freeze({ category: 'reuse', retryable: false }),
    REUSE_VERIFY_FAILED: Object.freeze({ category: 'reuse', retryable: false }),
    CHECKSUM_MISMATCH: Object.freeze({ category: 'checksum', retryable: true }),
    VERIFICATION_UNAVAILABLE: Object.freeze({ category: 'checksum', retryable: false }),
    STALE_VERSION: Object.freeze({ category: 'store', retryable: true }),
    STATE_CONFLICT: Object.freeze({ category: 'store', retryable: false }),
    ILLEGAL_TRANSITION: Object.freeze({ category: 'store', retryable: false }),
    DUPLICATE_TASK_ID: Object.freeze({ category: 'store', retryable: false }),
    DUPLICATE_ACTIVE_KEY: Object.freeze({ category: 'store', retryable: false }),
    DESTINATION_CLAIM_CONFLICT: Object.freeze({ category: 'store', retryable: false }),
    LEASE_OWNED_BY_OTHER: Object.freeze({ category: 'store', retryable: false }),
    LEASE_EXPIRED: Object.freeze({ category: 'store', retryable: false }),
    STORE_BUSY: Object.freeze({ category: 'store', retryable: true }),
    STORE_CORRUPT: Object.freeze({ category: 'store', retryable: false }),
    STORE_IO_ERROR: Object.freeze({ category: 'store', retryable: true }),
    // Needed by the TaskStore interface (API-CONTRACT section 9); kept here so
    // every code produced by Phase 0 fixtures/contracts is registered.
    TASK_NOT_FOUND: Object.freeze({ category: 'task', retryable: false }),
    TASK_NOT_TERMINAL: Object.freeze({ category: 'task', retryable: false })
});

export function isErrorCode(code) {
    return typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_CODES, code);
}

/**
 * Build a failure envelope. Unknown codes are rejected with INVALID_ARGUMENT
 * rather than silently registering a new code.
 */
export function makeError(code, message, details) {
    const resolvedCode = isErrorCode(code) ? code : 'INVALID_ARGUMENT';
    const meta = ERROR_CODES[resolvedCode];
    const error = {
        code: resolvedCode,
        message: message === undefined ? resolvedCode : String(message),
        retryable: meta.retryable,
        category: meta.category
    };
    if (details !== undefined) error.details = details;
    return { ok: false, error };
}
