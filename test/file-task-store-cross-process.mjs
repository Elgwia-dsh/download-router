/**
 * Phase 1 FileTaskStore 真实跨进程测试：多个 OS 进程共享 dataDir，
 * 验证并发 create 唯一性、并发 CAS/claim、并发 recover 幂等、STORE_BUSY 与死锁回收。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFileTaskStore } from '../lib/task/file-task-store.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const STORE_URL = pathToFileURL(join(HERE, '..', 'lib', 'task', 'file-task-store.js')).href;
const root = mkdtempSync(join(tmpdir(), 'dr-file-xproc-'));
const childScript = join(root, 'child.mjs');
writeFileSync(childScript, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "import { createFileTaskStore } from " + JSON.stringify(STORE_URL) + ";",
    "const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
    "const store = createFileTaskStore({ dataDir: cfg.dataDir, now: () => cfg.now, lockTimeoutMs: cfg.lockTimeoutMs ?? 5000, lockRetryMs: 5 });",
    "try {",
    "    let result;",
    "    if (cfg.op === 'create') result = await store.create(cfg.record);",
    "    else if (cfg.op === 'update') result = await store.update(cfg.taskId, cfg.patch, cfg.opts);",
    "    else if (cfg.op === 'recover') result = await store.recover(cfg.opts);",
    "    else if (cfg.op === 'get') result = await store.get(cfg.taskId, cfg.opts ?? {});",
    "    else if (cfg.op === 'list') result = await store.list(cfg.opts ?? {});",
    "    else throw new Error('unknown op');",
    "    writeFileSync(cfg.out, JSON.stringify({ ok: true, result }));",
    "} catch (e) {",
    "    writeFileSync(cfg.out, JSON.stringify({ ok: false, code: e?.code, name: e?.name, message: e?.message }));",
    "}",
].join('\n'));

let seq = 0;
function runChild(cfg) {
    const n = ++seq;
    const cfgFile = join(root, `cfg-${n}.json`);
    const outFile = join(root, `out-${n}.json`);
    writeFileSync(cfgFile, JSON.stringify({ ...cfg, out: outFile }));
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [childScript, cfgFile], { stdio: 'ignore', windowsHide: true });
        child.once('error', reject);
        child.once('exit', (code) => {
            try { resolve(JSON.parse(readFileSync(outFile, 'utf8'))); }
            catch (e) { reject(new Error(`child exit ${code}, no output: ${e.message}`)); }
        });
    });
}

const NOW = 1800000000000;
const DAY = 86400000;
function record(dataDir, taskId, overrides = {}) {
    return {
        taskId, sessionId: 's1', state: 'queued', version: 0,
        idempotencyKey: 'xkey-' + taskId, destinationClaim: join(dataDir, 'final-' + taskId + '.bin'),
        params: { urlCanonical: 'https://example.test/' + taskId, destCanonical: '/work/' + taskId, special: null, checksum: null, mirrors: true, refreshBaseline: false, verify: 'on-demand', timeoutMs: 600000, onConflict: 'fail', onConflictSource: 'default', artifactType: 'file', policySnapshot: {} },
        request: { url: 'https://example.test/' + taskId }, artifact: {}, verification: {}, ...overrides,
    };
}

let pass = 0; let fail = 0;
async function t(name, fn) {
    try { await fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); }
}

try {
    await t('X01 跨进程并发 create：同 key/claim 恰一成功，其余 DUPLICATE_ACTIVE_KEY/DESTINATION_CLAIM_CONFLICT', async () => {
        const dataDir = join(root, 'x1'); mkdirSync(dataDir, { recursive: true });
        const results = await Promise.all(Array.from({ length: 6 }, (_, i) => runChild({
            op: 'create', dataDir, now: NOW,
            record: record(dataDir, 'race-' + i, { idempotencyKey: 'shared-key', destinationClaim: join(dataDir, 'shared.bin') }),
        })));
        const wins = results.filter((x) => x.ok);
        const loses = results.filter((x) => !x.ok);
        assert.equal(wins.length, 1, JSON.stringify(results));
        assert.equal(loses.length, 5);
        for (const l of loses) assert.ok(['DUPLICATE_ACTIVE_KEY', 'DESTINATION_CLAIM_CONFLICT'].includes(l.code), JSON.stringify(l));
        const store = createFileTaskStore({ dataDir, now: () => NOW });
        const listed = await store.list({ sessionId: 's1' });
        assert.equal(listed.items.length, 1);
        assert.equal(listed.items[0].taskId, wins[0].result.taskId);
    });

    await t('X02 跨进程并发 CAS/claim：同 expectedVersion 恰一成功，其余 STALE_VERSION', async () => {
        const dataDir = join(root, 'x2'); mkdirSync(dataDir, { recursive: true });
        const store = createFileTaskStore({ dataDir, now: () => NOW });
        const created = await store.create(record(dataDir, 'cas-race'));
        const results = await Promise.all(Array.from({ length: 6 }, (_, i) => runChild({
            op: 'update', dataDir, now: NOW, taskId: created.taskId,
            patch: { state: 'inspecting', lease: { workerId: 'w-' + i, pid: 100 + i, host: 'h', leaseUntil: NOW + 5000, heartbeatAt: NOW } },
            opts: { expectedVersion: 0, expectedStates: ['queued'] },
        })));
        const wins = results.filter((x) => x.ok);
        assert.equal(wins.length, 1, JSON.stringify(results));
        for (const l of results.filter((x) => !x.ok)) assert.equal(l.code, 'STALE_VERSION', JSON.stringify(l));
        const final = await store.get(created.taskId);
        assert.equal(final.state, 'inspecting');
        assert.equal(final.version, 1);
        assert.match(final.lease.workerId, /^w-\d$/);
    });

    await t('X03 跨进程并发 recover：同一过期任务仅一个接管者，其余 skipped', async () => {
        const dataDir = join(root, 'x3'); mkdirSync(dataDir, { recursive: true });
        const store = createFileTaskStore({ dataDir, now: () => NOW });
        const created = await store.create(record(dataDir, 'recover-race'));
        await store.update(created.taskId, { state: 'inspecting', lease: { workerId: 'old-worker', pid: 1, host: 'h', leaseUntil: NOW + 1000, heartbeatAt: NOW } }, { expectedVersion: 0, expectedStates: ['queued'] });
        const results = await Promise.all(Array.from({ length: 4 }, () => runChild({ op: 'recover', dataDir, now: NOW + 2000, opts: { now: NOW + 2000 } })));
        const takers = results.filter((x) => x.ok && x.result.recoverable.includes('recover-race'));
        assert.equal(takers.length, 1, JSON.stringify(results));
        for (const r of results) assert.equal(r.ok, true, JSON.stringify(r));
        const final = await store.get('recover-race');
        assert.equal(final.state, 'recovering');
        assert.equal(final.version, 2);
        assert.equal(final.lease, null);
    });

    await t('X04 STORE_BUSY：live 进程持锁时子进程 fail-closed；死 PID 锁可回收', async () => {
        const dataDir = join(root, 'x4'); mkdirSync(dataDir, { recursive: true });
        mkdirSync(join(dataDir, 'locks'), { recursive: true });
        const lock = join(dataDir, 'locks', 'store.lock');
        writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), token: 'held' }));
        const busy = await runChild({ op: 'get', dataDir, now: NOW, taskId: 'nope', lockTimeoutMs: 150 });
        assert.equal(busy.ok, false);
        assert.equal(busy.code, 'STORE_BUSY');
        writeFileSync(lock, JSON.stringify({ pid: 999999999, host: hostname(), token: 'dead' }));
        const recovered = await runChild({ op: 'create', dataDir, now: NOW, record: record(dataDir, 'after-dead-lock') });
        assert.equal(recovered.ok, true, JSON.stringify(recovered));
        assert.equal(existsSync(lock), false);
    });
} finally {
    rmSync(root, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
