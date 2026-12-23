import assert from 'node:assert/strict';
import {
    CHECKSUM_ALGOS, normalizeChecksum, normalizeVerifyMode, isTrustedUpstreamDigest,
    decideVerificationPlan, compareDigest, formatVerification
} from '../lib/policy/checksum.js';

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
const SHA_UP = 'A'.repeat(64);
const MD5 = '0123456789abcdef0123456789abcdef';

const trustPolicy = Object.freeze({
    sources: Object.freeze([
        Object.freeze({
            id: 'official-releases',
            hosts: Object.freeze(['api.example.com', '*.cdn.example.com']),
            apiEndpoints: Object.freeze(['https://api.example.com/repos/*/releases/*']),
            requireTls: true,
            requiredBindingFields: Object.freeze(['repo', 'assetName', 'tag'])
        }),
        Object.freeze({
            id: 'plain-official',
            hosts: Object.freeze(['downloads.example.org']),
            requiredBindingFields: Object.freeze(['assetName'])
        })
    ])
});

function makeDigest(overrides = {}) {
    const base = {
        algo: 'sha256',
        value: SHA,
        provenance: {
            sourceId: 'official-releases',
            host: 'api.example.com',
            apiEndpoint: 'https://api.example.com/repos/org/proj/releases/1',
            tlsVerified: true,
            artifactBinding: { repo: 'org/proj', assetName: 'a.zip', tag: 'v1' },
            fetchedAt: '2026-12-24T00:00:00.000Z'
        }
    };
    if (overrides.algo !== undefined) base.algo = overrides.algo;
    if (overrides.value !== undefined) base.value = overrides.value;
    if (overrides.provenance) base.provenance = { ...base.provenance, ...overrides.provenance };
    if (overrides.top) Object.assign(base, overrides.top);
    return base;
}

t('T02 CHECKSUM_ALGOS: only sha256/md5, frozen metadata', () => {
    assert.deepEqual(Object.keys(CHECKSUM_ALGOS).sort(), ['md5', 'sha256']);
    assert.equal(CHECKSUM_ALGOS.sha256.hexLength, 64);
    assert.equal(CHECKSUM_ALGOS.sha256.weak, false);
    assert.equal(CHECKSUM_ALGOS.md5.hexLength, 32);
    assert.equal(CHECKSUM_ALGOS.md5.weak, true);
    assert.equal(Object.isFrozen(CHECKSUM_ALGOS), true);
    assert.equal(Object.isFrozen(CHECKSUM_ALGOS.sha256), true);
});

t('T02 normalizeChecksum: valid sha256/md5/alias/conflict', () => {
    const a = normalizeChecksum({ checksum: SHA_UP });
    assert.deepEqual(a, { ok: true, checksum: { algo: 'sha256', value: SHA_UP.toLowerCase(), weakAlgo: false } });
    const b = normalizeChecksum({ checksum: { algo: 'MD5', value: ' ' + MD5.toUpperCase() + ' ' } });
    assert.deepEqual(b, { ok: true, checksum: { algo: 'md5', value: MD5, weakAlgo: true } });
    const c = normalizeChecksum({ sha256: SHA });
    assert.equal(c.ok, true);
    assert.equal(c.checksum.algo, 'sha256');
    const both = normalizeChecksum({ checksum: SHA_UP, sha256: SHA });
    assert.equal(both.ok, true);
    assert.equal(both.checksum.value, SHA);
    // equivalent sha256 object + sha256 alias
    assert.equal(normalizeChecksum({ checksum: { algo: 'sha256', value: SHA }, sha256: SHA.toUpperCase() }).ok, true);
    expectCode(normalizeChecksum({ checksum: SHA_UP, sha256: 'b'.repeat(64) }), 'CONFLICTING_PARAMS');
    // md5 object vs sha256 alias conflicts
    expectCode(normalizeChecksum({ checksum: { algo: 'md5', value: MD5 }, sha256: SHA }), 'CONFLICTING_PARAMS');
});

t('T02 normalizeChecksum: invalid inputs', () => {
    expectCode(normalizeChecksum({}), 'INVALID_CHECKSUM');
    expectCode(normalizeChecksum({ checksum: '' }), 'INVALID_CHECKSUM');
    expectCode(normalizeChecksum({ checksum: 'a'.repeat(63) }), 'INVALID_CHECKSUM');
    expectCode(normalizeChecksum({ checksum: 'g'.repeat(64) }), 'INVALID_CHECKSUM');
    expectCode(normalizeChecksum({ checksum: { algo: 'sha256', value: MD5 } }), 'INVALID_CHECKSUM'); // wrong length for sha256
    expectCode(normalizeChecksum({ checksum: { algo: 'md5' } }), 'INVALID_CHECKSUM');
    expectCode(normalizeChecksum({ checksum: { value: MD5 } }), 'INVALID_CHECKSUM');
    expectCode(normalizeChecksum({ checksum: { algo: 'sha1', value: MD5 } }), 'UNSUPPORTED_CHECKSUM_ALGO');
    expectCode(normalizeChecksum({ checksum: { algo: 'blake3', value: SHA } }), 'UNSUPPORTED_CHECKSUM_ALGO');
    expectCode(normalizeChecksum({ checksum: 123 }), 'INVALID_CHECKSUM');
    expectCode(normalizeChecksum({ sha256: 123 }), 'INVALID_CHECKSUM');
    expectCode(normalizeChecksum(null), 'INVALID_CHECKSUM');
    const frozen = Object.freeze({ checksum: Object.freeze({ algo: 'sha256', value: SHA }) });
    assert.equal(normalizeChecksum(frozen).ok, true);
});

t('T02 normalizeVerifyMode', () => {
    assert.deepEqual(normalizeVerifyMode({}), { ok: true, mode: 'on-demand' });
    assert.deepEqual(normalizeVerifyMode({ verify: undefined }), { ok: true, mode: 'on-demand' });
    assert.deepEqual(normalizeVerifyMode({ verify: 'on-demand' }), { ok: true, mode: 'on-demand' });
    assert.deepEqual(normalizeVerifyMode({ verify: 'always' }), { ok: true, mode: 'always' });
    expectCode(normalizeVerifyMode({ verify: 'none' }), 'INVALID_ARGUMENT');
    expectCode(normalizeVerifyMode({ verify: true }), 'INVALID_ARGUMENT');
});

t('T02 isTrustedUpstreamDigest: whitelist + host + endpoint + TLS + binding', () => {
    assert.equal(isTrustedUpstreamDigest({ digest: makeDigest(), trustPolicy }).trusted, true);
    assert.equal(isTrustedUpstreamDigest({ digest: makeDigest(), trustPolicy }).level, 'upstream_official');
    // wildcard host; source without apiEndpoints requirement
    const wild = makeDigest({ provenance: { sourceId: 'official-releases', host: 'eu.cdn.example.com' } });
    assert.equal(isTrustedUpstreamDigest({ digest: wild, trustPolicy }).trusted, true);
    const plain = makeDigest({ provenance: { sourceId: 'plain-official', host: 'downloads.example.org', apiEndpoint: undefined } });
    assert.equal(isTrustedUpstreamDigest({ digest: plain, trustPolicy }).trusted, true);
    // exact host lowercase matching
    const upperHost = makeDigest({ provenance: { host: 'API.EXAMPLE.COM' } });
    assert.equal(isTrustedUpstreamDigest({ digest: upperHost, trustPolicy }).trusted, true);
});

t('T02 isTrustedUpstreamDigest: HTTPS/self-claims/whitelist failures are untrusted', () => {
    const untrustedCases = [
        // only HTTPS, unknown source
        makeDigest({ provenance: { sourceId: 'random-site', host: 'api.example.com' } }),
        // source in policy but wrong host
        makeDigest({ provenance: { host: 'evil.example.com' } }),
        // wildcard does not match bare suffix
        makeDigest({ provenance: { host: 'cdn.example.com.evil.net' } }),
        // missing apiEndpoint although source requires it
        makeDigest({ provenance: { apiEndpoint: undefined } }),
        // endpoint mismatch
        makeDigest({ provenance: { apiEndpoint: 'https://evil.example.com/repos/org/proj/releases/1' } }),
        // TLS not verified
        makeDigest({ provenance: { tlsVerified: false } }),
        // missing binding field
        makeDigest({ provenance: { artifactBinding: { repo: 'org/proj', assetName: 'a.zip' } } }),
        // empty binding field
        makeDigest({ provenance: { artifactBinding: { repo: '', assetName: 'a.zip', tag: 'v1' } } }),
        // bad digest length
        makeDigest({ value: 'abc' }),
        // unsupported algo
        makeDigest({ algo: 'sha1' })
    ];
    for (const digest of untrustedCases) {
        const r = isTrustedUpstreamDigest({ digest, trustPolicy });
        assert.equal(r.ok, true);
        assert.equal(r.trusted, false, r.reason);
        assert.equal(r.level, 'upstream_unverified');
    }
    // self-reported official/trustLevel/trustPolicy are ignored and do not grant trust
    const selfClaim = makeDigest({ provenance: { sourceId: 'random-site' }, top: { trustLevel: 'upstream_official', official: true, trustPolicy: { sources: [{ id: 'random-site', hosts: ['x'] }] } } });
    assert.equal(isTrustedUpstreamDigest({ digest: selfClaim, trustPolicy }).trusted, false);
    assert.equal(isTrustedUpstreamDigest({ digest: makeDigest(), trustPolicy: undefined }).error.code, 'INVALID_ARGUMENT');
    assert.equal(isTrustedUpstreamDigest({ digest: null, trustPolicy }).trusted, false);
    assert.equal(isTrustedUpstreamDigest({ digest: makeDigest({ provenance: { sourceId: 'plain-official', host: 'downloads.example.org', apiEndpoint: undefined } }), trustPolicy: { sources: 'bad' } }).error.code, 'INVALID_ARGUMENT');
    // trustPolicy cannot disable TLS requirements
    const tlsOptionalPolicy = { sources: [{ id: 'official-releases', hosts: ['api.example.com'], requireTls: false, requiredBindingFields: [] }] };
    assert.equal(isTrustedUpstreamDigest({ digest: makeDigest(), trustPolicy: tlsOptionalPolicy }).error.code, 'INVALID_ARGUMENT');
});

t('T02 decideVerificationPlan: request checksum priority and on-demand', () => {
    const req = decideVerificationPlan({ checksum: SHA, verify: 'on-demand' });
    assert.deepEqual(req.plan, {
        required: true, algo: 'sha256', expected: SHA, expectedSource: 'request',
        trustLevel: 'request', weakAlgo: false, computeDigest: true
    });
    const reqMd5 = decideVerificationPlan({ checksum: { algo: 'md5', value: MD5 }, verify: 'always' });
    assert.equal(reqMd5.plan.required, true);
    assert.equal(reqMd5.plan.weakAlgo, true);
    assert.equal(reqMd5.plan.algo, 'md5');
    const noReq = decideVerificationPlan({ verify: 'on-demand' });
    assert.deepEqual(noReq.plan, {
        required: false, algo: null, expected: null, expectedSource: null,
        trustLevel: 'none', weakAlgo: false, computeDigest: false
    });
    // requests checksum wins even if upstream is untrusted
    const mixed = decideVerificationPlan({
        checksum: SHA, verify: 'on-demand',
        upstreamDigest: makeDigest({ provenance: { sourceId: 'random-site' } }),
        trustPolicy
    });
    assert.equal(mixed.plan.expectedSource, 'request');
    assert.equal(mixed.plan.trustLevel, 'request');
    assert.equal(mixed.plan.computeDigest, true);
});

t('T02 decideVerificationPlan: trusted upstream / always without expectation', () => {
    const up = decideVerificationPlan({ verify: 'on-demand', upstreamDigest: makeDigest(), trustPolicy });
    assert.equal(up.plan.required, true);
    assert.equal(up.plan.algo, 'sha256');
    assert.equal(up.plan.expected, SHA);
    assert.equal(up.plan.expectedSource, 'upstream_official');
    assert.equal(up.plan.trustLevel, 'upstream_official');
    assert.equal(up.plan.computeDigest, true);

    const always = decideVerificationPlan({ verify: 'always' });
    assert.equal(always.plan.required, false);
    assert.equal(always.plan.algo, 'sha256');
    assert.equal(always.plan.expected, null);
    assert.equal(always.plan.computeDigest, true);
    assert.equal(always.plan.trustLevel, 'none');
    assert.match(always.plan.note, /cannot be reported as verified/);

    const untrusted = makeDigest({ provenance: { sourceId: 'random-site' } });
    const alwaysUntrusted = decideVerificationPlan({ verify: 'always', upstreamDigest: untrusted, trustPolicy });
    assert.equal(alwaysUntrusted.plan.computeDigest, true);
    assert.equal(alwaysUntrusted.plan.required, false);
    assert.equal(alwaysUntrusted.plan.trustLevel, 'upstream_unverified');
    assert.match(alwaysUntrusted.plan.note, /cannot be reported as verified/);
    const onDemandUntrusted = decideVerificationPlan({ verify: 'on-demand', upstreamDigest: untrusted, trustPolicy });
    assert.equal(onDemandUntrusted.plan.computeDigest, false);
    assert.equal(onDemandUntrusted.plan.trustLevel, 'upstream_unverified');
    assert.match(onDemandUntrusted.plan.note, /rejected by trust policy/);
});

t('T02 decideVerificationPlan: invalid checksum is not ignored', () => {
    expectCode(decideVerificationPlan({ checksum: 'abc', verify: 'always' }), 'INVALID_CHECKSUM');
    expectCode(decideVerificationPlan({ checksum: { algo: 'sha1', value: MD5 } }), 'UNSUPPORTED_CHECKSUM_ALGO');
    expectCode(decideVerificationPlan({ checksum: SHA, sha256: 'b'.repeat(64) }), 'CONFLICTING_PARAMS');
    expectCode(decideVerificationPlan({ verify: 'nope' }), 'INVALID_ARGUMENT');
    expectCode(decideVerificationPlan({ upstreamDigest: makeDigest(), trustPolicy: null }), 'INVALID_ARGUMENT');
    const shaAlias = decideVerificationPlan({ sha256: SHA.toUpperCase() });
    assert.equal(shaAlias.plan.expected, SHA);
    assert.equal(shaAlias.plan.expectedSource, 'request');
});

t('T02 compareDigest: case-insensitive and mismatch is not success', () => {
    const good = compareDigest({ algo: 'SHA256', expected: SHA_UP, actual: SHA });
    assert.equal(good.ok, true);
    assert.equal(good.match, true);
    assert.equal(good.status, 'verified');
    assert.equal(good.weakAlgo, false);
    const bad = compareDigest({ algo: 'sha256', expected: SHA, actual: 'b'.repeat(64) });
    assert.equal(bad.ok, true);
    assert.equal(bad.match, false);
    assert.equal(bad.status, 'mismatch');
    const md5 = compareDigest({ algo: 'md5', expected: MD5.toUpperCase(), actual: MD5 });
    assert.equal(md5.match, true);
    assert.equal(md5.weakAlgo, true);
    expectCode(compareDigest({ algo: 'sha1', expected: SHA, actual: SHA }), 'UNSUPPORTED_CHECKSUM_ALGO');
    expectCode(compareDigest({ algo: 'sha256', expected: 'xyz', actual: SHA }), 'INVALID_CHECKSUM');
    expectCode(compareDigest({ algo: 'sha256', expected: SHA, actual: 'a'.repeat(63) }), 'INVALID_CHECKSUM');
    expectCode(compareDigest({}), 'INVALID_CHECKSUM');
});

t('T02 formatVerification: verified only with match+trusted source+digests', () => {
    const okReq = formatVerification({ algo: 'sha256', expected: SHA, actual: SHA, status: 'verified', expectedSource: 'request', trustLevel: 'request', verifiedAt: 't1' });
    assert.equal(okReq.verified, true);
    assert.equal(okReq.verification.status, 'verified');
    assert.equal(okReq.verification.expectedSource, 'request');
    assert.equal('valid' in okReq.verification, false);
    const okUp = formatVerification({ algo: 'sha256', expected: SHA, actual: SHA, status: 'verified', expectedSource: 'upstream_official', trustLevel: 'upstream_official', verifiedAt: 't2' });
    assert.equal(okUp.verified, true);

    const never = [
        { status: 'computed', algo: 'sha256', actual: SHA, expectedSource: null, trustLevel: 'none', expected: null },
        { status: 'not_requested' },
        { status: 'size_only', expected: SHA, actual: SHA, expectedSource: 'request' },
        { status: 'unverified', expected: SHA, actual: SHA, expectedSource: 'request' },
        { status: 'mismatch', expected: SHA, actual: 'b'.repeat(64), expectedSource: 'request' },
        { status: 'verified', expected: SHA, actual: SHA, expectedSource: 'upstream_unverified', trustLevel: 'upstream_unverified' },
        { status: 'verified', expected: SHA, actual: null, expectedSource: 'request', trustLevel: 'request' },
        { status: 'verified', expected: null, actual: SHA, expectedSource: 'request', trustLevel: 'request' },
        { status: 'verified', expected: SHA, actual: SHA, expectedSource: null, trustLevel: 'none' }
    ];
    for (const input of never) {
        const r = formatVerification(input);
        assert.equal(r.verified, false, JSON.stringify(input));
        assert.equal('valid' in r.verification, false);
    }
    const weak = formatVerification({ algo: 'md5', expected: MD5, actual: MD5, status: 'verified', expectedSource: 'request' });
    assert.equal(weak.verified, true);
    assert.equal(weak.verification.weakAlgo, true);
    const invalidStatus = formatVerification({ status: 'bogus', expected: SHA, actual: SHA, expectedSource: 'request' });
    assert.equal(invalidStatus.verified, false);
    assert.equal(invalidStatus.verification.status, 'unverified');
    // contradictory verified status with differing digests must not be reported as verified
    const contradictory = formatVerification({ status: 'verified', expected: SHA, actual: 'b'.repeat(64), expectedSource: 'request' });
    assert.equal(contradictory.verified, false);
    assert.equal(contradictory.verification.status, 'mismatch');
    const caseOnly = formatVerification({ status: 'verified', expected: SHA.toUpperCase(), actual: SHA, expectedSource: 'request' });
    assert.equal(caseOnly.verified, true);
});

t('T02 inputs are not mutated', () => {
    const p = Object.freeze({ checksum: Object.freeze({ algo: 'sha256', value: SHA }), verify: 'on-demand' });
    assert.equal(normalizeChecksum(p).ok, true);
    assert.equal(decideVerificationPlan(p).ok, true);
    const d = Object.freeze(makeDigest());
    assert.equal(isTrustedUpstreamDigest({ digest: d, trustPolicy }).trusted, true);
    assert.equal(decideVerificationPlan(Object.freeze({ checksum: SHA, verify: 'always' })).ok, true);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;