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
 * 权限：以宿主为上限（环境变量 DSH_PERMISSION_MODE / DSH_WORKSPACE_ROOT，
 * 或宿主注入的 DL_HOST_MODE / DL_HOST_ROOTS）。--mode 只能更严，不能更松；
 * 宿主是只读时，下载与测速都会被拒绝。
 *
 * 输出默认是 JSON（机器可读），--human 输出一行摘要。
 * 退出码：0 成功；1 失败/回退人工；2 用法错误。
 */
import { existsSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig, defaultConfig } from '../lib/config.js';
import { detectAll } from '../lib/detect.js';
import { download, probeUrl } from '../lib/router.js';
import { readBaseline, runBaseline } from '../lib/baseline.js';
import { createProgressReporter } from '../lib/progress.js';
import { clampTransportMode, describePermission, fromEnv as permissionFromEnv, resolvePermission } from '../lib/permission.js';
import { ROUTES, SPECIAL_ROUTES, BENCH_TARGETS } from '../lib/routes.js';
import { redactDeep, redactText } from '../lib/redact.js';

export const VERSION = '1.0.5';

/** 结果写 stdout，或写 --result 指定的文件（插件用它做文件交接）。 */
function emit(obj, resultFile) {
    const text = JSON.stringify(redactDeep(obj), null, 2);
    if (resultFile) { writeFileSync(resultFile, text, 'utf8'); return; }
    console.log(text);
}

/** 不带值的开关：遇到它们时不要把后面的参数（比如 URL）当成值吃掉。 */
const BOOLEAN_FLAGS = new Set([
    'refresh', 'no-mirrors', 'human', 'json', 'help', 'h', 'version', 'status', 'baseline', 'overwrite',
]);

export function parseArgs(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
        if (a.startsWith('--')) {
            const key = a.slice(2);
            const next = argv[i + 1];
            if (BOOLEAN_FLAGS.has(key)) { out[key] = true; continue; }
            if (next !== undefined && !next.startsWith('--')) { out[key] = next; i++; }
            else out[key] = true;
        } else out._.push(a);
    }
    return out;
}

/** 配置来源：--config 文件 → DL_CONFIG_JSON 环境变量（不落盘的交接方式）→ 默认文件。 */
function loadFileConfig(args) {
    if (process.env.DL_CONFIG_JSON) {
        try { return JSON.parse(process.env.DL_CONFIG_JSON); } catch (e) {
            console.error(`[dl] DL_CONFIG_JSON 解析失败 (${e.message})`);
            return {};
        }
    }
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
    return `FAIL ${redactText(String(r.reason || r.error || 'unknown'))}${r.suggestedDest ? ` → ${r.suggestedDest}` : ''}`;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const explicit = {};
    if (args['dest-dir']) explicit.destDir = String(args['dest-dir']);
    const noMirrors = args.mirrors === false || args['no-mirrors'] === true;
    if (noMirrors) explicit.mirrors = false;
    if (args.timeout) {
        const n = Number(args.timeout);
        if (Number.isFinite(n) && n > 0) explicit.timeoutMs = n;
    }
    if (args.proxy) explicit.proxy = { ...defaultConfig().proxy, url: String(args.proxy) };

    // 宿主权限：环境里带了就用，没带则下游按只读处理。
    const hostPermission = permissionFromEnv();
    if (hostPermission) explicit.permission = hostPermission;
    const cfg = resolveConfig(loadFileConfig(args), explicit);
    const gate = resolvePermission(cfg);
    const permissionText = describePermission(gate.permission);

    if (args.version) { console.log(`download-router ${VERSION}`); return; }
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
  --mode auto|sandbox|full 传输模式（只能比宿主权限更严）
  --special ytdlp|git      走视频/仓库特殊路径
  --overwrite              允许替换已存在的单文件目标（默认拒绝覆盖）
  --refresh                强制重测基准
  --no-mirrors             不用镜像变体
  --config <file>          配置文件（默认 ~/.download-router/config.json）
  --human                  人类可读输出
  --json                   JSON 输出（默认）

权限：以下载/测速能写到哪，由宿主决定
  read-only          一律不落盘（下载与测速都拒绝）
  workspace-write    只写工作区（及宿主额外授予的目录）
  danger-full-access 放开到配置白名单
  宿主没给策略时按只读处理，不会自己判断成完整权限。
`);
        return;
    }

    if (args.status) {
        const env = await detectAll(cfg, { force: true });
        const b = readBaseline(cfg, env.mode);
        const out = {
            ok: true,
            version: VERSION,
            permission: {
                mode: gate.permission.mode,
                source: gate.permission.source,
                unknown: Boolean(gate.permission.unknown),
                writableRoots: gate.permission.writableRoots,
                canWrite: gate.canWrite,
                text: permissionText,
            },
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
        if (!gate.canWrite) {
            emit({ ok: false, blocked: true, code: 'permission', permission: permissionText, reason: gate.reason }, args.result);
            process.exitCode = 1;
            return;
        }
        const env0 = await detectAll(cfg, { force: true });
        const forced = clampTransportMode(args.mode && args.mode !== 'auto' ? String(args.mode) : undefined, gate.permission);
        const env = forced ? { ...env0, mode: forced } : env0;
        const data = await runBaseline({ cfg, env, log: (m) => { if (!args.json) console.error(m); } });
        if (data.blocked) {
            emit({ ok: false, ...data, permission: permissionText }, args.result);
            process.exitCode = 1;
            return;
        }
        emit({
            ok: true,
            mode: data.mode,
            proxy: data.proxy,
            generatedAt: data.generatedAt,
            speeds: data.speeds,
            persisted: data.persisted,
            ...(data.path ? { path: data.path } : {}),
            ...(data.persistReason ? { persistReason: data.persistReason } : {}),
            permission: permissionText,
        }, args.result);
        return;
    }

    if (args.probe) {
        const url = typeof args.probe === 'string' ? args.probe : args._[0];
        if (!url) { console.error('usage: dl --probe <url>'); process.exitCode = 2; return; }
        const r = await probeUrl(url, { cfg, refresh: Boolean(args.refresh) });
        emit({ ok: true, permission: permissionText, ...r }, args.result);
        return;
    }

    const url = args._[0];
    if (!url) { console.error('usage: dl <url>  （或 --help / --status / --baseline / --probe <url>）'); process.exitCode = 2; return; }

    const progress = createProgressReporter(process.env.DL_PROGRESS_FILE || '', {
        phase: 'preparing',
        url,
        dest: args.dest ? String(args.dest) : undefined,
    });
    const res = await download({
        cfg,
        url,
        dest: args.dest ? String(args.dest) : undefined,
        sha256: args.sha256 ? String(args.sha256) : undefined,
        overwrite: Boolean(args.overwrite),
        timeoutMs: explicit.timeoutMs,
        mode: clampTransportMode(args.mode && args.mode !== 'auto' ? String(args.mode) : undefined, gate.permission),
        special: args.special ? String(args.special) : undefined,
        refreshBaseline: Boolean(args.refresh),
        mirrors: noMirrors ? false : undefined,
        onProgress: progress,
    });
    // 确保被节流合并的最后一次字节/速度状态落盘（done/failed 本身已立即写）。
    progress.flush?.();

    if (args.human) console.log(human(res));
    else emit({ permission: permissionText, ...res }, args.result);
    if (!res.ok) process.exitCode = 1;
}

function canonicalPath(p) {
    try { return realpathSync(p); } catch { return resolve(p); }
}
const invokedPath = process.argv[1] ? canonicalPath(process.argv[1]) : '';
const selfPath = canonicalPath(fileURLToPath(import.meta.url));
const isMain = Boolean(invokedPath) && (
    process.platform === 'win32'
        ? invokedPath.toLowerCase() === selfPath.toLowerCase()
        : invokedPath === selfPath
);
if (isMain) {
    main().catch((e) => {
        console.error(String(e && e.stack ? e.stack : e));
        process.exitCode = 1;
    });
}
