/**
 * download-router — 子进程树终止（内层超时/取消统一入口）。
 * Windows 使用 taskkill /T /F 终结整棵进程树；POSIX 使用进程组（spawn 时 detached:true）。
 * 同步调用，stdio:'ignore' 不建立管道（兼容受限沙箱）。
 */
import { spawnSync } from 'node:child_process';
import { platform } from 'node:os';

export function killProcessTree(childOrPid, { signal = 'SIGKILL', timeoutMs = 5000 } = {}) {
    const pid = typeof childOrPid === 'number' ? childOrPid : childOrPid?.pid;
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (platform() === 'win32') {
        try {
            const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
                windowsHide: true, stdio: 'ignore', timeout: timeoutMs,
            });
            if (r && r.status === 0) return true;
        } catch { /* fallback below */ }
        try {
            if (childOrPid && typeof childOrPid.kill === 'function') { childOrPid.kill(); return true; }
        } catch { /* noop */ }
        return false;
    }
    try { process.kill(-pid, signal); return true; } catch { /* fallback */ }
    try {
        if (childOrPid && typeof childOrPid.kill === 'function') return childOrPid.kill(signal);
    } catch { /* noop */ }
    return false;
}
