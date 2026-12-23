/**
 * Phase 0 checksum/trust policy. Pure functions only: no fs, no crypto,
 * no network, no clock. Actual streaming hashing belongs to Phase 1.
 */
import { makeError } from './errors.js';

export const CHECKSUM_ALGOS = Object.freeze({
    sha256: Object.freeze({ hexLength: 64, weak: false, recommended: true }),
    md5: Object.freeze({ hexLength: 32, weak: true, recommended: false })
});

const VERIFY_MODES = new Set(['on-demand', 'always']);
const VERIFY_STATUSES = new Set(['not_requested', 'computed', 'verified', 'mismatch', 'size_only', 'unverified']);

function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeAlgo(algo) {
    if (typeof algo !== 'string') return { ok: false, error: makeError('INVALID_CHECKSUM', 'checksum algorithm must be a string').error };
    const key = algo.toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(CHECKSUM_ALGOS, key)) {
        return { ok: false, error: makeError('UNSUPPORTED_CHECKSUM_ALGO', 'unsupported checksum algorithm: ' + algo, { algo }).error };
    }
    return { ok: true, algo: key };
}

function normalizeHex(algo, value) {
    if (typeof value !== 'string') return { ok: false, error: makeError('INVALID_CHECKSUM', 'checksum value must be a string', { algo }).error };
    const trimmed = value.trim();
    const meta = CHECKSUM_ALGOS[algo];
    if (trimmed.length !== meta.hexLength || !/^[0-9a-fA-F]+$/.test(trimmed)) {
        return { ok: false, error: makeError('INVALID_CHECKSUM', 'checksum must be exactly ' + meta.hexLength + ' hex characters', { algo, length: trimmed.length }).error };
    }
    return { ok: true, value: trimmed.toLowerCase() };
}

function normalizeOne(raw) {
    let algo;
    let value;
    if (typeof raw === 'string') {
        algo = 'sha256';
        value = raw;
    } else if (isObject(raw)) {
        if (raw.algo === undefined || raw.value === undefined) {
            return { ok: false, error: makeError('INVALID_CHECKSUM', 'checksum object requires algo and value').error };
        }
        const a = normalizeAlgo(raw.algo);
        if (!a.ok) return { ok: false, error: a.error };
        algo = a.algo;
        value = raw.value;
    } else {
        return { ok: false, error: makeError('INVALID_CHECKSUM', 'checksum must be a hex string or {algo,value}').error };
    }
    const a = normalizeAlgo(algo);
    if (!a.ok) return { ok: false, error: a.error };
    const v = normalizeHex(a.algo, value);
    if (!v.ok) return { ok: false, error: v.error };
    return { ok: true, checksum: { algo: a.algo, value: v.value, weakAlgo: CHECKSUM_ALGOS[a.algo].weak } };
}

export function normalizeChecksum(input = {}) {
    if (!isObject(input)) return { ok: false, error: makeError('INVALID_CHECKSUM', 'input must be an object').error };
    const hasChecksum = input.checksum !== undefined && input.checksum !== null;
    const hasSha256 = input.sha256 !== undefined && input.sha256 !== null;
    if (!hasChecksum && !hasSha256) return { ok: false, error: makeError('INVALID_CHECKSUM', 'no checksum provided').error };
    let fromChecksum = null;
    if (hasChecksum) {
        const a = normalizeOne(input.checksum);
        if (!a.ok) return { ok: false, error: a.error };
        fromChecksum = a.checksum;
    }
    let fromSha = null;
    if (hasSha256) {
        if (typeof input.sha256 !== 'string') return { ok: false, error: makeError('INVALID_CHECKSUM', 'sha256 must be a hex string').error };
        const a = normalizeOne(input.sha256);
        if (!a.ok) return { ok: false, error: a.error };
        fromSha = a.checksum;
    }
    if (fromChecksum && fromSha) {
        if (fromChecksum.algo !== fromSha.algo || fromChecksum.value !== fromSha.value) {
            return { ok: false, error: makeError('CONFLICTING_PARAMS', 'checksum and sha256 disagree', { checksum: fromChecksum, sha256: fromSha }).error };
        }
    }
    return { ok: true, checksum: fromChecksum || fromSha };
}

export function normalizeVerifyMode({ verify } = {}) {
    if (verify === undefined || verify === null) return { ok: true, mode: 'on-demand' };
    if (!VERIFY_MODES.has(verify)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'verify must be on-demand or always', { field: 'verify', value: verify }).error };
    return { ok: true, mode: verify };
}

function wildcardMatch(pattern, value) {
    if (typeof pattern !== 'string' || typeof value !== 'string') return false;
    const escaped = pattern.replace(/[.+^$\{\}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp('^' + escaped + '$', 'i').test(value);
}

function hostMatches(host, patterns) {
    if (typeof host !== 'string' || host.trim() === '') return false;
    const h = host.toLowerCase();
    return patterns.some((pat) => {
        if (typeof pat !== 'string' || pat === '') return false;
        const p = pat.toLowerCase();
        if (p.startsWith('*.')) {
            const suffix = p.slice(1);
            return h.endsWith(suffix) && h.length > suffix.length;
        }
        return wildcardMatch(p, h);
    });
}

function nonEmptyBindingValue(v) {
    if (v === null || v === undefined) return false;
    if (typeof v === 'string') return v.trim() !== '';
    if (typeof v === 'number') return Number.isFinite(v);
    if (typeof v === 'boolean') return true;
    if (Array.isArray(v)) return v.length > 0;
    if (isObject(v)) return Object.keys(v).length > 0;
    return false;
}

function validateTrustPolicy(trustPolicy) {
    if (!isObject(trustPolicy) || !Array.isArray(trustPolicy.sources)) {
        return makeError('INVALID_ARGUMENT', 'trustPolicy must be an object with a sources array');
    }
    for (let i = 0; i < trustPolicy.sources.length; i++) {
        const s = trustPolicy.sources[i];
        if (!isObject(s) || typeof s.id !== 'string' || s.id === '' || !Array.isArray(s.hosts) || s.hosts.length === 0 || s.hosts.some((h) => typeof h !== 'string' || h === '')) {
            return makeError('INVALID_ARGUMENT', 'trustPolicy source entry is invalid', { index: i });
        }
        if (s.apiEndpoints !== undefined && (!Array.isArray(s.apiEndpoints) || s.apiEndpoints.some((e) => typeof e !== 'string' || e === ''))) {
            return makeError('INVALID_ARGUMENT', 'trustPolicy apiEndpoints must be an array of strings', { index: i });
        }
        if (s.requireTls !== undefined && s.requireTls !== true) {
            return makeError('INVALID_ARGUMENT', 'trustPolicy requireTls, when present, must be true', { index: i });
        }
        if (s.requiredBindingFields !== undefined && (!Array.isArray(s.requiredBindingFields) || s.requiredBindingFields.some((f) => typeof f !== 'string' || f === ''))) {
            return makeError('INVALID_ARGUMENT', 'trustPolicy requiredBindingFields must be an array of strings', { index: i });
        }
    }
    return { ok: true };
}

export function isTrustedUpstreamDigest({ digest, trustPolicy } = {}) {
    const policyCheck = validateTrustPolicy(trustPolicy);
    if (!policyCheck.ok) return policyCheck;
    const untrusted = (reason) => ({ ok: true, trusted: false, level: 'upstream_unverified', reason });
    if (!isObject(digest)) return untrusted('digest_invalid');
    const checksum = normalizeChecksum({ checksum: { algo: digest.algo, value: digest.value } });
    if (!checksum.ok) return untrusted('digest_invalid');
    const prov = digest.provenance;
    if (!isObject(prov)) return untrusted('provenance_missing');
    if (typeof prov.sourceId !== 'string' || prov.sourceId === '') return untrusted('source_id_missing');
    const source = trustPolicy.sources.find((s) => s.id === prov.sourceId);
    if (!source) return untrusted('source_not_in_trust_policy');
    if (!hostMatches(prov.host, source.hosts)) return untrusted('host_not_allowed');
    if (Array.isArray(source.apiEndpoints) && source.apiEndpoints.length > 0) {
        if (typeof prov.apiEndpoint !== 'string' || !source.apiEndpoints.some((pat) => wildcardMatch(pat, prov.apiEndpoint))) {
            return untrusted('api_endpoint_not_allowed');
        }
    }
    if (prov.tlsVerified !== true) return untrusted('tls_not_verified');
    const binding = prov.artifactBinding;
    if (!isObject(binding)) return untrusted('artifact_binding_missing');
    const required = source.requiredBindingFields || [];
    for (const field of required) {
        if (!Object.prototype.hasOwnProperty.call(binding, field) || !nonEmptyBindingValue(binding[field])) {
            return untrusted('artifact_binding_incomplete');
        }
    }
    return { ok: true, trusted: true, level: 'upstream_official', reason: 'trusted_source_and_binding' };
}

export function decideVerificationPlan({ checksum, sha256, verify, upstreamDigest, trustPolicy } = {}) {
    const verifyRes = normalizeVerifyMode({ verify });
    if (!verifyRes.ok) return verifyRes;
    const mode = verifyRes.mode;
    const hasRequest = (checksum !== undefined && checksum !== null) || (sha256 !== undefined && sha256 !== null);
    let requestChecksum = null;
    if (hasRequest) {
        const norm = normalizeChecksum({ checksum, sha256 });
        if (!norm.ok) return norm;
        requestChecksum = norm.checksum;
    }
    let upstream = null;
    let upstreamRejectedReason = null;
    if (upstreamDigest !== undefined && upstreamDigest !== null) {
        const trust = isTrustedUpstreamDigest({ digest: upstreamDigest, trustPolicy });
        if (!trust.ok) return trust;
        if (trust.trusted) {
            const norm = normalizeChecksum({ checksum: { algo: upstreamDigest.algo, value: upstreamDigest.value } });
            if (!norm.ok) return norm;
            upstream = norm.checksum;
        } else {
            upstreamRejectedReason = trust.reason;
        }
    }
    if (requestChecksum) {
        return { ok: true, plan: {
            required: true,
            algo: requestChecksum.algo,
            expected: requestChecksum.value,
            expectedSource: 'request',
            trustLevel: 'request',
            weakAlgo: requestChecksum.weakAlgo,
            computeDigest: true
        } };
    }
    if (upstream) {
        return { ok: true, plan: {
            required: true,
            algo: upstream.algo,
            expected: upstream.value,
            expectedSource: 'upstream_official',
            trustLevel: 'upstream_official',
            weakAlgo: upstream.weakAlgo,
            computeDigest: true
        } };
    }
    const trustLevel = upstreamRejectedReason ? 'upstream_unverified' : 'none';
    if (mode === 'always') {
        return { ok: true, plan: {
            required: false,
            algo: 'sha256',
            expected: null,
            expectedSource: null,
            trustLevel,
            weakAlgo: false,
            computeDigest: true,
            note: 'no trusted expected checksum; computed digest cannot be reported as verified'
        } };
    }
    const plan = {
        required: false,
        algo: null,
        expected: null,
        expectedSource: null,
        trustLevel,
        weakAlgo: false,
        computeDigest: false
    };
    if (upstreamRejectedReason) plan.note = 'upstream digest rejected by trust policy: ' + upstreamRejectedReason;
    return { ok: true, plan };
}

function equalHexConstantTime(a, b) {
    let diff = a.length ^ b.length;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
        const ca = i < a.length ? a.charCodeAt(i) : 0;
        const cb = i < b.length ? b.charCodeAt(i) : 0;
        diff |= ca ^ cb;
    }
    return diff === 0;
}

export function compareDigest({ algo, expected, actual } = {}) {
    if (typeof algo !== 'string') return { ok: false, error: makeError('INVALID_CHECKSUM', 'algo must be a string').error };
    const a = normalizeAlgo(algo);
    if (!a.ok) return { ok: false, error: a.error };
    const e = normalizeHex(a.algo, expected);
    if (!e.ok) return { ok: false, error: e.error };
    const c = normalizeHex(a.algo, actual);
    if (!c.ok) return { ok: false, error: c.error };
    const match = equalHexConstantTime(e.value, c.value);
    return { ok: true, match, status: match ? 'verified' : 'mismatch', weakAlgo: CHECKSUM_ALGOS[a.algo].weak, algo: a.algo, expected: e.value, actual: c.value };
}

export function formatVerification({ algo, expected, actual, status, expectedSource, trustLevel, weakAlgo, verifiedAt } = {}) {
    const safeStatus = VERIFY_STATUSES.has(status) ? status : 'unverified';
    const weak = weakAlgo !== undefined ? Boolean(weakAlgo) : Boolean(algo && CHECKSUM_ALGOS[algo] && CHECKSUM_ALGOS[algo].weak);
    const exp = expected === undefined ? null : expected;
    const act = actual === undefined ? null : actual;
    const src = expectedSource === undefined ? null : expectedSource;
    const lvl = trustLevel === undefined ? 'none' : trustLevel;
    const trustedSource = src === 'request' || lvl === 'upstream_official';
    const hasDigests = typeof exp === 'string' && exp.length > 0 && typeof act === 'string' && act.length > 0;
    let finalStatus = safeStatus;
    let verified = false;
    if (safeStatus === 'verified' && trustedSource && hasDigests) {
        const eNorm = exp.trim().toLowerCase();
        const aNorm = act.trim().toLowerCase();
        if (eNorm === aNorm) verified = true;
        else finalStatus = 'mismatch';
    }
    return {
        verified,
        verification: {
            status: finalStatus,
            algo: algo === undefined ? null : algo,
            expected: exp,
            actual: act,
            expectedSource: src,
            trustLevel: lvl,
            weakAlgo: weak,
            verifiedAt: verifiedAt === undefined ? null : verifiedAt
        }
    };
}