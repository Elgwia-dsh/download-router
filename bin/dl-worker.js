#!/usr/bin/env node
/**
 * download-router — Phase 1 独立 Worker 进程（由 TaskService 以 detached 方式拉起）。
 * 一次任务一个进程：claim -> lease/heartbeat -> download -> terminal update；
 * 不通过管道；状态唯一权威在 FileTaskStore；进度/事件写任务目录文件。
 */
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createFileTaskStore } from '../lib/task/file-task-store.js';
import { observeFileIdentity } from '../lib/task/identity.js';
import { resolveConfig } from '../lib/config.js';
import { fromEnv as permissionFromEnv } from '../lib/permission.js';
import { download, cleanupAttemptArtifacts } from '../lib/router.js';
import { isErrorCode } from '../lib/policy/errors.js';
import { redactText } from '../lib/redact.js';

const TERMINAL = new Set(['completed', 'failed', 'canceled']);
function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--data-dir') out.dataDir = argv[++i];
        else if (argv[i] === '--task-id') out.taskId = argv[++i];
    }
    return out;
}
function hashFile(file, algo) {
    return new Promise((resolve, reject) => {
        const h = createHash(algo);
        const s = createReadStream(file);
        s.on('data', (d) => h.update(d));
        s.on('error', reject);
        s.on('end', () => resolve(h.digest('hex')));
    });
}

const args = parseArgs(process.argv.slice(2));
if (!args.dataDir || !args.taskId) { console.error('usage: dl-worker --data-dir <dir> --task-id <id>'); process.exit(2); }
const { dataDir, taskId } = args;
const taskDir = join(dataDir, 'tasks', taskId);
const store = createFileTaskStore({ dataDir });
const host = hostname();
const workerId = `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
const leaseMs = Math.max(1000, Number(process.env.DL_TASK_LEASE_MS) || 15000);
const cancelFlag = join(taskDir, 'cancel.flag');
const progressFile = join(taskDir, 'progress.json');
const eventsFile = join(taskDir, 'events.jsonl');
let latest = null;
let chain = Promise.resolve();
let progressState = { phase: 'preparing', bytes: 0, total: null, kbps: 0 };
let heartbeatTimer = null;
let lostLease = false;

function event(type, data = {}) {
    try { mkdirSync(taskDir, { recursive: true }); appendFileSync(eventsFile, JSON.stringify({ at: new Date().toISOString(), type, ...data }) + '\n', 'utf8'); } catch { /* noop */ }
}
function writeProgress(patch = {}) {
    progressState = { ...progressState, ...patch, updatedAt: new Date().toISOString() };
    try { mkdirSync(taskDir, { recursive: true }); writeFileSync(progressFile, JSON.stringify(progressState), 'utf8'); } catch { /* noop */ }
}
function leaseNow() {
    const nowMs = Date.now();
    return { workerId, pid: process.pid, host, leaseUntil: nowMs + leaseMs, heartbeatAt: nowMs };
}
function mutate(fn) {
    const p = chain.then(async () => { const r = await fn(); latest = r; return r; });
    chain = p.then(() => undefined, () => undefined);
    return p;
}
async function heartbeat() {
    if (!latest || TERMINAL.has(latest.state) || lostLease) return;
    try {
        const patch = { lease: leaseNow(), progress: progressState };
        await mutate(() => store.update(taskId, patch, { expectedVersion: latest.version, leaseOwner: workerId, expectedStates: [latest.state] }));
    } catch (e) {
        event('heartbeat_error', { code: e?.code, message: e?.message });
        if (['LEASE_EXPIRED', 'LEASE_OWNED_BY_OTHER', 'STALE_VERSION', 'STATE_CONFLICT', 'TASK_NOT_FOUND'].includes(e?.code)) lostLease = true;
    }
}
async function transition(state, patch = {}) {
    return mutate(async () => {
        const body = { state, ...patch };
        if (!TERMINAL.has(state) && latest.lease) body.lease = leaseNow();
        return store.update(taskId, body, { expectedVersion: latest.version, expectedStates: [latest.state], leaseOwner: workerId });
    });
}

async function run() {
    let rec = await store.get(taskId);
    if (!rec || TERMINAL.has(rec.state)) return { skipped: true, reason: 'terminal_or_missing' };
    if (existsSync(cancelFlag)) {
        try {
            const cur = await store.get(taskId);
            if (cur && !TERMINAL.has(cur.state)) {
                await store.update(taskId, { state: 'canceled', error: { code: 'CANCELED', message: '任务已取消', retryable: false }, progress: { phase: 'canceled', updatedAt: new Date().toISOString() } }, { expectedVersion: cur.version, expectedStates: [cur.state] });
                event('canceled_before_claim');
            }
        } catch (e) { event('cancel_before_claim_failed', { code: e?.code || 'ERROR' }); }
        return { skipped: true, reason: 'cancel_requested' };
    }
    const makeLease = () => leaseNow();
    try {
        if (rec.state === 'queued') {
            rec = await store.update(taskId, { state: 'inspecting', lease: makeLease() }, { expectedVersion: rec.version, expectedStates: ['queued'] });
        } else if (rec.state === 'recovering') {
            rec = await store.update(taskId, { state: 'running', lease: makeLease() }, { expectedVersion: rec.version, expectedStates: ['recovering'] });
        } else if (rec.state === 'interrupted') {
            await store.recover({ now: Date.now() });
            rec = await store.get(taskId);
            if (rec?.state !== 'recovering') return { skipped: true, reason: 'not_recoverable' };
            rec = await store.update(taskId, { state: 'running', lease: makeLease() }, { expectedVersion: rec.version, expectedStates: ['recovering'] });
        } else if (rec.state === 'inspecting' || rec.state === 'probing' || rec.state === 'running' || rec.state === 'verifying') {
            if (rec.lease && rec.lease.host === host && rec.lease.pid && rec.lease.pid !== process.pid && rec.lease.leaseUntil > Date.now()) return { skipped: true, reason: 'active_other_worker' };
            await store.recover({ now: Date.now() });
            rec = await store.get(taskId);
            if (rec?.state !== 'recovering') return { skipped: true, reason: 'not_recoverable' };
            rec = await store.update(taskId, { state: 'running', lease: makeLease() }, { expectedVersion: rec.version, expectedStates: ['recovering'] });
        } else return { skipped: true, reason: 'unexpected_state' };
    } catch (e) {
        event('claim_lost', { code: e?.code, message: e?.message });
        return { skipped: true, reason: e?.code || 'claim_failed' };
    }
    latest = rec;
    event('claimed', { workerId, pid: process.pid });
    heartbeatTimer = setInterval(() => { heartbeat().catch(() => {}); }, Math.max(250, Math.floor(leaseMs / 3)));
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
    writeProgress({ phase: 'preparing' });

    const cfgFile = JSON.parse(readFileSync(join(taskDir, 'runtime.json'), 'utf8'));
    const envPermission = permissionFromEnv(process.env);
    const cfg = resolveConfig(cfgFile.cfg, envPermission ? { permission: envPermission } : {});
    const request = latest.request || {};
    const params = latest.params || {};
    if (latest.state === 'inspecting') {
        latest = await transition('probing', { progress: progressState });
        latest = await transition('running', { progress: progressState });
    } else if (latest.state === 'running') {
        // recovering -> running；补写进度
        latest = await mutate(() => store.update(taskId, { progress: progressState }, { expectedVersion: latest.version, leaseOwner: workerId, expectedStates: ['running'] }));
    }
    writeProgress({ phase: 'downloading' });
    const checksum = params.checksum || null;
    const shaExpected = checksum && checksum.algo === 'sha256' ? checksum.value : undefined;
    let r;
    try {
        r = await download({
            cfg,
            url: request.url || params.urlCanonical,
            dest: params.destCanonical,
            sha256: shaExpected,
            overwrite: params.onConflict === 'overwrite' || request.overwrite === true,
            timeoutMs: params.timeoutMs,
            mode: cfg.mode,
            special: params.special || undefined,
            refreshBaseline: Boolean(params.refreshBaseline),
            mirrors: params.mirrors,
            onProgress: (patch) => {
                const up = {};
                if (typeof patch?.phase === 'string') up.phase = patch.phase;
                if (typeof patch?.bytes === 'number') up.bytes = patch.bytes;
                if (typeof patch?.total === 'number') up.total = patch.total;
                if (typeof patch?.kbps === 'number') up.kbps = patch.kbps;
                if (typeof patch?.error === 'string') up.error = patch.error;
                if (typeof patch?.detail === 'string') up.detail = patch.detail;
                if (Object.keys(up).length) writeProgress(up);
            },
        });
    } catch (e) {
        r = { ok: false, error: String(e?.message || e), code: 'DOWNLOAD_FAILED', path: params.destCanonical };
    }
    if (existsSync(cancelFlag)) {
        try {
            const done = await transition('canceled', { progress: { ...progressState, phase: 'canceled' } });
            if (r && r.ok) {
                const produced = r.path || params.destCanonical;
                try { if (params.special === 'git') rmSync(produced, { recursive: true, force: true }); else cleanupAttemptArtifacts(produced, { removeDest: true }); } catch { /* noop */ }
            }
            event('canceled');
            return { canceled: true, state: done.state };
        } catch (e) { event('cancel_update_failed', { code: e?.code }); return { skipped: true }; }
    }

    if (r.ok) {
        const actualPath = r.path || params.destCanonical;
        let verification = {
            status: params.verify === 'always' ? 'computed' : 'not_requested',
            algo: null, expected: null, expectedSource: null, actual: null,
        };
        let md5Mismatch = false;
        if (checksum) {
            const algo = checksum.algo;
            let actual = algo === 'sha256' ? (r.sha256 || null) : null;
            if (algo === 'md5') { try { actual = await hashFile(actualPath, 'md5'); } catch { actual = null; } }
            const matched = typeof actual === 'string' && actual.toLowerCase() === String(checksum.value).toLowerCase();
            verification = {
                status: matched ? 'verified' : 'mismatch',
                algo, expected: checksum.value, expectedSource: 'request', actual,
                weakAlgo: Boolean(checksum.weakAlgo),
                ...(matched ? { verifiedAt: Date.now() } : {}),
            };
            if (!matched) md5Mismatch = true;
        } else if (params.verify === 'always') {
            let actual = r.sha256 || null;
            if (!actual) { try { actual = await hashFile(actualPath, 'sha256'); } catch { actual = null; } }
            verification = { status: actual ? 'computed' : 'unverified', algo: 'sha256', expected: null, expectedSource: null, actual };
        }
        if (md5Mismatch) {
            try { if (existsSync(actualPath)) rmSync(actualPath, { force: true }); } catch { /* noop */ }
            r = { ...r, ok: false, code: 'CHECKSUM_MISMATCH', error: 'md5 mismatch', verification };
        } else {
            const identity = await observeFileIdentity(actualPath);
            const artifact = { presence: identity.presence, identity, path: actualPath };
            const verified = verification.status === 'verified';
            const result = {
                ok: true, path: actualPath, bytes: r.bytes ?? 0, sha256: verification.actual || r.sha256 || null,
                verified, route: r.route || null, via: r.via || 'origin', tier: r.tier ?? null,
                degraded: Boolean(r.degraded), ms: r.ms ?? null, kbps: r.kbps ?? null,
                ...(checksum?.algo === 'md5' && verification.actual ? { md5: verification.actual } : {}),
            };
            writeProgress({ phase: 'done', ok: true, bytes: r.bytes ?? 0, kbps: r.kbps ?? 0, path: actualPath });
            try {
                latest = await transition('verifying', { progress: progressState });
                latest = await transition('completed', { result, artifact, verification, progress: progressState });
                event('completed', { path: actualPath, verified });
                return { ok: true, state: 'completed', path: actualPath };
            } catch (e) {
                event('terminal_update_failed', { code: e?.code, message: e?.message });
                return { skipped: true, reason: e?.code || 'terminal_update_failed' };
            }
        }
    }
    let code = r.code && isErrorCode(r.code) ? r.code : (r.code || 'DOWNLOAD_FAILED');
    const attempts = Array.isArray(r.attempts) ? r.attempts : [];
    if (code === 'DOWNLOAD_FAILED') {
        if (attempts.some((a) => a.code === 'CHECKSUM_MISMATCH' || a.result === 'sha256 mismatch')) code = 'CHECKSUM_MISMATCH';
        else if (attempts.some((a) => a.code === 'VERIFICATION_UNAVAILABLE' || a.result === 'sha256 unavailable')) code = 'VERIFICATION_UNAVAILABLE';
        else if (attempts.some((a) => a.code === 'DESTINATION_EXISTS')) code = 'DESTINATION_EXISTS';
    }
    const err = { code, message: redactText(String(r.error || r.reason || 'download failed')), retryable: false };
    writeProgress({ phase: 'failed', ok: false, error: err.message });
    try {
        const patch = { error: err, progress: progressState };
        if (r.verification) patch.verification = r.verification;
        const done = await transition('failed', patch);
        event('failed', { code: err.code, message: err.message });
        return { ok: false, state: done.state, error: err };
    } catch (e) {
        event('failed_update_error', { code: e?.code, message: e?.message });
        return { skipped: true };
    }
}

let outcome;
try { outcome = await run(); }
catch (e) { event('worker_error', { message: redactText(String(e?.message || e)), stack: redactText(String(e?.stack || '')) }); outcome = { ok: false, error: redactText(String(e?.message || e)) }; }
finally { if (heartbeatTimer) clearInterval(heartbeatTimer); }
if (latest && latest.state === 'completed') { try { unlinkSync(cancelFlag); } catch { /* noop */ } }
process.exitCode = 0;
