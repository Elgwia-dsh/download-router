/**
 * download-router — 配置
 *
 * 全部字段都可以被覆盖，默认值不绑定任何一台机器：
 *   1. 配置文件（--config 指定，默认 ~/.download-router/config.json）
 *   2. 环境变量（DL_*）
 *   3. 命令行参数
 *
 * 本机相关的路径（python、mihomo、代理订阅）一律留空由 detect 自动发现，
 * 找不到就退化成「没有这条路径」，不会把别人的机器卡死。
 */
import { homedir, platform, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { normalizePermission, resolvePermission, writeRoots } from './permission.js';
import { isUnder, realResolve } from './paths.js';

export const IS_WIN = platform() === 'win32';

/** 数据根：基准、历史、日志。可用 DL_ROUTER_HOME 覆盖。 */
export function dataDir(cfg) {
    return cfg?.dataDir || process.env.DL_ROUTER_HOME || join(homedir(), '.download-router');
}

export function defaultConfig() {
    return {
        // 默认落盘目录：系统「下载」目录，任何机器都有。
        destDir: join(homedir(), 'Downloads'),

        // 代理：优先沿用环境里的代理（宿主注入的 HTTPS_PROXY 等），
        // 没有再退回本机 7890；autoStart 只在显式配置了内核时才会尝试拉起。
        proxy: {
            url: process.env.DL_PROXY
                || process.env.HTTPS_PROXY || process.env.https_proxy
                || process.env.HTTP_PROXY || process.env.http_proxy
                || 'http://127.0.0.1:7890',
            autoStart: true,
            // 内核可执行文件（mihomo / clash / sing-box），留空=自动发现。
            exe: '',
            // 内核配置目录与订阅文件，留空=自动发现。
            configDir: '',
            profile: '',
        },

        // 传输模式：auto=按环境实测；sandbox/full=强制（full 需要宿主本就是完整权限）
        mode: 'auto',

        // 宿主权限天花板（见 lib/permission.js）：
        //   { mode: read-only|workspace-write|danger-full-access,
        //     workspaceRoot?, additionalWritableRoots?|writableRoots?, sessionId? }
        // ★ 只认显式传入（适配层从宿主服务取）或环境变量；配置文件里的 permission 一律忽略，
        //   否则写一份 config.json 就能放宽权限。
        permission: null,

        // 安全闸（见 lib/guard.js）：
        //   allowPrivateHosts —— 是否允许下载环回/内网地址（默认禁止，防 SSRF）
        //   allowedDestRoots  —— 允许写入的根目录；只能在天花板内收窄，空=用天花板
        security: {
            allowPrivateHosts: false,
            allowedDestRoots: [],
        },

        // 各传输后端：命令名或绝对路径；留空=自动发现。
        python: '',
        curl: '',
        wget: '',
        aria2c: '',
        pwsh: '',
        powershell: '',
        ytdlp: '',
        git: '',
        bits: true, // Windows 下是否把 BITS 作为候选

        // cookie（视频站/登录站），留空=不用。
        cookies: '',

        // 探测
        probeBytes: 1048576,
        probeTimeoutMs: 8000,
        probeConcurrency: 4,

        // 判定
        failRatio: 0.8,
        floorRatio: 0.5,
        baselineTtlHours: 24,

        // 下载
        timeoutMs: 600000,
        shards: 0, // >0 时对超过 shardThreshold 的文件启用分片
        shardThresholdBytes: 50 * 1024 * 1024,
        userAgent: 'download-router/1.0 (+https://github.com/)',

        // 镜像：对已知站点尝试国内镜像（失败自动回原源）
        mirrors: true,

        // 数据目录（基准/历史）
        dataDir: '',

        // 探测缓存秒数
        detectTtlSeconds: 60,
    };
}

/** 深合并：只合并对象，其余覆盖。 */
function merge(base, over) {
    if (!over || typeof over !== 'object' || Array.isArray(over)) return over ?? base;
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
            out[k] = merge(base[k], v);
        } else if (v !== undefined) {
            out[k] = v;
        }
    }
    return out;
}

/** 从环境变量读覆盖（DL_XXX）。 */
export function envOverrides(env = process.env) {
    const out = {};
    const map = {
        DL_DEST: ['destDir'],
        DL_PROXY: ['proxy', 'url'],
        DL_PYTHON: ['python'],
        DL_CURL: ['curl'],
        DL_WGET: ['wget'],
        DL_ARIA2C: ['aria2c'],
        DL_PWSH: ['pwsh'],
        DL_YTDLP: ['ytdlp'],
        DL_GIT: ['git'],
        DL_COOKIES: ['cookies'],
        DL_HOME: ['dataDir'],
        DL_PROBE_BYTES: ['probeBytes'],
        DL_TIMEOUT: ['timeoutMs'],
    };
    for (const [key, path] of Object.entries(map)) {
        const v = env[key];
        if (v === undefined || v === '') continue;
        if (path.length === 1) {
            const n = ['probeBytes', 'timeoutMs'].includes(path[0]) ? Number(v) : v;
            out[path[0]] = Number.isNaN(n) ? v : n;
        } else {
            out[path[0]] = { ...(out[path[0]] ?? {}), [path[1]]: v };
        }
    }
    return out;
}

/** 最终配置：默认 ← 文件 ← 环境 ← 显式参数。 */
export function resolveConfig(fileConfig = {}, explicit = {}) {
    let cfg = defaultConfig();

    // 配置文件不能定权限：permission 只来自显式参数（宿主服务）或环境变量。
    const file = { ...(fileConfig ?? {}) };
    delete file.permission;

    const { permission, ...rest } = explicit ?? {};

    cfg = merge(cfg, file);
    cfg = merge(cfg, envOverrides());
    cfg = merge(cfg, rest);

    if (permission !== undefined) {
        cfg.permission = normalizePermission(permission) ?? permission;
    }
    if (!cfg.dataDir) cfg.dataDir = dataDir(cfg);

    // 数据目录（基准/历史/临时交接）也必须住在天花板内：只读会话一个字节都不落盘。
    const gate = resolvePermission(cfg);
    if (!gate.canWrite) {
        cfg.dataDir = resolve(cfg.dataDir);
        return cfg;
    }
    const roots = writeRoots(gate.permission, cfg.security);
    if (roots.length > 0 && !roots.some((r) => isUnder(realResolve(cfg.dataDir), r))) {
        cfg.dataDir = join(roots[0], '.download-router');
    }
    cfg.dataDir = pickWritableDir(cfg.dataDir);
    return cfg;
}

/**
 * 数据目录必须真的能写：沙箱里 ~ 下的目录可能不可写，
 * 写不了就退到系统临时目录，保证基准/历史不把下载本身拖死。
 */
export function pickWritableDir(preferred) {
    const candidates = [preferred, join(tmpdir(), 'download-router')];
    for (const dir of candidates) {
        try {
            mkdirSync(dir, { recursive: true });
            const probe = join(dir, `.w-${process.pid}`);
            writeFileSync(probe, '1');
            unlinkSync(probe);
            return dir;
        } catch { /* 下一个 */ }
    }
    return candidates[candidates.length - 1];
}

export function tempDir(cfg) {
    return join(tmpdir(), 'download-router');
}