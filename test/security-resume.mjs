/**
 * 前置安全修复回归：续传资源身份校验（ETag/If-Range/Content-Range）。
 * 所有服务器都绑定本地回环；验证安全续传、资源变化重下、恶意 206 拒绝、无校验器不续传。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { download } from '../lib/router.js';
import { resolveConfig } from '../lib/config.js';
import { destLockPath } from '../lib/dest-lock.js';

const V1 = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 37) % 251));
const V2 = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 13 + 7) % 251));
const sha = (b) => createHash('sha256').update(b).digest('hex');

const root = mkdtempSync(join(tmpdir(), 'dr-sec-resume-'));
const ws = join(root, 'ws');
const dataDir = join(ws, 'data');
mkdirSync(dataDir, { recursive: true });
for (const mode of ['full', 'sandbox']) {
    writeFileSync(join(dataDir, `baseline.${mode}.json`), JSON.stringify({
        version: 2, generatedAt: new Date().toISOString(), mode, proxy: false, speeds: {},
    }));
}
const fakeEnv = {
    mode: 'sandbox',
    proxy: { alive: false, url: 'http://127.0.0.1:1', exe: '', configDir: '', profile: '' },
    tools: { curl: null, wget: null, aria2c: null, pwsh: null, powershell: null, ytdlp: null, git: null, python: null },
    os: { platform: process.platform, arch: process.arch, win: process.platform === 'win32' },
    tls: { ok: false, status: 0, err: '' },
};
const cfgFor = () => resolveConfig({
    destDir: ws,
    dataDir,
    proxy: { url: 'http://127.0.0.1:1', autoStart: false },
    mirrors: false,
    probeBytes: 64,
    probeTimeoutMs: 800,
    probeConcurrency: 1,
    timeoutMs: 15000,
    security: { allowPrivateHosts: true, allowedDestRoots: [ws] },
}, { permission: { mode: 'danger-full-access', workspaceRoot: ws } });

function makeServer(variant) {
    const requests = [];
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname !== '/v1-file' && u.pathname !== '/v2-file') { res.writeHead(404); res.end('not found'); return; }
        if (u.pathname === '/v2-file' && variant !== 'ignore' && variant !== 'badrange') variant = 'v2';
        requests.push({ path: u.pathname, range: req.headers.range || null, ifRange: req.headers['if-range'] || null });
        const buf = variant === 'v2' ? V2 : V1;
        const etag = variant === 'v2' ? '"v2"' : (variant === 'ignore' ? '"v2"' : '"v1"');
        if (variant === 'ignore') {
            const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || 'bytes=0-');
            const start = m ? Number(m[1]) : 0;
            res.writeHead(206, { 'content-length': buf.length - start, 'content-range': `bytes ${start}-${buf.length - 1}/${buf.length}`, etag });
            res.end(V2.subarray(start));
            return;
        }
        if (variant === 'badrange') {
            res.writeHead(206, { 'content-length': 140, 'content-range': 'bytes 60-199/200', etag: '"v1"' });
            res.end(V1.subarray(60));
            return;
        }
        const range = req.headers.range;
        const ifRange = req.headers['if-range'];
        // v2：If-Range 与旧校验器不匹配时忽略 Range，返回完整新资源 200。
        const rangeAllowed = range && (variant !== 'v2' || ifRange === etag);
        if (rangeAllowed) {
            const m = /^bytes=(\d+)-(\d*)$/.exec(range);
            const start = Number(m[1]);
            const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
            if (start >= buf.length) { res.writeHead(416, { 'content-range': 'bytes */' + buf.length }); res.end(); return; }
            res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${buf.length}`, etag });
            res.end(buf.subarray(start, end + 1));
            return;
        }
        res.writeHead(200, { 'content-length': buf.length, etag });
        res.end(buf);
    });
    return { server, requests };
}

async function withServer(variant, fn) {
    const { server, requests } = makeServer(variant);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const base = `http://127.0.0.1:${addr.port}`;
    try { return await fn({ base, requests }); }
    finally {
        await new Promise((resolve) => { server.close(resolve); if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); });
    }
}

function seedPart(dest, url, { bytes, meta } = {}) {
    writeFileSync(`${dest}.part`, V1.subarray(0, 50));
    if (meta !== false) {
        writeFileSync(`${dest}.part.meta.json`, JSON.stringify(meta ?? { url, etag: '"v1"', lastModified: null, total: 200 }));
    }
}

let pass = 0; let fail = 0;
async function t(name, fn) {
    try { await fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); }
}

try {
    await t('S17 资源未变化：带 If-Range + 正确 Content-Range 的 206 安全追加并验证 sha256', async () => {
        await withServer('v1', async ({ base, requests }) => {
            const dest = join(ws, 'resume-ok.bin');
            const url = `${base}/v1-file`;
            seedPart(dest, url);
            const r = await download({ cfg: cfgFor(), env: fakeEnv, url, dest, sha256: sha(V1) });
            assert.equal(r.ok, true, r.error || r.reason);
            assert.equal(r.verified, true);
            assert.deepEqual(readFileSync(dest), V1);
            const fetchReq = requests.find((x) => x.ifRange);
            assert.ok(fetchReq, 'expected If-Range request');
            assert.equal(fetchReq.range, 'bytes=50-');
            assert.equal(fetchReq.ifRange, '"v1"');
            assert.equal(existsSync(`${dest}.part`), false);
            assert.equal(existsSync(`${dest}.part.meta.json`), false);
            assert.equal(existsSync(destLockPath(dest)), false);
        });
    });

    await t('S18 资源已变化（If-Range 不匹配返回 200）：丢弃旧 .part 全量下载 v2，不拼接', async () => {
        await withServer('v2', async ({ base, requests }) => {
            const dest = join(ws, 'resume-changed.bin');
            const url = `${base}/v2-file`;
            seedPart(dest, url);
            const r = await download({ cfg: cfgFor(), env: fakeEnv, url, dest, sha256: sha(V2) });
            assert.equal(r.ok, true, r.error || r.reason);
            assert.equal(r.verified, true);
            assert.deepEqual(readFileSync(dest), V2);
            assert.ok(requests.some((x) => x.ifRange === '"v1"' && x.range === 'bytes=50-'));
            assert.equal(existsSync(`${dest}.part`), false);
        });
    });

    await t('S19 服务器无视 If-Range 返回换了 ETag 的 206：拒绝追加且不生成目标文件', async () => {
        await withServer('ignore', async ({ base }) => {
            const dest = join(ws, 'resume-evil-etag.bin');
            const url = `${base}/v1-file`;
            seedPart(dest, url);
            const r = await download({ cfg: cfgFor(), env: fakeEnv, url, dest });
            assert.equal(r.ok, false);
            assert.equal(existsSync(dest), false);
            assert.equal(existsSync(`${dest}.part`), false);
            assert.ok(r.attempts.some((a) => /unsafe resume response/.test(String(a.error || ''))));
        });
    });

    await t('S20 206 的 Content-Range 起始偏移不一致：拒绝追加', async () => {
        await withServer('badrange', async ({ base }) => {
            const dest = join(ws, 'resume-bad-range.bin');
            const url = `${base}/v1-file`;
            seedPart(dest, url);
            const r = await download({ cfg: cfgFor(), env: fakeEnv, url, dest });
            assert.equal(r.ok, false);
            assert.equal(existsSync(dest), false);
            assert.ok(r.attempts.some((a) => /unsafe resume response/.test(String(a.error || ''))));
        });
    });

    await t('S21 只有 .part 没有可信元数据/校验器：不发 Range/If-Range，完整重新下载', async () => {
        await withServer('v1', async ({ base, requests }) => {
            const dest = join(ws, 'resume-no-meta.bin');
            const url = `${base}/v1-file`;
            seedPart(dest, url, { meta: false });
            const r = await download({ cfg: cfgFor(), env: fakeEnv, url, dest });
            assert.equal(r.ok, true, r.error || r.reason);
            assert.deepEqual(readFileSync(dest), V1);
            assert.ok(requests.some((x) => !x.range && !x.ifRange), 'expected full request without Range/If-Range');
        });
    });
} finally {
    rmSync(root, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
