import assert from 'node:assert/strict';
import { resolveTaskTimeoutMs, resolveWaitBudgetMs, planWaitPolicy } from '../lib/policy/timeouts.js';

let pass = 0;
let fail = 0;
function t(name, fn) {
    try { fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); }
}
function expectCode(res, code) {
    assert.equal(res.ok, false, 'expected failure envelope');
    assert.equal(res.error.code, code);
}

t('T04 resolveTaskTimeoutMs: defaults, overrides and limits', () => {
    assert.deepEqual(resolveTaskTimeoutMs(), { ok: true, value: 600000 });
    assert.deepEqual(resolveTaskTimeoutMs({ timeoutMs: 1234 }), { ok: true, value: 1234 });
    assert.deepEqual(resolveTaskTimeoutMs({ config: { timeoutMs: 5555 } }), { ok: true, value: 5555 });
    assert.equal(resolveTaskTimeoutMs({ timeoutMs: 777, config: { timeoutMs: 5555 } }).value, 777);
    assert.equal(resolveTaskTimeoutMs({ config: { limits: { maxTaskTimeoutMs: 1000 } }, timeoutMs: 1000 }).value, 1000);
    expectCode(resolveTaskTimeoutMs({ config: { limits: { maxTaskTimeoutMs: 1000 } }, timeoutMs: 1001 }), 'INVALID_ARGUMENT');
    for (const v of [0, -1, 1.5, NaN, Infinity, '100', null]) {
        if (v === null) continue; // null means default
        expectCode(resolveTaskTimeoutMs({ timeoutMs: v }), 'INVALID_ARGUMENT');
    }
    expectCode(resolveTaskTimeoutMs({ config: 'bad' }), 'INVALID_ARGUMENT');
    expectCode(resolveTaskTimeoutMs({ config: { timeoutMs: 0 } }), 'INVALID_ARGUMENT');
});

t('T04 resolveWaitBudgetMs: defaults, zero, limits, clamp only when explicit', () => {
    assert.deepEqual(resolveWaitBudgetMs(), { ok: true, value: 30000, capped: false });
    assert.deepEqual(resolveWaitBudgetMs({ waitBudgetMs: 0 }), { ok: true, value: 0, capped: false });
    assert.equal(resolveWaitBudgetMs({ config: { waitBudgetMs: 12000 } }).value, 12000);
    assert.equal(resolveWaitBudgetMs({ waitBudgetMs: 99, config: { waitBudgetMs: 12000 } }).value, 99);
    const maxCfg = { limits: { maxWaitBudgetMs: 5000 } };
    expectCode(resolveWaitBudgetMs({ waitBudgetMs: 5001, config: maxCfg }), 'WAIT_BUDGET_TOO_LARGE');
    assert.equal(resolveWaitBudgetMs({ waitBudgetMs: 5000, config: maxCfg }).value, 5000);
    assert.deepEqual(resolveWaitBudgetMs({ waitBudgetMs: 9999, config: { ...maxCfg, clampWaitBudget: true } }), { ok: true, value: 5000, capped: true });
    assert.deepEqual(resolveWaitBudgetMs({ waitBudgetMs: 4000, config: { ...maxCfg, clampWaitBudget: true } }), { ok: true, value: 4000, capped: false });
    // clampWaitBudget does not silently clamp unless explicitly true
    expectCode(resolveWaitBudgetMs({ waitBudgetMs: 9999, config: { ...maxCfg, clampWaitBudget: false } }), 'WAIT_BUDGET_TOO_LARGE');
    for (const v of [-1, 1.5, NaN, Infinity, '100']) {
        expectCode(resolveWaitBudgetMs({ waitBudgetMs: v }), 'INVALID_ARGUMENT');
    }
    // timeout and wait budget defaults are independent
    assert.equal(resolveTaskTimeoutMs({ config: { waitBudgetMs: 1 } }).value, 600000);
    assert.equal(resolveWaitBudgetMs({ config: { timeoutMs: 1 } }).value, 30000);
});

t('T04 planWaitPolicy: explicit modes', () => {
    const bg = planWaitPolicy({ executionMode: 'background', waitBudgetMs: 1234 });
    assert.deepEqual(bg, { ok: true, decision: 'background', reason: 'execution_mode_background', effectiveWaitBudgetMs: 1234 });
    const sync = planWaitPolicy({ executionMode: 'sync', waitBudgetMs: 0 });
    assert.deepEqual(sync, { ok: true, decision: 'wait', reason: 'execution_mode_sync', effectiveWaitBudgetMs: 0 });
    // sync waiting still uses caller budget; it does not cancel the task
    const syncDef = planWaitPolicy({ executionMode: 'sync' });
    assert.equal(syncDef.decision, 'wait');
    assert.equal(syncDef.effectiveWaitBudgetMs, 30000);
    // D6: zero wait budget boundary is explicit per execution mode.
    // sync remains wait with effective budget 0 (upper layer waits 0 -> accepted);
    // auto is background immediately with reason zero_wait_budget.
    assert.deepEqual(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 0, confidence: 0.9, waitBudgetMs: 0 }),
        { ok: true, decision: 'background', reason: 'zero_wait_budget', effectiveWaitBudgetMs: 0 });
    assert.deepEqual(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 0 }),
        { ok: true, decision: 'background', reason: 'zero_wait_budget', effectiveWaitBudgetMs: 0 });
    assert.deepEqual(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: undefined, confidence: 0.1, waitBudgetMs: 0 }),
        { ok: true, decision: 'background', reason: 'zero_wait_budget', effectiveWaitBudgetMs: 0 });
    assert.deepEqual(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 0, confidence: 0.9, waitBudgetMs: 1 }),
        { ok: true, decision: 'wait', reason: 'estimate_within_sync_threshold_and_budget', effectiveWaitBudgetMs: 1 });
});

t('T04 planWaitPolicy: auto uses estimate/confidence/budget', () => {
    assert.deepEqual(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: undefined, confidence: 0.9 }),
        { ok: true, decision: 'background', reason: 'estimate_unavailable', effectiveWaitBudgetMs: 30000 });
    assert.deepEqual(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: NaN, confidence: 0.9 }),
        { ok: true, decision: 'background', reason: 'estimate_unavailable', effectiveWaitBudgetMs: 30000 });
    assert.deepEqual(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.69 }),
        { ok: true, decision: 'background', reason: 'low_confidence', effectiveWaitBudgetMs: 30000 });
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.7, waitBudgetMs: 10000 }).decision, 'wait');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 9999 }).reason, 'wait_budget_insufficient');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 10000 }).decision, 'wait');
    // elastic middle zone 15..45
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 30, confidence: 0.9, waitBudgetMs: 30000 }).decision, 'wait');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 30, confidence: 0.9, waitBudgetMs: 29999 }).decision, 'background');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 30, confidence: 0.69, waitBudgetMs: 30000 }).decision, 'background');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 46, confidence: 0.99, waitBudgetMs: 100000 }).reason, 'estimate_above_async_threshold');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 45, confidence: 0.9, waitBudgetMs: 45000 }).decision, 'wait');
});

t('T04 planWaitPolicy: configurable thresholds and safety margins', () => {
    // Unified schema: all prediction tuning lives under config.prediction.*
    // and the safety margin is expressed in seconds (default 0).
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 10000 }).decision, 'wait');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 11500, config: { prediction: { safetyMarginSeconds: 2 } } }).decision, 'background');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 12000, config: { prediction: { safetyMarginSeconds: 2 } } }).decision, 'wait');
    // The old safetyMarginMs name is not part of the schema and must not tune the margin.
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 10000, config: { prediction: { safetyMarginMs: 5000 } } }).decision, 'wait');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.6, waitBudgetMs: 20000, config: { prediction: { minConfidenceForSync: 0.5 } } }).decision, 'wait');
    const custom = { prediction: { syncMaxSeconds: 5, asyncMinSeconds: 20 } };
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 15000, config: custom }).decision, 'wait');
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 21, confidence: 0.9, waitBudgetMs: 50000, config: custom }).reason, 'estimate_above_async_threshold');
    // taskTimeoutMs is validated separately and never used as waitBudget
    assert.equal(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 5000, taskTimeoutMs: 600000 }).reason, 'wait_budget_insufficient');
    expectCode(planWaitPolicy({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, taskTimeoutMs: 0 }), 'INVALID_ARGUMENT');
});

t('T04 planWaitPolicy: invalid arguments and config', () => {
    expectCode(planWaitPolicy({ executionMode: 'fast', waitBudgetMs: 1000 }), 'INVALID_ARGUMENT');
    expectCode(planWaitPolicy({ executionMode: 'auto', waitBudgetMs: -1 }), 'INVALID_ARGUMENT');
    expectCode(planWaitPolicy({ executionMode: 'auto', waitBudgetMs: 5000, config: { limits: { maxWaitBudgetMs: 1000 } } }), 'WAIT_BUDGET_TOO_LARGE');
    assert.equal(planWaitPolicy({ executionMode: 'auto', waitBudgetMs: 5000, config: { limits: { maxWaitBudgetMs: 1000 }, clampWaitBudget: true } }).effectiveWaitBudgetMs, 1000);
    expectCode(planWaitPolicy({ executionMode: 'auto', waitBudgetMs: 1000, config: 'bad' }), 'INVALID_ARGUMENT');
    expectCode(planWaitPolicy({ executionMode: 'auto', waitBudgetMs: 1000, config: { prediction: { minConfidenceForSync: 2 } } }), 'INVALID_ARGUMENT');
    expectCode(planWaitPolicy({ executionMode: 'auto', waitBudgetMs: 1000, config: { prediction: { safetyMarginSeconds: -1 } } }), 'INVALID_ARGUMENT');
    expectCode(planWaitPolicy({ executionMode: 'auto', waitBudgetMs: 1000, config: { prediction: { safetyMarginSeconds: Infinity } } }), 'INVALID_ARGUMENT');
    expectCode(planWaitPolicy({ executionMode: 'auto', waitBudgetMs: 1000, config: { prediction: { syncMaxSeconds: 50, asyncMinSeconds: 40 } } }), 'INVALID_ARGUMENT');
    expectCode(planWaitPolicy({ executionMode: 'auto', waitBudgetMs: 1000, config: { prediction: 'bad' } }), 'INVALID_ARGUMENT');
});

t('T04 pure inputs are not mutated', () => {
    const cfg = Object.freeze({ prediction: Object.freeze({ minConfidenceForSync: 0.7, syncMaxSeconds: 15, asyncMinSeconds: 45 }), limits: Object.freeze({ maxWaitBudgetMs: 100000 }) });
    const input = Object.freeze({ executionMode: 'auto', estimatedSeconds: 10, confidence: 0.9, waitBudgetMs: 20000, config: cfg });
    assert.equal(planWaitPolicy(input).decision, 'wait');
    assert.equal(resolveTaskTimeoutMs(Object.freeze({ timeoutMs: 600000, config: Object.freeze({}) })).ok, true);
    assert.equal(resolveWaitBudgetMs(Object.freeze({ waitBudgetMs: 0 })).ok, true);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
