/**
 * Phase 0 TaskStore contract suite (C01-C14).
 * Reusable for any implementation via storeFactory({ now }). Phase 1's
 * production FileTaskStore MUST pass the same assertions unchanged, plus its
 * own persistence/cross-process/crash tests. MemoryTaskStore is only a fixture.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    TASK_STORE_METHODS, TASK_STATES, ALLOWED_TRANSITIONS,
    TERMINAL_TASK_STATES, NON_TERMINAL_TASK_STATES, assertTaskStoreShape
} from '../lib/task/task-store.js';
import { isErrorCode } from '../lib/policy/errors.js';

const NOW = 1800000000000;
const DAY = 86400000;
const STATE_PATHS = {
    queued: [],
    inspecting: ['inspecting'],
    probing: ['inspecting', 'probing'],
    running: ['inspecting', 'probing', 'running'],
    verifying: ['inspecting', 'probing', 'running', 'verifying'],
    completed: ['inspecting', 'probing', 'running', 'verifying', 'completed'],
    failed: ['failed'],
    canceled: ['canceled'],
    interrupted: ['inspecting', 'interrupted'],
    recovering: ['inspecting', 'interrupted', 'recovering']
};

function deepFreeze(obj) {
    if (obj === null || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
    Object.freeze(obj);
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
    return obj;
}

function makeIdGen(prefix) {
    let n = 0;
    return () => prefix + String(++n).padStart(3, '0');
}

async function expectReject(promise, codeOrCodes, label) {
    let err = null;
    try { await promise; } catch (e) { err = e; }
    assert.ok(err, (label || 'operation') + ': expected rejection');
    assert.ok(err instanceof Error, (label || 'operation') + ': rejection must be an Error instance');
    assert.equal(typeof err.message, 'string', (label || 'operation') + ': rejection must have an Error message');
    assert.equal(isErrorCode(err.code), true, (label || 'operation') + ': unregistered error code ' + String(err.code));
    const codes = Array.isArray(codeOrCodes) ? codeOrCodes : [codeOrCodes];
    assert.ok(codes.includes(err.code), (label || 'operation') + ': expected ' + codes.join('/') + ', got ' + err.code + ' (' + err.message + ')');
    return err;
}

export async function runTaskStoreContract({ storeFactory, tmpDir, hooks = {}, log = console.log } = {}) {
    if (typeof storeFactory !== 'function') throw new TypeError('runTaskStoreContract requires storeFactory({ now })');
    let ownedTmp = false;
    let workTmp = tmpDir;
    if (!workTmp) {
        workTmp = mkdtempSync(join(tmpdir(), 'dr-contract-'));
        ownedTmp = true;
    }
    mkdirSync(workTmp, { recursive: true });
    const sentinelDir = mkdtempSync(join(workTmp, 'user-sentinel-'));
    const sentinelPath = join(sentinelDir, 'user-final.bin');
    const sentinelBytes = Buffer.from('USER-FINAL-SENTINEL-DO-NOT-DELETE');
    writeFileSync(sentinelPath, sentinelBytes);

    let pass = 0;
    let fail = 0;
    const failures = [];
    async function test(name, fn) {
        try { await fn(); pass++; log('ok   ' + name); }
        catch (e) { fail++; failures.push({ name, error: e }); log('FAIL ' + name + '\n     ' + (e && e.stack ? e.stack : String(e)) + (e && e.code ? '\n     code=' + e.code + (e.details ? ' details=' + JSON.stringify(e.details) : '') : '')); }
    }
    async function fresh(start = NOW) {
        const clock = { now: start };
        const store = await storeFactory({ now: () => clock.now });
        assertTaskStoreShape(store);
        return { store, clock };
    }
    function hook(store, name) {
        if (typeof hooks[name] === 'function') return (...args) => hooks[name](store, ...args);
        if (typeof store[name] === 'function') return (...args) => store[name](...args);
        throw new Error('contract fault-injection hook is required: ' + name + ' (pass hooks or implement test-only helper)');
    }

    const gen = makeIdGen('t-');
    function makeRecord(overrides = {}) {
        const id = overrides.taskId !== undefined ? overrides.taskId : gen();
        const rec = {
            taskId: id,
            sessionId: 's1',
            state: 'queued',
            version: 0,
            idempotencyKey: 'idem-' + id,
            destinationClaim: '/work/' + id + '.bin',
            params: {
                urlCanonical: 'https://example.test/' + id,
                destCanonical: '/work/' + id + '.bin',
                special: null,
                checksum: null,
                mirrors: true,
                refreshBaseline: false,
                verify: 'on-demand',
                timeoutMs: 600000,
                onConflict: 'fail',
                onConflictSource: 'default',
                artifactType: 'file',
                policySnapshot: {}
            },
            request: { url: 'https://example.test/' + id, dest: '/work/' + id + '.bin' },
            artifact: {},
            verification: {},
            ...overrides
        };
        return rec;
    }
    async function seedState(store, targetState, overrides = {}) {
        const rec = await store.create(makeRecord(overrides));
        if (targetState === 'queued') return rec;
        const path = STATE_PATHS[targetState];
        assert.ok(path, 'unknown seed state ' + targetState);
        let current = rec;
        let prev = 'queued';
        for (const next of path) {
            current = await store.update(current.taskId, { state: next }, {
                expectedVersion: current.version,
                expectedStates: [prev]
            });
            prev = next;
        }
        return current;
    }
    function claimPatch(workerId, leaseUntil, nowMs = NOW) {
        return {
            state: 'inspecting',
            lease: { workerId, pid: 1000, host: 'host-a', leaseUntil, heartbeatAt: nowMs }
        };
    }
    async function claimQueued(store, rec, workerId = 'worker-1', leaseUntil = NOW + 5000) {
        return store.update(rec.taskId, claimPatch(workerId, leaseUntil, NOW), {
            expectedVersion: rec.version,
            expectedStates: ['queued']
        });
    }

    try {
        // ---------------- C01 ----------------
        await test('C01 接口形状与基本约束：七方法/Promise/副本/非法输入', async () => {
            assert.deepEqual([...TASK_STORE_METHODS], ['create', 'get', 'update', 'list', 'delete', 'recover', 'cleanup']);
            assert.equal(TASK_STATES.length, 10);
            assert.deepEqual([...NON_TERMINAL_TASK_STATES].sort(), ['inspecting', 'interrupted', 'probing', 'queued', 'recovering', 'running', 'verifying']);
            assert.deepEqual([...TERMINAL_TASK_STATES].sort(), ['canceled', 'completed', 'failed']);
            const { store } = await fresh();
            assertTaskStoreShape(store);
            for (const m of TASK_STORE_METHODS) assert.equal(typeof store[m], 'function', m);
            const p1 = store.get('does-not-exist');
            assert.equal(typeof p1?.then, 'function', 'get must return a Promise');
            assert.equal(await p1, null);
            const p2 = store.list({});
            assert.equal(typeof p2?.then, 'function', 'list must return a Promise');
            assert.deepEqual(await p2, { items: [] });
            await expectReject(store.get(''), 'INVALID_ARGUMENT', 'get empty id');
            assert.throws(() => assertTaskStoreShape(null));
            assert.throws(() => assertTaskStoreShape({ create() {} }));
            const rec = makeRecord({ artifact: { nested: { value: 1 } }, params: { ...makeRecord().params, tags: ['a'] } });
            const created = await store.create(rec);
            created.artifact.nested.value = 999;
            created.params.tags.push('mutated');
            const again = await store.get(created.taskId);
            assert.equal(again.artifact.nested.value, 1, 'returned record must be a deep copy');
            assert.deepEqual(again.params.tags, ['a']);
        });

        // ---------------- C02 ----------------
        await test('C02 create：正常创建、唯一 taskId、初始字段与副本', async () => {
            const { store, clock } = await fresh();
            const rec = makeRecord();
            const created = await store.create(rec);
            assert.equal(created.taskId, rec.taskId);
            assert.equal(created.state, 'queued');
            assert.equal(created.version, 0);
            assert.equal(created.createdAt, NOW);
            assert.equal(created.updatedAt, NOW);
            assert.equal(created.completedAt, null);
            assert.equal(created.lease, null);
            clock.now += 1000;
            const fetched = await store.get(rec.taskId);
            assert.deepEqual(fetched, created);
            rec.artifact.afterCreate = true;
            assert.equal((await store.get(rec.taskId)).artifact.afterCreate, undefined, 'mutating input after create must not write through');
            await expectReject(store.create(makeRecord({ taskId: rec.taskId })), 'DUPLICATE_TASK_ID', 'duplicate taskId');
            await expectReject(store.create({ ...makeRecord(), state: 'running' }), 'INVALID_ARGUMENT', 'non-queued initial state');
            await expectReject(store.create({ ...makeRecord(), version: 1 }), 'INVALID_ARGUMENT', 'non-zero initial version');
            await expectReject(store.create(null), 'INVALID_ARGUMENT', 'null record');
        });

        await test('C02 create：所有非终态（含 interrupted/recovering）占用幂等键与目标声明', async () => {
            for (const state of ['queued', 'inspecting', 'probing', 'running', 'verifying', 'interrupted', 'recovering']) {
                const { store } = await fresh();
                const existing = await seedState(store, state, { idempotencyKey: 'shared-key', destinationClaim: '/work/shared.bin' });
                assert.equal(existing.state, state);
                const sameKey = makeRecord({ idempotencyKey: 'shared-key', destinationClaim: '/work/other-' + state + '.bin' });
                await expectReject(store.create(sameKey), 'DUPLICATE_ACTIVE_KEY', state + ' key occupancy');
                const sameClaim = makeRecord({ idempotencyKey: 'other-key-' + state, destinationClaim: '/work/shared.bin' });
                await expectReject(store.create(sameClaim), 'DESTINATION_CLAIM_CONFLICT', state + ' claim occupancy');
                // Existing task still intact
                const after = await store.get(existing.taskId);
                assert.equal(after.state, state);
                assert.equal(after.idempotencyKey, 'shared-key');
                assert.equal(after.destinationClaim, '/work/shared.bin');
            }
        });

        await test('C02 create：终态释放占用（completed/failed/canceled 后允许同 key/claim 新任务）', async () => {
            for (const state of ['completed', 'failed', 'canceled']) {
                const { store } = await fresh();
                const old = await seedState(store, state, { idempotencyKey: 'released-key', destinationClaim: '/work/released.bin' });
                assert.equal(old.state, state);
                const next = makeRecord({ taskId: 'new-' + state, idempotencyKey: 'released-key', destinationClaim: '/work/released.bin' });
                const created = await store.create(next);
                assert.equal(created.taskId, 'new-' + state);
                assert.equal(created.state, 'queued');
                assert.equal(created.version, 0);
            }
        });

        await test('C02 create：并发同 key/claim 恰一成功，不同 key/claim 全部成功', async () => {
            const { store } = await fresh();
            const sameKeyAttempts = Array.from({ length: 8 }, (_, i) => store.create(makeRecord({
                taskId: 'same-key-' + i, idempotencyKey: 'race-key', destinationClaim: '/work/same-key-' + i + '.bin'
            })));
            const r1 = await Promise.allSettled(sameKeyAttempts);
            const ok1 = r1.filter((r) => r.status === 'fulfilled');
            const bad1 = r1.filter((r) => r.status === 'rejected');
            assert.equal(ok1.length, 1, 'exactly one same-key create must succeed');
            assert.equal(bad1.length, 7);
            for (const b of bad1) assert.equal(b.reason.code, 'DUPLICATE_ACTIVE_KEY');

            const sameClaimAttempts = Array.from({ length: 8 }, (_, i) => store.create(makeRecord({
                taskId: 'same-claim-' + i, idempotencyKey: 'claim-key-' + i, destinationClaim: '/work/claim-race.bin'
            })));
            const r2 = await Promise.allSettled(sameClaimAttempts);
            const ok2 = r2.filter((r) => r.status === 'fulfilled');
            const bad2 = r2.filter((r) => r.status === 'rejected');
            assert.equal(ok2.length, 1, 'exactly one same-claim create must succeed');
            for (const b of bad2) assert.equal(b.reason.code, 'DESTINATION_CLAIM_CONFLICT');

            const mixedAttempts = Array.from({ length: 6 }, (_, i) => store.create(makeRecord({
                taskId: 'mixed-' + i, idempotencyKey: 'mixed-key', destinationClaim: '/work/mixed.bin'
            })));
            const r3 = await Promise.allSettled(mixedAttempts);
            assert.equal(r3.filter((r) => r.status === 'fulfilled').length, 1);
            for (const b of r3.filter((r) => r.status === 'rejected')) {
                assert.ok(['DUPLICATE_ACTIVE_KEY', 'DESTINATION_CLAIM_CONFLICT'].includes(b.reason.code));
            }

            const distinct = Array.from({ length: 10 }, (_, i) => store.create(makeRecord({
                taskId: 'distinct-' + i, idempotencyKey: 'distinct-key-' + i, destinationClaim: '/work/distinct-' + i + '.bin'
            })));
            const r4 = await Promise.allSettled(distinct);
            assert.equal(r4.filter((r) => r.status === 'fulfilled').length, 10);
        });

        // ---------------- C03 ----------------
        await test('C03 get：会话隔离、不存在返回 null、深拷贝', async () => {
            const { store } = await fresh();
            const rec = makeRecord({ sessionId: 's1', artifact: { nested: { x: 1 } } });
            await store.create(rec);
            const fetched = await store.get(rec.taskId);
            assert.deepEqual(fetched, await store.get(rec.taskId, { sessionId: 's1' }));
            assert.equal(await store.get(rec.taskId, { sessionId: 's2' }), null, 'cross-session must look nonexistent');
            assert.equal(await store.get('missing'), null);
            fetched.artifact.nested.x = 42;
            const again = await store.get(rec.taskId);
            assert.equal(again.artifact.nested.x, 1, 'get returns deep copy');
            await expectReject(store.get(123), 'INVALID_ARGUMENT');
            await expectReject(store.get('x', { sessionId: 5 }), 'INVALID_ARGUMENT');
        });

        // ---------------- C04 ----------------
        await test('C04 update：CAS、字段保护、状态机与终态白名单', async () => {
            const { store, clock } = await fresh();
            const rec = await store.create(makeRecord());
            clock.now += 500;
            const u1 = await store.update(rec.taskId, { progress: { downloaded: 10 } }, { expectedVersion: 0 });
            assert.equal(u1.version, 1);
            assert.equal(u1.updatedAt, NOW + 500);
            assert.deepEqual(u1.progress, { downloaded: 10 });
            await expectReject(store.update(rec.taskId, { progress: { downloaded: 20 } }, { expectedVersion: 0 }), 'STALE_VERSION');
            await expectReject(store.update(rec.taskId, { taskId: 'x' }, { expectedVersion: 1 }), 'INVALID_ARGUMENT');
            await expectReject(store.update(rec.taskId, { sessionId: 'x' }, { expectedVersion: 1 }), 'INVALID_ARGUMENT');
            await expectReject(store.update(rec.taskId, { createdAt: 1 }, { expectedVersion: 1 }), 'INVALID_ARGUMENT');
            await expectReject(store.update(rec.taskId, { state: 'inspecting' }, { expectedVersion: 1, expectedStates: ['running'] }), 'STATE_CONFLICT');
            await expectReject(store.update(rec.taskId, { state: 'completed' }, { expectedVersion: 1 }), 'ILLEGAL_TRANSITION');
            await expectReject(store.update(rec.taskId, { state: 'running' }, { expectedVersion: 1 }), 'ILLEGAL_TRANSITION');
            await expectReject(store.update(rec.taskId, {}, { expectedVersion: 1, sessionId: 's2' }), 'TASK_NOT_FOUND');
            await expectReject(store.update('missing', {}, { expectedVersion: 0 }), 'TASK_NOT_FOUND');
            await expectReject(store.update(rec.taskId, { progress: {} }, {}), 'INVALID_ARGUMENT');
            await expectReject(store.update(rec.taskId, { progress: {} }, { expectedVersion: '1' }), 'INVALID_ARGUMENT');
            await expectReject(store.update(rec.taskId, { state: 'bogus' }, { expectedVersion: 1 }), 'INVALID_ARGUMENT');

            const { store: s2 } = await fresh();
            const done = await seedState(s2, 'completed');
            const whitelisted = await s2.update(done.taskId, { artifact: { presence: 'regular_file' }, verification: { status: 'verified' }, result: { ok: true } }, { expectedVersion: done.version });
            assert.equal(whitelisted.version, done.version + 1);
            assert.equal(whitelisted.state, 'completed');
            assert.deepEqual(whitelisted.result, { ok: true });
            await expectReject(s2.update(done.taskId, { state: 'running' }, { expectedVersion: whitelisted.version }), ['ILLEGAL_TRANSITION', 'INVALID_ARGUMENT']);
            await expectReject(s2.update(done.taskId, { params: {} }, { expectedVersion: whitelisted.version }), ['ILLEGAL_TRANSITION', 'INVALID_ARGUMENT']);
            await expectReject(s2.update(done.taskId, { lease: null }, { expectedVersion: whitelisted.version }), ['ILLEGAL_TRANSITION', 'INVALID_ARGUMENT']);
            await expectReject(s2.update(done.taskId, { progress: {} }, { expectedVersion: whitelisted.version }), ['ILLEGAL_TRANSITION', 'INVALID_ARGUMENT']);
            // failed/canceled terminal cannot transition either
            for (const st of ['failed', 'canceled']) {
                const term = await seedState(s2, st);
                await expectReject(s2.update(term.taskId, { state: 'queued' }, { expectedVersion: term.version }), 'ILLEGAL_TRANSITION');
            }
        });

        await test('C04 update：并发同 expectedVersion 恰一成功其余 STALE_VERSION', async () => {
            const { store } = await fresh();
            const rec = await store.create(makeRecord());
            const attempts = Array.from({ length: 8 }, (_, i) => store.update(rec.taskId, { progress: { winner: i } }, { expectedVersion: 0 }));
            const results = await Promise.allSettled(attempts);
            const wins = results.filter((r) => r.status === 'fulfilled');
            const loses = results.filter((r) => r.status === 'rejected');
            assert.equal(wins.length, 1);
            assert.equal(loses.length, 7);
            for (const l of loses) assert.equal(l.reason.code, 'STALE_VERSION');
            const final = await store.get(rec.taskId);
            assert.equal(final.version, 1);
            assert.equal(final.progress.winner, wins[0].value.progress.winner);
        });

        // ---------------- C05 ----------------
        await test('C05 原子 claim：并发领取恰一成功、lease 完整、后续他人被拒', async () => {
            const { store } = await fresh();
            const rec = await store.create(makeRecord());
            const w1 = store.update(rec.taskId, claimPatch('worker-1', NOW + 5000, NOW), { expectedVersion: 0, expectedStates: ['queued'] });
            const w2 = store.update(rec.taskId, claimPatch('worker-2', NOW + 5000, NOW), { expectedVersion: 0, expectedStates: ['queued'] });
            const results = await Promise.allSettled([w1, w2]);
            const wins = results.filter((r) => r.status === 'fulfilled');
            const loses = results.filter((r) => r.status === 'rejected');
            assert.equal(wins.length, 1, 'exactly one worker claims');
            assert.equal(loses.length, 1);
            assert.ok(['STALE_VERSION', 'STATE_CONFLICT'].includes(loses[0].reason.code));
            const winner = wins[0].value;
            assert.equal(winner.state, 'inspecting');
            assert.equal(winner.version, 1);
            assert.equal(winner.lease.workerId === 'worker-1' || winner.lease.workerId === 'worker-2', true);
            assert.equal(typeof winner.lease.pid, 'number');
            assert.equal(typeof winner.lease.host, 'string');
            assert.equal(winner.lease.leaseUntil, NOW + 5000);
            assert.equal(winner.lease.heartbeatAt, NOW);
            const owner = winner.lease.workerId;
            const other = owner === 'worker-1' ? 'worker-2' : 'worker-1';
            await expectReject(store.update(rec.taskId, { state: 'probing' }, { expectedVersion: 1, leaseOwner: other }), 'LEASE_OWNED_BY_OTHER');
            await expectReject(store.update(rec.taskId, { lease: { workerId: other, pid: 2, host: 'h2', leaseUntil: NOW + 9000, heartbeatAt: NOW } }, { expectedVersion: 1 }), 'LEASE_OWNED_BY_OTHER');
            // queued task cannot skip states
            const { store: s2 } = await fresh();
            const q = await s2.create(makeRecord());
            await expectReject(s2.update(q.taskId, { state: 'running' }, { expectedVersion: 0, expectedStates: ['queued'] }), 'ILLEGAL_TRANSITION');
        });

        // ---------------- C06 ----------------
        await test('C06 lease 与心跳：续租、owner 校验、过期拒绝、非法 lease', async () => {
            const { store, clock } = await fresh();
            const rec = await store.create(makeRecord());
            const claimed = await claimQueued(store, rec, 'worker-1', NOW + 5000);
            clock.now = NOW + 1000;
            const renewed = await store.update(rec.taskId, {
                lease: { workerId: 'worker-1', pid: 1000, host: 'host-a', leaseUntil: NOW + 15000, heartbeatAt: clock.now }
            }, { expectedVersion: claimed.version, expectedStates: ['inspecting'], leaseOwner: 'worker-1' });
            assert.equal(renewed.version, claimed.version + 1);
            assert.equal(renewed.lease.leaseUntil, NOW + 15000);
            assert.equal(renewed.lease.heartbeatAt, NOW + 1000);
            await expectReject(store.update(rec.taskId, {
                lease: { workerId: 'worker-2', pid: 2000, host: 'host-b', leaseUntil: NOW + 20000, heartbeatAt: clock.now }
            }, { expectedVersion: renewed.version, leaseOwner: 'worker-2' }), 'LEASE_OWNED_BY_OTHER');
            // Still valid after original 5000ms deadline, because it was renewed.
            clock.now = NOW + 10000;
            const stillValid = await store.update(rec.taskId, { progress: { ok: true } }, { expectedVersion: renewed.version, expectedStates: ['inspecting'], leaseOwner: 'worker-1' });
            assert.equal(stillValid.version, renewed.version + 1);
            // Expired after renewed leaseUntil
            clock.now = NOW + 16000;
            await expectReject(store.update(rec.taskId, { progress: { late: true } }, { expectedVersion: stillValid.version, expectedStates: ['inspecting'], leaseOwner: 'worker-1' }), 'LEASE_EXPIRED');
            // Invalid lease object
            const { store: s2 } = await fresh();
            const r2 = await s2.create(makeRecord());
            await expectReject(s2.update(r2.taskId, { state: 'inspecting', lease: { workerId: 'w1', pid: 1, leaseUntil: NOW + 1000, heartbeatAt: NOW } }, { expectedVersion: 0, expectedStates: ['queued'] }), 'INVALID_ARGUMENT');
            await expectReject(s2.update(r2.taskId, { lease: { workerId: 'w1', pid: 1, host: 'h', leaseUntil: NOW + 1000, heartbeatAt: NOW } }, { expectedVersion: 0, leaseOwner: 'w1' }), 'LEASE_OWNED_BY_OTHER');
        });

        // ---------------- C07 ----------------
        await test('C07 list：会话/状态/键/目标/租约过滤与分页', async () => {
            const { store, clock } = await fresh();
            const created = [];
            for (let i = 0; i < 5; i++) {
                const rec = makeRecord({ taskId: 'list-' + i, sessionId: i % 2 === 0 ? 's1' : 's2', idempotencyKey: 'lk-' + i, destinationClaim: '/work/list-' + i + '.bin' });
                created.push(await store.create(rec));
                clock.now += 10;
            }
            const s1 = await store.list({ sessionId: 's1' });
            assert.deepEqual(s1.items.map((x) => x.taskId), ['list-0', 'list-2', 'list-4']);
            assert.equal(s1.nextCursor, undefined);
            assert.deepEqual((await store.list({ sessionId: 's1', states: ['queued'] })).items.map((x) => x.taskId), ['list-0', 'list-2', 'list-4']);
            assert.deepEqual((await store.list({ sessionId: 's1', states: ['completed'] })).items, []);
            assert.deepEqual((await store.list({ sessionId: 's1', idempotencyKey: 'lk-2' })).items.map((x) => x.taskId), ['list-2']);
            assert.deepEqual((await store.list({ sessionId: 's1', destinationClaim: '/work/list-4.bin' })).items.map((x) => x.taskId), ['list-4']);
            // leaseExpiredBefore only matches non-terminal tasks with expired lease (strict <)
            const leased = await claimQueued(store, created[0], 'worker-a', NOW + 1000); // created[0] clock start NOW
            const activeNoLease = created[2];
            const terminal = await seedState(store, 'completed', { taskId: 'list-done', idempotencyKey: 'done-key', destinationClaim: '/work/list-done.bin' });
            const expired = await store.list({ sessionId: 's1', leaseExpiredBefore: NOW + 1001 });
            assert.ok(expired.items.some((x) => x.taskId === leased.taskId));
            assert.ok(!expired.items.some((x) => x.taskId === activeNoLease.taskId), 'no lease must not match leaseExpiredBefore');
            assert.ok(!expired.items.some((x) => x.taskId === terminal.taskId), 'terminal must not match');
            const notExpired = await store.list({ sessionId: 's1', leaseExpiredBefore: NOW + 1000 });
            assert.ok(!notExpired.items.some((x) => x.taskId === leased.taskId), 'leaseUntil < threshold is strict');

            // pagination: 5 s1 records sorted by createdAt
            const page1 = await store.list({ sessionId: 's1', limit: 2 });
            assert.deepEqual(page1.items.map((x) => x.taskId), ['list-0', 'list-2']);
            assert.equal(typeof page1.nextCursor, 'string');
            const page2 = await store.list({ sessionId: 's1', limit: 2, cursor: page1.nextCursor });
            assert.deepEqual(page2.items.map((x) => x.taskId), ['list-4', 'list-done']);
            assert.equal(page2.nextCursor, undefined);
            // same createdAt tie broken by taskId
            const { store: s3 } = await fresh();
            await s3.create(makeRecord({ taskId: 'tie-z' }));
            await s3.create(makeRecord({ taskId: 'tie-a' }));
            assert.deepEqual((await s3.list({ sessionId: 's1' })).items.map((x) => x.taskId), ['tie-a', 'tie-z']);
            // invalid queries
            await expectReject(store.list({ sessionId: 's1', limit: 0 }), 'INVALID_ARGUMENT');
            await expectReject(store.list({ sessionId: 's1', limit: 1001 }), 'INVALID_ARGUMENT');
            await expectReject(store.list({ sessionId: 's1', limit: 1.5 }), 'INVALID_ARGUMENT');
            await expectReject(store.list({ sessionId: 's1', cursor: 'not-a-cursor' }), 'INVALID_ARGUMENT');
            await expectReject(store.list({ sessionId: 's1', states: ['bogus'] }), 'INVALID_ARGUMENT');
            await expectReject(store.list({ sessionId: 123 }), 'INVALID_ARGUMENT');
            await expectReject(store.list('bad'), 'INVALID_ARGUMENT');
        });

        // ---------------- C08 ----------------
        await test('C08 delete：仅终态可删、版本/会话校验、不触碰用户文件', async () => {
            const { store } = await fresh();
            for (const st of ['completed', 'failed', 'canceled']) {
                const term = await seedState(store, st, { taskId: 'del-' + st, destinationClaim: sentinelPath });
                await expectReject(store.delete(term.taskId, { expectedVersion: term.version - 1 }), 'STALE_VERSION');
                await expectReject(store.delete(term.taskId, { sessionId: 's2' }), 'TASK_NOT_FOUND');
                await store.delete(term.taskId, { expectedVersion: term.version, sessionId: 's1' });
                assert.equal(await store.get(term.taskId), null);
                assert.ok((await store.list({ sessionId: 's1' })).items.every((x) => x.taskId !== term.taskId));
                assert.equal(existsSync(sentinelPath), true, 'delete must never delete user final files');
                assert.deepEqual(readFileSync(sentinelPath), sentinelBytes);
            }
            const active = await seedState(store, 'running', { taskId: 'del-running' });
            await expectReject(store.delete(active.taskId), 'TASK_NOT_TERMINAL');
            await expectReject(store.delete('never-existed'), 'TASK_NOT_FOUND');
            await expectReject(store.delete(''), 'INVALID_ARGUMENT');
            await expectReject(store.delete(123), 'INVALID_ARGUMENT');
            assert.equal(existsSync(sentinelPath), true);
        });

        // ---------------- C09 ----------------
        await test('C09 recover：空库/有效租约/过期接管/幂等/占用不释放/终态释放/损坏隔离', async () => {
            const { store: empty } = await fresh();
            const emptyResult = await empty.recover({ now: NOW });
            assert.deepEqual(emptyResult, { interrupted: [], recoverable: [], skipped: [], corrupt: [] });
            await expectReject(empty.recover({}), 'INVALID_ARGUMENT');
            await expectReject(empty.recover({ now: 'x' }), 'INVALID_ARGUMENT');

            // queued tasks are skipped by recover (waiting for scheduler re-enqueue; no partial work to recover)
            const { store: sQueued } = await fresh();
            const queuedTask = await sQueued.create(makeRecord({ taskId: 'queued-skip', idempotencyKey: 'queued-key', destinationClaim: '/work/queued.bin' }));
            const queuedRes = await sQueued.recover({ now: NOW + 100000 });
            assert.deepEqual(queuedRes.recoverable, []);
            assert.ok(queuedRes.skipped.includes(queuedTask.taskId));
            assert.equal((await sQueued.get(queuedTask.taskId)).state, 'queued');

            // valid lease -> skipped, unchanged owner/state/version
            const { store, clock } = await fresh();
            const rec = await store.create(makeRecord({ idempotencyKey: 'rec-key', destinationClaim: '/work/rec.bin' }));
            const claimed = await claimQueued(store, rec, 'worker-1', NOW + 5000);
            const skippedRes = await store.recover({ now: NOW + 1000 });
            assert.deepEqual(skippedRes.skipped, [rec.taskId]);
            assert.deepEqual(skippedRes.recoverable, []);
            const still = await store.get(rec.taskId);
            assert.equal(still.state, 'inspecting');
            assert.equal(still.version, claimed.version);
            assert.equal(still.lease.workerId, 'worker-1');

            // expired lease -> interrupted/recovering via recover; old owner cannot write
            const expiredRes = await store.recover({ now: NOW + 6000 });
            assert.deepEqual(expiredRes.recoverable, [rec.taskId]);
            assert.deepEqual(expiredRes.interrupted, [rec.taskId]);
            const recovering = await store.get(rec.taskId);
            assert.equal(recovering.state, 'recovering');
            assert.equal(recovering.lease, null);
            assert.ok(recovering.version > claimed.version);
            await expectReject(store.update(rec.taskId, { progress: { late: true } }, { expectedVersion: recovering.version, leaseOwner: 'worker-1' }), ['LEASE_EXPIRED', 'LEASE_OWNED_BY_OTHER']);

            // Occupancy stays held during recovering
            await expectReject(store.create(makeRecord({ taskId: 'bypass-1', idempotencyKey: 'rec-key', destinationClaim: '/work/bypass-1.bin' })), 'DUPLICATE_ACTIVE_KEY');
            await expectReject(store.create(makeRecord({ taskId: 'bypass-2', idempotencyKey: 'other-key', destinationClaim: '/work/rec.bin' })), 'DESTINATION_CLAIM_CONFLICT');
            // Second recover is idempotent: already recovering is skipped, not migrated again
            const second = await store.recover({ now: NOW + 7000 });
            assert.equal(second.recoverable.includes(rec.taskId), false);
            assert.ok(second.skipped.includes(rec.taskId));
            const stillRecovering = await store.get(rec.taskId);
            assert.equal(stillRecovering.state, 'recovering');
            assert.equal(stillRecovering.version, recovering.version);

            // Concurrent recover: exactly one migration for a leased task
            const { store: sConc } = await fresh();
            const rc = await sConc.create(makeRecord({ taskId: 'conc-rec', idempotencyKey: 'conc-key', destinationClaim: '/work/conc.bin' }));
            await claimQueued(sConc, rc, 'worker-c', NOW + 1000);
            const rA = await Promise.allSettled([sConc.recover({ now: NOW + 2000 }), sConc.recover({ now: NOW + 2000 })]);
            assert.equal(rA.every((r) => r.status === 'fulfilled'), true);
            const recCount = rA.filter((r) => r.value.recoverable.includes('conc-rec')).length;
            assert.equal(recCount, 1, 'concurrent recover must migrate exactly once');
            const skippedCount = rA.filter((r) => r.value.skipped.includes('conc-rec')).length;
            assert.equal(skippedCount, 1);

            // Recovery succeeds to running -> same taskId keeps occupancy
            const running = await store.update(rec.taskId, { state: 'running' }, { expectedVersion: recovering.version, expectedStates: ['recovering'] });
            assert.equal(running.state, 'running');
            await expectReject(store.create(makeRecord({ idempotencyKey: 'rec-key', destinationClaim: '/work/other-rec.bin' })), 'DUPLICATE_ACTIVE_KEY');
            await expectReject(store.create(makeRecord({ idempotencyKey: 'other-rec-key', destinationClaim: '/work/rec.bin' })), 'DESTINATION_CLAIM_CONFLICT');
            // Recovery failure -> failed terminal releases occupancy; new create allowed
            const failed = await store.update(rec.taskId, { state: 'failed' }, { expectedVersion: running.version, expectedStates: ['running'] });
            assert.equal(failed.state, 'failed');
            const replacement = await store.create(makeRecord({ taskId: 'replacement', idempotencyKey: 'rec-key', destinationClaim: '/work/rec.bin' }));
            assert.equal(replacement.state, 'queued');

            // interrupted state continues occupancy; recover moves it once
            const { store: sInt } = await fresh();
            const intr = await seedState(sInt, 'interrupted', { idempotencyKey: 'int-key', destinationClaim: '/work/int.bin' });
            assert.equal((await sInt.get(intr.taskId)).state, 'interrupted');
            await expectReject(sInt.create(makeRecord({ idempotencyKey: 'int-key', destinationClaim: '/work/int-other.bin' })), 'DUPLICATE_ACTIVE_KEY');
            await expectReject(sInt.create(makeRecord({ idempotencyKey: 'int-other-key', destinationClaim: '/work/int.bin' })), 'DESTINATION_CLAIM_CONFLICT');
            const intRec = await sInt.recover({ now: NOW + 10000 });
            assert.ok(intRec.recoverable.includes(intr.taskId));
            const afterInt = await sInt.get(intr.taskId);
            assert.equal(afterInt.state, 'recovering');
            await expectReject(sInt.create(makeRecord({ idempotencyKey: 'int-key', destinationClaim: '/work/int-other.bin' })), 'DUPLICATE_ACTIVE_KEY');
            // Recovery failure to canceled (another terminal state) releases occupancy
            const canceledAfterRecover = await sInt.update(intr.taskId, { state: 'canceled' }, { expectedVersion: afterInt.version, expectedStates: ['recovering'] });
            assert.equal(canceledAfterRecover.state, 'canceled');
            const canceledReplacement = await sInt.create(makeRecord({ taskId: 'int-canceled-replacement', idempotencyKey: 'int-key', destinationClaim: '/work/int.bin' }));
            assert.equal(canceledReplacement.state, 'queued');

            // executing state with a missing lease (inspecting, never claimed) is also recovered
            const { store: sNoLease } = await fresh();
            const noLease = await seedState(sNoLease, 'inspecting', { taskId: 'no-lease-inspecting', idempotencyKey: 'nl-key', destinationClaim: '/work/nl.bin' });
            assert.equal(noLease.lease, null);
            const noLeaseRes = await sNoLease.recover({ now: NOW + 1000 });
            assert.ok(noLeaseRes.interrupted.includes('no-lease-inspecting'));
            assert.ok(noLeaseRes.recoverable.includes('no-lease-inspecting'));
            const noLeaseAfter = await sNoLease.get('no-lease-inspecting');
            assert.equal(noLeaseAfter.state, 'recovering');
            assert.equal(noLeaseAfter.lease, null);
            await expectReject(sNoLease.create(makeRecord({ idempotencyKey: 'nl-key', destinationClaim: '/work/nl-other.bin' })), 'DUPLICATE_ACTIVE_KEY');

            // Terminal tasks untouched
            const { store: sTerm } = await fresh();
            const done = await seedState(sTerm, 'completed');
            await sTerm.recover({ now: NOW + 5000 });
            assert.equal((await sTerm.get(done.taskId)).state, 'completed');

            // Corrupt record isolation (fault-injection hook required; no skip)
            const { store: sCorrupt } = await fresh();
            const injectCorrupt = hook(sCorrupt, '__injectCorrupt');
            await injectCorrupt('corrupt-record-1');
            const corruptRes = await sCorrupt.recover({ now: NOW + 5000 });
            assert.deepEqual(corruptRes.corrupt, ['corrupt-record-1']);
            assert.equal((await sCorrupt.get('corrupt-record-1')), null);
            assert.deepEqual(corruptRes.recoverable, []);
        });

        // ---------------- C10 ----------------
        await test('C10 cleanup：保留期/活跃保护/暂存目录/哨兵/dryRun/幂等/部分失败', async () => {
            const { store, clock } = await fresh();
            const oldCompleted = await seedState(store, 'completed', { taskId: 'old-completed', idempotencyKey: 'clean-k1', destinationClaim: sentinelPath });
            const oldFailed = await seedState(store, 'failed', { taskId: 'old-failed', idempotencyKey: 'clean-k2', destinationClaim: '/work/old-failed.bin' });
            const oldCanceled = await seedState(store, 'canceled', { taskId: 'old-canceled', idempotencyKey: 'clean-k3', destinationClaim: '/work/old-canceled.bin' });
            const oldActive = await store.create(makeRecord({ taskId: 'old-active', idempotencyKey: 'clean-k4', destinationClaim: '/work/old-active.bin' }));
            const setTemp = hook(store, '__setTempDir');
            await setTemp('old-completed', '/staging/old-completed');
            await setTemp('old-active', '/staging/old-active');
            clock.now = NOW + 40 * DAY;
            const freshCompleted = await seedState(store, 'completed', { taskId: 'fresh-completed', idempotencyKey: 'clean-k5', destinationClaim: '/work/fresh-completed.bin' });
            await setTemp('fresh-completed', '/staging/fresh-completed');

            const dry = await store.cleanup({ now: NOW + 40 * DAY, retentionDays: 30, dryRun: true });
            assert.deepEqual([...dry.removedTasks].sort(), ['old-canceled', 'old-completed', 'old-failed']);
            assert.deepEqual(dry.skippedActive, ['old-active']);
            assert.ok(dry.removedTempDirs.includes('/staging/old-completed'));
            assert.equal(dry.removedTempDirs.includes('/staging/old-active'), false);
            assert.equal((await store.get('old-completed')).state, 'completed', 'dryRun must not mutate store');
            assert.equal((await store.get('fresh-completed')).state, 'completed');
            assert.equal(existsSync(sentinelPath), true);

            const actual = await store.cleanup({ now: NOW + 40 * DAY, retentionDays: 30 });
            assert.deepEqual([...actual.removedTasks].sort(), ['old-canceled', 'old-completed', 'old-failed']);
            assert.deepEqual(actual.skippedActive, ['old-active']);
            assert.ok(actual.removedTempDirs.includes('/staging/old-completed'));
            assert.deepEqual(actual.errors, []);
            assert.equal(await store.get('old-completed'), null);
            assert.equal(await store.get('old-failed'), null);
            assert.equal(await store.get('old-canceled'), null);
            assert.equal((await store.get('old-active')).state, 'queued');
            assert.equal((await store.get('fresh-completed')).state, 'completed');
            assert.equal(existsSync(sentinelPath), true, 'cleanup must never delete user final files');
            assert.deepEqual(readFileSync(sentinelPath), sentinelBytes);
            const again = await store.cleanup({ now: NOW + 40 * DAY, retentionDays: 30 });
            assert.deepEqual(again.removedTasks, []);
            assert.deepEqual(again.skippedActive, ['old-active']);
            assert.deepEqual(again.errors, []);

            // retentionMs and partial failure
            const { store: s2 } = await fresh();
            const old = await seedState(s2, 'completed', { taskId: 'ms-old', destinationClaim: sentinelPath });
            await (async () => {
                const failCleanup = hook(s2, '__failCleanup');
                await failCleanup('ms-old');
            })();
            const partial = await s2.cleanup({ now: NOW + 1000, retentionMs: 500 });
            assert.equal(partial.removedTasks.includes('ms-old'), false);
            assert.equal(partial.errors.length, 1);
            assert.equal(partial.errors[0].taskId, 'ms-old');
            assert.equal(typeof partial.errors[0].message, 'string');
            assert.equal((await s2.get('ms-old')).state, 'completed');
            assert.equal(existsSync(sentinelPath), true);
            await expectReject(s2.cleanup({}), 'INVALID_ARGUMENT');
            await expectReject(s2.cleanup({ now: NOW, retentionDays: 0 }), 'INVALID_ARGUMENT');
            await expectReject(s2.cleanup({ now: NOW, retentionMs: -1 }), 'INVALID_ARGUMENT');
        });

        // ---------------- C11 ----------------
        await test('C11 状态机遍历：完整允许/拒绝矩阵与终态不可逆', async () => {
            for (const from of TASK_STATES) {
                const allowed = ALLOWED_TRANSITIONS[from];
                for (const to of TASK_STATES) {
                    const { store } = await fresh();
                    const seeded = await seedState(store, from);
                    if (allowed.includes(to)) {
                        const updated = await store.update(seeded.taskId, { state: to }, { expectedVersion: seeded.version, expectedStates: [from] });
                        assert.equal(updated.state, to, from + ' -> ' + to + ' should be allowed');
                        assert.equal(updated.version, seeded.version + 1);
                    } else {
                        await expectReject(store.update(seeded.taskId, { state: to }, { expectedVersion: seeded.version, expectedStates: [from] }), 'ILLEGAL_TRANSITION', from + ' -> ' + to);
                        const unchanged = await store.get(seeded.taskId);
                        assert.equal(unchanged.state, from);
                        assert.equal(unchanged.version, seeded.version);
                    }
                }
            }
            // concurrent competing transitions from the same version: one winner
            const { store } = await fresh();
            const running = await seedState(store, 'running');
            const res = await Promise.allSettled([
                store.update(running.taskId, { state: 'verifying' }, { expectedVersion: running.version, expectedStates: ['running'] }),
                store.update(running.taskId, { state: 'failed' }, { expectedVersion: running.version, expectedStates: ['running'] })
            ]);
            assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
            const loser = res.find((r) => r.status === 'rejected');
            assert.equal(loser.reason.code, 'STALE_VERSION');
            const final = await store.get(running.taskId);
            assert.ok(['verifying', 'failed'].includes(final.state));
            assert.equal(final.version, running.version + 1);
        });

        // ---------------- C12 ----------------
        await test('C12 并发组合：create/claim/heartbeat/recover/cleanup/list/delete 不产生双 owner 或半记录', async () => {
            const { store } = await fresh();
            const attempts = Array.from({ length: 10 }, (_, i) => store.create(makeRecord({
                taskId: 'mix-' + i, idempotencyKey: 'mix-key', destinationClaim: '/work/mix.bin'
            })));
            const settled = await Promise.allSettled(attempts);
            assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1);
            for (const r of settled.filter((x) => x.status === 'rejected')) {
                assert.ok(['DUPLICATE_ACTIVE_KEY', 'DESTINATION_CLAIM_CONFLICT'].includes(r.reason.code));
            }

            // recover then two concurrent takeovers -> only one owner
            const { store: s2 } = await fresh();
            const rec = await s2.create(makeRecord({ taskId: 'owner-race', idempotencyKey: 'owner-key', destinationClaim: '/work/owner.bin' }));
            await claimQueued(s2, rec, 'worker-old', NOW + 1000);
            await s2.recover({ now: NOW + 2000 });
            const recovering = await s2.get('owner-race');
            assert.equal(recovering.state, 'recovering');
            const takeover = (workerId) => s2.update('owner-race', {
                state: 'running',
                lease: { workerId, pid: 10, host: 'h', leaseUntil: NOW + 30000, heartbeatAt: NOW + 2000 }
            }, { expectedVersion: recovering.version, expectedStates: ['recovering'] });
            const tRes = await Promise.allSettled([takeover('worker-A'), takeover('worker-B')]);
            assert.equal(tRes.filter((r) => r.status === 'fulfilled').length, 1);
            const tLost = tRes.find((r) => r.status === 'rejected');
            assert.equal(tLost.reason.code, 'STALE_VERSION');
            const owned = await s2.get('owner-race');
            assert.equal(owned.state, 'running');
            assert.equal(owned.lease.workerId === 'worker-A' || owned.lease.workerId === 'worker-B', true);
            await expectReject(s2.update('owner-race', { progress: { x: 1 } }, { expectedVersion: owned.version, leaseOwner: owned.lease.workerId === 'worker-A' ? 'worker-B' : 'worker-A' }), 'LEASE_OWNED_BY_OTHER');

            // concurrent cleanup/list/delete/read never return partial records
            const { store: s3, clock } = await fresh();
            const old = await seedState(s3, 'completed', { taskId: 'cc-old' });
            const keep = await seedState(s3, 'completed', { taskId: 'cc-keep' });
            clock.now = NOW + 40 * DAY;
            const active = await s3.create(makeRecord({ taskId: 'cc-active' }));
            const ops = await Promise.allSettled([
                s3.cleanup({ now: NOW + 40 * DAY, retentionDays: 30, dryRun: true }),
                s3.list({ sessionId: 's1' }),
                s3.get('cc-old'),
                s3.get('cc-active')
            ]);
            assert.equal(ops.every((r) => r.status === 'fulfilled'), true);
            const list = ops[1].value.items;
            for (const item of list) {
                assert.equal(typeof item.taskId, 'string');
                assert.equal(typeof item.state, 'string');
                assert.equal(typeof item.version, 'number');
                assert.ok(item.params && item.artifact && item.verification);
            }
            assert.equal((await s3.get('cc-active')).state, 'queued');
            // dryRun cleanup never deletes terminal records: cc-keep and cc-old must both remain readable
            const keepAfter = await s3.get('cc-keep');
            assert.equal(keepAfter.state, 'completed');
            assert.equal(keepAfter.taskId, 'cc-keep');
            assert.equal((await s3.get('cc-old')).state, 'completed');

            // Concurrent heartbeat + recover: either heartbeat extends the lease and recover skips,
            // or recover takes over and the old owner's heartbeat is rejected. Never two owners.
            const { store: sHB } = await fresh();
            const hbRec = await sHB.create(makeRecord({ taskId: 'hb-race', idempotencyKey: 'hb-key', destinationClaim: '/work/hb.bin' }));
            const hbClaimed = await claimQueued(sHB, hbRec, 'worker-1', NOW + 5000);
            const hbResults = await Promise.allSettled([
                sHB.update('hb-race', {
                    lease: { workerId: 'worker-1', pid: 1000, host: 'host-a', leaseUntil: NOW + 12000, heartbeatAt: NOW + 6000 }
                }, { expectedVersion: hbClaimed.version, expectedStates: ['inspecting'], leaseOwner: 'worker-1' }),
                sHB.recover({ now: NOW + 6000 })
            ]);
            const hbUpdate = hbResults[0];
            const hbRecover = hbResults[1];
            assert.equal(hbRecover.status, 'fulfilled');
            const hbAfter = await sHB.get('hb-race');
            if (hbRecover.value.recoverable.includes('hb-race')) {
                assert.equal(hbAfter.state, 'recovering');
                assert.equal(hbAfter.lease, null);
                assert.equal(hbUpdate.status, 'rejected');
                assert.ok(['STALE_VERSION', 'LEASE_OWNED_BY_OTHER', 'LEASE_EXPIRED'].includes(hbUpdate.reason.code));
            } else {
                assert.ok(hbRecover.value.skipped.includes('hb-race'));
                assert.equal(hbAfter.state, 'inspecting');
                assert.equal(hbAfter.lease.workerId, 'worker-1');
                assert.equal(hbAfter.lease.leaseUntil, NOW + 12000);
                assert.equal(hbUpdate.status, 'fulfilled');
            }

            // Concurrent delete + mutating cleanup + list/get: old task is removed exactly once,
            // delete either succeeds or sees TASK_NOT_FOUND, active task and full records are intact.
            const { store: s4, clock: clock4 } = await fresh();
            const raceOld = await seedState(s4, 'completed', { taskId: 'race-old', idempotencyKey: 'race-old-key', destinationClaim: '/work/race-old.bin' });
            await s4.create(makeRecord({ taskId: 'race-active', idempotencyKey: 'race-active-key', destinationClaim: '/work/race-active.bin' }));
            clock4.now = NOW + 40 * DAY;
            const raceOps = await Promise.allSettled([
                s4.cleanup({ now: NOW + 40 * DAY, retentionDays: 30 }),
                s4.delete('race-old', { expectedVersion: raceOld.version }),
                s4.list({ sessionId: 's1' }),
                s4.get('race-active')
            ]);
            assert.equal(raceOps[0].status, 'fulfilled');
            const raceCleanup = raceOps[0].value;
            const raceDelete = raceOps[1];
            const removedByCleanup = raceCleanup.removedTasks.includes('race-old');
            const removedByDelete = raceDelete.status === 'fulfilled';
            assert.equal(removedByCleanup !== removedByDelete, true, 'exactly one of cleanup/delete removes race-old');
            if (!removedByDelete) {
                assert.equal(raceDelete.status, 'rejected');
                assert.equal(raceDelete.reason.code, 'TASK_NOT_FOUND');
            }
            assert.equal(await s4.get('race-old'), null);
            assert.equal(raceOps[2].status, 'fulfilled');
            for (const item of raceOps[2].value.items) {
                assert.equal(typeof item.taskId, 'string');
                assert.equal(typeof item.state, 'string');
                assert.equal(typeof item.version, 'number');
                assert.ok(item.params && item.artifact && item.verification);
            }
            assert.equal(raceOps[3].status, 'fulfilled');
            assert.equal(raceOps[3].value.taskId, 'race-active');
            assert.equal((await s4.get('race-active')).taskId, 'race-active');
            const raceReplacement = await s4.create(makeRecord({ taskId: 'race-replacement', idempotencyKey: 'race-old-key', destinationClaim: '/work/race-old.bin' }));
            assert.equal(raceReplacement.taskId, 'race-replacement');
        });

        // ---------------- C13 ----------------
        await test('C13 错误码/参数校验/深度冻结输入不可变', async () => {
            const { store } = await fresh();
            const rec = deepFreeze(makeRecord({ taskId: 'frozen', artifact: { nested: [1, 2] } }));
            const created = await store.create(rec);
            assert.equal(created.taskId, 'frozen');
            assert.deepEqual(rec.artifact.nested, [1, 2]);
            const patch = deepFreeze({ progress: { pct: 50 } });
            const opts = deepFreeze({ expectedVersion: 0, expectedStates: ['queued'] });
            const updated = await store.update('frozen', patch, opts);
            assert.equal(updated.version, 1);
            assert.deepEqual(patch.progress, { pct: 50 });
            assert.deepEqual(opts.expectedStates, ['queued']);
            const query = deepFreeze({ sessionId: 's1', states: ['queued'], limit: 10 });
            const listed = await store.list(query);
            assert.equal(listed.items.length, 1);
            assert.deepEqual(query.states, ['queued']);
            await expectReject(store.create({}), 'INVALID_ARGUMENT');
            await expectReject(store.create({ ...makeRecord(), taskId: '' }), 'INVALID_ARGUMENT');
            await expectReject(store.get(''), 'INVALID_ARGUMENT');
            await expectReject(store.update('frozen', null, { expectedVersion: 1 }), 'INVALID_ARGUMENT');
            await expectReject(store.update('frozen', {}, { expectedVersion: 1, expectedStates: ['not-a-state'] }), 'INVALID_ARGUMENT');
            await expectReject(store.list({ sessionId: 's1', limit: '10' }), 'INVALID_ARGUMENT');
            await expectReject(store.delete('frozen', { expectedVersion: '0' }), 'INVALID_ARGUMENT');
            await expectReject(store.recover(), 'INVALID_ARGUMENT');
            await expectReject(store.cleanup(), 'INVALID_ARGUMENT');
            // frozen returned copies can also be read and mutated without affecting store
            const copy = await store.get('frozen');
            copy.artifact.nested.push(3);
            assert.deepEqual((await store.get('frozen')).artifact.nested, [1, 2]);
        });

        // ---------------- C14 ----------------
        await test('C14 契约套件可复用性：实现无关形状与注入时钟', async () => {
            const { store: base } = await fresh();
            // only the seven methods are required; extra helper methods are optional
            const minimal = Object.freeze({
                create: base.create, get: base.get, update: base.update, list: base.list,
                delete: base.delete, recover: base.recover, cleanup: base.cleanup
            });
            assertTaskStoreShape(minimal);
            assert.throws(() => assertTaskStoreShape({ ...minimal, cleanup: undefined }));
            const c = await base.create(makeRecord());
            assert.equal(c.createdAt, NOW, 'injected clock drives timestamps');
            assert.equal(typeof runTaskStoreContract, 'function');
        });

        log('NOTE MemoryTaskStore is a TEST-ONLY fixture: no persistence, cross-process locks, crash recovery, disk-full/permission or Windows filesystem semantics are proven here.');
    } finally {
        try { rmSync(sentinelDir, { recursive: true, force: true }); } catch { /* noop */ }
        if (ownedTmp) {
            try { rmSync(workTmp, { recursive: true, force: true }); } catch { /* noop */ }
        }
    }
    log('\n' + pass + ' passed, ' + fail + ' failed');
    return { pass, fail, failures };
}

const selfPath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
const isMain = invokedPath !== '' && invokedPath.toLowerCase() === resolve(selfPath).toLowerCase();
if (isMain) {
    const { createMemoryTaskStore } = await import('./fixtures/memory-task-store.mjs');
    const res = await runTaskStoreContract({
        storeFactory: ({ now }) => createMemoryTaskStore({ now })
    });
    process.exitCode = res.fail ? 1 : 0;
}