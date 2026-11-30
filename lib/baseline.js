/**
 * download-router — 基准测量与存取
 *
 * 部署时（或环境变化后）对每条可用路径 × 每类目标各取样 1 MB，记下速度。
 * 之后每次任务拿实时速度和它比：
 *   实时 < 基准 × failRatio（默认 0.8）→ 本轮判假 pass；
 *   全部假 pass → 只允许用 ≥ 基准 × floorRatio（默认 0.5）的最快一条。
 *
 * 基准按权限模式分区：baseline.sandbox.json / baseline.full.json。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectAll } from './detect.js';
import { BENCH_TARGETS, ROUTES, routeUsable } from './routes.js';
import { probe } from './transport.js';

export function baselinePath(cfg, mode) {
    return join(cfg.dataDir, `baseline.${mode}.json`);
}

export function readBaseline(cfg, mode) {
    const p = baselinePath(cfg, mode);
    if (!existsSync(p)) return null;
    try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

export function writeBaseline(cfg, mode, data) {
    mkdirSync(cfg.dataDir, { recursive: true });
    writeFileSync(baselinePath(cfg, mode), JSON.stringify(data, null, 2), 'utf8');
}

export function isStale(baseline, cfg, env) {
    if (!baseline) return true;
    if (baseline.mode !== env.mode) return true;
    if (Boolean(baseline.proxy) !== Boolean(env.proxy?.alive)) return true;
    const ageH = (Date.now() - Date.parse(baseline.generatedAt)) / 3600000;
    return !(ageH < cfg.baselineTtlHours);
}

/**
 * 跑一轮全矩阵基准。只测当前环境里可用的路径（没有 aria2c 就不出现 aria2 项）。
 */
export async function runBaseline({ cfg, env, log = () => {} }) {
    const speeds = {};
    const classes = Object.keys(BENCH_TARGETS);
    for (const cls of classes) {
        const url = BENCH_TARGETS[cls];
        for (const route of ROUTES) {
            if (!routeUsable(route, env)) {
                speeds[`${route.id}|${cls}`] = { ok: false, error: 'not available in this environment', kbps: 0, bytes: 0, ms: 0 };
                continue;
            }
            const r = await probe(route, url, {
                cfg,
                env,
                bytes: cfg.probeBytes,
                timeoutMs: cfg.probeTimeoutMs,
            });
            speeds[`${route.id}|${cls}`] = {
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
    }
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
    writeBaseline(cfg, env.mode, data);
    return data;
}

export async function detectEnv(cfg, opts) {
    return detectAll(cfg, opts);
}