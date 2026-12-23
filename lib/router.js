/**
 * download-router — 调度核心
 *
 * 一次下载 = 分级 → 并发匹配 → 择优 → 落盘 → 降级 → 兜底，全程脚本内决定。
 *
 * tier 1  node 直连 / 代理          （最快，OpenSSL，沙箱可用）
 * tier 2  python 直连 / 代理        （第二栈）
 * tier 3  curl / wget / aria2 / IWR （系统栈，沙箱下自动排除）
 * tier 4  BITS / yt-dlp / git       （特殊场景）
 * tier 5  人工兜底
 *
 * 镜像变体（GitHub 加速、HF 镜像等）作为同一 tier 的 +0.5 变体参与匹配。
 */
import { existsSync, mkdirSync, appendFileSync, statSync, unlinkSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { classify, mirrorCandidates, planRoutes, routeById, routeUsable } from './routes.js';
import { fetchToFile, probe, ensureProxy, sha256File, evaluateShaRequirement } from './transport.js';
import { detectEnv, isStale, readBaseline, runBaseline } from './baseline.js';
import { ytdlpDownload, gitClone } from './special.js';
import { checkDownloadResolved, resolveTarget } from './guard.js';
import { clampTransportMode, describePermission, resolvePermission } from './permission.js';
import { startProgressWatcher } from './progress.js';
import { acquireDestLock, releaseDestLock } from './dest-lock.js';
import { redactDeep, redactText, redactUrl } from './redact.js';

function nowIso() {
    return new Date().toISOString();
}

function logHistory(cfg, entry) {
    // 写历史也是写：权限不允许就不留痕，免得下载本身被这行拖成越权。
    if (!resolvePermission(cfg).canWrite) return;
    try {
        mkdirSync(cfg.dataDir, { recursive: true });
        appendFileSync(join(cfg.dataDir, 'history.jsonl'), JSON.stringify(redactDeep({ ...entry, ...(entry && typeof entry.url === 'string' ? { url: redactUrl(entry.url) } : {}) })) + '\n', 'utf8');
    } catch { /* 记录失败不影响下载 */ }
}

export function fileNameFromUrl(url) {
    try {
        const u = new URL(url);
        const name = decodeURIComponent(basename(u.pathname));
        if (name && name !== '/' && name !== '.') return name;
    } catch { /* noop */ }
    return 'download.bin';
}

function baselineKbps(baseline, routeId, cls) {
    const s = baseline?.speeds?.[`${routeId}|${cls}`];
    if (!s || !s.ok || !(s.kbps > 0)) return null;
    return s.kbps;
}

function baselineDead(baseline, routeId, cls) {
    const s = baseline?.speeds?.[`${routeId}|${cls}`];
    return Boolean(s && s.ok === false);
}

/** 同层候选排序：小文件优先 → 有基准比值的优先 → 实测速度快的优先。 */
export function rankCandidates(a, b) {
    const sa = a.small ? 0 : 1;
    const sb = b.small ? 0 : 1;
    if (sa !== sb) return sa - sb;
    const na = a.ratio === null ? 1 : 0;
    const nb = b.ratio === null ? 1 : 0;
    if (na !== nb) return na - nb;
    return b.kbps - a.kbps;
}

/**
 * 探测结果判定（纯函数，可单测）。
 *
 * 小文件不按速度挑，但必须是「真的小」：只有确认总长不超过探测量，或者服务端没给
 * 总长且 200 返回的确实小于探测量，才算小文件。总长超过探测量却只收到一小段
 * （超时 / 中断）是截断的大文件，不能误判成小文件，否则慢路会被排到最前面。
 */
export function judgeProbe(r, { base = null, probeBytes = 1048576, failRatio = 0.8 } = {}) {
    const ok = Boolean(r?.ok);
    const bytes = Number(r?.bytes ?? 0);
    const total = Number(r?.total ?? 0);
    const status = Number(r?.status ?? 0);
    const kbps = Number(r?.kbps ?? 0);
    const ratio = base && ok ? kbps / base : null;
    const small = ok && (
        (total > 0 && total <= probeBytes) ||
        (!(total > 0) && bytes > 0 && bytes < probeBytes && status === 200)
    );
    const verdict = !ok ? 'fail' : (small ? 'ok' : (ratio !== null && ratio < failRatio ? 'slow' : 'ok'));
    return { ok, small, kbps: Math.round(kbps * 10) / 10, status, total, ratio, verdict };
}

/** 降级兜底候选：探测成功、有基准比值且达到兜底线的路径，快的在前。 */
export function floorCandidates(probed, floorRatio = 0.5) {
    return probed
        .filter((p) => p.ok && p.ratio !== null && p.ratio >= floorRatio)
        .sort((a, b) => b.kbps - a.kbps);
}

/** 清理一次尝试可能留下的半成品：.part / aria2 控制文件；removeDest 时才删目标文件本身。 */
export function cleanupAttemptArtifacts(dest, { removeDest = false } = {}) {
    for (const p of [`${dest}.part`, `${dest}.part.meta.json`, `${dest}.part.aria2`, `${dest}.aria2`]) {
        try { unlinkSync(p); } catch { /* noop */ }
    }
    if (removeDest) {
        try { unlinkSync(dest); } catch { /* noop */ }
    }
}

/**
 * BITS 兜底路由：BITS 不支持 Range 探测，所以永远不进常规候选；只在 Windows
 * 完整权限（env.mode === 'full'）且其它路径都没成功时最后再试一次。
 */
export function bitsFallbackRoute(env) {
    const base = routeById('bits');
    if (!base) return null;
    const route = { ...base, proxy: Boolean(env?.proxy?.alive) };
    return routeUsable(route, env) ? route : null;
}

/**
 * 分批并发探测：所有候选（路径 × URL 变体）一起匹配，并发数受控。
 */
async function probeCandidates(items, { cfg, env, cls, baseline }) {
    const out = [];
    let idx = 0;
    const worker = async () => {
        while (idx < items.length) {
            const i = idx++;
            const item = items[i];
            const r = await probe(item.route, item.url, {
                cfg,
                env,
                bytes: cfg.probeBytes,
                timeoutMs: cfg.probeTimeoutMs,
            });
            const base = baselineKbps(baseline, item.route.id, cls);
            const judged = judgeProbe(r, { base, probeBytes: cfg.probeBytes, failRatio: cfg.failRatio });
            out.push({
                ...item,
                ...judged,
                error: r.error ? String(r.error).slice(0, 160) : undefined,
                baselineKbps: base,
            });
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(cfg.probeConcurrency, items.length)) }, worker));
    return out;
}

/**
 * 主入口。
 *
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} [opts.dest]
 * @param {string} [opts.sha256]
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.mode]    'sandbox' | 'full'（覆盖探测）
 * @param {string} [opts.special] 'ytdlp' | 'git'
 * @param {boolean} [opts.refreshBaseline]
 * @param {boolean} [opts.mirrors]
 */
export async function download(opts) {
    const { cfg } = opts;
    const url = opts.url;
    if (!url) return { ok: false, error: 'missing url' };
    const cls = classify(url);
    const report = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
    report({ phase: 'preparing', url: redactUrl(url) });

    // 权限天花板：宿主不许写，连探测都不做。
    const perm = resolvePermission(cfg);
    if (!perm.canWrite) {
        report({ phase: 'failed', ok: false, error: perm.reason || '宿主权限不允许落盘' });
        return {
            ok: false,
            blocked: true,
            code: 'permission',
            url,
            permission: describePermission(perm.permission),
            reason: perm.reason,
            hint: '宿主权限不允许落盘。要下载请让会话切到 workspace-write 或 danger-full-access。',
        };
    }

    // 安全闸：目标地址与落盘路径都必须先过校验，过不了直接拒绝（不探测、不落盘）。
    const wanted = opts.dest ?? join(cfg.destDir, fileNameFromUrl(url));
    const gate = await checkDownloadResolved({ url, dest: wanted, security: cfg.security, permission: perm.permission });
    if (!gate.ok) {
        report({ phase: 'failed', ok: false, error: gate.reason || '安全校验未通过' });
        return {
            ok: false,
            blocked: true,
            code: gate.code ?? 'target',
            url,
            permission: describePermission(perm.permission),
            reason: gate.reason,
            hint: '目标地址或输出目录未通过安全校验；宿主权限是上限，配置只能在范围内收窄。',
        };
    }
    const dest = gate.path;
    const destExistedBefore = existsSync(dest);
    if (opts.special !== undefined && opts.special !== null && opts.special !== '' && !['ytdlp', 'git'].includes(opts.special)) {
        return { ok: false, code: 'INVALID_ARGUMENT', error: `不支持的 special：${opts.special}`, url };
    }
    const targetPath = opts.special === 'git' ? dest.replace(/\.git$/i, '') : dest;
    const targetExistedBefore = opts.special === 'git' ? existsSync(targetPath) : destExistedBefore;
    if (targetExistedBefore && opts.overwrite !== true) {
        const error = `目标已存在，未覆盖：${targetPath}`;
        report({ phase: 'failed', ok: false, error, dest: targetPath });
        return {
            ok: false, code: 'DESTINATION_EXISTS', error, url, path: targetPath,
            hint: '默认不覆盖已有文件/目录；显式 overwrite:true 才允许替换（目录型产物仍禁止覆盖），或换一个目标路径。',
        };
    }
    const lock = acquireDestLock(targetPath);
    if (!lock.ok) {
        report({ phase: 'failed', ok: false, error: lock.reason, dest: targetPath });
        return { ok: false, blocked: true, code: lock.code || 'DESTINATION_BUSY', error: lock.reason, path: targetPath, url };
    }
    try {
    const requestedTimeout = Number(opts.timeoutMs ?? cfg.timeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : 600000;
    // 预算从这一刻开始算：测基准、探测、所有重试、降级兜底都花同一份时间。
    const deadline = Date.now() + timeoutMs;
    const remaining = () => deadline - Date.now();
    report({ phase: 'probing', dest, bytes: 0, total: 0, kbps: 0 });

    // 传输模式：参数优先，其次配置；但一律不能高过宿主权限（参数不能提权）。
    const forcedMode = clampTransportMode(
        opts.mode ?? (cfg.mode && cfg.mode !== 'auto' ? cfg.mode : undefined),
        perm.permission,
    );

    // opts.env 供自检/诊断注入环境快照（跳过 detectEnv 的外部探测）；正常调用不传。
    let env = opts.env && typeof opts.env === 'object' ? { ...opts.env } : await detectEnv(cfg);
    if (forcedMode) env = { ...env, mode: forcedMode };

    // 境外目标而代理没开 → 先试着拉起（配置了内核才可能成功）
    if (!env.proxy.alive && (cls.kind === 'overseas' || cls.kind === 'video')) {
        const up = await ensureProxy(cfg, env);
        if (up.ok) {
            env = await detectEnv(cfg, { force: true });
            if (forcedMode) env = { ...env, mode: forcedMode };
        }
    }

    let baseline = readBaseline(cfg, env.mode);
    let baselineRefreshed = false;
    if (opts.refreshBaseline || isStale(baseline, cfg, env)) {
        report({ phase: 'baseline', detail: '测量下载基准' });
        baseline = await runBaseline({ cfg, env });
        baselineRefreshed = true;
        report({ phase: 'probing', detail: '探测可用路径', bytes: 0, total: 0, kbps: 0 });
    }

    const plan = planRoutes(url, env);
    const attempts = [];
    const tierResults = [];
    let budgetExhausted = false;

    // 显式特殊路径：失败必须直接返回失败，绝不落入通用 HTTP 候选（否则会把网页/空页当成功）。
    if (opts.special === 'ytdlp') {
        report({ phase: 'downloading', route: 'ytdlp', via: 'origin', dest, bytes: 0, total: 0, kbps: 0 });
        const watcher = startProgressWatcher({ dest, report });
        let r;
        try {
            r = await ytdlpDownload(url, { dest, proxy: env.proxy.alive ? cfg.proxy.url : undefined, timeoutMs: Math.max(10000, remaining()), cookies: cfg.cookies, cmd: env.tools.ytdlp || 'yt-dlp' });
        } finally { watcher.stop(); }
        attempts.push({ tier: 4, route: r.route, ok: r.ok, kbps: Math.round(r.kbps || 0), error: r.error });
        if (r.ok) {
            let got = '';
            try { got = await sha256File(dest); } catch { got = ''; }
            const check = evaluateShaRequirement({ expected: opts.sha256, actual: got });
            if (!check.ok) {
                attempts.push({ tier: 4, route: 'ytdlp', result: check.code === 'CHECKSUM_MISMATCH' ? 'sha256 mismatch' : 'sha256 unavailable', got });
                cleanupAttemptArtifacts(dest, { removeDest: true });
                const error = check.error;
                report({ phase: 'failed', ok: false, route: 'ytdlp', dest, error });
                return { ok: false, path: dest, url, route: 'ytdlp', code: check.code, error, reason: error, attempts, tiers: [], env, cls: cls.kind };
            }
            const out = { ok: true, path: dest, bytes: r.bytes, ms: r.ms, kbps: Math.round(r.kbps || 0), route: 'ytdlp', tier: 4, degraded: false, verified: check.verified, env, cls: cls.kind, attempts, tiers: [] };
            report({ phase: 'done', ok: true, route: 'ytdlp', via: 'origin', dest, path: dest, bytes: r.bytes, total: r.bytes, kbps: out.kbps });
            logHistory(cfg, { at: nowIso(), url, ...out });
            return out;
        }
        cleanupAttemptArtifacts(dest, { removeDest: !targetExistedBefore });
        const error = r.error || 'yt-dlp failed';
        report({ phase: 'failed', ok: false, route: 'ytdlp', dest, error });
        logHistory(cfg, { at: nowIso(), url, ok: false, route: 'ytdlp', error });
        return { ok: false, path: dest, url, route: 'ytdlp', error, reason: error, attempts, tiers: [], env, cls: cls.kind };
    }
    if (opts.special === 'git') {
        const repoDest = targetPath;
        report({ phase: 'downloading', route: 'git', via: 'origin', dest: repoDest, bytes: 0, total: 0, kbps: 0 });
        const r = await gitClone(url, { dest: repoDest, proxy: env.proxy.alive ? cfg.proxy.url : undefined, timeoutMs: Math.max(10000, remaining()), cmd: env.tools.git || 'git' });
        attempts.push({ tier: 4, route: 'git', ok: r.ok, error: r.error });
        if (r.ok) {
            const out = { ok: true, path: repoDest, bytes: 0, ms: r.ms, kbps: 0, route: 'git', tier: 4, degraded: false, env, cls: cls.kind, attempts, tiers: [] };
            report({ phase: 'done', ok: true, route: 'git', via: 'origin', dest: repoDest, path: repoDest, bytes: 0, total: 0, kbps: 0 });
            logHistory(cfg, { at: nowIso(), url, ...out });
            return out;
        }
        if (!targetExistedBefore) {
            try { rmSync(repoDest, { recursive: true, force: true }); } catch { /* noop */ }
        }
        const error = r.error || 'git failed';
        report({ phase: 'failed', ok: false, route: 'git', dest: repoDest, error });
        logHistory(cfg, { at: nowIso(), url, ok: false, route: 'git', error });
        return { ok: false, path: repoDest, url, route: 'git', error, reason: error, attempts, tiers: [], env, cls: cls.kind };
    }

    // 候选：原 URL × 所有可用路径；镜像 URL × 前两级 HTTP 栈（tier +0.5）
    const items = [];
    for (const { tier, routes } of plan.tiers) {
        for (const route of routes) {
            if (baselineDead(baseline, route.id, cls.kind) && !baselineRefreshed) continue;
            items.push({ tier, route, url, tag: 'origin' });
        }
    }
    if (!items.length) {
        for (const { tier, routes } of plan.tiers) {
            for (const route of routes) items.push({ tier, route, url, tag: 'origin' });
        }
    }
    const useMirrors = opts.mirrors ?? cfg.mirrors;
    if (useMirrors) {
        // 镜像只配 node 栈、最多两个：镜像多了探测成本翻倍，而 node 栈已经能覆盖代理/直连两种。
        const mirrorRoutes = plan.tiers.flatMap((t) => t.routes.filter((r) => r.stack === 'node')).slice(0, 2);
        const mirrors = mirrorCandidates(url).slice(0, 2);
        for (const m of mirrors) {
            for (const route of mirrorRoutes) {
                items.push({ tier: route.tier + 0.5, route, url: m.url, tag: m.mirror });
            }
        }
    }

    report({ phase: 'probing', dest, detail: '探测候选路径', bytes: 0, total: 0, kbps: 0 });
    const probedAll = await probeCandidates(items, { cfg, env, cls: cls.kind, baseline });
    report({ phase: 'selecting', dest, detail: '挑选最优路径' });

    const tierMap = new Map();
    for (const p of probedAll) {
        const key = Math.floor(p.tier);
        const arr = tierMap.get(key) ?? [];
        arr.push(p);
        tierMap.set(key, arr);
    }
    for (const [tier, arr] of [...tierMap.entries()].sort((a, b) => a[0] - b[0])) {
        tierResults.push({
            tier,
            probed: arr.map((p) => ({ route: p.route.id, url: p.tag, ok: p.ok, small: p.small, kbps: p.kbps, ratio: p.ratio, verdict: p.verdict, error: p.error })),
        });
    }

    const tierOrder = [...new Set(probedAll.map((p) => Math.floor(p.tier)))].sort((a, b) => a - b);

    for (const tier of tierOrder) {
        if (remaining() < 3000) {
            attempts.push({ tier, result: 'budget exhausted before this tier' });
            break;
        }
        const arr = tierMap.get(tier) ?? [];
        if (!arr.length) { attempts.push({ tier, skipped: 'no usable route' }); continue; }
        const passing = arr.filter((p) => p.ok && p.verdict === 'ok').sort(rankCandidates);
        if (!passing.length) {
            attempts.push({ tier, result: 'no passing route', detail: arr.map((p) => `${p.route.id}${p.tag !== 'origin' ? '@' + p.tag : ''}:${p.verdict}${p.ratio !== null ? '(' + Math.round(p.ratio * 100) + '%)' : ''}`) });
            continue;
        }
        for (const cand of passing) {
            if (remaining() < 3000) {
                attempts.push({ tier, result: 'budget exhausted' });
                budgetExhausted = true;
                break;
            }
            report({ phase: 'downloading', route: cand.route.id, via: cand.tag, dest, bytes: 0, total: Number(cand.total) || 0, kbps: 0 });
            const watcher = startProgressWatcher({ dest, report });
            let r;
            try {
                r = await fetchToFile(cand.route, cand.url, {
                    cfg,
                    env,
                    dest,
                    timeoutMs: Math.max(3000, remaining()),
                    onProgress: (patch) => report(patch),
                    sha256: opts.sha256,
                    overwrite: Boolean(opts.overwrite),
                });
            } finally { watcher.stop(); }
            attempts.push({ tier, route: cand.route.id, url: cand.tag, kbps: Math.round(r.kbps || 0), ok: r.ok, bytes: r.bytes, error: r.error, ...(r.code ? { code: r.code } : {}) });
            if (!r.ok) {
                // 仅清理 .part/.meta/.aria2 等暂存边车；目标由 fetchToFile 成功后才安全发布，不在这里删。
                if (r.code === 'CHECKSUM_MISMATCH') attempts.push({ tier, route: cand.route.id, result: 'sha256 mismatch', got: r.sha256 });
                if (r.code === 'VERIFICATION_UNAVAILABLE') attempts.push({ tier, route: cand.route.id, result: 'sha256 unavailable' });
                cleanupAttemptArtifacts(dest);
                continue;
            }
            const out = {
                ok: true,
                path: dest,
                bytes: r.bytes,
                ms: r.ms,
                kbps: Math.round(r.kbps || 0),
                sha256: r.sha256,
                verified: r.verified === true,
                route: cand.route.id,
                via: cand.tag,
                tier,
                degraded: false,
                env,
                cls: cls.kind,
                baselineKbps: cand.baselineKbps,
                ratio: cand.ratio === null ? null : Math.round(cand.ratio * 100) / 100,
                attempts,
                tiers: tierResults,
            };
            report({ phase: 'done', ok: true, route: cand.route.id, via: cand.tag, dest, path: dest, bytes: r.bytes, total: r.bytes, kbps: out.kbps });
            cleanupAttemptArtifacts(dest);
            logHistory(cfg, { at: nowIso(), url, ...out });
            return out;
        }
        attempts.push({ tier, result: 'passing routes all failed at fetch' });
    }

    // 降级：全级不达标时的兜底
    const allProbed = tierResults.flatMap((t) => t.probed).filter((p) => p.ok);
    const fallbackRanked = allProbed.map((p) => ({ ...p })).sort((a, b) => b.kbps - a.kbps);
    const floorPasses = floorCandidates(fallbackRanked, cfg.floorRatio);

    for (const pick of floorPasses) {
        if (remaining() <= 3000) break;
        const cand = probedAll.find((p) => p.route.id === pick.route && (p.tag === pick.url || pick.url === undefined));
        const route = cand?.route ?? routeById(pick.route);
        const targetUrl = cand?.url ?? url;
        if (route) {
            report({ phase: 'downloading', route: route.id, via: cand?.tag ?? 'origin', dest, bytes: 0, total: Number(pick.total) || 0, kbps: 0, degraded: true });
            const watcher = startProgressWatcher({ dest, report });
            let r;
            try {
                r = await fetchToFile(route, targetUrl, { cfg, env, dest, timeoutMs: Math.max(3000, remaining()), onProgress: (patch) => report(patch), sha256: opts.sha256, overwrite: Boolean(opts.overwrite) });
            } finally { watcher.stop(); }
            attempts.push({ tier: route.tier, route: route.id, ok: r.ok, kbps: Math.round(r.kbps || 0), degraded: true, error: r.error, ...(r.code ? { code: r.code } : {}) });
            if (!r.ok) {
                if (r.code === 'CHECKSUM_MISMATCH') attempts.push({ tier: route.tier, route: route.id, result: 'sha256 mismatch', got: r.sha256, degraded: true });
                if (r.code === 'VERIFICATION_UNAVAILABLE') attempts.push({ tier: route.tier, route: route.id, result: 'sha256 unavailable', degraded: true });
                cleanupAttemptArtifacts(dest);
                continue;
            }
            const out = {
                ok: true, path: dest, bytes: r.bytes, ms: r.ms, kbps: Math.round(r.kbps || 0), sha256: r.sha256, verified: r.verified === true,
                route: route.id, via: cand?.tag ?? 'origin', tier: route.tier, degraded: true,
                env, cls: cls.kind, baselineKbps: pick.baselineKbps, ratio: pick.ratio,
                attempts, tiers: tierResults,
                note: `所有路径都低于基准；按兜底线用了最快的 ${route.id}（${Math.round((pick.ratio ?? 0) * 100)}% 基准）`,
            };
            report({ phase: 'done', ok: true, route: route.id, via: cand?.tag ?? 'origin', dest, path: dest, bytes: r.bytes, total: r.bytes, kbps: out.kbps, degraded: true });
            cleanupAttemptArtifacts(dest);
            logHistory(cfg, { at: nowIso(), url, ...out });
            return out;
        }
    }

    // BITS 兜底：所有可探测路径都失败后，Windows 完整权限下最后再试一次。
    // fetchToFile 会先走 resolveSafeRedirects 校验整条重定向链，再交给 BITS（不再自动跟随）。
    const bitsRoute = bitsFallbackRoute(env);
    if (bitsRoute && remaining() > 3000) {
        report({ phase: 'downloading', route: bitsRoute.id, via: 'origin', dest, bytes: 0, total: 0, kbps: 0 });
        const watcher = startProgressWatcher({ dest, report });
        let r;
        try {
            r = await fetchToFile(bitsRoute, url, {
                cfg, env, dest, timeoutMs: Math.max(3000, remaining()), onProgress: (patch) => report(patch), sha256: opts.sha256, overwrite: Boolean(opts.overwrite),
            });
        } finally { watcher.stop(); }
        attempts.push({ tier: bitsRoute.tier, route: bitsRoute.id, fallback: 'bits', ok: r.ok, kbps: Math.round(r.kbps || 0), error: r.error, ...(r.code ? { code: r.code } : {}) });
        if (!r.ok) {
            if (r.code === 'CHECKSUM_MISMATCH') attempts.push({ tier: bitsRoute.tier, route: bitsRoute.id, result: 'sha256 mismatch', got: r.sha256, fallback: 'bits' });
            if (r.code === 'VERIFICATION_UNAVAILABLE') attempts.push({ tier: bitsRoute.tier, route: bitsRoute.id, result: 'sha256 unavailable', fallback: 'bits' });
            cleanupAttemptArtifacts(dest);
        } else {
            cleanupAttemptArtifacts(dest);
            const out = {
                ok: true, path: dest, bytes: r.bytes, ms: r.ms, kbps: Math.round(r.kbps || 0), sha256: r.sha256, verified: r.verified === true,
                route: bitsRoute.id, via: 'origin', tier: bitsRoute.tier, degraded: false, lastResort: 'bits',
                env, cls: cls.kind, attempts, tiers: tierResults,
                note: '其他路径均未成功，由 Windows BITS 兜底完成',
            };
            report({ phase: 'done', ok: true, route: bitsRoute.id, via: 'origin', dest, path: dest, bytes: r.bytes, total: r.bytes, kbps: out.kbps });
            logHistory(cfg, { at: nowIso(), url, ...out });
            return out;
        }
    }

    // 所有路径都失败：只清理暂存边车；目标由安全发布创建，失败时不应删除外部已有目标。
    cleanupAttemptArtifacts(dest);

    const best = fallbackRanked[0] ?? null;
    const reason = budgetExhausted || remaining() <= 0
        ? `下载预算（${Math.round(timeoutMs / 1000)}s）不够完成这个文件`
        : '所有路径都不可用，或速度低于兜底线（基准的 50%）';
    const out = {
        ok: false,
        fallback: true,
        url,
        suggestedName: fileNameFromUrl(url),
        suggestedDest: dest,
        env,
        cls: cls.kind,
        reason,
        fastest: best ? { route: best.route, kbps: best.kbps, ratio: best.ratio } : null,
        attempts,
        tiers: tierResults,
        hint: '把 url 和 suggestedDest 给用户手动下载，或换镜像源再试。',
    };
    report({ phase: 'failed', ok: false, error: reason, dest });
    logHistory(cfg, { at: nowIso(), url, ...out });
    return out;
    } finally {
        releaseDestLock(targetPath, lock.token);
    }
}

/** 只探测不下载（诊断用）。 */
export async function probeUrl(url, { cfg, refresh = false }) {
    const perm = resolvePermission(cfg);
    const gate = await resolveTarget(url, {
        allowPrivateHosts: Boolean(cfg.security?.allowPrivateHosts),
        lookup: typeof cfg.security?.lookup === 'function' ? cfg.security.lookup : undefined,
    });
    if (!gate.ok) return { ok: false, blocked: true, url, reason: gate.reason };
    let env = await detectEnv(cfg);
    const forced = clampTransportMode(cfg.mode && cfg.mode !== 'auto' ? cfg.mode : undefined, perm.permission);
    if (forced) env = { ...env, mode: forced };
    let baseline = readBaseline(cfg, env.mode);
    if (perm.canWrite && (refresh || isStale(baseline, cfg, env))) baseline = await runBaseline({ cfg, env });
    const cls = classify(url);
    const plan = planRoutes(url, env);
    const items = [];
    for (const { tier, routes } of plan.tiers) {
        for (const route of routes) items.push({ tier, route, url, tag: 'origin' });
    }
    const mirrorRoutes = plan.tiers.flatMap((t) => t.routes.filter((r) => r.stack === 'node')).slice(0, 2);
    for (const m of mirrorCandidates(url).slice(0, 2)) {
        for (const route of mirrorRoutes) items.push({ tier: route.tier + 0.5, route, url: m.url, tag: m.mirror });
    }
    const probed = await probeCandidates(items, { cfg, env, cls: cls.kind, baseline });
    return {
        url,
        cls,
        env,
        baseline: baseline ? { generatedAt: baseline.generatedAt, mode: baseline.mode, proxy: baseline.proxy } : null,
        results: probed.map((p) => ({
            route: p.route.id, via: p.tag, tier: p.tier, ok: p.ok, small: p.small, kbps: p.kbps,
            status: p.status, baselineKbps: p.baselineKbps, ratio: p.ratio, verdict: p.verdict, error: p.error,
        })),
    };
}

export function ensureDir(p) {
    if (!existsSync(dirname(p))) mkdirSync(dirname(p), { recursive: true });
    return p;
}

export function fileSize(p) {
    try { return statSync(p).size; } catch { return 0; }
}

export { routeUsable };
