/**
 * 文件身份观测（同只读句柄 fstat + 路径 lstat）。用于 completed 快速复用与 reverify 稳定性。
 * 只读，不写文件、不改 mtime；不可靠/不可得时 fail closed（reliable=false / fileIdAvailable=false）。
 */
import { open, lstat } from 'node:fs/promises';

export async function observeFileIdentity(filePath, { checkedAt = Date.now() } = {}) {
    const base = { presence: 'unknown', reliable: false, fileIdAvailable: false, changeTimeAvailable: false, handleMatchesPath: false, checkedAt };
    let lst;
    try { lst = await lstat(filePath, { bigint: true }); }
    catch (e) {
        if (e?.code === 'ENOENT') return { ...base, presence: 'missing' };
        return { ...base, presence: 'unknown', error: String(e?.message || e) };
    }
    if (lst.isSymbolicLink() || !lst.isFile()) return { ...base, presence: 'not_regular' };
    let fh;
    try { fh = await open(filePath, 'r'); }
    catch (e) { return { ...base, presence: 'unknown', error: String(e?.message || e) }; }
    try {
        const st = await fh.stat({ bigint: true });
        if (!st.isFile()) return { ...base, presence: 'not_regular' };
        const fileIdAvailable = typeof st.ino === 'bigint' && st.ino !== 0n;
        const changeTimeMs = Number(st.ctimeMs);
        const changeTimeAvailable = Number.isFinite(changeTimeMs);
        const handleMatchesPath = st.dev === lst.dev && st.ino === lst.ino && st.size === lst.size && st.mtimeNs === lst.mtimeNs;
        const reliable = fileIdAvailable && handleMatchesPath && st.isFile() && lst.isFile();
        return {
            presence: 'regular_file',
            size: Number(st.size),
            mtimeMs: Number(st.mtimeMs),
            fileId: fileIdAvailable ? String(st.ino) : null,
            reliable,
            fileIdAvailable,
            changeTimeMs,
            changeTimeAvailable,
            changeTimeSource: 'ctimeMs',
            handleMatchesPath,
            checkedAt,
        };
    } catch (e) {
        return { ...base, presence: 'unknown', error: String(e?.message || e) };
    } finally {
        try { await fh.close(); } catch { /* noop */ }
    }
}
