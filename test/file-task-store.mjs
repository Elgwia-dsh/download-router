/**
 * Phase 1 FileTaskStore：原样运行 Phase 0 C01–C14 契约（不改断言），
 * 并验证持久化、跨实例可见、孤儿临时文件/损坏隔离、锁争用与旧锁回收。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { createFileTaskStore } from '../lib/task/file-task-store.js';
import { runTaskStoreContract } from './task-store-contract.mjs';
import { destLockPath } from '../lib/dest-lock.js';

const roots = [];
function newDir(prefix = 'dr-file-store-') {
    const d = mkdtempSync(join(tmpdir(), prefix));
    roots.push(d);
    return d;
}
const NOW = 1800000000000;
const record = (overrides = {}) => ({
    taskId: 'ft-1', sessionId: 's1', state: 'queued', version: 0,
    idempotencyKey: 'idem-ft-1', destinationClaim: join(roots[0] || tmpdir(), 'final.bin'),
    params: { urlCanonical: 'https://example.test/file', destCanonical: '/work/file', special: null, checksum: null, mirrors: true, refreshBaseline: false, verify: 'on-demand', timeoutMs: 600000, onConflict: 'fail', onConflictSource: 'default', artifactType: 'file', policySnapshot: {} },
    request: { url: 'https://example.test/file' }, artifact: {}, verification: {}, ...overrides,
});

// 1) 原样跑 C01–C14：每个 fresh store 用独立 dataDir。
const contract = await runTaskStoreContract({
    storeFactory: ({ now }) => {
        const dataDir = newDir('dr-file-contract-');
        return createFileTaskStore({ dataDir, now, enableTestHooks: true, lockTimeoutMs: 5000 });
    },
});
assert.equal(contract.fail, 0, 'FileTaskStore must pass the unchanged Phase 0 contract');

let pass = 1; let fail = 0;
const t = async (name, fn) => {
    try { await fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); }
};

try {
    await t('F01 持久化：不同 store 实例共享 dataDir，更新立即可见', async () => {
        const dataDir = newDir();
        const a = createFileTaskStore({ dataDir, now: () => NOW });
        const b = createFileTaskStore({ dataDir, now: () => NOW + 1000 });
        const created = await a.create(record({ destinationClaim: join(dataDir, 'user-final.bin') }));
        const got = await b.get('ft-1');
        assert.equal(got.taskId, 'ft-1');
        assert.equal(got.version, 0);
        const updated = await b.update('ft-1', { progress: { downloaded: 10 } }, { expectedVersion: 0 });
        assert.equal(updated.version, 1);
        const seenByA = await a.get('ft-1');
        assert.deepEqual(seenByA.progress, { downloaded: 10 });
        assert.equal(seenByA.version, 1);
        // 新实例仍能看到同一任务（跨重启持久化）
        const c = createFileTaskStore({ dataDir, now: () => NOW + 2000 });
        assert.equal((await c.get('ft-1')).taskId, 'ft-1');
    });

    await t('F02 原子替换与孤儿临时文件：state.json 之外的半写文件被忽略', async () => {
        const dataDir = newDir();
        const store = createFileTaskStore({ dataDir, now: () => NOW });
        await store.create(record({ destinationClaim: join(dataDir, 'user-final.bin') }));
        writeFileSync(join(dataDir, 'tasks', 'ft-1', 'state.json.999.tmp'), '{broken');
        assert.equal((await store.get('ft-1')).taskId, 'ft-1');
        assert.equal((await store.list({})).items.length, 1);
        // 损坏目录与正常任务隔离
        mkdirSync(join(dataDir, 'tasks', 'broken-1'), { recursive: true });
        writeFileSync(join(dataDir, 'tasks', 'broken-1', 'state.json'), '{broken');
        const rec = await store.recover({ now: NOW });
        assert.deepEqual(rec.corrupt, ['broken-1']);
        assert.equal(await store.get('broken-1'), null);
        assert.equal((await store.get('ft-1')).taskId, 'ft-1');
    });

    await t('F03 活跃锁：live PID 持锁时 fail-closed 返回 STORE_BUSY', async () => {
        const dataDir = newDir();
        const store = createFileTaskStore({ dataDir, now: () => NOW, lockTimeoutMs: 120, lockRetryMs: 10 });
        mkdirSync(join(dataDir, 'locks'), { recursive: true });
        writeFileSync(join(dataDir, 'locks', 'store.lock'), JSON.stringify({ pid: process.pid, host: hostname(), token: 'test' }));
        await assert.rejects(store.get('ft-1'), (e) => e.code === 'STORE_BUSY');
        rmSync(join(dataDir, 'locks', 'store.lock'), { force: true });
        assert.equal(await store.get('ft-1'), null);
    });

    await t('F04 死 PID 遗留锁可回收，死锁不会永久阻塞', async () => {
        const dataDir = newDir();
        mkdirSync(join(dataDir, 'locks'), { recursive: true });
        writeFileSync(join(dataDir, 'locks', 'store.lock'), JSON.stringify({ pid: 999999999, host: hostname(), token: 'dead' }));
        const store = createFileTaskStore({ dataDir, now: () => NOW, lockTimeoutMs: 1000 });
        const rec = await store.create(record({ destinationClaim: join(dataDir, 'user-final.bin') }));
        assert.equal(rec.taskId, 'ft-1');
        assert.equal(existsSync(join(dataDir, 'locks', 'store.lock')), false);
    });

    await t('F05 cleanup 只删任务记录/暂存目录，不触碰用户最终文件', async () => {
        const dataDir = newDir();
        const finalFile = join(dataDir, 'user-final.bin');
        writeFileSync(finalFile, 'DO-NOT-DELETE');
        const store = createFileTaskStore({ dataDir, now: () => NOW });
        let cur = await store.create(record({ destinationClaim: finalFile }));
        for (const [next, prev] of [['inspecting', 'queued'], ['probing', 'inspecting'], ['running', 'probing'], ['verifying', 'running'], ['completed', 'verifying']]) {
            cur = await store.update(cur.taskId, { state: next }, { expectedVersion: cur.version, expectedStates: [prev] });
        }
        assert.equal(cur.state, 'completed');
        const out = await store.cleanup({ now: NOW + 40 * 86400000, retentionDays: 30 });
        assert.ok(out.removedTasks.includes('ft-1'));
        assert.equal(existsSync(finalFile), true);
        assert.equal(readFileSync(finalFile, 'utf8'), 'DO-NOT-DELETE');
        assert.equal(await store.get('ft-1'), null);
    });

    await t('F06 readOnly 状态查询：不创建目录/文件，get/list 可读，任何写方法拒绝且无副作用', async () => {
        const base = newDir();
        const dataDir = join(base, 'absent-data-dir');
        const ro = createFileTaskStore({ dataDir, now: () => NOW, readOnly: true });
        assert.equal(await ro.get('none'), null);
        assert.deepEqual(await ro.list({}), { items: [] });
        assert.equal(existsSync(dataDir), false, 'read-only store must not create dataDir/tasks/locks');
        await assert.rejects(ro.create(record({ destinationClaim: join(base, 'x.bin') })), (e) => e.code === 'STORE_IO_ERROR');
        await assert.rejects(ro.update('none', { progress: { bytes: 1 } }, { expectedVersion: 0 }), (e) => e.code === 'STORE_IO_ERROR');
        await assert.rejects(ro.delete('none'), (e) => e.code === 'STORE_IO_ERROR');
        await assert.rejects(ro.recover({ now: NOW }), (e) => e.code === 'STORE_IO_ERROR');
        await assert.rejects(ro.cleanup({ now: NOW }), (e) => e.code === 'STORE_IO_ERROR');
        assert.equal(existsSync(dataDir), false);
    });
} finally {
    for (const d of roots) { try { rmSync(d, { recursive: true, force: true }); } catch { /* noop */ } }
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
