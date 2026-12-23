/**
 * download-router — 基准测量与存取
 *
 * 部署时（或环境变化后）对每条可用路径 × 每类目标各取样 1 MB，记下速度。
 * 之后每次任务拿实时速度和它比：
 *   实时 < 基准 × failRatio（默认 0.8）→ 本轮判假 pass；
 *   全部假 pass → 只允许用 ≥ 基准 × floorRatio（默认 0.5）的最快一条。
 *
 * 基准按权限模式分区：baseline.sandbox.json / baseline.full.json。
 *
 * ★ 测速也是「写」：基准文件必须落在宿主权限允许的根内，
 *   只读会话不测、不写（宁可没有基准，也不越权落盘）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { detectAll } from './detect.js';
import { BENCH_TARGETS, ROUTES, routeUsable } from './routes.js';
import { probe } from './transport.js';
import { resolvePermission, writability } from './permission.js';
import { validateDest } from './guard.js';

export function baselinePath(cfg, mode) {
    return join(cfg.dataDir, `baseline.${mode}.json`);
}

export function readBaseline(cfg, mode) {
    const p = baselinePath(cfg, mode);
    if (!existsSync(p)) return null;
    try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

/**
 * 写基准文件（过权限闸）。
 * @returns {{ok:true, path:string} | {ok:false, reason:string}}
 */
export function writeBaseline(cfg, mode, data) {
    const gate = resolvePermission(cfg);
    if (!gate.canWrite) return { ok: false, reason: gate.reason };

    const w = writability(gate.permission, cfg.security);
    if (!w.ok) return { ok: false, reason: w.reason };

    const target = validateDest(baselinePath(cfg, mode), w.roots);
    if (!target.ok) return { ok: false, reason: target.reason };

    try {
        mkdirSync(dirname(target.path), { recursive: true });
        writeFileSync(target.path, JSON.stringify(data, null, 2), 'utf8');
        return { ok: true, path: target.path };
    } catch (e) {
        return { ok: false, reason: String(e?.message ?? e) };
    }
}

export function isStale(baseline, cfg, env) {
    // 写不了就不必反复测：过期与否都不影响这次下载。
    if (!resolvePermission(cfg).canWrite) return false;
    if (!baseline) return true;
    if (baseline.mode !== env.mode) return true;
    if (Boolean(baseline.proxy) !== Boolean(env.proxy?.alive)) return true;
    const ageH = (Date.now() - Date.parse(baseline.generatedAt)) / 3600000;
    return !(ageH < cfg.baselineTtlHours);
}

/**
 * 跑一轮全矩阵基准。只测当前环境里可用的路径（没有 aria2c 就不出现 aria2 项）。
 *
 * 只读会话 / 宿主权限不可写时不测：测了也没有地方落盘，直接如实返回 blocked。
 */
export async function runBaseline({ cfg, env, log = () => {} }) {
    const gate = resolvePermission(cfg);
    if (!gate.canWrite) {
        return {
            ok: false,
            blocked: true,
            reason: gate.reason,
            mode: env?.mode ?? 'auto',
            proxy: Boolean(env?.proxy?.alive),
            generatedAt: new Date().toISOString(),
            persisted: false,
            speeds: {},
        };
    }

    const classes = Object.keys(BENCH_TARGETS);
    const entries = [];
    for (const cls of classes) {
        for (const route of ROUTES) {
            const key = `${route.id}|${cls}`;
            if (!routeUsable(route, env)) {
                entries.push({ key, value: { ok: false, error: 'not available in this environment', kbps: 0, bytes: 0, ms: 0 } });
            } else {
                entries.push({ key, job: { route, url: BENCH_TARGETS[cls], cls } });
            }
        }
    }

    // 与任务探测一样分批并发（默认同 probeConcurrency），避免首次基准把时间串行拖长。
    const jobs = entries.filter((e) => e.job);
    let idx = 0;
    const worker = async () => {
        while (idx < jobs.length) {
            const entry = jobs[idx++];
            const { route, url, cls } = entry.job;
            const r = await probe(route, url, {
                cfg,
                env,
                bytes: cfg.probeBytes,
                timeoutMs: cfg.probeTimeoutMs,
            });
            entry.value = {
                ok: Boolean(r.ok),
                status: r.status ?? 0,
                bytes: r.bytes ?? 0,
                ms: r.ms ?? 0,
                kbps: Math.round((r.kbps ?? 0) * 10) / 10,
                error: r.error ? String(r.error).slice(0, 160) : undefined,
                at: new Date().toISOString(),
            };
            log(`${route.id} × ${cls}: ${r.ok ? Math.round(r.kbps) + ' KB/s' : 'FAIL ' + (r.error || '')}`);
        }
    };
    const concurrency = Math.max(1, Math.min(Number(cfg.probeConcurrency) || 1, jobs.length || 1));
    await Promise.all(Array.from({ length: concurrency }, worker));
    // 保持固定的键顺序（分类 → 路径），便于比对基准文件。
    const speeds = Object.fromEntries(entries.map((e) => [e.key, e.value]));
    const data = {
        version: 2,
        generatedAt: new Date().toISOString(),
        mode: env.mode,
        proxy: Boolean(env.proxy?.alive),
        platform: env.os.platform,
        probeBytes: cfg.probeBytes,
        targets: BENCH_TARGETS,
        tools: Object.fromEntries(Object.entries(env.tools).map(([k, v]) => [k, Boolean(v)])),
        speeds,
    };
    const w = writeBaseline(cfg, env.mode, data);
    return {
        ...data,
        ok: true,
        persisted: w.ok,
        ...(w.ok ? { path: w.path } : { persistReason: w.reason }),
    };
}

export async function detectEnv(cfg, opts) {
    return detectAll(cfg, opts);
}
