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
import { createWriteStream, createReadStream, existsSync, mkdirSync, statSync, unlinkSync, renameSync, readFileSync, linkSync, copyFileSync, writeFileSync, constants as fsConstants } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WIN, tempDir } from './config.js';
import { runToFiles, tcpAlive } from './detect.js';
import { resolveTarget } from './guard.js';
import { proxyEnvironment } from './proxy-env.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

/* ───────────────────────── node ───────────────────────── */

function pinnedLookup(addresses) {
    return (hostname, options, callback) => {
        const opts = typeof options === 'function' ? {} : (options || {});
        const cb = typeof options === 'function' ? options : callback;
        const family = opts.family === 4 || opts.family === 6 ? opts.family : 0;
        const list = family ? addresses.filter((a) => a.family === family) : addresses;
        if (!list.length) return cb(new Error(`no validated address for ${hostname}`));
        if (opts.all) return cb(null, list.map((a) => ({ address: a.address, family: a.family })));
        return cb(null, list[0].address, list[0].family);
    };
}

function connectAddress(address) {
    return net.isIP(address) === 6 ? `[${address}]` : address;
}

function makeProxyAgent(proxyUrl, isHttps, target, targetPort) {
    const p = new URL(proxyUrl);
    const Base = isHttps ? https.Agent : http.Agent;
    // CONNECT 目标固定为已校验的 IP（域名保留在 TLS SNI / HTTP Host 中），
    // 代理端不再重新解析目标域名，避免 DNS rebinding。
    const pinned = target.addresses[0];
    const connectTarget = `${connectAddress(pinned.address)}:${targetPort}`;
    class ProxyAgent extends Base {
        createConnection(options, cb) {
            const socket = net.connect(Number(p.port) || 7890, p.hostname, () => {
                socket.write(`CONNECT ${connectTarget} HTTP/1.1\r\nHost: ${connectTarget}\r\nProxy-Connection: keep-alive\r\n\r\n`);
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
                    socket.resume();
                    if (!isHttps) { cb(null, socket); return; }
                    const s = tls.connect({ socket, servername: target.host });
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

function once(url, { method = 'GET', headers = {}, proxy, timeoutMs = 30000, ua, target }) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const isHttps = u.protocol === 'https:';
        const mod = isHttps ? https : http;
        const port = Number(u.port) || (isHttps ? 443 : 80);
        const opts = {
            method,
            hostname: target.host,
            port,
            path: u.pathname + u.search,
            headers: { 'user-agent': ua || 'download-router/1.0', ...headers },
            timeout: timeoutMs,
        };
        if (isHttps && net.isIP(target.host) === 0) opts.servername = target.host;
        if (proxy) opts.agent = makeProxyAgent(proxy, isHttps, target, port);
        else opts.lookup = pinnedLookup(target.addresses);
        const req = mod.request(opts, resolve);
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end();
    });
}

async function follow(url, opts) {
    let cur = url;
    for (let i = 0; i < 6; i++) {
        const target = await resolveTarget(cur, {
            allowPrivateHosts: Boolean(opts.allowPrivateHosts),
            lookup: opts.lookup,
        });
        if (!target.ok) throw new Error(`redirect blocked: ${target.reason}`);
        const res = await once(target.url, { ...opts, target });
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            try { cur = new URL(res.headers.location, cur).toString(); } catch {
                throw new Error('redirect blocked: 不是合法的重定向地址');
            }
            continue;
        }
        return { res, url: target.url, target };
    }
    throw new Error('too many redirects');
}

/**
 * 解析一条 URL 的完整重定向链，每一跳都做 DNS/CIDR 校验并绑定连接。
 * 给无法自行控制每跳解析的栈使用（实际调用方仍需根据 allowPrivateHosts 决定是否允许无绑定栈）。
 */
export async function resolveSafeRedirects(url, { proxy, allowPrivateHosts = false, timeoutMs = 8000, lookup } = {}) {
    const first = await resolveTarget(url, { allowPrivateHosts, lookup });
    if (!first.ok) return { ok: false, error: `redirect blocked: ${first.reason}` };
    try {
        const { res, url: finalUrl } = await follow(first.url, {
            proxy,
            timeoutMs,
            headers: {},
            allowPrivateHosts,
            lookup,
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

function strongEtag(v) {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    return s && !/^W\//i.test(s) ? s : null;
}

function parseContentRange(v) {
    if (typeof v !== 'string') return null;
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(v.trim());
    if (!m) return null;
    const start = Number(m[1]); const end = Number(m[2]); const total = Number(m[3]);
    if (![start, end, total].every(Number.isSafeInteger) || end < start || total <= end) return null;
    return { start, end, total };
}

async function nodeProbe(url, { proxy, bytes, timeoutMs, ua, allowPrivateHosts, lookup }) {
    const t0 = Date.now();
    try {
        const { res } = await follow(url, {
            proxy, timeoutMs, ua,
            headers: { range: `bytes=0-${bytes - 1}` },
            allowPrivateHosts,
            lookup,
        });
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

/**
 * Node 传输：写入 ctx.workDest（.part 临时文件，由目标锁保护）；仅在资源身份匹配时续传。
 * 续传必须同时满足：同 URL、有强 ETag 或 Last-Modified、If-Range 发出、206 的
 * Content-Range 起始/总数/校验器与元数据一致；否则重下完整 200 或失败，绝不盲目追加。
 */
async function nodeFetch(url, { dest, proxy, timeoutMs, resume = true, ua, onProgress, allowPrivateHosts, lookup }) {
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    const requestedUrl = new URL(url).toString();
    const part = dest;
    const metaPath = dest + '.meta.json';
    let have = 0;
    let meta = null;
    let validator = null;
    if (resume && existsSync(part)) {
        try {
            const sz = statSync(part).size;
            const md = JSON.parse(readFileSync(metaPath, 'utf8'));
            const val = strongEtag(md?.etag) || (typeof md?.lastModified === 'string' && md.lastModified.trim() ? md.lastModified.trim() : null);
            if (md && md.url === requestedUrl && Number.isSafeInteger(md.total) && md.total > 0 && sz > 0 && sz < md.total && val) {
                have = sz; meta = md; validator = val;
            }
        } catch { have = 0; meta = null; validator = null; }
    }
    const headers = {};
    if (have > 0) { headers.range = `bytes=${have}-`; headers['if-range'] = validator; }
    let killTimer = null;
    try {
        const { res, url: finalUrl } = await follow(requestedUrl, {
            proxy, timeoutMs: Math.max(1000, deadline - Date.now()), headers, ua, allowPrivateHosts, lookup,
        });
        if (res.statusCode >= 400) {
            res.resume();
            return { ok: false, status: res.statusCode, bytes: 0, ms: Date.now() - t0, kbps: 0, error: `HTTP ${res.statusCode}` };
        }
        const respEtag = strongEtag(res.headers.etag);
        const respLast = typeof res.headers['last-modified'] === 'string' && res.headers['last-modified'].trim()
            ? res.headers['last-modified'].trim() : null;
        let append = false;
        let cr = null;
        if (have > 0 && res.statusCode === 206) {
            cr = parseContentRange(res.headers['content-range']);
            const etagChanged = Boolean(meta.etag && res.headers.etag && res.headers.etag !== meta.etag);
            const lmChanged = Boolean(meta.lastModified && res.headers['last-modified'] && res.headers['last-modified'] !== meta.lastModified);
            if (!cr || cr.start !== have || (meta.total > 0 && cr.total !== meta.total) || etagChanged || lmChanged) {
                res.destroy();
                return { ok: false, status: 206, bytes: 0, ms: Date.now() - t0, kbps: 0, error: 'unsafe resume response: resource identity/range mismatch' };
            }
            append = true;
        } else if (res.statusCode === 206) {
            res.destroy();
            return { ok: false, status: 206, bytes: 0, ms: Date.now() - t0, kbps: 0, error: 'unexpected 206 without resumable range' };
        } else if (res.statusCode !== 200) {
            res.destroy();
            return { ok: false, status: res.statusCode, bytes: 0, ms: Date.now() - t0, kbps: 0, error: `unexpected HTTP ${res.statusCode}` };
        }
        if (!append) { have = 0; }
        let expect = Number(res.headers['content-length'] || 0);
        if (!Number.isFinite(expect) || expect < 0) expect = 0;
        let total = cr ? cr.total : 0;
        if (!append) total = expect > 0 ? expect : 0;
        if (append) {
            const rangeLen = cr.end - cr.start + 1;
            if (expect > 0 && expect !== rangeLen) {
                res.destroy();
                return { ok: false, status: 206, bytes: 0, ms: Date.now() - t0, kbps: 0, error: 'unsafe resume response: content-length mismatch' };
            }
        }
        if (typeof onProgress === 'function' && total > 0) onProgress({ total });
        mkdirSync(dirname(dest), { recursive: true });
        const resumable = finalUrl === requestedUrl && total > 0 && (respEtag || respLast);
        if (!append) {
            try {
                if (resumable) {
                    const { writeFileSync } = await import('node:fs');
                    writeFileSync(metaPath, JSON.stringify({ url: requestedUrl, etag: respEtag, lastModified: respLast, total, updatedAt: new Date().toISOString() }), 'utf8');
                } else {
                    try { unlinkSync(metaPath); } catch { /* noop */ }
                }
            } catch { /* 元数据写失败只影响下次续传，不影响本次完整性校验 */ }
        }
        let got = 0;
        await new Promise((resolve, reject) => {
            killTimer = setTimeout(() => res.destroy(new Error('download timeout')), Math.max(1000, deadline - Date.now()));
            const out = createWriteStream(part, { flags: append ? 'a' : 'w' });
            let failed = null;
            const fail = (e) => {
                if (failed) return;
                failed = e instanceof Error ? e : new Error(String(e));
                try { res.destroy(); } catch { /* noop */ }
                try { out.destroy(); } catch { /* noop */ }
                if (out.closed) reject(failed);
                else out.once('close', () => reject(failed));
            };
            res.on('data', (d) => {
                got += d.length;
                if (typeof onProgress === 'function') onProgress({ bytes: have + got, ...(total > 0 ? { total } : {}) });
            });
            res.on('aborted', () => fail(new Error('response aborted')));
            res.pipe(out);
            out.on('finish', resolve);
            out.on('error', fail);
            res.on('error', fail);
        });
        clearTimeout(killTimer);
        if (res.complete === false) throw new Error('response incomplete');
        const finalBytes = have + got;
        if (append) {
            if (cr && finalBytes !== cr.total) throw new Error(`size mismatch after resume ${finalBytes}/${cr.total}`);
            if (expect > 0 && got !== expect) throw new Error(`range size mismatch ${got}/${expect}`);
        } else {
            if (expect > 0 && finalBytes !== expect) throw new Error(`size mismatch ${finalBytes}/${expect}`);
            if (total > 0 && finalBytes !== total) throw new Error(`size mismatch ${finalBytes}/${total}`);
        }
        return { ok: true, status: res.statusCode, bytes: finalBytes, ms: Date.now() - t0, kbps: finalBytes / 1024 / (Date.now() - t0) * 1000, resumed: append };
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
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const reqFile = join(dir, `${stamp}.req.json`);
    const resFile = join(dir, `${stamp}.res.json`);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(reqFile, JSON.stringify(request), 'utf8');
    const script = join(SCRIPT_DIR, 'pyfetch.py');
    const args = [...pyArgs(env), script, '--request', reqFile, '--result', resFile];
    let data = null;
    try {
        const r = await runToFiles(args.shift(), args, timeoutMs + 5000);
        try { data = JSON.parse(readFileSync(resFile, 'utf8')); }
        catch { data = { ok: false, error: `python failed: ${(r.err || '').trim().slice(0, 160)}`, bytes: 0, ms: 0, kbps: 0 }; }
    } finally {
        try { unlinkSync(reqFile); } catch { /* noop */ }
        try { unlinkSync(resFile); } catch { /* noop */ }
    }
    return data;
}

async function pyWithRedirects(env, request, { timeoutMs, allowPrivateHosts, lookup }) {
    if (request.proxy && !allowPrivateHosts) {
        return { ok: false, error: 'python proxy path lacks validated IP binding; disabled for public targets', bytes: 0, ms: 0, total: 0, kbps: 0 };
    }
    const deadline = Date.now() + timeoutMs;
    let url = request.url;
    for (let hops = 0; hops < 6; hops++) {
        const target = await resolveTarget(url, { allowPrivateHosts, lookup });
        if (!target.ok) {
            return { ok: false, status: 0, error: `blocked: ${target.reason}`, bytes: 0, ms: 0, total: 0, kbps: 0 };
        }
        const left = Math.max(1000, deadline - Date.now());
        const r = await pyCall(env, {
            ...request,
            url: target.url,
            pinHost: target.host,
            pinIps: target.addresses.map((a) => a.address),
            timeoutMs: left,
        }, left);
        if (r && r.redirect) {
            try { url = new URL(r.redirect, url).toString(); } catch {
                return { ok: false, status: r.status ?? 0, error: 'blocked: 不是合法的重定向地址', bytes: 0, ms: r.ms ?? 0, total: 0, kbps: 0 };
            }
            continue;
        }
        return r;
    }
    return { ok: false, error: 'too many redirects', bytes: 0, ms: 0, kbps: 0 };
}

async function pythonProbe(url, { proxy, bytes, timeoutMs, env, allowPrivateHosts, lookup }) {
    return pyWithRedirects(env, { mode: 'probe', url, proxy, bytes }, { timeoutMs, allowPrivateHosts, lookup });
}

async function pythonFetch(url, { dest, proxy, timeoutMs, env, allowPrivateHosts, lookup }) {
    return pyWithRedirects(env, { mode: 'fetch', url, dest, proxy }, { timeoutMs, allowPrivateHosts, lookup });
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

function curlResolveArgs(host, port, addresses) {
    if (net.isIP(host)) return [];
    const args = [];
    for (const a of addresses) {
        const addr = a.family === 6 ? `[${a.address}]` : a.address;
        args.push('--resolve', `${host}:${port}:${addr}`);
    }
    return args;
}

async function curlProbe(url, { proxy, bytes, timeoutMs, env, allowPrivateHosts, lookup }) {
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    let current = url;
    for (let hop = 0; hop <= 6; hop++) {
        const target = await resolveTarget(current, { allowPrivateHosts, lookup });
        if (!target.ok) return { ok: false, status: 0, total: 0, error: `blocked: ${target.reason}`, bytes: 0, ms: Date.now() - t0, kbps: 0 };
        if (proxy && !allowPrivateHosts) return { ok: false, status: 0, total: 0, error: 'curl proxy path lacks validated IP binding; disabled for public targets', bytes: 0, ms: Date.now() - t0, kbps: 0 };
        const left = Math.max(1000, deadline - Date.now());
        const hf = headerFile('curl');
        const u = new URL(target.url);
        const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
        const args = [...curlBaseArgs(left), ...curlResolveArgs(target.host, port, target.addresses),
            '-r', `0-${bytes - 1}`, '-o', IS_WIN ? 'NUL' : '/dev/null',
            '-D', hf, '-w', '%{http_code} %{size_download} %{redirect_url}', target.url];
        const r = await runToFiles(env.tools.curl, args, left + 3000, undefined, proxy ? proxyEnvironment(proxy) : undefined);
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
            try { current = new URL(location, current).toString(); } catch {
                return { ok: false, status, total, error: 'blocked: 不是合法的重定向地址', bytes: 0, ms: Date.now() - t0, kbps: 0 };
            }
            continue;
        }
        const ms = Date.now() - t0;
        if (!got) return { ok: false, status, total, error: (r.err || '').trim().slice(0, 160) || 'no data', bytes: 0, ms, kbps: 0 };
        return { ok: true, status, bytes: got, total, ms, kbps: got / 1024 / (ms / 1000) };
    }
    return { ok: false, error: 'too many redirects', bytes: 0, ms: Date.now() - t0, kbps: 0 };
}

async function curlFetch(url, { dest, proxy, timeoutMs, env, allowPrivateHosts, lookup }) {
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    mkdirSync(dirname(dest), { recursive: true });
    let current = url;
    for (let hop = 0; hop <= 6; hop++) {
        const target = await resolveTarget(current, { allowPrivateHosts, lookup });
        if (!target.ok) return { ok: false, status: 0, error: `blocked: ${target.reason}`, bytes: 0, ms: Date.now() - t0, kbps: 0 };
        if (proxy && !allowPrivateHosts) return { ok: false, status: 0, error: 'curl proxy path lacks validated IP binding; disabled for public targets', bytes: 0, ms: Date.now() - t0, kbps: 0 };
        const left = Math.max(1000, deadline - Date.now());
        const u = new URL(target.url);
        const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
        const args = [...curlBaseArgs(left), ...curlResolveArgs(target.host, port, target.addresses),
            '-o', dest, '-w', '%{http_code} %{size_download} %{redirect_url}', target.url];
        const r = await runToFiles(env.tools.curl, args, left + 5000, undefined, proxy ? proxyEnvironment(proxy) : undefined);
        const m = /^(\d{3})\s+(\d+)(?:\s+(\S+))?/m.exec((r.out || '').trim());
        const status = m ? Number(m[1]) : 0;
        const got = m ? Number(m[2]) : 0;
        const location = m && m[3] ? m[3] : '';
        if ([301, 302, 303, 307, 308].includes(status) && location) {
            if (hop === 6) return { ok: false, status, error: 'too many redirects', bytes: got, ms: Date.now() - t0, kbps: 0 };
            try { current = new URL(location, current).toString(); } catch {
                return { ok: false, status, error: 'blocked: 不是合法的重定向地址', bytes: got, ms: Date.now() - t0, kbps: 0 };
            }
            continue;
        }
        const ms = Date.now() - t0;
        if (r.code !== 0 || status >= 400 || !got) {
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
    args.push(url);
    const r = await runToFiles(env.tools.wget, args, timeoutMs + 2000, undefined, proxy ? proxyEnvironment(proxy) : undefined);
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
    const args = ['-q', '-O', dest, '--tries=3', '--timeout=20', '--max-redirect=0'];
    args.push(url);
    const r = await runToFiles(env.tools.wget, args, timeoutMs + 5000, undefined, proxy ? proxyEnvironment(proxy) : undefined);
    const ms = Date.now() - t0;
    const size = existsSync(dest) ? statSync(dest).size : 0;
    if (r.code !== 0 || !size) return { ok: false, error: (r.err || '').trim().slice(0, 200) || `wget exit ${r.code}`, bytes: size, ms, kbps: 0 };
    return { ok: true, status: 200, bytes: size, ms, kbps: size / 1024 / (ms / 1000) };
}

/* ───────────────────────── aria2c ───────────────────────── */

/** aria2c 不读环境代理：凭据写入每次调用独立的受限临时配置文件，argv 只出现路径，结束清理。 */
function ariaProxyConfig(proxy) {
    if (!proxy) return { args: [], cleanup: () => {} };
    const dir = join(tempDir(), 'aria-conf');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `proxy-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.conf`);
    writeFileSync(file, `all-proxy=${String(proxy).replace(/[\r\n]/g, '')}\n`, { encoding: 'utf8', mode: 0o600 });
    return { args: [`--conf-path=${file}`], cleanup: () => { try { unlinkSync(file); } catch { /* noop */ } } };
}

async function ariaProbe(url, { proxy, bytes, timeoutMs, env }) {
    const t0 = Date.now();
    const dir = join(tempDir(), 'aria');
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `p-${process.pid}-${Date.now()}.bin`);
    // aria2c 没有关闭自动跟随重定向的选项：由 stackUrl() 先用 Node 逐跳校验完重定向链，再把最终 URL 交给它。
    const args = ['--allow-overwrite=true', '--auto-file-renaming=false', '--max-tries=1',
        '--timeout=8', '--connect-timeout=6', '--summary-interval=0', '--console-log-level=warn',
        `--header=Range: bytes=0-${bytes - 1}`, '-d', dir, '-o', basename(tmp), url];
    const pc = ariaProxyConfig(proxy);
    let r;
    try { r = await runToFiles(env.tools.aria2c, [...args, ...pc.args], timeoutMs + 3000); } finally { pc.cleanup(); }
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
    const pc = ariaProxyConfig(proxy);
    let r;
    try { r = await runToFiles(env.tools.aria2c, [...args, ...pc.args], timeoutMs + 5000); } finally { pc.cleanup(); }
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
    const ps = [
        "$ProgressPreference='SilentlyContinue'",
        `$r = Invoke-WebRequest -Uri '${safeUrl}' -Headers @{Range='bytes=0-${bytes - 1}'} -TimeoutSec ${Math.ceil(timeoutMs / 1000)} -MaximumRedirection 0 -UseBasicParsing${proxy ? ' -Proxy $env:DSH_DL_PROXY' : ''}`,
        "$cr = $r.Headers['Content-Range']",
        "Write-Output ($r.StatusCode.ToString() + ' ' + $r.RawContentLength + ' ' + $cr)",
    ].join('; ');
    const r = await runToFiles(psHost(env), ['-NoProfile', '-Command', ps], timeoutMs + 5000, undefined, proxy ? { ...proxyEnvironment(proxy), DSH_DL_PROXY: String(proxy) } : undefined);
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
    const ps = [
        "$ProgressPreference='SilentlyContinue'",
        `Invoke-WebRequest -Uri '${safeUrl}' -OutFile '${safeDest}' -TimeoutSec ${Math.ceil(timeoutMs / 1000)} -MaximumRedirection 0 -UseBasicParsing${proxy ? ' -Proxy $env:DSH_DL_PROXY' : ''}`,
        "Write-Output 'OK'",
    ].join('; ');
    const r = await runToFiles(psHost(env), ['-NoProfile', '-Command', ps], timeoutMs + 5000, undefined, proxy ? { ...proxyEnvironment(proxy), DSH_DL_PROXY: String(proxy) } : undefined);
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
    const ps = [
        "$ProgressPreference='SilentlyContinue'",
        `$j = Start-BitsTransfer -Source '${safeUrl}' -Destination '${safeDest}' -Asynchronous${proxy ? ' -ProxyUsage Override -ProxyList $env:DSH_DL_PROXY' : ''}`,
        "while ($j.JobState -in 'Connecting','Transferring','TransientError') { Start-Sleep -Milliseconds 500 }",
        "if ($j.JobState -ne 'Transferred') { $j | Remove-BitsTransfer; throw ('BITS ' + $j.JobState) }",
        "Complete-BitsTransfer -BitsJob $j",
        "Write-Output 'OK'",
    ].join('; ');
    const r = await runToFiles(host, ['-NoProfile', '-Command', ps], timeoutMs + 5000, undefined, proxy ? { ...proxyEnvironment(proxy), DSH_DL_PROXY: String(proxy) } : undefined);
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

// 这些栈无法把连接固定到已校验 IP（或自带不可控重定向）。默认公网目标下禁用；
// 仅当用户显式 security.allowPrivateHosts=true（本地/内网用途）时允许其运行。
const OPAQUE_REDIRECT_STACKS = new Set(['wget', 'aria2', 'iwr', 'bits']);

function ctxLookup(ctx) {
    if (typeof ctx?.lookup === 'function') return ctx.lookup;
    if (typeof ctx?.cfg?.security?.lookup === 'function') return ctx.cfg.security.lookup;
    return undefined;
}

/** 校验结果判定（纯函数）：仅当显式要求 sha256 且实际摘要存在且匹配才 verified=true。 */
export function evaluateShaRequirement({ expected, actual } = {}) {
    if (expected === undefined || expected === null || expected === '') {
        return { required: false, ok: true, verified: false };
    }
    if (typeof actual !== 'string' || !/^[0-9a-fA-F]{64}$/.test(actual.trim())) {
        return { required: true, ok: false, verified: false, code: 'VERIFICATION_UNAVAILABLE', error: '无法计算文件 sha256，不能判定校验通过' };
    }
    if (actual.trim().toLowerCase() !== String(expected).trim().toLowerCase()) {
        return { required: true, ok: false, verified: false, code: 'CHECKSUM_MISMATCH', error: 'sha256 mismatch' };
    }
    return { required: true, ok: true, verified: true };
}

/** 安全发布：默认独占创建目标（不覆盖）；仅 overwrite=true 才原子替换。 */
function publishWorkFile(workDest, dest, { overwrite = false } = {}) {
    if (!existsSync(workDest)) {
        return { ok: false, code: 'STORE_IO_ERROR', error: '下载输出文件缺失，无法发布' };
    }
    if (overwrite) {
        try { renameSync(workDest, dest); return { ok: true }; }
        catch {
            try { copyFileSync(workDest, dest); unlinkSync(workDest); return { ok: true }; }
            catch (e2) { return { ok: false, code: 'STORE_IO_ERROR', error: `发布失败：${e2.message || e2}` }; }
        }
    }
    try {
        linkSync(workDest, dest);
    } catch (e) {
        if (e?.code === 'EEXIST') return { ok: false, code: 'DESTINATION_EXISTS', error: `目标已存在，未覆盖：${dest}` };
        try { copyFileSync(workDest, dest, fsConstants.COPYFILE_EXCL); }
        catch (e2) {
            if (e2?.code === 'EEXIST') return { ok: false, code: 'DESTINATION_EXISTS', error: `目标已存在，未覆盖：${dest}` };
            return { ok: false, code: 'STORE_IO_ERROR', error: `发布失败：${e2?.message || e2}` };
        }
    }
    try { unlinkSync(workDest); } catch { /* 临时文件清理失败不影响已发布目标 */ }
    return { ok: true };
}

function cleanupWorkFiles(workDest) {
    for (const p of [workDest, `${workDest}.aria2`, `${workDest}.meta.json`]) {
        try { unlinkSync(p); } catch { /* noop */ }
    }
}

export async function probe(route, url, ctx) {
    const impl = IMPL[route.stack];
    if (!impl) return { ok: false, error: `unknown stack ${route.stack}`, bytes: 0, ms: 0, kbps: 0 };
    const allowPrivateHosts = Boolean(ctx.cfg?.security?.allowPrivateHosts);
    if (OPAQUE_REDIRECT_STACKS.has(route.stack) && !allowPrivateHosts) {
        return { ok: false, error: `stack ${route.stack} cannot bind validated IP; disabled for public targets`, bytes: 0, ms: 0, kbps: 0, route: route.id };
    }
    const target = await stackUrl(route, url, ctx);
    if (!target.ok) return { ok: false, error: target.error, bytes: 0, ms: 0, kbps: 0, route: route.id };
    const r = await impl.probe(target.url, {
        proxy: route.proxy ? ctx.cfg.proxy.url : undefined,
        bytes: ctx.bytes,
        timeoutMs: ctx.timeoutMs,
        env: ctx.env,
        ua: ctx.cfg.userAgent,
        allowPrivateHosts,
        lookup: ctxLookup(ctx),
    });
    return { ...r, route: route.id };
}

export async function fetchToFile(route, url, ctx) {
    const impl = IMPL[route.stack];
    if (!impl) return { ok: false, error: `unknown stack ${route.stack}`, bytes: 0, ms: 0, kbps: 0 };
    const t0 = Date.now();
    const allowPrivateHosts = Boolean(ctx.cfg?.security?.allowPrivateHosts);
    if (OPAQUE_REDIRECT_STACKS.has(route.stack) && !allowPrivateHosts) {
        return { ok: false, error: `stack ${route.stack} cannot bind validated IP; disabled for public targets`, bytes: 0, ms: 0, kbps: 0, route: route.id };
    }
    const target = await stackUrl(route, url, ctx);
    if (!target.ok) return { ok: false, error: target.error, route: route.id, bytes: 0, ms: 0, kbps: 0 };
    const finalDest = ctx.dest;
    if (!finalDest) return { ok: false, error: 'missing dest', route: route.id, bytes: 0, ms: 0, kbps: 0 };
    const workDest = finalDest + '.part';
    const r = await impl.fetch(target.url, {
        dest: workDest,
        proxy: route.proxy ? ctx.cfg.proxy.url : undefined,
        timeoutMs: ctx.timeoutMs,
        env: ctx.env,
        ua: ctx.cfg.userAgent,
        allowPrivateHosts,
        lookup: ctxLookup(ctx),
        onProgress: typeof ctx.onProgress === 'function' ? (patch) => ctx.onProgress(patch) : undefined,
    });
    const out = { ...r, route: route.id, ms: r.ms || (Date.now() - t0) };
    let published = false;
    if (out.ok) {
        let isRegular = false;
        try { isRegular = existsSync(workDest) && statSync(workDest).isFile(); } catch { isRegular = false; }
        if (!isRegular) {
            out.ok = false;
            out.code = 'STORE_IO_ERROR';
            out.error = '下载栈报告成功但输出文件缺失或不是普通文件';
        } else {
            if (typeof ctx.onProgress === 'function') ctx.onProgress({ phase: 'verifying', bytes: out.bytes, total: out.bytes });
            try { out.sha256 = await sha256File(workDest); } catch (e) { out.sha256 = undefined; out.sha256Error = String(e.message || e); }
            const check = evaluateShaRequirement({ expected: ctx.sha256, actual: out.sha256 });
            out.verified = check.verified;
            if (!check.ok) {
                out.ok = false; out.code = check.code; out.error = check.error;
            } else {
                const pub = publishWorkFile(workDest, finalDest, { overwrite: Boolean(ctx.overwrite) });
                if (!pub.ok) { out.ok = false; out.code = pub.code; out.error = pub.error; }
                else { out.verified = check.verified; published = true; }
            }
        }
    }
    // 失败时清理临时文件/边车；成功后仅剩可能残留的 .meta/.aria2 边车。
    cleanupWorkFiles(workDest);
    return out;
}

async function stackUrl(route, url, ctx) {
    if (!OPAQUE_REDIRECT_STACKS.has(route.stack)) return { ok: true, url };
    const timeoutMs = Math.max(1000, Math.min(Number(ctx.timeoutMs) || 8000, 8000));
    return resolveSafeRedirects(url, {
        proxy: route.proxy ? ctx.cfg.proxy.url : undefined,
        allowPrivateHosts: Boolean(ctx.cfg?.security?.allowPrivateHosts),
        timeoutMs,
        lookup: ctxLookup(ctx),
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
