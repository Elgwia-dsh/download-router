import assert from 'node:assert/strict';
import {
    ERROR_CODES, makeError, isErrorCode
} from '../lib/policy/errors.js';
import {
    resolveConflictRequest, classifyArtifactType, validatePolicyForArtifact,
    conflictError, renameCandidate, resolveConflictTarget, describeExistingTarget
} from '../lib/policy/conflict.js';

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

t('T01 errors: registry/makeError/isErrorCode', () => {
    assert.equal(Object.isFrozen(ERROR_CODES), true);
    assert.equal(Object.keys(ERROR_CODES).length, 39);
    assert.equal(isErrorCode('DESTINATION_EXISTS'), true);
    assert.equal(isErrorCode('TASK_NOT_FOUND'), true);
    assert.equal(isErrorCode('TASK_NOT_TERMINAL'), true);
    assert.equal(isErrorCode('TASK_RECOVERY_PENDING'), true);
    assert.equal(isErrorCode('NOT_A_REAL_CODE'), false);
    const e = makeError('DESTINATION_EXISTS', 'exists', { a: 1 });
    assert.equal(e.ok, false);
    assert.equal(e.error.code, 'DESTINATION_EXISTS');
    assert.equal(e.error.message, 'exists');
    assert.equal(e.error.retryable, false);
    assert.equal(e.error.category, 'conflict');
    assert.deepEqual(e.error.details, { a: 1 });
    assert.equal(makeError('DESTINATION_BUSY').error.retryable, true);
    assert.equal(makeError('NOPE', 'x').error.code, 'INVALID_ARGUMENT');
});

t('T01 resolveConflictRequest: explicit/config/default matrix', () => {
    const cases = [
        [{}, { policy: 'fail', source: 'default' }],
        [{ onConflict: 'fail' }, { policy: 'fail', source: 'explicit' }],
        [{ onConflict: 'rename' }, { policy: 'rename', source: 'explicit' }],
        [{ onConflict: 'overwrite' }, { policy: 'overwrite', source: 'explicit' }],
        [{ overwrite: true }, { policy: 'overwrite', source: 'explicit-alias' }],
        [{ overwrite: false }, { policy: 'fail', source: 'explicit-alias' }],
        [{ configDefault: 'rename' }, { policy: 'rename', source: 'config' }],
        [{ configDefault: 'fail' }, { policy: 'fail', source: 'config' }],
        [{ onConflict: 'fail', overwrite: false }, { policy: 'fail', source: 'explicit' }],
        [{ onConflict: 'rename', overwrite: false }, { policy: 'rename', source: 'explicit' }],
        [{ onConflict: 'overwrite', overwrite: true }, { policy: 'overwrite', source: 'explicit' }],
        [{ onConflict: 'rename', configDefault: 'overwrite' }, { policy: 'rename', source: 'explicit' }],
        [{ overwrite: false, configDefault: 'overwrite' }, { policy: 'fail', source: 'explicit-alias' }],
        [{ overwrite: true, configDefault: 'rename' }, { policy: 'overwrite', source: 'explicit-alias' }]
    ];
    for (const [input, expected] of cases) {
        const res = resolveConflictRequest(input);
        assert.equal(res.ok, true);
        assert.equal(res.policy, expected.policy, JSON.stringify(input));
        assert.equal(res.source, expected.source, JSON.stringify(input));
    }
    // explicit fail is distinguishable from default fail
    assert.notEqual(resolveConflictRequest({ onConflict: 'fail' }).source, resolveConflictRequest({}).source);
});

t('T01 resolveConflictRequest: conflicts and invalid inputs', () => {
    for (const input of [
        { onConflict: 'fail', overwrite: true },
        { onConflict: 'rename', overwrite: true },
        { onConflict: 'overwrite', overwrite: false }
    ]) {
        expectCode(resolveConflictRequest(input), 'CONFLICTING_PARAMS');
    }
    for (const input of [
        { onConflict: 'overwrite-x' }, { overwrite: 'true' }, { overwrite: 1 },
        { configDefault: 'legacy' }, { onConflict: null }, { configDefault: null }
    ]) {
        expectCode(resolveConflictRequest(input), 'INVALID_ARGUMENT');
    }
    const frozen = Object.freeze({ onConflict: 'rename', overwrite: false });
    const out = resolveConflictRequest(frozen);
    assert.equal(out.policy, 'rename');
    assert.deepEqual(frozen, { onConflict: 'rename', overwrite: false });
});

t('T01 classifyArtifactType: actual outputs, not tool names', () => {
    assert.deepEqual(classifyArtifactType({ outputs: [{ kind: 'file' }] }), { ok: true, type: 'file' });
    assert.deepEqual(classifyArtifactType({ outputs: [{ kind: 'directory' }] }), { ok: true, type: 'directory' });
    assert.deepEqual(classifyArtifactType({ outputs: [{ kind: 'file' }, { kind: 'file' }] }), { ok: true, type: 'multi_file' });
    assert.deepEqual(classifyArtifactType({ outputs: [{ kind: 'directory' }, { kind: 'file' }] }), { ok: true, type: 'directory' });
    assert.deepEqual(classifyArtifactType({ outputs: [] }), { ok: true, type: 'unknown' });
    assert.deepEqual(classifyArtifactType({ outputs: [{ kind: 'other' }] }), { ok: true, type: 'unknown' });
    assert.deepEqual(classifyArtifactType({ outputs: [{ kind: 'unknown' }] }), { ok: true, type: 'unknown' });
    assert.deepEqual(classifyArtifactType({ outputs: [{ kind: 'file' }, { kind: 'unknown' }] }), { ok: true, type: 'unknown' });
    // Tool name is not part of the decision and has no effect even if supplied.
    assert.deepEqual(classifyArtifactType({ outputs: [{ kind: 'file' }], toolName: 'git' }), { ok: true, type: 'file' });
    assert.deepEqual(classifyArtifactType({ outputs: [{ kind: 'directory' }], toolName: 'yt-dlp' }), { ok: true, type: 'directory' });
    expectCode(classifyArtifactType({ outputs: 'file' }), 'INVALID_ARGUMENT');
    expectCode(classifyArtifactType({ outputs: [{ kind: 'symlink' }] }), 'INVALID_ARGUMENT');
});

t('T01 validatePolicyForArtifact: overwrite only for single file', () => {
    for (const p of ['fail', 'rename', 'overwrite']) assert.equal(validatePolicyForArtifact({ policy: p, artifactType: 'file' }).ok, true);
    for (const at of ['directory', 'multi_file', 'unknown']) {
        for (const p of ['fail', 'rename']) assert.equal(validatePolicyForArtifact({ policy: p, artifactType: at }).ok, true);
        const r = validatePolicyForArtifact({ policy: 'overwrite', artifactType: at });
        expectCode(r, 'OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY');
        assert.deepEqual(r.error.suggestions, ['rename']);
        assert.equal(r.error.details.artifactType, at);
        assert.equal(r.error.details.policy, 'overwrite');
    }
    expectCode(validatePolicyForArtifact({ policy: 'nope', artifactType: 'file' }), 'INVALID_ARGUMENT');
    expectCode(validatePolicyForArtifact({ policy: 'fail', artifactType: 'nope' }), 'INVALID_ARGUMENT');
});

t('T01 conflictError: path, details and suggestions', () => {
    const f = conflictError({ targetPath: '/w/a.bin', artifactType: 'file', policy: 'fail' });
    assert.equal(f.code, 'DESTINATION_EXISTS');
    assert.ok(f.message.includes('/w/a.bin'));
    assert.deepEqual(f.details, { targetPath: '/w/a.bin', artifactType: 'file', policy: 'fail' });
    assert.deepEqual(f.suggestions, ['rename', 'overwrite']);
    for (const at of ['directory', 'multi_file', 'unknown']) {
        assert.deepEqual(conflictError({ targetPath: 'x', artifactType: at, policy: 'fail' }).suggestions, ['rename']);
    }
    assert.equal('ok' in f, false); // pure data structure, not wrapped envelope
});

t('T01 renameCandidate: extensions, dots, hidden files', () => {
    assert.equal(renameCandidate({ originalPath: '/a/a.zip', index: 1, platform: 'posix' }).path, '/a/a (1).zip');
    assert.equal(renameCandidate({ originalPath: '/a/a', index: 2, platform: 'posix' }).path, '/a/a (2)');
    assert.equal(renameCandidate({ originalPath: '/a/a.tar.gz', index: 3, platform: 'posix' }).path, '/a/a.tar (3).gz');
    assert.equal(renameCandidate({ originalPath: '/a/.env', index: 1, platform: 'posix' }).path, '/a/.env (1)');
    assert.equal(renameCandidate({ originalPath: 'C:\\w\\A.ZIP', index: 1, platform: 'win32' }).path, 'C:\\w\\A (1).ZIP');
});

t('T01 renameCandidate: Windows limits and reserved names', () => {
    for (const name of ['CON', 'NUL', 'COM1', 'LPT9']) {
        const r = renameCandidate({ originalPath: 'C:\\w\\' + name + '.txt', index: 1, platform: 'win32' });
        assert.equal(r.ok, true);
        const base = r.path.split('\\').pop();
        assert.ok(!/^(CON|NUL|COM1|LPT9)(\.|$)/i.test(base), base);
        assert.ok(base.includes(' (1)'), base);
    }
    const illegal = renameCandidate({ originalPath: 'C:\\w\\a<b>c:d*e?f|g.zip', index: 1, platform: 'win32' });
    assert.equal(illegal.ok, true);
    assert.ok(!/[<>:*?|]/.test(illegal.path.split('\\').pop()));
    const trailing = renameCandidate({ originalPath: 'C:\\w\\name. ', index: 1, platform: 'win32' });
    assert.equal(trailing.ok, true);
    assert.ok(!/[. ]$/.test(trailing.path.split('\\').pop()));
    const long = renameCandidate({ originalPath: 'C:\\w\\' + 'a'.repeat(300) + '.zip', index: 1, platform: 'win32' });
    assert.equal(long.ok, true);
    const longBase = long.path.split('\\').pop();
    assert.ok(longBase.length <= 255, 'len=' + longBase.length);
    assert.ok(longBase.endsWith(' (1).zip'));
    const uni = 'C:\\w\\' + '文件'.repeat(100) + '.txt';
    const uniRes = renameCandidate({ originalPath: uni, index: 7, platform: 'win32' });
    assert.equal(uniRes.ok, true);
    assert.ok(uniRes.path.split('\\').pop().length <= 255);
});

t('T01 renameCandidate: POSIX byte limit and case preservation', () => {
    const long = renameCandidate({ originalPath: '/tmp/' + '文'.repeat(100) + '.txt', index: 1, platform: 'posix' });
    assert.equal(long.ok, true);
    const base = long.path.split('/').pop();
    assert.ok(Buffer.byteLength(base, 'utf8') <= 255, 'bytes=' + Buffer.byteLength(base, 'utf8'));
    assert.ok(base.endsWith(' (1).txt'));
    assert.equal(renameCandidate({ originalPath: '/Tmp/File.TXT', index: 1, platform: 'posix' }).path, '/Tmp/File (1).TXT');
    expectCode(renameCandidate({ originalPath: '', index: 1, platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(renameCandidate({ originalPath: '/a', index: 0, platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(renameCandidate({ originalPath: '/a', index: 1.5, platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(renameCandidate({ originalPath: '/a', index: 1, platform: 'darwin' }), 'INVALID_ARGUMENT');
    expectCode(renameCandidate({ originalPath: '/a\u0000b', index: 1, platform: 'posix' }), 'INVALID_ARGUMENT');
});

t('T01 resolveConflictTarget: fail/rename/overwrite/exhaustion', () => {
    const occupiedSet = new Set(['/w/a.bin', '/w/a (1).bin', '/w/dir']);
    const exists = (p) => occupiedSet.has(p);
    const failRes = resolveConflictTarget({ requestedPath: '/w/a.bin', artifactType: 'file', policy: 'fail', exists, platform: 'posix' });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.error.code, 'DESTINATION_EXISTS');
    assert.deepEqual(failRes.error.suggestions, ['rename', 'overwrite']);
    assert.equal(resolveConflictTarget({ requestedPath: '/w/free.bin', artifactType: 'file', policy: 'fail', exists, platform: 'posix' }).finalPath, '/w/free.bin');

    const renameRes = resolveConflictTarget({ requestedPath: '/w/a.bin', artifactType: 'file', policy: 'rename', exists, platform: 'posix' });
    assert.deepEqual(renameRes, { ok: true, finalPath: '/w/a (2).bin', renamed: true, index: 2 });
    const renameFree = resolveConflictTarget({ requestedPath: '/w/free.bin', artifactType: 'file', policy: 'rename', exists, platform: 'posix' });
    assert.deepEqual(renameFree, { ok: true, finalPath: '/w/free.bin', renamed: false });
    const renameDir = resolveConflictTarget({ requestedPath: '/w/dir', artifactType: 'directory', policy: 'rename', exists, platform: 'posix' });
    assert.deepEqual(renameDir, { ok: true, finalPath: '/w/dir (1)', renamed: true, index: 1 });

    const ovFile = resolveConflictTarget({ requestedPath: '/w/a.bin', artifactType: 'file', policy: 'overwrite', exists, platform: 'posix' });
    assert.deepEqual(ovFile, { ok: true, finalPath: '/w/a.bin', renamed: false });
    expectCode(resolveConflictTarget({ requestedPath: '/w/dir', artifactType: 'directory', policy: 'overwrite', exists, platform: 'posix' }), 'OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY');

    const all = resolveConflictTarget({ requestedPath: '/w/a.bin', artifactType: 'file', policy: 'rename', exists: () => true, platform: 'posix', maxIndex: 3 });
    assert.equal(all.ok, false);
    assert.equal(all.error.code, 'RENAME_EXHAUSTED');
    const exact = resolveConflictTarget({ requestedPath: '/w/a.bin', artifactType: 'file', policy: 'rename', exists: (p) => p !== '/w/a (1).bin', platform: 'posix', maxIndex: 1 });
    assert.equal(exact.ok, true);
    assert.equal(exact.finalPath, '/w/a (1).bin');

    expectCode(resolveConflictTarget({ requestedPath: '/w/a', artifactType: 'file', policy: 'fail', exists: 'nope', platform: 'posix' }), 'INVALID_ARGUMENT');
    expectCode(resolveConflictTarget({ requestedPath: '/w/a', artifactType: 'file', policy: 'fail', exists, platform: 'posix', maxIndex: 0 }), 'INVALID_ARGUMENT');
    assert.throws(() => resolveConflictTarget({ requestedPath: '/w/a', artifactType: 'file', policy: 'fail', exists: () => { throw new Error('boom'); }, platform: 'posix' }), /boom/);
});

t('T01 describeExistingTarget: conservative classification', () => {
    assert.equal(describeExistingTarget({ exists: false }), 'none');
    assert.equal(describeExistingTarget({ exists: true, isFile: true }), 'file');
    assert.equal(describeExistingTarget({ exists: true, isDirectory: true }), 'directory');
    assert.equal(describeExistingTarget({ exists: true, isSymbolicLink: true, isFile: true, isDirectory: true }), 'symlink');
    assert.equal(describeExistingTarget({ exists: true }), 'other');
    assert.equal(describeExistingTarget({ exists: true, isOther: true }), 'other');
    assert.equal(describeExistingTarget({}), 'none');
});

t('T01 pure functions do not mutate frozen inputs', () => {
    const input = Object.freeze({ policy: 'overwrite', artifactType: 'directory' });
    expectCode(validatePolicyForArtifact(input), 'OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY');
    const req = Object.freeze({ onConflict: 'fail', overwrite: false });
    assert.equal(resolveConflictRequest(req).ok, true);
    const target = Object.freeze({ requestedPath: '/w/a.bin', artifactType: 'file', policy: 'fail', exists: () => false, platform: 'posix' });
    assert.equal(resolveConflictTarget(target).ok, true);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
