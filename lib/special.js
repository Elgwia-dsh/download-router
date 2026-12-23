/**
 * download-router — 特殊路径
 *
 *   · 视频站 → yt-dlp（处理分段、音视频合并、cookie）
 *   · git 仓库 → git clone / fetch
 *
 * 默认不自动启用：视频站可能有登录态，git 拿的是目录不是文件。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { killProcessTree } from './proc.js';
import { proxyEnvironment } from './proxy-env.js';

function run(cmd, args, timeoutMs, extraEnv) {
    return new Promise((resolve) => {
        const detached = process.platform !== 'win32';
        let p;
        try {
            p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true, detached, ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}) });
        } catch (e) {
            resolve({ code: -1, error: String(e.message || e) });
            return;
        }
        let killed = false;
        let settled = false;
        let hardTimer = null;
        const finish = (r) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(hardTimer);
            resolve(r);
        };
        const timer = setTimeout(() => {
            killed = true;
            killProcessTree(p);
            hardTimer = setTimeout(() => finish({ code: -1, error: 'timeout' }), 1500);
        }, timeoutMs);
        p.on('exit', (code) => finish({ code: killed ? -1 : code, ...(killed ? { error: 'timeout' } : {}) }));
        p.on('error', (e) => finish({ code: -1, error: String(e.message || e) }));
    });
}

export async function ytdlpDownload(url, { dest, proxy, timeoutMs = 600000, cookies, cmd = 'yt-dlp' }) {
    const t0 = Date.now();
    mkdirSync(dirname(dest), { recursive: true });
    const args = ['-o', dest, '--no-playlist', '--no-progress', '--newline'];
    if (cookies && existsSync(cookies)) args.push('--cookies', cookies);
    args.push(url);
    const r = await run(cmd, args, timeoutMs, proxy ? proxyEnvironment(proxy) : undefined);
    const ms = Date.now() - t0;
    if (r.code !== 0) return { ok: false, route: 'ytdlp', error: r.error || `yt-dlp exit ${r.code}`, bytes: 0, ms, kbps: 0 };
    const size = existsSync(dest) ? statSync(dest).size : 0;
    return { ok: size > 0, route: 'ytdlp', bytes: size, ms, kbps: size / 1024 / (ms / 1000), status: 200 };
}

export async function gitClone(url, { dest, proxy, timeoutMs = 600000, depth = 1, cmd = 'git' }) {
    const t0 = Date.now();
    if (existsSync(dest) && statSync(dest).isDirectory() && existsSync(dest + '/.git')) {
        const args = [];
        args.push('-C', dest, 'fetch', '--all', '--prune');
        const r = await run(cmd, args, timeoutMs, proxy ? proxyEnvironment(proxy) : undefined);
        return { ok: r.code === 0, route: 'git', bytes: 0, ms: Date.now() - t0, kbps: 0, status: 200, error: r.code ? r.error || `git exit ${r.code}` : undefined };
    }
    mkdirSync(dirname(dest), { recursive: true });
    const args = [];
    args.push('clone');
    if (depth > 0) args.push('--depth', String(depth));
    args.push(url, dest);
    const r = await run(cmd, args, timeoutMs, proxy ? proxyEnvironment(proxy) : undefined);
    return { ok: r.code === 0, route: 'git', bytes: 0, ms: Date.now() - t0, kbps: 0, status: 200, error: r.code ? r.error || `git exit ${r.code}` : undefined };
}