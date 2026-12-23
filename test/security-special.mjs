/**
 * 前置安全修复集成回归：special 不回落、sha256 缺失/不匹配、默认不覆盖、目标锁、
 * Node 已校验 IP 绑定、不可绑定传输栈 fail-closed。
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { download } from '../lib/router.js';
import { fetchToFile, evaluateShaRequirement } from '../lib/transport.js';
import { resolveConfig } from '../lib/config.js';
import { parseArgs } from '../bin/dl.js';
import { acquireDestLock, releaseDestLock, destLockPath } from '../lib/dest-lock.js';
import { startLocalHttpServer } from './fixtures/local-http-server.mjs';

const payload = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 37) % 251));
let slowHits = 0;
let slowArrived;
const slowArrivedPromise = new Promise((resolve) => { slowArrived = resolve; });
const fixture = await startLocalHttpServer({
    payload,
    routes(req, res, { url }) {
        if (url.pathname === '/slow') {
            slowHits++;
            if (slowHits === 1) slowArrived();
            setTimeout(() => {
                try { res.writeHead(200, { 'content-length': payload.length }); res.end(payload); } catch { /* noop */ }
            }, 180);
            return;
        }
        return false;
    },
});
const base = fixture.base;
const root = mkdtempSync(join(tmpdir(), 'dr-sec-special-'));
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

let pass = 0; let fail = 0;
async function t(name, fn) {
    try { await fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); }
}

try {
    await t('S07 sha256 判定：仅显式预期且实际摘要匹配才 verified=true', () => {
        assert.deepEqual(evaluateShaRequirement({ expected: undefined, actual: undefined }), { required: false, ok: true, verified: false });
        const missing = evaluateShaRequirement({ expected: 'a'.repeat(64), actual: undefined });
        assert.equal(missing.ok, false);
        assert.equal(missing.code, 'VERIFICATION_UNAVAILABLE');
        assert.equal(missing.verified, false);
        const bad = evaluateShaRequirement({ expected: 'a'.repeat(64), actual: 'b'.repeat(64) });
        assert.equal(bad.ok, false);
        assert.equal(bad.code, 'CHECKSUM_MISMATCH');
        const ok = evaluateShaRequirement({ expected: 'A'.repeat(64), actual: 'a'.repeat(64) });
        assert.equal(ok.ok, true);
        assert.equal(ok.verified, true);
    });

    await t('S08 special=ytdlp 失败不回落通用 HTTP', async () => {
        const dest = join(ws, 'video.mp4');
        const env = { ...fakeEnv, tools: { ...fakeEnv.tools, ytdlp: join(root, 'missing-ytdlp.exe') } };
        const r = await download({ cfg: cfgFor(), env, url: `${base}/file`, dest, special: 'ytdlp' });
        assert.equal(r.ok, false);
        assert.equal(r.route, 'ytdlp');
        assert.equal(existsSync(dest), false);
        assert.equal(r.attempts.length, 1);
        assert.equal(r.attempts[0].route, 'ytdlp');
        assert.equal(r.attempts.some((a) => a.route === 'node-direct'), false);
    });

    await t('S09 special=git 失败不回落通用 HTTP', async () => {
        const dest = join(ws, 'repo.git');
        const env = { ...fakeEnv, tools: { ...fakeEnv.tools, git: join(root, 'missing-git.exe') } };
        const r = await download({ cfg: cfgFor(), env, url: `${base}/repo.git`, dest, special: 'git' });
        assert.equal(r.ok, false);
        assert.equal(r.route, 'git');
        assert.equal(existsSync(join(ws, 'repo')), false);
        assert.equal(r.attempts.length, 1);
        assert.equal(r.attempts[0].route, 'git');
    });

    await t('S10 默认不覆盖已有目标，且不发起网络/不改文件', async () => {
        const dest = join(ws, 'existing.bin');
        writeFileSync(dest, 'KEEP-ME');
        const r = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/file`, dest });
        assert.equal(r.ok, false);
        assert.equal(r.code, 'DESTINATION_EXISTS');
        assert.equal(readFileSync(dest, 'utf8'), 'KEEP-ME');
        assert.equal(existsSync(destLockPath(dest)), false);
        const cli = parseArgs(['https://example.com/a', '--overwrite']);
        assert.equal(cli.overwrite, true);
        assert.deepEqual(cli._, ['https://example.com/a']);
    });

    await t('S11 overwrite:true 才允许替换目标；成功结果 verified=false（未要求校验）', async () => {
        const dest = join(ws, 'existing.bin');
        const r = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/file`, dest, overwrite: true });
        assert.equal(r.ok, true, r.error || r.reason);
        assert.equal(r.verified, false);
        assert.deepEqual(readFileSync(dest), payload);
        assert.equal(existsSync(`${dest}.part`), false);
        assert.equal(existsSync(destLockPath(dest)), false);
    });

    await t('S12 并发同目标：后到者 DESTINATION_BUSY，前者成功且锁被释放', async () => {
        const dest = join(ws, 'race.bin');
        const first = download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/slow`, dest });
        await slowArrivedPromise;
        const second = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/file`, dest });
        assert.equal(second.ok, false);
        assert.equal(second.code, 'DESTINATION_BUSY');
        const r1 = await first;
        assert.equal(r1.ok, true, r1.error || r1.reason);
        assert.deepEqual(readFileSync(dest), payload);
        assert.equal(existsSync(destLockPath(dest)), false);
        assert.equal(existsSync(`${dest}.part`), false);
    });

    await t('S13 校验失败后目标锁释放，可重新下载同目标', async () => {
        const dest = join(ws, 'retry.bin');
        const bad = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/file`, dest, sha256: '0'.repeat(64) });
        assert.equal(bad.ok, false);
        assert.equal(existsSync(dest), false);
        assert.equal(existsSync(destLockPath(dest)), false);
        assert.equal(bad.attempts.some((a) => a.result === 'sha256 mismatch'), true);
        const good = await download({ cfg: cfgFor(), env: fakeEnv, url: `${base}/file`, dest });
        assert.equal(good.ok, true, good.error || good.reason);
        assert.deepEqual(readFileSync(dest), payload);
    });

    await t('S14 目标锁：死 PID 的旧锁可回收，释放后无残留', () => {
        const dest = join(ws, 'stale-lock.bin');
        const a = acquireDestLock(dest);
        assert.equal(a.ok, true);
        assert.equal(releaseDestLock(dest, a.token), true);
        writeFileSync(destLockPath(dest), JSON.stringify({ pid: 999999999, host: hostname(), token: 'stale' }));
        const b = acquireDestLock(dest);
        assert.equal(b.ok, true);
        assert.equal(releaseDestLock(dest, b.token), true);
        assert.equal(existsSync(destLockPath(dest)), false);
    });

    await t('S15 Node 传输绑定已校验 IP：自定义域名按注入解析连接，且公网模式拒绝解析到私网', async () => {
        let calls = 0;
        const lookup = async (host) => { calls++; assert.equal(host, 'pinned.test'); return [{ address: '127.0.0.1', family: 4 }]; };
        const route = { id: 'node-direct', stack: 'node', proxy: false, tier: 1 };
        const dest = join(ws, 'pinned.bin');
        const cfg = cfgFor({ security: { allowPrivateHosts: true, allowedDestRoots: [ws], lookup } });
        const r = await fetchToFile(route, `http://pinned.test:${fixture.port}/file`, { cfg, env: fakeEnv, dest, timeoutMs: 5000 });
        assert.equal(r.ok, true, r.error);
        assert.deepEqual(readFileSync(dest), payload);
        assert.ok(calls >= 1);
        const callsBefore = calls;
        const dest2 = join(ws, 'blocked.bin');
        const cfgPublic = cfgFor({ security: { allowPrivateHosts: false, allowedDestRoots: [ws], lookup } });
        const r2 = await fetchToFile(route, `http://pinned.test:${fixture.port}/file`, { cfg: cfgPublic, env: fakeEnv, dest: dest2, timeoutMs: 3000 });
        assert.equal(r2.ok, false);
        assert.match(r2.error, /拒绝私网|redirect blocked/);
        assert.equal(existsSync(dest2), false);
        assert.equal(calls, callsBefore + 1);
    });

    await t('S16b Node 代理 CONNECT 绑定已验证 IP（而非重新解析域名）', async () => {
        const connects = [];
        const proxy = net.createServer((client) => {
            let buf = Buffer.alloc(0);
            const onData = (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                const idx = buf.indexOf('\r\n\r\n');
                if (idx < 0) return;
                client.removeListener('data', onData);
                const head = buf.subarray(0, idx).toString('latin1');
                const m = /^CONNECT ([^ ]+) HTTP\/1\.1/.exec(head);
                if (!m) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
                const pos = m[1].lastIndexOf(':');
                const host = m[1].slice(0, pos).replace(/^\[|\]$/g, '');
                const port = m[1].slice(pos + 1);
                connects.push({ target: m[1], host, port });
                const upstream = net.connect(Number(port), host, () => {
                    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                    const rest = buf.subarray(idx + 4); if (rest.length) upstream.write(rest);
                    upstream.pipe(client); client.pipe(upstream);
                });
                upstream.on('error', () => client.destroy());
            };
            client.on('data', onData); client.on('error', () => {});
        });
        await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
        try {
            const proxyPort = proxy.address().port;
            const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
            const cfg = cfgFor({
                proxy: { url: `http://127.0.0.1:${proxyPort}`, autoStart: false },
                security: { allowPrivateHosts: true, allowedDestRoots: [ws], lookup },
            });
            const dest = join(ws, 'proxy.bin');
            const r = await fetchToFile({ id: 'node-proxy', stack: 'node', proxy: true, tier: 1 },
                `http://pinned.test:${fixture.port}/file`, { cfg, env: fakeEnv, dest, timeoutMs: 5000 });
            assert.equal(r.ok, true, r.error);
            assert.deepEqual(readFileSync(dest), payload);
            assert.ok(connects.length >= 1);
            assert.equal(connects[0].host, '127.0.0.1');
            assert.equal(connects[0].port, String(fixture.port));
            assert.equal(connects[0].target, `127.0.0.1:${fixture.port}`);
        } finally {
            await new Promise((resolve) => { proxy.close(resolve); if (typeof proxy.closeAllConnections === 'function') proxy.closeAllConnections(); });
        }
    });

    await t('S16 不能绑定已验证 IP 的传输栈在公网目标下 fail-closed', async () => {
        const route = { id: 'wget-direct', stack: 'wget', proxy: false, tier: 3 };
        const cfg = cfgFor({ security: { allowPrivateHosts: false, allowedDestRoots: [ws] } });
        const r = await fetchToFile(route, 'https://example.com/file', { cfg, env: fakeEnv, dest: join(ws, 'never.bin'), timeoutMs: 1000 });
        assert.equal(r.ok, false);
        assert.match(r.error, /cannot bind validated IP/);
        assert.equal(existsSync(join(ws, 'never.bin')), false);
    });
} finally {
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
