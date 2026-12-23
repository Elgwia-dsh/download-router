/**
 * Phase 0 conflict policy. Pure functions using node:path lexical helpers only.
 * No filesystem access; existence checks are injected via callbacks.
 */
import path from 'node:path';
import { makeError } from './errors.js';

const POLICIES = new Set(['fail', 'rename', 'overwrite']);
const ARTIFACT_TYPES = new Set(['file', 'directory', 'multi_file', 'unknown']);
const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function platformName(platform) {
    if (platform === undefined) return process.platform === 'win32' ? 'win32' : 'posix';
    return platform === 'win32' || platform === 'posix' ? platform : null;
}

export function resolveConflictRequest({ onConflict, overwrite, configDefault } = {}) {
    if (onConflict !== undefined && !POLICIES.has(onConflict)) {
        return makeError('INVALID_ARGUMENT', 'onConflict must be fail, rename, or overwrite', { field: 'onConflict', value: onConflict });
    }
    if (overwrite !== undefined && typeof overwrite !== 'boolean') {
        return makeError('INVALID_ARGUMENT', 'overwrite must be a boolean', { field: 'overwrite', value: overwrite });
    }
    if (configDefault !== undefined && !POLICIES.has(configDefault)) {
        return makeError('INVALID_ARGUMENT', 'configDefault must be fail, rename, or overwrite', { field: 'configDefault', value: configDefault });
    }
    if (onConflict !== undefined && overwrite !== undefined) {
        const consistent =
            (onConflict === 'overwrite' && overwrite === true) ||
            ((onConflict === 'fail' || onConflict === 'rename') && overwrite === false);
        if (!consistent) {
            return makeError('CONFLICTING_PARAMS', 'onConflict and overwrite conflict', { onConflict, overwrite });
        }
    }
    if (onConflict !== undefined) return { ok: true, policy: onConflict, source: 'explicit' };
    if (overwrite === true) return { ok: true, policy: 'overwrite', source: 'explicit-alias' };
    if (overwrite === false) return { ok: true, policy: 'fail', source: 'explicit-alias' };
    if (configDefault !== undefined) return { ok: true, policy: configDefault, source: 'config' };
    return { ok: true, policy: 'fail', source: 'default' };
}

export function classifyArtifactType({ outputs } = {}) {
    if (!Array.isArray(outputs)) return makeError('INVALID_ARGUMENT', 'outputs must be an array', { field: 'outputs' });
    let directories = 0;
    let files = 0;
    let uncertain = 0;
    for (let i = 0; i < outputs.length; i++) {
        const item = outputs[i];
        if (!isObject(item) || !['file', 'directory', 'other', 'unknown'].includes(item.kind)) {
            return makeError('INVALID_ARGUMENT', 'each output must have kind file, directory, other, or unknown', { field: 'outputs[' + i + ']' });
        }
        if (item.kind === 'directory') directories++;
        else if (item.kind === 'file') files++;
        else uncertain++;
    }
    if (directories > 0) return { ok: true, type: 'directory' };
    if (uncertain > 0) return { ok: true, type: 'unknown' };
    if (files >= 2) return { ok: true, type: 'multi_file' };
    if (files === 1) return { ok: true, type: 'file' };
    return { ok: true, type: 'unknown' };
}

export function validatePolicyForArtifact({ policy, artifactType } = {}) {
    if (!POLICIES.has(policy)) return makeError('INVALID_ARGUMENT', 'policy must be fail, rename, or overwrite', { field: 'policy', value: policy });
    if (!ARTIFACT_TYPES.has(artifactType)) return makeError('INVALID_ARGUMENT', 'artifactType is invalid', { field: 'artifactType', value: artifactType });
    if (policy === 'overwrite' && artifactType !== 'file') {
        const res = makeError('OVERWRITE_NOT_ALLOWED_FOR_DIRECTORY', 'overwrite is only allowed for a single regular file artifact', { artifactType, policy });
        res.error.suggestions = ['rename'];
        return res;
    }
    return { ok: true };
}

export function conflictError({ targetPath, artifactType, policy } = {}) {
    const suggestions = artifactType === 'file' ? ['rename', 'overwrite'] : ['rename'];
    const message = 'destination already exists: ' + String(targetPath);
    return {
        code: 'DESTINATION_EXISTS',
        message,
        details: { targetPath, artifactType, policy },
        suggestions
    };
}

function truncateUtf16(str, maxUnits) {
    let out = '';
    for (const ch of str) {
        if (out.length + ch.length > maxUnits) break;
        out += ch;
    }
    return out;
}

function truncateUtf8(str, maxBytes) {
    let out = '';
    let used = 0;
    for (const ch of str) {
        const bytes = Buffer.byteLength(ch, 'utf8');
        if (used + bytes > maxBytes) break;
        out += ch;
        used += bytes;
    }
    return out;
}

export function renameCandidate({ originalPath, index, platform } = {}) {
    if (typeof originalPath !== 'string' || originalPath.trim() === '' || originalPath.includes('\0')) {
        return makeError('INVALID_ARGUMENT', 'originalPath must be a non-empty string without NUL', { field: 'originalPath' });
    }
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 1) {
        return makeError('INVALID_ARGUMENT', 'index must be a positive integer', { field: 'index', value: index });
    }
    const plat = platformName(platform);
    if (!plat) return makeError('INVALID_ARGUMENT', 'platform must be win32 or posix', { field: 'platform', value: platform });
    const p = plat === 'win32' ? path.win32 : path.posix;
    const base = p.basename(originalPath);
    const dir = p.dirname(originalPath);
    if (!base || base === '.' || base === '..' || base.trim() === '') {
        return makeError('INVALID_ARGUMENT', 'originalPath must name a file', { field: 'originalPath' });
    }
    let ext = p.extname(base);
    let stem = ext ? base.slice(0, base.length - ext.length) : base;
    if (!stem) stem = base;
    const suffix = ' (' + index + ')';

    if (plat === 'win32') {
        const clean = (s) => s.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
        ext = clean(ext).replace(/[. ]+$/g, '');
        if (ext !== '' && !ext.startsWith('.')) ext = '.' + ext;
        stem = clean(stem).replace(/[. ]+$/g, '');
        if (!stem) stem = 'file';
        if (WINDOWS_RESERVED.test(stem)) stem = '_' + stem;
        const maxUnits = 255;
        let available = maxUnits - suffix.length - ext.length;
        if (available < 1) available = 1;
        let fitted = truncateUtf16(stem, available);
        if (!fitted) fitted = 'f';
        if (WINDOWS_RESERVED.test(fitted)) fitted = '_' + fitted.slice(1);
        fitted = fitted.replace(/[. ]+$/g, '');
        if (!fitted) fitted = 'f';
        const name = fitted + suffix + ext;
        return { ok: true, path: p.join(dir, name) };
    }

    // POSIX: reject NUL already handled; keep case, enforce 255-byte filename limit.
    const maxBytes = 255;
    const fixedBytes = Buffer.byteLength(suffix + ext, 'utf8');
    let budget = maxBytes - fixedBytes;
    if (budget < 1) budget = 1;
    let fitted = truncateUtf8(stem, budget);
    if (!fitted) fitted = 'f';
    const name = fitted + suffix + ext;
    return { ok: true, path: p.join(dir, name) };
}

export function resolveConflictTarget({ requestedPath, artifactType, policy, exists, platform, maxIndex = 9999 } = {}) {
    if (typeof requestedPath !== 'string' || requestedPath.trim() === '' || requestedPath.includes('\0')) {
        return makeError('INVALID_ARGUMENT', 'requestedPath must be a non-empty string without NUL', { field: 'requestedPath' });
    }
    const plat = platformName(platform);
    if (!plat) return makeError('INVALID_ARGUMENT', 'platform must be win32 or posix', { field: 'platform', value: platform });
    if (typeof exists !== 'function') return makeError('INVALID_ARGUMENT', 'exists must be a function', { field: 'exists' });
    if (typeof maxIndex !== 'number' || !Number.isInteger(maxIndex) || maxIndex < 1) {
        return makeError('INVALID_ARGUMENT', 'maxIndex must be a positive integer', { field: 'maxIndex', value: maxIndex });
    }
    const valid = validatePolicyForArtifact({ policy, artifactType });
    if (!valid.ok) return valid;

    const occupied = Boolean(exists(requestedPath));
    if (policy === 'overwrite') return { ok: true, finalPath: requestedPath, renamed: false };
    if (policy === 'fail') {
        if (occupied) {
            const error = conflictError({ targetPath: requestedPath, artifactType, policy });
            return { ok: false, error: { ...error, retryable: false } };
        }
        return { ok: true, finalPath: requestedPath, renamed: false };
    }
    // rename policy: only rename when the requested path exists.
    if (!occupied) return { ok: true, finalPath: requestedPath, renamed: false };
    for (let i = 1; i <= maxIndex; i++) {
        const cand = renameCandidate({ originalPath: requestedPath, index: i, platform: plat });
        if (!cand.ok) return cand;
        if (!exists(cand.path)) return { ok: true, finalPath: cand.path, renamed: true, index: i };
    }
    return makeError('RENAME_EXHAUSTED', 'no free rename candidate found', { requestedPath, maxIndex });
}

export function describeExistingTarget({ exists, isFile, isDirectory, isSymbolicLink, isOther } = {}) {
    if (!exists) return 'none';
    if (isSymbolicLink === true) return 'symlink';
    if (isDirectory === true) return 'directory';
    if (isFile === true) return 'file';
    return 'other';
}