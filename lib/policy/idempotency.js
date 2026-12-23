/**
 * Phase 0 idempotency, task parameter compatibility and reuse policy.
 * Pure functions only: lexical path/URL normalization, no fs/clock/network.
 */
import path from 'node:path';
import { makeError } from './errors.js';
import { resolveConflictRequest } from './conflict.js';
import { normalizeChecksum, normalizeVerifyMode } from './checksum.js';
import { resolveTaskTimeoutMs } from './timeouts.js';

export const ACTIVE_STATES = Object.freeze(['queued', 'inspecting', 'probing', 'running', 'verifying', 'recovering']);
export const TERMINAL_STATES = Object.freeze(['completed', 'failed', 'canceled']);
export const ALL_STATES = Object.freeze(['queued', 'inspecting', 'probing', 'running', 'verifying', 'completed', 'failed', 'canceled', 'interrupted', 'recovering']);

const ACTIVE_SET = new Set(ACTIVE_STATES);
const TERMINAL_SET = new Set(TERMINAL_STATES);
const ALL_SET = new Set(ALL_STATES);

function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function platformOf(platform) {
    if (platform === undefined) return process.platform === 'win32' ? 'win32' : 'posix';
    return platform === 'win32' || platform === 'posix' ? platform : null;
}

export function isActiveState(state) {
    return typeof state === 'string' && ACTIVE_SET.has(state);
}

export function isTerminalState(state) {
    return typeof state === 'string' && TERMINAL_SET.has(state);
}

export function isNonTerminalState(state) {
    return typeof state === 'string' && ALL_SET.has(state) && !TERMINAL_SET.has(state);
}

export function canonicalizeUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
        return { ok: false, error: makeError('INVALID_URL', 'url must be a non-empty string').error };
    }
    // WHATWG URL strips ASCII tabs/newlines and trims C0/space around the input.
    const raw = rawUrl.replace(/[\t\n\r]/g, '').trim();
    let u;
    try {
        u = new URL(raw);
    } catch {
        return { ok: false, error: makeError('INVALID_URL', 'invalid URL').error };
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { ok: false, error: makeError('INVALID_URL', 'only http and https URLs are supported', { protocol: u.protocol }).error };
    }
    // new URL is used ONLY for validation and for scheme/host/default-port/
    // userinfo normalization. Its .pathname resolves dot segments (/a/../b)
    // and rewrites backslashes, so the raw path and raw query are taken from
    // the input string instead: path case, trailing slash, percent-encoding,
    // repeated slashes, dot segments, query order, duplicate keys and
    // signature/token values are all preserved byte-for-byte.
    let rawPath;
    let rawQuery = '';
    const schemeIdx = raw.indexOf('://');
    if (schemeIdx > 0) {
        const hashIdx = raw.indexOf('#');
        const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
        const authorityStart = schemeIdx + 3;
        let authorityEnd = beforeHash.length;
        for (let i = authorityStart; i < beforeHash.length; i++) {
            const ch = beforeHash[i];
            if (ch === '/' || ch === '?' || ch === '\\') { authorityEnd = i; break; }
        }
        const rest = beforeHash.slice(authorityEnd);
        if (rest.startsWith('/') || rest.startsWith('\\')) {
            const qIdx = rest.indexOf('?');
            rawPath = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
            rawQuery = qIdx >= 0 ? rest.slice(qIdx) : '';
        } else if (rest.startsWith('?')) {
            rawPath = u.pathname;
            rawQuery = rest;
        } else {
            rawPath = u.pathname;
        }
    } else {
        rawPath = u.pathname;
        rawQuery = u.search;
    }
    let auth = '';
    if (u.username !== '' || u.password !== '') {
        auth = u.username + (u.password !== '' ? ':' + u.password : '') + '@';
    }
    const value = u.protocol + '//' + auth + u.host + rawPath + rawQuery;
    return { ok: true, value };
}

function filenameFromUrl(url) {
    if (typeof url !== 'string' || url.trim() === '') return null;
    let u;
    try {
        u = new URL(url);
    } catch {
        return null;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const parts = u.pathname.split('/');
    let name = parts.pop() || '';
    try { name = decodeURIComponent(name); } catch { /* keep raw name */ }
    name = name.replace(/[\\/]/g, '_');
    if (name === '' || name === '.' || name === '..') return 'download.bin';
    return name;
}

export function canonicalizeDestLexical({ dest, destDir, url, platform } = {}) {
    const plat = platformOf(platform);
    if (!plat) return { ok: false, error: makeError('INVALID_ARGUMENT', 'platform must be win32 or posix', { field: 'platform', value: platform }).error };
    if (dest !== undefined && dest !== null && typeof dest !== 'string') {
        return { ok: false, error: makeError('INVALID_ARGUMENT', 'dest must be a string', { field: 'dest' }).error };
    }
    if (destDir !== undefined && destDir !== null && typeof destDir !== 'string') {
        return { ok: false, error: makeError('INVALID_ARGUMENT', 'destDir must be a string', { field: 'destDir' }).error };
    }
    if (url !== undefined && url !== null && typeof url !== 'string') {
        return { ok: false, error: makeError('INVALID_ARGUMENT', 'url must be a string', { field: 'url' }).error };
    }
    const p = plat === 'win32' ? path.win32 : path.posix;
    const hasDest = typeof dest === 'string' && dest.trim() !== '';
    const hasDestDir = typeof destDir === 'string' && destDir.trim() !== '';
    let combined;
    if (hasDest) {
        combined = dest;
        if (!p.isAbsolute(combined) && hasDestDir) combined = p.join(destDir, combined);
    } else {
        if (!hasDestDir) {
            return { ok: false, error: makeError('INVALID_ARGUMENT', 'dest or destDir is required').error };
        }
        const fname = filenameFromUrl(url);
        if (!fname) return { ok: false, error: makeError('INVALID_URL', 'cannot derive destination filename from url').error };
        combined = p.join(destDir, fname);
    }
    if (combined.includes('\0')) return { ok: false, error: makeError('INVALID_ARGUMENT', 'path contains NUL').error };
    if (!p.isAbsolute(combined)) {
        return { ok: false, error: makeError('INVALID_ARGUMENT', 'destination path must be absolute after lexical resolution', { path: combined }).error };
    }
    if (plat === 'win32') {
        let s = combined.replace(/\//g, '\\');
        if (/^\\\\\?\\UNC\\/i.test(s)) s = '\\\\' + s.slice(8);
        else if (/^\\\\\?\\[a-zA-Z]:\\/.test(s)) s = s.slice(4);
        if (/[<>"|?*\x00-\x1f]/.test(s)) {
            return { ok: false, error: makeError('INVALID_ARGUMENT', 'path contains characters invalid on Windows', { path: combined }).error };
        }
        s = p.normalize(s);
        // Drive root c:\ is kept; other trailing separators removed.
        if (s.length > 3 && s.endsWith('\\') && !/^[a-zA-Z]:\\$/.test(s) && !/^\\\\[^\\]+\\[^\\]+\\$/.test(s)) {
            s = s.replace(/\\+$/g, '');
        }
        return { ok: true, value: s.toLowerCase() };
    }
    let s = path.posix.normalize(combined);
    if (s.length > 1 && s.endsWith('/')) s = s.replace(/\/+$/g, '');
    return { ok: true, value: s };
}

export function buildIdempotencyKey({ sessionId, urlCanonical, destCanonical } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, error: makeError('INVALID_ARGUMENT', 'sessionId is required', { field: 'sessionId' }).error };
    if (typeof urlCanonical !== 'string' || urlCanonical === '') return { ok: false, error: makeError('INVALID_ARGUMENT', 'urlCanonical is required', { field: 'urlCanonical' }).error };
    if (typeof destCanonical !== 'string' || destCanonical === '') return { ok: false, error: makeError('INVALID_ARGUMENT', 'destCanonical is required', { field: 'destCanonical' }).error };
    return { ok: true, key: JSON.stringify([sessionId, urlCanonical, destCanonical]) };
}

export function normalizeTaskParams({ request, config, platform } = {}) {
    if (!isObject(request)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'request must be an object').error };
    if (config !== undefined && !isObject(config)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'config must be an object').error };
    const cfg = config || {};
    if (typeof request.sessionId !== 'string' || request.sessionId === '') {
        return { ok: false, error: makeError('INVALID_ARGUMENT', 'sessionId is required', { field: 'sessionId' }).error };
    }
    const urlRes = canonicalizeUrl(request.url);
    if (!urlRes.ok) return urlRes;
    const effectiveDestDir = request.destDir !== undefined && request.destDir !== null ? request.destDir : cfg.destDir;
    const destRes = canonicalizeDestLexical({ dest: request.dest, destDir: effectiveDestDir, url: request.url, platform });
    if (!destRes.ok) return destRes;
    const keyRes = buildIdempotencyKey({ sessionId: request.sessionId, urlCanonical: urlRes.value, destCanonical: destRes.value });
    if (!keyRes.ok) return keyRes;

    let special = request.special;
    if (special === undefined || special === null || special === '') special = null;
    if (special !== null && special !== 'ytdlp' && special !== 'git') {
        return { ok: false, error: makeError('INVALID_ARGUMENT', 'special must be ytdlp, git, or null', { field: 'special', value: request.special }).error };
    }

    let mirrors = request.mirrors;
    if (mirrors === undefined || mirrors === null) mirrors = cfg.mirrors === undefined || cfg.mirrors === null ? true : cfg.mirrors;
    if (typeof mirrors !== 'boolean') return { ok: false, error: makeError('INVALID_ARGUMENT', 'mirrors must be a boolean', { field: 'mirrors' }).error };

    const refreshBaseline = Boolean(request.refreshBaseline === undefined || request.refreshBaseline === null ? false : request.refreshBaseline);

    const timeoutRes = resolveTaskTimeoutMs({ timeoutMs: request.timeoutMs, config: cfg });
    if (!timeoutRes.ok) return timeoutRes;

    const configDefault = isObject(cfg.download) && cfg.download.conflictPolicy !== undefined
        ? cfg.download.conflictPolicy
        : (cfg.conflictPolicy !== undefined ? cfg.conflictPolicy : undefined);
    const conflictRes = resolveConflictRequest({ onConflict: request.onConflict, overwrite: request.overwrite, configDefault });
    if (!conflictRes.ok) return conflictRes;

    let checksum = null;
    if ((request.checksum !== undefined && request.checksum !== null) || (request.sha256 !== undefined && request.sha256 !== null)) {
        const cRes = normalizeChecksum({ checksum: request.checksum, sha256: request.sha256 });
        if (!cRes.ok) return cRes;
        checksum = cRes.checksum;
    }
    const verifyRes = normalizeVerifyMode({ verify: request.verify });
    if (!verifyRes.ok) return verifyRes;

    return {
        ok: true,
        key: {
            sessionId: request.sessionId,
            urlCanonical: urlRes.value,
            destCanonical: destRes.value,
            idempotencyKey: keyRes.key
        },
        content: {
            special,
            checksum,
            mirrors
        },
        execution: {
            timeoutMs: timeoutRes.value,
            onConflict: conflictRes.policy,
            onConflictSource: conflictRes.source
        },
        verify: verifyRes.mode,
        refreshBaseline
    };
}

function checksumFingerprint(c) {
    if (c === undefined || c === null) return null;
    if (typeof c === 'string') return 'sha256:' + c.trim().toLowerCase();
    if (isObject(c)) return String(c.algo || '').toLowerCase() + ':' + String(c.value || '').trim().toLowerCase();
    return String(c);
}

function viewFields(p) {
    const key = isObject(p.key) ? p.key : {};
    const content = isObject(p.content) ? p.content : {};
    const exec = isObject(p.execution) ? p.execution : {};
    return {
        sessionId: key.sessionId !== undefined ? key.sessionId : p.sessionId,
        urlCanonical: key.urlCanonical !== undefined ? key.urlCanonical : p.urlCanonical,
        destCanonical: key.destCanonical !== undefined ? key.destCanonical : p.destCanonical,
        special: content.special !== undefined ? content.special : p.special,
        checksum: content.checksum !== undefined ? content.checksum : p.checksum,
        mirrors: content.mirrors !== undefined ? content.mirrors : p.mirrors,
        verify: p.verify !== undefined ? p.verify : 'on-demand',
        refreshBaseline: p.refreshBaseline !== undefined ? Boolean(p.refreshBaseline) : false,
        timeoutMs: exec.timeoutMs !== undefined ? exec.timeoutMs : p.timeoutMs,
        onConflict: exec.onConflict !== undefined ? exec.onConflict : p.onConflict
    };
}

function normSpecial(v) {
    return v === undefined || v === null || v === '' ? null : v;
}

export function compareTaskParams({ existing, incoming, scope } = {}) {
    if (!isObject(existing) || !isObject(incoming)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'existing and incoming must be objects').error };
    if (scope !== 'active' && scope !== 'completed') return { ok: false, error: makeError('INVALID_ARGUMENT', 'scope must be active or completed', { field: 'scope', value: scope }).error };
    const a = viewFields(existing);
    const b = viewFields(incoming);
    const differing = [];
    const check = (name, left, right) => { if (left !== right) differing.push(name); };
    check('key.sessionId', a.sessionId, b.sessionId);
    check('key.urlCanonical', a.urlCanonical, b.urlCanonical);
    check('key.destCanonical', a.destCanonical, b.destCanonical);
    check('content.special', normSpecial(a.special), normSpecial(b.special));
    check('content.checksum', checksumFingerprint(a.checksum), checksumFingerprint(b.checksum));
    check('content.mirrors', a.mirrors === undefined ? null : Boolean(a.mirrors), b.mirrors === undefined ? null : Boolean(b.mirrors));
    check('verify', a.verify === undefined ? 'on-demand' : a.verify, b.verify === undefined ? 'on-demand' : b.verify);
    check('refreshBaseline', Boolean(a.refreshBaseline), Boolean(b.refreshBaseline));
    if (scope === 'active') {
        check('execution.timeoutMs', a.timeoutMs, b.timeoutMs);
        check('execution.onConflict', a.onConflict, b.onConflict);
    }
    return { ok: true, compatible: differing.length === 0, differing };
}

function ttlDaysOf(config) {
    const idem = isObject(config) && isObject(config.idempotency) ? config.idempotency : {};
    if (idem.reuseCompleted === false) return 0;
    const days = idem.completedTtlDays === undefined || idem.completedTtlDays === null ? 30 : idem.completedTtlDays;
    return days;
}

function completedAtMs(task) {
    const v = task ? task.completedAt : undefined;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v !== '') {
        const parsed = Date.parse(v);
        if (Number.isFinite(parsed)) return parsed;
    }
    return null;
}

function mergeExistingView(existing) {
    if (!isObject(existing)) return existing;
    if (isObject(existing.params)) {
        return {
            ...existing.params,
            sessionId: existing.params.sessionId !== undefined ? existing.params.sessionId : existing.sessionId,
            urlCanonical: existing.params.urlCanonical !== undefined ? existing.params.urlCanonical : existing.urlCanonical,
            destCanonical: existing.params.destCanonical !== undefined ? existing.params.destCanonical : existing.destCanonical
        };
    }
    return existing;
}

export function decideReuse({ existing, incoming, now, config, platform } = {}) {
    if (typeof now !== 'number' || !Number.isFinite(now)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'now must be epoch milliseconds').error };
    if (!isObject(incoming)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'incoming must be an object').error };
    if (existing !== undefined && existing !== null && !isObject(existing)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'existing must be an object or null').error };
    if (config !== undefined && !isObject(config)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'config must be an object').error };

    let incomingParams;
    if (isObject(incoming.key) && isObject(incoming.content) && isObject(incoming.execution)) {
        incomingParams = incoming;
    } else {
        const norm = normalizeTaskParams({ request: incoming, config, platform });
        if (!norm.ok) return norm;
        incomingParams = { ...norm, force: incoming.force, reverify: incoming.reverify, executionMode: incoming.executionMode, waitBudgetMs: incoming.waitBudgetMs };
    }
    const force = Boolean(incoming.force !== undefined ? incoming.force : incomingParams.force);
    const reverify = Boolean(incoming.reverify !== undefined ? incoming.reverify : incomingParams.reverify);

    if (!existing) return { ok: true, action: 'create_new', reason: 'no_existing' };
    if (!ALL_SET.has(existing.state)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'existing.state is invalid', { state: existing.state }).error };

    const incomingKey = isObject(incomingParams.key) ? incomingParams.key.idempotencyKey : incomingParams.idempotencyKey;
    if (existing.idempotencyKey && incomingKey && existing.idempotencyKey !== incomingKey) {
        return { ok: true, action: 'create_new', reason: 'key_mismatch' };
    }
    const existingView = mergeExistingView(existing);
    const taskId = existing.taskId;
    const activeCmp = () => compareTaskParams({ existing: existingView, incoming: incomingParams, scope: 'active' });

    if (['queued', 'inspecting', 'probing', 'running', 'verifying'].includes(existing.state)) {
        if (reverify) return { ok: true, action: 'reject', taskId, reason: 'task_not_completed', errorCode: 'TASK_ALREADY_ACTIVE' };
        if (force) return { ok: true, action: 'reject', taskId, reason: 'task_already_active', errorCode: 'TASK_ALREADY_ACTIVE' };
        const cmp = activeCmp();
        if (!cmp.ok) return cmp;
        if (cmp.compatible) return { ok: true, action: 'reuse_active', taskId, reason: 'task_active' };
        return { ok: true, action: 'param_conflict', taskId, reason: 'parameter_mismatch', errorCode: 'TASK_PARAMETER_CONFLICT', differing: cmp.differing };
    }
    if (existing.state === 'recovering') {
        if (reverify) return { ok: true, action: 'reject', taskId, reason: 'task_not_completed', errorCode: 'TASK_ALREADY_ACTIVE' };
        if (force) return { ok: true, action: 'reject', taskId, reason: 'task_already_active', errorCode: 'TASK_ALREADY_ACTIVE' };
        const cmp = activeCmp();
        if (!cmp.ok) return cmp;
        if (cmp.compatible) return { ok: true, action: 'await_recovery', taskId, reason: 'task_recovering' };
        return { ok: true, action: 'param_conflict', taskId, reason: 'parameter_mismatch', errorCode: 'TASK_PARAMETER_CONFLICT', differing: cmp.differing };
    }
    if (existing.state === 'interrupted') {
        if (reverify) return { ok: true, action: 'reject', taskId, reason: 'task_not_completed', errorCode: 'TASK_RECOVERY_PENDING' };
        if (force) return { ok: true, action: 'reject', taskId, reason: 'task_recovery_pending', errorCode: 'TASK_RECOVERY_PENDING' };
        const cmp = activeCmp();
        if (!cmp.ok) return cmp;
        if (cmp.compatible) return { ok: true, action: 'await_recovery', taskId, reason: 'task_interrupted' };
        return { ok: true, action: 'param_conflict', taskId, reason: 'parameter_mismatch', errorCode: 'TASK_PARAMETER_CONFLICT', differing: cmp.differing };
    }
    if (existing.state === 'completed') {
        // reverify is NOT reuse: TTL (and reuse-disabled state) must never turn
        // it into create_new/download. Control conflicts are rejected, param
        // mismatches are conflicts, and otherwise it is a reverify candidate.
        if (reverify) {
            if (force) return { ok: true, action: 'reject', taskId, reason: 'conflicting_force_reverify', errorCode: 'CONFLICTING_PARAMS' };
            if (incomingParams.refreshBaseline === true) {
                return { ok: true, action: 'reject', taskId, reason: 'refresh_baseline_not_applicable_for_reverify', errorCode: 'CONFLICTING_PARAMS' };
            }
            const revCmp = compareTaskParams({ existing: existingView, incoming: incomingParams, scope: 'completed' });
            if (!revCmp.ok) return revCmp;
            if (!revCmp.compatible) {
                return { ok: true, action: 'param_conflict', taskId, reason: 'parameter_mismatch', errorCode: 'TASK_PARAMETER_CONFLICT', differing: revCmp.differing };
            }
            return { ok: true, action: 'reuse_completed', taskId, reason: 'reverify_candidate' };
        }
        if (force) return { ok: true, action: 'create_new', taskId, reason: 'force' };
        if (incomingParams.refreshBaseline === true) return { ok: true, action: 'create_new', taskId, reason: 'refresh_baseline' };
        const cmp = compareTaskParams({ existing: existingView, incoming: incomingParams, scope: 'completed' });
        if (!cmp.ok) return cmp;
        if (!cmp.compatible) return { ok: true, action: 'create_new', taskId, reason: 'parameters_incompatible', differing: cmp.differing };
        const days = ttlDaysOf(config);
        if (!(typeof days === 'number' && Number.isFinite(days) && days > 0)) return { ok: true, action: 'create_new', taskId, reason: 'reuse_disabled' };
        const done = completedAtMs(existing);
        if (done === null) return { ok: true, action: 'create_new', taskId, reason: 'completed_at_unavailable' };
        if (now - done >= days * 86400000) return { ok: true, action: 'create_new', taskId, reason: 'reuse_expired' };
        return { ok: true, action: 'reuse_completed', taskId, reason: 'completed_reuse_candidate' };
    }
    if (existing.state === 'failed' || existing.state === 'canceled') {
        return { ok: true, action: 'create_new', taskId, reason: 'terminal_' + existing.state };
    }
    return { ok: false, error: makeError('INVALID_ARGUMENT', 'unsupported existing state', { state: existing.state }).error };
}

function dedupe(list) {
    return [...new Set(list)];
}

export function compareIdentity({ expected, actual } = {}) {
    if (!isObject(expected) || !isObject(actual)) return { ok: true, match: false, reasons: ['identity_unavailable'] };
    const reasons = [];
    if ((expected.presence !== undefined && expected.presence !== 'regular_file') || (actual.presence !== undefined && actual.presence !== 'regular_file')) {
        reasons.push('not_regular');
    }
    const reliable = expected.reliable === true && actual.reliable === true;
    const fileIdAvailable = expected.fileIdAvailable === true && actual.fileIdAvailable === true;
    if (!reliable) reasons.push('identity_unavailable');
    if (!fileIdAvailable) reasons.push('file_id_unavailable');
    const sizeOk = typeof expected.size === 'number' && Number.isFinite(expected.size) && typeof actual.size === 'number' && Number.isFinite(actual.size);
    const mtimeOk = typeof expected.mtimeMs === 'number' && Number.isFinite(expected.mtimeMs) && typeof actual.mtimeMs === 'number' && Number.isFinite(actual.mtimeMs);
    const idOk = expected.fileId !== undefined && expected.fileId !== null && expected.fileId !== '' && actual.fileId !== undefined && actual.fileId !== null && actual.fileId !== '';
    if (!sizeOk || !mtimeOk) reasons.push('identity_unavailable');
    if (!idOk) reasons.push('file_id_unavailable');
    if (sizeOk && expected.size !== actual.size) reasons.push('size_mismatch');
    if (mtimeOk && expected.mtimeMs !== actual.mtimeMs) reasons.push('mtime_mismatch');
    if (idOk && String(expected.fileId) !== String(actual.fileId)) reasons.push('file_id_mismatch');
    if (expected.changeTimeAvailable === true && actual.changeTimeAvailable === true) {
        if (expected.changeTimeMs !== actual.changeTimeMs) reasons.push('change_time_mismatch');
    }
    const uniq = dedupe(reasons);
    return { ok: true, match: uniq.length === 0, reasons: uniq };
}

export function evaluateIdentityStability({ before, after } = {}) {
    if (!isObject(before) || !isObject(after)) return { ok: true, stable: false, reasons: ['identity_unavailable'] };
    const reasons = [];
    for (const snap of [before, after]) {
        if (snap.presence !== 'regular_file') reasons.push('not_regular');
        if (snap.reliable !== true) reasons.push('identity_unavailable');
        if (snap.fileIdAvailable !== true || snap.fileId === undefined || snap.fileId === null || snap.fileId === '') reasons.push('file_id_unavailable');
        if (snap.changeTimeAvailable !== true || typeof snap.changeTimeMs !== 'number' || !Number.isFinite(snap.changeTimeMs)) reasons.push('change_time_unavailable');
        if (snap.handleMatchesPath !== true) reasons.push('path_handle_mismatch');
        if (typeof snap.size !== 'number' || !Number.isFinite(snap.size) || typeof snap.mtimeMs !== 'number' || !Number.isFinite(snap.mtimeMs)) reasons.push('identity_unavailable');
    }
    const changed = [];
    if (before.size !== after.size) changed.push('size_mismatch');
    if (before.mtimeMs !== after.mtimeMs) changed.push('mtime_mismatch');
    if (String(before.fileId) !== String(after.fileId)) changed.push('file_id_mismatch');
    if (before.changeTimeMs !== after.changeTimeMs) changed.push('change_time_mismatch');
    if (changed.length > 0) {
        reasons.push('changed_during_verification');
        reasons.push(...changed);
    }
    const uniq = dedupe(reasons);
    return { ok: true, stable: uniq.length === 0, reasons: uniq };
}

export function evaluateCompletedReuse({ task, incoming, fileIdentity, verification, now, config } = {}) {
    if (!isObject(task)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'task must be an object').error };
    if (typeof now !== 'number' || !Number.isFinite(now)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'now must be epoch milliseconds').error };
    if (incoming !== undefined && !isObject(incoming)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'incoming must be an object').error };
    if (config !== undefined && !isObject(config)) return { ok: false, error: makeError('INVALID_ARGUMENT', 'config must be an object').error };
    let inParams = incoming || {};
    if (!isObject(inParams.content) || !isObject(inParams.key)) {
        if (inParams.url !== undefined || inParams.sessionId !== undefined) {
            const norm = normalizeTaskParams({ request: inParams, config, platform: process.platform === 'win32' ? 'win32' : 'posix' });
            if (!norm.ok) return norm;
            inParams = { ...norm, force: inParams.force, reverify: inParams.reverify };
        }
    }
    const force = Boolean(inParams.force === true);
    const reverify = Boolean(inParams.reverify === true);
    const refreshBaseline = inParams.refreshBaseline === true;
    const ttlOk = (() => {
        const days = ttlDaysOf(config);
        if (!(typeof days === 'number' && Number.isFinite(days) && days > 0)) return false;
        const done = completedAtMs(task);
        return done !== null && now - done < days * 86400000;
    })();
    let verificationOk = false;
    let verificationReason = null;
    const stored = isObject(verification) ? verification : (isObject(task.verification) ? task.verification : {});
    const incomingChecksum = isObject(inParams.content) ? inParams.content.checksum : inParams.checksum;
    const trustedStoredVerified = stored.status === 'verified' &&
        (stored.expectedSource === 'request' || stored.expectedSource === 'upstream_official' || stored.trustLevel === 'upstream_official') &&
        typeof stored.expected === 'string' && stored.expected.length > 0 &&
        typeof stored.actual === 'string' && stored.actual.length > 0 &&
        stored.expected.trim().toLowerCase() === stored.actual.trim().toLowerCase();
    if (incomingChecksum !== undefined && incomingChecksum !== null) {
        const fpIn = checksumFingerprint(incomingChecksum);
        const fpStored = stored && stored.algo && stored.expected ? String(stored.algo).toLowerCase() + ':' + String(stored.expected).trim().toLowerCase() : checksumFingerprint(stored);
        if (trustedStoredVerified && fpStored === fpIn) verificationOk = true;
        else { verificationOk = false; verificationReason = 'reuse_verify_required'; }
    } else if (inParams.verify === 'always') {
        // computed/not_requested/unverified/size_only are NOT sufficient when
        // the caller asks for verification, even without an expected digest.
        if (trustedStoredVerified) verificationOk = true;
        else { verificationOk = false; verificationReason = 'reuse_verify_required'; }
    } else if (stored.status === 'mismatch') {
        verificationOk = false;
        verificationReason = 'reuse_verify_failed';
    } else {
        verificationOk = true;
    }

    let identityCheck = 'not_checked';
    let identityReason = null;
    let artifactInfo;
    let presence = 'unknown';
    if (isObject(fileIdentity)) {
        presence = fileIdentity.presence !== undefined ? fileIdentity.presence : 'unknown';
        if (presence !== 'regular_file') {
            identityCheck = 'unavailable';
            identityReason = presence === 'missing' ? 'artifact_missing' : 'artifact_not_regular';
        } else {
            const expectedIdentity = isObject(task.artifact) && isObject(task.artifact.identity) ? task.artifact.identity : null;
            if (!expectedIdentity) {
                identityCheck = 'unavailable';
                identityReason = 'identity_unavailable';
            } else {
                const cmp = compareIdentity({ expected: expectedIdentity, actual: fileIdentity });
                if (cmp.match) identityCheck = 'match';
                else {
                    const unavailableReasons = ['identity_unavailable', 'file_id_unavailable', 'not_regular'];
                    identityCheck = cmp.reasons.some((r) => unavailableReasons.includes(r)) ? 'unavailable' : 'mismatch';
                    identityReason = 'reuse_identity_mismatch';
                }
            }
        }
        artifactInfo = { presence, identityCheck, checkedAt: fileIdentity.checkedAt === undefined ? null : fileIdentity.checkedAt };
    } else {
        artifactInfo = { presence: 'unknown', identityCheck: 'not_checked', checkedAt: null };
    }

    const resultBase = {
        ok: true,
        eligible: false,
        reason: 'eligible',
        identityCheck,
        verificationOk,
        ttlOk,
        requiresReverify: reverify,
        artifact: artifactInfo
    };
    let reason = null;
    const ensureTaskView = () => mergeExistingView(task);

    if (task.state !== 'completed') {
        reason = 'not_completed';
    } else if (reverify) {
        // reverify only rechecks the existing file. TTL, reuseEnabled state,
        // stored verification status and historical identity mismatches must
        // never turn it into a download/new-task decision. force and
        // refreshBaseline conflict with reverify and are rejected upstream.
        if (force || refreshBaseline) {
            reason = 'conflicting_control_params';
        } else {
            const cmp = compareTaskParams({ existing: ensureTaskView(), incoming: inParams, scope: 'completed' });
            if (!cmp.ok) return cmp;
            if (!cmp.compatible) reason = 'parameters_incompatible';
            else if (fileIdentity === undefined || fileIdentity === null) reason = 'identity_not_checked';
            else if (presence !== 'regular_file') reason = identityReason || 'artifact_not_regular';
            else reason = 'reverify_requested';
        }
    } else if (force) {
        reason = 'force';
    } else if (refreshBaseline) {
        reason = 'refresh_baseline';
    } else if (!ttlOk) {
        const days = ttlDaysOf(config);
        reason = (!(typeof days === 'number' && Number.isFinite(days) && days > 0)) ? 'reuse_disabled' : (completedAtMs(task) === null ? 'completed_at_unavailable' : 'reuse_expired');
    } else {
        const cmp = compareTaskParams({ existing: ensureTaskView(), incoming: inParams, scope: 'completed' });
        if (!cmp.ok) return cmp;
        if (!cmp.compatible) reason = 'parameters_incompatible';
        else if (!verificationOk) reason = verificationReason || 'reuse_verify_required';
        else if (fileIdentity === undefined || fileIdentity === null) reason = 'identity_not_checked';
        else if (presence !== 'regular_file') reason = identityReason || 'artifact_not_regular';
        else if (identityCheck !== 'match') reason = identityReason || 'reuse_identity_mismatch';
        else {
            reason = 'eligible';
            resultBase.eligible = true;
        }
    }
    if (reason !== null) resultBase.reason = reason;
    return resultBase;
}
