/**
 * Phase 1 核心链路：TaskService + 独立 Worker + FileTaskStore。
 * 覆盖 sync/background/auto、completed 快速复用、失败、默认不覆盖、取消、queued/过期租约恢复。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTaskService } from '../lib/task/service.js';
import { resolveConfig } from '../lib/config.js';
import { startLocalHttpServer } from './fixtures/local-http-server.mjs';

const payload = Buffer.from(Array.from({ length: 400 }, (_, i) => (i * 37) % 251));
const SHA = createHash('sha256').update(payload).digest('hex');
const slowPayload = Buffer.from('SLOW-DATA');
let slowHits = 0;
let raceHits = 0;
const fixture = await startLocalHttpServer({
    payload,
    routes(req, res, { url, sendWithRange }) {
        if (url.pathname === '/race') {
            if (!req.headers.range) raceHits++;
            if (req.headers.range) { sendWithRange(payload); return; }
            setTimeout(() => { try { sendWithRange(payload); } catch { /* noop */ } }, 60);
            return;
        }
        if (url.pathname === '/hold') {
            if (req.headers.range) { sendWithRange(payload); return; }
            const delay = url.searchParams.get('takeover') ? 20 : 1800;
            setTimeout(() => { try { sendWithRange(payload); } catch { /* noop */ } }, delay);
            return;
        }
        if (url.pathname === '/slow') {
            slowHits++;
            setTimeout(() => { try { res.writeHead(200, { 'content-length': slowPayload.length }); res.end(slowPayload); } catch { /* noop */ } }, 900);
            return;
        }
        return false;
    },
});
const root = mkdtempSync(join(tmpdir(), 'dr-task-svc-'));
const ws = join(root, 'ws');
const dataDir = join(ws, 'data');
mkdirSync(dataDir, { recursive: true });
for (const mode of ['full', 'sandbox']) {
    writeFileSync(join(dataDir, `baseline.${mode}.json`), JSON.stringify({ version: 2, generatedAt: new Date().toISOString(), mode, proxy: false, speeds: {} }));
}
const permission = { mode: 'danger-full-access', writableRoots: [ws], source: 'test' };
const cfg = resolveConfig({
    destDir: ws, dataDir,
    mode: 'sandbox',
    mirrors: false,
    timeoutMs: 15000,
    probeBytes: 64, probeTimeoutMs: 800, probeConcurrency: 1,
    security: { allowPrivateHosts: true, allowedDestRoots: [ws] },
    proxy: { url: 'http://127.0.0.1:1', autoStart: false },
}, { permission });
const service = createTaskService({ dataDir });
const base = fixture.base;
const url = `${base}/file`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitState(id, pred, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    let rec = await service.getTask(id);
    while (rec && !pred(rec) && Date.now() < deadline) { await sleep(80); rec = await service.getTask(id); }
    return rec;
}
let pass = 0; let fail = 0;
async function t(name, fn) {
    try { await fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); }
}

try {
    let syncTaskId = null;
    let reverifyDest = ''; let reverifyId = ''; let reverifyUrl = '';
    await t('P01 sync：独立 Worker 完成任务，结果/校验/身份/进度/事件正确', async () => {
        const dest = join(ws, 'sync.bin');
        const r = await service.submit({
            request: { sessionId: 's1', url, dest, sha256: SHA, timeoutMs: 12000 },
            runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 10000,
        });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.status, 'completed');
        assert.equal(r.accepted, false);
        assert.equal(r.verified, true);
        assert.equal(r.sha256, SHA);
        syncTaskId = r.task_id;
        assert.deepEqual(readFileSync(dest), payload);
        const rec = await service.getTask(syncTaskId);
        assert.equal(rec.state, 'completed');
        assert.equal(rec.lease, null);
        assert.ok(rec.completedAt);
        assert.equal(rec.verification.status, 'verified');
        assert.equal(rec.verification.expectedSource, 'request');
        assert.equal(rec.artifact.presence, 'regular_file');
        assert.equal(rec.artifact.identity.presence, 'regular_file');
        assert.equal(typeof rec.artifact.identity.fileIdAvailable, 'boolean');
        assert.ok(existsSync(join(dataDir, 'tasks', syncTaskId, 'progress.json')));
        assert.ok(existsSync(join(dataDir, 'tasks', syncTaskId, 'events.jsonl')));
        assert.match(readFileSync(join(dataDir, 'tasks', syncTaskId, 'events.jsonl'), 'utf8'), /completed/);
    });

    await t('P02 background：立即返回 accepted/task_id，后续查询得到完成结果', async () => {
        const dest = join(ws, 'bg.bin');
        const t0 = Date.now();
        const r = await service.submit({
            request: { sessionId: 's1', url, dest, timeoutMs: 12000 },
            runtimeConfig: cfg, executionMode: 'background',
        });
        assert.ok(Date.now() - t0 < 1500, 'background submit should not block download');
        assert.equal(r.ok, true);
        assert.equal(r.accepted, true);
        assert.equal(typeof r.task_id, 'string');
        assert.ok(['queued', 'inspecting', 'probing', 'running', 'verifying'].includes(r.status), r.status);
        const rec = await service.waitForTask(r.task_id, { waitBudgetMs: 10000 });
        assert.equal(rec.state, 'completed');
        assert.deepEqual(readFileSync(dest), payload);
        assert.equal(rec.result.ok, true);
    });

    await t('P03 auto：无可靠估计时按冻结策略回退 background，不自动 kill 任务', async () => {
        const dest = join(ws, 'auto.bin');
        const r = await service.submit({
            request: { sessionId: 's1', url, dest, timeoutMs: 12000 },
            runtimeConfig: cfg, executionMode: 'auto', waitBudgetMs: 5000,
        });
        assert.equal(r.wait_decision, 'background');
        assert.equal(r.wait_reason, 'estimate_unavailable');
        assert.equal(r.accepted, true);
        const rec = await service.waitForTask(r.task_id, { waitBudgetMs: 10000 });
        assert.equal(rec.state, 'completed');
        assert.deepEqual(readFileSync(dest), payload);
    });

    await t('P04 同请求 completed 快速复用：返回同一 task_id，不新建/不重启 Worker', async () => {
        const dest = join(ws, 'sync.bin');
        const r = await service.submit({
            request: { sessionId: 's1', url, dest, sha256: SHA, timeoutMs: 12000 },
            runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 1000,
        });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.reused, true);
        assert.equal(r.task_id, syncTaskId);
        assert.equal(r.status, 'completed');
        const listed = await service.listTasks({ sessionId: 's1' });
        assert.equal(listed.items.filter((x) => x.params.destCanonical.toLowerCase() === dest.toLowerCase()).length, 1);
    });

    await t('P05 sha256 不匹配：任务 failed，不发布坏文件', async () => {
        const dest = join(ws, 'bad-sha.bin');
        const r = await service.submit({
            request: { sessionId: 's1', url, dest, sha256: '0'.repeat(64), timeoutMs: 12000 },
            runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 10000,
        });
        assert.equal(r.ok, false);
        assert.equal(r.status, 'failed');
        assert.equal(r.code, 'CHECKSUM_MISMATCH');
        assert.equal(existsSync(dest), false);
    });

    await t('P06 目标已存在：默认拒绝覆盖，任务 failed 且不修改用户文件', async () => {
        const dest = join(ws, 'exists.bin');
        writeFileSync(dest, 'KEEP');
        const r = await service.submit({
            request: { sessionId: 's1', url, dest, timeoutMs: 12000 },
            runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 10000,
        });
        assert.equal(r.ok, false);
        assert.equal(r.status, 'failed');
        assert.equal(r.code, 'DESTINATION_EXISTS');
        assert.equal(readFileSync(dest, 'utf8'), 'KEEP');
    });

    await t('P07 取消运行中任务：Worker 进程树终止，状态 canceled 且无最终文件', async () => {
        const dest = join(ws, 'cancel.bin');
        const r = await service.submit({
            request: { sessionId: 's1', url: `${base}/slow`, dest, timeoutMs: 15000 },
            runtimeConfig: cfg, executionMode: 'background',
        });
        assert.equal(r.accepted, true);
        const active = await waitState(r.task_id, (rec) => ['running', 'inspecting', 'probing'].includes(rec.state) && Boolean(rec.lease), 8000);
        assert.ok(active && active.lease, 'worker should claim a lease');
        const done = await service.cancelTask(r.task_id, { sessionId: 's1' });
        assert.equal(done.status, 'canceled');
        assert.equal(done.ok, false);
        await sleep(300);
        const rec = await service.getTask(r.task_id);
        assert.equal(rec.state, 'canceled');
        assert.equal(rec.lease, null);
        assert.equal(existsSync(dest), false);
    });

    await t('P08 恢复：queued 重新入队；过期租约 active → recovering → 新 Worker 接管完成', async () => {
        const cfgFile = cfg;
        // 8a queued 任务由 resumePending 重新拉起 Worker
        const qDest = join(ws, 'resume-queued.bin');
        const qRecord = {
            taskId: 'resume-queued', sessionId: 's1', state: 'queued', version: 0,
            idempotencyKey: 'resume-q-key', destinationClaim: qDest,
            params: { urlCanonical: url, destCanonical: qDest, special: null, checksum: null, mirrors: false, refreshBaseline: false, verify: 'on-demand', timeoutMs: 12000, onConflict: 'fail', onConflictSource: 'default', artifactType: 'file', policySnapshot: {} },
            request: { sessionId: 's1', url, dest: qDest, timeoutMs: 12000 }, artifact: {}, verification: {},
        };
        await service.store.create(qRecord);
        mkdirSync(join(dataDir, 'tasks', 'resume-queued'), { recursive: true });
        writeFileSync(service.runtimePath('resume-queued'), JSON.stringify({ cfg: cfgFile }));
        // 8b 过期租约任务（模拟 Worker 崩溃），先合法 claim 到 running 并设置过期 lease
        const eDest = join(ws, 'resume-expired.bin');
        const eRecord = { ...qRecord, taskId: 'resume-expired', idempotencyKey: 'resume-e-key', destinationClaim: eDest,
            params: { ...qRecord.params, urlCanonical: url + '?expired=1', destCanonical: eDest }, request: { ...qRecord.request, url: url + '?expired=1', dest: eDest } };
        let e = await service.store.create(eRecord);
        e = await service.store.update('resume-expired', { state: 'inspecting', lease: { workerId: 'dead-worker', pid: 999999999, host: hostname(), leaseUntil: Date.now() - 1000, heartbeatAt: Date.now() - 5000 } }, { expectedVersion: 0, expectedStates: ['queued'] });
        e = await service.store.update('resume-expired', { state: 'probing' }, { expectedVersion: e.version, expectedStates: ['inspecting'] });
        e = await service.store.update('resume-expired', { state: 'running' }, { expectedVersion: e.version, expectedStates: ['probing'] });
        mkdirSync(join(dataDir, 'tasks', 'resume-expired'), { recursive: true });
        writeFileSync(service.runtimePath('resume-expired'), JSON.stringify({ cfg: cfgFile }));
        const res = await service.resumePending();
        assert.equal(res.ok, true);
        assert.ok(res.recovered.recoverable.includes('resume-expired'));
        assert.ok(res.spawned.includes('resume-queued'));
        assert.ok(res.spawned.includes('resume-expired'));
        const qDone = await service.waitForTask('resume-queued', { waitBudgetMs: 10000 });
        const eDone = await service.waitForTask('resume-expired', { waitBudgetMs: 10000 });
        assert.equal(qDone.state, 'completed');
        assert.equal(eDone.state, 'completed');
        assert.deepEqual(readFileSync(qDest), payload);
        assert.deepEqual(readFileSync(eDest), payload);
    });

    await t('P09 reverify：沿用记录内可信预期重新校验，不下载/不新建/不改 mtime，同一 task_id 返回 reverified', async () => {
        const dest = join(ws, 'reverify.bin');
        const first = await service.submit({ request: { sessionId: 's1', url, dest, sha256: SHA, timeoutMs: 12000 }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 10000 });
        assert.equal(first.ok, true, JSON.stringify(first));
        const before = statSync(dest);
        const r = await service.submit({ request: { sessionId: 's1', url, dest, reverify: true }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 500 });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.reverified, true); assert.equal(r.reused, true); assert.equal(r.task_id, first.task_id); assert.equal(r.status, 'completed');
        assert.equal(r.sha256, SHA); assert.equal(r.verified, true);
        const rec = await service.getTask(first.task_id);
        assert.equal(rec.verification.status, 'verified'); assert.equal(rec.verification.reverifiedAt > 0, true);
        assert.equal(rec.artifact.identityCheck, 'match');
        const after = statSync(dest); assert.equal(after.mtimeMs, before.mtimeMs);
        assert.match(readFileSync(join(dataDir, 'tasks', first.task_id, 'events.jsonl'), 'utf8'), /REUSE_REVERIFY_PASS/);
        reverifyDest = dest; reverifyId = first.task_id; reverifyUrl = url;
    });

    await t('P10 reverify：TTL/reuseCompleted=false 不阻断；外部 touch 后哈希匹配仍 verified，但 identityCheck=mismatch 如实记录', async () => {
        const noReuseCfg = { ...cfg, idempotency: { ...(cfg.idempotency || {}), reuseCompleted: false } };
        const later = new Date(Date.now() + 5000);
        utimesSync(reverifyDest, later, later);
        const r = await service.submit({ request: { sessionId: 's1', url: reverifyUrl, dest: reverifyDest, reverify: true }, runtimeConfig: noReuseCfg, executionMode: 'sync', waitBudgetMs: 500 });
        assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.reverified, true); assert.equal(r.task_id, reverifyId);
        const rec = await service.getTask(reverifyId);
        assert.equal(rec.verification.status, 'verified');
        assert.equal(rec.artifact.identityCheck, 'mismatch');
        assert.match(rec.artifact.identityReason, /mtime_mismatch/);
        assert.equal(readFileSync(reverifyDest).equals(payload), true);
    });

    await t('P11 reverify 不匹配：completed 记录标记 mismatch/result.ok=false，不删改文件；普通重提不再复用且受默认不覆盖保护', async () => {
        const tampered = Buffer.from(Array.from({ length: payload.length }, (_, i) => payload[i] ^ 0x5a));
        writeFileSync(reverifyDest, tampered);
        const r = await service.submit({ request: { sessionId: 's1', url: reverifyUrl, dest: reverifyDest, reverify: true }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 500 });
        assert.equal(r.ok, false); assert.equal(r.code, 'CHECKSUM_MISMATCH'); assert.equal(r.task_id, reverifyId);
        assert.equal(r.reverified, false); assert.equal(r.reused, true); assert.equal(r.status, 'completed');
        assert.equal(readFileSync(reverifyDest).equals(tampered), true);
        const rec = await service.getTask(reverifyId);
        assert.equal(rec.state, 'completed');
        assert.equal(rec.verification.status, 'mismatch'); assert.notEqual(rec.verification.actual, SHA);
        assert.equal(rec.result.ok, false); assert.equal(rec.result.verified, false);
        assert.match(readFileSync(join(dataDir, 'tasks', reverifyId, 'events.jsonl'), 'utf8'), /REUSE_REVERIFY_FAIL/);
        const normal = await service.submit({ request: { sessionId: 's1', url: reverifyUrl, dest: reverifyDest, sha256: SHA, timeoutMs: 12000 }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 10000 });
        assert.equal(normal.ok, false); assert.equal(normal.code, 'DESTINATION_EXISTS'); assert.notEqual(normal.task_id, reverifyId);
        assert.equal(readFileSync(reverifyDest).equals(tampered), true);
    });

    await t('P12 reverify 无请求摘要/无可信记录预期：CHECKSUM_REQUIRED，不计算后自称通过', async () => {
        const dest = join(ws, 'reverify-no-sha.bin');
        const first = await service.submit({ request: { sessionId: 's1', url: url + '?nosha=1', dest, timeoutMs: 12000 }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 10000 });
        assert.equal(first.ok, true, JSON.stringify(first));
        const r = await service.submit({ request: { sessionId: 's1', url: url + '?nosha=1', dest, reverify: true }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 500 });
        assert.equal(r.ok, false); assert.equal(r.code, 'CHECKSUM_REQUIRED'); assert.equal(r.task_id, first.task_id);
        const rec = await service.getTask(first.task_id); assert.equal(rec.verification.status, 'not_requested');
    });

    await t('P13 reverify 控制冲突/无 completed/活动任务：明确拒绝，绝不转为下载或新建任务', async () => {
        const dest = join(ws, 'conflict-rev.bin');
        const a = await service.submit({ request: { sessionId: 's1', url, dest, sha256: SHA, reverify: true, force: true }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 500 });
        assert.equal(a.ok, false); assert.equal(a.code, 'CONFLICTING_PARAMS');
        const b = await service.submit({ request: { sessionId: 's1', url, dest, sha256: SHA, reverify: true, refreshBaseline: true }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 500 });
        assert.equal(b.ok, false); assert.equal(b.code, 'CONFLICTING_PARAMS');
        const c = await service.submit({ request: { sessionId: 's1', url, dest: join(ws, 'never-created.bin'), sha256: SHA, reverify: true }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 500 });
        assert.equal(c.ok, false); assert.equal(c.code, 'TASK_NOT_FOUND');
        assert.equal(existsSync(join(ws, 'never-created.bin')), false);
        const activeDest = join(ws, 'active-rev.bin');
        const bg = await service.submit({ request: { sessionId: 's1', url: `${base}/slow`, dest: activeDest, timeoutMs: 15000 }, runtimeConfig: cfg, executionMode: 'background' });
        const d = await service.submit({ request: { sessionId: 's1', url: `${base}/slow`, dest: activeDest, reverify: true, sha256: SHA }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 500 });
        assert.equal(d.ok, false); assert.equal(d.code, 'TASK_ALREADY_ACTIVE'); assert.equal(d.task_id, bg.task_id);
        await service.cancelTask(bg.task_id, { sessionId: 's1' });
    });

    await t('P14 reverify 文件缺失：ARTIFACT_MISSING，记录 unverified/result 不再成功，绝不重新下载创建文件', async () => {
        const dest = join(ws, 'reverify-missing.bin');
        const first = await service.submit({ request: { sessionId: 's1', url: url + '?missing=1', dest, sha256: SHA, timeoutMs: 12000 }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 10000 });
        assert.equal(first.ok, true, JSON.stringify(first));
        rmSync(dest);
        const r = await service.submit({ request: { sessionId: 's1', url: url + '?missing=1', dest, reverify: true }, runtimeConfig: cfg, executionMode: 'sync', waitBudgetMs: 500 });
        assert.equal(r.ok, false); assert.equal(r.code, 'ARTIFACT_MISSING'); assert.equal(r.task_id, first.task_id);
        assert.equal(existsSync(dest), false);
        const rec = await service.getTask(first.task_id);
        assert.equal(rec.state, 'completed'); assert.equal(rec.verification.status, 'unverified');
        assert.equal(rec.result.ok, false); assert.equal(rec.result.verified, false);
    });

    await t('P15 cancel queued / verifying：终态 canceled、lease 清空、无最终文件', async () => {
        const qDest = join(ws, 'cancel-queued-seed.bin');
        const baseRec = { sessionId: 's1', state: 'queued', version: 0, destinationClaim: qDest, params: { urlCanonical: url, destCanonical: qDest, special: null, checksum: null, mirrors: false, refreshBaseline: false, verify: 'on-demand', timeoutMs: 12000, onConflict: 'fail', onConflictSource: 'default', artifactType: 'file', policySnapshot: {} }, request: { sessionId: 's1', url, dest: qDest, timeoutMs: 12000 }, artifact: {}, verification: {}, result: null, error: null };
        await service.store.create({ ...baseRec, taskId: 'cancel-queued-seed', idempotencyKey: 'cancel-q-seed' });
        const cq = await service.cancelTask('cancel-queued-seed', { sessionId: 's1' });
        assert.equal(cq.status, 'canceled'); assert.equal(cq.ok, false);
        const qRec = await service.getTask('cancel-queued-seed'); assert.equal(qRec.state, 'canceled'); assert.equal(qRec.lease, null);
        // 先建 queued 再合法推进到 verifying 并持有效租约
        const vDest = join(ws, 'cancel-verifying-seed.bin');
        let v = await service.store.create({ ...baseRec, taskId: 'cancel-verifying-seed', idempotencyKey: 'cancel-v-seed', destinationClaim: vDest, params: { ...baseRec.params, destCanonical: vDest }, request: { ...baseRec.request, dest: vDest } });
        const lease = { workerId: 'seed-worker', pid: process.pid, host: hostname(), leaseUntil: Date.now() + 60000, heartbeatAt: Date.now() };
        for (const [next, prev] of [['inspecting', 'queued'], ['probing', 'inspecting'], ['running', 'probing'], ['verifying', 'running']]) {
            v = await service.store.update('cancel-verifying-seed', next === 'inspecting' ? { state: next, lease } : { state: next }, { expectedVersion: v.version, expectedStates: [prev] });
        }
        const cv = await service.cancelTask('cancel-verifying-seed', { sessionId: 's1' });
        assert.equal(cv.status, 'canceled'); assert.equal(cv.ok, false);
        const vRec = await service.getTask('cancel-verifying-seed'); assert.equal(vRec.state, 'canceled'); assert.equal(vRec.lease, null); assert.equal(existsSync(vDest), false);
    });

    await t('P16 双真实 Worker 竞争同一 queued 任务：恰一个执行，另一个 skip，不重复下载', async () => {
        const dest = join(ws, 'race.bin');
        const id = 'race-workers';
        const raceUrl = `${base}/race`;
        await service.store.create({ taskId: id, sessionId: 's1', state: 'queued', version: 0, idempotencyKey: 'race-key', destinationClaim: dest, params: { urlCanonical: raceUrl, destCanonical: dest, special: null, checksum: null, mirrors: false, refreshBaseline: false, verify: 'on-demand', timeoutMs: 12000, onConflict: 'fail', onConflictSource: 'default', artifactType: 'file', policySnapshot: {} }, request: { sessionId: 's1', url: raceUrl, dest, timeoutMs: 12000 }, artifact: {}, verification: {}, result: null, error: null });
        mkdirSync(join(dataDir, 'tasks', id), { recursive: true });
        writeFileSync(service.runtimePath(id), JSON.stringify({ cfg }));
        const worker = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'dl-worker.js');
        const wenv = { ...process.env, DL_HOST_MODE: 'danger-full-access', DL_HOST_ROOTS: ws, DL_TASK_LEASE_MS: '5000' };
        const runOne = () => new Promise((resolveDB) => { const ch = spawn(process.execPath, [worker, '--data-dir', dataDir, '--task-id', id], { stdio: 'ignore', env: wenv, windowsHide: true }); ch.once('exit', (code) => resolveDB(code)); ch.once('error', () => resolveDB(-1)); });
        const codes = await Promise.all([runOne(), runOne()]);
        assert.deepEqual(codes, [0, 0]);
        const rec = await service.getTask(id); assert.equal(rec.state, 'completed');
        const events = readFileSync(join(dataDir, 'tasks', id, 'events.jsonl'), 'utf8');
        assert.equal((events.match(/"type":"claimed"/g) || []).length, 1, '只允许一个 Worker 领取并执行');
        assert.equal((events.match(/"type":"completed"/g) || []).length, 1);
        assert.ok(raceHits >= 1);
        assert.deepEqual(readFileSync(dest), payload);
    });

    await t('P17 强杀运行中 Worker：租约过期前跳过、过期后 recover→recovering→新 Worker 接管完成', async () => {
        const dest = join(ws, 'killed.bin');
        const id = 'killed-worker';
        const holdUrl = `${base}/hold`;
        await service.store.create({ taskId: id, sessionId: 's1', state: 'queued', version: 0, idempotencyKey: 'killed-key', destinationClaim: dest, params: { urlCanonical: holdUrl, destCanonical: dest, special: null, checksum: null, mirrors: false, refreshBaseline: false, verify: 'on-demand', timeoutMs: 12000, onConflict: 'fail', onConflictSource: 'default', artifactType: 'file', policySnapshot: {} }, request: { sessionId: 's1', url: holdUrl, dest, timeoutMs: 12000 }, artifact: {}, verification: {}, result: null, error: null });
        mkdirSync(join(dataDir, 'tasks', id), { recursive: true });
        writeFileSync(service.runtimePath(id), JSON.stringify({ cfg }));
        const worker = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'dl-worker.js');
        const wenv = { ...process.env, DL_HOST_MODE: 'danger-full-access', DL_HOST_ROOTS: ws, DL_TASK_LEASE_MS: '1200' };
        const child = spawn(process.execPath, [worker, '--data-dir', dataDir, '--task-id', id], { stdio: 'ignore', env: wenv, windowsHide: true });
        const exited = new Promise((resolveDB) => child.once('exit', () => resolveDB()));
        const active = await waitState(id, (rec) => rec.state === 'running' && Boolean(rec.lease), 5000);
        assert.ok(active && active.lease, 'worker claimed running lease');
        child.kill('SIGKILL'); await exited;
        await sleep(150);
        const early = await service.resumePending();
        assert.equal(early.recovered.recoverable.includes(id), false);
        assert.equal(early.spawned.includes(id), false);
        assert.equal((await service.getTask(id)).state, 'running');
        await sleep(1250);
        const late = await service.resumePending();
        assert.ok(late.recovered.recoverable.includes(id), JSON.stringify(late.recovered));
        assert.ok(late.spawned.includes(id));
        const rec = await service.waitForTask(id, { waitBudgetMs: 10000 });
        assert.equal(rec.state, 'completed', JSON.stringify(rec.error) + ' events=' + readFileSync(join(dataDir, 'tasks', id, 'events.jsonl'), 'utf8')); assert.deepEqual(readFileSync(dest), payload);
    });
} finally {
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
