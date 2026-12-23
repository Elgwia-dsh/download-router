import assert from 'node:assert/strict';
import http from 'node:http';
import { createLocalHttpServer, startLocalHttpServer, DEFAULT_PAYLOAD } from './fixtures/local-http-server.mjs';

let pass = 0;
let fail = 0;
async function t(name, fn) {
    try { await fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); }
}

function request(base, path, options = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(base + path, { method: options.method || 'GET', headers: options.headers || {} }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), complete: true }));
            res.on('error', (err) => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), complete: false, error: err }));
        });
        req.on('error', reject);
        req.setTimeout(options.timeoutMs || 3000, () => req.destroy(new Error('client timeout')));
        req.end();
    });
}

const fixture = await startLocalHttpServer();
try {
    await t('T06 fixture: 127.0.0.1 ephemeral port and /file 200', async () => {
        assert.match(fixture.base, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.ok(fixture.port > 0);
        const r = await request(fixture.base, '/file');
        assert.equal(r.status, 200);
        assert.equal(Number(r.headers['content-length']), DEFAULT_PAYLOAD.length);
        assert.equal(r.headers['accept-ranges'], 'bytes');
        assert.equal(r.headers.etag, '"local-fixture-etag"');
        assert.deepEqual(r.body, DEFAULT_PAYLOAD);
    });

    await t('T06 fixture: Range 206 and 416', async () => {
        const r = await request(fixture.base, '/file', { headers: { range: 'bytes=10-19' } });
        assert.equal(r.status, 206);
        assert.equal(r.headers['content-range'], 'bytes 10-19/' + DEFAULT_PAYLOAD.length);
        assert.equal(Number(r.headers['content-length']), 10);
        assert.deepEqual(r.body, DEFAULT_PAYLOAD.subarray(10, 20));
        const r2 = await request(fixture.base, '/file', { headers: { range: 'bytes=5-' } });
        assert.equal(r2.status, 206);
        assert.deepEqual(r2.body, DEFAULT_PAYLOAD.subarray(5));
        const bad = await request(fixture.base, '/file', { headers: { range: 'bytes=999-' } });
        assert.equal(bad.status, 416);
        assert.equal(bad.headers['content-range'], 'bytes */' + DEFAULT_PAYLOAD.length);
    });

    await t('T06 fixture: /redir and /redir2 redirect chain headers', async () => {
        const a = await request(fixture.base, '/redir');
        assert.equal(a.status, 302);
        assert.equal(a.headers.location, '/file');
        const b = await request(fixture.base, '/redir2');
        assert.equal(b.status, 301);
        assert.equal(b.headers.location, '/redir');
    });

    await t('T06 fixture: /truncated is incomplete and /missing is 404', async () => {
        const r = await request(fixture.base, '/truncated');
        assert.equal(r.status, 200);
        assert.equal(r.complete, false, 'truncated response must not complete normally');
        assert.ok(r.body.length <= 100);
        const missing = await request(fixture.base, '/missing');
        assert.equal(missing.status, 404);
        assert.equal(missing.body.toString('utf8'), 'not found');
    });

    await t('T06 fixture: /stall sends partial body and never ends by itself', async () => {
        const got = await new Promise((resolve, reject) => {
            const req = http.request(fixture.base + '/stall', (res) => {
                let received = 0;
                let ended = false;
                res.on('data', (c) => { received += c.length; });
                res.on('end', () => { ended = true; });
                res.on('error', () => {});
                setTimeout(() => {
                    req.destroy();
                    resolve({ received, ended, status: res.statusCode });
                }, 180);
            });
            req.on('error', () => {});
            req.setTimeout(1000, () => req.destroy(new Error('timeout')));
            req.end();
        });
        assert.equal(got.status, 200);
        assert.equal(got.received, 10);
        assert.equal(got.ended, false);
    });

    await t('T06 fixture: ETag and Last-Modified are configurable for 200 and 206', async () => {
        const customHeaders = createLocalHttpServer({
            etag: '"custom-etag-v2"',
            lastModified: new Date('2026-12-24T00:00:00.000Z')
        });
        await customHeaders.start();
        try {
            const full = await request(customHeaders.base, '/file');
            assert.equal(full.status, 200);
            assert.equal(full.headers.etag, '"custom-etag-v2"');
            assert.equal(full.headers['last-modified'], 'Thu, 24 Dec 2026 00:00:00 GMT');
            const ranged = await request(customHeaders.base, '/file', { headers: { range: 'bytes=0-9' } });
            assert.equal(ranged.status, 206);
            assert.equal(ranged.headers.etag, '"custom-etag-v2"');
            assert.equal(ranged.headers['last-modified'], 'Thu, 24 Dec 2026 00:00:00 GMT');
        } finally {
            await customHeaders.close();
        }
    });

    await t('T06 fixture: custom routes and close is clean', async () => {
        const custom = createLocalHttpServer({
            routes: (req, res) => {
                if (req.url === '/custom') {
                    res.writeHead(200, { 'content-type': 'text/plain' });
                    res.end('custom-ok');
                    return true;
                }
                return false;
            }
        });
        await custom.start();
        assert.notEqual(custom.port, fixture.port);
        const r = await request(custom.base, '/custom');
        assert.equal(r.status, 200);
        assert.equal(r.body.toString('utf8'), 'custom-ok');
        const fallback = await request(custom.base, '/file');
        assert.equal(fallback.status, 200);
        await custom.close();
        assert.equal(custom.server.listening, false);
    });
} finally {
    await fixture.close();
    assert.equal(fixture.server.listening, false);
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
