/**
 * download-router — 传输栈
 *
 * 每个 stack 提供 probe（取 1 MB 测速）与 fetch（落盘）。
 * 子进程一律「stdout/stderr 重定向到文件」而不是 pipe —— 低权限沙箱里
 * node 的 CreatePipe 会 EPERM，这是绕开它的唯一稳妥写法。
 *
 * 结果对象统一：
 *   probe: { ok, status, bytes, total, ms, kbps, error? }
 *   fetch: { ok, status, bytes, ms, kbps, sha256?, error? }
 */
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { createWriteStream, createReadStream, existsSync, mkdirSync, statSync, unlinkSync, renameSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WIN, tempDir } from './config.js';
import { runToFiles, tcpAlive } from './detect.js';
import { validateTarget, validateRedirect } from './guard.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

/* ───────────────────────── node ───────────────────────── */

function makeProxyAgent(proxyUrl, isHttps) {
    const p = new URL(proxyUrl);
    const Base = isHttps ? https.Agent : http.Agent;
    class ProxyAgent extends Base {
        createConnection(options, cb) {
            const socket = net.connect(Number(p.port) || 7890, p.hostname, () => {
                const target = `${options.host}:${options.port || (isHttps ? 443 : 80)}`;
                socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: keep-alive\r\n\r\n`);
                let buf = Buffer.alloc(0);
                const onData = (chunk) => {
                    buf = Buffer.concat([buf, chunk]);
                    const idx = buf.indexOf('\r\n\r\n');
                    if (idx < 0) return;
                    socket.removeListener('data', onData);
                    socket.pause();
                    const head = buf.subarray(0, idx).toString('latin1');
                    if (!/^HTTP\/1\.[01] 200/.test(head)) {
                        socket.destroy();
                        cb(new Error('proxy CONNECT ' + head.split('\r\n')[0]));
                        return;
                    }
                    const rest = buf.subarray(idx + 4);
                    if (rest.length) socket.unshift(rest);
                    if (!isHttps) { cb(null, socket); return; }
                    const s = tls.connect({ socket, servername: options.servername || options.host });
                    s.once('secureConnect', () => cb(null, s));
                    s.once('error', cb);
                };
                socket.on('data', onData);
            });
            socket.once('error', cb);
        }
    }
    return new ProxyAgent({ keepAlive: true });
}

function once(url, { method = 'GET', headers = {}, proxy, timeoutMs = 30000, ua }) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const isHttps = u.protocol === 'https:';
        const mod = isHttps ? https : http;
        const opts = {
            method,
            hostname: u.hostname,
            port: u.port || (isHttps ? 443 : 80),
            path: u.pathname + u.search,
            headers: { 'user-agent': ua || 'download-router/1.0', ...headers },
            timeout: timeoutMs,
        };
        if (proxy) opts.agent = makeProxyAgent(proxy, isHttps);
        const req = mod.request(opts, resolve);
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end();
    });
}

async function follow(url, opts) {
    let cur = url;
    for (let i = 0; i < 6; i++) {
        const res = await once(cur, opts);
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            const next = new URL(res.headers.location, cur).toString();
            if (typeof opts.validate === 'function') {
                const verdict = opts.validate(next);
                if (!verdict.ok) throw new Error(`redirect blocked: ${verdict.reason}`);
            }
            cur = next;
            continue;
        }
        return { res, url: cur };
    }
    throw new Error('too many redirects');
}

function makeValidator(allowPrivateHosts) {
    return (candidate) => validateTarget(candidate, { allowPrivateHosts: Boolean(allowPrivateHosts) });
}

/**
 * 解析一条 URL 的完整重定向链，每一跳都过 validateTarget。
 * 给那些自己会偷偷跟随重定向、但无法逐跳校验的传输栈（wget / aria2 / iwr / bits）用：
 * 先把重定向走完并校验，再把最终 URL 交给它们（同时关掉它们自己的自动跟随）。
 */
export async function resolveSafeRedirects(url, { proxy, allowPrivateHosts = false, timeoutMs = 8000 } = {}) {
    const validator = makeValidator(allowPrivateHosts);
    const first = validator(url);
    if (!first.ok) return { ok: false, error: `redirect blocked: ${first.reason}` };
    try {
        const { res, url: finalUrl } = await follow(first.url, {
            proxy,
            timeoutMs,
            headers: {},
            validate: validator,
        });
        try { res.destroy(); } catch { /* noop */ }
        return { ok: true, url: finalUrl, status: res.statusCode };
    } catch (e) {
        return { ok: false, error: String(e.message || e) };
    }
}

export function sha256File(path) {
    return new Promise((resolve, reject) => {
        const h = createHash('sha256');
        const s = createReadStream(path);
        s.on('data', (d) => h.update(d));
        s.on('end', () => resolve(h.digest('hex')));
        s.on('error', reject);
    });
}

async function nodeProbe(url, { proxy, bytes, timeoutMs, ua, allowPrivateHosts }) {
    const t0 = Date.now();
    try {
        const validator = makeValidator(allowPrivateHosts);
        const first = validator(url);
        if (!first.ok) throw new Error(`redirect blocked: ${first.reason}`);
        const { res } = await follow(first.url, { proxy, timeoutMs, ua, headers: { range: `bytes=0-${bytes - 1}` }, validate: validator });
        const cr = res.headers['content-range'];
        const total = cr ? Number(/\/(\d+)\s*$/.exec(cr)?.[1] || 0) : Number(res.headers['content-length'] || 0);
        let got = 0;
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { res.destroy(new Error('probe timeout')); }, timeoutMs);
            res.on('data', (d) => {
                got += d.length;
                if (got >= bytes) { clearTimeout(timer); res.destroy(); resolve(); }
            });
            res.on('end', () => { clearTimeout(timer); resolve(); });
            res.on('error', (e) => { clearTimeout(timer); (got > 0 || e.message === 'probe timeout') ? resolve() : reject(e); });
        });
        const ms = Date.now() - t0;
        return { ok: got > 0, status: res.statusCode, bytes: got, total, ms, kbps: got / 1024 / (ms / 1000) };
    } catch (e) {
        return { ok: false, error: String(e.message || e), bytes: 0, ms: Date.now() - t0, kbps: 0 };
    }
}

async function nodeFetch(url, { dest, proxy, timeoutMs, resume = true, ua, onProgress, allowPrivateHosts }) {
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    const part = dest + '.part';
    let have = 0;
    if (resume && existsSync(part)) {
        try { have = statSync(part).size; } catch { have = 0; }
    }
    const headers = {};
    if (have > 0) headers.range = `bytes=${have}-`;
    let killTimer = null;
    try {
        const validator = makeValidator(allowPrivateHosts);
        const first = validator(url);
        if (!first.ok) throw new Error(`redirect blocked: ${first.reason}`);
        const { res } = await follow(first.url, { proxy, timeoutMs: Math.max(1000, deadline - Date.now()), headers, ua, validate: validator });
        if (res.statusCode >= 400) {
            res.resume();
            return { ok: false, status: res.statusCode, bytes: 0, ms: Date.now() - t0, kbps: 0, error: `HTTP ${res.statusCode}` };
        }
        const append = have > 0 && res.statusCode === 206;
        if (!append) have = 0;
        mkdirSync(dirname(dest), { recursive: true });
        let got = 0;
        const expect = Number(res.headers['content-length'] || 0);
        let total = 0;
        if (res.headers['content-range']) {
            const cr = /\/(\d+)\s*$/.exec(String(res.headers['content-range']));
            if (cr) total = Number(cr[1]) || 0;
        }
        if (!total && expect) total = expect + (append ? have : 0);
        if (typeof onProgress === 'function' && total > 0) onProgress({ total });
        await new Promise((resolve, reject) => {
            killTimer = setTimeout(() => res.destroy(new Error('download timeout')), Math.max(1000, deadline - Date.now()));
            const out = createWriteStream(part, { flags: append ? 'a' : 'w' });
            let failed = null;
            const fail = (e) => {
                if (failed) return;
                failed = e instanceof Error ? e : new Error(String(e));
                try { res.destroy(); } catch { /* noop */ }
                try { out.destroy(); } catch { /* noop */ }
                // 等写流真正关闭再 reject，否则 Windows 上紧接着删 .part 会 EBUSY。
                if (out.closed) reject(failed);
                else out.once('close', () => reject(failed));
            };
            res.on('data', (d) => {
                got += d.length;
                if (typeof onProgress === 'function') onProgress({ bytes: have + got, ...(total > 0 ? { total } : {}) });
            });
            res.pipe(out);
            out.on('finish', resolve);
            out.on('error', fail);
            res.on('error', fail);
        });
        clearTimeout(killTimer);
        const finalBytes = have + got;
        if (expect && res.statusCode === 200 && finalBytes !== expect) throw new Error(`size mismatch ${finalBytes}/${expect}`);
        if (existsSync(part)) renameSync(part, dest);
        return { ok: true, status: res.statusCode, bytes: finalBytes, ms: Date.now() - t0, kbps: finalBytes / 1024 / (Date.now() - t0) * 1000 };
    } catch (e) {
        clearTimeout(killTimer);
        return { ok: false, error: String(e.message || e), bytes: 0, ms: Date.now() - t0, kbps: 0 };
    }
}

/* ───────────────────────── python ───────────────────────── */

function pyArgs(env) {
    const p = env.python;
    const base = [p?.path ?? 'python'];
    if (p?.launcherArgs?.length) base.push(...p.launcherArgs);
    return base;
}

async function pyCall(env, request, timeoutMs) {
    const dir = join(tempDir(), 'py');
    mkdirSync(dir, { recursive: true });
    const stamp = `${process.pid}-${Date.now()}`;
    const reqFile = join(dir, `${stamp}.req.json`);
    const resFile = join(dir, `${stamp}.res.json`);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(reqFile, JSON.stringify(request), 'utf8');
    const script = join(SCRIPT_DIR, 'pyfetch.py');
    const args = [...pyArgs(env), script, '--request', reqFile, '--result', resFile];
    const r = await runToFiles(args.shift(), args, timeoutMs + 5000);
    try {
        const data = JSON.parse(readFileSync(resFile, 'utf8'));
        try { unlinkSync(reqFile); unlinkSync(resFile); } catch { /* noop */ }
        return data;
    } catch {
        return { ok: false, error: `python failed: ${(r.err || '').trim().slice(0, 160)}`, bytes: 0, ms: 0, kbps: 0 };
    }
}

async function pyWithRedirects(env, request, { timeoutMs, allowPrivateHosts }) {
    const deadline = Date.now() + timeoutMs;
    let url = request.url;
    for (let hops = 0; hops < 6; hops++) {
        const left = Math.max(1000, deadline - Date.now());
        const r = await pyCall(env, { ...request, url, timeoutMs: left }, left);
        if (r && r.redirect) {
            const v = validateRedirect(url, r.redirect, { allowPrivateHosts: Boolean(allowPrivateHosts) });
            if (!v.ok) {
                return { ok: false, status: r.status ?? 0, error: `redirect blocked: ${v.reason}`, bytes: 0, ms: r.ms ?? 0, total: 0, kbps: 0 };
            }
            url = v.url;
            continue;
        }
        return r;
    }
    return { ok: false, error: 'too many redirects', bytes: 0, ms: 0, kbps: 0 };
}

async function pythonProbe(url, { proxy, bytes, timeoutMs, env, allowPrivateHosts }) {
    return pyWithRedirects(env, { mode: 'probe', url, proxy, bytes }, { timeoutMs, allowPrivateHosts });
}

async function pythonFetch(url, { dest, proxy, timeoutMs, env, allowPrivateHosts }) {
    return pyWithRedirects(env, { mode: 'fetch', url, dest, proxy }, { timeoutMs, allowPrivateHosts });
}

/* ───────────────────────── curl ───────────────────────── */

function headerFile(tag) {
    const dir = join(tempDir(), 'h');
    mkdirSync(dir, { recursive: true });
    return join(dir, `${tag}-${process.pid}-${Date.now()}.txt`);
}

function curlBaseArgs(timeoutMs) {
    return ['-sS', '--proto', '=http,https', '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000)))];
}

async function curlProbe(url, { proxy, bytes, timeoutMs, env, allowPrivateHosts }) {
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    let current = url;
    for (let hop = 0; hop <= 6; hop++) {
        const left = Math.max(1000, deadline - Date.now());
        const hf = headerFile('curl');
        const args = [...curlBaseArgs(left),
            '-r', `0-${bytes - 1}`, '-o', IS_WIN ? 'NUL' : '/dev/null',
            '-D', hf, '-w', '%{http_code} %{size_download} %{redirect_url}', current];
        if (proxy) args.unshift('-x', proxy);
        const r = await runToFiles(env.tools.curl, args, left + 3000);
        const m = /^(\d{3})\s+(\d+)(?:\s+(\S+))?/m.exec((r.out || '').trim());
        const status = m ? Number(m[1]) : 0;
        const got = m ? Number(m[2]) : 0;
        const location = m && m[3] ? m[3] : '';
        let total = 0;
        try {
            const head = readFileSync(hf, 'utf8');
            const cr = /content-range:\s*bytes\s+\d+-\d+\/(\d+)/i.exec(head);
            const cl = /content-length:\s*(\d+)/i.exec(head);
            total = cr ? Number(cr[1]) : (cl ? Number(cl[1]) : 0);
        } catch { /* noop */ }
        try { unlinkSync(hf); } catch { /* noop */ }
        if ([301, 302, 303, 307, 308].includes(status) && location) {
            if (hop === 6) return { ok: false, status, total, error: 'too many redirects', bytes: 0, ms: Date.now() - t0, kbps: 0 };
            const v = validateRedirect(current, location, { allowPrivateHosts: Boolean(allowPrivateHosts) });
            if (!v.ok) return { ok: false, status, total, error: `redirect blocked: ${v.reason}`, bytes: 0, ms: Date.now() - t0, kbps: 0 };
            current = v.url;
            continue;
        }
        const ms = Date.now() - t0;
        if (!got) return { ok: false, status, total, error: (r.err || '').trim().slice(0, 160) || 'no data', bytes: 0, ms, kbps: 0 };
        return { ok: true, status, bytes: got, total, ms, kbps: got / 1024 / (ms / 1000) };
    }
    return { ok: false, error: 'too many redirects', bytes: 0, ms: Date.now() - t0, kbps: 0 };
}

async function curlFetch(url, { dest, proxy, timeoutMs, env, allowPrivateHosts }) {
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    mkdirSync(dirname(dest), { recursive: true });
    let current = url;
    for (let hop = 0; hop <= 6; hop++) {
        const left = Math.max(1000, deadline - Date.now());
        const args = [...curlBaseArgs(left), '-o', dest, '-w', '%{http_code} %{size_download} %{redirect_url}', current];
        if (proxy) args.unshift('-x', proxy);
        const r = await runToFiles(env.tools.curl, args, left + 5000);
        const m = /^(\d{3})\s+(\d+)(?:\s+(\S+))?/m.exec((r.out || '').trim());
        const status = m ? Number(m[1]) : 0;
        const got = m ? Number(m[2]) : 0;
        const location = m && m[3] ? m[3] : '';
        if ([301, 302, 303, 307, 308].includes(status) && location) {
            if (hop === 6) return { ok: false, status, error: 'too many redirects', bytes: got, ms: Date.now() - t0, kbps: 0 };
            const v = validateRedirect(current, location, { allowPrivateHosts: Boolean(allowPrivateHosts) });
            if (!v.ok) return { ok: false, status, error: `redirect blocked: ${v.reason}`, bytes: got, ms: Date.now() - t0, kbps: 0 };
            current = v.url;
            continue;
        }
        const ms = Date.now() - t0;
        if (r.code !== 0 || status >= 400) {
            return { ok: false, status, error: (r.err || '').trim().slice(0, 200) || `curl exit ${r.code}`, bytes: got, ms, kbps: 0 };
        }
        return { ok: true, status, bytes: got, ms, kbps: got / 1024 / (ms / 1000) };
    }
    return { ok: false, error: 'too many redirects', bytes: 0, ms: Date.now() - t0, kbps: 0 };
}

/* ───────────────────────── wget ───────────────────────── */

async function wgetProbe(url, { proxy, bytes, timeoutMs, env }) {
    const t0 = Date.now();
    const dir = join(tempDir(), 'wget');
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `p-${process.pid}-${Date.now()}.bin`);
    const args = ['-q', '-O', tmp, '--tries=1', '--timeout=6', '--max-redirect=0', `--header=Range: bytes=0-${bytes - 1}`];
    if (proxy) args.push('-e', `use_proxy=yes`, '-e', `http_proxy=${proxy}`, '-e', `https_proxy=${proxy}`);
    args.push(url);
    const r = await runToFiles(env.tools.wget, args, timeoutMs + 2000);
    const ms = Date.now() - t0;
    let got = 0;
    try { got = statSync(tmp).size; } catch { got = 0; }
    try { unlinkSync(tmp); } catch { /* noop */ }
    if (!got) return { ok: false, error: (r.err || '').trim().slice(0, 160) || 'no data', bytes: 0, ms, kbps: 0 };
    return { ok: true, status: 206, bytes: got, total: 0, ms, kbps: got / 1024 / (ms / 1000) };
}

async function wgetFetch(url, { dest, proxy, timeoutMs, env }) {
    const t0 = Date.now();
    mkdirSync(dirname(dest), { recursive: true });
    const args = ['-q', '-O', dest, '--tries=3', '--timeout=20', '--continue', '--max-redirect=0'];
    if (proxy) args.push('-e', 'use_proxy=yes', '-e', `http_proxy=${proxy}`, '-e', `https_proxy=${proxy}`);
    args.push(url);
    const r = await runToFiles(env.tools.wget, args, timeoutMs + 5000);
    const ms = Date.now() - t0;
    const size = existsSync(dest) ? statSync(dest).size : 0;
    if (r.code !== 0 || !size) return { ok: false, error: (r.err || '').trim().slice(0, 200) || `wget exit ${r.code}`, bytes: size, ms, kbps: 0 };
    return { ok: true, status: 200, bytes: size, ms, kbps: size / 1024 / (ms / 1000) };
}

/* ───────────────────────── aria2c ───────────────────────── */

async function ariaProbe(url, { proxy, bytes, timeoutMs, env }) {
    const t0 = Date.now();
    const dir = join(tempDir(), 'aria');
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `p-${process.pid}-${Date.now()}.bin`);
    // aria2c 没有关闭自动跟随重定向的选项：由 stackUrl() 先用 Node 逐跳校验完重定向链，再把最终 URL 交给它。
    const args = ['--allow-overwrite=true', '--auto-file-renaming=false', '--max-tries=1',
        '--timeout=8', '--connect-timeout=6', '--summary-interval=0', '--console-log-level=warn',
        `--header=Range: bytes=0-${bytes - 1}`, '-d', dir, '-o', basename(tmp), url];
    if (proxy) args.unshift(`--all-proxy=${proxy}`);
    const r = await runToFiles(env.tools.aria2c, args, timeoutMs + 3000);
    const ms = Date.now() - t0;
    let got = 0;
    try { got = statSync(tmp).size; } catch { got = 0; }
    try { unlinkSync(tmp); } catch { /* noop */ }
    if (!got) return { ok: false, error: (r.err || '').trim().slice(0, 160) || 'no data', bytes: 0, ms, kbps: 0 };
    return { ok: true, status: 206, bytes: got, total: 0, ms, kbps: got / 1024 / (ms / 1000) };
}

async function ariaFetch(url, { dest, proxy, timeoutMs, env }) {
    const t0 = Date.now();
    mkdirSync(dirname(dest), { recursive: true });
    const args = ['--allow-overwrite=true', '--auto-file-renaming=false', '--max-tries=3',
        '--timeout=20', '--connect-timeout=10', '--summary-interval=0', '--console-log-level=warn',
        '-x', '4', '-s', '4', '-d', dirname(dest), '-o', dest.split(/[\\/]/).pop(), url];
    if (proxy) args.unshift(`--all-proxy=${proxy}`);
    const r = await runToFiles(env.tools.aria2c, args, timeoutMs + 5000);
    const ms = Date.now() - t0;
    const size = existsSync(dest) ? statSync(dest).size : 0;
    if (r.code !== 0 || !size) return { ok: false, error: (r.err || '').trim().slice(0, 200) || `aria2c exit ${r.code}`, bytes: size, ms, kbps: 0 };
    return { ok: true, status: 200, bytes: size, ms, kbps: size / 1024 / (ms / 1000) };
}

/* ───────────────────────── iwr / bits ───────────────────────── */

function psHost(env) {
    return env.tools.pwsh || env.tools.powershell;
}

async function iwrProbe(url, { proxy, bytes, timeoutMs, env }) {
    const t0 = Date.now();
    const safeUrl = String(url).replace(/'/g, "''");
    const safeProxy = proxy ? String(proxy).replace(/'/g, "''") : '';
    const ps = [
        "$ProgressPreference='SilentlyContinue'",
        `$r = Invoke-WebRequest -Uri '${safeUrl}' -Headers @{Range='bytes=0-${bytes - 1}'} -TimeoutSec ${Math.ceil(timeoutMs / 1000)} -MaximumRedirection 0 -UseBasicParsing${proxy ? ` -Proxy '${safeProxy}'` : ''}`,
        "$cr = $r.Headers['Content-Range']",
        "Write-Output ($r.StatusCode.ToString() + ' ' + $r.RawContentLength + ' ' + $cr)",
    ].join('; ');
    const r = await runToFiles(psHost(env), ['-NoProfile', '-Command', ps], timeoutMs + 5000);
    const m = /(\d{3})\s+(\d+)(?:\s+bytes\s+\d+-\d+\/(\d+))?/.exec(r.out || '');
    const status = m ? Number(m[1]) : 0;
    const got = m ? Number(m[2]) : 0;
    const total = m && m[3] ? Number(m[3]) : 0;
    const ms = Date.now() - t0;
    if (!got) return { ok: false, status, total, error: (r.err || '').trim().slice(0, 160) || 'no data', bytes: 0, ms, kbps: 0 };
    return { ok: true, status, total, bytes: got, ms, kbps: got / 1024 / (ms / 1000) };
}

async function iwrFetch(url, { dest, proxy, timeoutMs, env }) {
    const t0 = Date.now();
    mkdirSync(dirname(dest), { recursive: true });
    const safeUrl = String(url).replace(/'/g, "''");
    const safeDest = String(dest).replace(/'/g, "''");
    const safeProxy = proxy ? String(proxy).replace(/'/g, "''") : '';
    const ps = [
        "$ProgressPreference='SilentlyContinue'",
        `Invoke-WebRequest -Uri '${safeUrl}' -OutFile '${safeDest}' -TimeoutSec ${Math.ceil(timeoutMs / 1000)} -MaximumRedirection 0 -UseBasicParsing${proxy ? ` -Proxy '${safeProxy}'` : ''}`,
        "Write-Output 'OK'",
    ].join('; ');
    const r = await runToFiles(psHost(env), ['-NoProfile', '-Command', ps], timeoutMs + 5000);
    const ms = Date.now() - t0;
    if (r.code !== 0) return { ok: false, error: (r.err || '').trim().slice(0, 200) || `pwsh exit ${r.code}`, bytes: 0, ms, kbps: 0 };
    const size = existsSync(dest) ? statSync(dest).size : 0;
    return { ok: size > 0, status: 200, bytes: size, ms, kbps: size / 1024 / (ms / 1000) };
}

async function bitsProbe() {
    // BITS 不支持 Range 取样，不参与测速；直接走下载。
    return { ok: false, error: 'bits does not support range probe', bytes: 0, ms: 0, kbps: 0 };
}

async function bitsFetch(url, { dest, proxy, timeoutMs, env }) {
    const t0 = Date.now();
    mkdirSync(dirname(dest), { recursive: true });
    const host = psHost(env);
    if (!host) return { ok: false, error: 'no powershell', bytes: 0, ms: 0, kbps: 0 };
    const safeUrl = String(url).replace(/'/g, "''");
    const safeDest = String(dest).replace(/'/g, "''");
    const safeProxy = proxy ? String(proxy).replace(/'/g, "''") : '';
    const ps = [
        "$ProgressPreference='SilentlyContinue'",
        `$j = Start-BitsTransfer -Source '${safeUrl}' -Destination '${safeDest}' -Asynchronous${proxy ? ` -ProxyUsage Override -ProxyList '${safeProxy}'` : ''}`,
        "while ($j.JobState -in 'Connecting','Transferring','TransientError') { Start-Sleep -Milliseconds 500 }",
        "if ($j.JobState -ne 'Transferred') { $j | Remove-BitsTransfer; throw ('BITS ' + $j.JobState) }",
        "Complete-BitsTransfer -BitsJob $j",
        "Write-Output 'OK'",
    ].join('; ');
    const r = await runToFiles(host, ['-NoProfile', '-Command', ps], timeoutMs + 5000);
    const ms = Date.now() - t0;
    if (r.code !== 0) return { ok: false, error: (r.err || '').trim().slice(0, 200) || `bits exit ${r.code}`, bytes: 0, ms, kbps: 0 };
    const size = existsSync(dest) ? statSync(dest).size : 0;
    return { ok: size > 0, status: 200, bytes: size, ms, kbps: size / 1024 / (ms / 1000) };
}

/* ───────────────────────── 统一出口 ───────────────────────── */

const IMPL = {
    node: { probe: nodeProbe, fetch: nodeFetch },
    python: { probe: pythonProbe, fetch: pythonFetch },
    curl: { probe: curlProbe, fetch: curlFetch },
    wget: { probe: wgetProbe, fetch: wgetFetch },
    aria2: { probe: ariaProbe, fetch: ariaFetch },
    iwr: { probe: iwrProbe, fetch: iwrFetch },
    bits: { probe: bitsProbe, fetch: bitsFetch },
};

export async function probe(route, url, ctx) {
    const impl = IMPL[route.stack];
    if (!impl) return { ok: false, error: `unknown stack ${route.stack}`, bytes: 0, ms: 0, kbps: 0 };
    const target = await stackUrl(route, url, ctx);
    if (!target.ok) return { ok: false, error: target.error, bytes: 0, ms: 0, kbps: 0, route: route.id };
    const r = await impl.probe(target.url, {
        proxy: route.proxy ? ctx.cfg.proxy.url : undefined,
        bytes: ctx.bytes,
        timeoutMs: ctx.timeoutMs,
        env: ctx.env,
        ua: ctx.cfg.userAgent,
        allowPrivateHosts: Boolean(ctx.cfg?.security?.allowPrivateHosts),
    });
    return { ...r, route: route.id };
}

export async function fetchToFile(route, url, ctx) {
    const impl = IMPL[route.stack];
    if (!impl) return { ok: false, error: `unknown stack ${route.stack}`, bytes: 0, ms: 0, kbps: 0 };
    const t0 = Date.now();
    const target = await stackUrl(route, url, ctx);
    if (!target.ok) return { ok: false, error: target.error, route: route.id, bytes: 0, ms: 0, kbps: 0 };
    const r = await impl.fetch(target.url, {
        dest: ctx.dest,
        proxy: route.proxy ? ctx.cfg.proxy.url : undefined,
        timeoutMs: ctx.timeoutMs,
        env: ctx.env,
        ua: ctx.cfg.userAgent,
        allowPrivateHosts: Boolean(ctx.cfg?.security?.allowPrivateHosts),
        onProgress: typeof ctx.onProgress === 'function'
            ? (patch) => ctx.onProgress(patch)
            : undefined,
    });
    const out = { ...r, route: route.id, ms: r.ms || (Date.now() - t0) };
    if (out.ok && ctx.dest && existsSync(ctx.dest)) {
        if (typeof ctx.onProgress === 'function') ctx.onProgress({ phase: 'verifying', bytes: out.bytes, total: out.bytes });
        try { out.sha256 = await sha256File(ctx.dest); } catch { /* 不算失败 */ }
    }
    return out;
}

// 这些栈会自己跟随重定向且无法逐跳校验，统一由 Node 先走完并校验整条链，再把最终 URL 交给它们。
const OPAQUE_REDIRECT_STACKS = new Set(['wget', 'aria2', 'iwr', 'bits']);

async function stackUrl(route, url, ctx) {
    if (!OPAQUE_REDIRECT_STACKS.has(route.stack)) return { ok: true, url };
    const timeoutMs = Math.max(1000, Math.min(Number(ctx.timeoutMs) || 8000, 8000));
    return resolveSafeRedirects(url, {
        proxy: route.proxy ? ctx.cfg.proxy.url : undefined,
        allowPrivateHosts: Boolean(ctx.cfg?.security?.allowPrivateHosts),
        timeoutMs,
    });
}

/* ───────────────────────── 代理管理 ───────────────────────── */

export async function proxyAlive(url, timeoutMs = 500) {
    return tcpAlive(url, timeoutMs);
}

/**
 * 代理没开时尝试拉起内核（需要配置了 exe + 配置文件；否则老实返回失败）。
 */
export async function ensureProxy(cfg, env, { waitMs = 8000 } = {}) {
    if (await proxyAlive(cfg.proxy.url)) return { ok: true, started: false };
    if (!cfg.proxy.autoStart) return { ok: false, started: false, error: '代理未开，且 autoStart=false' };
    const exe = env.proxy.exe;
    const dir = env.proxy.configDir;
    const profile = env.proxy.profile;
    if (!exe) return { ok: false, started: false, error: '找不到代理内核（配置 proxy.exe 或放进 PATH）' };
    if (!profile) return { ok: false, started: false, error: '找不到代理订阅配置（配置 proxy.configDir/profile）' };
    const { spawn } = await import('node:child_process');
    try {
        const child = spawn(exe, ['-d', dir, '-f', profile], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
    } catch (e) {
        return { ok: false, started: false, error: String(e.message || e) };
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        if (await proxyAlive(cfg.proxy.url)) return { ok: true, started: true };
    }
    return { ok: false, started: true, error: '代理已启动但端口未就绪' };
}
