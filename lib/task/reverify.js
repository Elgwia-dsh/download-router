/**
 * Phase 1 reverify：对 completed 任务当前最终文件重新计算可信摘要，不下载、不创建任务、不改写用户文件。
 * - 只用只读句柄流式读取；前后各取一次同一句柄 fstat + 路径 lstat 身份，全部可靠且一致才可能 verified。
 * - 身份不足/变化/读取失败一律 fail closed，返回明确错误码与 unverified；绝不返回 verified:true。
 */
import { open, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { evaluateIdentityStability } from '../policy/idempotency.js';

const CHUNK = 1024 * 1024;
const BASE = { presence: 'unknown', reliable: false, fileIdAvailable: false, changeTimeAvailable: false, handleMatchesPath: false };
async function snapshot(filePath, fh, checkedAt) {
    let lst;
    try { lst = await lstat(filePath, { bigint: true }); }
    catch (e) {
        if (e?.code === 'ENOENT') return { ...BASE, presence: 'missing', checkedAt };
        return { ...BASE, presence: 'unknown', error: String(e?.message || e), checkedAt };
    }
    if (lst.isSymbolicLink() || !lst.isFile()) return { ...BASE, presence: 'not_regular', checkedAt };
    try {
        const st = await fh.stat({ bigint: true });
        if (!st.isFile()) return { ...BASE, presence: 'not_regular', checkedAt };
        const fileIdAvailable = typeof st.ino === 'bigint' && st.ino !== 0n;
        const changeTimeMs = Number(st.ctimeMs);
        const changeTimeAvailable = Number.isFinite(changeTimeMs);
        const handleMatchesPath = st.dev === lst.dev && st.ino === lst.ino && st.size === lst.size && st.mtimeNs === lst.mtimeNs;
        const reliable = fileIdAvailable && handleMatchesPath && st.isFile() && lst.isFile();
        return {
            presence: 'regular_file', size: Number(st.size), mtimeMs: Number(st.mtimeMs),
            fileId: fileIdAvailable ? String(st.ino) : null, reliable, fileIdAvailable,
            changeTimeMs, changeTimeAvailable, changeTimeSource: 'ctimeMs', handleMatchesPath, checkedAt,
        };
    } catch (e) {
        return { ...BASE, presence: 'unknown', error: String(e?.message || e), checkedAt };
    }
}
function fail(code, message, extra = {}) { return { ok: false, code, error: message, ...extra }; }

export async function reverifyFile(filePath, { algo = 'sha256', now = () => Date.now() } = {}) {
    if (typeof filePath !== 'string' || filePath === '') return fail('ARTIFACT_MISSING', 'artifact path is empty');
    if (algo !== 'sha256' && algo !== 'md5') return fail('UNSUPPORTED_CHECKSUM_ALGO', 'unsupported reverify algorithm: ' + algo);
    let lst;
    try { lst = await lstat(filePath, { bigint: true }); }
    catch (e) {
        if (e?.code === 'ENOENT') return fail('ARTIFACT_MISSING', 'artifact is missing', { presence: 'missing' });
        return fail('ARTIFACT_IDENTITY_UNAVAILABLE', 'cannot stat artifact: ' + (e?.message || e), { presence: 'unknown' });
    }
    if (lst.isSymbolicLink() || !lst.isFile()) return fail('ARTIFACT_NOT_REGULAR', 'artifact is not a regular file', { presence: 'not_regular' });
    let fh;
    try { fh = await open(filePath, 'r'); }
    catch (e) {
        if (e?.code === 'ENOENT') return fail('ARTIFACT_MISSING', 'artifact is missing', { presence: 'missing' });
        return fail('ARTIFACT_IDENTITY_UNAVAILABLE', 'cannot open artifact read-only: ' + (e?.message || e));
    }
    try {
        const identityBefore = await snapshot(filePath, fh, now());
        if (identityBefore.presence === 'missing') return fail('ARTIFACT_MISSING', 'artifact disappeared before verification', { identityBefore, presence: 'missing' });
        if (identityBefore.presence === 'not_regular') return fail('ARTIFACT_NOT_REGULAR', 'artifact is not a regular file', { identityBefore, presence: 'not_regular' });
        const preStab = evaluateIdentityStability({ before: identityBefore, after: identityBefore });
        if (!preStab.stable) return fail('ARTIFACT_IDENTITY_UNAVAILABLE', 'artifact identity is not reliable before verification: ' + preStab.reasons.join(','), { identityBefore, reason: 'identity_unavailable' });
        const hash = createHash(algo);
        const buf = Buffer.allocUnsafe(CHUNK);
        let pos = 0;
        try {
            for (;;) {
                const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
                if (!bytesRead) break;
                hash.update(buf.subarray(0, bytesRead));
                pos += bytesRead;
                if (pos > Number(identityBefore.size)) break;
            }
        } catch (e) {
            return fail('VERIFICATION_UNAVAILABLE', 'failed to read artifact for verification: ' + (e?.message || e), { identityBefore, reason: 'read_failed' });
        }
        const actual = hash.digest('hex');
        const identityAfter = await snapshot(filePath, fh, now());
        const stability = evaluateIdentityStability({ before: identityBefore, after: identityAfter });
        if (!stability.stable) {
            const identityBroken = identityBefore.presence !== 'regular_file' || identityAfter.presence !== 'regular_file' ||
                identityBefore.reliable !== true || identityAfter.reliable !== true || identityBefore.handleMatchesPath !== true || identityAfter.handleMatchesPath !== true;
            if (stability.reasons.includes('changed_during_verification')) {
                return fail('ARTIFACT_CHANGED_DURING_VERIFICATION', 'artifact changed during verification: ' + stability.reasons.join(','), { actual, identityBefore, identityAfter, reason: 'changed_during_verification' });
            }
            if (identityBroken) return fail('ARTIFACT_IDENTITY_UNAVAILABLE', 'artifact identity was unavailable during verification: ' + stability.reasons.join(','), { identityBefore, identityAfter, reason: 'identity_unavailable' });
            return fail('ARTIFACT_CHANGED_DURING_VERIFICATION', 'artifact stability could not be confirmed: ' + stability.reasons.join(','), { actual, identityBefore, identityAfter, reason: 'changed_during_verification' });
        }
        if (pos !== Number(identityBefore.size)) {
            return fail('ARTIFACT_CHANGED_DURING_VERIFICATION', 'artifact size changed while hashing', { actual, identityBefore, identityAfter, reason: 'changed_during_verification' });
        }
        return { ok: true, actual, identityBefore, identityAfter };
    } finally {
        try { await fh.close(); } catch { /* noop */ }
    }
}
