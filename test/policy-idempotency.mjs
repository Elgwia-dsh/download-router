import assert from 'node:assert/strict';
import {
    canonicalizeUrl, canonicalizeDestLexical, buildIdempotencyKey,
    isActiveState, isTerminalState, isNonTerminalState,
    normalizeTaskParams, compareTaskParams, decideReuse,
    compareIdentity, evaluateIdentityStability, evaluateCompletedReuse
} from '../lib/policy/idempotency.js';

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

const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);
const NOW = 1800000000000;
const BASE_REQ = {
    sessionId: 's1',
    url: 'https://Example.com:443/Path/File%20Name.bin?sig=AbC%2f&a=1&a=2#frag',
    dest: '/w/out.bin',
    mirrors: true,
    verify: 'on-demand'
};
function normReq(overrides = {}, config = {}, platform = 'posix') {
    const req = { ...BASE_REQ, ...overrides };
    const n = normalizeTaskParams({ request: req, config, platform });
    assert.equal(n.ok, true, JSON.stringify(n.error));
    return { req, n };
}
function existingFrom(state, norm, extra = {}) {
    const p = norm;
    return {
        taskId: 'task-1',
        sessionId: p.key.sessionId,
        state,
        version: 1,
        createdAt: NOW - 10000,
        updatedAt: NOW - 10000,
        completedAt: null,
        idempotencyKey: p.key.idempotencyKey,
        destinationClaim: p.key.destCanonical,
        params: {
            urlCanonical: p.key.urlCanonical,
            destCanonical: p.key.destCanonical,
            special: p.content.special,
            checksum: p.content.checksum,
            mirrors: p.content.mirrors,
            verify: p.verify,
            refreshBaseline: p.refreshBaseline,
            timeoutMs: p.execution.timeoutMs,
            onConflict: p.execution.onConflict,
            onConflictSource: p.execution.onConflictSource
        },
        artifact: {},
        verification: {},
        ...extra
    };
}

t('T03 canonicalizeUrl: minimal normalization, query/order/signature preserved', () => {
    const raw = 'HTTPS://Example.COM:443/Path//A%2Fb?b=2&a=1&b=2&sig=AbC%2f&token=XyZ#frag';
    const r = canonicalizeUrl(raw);
    assert.equal(r.ok, true);
    assert.equal(r.value, 'https://example.com/Path//A%2Fb?b=2&a=1&b=2&sig=AbC%2f&token=XyZ');
    // query reorder is a different canonical URL
    const reordered = canonicalizeUrl('https://example.com/path?a=1&b=2');
    const original = canonicalizeUrl('https://example.com/path?b=2&a=1');
    assert.notEqual(reordered.value, original.value);
    // duplicate keys stay
    assert.match(canonicalizeUrl('https://x.test/p?a=1&a=2').value, /\?a=1&a=2$/);
    // path case/trailing slash preserved
    assert.notEqual(canonicalizeUrl('https://x.test/A').value, canonicalizeUrl('https://x.test/a').value);
    assert.notEqual(canonicalizeUrl('https://x.test/a').value, canonicalizeUrl('https://x.test/a/').value);
    // D1/audit fix: raw path dot segments and percent-encoding must be preserved, not resolved by WHATWG URL
    assert.equal(canonicalizeUrl('https://example.com/a/../b').value, 'https://example.com/a/../b');
    assert.equal(canonicalizeUrl('https://example.com/a/./b').value, 'https://example.com/a/./b');
    assert.equal(canonicalizeUrl('https://example.com/A%2fB?x=1%2f2&sig=AbC%2f#frag').value, 'https://example.com/A%2fB?x=1%2f2&sig=AbC%2f');
    assert.equal(canonicalizeUrl('https://example.com/a\\\\b').value, 'https://example.com/a\\\\b');
    // userinfo preserved, fragment removed, default port normalized, non-default kept
    assert.equal(canonicalizeUrl('http://User:Pass@EXAMPLE.com:80/A#x').value, 'http://User:Pass@example.com/A');
    assert.equal(canonicalizeUrl('http://example.com:8080/A').value, 'http://example.com:8080/A');
    expectCode(canonicalizeUrl('ftp://example.com/a'), 'INVALID_URL');
    expectCode(canonicalizeUrl('not a url'), 'INVALID_URL');
    expectCode(canonicalizeUrl(''), 'INVALID_URL');
    expectCode(canonicalizeUrl(null), 'INVALID_URL');
});

t('T03 canonicalizeDestLexical: Windows lexical rules', () => {
    assert.equal(canonicalizeDestLexical({ dest: 'C:/Work/Dir/../Out.BIN', platform: 'win32' }).value, 'c:\\work\\out.bin');
    assert.equal(canonicalizeDestLexical({ dest: '\\\\Server\\Share\\Dir\\..\\File.TXT', platform: 'win32' }).value, '\\\\server\\share\\file.txt');
    assert.equal(canonicalizeDestLexical({ dest: '\\\\?\\C:\\Work\\File.txt', platform: 'win32' }).value, 'c:\\work\\file.txt');
    assert.equal(canonicalizeDestLexical({ dest: '\\\\?\\UNC\\Server\\Share\\A.txt', platform: 'win32' }).value, '\\\\server\\share\\a.txt');
    assert.equal(canonicalizeDestLexical({ destDir: 'C:\\Downloads', url: 'https://x.test/a%20b.bin?x=1', platform: 'win32' }).value, 'c:\\downloads\\a b.bin');
    assert.equal(canonicalizeDestLexical({ dest: 'sub\\f.bin', destDir: 'C:\\Base', platform: 'win32' }).value, 'c:\\base\\sub\\f.bin');
    expectCode(canonicalizeDestLexical({ dest: 'relative\\f.bin', platform: 'win32' }), 'INVALID_ARGUMENT');
    expectCode(canonicalizeDestLexical({ dest: 'C:\\bad<name>.txt', platform: 'win32' }), 'INVALID_ARGUMENT');
    expectCode(canonicalizeDestLexical({ dest: 'C:\\bad\u0000name.txt', platform: 'win32' }), 'INVALID_ARGUMENT');
});

t('T03 canonicalizeDestLexical: POSIX lexical rules and filename derivation', () => {
    assert.equal(canonicalizeDestLexical({ dest: '/Work/./A/../B.TXT', platform: 'posix' }).value, '/Work/B.TXT');
    assert.equal(canonicalizeDestLexical({ destDir: '/srv/dl', url: 'https://x.test/report%202026.pdf', platform: 'posix' }).value, '/srv/dl/report 2026.pdf');
    assert.equal(canonicalizeDestLexical({ dest: 'sub/f.bin', destDir: '/home/u', platform: 'posix' }).value, '/home/u/sub/f.bin');
    assert.notEqual(canonicalizeDestLexical({ dest: '/A/File.txt', platform: 'posix' }).value, canonicalizeDestLexical({ dest: '/a/file.txt', platform: 'posix' }).value);
    expectCode(canonicalizeDestLexical({ dest: 'rel/f.bin', platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(canonicalizeDestLexical({ dest: '/a\u0000b', platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(canonicalizeDestLexical({ dest: '/a', platform: 'darwin' }), 'INVALID_ARGUMENT');
    expectCode(canonicalizeDestLexical({ destDir: '/a', url: 'not a url', platform: 'posix' }), 'INVALID_URL');
});

t('T03 buildIdempotencyKey: stable, distinct and validated', () => {
    const a = buildIdempotencyKey({ sessionId: 's1', urlCanonical: 'https://x/a', destCanonical: '/a' });
    const b = buildIdempotencyKey({ sessionId: 's1', urlCanonical: 'https://x/a', destCanonical: '/a' });
    assert.equal(a.ok, true);
    assert.equal(a.key, b.key);
    const diffSession = buildIdempotencyKey({ sessionId: 's2', urlCanonical: 'https://x/a', destCanonical: '/a' });
    const diffUrl = buildIdempotencyKey({ sessionId: 's1', urlCanonical: 'https://x/b', destCanonical: '/a' });
    const diffDest = buildIdempotencyKey({ sessionId: 's1', urlCanonical: 'https://x/a', destCanonical: '/b' });
    assert.notEqual(a.key, diffSession.key);
    assert.notEqual(a.key, diffUrl.key);
    assert.notEqual(a.key, diffDest.key);
    expectCode(buildIdempotencyKey({ sessionId: '', urlCanonical: 'u', destCanonical: 'd' }), 'INVALID_ARGUMENT');
    expectCode(buildIdempotencyKey({ sessionId: 's', urlCanonical: '', destCanonical: 'd' }), 'INVALID_ARGUMENT');
    expectCode(buildIdempotencyKey({ sessionId: 's', urlCanonical: 'u' }), 'INVALID_ARGUMENT');
});

t('T03 state classification: interrupted is non-terminal but not active', () => {
    for (const s of ['queued', 'inspecting', 'probing', 'running', 'verifying', 'recovering']) {
        assert.equal(isActiveState(s), true, s);
        assert.equal(isNonTerminalState(s), true, s);
        assert.equal(isTerminalState(s), false, s);
    }
    assert.equal(isActiveState('interrupted'), false);
    assert.equal(isNonTerminalState('interrupted'), true);
    assert.equal(isTerminalState('interrupted'), false);
    for (const s of ['completed', 'failed', 'canceled']) {
        assert.equal(isActiveState(s), false, s);
        assert.equal(isNonTerminalState(s), false, s);
        assert.equal(isTerminalState(s), true, s);
    }
    for (const s of ['bogus', '', null, undefined, 1]) {
        assert.equal(isActiveState(s), false);
        assert.equal(isTerminalState(s), false);
        assert.equal(isNonTerminalState(s), false);
    }
});

t('T03 normalizeTaskParams: defaults/config/fields', () => {
    const { n } = normReq({}, { timeoutMs: 1234, mirrors: false, download: { conflictPolicy: 'rename' } });
    assert.equal(n.key.sessionId, 's1');
    assert.equal(n.key.urlCanonical, 'https://example.com/Path/File%20Name.bin?sig=AbC%2f&a=1&a=2');
    assert.equal(n.key.destCanonical, '/w/out.bin');
    assert.equal(typeof n.key.idempotencyKey, 'string');
    assert.deepEqual(n.content, { special: null, checksum: null, mirrors: true });
    assert.equal(n.execution.timeoutMs, 1234);
    assert.equal(n.execution.onConflict, 'rename');
    assert.equal(n.execution.onConflictSource, 'config');
    assert.equal(n.verify, 'on-demand');
    assert.equal(n.refreshBaseline, false);

    // config mirrors default applied when request omits it
    const noMirrors = normalizeTaskParams({ request: { sessionId: 's', url: 'https://x/a', dest: '/a' }, config: { mirrors: false }, platform: 'posix' });
    assert.equal(noMirrors.content.mirrors, false);
    // config.destDir is the fallback destination directory when request omits dest/destDir
    const cfgDest = normalizeTaskParams({ request: { sessionId: 's', url: 'https://x.test/report%202026.pdf' }, config: { destDir: '/srv/config-downloads' }, platform: 'posix' });
    assert.equal(cfgDest.ok, true);
    assert.equal(cfgDest.key.destCanonical, '/srv/config-downloads/report 2026.pdf');

    // explicit onConflict wins over config; source records origin
    const explicit = normReq({ onConflict: 'fail' }, { download: { conflictPolicy: 'rename' } });
    assert.equal(explicit.n.execution.onConflict, 'fail');
    assert.equal(explicit.n.execution.onConflictSource, 'explicit');
    const alias = normReq({ overwrite: true }, { download: { conflictPolicy: 'fail' } });
    assert.equal(alias.n.execution.onConflict, 'overwrite');
    assert.equal(alias.n.execution.onConflictSource, 'explicit-alias');
    assert.equal(normReq({ overwrite: false }, { download: { conflictPolicy: 'rename' } }).n.execution.onConflictSource, 'explicit-alias');
    expectCode(normalizeTaskParams({ request: { ...BASE_REQ, onConflict: 'fail', overwrite: true }, platform: 'posix' }), 'CONFLICTING_PARAMS');
});

t('T03 normalizeTaskParams: checksum/verify/special/refresh/controls', () => {
    const full = normReq({ checksum: { algo: 'SHA256', value: SHA.toUpperCase() }, verify: 'always', special: 'git', refreshBaseline: true, executionMode: 'sync', waitBudgetMs: 5, force: true, reverify: true }, {}, 'posix');
    assert.deepEqual(full.n.content.checksum, { algo: 'sha256', value: SHA, weakAlgo: false });
    assert.equal(full.n.content.special, 'git');
    assert.equal(full.n.verify, 'always');
    assert.equal(full.n.refreshBaseline, true);
    assert.equal('force' in full.n, false);
    assert.equal('reverify' in full.n, false);
    assert.equal('executionMode' in full.n, false);
    assert.equal('waitBudgetMs' in full.n.execution, false);
    // control fields do not change the fingerprint
    const base = normReq({}, {}, 'posix').n;
    const control = normReq({ executionMode: 'background', waitBudgetMs: 0, force: true, reverify: true }, {}, 'posix').n;
    assert.deepEqual(control, base);
    expectCode(normalizeTaskParams({ request: { ...BASE_REQ, special: 'ftp' }, platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(normalizeTaskParams({ request: { ...BASE_REQ, mirrors: 'yes' }, platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(normalizeTaskParams({ request: { ...BASE_REQ, timeoutMs: 0 }, platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(normalizeTaskParams({ request: { ...BASE_REQ, checksum: 'xyz' }, platform: 'posix' }), 'INVALID_CHECKSUM');
    expectCode(normalizeTaskParams({ request: { ...BASE_REQ, verify: 'none' }, platform: 'posix' }), 'INVALID_ARGUMENT');
});

t('T03 compareTaskParams: active vs completed scopes', () => {
    const base = normReq({}, {}, 'posix').n;
    assert.equal(compareTaskParams({ existing: base, incoming: base, scope: 'active' }).compatible, true);
    const diffTimeout = normReq({ timeoutMs: 90000 }, {}, 'posix').n;
    const activeTimeout = compareTaskParams({ existing: base, incoming: diffTimeout, scope: 'active' });
    assert.equal(activeTimeout.compatible, false);
    assert.ok(activeTimeout.differing.includes('execution.timeoutMs'));
    const completedTimeout = compareTaskParams({ existing: base, incoming: diffTimeout, scope: 'completed' });
    assert.equal(completedTimeout.compatible, true);

    const diffConflict = normReq({ onConflict: 'rename' }, {}, 'posix').n;
    assert.ok(compareTaskParams({ existing: base, incoming: diffConflict, scope: 'active' }).differing.includes('execution.onConflict'));
    assert.equal(compareTaskParams({ existing: base, incoming: diffConflict, scope: 'completed' }).compatible, true);

    for (const [field, overrides, name] of [
        ['checksum', { checksum: SHA }, 'content.checksum'],
        ['mirrors', { mirrors: false }, 'content.mirrors'],
        ['verify', { verify: 'always' }, 'verify'],
        ['refreshBaseline', { refreshBaseline: true }, 'refreshBaseline'],
        ['special', { special: 'git' }, 'content.special']
    ]) {
        const diff = normReq(overrides, {}, 'posix').n;
        const r = compareTaskParams({ existing: base, incoming: diff, scope: 'completed' });
        assert.equal(r.compatible, false, field);
        assert.ok(r.differing.includes(name), field + ': ' + JSON.stringify(r.differing));
    }
    // hex case normalized equivalence
    const upper = normReq({ checksum: SHA.toUpperCase() }, {}, 'posix').n;
    const lower = normReq({ checksum: SHA }, {}, 'posix').n;
    assert.equal(compareTaskParams({ existing: upper, incoming: lower, scope: 'active' }).compatible, true);
    expectCode(compareTaskParams({ existing: base, incoming: base, scope: 'wat' }), 'INVALID_ARGUMENT');
    expectCode(compareTaskParams({ existing: null, incoming: base, scope: 'active' }), 'INVALID_ARGUMENT');
});

t('T03 decideReuse: active execution states reuse/conflict/force/reverify', () => {
    const base = normReq({}, {}, 'posix').n;
    for (const state of ['queued', 'inspecting', 'probing', 'running', 'verifying']) {
        const ex = existingFrom(state, base);
        const ok = decideReuse({ existing: ex, incoming: BASE_REQ, now: NOW, platform: 'posix' });
        assert.equal(ok.action, 'reuse_active', state);
        assert.equal(ok.taskId, 'task-1');
        const conflict = decideReuse({ existing: ex, incoming: { ...BASE_REQ, timeoutMs: 99999 }, now: NOW, platform: 'posix' });
        assert.equal(conflict.action, 'param_conflict', state);
        assert.equal(conflict.errorCode, 'TASK_PARAMETER_CONFLICT');
        assert.ok(conflict.differing.includes('execution.timeoutMs'));
        const force = decideReuse({ existing: ex, incoming: { ...BASE_REQ, force: true }, now: NOW, platform: 'posix' });
        assert.equal(force.action, 'reject', state);
        assert.equal(force.errorCode, 'TASK_ALREADY_ACTIVE');
        const reverify = decideReuse({ existing: ex, incoming: { ...BASE_REQ, reverify: true }, now: NOW, platform: 'posix' });
        assert.equal(reverify.action, 'reject', state);
        assert.equal(reverify.errorCode, 'TASK_ALREADY_ACTIVE');
    }
    assert.equal(decideReuse({ existing: null, incoming: BASE_REQ, now: NOW, platform: 'posix' }).action, 'create_new');
});

t('T03 decideReuse: recovering and interrupted never create_new', () => {
    const base = normReq({}, {}, 'posix').n;
    const recovering = existingFrom('recovering', base);
    const r1 = decideReuse({ existing: recovering, incoming: BASE_REQ, now: NOW, platform: 'posix' });
    assert.deepEqual([r1.action, r1.reason, r1.taskId], ['await_recovery', 'task_recovering', 'task-1']);
    const r2 = decideReuse({ existing: recovering, incoming: { ...BASE_REQ, checksum: SHA }, now: NOW, platform: 'posix' });
    assert.equal(r2.action, 'param_conflict');
    assert.equal(r2.errorCode, 'TASK_PARAMETER_CONFLICT');
    const r3 = decideReuse({ existing: recovering, incoming: { ...BASE_REQ, force: true }, now: NOW, platform: 'posix' });
    assert.equal(r3.action, 'reject');
    assert.equal(r3.errorCode, 'TASK_ALREADY_ACTIVE');
    const r4 = decideReuse({ existing: recovering, incoming: { ...BASE_REQ, reverify: true }, now: NOW, platform: 'posix' });
    assert.equal(r4.action, 'reject');

    const interrupted = existingFrom('interrupted', base);
    const i1 = decideReuse({ existing: interrupted, incoming: BASE_REQ, now: NOW, platform: 'posix' });
    assert.deepEqual([i1.action, i1.reason, i1.taskId], ['await_recovery', 'task_interrupted', 'task-1']);
    const i2 = decideReuse({ existing: interrupted, incoming: { ...BASE_REQ, mirrors: false }, now: NOW, platform: 'posix' });
    assert.equal(i2.action, 'param_conflict');
    assert.equal(i2.errorCode, 'TASK_PARAMETER_CONFLICT');
    const i3 = decideReuse({ existing: interrupted, incoming: { ...BASE_REQ, force: true }, now: NOW, platform: 'posix' });
    assert.equal(i3.action, 'reject');
    assert.equal(i3.errorCode, 'TASK_RECOVERY_PENDING');
    assert.equal(i3.reason, 'task_recovery_pending');
    const i4 = decideReuse({ existing: interrupted, incoming: { ...BASE_REQ, reverify: true }, now: NOW, platform: 'posix' });
    assert.equal(i4.action, 'reject');
    assert.equal(i4.errorCode, 'TASK_RECOVERY_PENDING');
});

t('T03 decideReuse: completed reuse, force, refreshBaseline, incompatibility, TTL', () => {
    const base = normReq({}, {}, 'posix').n;
    const completed = existingFrom('completed', base, { completedAt: NOW - 86400000 });
    const reuse = decideReuse({ existing: completed, incoming: BASE_REQ, now: NOW, platform: 'posix' });
    assert.equal(reuse.action, 'reuse_completed');
    assert.equal(reuse.taskId, 'task-1');

    assert.equal(decideReuse({ existing: completed, incoming: { ...BASE_REQ, force: true }, now: NOW, platform: 'posix' }).reason, 'force');
    assert.equal(decideReuse({ existing: completed, incoming: { ...BASE_REQ, refreshBaseline: true }, now: NOW, platform: 'posix' }).reason, 'refresh_baseline');
    // completed comparison ignores execution fields
    const otherExec = decideReuse({ existing: completed, incoming: { ...BASE_REQ, timeoutMs: 90000, onConflict: 'rename' }, now: NOW, platform: 'posix' });
    assert.equal(otherExec.action, 'reuse_completed');
    // content difference means no reuse
    const diffContent = decideReuse({ existing: completed, incoming: { ...BASE_REQ, mirrors: false }, now: NOW, platform: 'posix' });
    assert.equal(diffContent.action, 'create_new');
    assert.equal(diffContent.reason, 'parameters_incompatible');

    const expired = decideReuse({ existing: existingFrom('completed', base, { completedAt: NOW - 31 * 86400000 }), incoming: BASE_REQ, now: NOW, platform: 'posix' });
    assert.equal(expired.action, 'create_new');
    assert.equal(expired.reason, 'reuse_expired');
    const disabled = decideReuse({ existing: completed, incoming: BASE_REQ, now: NOW, platform: 'posix', config: { idempotency: { reuseCompleted: false } } });
    assert.equal(disabled.reason, 'reuse_disabled');
    const zeroTtl = decideReuse({ existing: completed, incoming: BASE_REQ, now: NOW, platform: 'posix', config: { idempotency: { completedTtlDays: 0 } } });
    assert.equal(zeroTtl.reason, 'reuse_disabled');
    const noCompletedAt = decideReuse({ existing: existingFrom('completed', base), incoming: BASE_REQ, now: NOW, platform: 'posix' });
    assert.equal(noCompletedAt.reason, 'completed_at_unavailable');
    const customTtlOk = decideReuse({ existing: completed, incoming: BASE_REQ, now: NOW, platform: 'posix', config: { idempotency: { completedTtlDays: 2 } } });
    assert.equal(customTtlOk.action, 'reuse_completed');
    const customTtlExpired = decideReuse({ existing: completed, incoming: BASE_REQ, now: NOW, platform: 'posix', config: { idempotency: { completedTtlDays: 0.5 } } });
    assert.equal(customTtlExpired.reason, 'reuse_expired');
});

t('T03 decideReuse: reverify is never turned into create_new by TTL or control conflicts', () => {
    const base = normReq({}, {}, 'posix').n;
    const oldCompleted = existingFrom('completed', base, { completedAt: NOW - 31 * 86400000 });
    // D1: TTL expired / reuse disabled / missing completedAt never create a new download for reverify.
    for (const [task, config] of [
        [oldCompleted, {}],
        [existingFrom('completed', base, { completedAt: NOW - 1000 }), { idempotency: { reuseCompleted: false } }],
        [existingFrom('completed', base, { completedAt: NOW - 1000 }), { idempotency: { completedTtlDays: 0 } }],
        [existingFrom('completed', base), {}]
    ]) {
        const r = decideReuse({ existing: task, incoming: { ...BASE_REQ, reverify: true }, now: NOW, platform: 'posix', config });
        assert.equal(r.action, 'reuse_completed');
        assert.equal(r.reason, 'reverify_candidate');
        assert.equal(r.taskId, 'task-1');
    }
    // reverify + force / refreshBaseline are conflicting controls, rejected rather than create_new
    const forceRev = decideReuse({ existing: oldCompleted, incoming: { ...BASE_REQ, reverify: true, force: true }, now: NOW, platform: 'posix' });
    assert.equal(forceRev.action, 'reject');
    assert.equal(forceRev.reason, 'conflicting_force_reverify');
    assert.equal(forceRev.errorCode, 'CONFLICTING_PARAMS');
    const refreshRev = decideReuse({ existing: oldCompleted, incoming: { ...BASE_REQ, reverify: true, refreshBaseline: true }, now: NOW, platform: 'posix' });
    assert.equal(refreshRev.action, 'reject');
    assert.equal(refreshRev.reason, 'refresh_baseline_not_applicable_for_reverify');
    assert.equal(refreshRev.errorCode, 'CONFLICTING_PARAMS');
    // reverify with incompatible content params is a parameter conflict, never create_new
    const paramRev = decideReuse({ existing: oldCompleted, incoming: { ...BASE_REQ, reverify: true, mirrors: false }, now: NOW, platform: 'posix' });
    assert.equal(paramRev.action, 'param_conflict');
    assert.equal(paramRev.errorCode, 'TASK_PARAMETER_CONFLICT');
    assert.ok(paramRev.differing.includes('content.mirrors'));
});

t('T03 decideReuse: terminal failed/canceled create_new; invalid inputs', () => {
    const base = normReq({}, {}, 'posix').n;
    for (const s of ['failed', 'canceled']) {
        const r = decideReuse({ existing: existingFrom(s, base), incoming: BASE_REQ, now: NOW, platform: 'posix' });
        assert.equal(r.action, 'create_new');
    }
    expectCode(decideReuse({ existing: existingFrom('bogus', base), incoming: BASE_REQ, now: NOW, platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(decideReuse({ existing: null, incoming: BASE_REQ, now: 'now', platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(decideReuse({ existing: null, incoming: { ...BASE_REQ, url: 'bad' }, now: NOW, platform: 'posix' }), 'INVALID_URL');
});

t('T03 compareIdentity: three reliable fields + optional changeTime', () => {
    const identity = { presence: 'regular_file', size: 100, mtimeMs: 1234, fileId: '1:2', reliable: true, fileIdAvailable: true, source: 'posix:dev+ino' };
    const same = compareIdentity({ expected: identity, actual: { ...identity } });
    assert.deepEqual(same, { ok: true, match: true, reasons: [] });
    const withCtime = compareIdentity({
        expected: { ...identity, changeTimeAvailable: true, changeTimeMs: 500 },
        actual: { ...identity, changeTimeAvailable: true, changeTimeMs: 501 }
    });
    assert.equal(withCtime.match, false);
    assert.ok(withCtime.reasons.includes('change_time_mismatch'));
    const ctimeUnavailable = compareIdentity({
        expected: { ...identity, changeTimeAvailable: true, changeTimeMs: 500 },
        actual: { ...identity, changeTimeAvailable: false }
    });
    assert.equal(ctimeUnavailable.match, true);

    assert.equal(compareIdentity({ expected: { ...identity, size: 101 }, actual: identity }).match, false);
    assert.ok(compareIdentity({ expected: { ...identity, size: 101 }, actual: identity }).reasons.includes('size_mismatch'));
    assert.ok(compareIdentity({ expected: { ...identity, mtimeMs: 1235 }, actual: identity }).reasons.includes('mtime_mismatch'));
    assert.ok(compareIdentity({ expected: { ...identity, fileId: '9:9' }, actual: identity }).reasons.includes('file_id_mismatch'));
    const unreliable = compareIdentity({ expected: { ...identity, reliable: false }, actual: identity });
    assert.equal(unreliable.match, false);
    assert.ok(unreliable.reasons.includes('identity_unavailable'));
    const noId = compareIdentity({ expected: { ...identity, fileIdAvailable: false }, actual: identity });
    assert.equal(noId.match, false);
    assert.ok(noId.reasons.includes('file_id_unavailable'));
    const notRegular = compareIdentity({ expected: { ...identity, presence: 'symlink' }, actual: identity });
    assert.equal(notRegular.match, false);
    assert.ok(notRegular.reasons.includes('not_regular'));
    assert.equal(compareIdentity({ expected: null, actual: identity }).match, false);
});

t('T03 evaluateIdentityStability: reverify fail-closed rules', () => {
    const snap = {
        presence: 'regular_file', size: 100, mtimeMs: 1234, fileId: '1:2',
        reliable: true, fileIdAvailable: true, changeTimeAvailable: true,
        changeTimeMs: 777, handleMatchesPath: true, checkedAt: 't1'
    };
    const good = evaluateIdentityStability({ before: snap, after: { ...snap, checkedAt: 't2' } });
    assert.deepEqual(good, { ok: true, stable: true, reasons: [] });

    for (const [field, value, reason] of [
        ['size', 101, 'size_mismatch'],
        ['mtimeMs', 9999, 'mtime_mismatch'],
        ['fileId', '9:9', 'file_id_mismatch'],
        ['changeTimeMs', 778, 'change_time_mismatch']
    ]) {
        const r = evaluateIdentityStability({ before: snap, after: { ...snap, [field]: value } });
        assert.equal(r.stable, false, field);
        assert.ok(r.reasons.includes(reason), field);
        assert.ok(r.reasons.includes('changed_during_verification'), field);
    }
    for (const [field, value, reason] of [
        ['changeTimeAvailable', false, 'change_time_unavailable'],
        ['fileIdAvailable', false, 'file_id_unavailable'],
        ['handleMatchesPath', false, 'path_handle_mismatch'],
        ['presence', 'symlink', 'not_regular'],
        ['reliable', false, 'identity_unavailable'],
        ['changeTimeMs', undefined, 'change_time_unavailable'],
        ['fileId', null, 'file_id_unavailable']
    ]) {
        const r = evaluateIdentityStability({ before: snap, after: { ...snap, [field]: value } });
        assert.equal(r.stable, false, field);
        assert.ok(r.reasons.includes(reason), field + ': ' + JSON.stringify(r.reasons));
    }
    const missing = evaluateIdentityStability({ before: snap, after: null });
    assert.equal(missing.stable, false);
    assert.ok(missing.reasons.includes('identity_unavailable'));
});

t('T03 evaluateCompletedReuse: fast reuse and blocking requirements', () => {
    const norm = normReq({ checksum: SHA }, {}, 'posix').n;
    const identity = {
        presence: 'regular_file', size: 200, mtimeMs: 5555, fileId: '1:2',
        reliable: true, fileIdAvailable: true, changeTimeAvailable: true,
        changeTimeMs: 777, handleMatchesPath: true, checkedAt: 't1'
    };
    const verification = {
        status: 'verified', algo: 'sha256', expected: SHA, actual: SHA,
        expectedSource: 'request', trustLevel: 'request', weakAlgo: false, verifiedAt: 't0'
    };
    const task = existingFrom('completed', norm, {
        completedAt: NOW - 1000,
        artifact: { identity, identityCheck: 'match', presence: 'regular_file' },
        verification
    });
    const baseIncoming = { ...norm };
    const ok = evaluateCompletedReuse({ task, incoming: baseIncoming, fileIdentity: identity, verification, now: NOW, config: {} });
    assert.equal(ok.ok, true);
    assert.equal(ok.eligible, true);
    assert.equal(ok.reason, 'eligible');
    assert.equal(ok.identityCheck, 'match');
    assert.equal(ok.verificationOk, true);
    assert.equal(ok.ttlOk, true);
    assert.equal(ok.requiresReverify, false);
    assert.deepEqual(ok.artifact, { presence: 'regular_file', identityCheck: 'match', checkedAt: 't1' });

    const reverify = evaluateCompletedReuse({ task, incoming: { ...baseIncoming, reverify: true }, fileIdentity: identity, verification, now: NOW, config: {} });
    assert.equal(reverify.eligible, false);
    assert.equal(reverify.requiresReverify, true);
    assert.equal(reverify.reason, 'reverify_requested');
    assert.equal(reverify.identityCheck, 'match');

    // D1: TTL expired / reuse disabled / missing completedAt must not block reverify or suggest a new task.
    const reverifyExpired = evaluateCompletedReuse({ task, incoming: { ...baseIncoming, reverify: true }, fileIdentity: identity, verification, now: NOW + 31 * 86400000, config: {} });
    assert.equal(reverifyExpired.eligible, false);
    assert.equal(reverifyExpired.requiresReverify, true);
    assert.equal(reverifyExpired.ttlOk, false);
    assert.equal(reverifyExpired.reason, 'reverify_requested');
    const reverifyDisabled = evaluateCompletedReuse({ task, incoming: { ...baseIncoming, reverify: true }, fileIdentity: identity, verification, now: NOW, config: { idempotency: { reuseCompleted: false } } });
    assert.equal(reverifyDisabled.requiresReverify, true);
    assert.equal(reverifyDisabled.ttlOk, false);
    assert.equal(reverifyDisabled.reason, 'reverify_requested');
    const reverifyNoCompletedAt = evaluateCompletedReuse({ task: { ...task, completedAt: null }, incoming: { ...baseIncoming, reverify: true }, fileIdentity: identity, verification, now: NOW, config: {} });
    assert.equal(reverifyNoCompletedAt.requiresReverify, true);
    assert.equal(reverifyNoCompletedAt.ttlOk, false);
    assert.equal(reverifyNoCompletedAt.reason, 'reverify_requested');
    // Historical identity mismatch does not block reverify: current file stability is checked by the reverify flow.
    const reverifyChanged = evaluateCompletedReuse({ task, incoming: { ...baseIncoming, reverify: true }, fileIdentity: { ...identity, mtimeMs: 9999 }, verification, now: NOW, config: {} });
    assert.equal(reverifyChanged.eligible, false);
    assert.equal(reverifyChanged.identityCheck, 'mismatch');
    assert.equal(reverifyChanged.requiresReverify, true);
    assert.equal(reverifyChanged.reason, 'reverify_requested');
    // Control conflicts are surfaced; never eligible for normal reuse.
    const reverifyForce = evaluateCompletedReuse({ task, incoming: { ...baseIncoming, reverify: true, force: true }, fileIdentity: identity, verification, now: NOW, config: {} });
    assert.equal(reverifyForce.eligible, false);
    assert.equal(reverifyForce.reason, 'conflicting_control_params');
    const reverifyRefresh = evaluateCompletedReuse({ task, incoming: { ...baseIncoming, reverify: true, refreshBaseline: true }, fileIdentity: identity, verification, now: NOW, config: {} });
    assert.equal(reverifyRefresh.eligible, false);
    assert.equal(reverifyRefresh.reason, 'conflicting_control_params');
    // Missing / non-regular file still blocks reverify candidate; it is never a download decision.
    const reverifyMissing = evaluateCompletedReuse({ task, incoming: { ...baseIncoming, reverify: true }, fileIdentity: { ...identity, presence: 'missing' }, verification, now: NOW, config: {} });
    assert.equal(reverifyMissing.eligible, false);
    assert.equal(reverifyMissing.requiresReverify, true);
    assert.equal(reverifyMissing.reason, 'artifact_missing');

    const force = evaluateCompletedReuse({ task, incoming: { ...baseIncoming, force: true }, fileIdentity: identity, verification, now: NOW, config: {} });
    assert.equal(force.eligible, false);
    assert.equal(force.reason, 'force');

    const refresh = evaluateCompletedReuse({ task, incoming: { ...baseIncoming, refreshBaseline: true }, fileIdentity: identity, verification, now: NOW, config: {} });
    assert.equal(refresh.reason, 'refresh_baseline');

    const expired = evaluateCompletedReuse({ task, incoming: baseIncoming, fileIdentity: identity, verification, now: NOW + 31 * 86400000, config: {} });
    assert.equal(expired.eligible, false);
    assert.equal(expired.ttlOk, false);
    assert.equal(expired.reason, 'reuse_expired');

    const missingFile = evaluateCompletedReuse({ task, incoming: baseIncoming, fileIdentity: { ...identity, presence: 'missing' }, verification, now: NOW, config: {} });
    assert.equal(missingFile.eligible, false);
    assert.equal(missingFile.identityCheck, 'unavailable');
    assert.equal(missingFile.reason, 'artifact_missing');

    const changed = evaluateCompletedReuse({ task, incoming: baseIncoming, fileIdentity: { ...identity, mtimeMs: 9999 }, verification, now: NOW, config: {} });
    assert.equal(changed.eligible, false);
    assert.equal(changed.identityCheck, 'mismatch');
    assert.equal(changed.reason, 'reuse_identity_mismatch');

    const unavailable = evaluateCompletedReuse({ task, incoming: baseIncoming, fileIdentity: { ...identity, reliable: false }, verification, now: NOW, config: {} });
    assert.equal(unavailable.eligible, false);
    assert.equal(unavailable.identityCheck, 'unavailable');

    const notChecked = evaluateCompletedReuse({ task, incoming: baseIncoming, fileIdentity: undefined, verification, now: NOW, config: {} });
    assert.equal(notChecked.eligible, false);
    assert.equal(notChecked.identityCheck, 'not_checked');
    assert.equal(notChecked.reason, 'identity_not_checked');
});

t('T03 evaluateCompletedReuse: verification requirements cannot be ignored', () => {
    const norm = normReq({ checksum: SHA }, {}, 'posix').n;
    const identity = {
        presence: 'regular_file', size: 200, mtimeMs: 5555, fileId: '1:2',
        reliable: true, fileIdAvailable: true, changeTimeAvailable: true, changeTimeMs: 777,
        handleMatchesPath: true, checkedAt: 't1'
    };
    const verified = { status: 'verified', algo: 'sha256', expected: SHA, actual: SHA, expectedSource: 'request', trustLevel: 'request' };
    const task = existingFrom('completed', norm, { completedAt: NOW - 1000, artifact: { identity }, verification: verified });

    const incomingOther = normReq({ checksum: SHA2 }, {}, 'posix').n;
    // Same identity key, different expected checksum: task params incompatible.
    const diffChecksum = evaluateCompletedReuse({ task, incoming: { ...incomingOther }, fileIdentity: identity, verification: verified, now: NOW, config: {} });
    assert.equal(diffChecksum.eligible, false);
    assert.equal(diffChecksum.reason, 'parameters_incompatible');

    // Request checksum matches task params, but stored verification is unverified/untrusted.
    const badStored = { status: 'computed', algo: 'sha256', expected: SHA, actual: SHA, expectedSource: null, trustLevel: 'none' };
    const notVerified = evaluateCompletedReuse({ task, incoming: { ...norm }, fileIdentity: identity, verification: badStored, now: NOW, config: {} });
    assert.equal(notVerified.eligible, false);
    assert.equal(notVerified.verificationOk, false);
    assert.equal(notVerified.reason, 'reuse_verify_required');
    // A stored 'verified' record whose expected/actual digests disagree is corrupt evidence, not verification.
    const inconsistent = { status: 'verified', algo: 'sha256', expected: SHA, actual: SHA2, expectedSource: 'request', trustLevel: 'request' };
    const inconsistentRes = evaluateCompletedReuse({ task, incoming: { ...norm }, fileIdentity: identity, verification: inconsistent, now: NOW, config: {} });
    assert.equal(inconsistentRes.eligible, false);
    assert.equal(inconsistentRes.verificationOk, false);
    assert.equal(inconsistentRes.reason, 'reuse_verify_required');

    // verify=always with no checksum requires a trusted verified digest; computed/not_requested are NOT sufficient.
    const normOnDemand = normReq({}, {}, 'posix').n;
    const taskNoChecksum = existingFrom('completed', normOnDemand, { completedAt: NOW - 1000, artifact: { identity }, verification: { status: 'not_requested' } });
    const alwaysIncoming = { ...normOnDemand, verify: 'always' };
    const alwaysFail = evaluateCompletedReuse({ task: taskNoChecksum, incoming: alwaysIncoming, fileIdentity: identity, verification: { status: 'not_requested' }, now: NOW, config: {} });
    assert.equal(alwaysFail.verificationOk, false);
    assert.equal(alwaysFail.reason, 'parameters_incompatible'); // verify mode itself differs from stored task params
    const alwaysNorm = normReq({ verify: 'always' }, {}, 'posix').n;
    const taskAlways = existingFrom('completed', alwaysNorm, { completedAt: NOW - 1000, artifact: { identity }, verification: { status: 'not_requested' } });
    const alwaysNotRequested = evaluateCompletedReuse({ task: taskAlways, incoming: { ...alwaysNorm }, fileIdentity: identity, verification: { status: 'not_requested' }, now: NOW, config: {} });
    assert.equal(alwaysNotRequested.verificationOk, false);
    assert.equal(alwaysNotRequested.reason, 'reuse_verify_required');
    // computed (even with a digest) is explicitly not sufficient for verify:'always'
    const computedWithDigest = { status: 'computed', algo: 'sha256', expected: null, actual: SHA, expectedSource: null, trustLevel: 'none' };
    const alwaysComputed = evaluateCompletedReuse({ task: taskAlways, incoming: { ...alwaysNorm }, fileIdentity: identity, verification: computedWithDigest, now: NOW, config: {} });
    assert.equal(alwaysComputed.verificationOk, false);
    assert.equal(alwaysComputed.eligible, false);
    assert.equal(alwaysComputed.reason, 'reuse_verify_required');
    const computedNull = { status: 'computed', algo: 'sha256', expected: null, actual: null, expectedSource: null, trustLevel: 'none' };
    const alwaysComputedNull = evaluateCompletedReuse({ task: taskAlways, incoming: { ...alwaysNorm }, fileIdentity: identity, verification: computedNull, now: NOW, config: {} });
    assert.equal(alwaysComputedNull.verificationOk, false);
    assert.equal(alwaysComputedNull.reason, 'reuse_verify_required');
    // a trusted, matching verified record still satisfies verify:'always'
    const trustedVerified = { status: 'verified', algo: 'sha256', expected: SHA, actual: SHA, expectedSource: 'upstream_official', trustLevel: 'upstream_official' };
    const alwaysVerified = evaluateCompletedReuse({ task: taskAlways, incoming: { ...alwaysNorm }, fileIdentity: identity, verification: trustedVerified, now: NOW, config: {} });
    assert.equal(alwaysVerified.verificationOk, true);
    assert.equal(alwaysVerified.eligible, true);
    assert.equal(alwaysVerified.reason, 'eligible');
    // reverify does not rely on the stored verification requirement; it must still be a reverify candidate.
    const reverifyWithBadStored = evaluateCompletedReuse({ task, incoming: { ...norm, reverify: true }, fileIdentity: identity, verification: badStored, now: NOW, config: {} });
    assert.equal(reverifyWithBadStored.verificationOk, false);
    assert.equal(reverifyWithBadStored.eligible, false);
    assert.equal(reverifyWithBadStored.requiresReverify, true);
    assert.equal(reverifyWithBadStored.reason, 'reverify_requested');

    const mismatchTask = existingFrom('completed', normOnDemand, { completedAt: NOW - 1000, artifact: { identity }, verification: { status: 'mismatch', expected: SHA, actual: SHA2, expectedSource: 'request' } });
    const mismatchRes = evaluateCompletedReuse({ task: mismatchTask, incoming: { ...normOnDemand }, fileIdentity: identity, verification: mismatchTask.verification, now: NOW, config: {} });
    assert.equal(mismatchRes.verificationOk, false);
    assert.equal(mismatchRes.reason, 'reuse_verify_failed');

    const notCompleted = evaluateCompletedReuse({ task: { ...task, state: 'running' }, incoming: { ...norm }, fileIdentity: identity, verification: verified, now: NOW, config: {} });
    assert.equal(notCompleted.eligible, false);
    assert.equal(notCompleted.reason, 'not_completed');
    expectCode(evaluateCompletedReuse({ task: null }), 'INVALID_ARGUMENT');
    expectCode(evaluateCompletedReuse({ task, incoming: { ...norm }, fileIdentity: identity, verification: verified, now: 'x', config: {} }), 'INVALID_ARGUMENT');
});

t('T03 frozen inputs are not mutated', () => {
    const req = Object.freeze({ ...BASE_REQ });
    const r = normalizeTaskParams({ request: req, config: Object.freeze({}), platform: 'posix' });
    assert.equal(r.ok, true);
    const a = Object.freeze({ ...BASE_REQ });
    const b = Object.freeze({ ...BASE_REQ });
    assert.equal(compareTaskParams({ existing: a, incoming: b, scope: 'active' }).ok, true);
    const snap = Object.freeze({
        presence: 'regular_file', size: 1, mtimeMs: 2, fileId: '1:2', reliable: true,
        fileIdAvailable: true, changeTimeAvailable: true, changeTimeMs: 3, handleMatchesPath: true
    });
    assert.equal(evaluateIdentityStability({ before: snap, after: snap }).stable, true);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;