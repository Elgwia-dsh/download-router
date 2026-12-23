/**
 * download-router — Phase 1 TaskService（Node >=18，零依赖）。
 * 职责：参数规范化/幂等复用决策 → 创建 TaskRecord → 写 runtime.json → 拉起独立 Worker；
 * 提供同步等待（等待预算到期仅返回 accepted，不取消任务）、查询、取消、恢复/重新入队。
 * 权威状态全在 TaskStore（FileTaskStore）；本模块不维护第二份内存任务状态。
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createFileTaskStore } from './file-task-store.js';
import { observeFileIdentity } from './identity.js';
import { reverifyFile } from './reverify.js';
import { resolveConfig } from '../config.js';
import { fromEnv as permissionFromEnv } from '../permission.js';
import { killProcessTree } from '../proc.js';
import { cleanupAttemptArtifacts } from '../router.js';
import { estimate } from '../prediction.js';
import { normalizeTaskParams, decideReuse, evaluateCompletedReuse, compareIdentity } from '../policy/idempotency.js';
import { normalizeVerifyMode } from '../policy/checksum.js';
import { resolveWaitBudgetMs, planWaitPolicy } from '../policy/timeouts.js';
import { isErrorCode } from '../policy/errors.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKER = join(HERE, '..', '..', 'bin', 'dl-worker.js');
const TERMINAL = new Set(['completed', 'failed', 'canceled']);
const NON_TERMINAL_STATES = ['queued', 'inspecting', 'probing', 'running', 'verifying', 'recovering', 'interrupted'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function pidAlive(pid) { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } }
function errEnvelope(error) { return { ok: false, code: error?.code || 'INVALID_ARGUMENT', error: error?.message || String(error), message: error?.message || String(error), retryable: Boolean(error?.retryable) }; }

export function createTaskService({
    dataDir, store, now = () => Date.now(), nodePath = process.execPath, workerScript = DEFAULT_WORKER,
    env = process.env, spawnImpl = spawn, leaseMs = 15000, pollMs = 100, platform = process.platform,
} = {}) {
    if (typeof dataDir !== 'string' || dataDir === '') throw new TypeError('dataDir is required');
    const taskStore = store || createFileTaskStore({ dataDir, now });
    const plat = platform === 'win32' ? 'win32' : 'posix';
    const host = hostname();
    const tasksRoot = join(dataDir, 'tasks');
    const runtimePath = (id) => join(tasksRoot, id, 'runtime.json');
    const cancelFlagPath = (id) => join(tasksRoot, id, 'cancel.flag');

    function writeRuntime(id, cfg) {
        mkdirSync(join(tasksRoot, id), { recursive: true });
        writeFileSync(runtimePath(id), JSON.stringify({ cfg }), 'utf8');
    }
    function runtimeCfgFromDisk(id) {
        try { return JSON.parse(readFileSync(runtimePath(id), 'utf8')).cfg; } catch { return null; }
    }
    function workerEnv(cfg) {
        return {
            ...env,
            DL_HOST_MODE: cfg.permission?.mode ?? 'read-only',
            DL_HOST_ROOTS: (cfg.permission?.writableRoots ?? []).join(';'),
            DL_ALLOWED_DEST_ROOTS: (cfg.security?.allowedDestRoots ?? []).join(';'),
            DL_TASK_LEASE_MS: String(leaseMs),
        };
    }
    function spawnWorker(taskId, cfg) {
        const child = spawnImpl(nodePath, [workerScript, '--data-dir', dataDir, '--task-id', taskId], {
            detached: true, stdio: 'ignore', windowsHide: true, env: workerEnv(cfg),
        });
        try { child.unref?.(); } catch { /* noop */ }
        child.once?.('error', () => { /* worker 失败由超时/租约恢复兜底 */ });
        return child;
    }

    function publicResponse(record, { executionMode = 'sync', plan = null, reused = false, accepted = null, reverified = false } = {}) {
        const terminal = TERMINAL.has(record.state);
        const ok = record.state === 'completed' ? record.result?.ok !== false : (terminal ? false : true);
        return {
            ok,
            accepted: accepted === null ? !terminal : accepted,
            reused,
            ...(reverified ? { reverified: true } : {}),
            task_id: record.taskId,
            status: record.state,
            state: record.state,
            execution_mode: executionMode,
            ...(plan ? { wait_decision: plan.decision, wait_reason: plan.reason, effective_wait_budget_ms: plan.effectiveWaitBudgetMs } : {}),
            task: record,
            ...(record.state === 'completed' ? {
                path: record.result?.path ?? record.params?.destCanonical,
                bytes: record.result?.bytes ?? null,
                sha256: record.result?.sha256 ?? (record.verification?.algo === 'sha256' ? record.verification?.actual ?? null : null),
                verified: record.result?.verified === true,
                route: record.result?.route ?? null,
                ...(record.result?.verification ? {} : {}),
            } : {}),
            ...(terminal && record.state !== 'completed' ? {
                code: record.error?.code || (record.state === 'canceled' ? 'CANCELED' : 'DOWNLOAD_FAILED'),
                error: record.error?.message || (record.state === 'canceled' ? '任务已取消' : '下载失败'),
                path: record.result?.path ?? record.params?.destCanonical ?? '',
            } : {}),
        };
    }

    async function waitForTask(taskId, { waitBudgetMs = 0, pollMs: p = pollMs } = {}) {
        const budget = Number(waitBudgetMs);
        if (!Number.isFinite(budget) || budget <= 0) return await taskStore.get(taskId);
        const deadline = Date.now() + budget;
        let latest = await taskStore.get(taskId);
        while (latest && !TERMINAL.has(latest.state) && Date.now() < deadline) {
            await sleep(Math.min(p, Math.max(1, deadline - Date.now())));
            latest = await taskStore.get(taskId);
        }
        return latest;
    }

    function appendTaskEvent(taskId, type, data = {}) {
        try {
            mkdirSync(join(tasksRoot, taskId), { recursive: true });
            appendFileSync(join(tasksRoot, taskId, 'events.jsonl'), JSON.stringify({ at: new Date(now()).toISOString(), type, ...data }) + '\n', 'utf8');
        } catch { /* 审计事件写失败不影响校验结果 */ }
    }

    async function persistCompletedObservation(taskId, patch) {
        for (let i = 0; i < 6; i++) {
            const cur = await taskStore.get(taskId);
            if (!cur) return { ok: false, code: 'TASK_NOT_FOUND' };
            try { return { ok: true, record: await taskStore.update(taskId, patch, { expectedVersion: cur.version, expectedStates: ['completed'] }) }; }
            catch (e) {
                if (e?.code === 'STALE_VERSION' || e?.code === 'STATE_CONFLICT') { await sleep(10); continue; }
                return { ok: false, code: e?.code || 'STORE_IO_ERROR', message: String(e?.message || e) };
            }
        }
        return { ok: false, code: 'STORE_BUSY', message: 'completed task changed concurrently' };
    }

    async function reverifyCompletedTask(existing, incomingChecksum, cfg) {
        const stored = existing.verification && typeof existing.verification === 'object' ? existing.verification : {};
        const trustedSource = stored.expectedSource === 'request' || stored.expectedSource === 'upstream_official' || stored.trustLevel === 'upstream_official';
        const storedExpected = trustedSource && typeof stored.expected === 'string' && stored.expected !== '' && (stored.algo === 'sha256' || stored.algo === 'md5')
            ? { algo: stored.algo, value: stored.expected.trim().toLowerCase(), weakAlgo: stored.algo === 'md5' } : null;
        const requestExpected = incomingChecksum ? { algo: incomingChecksum.algo, value: String(incomingChecksum.value).trim().toLowerCase(), weakAlgo: Boolean(incomingChecksum.weakAlgo) } : null;
        if (requestExpected && storedExpected && (requestExpected.algo !== storedExpected.algo || requestExpected.value !== storedExpected.value)) {
            return { ok: false, code: 'TASK_PARAMETER_CONFLICT', error: 'request checksum disagrees with stored trusted expectation', task_id: existing.taskId, reason: 'checksum_expectation_conflict' };
        }
        const expected = requestExpected || storedExpected;
        if (!expected) {
            appendTaskEvent(existing.taskId, 'REUSE_REVERIFY_REJECTED', { code: 'CHECKSUM_REQUIRED' });
            return { ok: false, code: 'CHECKSUM_REQUIRED', error: 'reverify requires a trusted expected checksum', task_id: existing.taskId, reason: 'checksum_required' };
        }
        const expectedSource = requestExpected ? 'request' : (stored.expectedSource || 'upstream_official');
        const filePath = existing.result?.path || existing.params?.destCanonical || '';
        const at = now();
        const r = await reverifyFile(filePath, { algo: expected.algo, now });
        let identityCheck = 'unavailable';
        let identityReason = 'identity_unavailable';
        if (r.identityAfter && existing.artifact && existing.artifact.identity) {
            const cmp = compareIdentity({ expected: existing.artifact.identity, actual: r.identityAfter });
            if (cmp.match) { identityCheck = 'match'; identityReason = null; }
            else {
                const unavailable = ['identity_unavailable', 'file_id_unavailable', 'not_regular'];
                identityCheck = cmp.reasons.some((x) => unavailable.includes(x)) ? 'unavailable' : 'mismatch';
                identityReason = cmp.reasons.join(',');
            }
        }
        const identityNow = r.identityAfter || r.identityBefore || null;
        const artifact = {
            ...(existing.artifact && typeof existing.artifact === 'object' ? existing.artifact : {}),
            presence: r.presence || identityNow?.presence || 'unknown',
            ...(identityNow ? { identity: identityNow } : {}),
            identityCheck, ...(identityReason ? { identityReason } : {}), path: filePath,
            ...(identityNow?.checkedAt !== undefined ? { checkedAt: identityNow.checkedAt } : {}),
        };
        const verificationBase = { algo: expected.algo, expected: expected.value, expectedSource };
        const oldResult = existing.result && typeof existing.result === 'object' ? existing.result : {};
        if (r.ok) {
            const actual = String(r.actual).toLowerCase();
            const matched = actual === expected.value;
            const verification = matched
                ? { ...verificationBase, status: 'verified', actual, verifiedAt: at, reverifiedAt: at, ...(expected.algo === 'md5' ? { weakAlgo: true } : {}) }
                : { ...verificationBase, status: 'mismatch', actual, reverifiedAt: at, ...(expected.algo === 'md5' ? { weakAlgo: true } : {}) };
            const code = matched ? null : 'CHECKSUM_MISMATCH';
            const result = matched
                ? { ...oldResult, ok: true, path: filePath, bytes: Number(identityNow.size), verified: true, verification, sha256: expected.algo === 'sha256' ? actual : null, ...(expected.algo === 'md5' ? { md5: actual } : {}) }
                : { ...oldResult, ok: false, path: filePath, verified: false, verification, error: { code, message: 'reverify checksum mismatch', retryable: false } };
            const saved = await persistCompletedObservation(existing.taskId, { artifact, verification, result });
            if (!saved.ok) return { ok: false, code: saved.code, error: saved.message || 'failed to persist reverify observation', task_id: existing.taskId };
            if (!matched) {
                appendTaskEvent(existing.taskId, 'REUSE_REVERIFY_FAIL', { code, algo: expected.algo });
                return { ok: false, code, error: 'reverify checksum mismatch', task_id: existing.taskId, status: 'completed', reused: true, reverified: false, task: saved.record };
            }
            appendTaskEvent(existing.taskId, 'REUSE_REVERIFY_PASS', { algo: expected.algo, identityCheck });
            return publicResponse(saved.record, { executionMode: 'sync', reused: true, reverified: true });
        }
        const code = r.code || 'VERIFICATION_UNAVAILABLE';
        const verification = {
            ...verificationBase, status: 'unverified', actual: r.actual ?? null, reverifiedAt: at,
            reason: r.reason || String(code).toLowerCase(), ...(expected.algo === 'md5' ? { weakAlgo: true } : {}),
        };
        const result = { ...oldResult, ok: false, path: filePath, verified: false, verification, error: { code, message: r.error || code, retryable: code === 'ARTIFACT_CHANGED_DURING_VERIFICATION' } };
        const saved = await persistCompletedObservation(existing.taskId, { artifact, verification, result });
        appendTaskEvent(existing.taskId, 'REUSE_REVERIFY_FAIL', { code, algo: expected.algo, reason: verification.reason });
        if (!saved.ok) return { ok: false, code: saved.code, error: saved.message || 'failed to persist reverify observation', task_id: existing.taskId };
        return { ok: false, code, error: r.error || code, task_id: existing.taskId, status: 'completed', reused: true, reverified: false, task: saved.record };
    }

    async function submit({ request, runtimeConfig, config, executionMode = 'auto', waitBudgetMs, leaseMs: taskLeaseMs } = {}) {
        if (request === null || typeof request !== 'object' || Array.isArray(request)) return errEnvelope({ code: 'INVALID_ARGUMENT', message: 'request must be an object' });
        if (runtimeConfig === null || typeof runtimeConfig !== 'object') return errEnvelope({ code: 'INVALID_ARGUMENT', message: 'runtimeConfig is required' });
        if (typeof request.sessionId !== 'string' || request.sessionId === '') return errEnvelope({ code: 'INVALID_ARGUMENT', message: 'sessionId is required' });
        if (!['auto', 'sync', 'background'].includes(executionMode)) return errEnvelope({ code: 'INVALID_ARGUMENT', message: 'executionMode must be auto, sync, or background' });
        const cfg = resolveConfig(runtimeConfig, { permission: runtimeConfig.permission });
        const wb = resolveWaitBudgetMs({ waitBudgetMs, config: cfg });
        if (!wb.ok) return errEnvelope(wb.error);
        const norm = normalizeTaskParams({ request, config: cfg, platform: plat });
        if (!norm.ok) return errEnvelope(norm.error);
        const force = request.force === true;
        const reverify = request.reverify === true;
        if (force && reverify) return errEnvelope({ code: 'CONFLICTING_PARAMS', message: 'force and reverify cannot be combined' });
        if (reverify && norm.refreshBaseline === true) return errEnvelope({ code: 'CONFLICTING_PARAMS', message: 'refreshBaseline is not applicable to reverify' });
        const incomingForPolicy = { ...request, sessionId: request.sessionId, url: request.url, dest: norm.key.destCanonical, force, reverify, executionMode, waitBudgetMs: wb.value };
        const est = estimate({ totalBytes: undefined, downloadedBytes: 0, history: {}, config: cfg });
        const plan = planWaitPolicy({ executionMode, waitBudgetMs: wb.value, taskTimeoutMs: norm.execution.timeoutMs, estimatedSeconds: est.totalSeconds ?? undefined, confidence: est.confidence, config: cfg });
        if (!plan.ok) return errEnvelope(plan.error);
        const special = norm.content.special;
        const claimPath = special === 'git' ? norm.key.destCanonical.replace(/\.git$/i, '') : norm.key.destCanonical;
        const artifactType = special === 'git' ? 'directory' : 'file';
        const candidates = (await taskStore.list({ sessionId: request.sessionId, idempotencyKey: norm.key.idempotencyKey, limit: 1000 })).items;
        const existing = candidates.find((r) => !TERMINAL.has(r.state)) || [...candidates].reverse().find((r) => r.state === 'completed') || candidates[candidates.length - 1] || null;
        if (reverify && existing) {
            // reverify 可以沿用任务记录里可信的预期摘要（请求可省略 checksum/sha256），
            // 但请求显式给出的不同预期仍然按已完成参数兼容矩阵拒绝（TASK_PARAMETER_CONFLICT）。
            const stored = existing.verification && typeof existing.verification === 'object' ? existing.verification : {};
            const trusted = stored.expectedSource === 'request' || stored.expectedSource === 'upstream_official' || stored.trustLevel === 'upstream_official';
            if (!norm.content.checksum && trusted && typeof stored.expected === 'string' && (stored.algo === 'sha256' || stored.algo === 'md5')) {
                incomingForPolicy.checksum = { algo: stored.algo, value: stored.expected };
                delete incomingForPolicy.sha256;
            }
            if (request.verify === undefined && existing.params && existing.params.verify) incomingForPolicy.verify = existing.params.verify;
        }
        const decision = decideReuse({ existing, incoming: incomingForPolicy, now: now(), config: cfg, platform: plat });
        if (!decision.ok) return errEnvelope(decision.error);
        if (decision.action === 'reject') return { ok: false, code: decision.errorCode || 'INVALID_ARGUMENT', error: `task rejected: ${decision.reason}`, task_id: decision.taskId ?? existing?.taskId ?? null, reason: decision.reason };
        if (decision.action === 'param_conflict') return { ok: false, code: decision.errorCode || 'TASK_PARAMETER_CONFLICT', error: 'task parameters conflict with an existing task', task_id: decision.taskId ?? existing?.taskId ?? null, differing: decision.differing ?? [] };
        if (decision.action === 'reuse_active' || decision.action === 'await_recovery') {
            const base = { executionMode, waitBudgetMs: wb.value };
            const plan = planWaitPolicy({ executionMode, waitBudgetMs: wb.value, taskTimeoutMs: norm.execution.timeoutMs, estimatedSeconds: undefined, confidence: 0, config: cfg });
            if (!plan.ok) return errEnvelope(plan.error);
            const waitMs = plan.decision === 'wait' ? plan.effectiveWaitBudgetMs : 0;
            const rec = existing && waitMs > 0 ? await waitForTask(existing.taskId, { waitBudgetMs: waitMs }) : existing;
            return publicResponse(rec, { executionMode, plan, reused: true });
        }
        if (decision.action === 'reuse_completed' && existing) {
            if (reverify) return await reverifyCompletedTask(existing, norm.content.checksum, cfg);
            const fileIdentity = await observeFileIdentity(existing.result?.path || existing.params.destCanonical);
            const evalRes = evaluateCompletedReuse({ task: existing, incoming: incomingForPolicy, fileIdentity, verification: existing.verification, now: now(), config: cfg });
            if (evalRes.ok && evalRes.eligible) return publicResponse(existing, { executionMode, reused: true });
            // 不复用：普通新请求走 create_new（目标已存在时由 Worker 按 onConflict 策略处理）。
        }
        if (reverify) return { ok: false, code: 'TASK_NOT_FOUND', error: 'reverify requires an existing completed task', reason: 'no_completed_task' };
        if (decision.action !== 'create_new' && decision.action !== 'reuse_completed') return { ok: false, code: 'INVALID_ARGUMENT', error: 'unexpected reuse decision ' + decision.action };

        const thisNow = now();
        const taskId = randomUUID();
        const verification = {
            status: norm.content.checksum ? 'unverified' : 'not_requested',
            algo: norm.content.checksum?.algo ?? null,
            expected: norm.content.checksum?.value ?? null,
            expectedSource: norm.content.checksum ? 'request' : null,
            actual: null,
        };
        const params = {
            urlCanonical: norm.key.urlCanonical,
            destCanonical: norm.key.destCanonical,
            special: norm.content.special,
            checksum: norm.content.checksum,
            mirrors: norm.content.mirrors,
            refreshBaseline: norm.refreshBaseline,
            verify: norm.verify,
            timeoutMs: norm.execution.timeoutMs,
            onConflict: norm.execution.onConflict,
            onConflictSource: norm.execution.onConflictSource,
            artifactType,
            policySnapshot: {
                permissionMode: cfg.permission?.mode ?? 'read-only',
                writableRoots: cfg.permission?.writableRoots ?? [],
                allowedDestRoots: cfg.security?.allowedDestRoots ?? [],
                allowPrivateHosts: Boolean(cfg.security?.allowPrivateHosts),
                mode: cfg.mode,
            },
        };
        const record = {
            taskId, sessionId: request.sessionId, state: 'queued', version: 0,
            idempotencyKey: norm.key.idempotencyKey, destinationClaim: claimPath,
            params,
            request: {
                ...request, sessionId: request.sessionId, url: request.url, dest: norm.key.destCanonical,
                destDir: cfg.destDir, sessionIdFromHost: request.sessionId,
                executionMode, waitBudgetMs: wb.value,
                permission: { mode: cfg.permission?.mode ?? 'read-only', writableRoots: cfg.permission?.writableRoots ?? [] },
            },
            artifact: {}, verification, result: null, error: null,
        };
        let created;
        try { created = await taskStore.create(record); }
        catch (e) {
            if (e?.code === 'DUPLICATE_ACTIVE_KEY' || e?.code === 'DESTINATION_CLAIM_CONFLICT') {
                const again = (await taskStore.list({ sessionId: request.sessionId, idempotencyKey: norm.key.idempotencyKey, limit: 1000 })).items.find((r) => !TERMINAL.has(r.state));
                if (again) return publicResponse(again, { executionMode, reused: true });
            }
            return errEnvelope(e);
        }
        try { writeRuntime(taskId, cfg); }
        catch (e) {
            try { await taskStore.update(taskId, { state: 'failed', error: { code: 'STORE_IO_ERROR', message: String(e?.message || e), retryable: true } }, { expectedVersion: created.version, expectedStates: ['queued'] }); } catch { /* noop */ }
            return errEnvelope({ code: 'STORE_IO_ERROR', message: 'failed to write task runtime: ' + (e?.message || e) });
        }
        try { spawnWorker(taskId, cfg); }
        catch (e) {
            try { await taskStore.update(taskId, { state: 'failed', error: { code: 'STORE_IO_ERROR', message: 'failed to spawn worker: ' + (e?.message || e), retryable: true } }, { expectedVersion: created.version, expectedStates: ['queued'] }); } catch { /* noop */ }
            return errEnvelope({ code: 'STORE_IO_ERROR', message: 'failed to spawn worker: ' + (e?.message || e) });
        }
        // 保守预测：当前没有 total/probe 输入，auto 按冻结规则回退后台；sync 明确等待。
        const waitMs = plan.decision === 'wait' ? plan.effectiveWaitBudgetMs : 0;
        const final = waitMs > 0 ? await waitForTask(taskId, { waitBudgetMs: waitMs }) : await taskStore.get(taskId);
        return publicResponse(final, { executionMode, plan });
    }

    async function getTask(taskId, opts = {}) { return await taskStore.get(taskId, opts); }
    async function listTasks(query = {}) { return await taskStore.list(query); }

    async function cancelTask(taskId, { sessionId } = {}) {
        if (typeof taskId !== 'string' || taskId === '') return errEnvelope({ code: 'INVALID_ARGUMENT', message: 'taskId is required' });
        let latest = await taskStore.get(taskId, sessionId ? { sessionId } : {});
        if (!latest) return errEnvelope({ code: 'TASK_NOT_FOUND', message: 'task not found' });
        if (TERMINAL.has(latest.state)) return publicResponse(latest, { executionMode: 'background', accepted: false });
        try { mkdirSync(join(tasksRoot, taskId), { recursive: true }); writeFileSync(cancelFlagPath(taskId), '1', 'utf8'); } catch { /* noop */ }
        if (latest.lease && latest.lease.host === host && Number.isInteger(latest.lease.pid) && latest.lease.pid !== process.pid) {
            if (pidAlive(latest.lease.pid)) killProcessTree(latest.lease.pid);
            await sleep(60);
        }
        try { cleanupAttemptArtifacts(latest.params?.destCanonical || ''); } catch { /* noop */ }
        for (let i = 0; i < 10; i++) {
            latest = await taskStore.get(taskId, sessionId ? { sessionId } : {});
            if (!latest) return errEnvelope({ code: 'TASK_NOT_FOUND', message: 'task not found' });
            if (TERMINAL.has(latest.state)) return publicResponse(latest, { executionMode: 'background', accepted: false });
            try {
                const updated = await taskStore.update(taskId, { state: 'canceled' }, { expectedVersion: latest.version, expectedStates: [latest.state] });
                return publicResponse(updated, { executionMode: 'background', accepted: false });
            } catch (e) {
                if (e?.code === 'STALE_VERSION' || e?.code === 'STATE_CONFLICT') { await sleep(20); continue; }
                return errEnvelope(e);
            }
        }
        return errEnvelope({ code: 'STORE_BUSY', message: '任务状态更新竞争，取消未完成，请稍后重试' });
    }

    async function resumePending() {
        const recovered = await taskStore.recover({ now: now() });
        const spawned = [];
        const items = (await taskStore.list({ limit: 1000 })).items;
        for (const rec of items) {
            if (TERMINAL.has(rec.state)) continue;
            const needsWorker = rec.state === 'queued' || rec.state === 'recovering';
            if (!needsWorker) continue;
            if (rec.lease && rec.lease.host === host && pidAlive(rec.lease.pid)) continue;
            const cfg = runtimeCfgFromDisk(rec.taskId);
            if (!cfg) continue;
            try { spawnWorker(rec.taskId, cfg); spawned.push(rec.taskId); } catch { /* 下次恢复重试 */ }
        }
        return { ok: true, recovered, spawned };
    }

    return { store: taskStore, submit, getTask, listTasks, waitForTask, cancelTask, resumePending, runtimePath, cancelFlagPath };
}
