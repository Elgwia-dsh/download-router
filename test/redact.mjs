/** 凭据脱敏回归：URL userinfo/敏感查询、文本、对象、history.jsonl 新写入。 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactUrl, redactText, redactDeep } from '../lib/redact.js';
import { proxyEnvironment } from '../lib/proxy-env.js';
import { resolveConfig } from '../lib/config.js';
import { startLocalHttpServer } from './fixtures/local-http-server.mjs';
let pass = 0; let fail = 0;
async function t(name, fn) { try { await fn(); pass++; console.log('ok   ' + name); } catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); } }
await t('R01 URL userinfo 与敏感查询键脱敏；普通 URL/非敏感查询保持原样', () => {
    const r = redactUrl('https://user:pass@example.com/a?x=1&access_token=SECRET&X-Amz-Signature=SIG#frag');
    assert.equal(r.includes('user'), false); assert.equal(r.includes('pass'), false); assert.equal(r.includes('SECRET'), false); assert.equal(r.includes('SIG'), false);
    assert.match(r, /x=1/); assert.match(r, /access_token=\*\*\*/);
    assert.equal(redactUrl('https://example.com/a?x=1&y=2'), 'https://example.com/a?x=1&y=2');
    assert.equal(redactUrl('http://127.0.0.1:8080/file'), 'http://127.0.0.1:8080/file');
    assert.equal(redactUrl('socks5://u:p@127.0.0.1:7890').includes('u:p'), false);
});
await t('R02 文本脱敏：URL 凭据、Bearer/Basic 凭据不残留', () => {
    const s = redactText('fail https://u:p@x.test/a?token=abc&x=1 Authorization: Bearer abc.def.ghi');
    assert.equal(s.includes('u:p'), false); assert.equal(s.includes('abc&'), false); assert.equal(s.includes('abc.def.ghi'), false);
    assert.match(s, /x=1/); assert.match(s, /Bearer \*\*\*/);
});
await t('R03 对象深度脱敏不改原对象，密码/authorization/url 凭据字段均替换', () => {
    const input = { url: 'https://u:p@x.test/a?key=k', password: 'PW', nested: { authorization: 'Bearer z', cookie: 'sid=1', keep: 'ok' }, arr: [{ apiKey: 'AK' }] };
    const copy = structuredClone(input);
    const out = redactDeep(input);
    assert.equal(out.password, '***'); assert.equal(out.nested.authorization, '***'); assert.equal(out.nested.cookie, '***'); assert.equal(out.nested.keep, 'ok'); assert.equal(out.arr[0].apiKey, '***');
    assert.equal(out.url.includes('u:p'), false); assert.equal(out.url.includes('=k'), false); assert.match(out.url, /key=\*\*\*/);
    assert.deepEqual(input, copy);
});
await t('R04 代理环境：凭据只在 env，NO_PROXY 被清空，argv 构造器已不使用代理凭据参数', () => {
    const p = 'http://alice:TOPSECRET@127.0.0.1:7890';
    const env = proxyEnvironment(p);
    assert.equal(env.HTTP_PROXY, p); assert.equal(env.https_proxy, p); assert.equal(env.NO_PROXY, '');
    assert.equal(proxyEnvironment(null), undefined);
    const tr = readFileSync(new URL('../lib/transport.js', import.meta.url), 'utf8');
    const sp = readFileSync(new URL('../lib/special.js', import.meta.url), 'utf8');
    assert.equal(/args\.unshift\(['\"`]--all-proxy/.test(tr), false);
    assert.equal(/args\.push\(['\"`]--proxy/.test(sp), false);
    assert.equal(/http\.proxy=\$\{proxy\}/.test(sp), false);
    assert.match(tr, /conf-path/); assert.match(tr, /DSH_DL_PROXY/);
});
await t('R05 history.jsonl 新写入脱敏：URL userinfo/敏感查询被替换，普通字段保留', async () => {
    const payload = Buffer.from('R05');
    const fixture = await startLocalHttpServer({ payload });
    const root = mkdtempSync(join(tmpdir(), 'dr-redact-hist-'));
    try {
        const ws = join(root, 'ws');
        const dataDir = join(ws, 'data'); mkdirSync(dataDir, { recursive: true });
        for (const mode of ['full', 'sandbox']) writeFileSync(join(dataDir, `baseline.${mode}.json`), JSON.stringify({ version: 2, generatedAt: new Date().toISOString(), mode, proxy: false, speeds: {} }));
        const cfg = resolveConfig({ destDir: ws, dataDir, mirrors: false, proxy: { url: 'http://127.0.0.1:1', autoStart: false }, probeBytes: 16, probeTimeoutMs: 800, probeConcurrency: 1, security: { allowPrivateHosts: true, allowedDestRoots: [ws] } }, { permission: { mode: 'danger-full-access', workspaceRoot: ws } });
        const mod = await import('../lib/router.js');
        const url = `http://user:TOPSECRET@127.0.0.1:${fixture.port}/file?token=QUERYSECRET&x=1`;
        const r = await mod.download({ cfg, url, dest: join(ws, 'r05.bin'), timeoutMs: 10000 });
        assert.equal(r.ok, true, JSON.stringify(r));
        const hist = readFileSync(join(dataDir, 'history.jsonl'), 'utf8');
        assert.equal(hist.includes('TOPSECRET'), false); assert.equal(hist.includes('QUERYSECRET'), false);
        assert.match(hist, /x=1/);
    } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
