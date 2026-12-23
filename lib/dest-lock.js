/**
 * download-router — 单目标下载锁（最小并发保护）。
 * 仅保护本实现的两个下载进程写同一目标；不替代 Phase 1 TaskStore 的任务锁/租约。
 * 锁文件与目标同目录；进程异常退出留下的锁可由同机后续调用凭死 PID 回收。
 */
import { basename, dirname, join } from 'node:path';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';

export function destLockPath(dest) {
    return join(dirname(dest), '.' + basename(dest) + '.download-router.lock');
}

function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (e) { return e && e.code === 'EPERM'; }
}

export function acquireDestLock(dest, { pid = process.pid, host = hostname() } = {}) {
    const path = destLockPath(dest);
    mkdirSync(dirname(path), { recursive: true });
    const token = randomBytes(12).toString('hex');
    const payload = JSON.stringify({ pid, host, token, createdAt: new Date().toISOString() });
    for (let attempt = 0; attempt < 2; attempt++) {
        let fd;
        try {
            fd = openSync(path, 'wx');
            writeSync(fd, payload, 0, 'utf8');
            closeSync(fd);
            return { ok: true, path, token };
        } catch (e) {
            if (fd !== undefined) { try { closeSync(fd); } catch { /* noop */ } }
            if (e?.code !== 'EEXIST') return { ok: false, code: 'DESTINATION_BUSY', reason: `无法创建目标锁：${e?.message || e}` };
        }
        let info = null;
        try { info = JSON.parse(readFileSync(path, 'utf8')); } catch { info = null; }
        const sameHost = info && info.host === host;
        if (sameHost && Number.isInteger(info.pid) && !pidAlive(info.pid)) {
            try { unlinkSync(path); } catch { /* 可能被别的清理者删掉 */ }
            continue;
        }
        const who = info && info.pid ? `pid=${info.pid}${info.host ? '@' + info.host : ''}` : '未知持有者';
        return { ok: false, code: 'DESTINATION_BUSY', reason: `目标正在被另一个下载占用（${who}）：${dest}` };
    }
    return { ok: false, code: 'DESTINATION_BUSY', reason: `目标锁竞争失败：${dest}` };
}

export function releaseDestLock(dest, token) {
    const path = destLockPath(dest);
    try {
        const info = JSON.parse(readFileSync(path, 'utf8'));
        if (token && info && info.token !== token) return false;
    } catch { return false; }
    try { unlinkSync(path); return true; } catch { return false; }
}
