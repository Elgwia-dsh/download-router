/**
 * download-router — 本地 HTTP 端到端自检（不联网）
 *
 *   node test-e2e.mjs
 *
 * 用 127.0.0.1 上的本地 HTTP 服务器 + 注入的 env 快照（只有 node-direct 路径）跑真实
 * download() 流程：正常下载、重定向逐跳跟随、sha256 不匹配清理、截断清理、超时预算。
 */
import assert from 'node:assert';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { download } from './lib/router.js';
import { resolveConfig } from './lib/config.js';

const payload = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 37) % 251));
const expectedSha = createHash('sha256').update(payload).digest('hex');

let pass = 0;
let fail = 0;
async function t(name, fn) {
    try { await fn(); pass++; console.log(`ok   ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}\n     ${e?.stack ?? e}`); }
}

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const range = req.headers.range;
    const sendWithRange = (buf) => {
        if (range) {
            const m = /^bytes=(\d+)-(\d*)$/.exec(String(range));
            if (m) {
                const start = Number(m[1]);
                const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
                if (start >= buf.length) {
                    res.writeHead(416, { 'content-range': `bytes */${buf.length}` });
                    res.end();
                    return;
                }
                res.writeHead(206, {
                    'content-length': end - start + 1,
                    'content-range': `bytes ${start}-${end}/${buf.length}`,
                    'accept-ranges': 'bytes',
                });
                res.end(buf.subarray(start, end + 1));
                return;
            }
        }
        res.writeHead(200, { 'content-length': buf.length, 'accept-ranges': 'bytes' });
        res.end(buf);
    };

    if (u.pathname === '/file') { sendWithRange(payload); return; }
    if (u.pathname === '/redir') { res.writeHead(302, { location: '/file' }); res.end(); return; }
    if (u.pathname === '/redir2') { res.writeHead(301, { location: '/redir' }); res.end(); return; }
    if (u.pathname === '/truncated') {
        if (range) { sendWithRange(payload); return; }
        res.writeHead(200, { 'content-length': 1000 });
        res.write(payload.subarray(0, 100));
        setTimeout(() => { try { res.destroy(); } catch { /* noop */ } }, 30);
        return;
    }
    if (u.pathname === '/stall') {
        if (range) { sendWithRange(payload); return; }
        res.writeHead(200, { 'content-length': 1000 });
        res.write(payload.subarray(0, 10));
        // 不结束响应：由客户端超时预算兜底
        return;
    }
    res.writeHead(404);
    res.end('not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

const root = mkdtempSync(join(tmpdir(), 'dr-e2e-'));
const ws = join(root, 'ws');
const dataDir = join(ws, 'data');
mkdirSync(dataDir, { recursive: true });

// 预置一份不会过期的空基准（speeds 为空 → ratio=null，不按速度比较），避免测试去联网测基准
for (const mode of ['full', 'sandbox']) {
    writeFileSync(join(dataDir, `baseline.${mode}.json`), JSON.stringify({
        version: 2, generatedAt: new Date().toISOString(), mode, proxy: false, speeds: {},
    }));
}

// 注入的环境快照：只有 node-direct 一条可用路径，不触碰外部网络与系统工具
const fakeEnv = {
    mode: 'sandbox',
    proxy: { alive: false, url: 'http://127.0.0.1:1', exe: '', configDir: '', profile: '' },
    tools: { curl: null, wget: null, aria2c: null, pwsh: null, powershell: null, ytdlp: null, git: null, python: null },
    os: { platform: process.platform, arch: process.arch, win: process.platform === 'win32' },
    tls: { ok: false, status: 0, err: '' },
};

const cfgFor = (extra = {}) => resolveConfig({
    destDir: ws,
    dataDir,
    proxy: { url: 'http://127.0.0.1:1', autoStart: false },
    mirrors: false,
    probeBytes: 64,
    probeTimeoutMs: 800,
    probeConcurrency: 1,
    timeoutMs: 15000,
    security: { allowPrivateHosts: true, allowedDestRoots: [ws] },
    ...extra,
}, { permission: { mode: 'danger-full-access', workspaceRoot: ws } });

try {
    await t('E2E 正常下载：node-direct 落盘、字节一致、sha256 正确', async () => {
        const dest = join(ws, 'normal.bin');
        const r = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/file`, dest });
        assert.equal(r.ok, true, r.reason || r.error);
        assert.equal(r.route, 'node-direct');
        assert.equal(r.bytes, payload.length);
        assert.equal(r.sha256, expectedSha);
        assert.deepEqual(readFileSync(dest), payload);
        assert.equal(existsSync(`${dest}.part`), false);
    });

    await t('E2E 下载 + 正确 sha256：通过校验', async () => {
        const dest = join(ws, 'sha-ok.bin');
        const r = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/file`, dest, sha256: expectedSha });
        assert.equal(r.ok, true, r.reason || r.error);
        assert.deepEqual(readFileSync(dest), payload);
    });

    await t('E2E 重定向逐跳：/redir2 → /redir → /file 正常跟随', async () => {
        const dest = join(ws, 'redir.bin');
        const r = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/redir2`, dest });
        assert.equal(r.ok, true, r.reason || r.error);
        assert.deepEqual(readFileSync(dest), payload);
    });

    await t('E2E sha256 不匹配：失败并删除坏文件与 .part', async () => {
        const dest = join(ws, 'sha-bad.bin');
        const r = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/file`, dest, sha256: '0'.repeat(64) });
        assert.equal(r.ok, false);
        assert.equal(existsSync(dest), false);
        assert.equal(existsSync(`${dest}.part`), false);
        assert.ok(Array.isArray(r.attempts) && r.attempts.some((a) => a.result === 'sha256 mismatch'));
    });

    await t('E2E 中断/截断：清理 .part 与目标文件', async () => {
        const dest = join(ws, 'truncated.bin');
        const r = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/truncated`, dest });
        assert.equal(r.ok, false);
        assert.equal(existsSync(dest), false);
        assert.equal(existsSync(`${dest}.part`), false);
    });

    await t('E2E 超时预算：挂起不结束的下载在预算内失败并清理', async () => {
        const dest = join(ws, 'stall.bin');
        const t0 = Date.now();
        const r = await download({
            cfg: cfgFor({ timeoutMs: 3600, probeTimeoutMs: 400 }),
            env: fakeEnv,
            url: `${base}/stall`,
            dest,
        });
        const elapsed = Date.now() - t0;
        assert.equal(r.ok, false);
        assert.ok(elapsed < 8000, `download took ${elapsed}ms`);
        assert.match(r.reason, /预算/);
        assert.equal(existsSync(dest), false);
        assert.equal(existsSync(`${dest}.part`), false);
    });
} finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
