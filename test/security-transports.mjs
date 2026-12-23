/**
 * 前置安全修复传输栈绑定回归：Python 直连（pin getaddrinfo + 自建 opener 逐跳重定向）
 * 与 curl 直连（每跳 --resolve 绑定）。缺少可选外部工具时不伪造通过，仅输出 NOTE。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchToFile } from '../lib/transport.js';
import { resolveConfig } from '../lib/config.js';
import { whichSync } from '../lib/detect.js';
import { startLocalHttpServer } from './fixtures/local-http-server.mjs';

const payload = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 37) % 251));
const fixture = await startLocalHttpServer({ payload });
const root = mkdtempSync(join(tmpdir(), 'dr-sec-transports-'));
const ws = join(root, 'ws');
const dataDir = join(ws, 'data');
mkdirSync(dataDir, { recursive: true });
for (const mode of ['full', 'sandbox']) {
    writeFileSync(join(dataDir, `baseline.${mode}.json`), JSON.stringify({ version: 2, generatedAt: new Date().toISOString(), mode, proxy: false, speeds: {} }));
}
const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
const cfg = resolveConfig({
    destDir: ws, dataDir,
    proxy: { url: 'http://127.0.0.1:1', autoStart: false },
    mirrors: false, probeBytes: 64, probeTimeoutMs: 800, probeConcurrency: 1, timeoutMs: 15000,
    security: { allowPrivateHosts: true, allowedDestRoots: [ws], lookup },
}, { permission: { mode: 'danger-full-access', workspaceRoot: ws } });
const baseEnv = {
    mode: 'sandbox',
    proxy: { alive: false, url: 'http://127.0.0.1:1', exe: '', configDir: '', profile: '' },
    tools: { curl: null, wget: null, aria2c: null, pwsh: null, powershell: null, ytdlp: null, git: null, python: null },
    os: { platform: process.platform, arch: process.arch, win: process.platform === 'win32' },
    tls: { ok: false, status: 0, err: '' },
};
let pass = 0; let fail = 0;
async function t(name, fn) {
    try { await fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); }
}
try {
    const py = whichSync('python') || whichSync('python3');
    if (py) {
        await t('S23 Python 直连固定已验证 IP 并逐跳校验重定向', async () => {
            const dest = join(ws, 'python-redir.bin');
            const env = { ...baseEnv, tools: { ...baseEnv.tools, python: py }, python: { path: py, version: 'test' } };
            const r = await fetchToFile({ id: 'py-direct', stack: 'python', proxy: false, tier: 2 },
                `http://pinned.test:${fixture.port}/redir2`, { cfg, env, dest, timeoutMs: 10000 });
            assert.equal(r.ok, true, r.error);
            assert.deepEqual(readFileSync(dest), payload);
        });
    } else {
        console.log('NOTE python not installed; Python binding test not exercised');
    }
    const curl = whichSync('curl');
    if (curl) {
        await t('S24 curl 直连每跳 --resolve 绑定已验证 IP', async () => {
            const dest = join(ws, 'curl-redir.bin');
            const env = { ...baseEnv, tools: { ...baseEnv.tools, curl } };
            const r = await fetchToFile({ id: 'curl-direct', stack: 'curl', proxy: false, tier: 3 },
                `http://pinned.test:${fixture.port}/redir2`, { cfg, env, dest, timeoutMs: 10000 });
            assert.equal(r.ok, true, r.error);
            assert.deepEqual(readFileSync(dest), payload);
        });
    } else {
        console.log('NOTE curl not installed; curl binding test not exercised');
    }
} finally {
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
