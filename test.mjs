/**
 * download-router — 自检
 *
 *   node test.mjs          纯逻辑（快）
 *   node test.mjs --live   额外跑一次 status 与 1 MB 探测（需要网络）
 */
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { classify, planRoutes, mirrorCandidates, routeUsable, ROUTES } from './lib/routes.js';
import { resolveConfig, defaultConfig } from './lib/config.js';
import { validateTarget, validateDest, checkDownload } from './lib/guard.js';

let pass = 0;
let fail = 0;
function t(name, fn) {
    try { fn(); pass++; console.log(`ok   ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}\n     ${e?.message ?? e}`); }
}

const envFull = {
    mode: 'full',
    proxy: { alive: true },
    tools: { curl: 'curl', python: 'python', wget: 'wget', aria2c: null, pwsh: null, powershell: null, ytdlp: null, git: 'git' },
};
const envSandbox = { ...envFull, mode: 'sandbox' };

/* 分类 */
t('classify: github → overseas', () => assert.equal(classify('https://github.com/a/b.zip').kind, 'overseas'));
t('classify: aliyun → domestic', () => assert.equal(classify('https://mirrors.aliyun.com/pypi/simple/').kind, 'domestic'));
t('classify: bilibili → video', () => assert.equal(classify('https://www.bilibili.com/video/BV1').kind, 'video'));
t('classify: unknown → overseas', () => assert.equal(classify('https://cdn.example.net/a.bin').kind, 'overseas'));
t('classify: 非 URL 不抛', () => assert.equal(classify('not a url').kind, 'unknown'));

/* 路径可用性 */
t('routeUsable: 沙箱排除系统 TLS 栈（curl/iwr/bits）', () => {
    for (const id of ['curl-direct', 'iwr-direct', 'bits']) {
        const r = ROUTES.find((x) => x.id === id);
        assert.equal(routeUsable(r, envSandbox), false, id);
    }
    // wget/aria2 走 OpenSSL，沙箱里仍可用
    const wget = ROUTES.find((x) => x.id === 'wget-direct');
    assert.equal(routeUsable(wget, envSandbox), true, 'wget');
});
t('routeUsable: full 保留 curl', () => {
    const r = ROUTES.find((x) => x.id === 'curl-direct');
    assert.equal(routeUsable(r, envFull), true);
});
t('routeUsable: 缺工具就排除', () => {
    const r = ROUTES.find((x) => x.id === 'aria2-direct');
    assert.equal(routeUsable(r, envFull), false);
});
t('routeUsable: 代理没开就排除代理路径', () => {
    const r = ROUTES.find((x) => x.id === 'node-proxy');
    assert.equal(routeUsable(r, { ...envFull, proxy: { alive: false } }), false);
});

/* 排序 */
t('planRoutes: 境外代理优先', () => {
    const p = planRoutes('https://github.com/a/b.zip', envFull);
    assert.equal(p.tiers[0].routes[0].id, 'node-proxy');
});
t('planRoutes: 境内直连优先', () => {
    const p = planRoutes('https://mirrors.aliyun.com/x.whl', envFull);
    assert.equal(p.tiers[0].routes[0].id, 'node-direct');
});
t('planRoutes: 沙箱不出现系统 TLS 栈路径', () => {
    const p = planRoutes('https://github.com/a/b.zip', envSandbox);
    const ids = p.tiers.flatMap((x) => x.routes.map((r) => r.id));
    assert.ok(!ids.includes('curl-direct') && !ids.includes('iwr-direct') && !ids.includes('bits'));
});
t('planRoutes: 视频站带 yt-dlp（有才带）', () => {
    const withTool = planRoutes('https://www.bilibili.com/video/BV1', { ...envFull, tools: { ...envFull.tools, ytdlp: 'yt-dlp' } });
    assert.ok(withTool.tiers.some((x) => x.routes.some((r) => r.id === 'ytdlp')));
    const without = planRoutes('https://www.bilibili.com/video/BV1', envFull);
    assert.ok(!without.tiers.some((x) => x.routes.some((r) => r.id === 'ytdlp')));
});

/* 镜像 */
t('mirror: GitHub release 生成加速候选', () => {
    const m = mirrorCandidates('https://github.com/o/r/releases/download/v1/a.bin');
    assert.ok(m.length >= 2);
    assert.ok(m[0].url.startsWith('https://'));
});
t('mirror: raw 生成候选', () => {
    assert.ok(mirrorCandidates('https://raw.githubusercontent.com/o/r/main/a.txt').length >= 1);
});
t('mirror: huggingface 转 hf-mirror', () => {
    const m = mirrorCandidates('https://huggingface.co/o/r/resolve/main/a.bin');
    assert.equal(m[0].url, 'https://hf-mirror.com/o/r/resolve/main/a.bin');
});
t('mirror: 普通站点不生成', () => {
    assert.equal(mirrorCandidates('https://example.com/a.bin').length, 0);
});

/* 配置 */
t('config: 默认值不绑定机器', () => {
    const c = resolveConfig();
    assert.ok(c.destDir.length > 0);
    assert.ok(c.proxy.url.length > 0);
    assert.equal(c.python, '');
    assert.equal(c.proxy.exe, '');
});
t('config: 文件覆盖生效', () => {
    const c = resolveConfig({ failRatio: 0.7, proxy: { url: 'http://127.0.0.1:1080' } });
    assert.equal(c.failRatio, 0.7);
    assert.equal(c.proxy.url, 'http://127.0.0.1:1080');
    assert.equal(c.proxy.autoStart, defaultConfig().proxy.autoStart);
});

/* 安全闸 */
t('guard: 拒绝 localhost', () => {
    assert.equal(validateTarget('http://localhost:8080/a.bin').ok, false);
});
t('guard: 拒绝 127.0.0.1', () => {
    assert.equal(validateTarget('http://127.0.0.1/a.bin').ok, false);
});
t('guard: 拒绝内网段', () => {
    for (const h of ['10.1.2.3', '192.168.1.1', '172.16.0.9', '169.254.1.1']) {
        assert.equal(validateTarget(`http://${h}/a.bin`).ok, false, h);
    }
});
t('guard: 拒绝非 http(s) 协议', () => {
    assert.equal(validateTarget('file:///C:/Windows/win.ini').ok, false);
    assert.equal(validateTarget('ftp://example.com/a.bin').ok, false);
});
t('guard: 允许公网 https', () => {
    const r = validateTarget('https://github.com/a/b.zip');
    assert.equal(r.ok, true);
    assert.equal(r.host, 'github.com');
});
t('guard: 显式放行私网', () => {
    assert.equal(validateTarget('http://127.0.0.1/a.bin', { allowPrivateHosts: true }).ok, true);
});
t('guard: 落盘必须落在允许根内', () => {
    const roots = [process.cwd()];
    const inside = validateDest(join(process.cwd(), '_t', 'a.bin'), roots);
    assert.equal(inside.ok, true);
    const outside = validateDest(join(process.cwd(), '..', 'a.bin'), roots);
    assert.equal(outside.ok, false);
});
t('guard: ../ 穿越被拒', () => {
    const roots = [join(process.cwd(), 'sub')];
    assert.equal(validateDest(join(process.cwd(), 'sub', '..', 'x.bin'), roots).ok, false);
});
t('guard: 组合校验（公网 + 根内）通过', () => {
    const r = checkDownload({
        url: 'https://example.com/a.bin',
        dest: join(process.cwd(), '_t', 'a.bin'),
        security: { allowedDestRoots: [process.cwd()] },
    });
    assert.equal(r.ok, true);
});
t('guard: 组合校验（私网）被拒', () => {
    const r = checkDownload({
        url: 'http://127.0.0.1/a.bin',
        dest: join(process.cwd(), 'a.bin'),
        security: { allowedDestRoots: [process.cwd()] },
    });
    assert.equal(r.ok, false);
});

/* CLI 冒烟 */
t('CLI --help 可用', () => {
    const out = execFileSync(process.execPath, ['bin/dl.js', '--help'], { encoding: 'utf8', timeout: 30000 });
    assert.match(out, /download-router/);
});
t('CLI --version 可用', () => {
    const out = execFileSync(process.execPath, ['bin/dl.js', '--version'], { encoding: 'utf8', timeout: 30000 });
    assert.match(out, /1\.0\.0/);
});

if (process.argv.includes('--live')) {
    t('CLI --status 返回合法 JSON', () => {
        const out = execFileSync(process.execPath, ['bin/dl.js', '--status'], { encoding: 'utf8', timeout: 120000 });
        const j = JSON.parse(out);
        assert.equal(j.ok, true);
        assert.ok(['full', 'sandbox'].includes(j.env.mode));
    });
    t('探测 1 MB 有结果', () => {
        const out = execFileSync(process.execPath, ['bin/dl.js', '--probe', 'https://speed.cloudflare.com/__down?bytes=1048576'], { encoding: 'utf8', timeout: 180000 });
        const j = JSON.parse(out);
        assert.ok(Array.isArray(j.results) && j.results.length > 0);
    });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;