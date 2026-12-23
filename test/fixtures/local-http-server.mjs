/**
 * Shared local-only HTTP fixture for Phase 0 tests.
 * Binds 127.0.0.1 on an ephemeral port; never contacts external networks.
 */
import http from 'node:http';

export const DEFAULT_PAYLOAD = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 37) % 251));

export function createLocalHttpServer({ payload = DEFAULT_PAYLOAD, routes, etag = '"local-fixture-etag"', lastModified } = {}) {
    if (!Buffer.isBuffer(payload)) throw new TypeError('payload must be a Buffer');
    let lastModifiedHeader = null;
    if (lastModified !== undefined && lastModified !== null) {
        if (lastModified instanceof Date) {
            if (Number.isNaN(lastModified.getTime())) throw new TypeError('lastModified Date is invalid');
            lastModifiedHeader = lastModified.toUTCString();
        } else if (typeof lastModified === 'number') {
            if (!Number.isFinite(lastModified)) throw new TypeError('lastModified number must be finite');
            lastModifiedHeader = new Date(lastModified).toUTCString();
        } else if (typeof lastModified === 'string') {
            lastModifiedHeader = lastModified;
        } else {
            throw new TypeError('lastModified must be a Date, number, or string');
        }
    }
    const cacheHeaders = () => {
        const h = {};
        if (etag !== null && etag !== false) h.etag = String(etag);
        if (lastModifiedHeader !== null) h['last-modified'] = lastModifiedHeader;
        return h;
    };
    let base = '';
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
                        res.writeHead(416, { 'content-range': 'bytes */' + buf.length });
                        res.end();
                        return;
                    }
                    res.writeHead(206, {
                        'content-length': end - start + 1,
                        'content-range': 'bytes ' + start + '-' + end + '/' + buf.length,
                        'accept-ranges': 'bytes',
                        ...cacheHeaders()
                    });
                    res.end(buf.subarray(start, end + 1));
                    return;
                }
            }
            res.writeHead(200, {
                'content-length': buf.length,
                'accept-ranges': 'bytes',
                ...cacheHeaders()
            });
            res.end(buf);
        };

        if (typeof routes === 'function') {
            const handled = routes(req, res, { url: u, payload, sendWithRange });
            if (handled !== false) return;
        }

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
            // Intentionally never ends: clients must enforce their own timeout budget.
            return;
        }
        res.writeHead(404);
        res.end('not found');
    });

    return {
        server,
        payload,
        get base() { return base; },
        get url() { return base; },
        get port() {
            const addr = server.address();
            return addr && typeof addr === 'object' ? addr.port : null;
        },
        start() {
            if (server.listening) return Promise.resolve(this);
            return new Promise((resolve, reject) => {
                const onErr = (err) => { server.off('listening', onListen); reject(err); };
                const onListen = () => {
                    server.off('error', onErr);
                    const addr = server.address();
                    base = 'http://127.0.0.1:' + addr.port;
                    resolve(this);
                };
                server.once('error', onErr);
                server.once('listening', onListen);
                server.listen(0, '127.0.0.1');
            });
        },
        async close() {
            if (!server.listening) return;
            await new Promise((resolve) => {
                server.close(() => resolve());
                if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            });
        }
    };
}

export async function startLocalHttpServer(options = {}) {
    const fixture = createLocalHttpServer(options);
    await fixture.start();
    return fixture;
}
