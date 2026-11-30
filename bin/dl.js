#!/usr/bin/env node
/**
 * download-router — 通用 CLI（任何 agent / 脚本都能调，不需要 AI 参与决策）
 *
 *   dl <url> [--dest P] [--sha256 H] [--timeout MS] [--mode auto|sandbox|full]
 *            [--special ytdlp|git] [--refresh] [--no-mirrors]
 *   dl --status
 *   dl --baseline
 *   dl --probe <url>
 *
 * 输出默认是 JSON（机器可读），--human 输出一行摘要。
 * 退出码：0 成功；1 失败/回退人工；2 用法错误。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig, defaultConfig } from '../lib/config.js';
import { detectAll } from '../lib/detect.js';
import { download, probeUrl } from '../lib/router.js';
import { readBaseline, runBaseline } from '../lib/baseline.js';
import { ROUTES, SPECIAL_ROUTES, BENCH_TARGETS } from '../lib/routes.js';

/** 结果写 stdout，或写 --result 指定的文件（插件用它做文件交接）。 */
function emit(obj, resultFile) {
    const text = JSON.stringify(obj, null, 2);
    if (resultFile) { writeFileSync(resultFile, text, 'utf8'); return; }
    console.log(text);
}

function parseArgs(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
        if (a.startsWith('--')) {
            const key = a.slice(2);
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith('--')) { out[key] = next; i++; }
            else out[key] = true;
        } else out._.push(a);
    }
    return out;
}

function loadFileConfig(args) {
    const explicit = args.config ? String(args.config) : join(homedir(), '.download-router', 'config.json');
    if (!existsSync(explicit)) return {};
    try { return JSON.parse(readFileSync(explicit, 'utf8')); } catch (e) {
        console.error(`[dl] 配置文件读不了：${explicit} (${e.message})`);
        return {};
    }
}

function human(r) {
    if (!r) return 'no result';
    if (r.ok) {
        const size = r.bytes >= 1048576 ? (r.bytes / 1048576).toFixed(1) + ' MB' : (r.bytes / 1024).toFixed(1) + ' KB';
        return `ok ${r.path} (${size}, ${r.kbps} KB/s, ${r.route}${r.via && r.via !== 'origin' ? ' via ' + r.via : ''}${r.degraded ? ', degraded' : ''})`;
    }
    return `FAIL ${r.reason || r.error || 'unknown'}${r.suggestedDest ? ` → ${r.suggestedDest}` : ''}`;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const explicit = {};
    if (args['dest-dir']) explicit.destDir = String(args['dest-dir']);
    if (args.mirrors === false) explicit.mirrors = false;
    if (args.timeout) explicit.timeoutMs = Number(args.timeout);
    if (args.proxy) explicit.proxy = { ...defaultConfig().proxy, url: String(args.proxy) };
    const cfg = resolveConfig(loadFileConfig(args), explicit);

    if (args.version) { console.log('download-router 1.0.0'); return; }
    if (args.help || args.h) {
        console.log(`download-router — 多路径下载调度器

用法：
  dl <url>                 下载到 ~/Downloads
  dl <url> --dest <path>   指定落盘路径
  dl --status              看环境与基准
  dl --baseline            重测基准
  dl --probe <url>         只测速不下载

选项：
  --sha256 <hex>           校验摘要
  --timeout <ms>           下载预算（默认 600000）
  --mode auto|sandbox|full 强制权限模式
  --special ytdlp|git      走视频/仓库特殊路径
  --refresh                强制重测基准
  --no-mirrors             不用镜像变体
  --config <file>          配置文件（默认 ~/.download-router/config.json）
  --human                  人类可读输出
  --json                   JSON 输出（默认）
`);
        return;
    }

    if (args.status) {
        const env = await detectAll(cfg, { force: true });
        const b = readBaseline(cfg, env.mode);
        const out = {
            ok: true,
            version: '1.0.0',
            config: { destDir: cfg.destDir, dataDir: cfg.dataDir, mirrors: cfg.mirrors },
            env,
            baseline: b ? { mode: b.mode, proxy: b.proxy, generatedAt: b.generatedAt, entries: Object.keys(b.speeds).length, tools: b.tools } : null,
            routes: ROUTES,
            special: SPECIAL_ROUTES,
            targets: BENCH_TARGETS,
        };
        emit(out, args.result);
        return;
    }

    if (args.baseline) {
        const env0 = await detectAll(cfg, { force: true });
        const env = args.mode && args.mode !== 'auto' ? { ...env0, mode: String(args.mode) } : env0;
        const data = await runBaseline({ cfg, env, log: (m) => { if (!args.json) console.error(m); } });
        emit({ ok: true, mode: data.mode, proxy: data.proxy, generatedAt: data.generatedAt, speeds: data.speeds }, args.result);
        return;
    }

    if (args.probe) {
        const url = typeof args.probe === 'string' ? args.probe : args._[0];
        if (!url) { console.error('usage: dl --probe <url>'); process.exitCode = 2; return; }
        const r = await probeUrl(url, { cfg, refresh: Boolean(args.refresh) });
        emit({ ok: true, ...r }, args.result);
        return;
    }

    const url = args._[0];
    if (!url) { console.error('usage: dl <url>  （或 --help / --status / --baseline / --probe <url>）'); process.exitCode = 2; return; }

    const res = await download({
        cfg,
        url,
        dest: args.dest ? String(args.dest) : undefined,
        sha256: args.sha256 ? String(args.sha256) : undefined,
        timeoutMs: args.timeout ? Number(args.timeout) : undefined,
        mode: args.mode && args.mode !== 'auto' ? String(args.mode) : undefined,
        special: args.special ? String(args.special) : undefined,
        refreshBaseline: Boolean(args.refresh),
        mirrors: args.mirrors === false ? false : undefined,
    });

    if (args.human) console.log(human(res));
    else emit(res, args.result);
    if (!res.ok) process.exitCode = 1;
}

main().catch((e) => {
    console.error(String(e && e.stack ? e.stack : e));
    process.exitCode = 1;
});