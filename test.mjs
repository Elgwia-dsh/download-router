/**
 * download-router — 自检
 *
 *   node test.mjs          纯逻辑（快，不联网）
 *   node test.mjs --live   额外跑一次 status 与 1 MB 探测（需要网络）
 */
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, planRoutes, mirrorCandidates, routeUsable, ROUTES } from './lib/routes.js';
import { resolveConfig, defaultConfig } from './lib/config.js';
import { validateTarget, validateDest, checkDownload } from './lib/guard.js';
import {
    resolvePermission, writeRoots, writability, clampTransportMode,
    normalizePermission, blockedPermission, MODES,
} from './lib/permission.js';
import { writeBaseline, runBaseline } from './lib/baseline.js';
import { createProgressReporter } from './lib/progress.js';

let pass = 0;
let fail = 0;
let skip = 0;
const pending = [];
class Skipped extends Error {}
function t(name, fn) {
    try { fn(); pass++; console.log(`ok   ${name}`); }
    catch (e) {
        if (e instanceof Skipped) { skip++; console.log(`skip ${name}（${e.message}）`); return; }
        fail++; console.log(`FAIL ${name}\n     ${e?.message ?? e}`);
    }
}
function at(name, fn) {
    pending.push({ name, fn });
}

/**
 * 起一个 CLI 子进程拿输出。
 * 受限沙箱里子进程不允许开命名管道（EPERM），这种情况记为 skip，不算失败。
 */
function cli(args, env) {
    try {
        return execFileSync(process.execPath, ['bin/dl.js', ...args], {
            encoding: 'utf8',
            timeout: 180000,
            env: { ...process.env, ...(env ?? {}) },
        });
    } catch (e) {
        if (e?.code === 'EPERM') throw new Skipped('沙箱子进程不允许管道');
        if (typeof e?.stdout === 'string' && e.stdout.trim()) return e.stdout; // 退出码 1 + JSON 输出
        throw e;
    }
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

/* 权限天花板：只收不放 */
const ws = join(tmpdir(), 'dr-ws');
const permWs = { mode: 'workspace-write', workspaceRoot: ws };
const permRo = { mode: 'read-only' };
const permFull = { mode: 'danger-full-access', workspaceRoot: ws };

t('permission: 模式取值与 DSH 一致', () => {
    assert.deepEqual([...MODES], ['read-only', 'workspace-write', 'danger-full-access']);
    assert.equal(normalizePermission({ mode: 'read-only' }).mode, 'read-only');
    assert.equal(normalizePermission({ nope: 1 }), null);
});
t('permission: 宿主没给策略 → 按只读处理（fail closed）', () => {
    const r = resolvePermission({}, {});
    assert.equal(r.canWrite, false);
    assert.equal(r.permission.mode, 'read-only');
    assert.ok(r.reason.includes('只读'));
});
t('permission: 只读不许写，理由说清楚', () => {
    const r = resolvePermission({ permission: permRo }, {});
    assert.equal(r.canWrite, false);
    assert.match(r.reason, /只读/);
});
t('permission: 只写工作区 → 可写根就是工作区', () => {
    const r = resolvePermission({ permission: permWs }, {});
    assert.equal(r.canWrite, true);
    assert.equal(r.permission.writableRoots.length, 1);
    assert.equal(r.permission.writableRoots[0].toLowerCase(), ws.toLowerCase());
});
t('permission: 只写工作区但没给根 → 不许写', () => {
    const r = resolvePermission({ permission: { mode: 'workspace-write' } }, {});
    assert.equal(r.canWrite, false);
});
t('permission: 环境比声明更严时按更严的算（只收不放）', () => {
    const r = resolvePermission({ permission: permFull }, { DSH_PERMISSION_MODE: 'read-only' });
    assert.equal(r.permission.mode, 'read-only');
    assert.equal(r.canWrite, false);
});
t('permission: 环境不能把声明放宽', () => {
    const r = resolvePermission({ permission: permWs }, { DSH_PERMISSION_MODE: 'danger-full-access' });
    assert.equal(r.permission.mode, 'workspace-write');
    assert.ok(!r.permission.writableRoots.includes('C:\\Windows'));
});
t('permission: 配置文件里写 permission 无效', () => {
    const c = resolveConfig({ permission: { mode: 'danger-full-access', workspaceRoot: 'C:\\' } }, {});
    assert.equal(c.permission, null);
});
t('permission: 显式传入的 permission 生效', () => {
    const c = resolveConfig({}, { permission: permRo });
    assert.equal(c.permission.mode, 'read-only');
});
t('permission: 只读时数据目录不建（连探测都不写）', () => {
    const dir = join(tmpdir(), `dr-ro-${Date.now()}`);
    const c = resolveConfig({ dataDir: dir }, { permission: permRo });
    assert.equal(c.dataDir.toLowerCase(), dir.toLowerCase());
    assert.equal(existsSync(dir), false);
    rmSync(dir, { recursive: true, force: true });
});

t('permission: 工作区内的根保留，天花板外的根丢掉', () => {
    const inner = join(ws, '_downloads');
    const roots = writeRoots(normalizePermission(permWs), { allowedDestRoots: [inner, 'C:\\Windows\\System32'] });
    assert.equal(roots.length, 1);
    assert.equal(roots[0].toLowerCase(), inner.toLowerCase());
});
t('permission: 白名单全在天花板外 → 一个根都不许写', () => {
    const roots = writeRoots(normalizePermission(permWs), { allowedDestRoots: ['C:\\Windows\\Temp'] });
    assert.deepEqual(roots, []);
    const w = writability(normalizePermission(permWs), { allowedDestRoots: ['C:\\Windows\\Temp'] });
    assert.equal(w.ok, false);
});
t('permission: 完整权限下白名单照旧生效', () => {
    const out = join(ws, 'out');
    const roots = writeRoots(normalizePermission(permFull), { allowedDestRoots: [out] });
    assert.equal(roots.length, 1);
    assert.equal(roots[0].toLowerCase(), out.toLowerCase());
});
t('permission: 传输模式不能超过天花板', () => {
    assert.equal(clampTransportMode('full', normalizePermission(permWs)), 'sandbox');
    assert.equal(clampTransportMode('full', normalizePermission(permFull)), 'full');
    assert.equal(clampTransportMode(undefined, normalizePermission(permFull)), undefined);
    assert.equal(clampTransportMode('full', blockedPermission('未知')), 'sandbox');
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
t('guard: 空根列表一律拒绝（不退回默认值）', () => {
    const r = validateDest(join(process.cwd(), 'a.bin'), []);
    assert.equal(r.ok, false);
});
t('guard: 组合校验（公网 + 根内）通过', () => {
    const r = checkDownload({
        url: 'https://example.com/a.bin',
        dest: join(ws, '_t', 'a.bin'),
        security: { allowedDestRoots: [ws] },
        permission: normalizePermission(permWs),
    });
    assert.equal(r.ok, true);
});
t('guard: 组合校验（私网）被拒', () => {
    const r = checkDownload({
        url: 'http://127.0.0.1/a.bin',
        dest: join(ws, 'a.bin'),
        security: { allowedDestRoots: [ws] },
        permission: normalizePermission(permWs),
    });
    assert.equal(r.ok, false);
});
t('guard: 只读会话直接拒绝（连探测都不做）', () => {
    const r = checkDownload({
        url: 'https://example.com/a.bin',
        dest: join(ws, 'a.bin'),
        security: { allowedDestRoots: [ws] },
        permission: normalizePermission(permRo),
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'permission');
});
t('guard: 没有权限信息 → 拒绝（fail closed）', () => {
    const r = checkDownload({
        url: 'https://example.com/a.bin',
        dest: join(ws, 'a.bin'),
        security: { allowedDestRoots: [ws] },
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'permission');
});
t('guard: 越出工作区的落盘被拒', () => {
    const r = checkDownload({
        url: 'https://example.com/a.bin',
        dest: join(tmpdir(), '..', 'outside.bin'),
        security: { allowedDestRoots: [ws] },
        permission: normalizePermission(permWs),
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'dest');
});

/* 基准也走同一套权限判定 */
at('baseline: 只读会话不写基准文件', async () => {
    const dir = join(tmpdir(), `dr-base-ro-${Date.now()}`);
    const cfg = resolveConfig({ dataDir: dir }, { permission: permRo });
    const w = writeBaseline(cfg, 'sandbox', { speeds: {} });
    assert.equal(w.ok, false);
    assert.equal(existsSync(dir), false);
    const r = await runBaseline({ cfg, env: envSandbox });
    assert.equal(r.blocked, true);
    assert.equal(r.persisted, false);
    rmSync(dir, { recursive: true, force: true });
});
at('baseline: 基准文件落在天花板内才写', async () => {
    const dir = join(ws, `dr-base-${Date.now()}`);
    const cfg = resolveConfig({ dataDir: dir }, { permission: permWs });
    const w = writeBaseline(cfg, 'sandbox', { speeds: {}, generatedAt: new Date().toISOString() });
    assert.equal(w.ok, true);
    assert.ok(existsSync(join(dir, 'baseline.sandbox.json')));
    rmSync(dir, { recursive: true, force: true });
});

/* CLI 冒烟 */
t('CLI --help 可用', () => {
    const out = cli(['--help']);
    assert.match(out, /download-router/);
});
t('CLI --version 可用', () => {
    const out = cli(['--version']);
    assert.ok(out.includes('1.0.3'), `unexpected version: ${out}`);
});
t('progress: 设置 DL_PROGRESS_FILE 才写，patch 合并', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dr-progress-'));
    const file = join(dir, 'progress.json');
    const report = createProgressReporter(file, { url: 'https://example.com/a.bin', phase: 'preparing' });
    report({ phase: 'downloading', bytes: 100, total: 1000, kbps: 12.5 });
    const data = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(data.url, 'https://example.com/a.bin');
    assert.equal(data.phase, 'downloading');
    assert.equal(data.bytes, 100);
    assert.equal(data.total, 1000);
    assert.equal(data.kbps, 12.5);
    assert.ok(data.startedAt > 0 && data.updatedAt >= data.startedAt);
    const noop = createProgressReporter('');
    assert.doesNotThrow(() => noop({ phase: 'done' }));
    rmSync(dir, { recursive: true, force: true });
});
t('CLI 只读会话拒绝下载（不出网）', () => {
    const out = cli(['https://example.com/a.bin', '--dest', join(tmpdir(), 'a.bin')], {
        DSH_PERMISSION_MODE: 'read-only',
        DL_CONFIG_JSON: JSON.stringify({ destDir: tmpdir() }),
    });
    const j = JSON.parse(out);
    assert.equal(j.ok, false);
    assert.equal(j.blocked, true);
    assert.equal(j.code, 'permission');
});
t('CLI 只读会话拒绝测速', () => {
    const out = cli(['--baseline'], {
        DSH_PERMISSION_MODE: 'read-only',
        DL_CONFIG_JSON: JSON.stringify({ dataDir: join(tmpdir(), 'dr-none') }),
    });
    const j = JSON.parse(out);
    assert.equal(j.ok, false);
    assert.equal(j.blocked, true);
});

if (process.argv.includes('--live')) {
    at('CLI --status 返回合法 JSON', async () => {
        const out = cli(['--status']);
        const j = JSON.parse(out);
        assert.equal(j.ok, true);
        assert.ok(['full', 'sandbox'].includes(j.env.mode));
        assert.ok(j.permission && typeof j.permission.mode === 'string');
    });
    at('探测 1 MB 有结果', async () => {
        const out = cli(['--probe', 'https://speed.cloudflare.com/__down?bytes=1048576']);
        const j = JSON.parse(out);
        assert.ok(Array.isArray(j.results) && j.results.length > 0);
    });
}

for (const { name, fn } of pending) {
    try { await fn(); pass++; console.log(`ok   ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}\n     ${e?.message ?? e}`); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
