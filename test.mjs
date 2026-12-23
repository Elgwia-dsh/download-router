/**
 * download-router — 自检
 *
 *   node test.mjs          纯逻辑（快，不联网）
 *   node test.mjs --live   额外跑一次 status 与 1 MB 探测（需要网络）
 */
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify, planRoutes, mirrorCandidates, routeUsable, ROUTES } from './lib/routes.js';
import { resolveConfig, defaultConfig } from './lib/config.js';
import { validateTarget, validateRedirect, validateDest, checkDownload } from './lib/guard.js';
import {
    resolvePermission, writeRoots, writability, clampTransportMode,
    normalizePermission, blockedPermission, MODES,
} from './lib/permission.js';
import { writeBaseline, runBaseline } from './lib/baseline.js';
import { createProgressReporter } from './lib/progress.js';
import {
    judgeProbe, rankCandidates, floorCandidates, cleanupAttemptArtifacts, bitsFallbackRoute,
} from './lib/router.js';
import { parseArgs } from './bin/dl.js';

let pass = 0;
let fail = 0;
const pending = [];
function t(name, fn) {
    try { fn(); pass++; console.log(`ok   ${name}`); }
    catch (e) {
        fail++; console.log(`FAIL ${name}\n     ${e?.message ?? e}`);
    }
}
function at(name, fn) {
    pending.push({ name, fn });
}

/**
 * 起一个 CLI 子进程拿输出。
 * 不使用 stdout/stderr 管道（受限沙箱不允许命名管道）：JSON 命令用 --result 临时文件，
 * help/version 把 stdout 重定向到临时文件。所有调用都真实执行，失败即断言失败，不再 skip。
 */
function cli(args, env) {
    const dir = mkdtempSync(join(tmpdir(), 'dr-cli-'));
    const resultFile = join(dir, 'result.json');
    const outFile = join(dir, 'stdout.txt');
    const errFile = join(dir, 'stderr.txt');
    const needsResult = !args.includes('--help') && !args.includes('-h') && !args.includes('--version');
    const finalArgs = needsResult ? [...args, '--result', resultFile] : [...args];
    let outFd;
    let errFd;
    try {
        outFd = openSync(outFile, 'w');
        errFd = openSync(errFile, 'w');
        const res = spawnSync(process.execPath, ['bin/dl.js', ...finalArgs], {
            cwd: fileURLToPath(new URL('.', import.meta.url)),
            stdio: ['ignore', outFd, errFd],
            timeout: 180000,
            env: { ...process.env, ...(env ?? {}) },
        });
        closeSync(outFd); outFd = undefined;
        closeSync(errFd); errFd = undefined;
        if (res.error) throw res.error;
        const text = needsResult && existsSync(resultFile) ? readFileSync(resultFile, 'utf8') : readFileSync(outFile, 'utf8');
        if (!text.trim()) {
            const err = readFileSync(errFile, 'utf8');
            throw new Error(`CLI produced no output (status ${res.status}): ${err.trim()}`);
        }
        if (res.status !== 0 && !needsResult) throw new Error(`CLI exited ${res.status}: ${readFileSync(errFile, 'utf8').trim()}`);
        return text;
    } finally {
        if (outFd !== undefined) { try { closeSync(outFd); } catch { /* noop */ } }
        if (errFd !== undefined) { try { closeSync(errFd); } catch { /* noop */ } }
        rmSync(dir, { recursive: true, force: true });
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
t('planRoutes: yt-dlp / git 不自动进候选（只由 --special 显式触发）', () => {
    const withTool = planRoutes('https://www.bilibili.com/video/BV1', { ...envFull, tools: { ...envFull.tools, ytdlp: 'yt-dlp', git: 'git' } });
    assert.ok(!withTool.tiers.some((x) => x.routes.some((r) => r.id === 'ytdlp')));
    assert.ok(!withTool.tiers.some((x) => x.routes.some((r) => r.id === 'git')));
});
t('routeUsable: PowerShell 栈在沙箱不可用（即使装了）', () => {
    const r = ROUTES.find((x) => x.id === 'iwr-direct');
    const tools = { ...envFull.tools, pwsh: 'pwsh' };
    assert.equal(routeUsable(r, { ...envFull, tools }), true);
    assert.equal(routeUsable(r, { ...envSandbox, tools }), false);
    assert.equal(routeUsable({ ...r, proxy: true, id: 'iwr-proxy' }, { ...envSandbox, proxy: { alive: true }, tools }), false);
});

/* 探测判定 / 排序 / 兜底候选 */
t('judgeProbe: 真正的小文件直接放行；截断的大文件不算小文件', () => {
    const opts = { base: 1000, probeBytes: 1048576, failRatio: 0.8 };
    const tiny = judgeProbe({ ok: true, status: 200, bytes: 710, total: 710, kbps: 1 }, opts);
    assert.equal(tiny.small, true);
    assert.equal(tiny.verdict, 'ok');
    const unknownTotal = judgeProbe({ ok: true, status: 200, bytes: 710, total: 0, kbps: 1 }, opts);
    assert.equal(unknownTotal.small, true);
    // 总长 50 MB 只收到 400 KB（超时 / 中断）：不能当小文件，按基准比是慢路
    const truncated = judgeProbe({ ok: true, status: 200, bytes: 400000, total: 50 * 1024 * 1024, kbps: 50 }, opts);
    assert.equal(truncated.small, false);
    assert.equal(truncated.ratio, 0.05);
    assert.equal(truncated.verdict, 'slow');
    // 正常取满 1 MB 的大文件
    const full = judgeProbe({ ok: true, status: 206, bytes: 1048576, total: 50 * 1024 * 1024, kbps: 1200 }, opts);
    assert.equal(full.small, false);
    assert.equal(full.verdict, 'ok');
    // 连不上 → fail
    assert.equal(judgeProbe({ ok: false, bytes: 0, kbps: 0 }, opts).verdict, 'fail');
    // 没量过基准 → 不比较，允许用
    const unmeasured = judgeProbe({ ok: true, status: 206, bytes: 1048576, total: 0, kbps: 100 }, { base: null, probeBytes: 1048576, failRatio: 0.8 });
    assert.equal(unmeasured.ratio, null);
    assert.equal(unmeasured.verdict, 'ok');
});
t('rankCandidates: 小文件优先 → 有基准比值的优先 → 速度快的优先', () => {
    const list = [
        { id: 'a-unmeasured-fast', small: false, ratio: null, kbps: 900 },
        { id: 'b-measured-slow', small: false, ratio: 0.9, kbps: 500 },
        { id: 'c-small', small: true, ratio: null, kbps: 1 },
        { id: 'd-measured-fast', small: false, ratio: 0.95, kbps: 700 },
    ].sort(rankCandidates);
    assert.deepEqual(list.map((x) => x.id), ['c-small', 'd-measured-fast', 'b-measured-slow', 'a-unmeasured-fast']);
});
t('floorCandidates: 只留探测成功且达到兜底线的，按速度降序', () => {
    const out = floorCandidates([
        { id: 'failed', ok: false, ratio: 1, kbps: 999 },
        { id: 'unmeasured', ok: true, ratio: null, kbps: 800 },
        { id: 'below', ok: true, ratio: 0.49, kbps: 700 },
        { id: 'at-floor', ok: true, ratio: 0.5, kbps: 100 },
        { id: 'above', ok: true, ratio: 0.75, kbps: 300 },
    ], 0.5);
    assert.deepEqual(out.map((x) => x.id), ['above', 'at-floor']);
});
t('cleanupAttemptArtifacts: 清理 .part / .aria2，按需删目标文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dr-clean-'));
    const dest = join(dir, 'file.bin');
    writeFileSync(dest, 'data');
    writeFileSync(`${dest}.part`, 'part');
    writeFileSync(`${dest}.aria2`, 'ctrl');
    cleanupAttemptArtifacts(dest);
    assert.equal(existsSync(`${dest}.part`), false);
    assert.equal(existsSync(`${dest}.aria2`), false);
    assert.equal(existsSync(dest), true);
    writeFileSync(`${dest}.part`, 'part2');
    cleanupAttemptArtifacts(dest, { removeDest: true });
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(`${dest}.part`), false);
    rmSync(dir, { recursive: true, force: true });
});
t('bitsFallbackRoute: 仅 Windows 完整权限可用，且不依赖代理是否在线', () => {
    const bits = bitsFallbackRoute(envFull);
    const noProxy = bitsFallbackRoute({ ...envFull, proxy: { alive: false } });
    if (process.platform === 'win32') {
        assert.equal(bits?.id, 'bits');
        assert.equal(noProxy?.id, 'bits');
        assert.equal(noProxy?.proxy, false);
    } else {
        assert.equal(bits, null);
        assert.equal(noProxy, null);
    }
    assert.equal(bitsFallbackRoute(envSandbox), null);
    assert.equal(bitsFallbackRoute({ ...envFull, mode: 'sandbox' }), null);
});
t('CLI parseArgs: 布尔开关不会吃掉后面的 URL', () => {
    const a = parseArgs(['--no-mirrors', 'https://example.com/a.bin']);
    assert.equal(a['no-mirrors'], true);
    assert.deepEqual(a._, ['https://example.com/a.bin']);
    const b = parseArgs(['https://example.com/a.bin', '--refresh']);
    assert.equal(b.refresh, true);
    assert.deepEqual(b._, ['https://example.com/a.bin']);
    const c = parseArgs(['--dest', 'D:/x/a.bin', 'https://example.com/a.bin']);
    assert.equal(c.dest, 'D:/x/a.bin');
    assert.deepEqual(c._, ['https://example.com/a.bin']);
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
t('guard: 尾点 localhost 与 IPv4 映射的 IPv6 私网也被拒', () => {
    assert.equal(validateTarget('http://localhost.:8080/a.bin').ok, false);
    assert.equal(validateTarget('http://[::1]/a.bin').ok, false);
    assert.equal(validateTarget('http://[::ffff:127.0.0.1]/a.bin').ok, false);
    assert.equal(validateTarget('http://[::ffff:10.0.0.1]/a.bin').ok, false);
    assert.equal(validateTarget('http://[::ffff:192.168.1.1]/a.bin').ok, false);
    assert.equal(validateTarget('http://[::ffff:8.8.8.8]/a.bin').ok, true);
    assert.equal(validateTarget('http://[::ffff:127.0.0.1]/a.bin', { allowPrivateHosts: true }).ok, true);
});
t('guard: validateRedirect 逐跳拦截公网 → 私网 / 非 http(s)', () => {
    const from = 'https://example.com/start';
    assert.equal(validateRedirect(from, '/next', {}).ok, true);
    assert.equal(validateRedirect(from, 'https://example.com/next', {}).ok, true);
    const toPrivate = validateRedirect(from, 'http://127.0.0.1/secret', {});
    assert.equal(toPrivate.ok, false);
    assert.match(toPrivate.reason, /私网|环回/);
    assert.equal(validateRedirect(from, 'http://localhost./admin', {}).ok, false);
    assert.equal(validateRedirect(from, 'file:///etc/passwd', {}).ok, false);
    assert.equal(validateRedirect(from, 'ftp://example.com/x', {}).ok, false);
    assert.equal(validateRedirect(from, 'http://[::ffff:10.0.0.1]/x', {}).ok, false);
    assert.equal(validateRedirect(from, 'http://127.0.0.1/secret', { allowPrivateHosts: true }).ok, true);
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
    assert.ok(out.includes('1.0.5'), `unexpected version: ${out}`);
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
t('progress: 高频字节更新节流落盘，阶段/路线变化立即写', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dr-progress2-'));
    const file = join(dir, 'progress.json');
    let fakeNow = 1000;
    const timers = [];
    const report = createProgressReporter(file, { url: 'https://example.com/a.bin', phase: 'preparing' }, {
        intervalMs: 200,
        now: () => fakeNow,
        setTimeoutImpl: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return entry; },
        clearTimeoutImpl: (t) => { if (t) t.cleared = true; },
    });
    // 阶段变化：立即写盘
    report({ phase: 'downloading', bytes: 0, total: 1000, kbps: 0 });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).phase, 'downloading');
    assert.equal(timers.length, 0);
    // 同一时间窗内高频字节更新：合并，只挂一个定时器，文件暂时不重写
    fakeNow = 1010;
    report({ bytes: 100 });
    fakeNow = 1020;
    report({ bytes: 200 });
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 190);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).bytes, 0);
    // 定时器到点：把最新状态写出去
    fakeNow = 1030;
    timers[0].fn();
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).bytes, 200);
    // 路线变化：立即写并取消待写定时器
    fakeNow = 1040;
    report({ bytes: 300 });
    assert.equal(timers.length, 2);
    fakeNow = 1050;
    report({ route: 'node-proxy' });
    assert.equal(timers[1].cleared, true);
    let data = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(data.route, 'node-proxy');
    assert.equal(data.bytes, 300);
    // done 立即落盘
    fakeNow = 1060;
    report({ bytes: 400 });
    report({ phase: 'done', ok: true, bytes: 1000, total: 1000 });
    data = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(data.phase, 'done');
    assert.equal(data.ok, true);
    assert.equal(data.bytes, 1000);
    // flush() 强制写出内存里的最新状态
    fakeNow = 1070;
    report({ bytes: 500 });
    report.flush();
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).bytes, 500);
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
