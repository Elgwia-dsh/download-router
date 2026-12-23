/**
 * Phase 0 timeout/wait policy. Pure functions only.
 * timeoutMs = task execution budget; waitBudgetMs = caller wait budget.
 */
import { makeError } from './errors.js';

function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validPositiveInt(v) {
    return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v > 0;
}

function validNonNegativeInt(v) {
    return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0;
}

export function resolveTaskTimeoutMs({ timeoutMs, config } = {}) {
    if (config !== undefined && !isObject(config)) return makeError('INVALID_ARGUMENT', 'config must be an object');
    const cfg = config || {};
    let value = timeoutMs;
    if (value === undefined || value === null) {
        value = cfg.timeoutMs === undefined || cfg.timeoutMs === null ? 600000 : cfg.timeoutMs;
    }
    if (!validPositiveInt(value)) return makeError('INVALID_ARGUMENT', 'timeoutMs must be a positive finite integer', { field: 'timeoutMs', value });
    const max = cfg.limits && cfg.limits.maxTaskTimeoutMs;
    if (max !== undefined) {
        if (!validPositiveInt(max)) return makeError('INVALID_ARGUMENT', 'config.limits.maxTaskTimeoutMs must be a positive integer');
        if (value > max) return makeError('INVALID_ARGUMENT', 'timeoutMs exceeds limits.maxTaskTimeoutMs', { value, max });
    }
    return { ok: true, value };
}

export function resolveWaitBudgetMs({ waitBudgetMs, config } = {}) {
    if (config !== undefined && !isObject(config)) return makeError('INVALID_ARGUMENT', 'config must be an object');
    const cfg = config || {};
    let value = waitBudgetMs;
    if (value === undefined || value === null) {
        value = cfg.waitBudgetMs === undefined || cfg.waitBudgetMs === null ? 30000 : cfg.waitBudgetMs;
    }
    if (!validNonNegativeInt(value)) return makeError('INVALID_ARGUMENT', 'waitBudgetMs must be a non-negative finite integer', { field: 'waitBudgetMs', value });
    const max = cfg.limits && cfg.limits.maxWaitBudgetMs;
    if (max !== undefined) {
        if (!validNonNegativeInt(max)) return makeError('INVALID_ARGUMENT', 'config.limits.maxWaitBudgetMs must be a non-negative integer');
        if (value > max) {
            if (cfg.clampWaitBudget === true) return { ok: true, value: max, capped: true };
            return makeError('WAIT_BUDGET_TOO_LARGE', 'waitBudgetMs exceeds limits.maxWaitBudgetMs', { value, max });
        }
    }
    return { ok: true, value, capped: false };
}

export function planWaitPolicy({ executionMode, waitBudgetMs, taskTimeoutMs, estimatedSeconds, confidence, config } = {}) {
    if (!['auto', 'sync', 'background'].includes(executionMode)) {
        return makeError('INVALID_ARGUMENT', 'executionMode must be auto, sync, or background', { field: 'executionMode', value: executionMode });
    }
    if (config !== undefined && !isObject(config)) return makeError('INVALID_ARGUMENT', 'config must be an object');
    const waitRes = resolveWaitBudgetMs({ waitBudgetMs, config });
    if (!waitRes.ok) return waitRes;
    const budget = waitRes.value;
    if (taskTimeoutMs !== undefined) {
        const timeoutRes = resolveTaskTimeoutMs({ timeoutMs: taskTimeoutMs, config });
        if (!timeoutRes.ok) return timeoutRes;
    }
    if (config && config.prediction !== undefined && !isObject(config.prediction)) {
        return makeError('INVALID_ARGUMENT', 'config.prediction must be an object');
    }
    const prediction = (config && config.prediction) || {};
    const minConfidence = prediction.minConfidenceForSync === undefined ? 0.7 : prediction.minConfidenceForSync;
    const syncMaxSeconds = prediction.syncMaxSeconds === undefined ? 15 : prediction.syncMaxSeconds;
    const asyncMinSeconds = prediction.asyncMinSeconds === undefined ? 45 : prediction.asyncMinSeconds;
    let safetyMarginMs = 0;
    if (prediction.safetyMarginSeconds !== undefined) {
        if (typeof prediction.safetyMarginSeconds !== 'number' || !Number.isFinite(prediction.safetyMarginSeconds) || prediction.safetyMarginSeconds < 0) {
            return makeError('INVALID_ARGUMENT', 'config.prediction.safetyMarginSeconds must be a non-negative finite number');
        }
        safetyMarginMs = Math.ceil(prediction.safetyMarginSeconds * 1000);
    }
    if (typeof minConfidence !== 'number' || !Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) {
        return makeError('INVALID_ARGUMENT', 'config.prediction.minConfidenceForSync must be within [0,1]');
    }
    if (typeof syncMaxSeconds !== 'number' || !Number.isFinite(syncMaxSeconds) || syncMaxSeconds < 0 ||
        typeof asyncMinSeconds !== 'number' || !Number.isFinite(asyncMinSeconds) || asyncMinSeconds < syncMaxSeconds) {
        return makeError('INVALID_ARGUMENT', 'config.prediction thresholds are invalid');
    }

    if (executionMode === 'background') {
        return { ok: true, decision: 'background', reason: 'execution_mode_background', effectiveWaitBudgetMs: budget };
    }
    if (executionMode === 'sync') {
        return { ok: true, decision: 'wait', reason: 'execution_mode_sync', effectiveWaitBudgetMs: budget };
    }

    // auto with zero wait budget never waits (immediate accepted/background),
    // even when the estimate is 0; sync remains an explicit wait decision with
    // effectiveWaitBudgetMs=0 (upper layer returns accepted after zero wait).
    if (budget === 0) {
        return { ok: true, decision: 'background', reason: 'zero_wait_budget', effectiveWaitBudgetMs: 0 };
    }
    if (typeof estimatedSeconds !== 'number' || !Number.isFinite(estimatedSeconds) || estimatedSeconds < 0) {
        return { ok: true, decision: 'background', reason: 'estimate_unavailable', effectiveWaitBudgetMs: budget };
    }
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < minConfidence) {
        return { ok: true, decision: 'background', reason: 'low_confidence', effectiveWaitBudgetMs: budget };
    }
    if (estimatedSeconds > asyncMinSeconds) {
        return { ok: true, decision: 'background', reason: 'estimate_above_async_threshold', effectiveWaitBudgetMs: budget };
    }
    if (estimatedSeconds > syncMaxSeconds) {
        // elastic middle zone: only wait when confidence and budget are sufficient
        if (budget < estimatedSeconds * 1000 + safetyMarginMs) {
            return { ok: true, decision: 'background', reason: 'wait_budget_insufficient', effectiveWaitBudgetMs: budget };
        }
        return { ok: true, decision: 'wait', reason: 'elastic_estimate_within_budget', effectiveWaitBudgetMs: budget };
    }
    if (budget < estimatedSeconds * 1000 + safetyMarginMs) {
        return { ok: true, decision: 'background', reason: 'wait_budget_insufficient', effectiveWaitBudgetMs: budget };
    }
    return { ok: true, decision: 'wait', reason: 'estimate_within_sync_threshold_and_budget', effectiveWaitBudgetMs: budget };
}